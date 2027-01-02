import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import Database from 'better-sqlite3'
import { sortKeysDeep } from '@shared/runtimeGuards'
import type {
  BackupArchiveInfo,
  BackupExportResult,
  BackupRecordKind,
  BackupStatus,
  PatchbaySettings,
  RestoreBackupResult,
  RestoreBackupSource
} from '@shared/types'
import {
  DEFAULT_BACKUP_SETTINGS,
  DEFAULT_REMOTE_GATEWAY,
  normalizePatchbaySettings,
  SettingsStore
} from '../config/SettingsStore'
import {
  PatchbayDatabase,
  PENDING_RESTORE_DB_FILENAME,
  REQUIRED_RESTORE_CORE_TABLES,
  sanitizeAndVerifyRestoreDatabaseFile
} from '../db/Database'
import type { PatchbayPaths } from '../paths'
import { mapWithConcurrency, pathExists, runWithConcurrency, safeStat } from '../utils/asyncFs'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'

const gzipAsync = promisify(zlib.gzip)
const gunzipAsync = promisify(zlib.gunzip)
const BACKUP_STAT_CONCURRENCY = 16
const BACKUP_PRUNE_CONCURRENCY = 8

export const BACKUP_ARCHIVE_FORMAT_VERSION = 1 as const
export const BACKUP_ARCHIVE_EXTENSION = '.patchbay-backup.json.gz'
export const PENDING_RESTORE_SETTINGS_FILENAME = `${PENDING_RESTORE_DB_FILENAME}.settings.json`

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024 // 128 MB compressed cap
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024 // 256 MB decompressed cap (zip-bomb guard)
const MAX_PRE_RESTORE_KEEP = 10
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')

export interface PatchbayBackupArchivePayload {
  formatVersion: 1
  createdAt: number
  appVersion: string
  dbSha256: string
  settingsSha256: string
  settings: PatchbaySettings
  dbBase64: string
}

export interface DataBackupServiceOptions {
  paths: PatchbayPaths
  database: PatchbayDatabase
  settings: SettingsStore
  appVersion?: string
  now?: () => number
  diagnostics?: DiagnosticLogger
}

function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex')
}

function timingSafeHexEquals(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase()
  const normB = b.trim().toLowerCase()
  if (normA.length !== 64 || normB.length !== 64) return false
  if (!/^[a-f0-9]{64}$/.test(normA) || !/^[a-f0-9]{64}$/.test(normB)) return false
  return crypto.timingSafeEqual(Buffer.from(normA, 'hex'), Buffer.from(normB, 'hex'))
}

export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value, { omitUndefined: true }))
}

/**
 * Strips remote-exposure / sensitive fields from settings before persisting into a portable backup archive.
 * Structured local preferences remain intact while remoteGateway is forced disabled with publicBaseUrl cleared.
 */
export function sanitizeSettingsForBackupArchive(settings: PatchbaySettings): PatchbaySettings {
  const copy = structuredClone(settings)
  const gw = copy.remoteGateway ?? DEFAULT_REMOTE_GATEWAY
  return {
    ...copy,
    svnPath: copy.svnPath ?? null,
    defaultModel:
      typeof copy.defaultModel === 'string' && copy.defaultModel.trim()
        ? copy.defaultModel.trim()
        : null,
    onboardingCompleted: copy.onboardingCompleted ?? false,
    confirmBeforeDeleteSession: copy.confirmBeforeDeleteSession !== false,
    approvalRulesByProject: copy.approvalRulesByProject ?? {},
    previousRootPathsByProject: copy.previousRootPathsByProject ?? {},
    backup: copy.backup ?? DEFAULT_BACKUP_SETTINGS,
    remoteGateway: {
      ...DEFAULT_REMOTE_GATEWAY,
      ...gw,
      enabled: false,
      host: '127.0.0.1',
      publicBaseUrl: null,
      extraAllowedOrigins: [],
      allowRemoteDiscard: gw.allowRemoteDiscard === true,
      forceApprovalForRemote: gw.forceApprovalForRemote !== false,
      allowRemoteTurbo:
        gw.forceApprovalForRemote !== false ? false : gw.allowRemoteTurbo === true,
      allowRemoteTerminal: gw.allowRemoteTerminal === true,
      allowRemoteMobileTerminal: gw.allowRemoteMobileTerminal === true,
      allowRemoteQuickEdit: gw.allowRemoteQuickEdit === true,
      allowRemoteWorktree: gw.allowRemoteWorktree === true,
      allowRemoteExternalIde: gw.allowRemoteExternalIde === true,
      lanTls: {
        enabled: false,
        port: DEFAULT_REMOTE_GATEWAY.lanTls?.port ?? 39282,
        bindHost: ''
      },
      voiceTranscribe: {
        enabled: false,
        provider: gw.voiceTranscribe?.provider === 'gemini' ? 'gemini' : 'openai-compatible',
        baseUrl: gw.voiceTranscribe?.baseUrl ?? 'https://api.openai.com',
        model: gw.voiceTranscribe?.model ?? 'whisper-1',
        apiKey: ''
      }
    }
  }
}

function formatDateSlug(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

async function safeRemoveFileAndSidecars(filePath: string): Promise<void> {
  await Promise.all(
    [filePath, `${filePath}-wal`, `${filePath}-shm`].map(async (target) => {
      try {
        await fs.promises.rm(target, { force: true })
      } catch {
        // ignore cleanup failures
      }
    })
  )
}

async function writeFileAtomicCrossDevice(destPath: string, content: Buffer): Promise<void> {
  const dir = path.dirname(destPath)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmpPath = path.join(dir, `.patchbay-tmp-${crypto.randomUUID()}.tmp`)
  try {
    await fs.promises.writeFile(tmpPath, content, { mode: 0o600 })
    try {
      await fs.promises.rename(tmpPath, destPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EXDEV' || code === 'EPERM' || code === 'EEXIST') {
        await fs.promises.copyFile(tmpPath, destPath)
        await fs.promises.rm(tmpPath, { force: true })
      } else {
        throw err
      }
    }
  } finally {
    try {
      if (await pathExists(tmpPath)) {
        await fs.promises.rm(tmpPath, { force: true })
      }
    } catch {
      // ignore
    }
  }
}

function parseKindFromFileName(fileName: string): BackupRecordKind {
  if (fileName.startsWith('pre-restore-')) return 'pre-restore'
  if (fileName.startsWith('manual-')) return 'manual'
  return 'auto'
}

function parseCreatedAtFromFileName(fileName: string, fallbackMs: number): number {
  // Expected: <kind>-YYYYMMDD-HHmmss-<epochMs>-<rand4>.patchbay-backup.json.gz
  const match = fileName.match(/-(?:\d{8}-\d{6})-(\d{10,16})-[a-f0-9]+\.patchbay-backup\.json\.gz$/i)
  if (match) {
    const parsed = Number.parseInt(match[1], 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return Math.round(fallbackMs)
}

function assertSafeBackupFileName(fileName: string): string {
  const cleaned = fileName.trim()
  if (
    !cleaned ||
    cleaned.includes('..') ||
    /[\\/:*?"<>|\0]/.test(cleaned) ||
    !cleaned.endsWith(BACKUP_ARCHIVE_EXTENSION)
  ) {
    throw new Error(`非法的备份文件名：${fileName}`)
  }
  return cleaned
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class DataBackupService {
  private readonly paths: PatchbayPaths
  private readonly database: PatchbayDatabase
  private readonly settings: SettingsStore
  private readonly appVersion: string
  private readonly now: () => number
  private readonly diagnostics?: DiagnosticLogger
  private opChain: Promise<unknown> = Promise.resolve()

  constructor(options: DataBackupServiceOptions) {
    this.paths = options.paths
    this.database = options.database
    this.settings = options.settings
    this.appVersion = options.appVersion ?? '0.1.0'
    this.now = options.now ?? Date.now
    this.diagnostics = options.diagnostics
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(task, task)
    this.opChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async waitForIdle(): Promise<void> {
    await this.opChain
  }

  getDefaultExportFileName(): string {
    return `patchbay-backup-${formatDateSlug(this.now())}${BACKUP_ARCHIVE_EXTENSION}`
  }

  async listBackups(): Promise<BackupArchiveInfo[]> {
    const dir = this.paths.backupsDir
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        return []
      }
      this.diagnostics?.warn('backup.list.readdir-error', {
        dir,
        ...formatDiagnosticError(err)
      })
      throw err
    }
    const archiveEntries = entries.filter(
      (entry) => entry.isFile() && entry.name.endsWith(BACKUP_ARCHIVE_EXTENSION)
    )
    const probed = await mapWithConcurrency(
      archiveEntries,
      BACKUP_STAT_CONCURRENCY,
      async (entry): Promise<BackupArchiveInfo | null> => {
        const absPath = path.join(dir, entry.name)
        const stat = await safeStat(absPath)
        if (!stat) return null
        return {
          fileName: entry.name,
          absPath,
          kind: parseKindFromFileName(entry.name),
          sizeBytes: stat.size,
          createdAt: parseCreatedAtFromFileName(entry.name, stat.mtimeMs),
          appVersion: null
        }
      }
    )
    const list = probed.filter((item): item is BackupArchiveInfo => item !== null)
    list.sort((a, b) => b.createdAt - a.createdAt || b.fileName.localeCompare(a.fileName))
    return list
  }

  async getStatus(): Promise<BackupStatus> {
    const checkedAt = this.now()
    const check = this.database.runQuickIntegrityCheck()
    const stagedPath = path.join(this.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
    const [backups, hasPendingRestore] = await Promise.all([
      this.listBackups(),
      pathExists(stagedPath)
    ])
    const totalBytes = backups.reduce((sum, item) => sum + item.sizeBytes, 0)
    const latest = backups[0] ?? null
    const cfg = this.settings.get().backup ?? DEFAULT_BACKUP_SETTINGS
    return {
      backupsDir: this.paths.backupsDir,
      integrity: {
        ok: check.ok,
        details: check.details,
        checkedAt
      },
      lastBackupAt: latest?.createdAt ?? null,
      lastBackupFileName: latest?.fileName ?? null,
      backupCount: backups.length,
      totalBytes,
      autoEnabled: cfg.autoEnabled,
      keepCount: cfg.keepCount,
      intervalHours: cfg.intervalHours,
      pendingRestorePath: hasPendingRestore ? stagedPath : null
    }
  }

  createBackupNow(): Promise<BackupArchiveInfo> {
    return this.enqueue(() => this.createBackupInternal('manual'))
  }

  runAutoBackupIfDue(opts?: { force?: boolean }): Promise<BackupArchiveInfo | null> {
    return this.enqueue(async () => {
      const cfg = this.settings.get().backup ?? DEFAULT_BACKUP_SETTINGS
      if (!opts?.force && !cfg.autoEnabled) return null
      const nowTs = this.now()
      const existing = (await this.listBackups()).filter((b) => b.kind !== 'pre-restore')
      const latest = existing[0] ?? null
      const intervalMs = cfg.intervalHours * 60 * 60 * 1000
      if (!opts?.force && latest && nowTs - latest.createdAt < intervalMs) {
        return null
      }
      const created = await this.createBackupInternal('auto')
      await this.pruneRotatedBackups(cfg.keepCount)
      return created
    })
  }

  exportArchiveToPath(destPath: string): Promise<BackupExportResult> {
    return this.enqueue(async () => {
      const resolvedDest = path.resolve(destPath)
      const built = await this.buildArchiveBuffer()
      await writeFileAtomicCrossDevice(resolvedDest, built.buffer)
      return {
        canceled: false,
        fileName: path.basename(resolvedDest),
        savedPath: resolvedDest,
        sizeBytes: built.buffer.length,
        createdAt: built.createdAt
      }
    })
  }

  restoreFromArchive(
    source: RestoreBackupSource,
    hooks?: { onBeforeApply?: () => Promise<void> | void }
  ): Promise<RestoreBackupResult> {
    return this.enqueue(async () => {
      const archivePath = this.resolveRestoreSourcePath(source)
      const verified = await this.readAndVerifyArchive(archivePath)
      const tmpDir = path.join(this.paths.backupsDir, '.tmp')
      await fs.promises.mkdir(tmpDir, { recursive: true })
      const tmpVerifyDbPath = path.join(tmpDir, `restore-verify-${crypto.randomUUID()}.db`)

      try {
        await fs.promises.writeFile(tmpVerifyDbPath, verified.dbBuffer, { mode: 0o600 })
        this.verifyRestoredSqliteFile(tmpVerifyDbPath)

        // Step 1: Take mandatory pre-restore emergency backup of current running state BEFORE mutating anything
        let preRestoreBackup: BackupArchiveInfo | null = null
        try {
          preRestoreBackup = await this.createBackupInternal('pre-restore')
          await this.prunePreRestoreBackups()
        } catch {
          // If the currently running DB is already corrupt and cannot online-backup, preserve raw file
          // AND any live SQLite WAL/SHM sidecars best-effort so recent WAL transactions are not lost.
          if (!this.database.inMemory && (await pathExists(this.paths.dbPath))) {
            try {
              this.database.db.pragma('wal_checkpoint(PASSIVE)')
            } catch {
              // ignore checkpoint failure on corrupt DB
            }
            const rawEmergency = path.join(
              this.paths.backupsDir,
              `pre-restore-raw-${formatDateSlug(this.now())}-${this.now()}.db`
            )
            try {
              await fs.promises.copyFile(this.paths.dbPath, rawEmergency)
              for (const suffix of ['-wal', '-shm'] as const) {
                const sidecarSrc = `${this.paths.dbPath}${suffix}`
                if (await pathExists(sidecarSrc)) {
                  await fs.promises.copyFile(sidecarSrc, `${rawEmergency}${suffix}`).catch(() => {})
                }
              }
            } catch (rawErr) {
              this.diagnostics?.warn('backup.pre-restore-raw.error', {
                rawEmergency,
                ...formatDiagnosticError(rawErr)
              })
            }
          }
        }

        if (hooks?.onBeforeApply) {
          await hooks.onBeforeApply()
        }

        // Step 2: Apply restore atomically into live database handle (or stage sanitized DB for next restart if live DB is broken)
        const restoredSettings = sanitizeSettingsForBackupArchive(verified.settings)
        let hotReloaded = false
        try {
          this.database.restoreFromFile(tmpVerifyDbPath)
          const postCheck = this.database.runQuickIntegrityCheck()
          if (!postCheck.ok) {
            throw new Error(`还原后完整性自检失败：${postCheck.details.join('; ')}`)
          }
          hotReloaded = true
        } catch (liveRestoreErr) {
          if (this.database.inMemory) {
            throw liveRestoreErr
          }
          // tmpVerifyDbPath was already verified, FK-checked, stripped of paired_devices/remote_devices, and VACUUMed
          const sanitizedStagedBuffer = await fs.promises.readFile(tmpVerifyDbPath)
          const stagedDbPath = path.join(this.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
          const stagedSettingsPath = path.join(this.paths.backupsDir, PENDING_RESTORE_SETTINGS_FILENAME)
          await writeFileAtomicCrossDevice(stagedDbPath, sanitizedStagedBuffer)
          await writeFileAtomicCrossDevice(
            stagedSettingsPath,
            Buffer.from(`${JSON.stringify(restoredSettings, null, 2)}\n`, 'utf8')
          )
          return {
            restored: true,
            requiresRestart: true,
            hotReloaded: false,
            preRestoreBackup,
            restoredFrom: archivePath,
            message: '已通过校验并写入待还原快照（当前运行库无法热替换），请重启 Patchbay 自动完成切换。'
          }
        }

        // Apply settings OUTSIDE liveRestoreErr catch so a settings write error never stages a bogus pending-restore.db
        if (hotReloaded) {
          this.settings.replaceAll(restoredSettings)
          // Clear any previously staged pending restore artifacts so restarting later cannot overwrite this hot-reloaded restore.
          const staleStagedDb = path.join(this.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
          const staleStagedSettings = path.join(
            this.paths.backupsDir,
            PENDING_RESTORE_SETTINGS_FILENAME
          )
          await safeRemoveFileAndSidecars(staleStagedDb)
          await fs.promises.rm(staleStagedSettings, { force: true }).catch(() => {})
        }
        return {
          restored: true,
          requiresRestart: false,
          hotReloaded: true,
          preRestoreBackup,
          restoredFrom: archivePath,
          message: preRestoreBackup
            ? `已安全还原备份并完成完整性自检（已自动留存应急备份 ${preRestoreBackup.fileName}）。`
            : '已安全还原备份并完成完整性自检。'
        }
      } finally {
        await safeRemoveFileAndSidecars(tmpVerifyDbPath)
      }
    })
  }

  /**
   * Exposed for tests and diagnostics: creates a sanitized standalone SQLite snapshot buffer
   * where `paired_devices` / `remote_devices` rows have been deleted and VACUUMed out.
   */
  async createSanitizedDbSnapshotBuffer(): Promise<Buffer> {
    const tmpDir = path.join(this.paths.backupsDir, '.tmp')
    await fs.promises.mkdir(tmpDir, { recursive: true })
    const tmpDbPath = path.join(tmpDir, `snap-${crypto.randomUUID()}.db`)
    try {
      await this.database.backupToFile(tmpDbPath)
      const snapDb = new Database(tmpDbPath)
      try {
        snapDb.pragma('journal_mode = DELETE')
        const sensitiveTables = snapDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('paired_devices', 'remote_devices')"
          )
          .all() as Array<{ name: string }>
        for (const { name } of sensitiveTables) {
          if (name === 'paired_devices' || name === 'remote_devices') {
            snapDb.exec(`DELETE FROM "${name}"`)
          }
        }
        // Rebuild B-tree pages completely so deleted token hashes/salts leave zero residue in freelist pages
        snapDb.exec('VACUUM')
      } finally {
        snapDb.close()
      }
      return await fs.promises.readFile(tmpDbPath)
    } finally {
      await safeRemoveFileAndSidecars(tmpDbPath)
    }
  }

  private async buildArchiveBuffer(): Promise<{ buffer: Buffer; createdAt: number }> {
    const createdAt = this.now()
    const dbBuffer = await this.createSanitizedDbSnapshotBuffer()
    const sanitizedSettings = sanitizeSettingsForBackupArchive(this.settings.get())
    const payload: PatchbayBackupArchivePayload = {
      formatVersion: BACKUP_ARCHIVE_FORMAT_VERSION,
      createdAt,
      appVersion: this.appVersion,
      dbSha256: sha256Hex(dbBuffer),
      settingsSha256: sha256Hex(canonicalJsonString(sanitizedSettings)),
      settings: sanitizedSettings,
      dbBase64: dbBuffer.toString('base64')
    }
    const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8')
    const gzBuf = await gzipAsync(jsonBuf, { level: 6 })
    return { buffer: gzBuf, createdAt }
  }

  private async createBackupInternal(kind: BackupRecordKind): Promise<BackupArchiveInfo> {
    await fs.promises.mkdir(this.paths.backupsDir, { recursive: true })
    const built = await this.buildArchiveBuffer()
    const rand = crypto.randomBytes(3).toString('hex')
    const fileName = `${kind}-${formatDateSlug(built.createdAt)}-${built.createdAt}-${rand}${BACKUP_ARCHIVE_EXTENSION}`
    const absPath = path.join(this.paths.backupsDir, fileName)
    await writeFileAtomicCrossDevice(absPath, built.buffer)
    return {
      fileName,
      absPath,
      kind,
      sizeBytes: built.buffer.length,
      createdAt: built.createdAt,
      appVersion: this.appVersion
    }
  }

  private async pruneRotatedBackups(keepCount: number): Promise<void> {
    const autoBackups = (await this.listBackups()).filter((b) => b.kind === 'auto')
    if (autoBackups.length <= keepCount) return
    const toRemove = autoBackups.slice(keepCount)
    await runWithConcurrency(toRemove, BACKUP_PRUNE_CONCURRENCY, async (old) => {
      try {
        await fs.promises.rm(old.absPath, { force: true })
      } catch {
        // Ignore individual prune error
      }
    })
  }

  private async prunePreRestoreBackups(): Promise<void> {
    const preBackups = (await this.listBackups()).filter((b) => b.kind === 'pre-restore')
    if (preBackups.length <= MAX_PRE_RESTORE_KEEP) return
    await runWithConcurrency(
      preBackups.slice(MAX_PRE_RESTORE_KEEP),
      BACKUP_PRUNE_CONCURRENCY,
      async (old) => {
        try {
          await fs.promises.rm(old.absPath, { force: true })
        } catch {
          // ignore
        }
      }
    )
  }

  private resolveRestoreSourcePath(source: RestoreBackupSource): string {
    if (source.fileName && source.fileName.trim()) {
      const safeName = assertSafeBackupFileName(source.fileName)
      const backupsRoot = path.resolve(this.paths.backupsDir)
      const candidate = path.resolve(backupsRoot, safeName)
      if (path.dirname(candidate) !== backupsRoot) {
        throw new Error('备份文件路径越界，已拒绝还原。')
      }
      return candidate
    }
    if (source.filePath && source.filePath.trim()) {
      return path.resolve(source.filePath.trim())
    }
    throw new Error('未指定待还原的备份文件。')
  }

  private async readAndVerifyArchive(archivePath: string): Promise<{
    payload: PatchbayBackupArchivePayload
    dbBuffer: Buffer
    settings: PatchbaySettings
  }> {
    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(archivePath)
    } catch {
      throw new Error(`找不到备份文件：${archivePath}`)
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new Error('备份文件不存在或为空文件。')
    }
    if (stat.size > MAX_ARCHIVE_BYTES) {
      throw new Error(`备份文件体积超过安全上限（${Math.round(MAX_ARCHIVE_BYTES / (1024 * 1024))} MB）。`)
    }

    const compressed = await fs.promises.readFile(archivePath)
    let decompressed: Buffer
    try {
      decompressed = await gunzipAsync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
    } catch {
      throw new Error('备份归档解压失败：文件损坏或非有效的 gzip 归档。')
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(decompressed.toString('utf8'))
    } catch {
      throw new Error('备份归档内容解析失败：JSON 格式无效。')
    }

    if (!isPlainRecord(parsed)) {
      throw new Error('备份归档结构无效：根节点必须为 JSON 对象。')
    }
    if (parsed.formatVersion !== BACKUP_ARCHIVE_FORMAT_VERSION) {
      throw new Error(`不支持的备份归档版本：${String(parsed.formatVersion)}`)
    }
    if (typeof parsed.createdAt !== 'number' || !Number.isFinite(parsed.createdAt)) {
      throw new Error('备份归档缺少有效的 createdAt 时间戳。')
    }
    if (typeof parsed.dbSha256 !== 'string' || typeof parsed.settingsSha256 !== 'string') {
      throw new Error('备份归档缺少 SHA256 完整性校验字段。')
    }
    if (typeof parsed.dbBase64 !== 'string' || parsed.dbBase64.trim().length === 0) {
      throw new Error('备份归档缺少数据库内容（dbBase64）。')
    }
    if (!isPlainRecord(parsed.settings)) {
      throw new Error('备份归档缺少有效的配置对象（settings）。')
    }

    const computedSettingsSha = sha256Hex(canonicalJsonString(parsed.settings))
    if (!timingSafeHexEquals(computedSettingsSha, parsed.settingsSha256)) {
      throw new Error('备份归档 settings SHA256 校验失败，文件可能已被篡改或损坏。')
    }

    const rawBase64 = parsed.dbBase64.trim()
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(rawBase64)) {
      throw new Error('备份归档数据库 Base64 编码格式无效。')
    }
    const dbBuffer = Buffer.from(rawBase64, 'base64')
    if (dbBuffer.length < SQLITE_HEADER_MAGIC.length) {
      throw new Error('备份归档中的数据库体积过小，已拒绝还原。')
    }

    const computedDbSha = sha256Hex(dbBuffer)
    if (!timingSafeHexEquals(computedDbSha, parsed.dbSha256)) {
      throw new Error('备份归档数据库 SHA256 校验失败，文件可能已被篡改或损坏。')
    }

    if (!dbBuffer.subarray(0, SQLITE_HEADER_MAGIC.length).equals(SQLITE_HEADER_MAGIC)) {
      throw new Error('备份归档中的数据库文件头无效（非 SQLite 3 格式）。')
    }

    const normalizedSettings = normalizePatchbaySettings(parsed.settings)
    const payload: PatchbayBackupArchivePayload = {
      formatVersion: BACKUP_ARCHIVE_FORMAT_VERSION,
      createdAt: parsed.createdAt,
      appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : '0.0.0',
      dbSha256: parsed.dbSha256,
      settingsSha256: parsed.settingsSha256,
      settings: normalizedSettings,
      dbBase64: parsed.dbBase64
    }

    return {
      payload,
      dbBuffer,
      settings: normalizedSettings
    }
  }

  private verifyRestoredSqliteFile(dbPath: string): void {
    sanitizeAndVerifyRestoreDatabaseFile(dbPath, REQUIRED_RESTORE_CORE_TABLES)
  }
}

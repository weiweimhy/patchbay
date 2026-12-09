import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import Database from 'better-sqlite3'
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
  SettingsStore
} from '../config/SettingsStore'
import {
  PatchbayDatabase,
  PENDING_RESTORE_DB_FILENAME,
  runQuickCheckOnDatabase
} from '../db/Database'
import type { PatchbayPaths } from '../paths'

export const BACKUP_ARCHIVE_FORMAT_VERSION = 1 as const
export const BACKUP_ARCHIVE_EXTENSION = '.patchbay-backup.json.gz'

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024 // 128 MB compressed cap
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024 // 256 MB decompressed cap (zip-bomb guard)
const MAX_PRE_RESTORE_KEEP = 10
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const REQUIRED_RESTORE_TABLES = ['projects', 'sessions', 'usage_records'] as const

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

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep)
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key]
      if (child !== undefined) {
        out[key] = sortKeysDeep(child)
      }
    }
    return out
  }
  return value
}

export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value))
}

/**
 * Strips remote-exposure / sensitive fields from settings before persisting into a portable backup archive.
 * Structured local preferences remain intact while remoteGateway is forced disabled with publicBaseUrl cleared.
 */
export function sanitizeSettingsForBackupArchive(settings: PatchbaySettings): PatchbaySettings {
  const copy = structuredClone(settings)
  const gw = copy.remoteGateway ?? DEFAULT_REMOTE_GATEWAY
  return {
    svnPath: copy.svnPath ?? null,
    defaultEngine: copy.defaultEngine,
    defaultModel:
      typeof copy.defaultModel === 'string' && copy.defaultModel.trim()
        ? copy.defaultModel.trim()
        : null,
    defaultMode: copy.defaultMode,
    autoCompact: copy.autoCompact,
    ttl: copy.ttl,
    pluginDock: copy.pluginDock,
    externalIde: copy.externalIde,
    onboardingCompleted: copy.onboardingCompleted ?? false,
    confirmBeforeDeleteSession: copy.confirmBeforeDeleteSession !== false,
    remoteGateway: {
      enabled: false,
      host: '127.0.0.1',
      port: gw.port,
      publicBaseUrl: null,
      allowRemoteDiscard: gw.allowRemoteDiscard === true,
      forceApprovalForRemote: gw.forceApprovalForRemote !== false,
      allowRemoteTerminal: gw.allowRemoteTerminal === true,
      allowRemoteExternalIde: gw.allowRemoteExternalIde === true,
      maxActiveConnections: gw.maxActiveConnections
    },
    desktop: copy.desktop,
    watchdog: copy.watchdog,
    approvalRulesByProject: copy.approvalRulesByProject ?? {},
    backup: copy.backup ?? DEFAULT_BACKUP_SETTINGS,
    appearance: copy.appearance,
    chatBehavior: copy.chatBehavior,
    workbench: copy.workbench,
    shortcuts: copy.shortcuts
  }
}

function formatDateSlug(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function safeRemoveFileAndSidecars(filePath: string): void {
  for (const target of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    try {
      fs.rmSync(target, { force: true })
    } catch {
      // ignore cleanup failures
    }
  }
}

function writeFileAtomicCrossDevice(destPath: string, content: Buffer): void {
  const dir = path.dirname(destPath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.patchbay-tmp-${crypto.randomUUID()}.tmp`)
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600 })
    try {
      fs.renameSync(tmpPath, destPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EXDEV' || code === 'EPERM' || code === 'EEXIST') {
        fs.copyFileSync(tmpPath, destPath)
        fs.rmSync(tmpPath, { force: true })
      } else {
        throw err
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true })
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
  private opChain: Promise<unknown> = Promise.resolve()

  constructor(options: DataBackupServiceOptions) {
    this.paths = options.paths
    this.database = options.database
    this.settings = options.settings
    this.appVersion = options.appVersion ?? '0.1.0'
    this.now = options.now ?? Date.now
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

  listBackups(): BackupArchiveInfo[] {
    const dir = this.paths.backupsDir
    if (!fs.existsSync(dir)) return []
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    const list: BackupArchiveInfo[] = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!entry.name.endsWith(BACKUP_ARCHIVE_EXTENSION)) continue
      const absPath = path.join(dir, entry.name)
      try {
        const stat = fs.statSync(absPath)
        list.push({
          fileName: entry.name,
          absPath,
          kind: parseKindFromFileName(entry.name),
          sizeBytes: stat.size,
          createdAt: parseCreatedAtFromFileName(entry.name, stat.mtimeMs),
          appVersion: null
        })
      } catch {
        // Skip disappearing/unreadable entry
      }
    }
    list.sort((a, b) => b.createdAt - a.createdAt || b.fileName.localeCompare(a.fileName))
    return list
  }

  getStatus(): BackupStatus {
    const checkedAt = this.now()
    const check = this.database.runQuickIntegrityCheck()
    const backups = this.listBackups()
    const totalBytes = backups.reduce((sum, item) => sum + item.sizeBytes, 0)
    const latest = backups[0] ?? null
    const cfg = this.settings.get().backup ?? DEFAULT_BACKUP_SETTINGS
    const stagedPath = path.join(this.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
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
      pendingRestorePath: fs.existsSync(stagedPath) ? stagedPath : null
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
      const existing = this.listBackups().filter((b) => b.kind !== 'pre-restore')
      const latest = existing[0] ?? null
      const intervalMs = cfg.intervalHours * 60 * 60 * 1000
      if (!opts?.force && latest && nowTs - latest.createdAt < intervalMs) {
        return null
      }
      const created = await this.createBackupInternal('auto')
      this.pruneRotatedBackups(cfg.keepCount)
      return created
    })
  }

  exportArchiveToPath(destPath: string): Promise<BackupExportResult> {
    return this.enqueue(async () => {
      const resolvedDest = path.resolve(destPath)
      const built = await this.buildArchiveBuffer()
      writeFileAtomicCrossDevice(resolvedDest, built.buffer)
      return {
        canceled: false,
        fileName: path.basename(resolvedDest),
        savedPath: resolvedDest,
        sizeBytes: built.buffer.length,
        createdAt: built.createdAt
      }
    })
  }

  restoreFromArchive(source: RestoreBackupSource): Promise<RestoreBackupResult> {
    return this.enqueue(async () => {
      const archivePath = this.resolveRestoreSourcePath(source)
      const verified = this.readAndVerifyArchive(archivePath)
      const tmpDir = path.join(this.paths.backupsDir, '.tmp')
      fs.mkdirSync(tmpDir, { recursive: true })
      const tmpVerifyDbPath = path.join(tmpDir, `restore-verify-${crypto.randomUUID()}.db`)

      try {
        fs.writeFileSync(tmpVerifyDbPath, verified.dbBuffer, { mode: 0o600 })
        this.verifyRestoredSqliteFile(tmpVerifyDbPath)

        // Step 1: Take mandatory pre-restore emergency backup of current running state BEFORE mutating anything
        let preRestoreBackup: BackupArchiveInfo | null = null
        try {
          preRestoreBackup = await this.createBackupInternal('pre-restore')
          this.prunePreRestoreBackups()
        } catch {
          // If the currently running DB is already corrupt and cannot online-backup, preserve raw file best-effort
          if (!this.database.inMemory && fs.existsSync(this.paths.dbPath)) {
            const rawEmergency = path.join(
              this.paths.backupsDir,
              `pre-restore-raw-${formatDateSlug(this.now())}-${this.now()}.db`
            )
            try {
              fs.copyFileSync(this.paths.dbPath, rawEmergency)
            } catch {
              // ignore best-effort raw copy failure
            }
          }
        }

        // Step 2: Apply restore atomically into live database handle (or stage for next restart if live DB is broken)
        const restoredSettings = sanitizeSettingsForBackupArchive(verified.settings)
        try {
          this.database.restoreFromFile(tmpVerifyDbPath)
          const postCheck = this.database.runQuickIntegrityCheck()
          if (!postCheck.ok) {
            throw new Error(`还原后完整性自检失败：${postCheck.details.join('; ')}`)
          }
          this.settings.replaceAll(restoredSettings)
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
        } catch (liveRestoreErr) {
          if (this.database.inMemory) {
            throw liveRestoreErr
          }
          const stagedDbPath = path.join(this.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
          writeFileAtomicCrossDevice(stagedDbPath, verified.dbBuffer)
          this.settings.replaceAll(restoredSettings)
          return {
            restored: true,
            requiresRestart: true,
            hotReloaded: false,
            preRestoreBackup,
            restoredFrom: archivePath,
            message: '已通过校验并写入待还原快照（当前运行库无法热替换），请重启 Patchbay 自动完成切换。'
          }
        }
      } finally {
        safeRemoveFileAndSidecars(tmpVerifyDbPath)
      }
    })
  }

  /**
   * Exposed for tests and diagnostics: creates a sanitized standalone SQLite snapshot buffer
   * where `paired_devices` / `remote_devices` rows have been deleted and VACUUMed out.
   */
  async createSanitizedDbSnapshotBuffer(): Promise<Buffer> {
    this.paths.ensureBaseDirs()
    const tmpDir = path.join(this.paths.backupsDir, '.tmp')
    fs.mkdirSync(tmpDir, { recursive: true })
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
      return fs.readFileSync(tmpDbPath)
    } finally {
      safeRemoveFileAndSidecars(tmpDbPath)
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
    const gzBuf = zlib.gzipSync(jsonBuf, { level: 6 })
    return { buffer: gzBuf, createdAt }
  }

  private async createBackupInternal(kind: BackupRecordKind): Promise<BackupArchiveInfo> {
    this.paths.ensureBaseDirs()
    const built = await this.buildArchiveBuffer()
    const rand = crypto.randomBytes(3).toString('hex')
    const fileName = `${kind}-${formatDateSlug(built.createdAt)}-${built.createdAt}-${rand}${BACKUP_ARCHIVE_EXTENSION}`
    const absPath = path.join(this.paths.backupsDir, fileName)
    writeFileAtomicCrossDevice(absPath, built.buffer)
    return {
      fileName,
      absPath,
      kind,
      sizeBytes: built.buffer.length,
      createdAt: built.createdAt,
      appVersion: this.appVersion
    }
  }

  private pruneRotatedBackups(keepCount: number): void {
    const autoBackups = this.listBackups().filter((b) => b.kind === 'auto')
    if (autoBackups.length <= keepCount) return
    const toRemove = autoBackups.slice(keepCount)
    for (const old of toRemove) {
      try {
        fs.rmSync(old.absPath, { force: true })
      } catch {
        // Ignore individual prune error
      }
    }
  }

  private prunePreRestoreBackups(): void {
    const preBackups = this.listBackups().filter((b) => b.kind === 'pre-restore')
    if (preBackups.length <= MAX_PRE_RESTORE_KEEP) return
    for (const old of preBackups.slice(MAX_PRE_RESTORE_KEEP)) {
      try {
        fs.rmSync(old.absPath, { force: true })
      } catch {
        // ignore
      }
    }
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

  private readAndVerifyArchive(archivePath: string): {
    payload: PatchbayBackupArchivePayload
    dbBuffer: Buffer
    settings: PatchbaySettings
  } {
    let stat: fs.Stats
    try {
      stat = fs.statSync(archivePath)
    } catch {
      throw new Error(`找不到备份文件：${archivePath}`)
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new Error('备份文件不存在或为空文件。')
    }
    if (stat.size > MAX_ARCHIVE_BYTES) {
      throw new Error(`备份文件体积超过安全上限（${Math.round(MAX_ARCHIVE_BYTES / (1024 * 1024))} MB）。`)
    }

    const compressed = fs.readFileSync(archivePath)
    let decompressed: Buffer
    try {
      decompressed = zlib.gunzipSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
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

    return {
      payload: parsed as unknown as PatchbayBackupArchivePayload,
      dbBuffer,
      settings: parsed.settings as unknown as PatchbaySettings
    }
  }

  private verifyRestoredSqliteFile(dbPath: string): void {
    let probe: Database.Database | null = null
    try {
      probe = new Database(dbPath, { readonly: true })
      const check = runQuickCheckOnDatabase(probe)
      if (!check.ok) {
        throw new Error(`目标数据库 PRAGMA quick_check 未通过：${check.details.join('; ')}`)
      }
      const existingTables = new Set(
        (
          probe
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
      )
      for (const reqTable of REQUIRED_RESTORE_TABLES) {
        if (!existingTables.has(reqTable)) {
          throw new Error(`目标数据库缺少核心表「${reqTable}」，已拒绝还原。`)
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('目标数据库')) {
        throw err
      }
      throw new Error(
        `目标数据库无法打开或已损坏：${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      try {
        probe?.close()
      } catch {
        // ignore
      }
    }
  }
}

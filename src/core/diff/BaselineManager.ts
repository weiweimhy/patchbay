import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DiffBaselineRecord, DiffBaselineState } from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import {
  decodeTextBuffer,
  inspectExactDiskPathCase,
  normalizeRelPath,
  resolveProjectFile,
  trashBaseName
} from '../files/FileTreeService'
import type { PatchbayPaths } from '../paths'

const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const WIN_RENAME_RETRY_DELAYS_MS = [15, 30, 50, 80, 120] as const

function sleepSyncNonSpin(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, ms)
  } catch {
    // Avoid CPU busy-spin if Atomics.wait is disallowed on the current thread
  }
}

export interface BaselineSnapshot {
  record: DiffBaselineRecord
  state: DiffBaselineState
  exists: boolean
  content: string
  rawBytes: Buffer | null
}

export class BaselineManager {
  // Tracks last observed disk SHA-256 per (sessionId::relPath) to flag external disk edits
  private readonly lastSeenDiskHash = new Map<string, string>()

  constructor(
    private readonly paths: PatchbayPaths,
    private readonly repo: PatchbayRepository
  ) {}

  private key(sessionId: string, relPath: string): string {
    return `${sessionId}::${normalizeRelPath(relPath)}`
  }

  private blobPathFor(sessionId: string, relPath: string): string {
    const hash = crypto.createHash('sha1').update(normalizeRelPath(relPath)).digest('hex')
    return path.join(this.paths.sessionBaselinesDir(sessionId), `${hash}.blob`)
  }

  private writeBlobAtomicSync(blobPath: string, data: Buffer | string): void {
    const tmpPath = `${blobPath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      if (typeof data === 'string') {
        fs.writeFileSync(tmpPath, data, { encoding: 'utf8', flag: 'wx' })
      } else {
        fs.writeFileSync(tmpPath, data, { flag: 'wx' })
      }
      const retryDelays = process.platform === 'win32' ? WIN_RENAME_RETRY_DELAYS_MS : []
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          fs.renameSync(tmpPath, blobPath)
          return
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          const retryable =
            process.platform === 'win32' &&
            attempt < retryDelays.length &&
            (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
          if (!retryable) throw err
          // Short bounded non-spin backoff for transient Windows Defender / Search Indexer file locks
          sleepSyncNonSpin(retryDelays[attempt]!)
        }
      }
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true })
      } catch {
        // ignore temp cleanup errors
      }
      throw err
    }
  }

  /**
   * Capture original file snapshot into %APPDATA%\patchbay\sessions\<id>\baselines\
   * if not already captured for this session. NEVER writes into user project workspace.
   */
  captureIfMissing(sessionId: string, projectRoot: string, relPath: string): DiffBaselineRecord {
    const { absPath, relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const existing = this.repo.getDiffBaseline(sessionId, normalized)
    if (existing) return existing

    this.paths.ensureSessionDirs(sessionId)
    const now = Date.now()

    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      const buf = fs.readFileSync(absPath)
      const blobPath = this.blobPathFor(sessionId, normalized)
      this.writeBlobAtomicSync(blobPath, buf)
      this.recordObservedDiskContent(sessionId, normalized, buf)
      return this.repo.upsertDiffBaseline({
        sessionId,
        relPath: normalized,
        baselineBlobPath: blobPath,
        status: 'modified',
        updatedAt: now
      })
    }

    // File did not exist prior to turn (agent will create a new file)
    return this.repo.upsertDiffBaseline({
      sessionId,
      relPath: normalized,
      baselineBlobPath: null,
      status: 'added',
      updatedAt: now
    })
  }

  /**
   * Snapshot a baseline with explicit content (e.g. when syncing VCS base or after Accept Hunk).
   */
  writeBaselineContent(
    sessionId: string,
    relPath: string,
    content: string | null,
    status: DiffBaselineRecord['status']
  ): DiffBaselineRecord {
    const normalized = normalizeRelPath(relPath)
    this.paths.ensureSessionDirs(sessionId)
    const blobPath = this.blobPathFor(sessionId, normalized)

    if (content === null) {
      const record = this.repo.upsertDiffBaseline({
        sessionId,
        relPath: normalized,
        baselineBlobPath: null,
        status,
        updatedAt: Date.now()
      })
      fs.rmSync(blobPath, { force: true })
      return record
    }

    this.writeBlobAtomicSync(blobPath, content)
    return this.repo.upsertDiffBaseline({
      sessionId,
      relPath: normalized,
      baselineBlobPath: blobPath,
      status,
      updatedAt: Date.now()
    })
  }

  hasRecord(sessionId: string, rel: string): boolean {
    return !!this.repo.getDiffBaseline(sessionId, normalizeRelPath(rel))
  }

  hasPendingRecord(sessionId: string, rel: string): boolean {
    const rec = this.repo.getDiffBaseline(sessionId, normalizeRelPath(rel))
    return Boolean(
      rec && (rec.status === 'modified' || rec.status === 'added' || rec.status === 'deleted')
    )
  }

  baselineInfo(sessionId: string, rel: string): { size: number; state: DiffBaselineState } {
    const record = this.repo.getDiffBaseline(sessionId, rel)
    if (record?.baselineBlobPath) {
      const stat = fs.statSync(record.baselineBlobPath, { throwIfNoEntry: false })
      if (stat?.isFile()) return { size: stat.size, state: 'snapshot' }
    } else if (record && ['added', 'reverted', 'accepted'].includes(record.status)) {
      return { size: 0, state: 'confirmed-new' }
    }
    return { size: 0, state: 'unavailable' }
  }

  async baselineInfoAsync(sessionId: string, rel: string): Promise<{ size: number; state: DiffBaselineState }> {
    const record = this.repo.getDiffBaseline(sessionId, rel)
    if (record?.baselineBlobPath) {
      const stat = await fs.promises.stat(record.baselineBlobPath).catch(() => null)
      if (stat?.isFile()) return { size: stat.size, state: 'snapshot' }
    } else if (record && ['added', 'reverted', 'accepted'].includes(record.status)) {
      return { size: 0, state: 'confirmed-new' }
    }
    return { size: 0, state: 'unavailable' }
  }

  readBaseline(sessionId: string, relPath: string): BaselineSnapshot | null {
    const normalized = normalizeRelPath(relPath)
    const record = this.repo.getDiffBaseline(sessionId, normalized)
    if (!record) return null

    if (record.baselineBlobPath) {
      if (fs.existsSync(record.baselineBlobPath)) {
        const rawBytes = fs.readFileSync(record.baselineBlobPath)
        const decoded = decodeTextBuffer(rawBytes)
        return {
          record,
          state: 'snapshot',
          exists: true,
          content: decoded.isBinary ? '' : decoded.content,
          rawBytes
        }
      }
      // Blob was evicted or lost -> NEVER misclassify as a newly added file!
      return {
        record,
        state: 'unavailable',
        exists: false,
        content: '',
        rawBytes: null
      }
    }

    if (['added', 'reverted', 'accepted'].includes(record.status)) {
      return {
        record,
        state: 'confirmed-new',
        exists: false,
        content: '',
        rawBytes: null
      }
    }

    return {
      record,
      state: 'unavailable',
      exists: false,
      content: '',
      rawBytes: null
    }
  }

  async readBaselineAsync(sessionId: string, relPath: string): Promise<BaselineSnapshot | null> {
    const normalized = normalizeRelPath(relPath)
    const record = this.repo.getDiffBaseline(sessionId, normalized)
    if (!record) return null

    if (record.baselineBlobPath) {
      let rawBytes: Buffer | null = null
      try {
        rawBytes = await fs.promises.readFile(record.baselineBlobPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
      if (rawBytes !== null) {
        const decoded = decodeTextBuffer(rawBytes)
        return {
          record,
          state: 'snapshot',
          exists: true,
          content: decoded.isBinary ? '' : decoded.content,
          rawBytes
        }
      }
      return {
        record,
        state: 'unavailable',
        exists: false,
        content: '',
        rawBytes: null
      }
    }

    if (['added', 'reverted', 'accepted'].includes(record.status)) {
      return {
        record,
        state: 'confirmed-new',
        exists: false,
        content: '',
        rawBytes: null
      }
    }

    return {
      record,
      state: 'unavailable',
      exists: false,
      content: '',
      rawBytes: null
    }
  }

  listBaselines(sessionId: string): DiffBaselineRecord[] {
    return this.repo.listDiffBaselines(sessionId)
  }

  runInTransaction<T>(fn: () => T): T {
    return this.repo.runInTransaction(fn)
  }

  backupFileToSessionTrash(sessionId: string, projectRoot: string, relPath: string): string | null {
    const { absPath, relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const caseCheck = inspectExactDiskPathCase(projectRoot, normalized)
    if (caseCheck.caseMismatch) {
      throw new Error(
        `检测到磁盘路径大小写变更（目标「${normalized}」，磁盘实际为「${caseCheck.actualRelPath}」），已阻止回撤备份以防 Windows 大小写不敏感文件系统误操作同名文件。`
      )
    }
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
    if (!caseCheck.exactMatch || !stat || !stat.isFile()) {
      return null
    }
    this.paths.ensureSessionDirs(sessionId)
    const trashDir = this.paths.sessionTrashDir(sessionId)
    const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 5)
    const nonce = crypto.randomUUID().slice(0, 4)
    const baseName = trashBaseName(normalized)
    const trashPath = path.join(trashDir, `${Date.now()}-${nonce}-${hash}-${baseName}`)
    fs.copyFileSync(absPath, trashPath, fs.constants.COPYFILE_EXCL)
    return trashPath
  }

  softDeleteToTrash(sessionId: string, projectRoot: string, relPath: string): string | null {
    const { absPath, relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const caseCheck = inspectExactDiskPathCase(projectRoot, normalized)
    if (caseCheck.caseMismatch) {
      throw new Error(
        `检测到磁盘路径大小写变更（目标「${normalized}」，磁盘实际为「${caseCheck.actualRelPath}」），已阻止回撤删除以防 Windows 大小写不敏感文件系统误删同名文件。`
      )
    }
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
    if (!caseCheck.exactMatch || !stat || !stat.isFile()) {
      return null
    }
    this.paths.ensureSessionDirs(sessionId)
    const trashDir = this.paths.sessionTrashDir(sessionId)
    const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 5)
    const nonce = crypto.randomUUID().slice(0, 4)
    const baseName = trashBaseName(normalized)
    const trashPath = path.join(trashDir, `${Date.now()}-${nonce}-${hash}-${baseName}`)
    fs.copyFileSync(absPath, trashPath, fs.constants.COPYFILE_EXCL)
    fs.unlinkSync(absPath)
    return trashPath
  }

  backupFileToVcsTrash(projectRoot: string, relPath: string): string | null {
    const { absPath, relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
    if (!stat || !stat.isFile()) return null
    const trashDir = path.join(this.paths.sessionsDir, '_vcs_trash')
    fs.mkdirSync(trashDir, { recursive: true })
    const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 10)
    const nonce = crypto.randomUUID().replaceAll('-', '').slice(0, 8)
    const baseName = trashBaseName(normalized)
    const trashPath = path.join(trashDir, `${Date.now()}-${nonce}-${hash}-${baseName}`)
    fs.copyFileSync(absPath, trashPath, fs.constants.COPYFILE_EXCL)
    return trashPath
  }

  writeBaselineBytes(
    sessionId: string,
    relPath: string,
    bytes: Buffer | null,
    status: DiffBaselineRecord['status']
  ): DiffBaselineRecord {
    const normalized = normalizeRelPath(relPath)
    this.paths.ensureSessionDirs(sessionId)
    const blobPath = this.blobPathFor(sessionId, normalized)

    if (bytes === null) {
      const record = this.repo.upsertDiffBaseline({
        sessionId,
        relPath: normalized,
        baselineBlobPath: null,
        status,
        updatedAt: Date.now()
      })
      fs.rmSync(blobPath, { force: true })
      return record
    }

    this.writeBlobAtomicSync(blobPath, bytes)
    return this.repo.upsertDiffBaseline({
      sessionId,
      relPath: normalized,
      baselineBlobPath: blobPath,
      status,
      updatedAt: Date.now()
    })
  }

  recordObservedDiskContent(sessionId: string, relPath: string, content: string | Buffer | null): void {
    const hash =
      content === null
        ? 'MISSING'
        : Buffer.isBuffer(content)
          ? crypto.createHash('sha256').update(content).digest('hex')
          : crypto.createHash('sha256').update(content, 'utf8').digest('hex')
    this.lastSeenDiskHash.set(this.key(sessionId, relPath), hash)
  }

  clearObservedDiskContent(sessionId: string, relPath: string): void {
    this.lastSeenDiskHash.delete(this.key(sessionId, relPath))
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}::`
    for (const key of this.lastSeenDiskHash.keys()) {
      if (key.startsWith(prefix)) {
        this.lastSeenDiskHash.delete(key)
      }
    }
  }

  clearAll(): void {
    this.lastSeenDiskHash.clear()
  }

  getObservedHashCount(): number {
    return this.lastSeenDiskHash.size
  }

  hasExternalConflict(
    sessionId: string,
    relPath: string,
    currentDiskContent: string | Buffer | null
  ): boolean {
    const prev = this.lastSeenDiskHash.get(this.key(sessionId, relPath))
    if (!prev) return false
    const cur =
      currentDiskContent === null
        ? 'MISSING'
        : Buffer.isBuffer(currentDiskContent)
          ? crypto.createHash('sha256').update(currentDiskContent).digest('hex')
          : crypto.createHash('sha256').update(currentDiskContent, 'utf8').digest('hex')
    return prev !== cur
  }
}

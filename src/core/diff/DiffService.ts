import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  DiffBaselineSource,
  DiffBaselineState,
  DiffMutationResult,
  FileDiffSummary,
  FileDiffView,
  ImageDiffPreview,
  VcsKind
} from '@shared/types'
import {
  decodeTextBuffer,
  detectLineEnding,
  hasUtf8Bom,
  inspectExactDiskPathCase,
  normalizeRelPath,
  resolveProjectFile,
  resolveSafeProjectPath,
  resolveSafeProjectPathAsync
} from '../files/FileTreeService'
import type { VcsService } from '../vcs/VcsService'
import { WorkspaceFileLock } from '../utils/WorkspaceFileLock'
import type { BaselineManager } from './BaselineManager'
import { applyHunkToBaseline, computeDiffHunks, revertHunkOnDisk } from './hunkPatch'

interface UndoSnapshot {
  id: string
  createdSeq: number
  byteSize: number
  baselineExists: boolean
  baselineBytes: Buffer | null
  diskExists: boolean
  diskBytes: Buffer | null
  afterDiskSha256: string
  afterBaselineSha256: string
  status: 'modified' | 'added' | 'deleted' | 'accepted' | 'reverted'
}

interface VcsUndoSnapshot {
  id: string
  createdSeq: number
  byteSize: number
  diskExists: boolean
  diskBytes: Buffer | null
  afterDiskSha256: string
  baselineSha256: string
}

const DEFAULT_MAX_TOTAL_UNDO_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_UNDO_DEPTH = 30

const LIST_DIFF_MAX_FILE_BYTES = 200 * 1024
const LIST_DIFF_MAX_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_EXACT_COMPARE_BYTES = 20 * 1024 * 1024
const COMPARE_CHUNK_BYTES = 64 * 1024
export const IMAGE_DIFF_MAX_BYTES = 5 * 1024 * 1024

const IMAGE_DIFF_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
}

export function getImageDiffMimeType(relPath: string): string | null {
  const ext = path.extname(relPath).toLowerCase()
  return IMAGE_DIFF_MIME_BY_EXT[ext] ?? null
}

export function buildImageDiffPreview(
  relPath: string,
  baselineBuf: Buffer | null,
  diskBuf: Buffer | null,
  opts?: {
    baselineBytes?: number
    diskBytes?: number
    maxBytes?: number
    forceTooLarge?: boolean
  }
): ImageDiffPreview | undefined {
  const mimeType = getImageDiffMimeType(relPath)
  if (!mimeType) return undefined
  const maxBytes = opts?.maxBytes ?? IMAGE_DIFF_MAX_BYTES
  const isSvg = mimeType === 'image/svg+xml'
  const beforeBytes = baselineBuf !== null ? baselineBuf.length : opts?.baselineBytes
  const afterBytes = diskBuf !== null ? diskBuf.length : opts?.diskBytes
  const exceedsLimit =
    Boolean(opts?.forceTooLarge) ||
    (beforeBytes !== undefined && beforeBytes > maxBytes) ||
    (afterBytes !== undefined && afterBytes > maxBytes)

  if (exceedsLimit) {
    return {
      beforeDataUrl: null,
      afterDataUrl: null,
      mimeType,
      beforeBytes,
      afterBytes,
      tooLarge: true,
      maxBytes,
      isSvg
    }
  }

  return {
    beforeDataUrl: baselineBuf ? `data:${mimeType};base64,${baselineBuf.toString('base64')}` : null,
    afterDataUrl: diskBuf ? `data:${mimeType};base64,${diskBuf.toString('base64')}` : null,
    mimeType,
    beforeBytes,
    afterBytes,
    tooLarge: false,
    maxBytes,
    isSvg
  }
}

async function safeStatAsync(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(targetPath)
  } catch {
    return null
  }
}

async function safeReadFileAsync(targetPath: string): Promise<Buffer | null> {
  try {
    return await fs.promises.readFile(targetPath)
  } catch {
    return null
  }
}

function areFilesByteEqualSync(pathA: string, pathB: string, maxBytes: number): boolean {
  let fdA: number | null = null
  let fdB: number | null = null
  try {
    const statA = fs.statSync(pathA, { throwIfNoEntry: false })
    const statB = fs.statSync(pathB, { throwIfNoEntry: false })
    if (!statA?.isFile() || !statB?.isFile()) return false
    if (statA.size !== statB.size) return false
    if (statA.size === 0) return true
    if (statA.size > maxBytes) return false

    fdA = fs.openSync(pathA, 'r')
    fdB = fs.openSync(pathB, 'r')
    const bufA = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, statA.size))
    const bufB = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, statA.size))
    let offset = 0
    while (offset < statA.size) {
      const toRead = Math.min(bufA.length, statA.size - offset)
      const readA = fs.readSync(fdA, bufA, 0, toRead, offset)
      const readB = fs.readSync(fdB, bufB, 0, toRead, offset)
      if (readA !== readB || readA === 0) return false
      if (bufA.compare(bufB, 0, readA, 0, readB) !== 0) return false
      offset += readA
    }
    return true
  } catch {
    return false
  } finally {
    if (fdA !== null) {
      try {
        fs.closeSync(fdA)
      } catch {
        // ignore close errors
      }
    }
    if (fdB !== null) {
      try {
        fs.closeSync(fdB)
      } catch {
        // ignore close errors
      }
    }
  }
}

async function areFilesByteEqualAsync(
  pathA: string,
  pathB: string,
  maxBytes: number
): Promise<boolean> {
  let handleA: fs.promises.FileHandle | null = null
  let handleB: fs.promises.FileHandle | null = null
  try {
    const [statA, statB] = await Promise.all([safeStatAsync(pathA), safeStatAsync(pathB)])
    if (!statA?.isFile() || !statB?.isFile()) return false
    if (statA.size !== statB.size) return false
    if (statA.size === 0) return true
    if (statA.size > maxBytes) return false

    ;[handleA, handleB] = await Promise.all([
      fs.promises.open(pathA, 'r'),
      fs.promises.open(pathB, 'r')
    ])
    const bufA = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, statA.size))
    const bufB = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, statA.size))
    let offset = 0
    while (offset < statA.size) {
      const toRead = Math.min(bufA.length, statA.size - offset)
      const [resA, resB] = await Promise.all([
        handleA.read(bufA, 0, toRead, offset),
        handleB.read(bufB, 0, toRead, offset)
      ])
      if (resA.bytesRead !== resB.bytesRead || resA.bytesRead === 0) return false
      if (bufA.compare(bufB, 0, resA.bytesRead, 0, resB.bytesRead) !== 0) return false
      offset += resA.bytesRead
    }
    return true
  } catch {
    return false
  } finally {
    await Promise.allSettled([
      handleA ? handleA.close() : Promise.resolve(),
      handleB ? handleB.close() : Promise.resolve()
    ])
  }
}

function sha256Buffer(buf: Buffer | null): string {
  if (buf === null) return 'MISSING'
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function checkHunkIndex(view: FileDiffView, index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= view.hunks.length) {
    throw new Error(`hunkIndex 越界：${index}（当前共 ${view.hunks.length} 块）`)
  }
}

function withOriginalBom(text: string, original: Buffer | null): string {
  return original && hasUtf8Bom(original) ? '\uFEFF' + text : text
}

function assertExactDiskCaseForMutation(projectRoot: string, relPath: string): void {
  const caseCheck = inspectExactDiskPathCase(projectRoot, relPath)
  if (caseCheck.caseMismatch) {
    throw new Error(
      `检测到磁盘路径大小写变更（目标「${relPath}」，磁盘实际为「${caseCheck.actualRelPath}」），已阻止回撤/写回以防 Windows 大小写不敏感文件系统误删或覆盖同名文件。`
    )
  }
}

function resolveCombinedEncoding(
  diskBuf: Buffer | null,
  diskEncoding: string,
  baselineBuf: Buffer | null,
  baselineEncoding: string
): string {
  if (diskEncoding === 'binary' || baselineEncoding === 'binary') return 'binary'
  if (diskEncoding === 'gb18030' || baselineEncoding === 'gb18030') return 'gb18030'
  if (diskBuf) return diskEncoding
  if (baselineBuf) return baselineEncoding
  return 'utf-8'
}

export interface DiffServiceOptions {
  maxTotalUndoBytes?: number
  maxUndoDepth?: number
  fileLock?: WorkspaceFileLock
}

export class DiffService {
  private readonly undoStacks = new Map<string, UndoSnapshot[]>()
  private readonly vcsUndoStacks = new Map<string, VcsUndoSnapshot[]>()
  private readonly fileLock: WorkspaceFileLock
  private readonly maxUndoDepth: number
  private readonly maxTotalUndoBytes: number
  private totalUndoBytes = 0
  private undoSeqCounter = 0

  constructor(
    private readonly baselines: BaselineManager,
    private readonly vcs: VcsService,
    options?: DiffServiceOptions
  ) {
    this.fileLock = options?.fileLock ?? new WorkspaceFileLock()
    this.maxUndoDepth = Math.max(1, options?.maxUndoDepth ?? DEFAULT_MAX_UNDO_DEPTH)
    this.maxTotalUndoBytes = Math.max(1024, options?.maxTotalUndoBytes ?? DEFAULT_MAX_TOTAL_UNDO_BYTES)
  }

  private normalizeRootKey(projectRoot: string): string {
    let realRoot = path.resolve(projectRoot)
    try {
      realRoot = fs.realpathSync(projectRoot)
    } catch {
      // Fallback to resolved path when realpath is unavailable
    }
    return process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  }

  private stackKey(sessionId: string, relPath: string): string {
    return `${sessionId}::${normalizeRelPath(relPath)}`
  }

  private vcsStackKey(projectRoot: string, relPath: string): string {
    return `vcs::${this.normalizeRootKey(projectRoot)}::${normalizeRelPath(relPath)}`
  }

  private withFileMutationLock<T>(
    projectRoot: string,
    relPath: string,
    task: () => Promise<T>
  ): Promise<T> {
    return this.fileLock.withFileLock(projectRoot, relPath, task)
  }

  private evictOldestUndoIfOverBudget(): void {
    while (this.totalUndoBytes > this.maxTotalUndoBytes) {
      let oldestKind: 'session' | 'vcs' | null = null
      let oldestKey: string | null = null
      let oldestSeq = Number.POSITIVE_INFINITY

      for (const [k, stack] of this.undoStacks) {
        if (stack.length > 0 && stack[0].createdSeq < oldestSeq) {
          oldestSeq = stack[0].createdSeq
          oldestKind = 'session'
          oldestKey = k
        }
      }
      for (const [k, stack] of this.vcsUndoStacks) {
        if (stack.length > 0 && stack[0].createdSeq < oldestSeq) {
          oldestSeq = stack[0].createdSeq
          oldestKind = 'vcs'
          oldestKey = k
        }
      }
      if (!oldestKind || !oldestKey) break
      if (oldestKind === 'session') {
        const stack = this.undoStacks.get(oldestKey)!
        const removed = stack.shift()
        if (removed) this.totalUndoBytes = Math.max(0, this.totalUndoBytes - removed.byteSize)
        if (stack.length === 0) this.undoStacks.delete(oldestKey)
      } else {
        const stack = this.vcsUndoStacks.get(oldestKey)!
        const removed = stack.shift()
        if (removed) this.totalUndoBytes = Math.max(0, this.totalUndoBytes - removed.byteSize)
        if (stack.length === 0) this.vcsUndoStacks.delete(oldestKey)
      }
    }
  }

  private pushUndo(
    sessionId: string,
    relPath: string,
    snap: Omit<UndoSnapshot, 'createdSeq' | 'byteSize'>
  ): void {
    const byteSize = (snap.baselineBytes?.length ?? 0) + (snap.diskBytes?.length ?? 0)
    if (byteSize > this.maxTotalUndoBytes) return
    const key = this.stackKey(sessionId, relPath)
    const stack = this.undoStacks.get(key) ?? []
    stack.push({
      ...snap,
      createdSeq: ++this.undoSeqCounter,
      byteSize
    })
    this.totalUndoBytes += byteSize
    if (stack.length > this.maxUndoDepth) {
      const dropped = stack.splice(0, stack.length - this.maxUndoDepth)
      for (const item of dropped) {
        this.totalUndoBytes = Math.max(0, this.totalUndoBytes - item.byteSize)
      }
    }
    this.undoStacks.set(key, stack)
    this.evictOldestUndoIfOverBudget()
  }

  private pushVcsUndo(
    projectRoot: string,
    relPath: string,
    snap: Omit<VcsUndoSnapshot, 'createdSeq' | 'byteSize'>
  ): void {
    const byteSize = snap.diskBytes?.length ?? 0
    if (byteSize > this.maxTotalUndoBytes) return
    const key = this.vcsStackKey(projectRoot, relPath)
    const stack = this.vcsUndoStacks.get(key) ?? []
    stack.push({
      ...snap,
      createdSeq: ++this.undoSeqCounter,
      byteSize
    })
    this.totalUndoBytes += byteSize
    if (stack.length > this.maxUndoDepth) {
      const dropped = stack.splice(0, stack.length - this.maxUndoDepth)
      for (const item of dropped) {
        this.totalUndoBytes = Math.max(0, this.totalUndoBytes - item.byteSize)
      }
    }
    this.vcsUndoStacks.set(key, stack)
    this.evictOldestUndoIfOverBudget()
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}::`
    for (const [key, stack] of this.undoStacks) {
      if (key.startsWith(prefix)) {
        for (const item of stack) {
          this.totalUndoBytes = Math.max(0, this.totalUndoBytes - item.byteSize)
        }
        this.undoStacks.delete(key)
      }
    }
  }

  clearProject(projectRoot: string): void {
    const prefix = `vcs::${this.normalizeRootKey(projectRoot)}::`
    for (const [key, stack] of this.vcsUndoStacks) {
      if (key.startsWith(prefix)) {
        for (const item of stack) {
          this.totalUndoBytes = Math.max(0, this.totalUndoBytes - item.byteSize)
        }
        this.vcsUndoStacks.delete(key)
      }
    }
  }

  clearAll(): void {
    this.undoStacks.clear()
    this.vcsUndoStacks.clear()
    this.totalUndoBytes = 0
  }

  getUndoMemoryBytes(): number {
    return this.totalUndoBytes
  }

  private canUndo(sessionId: string | null | undefined, relPath: string): boolean {
    if (!sessionId) return false
    const stack = this.undoStacks.get(this.stackKey(sessionId, relPath))
    return Boolean(stack && stack.length > 0)
  }

  private latestUndoId(sessionId: string | null | undefined, relPath: string): string | null {
    if (!sessionId) return null
    const stack = this.undoStacks.get(this.stackKey(sessionId, relPath))
    return stack && stack.length > 0 ? stack[stack.length - 1].id : null
  }

  private canUndoVcs(projectRoot: string, relPath: string): boolean {
    const stack = this.vcsUndoStacks.get(this.vcsStackKey(projectRoot, relPath))
    return Boolean(stack && stack.length > 0)
  }

  private latestUndoIdVcs(projectRoot: string, relPath: string): string | null {
    const stack = this.vcsUndoStacks.get(this.vcsStackKey(projectRoot, relPath))
    return stack && stack.length > 0 ? stack[stack.length - 1].id : null
  }

  captureBaseline(sessionId: string, projectRoot: string, relPath: string): void {
    this.baselines.captureIfMissing(sessionId, projectRoot, relPath)
  }

  private buildDiffSummaryFromBuffers(
    sessionId: string,
    rec: ReturnType<BaselineManager['listBaselines']>[number],
    snap: ReturnType<BaselineManager['readBaseline']>,
    diskBuf: Buffer | null,
    diskSize: number
  ): FileDiffSummary | null {
    const diskExists = diskBuf !== null
    const isPending =
      rec.status === 'modified' || rec.status === 'added' || rec.status === 'deleted'
    if (isPending) {
      if (snap?.state === 'confirmed-new' && !diskExists) return null
      if (
        snap?.state === 'snapshot' &&
        diskBuf !== null &&
        snap.rawBytes !== null &&
        snap.rawBytes.equals(diskBuf)
      ) {
        return null
      }
    }

    const hasReliableBaseline = snap?.state === 'snapshot' || snap?.state === 'confirmed-new'
    const baselineDecoded = decodeTextBuffer(snap?.state === 'snapshot' ? snap.rawBytes : null)
    const diskDecoded = decodeTextBuffer(diskBuf)
    const binary = diskDecoded.isBinary || baselineDecoded.isBinary
    const baselineContent = !binary && snap?.state === 'snapshot' ? baselineDecoded.content : ''
    const diskContent = !binary && diskBuf ? diskDecoded.content : ''
    // Avoid inflating +N line counts with the entire file when baseline is unavailable (e.g. concurrent read-only guard).
    const hunks =
      binary || !hasReliableBaseline ? [] : computeDiffHunks(baselineContent, diskContent)
    const addedLineCount = hunks.reduce((sum, h) => sum + h.addedLines.length, 0)
    const removedLineCount = hunks.reduce((sum, h) => sum + h.removedLines.length, 0)
    const externalConflict = this.baselines.hasExternalConflict(sessionId, rec.relPath, diskBuf)

    return {
      relPath: rec.relPath,
      status: rec.status,
      hasBaseline: hasReliableBaseline,
      externalConflict,
      hunkCount: hunks.length,
      addedLineCount,
      removedLineCount,
      diskBytes: diskSize,
      updatedAt: rec.updatedAt
    }
  }

  private buildSkippedDiffSummary(
    rec: ReturnType<BaselineManager['listBaselines']>[number],
    baseState: DiffBaselineState,
    diskSize: number
  ): FileDiffSummary {
    return {
      relPath: rec.relPath,
      status: rec.status,
      hasBaseline: baseState === 'snapshot' || baseState === 'confirmed-new',
      externalConflict: false,
      hunkCount: 0,
      addedLineCount: 0,
      removedLineCount: 0,
      statsSkipped: true,
      diskBytes: diskSize,
      updatedAt: rec.updatedAt
    }
  }

  listSessionDiffs(sessionId: string, projectRoot: string): FileDiffSummary[] {
    const records = this.baselines.listBaselines(sessionId)
    let scannedBytes = 0
    const results: FileDiffSummary[] = []

    for (const rec of records) {
      const baseInfo = this.baselines.baselineInfo(sessionId, rec.relPath)
      const absPath = resolveSafeProjectPath(projectRoot, rec.relPath)
      const diskStat = fs.statSync(absPath, { throwIfNoEntry: false })
      const diskExists = diskStat?.isFile() === true
      const diskSize = diskExists ? (diskStat?.size ?? 0) : 0
      const baseSize = baseInfo.size ?? 0
      const isPending =
        rec.status === 'modified' || rec.status === 'added' || rec.status === 'deleted'

      // Skip pending records whose disk state is provably identical to a reliable baseline
      if (isPending && baseInfo.state === 'confirmed-new' && !diskExists) {
        continue
      }

      const pairBytes = diskSize + baseSize
      const exceedsBudget =
        Math.max(diskSize, baseSize) > LIST_DIFF_MAX_FILE_BYTES ||
        scannedBytes + pairBytes > LIST_DIFF_MAX_TOTAL_BYTES

      if (exceedsBudget) {
        if (
          isPending &&
          baseInfo.state === 'snapshot' &&
          diskExists &&
          diskSize === baseSize &&
          rec.baselineBlobPath &&
          areFilesByteEqualSync(rec.baselineBlobPath, absPath, MAX_EXACT_COMPARE_BYTES)
        ) {
          continue
        }
        results.push(this.buildSkippedDiffSummary(rec, baseInfo.state, diskSize))
        continue
      }

      const snap = this.baselines.readBaseline(sessionId, rec.relPath)
      const diskBuf = diskExists ? fs.readFileSync(absPath) : null
      const computed = this.buildDiffSummaryFromBuffers(sessionId, rec, snap, diskBuf, diskSize)
      if (!computed) continue
      scannedBytes += pairBytes
      results.push(computed)
    }

    return results
  }

  async listSessionDiffsAsync(
    sessionId: string,
    projectRoot: string,
    shouldAbort?: () => boolean
  ): Promise<FileDiffSummary[]> {
    if (shouldAbort?.()) return []
    const records = this.baselines.listBaselines(sessionId)
    let scannedBytes = 0
    const results: FileDiffSummary[] = []

    for (const rec of records) {
      if (shouldAbort?.()) return []
      const baseInfo = await this.baselines.baselineInfoAsync(sessionId, rec.relPath)
      if (shouldAbort?.()) return []
      const absPath = await resolveSafeProjectPathAsync(projectRoot, rec.relPath)
      const diskStat = await safeStatAsync(absPath)
      if (shouldAbort?.()) return []
      const diskExists = diskStat?.isFile() === true
      const diskSize = diskExists ? (diskStat?.size ?? 0) : 0
      const baseSize = baseInfo.size ?? 0
      const isPending =
        rec.status === 'modified' || rec.status === 'added' || rec.status === 'deleted'

      if (isPending && baseInfo.state === 'confirmed-new' && !diskExists) {
        continue
      }

      const pairBytes = diskSize + baseSize
      const exceedsBudget =
        Math.max(diskSize, baseSize) > LIST_DIFF_MAX_FILE_BYTES ||
        scannedBytes + pairBytes > LIST_DIFF_MAX_TOTAL_BYTES

      if (exceedsBudget) {
        if (
          isPending &&
          baseInfo.state === 'snapshot' &&
          diskExists &&
          diskSize === baseSize &&
          rec.baselineBlobPath &&
          (await areFilesByteEqualAsync(rec.baselineBlobPath, absPath, MAX_EXACT_COMPARE_BYTES))
        ) {
          continue
        }
        results.push(this.buildSkippedDiffSummary(rec, baseInfo.state, diskSize))
        continue
      }

      if (shouldAbort?.()) return []
      const snap = await this.baselines.readBaselineAsync(sessionId, rec.relPath)
      const diskBuf = diskExists ? await safeReadFileAsync(absPath) : null
      if (shouldAbort?.()) return []
      const computed = this.buildDiffSummaryFromBuffers(sessionId, rec, snap, diskBuf, diskSize)
      if (!computed) continue
      scannedBytes += pairBytes
      results.push(computed)
    }

    return results
  }

  async getFileDiff(
    projectRoot: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource; maxFullBytes?: number; vcsKind?: VcsKind }
  ): Promise<FileDiffView> {
    const { relPath: normalized, absPath } = resolveProjectFile(projectRoot, relPath)
    const diskStat = await safeStatAsync(absPath)
    const diskExists = diskStat?.isFile() === true
    const imageMimeType = getImageDiffMimeType(normalized)
    const isRasterImage = Boolean(imageMimeType && imageMimeType !== 'image/svg+xml')
    const isSvgImage = imageMimeType === 'image/svg+xml'
    const resolveCanUndo = () =>
      opts.source === 'session'
        ? this.canUndo(opts.sessionId, normalized)
        : this.canUndoVcs(projectRoot, normalized)
    const resolveLatestUndoId = () =>
      opts.source === 'session'
        ? this.latestUndoId(opts.sessionId, normalized)
        : this.latestUndoIdVcs(projectRoot, normalized)

    const summary = (state: DiffBaselineState, baselineBytes: number | undefined, diskBytes: number): FileDiffView => {
      const effectiveMaxBytes =
        opts.maxFullBytes !== undefined
          ? Math.min(IMAGE_DIFF_MAX_BYTES, opts.maxFullBytes)
          : IMAGE_DIFF_MAX_BYTES
      const imageDiff = imageMimeType
        ? buildImageDiffPreview(normalized, null, null, {
            baselineBytes: state === 'snapshot' ? baselineBytes : undefined,
            diskBytes: diskExists ? diskBytes : undefined,
            maxBytes: effectiveMaxBytes,
            forceTooLarge: true
          })
        : undefined
      return {
        relPath: normalized, baselineSource: opts.source, baselineState: state, baselineExists: state === 'snapshot',
        diskExists, contentOmitted: true, baselineBytes, diskBytes, baselineContent: '', diskContent: '',
        diskSha256: '', diskMtimeMs: diskStat ? Math.round(diskStat.mtimeMs) : null, isBinary: isRasterImage, canMutate: false,
        canRevert: false, canUndo: false, hunks: [], lineEnding: 'LF', externalConflict: false,
        ...(imageDiff ? { imageDiff } : {})
      }
    }

    const resolvePreReadBaseInfo = async (): Promise<{ size?: number; state: DiffBaselineState }> => {
      if (opts.source === 'session') {
        return opts.sessionId
          ? await this.baselines.baselineInfoAsync(opts.sessionId, normalized)
          : { size: 0, state: 'unavailable' }
      }
      const size = await this.vcs.baseSize(projectRoot, normalized, opts.vcsKind)
      return { size: size ?? undefined, state: size !== null ? 'snapshot' : 'unavailable' }
    }

    const sizeLimitBytes = opts.maxFullBytes ?? MAX_EXACT_COMPARE_BYTES
    if (opts.maxFullBytes !== undefined || (diskStat?.size ?? 0) > MAX_EXACT_COMPARE_BYTES) {
      const base = await resolvePreReadBaseInfo()
      if (Math.max(diskStat?.size ?? 0, base.size ?? 0) > sizeLimitBytes) {
        return summary(base.state, base.size, diskStat?.size ?? 0)
      }
    }

    // Hard 5MB per-side memory guard for raster images & SVGs before reading bytes into memory.
    if (isRasterImage || isSvgImage) {
      const base = await resolvePreReadBaseInfo()
      const diskSize = diskExists ? (diskStat?.size ?? 0) : 0
      const baseSize = base.state === 'snapshot' ? base.size : undefined
      if (diskSize > IMAGE_DIFF_MAX_BYTES || (baseSize !== undefined && baseSize > IMAGE_DIFF_MAX_BYTES)) {
        return {
          relPath: normalized,
          baselineSource: opts.source,
          baselineState: base.state,
          baselineContent: '',
          diskContent: '',
          baselineExists: base.state === 'snapshot',
          diskExists,
          ...(isSvgImage ? { contentOmitted: true } : {}),
          baselineBytes: baseSize,
          diskBytes: diskExists ? diskSize : undefined,
          isBinary: isRasterImage,
          encoding: isRasterImage ? 'binary' : 'utf-8',
          imageDiff: buildImageDiffPreview(normalized, null, null, {
            baselineBytes: baseSize,
            diskBytes: diskExists ? diskSize : undefined,
            forceTooLarge: true
          }),
          canMutate: false,
          canRevert: false,
          diskSha256: '',
          baselineSha256: undefined,
          latestUndoId: resolveLatestUndoId(),
          lineEnding: 'LF',
          hunks: [],
          externalConflict: false,
          canUndo: resolveCanUndo(),
          diskMtimeMs: diskStat ? Math.round(diskStat.mtimeMs) : null
        }
      }
    }

    const diskBuf = diskExists ? await safeReadFileAsync(absPath) : null
    const diskSha256 = sha256Buffer(diskBuf)
    const diskMtimeMs = diskExists && diskStat ? Math.round(diskStat.mtimeMs) : null

    let baselineState: DiffBaselineState = 'unavailable'
    let baselineExists = false
    let baselineBuf: Buffer | null = null
    let externalConflict = false

    if (opts.source === 'session' && opts.sessionId) {
      const snap = await this.baselines.readBaselineAsync(opts.sessionId, normalized)
      if (snap) {
        baselineState = snap.state
        baselineExists = snap.exists
        baselineBuf = snap.rawBytes
      } else {
        // Never substitute VCS HEAD/BASE as a writable Session Baseline after TTL or missing snapshot
        baselineState = 'unavailable'
        baselineExists = false
        baselineBuf = null
      }
      externalConflict = this.baselines.hasExternalConflict(opts.sessionId, normalized, diskBuf)
      this.baselines.recordObservedDiskContent(opts.sessionId, normalized, diskBuf)
    } else {
      const vcsBuf = await this.vcs.getFileBaseContent(
        projectRoot,
        normalized,
        undefined,
        opts.vcsKind
      )
      if (vcsBuf !== null) {
        baselineState = 'snapshot'
        baselineExists = true
        baselineBuf = vcsBuf
      } else {
        baselineState = 'unavailable'
        baselineExists = false
        baselineBuf = null
      }
    }

    // A file may grow after stat, or an older SVN working copy may not expose BASE size.
    if (opts.maxFullBytes !== undefined && Math.max(diskBuf?.length ?? 0, baselineBuf?.length ?? 0) > opts.maxFullBytes) {
      return summary(baselineState, baselineBuf?.length ?? 0, diskBuf?.length ?? 0)
    }
    const diskDecoded = decodeTextBuffer(diskBuf)
    const baselineDecoded = decodeTextBuffer(baselineBuf)
    const isBinary = isRasterImage || diskDecoded.isBinary || baselineDecoded.isBinary
    const encoding = isRasterImage
      ? 'binary'
      : resolveCombinedEncoding(
          diskBuf,
          diskDecoded.encoding,
          baselineBuf,
          baselineDecoded.encoding
        )
    const isNonUtf8Text = !isBinary && encoding === 'gb18030'
    const diskContent = !isBinary && diskBuf ? diskDecoded.content : ''
    const baselineContent = !isBinary && baselineBuf ? baselineDecoded.content : ''
    const lineEnding = detectLineEnding(diskContent.includes('\n') ? diskContent : baselineContent)
    const hunks = isBinary ? [] : computeDiffHunks(baselineContent, diskContent)
    const canMutate =
      opts.source === 'session' &&
      Boolean(opts.sessionId) &&
      !isBinary &&
      !isNonUtf8Text &&
      (baselineState === 'snapshot' || baselineState === 'confirmed-new')
    const canRevert =
      opts.source === 'session'
        ? canMutate
        : !isBinary && !isNonUtf8Text && baselineState === 'snapshot'
    const canUndo = resolveCanUndo()
    const latestUndoId = resolveLatestUndoId()
    const imageDiff =
      imageMimeType && (!isSvgImage || !isBinary)
        ? buildImageDiffPreview(normalized, baselineBuf, diskBuf)
        : undefined

    return {
      relPath: normalized,
      baselineSource: opts.source,
      baselineState,
      baselineContent,
      diskContent,
      baselineExists,
      diskExists,
      baselineBytes: baselineBuf !== null ? baselineBuf.length : undefined,
      diskBytes: diskBuf !== null ? diskBuf.length : undefined,
      isBinary,
      encoding,
      ...(imageDiff ? { imageDiff } : {}),
      canMutate,
      canRevert,
      diskSha256,
      baselineSha256: sha256Buffer(baselineBuf),
      latestUndoId,
      lineEnding,
      hunks,
      externalConflict,
      canUndo,
      diskMtimeMs
    }
  }

  async acceptHunk(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    hunkIndex: number,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedHunkId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )
    this.verifyMutation(sessionId, projectRoot, normalized, before.view, expectedBaselineSha256)

    checkHunkIndex(before.view, hunkIndex)
    if (expectedHunkId !== undefined && before.view.hunks[hunkIndex].id !== expectedHunkId) throw new Error('目标 Hunk 已改变，请先刷新 Diff 视图。')
    const undoId = crypto.randomUUID()
    const nextBaseline = applyHunkToBaseline(
      before.view.baselineContent,
      before.view.diskContent,
      hunkIndex,
      before.view.hunks
    )
    const noRemainingDiff = nextBaseline === before.view.diskContent
    const status = noRemainingDiff ? 'accepted' : 'modified'
    let afterBaselineBytes: Buffer | null
    if (noRemainingDiff && !before.diskExists) {
      this.baselines.writeBaselineBytes(sessionId, normalized, null, 'accepted')
      afterBaselineBytes = null
    } else {
      const nextBaselineWithBom = withOriginalBom(nextBaseline, before.baselineBytes ?? before.diskBytes)
      this.baselines.writeBaselineContent(sessionId, normalized, nextBaselineWithBom, status)
      afterBaselineBytes = Buffer.from(nextBaselineWithBom, 'utf8')
    }

    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(before.diskBytes),
      afterBaselineSha256: sha256Buffer(afterBaselineBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId }
    })
  }

  async revertHunk(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    hunkIndex: number,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedHunkId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )
    this.verifyMutation(sessionId, projectRoot, normalized, before.view, expectedBaselineSha256)

    checkHunkIndex(before.view, hunkIndex)
    if (expectedHunkId !== undefined && before.view.hunks[hunkIndex].id !== expectedHunkId) throw new Error('目标 Hunk 已改变，请先刷新 Diff 视图。')
    const undoId = crypto.randomUUID()
    const nextDisk = revertHunkOnDisk(
      before.view.baselineContent,
      before.view.diskContent,
      hunkIndex,
      before.view.hunks
    )

    const absPath = resolveSafeProjectPath(projectRoot, normalized)
    assertExactDiskCaseForMutation(projectRoot, normalized)
    let trashPath: string | undefined
    let afterBytes: Buffer | null

    if (!before.baselineExists && nextDisk.length === 0) {
      trashPath = this.baselines.softDeleteToTrash(sessionId, projectRoot, normalized) ?? undefined
      this.baselines.writeBaselineBytes(sessionId, normalized, null, 'reverted')
      this.baselines.recordObservedDiskContent(sessionId, normalized, null)
      afterBytes = null
    } else {
      if (before.diskExists) {
        trashPath = this.baselines.backupFileToSessionTrash(sessionId, projectRoot, normalized) ?? undefined
      }
      const nextBytes = Buffer.from(withOriginalBom(nextDisk, before.diskBytes ?? before.baselineBytes), 'utf8')
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
      await fs.promises.writeFile(absPath, nextBytes)
      this.baselines.recordObservedDiskContent(sessionId, normalized, nextBytes)
      afterBytes = nextBytes
      if (nextDisk === before.view.baselineContent) {
        this.baselines.writeBaselineBytes(
          sessionId,
          normalized,
          before.baselineExists ? before.baselineBytes : null,
          'reverted'
        )
      }
    }

    const afterBaselineBytes = before.baselineExists ? before.baselineBytes : null
    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(afterBytes),
      afterBaselineSha256: sha256Buffer(afterBaselineBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId, trashPath }
    })
  }

  async acceptAll(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedHunkId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )
    this.verifyMutation(sessionId, projectRoot, normalized, before.view, expectedBaselineSha256, expectedHunkId)

    const undoId = crypto.randomUUID()
    const afterBaselineBytes = before.diskExists ? before.diskBytes : null
    this.baselines.writeBaselineBytes(
      sessionId,
      normalized,
      afterBaselineBytes,
      'accepted'
    )

    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(before.diskBytes),
      afterBaselineSha256: sha256Buffer(afterBaselineBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId }
    })
  }

  async revertAll(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedHunkId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )
    this.verifyMutation(sessionId, projectRoot, normalized, before.view, expectedBaselineSha256, expectedHunkId)

    const undoId = crypto.randomUUID()
    const absPath = resolveSafeProjectPath(projectRoot, normalized)
    assertExactDiskCaseForMutation(projectRoot, normalized)
    let trashPath: string | undefined
    let afterBytes: Buffer | null

    if (before.view.baselineState === 'confirmed-new') {
      trashPath = this.baselines.softDeleteToTrash(sessionId, projectRoot, normalized) ?? undefined
      this.baselines.writeBaselineBytes(sessionId, normalized, null, 'reverted')
      this.baselines.recordObservedDiskContent(sessionId, normalized, null)
      afterBytes = null
    } else if (before.baselineBytes !== null) {
      const diskStat = await fs.promises.lstat(absPath).catch(() => undefined)
      if (diskStat && !diskStat.isFile()) {
        throw new Error('目标路径不是普通文件，已禁止全部回撤写回。')
      }
      if (diskStat?.isFile()) {
        trashPath = this.baselines.softDeleteToTrash(sessionId, projectRoot, normalized) ?? undefined
      }
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
      await fs.promises.writeFile(absPath, before.baselineBytes)
      this.baselines.writeBaselineBytes(sessionId, normalized, before.baselineBytes, 'reverted')
      this.baselines.recordObservedDiskContent(sessionId, normalized, before.baselineBytes)
      afterBytes = before.baselineBytes
    } else {
      throw new Error('无可靠 Baseline 字节内容，拒绝执行全部回撤')
    }

    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(afterBytes),
      afterBaselineSha256: sha256Buffer(afterBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId, trashPath }
    })
  }

  async undoAction(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedUndoId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const key = this.stackKey(sessionId, normalized)
    const stack = this.undoStacks.get(key)
    const top = stack?.[stack.length - 1]
    if (!top) {
      const view = await this.getFileDiff(projectRoot, normalized, {
        sessionId,
        source: 'session',
        vcsKind
      })
      return { view }
    }

    if (expectedUndoId !== undefined && top.id !== expectedUndoId) {
      throw new Error('撤销栈已发生其他视图变更，已阻止 Undo 以防误撤其他操作；请先刷新视图。')
    }

    // Verify disk AND baseline STILL match the exact state produced by this Undo entry
    const absPath = resolveSafeProjectPath(projectRoot, normalized)
    const curStat = await fs.promises.lstat(absPath).catch(() => undefined)
    if (curStat && !curStat.isFile()) {
      throw new Error('目标路径不是普通文件，已阻止 Undo。')
    }
    const curBuf = curStat?.isFile() ? await safeReadFileAsync(absPath) : null
    const curSha = sha256Buffer(curBuf)
    if (curSha !== top.afterDiskSha256) {
      throw new Error('检测到外部程序改写了磁盘文件，已阻止 Undo 以防覆盖新改动；请先刷新视图。')
    }
    if (expectedDiskSha256 && curSha !== expectedDiskSha256) {
      throw new Error('检测到外部程序改写了磁盘文件，已阻止 Undo 以防覆盖新改动；请先刷新视图。')
    }

    const curBaseSnap = await this.baselines.readBaselineAsync(sessionId, normalized)
    const curBaseSha = sha256Buffer(curBaseSnap?.rawBytes ?? null)
    if (curBaseSha !== top.afterBaselineSha256) {
      throw new Error('检测到其他视图修改了基线状态，已阻止 Undo 以防误撤其他操作；请先刷新视图。')
    }
    if (expectedBaselineSha256 && curBaseSha !== expectedBaselineSha256) {
      throw new Error('检测到其他视图修改了基线状态，已阻止 Undo 以防误撤其他操作；请先刷新视图。')
    }

    let diskMutated = false
    assertExactDiskCaseForMutation(projectRoot, normalized)
    try {
      if (top.diskExists && top.diskBytes !== null) {
        await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
        await fs.promises.writeFile(absPath, top.diskBytes)
        diskMutated = true
      } else if (curStat?.isFile()) {
        await fs.promises.unlink(absPath)
        diskMutated = true
      }

      this.baselines.writeBaselineBytes(
        sessionId,
        normalized,
        top.baselineExists ? top.baselineBytes : null,
        top.status
      )
    } catch (err) {
      if (diskMutated) {
        try {
          if (curBuf !== null) {
            await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
            await fs.promises.writeFile(absPath, curBuf)
          } else {
            const rollbackStat = await fs.promises.lstat(absPath).catch(() => undefined)
            if (rollbackStat?.isFile()) {
              await fs.promises.unlink(absPath)
            }
          }
        } catch {
          // Best-effort rollback if disk restore failed mid-way; keep undo entry on stack
        }
      }
      throw err
    }

    this.baselines.recordObservedDiskContent(sessionId, normalized, top.diskExists ? top.diskBytes : null)
    const popped = stack!.pop()
    if (popped) {
      this.totalUndoBytes = Math.max(0, this.totalUndoBytes - popped.byteSize)
    }
    if (stack!.length === 0) {
      this.undoStacks.delete(key)
    }

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId: top.id }
    })
  }

  async revertVcsHunk(
    projectRoot: string,
    relPath: string,
    hunkIndex: number,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedHunkId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized, absPath } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const before = await this.requireRevertableVcsBaseline(
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256,
      expectedBaselineSha256
    )

    checkHunkIndex(before.view, hunkIndex)
    if (expectedHunkId !== undefined && before.view.hunks[hunkIndex].id !== expectedHunkId) {
      throw new Error('目标 Hunk 已改变，请先刷新 Diff 视图。')
    }

    const undoId = crypto.randomUUID()
    const nextDisk = revertHunkOnDisk(
      before.view.baselineContent,
      before.view.diskContent,
      hunkIndex,
      before.view.hunks
    )
    const nextBytes = Buffer.from(
      withOriginalBom(nextDisk, before.diskBytes ?? before.baselineBytes),
      'utf8'
    )

    // Re-verify disk content AFTER async VCS base fetch to eliminate TOCTOU overwrite of external edits
    const latestStat = await fs.promises.lstat(absPath).catch(() => undefined)
    if (latestStat && !latestStat.isFile()) {
      throw new Error('目标路径不是普通文件，已禁止回撤写回。')
    }
    const latestBuf = latestStat?.isFile() ? await safeReadFileAsync(absPath) : null
    if (sha256Buffer(latestBuf) !== before.view.diskSha256) {
      throw new Error('磁盘文件在回撤准备期间被外部修改，已阻止写回以防覆盖新改动；请先刷新 Diff 视图。')
    }

    assertExactDiskCaseForMutation(projectRoot, normalized)
    const trashPath = before.diskExists
      ? (this.baselines.backupFileToVcsTrash(projectRoot, normalized) ?? undefined)
      : undefined
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
    await fs.promises.writeFile(absPath, nextBytes)

    this.pushVcsUndo(projectRoot, normalized, {
      id: undoId,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(nextBytes),
      baselineSha256: before.baselineSha256
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      source: 'vcs',
      vcsKind
    })
    return { view, undoId, trashPath }
    })
  }

  async revertAllVcs(
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedHunkId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized, absPath } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const before = await this.requireRevertableVcsBaseline(
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256,
      expectedBaselineSha256
    )

    if (expectedHunkId !== undefined && !before.view.hunks.some((h) => h.id === expectedHunkId)) {
      throw new Error('目标 Hunk 已改变，请先刷新 Diff 视图。')
    }

    const undoId = crypto.randomUUID()

    // Re-verify disk content AFTER async VCS base fetch to eliminate TOCTOU overwrite of external edits
    const latestStat = await fs.promises.lstat(absPath).catch(() => undefined)
    if (latestStat && !latestStat.isFile()) {
      throw new Error('目标路径不是普通文件，已禁止全部回撤写回。')
    }
    const latestBuf = latestStat?.isFile() ? await safeReadFileAsync(absPath) : null
    if (sha256Buffer(latestBuf) !== before.view.diskSha256) {
      throw new Error('磁盘文件在回撤准备期间被外部修改，已阻止写回以防覆盖新改动；请先刷新 Diff 视图。')
    }

    assertExactDiskCaseForMutation(projectRoot, normalized)
    const trashPath = before.diskExists
      ? (this.baselines.backupFileToVcsTrash(projectRoot, normalized) ?? undefined)
      : undefined
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
    await fs.promises.writeFile(absPath, before.baselineBytes)

    this.pushVcsUndo(projectRoot, normalized, {
      id: undoId,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(before.baselineBytes),
      baselineSha256: before.baselineSha256
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      source: 'vcs',
      vcsKind
    })
    return { view, undoId, trashPath }
    })
  }

  async undoVcsAction(
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string,
    expectedUndoId?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized, absPath } = resolveProjectFile(projectRoot, relPath)
    return this.withFileMutationLock(projectRoot, normalized, async () => {
    const key = this.vcsStackKey(projectRoot, normalized)
    const stack = this.vcsUndoStacks.get(key)
    const top = stack?.[stack.length - 1]
    if (!top) {
      const view = await this.getFileDiff(projectRoot, normalized, {
        source: 'vcs',
        vcsKind
      })
      return { view }
    }

    if (expectedUndoId !== undefined && top.id !== expectedUndoId) {
      throw new Error('撤销栈已发生其他视图变更，已阻止 Undo 以防误撤其他操作；请先刷新视图。')
    }

    const assertDiskMatches = async (): Promise<fs.Stats | undefined> => {
      const stat = await fs.promises.lstat(absPath).catch(() => undefined)
      if (stat && !stat.isFile()) {
        throw new Error('目标路径不是普通文件，已阻止 Undo。')
      }
      const buf = stat?.isFile() ? await safeReadFileAsync(absPath) : null
      const sha = sha256Buffer(buf)
      if (sha !== top.afterDiskSha256) {
        throw new Error('检测到外部程序改写了磁盘文件，已阻止 Undo 以防覆盖新改动；请先刷新视图。')
      }
      if (expectedDiskSha256 && sha !== expectedDiskSha256) {
        throw new Error('检测到外部程序改写了磁盘文件，已阻止 Undo 以防覆盖新改动；请先刷新视图。')
      }
      return stat
    }

    await assertDiskMatches()

    if (expectedBaselineSha256 !== undefined) {
      const vcsBuf = await this.vcs.getFileBaseContent(projectRoot, normalized, undefined, vcsKind)
      const curBaseSha = sha256Buffer(vcsBuf)
      if (curBaseSha !== expectedBaselineSha256) {
        throw new Error('检测到 VCS 基线已改变，已阻止 Undo；请先刷新视图。')
      }
    }

    // Re-verify disk content AFTER async VCS check to eliminate TOCTOU overwrite of external edits
    const latestStat = await assertDiskMatches()

    assertExactDiskCaseForMutation(projectRoot, normalized)
    if (top.diskExists && top.diskBytes !== null) {
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
      await fs.promises.writeFile(absPath, top.diskBytes)
    } else if (latestStat?.isFile()) {
      await fs.promises.unlink(absPath)
    }

    const popped = stack!.pop()
    if (popped) {
      this.totalUndoBytes = Math.max(0, this.totalUndoBytes - popped.byteSize)
    }
    if (stack!.length === 0) {
      this.vcsUndoStacks.delete(key)
    }

    const view = await this.getFileDiff(projectRoot, normalized, {
      source: 'vcs',
      vcsKind
    })
    return { view, undoId: top.id }
    })
  }

  private async requireRevertableVcsBaseline(
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string,
    expectedBaselineSha256?: string
  ): Promise<{
    view: FileDiffView
    baselineBytes: Buffer
    baselineSha256: string
    diskExists: boolean
    diskBytes: Buffer | null
  }> {
    const absPath = resolveSafeProjectPath(projectRoot, relPath)
    const diskStat = await fs.promises.lstat(absPath).catch(() => undefined)
    if (diskStat && !diskStat.isFile()) {
      throw new Error('目标路径不是普通文件，已禁止回撤写回。')
    }
    const diskExists = diskStat?.isFile() === true
    const diskBytes = diskExists ? await safeReadFileAsync(absPath) : null
    const diskSha256 = sha256Buffer(diskBytes)

    if (expectedDiskSha256 && diskSha256 !== expectedDiskSha256) {
      throw new Error('磁盘文件已发生外部变更，请先刷新 Diff 视图后再执行回撤操作。')
    }

    const vcsBuf = await this.vcs.getFileBaseContent(projectRoot, relPath, undefined, vcsKind)
    if (vcsBuf === null) {
      throw new Error(
        '当前文件缺少可靠的 VCS HEAD/BASE 基线快照，已禁止回撤以防误删或覆盖本地修改。'
      )
    }
    const baselineSha256 = sha256Buffer(vcsBuf)
    if (expectedBaselineSha256 !== undefined && expectedBaselineSha256 !== baselineSha256) {
      throw new Error('VCS 基线已改变，请先刷新 Diff 视图。')
    }

    const diskDecoded = decodeTextBuffer(diskBytes)
    const vcsDecoded = decodeTextBuffer(vcsBuf)
    const isBinary = diskDecoded.isBinary || vcsDecoded.isBinary
    const encoding = resolveCombinedEncoding(
      diskBytes,
      diskDecoded.encoding,
      vcsBuf,
      vcsDecoded.encoding
    )
    if (isBinary) {
      throw new Error('二进制或非 UTF-8 文件不支持文本逐块 Diff 回撤操作。')
    }
    if (encoding === 'gb18030') {
      throw new Error('检测到非 UTF-8 编码（GB18030），为防止破坏原文件编码，暂不支持文本逐块 Diff 回撤操作。')
    }

    const diskContent = diskBytes ? diskDecoded.content : ''
    const baselineContent = vcsDecoded.content
    const lineEnding = detectLineEnding(diskContent.includes('\n') ? diskContent : baselineContent)
    const hunks = computeDiffHunks(baselineContent, diskContent)

    const view: FileDiffView = {
      relPath,
      baselineSource: 'vcs',
      baselineState: 'snapshot',
      baselineContent,
      diskContent,
      baselineExists: true,
      diskExists,
      isBinary: false,
      encoding,
      canMutate: false,
      canRevert: true,
      diskSha256,
      baselineSha256,
      latestUndoId: this.latestUndoIdVcs(projectRoot, relPath),
      lineEnding,
      hunks,
      externalConflict: false,
      canUndo: this.canUndoVcs(projectRoot, relPath),
      diskMtimeMs: diskStat ? Math.round(diskStat.mtimeMs) : null
    }

    return {
      view,
      baselineBytes: vcsBuf,
      baselineSha256,
      diskExists,
      diskBytes
    }
  }

  private verifyMutation(sessionId: string, root: string, relPath: string, view: FileDiffView, expectedBaseline?: string, expectedHunkId?: string): void {
    if (expectedHunkId !== undefined && !view.hunks.some(h => h.id === expectedHunkId)) throw new Error('目标 Hunk 已改变，请先刷新 Diff 视图。')
    const disk = resolveSafeProjectPath(root, relPath)
    const diskStat = fs.lstatSync(disk, { throwIfNoEntry: false })
    if (diskStat && !diskStat.isFile()) {
      throw new Error('目标路径不是普通文件，已禁止 Diff 变更操作。')
    }
    const snapshot = this.baselines.readBaseline(sessionId, relPath)
    if (!snapshot || snapshot.state !== view.baselineState ||
        sha256Buffer(snapshot.rawBytes) !== (expectedBaseline ?? view.baselineSha256) ||
        (expectedBaseline !== undefined && expectedBaseline !== view.baselineSha256) ||
        sha256Buffer(diskStat?.isFile() ? fs.readFileSync(disk) : null) !== view.diskSha256) {
      throw new Error('磁盘或基线已改变，请先刷新 Diff 视图。')
    }
  }

  private async requireMutableSessionBaseline(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string
  ): Promise<{
    view: FileDiffView
    baselineExists: boolean
    baselineBytes: Buffer | null
    diskExists: boolean
    diskBytes: Buffer | null
  }> {
    const absPath = resolveSafeProjectPath(projectRoot, relPath)
    const diskStat = fs.lstatSync(absPath, { throwIfNoEntry: false })
    if (diskStat && !diskStat.isFile()) {
      throw new Error('目标路径不是普通文件，已禁止逐块 Diff 操作。')
    }
    const diskExists = diskStat?.isFile() === true
    const diskBytes = diskExists ? fs.readFileSync(absPath) : null
    const currentSha = sha256Buffer(diskBytes)

    if (expectedDiskSha256 && currentSha !== expectedDiskSha256) {
      throw new Error('磁盘文件已发生外部变更，请先刷新 Diff 视图后再执行逐块操作。')
    }

    // Strictly require an existing Session Baseline; NEVER materialize VCS HEAD/BASE as writable Session Baseline
    const snap = this.baselines.readBaseline(sessionId, relPath)
    if (!snap || snap.state === 'unavailable') {
      throw new Error(
        '当前文件缺少可靠的 Session Baseline 快照（未捕获或已过期清理），已禁止回撤以防误删或覆盖本地修改。'
      )
    }

    const view = await this.getFileDiff(projectRoot, relPath, {
      sessionId,
      source: 'session',
      vcsKind
    })
    if (view.isBinary) {
      throw new Error('二进制或非 UTF-8 文件不支持文本逐块 Diff 写回操作。')
    }
    if (view.encoding === 'gb18030') {
      throw new Error('检测到非 UTF-8 编码（GB18030），为防止破坏原文件编码，暂不支持文本逐块 Diff 写回操作。')
    }

    return {
      view,
      baselineExists: snap.exists,
      baselineBytes: snap.rawBytes,
      diskExists,
      diskBytes
    }
  }
}

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  DiffBaselineSource,
  DiffBaselineState,
  DiffMutationResult,
  FileDiffSummary,
  FileDiffView,
  VcsKind
} from '@shared/types'
import {
  detectLineEnding,
  hasUtf8Bom,
  normalizeRelPath,
  resolveProjectFile,
  resolveSafeProjectPath,
  stripUtf8Bom
} from '../files/FileTreeService'
import type { VcsService } from '../vcs/VcsService'
import type { BaselineManager } from './BaselineManager'
import { applyHunkToBaseline, computeDiffHunks, revertHunkOnDisk } from './hunkPatch'

interface UndoSnapshot {
  id: string
  baselineExists: boolean
  baselineBytes: Buffer | null
  diskExists: boolean
  diskBytes: Buffer | null
  afterDiskSha256: string
  status: 'modified' | 'added' | 'deleted' | 'accepted' | 'reverted'
}

function isLikelyBinaryBuffer(buf: Buffer | null): boolean {
  if (!buf) return false
  const len = Math.min(buf.length, 8000)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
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

export class DiffService {
  private readonly undoStacks = new Map<string, UndoSnapshot[]>()
  private readonly maxUndoDepth = 30

  constructor(
    private readonly baselines: BaselineManager,
    private readonly vcs: VcsService
  ) {}

  private stackKey(sessionId: string, relPath: string): string {
    return `${sessionId}::${normalizeRelPath(relPath)}`
  }

  private pushUndo(sessionId: string, relPath: string, snap: UndoSnapshot): void {
    const key = this.stackKey(sessionId, relPath)
    const stack = this.undoStacks.get(key) ?? []
    stack.push(snap)
    if (stack.length > this.maxUndoDepth) {
      stack.splice(0, stack.length - this.maxUndoDepth)
    }
    this.undoStacks.set(key, stack)
  }

  private canUndo(sessionId: string | null | undefined, relPath: string): boolean {
    if (!sessionId) return false
    const stack = this.undoStacks.get(this.stackKey(sessionId, relPath))
    return Boolean(stack && stack.length > 0)
  }

  captureBaseline(sessionId: string, projectRoot: string, relPath: string): void {
    this.baselines.captureIfMissing(sessionId, projectRoot, relPath)
  }

  listSessionDiffs(sessionId: string, projectRoot: string): FileDiffSummary[] {
    const records = this.baselines.listBaselines(sessionId)
    return records.map((rec) => {
      const snap = this.baselines.readBaseline(sessionId, rec.relPath)
      const baselineContent = snap?.state === 'snapshot' ? snap.content : ''
      const absPath = resolveSafeProjectPath(projectRoot, rec.relPath)
      const diskExists = fs.existsSync(absPath) && fs.statSync(absPath).isFile()
      const diskBuf = diskExists ? fs.readFileSync(absPath) : null
      const diskContent = diskBuf && !isLikelyBinaryBuffer(diskBuf) ? diskBuf.toString('utf8') : ''
      const binary = isLikelyBinaryBuffer(diskBuf) || isLikelyBinaryBuffer(snap?.rawBytes ?? null)
      const hunks = binary ? [] : computeDiffHunks(baselineContent, diskContent)
      const addedLineCount = hunks.reduce((sum, h) => sum + h.addedLines.length, 0)
      const removedLineCount = hunks.reduce((sum, h) => sum + h.removedLines.length, 0)
      const externalConflict = this.baselines.hasExternalConflict(sessionId, rec.relPath, diskBuf)

      return {
        relPath: rec.relPath,
        status: rec.status,
        hasBaseline: snap?.state === 'snapshot' || snap?.state === 'confirmed-new',
        externalConflict,
        hunkCount: hunks.length,
        addedLineCount,
        removedLineCount,
        updatedAt: rec.updatedAt
      }
    })
  }

  async getFileDiff(
    projectRoot: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource; vcsKind?: VcsKind }
  ): Promise<FileDiffView> {
    const { relPath: normalized, absPath } = resolveProjectFile(projectRoot, relPath)
    const diskExists = fs.existsSync(absPath) && fs.statSync(absPath).isFile()
    const diskBuf = diskExists ? fs.readFileSync(absPath) : null
    const diskSha256 = sha256Buffer(diskBuf)
    const diskMtimeMs = diskExists ? fs.statSync(absPath).mtimeMs : null

    let baselineState: DiffBaselineState = 'unavailable'
    let baselineExists = false
    let baselineBuf: Buffer | null = null
    let externalConflict = false

    if (opts.source === 'session' && opts.sessionId) {
      const snap = this.baselines.readBaseline(opts.sessionId, normalized)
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

    const isBinary = isLikelyBinaryBuffer(diskBuf) || isLikelyBinaryBuffer(baselineBuf)
    const diskContent = !isBinary && diskBuf ? stripUtf8Bom(diskBuf.toString('utf8')) : ''
    const baselineContent = !isBinary && baselineBuf ? stripUtf8Bom(baselineBuf.toString('utf8')) : ''
    const lineEnding = detectLineEnding(diskContent.includes('\n') ? diskContent : baselineContent)
    const hunks = isBinary ? [] : computeDiffHunks(baselineContent, diskContent)
    const canMutate =
      opts.source === 'session' &&
      Boolean(opts.sessionId) &&
      !isBinary &&
      (baselineState === 'snapshot' || baselineState === 'confirmed-new')

    return {
      relPath: normalized,
      baselineSource: opts.source,
      baselineState,
      baselineContent,
      diskContent,
      baselineExists,
      diskExists,
      isBinary,
      canMutate,
      diskSha256,
      lineEnding,
      hunks,
      externalConflict,
      canUndo: this.canUndo(opts.sessionId, normalized),
      diskMtimeMs
    }
  }

  async acceptHunk(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    hunkIndex: number,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )

    checkHunkIndex(before.view, hunkIndex)
    const undoId = crypto.randomUUID()
    const nextBaseline = applyHunkToBaseline(
      before.view.baselineContent,
      before.view.diskContent,
      hunkIndex,
      before.view.baselineContent.includes('\n') ? detectLineEnding(before.view.baselineContent) : before.view.lineEnding
    )
    const remaining = computeDiffHunks(nextBaseline, before.view.diskContent)
    const status = remaining.length === 0 ? 'accepted' : 'modified'
    this.baselines.writeBaselineContent(sessionId, normalized,
      withOriginalBom(nextBaseline, before.baselineBytes ?? before.diskBytes), status)

    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(before.diskBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId }
  }

  async revertHunk(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    hunkIndex: number,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )

    checkHunkIndex(before.view, hunkIndex)
    const undoId = crypto.randomUUID()
    const nextDisk = revertHunkOnDisk(
      before.view.baselineContent,
      before.view.diskContent,
      hunkIndex,
      before.view.lineEnding
    )

    const absPath = resolveSafeProjectPath(projectRoot, normalized)
    let trashPath: string | undefined
    let afterBytes: Buffer | null

    if (!before.baselineExists && nextDisk.length === 0) {
      trashPath = this.baselines.softDeleteToTrash(sessionId, projectRoot, normalized) ?? undefined
      this.baselines.writeBaselineBytes(sessionId, normalized, null, 'reverted')
      this.baselines.recordObservedDiskContent(sessionId, normalized, null)
      afterBytes = null
    } else {
      const nextBytes = Buffer.from(withOriginalBom(nextDisk, before.diskBytes ?? before.baselineBytes), 'utf8')
      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, nextBytes)
      this.baselines.recordObservedDiskContent(sessionId, normalized, nextBytes)
      afterBytes = nextBytes
      const remaining = computeDiffHunks(before.view.baselineContent, nextDisk)
      if (remaining.length === 0) {
        this.baselines.writeBaselineBytes(
          sessionId,
          normalized,
          before.baselineExists ? before.baselineBytes : null,
          'reverted'
        )
      }
    }

    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(afterBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId, trashPath }
  }

  async acceptAll(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )

    const undoId = crypto.randomUUID()
    this.baselines.writeBaselineBytes(
      sessionId,
      normalized,
      before.diskExists ? before.diskBytes : null,
      'accepted'
    )

    this.pushUndo(sessionId, normalized, {
      id: undoId,
      baselineExists: before.baselineExists,
      baselineBytes: before.baselineBytes,
      diskExists: before.diskExists,
      diskBytes: before.diskBytes,
      afterDiskSha256: sha256Buffer(before.diskBytes),
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId }
  }

  async revertAll(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
    const before = await this.requireMutableSessionBaseline(
      sessionId,
      projectRoot,
      normalized,
      vcsKind,
      expectedDiskSha256
    )

    const undoId = crypto.randomUUID()
    const absPath = resolveSafeProjectPath(projectRoot, normalized)
    let trashPath: string | undefined
    let afterBytes: Buffer | null

    if (before.view.baselineState === 'confirmed-new') {
      trashPath = this.baselines.softDeleteToTrash(sessionId, projectRoot, normalized) ?? undefined
      this.baselines.writeBaselineBytes(sessionId, normalized, null, 'reverted')
      this.baselines.recordObservedDiskContent(sessionId, normalized, null)
      afterBytes = null
    } else if (before.baselineBytes !== null) {
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        trashPath = this.baselines.softDeleteToTrash(sessionId, projectRoot, normalized) ?? undefined
      }
      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, before.baselineBytes)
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
      status: before.baselineExists ? 'modified' : 'added'
    })

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId, trashPath }
  }

  async undoAction(
    sessionId: string,
    projectRoot: string,
    relPath: string,
    vcsKind?: VcsKind,
    expectedDiskSha256?: string
  ): Promise<DiffMutationResult> {
    const { relPath: normalized } = resolveProjectFile(projectRoot, relPath)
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

    // Verify disk STILL matches the exact state produced by this Undo entry (blocks Action->ExternalEdit->Refresh->Undo)
    const absPath = resolveSafeProjectPath(projectRoot, normalized)
    const curBuf = fs.existsSync(absPath) && fs.statSync(absPath).isFile() ? fs.readFileSync(absPath) : null
    const curSha = sha256Buffer(curBuf)
    if (curSha !== top.afterDiskSha256) {
      throw new Error('检测到外部程序改写了磁盘文件，已阻止 Undo 以防覆盖新改动；请先刷新视图。')
    }
    if (expectedDiskSha256 && curSha !== expectedDiskSha256) {
      throw new Error('检测到外部程序改写了磁盘文件，已阻止 Undo 以防覆盖新改动；请先刷新视图。')
    }

    stack!.pop()

    if (top.diskExists && top.diskBytes !== null) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, top.diskBytes)
      this.baselines.recordObservedDiskContent(sessionId, normalized, top.diskBytes)
    } else if (fs.existsSync(absPath)) {
      fs.unlinkSync(absPath)
      this.baselines.recordObservedDiskContent(sessionId, normalized, null)
    }

    this.baselines.writeBaselineBytes(
      sessionId,
      normalized,
      top.baselineExists ? top.baselineBytes : null,
      top.status
    )

    const view = await this.getFileDiff(projectRoot, normalized, {
      sessionId,
      source: 'session',
      vcsKind
    })
    return { view, undoId: top.id }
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
    const diskExists = fs.existsSync(absPath) && fs.statSync(absPath).isFile()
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
      throw new Error('二进制文件不支持文本逐块 Diff 写回操作。')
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

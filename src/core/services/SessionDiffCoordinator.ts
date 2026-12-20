import type {
  DiffBaselineSource,
  DiffMutationResult,
  FileDiffSummary,
  FileDiffView,
  Project,
  Session,
  VcsBlameLine,
  VcsCommit,
  VcsDiscardResult,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import type { BaselineManager } from '../diff/BaselineManager'
import type { DiffService } from '../diff/DiffService'
import type { TurnBaselineTracker } from '../diff/TurnBaselineTracker'
import type { VcsService } from '../vcs/VcsService'

export type ClosingBaselineEntry = {
  turnToken?: string
  promise: Promise<void>
}

export type SessionDiffMutationOptions = {
  expectedProjectId?: string
  expectedDiskSha256?: string
  expectedBaselineSha256?: string
  expectedHunkId?: string
}

export type SessionUndoDiffOptions = {
  expectedProjectId?: string
  expectedDiskSha256?: string
  expectedBaselineSha256?: string
  expectedUndoId?: string
}

export type VcsDiffMutationOptions = {
  expectedDiskSha256?: string
  expectedBaselineSha256?: string
  expectedHunkId?: string
  worktreePath?: string | null
}

export type VcsUndoDiffOptions = {
  expectedDiskSha256?: string
  expectedBaselineSha256?: string
  expectedUndoId?: string
  worktreePath?: string | null
}

export interface SessionDiffCoordinatorDeps {
  repo: PatchbayRepository
  vcs: VcsService
  baselines: BaselineManager
  diff: DiffService
  turnBaselines: TurnBaselineTracker
  closingBaselines: Map<string, ClosingBaselineEntry>
  isDbClosed: () => boolean
  isDisposing: () => boolean
  requireProject: (projectId: string) => Project
  resolveSessionWorkRoot?: (session: Session, project: Project) => Promise<string>
  resolveValidatedProjectWorkRoot?: (
    project: Project,
    worktreePath?: string | null
  ) => Promise<string>
}

/**
 * Internal collaborator of PatchbayCore owning turn baseline finalization,
 * interrupted-turn async diff preservation, cross-project ownership guards,
 * and delegated DiffService / VcsService transactions.
 * Does NOT split DiffService internal transaction invariants.
 */
export class SessionDiffCoordinator {
  constructor(private readonly deps: SessionDiffCoordinatorDeps) {}

  // ---------------- Turn Baseline Coordination ----------------

  getClosingBaseline(sessionId: string): ClosingBaselineEntry | undefined {
    return this.deps.closingBaselines.get(sessionId)
  }

  finalizeTurnBaselines(
    sessionId: string,
    opts?: { interrupted?: boolean; turnToken?: string }
  ): Promise<void> {
    if (this.deps.isDbClosed() || this.deps.isDisposing()) {
      return Promise.resolve()
    }
    const turnToken = opts?.turnToken
    const existing = this.deps.closingBaselines.get(sessionId)
    if (turnToken !== undefined) {
      const matchesExisting = existing !== undefined && existing.turnToken === turnToken
      if (!matchesExisting && !this.deps.turnBaselines.hasActiveTurnToken(sessionId, turnToken)) {
        // Delayed cleanup from an earlier turn that was already finalized or replaced by a newer turn.
        return Promise.resolve()
      }
    }
    if (opts?.interrupted) {
      this.deps.turnBaselines.markInterrupted(sessionId, turnToken)
    }
    if (existing && (turnToken === undefined || existing.turnToken === turnToken)) {
      if (!opts?.interrupted) return existing.promise
      const entry: ClosingBaselineEntry = {
        turnToken: existing.turnToken ?? turnToken,
        promise: Promise.resolve()
      }
      entry.promise = existing.promise
        .catch(() => {})
        .then(() => {
          if (this.deps.isDbClosed() || this.deps.isDisposing()) return
          return this.deps.turnBaselines.discover(sessionId, {
            allowUnverifiedFallback: true,
            turnToken: entry.turnToken
          })
        })
        .finally(() => {
          if (this.deps.closingBaselines.get(sessionId) === entry) {
            this.deps.closingBaselines.delete(sessionId)
            this.deps.turnBaselines.end(sessionId, entry.turnToken)
          }
        })
      this.deps.closingBaselines.set(sessionId, entry)
      void entry.promise.catch(() => {})
      return entry.promise
    }
    const entry: ClosingBaselineEntry = {
      turnToken,
      promise: Promise.resolve()
    }
    entry.promise = Promise.resolve()
      .then(() => {
        if (this.deps.isDbClosed() || this.deps.isDisposing()) return
        return this.deps.turnBaselines.discover(sessionId, {
          allowUnverifiedFallback: Boolean(opts?.interrupted),
          turnToken
        })
      })
      .finally(() => {
        if (this.deps.closingBaselines.get(sessionId) === entry) {
          this.deps.closingBaselines.delete(sessionId)
          this.deps.turnBaselines.end(sessionId, turnToken)
        }
      })
    this.deps.closingBaselines.set(sessionId, entry)
    void entry.promise.catch(() => {})
    return entry.promise
  }

  abortSessionBaselinesForDelete(sessionId: string): void {
    this.deps.closingBaselines.delete(sessionId)
    this.deps.turnBaselines.end(sessionId)
  }

  clearSessionArtifacts(sessionId: string): void {
    this.deps.diff.clearSession(sessionId)
    this.deps.baselines.clearSession(sessionId)
  }

  clearSessionUndoAndTurnState(sessionId: string): void {
    this.deps.diff.clearSession(sessionId)
    this.deps.closingBaselines.delete(sessionId)
    this.deps.turnBaselines.end(sessionId)
  }

  clearProject(rootPath: string): void {
    this.deps.diff.clearProject(rootPath)
  }

  async drainAndClearOnDispose(timeoutMs = 2000): Promise<void> {
    // Drain any in-flight baseline finalizations before closing SQLite (bounded timeout so shutdown never hangs)
    const pendingBaselines = [...this.deps.closingBaselines.values()].map((entry) => entry.promise)
    if (pendingBaselines.length > 0) {
      await Promise.race([
        Promise.allSettled(pendingBaselines),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        })
      ])
    }
    this.clearAllState()
  }

  clearAllState(): void {
    this.deps.closingBaselines.clear()
    this.deps.turnBaselines.dispose()
    this.deps.diff.clearAll()
    this.deps.baselines.clearAll()
  }

  // ---------------- Full-File Inline Diff & Baseline ----------------

  private async resolveSessionRoot(session: Session, project: Project): Promise<string> {
    if (!session.worktreePath?.trim() || !this.deps.resolveSessionWorkRoot) {
      return project.rootPath
    }
    return this.deps.resolveSessionWorkRoot(session, project)
  }

  private async resolveProjectRoot(
    project: Project,
    worktreePath?: string | null
  ): Promise<string> {
    if (!worktreePath?.trim() || !this.deps.resolveValidatedProjectWorkRoot) {
      return project.rootPath
    }
    return this.deps.resolveValidatedProjectWorkRoot(project, worktreePath)
  }

  listSessionDiffs(sessionId: string): FileDiffSummary[] | Promise<FileDiffSummary[]> {
    const session = this.deps.repo.getSession(sessionId)
    if (!session) return []
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) return []
    const pending =
      this.deps.closingBaselines.get(sessionId)?.promise ??
      this.deps.turnBaselines.discover(sessionId)
    const listWithRoot = (rootPath: string) =>
      !this.deps.isDbClosed() && this.deps.repo.getSession(sessionId)
        ? this.deps.diff.listSessionDiffs(sessionId, rootPath)
        : []
    if (session.worktreePath?.trim() && this.deps.resolveSessionWorkRoot) {
      return Promise.all([pending, this.resolveSessionRoot(session, project)]).then(([, root]) =>
        listWithRoot(root)
      )
    }
    return pending ? pending.then(() => listWithRoot(project.rootPath)) : listWithRoot(project.rootPath)
  }

  async listSessionDiffsAsync(sessionId: string): Promise<FileDiffSummary[]> {
    const session = this.deps.repo.getSession(sessionId)
    if (!session) return []
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) return []
    const [pending, effectiveRoot] = await Promise.all([
      this.deps.closingBaselines.get(sessionId)?.promise ??
        this.deps.turnBaselines.discover(sessionId),
      this.resolveSessionRoot(session, project)
    ])
    void pending
    if (this.deps.isDbClosed() || !this.deps.repo.getSession(sessionId)) {
      return []
    }
    return this.deps.diff.listSessionDiffsAsync(
      sessionId,
      effectiveRoot,
      () => this.deps.isDbClosed() || !this.deps.repo.getSession(sessionId)
    )
  }

  async getFileDiff(
    projectId: string,
    relPath: string,
    opts: {
      sessionId?: string | null
      source: DiffBaselineSource
      maxFullBytes?: number
      worktreePath?: string | null
    }
  ): Promise<FileDiffView> {
    const project = this.deps.requireProject(projectId)
    let session: Session | null = null
    if (opts.sessionId) {
      session = this.deps.repo.getSession(opts.sessionId)
      if (!session || session.projectId !== projectId) {
        throw new Error(
          `跨项目读取 Diff 已拦截：会话 ${opts.sessionId} 不属于项目 ${projectId}`
        )
      }
    }
    const effectiveRoot =
      opts.source === 'session' && session
        ? await this.resolveSessionRoot(session, project)
        : opts.worktreePath !== undefined
          ? await this.resolveProjectRoot(project, opts.worktreePath)
          : session
            ? await this.resolveSessionRoot(session, project)
            : project.rootPath
    return this.deps.diff.getFileDiff(effectiveRoot, relPath, {
      sessionId: opts.sessionId,
      source: opts.source,
      maxFullBytes: opts.maxFullBytes,
      vcsKind: project.vcsType
    })
  }

  captureBaseline(sessionId: string, relPath: string): void | Promise<void> {
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    const project = this.deps.requireProject(session.projectId)
    if (session.worktreePath?.trim() && this.deps.resolveSessionWorkRoot) {
      return this.resolveSessionRoot(session, project).then((root) => {
        if (!this.deps.isDbClosed() && this.deps.repo.getSession(sessionId)) {
          this.deps.diff.captureBaseline(sessionId, root, relPath)
        }
      })
    }
    this.deps.diff.captureBaseline(sessionId, project.rootPath, relPath)
  }

  private requireSessionAndOwnedProject(
    sessionId: string,
    expectedProjectId?: string
  ): { session: Session; project: Project } {
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    if (expectedProjectId && session.projectId !== expectedProjectId) {
      throw new Error(
        `跨项目操作已拦截：会话 ${sessionId} 归属项目 ${session.projectId}，与当前工作台项目 ${expectedProjectId} 不一致`
      )
    }
    const project = this.deps.requireProject(session.projectId)
    return { session, project }
  }

  async acceptDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    const { session, project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    const effectiveRoot = await this.resolveSessionRoot(session, project)
    return this.deps.diff.acceptHunk(
      sessionId,
      effectiveRoot,
      relPath,
      hunkIndex,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async revertDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    const { session, project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    const effectiveRoot = await this.resolveSessionRoot(session, project)
    return this.deps.diff.revertHunk(
      sessionId,
      effectiveRoot,
      relPath,
      hunkIndex,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async acceptAllDiff(
    sessionId: string,
    relPath: string,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    const { session, project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    const effectiveRoot = await this.resolveSessionRoot(session, project)
    return this.deps.diff.acceptAll(
      sessionId,
      effectiveRoot,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async revertAllDiff(
    sessionId: string,
    relPath: string,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    const { session, project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    const effectiveRoot = await this.resolveSessionRoot(session, project)
    return this.deps.diff.revertAll(
      sessionId,
      effectiveRoot,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async undoDiffAction(
    sessionId: string,
    relPath: string,
    opts?: SessionUndoDiffOptions
  ): Promise<DiffMutationResult> {
    const { session, project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    const effectiveRoot = await this.resolveSessionRoot(session, project)
    return this.deps.diff.undoAction(
      sessionId,
      effectiveRoot,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedUndoId
    )
  }

  async revertVcsDiffHunk(
    projectId: string,
    relPath: string,
    hunkIndex: number,
    opts?: VcsDiffMutationOptions
  ): Promise<DiffMutationResult> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, opts?.worktreePath)
    return this.deps.diff.revertVcsHunk(
      effectiveRoot,
      relPath,
      hunkIndex,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async revertAllVcsDiff(
    projectId: string,
    relPath: string,
    opts?: VcsDiffMutationOptions
  ): Promise<DiffMutationResult> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, opts?.worktreePath)
    return this.deps.diff.revertAllVcs(
      effectiveRoot,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async undoVcsDiffAction(
    projectId: string,
    relPath: string,
    opts?: VcsUndoDiffOptions
  ): Promise<DiffMutationResult> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, opts?.worktreePath)
    return this.deps.diff.undoVcsAction(
      effectiveRoot,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedUndoId
    )
  }

  // ---------------- Unified VCS (Git & SVN) ----------------

  getVcsKind(projectId: string): VcsKind {
    const project = this.deps.requireProject(projectId)
    const detected = this.deps.vcs.detectKind(project.rootPath)
    if (detected !== project.vcsType) {
      this.deps.repo.updateProject(projectId, { vcsType: detected })
    }
    return detected
  }

  async getVcsStatus(projectId: string, worktreePath?: string | null): Promise<VcsFileStatus[]> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    return this.deps.vcs.getStatus(effectiveRoot, project.vcsType)
  }

  async getVcsBranch(projectId: string, worktreePath?: string | null): Promise<string | null> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    return this.deps.vcs.getBranch(effectiveRoot, project.vcsType)
  }

  async getVcsLog(
    projectId: string,
    opts: { limit: number; filePath?: string; offset?: number; worktreePath?: string | null }
  ): Promise<VcsCommit[]> {
    const project = this.deps.requireProject(projectId)
    const { worktreePath, ...logOpts } = opts
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    return this.deps.vcs.getLog(effectiveRoot, logOpts, project.vcsType)
  }

  async getVcsCommitDiff(
    projectId: string,
    rev: string,
    worktreePath?: string | null
  ): Promise<VcsFileDiff[]> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    return this.deps.vcs.getCommitDiff(effectiveRoot, rev, project.vcsType)
  }

  async getVcsBlame(
    projectId: string,
    relPath: string,
    worktreePath?: string | null
  ): Promise<VcsBlameLine[]> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    return this.deps.vcs.getBlame(effectiveRoot, relPath, project.vcsType)
  }

  async vcsRevertFiles(
    projectId: string,
    relPaths: string[],
    sessionId?: string | null,
    worktreePath?: string | null
  ): Promise<VcsDiscardResult[]> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    try {
      return await this.deps.vcs.safeRevertFiles(
        effectiveRoot,
        relPaths,
        sessionId,
        project.vcsType
      )
    } catch (err) {
      const backups = (err as { backups?: VcsDiscardResult[] }).backups
      if (!backups?.length) throw err
      return backups.map((b) => ({ ...b, rollbackError: String(err) }))
    }
  }

  vcsRestoreTrash(
    projectId: string,
    relPath: string,
    trashPath: string,
    worktreePath?: string | null
  ): void | Promise<void> {
    const project = this.deps.requireProject(projectId)
    if (worktreePath?.trim() && this.deps.resolveValidatedProjectWorkRoot) {
      return this.resolveProjectRoot(project, worktreePath).then((root) =>
        this.deps.vcs.restoreFromTrash(root, relPath, trashPath)
      )
    }
    return this.deps.vcs.restoreFromTrash(project.rootPath, relPath, trashPath)
  }

  async vcsCommit(
    projectId: string,
    relPaths: string[],
    message: string,
    worktreePath?: string | null
  ): Promise<string> {
    const project = this.deps.requireProject(projectId)
    const effectiveRoot = await this.resolveProjectRoot(project, worktreePath)
    return this.deps.vcs.commit(effectiveRoot, relPaths, message, project.vcsType)
  }
}

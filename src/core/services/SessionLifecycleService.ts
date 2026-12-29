import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  isEngineId,
  type EngineId,
  type EventEnvelope,
  type ReasoningSummaryLevel,
  type UnifiedEvent,
  type UnifiedMode
} from '@shared/events'
import { parseModelEffortSpec } from '@shared/modelSpec'
import { normalizeModelId, resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { WorkspaceSnapshot } from '@shared/transport'
import type {
  CreateWorktreeInput,
  EngineSwitchPreview,
  ForkSessionInput,
  ForkSessionResult,
  HandoffFileContent,
  HandoffFileMeta,
  InterruptedSessionRecoveryItem,
  PatchbaySettings,
  PinnedSkillBinding,
  Project,
  PruneWorktreesResult,
  RelocateProjectOptions,
  RelocateProjectResult,
  RemoveWorktreeInput,
  RemoveWorktreeResult,
  Session,
  SessionBatchAction,
  SessionGroup,
  SessionLineage,
  SessionWorktreeBindingInput,
  SwitchSessionEngineInput,
  SwitchSessionEngineResult,
  WorktreeInfo
} from '@shared/types'
import type { EventRingBuffer } from '../adapters/EventRingBuffer'
import type { AgentForkSessionResult, IAgentAdapter } from '../adapters/types'
import {
  type SettingsStore,
  recordPreviousProjectRootPath,
  replaceRecentProjectEntry,
  upsertRecentProjectEntry
} from '../config/SettingsStore'
import type { PatchbayRepository } from '../db/repositories'
import {
  DEFAULT_CONTINUATION_PROMPT,
  type HandoffPackService,
  type SessionWorktreeMetadata
} from '../handoff/HandoffPackService'
import type { HandoffStore } from '../handoff/HandoffStore'
import type { PatchbayHostMcpServer } from '../mcp/PatchbayHostMcpServer'
import type { PatchbayPaths } from '../paths'
import type { TerminalManager } from '../terminal/TerminalManager'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'
import type { WorkspaceFileLock } from '../utils/WorkspaceFileLock'
import {
  type GitWorktreeService,
  isPathInsideOrEqual,
  normalizeWorktreePathKey,
  WorktreeError
} from '../vcs/GitWorktreeService'
import type { VcsService } from '../vcs/VcsService'
import type { ApprovalPolicyService } from './ApprovalPolicyService'
import type { SessionDiffCoordinator } from './SessionDiffCoordinator'
import { normalizePinnedSkillBinding, type SessionMessageStore } from './SessionMessageStore'
import type { SessionSearchService } from './SessionSearchService'
import {
  normalizeSessionReasoningSummary,
  normalizeSessionServiceTier,
  type SendPromptInput,
  type SendPromptOptions,
  type TurnExecutionService
} from './TurnExecutionService'

const COLD_START_INTERRUPTED_WINDOW_MS = 24 * 60 * 60 * 1000
const ROOT_PATH_PROBE_TIMEOUT_MS = 350
const UNC_CACHE_TTL_MS = 15_000

function isUncNetworkPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  return trimmed.startsWith('\\\\') || trimmed.startsWith('//')
}

function isAbsoluteDirectoryInput(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  // Reject Windows drive-relative paths like `C:foo`
  if (/^[a-z]:(?![\\/])/i.test(trimmed)) return false
  return path.isAbsolute(trimmed)
}

function normalizeProjectTargetKey(rawPath: string): string {
  const resolved = path.resolve(rawPath).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function probeDirectoryExistsAsync(dirPath: string, timeoutMs = ROOT_PATH_PROBE_TIMEOUT_MS): Promise<boolean | null> {
  let timer: NodeJS.Timeout | null = null
  try {
    const statPromise = fs.promises
      .stat(dirPath)
      .then((st) => st.isDirectory())
      .catch(() => false)
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([statPromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export type CreateProjectInput = {
  name?: string
  rootPath: string
  groupId?: string | null
  defaultEngine?: EngineId
  defaultModel?: string | null
  defaultMode?: UnifiedMode | null
}

export type UpdateProjectPatch = Partial<
  Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
>

export type CreateSessionInput = {
  projectId: string
  groupId?: string | null
  title?: string
  engine?: EngineId
  model?: string | null
  mode?: UnifiedMode
  worktree?: SessionWorktreeBindingInput | null
}

export type CreateSessionReturn<T extends CreateSessionInput> = 'worktree' extends keyof T
  ? T['worktree'] extends null | undefined
    ? Session
    : T extends { worktree: SessionWorktreeBindingInput }
      ? Promise<Session>
      : Session | Promise<Session>
  : Session

interface ResolvedWorktreeBinding extends SessionWorktreeMetadata {
  effectiveRoot: string
  createdWorktree?: {
    path: string
    branch: string | null
    createdNewBranch: boolean
  }
}

export type UpdateSessionPatch = Partial<
  Pick<
    Session,
    | 'title'
    | 'groupId'
    | 'model'
    | 'mode'
    | 'pinned'
    | 'neverExpire'
    | 'unread'
    | 'tags'
    | 'sortOrder'
    | 'archivedAt'
  >
> & {
  thoughtLevel?: string | null
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  snoozedUntil?: number | null
  pinnedSkill?: PinnedSkillBinding | null
  engine?: never
  parentSessionId?: never
  handoffPath?: never
}

export interface SessionLifecycleServiceDeps {
  paths: PatchbayPaths
  repo: PatchbayRepository
  settings: SettingsStore
  vcs: VcsService
  worktrees: GitWorktreeService
  fileLock: WorkspaceFileLock
  terminals: TerminalManager
  events: EventRingBuffer
  hostMcp: PatchbayHostMcpServer
  messageStore: SessionMessageStore
  sessionSearch: SessionSearchService
  handoffs: HandoffStore
  handoffPack: HandoffPackService
  adapters: Record<EngineId, IAgentAdapter>
  approvalPolicy: ApprovalPolicyService
  turnExecution: TurnExecutionService
  diffCoordinator: SessionDiffCoordinator
  coldStartInterruptedSessions: Map<string, InterruptedSessionRecoveryItem>
  nowFn: () => number
  isDbClosed: () => boolean
  isDisposing: () => boolean
  assertNotClosing: () => void
  updateSettings: (patch: Partial<PatchbaySettings>) => PatchbaySettings
  emitSessionEvent: (sessionId: string, event: UnifiedEvent) => EventEnvelope
  clearSessionModelCache: (sessionId: string) => void
  clearSessionRateLimitCache: (sessionId: string) => void
  clearAllSessionRuntimeCaches: () => void
  isRunbookUsingProject?: (projectId: string) => boolean
  isRunbookUsingWorktree?: (worktreePath: string | null | undefined) => boolean
  onSessionDeleting?: (sessionId: string) => void
  waitRunbookSessionReleased?: (sessionId: string) => Promise<void>
  onProjectDeleting?: (projectId: string) => void
  waitRunbookProjectReleased?: (projectId: string) => Promise<void>
  sendPrompt: (input: SendPromptInput, opts?: SendPromptOptions) => Promise<void>
  resolveSessionWorkRoot: (session: Session, project: Project) => Promise<string>
  resolveValidatedProjectWorkRoot: (
    project: Project,
    worktreePath?: string | null
  ) => Promise<string>
  diagnostics?: DiagnosticLogger
}

/**
 * Internal collaborator of PatchbayCore owning cold-start 24h interrupted recovery,
 * snooze timers & auto-wake, pinned skill metadata hydration, bidirectional engine switch,
 * native fork (with lastTurnId), project/session CRUD locks, cascade deletion,
 * and post-backup-restore workspace reset.
 */
export class SessionLifecycleService {
  private readonly deletingProjects = new Set<string>()
  private readonly relocatingProjects = new Set<string>()
  private readonly relocatingTargetKeys = new Map<string, string>()
  private readonly rootPathExistsCache = new Map<string, { exists: boolean; checkedAt: number }>()
  private readonly probingRootPaths = new Set<string>()
  private readonly projectRelocatedListeners = new Set<
    (event: { projectId: string; previousRootPath: string; nextRootPath: string }) => void
  >()
  private readonly deletingSessions = new Set<string>()
  private readonly switchingEngineSessions = new Set<string>()
  private readonly removingWorktrees = new Set<string>()
  private readonly bindingWorktreeCounts = new Map<string, number>()
  private readonly snoozedUntilBySession = new Map<string, number | null>()
  private readonly pinnedSkillBySession = new Map<string, PinnedSkillBinding | null>()
  private snoozeWakeTimer: NodeJS.Timeout | null = null

  constructor(private readonly deps: SessionLifecycleServiceDeps) {}

  // ---------------- Lifecycle Lock Queries ----------------

  isDeletingProject(projectId: string): boolean {
    return this.deletingProjects.has(projectId)
  }

  subscribeProjectRelocated(
    listener: (event: { projectId: string; previousRootPath: string; nextRootPath: string }) => void
  ): () => void {
    this.projectRelocatedListeners.add(listener)
    return () => {
      this.projectRelocatedListeners.delete(listener)
    }
  }

  isDeletingSession(sessionId: string): boolean {
    return this.deletingSessions.has(sessionId)
  }

  isSwitchingEngine(sessionId: string): boolean {
    return this.switchingEngineSessions.has(sessionId)
  }

  isWorktreeRemoving(worktreePath: string | null | undefined): boolean {
    if (!worktreePath || !worktreePath.trim()) return false
    const key = normalizeWorktreePathKey(worktreePath)
    if (!key) return false
    if (this.removingWorktrees.has(key)) return true
    for (const removingKey of this.removingWorktrees) {
      if (isPathInsideOrEqual(removingKey, key)) return true
    }
    return false
  }

  hasSwitchingEngineSessions(): boolean {
    return this.switchingEngineSessions.size > 0
  }

  collectActiveSessionIds(target: Set<string>): void {
    for (const sessionId of this.switchingEngineSessions.values()) {
      target.add(sessionId)
    }
  }

  requireProject(projectId: string): Project {
    if (this.deletingProjects.has(projectId)) throw new Error('项目正在删除')
    if (this.relocatingProjects.has(projectId)) throw new Error('项目路径正在修改，请稍候')
    const p = this.deps.repo.getProject(projectId)
    if (!p) throw new Error(`Project not found: ${projectId}`)
    return p
  }

  assertSessionAvailable(id: string): void {
    const session = this.deps.repo.getSession(id)
    if (this.deletingSessions.has(id) || (session && this.deletingProjects.has(session.projectId))) {
      throw new Error('会话所属项目或会话正在删除')
    }
    if (session && this.relocatingProjects.has(session.projectId)) {
      throw new Error('会话所属项目正在修改路径，请稍候')
    }
  }

  // ---------------- Snooze, Pinned Skill & Cold-Start 24h Recovery ----------------

  private normalizeSnoozedUntilValue(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
    return Math.floor(raw)
  }

  private getSessionSnoozedUntil(sessionId: string): number | null {
    if (this.snoozedUntilBySession.has(sessionId)) {
      return this.snoozedUntilBySession.get(sessionId) ?? null
    }
    const persisted = this.deps.messageStore.readSnoozedUntil(sessionId)
    this.snoozedUntilBySession.set(sessionId, persisted)
    return persisted
  }

  clearSnoozeWakeTimer(): void {
    if (this.snoozeWakeTimer) {
      clearTimeout(this.snoozeWakeTimer)
      this.snoozeWakeTimer = null
    }
  }

  private rescheduleSnoozeWakeTimer(): void {
    this.clearSnoozeWakeTimer()
    if (this.deps.isDbClosed() || this.deps.isDisposing()) return
    let earliest: number | null = null
    for (const until of this.snoozedUntilBySession.values()) {
      if (until !== null && (earliest === null || until < earliest)) {
        earliest = until
      }
    }
    if (earliest === null) return
    const delayMs = Math.max(10, Math.min(2_147_483_647, earliest - this.deps.nowFn()))
    this.snoozeWakeTimer = setTimeout(() => {
      this.snoozeWakeTimer = null
      this.reconcileExpiredSnoozes()
    }, delayMs)
    this.snoozeWakeTimer.unref?.()
  }

  bootstrapSnoozeTimers(): void {
    if (this.deps.isDbClosed() || this.deps.isDisposing()) return
    this.snoozedUntilBySession.clear()
    const now = this.deps.nowFn()
    for (const session of this.deps.repo.listSessions()) {
      if (session.archivedAt !== null) {
        this.snoozedUntilBySession.set(session.id, null)
        continue
      }
      const until = this.deps.messageStore.readSnoozedUntil(session.id)
      if (until !== null && until <= now) {
        this.snoozedUntilBySession.set(session.id, null)
        try {
          this.deps.messageStore.writeMeta(session, { snoozedUntil: null })
        } catch (err) {
          this.deps.diagnostics?.debugThrottled(
            'session.meta-write.error',
            { sessionId: session.id, phase: 'init-snooze', ...formatDiagnosticError(err) },
            `session.meta-write.error:${session.id}`
          )
        }
      } else {
        this.snoozedUntilBySession.set(session.id, until)
      }
    }
    this.rescheduleSnoozeWakeTimer()
  }

  getSessionPinnedSkill(sessionId: string): PinnedSkillBinding | null {
    if (this.pinnedSkillBySession.has(sessionId)) {
      return this.pinnedSkillBySession.get(sessionId) ?? null
    }
    const persisted = this.deps.messageStore.readPinnedSkill(sessionId)
    this.pinnedSkillBySession.set(sessionId, persisted)
    return persisted
  }

  private hydrateSessionMeta(session: Session, now = this.deps.nowFn()): Session {
    const withSnooze = this.hydrateSessionSnooze(session, now)
    const pinnedSkill = this.getSessionPinnedSkill(session.id)
    if (!pinnedSkill) return withSnooze
    return { ...withSnooze, pinnedSkill }
  }

  private hydrateSessionSnooze(session: Session, now = this.deps.nowFn()): Session {
    if (session.archivedAt !== null) {
      this.snoozedUntilBySession.set(session.id, null)
      return session
    }
    const until = this.getSessionSnoozedUntil(session.id)
    if (until !== null && until <= now) {
      this.snoozedUntilBySession.set(session.id, null)
      try {
        this.deps.messageStore.writeMeta(session, { snoozedUntil: null })
      } catch (err) {
        this.deps.diagnostics?.debugThrottled(
          'session.meta-write.error',
          { sessionId: session.id, phase: 'hydrate-snooze', ...formatDiagnosticError(err) },
          `session.meta-write.error:${session.id}`
        )
      }
      this.rescheduleSnoozeWakeTimer()
      return session
    }
    if (until === null) {
      return session
    }
    return { ...session, snoozedUntil: until }
  }

  clearSessionSnoozeIfActive(sessionId: string, emitEvent = true): boolean {
    const current = this.getSessionSnoozedUntil(sessionId)
    if (current === null) return false
    this.snoozedUntilBySession.set(sessionId, null)
    const session = !this.deps.isDbClosed() ? this.deps.repo.getSession(sessionId) : null
    if (session) {
      try {
        this.deps.messageStore.writeMeta(session, { snoozedUntil: null })
      } catch (err) {
        this.deps.diagnostics?.debugThrottled(
          'session.meta-write.error',
          { sessionId: session.id, phase: 'clear-snooze', ...formatDiagnosticError(err) },
          `session.meta-write.error:${session.id}`
        )
      }
    }
    this.rescheduleSnoozeWakeTimer()
    if (emitEvent && !this.deps.isDbClosed()) {
      this.deps.emitSessionEvent(sessionId, { type: 'session.meta', snoozedUntil: null })
    }
    return true
  }

  reconcileExpiredSnoozes(now = this.deps.nowFn()): string[] {
    if (this.deps.isDbClosed() || this.deps.isDisposing()) return []
    const wokenIds: string[] = []
    for (const session of this.deps.repo.listSessions()) {
      if (session.archivedAt !== null) {
        this.snoozedUntilBySession.set(session.id, null)
        continue
      }
      const until = this.getSessionSnoozedUntil(session.id)
      if (until !== null && until <= now) {
        this.snoozedUntilBySession.set(session.id, null)
        try {
          this.deps.messageStore.writeMeta(session, { snoozedUntil: null })
        } catch (err) {
          this.deps.diagnostics?.debugThrottled(
            'session.meta-write.error',
            { sessionId: session.id, phase: 'reconcile-snooze', ...formatDiagnosticError(err) },
            `session.meta-write.error:${session.id}`
          )
        }
        wokenIds.push(session.id)
        this.deps.emitSessionEvent(session.id, { type: 'session.meta', snoozedUntil: null })
      }
    }
    this.rescheduleSnoozeWakeTimer()
    return wokenIds
  }

  clearColdStartInterrupted(sessionId: string): void {
    this.deps.coldStartInterruptedSessions.delete(sessionId)
  }

  reconcileColdStartInterruptedSessions(): void {
    const now = this.deps.nowFn()
    const projectsById = new Map(this.deps.repo.listProjects().map((p) => [p.id, p]))
    for (const session of this.deps.repo.listSessions()) {
      if (session.status === 'waiting-input') {
        const msgs = this.deps.messageStore.readMessages(session.id)
        let hasPersistedPendingQuestions = false
        for (let i = msgs.length - 1; i >= 0; i--) {
          const msg = msgs[i]!
          if (msg.role === 'system' || msg.role === 'checkpoint') continue
          hasPersistedPendingQuestions =
            msg.role === 'assistant' && Boolean(msg.questions && msg.questions.length > 0)
          break
        }
        if (!hasPersistedPendingQuestions) {
          const reconciled = this.deps.repo.updateSession(session.id, { status: 'idle' })
          try {
            if (this.deps.messageStore.readMeta(session.id)) {
              this.deps.messageStore.writeMeta(reconciled)
            }
          } catch (err) {
            this.deps.diagnostics?.debugThrottled(
              'session.meta-write.error',
              { sessionId: session.id, phase: 'cold-start-waiting-input', ...formatDiagnosticError(err) },
              `session.meta-write.error:${session.id}`
            )
          }
        }
        continue
      }
      if (session.status !== 'running' && session.status !== 'waiting-approval') continue
      const previousStatus = session.status
      const reconciled = this.deps.repo.updateSession(session.id, { status: 'idle' })
      try {
        if (this.deps.messageStore.readMeta(session.id)) {
          this.deps.messageStore.writeMeta(reconciled)
        }
      } catch (err) {
        this.deps.diagnostics?.debugThrottled(
          'session.meta-write.error',
          { sessionId: session.id, phase: 'cold-start-interrupted', ...formatDiagnosticError(err) },
          `session.meta-write.error:${session.id}`
        )
      }
      const project = projectsById.get(session.projectId)
      const ageMs = now - session.lastActiveAt
      const within24h =
        Number.isFinite(session.lastActiveAt) &&
        session.lastActiveAt > 0 &&
        ageMs <= COLD_START_INTERRUPTED_WINDOW_MS
      if (
        project &&
        within24h &&
        session.archivedAt === null &&
        !session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
      ) {
        this.deps.coldStartInterruptedSessions.set(session.id, {
          sessionId: session.id,
          projectId: project.id,
          projectName: project.name,
          title: session.title,
          engine: session.engine,
          previousStatus,
          lastActiveAt: session.lastActiveAt
        })
      }
    }
  }

  // ---------------- Workspace, Projects & Single-Layer Groups ----------------

  private scheduleUncRootPathProbe(rootPath: string): void {
    const cacheKey = normalizeProjectTargetKey(rootPath)
    if (this.probingRootPaths.has(cacheKey)) return
    this.probingRootPaths.add(cacheKey)
    void probeDirectoryExistsAsync(rootPath, 1500)
      .then((res) => {
        this.rootPathExistsCache.set(cacheKey, {
          exists: res === true,
          checkedAt: this.deps.nowFn()
        })
      })
      .finally(() => {
        this.probingRootPaths.delete(cacheKey)
      })
  }

  private buildWorkspaceBase(): {
    projectGroups: WorkspaceSnapshot['projectGroups']
    rawProjects: Project[]
    sessionGroups: WorkspaceSnapshot['sessionGroups']
    sessions: Session[]
    interruptedSessions: InterruptedSessionRecoveryItem[]
  } {
    const now = this.deps.nowFn()
    const sessions = this.deps.repo.listSessions().map((s) => this.hydrateSessionMeta(s, now))
    const sessionById = new Map(sessions.map((s) => [s.id, s]))
    const interruptedSessions: InterruptedSessionRecoveryItem[] = []
    for (const [sid, item] of this.deps.coldStartInterruptedSessions.entries()) {
      const latest = sessionById.get(sid)
      if (!latest || latest.archivedAt !== null) {
        this.deps.coldStartInterruptedSessions.delete(sid)
        continue
      }
      interruptedSessions.push({
        ...item,
        title: latest.title
      })
    }
    interruptedSessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    return {
      projectGroups: this.deps.repo.listProjectGroups(),
      rawProjects: this.deps.repo.listProjects(),
      sessionGroups: this.deps.repo.listSessionGroups(),
      sessions,
      interruptedSessions
    }
  }

  getWorkspace(): WorkspaceSnapshot {
    const { projectGroups, rawProjects, sessionGroups, sessions, interruptedSessions } =
      this.buildWorkspaceBase()
    const now = this.deps.nowFn()
    const projects = rawProjects.map((project) => {
      const cacheKey = normalizeProjectTargetKey(project.rootPath)
      // Never block the main-process event loop with synchronous stat on UNC network paths.
      if (isUncNetworkPath(project.rootPath)) {
        const cached = this.rootPathExistsCache.get(cacheKey)
        if (!cached || now - cached.checkedAt >= UNC_CACHE_TTL_MS) {
          this.scheduleUncRootPathProbe(project.rootPath)
        }
        return cached && !cached.exists ? { ...project, rootPathMissing: true } : project
      }
      let exists = false
      try {
        exists = Boolean(fs.statSync(project.rootPath, { throwIfNoEntry: false })?.isDirectory())
      } catch {
        exists = false
      }
      this.rootPathExistsCache.set(cacheKey, { exists, checkedAt: now })
      return exists ? project : { ...project, rootPathMissing: true }
    })
    return {
      projectGroups,
      projects,
      sessionGroups,
      sessions,
      interruptedSessions
    }
  }

  async getWorkspaceAsync(): Promise<WorkspaceSnapshot> {
    const { projectGroups, rawProjects, sessionGroups, sessions, interruptedSessions } =
      this.buildWorkspaceBase()
    const now = this.deps.nowFn()
    const projects = await Promise.all(
      rawProjects.map(async (project) => {
        const cacheKey = normalizeProjectTargetKey(project.rootPath)
        const cached = this.rootPathExistsCache.get(cacheKey)
        if (isUncNetworkPath(project.rootPath) && cached && now - cached.checkedAt < UNC_CACHE_TTL_MS) {
          return cached.exists ? project : { ...project, rootPathMissing: true }
        }
        const probed = await probeDirectoryExistsAsync(project.rootPath)
        if (probed === null) {
          // Timed out (e.g. unreachable network drive): keep last known state or avoid false missing while slow
          return cached && !cached.exists ? { ...project, rootPathMissing: true } : project
        }
        this.rootPathExistsCache.set(cacheKey, { exists: probed, checkedAt: this.deps.nowFn() })
        return probed ? project : { ...project, rootPathMissing: true }
      })
    )
    return {
      projectGroups,
      projects,
      sessionGroups,
      sessions,
      interruptedSessions
    }
  }

  deleteProjectGroup(id: string): void {
    this.deps.repo.deleteProjectGroup(id)
    const pinned = this.deps.settings.get().pinnedProjectGroupIds ?? []
    if (pinned.includes(id)) {
      this.deps.updateSettings({ pinnedProjectGroupIds: pinned.filter((gid) => gid !== id) })
    }
  }

  private recordRecentProject(project: Pick<Project, 'name' | 'rootPath' | 'vcsType'>): void {
    const current = this.deps.settings.get().recentProjects
    const next = upsertRecentProjectEntry(current, {
      name: project.name,
      rootPath: project.rootPath,
      vcsType: project.vcsType,
      lastOpenedAt: Date.now()
    })
    this.deps.updateSettings({ recentProjects: next })
  }

  createProject(input: CreateProjectInput): Project {
    const resolved = path.resolve(input.rootPath)
    const targetKey = normalizeProjectTargetKey(resolved)
    if (this.relocatingTargetKeys.has(targetKey)) {
      throw new Error('目标目录正有其他项目在迁移，请稍候重试')
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Project directory does not exist: ${resolved}`)
    }
    const existing =
      this.deps.repo.getProjectByRootPath(resolved) ??
      this.deps.repo.findProjectByNormalizedRootPath(resolved)
    if (existing) {
      this.recordRecentProject(existing)
      return existing
    }
    const vcsType = this.deps.vcs.detectKind(resolved)
    const name = input.name?.trim() || path.basename(resolved) || resolved
    const created = this.deps.repo.createProject({
      name,
      rootPath: resolved,
      vcsType,
      groupId: input.groupId ?? null,
      defaultEngine: input.defaultEngine ?? this.deps.settings.get().defaultEngine,
      defaultModel: input.defaultModel,
      defaultMode: input.defaultMode
    })
    this.rootPathExistsCache.delete(targetKey)
    this.recordRecentProject(created)
    return created
  }

  updateProject(id: string, patch: UpdateProjectPatch): Project {
    if (this.relocatingProjects.has(id)) {
      throw new Error('项目路径正在修改中，请稍候')
    }
    const updated = this.deps.repo.updateProject(id, patch)
    if (patch.name !== undefined) {
      this.recordRecentProject(updated)
    }
    return updated
  }

  async relocateProject(
    id: string,
    nextRootPathInput: string,
    options?: RelocateProjectOptions
  ): Promise<RelocateProjectResult> {
    this.deps.assertNotClosing()
    if (this.deletingProjects.has(id)) throw new Error('项目正在删除，无法修改路径')
    if (this.relocatingProjects.has(id)) throw new Error('项目路径正在修改中，请勿重复操作')

    const existing = this.deps.repo.getProject(id)
    if (!existing) throw new Error(`Project not found: ${id}`)

    const trimmedInput = typeof nextRootPathInput === 'string' ? nextRootPathInput.trim() : ''
    if (!isAbsoluteDirectoryInput(trimmedInput)) {
      throw new Error('请输入目标目录的绝对路径')
    }
    const resolvedNext = path.resolve(trimmedInput)
    const targetKey = normalizeProjectTargetKey(resolvedNext)

    const reservedByProjectId = this.relocatingTargetKeys.get(targetKey)
    if (reservedByProjectId && reservedByProjectId !== id) {
      const other = this.deps.repo.getProject(reservedByProjectId)
      throw new Error(
        `目标目录正被项目「${other?.name ?? reservedByProjectId}」迁移占用，请稍候重试`
      )
    }

    const isDirBefore = await fs.promises
      .stat(resolvedNext)
      .then((st) => st.isDirectory())
      .catch(() => false)
    if (!isDirBefore) {
      throw new Error(`目标目录不存在或不是有效文件夹：${resolvedNext}`)
    }
    this.deps.assertNotClosing()
    if (this.deletingProjects.has(id)) throw new Error('项目正在删除，无法修改路径')
    if (this.relocatingProjects.has(id)) throw new Error('项目路径正在修改中，请勿重复操作')
    const reservedAfterStat = this.relocatingTargetKeys.get(targetKey)
    if (reservedAfterStat && reservedAfterStat !== id) {
      const other = this.deps.repo.getProject(reservedAfterStat)
      throw new Error(
        `目标目录正被项目「${other?.name ?? reservedAfterStat}」迁移占用，请稍候重试`
      )
    }

    const conflict = this.deps.repo.findProjectByNormalizedRootPath(resolvedNext, id)
    if (conflict) {
      throw new Error(`目标目录已绑定到项目「${conflict.name}」，请勿重复绑定同一目录`)
    }

    const sessions = this.deps.repo.listSessions(id)
    const busySessions = this.findBusySessions(sessions)
    if (busySessions.length > 0) {
      const previewTitles = busySessions
        .slice(0, 2)
        .map((s) => `「${s.title}」`)
        .join('、')
      const suffix = busySessions.length > 2 ? ` 等 ${busySessions.length} 个会话` : ''
      throw new Error(
        `该项目存在正在运行或等待审批/输入的会话（${previewTitles}${suffix}），请先停止后再修改项目路径`
      )
    }
    if (this.deps.isRunbookUsingProject?.(id)) {
      throw new Error('该项目正在被活跃 Runbook 使用，请先中止 Runbook 后再修改项目路径')
    }

    this.relocatingProjects.add(id)
    this.relocatingTargetKeys.set(targetKey, id)
    try {
      const pathChanged = resolvedNext !== existing.rootPath
      const shouldCloseTerminals = options?.closeTerminals !== false
      const shouldResetExternalSessions = options?.resetExternalSessions === true
      const closedTerminalIds: string[] = []
      let closedAdapterSessions = 0

      if (pathChanged) {
        const closeTasks = sessions.map(async (session) => {
          try {
            await this.deps.adapters[session.engine].closeSession(session.id)
            closedAdapterSessions += 1
          } catch {
            // Ignore cleanup errors for idle/unstarted adapter sessions
          }
          this.deps.hostMcp.revokeSessionEndpoint(session.id)
          this.deps.clearSessionModelCache(session.id)
          this.deps.clearSessionRateLimitCache(session.id)
        })
        await Promise.allSettled(closeTasks)
        this.deps.assertNotClosing()
        if (!this.deps.repo.getProject(id)) {
          throw new Error(`Project not found: ${id}`)
        }

        // Re-verify target directory & duplicate path conflict after async cleanup (prevents TOCTOU races)
        const isDirAfter = await fs.promises
          .stat(resolvedNext)
          .then((st) => st.isDirectory())
          .catch(() => false)
        if (!isDirAfter) {
          throw new Error(`目标目录在迁移期间已失效或被移除：${resolvedNext}`)
        }
        const postCloseConflict = this.deps.repo.findProjectByNormalizedRootPath(resolvedNext, id)
        if (postCloseConflict) {
          throw new Error(`目标目录已绑定到项目「${postCloseConflict.name}」，请勿重复绑定同一目录`)
        }

        this.deps.diffCoordinator.clearProject(existing.rootPath)
        this.deps.fileLock.evictRootKey(existing.rootPath)
        for (const session of sessions) {
          if (session.worktreePath?.trim()) {
            this.deps.diffCoordinator.clearProject(session.worktreePath)
            this.deps.fileLock.evictRootKey(session.worktreePath)
          }
          this.deps.diffCoordinator.clearSessionUndoAndTurnState(session.id)
        }

        if (shouldCloseTerminals) {
          for (const term of this.deps.terminals.listByProject(id)) {
            this.deps.terminals.close(term.terminalId)
            closedTerminalIds.push(term.terminalId)
          }
        }
      }

      const nextVcsType = this.deps.vcs.detectKind(resolvedNext)
      const nextName = options?.syncProjectName
        ? path.basename(resolvedNext) || resolvedNext
        : undefined
      const updated = this.deps.repo.updateProjectRootPath(id, {
        rootPath: resolvedNext,
        vcsType: nextVcsType,
        ...(nextName !== undefined ? { name: nextName } : {})
      })

      if (pathChanged && shouldResetExternalSessions) {
        for (const session of sessions) {
          if (session.externalSessionId) {
            const resetSession = this.deps.repo.updateSession(session.id, {
              externalSessionId: null
            })
            try {
              await this.deps.messageStore.writeMetaAsync(resetSession)
            } catch {
              // Ignore non-fatal meta sync failure during relocate
            }
          }
        }
      }

      this.rootPathExistsCache.delete(normalizeProjectTargetKey(existing.rootPath))
      this.rootPathExistsCache.set(targetKey, { exists: true, checkedAt: this.deps.nowFn() })

      const currentSettings = this.deps.settings.get()
      const nextRecentProjects = replaceRecentProjectEntry(
        currentSettings.recentProjects,
        existing.rootPath,
        {
          name: updated.name,
          rootPath: updated.rootPath,
          vcsType: updated.vcsType,
          lastOpenedAt: this.deps.nowFn()
        }
      )
      const nextPreviousRootPaths = recordPreviousProjectRootPath(
        currentSettings.previousRootPathsByProject,
        id,
        existing.rootPath,
        updated.rootPath
      )
      this.deps.updateSettings({
        recentProjects: nextRecentProjects,
        previousRootPathsByProject: nextPreviousRootPaths
      })

      const relocatedEvent = {
        projectId: id,
        previousRootPath: existing.rootPath,
        nextRootPath: updated.rootPath
      }
      for (const listener of this.projectRelocatedListeners) {
        try {
          listener(relocatedEvent)
        } catch (err) {
          this.deps.diagnostics?.warn('core.project-relocated.listener-error', formatDiagnosticError(err))
        }
      }

      return {
        project: updated,
        previousRootPath: existing.rootPath,
        previousVcsType: existing.vcsType,
        closedTerminalIds,
        closedAdapterSessions
      }
    } finally {
      this.relocatingProjects.delete(id)
      if (this.relocatingTargetKeys.get(targetKey) === id) {
        this.relocatingTargetKeys.delete(targetKey)
      }
    }
  }

  async deleteProject(id: string): Promise<void> {
    if (this.deletingProjects.has(id)) throw new Error('项目正在删除')
    if (this.relocatingProjects.has(id)) throw new Error('项目路径正在修改中，请稍候')
    this.deletingProjects.add(id)
    this.deps.onProjectDeleting?.(id)
    try {
      const targetProject = this.deps.repo.getProject(id)
      const projectSessions = this.deps.repo.listSessions(id)
      const linkedWorktreePaths = new Set<string>()
      for (const session of projectSessions) {
        if (session.worktreePath?.trim()) {
          linkedWorktreePaths.add(path.resolve(session.worktreePath))
        }
        await this.deleteSession(session.id)
      }
      await this.deps.waitRunbookProjectReleased?.(id)
      for (const term of this.deps.terminals.listByProject(id)) {
        this.deps.terminals.close(term.terminalId)
      }
      if (targetProject) {
        this.deps.diffCoordinator.clearProject(targetProject.rootPath)
        this.deps.fileLock.evictRootKey(targetProject.rootPath)
        for (const wtPath of linkedWorktreePaths) {
          this.deps.diffCoordinator.clearProject(wtPath)
          this.deps.fileLock.evictRootKey(wtPath)
        }
        this.rootPathExistsCache.delete(normalizeProjectTargetKey(targetProject.rootPath))
      }
      this.deps.repo.deleteProject(id)
      const currentSettings = this.deps.settings.get()
      const settingsPatch: Partial<PatchbaySettings> = {}
      if (targetProject) {
        settingsPatch.recentProjects = upsertRecentProjectEntry(currentSettings.recentProjects, {
          name: targetProject.name,
          rootPath: targetProject.rootPath,
          vcsType: targetProject.vcsType,
          lastOpenedAt: Date.now()
        })
      }
      const existingRules = currentSettings.approvalRulesByProject ?? {}
      if (id in existingRules) {
        const nextRules = { ...existingRules }
        delete nextRules[id]
        settingsPatch.approvalRulesByProject = nextRules
      }
      const existingPrevRoots = currentSettings.previousRootPathsByProject ?? {}
      if (id in existingPrevRoots) {
        const nextPrevRoots = { ...existingPrevRoots }
        delete nextPrevRoots[id]
        settingsPatch.previousRootPathsByProject = nextPrevRoots
      }
      if (Object.keys(settingsPatch).length > 0) {
        this.deps.updateSettings(settingsPatch)
      }
    } finally {
      this.deletingProjects.delete(id)
    }
  }

  // ---------------- Git Worktree Management (P10.2) ----------------

  private findBusySessions(sessions: readonly Session[]): Session[] {
    const activeApprovalSessionIds = new Set<string>()
    this.deps.approvalPolicy.collectActiveSessionIds(activeApprovalSessionIds)
    return sessions.filter(
      (s) =>
        s.status === 'running' ||
        s.status === 'waiting-approval' ||
        s.status === 'waiting-input' ||
        this.deps.turnExecution.isSessionBusy(s.id) ||
        this.switchingEngineSessions.has(s.id) ||
        activeApprovalSessionIds.has(s.id)
    )
  }

  private async resolveWorktreeBinding(
    project: Project,
    binding: SessionWorktreeBindingInput,
    titleHint?: string
  ): Promise<ResolvedWorktreeBinding> {
    if (binding.mode === 'existing') {
      const rawPath = typeof binding.worktreePath === 'string' ? binding.worktreePath.trim() : ''
      if (!rawPath) {
        throw new WorktreeError('WORKTREE_INVALID_PATH', 'Worktree 路径不能为空。')
      }
      const targetKey = normalizeWorktreePathKey(rawPath)
      if (targetKey === normalizeWorktreePathKey(project.rootPath)) {
        return {
          worktreePath: null,
          worktreeBranch: null,
          worktreeBaseRef: null,
          effectiveRoot: path.resolve(project.rootPath)
        }
      }
      const effectiveRoot = await this.deps.resolveValidatedProjectWorkRoot(project, rawPath)
      const listed = await this.deps.worktrees.list(project.rootPath, {
        vcsType: project.vcsType,
        includeStatus: false
      })
      const matched = listed.find((w) => normalizeWorktreePathKey(w.path) === targetKey)
      if (!matched || matched.bare) {
        throw new WorktreeError('WORKTREE_NOT_FOUND', `未找到已注册的 Worktree：${rawPath}`)
      }
      if (matched.isMain) {
        return {
          worktreePath: null,
          worktreeBranch: null,
          worktreeBaseRef: null,
          effectiveRoot
        }
      }
      if (matched.missing) {
        throw new WorktreeError('WORKTREE_NOT_FOUND', `Worktree 目录已缺失：${matched.path}`)
      }
      if (this.removingWorktrees.has(normalizeWorktreePathKey(matched.path))) {
        throw new Error('目标 Worktree 正在删除中，请稍候重试')
      }
      return {
        worktreePath: matched.path,
        worktreeBranch: matched.branch,
        worktreeBaseRef: matched.baseRef,
        effectiveRoot
      }
    }

    const settings = this.deps.settings.get()
    const created = await this.deps.worktrees.create(project.rootPath, {
      branch: binding.branch,
      slug: binding.slug ?? titleHint,
      baseRef: binding.baseRef,
      useExistingBranch: binding.useExistingBranch,
      enforceLimit: binding.enforceLimit,
      vcsType: project.vcsType,
      projectId: project.id,
      rootDir: settings.worktreeRootDir,
      maxManagedWorktrees: settings.maxManagedWorktreesPerProject
    })
    const effectiveRoot = await this.deps.resolveValidatedProjectWorkRoot(project, created.path)
    return {
      worktreePath: created.path,
      worktreeBranch: created.branch,
      worktreeBaseRef: created.baseRef ?? binding.baseRef?.trim() ?? null,
      effectiveRoot,
      createdWorktree: {
        path: created.path,
        branch: created.branch,
        createdNewBranch: !binding.useExistingBranch
      }
    }
  }

  private async rollbackCreatedWorktree(
    project: Project,
    created: NonNullable<ResolvedWorktreeBinding['createdWorktree']>
  ): Promise<void> {
    try {
      this.deps.diffCoordinator.clearProject(created.path)
      this.deps.fileLock.evictRootKey(created.path)
      await this.deps.worktrees.remove(project.rootPath, {
        worktreePath: created.path,
        force: true,
        deleteBranch: created.createdNewBranch,
        forceDeleteBranch: created.createdNewBranch,
        vcsType: project.vcsType
      })
    } catch (err) {
      this.deps.diagnostics?.warn(
        'core.worktree.rollback-failed',
        formatDiagnosticError(err)
      )
    }
  }

  async listWorktrees(
    projectId: string,
    options?: { includeStatus?: boolean }
  ): Promise<WorktreeInfo[]> {
    this.deps.assertNotClosing()
    const project = this.requireProject(projectId)
    const baseRefsByPath: Record<string, string> = {}
    const seenBaseRefKeys = new Set<string>()
    const sessions = this.deps.repo
      .listSessions(projectId)
      .slice()
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
    for (const s of sessions) {
      if (s.worktreePath?.trim() && s.worktreeBaseRef?.trim()) {
        const key = normalizeWorktreePathKey(s.worktreePath)
        if (key && !seenBaseRefKeys.has(key)) {
          seenBaseRefKeys.add(key)
          baseRefsByPath[s.worktreePath] = s.worktreeBaseRef.trim()
        }
      }
    }
    return this.deps.worktrees.list(project.rootPath, {
      vcsType: project.vcsType,
      includeStatus: options?.includeStatus,
      baseRefsByPath
    })
  }

  async createWorktree(projectId: string, input?: CreateWorktreeInput): Promise<WorktreeInfo> {
    this.deps.assertNotClosing()
    if (this.deletingProjects.has(projectId)) throw new Error('项目正在删除，无法创建 Worktree')
    if (this.relocatingProjects.has(projectId)) throw new Error('项目路径正在修改中，请稍候重试')
    const project = this.requireProject(projectId)
    const settings = this.deps.settings.get()
    return this.deps.worktrees.create(project.rootPath, {
      ...input,
      vcsType: project.vcsType,
      projectId: project.id,
      rootDir: input?.rootDir !== undefined ? input.rootDir : settings.worktreeRootDir,
      maxManagedWorktrees: input?.maxManagedWorktrees ?? settings.maxManagedWorktreesPerProject
    })
  }

  async removeWorktree(
    projectId: string,
    input: RemoveWorktreeInput
  ): Promise<RemoveWorktreeResult> {
    this.deps.assertNotClosing()
    if (this.deletingProjects.has(projectId)) throw new Error('项目正在删除，请稍候')
    if (this.relocatingProjects.has(projectId)) throw new Error('项目路径正在修改中，请稍候')
    const project = this.requireProject(projectId)
    const rawPath = typeof input?.worktreePath === 'string' ? input.worktreePath.trim() : ''
    const targetKey = normalizeWorktreePathKey(rawPath)
    if (!targetKey) {
      throw new WorktreeError('WORKTREE_INVALID_PATH', 'Worktree 路径不能为空。')
    }

    const listed = await this.deps.worktrees.list(project.rootPath, {
      vcsType: project.vcsType,
      includeStatus: false
    })
    const target = listed.find((w) => normalizeWorktreePathKey(w.path) === targetKey)
    if (!target) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `未找到已注册的 Worktree：${rawPath}`)
    }
    if (target.isMain || normalizeWorktreePathKey(target.path) === normalizeWorktreePathKey(project.rootPath)) {
      throw new WorktreeError('WORKTREE_CANNOT_REMOVE_MAIN', '严禁删除主仓库 Worktree。')
    }

    const canonicalKey = normalizeWorktreePathKey(target.path)
    if (this.removingWorktrees.has(canonicalKey)) {
      throw new Error('该 Worktree 正在删除中，请勿重复操作')
    }

    // Scan sessions across ALL projects (e.g. monorepo sibling subdirectory projects sharing this Git repo)
    const boundSessions = this.deps.repo.listAllSessionsByWorktreePath(target.path)
    const busySessions = this.findBusySessions(boundSessions)
    if (busySessions.length > 0) {
      const previewTitles = busySessions
        .slice(0, 2)
        .map((s) => `「${s.title}」`)
        .join('、')
      const suffix = busySessions.length > 2 ? ` 等 ${busySessions.length} 个会话` : ''
      throw new Error(
        `该 Worktree 存在正在运行或等待审批/输入的会话（${previewTitles}${suffix}），请先停止后再删除 Worktree`
      )
    }
    if (this.deps.isRunbookUsingWorktree?.(target.path)) {
      throw new Error('该 Worktree 正在被活跃 Runbook 使用（含门禁检查），请先中止 Runbook 后再删除')
    }
    if ((this.bindingWorktreeCounts.get(canonicalKey) ?? 0) > 0) {
      throw new Error('该 Worktree 正在绑定新会话，请稍候完成后再删除')
    }

    this.removingWorktrees.add(canonicalKey)
    try {
      // 1. Close idle adapter sessions bound to this worktree across all projects and revoke their Host MCP endpoints
      await Promise.allSettled(
        boundSessions.map(async (session) => {
          try {
            await this.deps.adapters[session.engine].closeSession(session.id)
          } catch {
            // Ignore cleanup errors for idle/unstarted adapter sessions
          }
          this.deps.hostMcp.revokeSessionEndpoint(session.id)
          this.deps.clearSessionModelCache(session.id)
          this.deps.clearSessionRateLimitCache(session.id)
          this.deps.diffCoordinator.clearSessionUndoAndTurnState(session.id)
        })
      )
      this.deps.assertNotClosing()

      // Re-verify no session across any project became busy while awaiting adapter shutdown
      const postCloseBound = this.deps.repo.listAllSessionsByWorktreePath(target.path)
      const postCloseBusy = this.findBusySessions(postCloseBound)
      if (postCloseBusy.length > 0) {
        const previewTitles = postCloseBusy
          .slice(0, 2)
          .map((s) => `「${s.title}」`)
          .join('、')
        const suffix = postCloseBusy.length > 2 ? ` 等 ${postCloseBusy.length} 个会话` : ''
        throw new Error(
          `该 Worktree 在清理期间出现运行中会话（${previewTitles}${suffix}），已中止删除`
        )
      }
      if (this.deps.isRunbookUsingWorktree?.(target.path)) {
        throw new Error('该 Worktree 在清理期间正被活跃 Runbook 使用，已中止删除')
      }
      if ((this.bindingWorktreeCounts.get(canonicalKey) ?? 0) > 0) {
        throw new Error('该 Worktree 在清理期间正在绑定新会话，已中止删除')
      }

      // 2. Close Patchbay PTY terminals across all projects whose cwd is equal to or inside this worktree
      for (const term of this.deps.terminals.listAll()) {
        if (isPathInsideOrEqual(target.path, term.cwd)) {
          this.deps.terminals.close(term.terminalId)
        }
      }

      // 3. Clear diffCoordinator cache and evict WorkspaceFileLock root keys (including all affected subdir effectiveRoots)
      this.deps.diffCoordinator.clearProject(target.path)
      this.deps.fileLock.evictRootKey(target.path)
      const affectedProjectIds = new Set<string>([
        projectId,
        ...boundSessions.map((s) => s.projectId),
        ...postCloseBound.map((s) => s.projectId)
      ])
      for (const affectedProjectId of affectedProjectIds) {
        const affectedProject =
          affectedProjectId === projectId ? project : this.deps.repo.getProject(affectedProjectId)
        if (!affectedProject) continue
        const effectiveRoot = await this.deps
          .resolveValidatedProjectWorkRoot(affectedProject, target.path)
          .catch(() => target.path)
        if (normalizeWorktreePathKey(effectiveRoot) !== canonicalKey) {
          this.deps.diffCoordinator.clearProject(effectiveRoot)
          this.deps.fileLock.evictRootKey(effectiveRoot)
        }
      }

      // 4. Execute git worktree remove (with retry on Windows EBUSY inside GitWorktreeService)
      const result = await this.deps.worktrees.remove(project.rootPath, {
        ...input,
        worktreePath: target.path,
        vcsType: project.vcsType
      })

      // 5. Clear SQLite worktree bindings across all projects while preserving sessions, messages, and usage_records
      this.deps.repo.clearWorktreeBindingAcrossProjects(target.path)
      return result
    } finally {
      this.removingWorktrees.delete(canonicalKey)
    }
  }

  async pruneWorktrees(projectId: string): Promise<PruneWorktreesResult> {
    this.deps.assertNotClosing()
    const project = this.requireProject(projectId)
    const result = await this.deps.worktrees.prune(project.rootPath, {
      vcsType: project.vcsType
    })
    for (const prunedPath of result.prunedPaths) {
      this.deps.diffCoordinator.clearProject(prunedPath)
      this.deps.fileLock.evictRootKey(prunedPath)
      this.deps.repo.clearWorktreeBindingAcrossProjects(prunedPath)
    }
    return result
  }

  // ---------------- Session Groups & Session CRUD / Cascade Delete ----------------

  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): SessionGroup {
    const updated = this.deps.repo.updateSessionGroup(id, patch)
    if (updated.archivedAt !== null) {
      const pinned = this.deps.settings.get().pinnedSessionGroupIds ?? []
      if (pinned.includes(id)) {
        this.deps.updateSettings({ pinnedSessionGroupIds: pinned.filter((gid) => gid !== id) })
      }
    }
    return updated
  }

  deleteSessionGroup(id: string): void {
    this.deps.repo.deleteSessionGroup(id)
    const pinned = this.deps.settings.get().pinnedSessionGroupIds ?? []
    if (pinned.includes(id)) {
      this.deps.updateSettings({ pinnedSessionGroupIds: pinned.filter((gid) => gid !== id) })
    }
  }

  createSession<T extends CreateSessionInput>(input: T): CreateSessionReturn<T> {
    if (this.deletingProjects.has(input.projectId)) throw new Error('项目正在删除')
    if (this.relocatingProjects.has(input.projectId)) throw new Error('项目路径正在修改，请稍候')
    const project = this.deps.repo.getProject(input.projectId)
    if (!project) throw new Error(`Project not found: ${input.projectId}`)
    const resolved = resolveProjectSessionDefaults(project, this.deps.settings.get(), {
      targetEngine: input.engine
    })
    const engine = input.engine ?? resolved.engine
    if (!isEngineId(engine)) {
      throw new Error(`不支持的目标引擎: ${String(engine)}`)
    }
    const model = input.model !== undefined ? normalizeModelId(input.model) : resolved.model
    const mode = input.mode ?? resolved.mode
    if (input.worktree) {
      return this.createSessionWithWorktree(project, input, input.worktree, engine, model, mode) as CreateSessionReturn<T>
    }
    const { worktree: _ignoredWorktree, ...repoInput } = input
    const session = this.deps.repo.createSession({
      ...repoInput,
      engine,
      model,
      mode
    })
    this.deps.messageStore.writeMeta(session)
    return session as CreateSessionReturn<T>
  }

  private acquireWorktreeBindingReservation(worktreePath: string | null | undefined): () => void {
    const key = worktreePath?.trim() ? normalizeWorktreePathKey(worktreePath) : ''
    if (!key) return () => {}
    this.bindingWorktreeCounts.set(key, (this.bindingWorktreeCounts.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.bindingWorktreeCounts.get(key) ?? 1) - 1
      if (next <= 0) this.bindingWorktreeCounts.delete(key)
      else this.bindingWorktreeCounts.set(key, next)
    }
  }

  private async createSessionWithWorktree(
    project: Project,
    input: CreateSessionInput,
    worktreeInput: SessionWorktreeBindingInput,
    engine: EngineId,
    model: string | null,
    mode: UnifiedMode
  ): Promise<Session> {
    this.deps.assertNotClosing()
    const releaseInputReservation =
      worktreeInput.mode === 'existing'
        ? this.acquireWorktreeBindingReservation(worktreeInput.worktreePath)
        : () => {}
    let releaseResolvedReservation: () => void = () => {}
    try {
      const binding = await this.resolveWorktreeBinding(project, worktreeInput, input.title)
      releaseResolvedReservation = this.acquireWorktreeBindingReservation(binding.worktreePath)
      let createdSessionId: string | null = null
      try {
        this.deps.assertNotClosing()
        if (this.deletingProjects.has(project.id)) throw new Error('项目正在删除')
        if (this.relocatingProjects.has(project.id)) throw new Error('项目路径正在修改，请稍候')
        if (
          binding.worktreePath &&
          (this.isWorktreeRemoving(binding.worktreePath) || this.isWorktreeRemoving(binding.effectiveRoot))
        ) {
          throw new Error('目标 Worktree 正在删除中，请稍候重试')
        }
        const { worktree: _ignoredWorktree, ...repoInput } = input
        const session = this.deps.repo.createSession({
          ...repoInput,
          engine,
          model,
          mode,
          worktreePath: binding.worktreePath,
          worktreeBranch: binding.worktreeBranch,
          worktreeBaseRef: binding.worktreeBaseRef
        })
        createdSessionId = session.id
        this.deps.messageStore.writeMeta(session)
        return session
      } catch (err) {
        if (createdSessionId) {
          try {
            this.deps.repo.deleteSession(createdSessionId)
          } catch {
            // ignore rollback cleanup failure
          }
        }
        if (binding.createdWorktree) {
          await this.rollbackCreatedWorktree(project, binding.createdWorktree)
        }
        throw err
      }
    } finally {
      releaseResolvedReservation()
      releaseInputReservation()
    }
  }

  async switchEmptySessionEngine(sessionId: string, targetEngine: EngineId): Promise<Session> {
    this.deps.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，请稍候。')
    }
    if (!isEngineId(targetEngine)) {
      throw new Error(`不支持的目标引擎: ${String(targetEngine)}`)
    }
    const existing = this.deps.repo.getSession(sessionId)
    if (!existing) throw new Error(`Session not found: ${sessionId}`)
    if (existing.engine === targetEngine) return existing
    if (this.deps.turnExecution.isSessionBusy(sessionId)) {
      throw new Error('当前会话正在运行，无法直接切换引擎。')
    }
    const hasMessages = this.deps.messageStore.readMessages(sessionId).length > 0
    const hasBaselines = this.deps.repo.listDiffBaselines(sessionId).length > 0
    if (existing.externalSessionId !== null || hasMessages || hasBaselines) {
      throw new Error(
        `会话引擎已锁定（${existing.engine}），当前会话已有对话或变更记录，请使用「切换引擎继续」创建关联续接会话。`
      )
    }
    this.switchingEngineSessions.add(sessionId)
    try {
      try {
        await this.deps.adapters[existing.engine].closeSession(sessionId)
      } catch {
        // Ignore cleanup errors for an idle empty adapter session
      }
      this.deps.assertNotClosing()
      this.assertSessionAvailable(sessionId)
      const fresh = this.deps.repo.getSession(sessionId)
      if (!fresh) throw new Error(`Session not found: ${sessionId}`)
      if (
        fresh.externalSessionId !== null ||
        this.deps.messageStore.readMessages(sessionId).length > 0 ||
        this.deps.repo.listDiffBaselines(sessionId).length > 0
      ) {
        throw new Error(
          `会话引擎已锁定（${fresh.engine}），当前会话已有对话或变更记录，请使用「切换引擎继续」创建关联续接会话。`
        )
      }
      this.deps.clearSessionModelCache(sessionId)
      const project = this.deps.repo.getProject(fresh.projectId)
      const resolved = resolveProjectSessionDefaults(project, this.deps.settings.get(), {
        targetEngine
      })
      const updated = this.deps.repo.updateEmptySessionEngine(
        sessionId,
        targetEngine,
        resolved.model
      )
      await this.deps.messageStore.writeMetaAsync(updated)
      return this.hydrateSessionMeta(updated)
    } finally {
      this.switchingEngineSessions.delete(sessionId)
    }
  }

  updateSession(id: string, patch: UpdateSessionPatch): Session {
    const existing = this.deps.repo.getSession(id)
    const rawPatch = patch as Record<string, unknown>
    if ('engine' in rawPatch && rawPatch.engine !== undefined) {
      throw new Error(
        `会话引擎已锁定${existing ? `（${existing.engine}）` : ''}，禁止直接改写 engine；请使用「切换引擎继续」创建关联续接会话。`
      )
    }
    if (patch.mode !== undefined && existing && patch.mode !== existing.mode) {
      throw new Error('请通过 setSessionMode 切换会话权限模式以确保底层引擎确认生效。')
    }
    const {
      thoughtLevel: explicitThoughtLevel,
      serviceTier: explicitServiceTier,
      reasoningSummary: explicitReasoningSummary,
      snoozedUntil: explicitSnoozedUntil,
      pinnedSkill: explicitPinnedSkill,
      ...repoPatch
    } = patch
    const statusReset =
      repoPatch.unread === false && existing?.status === 'completed-unread'
        ? { status: 'idle' as const }
        : {}
    const updated = this.deps.repo.updateSession(id, { ...repoPatch, ...statusReset })
    let nextThoughtLevel: string | null | undefined
    if (explicitThoughtLevel !== undefined) {
      nextThoughtLevel = explicitThoughtLevel?.trim() || null
    } else if (repoPatch.model !== undefined) {
      const parsed = parseModelEffortSpec(repoPatch.model)
      if (parsed.effort !== null) {
        nextThoughtLevel = parsed.effort
      } else if (existing && parseModelEffortSpec(existing.model).effort !== null) {
        nextThoughtLevel = null
      }
    }
    const prevSnoozedUntil = this.getSessionSnoozedUntil(id)
    const prevPinnedSkill = this.getSessionPinnedSkill(id)
    const metaPatch: {
      thoughtLevel?: string | null
      serviceTier?: string | null
      reasoningSummary?: ReasoningSummaryLevel | null
      snoozedUntil?: number | null
      pinnedSkill?: PinnedSkillBinding | null
    } = {}
    if (nextThoughtLevel !== undefined) {
      metaPatch.thoughtLevel = nextThoughtLevel
    }
    if (explicitServiceTier !== undefined) {
      metaPatch.serviceTier = normalizeSessionServiceTier(explicitServiceTier)
    }
    if (explicitReasoningSummary !== undefined) {
      metaPatch.reasoningSummary = normalizeSessionReasoningSummary(explicitReasoningSummary)
    }
    let snoozeChanged = false
    let nextSnoozedUntil = prevSnoozedUntil
    if (updated.archivedAt !== null) {
      if (prevSnoozedUntil !== null || explicitSnoozedUntil !== undefined) {
        metaPatch.snoozedUntil = null
        nextSnoozedUntil = null
        snoozeChanged = prevSnoozedUntil !== null
      }
    } else if (explicitSnoozedUntil !== undefined) {
      nextSnoozedUntil = this.normalizeSnoozedUntilValue(explicitSnoozedUntil)
      metaPatch.snoozedUntil = nextSnoozedUntil
      snoozeChanged = prevSnoozedUntil !== nextSnoozedUntil
    }
    let pinnedSkillChanged = false
    let nextPinnedSkill = prevPinnedSkill
    if (explicitPinnedSkill !== undefined) {
      nextPinnedSkill = normalizePinnedSkillBinding(explicitPinnedSkill)
      metaPatch.pinnedSkill = nextPinnedSkill
      pinnedSkillChanged =
        (prevPinnedSkill?.name ?? null) !== (nextPinnedSkill?.name ?? null) ||
        (prevPinnedSkill?.label ?? null) !== (nextPinnedSkill?.label ?? null) ||
        (prevPinnedSkill?.description ?? null) !== (nextPinnedSkill?.description ?? null)
    }
    this.deps.messageStore.writeMeta(
      updated,
      Object.keys(metaPatch).length > 0 ? metaPatch : undefined
    )
    if (metaPatch.snoozedUntil !== undefined) {
      this.snoozedUntilBySession.set(id, nextSnoozedUntil)
      this.rescheduleSnoozeWakeTimer()
    }
    if (metaPatch.pinnedSkill !== undefined) {
      this.pinnedSkillBySession.set(id, nextPinnedSkill)
    }
    if ((snoozeChanged || pinnedSkillChanged) && !this.deps.isDbClosed()) {
      this.deps.emitSessionEvent(id, {
        type: 'session.meta',
        ...(snoozeChanged ? { snoozedUntil: nextSnoozedUntil } : {}),
        ...(pinnedSkillChanged ? { pinnedSkill: nextPinnedSkill } : {})
      })
    }
    if (updated.archivedAt !== null) {
      this.releaseIdleArchivedSession(id)
    }
    return this.hydrateSessionMeta(updated)
  }

  private releaseIdleArchivedSession(sessionId: string): void {
    if (
      this.deps.isDbClosed() ||
      this.switchingEngineSessions.has(sessionId) ||
      this.deps.turnExecution.hasInFlightSessionWork(sessionId)
    ) {
      return
    }
    const session = this.deps.repo.getSession(sessionId)
    if (session && isEngineId(session.engine)) {
      const adapter = this.deps.adapters[session.engine]
      if (adapter) {
        void adapter.closeSession(sessionId).catch(() => {})
      }
    }
    this.deps.events.clearSessionBuffer(sessionId)
    this.deps.clearSessionModelCache(sessionId)
    this.deps.clearSessionRateLimitCache(sessionId)
  }

  async batchSessions(action: SessionBatchAction): Promise<void> {
    if (action.action === 'delete') {
      for (const sessionId of action.sessionIds) {
        await this.deleteSession(sessionId)
      }
      return
    }
    this.deps.repo.batchSessions(action)
    if (action.action === 'archive') {
      for (const sessionId of action.sessionIds) {
        this.clearSessionSnoozeIfActive(sessionId, false)
        this.releaseIdleArchivedSession(sessionId)
      }
    }
  }

  async deleteSession(id: string): Promise<void> {
    if (this.switchingEngineSessions.has(id)) {
      throw new Error('当前会话正在切换引擎，请稍候重试。')
    }
    if (!this.deps.repo.getSession(id)) return
    this.deletingSessions.add(id)
    this.deps.onSessionDeleting?.(id)
    this.deps.diffCoordinator.abortSessionBaselinesForDelete(id)
    const hadActiveTurn = this.deps.turnExecution.markTurnAbortedForDelete(id)
    try {
      await this.deps.turnExecution.waitForInFlightBeforeAdapterClose(id)

      const session = this.deps.repo.getSession(id)
      if (session) {
        const adapter = isEngineId(session.engine)
          ? this.deps.adapters[session.engine]
          : undefined
        if (adapter) {
          try {
            if (hadActiveTurn) await adapter.abortTurn(id)
          } finally {
            await adapter.closeSession(id)
          }
        }
      }
      const waitedCompacting = await this.deps.turnExecution.waitForCompactingForDelete(id)
      if (waitedCompacting && session && isEngineId(session.engine)) {
        await this.deps.adapters[session.engine].closeSession(id)
      }
      this.deps.events.clearSession(id)
      this.deps.hostMcp.revokeSessionEndpoint(id)
      this.deps.approvalPolicy.clearSessionOnDelete(id)
      this.deps.turnExecution.clearSessionState(id)
      this.deps.coldStartInterruptedSessions.delete(id)
      this.snoozedUntilBySession.delete(id)
      this.pinnedSkillBySession.delete(id)
      this.rescheduleSnoozeWakeTimer()
      this.deps.repo.deleteSession(id)
      this.deps.diffCoordinator.clearSessionArtifacts(id)
      this.deps.sessionSearch.invalidateSession(id)
      await this.deps.waitRunbookSessionReleased?.(id)
      await this.deps.messageStore.flushSession(id)
      await fs.promises.rm(this.deps.paths.sessionDir(id), { recursive: true, force: true })
      this.deps.clearSessionModelCache(id)
      this.deps.clearSessionRateLimitCache(id)
    } finally {
      this.deletingSessions.delete(id)
    }
  }

  // ---------------- Session Handoffs, Engine Switch & Native Fork ----------------

  listSessionHandoffs(sessionId: string): HandoffFileMeta[] {
    if (!this.deps.repo.getSession(sessionId)) {
      return []
    }
    return this.deps.handoffs.list(sessionId)
  }

  readSessionHandoff(sessionId: string, fileName: string): HandoffFileContent {
    if (!this.deps.repo.getSession(sessionId)) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    return this.deps.handoffs.read(sessionId, fileName)
  }

  async prepareEngineSwitchHandoff(
    sessionId: string,
    targetEngine: EngineId
  ): Promise<EngineSwitchPreview> {
    return this.deps.handoffPack.prepareEngineSwitchHandoff(sessionId, targetEngine)
  }

  async switchSessionEngine(
    input: SwitchSessionEngineInput,
    opts?: {
      isRemoteTriggered?: boolean
      forceApproval?: boolean
      allowRemoteTurbo?: boolean
      remoteDeviceId?: string
    }
  ): Promise<SwitchSessionEngineResult> {
    this.assertSessionAvailable(input.sourceSessionId)
    const created = this.deps.handoffPack.createSwitchedSession(input)
    if (input.autoSend) {
      const initialText = input.initialPrompt?.trim() || DEFAULT_CONTINUATION_PROMPT
      await this.deps.sendPrompt(
        {
          sessionId: created.newSession.id,
          text: initialText,
          mode: created.newSession.mode,
          model: created.newSession.model
        },
        opts
      )
      const refreshed = this.deps.repo.getSession(created.newSession.id) ?? created.newSession
      return {
        ...created,
        newSession: refreshed
      }
    }
    return created
  }

  async forkSessionFromMessage(input: ForkSessionInput): Promise<ForkSessionResult> {
    this.deps.assertNotClosing()
    this.assertSessionAvailable(input.sourceSessionId)
    const sourceSession = this.deps.repo.getSession(input.sourceSessionId)
    if (!sourceSession) throw new Error(`Session not found: ${input.sourceSessionId}`)
    const project = this.deps.repo.getProject(sourceSession.projectId)
    if (!project) throw new Error(`Project not found: ${sourceSession.projectId}`)

    const sourceMessages = this.deps.messageStore.readMessages(sourceSession.id)
    const targetIdx = sourceMessages.findIndex((m) => m.id === input.upToMessageId)
    if (targetIdx < 0) {
      throw new Error(`Message not found in source session: ${input.upToMessageId}`)
    }

    const targetEngine = input.targetEngine ?? sourceSession.engine
    if (!isEngineId(targetEngine)) {
      throw new Error(`不支持的目标引擎: ${String(targetEngine)}`)
    }

    const releaseInputReservation =
      input.worktree?.mode === 'existing'
        ? this.acquireWorktreeBindingReservation(input.worktree.worktreePath)
        : !input.worktree && sourceSession.worktreePath?.trim()
          ? this.acquireWorktreeBindingReservation(sourceSession.worktreePath)
          : () => {}
    let releaseResolvedReservation: () => void = () => {}
    try {
      let binding: ResolvedWorktreeBinding
      if (input.worktree) {
        binding = await this.resolveWorktreeBinding(
          project,
          input.worktree,
          input.title ?? sourceSession.title
        )
      } else if (sourceSession.worktreePath?.trim()) {
        if (this.isWorktreeRemoving(sourceSession.worktreePath)) {
          throw new Error('源会话绑定的 Worktree 正在删除中，请稍候重试')
        }
        const effectiveRoot = await this.deps.resolveSessionWorkRoot(sourceSession, project)
        if (
          this.isWorktreeRemoving(sourceSession.worktreePath) ||
          this.isWorktreeRemoving(effectiveRoot)
        ) {
          throw new Error('源会话绑定的 Worktree 正在删除中，请稍候重试')
        }
        if (!fs.existsSync(effectiveRoot)) {
          throw new WorktreeError('WORKTREE_NOT_FOUND', `Worktree 目录已缺失：${effectiveRoot}`)
        }
        binding = {
          worktreePath: sourceSession.worktreePath,
          worktreeBranch: sourceSession.worktreeBranch ?? null,
          worktreeBaseRef: sourceSession.worktreeBaseRef ?? null,
          effectiveRoot
        }
      } else {
        binding = {
          worktreePath: null,
          worktreeBranch: null,
          worktreeBaseRef: null,
          effectiveRoot: path.resolve(project.rootPath)
        }
      }
      releaseResolvedReservation = this.acquireWorktreeBindingReservation(binding.worktreePath)

      const effectiveProject =
        binding.effectiveRoot === project.rootPath
          ? project
          : { ...project, rootPath: binding.effectiveRoot }
      const worktreeMeta: SessionWorktreeMetadata = {
        worktreePath: binding.worktreePath,
        worktreeBranch: binding.worktreeBranch,
        worktreeBaseRef: binding.worktreeBaseRef,
        effectiveRoot: binding.effectiveRoot
      }

      try {
        const adapter = this.deps.adapters[sourceSession.engine]
        const canTryNative =
          targetEngine === sourceSession.engine &&
          Boolean(sourceSession.externalSessionId) &&
          typeof adapter.forkExternalSession === 'function'

        if (canTryNative) {
          const newSessionId = crypto.randomUUID()
          const isLatestMessage = targetIdx === sourceMessages.length - 1
          const targetMessage = sourceMessages[targetIdx]!
          const targetTurnId =
            targetMessage.role === 'assistant' &&
            typeof targetMessage.turnId === 'string' &&
            targetMessage.turnId.trim()
              ? targetMessage.turnId.trim()
              : null
          const sourceMeta = this.deps.messageStore.readMeta(sourceSession.id)
          let nativeFork: AgentForkSessionResult | null = null
          try {
            nativeFork = await adapter.forkExternalSession!(
              {
                sourceSessionId: sourceSession.id,
                targetSessionId: newSessionId,
                cwd: binding.effectiveRoot,
                mode: input.mode ?? sourceSession.mode,
                model: sourceSession.model,
                thoughtLevel: sourceMeta?.thoughtLevel ?? null,
                serviceTier: normalizeSessionServiceTier(sourceMeta?.serviceTier),
                reasoningSummary: normalizeSessionReasoningSummary(sourceMeta?.reasoningSummary),
                sourceExternalSessionId: sourceSession.externalSessionId!,
                isLatestMessage,
                lastTurnId: targetTurnId
              },
              this.deps.turnExecution.createAdapterCallbacks(effectiveProject)
            )
          } catch (err) {
            this.deps.hostMcp.revokeSessionEndpoint(newSessionId)
            if (this.deps.isDbClosed()) throw err
            // Fall through to HandoffPackService Markdown handoff fork
          }
          if (nativeFork?.externalSessionId) {
            try {
              this.deps.assertNotClosing()
              return this.deps.handoffPack.createNativeForkedSession({
                input,
                newSessionId,
                externalSessionId: nativeFork.externalSessionId,
                worktreeBinding: worktreeMeta
              })
            } catch (err) {
              await adapter.closeSession(newSessionId).catch(() => {})
              this.deps.hostMcp.revokeSessionEndpoint(newSessionId)
              throw err
            }
          }
          this.deps.assertNotClosing()
          this.deps.hostMcp.revokeSessionEndpoint(newSessionId)
        }

        this.deps.assertNotClosing()
        return this.deps.handoffPack.forkSessionFromMessage(input, worktreeMeta)
      } catch (err) {
        if (binding.createdWorktree) {
          await this.rollbackCreatedWorktree(project, binding.createdWorktree)
        }
        throw err
      }
    } finally {
      releaseResolvedReservation()
      releaseInputReservation()
    }
  }

  getSessionLineage(sessionId: string): SessionLineage {
    return this.deps.handoffPack.getSessionLineage(sessionId)
  }

  // ---------------- Backup Hot-Reload Reset & Disposal ----------------

  async resetWorkspaceAfterBackupRestore(preRestoreSessions: Session[]): Promise<void> {
    // Close all pre-restore & post-restore idle adapter sessions without disposing adapters,
    // and revoke all previously issued host MCP session tokens so old processes cannot cross-talk.
    const postRestoreSessions = this.deps.repo.listSessions()
    const sessionCloseTasks: Array<Promise<void>> = []
    const seenEngineSessions = new Set<string>()
    for (const s of [...preRestoreSessions, ...postRestoreSessions]) {
      const key = `${s.engine}:${s.id}`
      if (seenEngineSessions.has(key)) continue
      seenEngineSessions.add(key)
      const adapter = isEngineId(s.engine) ? this.deps.adapters[s.engine] : undefined
      if (!adapter) continue
      sessionCloseTasks.push(
        adapter.closeSession(s.id).catch(() => {
          // Ignore close errors for idle/nonexistent adapter sessions
        })
      )
    }
    for (const adapter of Object.values(this.deps.adapters)) {
      const bulkCloseAdapter = adapter as IAgentAdapter & {
        closeAllSessions?: () => Promise<void>
      }
      if (typeof bulkCloseAdapter.closeAllSessions === 'function') {
        sessionCloseTasks.push(bulkCloseAdapter.closeAllSessions().catch(() => {}))
      }
    }
    await Promise.allSettled(sessionCloseTasks)

    this.deps.hostMcp.revokeAllSessionEndpoints()

    // Close terminals belonging to projects that no longer exist or changed rootPath after restore;
    // keep terminals pointing at still-valid registered Git worktrees of the restored project.
    const restoredProjectsById = new Map(this.deps.repo.listProjects().map((p) => [p.id, p]))
    const validWorktreesByProject = new Map<string, WorktreeInfo[]>()
    for (const term of this.deps.terminals.listAll()) {
      const restoredProject = restoredProjectsById.get(term.projectId)
      if (!restoredProject) {
        this.deps.terminals.close(term.terminalId)
        continue
      }
      if (
        normalizeWorktreePathKey(restoredProject.rootPath) === normalizeWorktreePathKey(term.cwd)
      ) {
        continue
      }
      let isValidWorktreeTerminal = false
      if (restoredProject.vcsType === 'git' && fs.existsSync(term.cwd)) {
        let worktrees = validWorktreesByProject.get(restoredProject.id)
        if (!worktrees) {
          worktrees = await this.deps.worktrees
            .list(restoredProject.rootPath, { vcsType: 'git', includeStatus: false })
            .catch(() => [] as WorktreeInfo[])
          validWorktreesByProject.set(restoredProject.id, worktrees)
        }
        isValidWorktreeTerminal = worktrees.some(
          (wt) => !wt.bare && !wt.missing && isPathInsideOrEqual(wt.path, term.cwd)
        )
      }
      if (!isValidWorktreeTerminal) {
        this.deps.terminals.close(term.terminalId)
      }
    }

    this.deps.events.clearAll()
    this.deps.diffCoordinator.clearAllState()
    this.deps.coldStartInterruptedSessions.clear()
    this.deps.clearAllSessionRuntimeCaches()
    this.deps.approvalPolicy.clearAll()
    this.deps.turnExecution.clearCachesOnRestore()
    this.pinnedSkillBySession.clear()
    this.deps.sessionSearch.clearCache()
    this.reconcileColdStartInterruptedSessions()
    this.bootstrapSnoozeTimers()
  }

  dispose(): void {
    this.clearSnoozeWakeTimer()
  }
}

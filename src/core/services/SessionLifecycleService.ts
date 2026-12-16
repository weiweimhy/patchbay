import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  EngineId,
  EventEnvelope,
  ReasoningSummaryLevel,
  UnifiedEvent,
  UnifiedMode
} from '@shared/events'
import { parseModelEffortSpec } from '@shared/modelSpec'
import { normalizeModelId, resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { WorkspaceSnapshot } from '@shared/transport'
import type {
  EngineSwitchPreview,
  ForkSessionInput,
  ForkSessionResult,
  HandoffFileContent,
  HandoffFileMeta,
  InterruptedSessionRecoveryItem,
  PatchbaySettings,
  PinnedSkillBinding,
  Project,
  RelocateProjectOptions,
  RelocateProjectResult,
  Session,
  SessionBatchAction,
  SessionGroup,
  SessionLineage,
  SwitchSessionEngineInput,
  SwitchSessionEngineResult
} from '@shared/types'
import type { EventRingBuffer } from '../adapters/EventRingBuffer'
import type { IAgentAdapter } from '../adapters/types'
import {
  type SettingsStore,
  recordPreviousProjectRootPath,
  replaceRecentProjectEntry,
  upsertRecentProjectEntry
} from '../config/SettingsStore'
import type { PatchbayRepository } from '../db/repositories'
import { DEFAULT_CONTINUATION_PROMPT, type HandoffPackService } from '../handoff/HandoffPackService'
import type { HandoffStore } from '../handoff/HandoffStore'
import type { PatchbayHostMcpServer } from '../mcp/PatchbayHostMcpServer'
import type { PatchbayPaths } from '../paths'
import type { TerminalManager } from '../terminal/TerminalManager'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'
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
  sendPrompt: (input: SendPromptInput, opts?: SendPromptOptions) => Promise<void>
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
    const activeApprovalSessionIds = new Set<string>()
    this.deps.approvalPolicy.collectActiveSessionIds(activeApprovalSessionIds)
    const busySessions = sessions.filter(
      (s) =>
        s.status === 'running' ||
        s.status === 'waiting-approval' ||
        s.status === 'waiting-input' ||
        this.deps.turnExecution.isSessionBusy(s.id) ||
        this.switchingEngineSessions.has(s.id) ||
        activeApprovalSessionIds.has(s.id)
    )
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
        for (const session of sessions) {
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
    try {
      const targetProject = this.deps.repo.getProject(id)
      for (const session of this.deps.repo.listSessions(id)) await this.deleteSession(session.id)
      for (const term of this.deps.terminals.listByProject(id)) {
        this.deps.terminals.close(term.terminalId)
      }
      if (targetProject) {
        this.deps.diffCoordinator.clearProject(targetProject.rootPath)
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

  createSession(input: CreateSessionInput): Session {
    if (this.deletingProjects.has(input.projectId)) throw new Error('项目正在删除')
    if (this.relocatingProjects.has(input.projectId)) throw new Error('项目路径正在修改，请稍候')
    const project = this.deps.repo.getProject(input.projectId)
    if (!project) throw new Error(`Project not found: ${input.projectId}`)
    const resolved = resolveProjectSessionDefaults(project, this.deps.settings.get(), {
      targetEngine: input.engine
    })
    const engine = input.engine ?? resolved.engine
    if (engine !== 'agy' && engine !== 'codex') {
      throw new Error(`不支持的目标引擎: ${String(engine)}`)
    }
    const session = this.deps.repo.createSession({
      ...input,
      engine,
      model: input.model !== undefined ? normalizeModelId(input.model) : resolved.model,
      mode: input.mode ?? resolved.mode
    })
    this.deps.messageStore.writeMeta(session)
    return session
  }

  async switchEmptySessionEngine(sessionId: string, targetEngine: EngineId): Promise<Session> {
    this.deps.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，请稍候。')
    }
    if (targetEngine !== 'agy' && targetEngine !== 'codex') {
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
    return this.hydrateSessionMeta(updated)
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
      }
    }
  }

  async deleteSession(id: string): Promise<void> {
    if (this.switchingEngineSessions.has(id)) {
      throw new Error('当前会话正在切换引擎，请稍候重试。')
    }
    if (!this.deps.repo.getSession(id)) return
    this.deletingSessions.add(id)
    this.deps.diffCoordinator.abortSessionBaselinesForDelete(id)
    const hadActiveTurn = this.deps.turnExecution.markTurnAbortedForDelete(id)
    try {
      await this.deps.turnExecution.waitForInFlightBeforeAdapterClose(id)

      const session = this.deps.repo.getSession(id)
      if (session) {
        const adapter =
          session.engine === 'agy' || session.engine === 'codex'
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
      if (waitedCompacting && session && (session.engine === 'agy' || session.engine === 'codex')) {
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
    opts?: { isRemoteTriggered?: boolean; forceApproval?: boolean }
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
    if (targetEngine !== 'agy' && targetEngine !== 'codex') {
      throw new Error(`不支持的目标引擎: ${String(targetEngine)}`)
    }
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
      try {
        const nativeFork = await adapter.forkExternalSession!(
          {
            sourceSessionId: sourceSession.id,
            targetSessionId: newSessionId,
            cwd: project.rootPath,
            mode: input.mode ?? sourceSession.mode,
            model: sourceSession.model,
            thoughtLevel: sourceMeta?.thoughtLevel ?? null,
            serviceTier: normalizeSessionServiceTier(sourceMeta?.serviceTier),
            reasoningSummary: normalizeSessionReasoningSummary(sourceMeta?.reasoningSummary),
            sourceExternalSessionId: sourceSession.externalSessionId!,
            isLatestMessage,
            lastTurnId: targetTurnId
          },
          this.deps.turnExecution.createAdapterCallbacks(project)
        )
        this.deps.assertNotClosing()
        if (nativeFork?.externalSessionId) {
          return this.deps.handoffPack.createNativeForkedSession({
            input,
            newSessionId,
            externalSessionId: nativeFork.externalSessionId
          })
        }
        this.deps.hostMcp.revokeSessionEndpoint(newSessionId)
      } catch (err) {
        this.deps.hostMcp.revokeSessionEndpoint(newSessionId)
        if (this.deps.isDbClosed()) throw err
        // Fall through to HandoffPackService Markdown handoff fork
      }
    }

    this.deps.assertNotClosing()
    return this.deps.handoffPack.forkSessionFromMessage(input)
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
      const adapter =
        s.engine === 'agy' || s.engine === 'codex' ? this.deps.adapters[s.engine] : undefined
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

    // Close terminals belonging to projects that no longer exist or changed rootPath after restore
    const restoredProjectsById = new Map(this.deps.repo.listProjects().map((p) => [p.id, p]))
    for (const term of this.deps.terminals.listAll()) {
      const restoredProject = restoredProjectsById.get(term.projectId)
      if (!restoredProject || path.resolve(restoredProject.rootPath) !== path.resolve(term.cwd)) {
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

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { ReasoningSummaryLevel } from '@shared/events'
import type {
  ChatMessage,
  ChatMessageFeedback,
  OrchestrationDispatchKind,
  PinnedSkillBinding,
  Session,
  SessionHistoryCorruption,
  StagedAttachment
} from '@shared/types'
import type { PatchbayPaths } from '../paths'

export type SessionMessagesCorruptionReason = SessionHistoryCorruption['reason']

export interface SessionMessagesReadResult {
  messages: ChatMessage[]
  corruption: SessionHistoryCorruption | null
}

export interface SessionMetaFile {
  id: string
  projectId: string
  engine: Session['engine']
  lastActiveAt: number
  pinned: boolean
  neverExpire: boolean
  parentSessionId?: string | null
  handoffPath?: string | null
  handoffInjected?: boolean
  thoughtLevel?: string | null
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  importSourceHash?: string | null
  importedFromPath?: string | null
  importedAt?: number | null
  snoozedUntil?: number | null
  pinnedSkill?: PinnedSkillBinding | null
  status?: Session['status']
  externalSessionId?: string | null
  dispatchedBySessionId?: string | null
  dispatchKind?: OrchestrationDispatchKind | null
  orchestrationRootId?: string | null
  runbookRunId?: string | null
  runbookStepId?: string | null
  dispatchedAt?: number | null
}

type MetaReadOutcome =
  | { kind: 'ok'; meta: SessionMetaFile }
  | { kind: 'missing' }
  | { kind: 'corrupt'; error: unknown }
  | { kind: 'io-error'; error: unknown }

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

function sleepAsync(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function normalizeSnoozedUntil(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  return Math.floor(raw)
}

const VALID_DISPATCH_KINDS = new Set<OrchestrationDispatchKind>([
  'mcp-create',
  'mcp-fork',
  'switch-engine',
  'manual-fork',
  'runbook'
])

function normalizeOptionalId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null
}

function normalizeDispatchKind(raw: unknown): OrchestrationDispatchKind | null {
  if (typeof raw !== 'string') return null
  return VALID_DISPATCH_KINDS.has(raw as OrchestrationDispatchKind)
    ? (raw as OrchestrationDispatchKind)
    : null
}

export function normalizePinnedSkillBinding(raw: unknown): PinnedSkillBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.name !== 'string') return null
  const name = obj.name.trim().replace(/^[/|$]+/, '')
  if (!name || name.length > 128 || /[\s\r\n]/.test(name)) return null
  const normalized: PinnedSkillBinding = { name }
  if (typeof obj.label === 'string') {
    const label = obj.label.trim().slice(0, 128)
    if (label && label !== name) normalized.label = label
  }
  if (typeof obj.description === 'string') {
    const description = obj.description.trim().slice(0, 500)
    if (description) normalized.description = description
  }
  if (obj.source === 'project' || obj.source === 'user' || obj.source === 'builtin') {
    normalized.source = obj.source
  }
  if (typeof obj.pinnedAt === 'number' && Number.isFinite(obj.pinnedAt) && obj.pinnedAt > 0) {
    normalized.pinnedAt = Math.floor(obj.pinnedAt)
  }
  return normalized
}

type PendingSyncMessageOp =
  | { kind: 'append'; message: ChatMessage }
  | { kind: 'feedback'; messageId: string; feedback: ChatMessageFeedback | null }
  | { kind: 'save'; messages: ChatMessage[] }

type PendingSyncMetaOp =
  | { kind: 'write'; session: Session; opts?: Parameters<SessionMessageStore['writeMeta']>[1] }
  | { kind: 'handoffInjected' }

export interface SessionMessageStoreOptions {
  onMessagesWritten?: (sessionId: string) => void
}

export class SessionMessageStore {
  private readonly lastCorruptionBySession = new Map<string, SessionHistoryCorruption>()
  private readonly messageLocks = new Map<string, Promise<void>>()
  private readonly metaLocks = new Map<string, Promise<void>>()
  private readonly syncMessageGen = new Map<string, number>()
  private readonly syncMetaGen = new Map<string, number>()
  private readonly activeWriteSyncMessageOps = new Map<string, PendingSyncMessageOp[]>()
  private readonly activeWriteSyncMetaOps = new Map<string, PendingSyncMetaOp[]>()
  private readonly unpersistedMessageOps = new Map<string, PendingSyncMessageOp[]>()
  private readonly unpersistedMetaOps = new Map<string, PendingSyncMetaOp[]>()
  private onMessagesWritten?: (sessionId: string) => void

  constructor(private readonly paths: PatchbayPaths, options?: SessionMessageStoreOptions) {
    this.onMessagesWritten = options?.onMessagesWritten
  }

  setOnMessagesWritten(handler?: (sessionId: string) => void): void {
    this.onMessagesWritten = handler
  }

  private notifyMessagesWritten(sessionId: string): void {
    if (!this.onMessagesWritten) return
    try {
      this.onMessagesWritten(sessionId)
    } catch {
      // Never allow search-index observer errors to disrupt message persistence
    }
  }

  private async runWithSessionLock<T>(
    lockMap: Map<string, Promise<void>>,
    sessionId: string,
    task: () => Promise<T>
  ): Promise<T> {
    const prev = lockMap.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => {}).then(() => current)
    lockMap.set(sessionId, tail)
    await prev.catch(() => {})
    try {
      return await task()
    } finally {
      release()
      if (lockMap.get(sessionId) === tail) {
        lockMap.delete(sessionId)
      }
    }
  }

  private withMessageLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    return this.runWithSessionLock(this.messageLocks, sessionId, task)
  }

  private withMetaLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    return this.runWithSessionLock(this.metaLocks, sessionId, task)
  }

  private applyMessageOps(
    base: ChatMessage[],
    ops: readonly PendingSyncMessageOp[]
  ): ChatMessage[] {
    let working = base
    for (const op of ops) {
      if (op.kind === 'save') {
        working = [...op.messages]
      } else if (op.kind === 'append') {
        if (!working.some((m) => m.id === op.message.id)) {
          working = [...working, op.message]
        }
      } else {
        const idx = working.findIndex((m) => m.id === op.messageId)
        if (idx >= 0) {
          const nextMsg: ChatMessage = { ...working[idx]! }
          if (op.feedback === null) {
            delete nextMsg.feedback
          } else {
            nextMsg.feedback = op.feedback
          }
          const nextList = [...working]
          nextList[idx] = nextMsg
          working = nextList
        }
      }
    }
    return working
  }

  private applyMetaOps(
    base: SessionMetaFile | null,
    ops: readonly PendingSyncMetaOp[]
  ): SessionMetaFile | null {
    let working = base
    for (const op of ops) {
      if (op.kind === 'handoffInjected') {
        if (working) {
          working = { ...working, handoffInjected: true }
        }
      } else {
        working = this.mergeSessionMeta(op.session, working, op.opts)
      }
    }
    return working
  }

  private recordCommittedSyncMessageOp(sessionId: string, op: PendingSyncMessageOp): void {
    this.syncMessageGen.set(sessionId, (this.syncMessageGen.get(sessionId) ?? 0) + 1)
    this.unpersistedMessageOps.delete(sessionId)
    this.activeWriteSyncMessageOps.get(sessionId)?.push(op)
  }

  private recordCommittedSyncMetaOp(sessionId: string, op: PendingSyncMetaOp): void {
    this.syncMetaGen.set(sessionId, (this.syncMetaGen.get(sessionId) ?? 0) + 1)
    this.unpersistedMetaOps.delete(sessionId)
    this.activeWriteSyncMetaOps.get(sessionId)?.push(op)
  }

  async flushSession(sessionId: string): Promise<void> {
    // Re-check until both chains drain so queued follow-ups also finish before deleteSession
    while (this.messageLocks.has(sessionId) || this.metaLocks.has(sessionId)) {
      await Promise.allSettled([
        this.messageLocks.get(sessionId),
        this.metaLocks.get(sessionId)
      ])
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.messageLocks.size > 0 || this.metaLocks.size > 0) {
      await Promise.allSettled([...this.messageLocks.values(), ...this.metaLocks.values()])
    }
  }

  private atomicWriteFileSync(filePath: string, content: string): void {
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' })
      const retryDelays = process.platform === 'win32' ? WIN_RENAME_RETRY_DELAYS_MS : []
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          fs.renameSync(tmpPath, filePath)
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
        // ignore cleanup errors
      }
      throw err
    }
  }

  private async atomicWriteFileAsync(filePath: string, content: string): Promise<void> {
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      await fs.promises.writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx' })
      const retryDelays = process.platform === 'win32' ? WIN_RENAME_RETRY_DELAYS_MS : []
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          await fs.promises.rename(tmpPath, filePath)
          return
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          const retryable =
            process.platform === 'win32' &&
            attempt < retryDelays.length &&
            (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
          if (!retryable) throw err
          await sleepAsync(retryDelays[attempt]!)
        }
      }
    } catch (err) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
      throw err
    }
  }

  private parseMetaContent(raw: string): MetaReadOutcome {
    try {
      const parsed = JSON.parse(stripUtf8Bom(raw))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { kind: 'ok', meta: parsed as SessionMetaFile }
      }
      return { kind: 'corrupt', error: new Error('Invalid session meta shape') }
    } catch (err) {
      return { kind: 'corrupt', error: err }
    }
  }

  private readMetaOutcome(sessionId: string): MetaReadOutcome {
    const filePath = this.paths.sessionMetaPath(sessionId)
    try {
      return this.parseMetaContent(fs.readFileSync(filePath, 'utf8'))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'missing' }
      }
      return { kind: 'io-error', error: err }
    }
  }

  private async readMetaOutcomeAsync(sessionId: string): Promise<MetaReadOutcome> {
    const filePath = this.paths.sessionMetaPath(sessionId)
    try {
      return this.parseMetaContent(await fs.promises.readFile(filePath, 'utf8'))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'missing' }
      }
      return { kind: 'io-error', error: err }
    }
  }

  private quarantineCorruptMeta(sessionId: string): void {
    const filePath = this.paths.sessionMetaPath(sessionId)
    const backupPath = `${filePath}.corrupt-${Date.now()}.bak`
    try {
      fs.copyFileSync(filePath, backupPath)
    } catch {
      // Best-effort forensic quarantine; do not block recovery write
    }
  }

  readMeta(sessionId: string): SessionMetaFile | null {
    const outcome = this.readMetaOutcome(sessionId)
    return outcome.kind === 'ok' ? outcome.meta : null
  }

  async readMetaAsync(sessionId: string): Promise<SessionMetaFile | null> {
    const outcome = await this.readMetaOutcomeAsync(sessionId)
    return outcome.kind === 'ok' ? outcome.meta : null
  }

  readSnoozedUntil(sessionId: string): number | null {
    const meta = this.readMeta(sessionId)
    return normalizeSnoozedUntil(meta?.snoozedUntil)
  }

  readPinnedSkill(sessionId: string): PinnedSkillBinding | null {
    const meta = this.readMeta(sessionId)
    return normalizePinnedSkillBinding(meta?.pinnedSkill)
  }

  writeMeta(
    session: Session,
    opts?: {
      handoffInjected?: boolean
      thoughtLevel?: string | null
      serviceTier?: string | null
      reasoningSummary?: ReasoningSummaryLevel | null
      importSourceHash?: string | null
      importedFromPath?: string | null
      importedAt?: number | null
      snoozedUntil?: number | null
      pinnedSkill?: PinnedSkillBinding | null
      status?: Session['status']
      externalSessionId?: string | null
      dispatchedBySessionId?: string | null
      dispatchKind?: OrchestrationDispatchKind | null
      orchestrationRootId?: string | null
      runbookRunId?: string | null
      runbookStepId?: string | null
      dispatchedAt?: number | null
    }
  ): void {
    this.paths.ensureSessionDirs(session.id)
    const outcome = this.readMetaOutcome(session.id)
    if (outcome.kind === 'io-error') {
      throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error))
    }
    if (outcome.kind === 'corrupt') {
      this.quarantineCorruptMeta(session.id)
    }
    const diskPrev = outcome.kind === 'ok' ? outcome.meta : null
    const unpersisted = this.unpersistedMetaOps.get(session.id)
    const prev = unpersisted?.length ? this.applyMetaOps(diskPrev, unpersisted) : diskPrev
    const meta = this.mergeSessionMeta(session, prev, opts)
    this.atomicWriteFileSync(
      this.paths.sessionMetaPath(session.id),
      `${JSON.stringify(meta, null, 2)}\n`
    )
    this.recordCommittedSyncMetaOp(session.id, { kind: 'write', session, opts })
  }

  isHandoffInjected(sessionId: string): boolean {
    const meta = this.readMeta(sessionId)
    if (typeof meta?.handoffInjected === 'boolean') {
      return meta.handoffInjected
    }
    return this.readMessages(sessionId).some((m) => m.role === 'user')
  }

  markHandoffInjected(sessionId: string): void {
    const outcome = this.readMetaOutcome(sessionId)
    if (outcome.kind !== 'ok') return
    const unpersisted = this.unpersistedMetaOps.get(sessionId)
    const prev = unpersisted?.length ? this.applyMetaOps(outcome.meta, unpersisted) : outcome.meta
    if (!prev) return
    if (prev.handoffInjected === true && !unpersisted?.length) return
    const next: SessionMetaFile = { ...prev, handoffInjected: true }
    this.paths.ensureSessionDirs(sessionId)
    this.atomicWriteFileSync(
      this.paths.sessionMetaPath(sessionId),
      `${JSON.stringify(next, null, 2)}\n`
    )
    this.recordCommittedSyncMetaOp(sessionId, { kind: 'handoffInjected' })
  }

  getLastCorruption(sessionId: string): SessionHistoryCorruption | null {
    return this.lastCorruptionBySession.get(sessionId) ?? null
  }

  private async ensureSessionDirsAsync(sessionId: string): Promise<void> {
    await fs.promises.mkdir(this.paths.sessionDir(sessionId), { recursive: true })
    await fs.promises.mkdir(this.paths.sessionTmpDir(sessionId), { recursive: true })
    await fs.promises.mkdir(this.paths.sessionTrashDir(sessionId), { recursive: true })
    await fs.promises.mkdir(this.paths.sessionBaselinesDir(sessionId), { recursive: true })
    await fs.promises.mkdir(this.paths.sessionCheckpointsDir(sessionId), { recursive: true })
    await fs.promises.mkdir(this.paths.sessionHandoffDir(sessionId), { recursive: true })
  }

  private mergeSessionMeta(
    session: Session,
    prev: SessionMetaFile | null,
    opts?: Parameters<SessionMessageStore['writeMeta']>[1]
  ): SessionMetaFile {
    const meta: SessionMetaFile = {
      id: session.id,
      projectId: session.projectId,
      engine: session.engine,
      lastActiveAt: session.lastActiveAt,
      pinned: session.pinned,
      neverExpire: session.neverExpire,
      parentSessionId: session.parentSessionId,
      handoffPath: session.handoffPath
    }
    const nextStatus = opts?.status !== undefined ? opts.status : prev?.status
    if (nextStatus !== undefined) meta.status = nextStatus
    const nextExternalSessionId =
      opts?.externalSessionId !== undefined ? opts.externalSessionId : prev?.externalSessionId
    if (nextExternalSessionId !== undefined) meta.externalSessionId = nextExternalSessionId
    const nextInjected =
      opts?.handoffInjected !== undefined ? opts.handoffInjected : prev?.handoffInjected
    if (nextInjected !== undefined) meta.handoffInjected = nextInjected
    const nextThoughtLevel =
      opts?.thoughtLevel !== undefined ? opts.thoughtLevel : prev?.thoughtLevel
    if (nextThoughtLevel !== undefined) meta.thoughtLevel = nextThoughtLevel
    const nextServiceTier =
      opts?.serviceTier !== undefined ? opts.serviceTier : prev?.serviceTier
    if (nextServiceTier !== undefined) meta.serviceTier = nextServiceTier
    const nextReasoningSummary =
      opts?.reasoningSummary !== undefined ? opts.reasoningSummary : prev?.reasoningSummary
    if (nextReasoningSummary !== undefined) meta.reasoningSummary = nextReasoningSummary
    const nextImportHash =
      opts?.importSourceHash !== undefined ? opts.importSourceHash : prev?.importSourceHash
    if (nextImportHash !== undefined) meta.importSourceHash = nextImportHash
    const nextImportedFrom =
      opts?.importedFromPath !== undefined ? opts.importedFromPath : prev?.importedFromPath
    if (nextImportedFrom !== undefined) meta.importedFromPath = nextImportedFrom
    const nextImportedAt =
      opts?.importedAt !== undefined ? opts.importedAt : prev?.importedAt
    if (nextImportedAt !== undefined) meta.importedAt = nextImportedAt
    const nextSnoozedUntil =
      opts?.snoozedUntil !== undefined
        ? normalizeSnoozedUntil(opts.snoozedUntil)
        : normalizeSnoozedUntil(prev?.snoozedUntil)
    if (nextSnoozedUntil !== null) meta.snoozedUntil = nextSnoozedUntil
    const nextPinnedSkill =
      opts?.pinnedSkill !== undefined
        ? normalizePinnedSkillBinding(opts.pinnedSkill)
        : normalizePinnedSkillBinding(prev?.pinnedSkill)
    if (nextPinnedSkill !== null) meta.pinnedSkill = nextPinnedSkill
    const nextDispatchedBy =
      opts?.dispatchedBySessionId !== undefined
        ? normalizeOptionalId(opts.dispatchedBySessionId)
        : normalizeOptionalId(prev?.dispatchedBySessionId)
    if (nextDispatchedBy !== null) meta.dispatchedBySessionId = nextDispatchedBy
    const nextDispatchKind =
      opts?.dispatchKind !== undefined
        ? normalizeDispatchKind(opts.dispatchKind)
        : normalizeDispatchKind(prev?.dispatchKind)
    if (nextDispatchKind !== null) meta.dispatchKind = nextDispatchKind
    const nextRootId =
      opts?.orchestrationRootId !== undefined
        ? normalizeOptionalId(opts.orchestrationRootId)
        : normalizeOptionalId(prev?.orchestrationRootId)
    if (nextRootId !== null) meta.orchestrationRootId = nextRootId
    const nextRunbookRunId =
      opts?.runbookRunId !== undefined
        ? normalizeOptionalId(opts.runbookRunId)
        : normalizeOptionalId(prev?.runbookRunId)
    if (nextRunbookRunId !== null) meta.runbookRunId = nextRunbookRunId
    const nextRunbookStepId =
      opts?.runbookStepId !== undefined
        ? normalizeOptionalId(opts.runbookStepId)
        : normalizeOptionalId(prev?.runbookStepId)
    if (nextRunbookStepId !== null) meta.runbookStepId = nextRunbookStepId
    const nextDispatchedAt =
      opts?.dispatchedAt !== undefined
        ? normalizeSnoozedUntil(opts.dispatchedAt)
        : normalizeSnoozedUntil(prev?.dispatchedAt)
    if (nextDispatchedAt !== null) meta.dispatchedAt = nextDispatchedAt
    return meta
  }

  private async reconcileActiveSyncMetaLocked(
    sessionId: string,
    latestMeta: SessionMetaFile,
    capture: PendingSyncMetaOp[]
  ): Promise<void> {
    let working = latestMeta
    while (capture.length > 0) {
      const pending = capture.splice(0, capture.length)
      working = this.applyMetaOps(working, pending) ?? working
      try {
        await this.atomicWriteFileAsync(
          this.paths.sessionMetaPath(sessionId),
          `${JSON.stringify(working, null, 2)}\n`
        )
      } catch (err) {
        // Carry unpersisted ops forward so the next sync or async write recovers them without leaking stale ops
        const remaining = [...pending, ...capture.splice(0, capture.length)]
        const existing = this.unpersistedMetaOps.get(sessionId) ?? []
        this.unpersistedMetaOps.set(sessionId, [...existing, ...remaining])
        throw err
      }
    }
  }

  async writeMetaAsync(
    session: Session,
    opts?: Parameters<SessionMessageStore['writeMeta']>[1]
  ): Promise<void> {
    await this.withMetaLock(session.id, async () => {
      await this.ensureSessionDirsAsync(session.id)
      let outcome: MetaReadOutcome
      let capture: PendingSyncMetaOp[]
      for (;;) {
        const genBefore = this.syncMetaGen.get(session.id) ?? 0
        outcome = await this.readMetaOutcomeAsync(session.id)
        if ((this.syncMetaGen.get(session.id) ?? 0) === genBefore) {
          capture = []
          this.activeWriteSyncMetaOps.set(session.id, capture)
          break
        }
      }
      try {
        if (outcome.kind === 'io-error') {
          throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error))
        }
        if (outcome.kind === 'corrupt') {
          const filePath = this.paths.sessionMetaPath(session.id)
          await fs.promises.copyFile(filePath, `${filePath}.corrupt-${Date.now()}.bak`).catch(() => {})
        }
        const diskPrev = outcome.kind === 'ok' ? outcome.meta : null
        const unpersisted = this.unpersistedMetaOps.get(session.id)
        const prev = unpersisted?.length ? this.applyMetaOps(diskPrev, unpersisted) : diskPrev
        const meta = this.mergeSessionMeta(session, prev, opts)
        await this.atomicWriteFileAsync(
          this.paths.sessionMetaPath(session.id),
          `${JSON.stringify(meta, null, 2)}\n`
        )
        this.unpersistedMetaOps.delete(session.id)
        await this.reconcileActiveSyncMetaLocked(session.id, meta, capture)
      } finally {
        if (this.activeWriteSyncMetaOps.get(session.id) === capture) {
          this.activeWriteSyncMetaOps.delete(session.id)
        }
      }
    })
  }

  async markHandoffInjectedAsync(sessionId: string): Promise<void> {
    await this.withMetaLock(sessionId, async () => {
      await this.ensureSessionDirsAsync(sessionId)
      let outcome: MetaReadOutcome
      let capture: PendingSyncMetaOp[]
      for (;;) {
        const genBefore = this.syncMetaGen.get(sessionId) ?? 0
        outcome = await this.readMetaOutcomeAsync(sessionId)
        if ((this.syncMetaGen.get(sessionId) ?? 0) === genBefore) {
          capture = []
          this.activeWriteSyncMetaOps.set(sessionId, capture)
          break
        }
      }
      try {
        if (outcome.kind !== 'ok') return
        const unpersisted = this.unpersistedMetaOps.get(sessionId)
        const prev = unpersisted?.length ? this.applyMetaOps(outcome.meta, unpersisted) : outcome.meta
        if (!prev) return
        if (prev.handoffInjected === true && !unpersisted?.length) return
        const next: SessionMetaFile = { ...prev, handoffInjected: true }
        await this.atomicWriteFileAsync(
          this.paths.sessionMetaPath(sessionId),
          `${JSON.stringify(next, null, 2)}\n`
        )
        this.unpersistedMetaOps.delete(sessionId)
        await this.reconcileActiveSyncMetaLocked(sessionId, next, capture)
      } finally {
        if (this.activeWriteSyncMetaOps.get(sessionId) === capture) {
          this.activeWriteSyncMetaOps.delete(sessionId)
        }
      }
    })
  }

  private decodeMessagesBuffer(
    sessionId: string,
    filePath: string,
    rawBuf: Buffer
  ): SessionMessagesReadResult {
    if (rawBuf.length === 0) {
      const corruption: SessionHistoryCorruption = {
        reason: 'empty',
        filePath,
        message: `历史消息文件为空（0 字节），已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }
    let decoded: string
    try {
      decoded = stripUtf8Bom(new TextDecoder('utf-8', { fatal: true }).decode(rawBuf))
    } catch {
      const corruption: SessionHistoryCorruption = {
        reason: 'invalid-utf8',
        filePath,
        message: `历史消息文件编码损坏（非有效 UTF-8），已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }
    if (!decoded.trim()) {
      const corruption: SessionHistoryCorruption = {
        reason: 'empty',
        filePath,
        message: `历史消息文件内容为空，已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(decoded)
    } catch {
      const corruption: SessionHistoryCorruption = {
        reason: 'invalid-json',
        filePath,
        message: `历史消息 JSON 截断或损坏，已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }
    if (!Array.isArray(parsed)) {
      const corruption: SessionHistoryCorruption = {
        reason: 'invalid-shape',
        filePath,
        message: `历史消息结构异常（非消息数组），已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }
    this.lastCorruptionBySession.delete(sessionId)
    return { messages: parsed as ChatMessage[], corruption: null }
  }

  readMessagesWithStatus(sessionId: string): SessionMessagesReadResult {
    const filePath = this.paths.sessionMessagesPath(sessionId)
    let rawBuf: Buffer
    try {
      rawBuf = fs.readFileSync(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.lastCorruptionBySession.delete(sessionId)
        return { messages: [], corruption: null }
      }
      const corruption: SessionHistoryCorruption = {
        reason: 'io-error',
        filePath,
        message: `无法读取历史消息文件（已安全降级为空视图并保留原文件）：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }

    if (rawBuf.length === 0) {
      const corruption: SessionHistoryCorruption = {
        reason: 'empty',
        filePath,
        message: `历史消息文件为空（0 字节），已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }

    let decoded: string
    try {
      decoded = stripUtf8Bom(new TextDecoder('utf-8', { fatal: true }).decode(rawBuf))
    } catch {
      const corruption: SessionHistoryCorruption = {
        reason: 'invalid-utf8',
        filePath,
        message: `历史消息文件编码损坏（非有效 UTF-8），已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }

    if (!decoded.trim()) {
      const corruption: SessionHistoryCorruption = {
        reason: 'empty',
        filePath,
        message: `历史消息文件内容为空，已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(decoded)
    } catch {
      const corruption: SessionHistoryCorruption = {
        reason: 'invalid-json',
        filePath,
        message: `历史消息 JSON 截断或损坏，已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }

    if (!Array.isArray(parsed)) {
      const corruption: SessionHistoryCorruption = {
        reason: 'invalid-shape',
        filePath,
        message: `历史消息结构异常（非消息数组），已安全降级为空视图并保留原文件：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }

    this.lastCorruptionBySession.delete(sessionId)
    return { messages: parsed as ChatMessage[], corruption: null }
  }

  async readMessagesWithStatusAsync(sessionId: string): Promise<SessionMessagesReadResult> {
    const filePath = this.paths.sessionMessagesPath(sessionId)
    let rawBuf: Buffer
    try {
      rawBuf = await fs.promises.readFile(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.lastCorruptionBySession.delete(sessionId)
        return { messages: [], corruption: null }
      }
      const corruption: SessionHistoryCorruption = {
        reason: 'io-error',
        filePath,
        message: `无法读取历史消息文件（已安全降级为空视图并保留原文件）：${filePath}`,
        detectedAt: Date.now()
      }
      this.lastCorruptionBySession.set(sessionId, corruption)
      return { messages: [], corruption }
    }
    return this.decodeMessagesBuffer(sessionId, filePath, rawBuf)
  }

  readMessages(sessionId: string): ChatMessage[] {
    return this.readMessagesWithStatus(sessionId).messages
  }

  async readMessagesAsync(sessionId: string): Promise<ChatMessage[]> {
    return (await this.readMessagesWithStatusAsync(sessionId)).messages
  }

  saveMessages(sessionId: string, messages: ChatMessage[]): void {
    this.paths.ensureSessionDirs(sessionId)
    const filePath = this.paths.sessionMessagesPath(sessionId)
    this.atomicWriteFileSync(filePath, JSON.stringify(messages, null, 2))
    this.recordCommittedSyncMessageOp(sessionId, { kind: 'save', messages: [...messages] })
    this.lastCorruptionBySession.delete(sessionId)
    this.notifyMessagesWritten(sessionId)
  }

  private async reconcileActiveSyncMessagesLocked(
    sessionId: string,
    latestMessages: ChatMessage[],
    capture: PendingSyncMessageOp[]
  ): Promise<ChatMessage[]> {
    let working = latestMessages
    while (capture.length > 0) {
      const pending = capture.splice(0, capture.length)
      working = this.applyMessageOps(working, pending)
      try {
        await this.atomicWriteFileAsync(
          this.paths.sessionMessagesPath(sessionId),
          JSON.stringify(working, null, 2)
        )
      } catch (err) {
        // Carry unpersisted ops forward so the next sync or async write recovers them without leaking stale ops
        const remaining = [...pending, ...capture.splice(0, capture.length)]
        const existing = this.unpersistedMessageOps.get(sessionId) ?? []
        this.unpersistedMessageOps.set(sessionId, [...existing, ...remaining])
        throw err
      }
      this.lastCorruptionBySession.delete(sessionId)
    }
    return working
  }

  async saveMessagesAsync(sessionId: string, messages: ChatMessage[]): Promise<void> {
    await this.withMessageLock(sessionId, async () => {
      // `messages` is an explicit pre-call snapshot: arm capture before the first await so
      // concurrent sync writes arriving during dir creation or atomic write are reconciled.
      const capture: PendingSyncMessageOp[] = []
      this.activeWriteSyncMessageOps.set(sessionId, capture)
      try {
        await this.ensureSessionDirsAsync(sessionId)
        const filePath = this.paths.sessionMessagesPath(sessionId)
        const list = [...messages]
        await this.atomicWriteFileAsync(filePath, JSON.stringify(list, null, 2))
        this.unpersistedMessageOps.delete(sessionId)
        this.lastCorruptionBySession.delete(sessionId)
        await this.reconcileActiveSyncMessagesLocked(sessionId, list, capture)
        this.notifyMessagesWritten(sessionId)
      } finally {
        if (this.activeWriteSyncMessageOps.get(sessionId) === capture) {
          this.activeWriteSyncMessageOps.delete(sessionId)
        }
      }
    })
  }

  appendMessage(sessionId: string, message: ChatMessage): ChatMessage[] {
    const res = this.readMessagesWithStatus(sessionId)
    if (res.corruption) {
      throw new Error(
        `无法读取历史消息，已保留原文件，请修复或从备份恢复：${res.corruption.filePath}`
      )
    }
    const unpersisted = this.unpersistedMessageOps.get(sessionId)
    const messages = unpersisted?.length ? this.applyMessageOps(res.messages, unpersisted) : res.messages
    if (!messages.some((m) => m.id === message.id)) {
      messages.push(message)
    }
    this.paths.ensureSessionDirs(sessionId)
    this.atomicWriteFileSync(this.paths.sessionMessagesPath(sessionId), JSON.stringify(messages, null, 2))
    this.recordCommittedSyncMessageOp(sessionId, { kind: 'append', message })
    this.lastCorruptionBySession.delete(sessionId)
    this.notifyMessagesWritten(sessionId)
    return messages
  }

  async appendMessageAsync(sessionId: string, message: ChatMessage): Promise<ChatMessage[]> {
    return this.withMessageLock(sessionId, async () => {
      await this.ensureSessionDirsAsync(sessionId)
      let res: SessionMessagesReadResult
      let capture: PendingSyncMessageOp[]
      for (;;) {
        const genBefore = this.syncMessageGen.get(sessionId) ?? 0
        res = await this.readMessagesWithStatusAsync(sessionId)
        if ((this.syncMessageGen.get(sessionId) ?? 0) === genBefore) {
          capture = []
          this.activeWriteSyncMessageOps.set(sessionId, capture)
          break
        }
      }
      try {
        if (res.corruption) {
          throw new Error(
            `无法读取历史消息，已保留原文件，请修复或从备份恢复：${res.corruption.filePath}`
          )
        }
        const unpersisted = this.unpersistedMessageOps.get(sessionId)
        const messages = unpersisted?.length
          ? this.applyMessageOps(res.messages, unpersisted)
          : res.messages
        if (!messages.some((m) => m.id === message.id)) {
          messages.push(message)
        }
        await this.atomicWriteFileAsync(
          this.paths.sessionMessagesPath(sessionId),
          JSON.stringify(messages, null, 2)
        )
        this.unpersistedMessageOps.delete(sessionId)
        this.lastCorruptionBySession.delete(sessionId)
        const finalMessages = await this.reconcileActiveSyncMessagesLocked(sessionId, messages, capture)
        this.notifyMessagesWritten(sessionId)
        return finalMessages
      } finally {
        if (this.activeWriteSyncMessageOps.get(sessionId) === capture) {
          this.activeWriteSyncMessageOps.delete(sessionId)
        }
      }
    })
  }

  updateMessageFeedback(
    sessionId: string,
    messageId: string,
    feedback: ChatMessageFeedback | null
  ): ChatMessage {
    const res = this.readMessagesWithStatus(sessionId)
    if (res.corruption) {
      throw new Error(
        `无法读取历史消息，已保留原文件，请修复或从备份恢复：${res.corruption.filePath}`
      )
    }
    const unpersisted = this.unpersistedMessageOps.get(sessionId)
    const messages = unpersisted?.length ? this.applyMessageOps(res.messages, unpersisted) : res.messages
    const idx = messages.findIndex((m) => m.id === messageId)
    if (idx < 0) {
      throw new Error(`Message not found: ${messageId}`)
    }
    const target = messages[idx]!
    const nextMessage: ChatMessage = { ...target }
    if (feedback === null) {
      delete nextMessage.feedback
    } else {
      nextMessage.feedback = feedback
    }
    const nextMessages = [...messages]
    nextMessages[idx] = nextMessage
    this.paths.ensureSessionDirs(sessionId)
    this.atomicWriteFileSync(
      this.paths.sessionMessagesPath(sessionId),
      JSON.stringify(nextMessages, null, 2)
    )
    this.recordCommittedSyncMessageOp(sessionId, { kind: 'feedback', messageId, feedback })
    this.lastCorruptionBySession.delete(sessionId)
    return nextMessage
  }

  cloneAttachmentToSession(
    sourceSessionId: string,
    targetSessionId: string,
    attachment: StagedAttachment
  ): StagedAttachment {
    const clonedId = crypto.randomUUID()
    const sourceTmpDir = path.resolve(this.paths.sessionTmpDir(sourceSessionId))
    const resolvedSource = path.resolve(attachment.absPath)
    const rel = path.relative(sourceTmpDir, resolvedSource)
    if (
      rel &&
      !rel.startsWith('..') &&
      !path.isAbsolute(rel) &&
      fs.existsSync(resolvedSource)
    ) {
      try {
        this.paths.ensureSessionDirs(targetSessionId)
        const baseName = path.basename(resolvedSource)
        const targetAbsPath = path.join(
          this.paths.sessionTmpDir(targetSessionId),
          `${clonedId.slice(0, 8)}-${baseName}`
        )
        fs.copyFileSync(resolvedSource, targetAbsPath)
        return {
          ...attachment,
          id: clonedId,
          absPath: targetAbsPath
        }
      } catch {
        // Fallback: preserve metadata without failing fork
      }
    }
    return {
      ...attachment,
      id: clonedId
    }
  }
}

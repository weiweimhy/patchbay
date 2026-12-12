import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { ReasoningSummaryLevel } from '@shared/events'
import type {
  ChatMessage,
  ChatMessageFeedback,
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
}

type MetaReadOutcome =
  | { kind: 'ok'; meta: SessionMetaFile }
  | { kind: 'missing' }
  | { kind: 'corrupt'; error: unknown }
  | { kind: 'io-error'; error: unknown }

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncNonSpin(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms)
  } catch {
    // Fallback only if runtime disables SharedArrayBuffer Atomics.wait
  }
}

function normalizeSnoozedUntil(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  return Math.floor(raw)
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

export class SessionMessageStore {
  private readonly lastCorruptionBySession = new Map<string, SessionHistoryCorruption>()

  constructor(private readonly paths: PatchbayPaths) {}

  private atomicWriteFileSync(filePath: string, content: string): void {
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' })
      const maxAttempts = process.platform === 'win32' ? 4 : 1
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          fs.renameSync(tmpPath, filePath)
          return
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          const retryable =
            process.platform === 'win32' &&
            attempt < maxAttempts - 1 &&
            (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
          if (!retryable) throw err
          // Short bounded backoff for transient Windows Defender / Search Indexer file locks without CPU spin
          sleepSyncNonSpin(15 * (attempt + 1))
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

  private readMetaOutcome(sessionId: string): MetaReadOutcome {
    const filePath = this.paths.sessionMetaPath(sessionId)
    let raw: string
    try {
      raw = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'missing' }
      }
      return { kind: 'io-error', error: err }
    }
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

  private async readMetaOutcomeAsync(sessionId: string): Promise<MetaReadOutcome> {
    const filePath = this.paths.sessionMetaPath(sessionId)
    let raw: string
    try {
      raw = await fs.promises.readFile(filePath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'missing' }
      }
      return { kind: 'io-error', error: err }
    }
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
    const prev = outcome.kind === 'ok' ? outcome.meta : null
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
    if (nextStatus !== undefined) {
      meta.status = nextStatus
    }
    const nextExternalSessionId =
      opts?.externalSessionId !== undefined ? opts.externalSessionId : prev?.externalSessionId
    if (nextExternalSessionId !== undefined) {
      meta.externalSessionId = nextExternalSessionId
    }
    const nextInjected =
      opts?.handoffInjected !== undefined ? opts.handoffInjected : prev?.handoffInjected
    if (nextInjected !== undefined) {
      meta.handoffInjected = nextInjected
    }
    const nextThoughtLevel =
      opts?.thoughtLevel !== undefined ? opts.thoughtLevel : prev?.thoughtLevel
    if (nextThoughtLevel !== undefined) {
      meta.thoughtLevel = nextThoughtLevel
    }
    const nextServiceTier =
      opts?.serviceTier !== undefined ? opts.serviceTier : prev?.serviceTier
    if (nextServiceTier !== undefined) {
      meta.serviceTier = nextServiceTier
    }
    const nextReasoningSummary =
      opts?.reasoningSummary !== undefined ? opts.reasoningSummary : prev?.reasoningSummary
    if (nextReasoningSummary !== undefined) {
      meta.reasoningSummary = nextReasoningSummary
    }
    const nextImportHash =
      opts?.importSourceHash !== undefined ? opts.importSourceHash : prev?.importSourceHash
    if (nextImportHash !== undefined) {
      meta.importSourceHash = nextImportHash
    }
    const nextImportedFrom =
      opts?.importedFromPath !== undefined ? opts.importedFromPath : prev?.importedFromPath
    if (nextImportedFrom !== undefined) {
      meta.importedFromPath = nextImportedFrom
    }
    const nextImportedAt =
      opts?.importedAt !== undefined ? opts.importedAt : prev?.importedAt
    if (nextImportedAt !== undefined) {
      meta.importedAt = nextImportedAt
    }
    const nextSnoozedUntil =
      opts?.snoozedUntil !== undefined
        ? normalizeSnoozedUntil(opts.snoozedUntil)
        : normalizeSnoozedUntil(prev?.snoozedUntil)
    if (nextSnoozedUntil !== null) {
      meta.snoozedUntil = nextSnoozedUntil
    }
    const nextPinnedSkill =
      opts?.pinnedSkill !== undefined
        ? normalizePinnedSkillBinding(opts.pinnedSkill)
        : normalizePinnedSkillBinding(prev?.pinnedSkill)
    if (nextPinnedSkill !== null) {
      meta.pinnedSkill = nextPinnedSkill
    }
    this.atomicWriteFileSync(
      this.paths.sessionMetaPath(session.id),
      `${JSON.stringify(meta, null, 2)}\n`
    )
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
    const prev = outcome.meta
    if (prev.handoffInjected === true) return
    const next: SessionMetaFile = { ...prev, handoffInjected: true }
    this.paths.ensureSessionDirs(sessionId)
    this.atomicWriteFileSync(
      this.paths.sessionMetaPath(sessionId),
      `${JSON.stringify(next, null, 2)}\n`
    )
  }

  getLastCorruption(sessionId: string): SessionHistoryCorruption | null {
    return this.lastCorruptionBySession.get(sessionId) ?? null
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

  readMessages(sessionId: string): ChatMessage[] {
    return this.readMessagesWithStatus(sessionId).messages
  }

  saveMessages(sessionId: string, messages: ChatMessage[]): void {
    this.paths.ensureSessionDirs(sessionId)
    const filePath = this.paths.sessionMessagesPath(sessionId)
    this.atomicWriteFileSync(filePath, JSON.stringify(messages, null, 2))
    this.lastCorruptionBySession.delete(sessionId)
  }

  appendMessage(sessionId: string, message: ChatMessage): ChatMessage[] {
    const res = this.readMessagesWithStatus(sessionId)
    if (res.corruption) {
      throw new Error(
        `无法读取历史消息，已保留原文件，请修复或从备份恢复：${res.corruption.filePath}`
      )
    }
    const messages = res.messages
    messages.push(message)
    this.saveMessages(sessionId, messages)
    return messages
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
    const messages = res.messages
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
    this.saveMessages(sessionId, nextMessages)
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

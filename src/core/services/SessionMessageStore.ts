import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { ReasoningSummaryLevel } from '@shared/events'
import type { ChatMessage, ChatMessageFeedback, Session, StagedAttachment } from '@shared/types'
import type { PatchbayPaths } from '../paths'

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
}

export class SessionMessageStore {
  constructor(private readonly paths: PatchbayPaths) {}

  readMeta(sessionId: string): SessionMetaFile | null {
    const filePath = this.paths.sessionMetaPath(sessionId)
    if (!fs.existsSync(filePath)) return null
    try {
      const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')))
      return parsed && typeof parsed === 'object' ? (parsed as SessionMetaFile) : null
    } catch {
      return null
    }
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
    }
  ): void {
    this.paths.ensureSessionDirs(session.id)
    const prev = this.readMeta(session.id)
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
    fs.writeFileSync(
      this.paths.sessionMetaPath(session.id),
      `${JSON.stringify(meta, null, 2)}\n`,
      'utf8'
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
    const prev = this.readMeta(sessionId)
    if (!prev) return
    if (prev.handoffInjected === true) return
    const next: SessionMetaFile = { ...prev, handoffInjected: true }
    this.paths.ensureSessionDirs(sessionId)
    fs.writeFileSync(
      this.paths.sessionMetaPath(sessionId),
      `${JSON.stringify(next, null, 2)}\n`,
      'utf8'
    )
  }

  readMessages(sessionId: string): ChatMessage[] {
    const filePath = this.paths.sessionMessagesPath(sessionId)
    try {
      const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(filePath)))
      if (!Array.isArray(parsed)) throw new Error('消息记录不是数组')
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error(`无法读取历史消息，已保留原文件，请修复或从备份恢复：${filePath}`, { cause: error })
    }
  }

  saveMessages(sessionId: string, messages: ChatMessage[]): void {
    this.paths.ensureSessionDirs(sessionId)
    const filePath = this.paths.sessionMessagesPath(sessionId)
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(messages, null, 2), { encoding: 'utf8', flag: 'wx' })
      fs.renameSync(tmpPath, filePath)
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
      throw err
    }
  }

  appendMessage(sessionId: string, message: ChatMessage): ChatMessage[] {
    const messages = this.readMessages(sessionId)
    messages.push(message)
    this.saveMessages(sessionId, messages)
    return messages
  }

  updateMessageFeedback(
    sessionId: string,
    messageId: string,
    feedback: ChatMessageFeedback | null
  ): ChatMessage {
    const messages = this.readMessages(sessionId)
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

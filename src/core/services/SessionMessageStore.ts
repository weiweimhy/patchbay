import fs from 'node:fs'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { ChatMessage, Session } from '@shared/types'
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

  writeMeta(session: Session, opts?: { handoffInjected?: boolean }): void {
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
    if (!fs.existsSync(filePath)) return []
    try {
      const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')))
      return Array.isArray(parsed) ? (parsed as ChatMessage[]) : []
    } catch {
      return []
    }
  }

  saveMessages(sessionId: string, messages: ChatMessage[]): void {
    this.paths.ensureSessionDirs(sessionId)
    const filePath = this.paths.sessionMessagesPath(sessionId)
    const tmpPath = `${filePath}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(messages, null, 2), 'utf8')
    fs.renameSync(tmpPath, filePath)
  }

  appendMessage(sessionId: string, message: ChatMessage): ChatMessage[] {
    const messages = this.readMessages(sessionId)
    messages.push(message)
    this.saveMessages(sessionId, messages)
    return messages
  }
}

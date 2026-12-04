import fs from 'node:fs'
import type { ChatMessage, Session } from '@shared/types'
import type { PatchbayPaths } from '../paths'

export class SessionMessageStore {
  constructor(private readonly paths: PatchbayPaths) {}

  writeMeta(session: Session): void {
    this.paths.ensureSessionDirs(session.id)
    const meta = {
      id: session.id,
      projectId: session.projectId,
      engine: session.engine,
      lastActiveAt: session.lastActiveAt,
      pinned: session.pinned,
      neverExpire: session.neverExpire
    }
    fs.writeFileSync(this.paths.sessionMetaPath(session.id), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  }

  readMessages(sessionId: string): ChatMessage[] {
    const filePath = this.paths.sessionMessagesPath(sessionId)
    if (!fs.existsSync(filePath)) return []
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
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

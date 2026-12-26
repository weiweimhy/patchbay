import crypto from 'node:crypto'
import path from 'node:path'
import type { EngineId } from '@shared/events'
import type {
  ChatMessage,
  EngineSwitchPreview,
  FileDiffSummary,
  ForkSessionInput,
  ForkSessionResult,
  Project,
  Session,
  SessionLineage,
  SwitchSessionEngineInput,
  SwitchSessionEngineResult,
  VcsFileStatus
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import type { DiffService } from '../diff/DiffService'
import type { SessionMessageStore } from '../services/SessionMessageStore'
import type { VcsService } from '../vcs/VcsService'
import { assertSafeHandoffFileName, type HandoffStore } from './HandoffStore'

export const DEFAULT_CONTINUATION_PROMPT =
  '请先阅读上述跨引擎交接上下文并核对当前工作区状态，然后继续推进原会话未完成的任务。'

const MAX_RECENT_TURNS = 8
const MAX_TURN_SNIPPET_CHARS = 1200
const MAX_VCS_LIST_ITEMS = 25

function engineLabel(engine: EngineId): string {
  return engine === 'agy' ? 'AGY' : 'Codex'
}

function formatCompactTimestamp(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(
    d.getUTCHours()
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

export function buildSwitchEngineFileName(
  sourceEngine: EngineId,
  targetEngine: EngineId,
  now = Date.now(),
  suffix?: string
): string {
  const stamp = formatCompactTimestamp(now)
  const nonce = (suffix ?? crypto.randomBytes(2).toString('hex')).replace(/[^a-zA-Z0-9]/g, '')
  return assertSafeHandoffFileName(
    `switch-engine-${sourceEngine}-to-${targetEngine}-${stamp}-${nonce || '01'}.md`
  )
}

export function isForkHandoffFileName(fileName: string | null | undefined): boolean {
  return typeof fileName === 'string' && path.basename(fileName).startsWith('fork-')
}

export function buildForkFileName(
  engine: EngineId,
  now = Date.now(),
  suffix?: string
): string {
  const stamp = formatCompactTimestamp(now)
  const nonce = (suffix ?? crypto.randomBytes(2).toString('hex')).replace(/[^a-zA-Z0-9]/g, '')
  return assertSafeHandoffFileName(`fork-${engine}-${stamp}-${nonce || '01'}.md`)
}

export function buildSuggestedForkTitle(sourceTitle: string): string {
  const stripped = sourceTitle
    .trim()
    .replace(/\s*·\s*分支(?:\s*#?\d+)?$/i, '')
    .trim()
  const base = stripped || '未命名会话'
  return `${base} · 分支`
}

export function buildSuggestedSwitchTitle(sourceTitle: string, targetEngine: EngineId): string {
  const stripped = sourceTitle
    .trim()
    .replace(/\s*·\s*(?:AGY|Codex)\s*续接$/i, '')
    .trim()
  const base = stripped || '未命名会话'
  return `${base} · ${engineLabel(targetEngine)} 续接`
}

export function buildHandoffInjectedPrompt(handoffMarkdown: string, userPrompt: string): string {
  return [
    '[Patchbay 跨引擎交接上下文]',
    '以下文档由上一会话交接而来。由于不同 Agent 引擎之间 KV Cache 不互通，请先基于本交接上下文与当前工作区文件恢复背景，再继续执行用户指令：',
    '',
    '<handoff_context>',
    handoffMarkdown.trim(),
    '</handoff_context>',
    '',
    '[用户续接指令]',
    userPrompt.trim()
  ].join('\n')
}

export function buildForkInjectedPrompt(handoffMarkdown: string, userPrompt: string): string {
  return [
    '[Patchbay 会话分支上下文]',
    '本会话从原会话的历史节点分叉而来。以下为截至分叉点的历史对话上下文，请以此为起点继续响应用户的新指令：',
    '',
    '<fork_context>',
    handoffMarkdown.trim(),
    '</fork_context>',
    '',
    '[用户新指令]',
    userPrompt.trim()
  ].join('\n')
}

export function buildRewindInjectedPrompt(rewindMarkdown: string, userPrompt: string): string {
  return [
    '[Patchbay 会话回退重发上下文]',
    '用户已将当前会话回退至历史消息节点并修改重发。以下为截至回退点之前的有效历史上下文（不包含已清除的后续消息），请以此为起点响应用户修改后的新指令：',
    '',
    '<rewind_context>',
    rewindMarkdown.trim(),
    '</rewind_context>',
    '',
    '[用户修改后的指令]',
    userPrompt.trim()
  ].join('\n')
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars)}\n...（已截断，原文共 ${trimmed.length} 字符）`
}

function formatVcsSummary(vcsType: string, files: VcsFileStatus[]): string {
  if (vcsType === 'none') {
    return '非 VCS 项目（未检测到 Git/SVN）'
  }
  if (files.length === 0) {
    return `${vcsType.toUpperCase()} 工作区干净（无未提交改动）`
  }
  const counts = new Map<string, number>()
  for (const f of files) {
    counts.set(f.status, (counts.get(f.status) ?? 0) + 1)
  }
  const parts: string[] = []
  for (const [status, count] of counts.entries()) {
    parts.push(`${status}:${count}`)
  }
  return `${vcsType.toUpperCase()} 共 ${files.length} 个改动文件（${parts.join(', ')}）`
}

export interface SessionWorktreeMetadata {
  worktreePath: string | null
  worktreeBranch: string | null
  worktreeBaseRef: string | null
  effectiveRoot?: string
}

export interface HandoffPackServiceDeps {
  repo: PatchbayRepository
  handoffs: HandoffStore
  messageStore: SessionMessageStore
  diff: DiffService
  vcs: VcsService
  resolveSessionWorkRoot?: (session: Session, project: Project) => Promise<string>
}

/**
 * Pure Node.js service (zero Electron imports) for P2.2 bidirectional engine switching:
 * - Prepares editable handoff preview from recent conversation, pending Diffs & VCS summary
 * - Creates child continuation session with lineage links (parent_session_id, handoff_path)
 * - Leaves original session history, Diff Baselines & usage_records completely isolated
 * - Injects handoff context once on the first user turn of the new session
 */
export class HandoffPackService {
  constructor(private readonly deps: HandoffPackServiceDeps) {}

  private assertValidSwitchTarget(sourceEngine: EngineId, targetEngine: EngineId): void {
    if (targetEngine !== 'agy' && targetEngine !== 'codex') {
      throw new Error(`不支持的目标引擎：${String(targetEngine)}`)
    }
    if (sourceEngine === targetEngine) {
      throw new Error(
        `目标引擎与当前会话引擎相同（${engineLabel(targetEngine)}），无需切换引擎。`
      )
    }
  }

  async prepareEngineSwitchHandoff(
    sessionId: string,
    targetEngine: EngineId
  ): Promise<EngineSwitchPreview> {
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) throw new Error(`Project not found: ${session.projectId}`)

    this.assertValidSwitchTarget(session.engine, targetEngine)

    const now = Date.now()
    const effectiveRoot =
      session.worktreePath?.trim() && this.deps.resolveSessionWorkRoot
        ? await this.deps.resolveSessionWorkRoot(session, project)
        : project.rootPath
    const messages = await this.deps.messageStore.readMessagesAsync(session.id)
    const sessionDiffs = await this.deps.diff.listSessionDiffsAsync(session.id, effectiveRoot)
    const pendingDiffs = sessionDiffs.filter(
      (d) => d.status === 'modified' || d.status === 'added' || d.status === 'deleted'
    )
    const pendingDiffFiles = pendingDiffs.map((d) => d.relPath)

    let vcsFiles: VcsFileStatus[] = []
    let vcsSummary: string
    if (project.vcsType === 'none') {
      vcsSummary = formatVcsSummary('none', [])
    } else {
      try {
        vcsFiles = await this.deps.vcs.getStatus(effectiveRoot, project.vcsType)
        vcsSummary = formatVcsSummary(project.vcsType, vcsFiles)
      } catch (err) {
        vcsSummary = `${project.vcsType.toUpperCase()} 状态读取失败：${
          err instanceof Error ? err.message : String(err)
        }`
      }
    }

    const handoffMarkdown = this.buildHandoffMarkdown({
      projectName: project.name,
      projectRootPath: effectiveRoot,
      vcsType: project.vcsType,
      session,
      targetEngine,
      pendingDiffs,
      vcsSummary,
      vcsFiles,
      messages,
      generatedAt: now
    })

    return {
      sourceSessionId: session.id,
      sourceEngine: session.engine,
      targetEngine,
      suggestedTitle: buildSuggestedSwitchTitle(session.title, targetEngine),
      defaultFileName: buildSwitchEngineFileName(session.engine, targetEngine, now),
      handoffMarkdown,
      pendingDiffFiles,
      vcsSummary
    }
  }

  createSwitchedSession(input: SwitchSessionEngineInput): SwitchSessionEngineResult {
    const sourceSession = this.deps.repo.getSession(input.sourceSessionId)
    if (!sourceSession) throw new Error(`Session not found: ${input.sourceSessionId}`)
    const project = this.deps.repo.getProject(sourceSession.projectId)
    if (!project) throw new Error(`Project not found: ${sourceSession.projectId}`)

    this.assertValidSwitchTarget(sourceSession.engine, input.targetEngine)

    const trimmedMarkdown = input.handoffMarkdown.trim()
    if (!trimmedMarkdown) {
      throw new Error('交接包正文不能为空，请填写或重新生成交接上下文。')
    }

    const now = Date.now()
    const newSessionId = crypto.randomUUID()
    const fileName = buildSwitchEngineFileName(sourceSession.engine, input.targetEngine, now)
    const handoff = this.deps.handoffs.write(newSessionId, fileName, `${trimmedMarkdown}\n`)

    let newSession: Session
    try {
      newSession = this.deps.repo.createSession({
        id: newSessionId,
        projectId: sourceSession.projectId,
        groupId: sourceSession.groupId,
        title: input.title?.trim() || buildSuggestedSwitchTitle(sourceSession.title, input.targetEngine),
        engine: input.targetEngine,
        model: input.model !== undefined ? input.model : null,
        mode: input.mode ?? sourceSession.mode,
        parentSessionId: sourceSession.id,
        handoffPath: handoff.filePath,
        worktreePath: sourceSession.worktreePath ?? null,
        worktreeBranch: sourceSession.worktreeBranch ?? null,
        worktreeBaseRef: sourceSession.worktreeBaseRef ?? null
      })
    } catch (err) {
      this.deps.handoffs.delete(newSessionId, fileName)
      throw err
    }

    // Mark handoffInjected = false in meta.json so Turn 1 auto-injects even across app restarts
    const sourceMeta = this.deps.messageStore.readMeta(sourceSession.id)
    this.deps.messageStore.writeMeta(newSession, {
      handoffInjected: false,
      dispatchedBySessionId: sourceSession.id,
      dispatchKind: 'switch-engine',
      orchestrationRootId: sourceMeta?.orchestrationRootId ?? sourceSession.id,
      dispatchedAt: now
    })

    // Append an informational system card in the new session ONLY (original session untouched)
    this.deps.messageStore.appendMessage(newSession.id, {
      id: crypto.randomUUID(),
      sessionId: newSession.id,
      role: 'system',
      content: [
        `**已从 ${engineLabel(sourceSession.engine)} 会话「${sourceSession.title}」切换至 ${engineLabel(
          newSession.engine
        )} 续接**`,
        '',
        `- 交接包文件：\`${handoff.fileName}\`（已隔离保存于本会话私有 \`handoff/\` 目录）`,
        `- 说明：不同引擎间 KV Cache 不互通；本会话首轮发送指令时将自动注入交接上下文，原会话历史、Diff Baseline 与 Token 账单均保持独立。`
      ].join('\n'),
      createdAt: now
    })

    return {
      newSession,
      handoff,
      sourceSessionId: sourceSession.id
    }
  }

  forkSessionFromMessage(
    input: ForkSessionInput,
    worktreeBinding?: SessionWorktreeMetadata
  ): ForkSessionResult {
    const sourceSession = this.deps.repo.getSession(input.sourceSessionId)
    if (!sourceSession) throw new Error(`Session not found: ${input.sourceSessionId}`)
    const project = this.deps.repo.getProject(sourceSession.projectId)
    if (!project) throw new Error(`Project not found: ${sourceSession.projectId}`)

    const targetEngine = input.targetEngine ?? sourceSession.engine
    if (targetEngine !== 'agy' && targetEngine !== 'codex') {
      throw new Error(`不支持的目标引擎：${String(targetEngine)}`)
    }
    const sameEngine = targetEngine === sourceSession.engine
    const sourceMessages = this.deps.messageStore.readMessages(sourceSession.id)
    const targetIdx = sourceMessages.findIndex((m) => m.id === input.upToMessageId)
    if (targetIdx < 0) {
      throw new Error(`Message not found in source session: ${input.upToMessageId}`)
    }

    const resolvedWorktreePath =
      worktreeBinding !== undefined
        ? worktreeBinding.worktreePath
        : (sourceSession.worktreePath ?? null)
    const resolvedWorktreeBranch =
      worktreeBinding !== undefined
        ? worktreeBinding.worktreeBranch
        : (sourceSession.worktreeBranch ?? null)
    const resolvedWorktreeBaseRef =
      worktreeBinding !== undefined
        ? worktreeBinding.worktreeBaseRef
        : (sourceSession.worktreeBaseRef ?? null)
    const effectiveRoot = worktreeBinding?.effectiveRoot || resolvedWorktreePath || project.rootPath

    const prefixMessages = sourceMessages.slice(0, targetIdx + 1)
    const sourceMeta = this.deps.messageStore.readMeta(sourceSession.id)
    const now = Date.now()
    const newSessionId = crypto.randomUUID()
    const fileName = buildForkFileName(targetEngine, now)
    const forkMarkdown = this.buildForkContextMarkdown({
      projectName: project.name,
      projectRootPath: effectiveRoot,
      session: sourceSession,
      upToMessageId: input.upToMessageId,
      prefixMessages,
      generatedAt: now,
      worktreePath: resolvedWorktreePath,
      worktreeBranch: resolvedWorktreeBranch,
      worktreeBaseRef: resolvedWorktreeBaseRef
    })
    const handoff = this.deps.handoffs.write(newSessionId, fileName, `${forkMarkdown}\n`)

    let newSession: Session
    try {
      newSession = this.deps.repo.createSession({
        id: newSessionId,
        projectId: sourceSession.projectId,
        groupId: sourceSession.groupId,
        title: input.title?.trim() || buildSuggestedForkTitle(sourceSession.title),
        engine: targetEngine,
        model: sameEngine ? sourceSession.model : null,
        mode: input.mode ?? sourceSession.mode,
        parentSessionId: sourceSession.id,
        handoffPath: handoff.filePath,
        worktreePath: resolvedWorktreePath,
        worktreeBranch: resolvedWorktreeBranch,
        worktreeBaseRef: resolvedWorktreeBaseRef
      })
    } catch (err) {
      this.deps.handoffs.delete(newSessionId, fileName)
      throw err
    }

    try {
      const clonedMessages: ChatMessage[] = prefixMessages.map((msg) => {
        const { turnId: _discardedTurnId, ...rest } = msg
        return {
          ...rest,
          id: crypto.randomUUID(),
          sessionId: newSession.id,
          attachments: msg.attachments?.map((att) =>
            this.deps.messageStore.cloneAttachmentToSession(sourceSession.id, newSession.id, att)
          )
        }
      })
      this.deps.messageStore.writeMeta(newSession, {
        handoffInjected: false,
        dispatchedBySessionId: sourceSession.id,
        dispatchKind: 'manual-fork',
        orchestrationRootId: sourceMeta?.orchestrationRootId ?? sourceSession.id,
        dispatchedAt: Date.now(),
        ...(sameEngine && sourceMeta?.thoughtLevel !== undefined
          ? { thoughtLevel: sourceMeta.thoughtLevel }
          : {}),
        ...(sameEngine && sourceMeta?.serviceTier !== undefined
          ? { serviceTier: sourceMeta.serviceTier }
          : {}),
        ...(sameEngine && sourceMeta?.reasoningSummary !== undefined
          ? { reasoningSummary: sourceMeta.reasoningSummary }
          : {})
      })
      this.deps.messageStore.saveMessages(newSession.id, clonedMessages)

      return {
        newSession,
        handoff,
        sourceSessionId: sourceSession.id,
        upToMessageId: input.upToMessageId,
        copiedMessageCount: clonedMessages.length,
        forkMode: 'handoff'
      }
    } catch (err) {
      this.deps.handoffs.delete(newSessionId, fileName)
      try {
        this.deps.repo.deleteSession(newSessionId)
      } catch {
        // ignore rollback cleanup failure
      }
      throw err
    }
  }

  createNativeForkedSession(params: {
    input: ForkSessionInput
    newSessionId: string
    externalSessionId: string
    worktreeBinding?: SessionWorktreeMetadata
  }): ForkSessionResult {
    const { input, newSessionId, externalSessionId, worktreeBinding } = params
    const sourceSession = this.deps.repo.getSession(input.sourceSessionId)
    if (!sourceSession) throw new Error(`Session not found: ${input.sourceSessionId}`)
    const project = this.deps.repo.getProject(sourceSession.projectId)
    if (!project) throw new Error(`Project not found: ${sourceSession.projectId}`)

    const sourceMessages = this.deps.messageStore.readMessages(sourceSession.id)
    const targetIdx = sourceMessages.findIndex((m) => m.id === input.upToMessageId)
    if (targetIdx < 0) {
      throw new Error(`Message not found in source session: ${input.upToMessageId}`)
    }

    const resolvedWorktreePath =
      worktreeBinding !== undefined
        ? worktreeBinding.worktreePath
        : (sourceSession.worktreePath ?? null)
    const resolvedWorktreeBranch =
      worktreeBinding !== undefined
        ? worktreeBinding.worktreeBranch
        : (sourceSession.worktreeBranch ?? null)
    const resolvedWorktreeBaseRef =
      worktreeBinding !== undefined
        ? worktreeBinding.worktreeBaseRef
        : (sourceSession.worktreeBaseRef ?? null)

    const prefixMessages = sourceMessages.slice(0, targetIdx + 1)
    const sourceMeta = this.deps.messageStore.readMeta(sourceSession.id)
    const created = this.deps.repo.createSession({
      id: newSessionId,
      projectId: sourceSession.projectId,
      groupId: sourceSession.groupId,
      title: input.title?.trim() || buildSuggestedForkTitle(sourceSession.title),
      engine: sourceSession.engine,
      model: sourceSession.model,
      mode: input.mode ?? sourceSession.mode,
      parentSessionId: sourceSession.id,
      handoffPath: null,
      worktreePath: resolvedWorktreePath,
      worktreeBranch: resolvedWorktreeBranch,
      worktreeBaseRef: resolvedWorktreeBaseRef
    })

    try {
      const newSession = this.deps.repo.updateSession(created.id, {
        externalSessionId
      })
      const clonedMessages: ChatMessage[] = prefixMessages.map((msg) => ({
        ...msg,
        id: crypto.randomUUID(),
        sessionId: newSession.id,
        attachments: msg.attachments?.map((att) =>
          this.deps.messageStore.cloneAttachmentToSession(sourceSession.id, newSession.id, att)
        )
      }))
      this.deps.messageStore.writeMeta(newSession, {
        handoffInjected: true,
        dispatchedBySessionId: sourceSession.id,
        dispatchKind: 'manual-fork',
        orchestrationRootId: sourceMeta?.orchestrationRootId ?? sourceSession.id,
        dispatchedAt: Date.now(),
        ...(sourceMeta?.thoughtLevel !== undefined ? { thoughtLevel: sourceMeta.thoughtLevel } : {}),
        ...(sourceMeta?.serviceTier !== undefined ? { serviceTier: sourceMeta.serviceTier } : {}),
        ...(sourceMeta?.reasoningSummary !== undefined
          ? { reasoningSummary: sourceMeta.reasoningSummary }
          : {})
      })
      this.deps.messageStore.saveMessages(newSession.id, clonedMessages)

      return {
        newSession,
        handoff: null,
        sourceSessionId: sourceSession.id,
        upToMessageId: input.upToMessageId,
        copiedMessageCount: clonedMessages.length,
        forkMode: 'native'
      }
    } catch (err) {
      try {
        this.deps.repo.deleteSession(created.id)
      } catch {
        // ignore rollback cleanup failure
      }
      throw err
    }
  }

  getSessionLineage(sessionId: string): SessionLineage {
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)

    const parent = session.parentSessionId
      ? this.deps.repo.getSession(session.parentSessionId)
      : null
    const children = this.deps.repo.listChildSessions(session.id)
    const handoffFileName = session.handoffPath ? path.basename(session.handoffPath) : null

    return {
      sessionId: session.id,
      parent,
      children,
      handoffFileName
    }
  }

  resolveFirstTurnPrompt(
    session: Session,
    userText: string
  ): { promptText: string; injected: boolean } {
    if (!session.handoffPath) {
      return { promptText: userText, injected: false }
    }
    if (this.deps.messageStore.isHandoffInjected(session.id)) {
      return { promptText: userText, injected: false }
    }

    const fileName = path.basename(session.handoffPath)
    try {
      const handoff = this.deps.handoffs.read(session.id, fileName)
      if (!handoff.content.trim()) {
        return { promptText: userText, injected: false }
      }
      const isFork = isForkHandoffFileName(fileName)
      return {
        promptText: isFork
          ? buildForkInjectedPrompt(handoff.content, userText)
          : buildHandoffInjectedPrompt(handoff.content, userText),
        injected: true
      }
    } catch {
      return { promptText: userText, injected: false }
    }
  }

  markHandoffInjected(sessionId: string): void {
    this.deps.messageStore.markHandoffInjected(sessionId)
  }

  buildRewindPromptForPrefix(params: {
    projectName: string
    projectRootPath: string
    session: Session
    prefixMessages: ChatMessage[]
    userPrompt: string
  }): string {
    const { projectName, projectRootPath, session, prefixMessages, userPrompt } = params
    const lines: string[] = [
      `# 会话回退上下文：${session.title}`,
      '',
      '## 1. 会话元信息',
      '',
      `- **所属项目**：${projectName} (\`${projectRootPath}\`)`,
      `- **会话标题**：${session.title}`,
      `- **会话 ID**：\`${session.id}\``,
      `- **引擎 / 模型**：\`${session.engine}\` (${session.model ?? 'default'})`,
      `- **权限模式**：\`${session.mode}\``,
      ''
    ]

    let sectionIndex = 2
    if (session.handoffPath) {
      try {
        const handoff = this.deps.handoffs.read(session.id, path.basename(session.handoffPath))
        if (handoff.content.trim()) {
          lines.push(`## ${sectionIndex}. 原始交接 / 分叉背景摘要`, '')
          lines.push(truncateText(handoff.content, 1600), '')
          sectionIndex++
        }
      } catch {
        // Ignore missing/unreadable handoff file when building rewind context
      }
    }

    const checkpoints = prefixMessages.filter((m) => m.role === 'checkpoint' && m.checkpoint)
    if (checkpoints.length > 0) {
      const latestCkpt = checkpoints[checkpoints.length - 1]!
      lines.push(`## ${sectionIndex}. 回退点前最近压缩摘要`, '')
      lines.push(truncateText(latestCkpt.checkpoint!.summaryMarkdown, 1600), '')
      sectionIndex++
    }

    lines.push(`## ${sectionIndex}. 截至回退点的历史对话`, '')

    const dialogueMessages = prefixMessages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-12)

    if (dialogueMessages.length === 0) {
      lines.push('_回退点前暂无历史对话内容。_', '')
    } else {
      for (let i = 0; i < dialogueMessages.length; i++) {
        const msg = dialogueMessages[i]!
        const speaker = msg.role === 'user' ? 'User' : `${engineLabel(session.engine)} Assistant`
        lines.push(`### #${i + 1} ${speaker}`, '')
        if (msg.attachments && msg.attachments.length > 0) {
          lines.push(
            `> 附件：${msg.attachments.map((a) => `\`${a.fileName}\``).join(', ')}`,
            ''
          )
        }
        lines.push(truncateText(msg.content || '_(空消息)_', 1600), '')
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          const toolSummary = msg.toolCalls
            .slice(0, 6)
            .map((t) => `${t.name}(${t.status})`)
            .join(', ')
          lines.push(`> 工具调用记录：${toolSummary}`, '')
        }
      }
    }

    lines.push(
      '## 回退续接说明',
      '',
      '1. 以上内容仅包含回退节点之前的有效对话，不包含已被用户清除的后续消息。',
      '2. 请在此上下文基础上结合当前工作区真实文件状态响应用户修改后的指令。',
      ''
    )

    return buildRewindInjectedPrompt(lines.join('\n'), userPrompt)
  }

  private buildHandoffMarkdown(params: {
    projectName: string
    projectRootPath: string
    vcsType: string
    session: Session
    targetEngine: EngineId
    pendingDiffs: FileDiffSummary[]
    vcsSummary: string
    vcsFiles: VcsFileStatus[]
    messages: ChatMessage[]
    generatedAt: number
  }): string {
    const {
      projectName,
      projectRootPath,
      vcsType,
      session,
      targetEngine,
      pendingDiffs,
      vcsSummary,
      vcsFiles,
      messages,
      generatedAt
    } = params

    const lines: string[] = [
      `# 跨引擎交接包：${engineLabel(session.engine)} → ${engineLabel(targetEngine)}`,
      '',
      '## 1. 会话与工作区元信息',
      '',
      `- **所属项目**：${projectName} (\`${projectRootPath}\`)`,
      ...(session.worktreePath
        ? [
            `- **当前 Worktree**：\`${projectRootPath}\`${
              session.worktreeBranch
                ? `（分支 \`${session.worktreeBranch}\`${session.worktreeBaseRef ? `，基线 \`${session.worktreeBaseRef}\`` : ''}）`
                : ''
            }`
          ]
        : []),
      `- **VCS 类型**：\`${vcsType}\``,
      `- **原会话标题**：${session.title}`,
      `- **原会话 ID**：\`${session.id}\``,
      `- **引擎切换**：\`${session.engine}\` (${session.model ?? 'default'}) → \`${targetEngine}\``,
      `- **原权限模式**：\`${session.mode}\``,
      `- **生成时间**：${new Date(generatedAt).toISOString()}`,
      '- **隔离说明**：不同 Agent 引擎之间 KV Cache 不互通；本交接包作为目标引擎首轮续接的完整背景摘要。',
      '',
      '## 2. 当前会话未决 Diff 文件清单',
      ''
    ]

    if (pendingDiffs.length === 0) {
      lines.push('_当前会话暂无未决 Diff 改动。_', '')
    } else {
      for (const d of pendingDiffs) {
        const stats = `+${d.addedLineCount} / -${d.removedLineCount} (${d.hunkCount} hunks)`
        const conflict = d.externalConflict ? ' [外部改动冲突]' : ''
        lines.push(`- \`${d.relPath}\` — **${d.status}** · ${stats}${conflict}`)
      }
      lines.push('')
    }

    lines.push('## 3. 工作区 VCS 状态摘要', '', `- ${vcsSummary}`, '')
    if (vcsFiles.length > 0) {
      for (const f of vcsFiles.slice(0, MAX_VCS_LIST_ITEMS)) {
        const stagedTag = f.staged ? ' (staged)' : ''
        lines.push(`- \`[${f.status}]\` \`${f.relPath}\`${stagedTag}`)
      }
      if (vcsFiles.length > MAX_VCS_LIST_ITEMS) {
        lines.push(`- _...其余 ${vcsFiles.length - MAX_VCS_LIST_ITEMS} 个改动文件已省略_`)
      }
      lines.push('')
    }

    const checkpoints = messages.filter((m) => m.role === 'checkpoint' && m.checkpoint)
    if (checkpoints.length > 0) {
      const latestCkpt = checkpoints[checkpoints.length - 1]
      lines.push('## 4. 最近压缩 Checkpoint 摘要', '')
      lines.push(truncateText(latestCkpt.checkpoint!.summaryMarkdown, 1400), '')
    }

    lines.push(
      checkpoints.length > 0 ? '## 5. 近期关键对话摘录' : '## 4. 近期关键对话摘录',
      ''
    )

    const dialogueMessages = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-MAX_RECENT_TURNS)

    if (dialogueMessages.length === 0) {
      lines.push('_原会话暂无历史对话记录。_', '')
    } else {
      for (let i = 0; i < dialogueMessages.length; i++) {
        const msg = dialogueMessages[i]
        const speaker = msg.role === 'user' ? 'User' : `${engineLabel(session.engine)} Assistant`
        lines.push(`### #${i + 1} ${speaker}`, '')
        lines.push(truncateText(msg.content || '_(空消息)_', MAX_TURN_SNIPPET_CHARS), '')
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          const toolSummary = msg.toolCalls
            .slice(0, 6)
            .map((t) => `${t.name}(${t.status})`)
            .join(', ')
          lines.push(`> 工具调用记录：${toolSummary}`, '')
        }
      }
    }

    lines.push(
      '## 续接指引',
      '',
      '1. 请先结合上述交接摘要与当前工作区真实文件内容核对现状，切勿假设未验证的改动已经落盘。',
      '2. 严守当前会话权限模式锁，继续推进未完成任务并明确列出后续改动与验证结果。',
      ''
    )

    return lines.join('\n')
  }

  private buildForkContextMarkdown(params: {
    projectName: string
    projectRootPath: string
    session: Session
    upToMessageId: string
    prefixMessages: ChatMessage[]
    generatedAt: number
    worktreePath?: string | null
    worktreeBranch?: string | null
    worktreeBaseRef?: string | null
  }): string {
    const {
      projectName,
      projectRootPath,
      session,
      upToMessageId,
      prefixMessages,
      generatedAt,
      worktreePath,
      worktreeBranch,
      worktreeBaseRef
    } = params
    const lines: string[] = [
      `# 会话分支上下文：${session.title}`,
      '',
      '## 1. 分支元信息',
      '',
      `- **所属项目**：${projectName} (\`${projectRootPath}\`)`,
      ...(worktreePath
        ? [
            `- **目标 Worktree**：\`${projectRootPath}\`${
              worktreeBranch
                ? `（分支 \`${worktreeBranch}\`${worktreeBaseRef ? `，基线 \`${worktreeBaseRef}\`` : ''}）`
                : ''
            }`
          ]
        : []),
      `- **源会话标题**：${session.title}`,
      `- **源会话 ID**：\`${session.id}\``,
      `- **分支节点消息 ID**：\`${upToMessageId}\``,
      `- **引擎 / 模型**：\`${session.engine}\` (${session.model ?? 'default'})`,
      `- **权限模式**：\`${session.mode}\``,
      `- **分叉时间**：${new Date(generatedAt).toISOString()}`,
      ''
    ]

    const checkpoints = prefixMessages.filter((m) => m.role === 'checkpoint' && m.checkpoint)
    if (checkpoints.length > 0) {
      const latestCkpt = checkpoints[checkpoints.length - 1]!
      lines.push('## 2. 分叉点前最近压缩摘要', '')
      lines.push(truncateText(latestCkpt.checkpoint!.summaryMarkdown, 1600), '')
    }

    lines.push(
      checkpoints.length > 0 ? '## 3. 截至分叉点的历史对话' : '## 2. 截至分叉点的历史对话',
      ''
    )

    const dialogueMessages = prefixMessages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-12)

    if (dialogueMessages.length === 0) {
      lines.push('_分叉点前暂无对话内容。_', '')
    } else {
      for (let i = 0; i < dialogueMessages.length; i++) {
        const msg = dialogueMessages[i]!
        const speaker = msg.role === 'user' ? 'User' : `${engineLabel(session.engine)} Assistant`
        lines.push(`### #${i + 1} ${speaker}`, '')
        lines.push(truncateText(msg.content || '_(空消息)_', 1600), '')
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          const toolSummary = msg.toolCalls
            .slice(0, 6)
            .map((t) => `${t.name}(${t.status})`)
            .join(', ')
          lines.push(`> 工具调用记录：${toolSummary}`, '')
        }
      }
    }

    lines.push(
      '## 分支续接说明',
      '',
      '1. 以上内容仅包含源会话截至分叉节点之前的对话记录，不包含分叉之后的任何消息。',
      '2. 请在此上下文基础上结合工作区现状响应用户的新指令。',
      ''
    )

    return lines.join('\n')
  }
}

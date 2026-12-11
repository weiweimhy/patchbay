import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { normalizePinnedSkillBinding } from '@core/services/SessionMessageStore'
import type { EventEnvelope, UnifiedMode } from '@shared/events'
import type { AutoCompactConfig, ChatMessage, SessionUsageSummary } from '@shared/types'
import {
  composePromptWithQuotes,
  formatQuoteRoleLabel,
  upsertQuoteList
} from '@renderer/utils/chatSelectionHelpers'
import {
  applyPinnedSkillToPrompt,
  buildPinnedSkillBinding,
  composePromptWithModes,
  formatPinnedSkillCommand,
  PINNED_SKILL_READ_ONLY_GUARD,
  resolveCollaborationMode,
  SINGLE_AGENT_MODE
} from '@renderer/utils/collaborationModes'
import {
  buildContextSlimmingAnalysisPrompt,
  computeSessionContextBreakdown,
  resolveEffectiveAutoCompactPolicy
} from '@renderer/utils/contextBreakdownHelpers'
import {
  buildSideChatSummaryQuote,
  createSideChatStore
} from '@renderer/utils/sideChatStore'

class RecordingAdapter implements IAgentAdapter {
  readonly receivedPrompts: AgentPromptParams[] = []

  constructor(readonly engine: 'agy' | 'codex') {}

  async ensureSession(): Promise<string> {
    return `ext-${this.engine}`
  }
  async setMode(_sessionId: string, _mode: UnifiedMode): Promise<void> {}
  async sendPrompt(req: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
    this.receivedPrompts.push(req)
    callbacks.onEvent(req.sessionId, { type: 'turn.started', turnId: `turn-${this.receivedPrompts.length}` })
    callbacks.onEvent(req.sessionId, { type: 'text.delta', text: 'ok' })
    callbacks.onEvent(req.sessionId, {
      type: 'turn.completed',
      turnId: `turn-${this.receivedPrompts.length}`,
      stopReason: 'end_turn'
    })
  }
  async respondApproval(): Promise<void> {}
  async abortTurn(): Promise<void> {}
  async compactSession(): Promise<{ method: string }> {
    return { method: 'noop' }
  }
  async closeSession(): Promise<void> {}
  async disposeAll(): Promise<void> {}
}

function makeMsg(
  id: string,
  role: ChatMessage['role'],
  content: string
): ChatMessage {
  return {
    id,
    sessionId: 'side-sess',
    role,
    content,
    createdAt: Date.now()
  }
}

describe('P9.4: side-chat thread summary quote, Always-on Skill & dual-dimension context breakdown', () => {
  const tempDirs: string[] = []
  const cores: PatchbayCore[] = []

  afterEach(async () => {
    while (cores.length > 0) {
      await cores.pop()!.dispose()
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  function createIsolatedCore(): {
    core: PatchbayCore
    dataRoot: string
    repoRoot: string
    agyAdapter: RecordingAdapter
    codexAdapter: RecordingAdapter
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-p94-'))
    tempDirs.push(root)
    const dataRoot = path.join(root, 'data')
    const repoRoot = path.join(root, 'repo')
    fs.mkdirSync(repoRoot, { recursive: true })
    const agyAdapter = new RecordingAdapter('agy')
    const codexAdapter = new RecordingAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyAdapter, codex: codexAdapter }
    })
    cores.push(core)
    return { core, dataRoot, repoRoot, agyAdapter, codexAdapter }
  }

  it('distills side-chat Q&A into a unified ChatQuoteItem without overwriting main composer draft', () => {
    expect(buildSideChatSummaryQuote([])).toBeNull()
    expect(buildSideChatSummaryQuote([makeMsg('s1', 'system', 'ignored')])).toBeNull()

    const sideThread: ChatMessage[] = [
      makeMsg('u1', 'user', '> 原始选中片段\n\n为什么这里会触发重复渲染？'),
      makeMsg('a1', 'assistant', '根因是每次 render 都新建了回调引用，建议用 useCallback 稳定依赖。'),
      makeMsg('u2', 'user', '那状态切片怎么拆分最合适？'),
      makeMsg('a2', 'assistant', '结论：将高频更新的 streaming 字段与低频会话列表隔离订阅。')
    ]

    const summaryQuote = buildSideChatSummaryQuote(sideThread)
    expect(summaryQuote).not.toBeNull()
    expect(summaryQuote!.role).toBe('checkpoint')
    expect(summaryQuote!.messageId).toBe('a2')
    expect(formatQuoteRoleLabel(summaryQuote!)).toBe('引用自摘要')
    expect(summaryQuote!.text).toContain('【侧聊问答摘要（共 2 轮）】')
    expect(summaryQuote!.text).toContain('为什么这里会触发重复渲染？')
    expect(summaryQuote!.text).toContain('结论：将高频更新的 streaming 字段与低频会话列表隔离订阅。')
    // Stripped redundant leading blockquote from user message
    expect(summaryQuote!.text).not.toContain('> 原始选中片段')

    // Attaching via unified ChatQuoteItem preserves user's existing main draft untouched
    const existingMainDraft = '请按侧聊结论先重构 ChatPane 的订阅逻辑'
    const attachedQuotes = upsertQuoteList([], summaryQuote!)
    expect(attachedQuotes).toHaveLength(1)
    const composed = composePromptWithQuotes(attachedQuotes, existingMainDraft)
    expect(composed).toContain('> 【侧聊问答摘要（共 2 轮）】')
    expect(composed.endsWith(`\n\n${existingMainDraft}`)).toBe(true)

    // Respects maxTurns & maxChars bounds cleanly
    const longThread: ChatMessage[] = Array.from({ length: 12 }, (_, idx) =>
      makeMsg(`m-${idx}`, idx % 2 === 0 ? 'user' : 'assistant', `第 ${idx} 条内容 ${'x'.repeat(300)}`)
    )
    const bounded = buildSideChatSummaryQuote(longThread, { maxTurns: 2, maxChars: 600 })
    expect(bounded).not.toBeNull()
    expect(bounded!.text.length).toBeLessThanOrEqual(600)
    expect(bounded!.text).toContain('保留最近 2 轮')
  })

  it('injects Always-on Skill for both agy (/) and codex ($), respects read-only lock, and stays independent of one-shot collab reset', () => {
    const pinned = buildPinnedSkillBinding({
      name: '/code-review',
      label: '代码审查',
      description: '专注正确性与并发安全审查',
      source: 'user'
    })
    expect(pinned).not.toBeNull()
    expect(pinned!.name).toBe('code-review')
    expect(formatPinnedSkillCommand('agy', pinned!.name)).toBe('/code-review')
    expect(formatPinnedSkillCommand('codex', pinned!.name)).toBe('$code-review')

    // AGY normal approve-edits mode
    expect(
      applyPinnedSkillToPrompt('检查 DiffService 的锁顺序', {
        engine: 'agy',
        pinnedSkill: pinned,
        permissionMode: 'approve-edits'
      })
    ).toBe('/code-review 检查 DiffService 的锁顺序')

    // Codex normal approve-edits mode
    expect(
      applyPinnedSkillToPrompt('检查 DiffService 的锁顺序', {
        engine: 'codex',
        pinnedSkill: pinned,
        permissionMode: 'approve-edits'
      })
    ).toBe('$code-review 检查 DiffService 的锁顺序')

    // Read-only lock precedence: attaches non-overridable read-only guard on both engines
    const agyReadOnly = applyPinnedSkillToPrompt('顺便帮我改掉问题', {
      engine: 'agy',
      pinnedSkill: pinned,
      permissionMode: 'read-only'
    })
    expect(agyReadOnly).toContain('/code-review')
    expect(agyReadOnly).toContain(PINNED_SKILL_READ_ONLY_GUARD)

    const codexReadOnly = applyPinnedSkillToPrompt('顺便帮我改掉问题', {
      engine: 'codex',
      pinnedSkill: pinned,
      permissionMode: 'read-only'
    })
    expect(codexReadOnly).toContain('$code-review')
    expect(codexReadOnly).toContain(PINNED_SKILL_READ_ONLY_GUARD)

    // Combining one-shot collaboration mode + Always-on Skill without clobbering leading slash command
    const agyPlan = resolveCollaborationMode('agy', 'plan')
    const codexPlan = resolveCollaborationMode('codex', 'plan')

    const agyComposed = composePromptWithModes('拆解迁移步骤', {
      engine: 'agy',
      collaborationMode: agyPlan,
      pinnedSkill: pinned,
      permissionMode: 'approve-edits'
    })
    expect(agyComposed.startsWith('/plan ')).toBe(true)
    expect(agyComposed).toContain('/code-review')
    expect(agyComposed).toContain('拆解迁移步骤')

    const codexComposed = composePromptWithModes('拆解迁移步骤', {
      engine: 'codex',
      collaborationMode: codexPlan,
      pinnedSkill: pinned,
      permissionMode: 'read-only'
    })
    expect(codexComposed.startsWith('/plan $code-review')).toBe(true)
    expect(codexComposed).toContain(PINNED_SKILL_READ_ONLY_GUARD)

    // After one-shot collab mode resets to SINGLE_AGENT_MODE on next turn, pinnedSkill still applies
    const nextTurnComposed = composePromptWithModes('继续检查第二个文件', {
      engine: 'codex',
      collaborationMode: SINGLE_AGENT_MODE,
      pinnedSkill: pinned,
      permissionMode: 'approve-edits'
    })
    expect(nextTurnComposed).toBe('$code-review 继续检查第二个文件')

    // Idempotent when user already typed the skill token; never alters workbench commands like /compact
    expect(
      applyPinnedSkillToPrompt('/code-review 已手动触发', {
        engine: 'agy',
        pinnedSkill: pinned,
        permissionMode: 'approve-edits'
      })
    ).toBe('/code-review 已手动触发')
    expect(
      applyPinnedSkillToPrompt('/compact', {
        engine: 'agy',
        pinnedSkill: pinned,
        permissionMode: 'approve-edits'
      })
    ).toBe('/compact')
  })

  it('persists pinnedSkill in private sessions/<id>/meta.json across restart & turns without DB schema changes and validates via RemotePolicyGuard', async () => {
    const { core, dataRoot, repoRoot, agyAdapter } = createIsolatedCore()
    const project = core.createProject({ name: 'Demo', rootPath: repoRoot })
    const session = core.createSession({
      projectId: project.id,
      title: '审查会话',
      engine: 'agy',
      mode: 'read-only'
    })

    const receivedMetaEvents: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => {
      if (env.sessionId === session.id && env.event.type === 'session.meta') {
        receivedMetaEvents.push(env)
      }
    })

    const binding = buildPinnedSkillBinding({
      name: 'code-review',
      description: '深度代码评审',
      source: 'user',
      pinnedAt: 1_700_000_000_000
    })!

    const updated = core.updateSession(session.id, { pinnedSkill: binding })
    expect(updated.pinnedSkill?.name).toBe('code-review')
    expect(receivedMetaEvents.some((e) => e.event.type === 'session.meta' && e.event.pinnedSkill?.name === 'code-review')).toBe(true)

    // Verify private meta.json storage & zero business-repo pollution
    const paths = createPatchbayPaths(dataRoot)
    const metaRaw = JSON.parse(fs.readFileSync(paths.sessionMetaPath(session.id), 'utf8')) as {
      pinnedSkill?: { name?: string }
    }
    expect(metaRaw.pinnedSkill?.name).toBe('code-review')
    expect(fs.readdirSync(repoRoot)).toEqual([])

    // Sending a prompt in read-only mode keeps pinnedSkill persisted and never escalates mode
    await core.sendPrompt({
      sessionId: session.id,
      text: '/code-review 检查竞态',
      mode: 'read-only'
    })
    expect(agyAdapter.receivedPrompts[0]?.mode).toBe('read-only')
    const afterTurn = core.getWorkspace().sessions.find((s) => s.id === session.id)
    expect(afterTurn?.pinnedSkill?.name).toBe('code-review')
    expect(afterTurn?.mode).toBe('read-only')

    unsub()

    // Re-open PatchbayCore on the same dataRoot to verify cold-start hydration from meta.json
    await core.dispose()
    cores.pop()
    const reloadedCore = new PatchbayCore({
      dataRoot,
      adapters: { agy: new RecordingAdapter('agy'), codex: new RecordingAdapter('codex') }
    })
    cores.push(reloadedCore)
    const hydrated = reloadedCore.getWorkspace().sessions.find((s) => s.id === session.id)
    expect(hydrated?.pinnedSkill?.name).toBe('code-review')
    expect(hydrated?.pinnedSkill?.description).toBe('深度代码评审')

    // Clearing pinnedSkill removes it from meta.json cleanly
    const cleared = reloadedCore.updateSession(session.id, { pinnedSkill: null })
    expect(cleared.pinnedSkill).toBeUndefined()
    const metaAfterClear = JSON.parse(fs.readFileSync(paths.sessionMetaPath(session.id), 'utf8')) as {
      pinnedSkill?: unknown
    }
    expect(metaAfterClear.pinnedSkill).toBeUndefined()

    // RemotePolicyGuard validates pinnedSkill patches strictly
    const guard = new RemotePolicyGuard(paths)
    expect(
      guard.evaluateRpc('updateSession', [session.id, { pinnedSkill: binding }], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
        .allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc('updateSession', [session.id, { pinnedSkill: null }], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
        .allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc(
        'updateSession',
        [session.id, { pinnedSkill: { name: 'bad skill with space' } }],
        DEFAULT_REMOTE_GATEWAY,
        'remote-desktop'
      ).allowed
    ).toBe(false)
    expect(normalizePinnedSkillBinding({ name: '   ' })).toBeNull()
  })

  it('computes dual-dimension context window headroom and cumulative billing stacked segments accurately across boundary values', () => {
    const autoCompactCfg: AutoCompactConfig = {
      enabled: true,
      maxTokens: 500_000,
      contextRatio: 0.7,
      overrides: {
        codex: { maxTokens: 160_000, contextRatio: 0.8 }
      }
    }
    const effective = resolveEffectiveAutoCompactPolicy(autoCompactCfg, 'codex', 'gpt-5')
    expect(effective).toEqual({ enabled: true, maxTokens: 160_000, contextRatio: 0.8 })

    const usageSummary: SessionUsageSummary = {
      sessionId: 'sess-ctx',
      turnCount: 6,
      inputTokens: 400_000,
      outputTokens: 50_000,
      cachedReadTokens: 250_000,
      cachedWriteTokens: 50_000,
      reasoningTokens: 20_000,
      totalTokens: 450_000,
      latestContextUsed: 120_000,
      latestContextWindow: 200_000,
      cacheHitRate: 0.625
    }

    const breakdown = computeSessionContextBreakdown({
      contextUsed: 120_000,
      contextWindow: 200_000,
      usageSummary,
      effectiveAutoCompact: effective
    })

    // Dimension 1: single-turn window (120k / 200k = 60%, NOT 450k cumulative!)
    expect(breakdown.window.hasKnownWindow).toBe(true)
    expect(breakdown.window.usedTokens).toBe(120_000)
    expect(breakdown.window.windowTokens).toBe(200_000)
    expect(breakdown.window.usedPercent).toBe(60)
    expect(breakdown.window.remainingTokens).toBe(80_000)
    // Auto-compact effective threshold: min(0.8 * 200k = 160k, maxTokens 160k) = 160k
    expect(breakdown.window.compactThresholdTokens).toBe(160_000)
    expect(breakdown.window.tokensUntilCompact).toBe(40_000)
    expect(breakdown.window.compactReached).toBe(false)
    // Warn threshold: min(65% = 130k, (0.8-0.1)=70% = 140k, 85%*160k = 136k) = 130k
    expect(breakdown.window.warnThresholdTokens).toBe(130_000)
    expect(breakdown.window.tokensUntilWarn).toBe(10_000)
    expect(breakdown.window.warnReached).toBe(false)
    expect(breakdown.window.severity).toBe('normal')

    // Dimension 2: cumulative billing breakdown
    expect(breakdown.cumulative.totalTokens).toBe(450_000)
    expect(breakdown.cumulative.uncachedInputTokens).toBe(100_000)
    expect(breakdown.cumulative.visibleOutputTokens).toBe(30_000)
    expect(breakdown.cumulative.cacheHitRate).toBeCloseTo(0.625, 5)
    expect(breakdown.cumulative.inputSegments.map((s) => s.percent)).toEqual([62.5, 12.5, 25])
    expect(breakdown.cumulative.outputSegments.map((s) => s.percent)).toEqual([60, 40])

    // Boundary: stale post-compact state clears live window while preserving cumulative ledger
    const stale = computeSessionContextBreakdown({
      contextUsed: 180_000,
      contextWindow: 200_000,
      isContextStale: true,
      usageSummary,
      effectiveAutoCompact: effective
    })
    expect(stale.window.isStale).toBe(true)
    expect(stale.window.usedTokens).toBeNull()
    expect(stale.window.hasKnownWindow).toBe(false)
    expect(stale.window.severity).toBe('normal')
    expect(stale.cumulative.totalTokens).toBe(450_000)

    // Boundary: zero/overflow telemetry stays safely clamped <= 100%
    const overflow = computeSessionContextBreakdown({
      contextUsed: 250_000,
      contextWindow: 200_000,
      usageSummary: {
        ...usageSummary,
        inputTokens: 100,
        cachedReadTokens: 90,
        cachedWriteTokens: 40,
        outputTokens: 50,
        reasoningTokens: 80
      },
      effectiveAutoCompact: effective
    })
    expect(overflow.window.usedPercent).toBe(100)
    expect(overflow.window.remainingTokens).toBe(0)
    expect(overflow.window.compactReached).toBe(true)
    expect(overflow.window.severity).toBe('danger')
    const inputPctSum = overflow.cumulative.inputSegments.reduce((acc, s) => acc + s.percent, 0)
    const outputPctSum = overflow.cumulative.outputSegments.reduce((acc, s) => acc + s.percent, 0)
    expect(inputPctSum).toBeLessThanOrEqual(100)
    expect(outputPctSum).toBeLessThanOrEqual(100)

    // Slimming analysis prompt carries both dimensions and opens side chat strictly in read-only mode
    const analysis = buildContextSlimmingAnalysisPrompt({
      sessionTitle: '核心重构会话',
      engine: 'codex',
      model: 'gpt-5',
      messageCount: 14,
      breakdown
    })
    expect(analysis.quote).not.toBeNull()
    expect(analysis.quote!.text).toContain('【当前上下文窗口（单轮实时占用）】')
    expect(analysis.quote!.text).toContain('【全会话累计计费（跨 6 轮累加，不等同单轮窗口）】')
    expect(analysis.quote!.text).toContain('距自动压缩余量')
    expect(analysis.prompt).toContain('只读分析')

    const sideStore = createSideChatStore({ persist: false })
    sideStore.getState().setMode('sess-ctx', 'approve-edits')
    sideStore.getState().openWithReadOnlyAnalysis('sess-ctx', {
      prompt: analysis.prompt,
      quote: analysis.quote
    })
    const thread = sideStore.getState().byMainSession['sess-ctx']
    expect(thread?.open).toBe(true)
    expect(thread?.mode).toBe('read-only')
    expect(thread?.quotes).toHaveLength(1)
    expect(thread?.pendingAutoPrompt?.mode).toBe('read-only')
    const consumed = sideStore.getState().consumePendingAutoPrompt('sess-ctx')
    expect(consumed?.text).toBe(analysis.prompt)
    expect(sideStore.getState().byMainSession['sess-ctx']?.pendingAutoPrompt).toBeNull()
  })

  it('wires P9.4 UI controls in SideChatDrawer, ComposerCompletionPopup, PromptComposer, and ChatPane', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const sideChatSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/SideChatDrawer.tsx'), 'utf8')
    const popupSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/ComposerCompletionPopup.tsx'), 'utf8')
    const composerSrc = readPromptComposerSource()
    const chatPaneSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/ChatPane.tsx'), 'utf8')

    expect(sideChatSrc).toContain('buildSideChatSummaryQuote')
    expect(sideChatSrc).toContain('side-chat-header-quote-btn')
    expect(sideChatSrc).toContain('汇总本段侧聊回引主会话')
    expect(popupSrc).toContain('composer-popup-pin-btn')
    expect(popupSrc).toContain('onTogglePinSkill')
    expect(composerSrc).toContain('composer-pinned-skill-strip')
    expect(composerSrc).toContain('composer-skill-trigger')
    expect(composerSrc).toContain('composer-skills-popover')
    expect(composerSrc).toContain('composer-skills-list')
    expect(composerSrc).toContain('composer-context-popover')
    expect(composerSrc).toContain('ctx-stacked-bar')
    expect(composerSrc).toContain('在侧聊中分析上下文瘦身建议')
    expect(chatPaneSrc).toContain('applyPinnedSkillToPrompt')
    expect(chatPaneSrc).toContain('handleAnalyzeContextInSideChat')

    // Verify Diff Review one-click send paths (both main window ChatPane and detached window IPC) inject pinnedSkill
    const registerIpcSrc = fs.readFileSync(path.join(repoRoot, 'src/main/ipc/registerIpc.ts'), 'utf8')
    expect(registerIpcSrc).toContain("from '@shared/pinnedSkill'")
    expect(registerIpcSrc).toContain('core.getSessionPinnedSkill(targetSession.id)')
    expect(registerIpcSrc).toContain('applyPinnedSkillToPrompt(input.markdown')
    expect(chatPaneSrc).toContain('applyPinnedSkillToPrompt(action.markdown')
  })

  it('clears in-memory pinnedSkillBySession cache on backup archive hot reload', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-p94-backup-pin-'))
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-p94-backup-repo-'))
    tempDirs.push(dataRoot, repoDir)

    const adapter: IAgentAdapter = {
      engine: 'agy',
      ensureSession: async () => 'ext-pin-backup',
      sendPrompt: async () => {},
      setMode: async () => {},
      abortTurn: async () => {},
      closeSession: async () => {},
      respondApproval: async () => {},
      compactSession: async () => ({ method: 'mock' }),
      disposeAll: async () => {}
    }

    const core = new PatchbayCore({ dataRoot, adapters: { agy: adapter } })
    cores.push(core)

    const project = core.createProject({ rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })
    core.updateSession(session.id, {
      pinnedSkill: { name: 'review-old', pinnedAt: 1000 }
    })
    expect(core.getSessionPinnedSkill(session.id)?.name).toBe('review-old')

    // Export backup while pinnedSkill is 'review-old' and cached in memory
    const backupFile = path.join(dataRoot, 'snapshot.patchbay-backup.json.gz')
    await core.exportBackupArchive(backupFile)

    // Update meta.json directly on disk while stale 'review-old' remains in pinnedSkillBySession cache
    const metaPath = core.paths.sessionMetaPath(session.id)
    const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    rawMeta.pinnedSkill = { name: 'review-disk', pinnedAt: 2000 }
    fs.writeFileSync(metaPath, JSON.stringify(rawMeta, null, 2), 'utf8')
    expect(core.getSessionPinnedSkill(session.id)?.name).toBe('review-old')

    // Restore backup; hot reload MUST evict stale pinnedSkillBySession cache and re-read disk meta.json
    const restoreRes = await core.restoreBackupArchive({ filePath: backupFile })
    expect(restoreRes.hotReloaded).toBe(true)
    expect(core.getSessionPinnedSkill(session.id)?.name).toBe('review-disk')
  })
})

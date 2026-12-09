import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeSafeFence,
  formatSessionMarkdown,
  sanitizeDetailsBody,
  wrapFencedCodeBlock
} from '@core/export/MarkdownExportService'
import type {
  ChatMessage,
  Project,
  Session,
  SessionRuntimeState,
  SessionUsageSummary
} from '@shared/types'
import {
  classifyMarkdownHref,
  collectSessionHandoffCandidates,
  matchSessionHandoffHref,
  routeMarkdownHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
  type AnchorContainerLike
} from '@renderer/utils/markdownLinkHelpers'
import {
  findLastErrorToolCallId,
  pruneRecordByAllowedKeys,
  resolveCanResumeSession,
  updateMessageFoldStateMap
} from '@renderer/utils/chatPaneHelpers'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'
import { copyToClipboard } from '@renderer/utils/clipboard'

function makeProject(): Project {
  return {
    id: 'p1',
    groupId: null,
    name: 'Patchbay',
    rootPath: 'D:\\WorkSapce\\apps\\patchbay',
    vcsType: 'git',
    sortOrder: 0,
    defaultEngine: 'agy',
    defaultModel: null,
    defaultMode: null,
    createdAt: 1000
  }
}

function makeSession(id = 's1', overrides?: Partial<Session>): Session {
  return {
    id,
    projectId: 'p1',
    groupId: null,
    title: 'P6.4 测试会话',
    engine: 'agy',
    externalSessionId: null,
    model: 'gemini-pro',
    mode: 'approve-edits',
    status: 'idle',
    unread: false,
    pinned: false,
    neverExpire: false,
    sortOrder: 0,
    tags: ['p6', 'chat'],
    lastActiveAt: 1000,
    archivedAt: null,
    createdAt: 1000,
    parentSessionId: null,
    handoffPath: null,
    ...overrides
  }
}

function makeUsage(sessionId = 's1', overrides?: Partial<SessionUsageSummary>): SessionUsageSummary {
  return {
    sessionId,
    turnCount: 2,
    inputTokens: 12000,
    outputTokens: 3400,
    cachedReadTokens: 6000,
    cachedWriteTokens: 0,
    reasoningTokens: 500,
    totalTokens: 15400,
    latestContextUsed: 180000,
    latestContextWindow: 200000,
    cacheHitRate: 0.5,
    ...overrides
  }
}

function makeRuntime(sessionId = 's1'): SessionRuntimeState {
  return {
    sessionId,
    models: [],
    pendingApprovals: [],
    recoverableError: null
  }
}

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void
  let reject!: (err?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('P6.4 MarkdownExportService: adaptive backtick fences, outputPreview & </details> isolation', () => {
  it('computes adaptive backtick fences strictly longer than embedded backtick runs', () => {
    expect(computeSafeFence('plain text')).toBe('```')
    expect(computeSafeFence('code with ```ts\nconst x = 1\n``` inside')).toBe('````')
    expect(computeSafeFence('nested ```` fence')).toBe('`````')

    const wrapped = wrapFencedCodeBlock('line1\n```\nline2', 'text', '  ')
    expect(wrapped.startsWith('  ````text\n')).toBe(true)
    expect(wrapped.endsWith('\n  ````')).toBe(true)
  })

  it('neutralizes literal </details> inside thinking, checkpoint, argsPreview and outputPreview and exports tool error outputs', () => {
    expect(sanitizeDetailsBody('a </details> b </DETAILS > c')).toBe(
      'a &lt;/details> b &lt;/DETAILS > c'
    )

    const messages: ChatMessage[] = [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant',
        content: '排查完成。',
        thinking: '分析 </details> 标签与 </DETAILS> 边界',
        toolCalls: [
          {
            callId: 'tc-1',
            name: 'run_command',
            argsPreview: '{"CommandLine":"echo ```hello``` && echo </details>"}',
            outputPreview: 'Error: failed at ````block````\n</details>\nexit 1',
            status: 'error'
          }
        ],
        createdAt: 2000
      }
    ]

    const result = formatSessionMarkdown({
      project: makeProject(),
      session: makeSession(),
      messages,
      usageSummary: makeUsage(),
      options: { includeThinking: true, includeToolCalls: true, includeUsageHeader: true }
    })

    // Exact 2 real <details> blocks (thinking + toolCalls) and 2 matching </details> closings
    const openDetailsCount = (result.markdown.match(/<details>/g) ?? []).length
    const closeDetailsCount = (result.markdown.match(/<\/details>/gi) ?? []).length
    expect(openDetailsCount).toBe(2)
    expect(closeDetailsCount).toBe(2)

    // Escaped literal </details> preserved safely
    expect(result.markdown).toContain('&lt;/details>')
    expect(result.markdown).toContain('&lt;/DETAILS>')

    // Adaptive fences wrap triple-backtick args and quad-backtick error output
    expect(result.markdown).toContain('````text')
    expect(result.markdown).toContain('`````text')
    expect(result.markdown).toContain('错误输出：')
    expect(result.markdown).toContain('exit 1')
  })
})

describe('P6.4 markdownLink: mailto: external open and #anchor in-container navigation', () => {
  it('classifies http(s), mailto:, #anchor, and workspace links accurately', () => {
    expect(classifyMarkdownHref('https://example.com/a')).toEqual({
      kind: 'external',
      target: 'https://example.com/a'
    })
    expect(classifyMarkdownHref('mailto:dev@example.com?subject=Patchbay')).toEqual({
      kind: 'mailto',
      target: 'mailto:dev@example.com?subject=Patchbay'
    })
    expect(classifyMarkdownHref('#section-2-配置')).toEqual({
      kind: 'anchor',
      target: 'section-2-配置'
    })
    expect(classifyMarkdownHref('src/renderer/components/ChatPane.tsx#L12')).toEqual({
      kind: 'workspace',
      target: 'src/renderer/components/ChatPane.tsx#L12'
    })
  })

  it('opens mailto: externally and scrolls/silently intercepts #anchor without workspace error', async () => {
    const openExternal = vi.fn()
    const resolveWorkspaceLink = vi.fn()
    const openFile = vi.fn()

    const mailKind = await routeMarkdownHref('mailto:team@example.com', undefined, {
      openExternal,
      resolveWorkspaceLink,
      openFile
    })
    expect(mailKind).toBe('mailto')
    expect(openExternal).toHaveBeenCalledWith('mailto:team@example.com')
    expect(resolveWorkspaceLink).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()

    // #anchor inside .md-body matches heading slug and scrolls without throwing
    const scrollIntoView = vi.fn()
    const headingNode = {
      textContent: '配置说明 (Config Guide)',
      scrollIntoView
    }
    const mdBody: AnchorContainerLike = {
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector.includes('h1') ? [headingNode] : [])
    }
    expect(slugifyMarkdownHeading('配置说明 (Config Guide)')).toBe('配置说明-config-guide')
    expect(scrollToMarkdownAnchor(mdBody, '配置说明-config-guide')).toBe(true)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    // Unknown #anchor silently intercepts (returns 'anchor', does NOT throw "不是工作区文件")
    const anchorKind = await routeMarkdownHref('#non-existent-heading', undefined, {
      openExternal,
      resolveWorkspaceLink,
      openFile,
      anchorContainer: mdBody
    })
    expect(anchorKind).toBe('anchor')
    expect(resolveWorkspaceLink).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()
  })

  it('matches and routes session isolated handoff file links to HandoffDrawer instead of workspace stat', async () => {
    const fileName = 'switch-engine-codex-to-agy-20261209-031934-afb8.md'
    const isolatedPath = `C:\\Users\\张三\\AppData\\Roaming\\patchbay\\sessions\\s-new\\handoff\\${fileName}`
    const candidates = collectSessionHandoffCandidates({
      handoffs: [{ fileName: 'step-01-plan.md', filePath: 'C:\\Users\\张三\\AppData\\Roaming\\patchbay\\sessions\\s-new\\handoff\\step-01-plan.md' }],
      sessionHandoffPath: isolatedPath,
      lineageHandoffFileName: fileName
    })

    expect(candidates).toHaveLength(2)
    expect(matchSessionHandoffHref(fileName, candidates)?.fileName).toBe(fileName)
    expect(matchSessionHandoffHref(`./${fileName}`, candidates)?.fileName).toBe(fileName)
    expect(matchSessionHandoffHref(`handoff/${fileName}`, candidates)?.fileName).toBe(fileName)
    expect(matchSessionHandoffHref(`handoff\\${fileName}#L12`, candidates)?.fileName).toBe(fileName)
    expect(matchSessionHandoffHref(`${fileName}:18`, candidates)?.fileName).toBe(fileName)
    expect(matchSessionHandoffHref(isolatedPath, candidates)?.fileName).toBe(fileName)
    expect(
      matchSessionHandoffHref(
        `file:///C:/Users/${encodeURIComponent('张三')}/AppData/Roaming/patchbay/sessions/s-new/handoff/${fileName}#L5`,
        candidates
      )?.fileName
    ).toBe(fileName)

    // Reject repo subdirs, traversal, external URLs, and anchors
    expect(matchSessionHandoffHref(`docs/handoff/${fileName}`, candidates)).toBeNull()
    expect(matchSessionHandoffHref(`../${fileName}`, candidates)).toBeNull()
    expect(matchSessionHandoffHref(`https://example.com/${fileName}`, candidates)).toBeNull()
    expect(matchSessionHandoffHref(`#${fileName}`, candidates)).toBeNull()

    const openExternal = vi.fn()
    const resolveWorkspaceLink = vi.fn()
    const openFile = vi.fn()
    const openSessionHandoff = vi.fn()

    const handoffKind = await routeMarkdownHref(fileName, 'p1', {
      openExternal,
      resolveWorkspaceLink,
      openFile,
      resolveSessionHandoff: (href) => matchSessionHandoffHref(href, candidates)?.fileName ?? null,
      openSessionHandoff
    })
    expect(handoffKind).toBe('handoff')
    expect(openSessionHandoff).toHaveBeenCalledWith(fileName)
    expect(resolveWorkspaceLink).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()

    // Non-handoff workspace links continue routing through resolveWorkspaceLink -> openFile
    resolveWorkspaceLink.mockResolvedValueOnce({
      isWorkspaceFile: true,
      relPath: 'docs/Roadmap.md',
      startLine: 10
    })
    const workspaceKind = await routeMarkdownHref('docs/Roadmap.md#L10', 'p1', {
      openExternal,
      resolveWorkspaceLink,
      openFile,
      resolveSessionHandoff: (href) => matchSessionHandoffHref(href, candidates)?.fileName ?? null,
      openSessionHandoff
    })
    expect(workspaceKind).toBe('workspace')
    expect(openFile).toHaveBeenCalledWith('docs/Roadmap.md', { startLine: 10, endLine: undefined })
  })
})

describe('P6.4 chatStoreFactory: compactingBySession re-entrancy, stale context reset & abortTurn cleanup', () => {
  it('prevents duplicate concurrent triggerCompact calls, marks context stale without mutating usageSummary, and clears on next usage', async () => {
    const compactGate = createDeferred<void>()
    const triggerCompactMock = vi.fn(() => compactGate.promise)
    const usage = makeUsage('s1')

    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sid) => makeRuntime(sid),
        getSessionUsageSummary: async () => usage,
        sendPrompt: async () => {},
        setSessionMode: async (sid) => makeSession(sid),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => makeRuntime(sid),
        triggerCompact: triggerCompactMock
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    await store.getState().loadSession('s1')

    // Seed high live usage before compact
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1000,
      event: {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 12000,
          outputTokens: 3400,
          cachedReadTokens: 6000,
          cachedWriteTokens: 0,
          reasoningTokens: 500,
          totalTokens: 15400,
          contextUsed: 190000,
          contextWindow: 200000
        }
      }
    })
    expect(store.getState().liveUsageBySession['s1']?.contextUsed).toBe(190000)

    // First compact enters in-flight state
    const p1 = store.getState().triggerCompact('s1')
    expect(store.getState().compactingBySession['s1']).toBe(true)

    // Second concurrent call is ignored immediately (re-entrancy guard)
    const p2 = store.getState().triggerCompact('s1')
    await expect(p2).resolves.toBe(false)
    expect(triggerCompactMock).toHaveBeenCalledTimes(1)

    compactGate.resolve()
    await expect(p1).resolves.toBe(true)

    // Live usage cleared & context marked stale, while permanent usageSummary stays intact
    expect(store.getState().compactingBySession['s1']).toBe(false)
    expect(store.getState().liveUsageBySession['s1']).toBeUndefined()
    expect(store.getState().compactedContextStaleBySession['s1']).toBe(true)
    expect(store.getState().usageSummaryBySession['s1']?.totalTokens).toBe(15400)

    // Next turn usage.updated clears stale marker
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 2000,
      event: {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 2000,
          outputTokens: 300,
          cachedReadTokens: 1000,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 2300,
          contextUsed: 25000,
          contextWindow: 200000
        }
      }
    })
    expect(store.getState().compactedContextStaleBySession['s1']).toBe(false)
    expect(store.getState().liveUsageBySession['s1']?.contextUsed).toBe(25000)
  })

  it('captures triggerCompact errors cleanly, resets compacting flag, and clears zombie streaming on abortTurn', async () => {
    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sid) => makeRuntime(sid),
        getSessionUsageSummary: async (sid) => makeUsage(sid),
        sendPrompt: async () => {},
        setSessionMode: async (sid) => makeSession(sid),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => makeRuntime(sid),
        triggerCompact: async () => {
          throw new Error('workflow busy')
        }
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    const ok = await store.getState().triggerCompact('s1')
    expect(ok).toBe(false)
    expect(store.getState().compactingBySession['s1']).toBe(false)
    expect(store.getState().compactErrorBySession['s1']).toBe('workflow busy')

    // Start streaming then abort -> zombie streamingBySession must be cleared
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1000,
      event: { type: 'turn.started', turnId: 't1' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 1010,
      event: { type: 'text.delta', text: 'partial output' }
    })
    expect(store.getState().streamingBySession['s1']?.text).toBe('partial output')

    await store.getState().abortTurn('s1')
    expect(store.getState().sendingBySession['s1']).toBe(false)
    expect(store.getState().streamingBySession['s1']).toBeUndefined()
  })
})

describe('P6.4 helpers: canResumeSession fatal check, approval pruning, error tool targeting & clipboard safety', () => {
  it('returns false for canResumeSession when recoverableError.recoverable === false even if session status is error', () => {
    expect(resolveCanResumeSession('error', { recoverable: false })).toBe(false)
    expect(resolveCanResumeSession('error', { recoverable: true })).toBe(true)
    expect(resolveCanResumeSession('idle', { recoverable: true })).toBe(true)
    expect(resolveCanResumeSession('error', null)).toBe(true)
    expect(resolveCanResumeSession('idle', null)).toBe(false)
    expect(resolveCanResumeSession(undefined, { recoverable: true })).toBe(false)
  })

  it('prunes stale approval keys, locates last error tool call, and bounds message fold memory', () => {
    const prev = { r1: true, r2: true }
    expect(pruneRecordByAllowedKeys(prev, ['r1', 'r2'])).toBe(prev)
    expect(pruneRecordByAllowedKeys(prev, ['r2'])).toEqual({ r2: true })

    expect(
      findLastErrorToolCallId([
        { callId: 'c1', status: 'error' },
        { callId: 'c2', status: 'done' },
        { callId: 'c3', status: 'error' }
      ])
    ).toBe('c3')
    expect(findLastErrorToolCallId([{ callId: 'c1', status: 'done' }])).toBeNull()

    let foldMap = {}
    foldMap = updateMessageFoldStateMap(foldMap, 'm1', { thinkingOpen: true }, 2)
    foldMap = updateMessageFoldStateMap(foldMap, 'm2', { toolsOpen: true }, 2)
    foldMap = updateMessageFoldStateMap(foldMap, 'm3', { thinkingOpen: true, toolsOpen: true }, 2)
    expect(Object.keys(foldMap)).toEqual(['m2', 'm3'])
  })

  it('prevents false-positive clipboard success when writeText rejects and no fallback exists', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: vi.fn().mockRejectedValue(new Error('permission denied'))
      }
    })
    vi.stubGlobal('document', undefined)
    await expect(copyToClipboard('hello')).resolves.toBe(false)

    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined)
      }
    })
    await expect(copyToClipboard('hello')).resolves.toBe(true)
  })
})

describe('P6.4 structural regressions: ApprovalRowCard, safe deny-all, degraded auto mode & wiring', () => {
  const chatPaneSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
    'utf8'
  )
  const composerSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/PromptComposer.tsx'),
    'utf8'
  )
  const stylesSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/styles.css'),
    'utf8'
  )

  it('extracts memoized ApprovalRowCard, provides safe deny-all without allow-all, and wires P6.4 features', () => {
    expect(chatPaneSrc).toContain('const ApprovalRowCard:')
    expect(chatPaneSrc).toContain('<ApprovalRowCard')
    expect(chatPaneSrc).toContain('全部拒绝')
    expect(chatPaneSrc).not.toContain('全部允许')
    expect(chatPaneSrc).toContain('resolveCanResumeSession(')
    expect(chatPaneSrc).toContain('lineageSignature')
    expect(chatPaneSrc).toContain('closeHandoffOnWorkspace')
    expect(chatPaneSrc).toContain('本次仅含已落盘消息')
    expect(chatPaneSrc).toContain('copyToClipboard')
    expect(chatPaneSrc).toContain('titleComposingRef')
    expect(chatPaneSrc).toContain('tagComposingRef')

    expect(composerSrc).toContain('isCompacting')
    expect(composerSrc).toContain('contextCompactedStale')
    expect(composerSrc).toContain('isAutoModeDegraded')
    expect(composerSrc).toContain('composer-mode-degraded-badge')

    expect(stylesSrc).toContain('.approval-queue-header {')
    expect(stylesSrc).toContain('.tool-call-section-head {')
    expect(stylesSrc).toContain('.msg-user-time {')
    expect(stylesSrc).toContain('.msg-user-actions {')
    expect(stylesSrc).toContain('.composer-mode-degraded-badge {')

    // User message footer anchors always-visible metadata (steered badge + timestamp) at the trailing right edge while hover actions expand on their left
    const footerStart = chatPaneSrc.indexOf('<div className="msg-user-footer">')
    const actionsPos = chatPaneSrc.indexOf('msg-user-actions', footerStart)
    const steeredBadgePos = chatPaneSrc.indexOf('msg-steered-badge', footerStart)
    const timePos = chatPaneSrc.indexOf('<span className="msg-user-time">', footerStart)
    expect(footerStart).toBeGreaterThan(-1)
    expect(actionsPos).toBeGreaterThan(footerStart)
    expect(steeredBadgePos).toBeGreaterThan(actionsPos)
    expect(timePos).toBeGreaterThan(steeredBadgePos)
  })
})

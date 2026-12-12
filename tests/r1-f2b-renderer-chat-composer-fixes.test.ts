import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readChatPaneSource, readPromptComposerSource } from './helpers/readComponentBundle'
import type { ChatMessage, PendingApproval, Session, SessionRuntimeState } from '@shared/types'
import {
  clearSessionAttachmentPreviewCache,
  evictSessionAttachmentPreviews,
  getAttachmentPreviewCacheStats,
  getCachedSessionAttachmentPreview,
  loadSessionAttachmentPreview,
  primeSessionAttachmentPreview,
  setAttachmentPreviewCacheMaxBytesForTest
} from '@renderer/utils/attachmentPreviewCache'
import { extractThinkingPreview } from '@renderer/utils/chatProcessSummary'
import {
  createChatStore,
  OPTIMISTIC_USER_PREFIX,
  type ChatStoreDeps
} from '@renderer/utils/chatStoreFactory'
import {
  clearPersistedDrafts,
  DRAFT_STORAGE_KEY,
  getActiveHostStorageNamespace,
  readPersistedDrafts,
  resolveHostScopedStorageKey,
  setActiveHostStorageNamespace,
  writePersistedDrafts,
  type StorageLike
} from '@renderer/utils/composerHelpers'
import {
  createFollowUpDrainController,
  createFollowUpQueueStore,
  FOLLOW_UP_QUEUE_STORAGE_KEY
} from '@renderer/utils/followUpQueueStore'
import { createPromptStashStore } from '@renderer/utils/promptStashStore'
import {
  isSafeHref,
  renderSafeMarkdownHtml,
  resolveInlineCodeFileRef
} from '@renderer/utils/safeMarkdown'
import {
  createSideChatStore,
  SIDE_CHAT_THREADS_STORAGE_KEY,
  useSideChatStore
} from '@renderer/utils/sideChatStore'

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8').replace(/\r\n/g, '\n')
}

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
    removeItem(key: string) {
      store.delete(key)
    }
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    projectId: 'p1',
    groupId: null,
    title: 'T',
    engine: 'codex',
    externalSessionId: null,
    model: null,
    mode: 'approve-edits',
    status: 'idle',
    unread: false,
    pinned: false,
    neverExpire: false,
    sortOrder: 0,
    tags: [],
    lastActiveAt: 1,
    archivedAt: null,
    createdAt: 1,
    parentSessionId: null,
    handoffPath: null,
    ...overrides
  }
}

function makeRuntime(overrides: Partial<SessionRuntimeState> = {}): SessionRuntimeState {
  return {
    sessionId: 's1',
    models: [],
    pendingApprovals: [],
    ...overrides
  }
}

function makeChatDeps(
  overrides: Partial<ChatStoreDeps['transport']> = {},
  refreshWorkspace: () => Promise<void> = async () => {}
): ChatStoreDeps {
  return {
    transport: {
      getSessionMessages: async () => [],
      getSessionRuntime: async (sid) => makeRuntime({ sessionId: sid }),
      getSessionUsageSummary: async (sid) => ({
        sessionId: sid,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        turnCount: 0,
        latestContextUsed: 0,
        latestContextWindow: 0,
        cacheHitRate: 0
      }),
      sendPrompt: async () => {},
      setSessionMode: async (sid, mode) => makeSession({ id: sid, mode }),
      respondApproval: async () => {},
      abortTurn: async () => {},
      forceStopSession: async () => {},
      resumeSession: async (sid) => makeRuntime({ sessionId: sid }),
      triggerCompact: async () => {},
      respondUserInput: async () => {},
      ...overrides
    },
    refreshWorkspace
  }
}

afterEach(() => {
  setActiveHostStorageNamespace('')
  setAttachmentPreviewCacheMaxBytesForTest(undefined)
  clearSessionAttachmentPreviewCache()
})

describe('R1.F2b: RV-058 chatStoreFactory generation guards, loadSession races & snapshot sync', () => {
  it('guards setMode/respondApproval/respondUserInput/abortTurn/forceStopSession/resumeSession across host reset()', async () => {
    let resolveSetMode!: (s: Session) => void
    let resolveApproval!: () => void
    let resolveUserInput!: () => void
    let resolveAbort!: () => void
    let resolveForceStop!: () => void
    let rejectResume!: (err: Error) => void
    const refreshSpy = vi.fn(async () => {})

    const store = createChatStore(
      makeChatDeps(
        {
          setSessionMode: () => new Promise<Session>((r) => { resolveSetMode = r }),
          respondApproval: () => new Promise<void>((r) => { resolveApproval = r }),
          respondUserInput: () => new Promise<void>((r) => { resolveUserInput = r }),
          abortTurn: () => new Promise<void>((r) => { resolveAbort = r }),
          forceStopSession: () => new Promise<void>((r) => { resolveForceStop = r }),
          resumeSession: () => new Promise<SessionRuntimeState>((_r, rej) => { rejectResume = rej })
        },
        refreshSpy
      )
    )

    store.setState({
      sendingBySession: { s1: true },
      approvalsBySession: {
        s1: [{ sessionId: 's1', requestId: 'r1', kind: 'command', summary: 'run', rawPayload: {}, createdAt: 1 }]
      },
      streamingBySession: {
        s1: {
          turnId: 't1',
          text: '',
          thinking: '',
          steps: [],
          questions: [{ id: 'q1', question: 'choose?', options: ['A'] }],
          questionRequestId: 'qreq-1',
          toolCalls: [],
          warnings: []
        }
      }
    })

    const pMode = store.getState().setMode('s1', 'auto')
    const pAppr = store.getState().respondApproval('s1', 'r1', 'allow')
    const pInput = store.getState().respondUserInput('s1', 'qreq-1', { q1: ['A'] })
    const pAbort = store.getState().abortTurn('s1')
    const pForce = store.getState().forceStopSession('s1')
    const pResume = store.getState().resumeSession('s1')

    // Host switch resets store while all 6 RPCs are still in flight
    store.getState().reset()

    // Seed new host state for same sessionId to verify stale responses never clobber it
    store.setState({
      sendingBySession: { s1: true },
      approvalsBySession: {
        s1: [{ sessionId: 's1', requestId: 'new-r2', kind: 'file', summary: 'edit', rawPayload: {}, createdAt: 2 }]
      },
      streamingBySession: {
        s1: {
          turnId: 't-new',
          text: 'new host stream',
          thinking: '',
          steps: [],
          questions: [{ id: 'q-new', question: 'new?', options: ['B'] }],
          questionRequestId: 'qreq-1',
          toolCalls: [],
          warnings: []
        }
      }
    })

    resolveSetMode(makeSession({ id: 's1', mode: 'auto' }))
    resolveApproval()
    resolveUserInput()
    resolveAbort()
    resolveForceStop()
    rejectResume(new Error('old host disconnected'))

    await Promise.all([pMode, pAppr, pInput, pAbort, pForce, pResume])

    expect(refreshSpy).not.toHaveBeenCalled()
    expect(store.getState().sendingBySession.s1).toBe(true)
    expect(store.getState().approvalsBySession.s1?.map((a) => a.requestId)).toEqual(['new-r2'])
    expect(store.getState().streamingBySession.s1?.text).toBe('new host stream')
    expect(store.getState().streamingBySession.s1?.questionRequestId).toBe('qreq-1')
    expect(store.getState().errorBySession.s1).toBeUndefined()
    expect(store.getState().recoverableErrorBySession.s1).toBeUndefined()
  })

  it('prevents stale loadSession from erasing turn.steered messages or resurrecting rewound history / aborted approvals', async () => {
    let resolveLoad!: (msgs: ChatMessage[]) => void
    const staleApproval: PendingApproval = {
      sessionId: 's1',
      requestId: 'stale-req',
      kind: 'command',
      summary: 'rm',
      rawPayload: {},
      createdAt: 10
    }
    const store = createChatStore(
      makeChatDeps({
        getSessionMessages: () => new Promise<ChatMessage[]>((r) => { resolveLoad = r }),
        getSessionRuntime: async () =>
          makeRuntime({ sessionId: 's1', pendingApprovals: [staleApproval] })
      })
    )

    store.setState({
      messagesBySession: {
        s1: [{ id: 'm1', sessionId: 's1', role: 'user', content: 'first', createdAt: 1 }]
      },
      sendingBySession: { s1: true },
      approvalsBySession: { s1: [staleApproval] }
    })

    // Start slow loadSession
    const loadPromise = store.getState().loadSession('s1')

    // While loadSession is in flight: turn.steered arrives AND abortTurn clears approvals
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 100,
      event: {
        type: 'turn.steered',
        turnId: 't1',
        messageId: 'steered-1',
        text: 'keep this steered instruction',
        createdAt: 100
      }
    })
    await store.getState().abortTurn('s1')
    expect(store.getState().approvalsBySession.s1).toEqual([])

    // Now stale loadSession resolves with pre-steer messages & stale pending approval
    resolveLoad([{ id: 'm1', sessionId: 's1', role: 'user', content: 'first', createdAt: 1 }])
    await loadPromise

    expect(store.getState().messagesBySession.s1?.map((m) => m.id)).toEqual(['m1', 'steered-1'])
    expect(store.getState().approvalsBySession.s1).toEqual([])
  })

  it('ignores applySnapshotSync when workspace is undefined and resets compactingBySession on valid sync', () => {
    const store = createChatStore(makeChatDeps())
    store.setState({
      sendingBySession: { s1: true },
      compactingBySession: { s1: true }
    })

    // workspace: undefined must be ignored (not flip sendingBySession to false)
    store.getState().applySnapshotSync({
      sessionId: 's1',
      latestSeq: 5,
      workspace: undefined,
      messages: [],
      runtime: makeRuntime({ sessionId: 's1' })
    })
    expect(store.getState().sendingBySession.s1).toBe(true)
    expect(store.getState().compactingBySession.s1).toBe(true)

    // Valid snapshot sync resets stuck compactingBySession to false
    store.getState().applySnapshotSync({
      sessionId: 's1',
      latestSeq: 6,
      workspace: {
        projects: [],
        projectGroups: [],
        sessionGroups: [],
        sessions: [makeSession({ id: 's1', status: 'idle' })]
      },
      messages: [{ id: 'm1', sessionId: 's1', role: 'assistant', content: 'done', createdAt: 2 }],
      runtime: makeRuntime({ sessionId: 's1' })
    })
    expect(store.getState().sendingBySession.s1).toBe(false)
    expect(store.getState().compactingBySession.s1).toBe(false)
  })
})

describe('R1.F2b: RV-059 non-fatal error clears streaming & ChatPane uses OPTIMISTIC_USER_PREFIX', () => {
  it('clears streamingBySession and preserves errorBySession across convergence loadSession on non-fatal error', async () => {
    const loadSpy = vi.fn(async (): Promise<ChatMessage[]> => [
      { id: 'u1', sessionId: 's1', role: 'user', content: 'hello', createdAt: 1 }
    ])
    const store = createChatStore(makeChatDeps({ getSessionMessages: loadSpy }))

    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 100,
      event: { type: 'turn.started', turnId: 't1' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 110,
      event: { type: 'text.delta', text: 'partial output...' }
    })
    expect(store.getState().streamingBySession.s1?.text).toBe('partial output...')

    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 3,
      timestamp: 120,
      event: { type: 'error', message: '触发 5 小时配额限流', fatal: false, code: 'rate-limit' }
    })

    // Immediately clears streaming & sending so UI spinner stops and retry card unblocks
    expect(store.getState().sendingBySession.s1).toBe(false)
    expect(store.getState().streamingBySession.s1).toBeUndefined()
    expect(store.getState().errorBySession.s1).toBe('触发 5 小时配额限流')

    // Wait for async loadSession convergence triggered by error event
    await new Promise((r) => setTimeout(r, 10))
    expect(loadSpy).toHaveBeenCalledWith('s1')
    expect(store.getState().messagesBySession.s1?.map((m) => m.id)).toEqual(['u1'])
    expect(store.getState().errorBySession.s1).toBe('触发 5 小时配额限流')
  })

  it('exports OPTIMISTIC_USER_PREFIX and eliminates wrong __optimistic_user__ literal in ChatPane', () => {
    expect(OPTIMISTIC_USER_PREFIX).toBe('optimistic-user-')
    const chatPaneSrc = readChatPaneSource()
    expect(chatPaneSrc).not.toContain('__optimistic_user__')
    expect(chatPaneSrc).toContain('targetMsg.id.startsWith(OPTIMISTIC_USER_PREFIX)')
  })
})

describe('R1.F2b: RV-060 safeMarkdown strict protocol allowlist', () => {
  it('allows only whitelisted schemes, canonical local file:///, Windows drive paths, anchors & relative paths', () => {
    const allowed = [
      'https://example.com/docs?q=1#top',
      'http://localhost:3000/test',
      'mailto:dev@example.com',
      '#section-2',
      'file:///D:/repos/patchbay/README.md',
      'file://localhost/C:/Users/demo/a.ts',
      'D:\\repos\\patchbay\\README.md',
      'C:/Users/demo/中文 文件.ts#L10-L20',
      'src/renderer/components/ChatPane.tsx#L12',
      'src/main/index.ts:42',
      './ChatPane.tsx:42',
      '目录 名称/文件.ts#L5-L9'
    ]
    for (const href of allowed) {
      expect(isSafeHref(href), `expected allowed: ${href}`).toBe(true)
    }

    const blocked = [
      'file:/C:/Windows/win.ini',
      'file:C:/Windows/win.ini',
      'file://evil-host/share/secret.txt',
      'file:////evil-host/share/secret.txt',
      'file:///\\\\evil-host\\share',
      'file:///\\evil-host/share',
      '/\\evil.com/path',
      '\\/evil.com/path',
      '//evil.com/path',
      '\\\\evil-host\\share',
      '%2f%5cevil.com/path',
      'ms-msdt:/id PCWDiagnostic',
      'search-ms:query=passwords',
      'smb://192.168.1.1/share',
      'ftp://example.com/a',
      'javascript:alert(1)',
      'java&#x09;script:alert(1)',
      'javascript%3Aalert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/123',
      'about:blank',
      'chrome://settings',
      'ht tps://example.com'
    ]
    for (const href of blocked) {
      expect(isSafeHref(href), `expected blocked: ${href}`).toBe(false)
    }

    const html = renderSafeMarkdownHtml(
      [
        '[bad1](file:/C:/Windows/win.ini)',
        '[bad2](/\\\\evil.com)',
        '[bad3](<\\\\/evil.com>)',
        '[bad4](ms-msdt:/id)',
        '[bad5](smb://host/share)',
        '[good](src/app.ts#L1)'
      ].join('\n\n')
    )
    expect(html).not.toContain('file:/C:')
    expect(html).not.toContain('evil.com')
    expect(html).not.toContain('ms-msdt:')
    expect(html).not.toContain('smb://')
    expect(html).toContain('href="src/app.ts#L1"')

    // Bare filename:line inline code ref normalizes to schemeless ./filename:line
    const ref = resolveInlineCodeFileRef('ChatPane.tsx:42')
    expect(ref?.href).toBe('./ChatPane.tsx:42')
  })
})

describe('R1.F2b: RV-061 & RV-071 followUpQueueStore & extractThinkingPreview', () => {
  it('rolls back on waitUntilIdle timeout, shields late aborted turn.completed, prevents deleted-session resurrection, and resets seq on resetAll', async () => {
    const storage = createMemoryStorage()
    const store = createFollowUpQueueStore({ storage })
    let sending = true
    let exists = true
    const sentItems: string[] = []
    const pausedReasons: string[] = []
    const abortSpy = vi.fn(async () => {})

    const controller = createFollowUpDrainController({
      store,
      isSessionSending: () => sending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isCompacting: () => false,
      hasSession: () => exists,
      sendQueuedPrompt: async (_sid, item) => {
        sentItems.push(item.text)
        sending = true
        return true
      },
      abortTurn: abortSpy,
      onPaused: (_sid, reason) => pausedReasons.push(reason),
      waitStep: async () => {},
      maxAbortSettleSteps: 2
    })

    // 1. Timeout when session stays sending=true must roll back and NOT send overlapping turn
    const { item: item1 } = store.getState().enqueue('s1', { text: 'cut-in 1' })
    const { item: item2 } = store.getState().enqueue('s1', { text: 'later 2' })
    const timeoutOk = await controller.interruptAndSendItem('s1', item1!.id)
    expect(timeoutOk).toBe(false)
    expect(sentItems).toEqual([])
    expect(store.getState().itemsBySession.s1?.map((i) => i.id)).toEqual([item1!.id, item2!.id])
    expect(store.getState().pausedBySession.s1?.reason).toContain('中止超时')

    // 2. Late aborted turn.completed after priority cut-in does NOT pause remaining queue
    store.getState().resumeSession('s1')
    abortSpy.mockImplementationOnce(async () => {
      sending = false
    })
    const ok2 = await controller.interruptAndSendItem('s1', item1!.id)
    expect(ok2).toBe(true)
    expect(sentItems).toEqual(['cut-in 1'])

    // Late aborted event from old turn arrives right after dispatchQueuedItem returned
    controller.handleSessionEnvelope({
      sessionId: 's1',
      seq: 10,
      timestamp: 100,
      event: { type: 'turn.completed', turnId: 'old-turn', stopReason: 'aborted' }
    })
    expect(store.getState().pausedBySession.s1).toBeUndefined()

    // 3. Host restart resets seq back to 1 via resetAll()
    controller.resetAll()
    sending = false
    controller.handleSessionEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 200,
      event: { type: 'turn.started', turnId: 'new-epoch-turn' }
    })
    controller.handleSessionEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 210,
      event: { type: 'turn.completed', turnId: 'new-epoch-turn', stopReason: 'end_turn' }
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(sentItems).toEqual(['cut-in 1', 'later 2'])

    // 4. Deleted session must NOT be resurrected on send failure
    const { item: item3 } = store.getState().enqueue('s-del', { text: 'orphan' })
    let failSend!: () => void
    const delController = createFollowUpDrainController({
      store,
      isSessionSending: () => false,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isCompacting: () => false,
      hasSession: () => exists,
      sendQueuedPrompt: () => new Promise<boolean>((r) => { failSend = () => r(false) }),
      abortTurn: async () => {},
      waitStep: async () => {}
    })
    exists = true
    const drainPromise = delController.tryAutoDrain('s-del')
    // Session deleted while send is in flight
    exists = false
    store.getState().clearSession('s-del')
    failSend()
    await drainPromise
    expect(item3).not.toBeNull()
    expect(store.getState().itemsBySession['s-del']).toBeUndefined()
    expect(store.getState().pausedBySession['s-del']).toBeUndefined()
  })

  it('RV-071: does not leave stale observedRunningSessions when turn completes during sendQueuedPrompt & scans thinking tail in O(1)', async () => {
    const store = createFollowUpQueueStore({ storage: createMemoryStorage() })
    const abortSpy = vi.fn(async () => {})
    let sending = false
    let controller!: ReturnType<typeof createFollowUpDrainController>

    controller = createFollowUpDrainController({
      store,
      isSessionSending: () => sending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isCompacting: () => false,
      sendQueuedPrompt: async (sid) => {
        // Fast turn completes BEFORE sendQueuedPrompt promise resolves
        controller.handleSessionEnvelope({
          sessionId: sid,
          seq: 1,
          timestamp: 10,
          event: { type: 'turn.completed', turnId: 'fast-1', stopReason: 'end_turn' }
        })
        return true
      },
      abortTurn: abortSpy,
      waitStep: async () => {}
    })

    store.getState().enqueue('s1', { text: 'fast turn' })
    const { item: second } = store.getState().enqueue('s1', { text: 'second turn' })
    // Drain first item (fast completes during await)
    await controller.tryAutoDrain('s1')
    // Pause and manually cut in on now-idle session -> abortTurn must NOT be called
    store.getState().pauseSession('s1', 'manual')
    await controller.interruptAndSendItem('s1', second!.id)
    expect(abortSpy).not.toHaveBeenCalled()

    // extractThinkingPreview reverse scan parity & performance on huge thinking string
    expect(extractThinkingPreview('### Step 1\n- checking files\n\n>   Final reasoning line  \n\n')).toBe(
      'Final reasoning line'
    )
    expect(extractThinkingPreview('   \n\r\n   ')).toBe('')
    const hugeThinking = `${'line of thinking text\n'.repeat(40_000)}2. Tail conclusion`
    expect(extractThinkingPreview(hugeThinking)).toBe('Tail conclusion')
  })
})

describe('R1.F2b: RV-064 host storage namespace isolation & sideChatStore draft-clear cleanup', () => {
  it('isolates drafts, follow-up queue, prompt stash & sideChat bindings across hosts and clears sideChat on sign-out', () => {
    const storage = createMemoryStorage()

    // 1. Seed local host data (default namespace '')
    setActiveHostStorageNamespace('')
    expect(getActiveHostStorageNamespace()).toBe('')
    expect(resolveHostScopedStorageKey(DRAFT_STORAGE_KEY)).toBe(DRAFT_STORAGE_KEY)

    writePersistedDrafts({ 'local-s1': { text: 'local draft', updatedAt: 100 } }, storage)
    const queueStore = createFollowUpQueueStore({ storage })
    queueStore.getState().enqueue('local-s1', { text: 'local queued follow-up' })
    const stashStore = createPromptStashStore({ storage })
    stashStore.getState().stash('local-s1', { text: 'local stashed prompt' })
    const sideStore = createSideChatStore({ persist: true, storage })
    sideStore.getState().bindSideSession('local-s1', 'local-side-1', 2, 'read-only')

    // 2. Switch to remote host profile namespace -> reload & prune with remote session IDs
    setActiveHostStorageNamespace('remote:profile-A')
    expect(resolveHostScopedStorageKey(FOLLOW_UP_QUEUE_STORAGE_KEY)).toBe(
      `${FOLLOW_UP_QUEUE_STORAGE_KEY}::remote:profile-A`
    )
    queueStore.getState().reloadFromStorage()
    stashStore.getState().reloadFromStorage()
    sideStore.getState().reloadFromStorage()

    expect(queueStore.getState().itemsBySession).toEqual({})
    expect(stashStore.getState().itemsBySession).toEqual({})
    expect(sideStore.getState().byMainSession).toEqual({})

    // Remote host writes its own data & prunes using remote session list
    writePersistedDrafts({ 'remote-s9': { text: 'remote draft', updatedAt: 200 } }, storage)
    queueStore.getState().enqueue('remote-s9', { text: 'remote queued' })
    stashStore.getState().stash('remote-s9', { text: 'remote stash' })
    sideStore.getState().bindSideSession('remote-s9', 'remote-side-9', 1, 'read-only')
    const remoteValid = new Set(['remote-s9'])
    queueStore.getState().pruneSessions(remoteValid)
    stashStore.getState().pruneSessions(remoteValid)
    sideStore.getState().pruneMissingSessions(remoteValid)

    // 3. Switch back to local host -> local data must be 100% intact!
    setActiveHostStorageNamespace('')
    expect(readPersistedDrafts(storage)['local-s1']?.text).toBe('local draft')
    queueStore.getState().reloadFromStorage()
    stashStore.getState().reloadFromStorage()
    sideStore.getState().reloadFromStorage()
    expect(queueStore.getState().itemsBySession['local-s1']?.[0]?.text).toBe('local queued follow-up')
    expect(stashStore.getState().itemsBySession['local-s1']?.[0]?.text).toBe('local stashed prompt')
    expect(sideStore.getState().byMainSession['local-s1']?.sideSessionId).toBe('local-side-1')

    // 4. sideChatStore.reset() clears persisted localStorage key
    expect(storage.getItem(SIDE_CHAT_THREADS_STORAGE_KEY)).toContain('local-side-1')
    sideStore.getState().reset()
    expect(storage.getItem(SIDE_CHAT_THREADS_STORAGE_KEY)).toBeNull()
    expect(sideStore.getState().byMainSession).toEqual({})

    // 5. clearPersistedDrafts() clears global useSideChatStore via subscribeDraftClear
    useSideChatStore.getState().bindSideSession('m1', 'side-m1', 0, 'read-only')
    expect(useSideChatStore.getState().byMainSession.m1?.sideSessionId).toBe('side-m1')
    clearPersistedDrafts(storage)
    expect(useSideChatStore.getState().byMainSession).toEqual({})
  })
})

describe('R1.F2b: RV-067 chatStore eviction/LRU & attachmentPreviewCache byte cap/epoch', () => {
  it('evicts deleted sessions and enforces LRU cap on inactive messagesBySession while protecting busy sessions', async () => {
    const store = createChatStore({
      ...makeChatDeps({
        getSessionMessages: async (sid) => [
          { id: `msg-${sid}`, sessionId: sid, role: 'assistant', content: `body-${sid}`, createdAt: 1 }
        ]
      }),
      maxCachedMessageSessions: 2
    })

    await store.getState().loadSession('s1')
    // Mark s1 as busy (sending) so LRU must NOT evict it
    store.setState((st) => ({ sendingBySession: { ...st.sendingBySession, s1: true } }))
    await store.getState().loadSession('s2')
    await store.getState().loadSession('s3')

    // s2 (oldest inactive) is evicted along with sibling per-session maps; busy s1 and newest s3 remain
    expect(store.getState().messagesBySession.s1).toHaveLength(1)
    expect(store.getState().messagesBySession.s2).toBeUndefined()
    expect(store.getState().modelsBySession.s2).toBeUndefined()
    expect(store.getState().usageSummaryBySession.s2).toBeUndefined()
    expect(store.getState().messagesBySession.s3).toHaveLength(1)

    // evictSessions / pruneSessions clean all per-session state maps
    store.getState().pruneSessions(new Set(['s3']))
    expect(store.getState().messagesBySession.s1).toBeUndefined()
    expect(store.getState().sendingBySession.s1).toBeUndefined()
    expect(store.getState().messagesBySession.s3).toHaveLength(1)
  })

  it('enforces attachmentPreviewCache byte cap, revokes blob URLs, and blocks stale in-flight writes after clear/evict', async () => {
    setAttachmentPreviewCacheMaxBytesForTest(100)
    const origUrl = globalThis.URL
    const revoked: string[] = []
    const revokeSpy = vi.fn((u: string) => {
      revoked.push(u)
    })
    Object.defineProperty(globalThis, 'URL', {
      configurable: true,
      value: Object.assign(Object.create(origUrl ?? null), origUrl, { revokeObjectURL: revokeSpy })
    })

    try {
      primeSessionAttachmentPreview('s1', '/a.png', 'blob:http://localhost/1'.padEnd(60, 'a'))
      primeSessionAttachmentPreview('s1', '/b.png', 'data:image/png;base64,'.padEnd(60, 'b'))
      // Adding 60 + 60 > 100 bytes evicts oldest entry and revokes its blob URL
      expect(getCachedSessionAttachmentPreview('s1', '/a.png')).toBeUndefined()
      expect(getCachedSessionAttachmentPreview('s1', '/b.png')).toBeDefined()
      expect(revoked.some((u) => u.startsWith('blob:http://localhost/1'))).toBe(true)
      expect(getAttachmentPreviewCacheStats().totalBytes).toBeLessThanOrEqual(100)

      // In-flight load must NOT write back after clearSessionAttachmentPreviewCache()
      let resolveSlow!: (v: { dataUrl: string; mimeType: string; size: number } | null) => void
      const pSlow = loadSessionAttachmentPreview(
        's2',
        { absPath: '/slow.png', mimeType: 'image/png' },
        () => new Promise((r) => { resolveSlow = r })
      )
      await Promise.resolve()
      clearSessionAttachmentPreviewCache()
      resolveSlow({ dataUrl: 'data:image/png;base64,OLD', mimeType: 'image/png', size: 10 })
      expect(await pSlow).toBeNull()
      expect(getCachedSessionAttachmentPreview('s2', '/slow.png')).toBeUndefined()

      // Per-session eviction also blocks stale in-flight write-back for that session only
      let resolveEvicted!: (v: { dataUrl: string; mimeType: string; size: number } | null) => void
      const pEvict = loadSessionAttachmentPreview(
        's3',
        { absPath: '/e.png', mimeType: 'image/png' },
        () => new Promise((r) => { resolveEvicted = r })
      )
      await Promise.resolve()
      primeSessionAttachmentPreview('s4', '/keep.png', 'data:image/png;base64,KEEP')
      evictSessionAttachmentPreviews('s3')
      resolveEvicted({ dataUrl: 'data:image/png;base64,STALE', mimeType: 'image/png', size: 10 })
      expect(await pEvict).toBeNull()
      expect(getCachedSessionAttachmentPreview('s3', '/e.png')).toBeUndefined()
      expect(getCachedSessionAttachmentPreview('s4', '/keep.png')).toBe('data:image/png;base64,KEEP')
    } finally {
      Object.defineProperty(globalThis, 'URL', { configurable: true, value: origUrl })
    }
  })
})

describe('R1.F2b: Component regression guards (RV-062, RV-063, RV-064, RV-065, RV-066, RV-068, RV-069, RV-070)', () => {
  it('RV-062 & RV-069: PromptComposer & ChatPane enforce compactAndSend lock, Escape/modifier isolation, slash queue routing & effort model resolution', () => {
    const composerSrc = readPromptComposerSource()
    const chatPaneSrc = readChatPaneSource()

    // Compact-and-send guards in keyboard submit paths & executeSend
    expect(composerSrc).toContain('if (isSending || isCompacting || isCompactAndSending)')
    expect(composerSrc).toContain('if (isCompactAndSending)')
    expect(chatPaneSrc).toContain('!opts?.allowDuringCompactAndSend && compactAndSendingRef.current')
    expect(chatPaneSrc).toContain('collaborationModeOverride: capturedCollabMode')
    expect(chatPaneSrc).toContain('if (!latestSession) {\n            return false\n          }')

    // Autocomplete modifier isolation and disabled-slash enqueue fallthrough
    // (preserving existing round1-browser E2E contract that Esc keeps @ completion open while @ remains)
    expect(composerSrc).toContain('const hasNoModifiers = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey')
    expect(composerSrc).toContain('parseQueuedSlashCommand(value)')

    // Steer slash routing & resolveSelectedModelOption for <model>::<effort>
    expect(composerSrc).toContain('const dispatchSteerOrSlashQueue = useCallback')
    expect(composerSrc).toMatch(
      /resolveSelectedModelOption\(\s*item\.model \?\? (?:session\.model|sessionModel),\s*models\s*\)/
    )
  })

  it('RV-063: AgentQuestionDock preserves answers on collapse toggle, resets submitting in finally & guards IME keyCode 229', () => {
    const src = readRepoFile('src/renderer/components/AgentQuestionDock.tsx')
    expect(src).not.toContain('[messageId, controlledCollapsed]')
    expect(src).toContain('submittingRef.current = true')
    expect(src).toContain('submittingRef.current = false')
    expect(src).toContain('e.keyCode === 229')
    expect(src).toContain('pushToast({')
  })

  it('RV-064, RV-065, RV-066, RV-067, RV-070: SideChatDrawer, SwitchEngineModal, ChatPane & remoteHostStore wiring guards', () => {
    const sideDrawerSrc = readRepoFile('src/renderer/components/SideChatDrawer.tsx')
    const switchModalSrc = readRepoFile('src/renderer/components/SwitchEngineModal.tsx')
    const chatPaneSrc = readChatPaneSource()
    const remoteHostStoreSrc = readRepoFile('src/renderer/stores/remoteHostStore.ts')

    // RV-064 SideChatDrawer epoch & lock + keyed mount
    expect(sideDrawerSrc).toContain('sendingLockRef')
    expect(sideDrawerSrc).toContain('threadEpochRef')
    expect(chatPaneSrc).toContain('<SideChatDrawer\n          key={activeSession.id}')

    // RV-065 Ctrl+F tool/checkpoint expansion, hydration wait & onSettled anchor restore
    expect(chatPaneSrc).toContain('searchHighlightQuery')
    expect(chatPaneSrc).toContain("msg.role === 'checkpoint' && isSearchActive && activeSearchQuery")
    expect(chatPaneSrc).toContain('if (!isHydrated) {')
    expect(chatPaneSrc).toContain("scrollToMessageIndex(targetIdx, 'start', () => {")

    // RV-066 abortTurn try/catch & per-session locks
    expect(chatPaneSrc).toContain('中止当前回合失败')
    expect(chatPaneSrc).toContain('denyingAllApprovalsBySession')
    expect(chatPaneSrc).toContain('restartingStalledModeBySession')
    expect(chatPaneSrc).toContain('retryingLastPromptBySession')

    // RV-067 remoteHostStore clears attachment preview cache & syncs namespace
    expect(remoteHostStoreSrc).toContain('clearSessionAttachmentPreviewCache()')
    expect(remoteHostStoreSrc).toContain('onHostNamespaceChange: setActiveHostStorageNamespace')

    // RV-070 SwitchEngineModal & ChatPane export/fork concurrency guards
    expect(switchModalSrc).toContain('regeneratingRef')
    expect(switchModalSrc).toContain('submittingRef')
    expect(chatPaneSrc).toContain('exportingRef')
    expect(chatPaneSrc).toContain('forkingRef')
    expect(chatPaneSrc).toContain('const stillOnSource = activeSessionIdRef.current === sourceSessionId')
  })

  it('RV-068: ModelPickerPopover, ComposerPlusMenu & PromptComposer isolate Enter and editable focus', () => {
    const modelPickerSrc = readRepoFile('src/renderer/components/ModelPickerPopover.tsx')
    const plusMenuSrc = readRepoFile('src/renderer/components/ComposerPlusMenu.tsx')
    const composerSrc = readPromptComposerSource()

    expect(modelPickerSrc).toContain('inAuxControl || !inMainSearchOrRow')
    expect(plusMenuSrc).toContain("target.tagName === 'TEXTAREA'")
    expect(plusMenuSrc).toContain('if (e.isComposing || e.keyCode === 229) return')
    expect(composerSrc).toContain("targetEl.tagName === 'TEXTAREA'")
    expect(composerSrc).toMatch(
      /onFocus=\{\(\) => \{\s+if \((?:popovers\.)?openPopover\) (?:setOpenPopover\(null\)|popovers\.closePopovers\(\))\s+\}\}/
    )
  })
})

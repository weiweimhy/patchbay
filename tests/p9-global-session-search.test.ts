import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import {
  parseSearchQueryTokens,
  SESSION_SEARCH_MAX_CACHE_BYTES,
  SESSION_SEARCH_MAX_CACHED_SESSIONS,
  SessionSearchService
} from '@core/services/SessionSearchService'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'
import type { ChatMessage } from '@shared/types'
import {
  addRecentSearchHistory,
  buildSearchSnippetSegments,
  createGlobalSearchStore,
  GLOBAL_SEARCH_HISTORY_LIMIT,
  GLOBAL_SEARCH_HISTORY_STORAGE_KEY,
  removeRecentSearchHistoryItem,
  resolveJumpTargetMessage,
  type GlobalSearchStorageLike
} from '@renderer/utils/globalSearchStore'
import { resolveGlobalShortcut } from '@renderer/utils/layoutClamp'
import { readRendererStyles } from './helpers/readRendererStyles'

const tempDirs: string[] = []
const dbs: PatchbayDatabase[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix = 'pb-p92a-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMessage(partial: Partial<ChatMessage> & { id: string; content: string }): ChatMessage {
  return {
    id: partial.id,
    sessionId: partial.sessionId ?? 'test-session',
    role: partial.role ?? 'assistant',
    content: partial.content,
    createdAt: partial.createdAt ?? Date.now(),
    ...(partial.thinking ? { thinking: partial.thinking } : {}),
    ...(partial.toolCalls ? { toolCalls: partial.toolCalls } : {}),
    ...(partial.steps ? { steps: partial.steps } : {}),
    ...(partial.stepsExplanation ? { stepsExplanation: partial.stepsExplanation } : {}),
    ...(partial.warnings ? { warnings: partial.warnings } : {}),
    ...(partial.checkpoint ? { checkpoint: partial.checkpoint } : {})
  }
}

function createMemoryStorage(): GlobalSearchStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    }
  }
}

afterEach(async () => {
  while (cores.length > 0) {
    const core = cores.pop()!
    await core.dispose().catch(() => {})
  }
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P9.2a SessionSearchService: Multi-Term AND, Exact Phrase, Cache & Bounded LRU', () => {
  it('parses bare terms and double-quoted exact phrases cleanly with dedup', () => {
    const tokens = parseSearchQueryTokens('  alpha "exact   phrase" BETA "exact phrase"  ')
    expect(tokens).toEqual([
      { text: 'alpha', lower: 'alpha', exactPhrase: false },
      { text: 'exact phrase', lower: 'exact phrase', exactPhrase: true },
      { text: 'BETA', lower: 'beta', exactPhrase: false }
    ])
    expect(parseSearchQueryTokens('   ""  ')).toEqual([])
  })

  it('supports multi-term AND, exact phrases, project/engine/archived filters, base64 stripping & snippet highlight ranges', () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const messageStore = new SessionMessageStore(paths)

    const projA = repo.createProject({ name: 'AlphaRepo', rootPath: path.join(dataRoot, 'alpha'), vcsType: 'none' })
    const projB = repo.createProject({ name: 'BetaRepo', rootPath: path.join(dataRoot, 'beta'), vcsType: 'none' })

    const s1 = repo.createSession({ projectId: projA.id, title: 'Fix Auth Bug', engine: 'agy' })
    const s2 = repo.createSession({ projectId: projB.id, title: 'Optimize Diff', engine: 'codex' })
    const s3 = repo.createSession({ projectId: projA.id, title: 'Archived Session', engine: 'agy' })
    repo.updateSession(s3.id, { archivedAt: Date.now() - 10_000 })

    const fakeDataUri = `data:image/png;base64,${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(20)}`
    messageStore.saveMessages(s1.id, [
      makeMessage({
        id: 'm1',
        role: 'user',
        content: 'Please fix the token refresh race condition in OAuth middleware.'
      }),
      makeMessage({
        id: 'm2',
        role: 'assistant',
        content: `Resolved token refresh race condition and attached preview ${fakeDataUri}`,
        thinking: 'Checked mutex lock ordering around OAuth refresh.'
      })
    ])
    messageStore.saveMessages(s2.id, [
      makeMessage({
        id: 'm3',
        role: 'assistant',
        content: 'The race for token updates happens only when refresh runs twice.'
      }),
      makeMessage({
        id: 'm4',
        role: 'assistant',
        content: 'Done.',
        toolCalls: [
          {
            callId: 'c1',
            name: 'run_tests',
            argsPreview: 'vitest tests/oauth-refresh.test.ts',
            outputPreview: 'PASS 12/12',
            status: 'done'
          }
        ]
      })
    ])
    messageStore.saveMessages(s3.id, [
      makeMessage({
        id: 'm5',
        role: 'assistant',
        content: 'Legacy token refresh archived note.'
      })
    ])

    const service = new SessionSearchService(paths, repo)

    // 1. Exact phrase matches only contiguous phrase in s1 (m1 and m2), NOT s2 where words are separated
    const exactRes = service.search({ query: '"token refresh race"' })
    expect(exactRes.hits.map((h) => h.messageId)).toEqual(['m2', 'm1'])
    expect(exactRes.hits[0]?.projectName).toBe('AlphaRepo')
    expect(exactRes.hits[0]?.sessionTitle).toBe('Fix Auth Bug')
    expect(exactRes.hits[0]?.snippet).not.toContain('QUJDREVGR0hJ')
    expect(exactRes.hits[0]?.snippet).toContain('[image]')
    const segs = buildSearchSnippetSegments(
      exactRes.hits[0]!.snippet,
      exactRes.hits[0]!.matchRanges,
      exactRes.hits[0]!.matchStart,
      exactRes.hits[0]!.matchEnd
    )
    expect(segs.some((s) => s.highlight && s.text.toLowerCase() === 'token refresh race')).toBe(true)

    // 2. Multi-term AND matches across s1 and s2 (any word order)
    const andRes = service.search({ query: 'token race refresh' })
    expect(andRes.hits.map((h) => h.sessionId)).toContain(s1.id)
    expect(andRes.hits.map((h) => h.sessionId)).toContain(s2.id)

    // 3. Engine filter & project filter
    const codexOnly = service.search({ query: 'token race refresh', engine: 'codex' })
    expect(codexOnly.hits.every((h) => h.engine === 'codex' && h.sessionId === s2.id)).toBe(true)

    const projAOnly = service.search({ query: 'token refresh', projectId: projA.id, includeArchived: false })
    expect(projAOnly.hits.every((h) => h.projectId === projA.id && !h.archived)).toBe(true)
    expect(projAOnly.hits.some((h) => h.sessionId === s3.id)).toBe(false)

    // 4. Tool call & thinking field matching
    const toolRes = service.search({ query: 'oauth-refresh.test.ts' })
    expect(toolRes.hits).toHaveLength(1)
    expect(toolRes.hits[0]?.matchedField).toBe('toolCalls')
    expect(toolRes.hits[0]?.messageIndex).toBe(1)

    const thinkingRes = service.search({ query: 'mutex lock ordering' })
    expect(thinkingRes.hits).toHaveLength(1)
    expect(thinkingRes.hits[0]?.matchedField).toBe('thinking')
  })

  it('hits mtime+size cache on repeated scans and invalidates automatically when messages.json changes', () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const messageStore = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'CacheProj', rootPath: path.join(dataRoot, 'c'), vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, title: 'Cache Session', engine: 'agy' })
    messageStore.saveMessages(sess.id, [
      makeMessage({ id: 'm1', role: 'user', content: 'initial needle alpha' })
    ])

    const service = new SessionSearchService(paths, repo)

    const first = service.search({ query: 'alpha' })
    expect(first.hits).toHaveLength(1)
    expect(first.cacheHits).toBe(0)
    expect(service.getCacheStats().sessionCount).toBe(1)

    const second = service.search({ query: 'alpha' })
    expect(second.hits).toHaveLength(1)
    expect(second.cacheHits).toBe(1)

    // Modify file with new content and bump mtime so invalidation is deterministic across filesystems
    messageStore.saveMessages(sess.id, [
      makeMessage({ id: 'm1', role: 'user', content: 'updated needle beta omega' })
    ])
    const filePath = paths.sessionMessagesPath(sess.id)
    const future = new Date(Date.now() + 5_000)
    fs.utimesSync(filePath, future, future)

    const third = service.search({ query: 'beta' })
    expect(third.hits).toHaveLength(1)
    expect(third.cacheHits).toBe(0)
    expect(service.search({ query: 'alpha' }).hits).toHaveLength(0)
    expect(service.search({ query: 'beta' }).cacheHits).toBe(1)
  })

  it('enforces LRU session count (default 300) and byte cap (default 20MB) while streaming cold sessions without thrashing hot cache', () => {
    expect(SESSION_SEARCH_MAX_CACHED_SESSIONS).toBe(300)
    expect(SESSION_SEARCH_MAX_CACHE_BYTES).toBe(20 * 1024 * 1024)

    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const messageStore = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'LruProj', rootPath: path.join(dataRoot, 'lru'), vcsType: 'none' })
    const sessionIds: string[] = []
    for (let i = 0; i < 6; i++) {
      const sess = repo.createSession({ projectId: proj.id, title: `Session ${i}`, engine: 'codex' })
      // Make later sessions strictly newer in lastActiveAt
      db.db
        .prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?')
        .run(1_700_000_000_000 + i * 1000, sess.id)
      messageStore.saveMessages(sess.id, [
        makeMessage({
          id: `m-${i}`,
          role: 'assistant',
          content: `payload-${i} ${'x'.repeat(200)} sharedmarker`
        })
      ])
      sessionIds.push(sess.id)
    }

    // Cap cache to 3 sessions: newest 3 stay hot, older 3 stream cold without evicting hot sessions
    const boundedByCount = new SessionSearchService(paths, repo, {
      maxCachedSessions: 3,
      maxCacheBytes: 1024 * 1024
    })

    const pass1 = boundedByCount.search({ query: 'sharedmarker', limit: 20 })
    expect(pass1.hits).toHaveLength(6)
    expect(pass1.streamedColdSessions).toBe(3)
    expect(boundedByCount.getCacheStats().sessionCount).toBe(3)

    // Second pass must still get 3 cache hits (no thrashing!) and 3 cold streams
    const pass2 = boundedByCount.search({ query: 'sharedmarker', limit: 20 })
    expect(pass2.hits).toHaveLength(6)
    expect(pass2.cacheHits).toBe(3)
    expect(pass2.streamedColdSessions).toBe(3)
    expect(boundedByCount.getCacheStats().sessionCount).toBe(3)

    // Byte cap enforcement: cap bytes so at most 1-2 sessions fit in memory
    const boundedByBytes = new SessionSearchService(paths, repo, {
      maxCachedSessions: 300,
      maxCacheBytes: 1500
    })
    const byteRes = boundedByBytes.search({ query: 'sharedmarker', limit: 20 })
    expect(byteRes.hits).toHaveLength(6)
    expect(boundedByBytes.getCacheStats().totalBytes).toBeLessThanOrEqual(1500)
    expect(byteRes.streamedColdSessions).toBeGreaterThan(0)
  })

  it('excludes __patchbay_side_chat__ sessions by default and silently skips corrupt messages.json files', () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const messageStore = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'GuardProj', rootPath: path.join(dataRoot, 'g'), vcsType: 'none' })
    const normal = repo.createSession({ projectId: proj.id, title: 'Main Session', engine: 'agy' })
    const side = repo.createSession({ projectId: proj.id, title: 'Side Chat Ephemeral', engine: 'agy' })
    repo.updateSession(side.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })
    const corrupt = repo.createSession({ projectId: proj.id, title: 'Corrupt Session', engine: 'codex' })

    messageStore.saveMessages(normal.id, [
      makeMessage({ id: 'ok-1', role: 'user', content: 'quantum-keyword in main session' })
    ])
    messageStore.saveMessages(side.id, [
      makeMessage({ id: 'side-1', role: 'assistant', content: 'quantum-keyword in hidden side chat' })
    ])
    // Write truncated invalid JSON to corrupt session
    paths.ensureSessionDirs(corrupt.id)
    fs.writeFileSync(paths.sessionMessagesPath(corrupt.id), '{not-valid-json[', 'utf8')

    const service = new SessionSearchService(paths, repo)

    const defaultRes = service.search({ query: 'quantum-keyword' })
    expect(defaultRes.hits).toHaveLength(1)
    expect(defaultRes.hits[0]?.sessionId).toBe(normal.id)
    expect(defaultRes.skippedCorruptSessions).toBe(1)

    const withSideRes = service.search({ query: 'quantum-keyword', includeSideChats: true })
    expect(withSideRes.hits).toHaveLength(2)
    expect(withSideRes.hits.map((h) => h.sessionId)).toContain(side.id)
    expect(withSideRes.skippedCorruptSessions).toBe(1)
  })
})

describe('P9.2a PatchbayCore & RemotePolicyGuard Integration', () => {
  it('exposes searchSessionMessages on PatchbayCore, invalidates on deleteSession, and enforces RemotePolicyGuard length/limit/rate limits', async () => {
    const dataRoot = makeTempDir()
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    cores.push(core)

    const repoDir = path.join(dataRoot, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    const proj = core.createProject({ name: 'CoreSearchProj', rootPath: repoDir })
    const sess = core.createSession({ projectId: proj.id, title: 'Core Session', engine: 'codex' })
    core.messageStore.saveMessages(sess.id, [
      makeMessage({ id: 'core-m1', role: 'user', content: 'diagnostic-needle-92a' })
    ])

    const res1 = core.searchSessionMessages({ query: 'diagnostic-needle-92a' })
    expect(res1.hits).toHaveLength(1)
    expect(core.sessionSearch.getCacheStats().sessionCount).toBe(1)

    await core.deleteSession(sess.id)
    expect(core.sessionSearch.getCacheStats().sessionCount).toBe(0)
    expect(core.searchSessionMessages({ query: 'diagnostic-needle-92a' }).hits).toHaveLength(0)

    // RemotePolicyGuard L0 allow, query length guard, limit clamping & sliding-window rate limit
    let nowMs = 1_000_000
    const guard = new RemotePolicyGuard(core.paths, {
      searchRateLimitMax: 2,
      searchRateLimitWindowMs: 5_000,
      now: () => nowMs
    })
    const cfg = DEFAULT_SETTINGS.remoteGateway!

    const ok1 = guard.evaluateRpc(
      'searchSessionMessages',
      [{ query: '  hello world  ', limit: 999, includeSideChats: false }],
      cfg,
      'mobile-pwa'
    )
    expect(ok1.allowed).toBe(true)
    expect(ok1.level).toBe('L0')
    expect(ok1.args).toEqual([{ query: 'hello world', limit: 50, includeSideChats: false }])

    // Reject oversized query (>500 chars) and malformed limit without burning rate window
    expect(
      guard.evaluateRpc('searchSessionMessages', [{ query: 'a'.repeat(501) }], cfg, 'mobile-pwa')
        .allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc('searchSessionMessages', [{ query: 'ok', limit: -1 }], cfg, 'mobile-pwa')
        .allowed
    ).toBe(false)

    // 2nd valid call succeeds; 3rd within same 5s window is rate-limited
    expect(
      guard.evaluateRpc('searchSessionMessages', [{ query: 'second' }], cfg, 'mobile-pwa').allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc('searchSessionMessages', [{ query: 'third' }], cfg, 'mobile-pwa').allowed
    ).toBe(false)

    // Advance past window -> allowed again
    nowMs += 5_001
    expect(
      guard.evaluateRpc('searchSessionMessages', [{ query: 'fourth' }], cfg, 'mobile-pwa').allowed
    ).toBe(true)
  })
})

describe('P9.2a Recent 10 History Store, Jump Resolution, Ctrl+Shift+F Shortcut & Wiring', () => {
  it('deduplicates, caps recent search history at 10 items, persists across instances, and resolves jump targets accurately', () => {
    expect(GLOBAL_SEARCH_HISTORY_LIMIT).toBe(10)

    let list: string[] = []
    for (let i = 1; i <= 12; i++) {
      list = addRecentSearchHistory(list, `query-${i}`)
    }
    expect(list).toHaveLength(10)
    expect(list[0]).toBe('query-12')
    expect(list[9]).toBe('query-3')

    // Case-insensitive dedup moves existing term to top
    list = addRecentSearchHistory(list, '  QUERY-5  ')
    expect(list).toHaveLength(10)
    expect(list[0]).toBe('QUERY-5')
    expect(list.filter((q) => q.toLowerCase() === 'query-5')).toHaveLength(1)

    list = removeRecentSearchHistoryItem(list, 'query-5')
    expect(list).toHaveLength(9)
    expect(list.some((q) => q.toLowerCase() === 'query-5')).toBe(false)

    // Store persistence + pendingJump lifecycle
    const storage = createMemoryStorage()
    const store1 = createGlobalSearchStore(storage)
    store1.getState().recordHistory('"exact phrase"')
    store1.getState().recordHistory('second query')
    expect(storage.data.get(GLOBAL_SEARCH_HISTORY_STORAGE_KEY)).toBeTruthy()

    const store2 = createGlobalSearchStore(storage)
    expect(store2.getState().recentQueries).toEqual(['second query', '"exact phrase"'])

    const nonce = store2.getState().requestJump({
      sessionId: 'sess-1',
      messageIndex: 4,
      messageId: 'msg-4',
      matchedField: 'thinking'
    })
    expect(store2.getState().pendingJump?.sessionId).toBe('sess-1')
    expect(store2.getState().pendingJump?.messageIndex).toBe(4)
    store2.getState().consumeJump(nonce + 99) // mismatching nonce must not consume
    expect(store2.getState().pendingJump?.nonce).toBe(nonce)
    store2.getState().consumeJump(nonce)
    expect(store2.getState().pendingJump).toBeNull()

    // Jump target resolution prefers exact messageId even if index shifted, falls back to valid index
    const msgs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(resolveJumpTargetMessage(msgs, { messageId: 'c', messageIndex: 0 })).toEqual({
      messageIndex: 2,
      messageId: 'c'
    })
    expect(resolveJumpTargetMessage(msgs, { messageId: 'missing', messageIndex: 1 })).toEqual({
      messageIndex: 1,
      messageId: 'b'
    })
    expect(resolveJumpTargetMessage(msgs, { messageId: 'missing', messageIndex: 99 })).toBeNull()
  })

  it('resolves Ctrl+Shift+F / Cmd+Shift+F to open-global-search with modal, IME, repeat & terminal protection', () => {
    const base = {
      key: 'F',
      code: 'KeyF',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS
    }
    expect(resolveGlobalShortcut(base)).toBe('open-global-search')
    expect(resolveGlobalShortcut({ ...base, ctrlKey: false, metaKey: true })).toBe('open-global-search')
    expect(resolveGlobalShortcut({ ...base, shortcuts: undefined })).toBe('open-global-search')

    // Blocked in modals, IME, key repeat, and inside xterm terminal
    expect(resolveGlobalShortcut({ ...base, modalBlocked: true })).toBeNull()
    expect(resolveGlobalShortcut({ ...base, isComposing: true })).toBeNull()
    expect(resolveGlobalShortcut({ ...base, repeat: true })).toBeNull()
    expect(resolveGlobalShortcut({ ...base, inTerminal: true })).toBeNull()
  })

  it('verifies end-to-end static wiring across IPC, transports, TitleBar, App, ModalShell and ChatPane', () => {
    const root = path.resolve(__dirname, '..')
    const ipcSrc = fs.readFileSync(path.join(root, 'src/main/ipc/registerIpc.ts'), 'utf8')
    const electronTx = fs.readFileSync(path.join(root, 'src/renderer/transport/ElectronIpcTransport.ts'), 'utf8')
    const wsTx = fs.readFileSync(path.join(root, 'src/renderer/transport/WebSocketTransport.ts'), 'utf8')
    const appSrc = fs.readFileSync(path.join(root, 'src/renderer/App.tsx'), 'utf8')
    const titleBarSrc = fs.readFileSync(path.join(root, 'src/renderer/components/TitleBar.tsx'), 'utf8')
    const modalSrc = fs.readFileSync(path.join(root, 'src/renderer/components/GlobalSessionSearchModal.tsx'), 'utf8')
    const chatPaneSrc = fs.readFileSync(path.join(root, 'src/renderer/components/ChatPane.tsx'), 'utf8')

    expect(ipcSrc).toContain("'searchSessionMessages'")
    expect(electronTx).toContain('searchSessionMessages =')
    expect(wsTx).toContain('searchSessionMessages =')
    expect(appSrc).toContain('<GlobalSessionSearchModal />')
    expect(appSrc).toContain("action === 'open-global-search'")
    expect(titleBarSrc).toContain('titlebar-global-search-btn')
    expect(modalSrc).toContain('<ModalShell')
    expect(modalSrc).toContain('transport.searchSessionMessages')
    expect(chatPaneSrc).toContain('resolveJumpTargetMessage')
    expect(chatPaneSrc).toContain('pendingGlobalSearchJump')
  })

  it('guards against double focus borders, blocked Esc close, and jump-to-turn snapping to bottom', () => {
    const root = path.resolve(__dirname, '..')
    const stylesSrc = readRendererStyles()
    const modalSrc = fs.readFileSync(
      path.join(root, 'src/renderer/components/GlobalSessionSearchModal.tsx'),
      'utf8'
    )
    const chatPaneSrc = fs.readFileSync(
      path.join(root, 'src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    const virtualListSrc = fs.readFileSync(
      path.join(root, 'src/renderer/hooks/useVirtualList.ts'),
      'utf8'
    )
    const homeStageSrc = fs.readFileSync(
      path.join(root, 'src/renderer/components/HomeStage.tsx'),
      'utf8'
    )
    const leftSidebarSrc = fs.readFileSync(
      path.join(root, 'src/renderer/components/LeftSidebar.tsx'),
      'utf8'
    )

    // 1. No double focus ring on global search input or select
    expect(stylesSrc).toMatch(/\.global-search-input:focus,\s*\.global-search-input:focus-visible\s*\{[^}]*box-shadow:\s*none !important/)
    expect(stylesSrc).toMatch(/\.global-search-select:focus,\s*\.global-search-select:focus-visible\s*\{[^}]*box-shadow:\s*none !important/)

    // 2. Capture-phase IME-safe Escape closing in GlobalSessionSearchModal & background popover modal guards
    expect(modalSrc).toContain("window.addEventListener('keydown', onEscapeKeyDown, true)")
    expect(modalSrc).toContain('useDialogStore.getState().active')
    expect(homeStageSrc).toContain("document.querySelector('[aria-modal=\"true\"], .modal-backdrop')")
    expect(leftSidebarSrc).toContain("document.querySelector('[aria-modal=\"true\"], .modal-backdrop')")

    // 3. Jump-to-turn lock, hydration guard, and multi-pass virtual list calibration
    expect(chatPaneSrc).toContain('jumpBottomLockUntilRef')
    expect(chatPaneSrc).toContain('sessionHydratedForId')
    expect(chatPaneSrc).toContain('twoStageBottomActiveRef.current && curTop < prevTop - 24')
    expect(chatPaneSrc).toContain('containerMountKey: Boolean(activeSessionId)')
    expect(virtualListSrc).toContain('settledMountedFrames')
    expect(virtualListSrc).toContain('pendingSettledRef')
  })
})

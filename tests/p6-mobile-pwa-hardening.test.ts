import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { VcsCommit, VcsFileDiff } from '@shared/types'

interface MemoryStorage {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
  removeItem(k: string): void
  dump(): Record<string, string>
}

function createMemoryStorage(): MemoryStorage {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
    dump: () => Object.fromEntries(map.entries())
  }
}

const composer = await vi.importActual<{
  DRAFT_STORAGE_KEY: string
  clearPersistedDrafts(storage?: MemoryStorage | null): number
  getDraftStorageEpoch(): number
  readPersistedDrafts(storage?: MemoryStorage | null): Record<string, { text: string; updatedAt: number }>
  shouldFlushPersistedDrafts(instanceEpoch: number, currentEpoch: number, dirty: boolean): boolean
  subscribeDraftClear(listener: () => void): () => void
  upsertPersistedDraft(
    current: Record<string, { text: string; updatedAt: number }>,
    sessionId: string,
    text: string,
    now?: number
  ): Record<string, { text: string; updatedAt: number }>
  writePersistedDrafts(
    map: Record<string, { text: string; updatedAt: number }>,
    storage?: MemoryStorage | null
  ): void
}>('@renderer/utils/composerHelpers')

const creds = await vi.importActual<{
  PAIRING_EXCHANGE_TIMEOUT_MS: number
  exchangePairingCode(input: {
    baseUrl: string
    code: string
    deviceName: string
    deviceKind?: 'mobile-pwa'
    fetchImpl?: typeof fetch
    timeoutMs?: number
  }): Promise<unknown>
  formatPairingCodeInput(raw: string): string
}>('@renderer/mobile/mobileCredentials')

const viewport = await vi.importActual<{
  detectInitialMobileLock(input: {
    hasLocalIpc: boolean
    viewportWidth: number
    search?: string | null
    isStandalonePwa: boolean
    isCoarsePointer: boolean
  }): boolean
  shouldUseMobileView(input: {
    hasLocalIpc: boolean
    viewportWidth: number
    search?: string | null
    manualOverride?: 'mobile' | 'desktop' | null
    stickyMobileLock?: boolean
  }): boolean
}>('@renderer/mobile/mobileViewport')

const weak = await vi.importActual<{
  COMMIT_LOG_PAGE_SIZE: number
  COMMIT_PATCH_EXPAND_STEP_CHARS: number
  DATA_SAVER_COMMIT_PATCH_MAX_CHARS: number
  LARGE_COMMIT_PATCH_MAX_CHARS: number
  createInitialCommitLogState(): { items: VcsCommit[]; offset: number; hasMore: boolean }
  reduceCommitLogPage(
    prev: { items: VcsCommit[]; offset: number; hasMore: boolean },
    incoming: VcsCommit[],
    reset: boolean,
    pageSize?: number
  ): { items: VcsCommit[]; offset: number; hasMore: boolean }
  evaluateCommitDiffDegradation(
    diffs: VcsFileDiff[],
    opts?: {
      dataSaverMode?: boolean
      maxPreviewChars?: number
      expandedCharsByPath?: Readonly<Record<string, number>>
    }
  ): Array<{
    relPath: string
    previewText: string
    truncated: boolean
    totalChars: number
    remainingChars: number
    notice: string | null
  }>
}>('@renderer/mobile/weakNetworkHelpers')

describe('P6.9 Mobile PWA & RemotePairingGate hardening', () => {
  it('clears persisted drafts completely and blocks stale unmount/timer re-writes via epoch guard', () => {
    const storage = createMemoryStorage()
    const instanceEpoch = composer.getDraftStorageEpoch()
    const map = composer.upsertPersistedDraft({}, 'sess-1', 'secret business prompt', 1000)
    composer.writePersistedDrafts(map, storage)
    expect(storage.getItem(composer.DRAFT_STORAGE_KEY)).toContain('secret business prompt')
    expect(composer.shouldFlushPersistedDrafts(instanceEpoch, composer.getDraftStorageEpoch(), true)).toBe(true)

    const notified = vi.fn()
    const unsub = composer.subscribeDraftClear(notified)
    try {
      const nextEpoch = composer.clearPersistedDrafts(storage)
      expect(nextEpoch).toBeGreaterThan(instanceEpoch)
      expect(notified).toHaveBeenCalledTimes(1)
      expect(storage.getItem(composer.DRAFT_STORAGE_KEY)).toBeNull()
      expect(composer.readPersistedDrafts(storage)).toEqual({})

      // Unmounting old composer captured `instanceEpoch` and must NOT flush stale drafts back
      expect(composer.shouldFlushPersistedDrafts(instanceEpoch, nextEpoch, true)).toBe(false)
      // A newly mounted/re-paired composer captures `nextEpoch` and can persist normally again
      expect(composer.shouldFlushPersistedDrafts(nextEpoch, nextEpoch, true)).toBe(true)
      expect(composer.shouldFlushPersistedDrafts(nextEpoch, nextEpoch, false)).toBe(false)
    } finally {
      unsub()
    }
  })

  it('aborts exchangePairingCode after timeout with localized diagnostic and handles spaced pastes cleanly', async () => {
    expect(creds.PAIRING_EXCHANGE_TIMEOUT_MS).toBe(12_000)
    // Removing maxLength={9} allows spaced/hyphenated 8-char pastes to normalize intact
    expect(creds.formatPairingCodeInput('  ab cd - 23 45  ')).toBe('ABCD-2345')

    let receivedSignal: AbortSignal | undefined
    const hangingFetch = vi.fn<typeof fetch>((_url, init) => {
      receivedSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted')
          err.name = 'AbortError'
          reject(err)
        })
      })
    })

    await expect(
      creds.exchangePairingCode({
        baseUrl: 'https://host.tailnet.ts.net',
        code: '  ab cd - 23 45  ',
        deviceName: 'iPhone Safari',
        fetchImpl: hangingFetch,
        timeoutMs: 30
      })
    ).rejects.toThrow(/配对请求超时/)

    expect(receivedSignal).toBeDefined()
    expect(receivedSignal?.aborted).toBe(true)
  })

  it('locks standalone PWA and initial touch narrow-screen sessions in mobile layout across landscape rotation', () => {
    // Touch phone starts in portrait (390px) -> locked to mobile
    const phoneLock = viewport.detectInitialMobileLock({
      hasLocalIpc: false,
      viewportWidth: 390,
      search: '',
      isStandalonePwa: false,
      isCoarsePointer: true
    })
    expect(phoneLock).toBe(true)

    // Rotating phone to landscape (844px >= 768px) stays in mobile layout
    expect(
      viewport.shouldUseMobileView({
        hasLocalIpc: false,
        viewportWidth: 844,
        search: '',
        stickyMobileLock: phoneLock
      })
    ).toBe(true)

    // Explicitly tapping「桌面版」(`manualOverride: 'desktop'`) switches to desktop
    expect(
      viewport.shouldUseMobileView({
        hasLocalIpc: false,
        viewportWidth: 844,
        search: '',
        manualOverride: 'desktop',
        stickyMobileLock: phoneLock
      })
    ).toBe(false)

    // Standalone PWA locks mobile even if opened directly in landscape
    expect(
      viewport.detectInitialMobileLock({
        hasLocalIpc: false,
        viewportWidth: 844,
        search: '',
        isStandalonePwa: true,
        isCoarsePointer: true
      })
    ).toBe(true)

    // Non-touch desktop browser stays dynamic (no sticky lock)
    expect(
      viewport.detectInitialMobileLock({
        hasLocalIpc: false,
        viewportWidth: 640,
        search: '',
        isStandalonePwa: false,
        isCoarsePointer: false
      })
    ).toBe(false)

    // Local Electron never locks mobile
    expect(
      viewport.detectInitialMobileLock({
        hasLocalIpc: true,
        viewportWidth: 390,
        search: '',
        isStandalonePwa: true,
        isCoarsePointer: true
      })
    ).toBe(false)
  })

  it('reduces Commit Log pages atomically and re-evaluates cached commit diffs dynamically for dataSaver and expand-more', () => {
    const mkCommits = (start: number, count: number): VcsCommit[] =>
      Array.from({ length: count }, (_, i) => ({
        rev: `r${start + i}`,
        shortRev: `r${start + i}`,
        date: '2026-12-07',
        author: 'dev',
        message: `commit ${start + i}`
      }))

    const init = weak.createInitialCommitLogState()
    expect(init).toEqual({ items: [], offset: 0, hasMore: true })

    const page1 = weak.reduceCommitLogPage(init, mkCommits(1, 20), true, 20)
    expect(page1.items).toHaveLength(20)
    expect(page1.offset).toBe(20)
    expect(page1.hasMore).toBe(true)

    // Overlapping rev r20 deduplicated while offset advances by raw count
    const page2 = weak.reduceCommitLogPage(page1, mkCommits(20, 5), false, 20)
    expect(page2.items).toHaveLength(24)
    expect(page2.offset).toBe(25)
    expect(page2.hasMore).toBe(false)

    // Reset replaces previous list cleanly without mutating page2
    const reset = weak.reduceCommitLogPage(page2, mkCommits(100, 3), true, 20)
    expect(reset.items.map((c) => c.rev)).toEqual(['r100', 'r101', 'r102'])
    expect(reset.offset).toBe(3)
    expect(reset.hasMore).toBe(false)
    expect(page2.items).toHaveLength(24)

    // Dynamic dataSaverMode & per-file expand-more from raw cached diffs
    const patchText = '+' + 'a'.repeat(18_000)
    const rawDiffs: VcsFileDiff[] = [
      {
        relPath: 'src/big.ts',
        status: 'modified',
        oldContent: '',
        newContent: '',
        patchText
      }
    ]

    const inSaver = weak.evaluateCommitDiffDegradation(rawDiffs, { dataSaverMode: true })[0]
    expect(inSaver.previewText.length).toBe(weak.DATA_SAVER_COMMIT_PATCH_MAX_CHARS)
    expect(inSaver.remainingChars).toBe(patchText.length - weak.DATA_SAVER_COMMIT_PATCH_MAX_CHARS)
    expect(inSaver.truncated).toBe(true)

    // Disabling dataSaver immediately reveals full 18k chars (< 24k default) from same raw cache
    const normal = weak.evaluateCommitDiffDegradation(rawDiffs, { dataSaverMode: false })[0]
    expect(normal.previewText.length).toBe(patchText.length)
    expect(normal.remainingChars).toBe(0)
    expect(normal.truncated).toBe(false)

    // Expanding in dataSaver mode increases only that file's cap
    const expanded = weak.evaluateCommitDiffDegradation(rawDiffs, {
      dataSaverMode: true,
      expandedCharsByPath: {
        'src/big.ts': weak.DATA_SAVER_COMMIT_PATCH_MAX_CHARS + weak.COMMIT_PATCH_EXPAND_STEP_CHARS
      }
    })[0]
    expect(expanded.previewText.length).toBe(patchText.length)
    expect(expanded.remainingChars).toBe(0)
    expect(expanded.truncated).toBe(false)
  })

  it('enforces P6.9 CSS specificity, scrollable gate, touch-action, and mobile component hardening guards', () => {
    const root = path.resolve(__dirname, '../src/renderer')
    const mobileCss = fs.readFileSync(path.join(root, 'mobile/mobile.css'), 'utf8')
    const gateSrc = fs.readFileSync(path.join(root, 'mobile/RemotePairingGate.tsx'), 'utf8')
    const shellSrc = fs.readFileSync(path.join(root, 'mobile/MobilePwaShell.tsx'), 'utf8')
    const chatSrc = fs.readFileSync(path.join(root, 'mobile/MobileChatTab.tsx'), 'utf8')
    const changesSrc = fs.readFileSync(path.join(root, 'mobile/MobileChangesTab.tsx'), 'utf8')
    const boardSrc = fs.readFileSync(path.join(root, 'mobile/MobileBoardTab.tsx'), 'utf8')
    const appSrc = fs.readFileSync(path.join(root, 'App.tsx'), 'utf8')

    // .mobile-gate full-scroll & safe centering + touch polish + specificity guards
    expect(mobileCss).toMatch(/\.mobile-gate\s*\{[\s\S]*height:\s*100dvh;[\s\S]*max-height:\s*100%;[\s\S]*align-items:\s*stretch;[\s\S]*overflow-y:\s*auto;/)
    expect(mobileCss).toMatch(/\.mobile-gate-card\s*\{[\s\S]*margin:\s*auto;/)
    expect(mobileCss).toContain('button.mobile-approval-armed:hover:not(:disabled)')
    expect(mobileCss).toContain('button.mobile-global-approval-strip:hover:not(:disabled)')
    expect(mobileCss).toContain('button.mobile-tab-btn.active:hover:not(:disabled)')
    expect(mobileCss).toContain('button.mobile-chip.active:hover:not(:disabled)')
    expect(mobileCss).toContain('button.mobile-file-row.active:hover:not(:disabled)')
    expect(mobileCss).toContain('button.mobile-commit-card.active:hover:not(:disabled)')
    expect(mobileCss).toContain('@media (hover: none)')
    expect(mobileCss).toContain('touch-action: manipulation;')
    expect(mobileCss).toContain('overscroll-behavior-y: contain;')
    expect(mobileCss).toContain('max-height: min(36dvh, 260px);')
    expect(mobileCss).toContain('overflow-wrap: anywhere;')
    expect(mobileCss).toContain('.mobile-msg-card.streaming')
    expect(mobileCss).toContain('.mobile-msg-card.system')
    expect(mobileCss).toContain('.mobile-tab-pane[hidden]')

    // RemotePairingGate: zero-residue clearPersistedDrafts, no maxLength={9}, probe seq, type="text" edit URL
    expect(gateSrc).toContain('clearPersistedDrafts()')
    expect(gateSrc).toContain('healthProbeSeqRef')
    expect(gateSrc).not.toContain('maxLength={9}')
    expect(gateSrc).not.toContain('type="url"')

    // App & MobilePwaShell: sticky landscape mobile lock, keep-alive tab panes, ActionSheet host/device info
    expect(appSrc).toContain('detectInitialMobileLock')
    expect(appSrc).toContain('stickyMobileLock')
    expect(shellSrc).toContain('visitedTabs')
    expect(shellSrc).toContain('mobile-tab-pane')
    expect(shellSrc).toContain('mobile-sheet-meta')

    // MobileChatTab: sent attachments, targetSessionId isolation, blur guard, abort catch, dock collapse, prepend anchor, clipboard fallback, IME guard
    expect(chatSrc).toContain('msg.attachments')
    expect(chatSrc).toContain('targetSessionId')
    expect(chatSrc).toContain('preventComposerBlur')
    expect(chatSrc).toContain('approvalDockCollapsed')
    expect(chatSrc).toContain('pendingPrependAnchorRef')
    expect(chatSrc).toContain('copyToClipboard')
    expect(chatSrc).toContain('去改动页查看')
    expect(chatSrc).toContain('isComposing')

    // MobileChangesTab: full-retry ref, atomic commitLogState, raw diff cache, wrap toggle in log header, expand-more
    expect(changesSrc).toContain('lastDiffRequestFullRef')
    expect(changesSrc).toContain('reduceCommitLogPage')
    expect(changesSrc).toContain('commitRawDiffsByRev')
    expect(changesSrc).toContain('展开更多')

    // MobileBoardTab: workspaceStore loading/error, 60s relative time, tags pills
    expect(boardSrc).toContain('workspaceError')
    expect(boardSrc).toContain('workspaceLoading')
    expect(boardSrc).toContain('relativeNow')
    expect(boardSrc).toContain('mobile-tag-pill')
  })
})

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FileDiffView, Session } from '@shared/types'

type StorageOps = {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
  removeItem(k: string): void
}

const creds = await vi.importActual<{
  MOBILE_RECENT_HOSTS_STORAGE_KEY: string
  MAX_RECENT_MOBILE_HOSTS: number
  completeGatewayBaseUrl(raw: string): string
  formatPairingCodeInput(raw: string): string
  getMobilePairingCodeState(raw: string): {
    normalized: string
    formatted: string
    charCount: number
    isValid: boolean
    hasInvalidChars: boolean
    ambiguousChars: string[]
    otherInvalidChars: string[]
    status: string
    message: string
  }
  detectMixedContentWarning(targetBaseUrl: string, pageProtocol?: string): string | null
  loadRecentMobileHosts(storage?: StorageOps | null): Array<{
    alias: string
    baseUrl: string
    deviceName: string
    lastUsedAt: number
  }>
  saveRecentMobileHost(
    entry: { baseUrl: string; deviceName: string; alias?: string; lastUsedAt?: number },
    storage?: StorageOps | null
  ): Array<{
    alias: string
    baseUrl: string
    deviceName: string
    lastUsedAt: number
  }>
  removeRecentMobileHost(
    baseUrl: string,
    storage?: StorageOps | null
  ): Array<{
    alias: string
    baseUrl: string
    deviceName: string
    lastUsedAt: number
  }>
  probeGatewayHealth(
    rawBaseUrl: string,
    fetchImpl?: typeof fetch,
    timeoutMs?: number
  ): Promise<{
    ok: boolean
    baseUrl: string
    latencyMs: number
    version?: string
    protocolVersion?: number
    error?: string
  }>
}>('@renderer/mobile/mobileCredentials')

const weak = await vi.importActual<{
  MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES: number
  MOBILE_CHAT_LOAD_MORE_STEP: number
  evaluateDiffDegradation(
    view: FileDiffView,
    opts?: {
      expanded?: boolean
      dataSaverMode?: boolean
      hunkPage?: number
      hunksPerPage?: number
      maxLinesPerHunk?: number
      expandedHunkIds?: ReadonlySet<string> | readonly string[]
    }
  ): {
    visibleHunks: Array<{
      id: string
      lines: Array<{ kind: string; text: string; oldLine?: number; newLine?: number }>
      truncatedLines: number
    }>
  }
  getBoardSessions(
    sessions: Session[],
    approvalsBySession?: Record<string, readonly unknown[]>
  ): Session[]
  sliceVisibleChatMessages<T>(
    messages: readonly T[],
    visibleCount?: number
  ): { visible: T[]; hiddenCount: number; hasEarlier: boolean }
  requiresTwoStepMobileApproval(kind: string): boolean
  extractApprovalHighlightPreview(
    kind: string,
    summary: string,
    rawPayload: unknown
  ): { label: string; value: string } | null
  classifyCommitPatchLine(line: string): 'hunk' | 'add' | 'remove' | 'meta' | 'context'
  computeRetryCountdownSeconds(nextRetryAt: number | null | undefined, now?: number): number | null
}>('@renderer/mobile/weakNetworkHelpers')

function createMemoryStorage(): StorageOps & { dump(): Record<string, string> } {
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

describe('P5.9 Mobile PWA & RemotePairingGate polish helpers and guards', () => {
  it('persists sanitized recent mobile hosts with zero token leakage, deduplication, and cap', () => {
    const storage = createMemoryStorage()
    creds.saveRecentMobileHost(
      { baseUrl: 'my-pc.tailnet.ts.net///?token=pb_dev_secret', deviceName: 'iPhone', lastUsedAt: 100 },
      storage
    )
    creds.saveRecentMobileHost(
      { baseUrl: 'http://127.0.0.1:41930/', deviceName: 'Local', lastUsedAt: 200 },
      storage
    )
    // Re-saving same host updates timestamp without duplicating
    creds.saveRecentMobileHost(
      { baseUrl: 'https://my-pc.tailnet.ts.net', deviceName: 'iPhone 16', lastUsedAt: 300 },
      storage
    )

    const rawSaved = storage.getItem(creds.MOBILE_RECENT_HOSTS_STORAGE_KEY) ?? ''
    expect(rawSaved).not.toContain('pb_dev_')
    expect(rawSaved).not.toContain('token')

    const loaded = creds.loadRecentMobileHosts(storage)
    expect(loaded).toHaveLength(2)
    expect(loaded[0]).toMatchObject({
      baseUrl: 'https://my-pc.tailnet.ts.net',
      deviceName: 'iPhone 16',
      lastUsedAt: 300
    })
    expect(loaded[1]).toMatchObject({
      baseUrl: 'http://127.0.0.1:41930',
      deviceName: 'Local',
      lastUsedAt: 200
    })

    // Injecting extra secret fields in storage must be stripped on load
    storage.setItem(
      creds.MOBILE_RECENT_HOSTS_STORAGE_KEY,
      JSON.stringify([
        {
          alias: 'Work',
          baseUrl: 'https://work.example.com',
          deviceName: 'Phone',
          lastUsedAt: 500,
          token: 'pb_dev_leaked'
        }
      ])
    )
    const sanitized = creds.loadRecentMobileHosts(storage)
    expect(sanitized).toHaveLength(1)
    expect(sanitized[0]).not.toHaveProperty('token')

    const afterRemove = creds.removeRecentMobileHost('https://work.example.com', storage)
    expect(afterRemove).toEqual([])
  })

  it('smartly completes gateway URL protocol for remote and loopback hosts', () => {
    expect(creds.completeGatewayBaseUrl('my-pc.tailnet.ts.net')).toBe('https://my-pc.tailnet.ts.net')
    expect(creds.completeGatewayBaseUrl('my-pc.tailnet.ts.net:8443/gw')).toBe(
      'https://my-pc.tailnet.ts.net:8443/gw'
    )
    expect(creds.completeGatewayBaseUrl('127.0.0.1:41930')).toBe('http://127.0.0.1:41930')
    expect(creds.completeGatewayBaseUrl('localhost:41930')).toBe('http://localhost:41930')
    expect(creds.completeGatewayBaseUrl('[::1]:41930')).toBe('http://[::1]:41930')
    expect(creds.completeGatewayBaseUrl('https://existing.test')).toBe('https://existing.test')
    expect(creds.completeGatewayBaseUrl('http://127.0.0.1:41930')).toBe('http://127.0.0.1:41930')
    expect(creds.completeGatewayBaseUrl('   ')).toBe('')
  })

  it('formats 8-char Crockford Base32 pairing codes and flags ambiguous 0/1/I/L/O characters', () => {
    expect(creds.formatPairingCodeInput('abcd2345')).toBe('ABCD-2345')
    expect(creds.formatPairingCodeInput('ab-cd 234599')).toBe('ABCD-2345')
    expect(creds.formatPairingCodeInput('abc')).toBe('ABC')

    const valid = creds.getMobilePairingCodeState('abcd-2345')
    expect(valid).toMatchObject({
      normalized: 'ABCD2345',
      formatted: 'ABCD-2345',
      charCount: 8,
      isValid: true,
      hasInvalidChars: false,
      ambiguousChars: [],
      status: 'valid'
    })

    const ambiguous = creds.getMobilePairingCodeState('ab01ilo2')
    expect(ambiguous).toMatchObject({
      isValid: false,
      hasInvalidChars: true,
      status: 'invalid-chars'
    })
    expect(ambiguous.ambiguousChars).toEqual(['0', '1', 'I', 'L', 'O'])
    expect(ambiguous.message).toContain('0/1/I/L/O')
  })

  it('detects Mixed Content risks when an HTTPS page targets an HTTP gateway', () => {
    expect(creds.detectMixedContentWarning('http://127.0.0.1:41930', 'https:')).toMatch(
      /Mixed Content/i
    )
    expect(creds.detectMixedContentWarning('localhost:41930', 'https:')).toMatch(/Mixed Content/i)
    expect(creds.detectMixedContentWarning('https://host.tailnet.ts.net', 'https:')).toBeNull()
    expect(creds.detectMixedContentWarning('host.tailnet.ts.net', 'https:')).toBeNull()
    expect(creds.detectMixedContentWarning('http://127.0.0.1:41930', 'http:')).toBeNull()
  })

  it('probes /api/health connectivity with clear success and error diagnostics', async () => {
    const okFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        ok: true,
        service: 'patchbay-gateway',
        version: '0.1.0',
        protocolVersion: 1,
        hostEpochId: 'epoch-1'
      })
    )
    const okRes = await creds.probeGatewayHealth('host.tailnet.ts.net', okFetch)
    expect(okRes).toMatchObject({
      ok: true,
      baseUrl: 'https://host.tailnet.ts.net',
      version: '0.1.0',
      protocolVersion: 1
    })
    expect(okFetch).toHaveBeenCalledWith(
      'https://host.tailnet.ts.net/api/health',
      expect.objectContaining({ method: 'GET', cache: 'no-store' })
    )

    const wrongService = await creds.probeGatewayHealth(
      'https://host.tailnet.ts.net',
      async () => Response.json({ ok: true, service: 'other-app' })
    )
    expect(wrongService.ok).toBe(false)
    expect(wrongService.error).toContain('不匹配')

    const forbidden = await creds.probeGatewayHealth(
      'https://host.tailnet.ts.net',
      async () => new Response(null, { status: 403 })
    )
    expect(forbidden.ok).toBe(false)
    expect(forbidden.error).toContain('403')
  })

  it('paginates long chat histories by tail slices of 30 messages', () => {
    expect(weak.MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES).toBe(30)
    expect(weak.MOBILE_CHAT_LOAD_MORE_STEP).toBe(30)

    const short = Array.from({ length: 12 }, (_, i) => `m${i + 1}`)
    expect(weak.sliceVisibleChatMessages(short, 30)).toEqual({
      visible: short,
      hiddenCount: 0,
      hasEarlier: false
    })

    const long = Array.from({ length: 75 }, (_, i) => `m${i + 1}`)
    const page1 = weak.sliceVisibleChatMessages(long, 30)
    expect(page1.visible).toHaveLength(30)
    expect(page1.visible[0]).toBe('m46')
    expect(page1.visible[29]).toBe('m75')
    expect(page1.hiddenCount).toBe(45)
    expect(page1.hasEarlier).toBe(true)

    const page2 = weak.sliceVisibleChatMessages(long, 60)
    expect(page2.visible).toHaveLength(60)
    expect(page2.visible[0]).toBe('m16')
    expect(page2.hiddenCount).toBe(15)
    expect(page2.hasEarlier).toBe(true)
  })

  it('gates command/file approvals with two-step confirmation and extracts highlighted command/path preview', () => {
    expect(weak.requiresTwoStepMobileApproval('command')).toBe(true)
    expect(weak.requiresTwoStepMobileApproval('file')).toBe(true)
    expect(weak.requiresTwoStepMobileApproval('other')).toBe(false)

    expect(
      weak.extractApprovalHighlightPreview('command', 'Run build', {
        params: { command: 'npm run build -- --mode prod' }
      })
    ).toEqual({
      label: '待执行命令',
      value: 'npm run build -- --mode prod'
    })

    expect(
      weak.extractApprovalHighlightPreview('file', 'Edit file', {
        relPath: 'src/renderer/mobile/MobileChatTab.tsx'
      })
    ).toEqual({
      label: '目标路径',
      value: 'src/renderer/mobile/MobileChatTab.tsx'
    })
  })

  it('expands a single truncated hunk without un-truncating sibling hunks, classifies commit patch lines, and prioritizes live approvals', () => {
    const view: FileDiffView = {
      relPath: 'src/demo.ts',
      baselineSource: 'vcs',
      baselineState: 'snapshot',
      baselineContent: 'a',
      diskContent: 'b',
      baselineExists: true,
      diskExists: true,
      isBinary: false,
      canMutate: false,
      diskSha256: '',
      lineEnding: 'LF',
      externalConflict: false,
      canUndo: false,
      diskMtimeMs: null,
      hunks: [
        {
          id: 'h0',
          index: 0,
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 15,
          removedLines: ['old0'],
          addedLines: Array.from({ length: 15 }, (_, i) => `add0-${i}`)
        },
        {
          id: 'h1',
          index: 1,
          oldStart: 30,
          oldLines: 1,
          newStart: 40,
          newLines: 15,
          removedLines: ['old1'],
          addedLines: Array.from({ length: 15 }, (_, i) => `add1-${i}`)
        }
      ]
    }

    const res = weak.evaluateDiffDegradation(view, {
      expanded: true,
      maxLinesPerHunk: 10,
      expandedHunkIds: ['h0']
    })
    expect(res.visibleHunks[0].truncatedLines).toBe(0)
    expect(res.visibleHunks[0].lines).toHaveLength(16)
    expect(res.visibleHunks[0].lines[0].oldLine).toBe(1)
    expect(res.visibleHunks[0].lines[1].newLine).toBe(1)
    expect(res.visibleHunks[1].truncatedLines).toBe(6)
    expect(res.visibleHunks[1].lines).toHaveLength(10)

    expect(weak.classifyCommitPatchLine('@@ -1,2 +1,3 @@')).toBe('hunk')
    expect(weak.classifyCommitPatchLine('+++ b/src/a.ts')).toBe('meta')
    expect(weak.classifyCommitPatchLine('--- a/src/a.ts')).toBe('meta')
    expect(weak.classifyCommitPatchLine('+const x = 1')).toBe('add')
    expect(weak.classifyCommitPatchLine('-const x = 0')).toBe('remove')
    expect(weak.classifyCommitPatchLine(' return x')).toBe('context')

    expect(weak.computeRetryCountdownSeconds(5500, 1000)).toBe(5)
    expect(weak.computeRetryCountdownSeconds(500, 1000)).toBe(0)
    expect(weak.computeRetryCountdownSeconds(null, 1000)).toBeNull()

    const base: Session = {
      id: 'a',
      projectId: 'p1',
      groupId: null,
      title: 'A',
      engine: 'agy',
      externalSessionId: null,
      model: null,
      mode: 'approve-edits',
      status: 'running',
      unread: false,
      pinned: false,
      neverExpire: false,
      sortOrder: 0,
      tags: [],
      lastActiveAt: 200,
      archivedAt: null,
      createdAt: 1,
      parentSessionId: null,
      handoffPath: null
    }
    const sessions: Session[] = [
      base,
      { ...base, id: 'b', title: 'B', status: 'idle', lastActiveAt: 100 }
    ]
    const sorted = weak.getBoardSessions(sessions, { b: [{ requestId: 'r1' }] })
    expect(sorted.map((s) => s.id)).toEqual(['b', 'a'])
  })

  it('enforces P5.9 structural and UX guards across index.html, mobile.css, and mobile components', () => {
    const root = path.resolve(__dirname, '../src/renderer')
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
    const mobileCss = fs.readFileSync(path.join(root, 'mobile/mobile.css'), 'utf8')
    const shellSrc = fs.readFileSync(path.join(root, 'mobile/MobilePwaShell.tsx'), 'utf8')
    const chatSrc = fs.readFileSync(path.join(root, 'mobile/MobileChatTab.tsx'), 'utf8')
    const changesSrc = fs.readFileSync(path.join(root, 'mobile/MobileChangesTab.tsx'), 'utf8')
    const gateSrc = fs.readFileSync(path.join(root, 'mobile/RemotePairingGate.tsx'), 'utf8')
    const boardSrc = fs.readFileSync(path.join(root, 'mobile/MobileBoardTab.tsx'), 'utf8')

    // iOS viewport & 16px anti-zoom floor
    expect(html).toContain('interactive-widget=resizes-content')
    expect(mobileCss).toContain('font-size: 16px;')
    expect(mobileCss).toContain('width: max-content;')
    expect(mobileCss).toContain('env(safe-area-inset-left)')
    expect(mobileCss).toContain('env(safe-area-inset-right)')

    // MobilePwaShell: sign-out ActionSheet confirm, countdown retry, aria-current, composer focus hide
    expect(shellSrc).toContain('signOutSheetOpen')
    expect(shellSrc).toContain('确认退出远程连接？')
    expect(shellSrc).toContain('aria-current=')
    expect(shellSrc).toContain('onComposerFocusChange')
    expect(shellSrc).toContain('bannerApprovalSessions')

    // MobileChatTab: docked approval overlay, two-step confirmation, gallery picker, useMemo streaming, pagination
    expect(chatSrc).toContain('mobile-approval-dock')
    expect(chatSrc).toContain('确认放行？')
    expect(chatSrc).toContain('accept="image/*"')
    expect(chatSrc).toContain('sliceVisibleChatMessages')
    expect(chatSrc).toContain('mobile-scroll-bottom-btn')
    expect(chatSrc).toContain('role="status"')

    // MobileChangesTab: shared MobileDiffPreview covering both session & VCS modes, line numbers, wrap toggle
    expect(changesSrc).toContain('const MobileDiffPreview')
    expect(changesSrc).toContain('mobile-diff-lineno')
    expect(changesSrc).toContain('展开剩余')
    expect(changesSrc).toContain('classifyCommitPatchLine')
    expect(changesSrc).toContain('commitDiffErrorByRev')

    // RemotePairingGate: immediate onSignOut, SVG fallback, recent hosts, /api/health probe, host URL editing
    expect(gateSrc).toContain('PatchbayBrandLogo')
    expect(gateSrc).toContain('loadRecentMobileHosts')
    expect(gateSrc).toContain('probeGatewayHealth')
    expect(gateSrc).toContain('detectMixedContentWarning')
    expect(gateSrc).toContain('editingHostUrl')

    // MobileBoardTab: live approvals sorting, deduplication, catch on refresh
    expect(boardSrc).toContain('getBoardSessions(sessions, approvalsBySession)')
    expect(boardSrc).toContain('priorityIdSet')
    expect(boardSrc).toContain('setRefreshError')
  })
})

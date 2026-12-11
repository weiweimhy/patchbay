import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildImageDiffPreview,
  DiffService,
  getImageDiffMimeType,
  IMAGE_DIFF_MAX_BYTES
} from '@core/diff/DiffService'
import { BaselineManager } from '@core/diff/BaselineManager'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_SETTINGS, SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { VcsService } from '@core/vcs/VcsService'
import { WindowRegistry, type ManagedWindowLike } from '../src/main/windows/WindowRegistry'
import {
  appendReviewMarkdownToDraft,
  bindDiffReviewCommentsCrossWindowSync,
  createDiffReviewCommentsStore,
  DIFF_REVIEW_COMMENTS_STORAGE_KEY,
  formatDiffReviewCommentsMarkdown,
  formatImageByteDelta,
  MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT,
  reconcileDiffCommentLocation,
  resolveSvgDiffCapabilities,
  shouldIgnoreDiffCommentKeyEvent,
  type DiffCommentsStorageLike,
  type StorageEventLike,
  type StorageEventTargetLike
} from '@renderer/utils/diffReviewCommentsStore'
import {
  buildPaginatedVcsStatusRows,
  countTestFiles,
  filterOutTestFiles,
  isTestFilePath,
  paginateChangeItems,
  VCS_CHANGE_LIST_PAGE_SIZE
} from '@renderer/utils/vcsUiHelpers'
import type { VcsFileStatus } from '@shared/types'

const tempDirs: string[] = []
const dbs: PatchbayDatabase[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix = 'pb-p91-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMemoryStorage(): DiffCommentsStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key, value) {
      data.set(key, value)
    }
  }
}

function makeFakeStorageTarget(): StorageEventTargetLike & {
  emit(ev: StorageEventLike): void
} {
  const listeners = new Set<(ev: StorageEventLike) => void>()
  return {
    addEventListener(_type, listener) {
      listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    },
    emit(ev) {
      for (const listener of [...listeners]) {
        listener(ev)
      }
    }
  }
}

function makeMockWindow(id: number): ManagedWindowLike & {
  sent: Array<{ channel: string; args: unknown[] }>
  triggerClose(): void
} {
  const sent: Array<{ channel: string; args: unknown[] }> = []
  let closed = false
  let closeCb: (() => void) | null = null
  const mainFrame = { frameId: id }
  return {
    id,
    sent,
    webContents: {
      mainFrame,
      isDestroyed: () => closed,
      send(channel: string, ...args: unknown[]) {
        sent.push({ channel, args })
      }
    },
    isDestroyed: () => closed,
    isVisible: () => !closed,
    isMinimized: () => false,
    isFocused: () => true,
    show: vi.fn(),
    restore: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(() => {
      closed = true
      closeCb?.()
    }),
    on(event: 'closed', listener: () => void) {
      if (event === 'closed') closeCb = listener
    },
    triggerClose() {
      closed = true
      closeCb?.()
    }
  }
}

afterEach(async () => {
  for (const core of cores.splice(0)) {
    await core.dispose()
  }
  for (const db of dbs.splice(0)) {
    db.close()
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P9.1 CM6 Diff Inline Review Comments Store, Cross-Window Sync & Markdown Formatting', () => {
  it('supports CRUD, project isolation, 100-item per-project cap, and cross-window storage sync', () => {
    const sharedStorage = makeMemoryStorage()
    const targetA = makeFakeStorageTarget()
    const targetB = makeFakeStorageTarget()

    const storePrimary = createDiffReviewCommentsStore(sharedStorage)
    const storeDetached = createDiffReviewCommentsStore(sharedStorage)
    const unbindPrimary = bindDiffReviewCommentsCrossWindowSync(storePrimary, targetA)
    const unbindDetached = bindDiffReviewCommentsCrossWindowSync(storeDetached, targetB)

    // Empty comment rejected
    expect(
      storeDetached.getState().addComment({
        projectId: 'proj-a',
        filePath: 'src/app.ts',
        startLine: 10,
        endLine: 12,
        lineSnippet: 'const a = 1',
        comment: '   '
      })
    ).toMatchObject({ ok: false, reason: 'empty-comment' })

    // Detached window adds a comment -> persisted -> primary syncs on storage event
    const added = storeDetached.getState().addComment({
      projectId: 'proj-a',
      filePath: './src\\app.ts',
      startLine: 12,
      endLine: 15,
      lineSnippet: 'const x = foo()',
      comment: '需要校验 foo() 返回为空的分支'
    })
    expect(added.ok).toBe(true)
    expect(added.item?.filePath).toBe('src/app.ts')

    targetA.emit({ key: DIFF_REVIEW_COMMENTS_STORAGE_KEY })
    expect(storePrimary.getState().byProject['proj-a']).toHaveLength(1)
    expect(storePrimary.getState().byProject['proj-a']?.[0]?.comment).toBe(
      '需要校验 foo() 返回为空的分支'
    )

    // Edit and sync back
    const commentId = added.item!.id
    expect(storePrimary.getState().updateComment('proj-a', commentId, '补充空值保护与单测')).toBe(
      true
    )
    targetB.emit({ key: DIFF_REVIEW_COMMENTS_STORAGE_KEY })
    expect(storeDetached.getState().byProject['proj-a']?.[0]?.comment).toBe('补充空值保护与单测')

    // Isolated project B does not leak into project A
    const addedB = storePrimary.getState().addComment({
      projectId: 'proj-b',
      filePath: 'README.md',
      startLine: 3,
      endLine: 3,
      lineSnippet: '# Title',
      comment: '更新示例'
    })
    expect(addedB.ok).toBe(true)
    targetB.emit({ key: DIFF_REVIEW_COMMENTS_STORAGE_KEY })
    expect(storeDetached.getState().byProject['proj-a']).toHaveLength(1)
    expect(storeDetached.getState().byProject['proj-b']).toHaveLength(1)

    // Enforce 100 comments per project cap without dropping existing comments
    for (let i = 1; i < MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT; i++) {
      const r = storePrimary.getState().addComment({
        projectId: 'proj-a',
        filePath: 'src/a.ts',
        startLine: i,
        endLine: i,
        lineSnippet: `line ${i}`,
        comment: `note ${i}`
      })
      expect(r.ok).toBe(true)
    }
    expect(storePrimary.getState().byProject['proj-a']).toHaveLength(
      MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT
    )
    const overflow = storePrimary.getState().addComment({
      projectId: 'proj-a',
      filePath: 'src/a.ts',
      startLine: 200,
      endLine: 200,
      lineSnippet: 'overflow',
      comment: 'should be blocked'
    })
    expect(overflow.ok).toBe(false)
    expect(overflow.reason).toBe('limit-reached')
    expect(storePrimary.getState().byProject['proj-a']).toHaveLength(
      MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT
    )

    // Delete single & clear
    storePrimary.getState().removeComment('proj-a', commentId)
    expect(storePrimary.getState().byProject['proj-a']).toHaveLength(
      MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT - 1
    )
    storePrimary.getState().clearProjectComments('proj-a')
    expect(storePrimary.getState().byProject['proj-a']).toBeUndefined()
    expect(storePrimary.getState().byProject['proj-b']).toHaveLength(1)

    unbindPrimary()
    unbindDetached()
  })

  it('formats multi-file review Markdown with exact path:Lstart-Lend refs, safe fences, and non-destructive draft append', () => {
    const md = formatDiffReviewCommentsMarkdown([
      {
        id: 'c2',
        projectId: 'p1',
        filePath: 'src/alpha.ts',
        startLine: 20,
        endLine: 25,
        lineSnippet: 'const md = "```ts\\ncode\\n```"',
        comment: '注意围栏转义\n并补边界测试',
        createdAt: 200
      },
      {
        id: 'c1',
        projectId: 'p1',
        filePath: 'src/alpha.ts',
        startLine: 5,
        endLine: 5,
        lineSnippet: 'export function run() {',
        comment: '补充参数校验',
        createdAt: 100
      },
      {
        id: 'c3',
        projectId: 'p1',
        filePath: 'src/beta.ts',
        startLine: 8,
        endLine: 10,
        lineSnippet: 'return null',
        comment: '改用 Result 对象',
        createdAt: 150
      }
    ])

    expect(md).toContain('### `src/alpha.ts`')
    expect(md).toContain('### `src/beta.ts`')
    expect(md).toContain('- `src/alpha.ts:L5`')
    expect(md).toContain('- `src/alpha.ts:L20-L25`')
    expect(md).toContain('- `src/beta.ts:L8-L10`')
    // Sorted by startLine within the same file
    expect(md.indexOf('src/alpha.ts:L5')).toBeLessThan(md.indexOf('src/alpha.ts:L20-L25'))
    // Safe 4-backtick fence when snippet contains triple backticks
    expect(md).toContain('````')
    // Preserves existing user draft when inserting
    const merged = appendReviewMarkdownToDraft('先看看这个背景说明', md)
    expect(merged.startsWith('先看看这个背景说明\n\n')).toBe(true)
    expect(merged).toContain('src/beta.ts:L8-L10')
  })

  it('reconciles shifted line anchors after file refresh without losing drafts and enforces IME guards', () => {
    const refreshedDoc = [
      '// header 1',
      '// header 2',
      '// header 3',
      'const alpha = 1',
      'const target = compute(alpha)',
      'return target'
    ].join('\n')

    // Original comment was on line 2 before 3 header lines were inserted
    const shifted = reconcileDiffCommentLocation(
      { startLine: 2, endLine: 2, lineSnippet: 'const target = compute(alpha)' },
      refreshedDoc
    )
    expect(shifted).toEqual({
      anchorStartLine: 5,
      anchorEndLine: 5,
      drifted: true,
      snippetMatched: true
    })

    // When original snippet disappears, clamp safely and flag unmatched without dropping
    const vanished = reconcileDiffCommentLocation(
      { startLine: 99, endLine: 102, lineSnippet: 'deletedOldFunction()' },
      refreshedDoc
    )
    expect(vanished.anchorStartLine).toBe(6)
    expect(vanished.anchorEndLine).toBe(6)
    expect(vanished.drifted).toBe(true)
    expect(vanished.snippetMatched).toBe(false)

    // IME composing protection
    expect(shouldIgnoreDiffCommentKeyEvent({ isComposing: true, keyCode: 13 })).toBe(true)
    expect(shouldIgnoreDiffCommentKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true)
    expect(shouldIgnoreDiffCommentKeyEvent({ isComposing: false, keyCode: 27 })).toBe(false)
  })
})

describe('P9.1 Cross-Window Dispatch Security, WindowRegistry & RemotePolicyGuard', () => {
  it('tracks primary activeSessionId in WindowRegistry and blocks dispatchDiffReviewAction remotely at L3', () => {
    const registry = new WindowRegistry()
    const primary = makeMockWindow(1)
    const detached = makeMockWindow(2)

    registry.registerPrimary(primary)
    registry.registerSecondary(detached, {
      role: 'workbench',
      projectId: 'proj-1',
      sessionId: 'sess-old'
    })

    expect(registry.getPrimaryActiveSessionId()).toBeNull()
    expect(registry.setWindowActiveSession(primary, 'sess-live')).toBe(true)
    expect(registry.getPrimaryActiveSessionId()).toBe('sess-live')
    // Workbench window does not override primary active session
    expect(registry.setWindowActiveSession(detached, 'sess-other')).toBe(false)
    expect(registry.getPrimaryActiveSessionId()).toBe('sess-live')

    primary.triggerClose()
    expect(registry.getPrimaryActiveSessionId()).toBeNull()

    // RemotePolicyGuard must deny dispatchDiffReviewAction as L3 host-only
    const dataRoot = makeTempDir('pb-p91-guard-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const cfg = {
      ...DEFAULT_SETTINGS.remoteGateway!,
      enabled: true,
      allowRemoteDiscard: true,
      forceApprovalForRemote: false,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: true
    }
    expect(
      guard.evaluateRpc('dispatchDiffReviewAction', [{}], cfg, 'remote-desktop')
    ).toMatchObject({ allowed: false, level: 'L3', code: 'REMOTE_POLICY_DENIED' })

    // RemotePolicyGuard still allows valid read-only getFileDiff while rejecting malformed opts
    expect(
      guard.evaluateRpc('getFileDiff', ['proj-1', 'img.png', { source: 'vcs' }], cfg, 'remote-desktop')
    ).toMatchObject({ allowed: true, level: 'L0' })
    expect(
      guard.evaluateRpc(
        'getFileDiff',
        ['proj-1', 'img.png', { source: 'vcs', maxFullBytes: -10 }],
        cfg,
        'remote-desktop'
      )
    ).toMatchObject({ allowed: false, level: 'L0' })
  })

  it('wires cross-window dispatch handler in registerIpc, DetachedWorkbenchShell, App, and ChatPane', () => {
    const ipcSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    const detachedSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/DetachedWorkbenchShell.tsx'),
      'utf8'
    )
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')
    const chatSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )

    expect(ipcSrc).toContain("method === 'dispatchDiffReviewAction'")
    expect(ipcSrc).toContain("type: 'diff-review.dispatch'")
    expect(ipcSrc).toContain("reason: 'no-active-session'")
    expect(detachedSrc).toContain('dispatchDiffReviewAction')
    expect(appSrc).toContain("evt.type === 'diff-review.dispatch'")
    expect(chatSrc).toContain('pendingDiffReviewAction')
  })
})

describe('P9.1 Bounded 5MB Image Diff & SVG Dual-Mode Security', () => {
  function setupDiffFixture() {
    const dataRoot = makeTempDir('pb-p91-data-')
    const repoRoot = makeTempDir('pb-p91-repo-')
    const paths = createPatchbayPaths(dataRoot)
    const settingsStore = new SettingsStore(paths)
    settingsStore.init()
    const db = new PatchbayDatabase(paths)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const baselines = new BaselineManager(paths, repo)
    const vcs = new VcsService(paths, settingsStore)
    const diff = new DiffService(baselines, vcs)

    const proj = repo.createProject({ name: 'img-proj', rootPath: repoRoot, vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, engine: 'agy', title: 'img-review' })
    return { repoRoot, baselines, diff, proj, sess }
  }

  it('returns valid MIME data URLs for PNG/JPG/WEBP/GIF/SVG and enforces 5MB per-side hard cap', async () => {
    expect(getImageDiffMimeType('assets/logo.PNG')).toBe('image/png')
    expect(getImageDiffMimeType('photos/bg.jpg')).toBe('image/jpeg')
    expect(getImageDiffMimeType('photos/bg.jpeg')).toBe('image/jpeg')
    expect(getImageDiffMimeType('ui/banner.webp')).toBe('image/webp')
    expect(getImageDiffMimeType('ui/anim.gif')).toBe('image/gif')
    expect(getImageDiffMimeType('icons/check.svg')).toBe('image/svg+xml')
    expect(getImageDiffMimeType('src/main.ts')).toBeNull()

    const { repoRoot, baselines, diff, sess } = setupDiffFixture()

    // 1. Small PNG before/after diff
    const pngRel = 'assets/icon.png'
    const pngAbs = path.join(repoRoot, pngRel)
    fs.mkdirSync(path.dirname(pngAbs), { recursive: true })
    const beforePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const afterPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02, 0x03])
    fs.writeFileSync(pngAbs, beforePng)
    baselines.captureIfMissing(sess.id, repoRoot, pngRel)
    fs.writeFileSync(pngAbs, afterPng)

    const pngView = await diff.getFileDiff(repoRoot, pngRel, {
      sessionId: sess.id,
      source: 'session'
    })
    expect(pngView.isBinary).toBe(true)
    expect(pngView.canMutate).toBe(false)
    expect(pngView.imageDiff).toBeDefined()
    expect(pngView.imageDiff?.tooLarge).toBe(false)
    expect(pngView.imageDiff?.mimeType).toBe('image/png')
    expect(pngView.imageDiff?.isSvg).toBe(false)
    expect(pngView.imageDiff?.beforeBytes).toBe(beforePng.length)
    expect(pngView.imageDiff?.afterBytes).toBe(afterPng.length)
    expect(pngView.imageDiff?.beforeDataUrl).toBe(
      `data:image/png;base64,${beforePng.toString('base64')}`
    )
    expect(pngView.imageDiff?.afterDataUrl).toBe(
      `data:image/png;base64,${afterPng.toString('base64')}`
    )

    // 2. Oversized (> 5MB) raster image triggers memory guard without emitting data URLs
    const hugeRel = 'assets/huge.png'
    const hugeAbs = path.join(repoRoot, hugeRel)
    const hugeBuf = Buffer.alloc(IMAGE_DIFF_MAX_BYTES + 1024, 0x00)
    fs.writeFileSync(hugeAbs, hugeBuf)
    const hugeView = await diff.getFileDiff(repoRoot, hugeRel, {
      sessionId: sess.id,
      source: 'session'
    })
    expect(hugeView.isBinary).toBe(true)
    expect(hugeView.imageDiff?.tooLarge).toBe(true)
    expect(hugeView.imageDiff?.beforeDataUrl).toBeNull()
    expect(hugeView.imageDiff?.afterDataUrl).toBeNull()
    expect(hugeView.imageDiff?.afterBytes).toBe(IMAGE_DIFF_MAX_BYTES + 1024)

    // 3. Helper size delta formatting
    expect(formatImageByteDelta(1024, 2048)).toContain('+1.0 KB')
    expect(formatImageByteDelta(undefined, 512)).toContain('新增')
    expect(formatImageByteDelta(512, undefined)).toContain('已删除')
  })

  it('keeps SVG text-mutable with safe base64 imageDiff and enforces visual-vs-source capability boundaries', async () => {
    const { repoRoot, baselines, diff, sess } = setupDiffFixture()
    const svgRel = 'icons/badge.svg'
    const svgAbs = path.join(repoRoot, svgRel)
    fs.mkdirSync(path.dirname(svgAbs), { recursive: true })
    const beforeSvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>\n'
    const afterSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle r="8"/></svg>\n'
    fs.writeFileSync(svgAbs, beforeSvg, 'utf8')
    baselines.captureIfMissing(sess.id, repoRoot, svgRel)
    fs.writeFileSync(svgAbs, afterSvg, 'utf8')

    const svgView = await diff.getFileDiff(repoRoot, svgRel, {
      sessionId: sess.id,
      source: 'session'
    })
    expect(svgView.isBinary).toBe(false)
    expect(svgView.canMutate).toBe(true)
    expect(svgView.hunks.length).toBeGreaterThan(0)
    expect(svgView.imageDiff?.isSvg).toBe(true)
    expect(svgView.imageDiff?.mimeType).toBe('image/svg+xml')
    expect(svgView.imageDiff?.tooLarge).toBe(false)
    expect(svgView.imageDiff?.afterDataUrl?.startsWith('data:image/svg+xml;base64,')).toBe(true)

    // Visual compare mode strictly disables text chunk mutations/reverts
    const visualCaps = resolveSvgDiffCapabilities({
      imageDiff: svgView.imageDiff,
      svgViewMode: 'visual',
      isBinary: svgView.isBinary,
      isContentOmitted: Boolean(svgView.contentOmitted),
      canMutate: svgView.canMutate,
      canRevert: Boolean(svgView.canRevert)
    })
    expect(visualCaps.isSvgDualMode).toBe(true)
    expect(visualCaps.showVisualImageDiff).toBe(true)
    expect(visualCaps.canMutateTextChunks).toBe(false)
    expect(visualCaps.canRevertTextChunks).toBe(false)

    // Source diff mode restores full CM6 chunk accept/revert capabilities
    const sourceCaps = resolveSvgDiffCapabilities({
      imageDiff: svgView.imageDiff,
      svgViewMode: 'source',
      isBinary: svgView.isBinary,
      isContentOmitted: Boolean(svgView.contentOmitted),
      canMutate: svgView.canMutate,
      canRevert: Boolean(svgView.canRevert)
    })
    expect(sourceCaps.isSvgDualMode).toBe(true)
    expect(sourceCaps.showVisualImageDiff).toBe(false)
    expect(sourceCaps.canMutateTextChunks).toBe(true)
    expect(sourceCaps.canRevertTextChunks).toBe(true)

    // Oversized SVG (> 5MB) returns tooLarge=true in buildImageDiffPreview
    const oversizedSvg = buildImageDiffPreview(
      'icons/big.svg',
      Buffer.alloc(100),
      Buffer.alloc(IMAGE_DIFF_MAX_BYTES + 1)
    )
    expect(oversizedSvg?.tooLarge).toBe(true)
    expect(oversizedSvg?.beforeDataUrl).toBeNull()
    expect(oversizedSvg?.afterDataUrl).toBeNull()

    // Static security check: CodeMirrorDiffView renders images/SVG strictly via <img> and never dangerouslySetInnerHTML
    const diffViewSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/CodeMirrorDiffView.tsx'),
      'utf8'
    )
    const diffFallbackSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/diff/DiffFallbackSurfaces.tsx'),
      'utf8'
    )
    const diffToolbarSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/diff/DiffToolbarHeader.tsx'),
      'utf8'
    )
    expect(diffViewSrc).not.toContain('dangerouslySetInnerHTML')
    expect(diffFallbackSrc).not.toContain('dangerouslySetInnerHTML')
    expect(diffToolbarSrc).not.toContain('dangerouslySetInnerHTML')
    expect(diffFallbackSrc).toContain('view.imageDiff.beforeDataUrl')
    expect(diffFallbackSrc).toContain('view.imageDiff.afterDataUrl')
    expect(diffToolbarSrc).toContain('svg-diff-mode-switch')
  })

  it('short-circuits oversized (>5MB) SVG files in DiffService.getFileDiff before reading disk bytes', async () => {
    const { repoRoot, diff, sess } = setupDiffFixture()

    const svgRel = 'assets/huge.svg'
    const svgAbs = path.join(repoRoot, svgRel)
    fs.mkdirSync(path.dirname(svgAbs), { recursive: true })
    const payload = '<svg xmlns="http://www.w3.org/2000/svg">' + 'a'.repeat(IMAGE_DIFF_MAX_BYTES + 128) + '</svg>'
    fs.writeFileSync(svgAbs, payload, 'utf8')

    const readSpy = vi.spyOn(fs, 'readFileSync')
    try {
      const view = await diff.getFileDiff(repoRoot, svgRel, {
        sessionId: sess.id,
        source: 'session'
      })
      expect(view.contentOmitted).toBe(true)
      expect(view.isBinary).toBe(false)
      expect(view.canMutate).toBe(false)
      expect(view.canRevert).toBe(false)
      expect(view.hunks).toEqual([])
      expect(view.imageDiff?.isSvg).toBe(true)
      expect(view.imageDiff?.tooLarge).toBe(true)
      expect(view.imageDiff?.afterDataUrl).toBeNull()
      const readTargets = readSpy.mock.calls.map((c) => String(c[0]))
      expect(readTargets.some((t) => path.resolve(t) === path.resolve(svgAbs))).toBe(false)
    } finally {
      readSpy.mockRestore()
    }
  })

  it('forwards imageDiff seamlessly through PatchbayCore.getFileDiff', async () => {
    const adapter: IAgentAdapter = {
      engine: 'agy',
      ensureSession: vi.fn(async () => 'ext-1'),
      sendPrompt: vi.fn(async () => {}),
      setMode: vi.fn(async () => {}),
      abortTurn: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      respondApproval: vi.fn(async () => {}),
      compactSession: vi.fn(async () => ({ method: 'mock' })),
      disposeAll: vi.fn(async () => {})
    }
    const core = new PatchbayCore({ dataRoot: makeTempDir('pb-p91-core-'), adapters: { agy: adapter } })
    cores.push(core)
    const repoDir = makeTempDir('pb-p91-core-repo-')
    const project = core.createProject({ rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })

    const imgPath = path.join(repoDir, 'preview.webp')
    fs.writeFileSync(imgPath, Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary'))
    const view = await core.getFileDiff(project.id, 'preview.webp', {
      sessionId: session.id,
      source: 'session'
    })
    expect(view.imageDiff?.mimeType).toBe('image/webp')
    expect(view.imageDiff?.afterDataUrl?.startsWith('data:image/webp;base64,')).toBe(true)
  })
})

describe('P9.1 Test File Filter & Full-List-Before-200-Row-Pagination Coordination', () => {
  it('classifies common multi-language test paths accurately without false positives', () => {
    const expectedTests = [
      'src/utils/foo.test.ts',
      'src/components/Bar.spec.tsx',
      'src/__tests__/helper.ts',
      'tests/p9-diff-comments-and-image-diff.test.ts',
      'pkg/server/handler_test.go',
      'Services/AuthTests.cs',
      'Services/OrderTest.cs',
      'src/main/java/AppTest.java',
      'backend/test_billing.py',
      'spec/models/user_spec.rb',
      'src\\__tests__\\winPath.ts'
    ]
    for (const p of expectedTests) {
      expect(isTestFilePath(p), `Expected test path: ${p}`).toBe(true)
    }

    const expectedProd = [
      'src/contest/ranking.ts',
      'src/latest/index.ts',
      'src/utils/attestation.ts',
      'src/components/CodeMirrorDiffView.tsx',
      'Services/ContestService.cs',
      'pkg/server/handler.go',
      'README.md'
    ]
    for (const p of expectedProd) {
      expect(isTestFilePath(p), `Expected non-test path: ${p}`).toBe(false)
    }
  })

  it('filters test files across the FULL list BEFORE applying the 200-row P8.6b pagination cap', () => {
    // Place 210 test files first, followed by 5 production files beyond index 200.
    // Filtering MUST run on all 215 items before slicing to 200 rows.
    const items: VcsFileStatus[] = []
    for (let i = 0; i < 210; i++) {
      items.push({ relPath: `tests/case-${String(i).padStart(3, '0')}.test.ts`, status: 'modified' })
    }
    for (let i = 0; i < 5; i++) {
      items.push({ relPath: `src/feature-${i}.ts`, status: 'modified' })
    }

    expect(countTestFiles(items)).toBe(210)
    expect(filterOutTestFiles(items, true).map((x) => x.relPath)).toEqual([
      'src/feature-0.ts',
      'src/feature-1.ts',
      'src/feature-2.ts',
      'src/feature-3.ts',
      'src/feature-4.ts'
    ])

    // Without hiding tests: first 200 are all test files, remaining 15
    const unfilteredPage = buildPaginatedVcsStatusRows(items, 'git', '', VCS_CHANGE_LIST_PAGE_SIZE)
    expect(unfilteredPage.totalFilteredCount).toBe(215)
    expect(unfilteredPage.visibleCount).toBe(200)
    expect(unfilteredPage.remainingCount).toBe(15)

    // With hiding tests predicate: all 5 prod files beyond index 200 surface immediately on page 1
    const filteredPage = buildPaginatedVcsStatusRows(
      items,
      'git',
      { predicate: (item) => !isTestFilePath(item.relPath) },
      VCS_CHANGE_LIST_PAGE_SIZE
    )
    expect(filteredPage.totalFilteredCount).toBe(5)
    expect(filteredPage.visibleCount).toBe(5)
    expect(filteredPage.hasMore).toBe(false)
    expect(filteredPage.visibleItems.map((i) => i.relPath)).toEqual([
      'src/feature-0.ts',
      'src/feature-1.ts',
      'src/feature-2.ts',
      'src/feature-3.ts',
      'src/feature-4.ts'
    ])

    // Session diff overview list also filters before 200-row pagination
    const sessionDiffs = items.map((item, idx) => ({ relPath: item.relPath, idx }))
    const sessionFiltered = filterOutTestFiles(sessionDiffs, true)
    const sessionPage = paginateChangeItems(sessionFiltered, VCS_CHANGE_LIST_PAGE_SIZE)
    expect(sessionPage.totalCount).toBe(5)
    expect(sessionPage.visibleCount).toBe(5)
    expect(sessionPage.hasMore).toBe(false)
  })
})

import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readChatPaneSource } from './helpers/readComponentBundle'
import type { VcsDiscardResult } from '@shared/types'
import {
  findTextMatchesInDoc,
  normalizeDocNewlines,
  stripBomAndNormalizeNewlines
} from '@renderer/utils/codeMirrorShared'
import {
  clearPersistedDrafts,
  resolveHostScopedStorageKey,
  setActiveHostStorageNamespace
} from '@renderer/utils/composerHelpers'
import {
  bindDiffReviewCommentsCrossWindowSync,
  createDiffReviewCommentsStore,
  DIFF_REVIEW_COMMENTS_STORAGE_KEY,
  diffReviewCommentsStore,
  readPersistedDiffReviewComments,
  type DiffCommentsStorageLike,
  type StorageEventLike,
  type StorageEventTargetLike
} from '@renderer/utils/diffReviewCommentsStore'
import {
  resolveRelativeMarkdownHref,
  routeMarkdownHref
} from '@renderer/utils/markdownLinkHelpers'
import { runUndoDiscardBackups } from '@renderer/utils/vcsUiHelpers'

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8').replace(/\r\n/g, '\n')
}

function createMemoryStorage(): DiffCommentsStorageLike & { store: Map<string, string> } {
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

function createFakeStorageTarget(): StorageEventTargetLike & { emit(ev: StorageEventLike): void } {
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

afterEach(() => {
  setActiveHostStorageNamespace('')
  vi.useRealTimers()
})

describe('R1.F3 Renderer 右栏工作台/CM6 Diff/VCS/终端 缺陷回归测试 (RV-074 ~ RV-082)', () => {
  it('RV-074: TerminalPanel 按 visible 释放 modalEscapeStack，隔离监听异常，保护异步 xterm 与并发锁', () => {
    const src = readRepoFile('src/renderer/components/TerminalPanel.tsx')

    // Escape stack & search focus must gate on visible
    expect(src).toContain('if (!searchOpen || !visible) return')
    expect(src).toContain('}, [searchOpen, visible])')

    // Listener exception isolation with snapshot (extracted to terminalEventBus in G1.2)
    const busSrc = readRepoFile('src/renderer/utils/terminalEventBus.ts')
    expect(busSrc).toContain('for (const fn of [...subs])')
    expect(busSrc).toContain('Isolate subscriber exceptions')

    // Disposed xterm guard + unhandled promise rejection guards
    expect(src).toContain('if (xtermRef.current !== term) return')
    expect(src).toContain('if (xtermRef.current === term)')
    expect(src).toContain('void transport.resizeTerminal(terminal.terminalId, term.cols, term.rows).catch(() => {})')
    expect(src).toContain('void transport.writeTerminal(terminal.terminalId, data).catch(() => {})')

    // Side effects moved out of setFontSize updater, sync ref locks & rename blur/Esc isolation
    expect(src).toContain('const EMPTY_TERMINALS: TerminalTabInfo[] = []')
    expect(src).toContain('const skipBlurCommitRef = useRef(false)')
    expect(src).toContain('const creatingRef = useRef(false)')
    expect(src).toContain('const restartingRef = useRef(false)')
    expect(src).toContain('const closingIdsRef = useRef<Set<string>>(new Set())')
    expect(src).toContain('if (skipBlurCommitRef.current)')
  })

  it('RV-075: RightWorkbench 对预览与 Diff 组件使用带 projectId 前缀的 key，且 Diff 重置效应含 projectId', () => {
    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    const diffSrc = readRepoFile('src/renderer/components/CodeMirrorDiffView.tsx')

    const keyedMatches = rwSrc.match(/key=\{`\$\{selectedProject\.id\}:\$\{activeTab\.id\}`\}/g) ?? []
    expect(keyedMatches.length).toBeGreaterThanOrEqual(3)
    expect(rwSrc).not.toContain('key={activeTab.id}')

    expect(diffSrc).toContain('}, [projectId, relPath, view.baselineSource])')
    expect(diffSrc).toContain('setActionError(null)')
  })

  it('RV-076: CodeMirrorDiffView 稳定批注逃逸栈/IME 防穿透、隐藏与弹窗态快捷键护栏、高危确认锁与零 updater 副作用', () => {
    const diffSrc = readRepoFile('src/renderer/components/CodeMirrorDiffView.tsx')
    const diffAnnotationsSrc = readRepoFile('src/renderer/components/diff/cmDiffAnnotations.ts')
    const diffPopoverSrc = readRepoFile('src/renderer/components/diff/DiffAnnotationPopover.tsx')
    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')

    // Stable boolean dependency for Escape stack & keydown, separate focus effect on target key
    expect(diffAnnotationsSrc).toContain('const isCommentComposerOpen = Boolean(commentComposer)')
    expect(diffAnnotationsSrc).toContain('}, [isCommentComposerOpen])')
    expect(diffAnnotationsSrc).toContain('}, [isCommentComposerOpen, commentComposerTargetKey])')

    // IME composing guard prevents Escape from clearing draft
    expect(diffAnnotationsSrc).toContain('const commentComposingRef = useRef(false)')
    expect(diffAnnotationsSrc).toContain('if (commentComposingRef.current) return')
    expect(diffPopoverSrc).toContain('e.nativeEvent.stopPropagation?.()')

    // Visibility & popover guards on global shortcuts
    expect(diffSrc).toContain('if (!isDiffRootVisible(rootRef.current)) return')
    expect(diffSrc).toContain('!findOpen && !fileMenuOpen && !reviewPopoverOpen && !isCommentComposerOpen')
    expect(diffSrc).toContain('if (reviewPopoverOpen || isCommentComposerOpen) return')

    // Confirmed high-risk actions lock across confirmAction & verify target freshness
    expect(diffSrc).toContain('const runConfirmedAction = useCallback(')
    expect(diffSrc).toContain('latest.baselineSha256 !== snap.baselineSha256')
    expect(diffSrc).toContain('latest.diskSha256 !== snap.diskSha256')
    expect(diffSrc).toContain('onStart?.()')

    // No editorView.dispatch inside setFindActiveIndex updater in either component
    expect(diffSrc).not.toMatch(/setFindActiveIndex\(\(prev\)\s*=>\s*\{[\s\S]{0,240}editorView\.dispatch/)
    expect(rwSrc).not.toMatch(/setFindActiveIndex\(\(prev\)\s*=>\s*\{[\s\S]{0,240}editorView\.dispatch/)
  })

  it('RV-077: diffReviewCommentsStore 增量合并防双窗覆写，支持回发回执队列与主机命名空间/登出清理', async () => {
    const sharedStorage = createMemoryStorage()
    const storeA = createDiffReviewCommentsStore(sharedStorage)
    const storeB = createDiffReviewCommentsStore(sharedStorage)

    // Store A adds c1
    const c1 = storeA.getState().addComment({
      projectId: 'proj-1',
      filePath: 'src/a.ts',
      startLine: 1,
      endLine: 1,
      lineSnippet: 'const a = 1',
      comment: 'comment 1'
    })
    expect(c1.ok).toBe(true)

    // Store B concurrently adds c2 (proj-1) and c3 (proj-2) without Store A syncing first
    const c2 = storeB.getState().addComment({
      projectId: 'proj-1',
      filePath: 'src/b.ts',
      startLine: 2,
      endLine: 2,
      lineSnippet: 'const b = 2',
      comment: 'comment 2'
    })
    const c3 = storeB.getState().addComment({
      projectId: 'proj-2',
      filePath: 'src/c.ts',
      startLine: 3,
      endLine: 3,
      lineSnippet: 'const c = 3',
      comment: 'comment 3'
    })
    expect(c2.ok).toBe(true)
    expect(c3.ok).toBe(true)

    // Store A removes only c1 while having stale in-memory state -> must NOT clobber c2 or c3!
    storeA.getState().removeCommentsByIds('proj-1', [c1.item!.id])
    const persistedAfter = readPersistedDiffReviewComments(sharedStorage)
    expect(persistedAfter['proj-1']?.map((c) => c.id)).toEqual([c2.item!.id])
    expect(persistedAfter['proj-2']?.map((c) => c.id)).toEqual([c3.item!.id])

    // Dispatch action queue with explicit delivery acknowledgement (busy rejection preserves popover)
    const p1 = storeA.getState().dispatchComposerAction(
      {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        mode: 'send',
        markdown: 'md1',
        commentIds: [c2.item!.id]
      },
      5000
    )
    const p2 = storeA.getState().dispatchComposerAction(
      {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        mode: 'insert',
        markdown: 'md2',
        commentIds: [c2.item!.id]
      },
      5000
    )

    const first = storeA.getState().pendingComposerAction
    expect(first?.markdown).toBe('md1')
    storeA.getState().resolveComposerAction(first!.nonce, { ok: false, reason: 'busy', message: '会话忙' })
    expect(await p1).toEqual({ ok: false, reason: 'busy', message: '会话忙' })

    // Second queued action advances to head automatically
    const second = storeA.getState().pendingComposerAction
    expect(second?.markdown).toBe('md2')
    storeA.getState().resolveComposerAction(second!.nonce, { ok: true })
    expect(await p2).toEqual({ ok: true })
    expect(storeA.getState().pendingComposerAction).toBeNull()

    // Unhandled action times out cleanly instead of hanging forever
    vi.useFakeTimers()
    const pTimeout = storeA.getState().dispatchComposerAction(
      {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        mode: 'send',
        markdown: 'timeout-md',
        commentIds: ['x']
      },
      100
    )
    vi.advanceTimersByTime(150)
    expect(await pTimeout).toMatchObject({ ok: false, reason: 'unhandled' })
    expect(storeA.getState().pendingComposerAction).toBeNull()
    vi.useRealTimers()
  })

  it('RV-077: diffReviewCommentsStore 隔离不同远程主机命名空间、响应登出清空，且跨窗 insert 不提前盲删', () => {
    const storage = createMemoryStorage()
    const target = createFakeStorageTarget()
    const store = createDiffReviewCommentsStore(storage)
    const unbind = bindDiffReviewCommentsCrossWindowSync(store, target)

    // Local host comment
    setActiveHostStorageNamespace('')
    const localAdded = store.getState().addComment({
      projectId: 'p1',
      filePath: 'a.ts',
      startLine: 1,
      endLine: 1,
      lineSnippet: 'x',
      comment: 'local note'
    })
    expect(localAdded.ok).toBe(true)

    // Switch to remote host profile B -> isolated storage key
    setActiveHostStorageNamespace('remote-host-b')
    store.getState().reloadFromStorage()
    expect(store.getState().byProject['p1']).toBeUndefined()

    const remoteAdded = store.getState().addComment({
      projectId: 'p1',
      filePath: 'b.ts',
      startLine: 5,
      endLine: 5,
      lineSnippet: 'y',
      comment: 'remote note'
    })
    expect(remoteAdded.ok).toBe(true)
    expect(storage.store.has(DIFF_REVIEW_COMMENTS_STORAGE_KEY)).toBe(true)
    expect(storage.store.has(resolveHostScopedStorageKey(DIFF_REVIEW_COMMENTS_STORAGE_KEY, 'remote-host-b'))).toBe(true)

    // Storage event for local key should NOT overwrite remote host view
    target.emit({ key: DIFF_REVIEW_COMMENTS_STORAGE_KEY })
    expect(store.getState().byProject['p1']?.[0]?.comment).toBe('remote note')

    // Reset clears ONLY current host namespace
    store.getState().reset()
    expect(store.getState().byProject['p1']).toBeUndefined()
    expect(storage.store.has(DIFF_REVIEW_COMMENTS_STORAGE_KEY)).toBe(true)

    // Switching back to local restores untouched local comment
    setActiveHostStorageNamespace('')
    store.getState().reloadFromStorage()
    expect(store.getState().byProject['p1']?.[0]?.comment).toBe('local note')
    unbind()

    // Singleton subscribes to clearPersistedDrafts()
    diffReviewCommentsStore.getState().addComment({
      projectId: 'singleton-p',
      filePath: 'z.ts',
      startLine: 1,
      endLine: 1,
      lineSnippet: 'z',
      comment: 'to be wiped on sign-out'
    })
    expect(diffReviewCommentsStore.getState().byProject['singleton-p']?.length).toBe(1)
    clearPersistedDrafts(createMemoryStorage())
    expect(diffReviewCommentsStore.getState().byProject['singleton-p']).toBeUndefined()

    // Cross-window insert must NOT delete comments in detached window before primary writes draft
    const detachedSrc = readRepoFile('src/renderer/components/DetachedWorkbenchShell.tsx')
    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    const syncSrc = readRepoFile('src/renderer/components/workbench/useWorkbenchSync.ts')
    const appSrc = readRepoFile('src/renderer/App.tsx')
    const chatSrc = readChatPaneSource()
    const diffAnnotationsSrc = readRepoFile('src/renderer/components/diff/cmDiffAnnotations.ts')

    expect(detachedSrc).toContain("if (mode === 'send') {")
    expect(detachedSrc).toContain('dispatchingCommentsRef.current')
    expect(syncSrc).toContain("if (mode === 'send') {")
    expect(syncSrc).toContain('dispatchComposerAction')
    expect(rwSrc).toContain('disabled={dispatchingReviewComments}')
    expect(appSrc).toContain("if (evt.mode === 'insert')")
    expect(appSrc).toContain('diff-review-dispatch-failed')
    expect(chatSrc).toContain('resolveComposerAction(action.nonce')
    expect(diffAnnotationsSrc).toContain("title: '清空全部待发审阅批注'")
    expect(diffAnnotationsSrc).toContain('clearingCommentsRef.current')
  })

  it('RV-078: RightWorkbench 稳定 validProjectSessionIds、消除 rehydrate 请求风暴并为实时 Diff 自动刷新补取消守卫', () => {
    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    const syncSrc = readRepoFile('src/renderer/components/workbench/useWorkbenchSync.ts')

    expect(rwSrc).toContain('const selectedProjectSessionIdsKey = selectedProject')
    expect(syncSrc).toContain('const failedRehydrateAttemptRef = useRef<string | null>(null)')
    expect(syncSrc).toContain('if (failedRehydrateAttemptRef.current === rehydrateAttemptKey) return')
    // Must not depend on whole maps inside rehydrate effect
    expect(syncSrc).not.toContain('projectState?.fileContentByPath,\n    projectState?.diffViewByKey,')
    // Auto-refresh effect must have cancelled guard & outer .catch
    expect(syncSrc).toContain('let cancelled = false\n    let liveTimer:')
    expect(syncSrc).toContain('if (cancelled) return\n      void refreshStoreSessionDiffs')
  })

  it('RV-079: runUndoDiscardBackups 跳过缺 trashPath 坏项继续还原有效备份，且 VCS/Diff Undo 均受远端策略门禁与并发/IME 保护', async () => {
    const backups: VcsDiscardResult[] = [
      { relPath: 'bad-no-trash.ts', trashPath: '', restored: false },
      { relPath: 'good-1.ts', trashPath: '/trash/good-1.ts', restored: true },
      { relPath: 'fail-valid.ts', trashPath: '/trash/fail-valid.ts', restored: true },
      { relPath: 'good-2.ts', trashPath: '/trash/good-2.ts', restored: true }
    ]
    const restoredCalls: string[] = []
    const snapshots: VcsDiscardResult[][] = []

    const result = await runUndoDiscardBackups(
      backups,
      async (relPath, trashPath) => {
        if (relPath === 'fail-valid.ts') {
          throw new Error('磁盘只读')
        }
        restoredCalls.push(`${relPath}@${trashPath}`)
      },
      (nextRemaining) => {
        snapshots.push(nextRemaining)
      }
    )

    expect(restoredCalls).toEqual(['good-1.ts@/trash/good-1.ts', 'good-2.ts@/trash/good-2.ts'])
    expect(result.restoredCount).toBe(2)
    expect(result.missingPaths).toEqual(['bad-no-trash.ts'])
    expect(result.remaining.map((b) => b.relPath)).toEqual(['fail-valid.ts'])
    expect(result.errors).toHaveLength(2)
    expect(result.errors.join('；')).toContain('fail-valid.ts：磁盘只读')
    expect(result.errors.join('；')).toContain('bad-no-trash.ts')
    expect(snapshots[snapshots.length - 1]?.map((b) => b.relPath)).toEqual(['fail-valid.ts'])

    const vcsSrc = readRepoFile('src/renderer/components/VcsPanel.tsx')
    const vcsChangesSrc = readRepoFile('src/renderer/components/vcs/VcsChangesSection.tsx')
    const diffSrc = readRepoFile('src/renderer/components/CodeMirrorDiffView.tsx')
    const diffChromeSrc = readRepoFile('src/renderer/components/diff/DiffReviewChrome.tsx')

    expect(vcsSrc).toContain('const writeActionInFlightRef = useRef(false)')
    expect(vcsChangesSrc).toContain('const commitComposingRef = useRef(false)')
    expect(vcsChangesSrc).toContain('e.keyCode === 229')
    expect(vcsSrc).toContain('disabled={busy || !caps.canDiscardOrRevert}')
    expect(vcsSrc).toContain('!caps.canDiscardOrRevert ||')

    expect(diffSrc).toContain('const undoBlockedByRemotePolicy = !allowRevert')
    expect(diffChromeSrc).toContain('disabled={busy || !view.canUndo || !allowRevert}')
    expect(diffSrc).toContain('if (!onUndo || !allowRevert) return')
  })

  it('RV-080: codeMirrorShared 统一规范化独立 CR (\\r) 与 CRLF，查找行号与 CM6 完全对齐', () => {
    expect(normalizeDocNewlines('a\rb\r\nc\nd')).toBe('a\nb\nc\nd')
    expect(stripBomAndNormalizeNewlines('\uFEFFline1\rline2\r\nline3\nline4')).toBe(
      'line1\nline2\nline3\nline4'
    )

    const normalized = normalizeDocNewlines('alpha\rbeta\r\ngamma\rneedle here')
    const matchesNorm = findTextMatchesInDoc(normalized, 'needle')
    expect(matchesNorm).toHaveLength(1)
    expect(matchesNorm[0]?.line).toBe(4)

    // Even when passed raw standalone \r directly, findTextMatchesInDoc reports line 4
    const matchesRaw = findTextMatchesInDoc('alpha\rbeta\r\ngamma\rneedle here', 'needle')
    expect(matchesRaw).toHaveLength(1)
    expect(matchesRaw[0]?.line).toBe(4)
  })

  it('RV-081: Markdown 预览相对链接按当前文档目录解析并支持根回退，跳行切源码态保留脉冲高亮且切离源码关闭查找条', async () => {
    expect(resolveRelativeMarkdownHref('../Roadmap.md#L10', 'docs/specs/01-foo.md')).toEqual({
      resolvedHref: 'docs/Roadmap.md#L10',
      explicitRelative: true
    })
    expect(resolveRelativeMarkdownHref('02-bar.md:20', 'docs/specs/01-foo.md')).toEqual({
      resolvedHref: 'docs/specs/02-bar.md:20',
      explicitRelative: false
    })
    // Rejects escaping above project root
    expect(resolveRelativeMarkdownHref('../../../../secret.txt', 'docs/specs/01-foo.md')).toBeNull()
    // External URLs untouched
    expect(resolveRelativeMarkdownHref('https://example.com', 'docs/specs/01-foo.md')).toBeNull()

    // routeMarkdownHref tries doc-relative first and falls back to project root for non-explicit relative links
    const triedHrefs: string[] = []
    const opened: Array<{ rel: string; startLine?: number }> = []
    await routeMarkdownHref('src/core/paths.ts#L5', 'proj-1', {
      baseFileRelPath: 'docs/specs/01-foo.md',
      openExternal: vi.fn(),
      resolveWorkspaceLink: async (_pid, rawHref) => {
        triedHrefs.push(rawHref)
        if (rawHref === 'src/core/paths.ts#L5') {
          return { isWorkspaceFile: true, relPath: 'src/core/paths.ts', startLine: 5 }
        }
        return { isWorkspaceFile: false }
      },
      openFile: (rel, range) => {
        opened.push({ rel, startLine: range.startLine })
      }
    })
    expect(triedHrefs).toEqual(['docs/specs/src/core/paths.ts#L5', 'src/core/paths.ts#L5'])
    expect(opened).toEqual([{ rel: 'src/core/paths.ts', startLine: 5 }])

    const previewSrc = readRepoFile('src/renderer/components/workbench/ReadOnlyCodePreview.tsx')
    expect(previewSrc).toContain('applyPreviewJumpAndPulseRef.current(editorView, { requestMeasure: true })')
    expect(previewSrc).toContain('if (!isSourceView) {\n      setFindOpen(false)')
    expect(previewSrc).toMatch(/handleMarkdownLink\([\s\S]*?baseFileRelPath:\s*file\.relPath/)
    expect(previewSrc).toContain('无法打开文档链接：')
  })

  it('RV-082: RightWorkbench 与 VcsPanel 统一为打开预览/Diff 与刷新目录树补齐错误 Toast 捕获', () => {
    const fileTreeSrc = readRepoFile('src/renderer/components/workbench/VirtualizedFileTree.tsx')
    const syncSrc = readRepoFile('src/renderer/components/workbench/useWorkbenchSync.ts')
    const vcsSrc = readRepoFile('src/renderer/components/VcsPanel.tsx')

    expect(fileTreeSrc).toContain('刷新文件树失败：')
    expect(syncSrc).toContain('const safeOpenFilePreview = useCallback(')
    expect(syncSrc).toContain('const safeOpenDiffTab = useCallback(')
    expect(syncSrc).toContain('打开文件预览失败（')
    expect(syncSrc).toContain('打开 Diff 失败（')

    expect(vcsSrc).toContain('const handleOpenWorkingDiff = useCallback(')
    expect(vcsSrc).toContain('onOpenDiff={handleOpenWorkingDiff}')
    expect(vcsSrc).toContain('onOpenWorkingDiff={handleOpenWorkingDiff}')
  })
})

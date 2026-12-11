import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileContentResult, FileDiffView, VcsFileDiff } from '@shared/types'
import {
  computeMaxDraggablePaneWidth,
  formatAltShortcut,
  formatPrimaryShortcut,
  isMacPlatformHint,
  resolveGlobalShortcut,
  resolveTerminalToggleTransition,
  selectTitleBarPendingApprovals
} from '@renderer/utils/layoutClamp'
import {
  createToastStore,
  getToastRetentionPriority,
  MAX_TOAST_COUNT
} from '@renderer/utils/uiPrimitiveStores'
import { readRendererStyles } from './helpers/readRendererStyles'

async function createMockWorkbench(onRevealWorkbench: () => void) {
  // Load the real Web TS store at runtime so tsconfig.node.json stays decoupled from DOM/IPC modules.
  const storeModule = '@renderer/stores/workbenchStore'
  const { createWorkbenchStore } = await import(storeModule)

  const sampleContent: FileContentResult = {
    relPath: 'src/app.ts',
    absPath: 'D:/repo/src/app.ts',
    content: 'export const x = 1\n',
    encoding: 'utf8',
    lineEnding: 'LF',
    isBinary: false,
    truncated: false,
    lineCount: 1,
    mtimeMs: 0
  }
  const sampleDiff: FileDiffView = {
    relPath: 'src/app.ts',
    baselineSource: 'vcs',
    baselineState: 'snapshot',
    baselineContent: 'export const x = 1\n',
    diskContent: 'export const x = 2\n',
    baselineExists: true,
    diskExists: true,
    isBinary: false,
    canMutate: true,
    diskSha256: '',
    lineEnding: 'LF',
    hunks: [],
    totalHunkCount: 1,
    externalConflict: false,
    canUndo: false,
    diskMtimeMs: null
  }

  const deps = {
    listDirectory: vi.fn(async () => []),
    readProjectFile: vi.fn(async () => sampleContent),
    getFileDiff: vi.fn(async () => sampleDiff),
    getVcsKind: vi.fn(async () => 'git' as const),
    getVcsStatus: vi.fn(async () => []),
    getVcsLog: vi.fn(async () => []),
    getVcsCommitDiff: vi.fn(async () => []),
    getVcsBlame: vi.fn(async () => []),
    listTerminals: vi.fn(async () => []),
    createTerminal: vi.fn(async () => ({
      terminalId: 't1',
      projectId: 'p1',
      title: 'pwsh',
      cwd: 'D:/repo',
      shell: 'pwsh.exe',
      alive: true,
      createdAt: 0
    })),
    closeTerminal: vi.fn(async () => {})
  }

  return createWorkbenchStore(deps, { onRevealWorkbench })
}

describe('P6.1 Desktop Shell, Global Primitives, Focus Stack & Cross-Panel Linkage', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('ToastStore dual-pause (hover + focus) and priority-based eviction', () => {
    it('keeps a toast paused until BOTH hover and focus pause sources are released', () => {
      const store = createToastStore()
      const id = store
        .getState()
        .pushToast({ message: '测试双暂停', tone: 'info', durationMs: 4000 })

      vi.advanceTimersByTime(1000)
      store.getState().pauseToast(id, 'hover')
      expect(store.getState().toasts[0]?.paused).toBe(true)
      expect(store.getState().toasts[0]?.hoverPaused).toBe(true)
      expect(store.getState().toasts[0]?.focusPaused).toBe(false)
      expect(store.getState().toasts[0]?.remainingMs).toBe(3000)

      // Focusing inside the hovered toast must not subtract remaining time again
      vi.advanceTimersByTime(500)
      store.getState().pauseToast(id, 'focus')
      expect(store.getState().toasts[0]?.hoverPaused).toBe(true)
      expect(store.getState().toasts[0]?.focusPaused).toBe(true)
      expect(store.getState().toasts[0]?.remainingMs).toBe(3000)

      // Mouse leaving while focus remains inside must keep the toast paused
      store.getState().resumeToast(id, 'hover')
      expect(store.getState().toasts[0]?.paused).toBe(true)
      expect(store.getState().toasts[0]?.hoverPaused).toBe(false)
      expect(store.getState().toasts[0]?.focusPaused).toBe(true)

      vi.advanceTimersByTime(10_000)
      expect(store.getState().toasts).toHaveLength(1)

      // Releasing focus resumes countdown for exact remaining 3000ms
      store.getState().resumeToast(id, 'focus')
      expect(store.getState().toasts[0]?.paused).toBe(false)

      vi.advanceTimersByTime(2999)
      expect(store.getState().toasts).toHaveLength(1)

      vi.advanceTimersByTime(1)
      expect(store.getState().toasts).toHaveLength(0)
    })

    it('evicts actionless info/success toasts before warn/error or actionable toasts', () => {
      const store = createToastStore()
      const noop = () => {}

      expect(getToastRetentionPriority({ tone: 'info' })).toBeLessThan(
        getToastRetentionPriority({ tone: 'warn' })
      )
      expect(getToastRetentionPriority({ tone: 'success' })).toBeLessThan(
        getToastRetentionPriority({ tone: 'info', action: { label: '撤销', onClick: noop } })
      )
      expect(getToastRetentionPriority({ tone: 'warn' })).toBeLessThan(
        getToastRetentionPriority({ tone: 'error' })
      )

      store.getState().pushToast({ id: 'err-1', tone: 'error', message: '致命错误', durationMs: 6500 })
      store.getState().pushToast({
        id: 'act-1',
        tone: 'info',
        message: '可配置项',
        durationMs: 5000,
        action: { label: '去配置', onClick: noop }
      })
      store.getState().pushToast({ id: 'info-1', tone: 'info', message: '普通提示1', durationMs: 3000 })
      store
        .getState()
        .pushToast({ id: 'succ-1', tone: 'success', message: '成功提示1', durationMs: 3000 })

      // 5th toast must evict 'info-1' (oldest actionless info/success), preserving 'err-1' & 'act-1'
      store.getState().pushToast({ id: 'warn-1', tone: 'warn', message: '警告1', durationMs: 4500 })
      expect(store.getState().toasts).toHaveLength(MAX_TOAST_COUNT)
      expect(store.getState().toasts.map((t) => t.id)).toEqual([
        'err-1',
        'act-1',
        'succ-1',
        'warn-1'
      ])

      // 6th toast must evict 'succ-1' next
      store.getState().pushToast({ id: 'info-2', tone: 'info', message: '普通提示2', durationMs: 3000 })
      expect(store.getState().toasts.map((t) => t.id)).toEqual([
        'err-1',
        'act-1',
        'warn-1',
        'info-2'
      ])

      store.getState().clearToasts()
    })
  })

  describe('Modal-blocked global shortcuts, Alt panel navigation & Ctrl+` terminal state machine', () => {
    const base = {
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      repeat: false,
      inTerminal: false
    }

    it('blocks all global shortcuts when modalBlocked is true', () => {
      expect(resolveGlobalShortcut({ ...base, key: 'k', modalBlocked: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: 'b', modalBlocked: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: 'j', modalBlocked: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: '`', modalBlocked: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: ',', modalBlocked: true })).toBeNull()
      expect(
        resolveGlobalShortcut({
          ...base,
          ctrlKey: false,
          altKey: true,
          key: 'p',
          modalBlocked: true
        })
      ).toBeNull()
    })

    it('supports Alt+P and Alt+1/2/3 outside xterm while leaving xterm Alt keys untouched', () => {
      const altBase = {
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
        isComposing: false,
        repeat: false,
        inTerminal: false
      }

      expect(resolveGlobalShortcut({ ...altBase, key: 'p' })).toBe('toggle-plugin-dock')
      expect(resolveGlobalShortcut({ ...altBase, key: 'P' })).toBe('toggle-plugin-dock')
      expect(resolveGlobalShortcut({ ...altBase, key: '1' })).toBe('focus-workbench-files')
      expect(resolveGlobalShortcut({ ...altBase, key: '2' })).toBe('focus-workbench-vcs')
      expect(resolveGlobalShortcut({ ...altBase, key: '3' })).toBe('focus-workbench-terminal')
      expect(resolveGlobalShortcut({ ...altBase, key: '4' })).toBe('focus-workbench-diff')

      expect(resolveGlobalShortcut({ ...altBase, key: 'p', inTerminal: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...altBase, key: '1', inTerminal: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...altBase, key: '3', inTerminal: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...altBase, key: '4', inTerminal: true })).toBeNull()
    })

    it('transitions Ctrl+` directly to builtin:terminal or collapses when already focused on terminal', () => {
      expect(
        resolveTerminalToggleTransition({
          rightCollapsed: true,
          activeTabId: 'builtin:files',
          hasProject: true
        })
      ).toBe('open-terminal')

      expect(
        resolveTerminalToggleTransition({
          rightCollapsed: true,
          activeTabId: 'builtin:terminal',
          hasProject: true
        })
      ).toBe('open-terminal')

      expect(
        resolveTerminalToggleTransition({
          rightCollapsed: false,
          activeTabId: 'builtin:vcs',
          hasProject: true
        })
      ).toBe('open-terminal')

      expect(
        resolveTerminalToggleTransition({
          rightCollapsed: false,
          activeTabId: 'builtin:terminal',
          hasProject: true
        })
      ).toBe('collapse-right')

      expect(
        resolveTerminalToggleTransition({
          rightCollapsed: true,
          activeTabId: null,
          hasProject: false
        })
      ).toBe('expand-right')

      expect(
        resolveTerminalToggleTransition({
          rightCollapsed: false,
          activeTabId: null,
          hasProject: false
        })
      ).toBe('collapse-right')
    })

    it('formats platform-aware modifier hints for macOS vs Windows/Linux', () => {
      expect(isMacPlatformHint('MacIntel')).toBe(true)
      expect(isMacPlatformHint('Darwin')).toBe(true)
      expect(isMacPlatformHint('Win32')).toBe(false)

      expect(formatPrimaryShortcut('B', 'MacIntel')).toBe('⌘B')
      expect(formatPrimaryShortcut(',', 'Darwin')).toBe('⌘,')
      expect(formatPrimaryShortcut('B', 'Win32')).toBe('Ctrl+B')
      expect(formatAltShortcut('P', 'MacIntel')).toBe('⌥P')
      expect(formatAltShortcut('P', 'Windows NT 10.0')).toBe('Alt+P')
    })

    it('clamps narrow-viewport draggable pane budgets to prevent dirty oversized persistence', () => {
      const narrowPluginMax = computeMaxDraggablePaneWidth({
        pane: 'plugin',
        viewportWidth: 1080,
        leftWidth: 268,
        rightWidth: 460,
        leftCollapsed: false,
        rightCollapsed: false,
        pluginDockExpanded: true,
        pluginDockWidth: 360,
        hasPluginDockResizer: true,
        minWidth: 240,
        maxWidth: 720
      })
      expect(narrowPluginMax).toBe(240)

      const widePluginMax = computeMaxDraggablePaneWidth({
        pane: 'plugin',
        viewportWidth: 1920,
        leftWidth: 268,
        rightWidth: 460,
        leftCollapsed: false,
        rightCollapsed: false,
        pluginDockExpanded: true,
        pluginDockWidth: 360,
        hasPluginDockResizer: true,
        minWidth: 240,
        maxWidth: 720
      })
      expect(widePluginMax).toBe(720)
    })
  })

  describe('TitleBar pending approval capsule selector', () => {
    const sessions = [
      { id: 's1', projectId: 'p1', title: '当前对话', status: 'idle' },
      { id: 's2', projectId: 'p2', title: '后台待审批', status: 'waiting-approval' },
      { id: 's3', projectId: 'p2', title: '已归档审批', status: 'waiting-approval', archived: true }
    ]

    it('shows background pending approvals and ignores archived sessions', () => {
      const res = selectTitleBarPendingApprovals({
        sessions,
        approvalsBySession: { s2: [{ id: 'a1' }, { id: 'a2' }] },
        activeSessionId: 's1',
        leftCollapsed: false
      })
      expect(res.visible).toBe(true)
      expect(res.totalCount).toBe(2)
      expect(res.targetSessionId).toBe('s2')
      expect(res.targetProjectId).toBe('p2')
    })

    it('hides capsule when only active session needs approval and left sidebar is expanded, but shows when collapsed', () => {
      const expanded = selectTitleBarPendingApprovals({
        sessions,
        approvalsBySession: {},
        activeSessionId: 's2',
        leftCollapsed: false
      })
      expect(expanded.visible).toBe(false)

      const collapsed = selectTitleBarPendingApprovals({
        sessions,
        approvalsBySession: {},
        activeSessionId: 's2',
        leftCollapsed: true
      })
      expect(collapsed.visible).toBe(true)
      expect(collapsed.totalCount).toBe(1)
      expect(collapsed.targetSessionId).toBe('s2')
    })
  })

  describe('ensureRightVisible workbench linkage (explicit open vs silent background refresh)', () => {
    it('reveals workbench on explicit file/diff/commit/history opens and never on background refreshes', async () => {
      const onRevealWorkbench = vi.fn()
      const store = await createMockWorkbench(onRevealWorkbench)

      await store.getState().openFilePreview('p1', 'src/app.ts', { startLine: 1 })
      expect(onRevealWorkbench).toHaveBeenCalledTimes(1)

      await store.getState().openDiffTab('p1', 'src/app.ts', { source: 'vcs' })
      expect(onRevealWorkbench).toHaveBeenCalledTimes(2)

      const commitDiff: VcsFileDiff = {
        relPath: 'src/app.ts',
        status: 'modified',
        oldContent: 'old',
        newContent: 'new'
      }
      store.getState().openCommitFileDiffTab('p1', 'abcdef123456', commitDiff)
      expect(onRevealWorkbench).toHaveBeenCalledTimes(3)

      await store.getState().loadFileHistoryAndBlame('p1', 'src/app.ts')
      expect(onRevealWorkbench).toHaveBeenCalledTimes(4)

      // Silent/background refreshes must NOT auto-expand a collapsed workbench
      await store.getState().loadDirectory('p1', '')
      await store.getState().refreshDirectoryTree('p1')
      await store.getState().refreshVcs('p1')
      await store.getState().refreshDiffTab('p1', 'src/app.ts', { source: 'vcs' })
      await store.getState().rehydratePreviewTab('p1', 'preview:src/app.ts')
      await store.getState().rehydrateDiffTab('p1', 'diff:src/app.ts')
      await store.getState().refreshTerminals('p1')

      expect(onRevealWorkbench).toHaveBeenCalledTimes(4)
    })
  })

  describe('P6.1 structural & accessibility wiring regressions', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8')

    it('verifies ModalShell Portal/dual-effect, ConfirmDialogHost alertdialog/details, ToastHost aria-live & ContextMenuHost focus guards', () => {
      const modalSrc = read('src/renderer/components/ModalShell.tsx')
      const confirmSrc = read('src/renderer/components/ConfirmDialogHost.tsx')
      const toastSrc = read('src/renderer/components/ToastHost.tsx')
      const menuSrc = read('src/renderer/components/ContextMenuHost.tsx')
      const menuStoreSrc = read('src/renderer/stores/contextMenuStore.ts')
      const stylesCss = readRendererStyles()

      expect(modalSrc).toContain('createPortal')
      expect(modalSrc).toContain('focusResetKey')
      expect(modalSrc).toContain('getClientRects')

      expect(confirmSrc).toContain('focusResetKey={active?.id}')
      expect(confirmSrc).toContain("role={isDanger ? 'alertdialog' : 'dialog'}")
      expect(confirmSrc).toContain('tabIndex={0}')

      expect(toastSrc).not.toContain('if (toasts.length === 0) return null')
      expect(toastSrc).toContain('e.relatedTarget')
      expect(toastSrc).toContain("pauseToast(toast.id, 'hover')")
      expect(toastSrc).toContain("pauseToast(toast.id, 'focus')")

      expect(menuSrc).toContain('skipFocusRestoreRef.current = true')
      expect(menuSrc).toContain("e.key === 'Tab'")
      expect(menuSrc).toContain('aria-activedescendant')
      expect(menuStoreSrc).not.toContain('ideToast:')
      expect(menuStoreSrc).not.toContain('toastTimer')

      expect(stylesCss).not.toContain('.ide-toast')
      expect(stylesCss).toContain('.mobile-shell ~ .toast-host')
      expect(stylesCss).toContain('.pane-resizer::before')
      expect(stylesCss).toContain('.app-titlebar .breadcrumb-session')
      expect(stylesCss).toContain('.titlebar-approval-pill')
    })

    it('verifies App shared global hosts, workbench ensureRightVisible wiring, TitleBar approval/plugin controls & GlobalPluginDock resizer ARIA', () => {
      const appSrc = read('src/renderer/App.tsx')
      const workbenchSrc = read('src/renderer/stores/workbenchStore.ts')
      const titleBarSrc = read('src/renderer/components/TitleBar.tsx')
      const dockSrc = read('src/renderer/components/GlobalPluginDock.tsx')

      expect(appSrc).toContain('sharedGlobalHosts')
      expect(appSrc).toContain('hasBlockingModalOpen')
      expect(appSrc).toContain('resolveTerminalToggleTransition')
      expect(appSrc).toContain('computeMaxDraggablePaneWidth')

      expect(workbenchSrc).toContain('useLayoutStore.getState().ensureRightVisible()')

      expect(titleBarSrc).toContain('selectTitleBarPendingApprovals')
      expect(titleBarSrc).toContain('titlebar-approval-pill')
      expect(titleBarSrc).toContain('formatPrimaryShortcut')
      expect(titleBarSrc).toContain('formatAltShortcut')

      expect(dockSrc).toContain('role="separator"')
      expect(dockSrc).toContain('handlePluginResizerKeyDown')
      expect(dockSrc).toContain('computeMaxDraggablePaneWidth')
    })
  })
})

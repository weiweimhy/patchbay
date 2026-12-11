import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  computeFlippedMenuPosition,
  computeSubmenuPosition,
  findFirstEnabledIndex,
  findLastEnabledIndex,
  getNextEnabledIndex
} from '@renderer/utils/contextMenuHelpers'
import {
  CENTER_MIN_WIDTH,
  computeEffectivePaneWidths,
  computeMaxDraggablePaneWidth,
  computeResizerKeyAction,
  detectTitleBarPlatformMode,
  RESIZER_KEY_SHIFT_STEP,
  RESIZER_KEY_STEP,
  resolveGlobalShortcut,
  RIGHT_SOFT_MIN_WIDTH
} from '@renderer/utils/layoutClamp'
import { PLUGIN_DOCK_RAIL_WIDTH } from '@renderer/utils/pluginDockHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

describe('P5.2 Four-Zone Layout Clamp, TitleBar, Shortcuts & ContextMenuHost', () => {
  describe('computeEffectivePaneWidths (anti-clipping 4-zone layout algorithm)', () => {
    it('keeps center >= 320px, rail visible, and total <= viewportWidth across 1024, 1080, 1280, and 1920 viewports', () => {
      const cases = [
        { name: '1024 collapsed dock', viewportWidth: 1024, pluginDockExpanded: false },
        { name: '1024 expanded dock', viewportWidth: 1024, pluginDockExpanded: true },
        { name: '1080 min window collapsed dock', viewportWidth: 1080, pluginDockExpanded: false },
        { name: '1080 min window expanded dock', viewportWidth: 1080, pluginDockExpanded: true },
        { name: '1280 collapsed dock', viewportWidth: 1280, pluginDockExpanded: false },
        { name: '1280 expanded dock', viewportWidth: 1280, pluginDockExpanded: true },
        { name: '1920 expanded dock', viewportWidth: 1920, pluginDockExpanded: true }
      ] as const

      for (const tc of cases) {
        const res = computeEffectivePaneWidths({
          viewportWidth: tc.viewportWidth,
          leftWidth: 268,
          rightWidth: 460,
          leftCollapsed: false,
          rightCollapsed: false,
          pluginDockExpanded: tc.pluginDockExpanded,
          pluginDockWidth: 360
        })

        expect(res.centerWidth, `${tc.name}: centerWidth`).toBeGreaterThanOrEqual(CENTER_MIN_WIDTH)
        expect(res.railWidth, `${tc.name}: railWidth`).toBe(PLUGIN_DOCK_RAIL_WIDTH)
        expect(res.totalWidth, `${tc.name}: totalWidth`).toBeLessThanOrEqual(tc.viewportWidth)
      }
    })

    it('compresses in strict priority order: pluginDock -> right -> left without mutating inputs', () => {
      const input = {
        viewportWidth: 1280,
        leftWidth: 268,
        rightWidth: 460,
        leftCollapsed: false,
        rightCollapsed: false,
        pluginDockExpanded: true,
        pluginDockWidth: 360
      }

      // 1280 - 54 (chrome) - 320 (center) = 906 available for sides; desired = 1088 -> deficit 182
      // Priority 1: pluginDock shrinks 360 -> 240 (reclaims 120, deficit 62)
      // Priority 2: right shrinks 460 -> 398 (reclaims 62, deficit 0)
      // Priority 3: left stays untouched at 268
      const res1280 = computeEffectivePaneWidths(input)
      expect(res1280.compressed).toBe(true)
      expect(res1280.pluginDockWidth).toBe(240)
      expect(res1280.rightWidth).toBe(398)
      expect(res1280.leftWidth).toBe(268)
      expect(res1280.centerWidth).toBe(320)
      expect(res1280.totalWidth).toBe(1280)

      // Input preferences remain untouched
      expect(input.leftWidth).toBe(268)
      expect(input.rightWidth).toBe(460)
      expect(input.pluginDockWidth).toBe(360)

      // At 1280 with plugin dock collapsed, all preferred widths fit with zero compression
      const res1280Collapsed = computeEffectivePaneWidths({
        ...input,
        pluginDockExpanded: false
      })
      expect(res1280Collapsed.compressed).toBe(false)
      expect(res1280Collapsed.leftWidth).toBe(268)
      expect(res1280Collapsed.rightWidth).toBe(460)
      expect(res1280Collapsed.pluginDockWidth).toBe(0)
      expect(res1280Collapsed.centerWidth).toBeGreaterThan(CENTER_MIN_WIDTH)
    })

    it('handles extreme max user widths at minimum Electron window width (1080px)', () => {
      const res = computeEffectivePaneWidths({
        viewportWidth: 1080,
        leftWidth: 420,
        rightWidth: 860,
        leftCollapsed: false,
        rightCollapsed: false,
        pluginDockExpanded: true,
        pluginDockWidth: 720
      })

      expect(res.centerWidth).toBeGreaterThanOrEqual(CENTER_MIN_WIDTH)
      expect(res.railWidth).toBe(PLUGIN_DOCK_RAIL_WIDTH)
      expect(res.totalWidth).toBeLessThanOrEqual(1080)
      expect(res.compressed).toBe(true)
    })

    it('leaves all preferred widths uncompressed on spacious desktop viewports (1920px)', () => {
      const res = computeEffectivePaneWidths({
        viewportWidth: 1920,
        leftWidth: 300,
        rightWidth: 500,
        leftCollapsed: false,
        rightCollapsed: false,
        pluginDockExpanded: true,
        pluginDockWidth: 360
      })

      expect(res.compressed).toBe(false)
      expect(res.leftWidth).toBe(300)
      expect(res.rightWidth).toBe(500)
      expect(res.pluginDockWidth).toBe(360)
      expect(res.centerWidth).toBe(1920 - res.chromeWidth - 300 - 500 - 360)
      expect(res.totalWidth).toBe(1920)
    })

    it('allows right workbench width to grow beyond 860px up to full available viewport budget without dead drag zone', () => {
      const baseInput = {
        viewportWidth: 1920,
        leftWidth: 268,
        rightWidth: 460,
        leftCollapsed: false,
        rightCollapsed: false,
        pluginDockExpanded: false,
        pluginDockWidth: 360,
        pluginRailVisible: true
      }

      const maxRightOpen = computeMaxDraggablePaneWidth({
        ...baseInput,
        pane: 'right',
        minWidth: RIGHT_SOFT_MIN_WIDTH
      })
      // 1920 - 49 (chrome) - 320 (center) - 268 (left) = 1283
      expect(maxRightOpen).toBe(1283)

      const renderedAtMax = computeEffectivePaneWidths({
        ...baseInput,
        rightWidth: maxRightOpen
      })
      expect(renderedAtMax.rightWidth).toBe(maxRightOpen)
      expect(renderedAtMax.centerWidth).toBe(CENTER_MIN_WIDTH)
      expect(renderedAtMax.totalWidth).toBe(1920)

      // With left sidebar collapsed on a 2560px display, right panel can expand even wider
      const maxRightWide = computeMaxDraggablePaneWidth({
        ...baseInput,
        viewportWidth: 2560,
        leftCollapsed: true,
        pane: 'right',
        minWidth: RIGHT_SOFT_MIN_WIDTH
      })
      // 2560 - 48 (chrome without left resizer) - 320 (center) = 2192
      expect(maxRightWide).toBe(2192)

      // layoutStore and App must not enforce a static RIGHT_MAX_WIDTH ceiling
      const layoutStoreSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/stores/layoutStore.ts'),
        'utf8'
      )
      const appSrc = fs.readFileSync(path.resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')
      expect(layoutStoreSrc).not.toContain('RIGHT_MAX_WIDTH')
      expect(appSrc).not.toContain('RIGHT_MAX_WIDTH')
    })
  })

  describe('TitleBar platform insets, global shortcuts & resizer keyboard math', () => {
    it('detects platform-specific title bar inset modes', () => {
      expect(detectTitleBarPlatformMode(true, 'Win32')).toBe('win-overlay')
      expect(detectTitleBarPlatformMode(true, 'Windows NT 10.0')).toBe('win-overlay')
      expect(detectTitleBarPlatformMode(true, 'MacIntel')).toBe('mac-inset')
      expect(detectTitleBarPlatformMode(true, 'Darwin')).toBe('mac-inset')
      expect(detectTitleBarPlatformMode(true, 'Linux x86_64')).toBe('standard')
      expect(detectTitleBarPlatformMode(false, 'Win32')).toBe('standard')
      expect(detectTitleBarPlatformMode(false, 'MacIntel')).toBe('standard')
    })

    it('guards global shortcuts against IME composing, key repeat, and xterm terminal focus', () => {
      const base = {
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        repeat: false,
        inTerminal: false
      }

      expect(resolveGlobalShortcut({ ...base, key: 'b' })).toBe('toggle-left')
      expect(resolveGlobalShortcut({ ...base, key: 'k' })).toBe('focus-sidebar-search')
      expect(resolveGlobalShortcut({ ...base, key: 'j' })).toBe('toggle-right')
      expect(resolveGlobalShortcut({ ...base, key: '`' })).toBe('toggle-right')
      expect(resolveGlobalShortcut({ ...base, key: ',' })).toBe('open-settings')

      // IME composing & key repeat must be ignored
      expect(resolveGlobalShortcut({ ...base, key: 'b', isComposing: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: 'k', repeat: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: 'Process' })).toBeNull()

      // Inside xterm, Ctrl+B and Ctrl+K are NOT hijacked; Ctrl+, and Ctrl+J remain available
      expect(resolveGlobalShortcut({ ...base, key: 'b', inTerminal: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: 'k', inTerminal: true })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, key: ',', inTerminal: true })).toBe('open-settings')
      expect(resolveGlobalShortcut({ ...base, key: 'j', inTerminal: true })).toBe('toggle-right')
    })

    it('computes keyboard step deltas and Home reset for left/right pane resizers', () => {
      expect(computeResizerKeyAction('left', 'ArrowRight', false)).toEqual({
        type: 'delta',
        delta: RESIZER_KEY_STEP
      })
      expect(computeResizerKeyAction('left', 'ArrowLeft', true)).toEqual({
        type: 'delta',
        delta: -RESIZER_KEY_SHIFT_STEP
      })
      expect(computeResizerKeyAction('right', 'ArrowLeft', false)).toEqual({
        type: 'delta',
        delta: RESIZER_KEY_STEP
      })
      expect(computeResizerKeyAction('right', 'ArrowRight', true)).toEqual({
        type: 'delta',
        delta: -RESIZER_KEY_SHIFT_STEP
      })
      expect(computeResizerKeyAction('left', 'Home', false)).toEqual({ type: 'reset' })
      expect(computeResizerKeyAction('right', 'Home', false)).toEqual({ type: 'reset' })
      expect(computeResizerKeyAction('left', 'Enter', false)).toBeNull()
    })
  })

  describe('ContextMenuHost keyboard navigation & edge-flipping helpers', () => {
    it('skips disabled items cleanly on ArrowDown/ArrowUp/Home/End and wraps around', () => {
      const items = [
        { disabled: true }, // 0
        { disabled: false }, // 1
        { disabled: true }, // 2
        { disabled: false }, // 3
        { disabled: true } // 4
      ]

      expect(findFirstEnabledIndex(items)).toBe(1)
      expect(findLastEnabledIndex(items)).toBe(3)

      // Starting from -1
      expect(getNextEnabledIndex(items, -1, 1)).toBe(1)
      expect(getNextEnabledIndex(items, -1, -1)).toBe(3)

      // Stepping down skips index 2, then wraps skipping 4 and 0
      expect(getNextEnabledIndex(items, 1, 1)).toBe(3)
      expect(getNextEnabledIndex(items, 3, 1)).toBe(1)

      // Stepping up skips index 2, then wraps skipping 0 and 4
      expect(getNextEnabledIndex(items, 3, -1)).toBe(1)
      expect(getNextEnabledIndex(items, 1, -1)).toBe(3)

      // All-disabled or empty menus return -1
      expect(getNextEnabledIndex([{ disabled: true }, { disabled: true }], -1, 1)).toBe(-1)
      expect(getNextEnabledIndex([], -1, 1)).toBe(-1)
    })

    it('flips menu left/up near viewport edges and clamps tall menus within padding', () => {
      // Spacious middle area: no flip
      expect(computeFlippedMenuPosition(200, 150, 220, 180, 1280, 800)).toEqual({
        left: 200,
        top: 150,
        flippedX: false,
        flippedY: false
      })

      // Near bottom-right corner: flips left and up cleanly
      const flipped = computeFlippedMenuPosition(1200, 760, 220, 180, 1280, 800)
      expect(flipped.flippedX).toBe(true)
      expect(flipped.flippedY).toBe(true)
      expect(flipped.left).toBe(980)
      expect(flipped.top).toBe(580)

      // Very tall menu clamps to top padding
      const tall = computeFlippedMenuPosition(100, 500, 240, 900, 1280, 720)
      expect(tall.top).toBe(8)
    })

    it('flips submenu to the left and upward when parent sits near viewport edges', () => {
      const rightSideParent = { left: 1040, right: 1260, top: 680, bottom: 712 }
      const sub = computeSubmenuPosition(rightSideParent, 200, 180, 1280, 760)
      expect(sub.flippedX).toBe(true)
      expect(sub.flippedY).toBe(true)
      expect(sub.left).toBeLessThanOrEqual(rightSideParent.left)
      expect(sub.top + 180).toBeLessThanOrEqual(760 - 8)
    })
  })

  describe('Desktop shell structural & CSS regressions', () => {
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')
    const titleBarSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/TitleBar.tsx'),
      'utf8'
    )
    const dockSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/GlobalPluginDock.tsx'),
      'utf8'
    )
    const contextMenuSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/ContextMenuHost.tsx'),
      'utf8'
    )
    const stylesCss = readRendererStyles()

    it('renders TitleBar strictly above RemoteHostStatusBar and app-shell inside app-frame', () => {
      const frameIdx = appSrc.indexOf('<div className={`app-frame')
      const titleBarIdx = appSrc.indexOf('<TitleBar />')
      const remoteBarIdx = appSrc.indexOf('<RemoteHostStatusBar')
      const appShellIdx = appSrc.indexOf('<main')

      expect(frameIdx).toBeGreaterThan(-1)
      expect(titleBarIdx).toBeGreaterThan(frameIdx)
      expect(remoteBarIdx).toBeGreaterThan(titleBarIdx)
      expect(appShellIdx).toBeGreaterThan(remoteBarIdx)
      expect(appSrc).not.toContain('remote-desktop-wrapper')
      expect(appSrc).toContain('<RightWorkbench />')
      const statusBarIdx = appSrc.indexOf('<StatusBar />')
      expect(statusBarIdx).toBeGreaterThan(appShellIdx)
    })

    it('wires global isResizing, window blur fallback, webview pointer-events protection & resizer accessibility', () => {
      expect(appSrc).toContain("window.addEventListener('blur'")
      expect(appSrc).toContain('onDoubleClick={resetLeftWidth}')
      expect(appSrc).toContain('onDoubleClick={resetRightWidth}')
      expect(appSrc).toContain('aria-valuenow={effectiveLayout.leftWidth}')
      expect(appSrc).toContain('aria-valuenow={effectiveLayout.rightWidth}')
      expect(appSrc).toContain('resolveGlobalShortcut(')
      expect(dockSrc).toContain('setGlobalResizing(true)')
      expect(dockSrc).toContain("window.addEventListener('blur'")

      expect(stylesCss).toContain('.app-frame.is-resizing webview')
      expect(stylesCss).toContain('.app-frame.is-resizing iframe')
      expect(stylesCss).toContain('.app-titlebar.platform-win-overlay')
      expect(stylesCss).toContain('.app-titlebar.platform-mac-inset')
      expect(stylesCss).toContain('max-height: calc(100vh - 16px);')
      expect(stylesCss).not.toContain('max-width: 180px;')
      expect(stylesCss).not.toContain('max-width: 320px;')
    })

    it('wires TitleBar aria-labels/copy-path and ContextMenuHost keyboard/submenu/scroll-dismiss', () => {
      expect(titleBarSrc).toContain('detectTitleBarPlatformMode')
      expect(titleBarSrc).toContain('aria-label=')
      expect(titleBarSrc).toContain('pushToast(')

      expect(contextMenuSrc).toContain("e.key === 'ArrowDown'")
      expect(contextMenuSrc).toContain("e.key === 'ArrowUp'")
      expect(contextMenuSrc).toContain("e.key === 'Home'")
      expect(contextMenuSrc).toContain("e.key === 'End'")
      expect(contextMenuSrc).toContain("window.addEventListener('scroll', onScroll, true)")
      expect(contextMenuSrc).toContain('context-submenu')
      expect(contextMenuSrc).toContain('pushModalEscape')
    })

    it('declutters TitleBar to layout controls and delegates execution context & global utilities to PromptComposer cap, ChatHeader overflow menu & StatusBar', () => {
      const statusBarSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/StatusBar.tsx'),
        'utf8'
      )
      const chatPaneSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
        'utf8'
      )
      const composerSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/PromptComposer.tsx'),
        'utf8'
      )

      expect(titleBarSrc).not.toContain('BarChart3')
      expect(titleBarSrc).not.toContain('BellOff')
      expect(titleBarSrc).not.toContain('setSettingsOpen')
      expect(titleBarSrc).toContain('PanelRight')
      expect(titleBarSrc).toContain('Plug')

      expect(statusBarSrc).toContain('app-statusbar')
      expect(statusBarSrc).toContain('openConnectView')
      expect(statusBarSrc).toContain("openSettingsTab('usage')")
      expect(statusBarSrc).toContain('statusbar-dnd-btn')
      expect(statusBarSrc).toContain('setSettingsOpen(true)')

      expect(chatPaneSrc).not.toContain('chat-more-menu')
      expect(chatPaneSrc).not.toContain('MoreHorizontal')
      expect(composerSrc).toContain('composer-context-cap')
      expect(composerSrc).toContain('composer-frame')
    })

    it('declares all ChatPane hooks before the empty-session early return to avoid hook-order crash on creating/switching sessions', () => {
      const chatPaneSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
        'utf8'
      )
      const earlyReturnMarker = 'if (!activeSession) {\n    return (\n      <HomeStage'
      const earlyReturnIdx = chatPaneSrc.replace(/\r\n/g, '\n').indexOf(earlyReturnMarker)
      expect(earlyReturnIdx).toBeGreaterThan(-1)

      const afterEarlyReturn = chatPaneSrc.replace(/\r\n/g, '\n').slice(earlyReturnIdx)
      const hookCallMatches = afterEarlyReturn.match(
        /\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore)\s*\(/g
      )
      expect(hookCallMatches).toBeNull()
    })
  })
})

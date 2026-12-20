import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/08-vcs-terminal.css'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowDownToLine,
  ChevronDown,
  ChevronUp,
  Eraser,
  Plus,
  RotateCw,
  Search,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TerminalEvent } from '@shared/events'
import {
  DEFAULT_SHORTCUT_SETTINGS,
  formatShortcutDisplay,
  formatTabIndexModifierLabel,
  resolveTabIndexTarget,
  sanitizeShortcutSettings,
  stepCyclicIndex,
  type ShortcutSettings
} from '@shared/shortcuts'
import type { TerminalTabInfo } from '@shared/types'
import { openExternalHref } from '../hooks/markdownLink'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { getCurrentDomTheme, observeDomTheme } from '../utils/domTheme'
import { copyToClipboard } from '../utils/clipboard'
import { getBrowserStorage } from '../utils/browserStorage'
import { hasBlockingModalOpen as checkBlockingModalOpen } from '../utils/modalOverlay'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { TERMINAL_SCROLLBACK_LIMIT } from '../utils/outputTrim'
import { createTerminalWebLinkProvider } from '../utils/terminalLinkHelpers'
import {
  clearGlobalTerminalBuffers,
  clearTerminalReplayBuffer,
  dispatchGlobalTerminalEvent,
  getTerminalReplayBuffer,
  liveTerminalListeners,
  terminalBuffers
} from '../utils/terminalEventBus'
import {
  clampTerminalFontSize,
  loadPersistedTerminalFontSize,
  resolveTerminalDisplayTitle,
  sanitizeTerminalOscTitle,
  savePersistedTerminalFontSize,
  searchTerminalBufferLines,
  stepTerminalMatchIndex,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_OSC_FULL_TITLE_MAX_LEN,
  TERMINAL_OSC_TITLE_MAX_LEN,
  type TerminalSearchMatch
} from '../utils/vcsUiHelpers'
import {
  resolveNativeTerminalKeyAction,
  resolveWorkbenchSubTabAction
} from '../utils/workbenchShortcuts'
import {
  countLinkedWorktrees,
  findWorktreeByPath,
  resolveTerminalWorktreeInfo
} from '../utils/worktreeHelpers'

interface TerminalPanelProps {
  projectId: string
  visible?: boolean
  activateNonce?: number
}

interface TerminalHandle {
  clear(): void
  selectAll(): void
  scrollToBottom(): void
  scrollToTop(): void
  scrollLines(delta: number): void
  scrollPages(delta: number): void
  focus(): void
  searchMatches(query: string, caseSensitive: boolean): TerminalSearchMatch[]
  selectMatch(match: TerminalSearchMatch | null): void
}

// Obsidian-aligned 16-color ANSI palette (brightBlack tuned for legible dim comments/hints)
const OBSIDIAN_XTERM_THEME = {
  background: '#0b0c0f',
  foreground: '#e5e7eb',
  cursor: '#4f8cff',
  cursorAccent: '#0b0c0f',
  selectionBackground: 'rgba(79, 140, 255, 0.28)',
  selectionInactiveBackground: 'rgba(79, 140, 255, 0.16)',
  black: '#1f2430',
  red: '#f87171',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e5e7eb',
  brightBlack: '#6e7685',
  brightRed: '#fca5a5',
  brightGreen: '#6ee7b7',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f8fafc'
} as const

const LIGHT_XTERM_THEME = {
  background: '#f4f6f9',
  foreground: '#0f172a',
  cursor: '#2563eb',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(37, 99, 235, 0.2)',
  selectionInactiveBackground: 'rgba(37, 99, 235, 0.12)',
  black: '#0f172a',
  red: '#b91c1c',
  green: '#047857',
  yellow: '#a16207',
  blue: '#1d4ed8',
  magenta: '#6d28d9',
  cyan: '#0e7490',
  white: '#475569',
  brightBlack: '#64748b',
  brightRed: '#dc2626',
  brightGreen: '#059669',
  brightYellow: '#b45309',
  brightBlue: '#2563eb',
  brightMagenta: '#7c3aed',
  brightCyan: '#0284c7',
  brightWhite: '#0f172a'
} as const

function resolveXtermTheme(mode: 'dark' | 'light') {
  return mode === 'light' ? LIGHT_XTERM_THEME : OBSIDIAN_XTERM_THEME
}

function resolveXtermMinContrast(mode: 'dark' | 'light'): number {
  return mode === 'light' ? 4.5 : 1
}

const EMPTY_TERMINALS: TerminalTabInfo[] = []
const EMPTY_EXIT_CODES: Record<string, number> = {}
const EMPTY_TITLE_OVERRIDES: Record<string, string> = {}

export {
  clearGlobalTerminalBuffers,
  clearTerminalReplayBuffer,
  dispatchGlobalTerminalEvent,
  getTerminalReplayBuffer
}

function hasBlockingModalOpen(): boolean {
  return checkBlockingModalOpen({ checkEscapeStack: false })
}

interface TerminalSessionHostProps {
  terminal: TerminalTabInfo
  displayTitle: string
  isActive: boolean
  visible: boolean
  fontSize: number
  shortcuts: ShortcutSettings
  registerHandle: (terminalId: string, handle: TerminalHandle | null) => void
  onRequestFind: () => void
  onAdjustFontSize: (op: 'in' | 'out' | 'reset') => void
  onOscTitleChange: (terminalId: string, oscTitle: string, fullOscTitle: string) => void
}

const TerminalSessionHost: React.FC<TerminalSessionHostProps> = ({
  terminal,
  displayTitle,
  isActive,
  visible,
  fontSize,
  shortcuts,
  registerHandle,
  onRequestFind,
  onAdjustFontSize,
  onOscTitleChange
}) => {
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const xtermRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const scheduleFitRef = useRef<(() => void) | null>(null)
  const initialFontSizeRef = useRef(fontSize)
  initialFontSizeRef.current = fontSize
  const aliveRef = useRef(terminal.alive)
  aliveRef.current = terminal.alive
  const shortcutsRef = useRef(shortcuts)
  shortcutsRef.current = shortcuts
  const onRequestFindRef = useRef(onRequestFind)
  onRequestFindRef.current = onRequestFind
  const onAdjustFontSizeRef = useRef(onAdjustFontSize)
  onAdjustFontSizeRef.current = onAdjustFontSize
  const onOscTitleChangeRef = useRef(onOscTitleChange)
  onOscTitleChangeRef.current = onOscTitleChange

  const copySelection = useCallback((term: Terminal) => {
    if (xtermRef.current !== term) return
    const selected = term.getSelection()
    if (!selected) return
    void copyToClipboard(selected)
      .then((ok) => {
        if (ok) {
          if (xtermRef.current === term) {
            try {
              term.clearSelection()
            } catch {
              // Ignore if xterm disposed concurrently
            }
          }
        } else {
          pushToast({ message: '复制终端选区失败', tone: 'error', durationMs: 2400 })
        }
      })
      .catch(() => {
        pushToast({ message: '复制终端选区失败', tone: 'error', durationMs: 2400 })
      })
  }, [])

  const pasteClipboard = useCallback((term: Terminal) => {
    if (!aliveRef.current || xtermRef.current !== term) return
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (text && aliveRef.current && xtermRef.current === term) {
          try {
            term.paste(text)
          } catch {
            // Ignore if xterm disposed concurrently
          }
        }
      })
      .catch(() => {
        pushToast({ message: '读取剪贴板粘贴到终端失败', tone: 'error', durationMs: 2400 })
      })
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const initialAlive = aliveRef.current
    const initialThemeMode = getCurrentDomTheme()
    const term = new Terminal({
      cursorBlink: initialAlive,
      disableStdin: !initialAlive,
      scrollback: TERMINAL_SCROLLBACK_LIMIT,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
      fontSize: initialFontSizeRef.current,
      lineHeight: 1.35,
      minimumContrastRatio: resolveXtermMinContrast(initialThemeMode),
      theme: resolveXtermTheme(initialThemeMode)
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    const webLinkDisp = term.registerLinkProvider(
      createTerminalWebLinkProvider(term, (url) => {
        openExternalHref(url)
      })
    )
    term.open(container)
    xtermRef.current = term
    fitAddonRef.current = fitAddon

    const clearTerminalAndBuffer = () => {
      terminalBuffers.clearContent(terminal.terminalId)
      term.clear()
    }

    registerHandle(terminal.terminalId, {
      clear: clearTerminalAndBuffer,
      selectAll: () => term.selectAll(),
      scrollToBottom: () => term.scrollToBottom(),
      scrollToTop: () => term.scrollToTop(),
      scrollLines: (delta: number) => term.scrollLines(delta),
      scrollPages: (delta: number) => term.scrollPages(delta),
      focus: () => term.focus(),
      searchMatches: (query: string, caseSensitive: boolean) =>
        searchTerminalBufferLines(term.buffer.active, query, { caseSensitive }),
      selectMatch: (match: TerminalSearchMatch | null) => {
        if (!match) {
          term.clearSelection()
          return
        }
        term.select(match.startCol, match.lineIndex, match.length)
        const targetTop = Math.max(0, match.lineIndex - Math.floor(Math.max(1, term.rows) / 2))
        term.scrollToLine(targetTop)
      }
    })

    // Native terminal clipboard, viewport scrolling, search, zoom & configurable shortcut handling:
    // - Ctrl+C copies when selection exists, otherwise sends SIGINT (\x03)
    // - Ctrl+Shift+C / Ctrl+Insert copies when selection exists and NEVER falls through to SIGINT
    // - Ctrl+V / Ctrl+Shift+V / Shift+Insert pastes clipboard
    // - Ctrl+Shift+ArrowUp/Down/PageUp/PageDown/Home/End scrolls terminal viewport natively
    // - Ctrl+F / Ctrl+Shift+F opens lightweight terminal output search (blocked if a modal is open)
    // - Ctrl+0 / Ctrl+= / Ctrl+- resets or adjusts terminal font size
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === 'keydown' && ev.defaultPrevented) {
        return false
      }
      const action = resolveNativeTerminalKeyAction({
        shortcuts: shortcutsRef.current,
        event: {
          type: ev.type,
          key: ev.key,
          code: ev.code,
          ctrlKey: ev.ctrlKey,
          metaKey: ev.metaKey,
          shiftKey: ev.shiftKey,
          altKey: ev.altKey,
          isComposing: ev.isComposing,
          keyCode: ev.keyCode,
          repeat: ev.repeat
        },
        hasSelection: term.hasSelection(),
        hasBlockingModal: hasBlockingModalOpen(),
        inXterm: true
      })
      if (
        action.type === 'tab-next' ||
        action.type === 'tab-prev' ||
        action.type === 'tab-index' ||
        action.type === 'new-tab' ||
        action.type === 'close-tab' ||
        action.type === 'consume-noop'
      ) {
        ev.preventDefault()
        return false
      }
      if (action.type === 'copy-selection') {
        ev.preventDefault()
        copySelection(term)
        return false
      }
      if (action.type === 'paste') {
        ev.preventDefault()
        if (aliveRef.current) {
          pasteClipboard(term)
        }
        return false
      }
      if (action.type === 'find') {
        if (hasBlockingModalOpen()) return true
        ev.preventDefault()
        ev.stopPropagation()
        onRequestFindRef.current()
        return false
      }
      if (action.type === 'clear') {
        ev.preventDefault()
        ev.stopPropagation()
        clearTerminalAndBuffer()
        return false
      }
      if (action.type === 'select-all') {
        ev.preventDefault()
        ev.stopPropagation()
        term.selectAll()
        return false
      }
      if (action.type === 'scroll-bottom') {
        ev.preventDefault()
        ev.stopPropagation()
        term.scrollToBottom()
        return false
      }
      if (action.type === 'scroll-top') {
        ev.preventDefault()
        ev.stopPropagation()
        term.scrollToTop()
        return false
      }
      if (action.type === 'scroll-line-up') {
        ev.preventDefault()
        ev.stopPropagation()
        term.scrollLines(-1)
        return false
      }
      if (action.type === 'scroll-line-down') {
        ev.preventDefault()
        ev.stopPropagation()
        term.scrollLines(1)
        return false
      }
      if (action.type === 'scroll-page-up') {
        ev.preventDefault()
        ev.stopPropagation()
        term.scrollPages(-1)
        return false
      }
      if (action.type === 'scroll-page-down') {
        ev.preventDefault()
        ev.stopPropagation()
        term.scrollPages(1)
        return false
      }
      if (action.type === 'font-zoom-in') {
        ev.preventDefault()
        onAdjustFontSizeRef.current('in')
        return false
      }
      if (action.type === 'font-zoom-out') {
        ev.preventDefault()
        onAdjustFontSizeRef.current('out')
        return false
      }
      if (action.type === 'font-reset') {
        ev.preventDefault()
        onAdjustFontSizeRef.current('reset')
        return false
      }
      return true
    })

    let rafId: number | null = null
    let debounceTimer: number | null = null
    let lastCols = 0
    let lastRows = 0

    const performFit = () => {
      if (xtermRef.current !== term) return
      if (container.clientWidth <= 32 || container.clientHeight <= 32) return
      try {
        fitAddon.fit()
        if (term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
          lastCols = term.cols
          lastRows = term.rows
          void transport.resizeTerminal(terminal.terminalId, term.cols, term.rows).catch(() => {})
        }
      } catch {
        // Ignore transient fit errors while container is hidden or transitioning
      }
    }

    const scheduleFit = () => {
      if (container.clientWidth <= 32 || container.clientHeight <= 32) return
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer)
        debounceTimer = null
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        debounceTimer = window.setTimeout(() => {
          debounceTimer = null
          performFit()
        }, 60)
      })
    }

    scheduleFitRef.current = scheduleFit
    // Fit BEFORE replaying buffered output on cold mount to avoid double-wrapping lines
    if (container.clientWidth > 32 && container.clientHeight > 32) {
      performFit()
    }

    // Replay bounded buffer on cold mount (stripping any broken leading ANSI fragment if byte-trimmed)
    const buffered = terminalBuffers.getReplay(terminal.terminalId)
    if (buffered) {
      term.write(buffered)
    }

    const inputDisp = term.onData((data) => {
      if (!aliveRef.current) return
      void transport.writeTerminal(terminal.terminalId, data).catch(() => {})
    })

    const titleDisp = term.onTitleChange((oscTitle) => {
      const cleanedDisplay = sanitizeTerminalOscTitle(oscTitle, TERMINAL_OSC_TITLE_MAX_LEN)
      const cleanedFull = sanitizeTerminalOscTitle(oscTitle, TERMINAL_OSC_FULL_TITLE_MAX_LEN)
      onOscTitleChangeRef.current(terminal.terminalId, cleanedDisplay, cleanedFull)
    })

    const listener = (evt: TerminalEvent): void => {
      if (evt.type === 'data' && evt.data) {
        term.write(evt.data)
      } else if (evt.type === 'exit') {
        aliveRef.current = false
        term.options.disableStdin = true
        term.options.cursorBlink = false
        if (evt.exitCode !== 0) {
          term.writeln(`\r\n[终端已退出, code=${evt.exitCode ?? 0}]`)
        }
      }
    }
    let setForId = liveTerminalListeners.get(terminal.terminalId)
    if (!setForId) {
      setForId = new Set()
      liveTerminalListeners.set(terminal.terminalId, setForId)
    }
    setForId.add(listener)

    const ro = new ResizeObserver(() => {
      scheduleFit()
    })
    ro.observe(container)

    const unobserveTheme = observeDomTheme((nextTheme) => {
      term.options.minimumContrastRatio = resolveXtermMinContrast(nextTheme)
      term.options.theme = resolveXtermTheme(nextTheme)
    })

    return () => {
      unobserveTheme()
      scheduleFitRef.current = null
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      ro.disconnect()
      webLinkDisp.dispose()
      titleDisp.dispose()
      inputDisp.dispose()
      const currentSet = liveTerminalListeners.get(terminal.terminalId)
      currentSet?.delete(listener)
      if (currentSet && currentSet.size === 0) {
        liveTerminalListeners.delete(terminal.terminalId)
      }
      registerHandle(terminal.terminalId, null)
      term.dispose()
      xtermRef.current = null
      fitAddonRef.current = null
    }
  }, [terminal.terminalId, copySelection, pasteClipboard, registerHandle])

  // Sync exited state changes to xterm options cleanly
  useEffect(() => {
    const term = xtermRef.current
    if (!term) return
    term.options.disableStdin = !terminal.alive
    term.options.cursorBlink = terminal.alive
  }, [terminal.alive])

  // Sync font size changes without recreating xterm
  useEffect(() => {
    const term = xtermRef.current
    if (!term || term.options.fontSize === fontSize) return
    term.options.fontSize = fontSize
    scheduleFitRef.current?.()
  }, [fontSize])

  // Refit cleanly when terminal slot becomes visible again after tab/project switch
  useEffect(() => {
    if (!isActive || !visible) return
    scheduleFitRef.current?.()
  }, [isActive, visible])

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const term = xtermRef.current
    if (!term) return
    const hasSelection = term.hasSelection()
    const cfg = shortcutsRef.current
    openMenu({
      x: e.clientX,
      y: e.clientY,
      title: displayTitle,
      items: [
        {
          id: 'term-copy',
          label: '复制选区',
          hint: 'Ctrl+Shift+C',
          disabled: !hasSelection,
          onSelect: () => copySelection(term)
        },
        {
          id: 'term-paste',
          label: '粘贴',
          hint: 'Ctrl+Shift+V',
          disabled: !terminal.alive,
          disabledReason: terminal.alive ? undefined : '终端已退出，无法输入',
          onSelect: () => pasteClipboard(term)
        },
        {
          id: 'term-find',
          label: '在输出中查找',
          hint: cfg.terminalFind ? formatShortcutDisplay(cfg.terminalFind) : 'Ctrl+F',
          onSelect: () => onRequestFindRef.current()
        },
        {
          id: 'term-select-all',
          label: '全选',
          hint: cfg.terminalSelectAll ? formatShortcutDisplay(cfg.terminalSelectAll) : undefined,
          onSelect: () => term.selectAll()
        },
        {
          id: 'term-clear',
          label: '清屏',
          hint: cfg.terminalClear ? formatShortcutDisplay(cfg.terminalClear) : undefined,
          dividerBefore: true,
          onSelect: () => {
            terminalBuffers.clearContent(terminal.terminalId)
            term.clear()
          }
        }
      ]
    })
  }

  return (
    <div
      className="terminal-canvas-wrap"
      style={{ display: isActive ? 'flex' : 'none' }}
      aria-hidden={!isActive}
      onContextMenu={handleContextMenu}
    >
      <div ref={containerRef} className="terminal-xterm-host" />
    </div>
  )
}

export const TerminalPanel: React.FC<TerminalPanelProps> = ({
  projectId,
  visible = true,
  activateNonce = 0
}) => {
  const caps = useRemoteCapabilities()
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const {
    terminals,
    activeTerminalId,
    terminalExitCodes,
    terminalTitleOverrides,
    selectedWorktreePath,
    ensureTerminal,
    createTerminal,
    restartTerminal,
    setActiveTerminal,
    setTerminalTitleOverride,
    closeTerminal
  } = useWorkbenchStore(
    useShallow((s) => {
      const state = s.byProject[projectId]
      return {
        terminals: state?.terminals ?? EMPTY_TERMINALS,
        activeTerminalId: state?.activeTerminalId ?? null,
        terminalExitCodes: state?.terminalExitCodes ?? EMPTY_EXIT_CODES,
        terminalTitleOverrides: state?.terminalTitleOverrides ?? EMPTY_TITLE_OVERRIDES,
        selectedWorktreePath: s.selectedWorktreeByProject[projectId] ?? null,
        ensureTerminal: s.ensureTerminal,
        createTerminal: s.createTerminal,
        restartTerminal: s.restartTerminal,
        setActiveTerminal: s.setActiveTerminal,
        setTerminalTitleOverride: s.setTerminalTitleOverride,
        closeTerminal: s.closeTerminal
      }
    })
  )
  const activeTerminal = terminals.find((t) => t.terminalId === activeTerminalId) ?? null
  const projectRootPath = useWorkspaceStore(
    (s) => s.projects.find((p) => p.id === projectId)?.rootPath ?? ''
  )
  const projectWorktrees = useWorkspaceStore((s) => s.worktreesByProject[projectId])
  const hasLinkedWorktrees = useMemo(
    () => countLinkedWorktrees(projectWorktrees) > 0,
    [projectWorktrees]
  )
  const selectedWorktreeInfo = useMemo(
    () =>
      selectedWorktreePath ? findWorktreeByPath(projectWorktrees, selectedWorktreePath) : null,
    [projectWorktrees, selectedWorktreePath]
  )

  const settingsTerminalFontSize = useWorkspaceStore((s) => s.settings?.workbench?.terminalFontSize)
  const settingsWorkbench = useWorkspaceStore((s) => s.settings?.workbench)
  const settingsShortcuts = useWorkspaceStore((s) => s.settings?.shortcuts)
  const updateSettings = useWorkspaceStore((s) => s.updateSettings)
  const shortcuts = useMemo(
    () => (settingsShortcuts ? sanitizeShortcutSettings(settingsShortcuts) : DEFAULT_SHORTCUT_SETTINGS),
    [settingsShortcuts]
  )
  const [fontSize, setFontSize] = useState<number>(() =>
    loadPersistedTerminalFontSize(getBrowserStorage())
  )
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize

  useEffect(() => {
    if (typeof settingsTerminalFontSize !== 'number' || !Number.isFinite(settingsTerminalFontSize)) {
      return
    }
    const clamped = clampTerminalFontSize(settingsTerminalFontSize)
    if (fontSizeRef.current === clamped) return
    fontSizeRef.current = clamped
    savePersistedTerminalFontSize(getBrowserStorage(), clamped)
    setFontSize(clamped)
  }, [settingsTerminalFontSize])
  const [creating, setCreating] = useState(false)
  const [restartingId, setRestartingId] = useState<string | null>(null)
  const [renamingTerminalId, setRenamingTerminalId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [oscTitlesById, setOscTitlesById] = useState<
    Record<string, { display: string; full: string }>
  >({})
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false)
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatch[]>([])
  const [searchActiveIndex, setSearchActiveIndex] = useState(-1)
  const [searchFocusNonce, setSearchFocusNonce] = useState(0)

  const handlesRef = useRef<Map<string, TerminalHandle>>(new Map())
  const tabsStripRef = useRef<HTMLDivElement | null>(null)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const renameComposingRef = useRef(false)
  const skipBlurCommitRef = useRef(false)
  const creatingRef = useRef(false)
  const restartingRef = useRef(false)
  const closingIdsRef = useRef<Set<string>>(new Set())
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchComposingRef = useRef(false)
  const activeTerminalIdRef = useRef(activeTerminalId)
  activeTerminalIdRef.current = activeTerminalId
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const capsCanUseTerminalRef = useRef(caps.canUseTerminal)
  capsCanUseTerminalRef.current = caps.canUseTerminal
  const mountedRef = useRef(true)
  const prevCanAutoEnsureRef = useRef(false)
  const prevActivateNonceRef = useRef(activateNonce)
  const focusTerminalSoonRef = useRef<(targetId?: string | null) => void>(() => {})

  const registerHandle = useCallback((terminalId: string, handle: TerminalHandle | null) => {
    if (handle) {
      handlesRef.current.set(terminalId, handle)
    } else {
      handlesRef.current.delete(terminalId)
    }
  }, [])

  const getActiveHandle = useCallback((): TerminalHandle | undefined => {
    const id = activeTerminalIdRef.current
    return id ? handlesRef.current.get(id) : undefined
  }, [])

  const focusTerminalSoon = useCallback(
    (targetId?: string | null) => {
      if (!visible || hasBlockingModalOpen()) return
      const id = targetId ?? activeTerminalIdRef.current
      if (!id) return
      window.requestAnimationFrame(() => {
        if (hasBlockingModalOpen()) return
        handlesRef.current.get(id)?.focus()
      })
    },
    [visible]
  )
  focusTerminalSoonRef.current = focusTerminalSoon

  const updateFontSize = useCallback(
    (updater: (prev: number) => number, focusBack = false) => {
      const next = clampTerminalFontSize(updater(fontSizeRef.current))
      fontSizeRef.current = next
      setFontSize(next)
      savePersistedTerminalFontSize(getBrowserStorage(), next)
      if (caps.canModifyHostSettings && settingsWorkbench && settingsWorkbench.terminalFontSize !== next) {
        void updateSettings({
          workbench: {
            ...settingsWorkbench,
            terminalFontSize: next
          }
        }).catch(() => {})
      }
      if (focusBack) {
        focusTerminalSoon()
      }
    },
    [focusTerminalSoon, caps.canModifyHostSettings, settingsWorkbench, updateSettings]
  )

  const handleAdjustFontSize = useCallback(
    (op: 'in' | 'out' | 'reset') => {
      if (op === 'reset') {
        updateFontSize(() => TERMINAL_FONT_SIZE_DEFAULT, true)
      } else if (op === 'in') {
        updateFontSize((s) => s + 1, true)
      } else {
        updateFontSize((s) => s - 1, true)
      }
    },
    [updateFontSize]
  )

  const openSearchBar = useCallback(() => {
    if (!activeTerminalIdRef.current) return
    setSearchOpen(true)
    setSearchFocusNonce((n) => n + 1)
  }, [])

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false)
    setSearchMatches([])
    setSearchActiveIndex(-1)
    getActiveHandle()?.selectMatch(null)
    focusTerminalSoon()
  }, [getActiveHandle, focusTerminalSoon])

  const closeSearchBarRef = useRef(closeSearchBar)
  closeSearchBarRef.current = closeSearchBar

  useEffect(() => {
    if (!searchOpen || !visible) return
    return pushModalEscape(() => closeSearchBarRef.current())
  }, [searchOpen, visible])

  useEffect(() => {
    if (!searchOpen || !visible) return
    const rafId = window.requestAnimationFrame(() => {
      const input = searchInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [searchOpen, visible, searchFocusNonce])

  // Re-run buffer search whenever query, case sensitivity, visibility, or active terminal changes
  useEffect(() => {
    if (!searchOpen || !visible || !activeTerminalId) return
    const handle = handlesRef.current.get(activeTerminalId)
    if (!handle || !searchQuery) {
      setSearchMatches([])
      setSearchActiveIndex(-1)
      handle?.selectMatch(null)
      return
    }
    const matches = handle.searchMatches(searchQuery, searchCaseSensitive)
    setSearchMatches(matches)
    if (matches.length > 0) {
      const initialIdx = matches.length - 1
      setSearchActiveIndex(initialIdx)
      handle.selectMatch(matches[initialIdx])
    } else {
      setSearchActiveIndex(-1)
      handle.selectMatch(null)
    }
  }, [searchOpen, searchQuery, searchCaseSensitive, activeTerminalId, visible])

  const handleStepSearchMatch = useCallback(
    (direction: 'prev' | 'next') => {
      const handle = getActiveHandle()
      if (!handle || !searchQuery) return
      const freshMatches = handle.searchMatches(searchQuery, searchCaseSensitive)
      setSearchMatches(freshMatches)
      if (freshMatches.length === 0) {
        setSearchActiveIndex(-1)
        handle.selectMatch(null)
        return
      }
      const nextIdx = stepTerminalMatchIndex(searchActiveIndex, freshMatches.length, direction)
      setSearchActiveIndex(nextIdx)
      handle.selectMatch(freshMatches[nextIdx] ?? null)
    },
    [getActiveHandle, searchQuery, searchCaseSensitive, searchActiveIndex]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Auto-ensure a terminal tab when entering the terminal tab (or re-clicking it while empty),
  // while keeping manual close of the last terminal in empty state until next activation.
  useEffect(() => {
    const canAutoEnsure = visible && caps.canUseTerminal
    const enteredTerminal = canAutoEnsure && !prevCanAutoEnsureRef.current
    const reactivatedByTabClick = canAutoEnsure && activateNonce !== prevActivateNonceRef.current
    prevCanAutoEnsureRef.current = canAutoEnsure
    prevActivateNonceRef.current = activateNonce

    if (!enteredTerminal && !reactivatedByTabClick) return

    const existingTerminals = useWorkbenchStore.getState().byProject[projectId]?.terminals ?? []
    if (existingTerminals.length > 0) {
      if (reactivatedByTabClick) {
        focusTerminalSoonRef.current()
      }
      return
    }

    if (creatingRef.current) return
    creatingRef.current = true
    setCreating(true)
    void ensureTerminal(projectId, {
      shouldCreate: () => visibleRef.current && capsCanUseTerminalRef.current
    })
      .then((ensured) => {
        if (ensured && visibleRef.current && mountedRef.current) {
          focusTerminalSoonRef.current(ensured.terminalId)
        }
      })
      .catch((err) => {
        pushToast({
          message: `打开终端失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3600
        })
      })
      .finally(() => {
        creatingRef.current = false
        if (mountedRef.current) {
          setCreating(false)
        }
      })
  }, [projectId, visible, activateNonce, caps.canUseTerminal, ensureTerminal])

  // Auto-focus active terminal when visible or switching/creating tabs (unless renaming or searching)
  useEffect(() => {
    if (!visible || !activeTerminalId || renamingTerminalId || searchOpen) return
    focusTerminalSoon(activeTerminalId)
  }, [visible, activeTerminalId, renamingTerminalId, searchOpen, focusTerminalSoon])

  useEffect(() => {
    if (!renamingTerminalId) return
    const rafId = window.requestAnimationFrame(() => {
      const input = renameInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [renamingTerminalId])

  // Prune buffers and cached OSC titles for terminals no longer tracked across any project
  useEffect(() => {
    const known = new Set<string>()
    for (const projState of Object.values(useWorkbenchStore.getState().byProject)) {
      for (const t of projState.terminals) {
        known.add(t.terminalId)
      }
    }
    const removed = terminalBuffers.pruneExitedNotIn(known)
    for (const id of removed) {
      liveTerminalListeners.delete(id)
    }
    const projectIds = new Set(terminals.map((t) => t.terminalId))
    setOscTitlesById((prev) => {
      let changed = false
      const next: Record<string, { display: string; full: string }> = {}
      for (const [id, entry] of Object.entries(prev)) {
        if (projectIds.has(id)) {
          next[id] = entry
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
    setRenamingTerminalId((prev) => (prev && !projectIds.has(prev) ? null : prev))
    if (terminals.length === 0) {
      setSearchOpen(false)
    }
  }, [terminals])

  const handleOscTitleChange = useCallback(
    (terminalId: string, display: string, full: string) => {
      setOscTitlesById((prev) => {
        const cur = prev[terminalId]
        if (!display) {
          if (!cur) return prev
          const next = { ...prev }
          delete next[terminalId]
          return next
        }
        if (cur && cur.display === display && cur.full === full) {
          return prev
        }
        return {
          ...prev,
          [terminalId]: { display, full: full || display }
        }
      })
    },
    []
  )

  const getTitleInfo = (t: TerminalTabInfo) => {
    const osc = oscTitlesById[t.terminalId]
    return resolveTerminalDisplayTitle({
      manualTitle: terminalTitleOverrides[t.terminalId],
      oscTitle: osc?.display,
      oscFullTitle: osc?.full,
      defaultTitle: t.title
    })
  }

  const getDisplayTitle = (t: TerminalTabInfo): string => getTitleInfo(t).displayTitle

  const beginRename = (t: TerminalTabInfo) => {
    skipBlurCommitRef.current = false
    setRenamingTerminalId(t.terminalId)
    setRenameDraft(getDisplayTitle(t))
  }

  const commitRename = (terminalId: string) => {
    if (skipBlurCommitRef.current) return
    skipBlurCommitRef.current = true
    setTerminalTitleOverride(projectId, terminalId, renameDraft)
    setRenamingTerminalId(null)
    focusTerminalSoon()
  }

  const cancelRename = () => {
    skipBlurCommitRef.current = true
    setRenamingTerminalId(null)
    focusTerminalSoon()
  }

  const handleCreateTerminal = useCallback(async () => {
    if (creatingRef.current) return
    creatingRef.current = true
    setCreating(true)
    try {
      const created = await createTerminal(projectId)
      if (mountedRef.current) {
        focusTerminalSoon(created.terminalId)
      }
    } catch (err) {
      pushToast({
        message: `创建终端失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3600
      })
    } finally {
      creatingRef.current = false
      if (mountedRef.current) {
        setCreating(false)
      }
    }
  }, [createTerminal, projectId, focusTerminalSoon])

  const handleCloseTerminal = useCallback(
    async (terminalId: string) => {
      if (closingIdsRef.current.has(terminalId)) return
      closingIdsRef.current.add(terminalId)
      try {
        await closeTerminal(projectId, terminalId)
        terminalBuffers.delete(terminalId)
        liveTerminalListeners.delete(terminalId)
        if (mountedRef.current) {
          setOscTitlesById((prev) => {
            if (!(terminalId in prev)) return prev
            const next = { ...prev }
            delete next[terminalId]
            return next
          })
          setRenamingTerminalId((prev) => (prev === terminalId ? null : prev))
        }
      } catch (err) {
        pushToast({
          message: `关闭终端失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      } finally {
        closingIdsRef.current.delete(terminalId)
      }
    },
    [closeTerminal, projectId]
  )

  // Capture-phase configurable universal sub-tab & native terminal shortcuts while this project's terminal is visible
  useEffect(() => {
    if (!visible || !caps.canUseTerminal) return

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (hasBlockingModalOpen()) return

      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const targetInTerminal = Boolean(targetEl?.closest('.xterm, .terminal-panel'))
      const targetInXterm = Boolean(targetEl?.closest('.xterm'))
      const targetInEditable =
        !targetInXterm &&
        Boolean(
          targetEl &&
            (targetEl.isContentEditable ||
              targetEl.closest('input, textarea, select, [contenteditable="true"]'))
        )
      const targetInWorkbenchOrBody =
        !targetEl ||
        targetEl === document.body ||
        targetEl === document.documentElement ||
        Boolean(targetEl.closest('.right-workbench, .pane-slot-right, .detached-workbench-shell'))

      const subTabAction = resolveWorkbenchSubTabAction({
        shortcuts,
        event: {
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          repeat: e.repeat,
          defaultPrevented: e.defaultPrevented
        },
        surface: 'terminal',
        hasBlockingModal: false,
        targetInEditable,
        targetInTerminal,
        targetInWorkbenchOrBody
      })

      if (subTabAction) {
        if (subTabAction.type === 'tab-next' || subTabAction.type === 'tab-prev') {
          if (terminals.length === 0) return
          e.preventDefault()
          e.stopPropagation()
          if (terminals.length === 1) return
          const curIdx = terminals.findIndex((t) => t.terminalId === activeTerminalId)
          const nextIdx = stepCyclicIndex(
            curIdx,
            terminals.length,
            subTabAction.type === 'tab-next' ? 'next' : 'prev'
          )
          const nextTerm = terminals[nextIdx]
          if (nextTerm) {
            setActiveTerminal(projectId, nextTerm.terminalId)
            focusTerminalSoon(nextTerm.terminalId)
          }
          return
        }
        if (subTabAction.type === 'tab-index') {
          const targetTerm = resolveTabIndexTarget(terminals, subTabAction.target)
          if (!targetTerm) return
          e.preventDefault()
          e.stopPropagation()
          setActiveTerminal(projectId, targetTerm.terminalId)
          focusTerminalSoon(targetTerm.terminalId)
          return
        }
        if (subTabAction.type === 'tab-close') {
          if (!activeTerminalId) return
          e.preventDefault()
          e.stopPropagation()
          void handleCloseTerminal(activeTerminalId)
          return
        }
      }

      if (!targetInTerminal && !targetInWorkbenchOrBody) return

      const termAction = resolveNativeTerminalKeyAction({
        shortcuts,
        event: {
          type: e.type,
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          repeat: e.repeat
        },
        hasSelection: false,
        hasBlockingModal: false,
        inXterm: false
      })

      if (termAction.type === 'passthrough') return
      if (targetInEditable && termAction.type !== 'find') return

      if (termAction.type === 'consume-noop') {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (termAction.type === 'new-tab') {
        e.preventDefault()
        e.stopPropagation()
        void handleCreateTerminal()
        return
      }
      if (termAction.type === 'close-tab') {
        if (!activeTerminalId) return
        e.preventDefault()
        e.stopPropagation()
        void handleCloseTerminal(activeTerminalId)
        return
      }
      if (termAction.type === 'find') {
        if (!activeTerminalId) return
        e.preventDefault()
        e.stopPropagation()
        openSearchBar()
        return
      }
      if (termAction.type === 'clear') {
        if (!activeTerminalId) return
        e.preventDefault()
        e.stopPropagation()
        getActiveHandle()?.clear()
        focusTerminalSoon()
        return
      }
      if (termAction.type === 'select-all') {
        if (!activeTerminalId) return
        e.preventDefault()
        e.stopPropagation()
        getActiveHandle()?.selectAll()
        return
      }
      if (termAction.type === 'scroll-bottom') {
        if (!activeTerminalId) return
        e.preventDefault()
        e.stopPropagation()
        getActiveHandle()?.scrollToBottom()
        focusTerminalSoon()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    visible,
    caps.canUseTerminal,
    shortcuts,
    terminals,
    activeTerminalId,
    projectId,
    setActiveTerminal,
    focusTerminalSoon,
    handleCreateTerminal,
    handleCloseTerminal,
    openSearchBar,
    getActiveHandle
  ])

  const handleCloseOtherTerminals = async (keepTerminalId: string) => {
    const others = terminals.filter((t) => t.terminalId !== keepTerminalId)
    for (const target of others) {
      await handleCloseTerminal(target.terminalId)
    }
  }

  const handleRestartTerminal = async (target: TerminalTabInfo) => {
    if (restartingRef.current) return
    restartingRef.current = true
    setRestartingId(target.terminalId)
    try {
      const targetWtInfo = resolveTerminalWorktreeInfo(
        target.cwd,
        projectRootPath,
        projectWorktrees
      )
      const restartWorktreePath =
        targetWtInfo?.worktree && !targetWtInfo.worktree.isMain && !targetWtInfo.worktree.missing
          ? targetWtInfo.worktree.path
          : targetWtInfo?.isMain
            ? null
            : selectedWorktreePath
      const created = await restartTerminal(projectId, target.terminalId, {
        worktreePath: restartWorktreePath
      })
      terminalBuffers.delete(target.terminalId)
      liveTerminalListeners.delete(target.terminalId)
      if (mountedRef.current) {
        setOscTitlesById((prev) => {
          if (!(target.terminalId in prev)) return prev
          const next = { ...prev }
          delete next[target.terminalId]
          return next
        })
        focusTerminalSoon(created.terminalId)
      }
    } catch (err) {
      pushToast({
        message: `重启终端失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3600
      })
    } finally {
      restartingRef.current = false
      if (mountedRef.current) {
        setRestartingId(null)
      }
    }
  }

  if (!caps.canUseTerminal) {
    return (
      <div className="terminal-disabled-state">
        <span className="badge policy-lock">远端策略受限 · 终端已禁用</span>
        <strong style={{ color: 'var(--text-0)' }}>当前远程主机未开放持久化终端</strong>
        <p className="terminal-disabled-desc">
          {caps.terminalReason ??
            '为防止远程任意 Shell 执行，主机默认禁止远端终端写入。如需在副机桌面使用主机终端，请在主机端「设置 → 远程访问」勾选『允许远端桌面使用终端』并重新连接。'}
        </p>
      </div>
    )
  }

  const activeDisplayTitle = activeTerminal ? getDisplayTitle(activeTerminal) : ''
  const activeExitCode = activeTerminal ? terminalExitCodes[activeTerminal.terminalId] ?? 0 : 0

  return (
    <div
      className="terminal-panel terminal-panel-root"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
          if (hasBlockingModalOpen() || !activeTerminalId) return
          e.preventDefault()
          e.stopPropagation()
          openSearchBar()
        }
      }}
    >
      <div className="terminal-header-bar">
        <div
          ref={tabsStripRef}
          className="terminal-tabs-strip"
          role="tablist"
          aria-label="终端实例列表"
          onWheel={(e) => {
            const el = tabsStripRef.current
            if (!el || el.scrollWidth <= el.clientWidth) return
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
              el.scrollLeft += e.deltaY
              e.preventDefault()
            }
          }}
        >
          {terminals.map((t) => {
            const isActive = t.terminalId === activeTerminalId
            const isRenaming = renamingTerminalId === t.terminalId
            const statusText = t.alive ? '运行中' : '已退出'
            const titleInfo = getTitleInfo(t)
            const displayTitle = titleInfo.displayTitle
            const oscFull = oscTitlesById[t.terminalId]?.full
            const oscHintLine =
              titleInfo.source === 'manual' && oscFull && oscFull !== titleInfo.fullTitle
                ? `\n实时标题: ${oscFull}`
                : ''
            const wtInfo = resolveTerminalWorktreeInfo(t.cwd, projectRootPath, projectWorktrees)
            const wtTooltipLine =
              wtInfo && !wtInfo.isMain
                ? `\nWorktree: ⎇ ${wtInfo.label}`
                : wtInfo && wtInfo.isMain && hasLinkedWorktrees
                  ? `\nWorktree: 主仓库 (${wtInfo.label})`
                  : ''
            return (
              <div
                key={t.terminalId}
                role="tab"
                aria-selected={isActive}
                className={`terminal-tab ${isActive ? 'active' : ''} ${t.alive ? '' : 'exited'}`}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault()
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault()
                    void handleCloseTerminal(t.terminalId)
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  openMenu({
                    x: e.clientX,
                    y: e.clientY,
                    title: displayTitle,
                    items: [
                      {
                        id: 'term-tab-rename',
                        label: '重命名标签',
                        onSelect: () => beginRename(t)
                      },
                      {
                        id: 'term-tab-copy-cwd',
                        label: '复制工作目录',
                        onSelect: () => {
                          void copyToClipboard(t.cwd).then((ok) => {
                            pushToast({
                              message: ok ? `已复制目录：${t.cwd}` : '复制目录失败',
                              tone: ok ? 'success' : 'error',
                              durationMs: 2000
                            })
                          })
                        }
                      },
                      {
                        id: 'term-tab-restart',
                        label: '重启此终端',
                        disabled: restartingId === t.terminalId,
                        onSelect: () => void handleRestartTerminal(t)
                      },
                      {
                        id: 'term-tab-close-others',
                        label: '关闭其他终端',
                        dividerBefore: true,
                        disabled: terminals.length <= 1,
                        onSelect: () => void handleCloseOtherTerminals(t.terminalId)
                      },
                      {
                        id: 'term-tab-close',
                        label: '关闭此终端',
                        danger: true,
                        onSelect: () => void handleCloseTerminal(t.terminalId)
                      }
                    ]
                  })
                }}
              >
                {isRenaming ? (
                  <div className="terminal-tab-rename-wrap">
                    <span
                      className={`terminal-status-dot ${t.alive ? 'alive' : 'exited'}`}
                      aria-hidden="true"
                    />
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="terminal-tab-rename-input"
                      aria-label="重命名终端标签"
                      value={renameDraft}
                      maxLength={48}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onCompositionStart={() => {
                        renameComposingRef.current = true
                      }}
                      onCompositionEnd={() => {
                        renameComposingRef.current = false
                      }}
                      onBlur={() => {
                        if (skipBlurCommitRef.current) {
                          skipBlurCommitRef.current = false
                          return
                        }
                        commitRename(t.terminalId)
                      }}
                      onKeyDown={(e) => {
                        if (renameComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                          return
                        }
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitRename(t.terminalId)
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          cancelRename()
                        }
                      }}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="terminal-tab-main"
                    title={`${titleInfo.fullTitle}${oscHintLine}${wtTooltipLine}\nShell: ${t.shell}\n目录: ${t.cwd}\n状态: ${statusText}（双击重命名 · 中键关闭 · 右键更多）`}
                    onClick={() => {
                      setActiveTerminal(projectId, t.terminalId)
                      focusTerminalSoon(t.terminalId)
                    }}
                    onDoubleClick={(e) => {
                      e.preventDefault()
                      beginRename(t)
                    }}
                  >
                    <span
                      className={`terminal-status-dot ${t.alive ? 'alive' : 'exited'}`}
                      aria-label={statusText}
                    />
                    <span className="ellipsis terminal-tab-title">{displayTitle}</span>
                    {wtInfo && !wtInfo.isMain && (
                      <span
                        className="terminal-tab-wt-badge ellipsis"
                        aria-label={`Worktree ${wtInfo.label}`}
                      >
                        ⎇ {wtInfo.label}
                      </span>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn icon-btn-sm terminal-tab-close"
                  title={`关闭 ${displayTitle}${shortcuts.terminalCloseTab ? ` (${formatShortcutDisplay(shortcuts.terminalCloseTab)})` : ''}`}
                  aria-label={`关闭 ${displayTitle}`}
                  onClick={() => void handleCloseTerminal(t.terminalId)}
                >
                  <X size={11} />
                </button>
              </div>
            )
          })}
          <button
            type="button"
            className="primary terminal-new-btn"
            disabled={creating}
            title={`${
              selectedWorktreePath
                ? `在 Worktree「${selectedWorktreeInfo?.branch ?? selectedWorktreePath}」中新建持久化终端`
                : '新建项目持久化终端'
            }${shortcuts.terminalNewTab ? ` (${formatShortcutDisplay(shortcuts.terminalNewTab)})` : ''}${shortcuts.tabIndexModifier !== 'off' ? ` · ${formatTabIndexModifierLabel(shortcuts.tabIndexModifier)} 直达标签` : ''}`}
            onClick={() => void handleCreateTerminal()}
          >
            <Plus size={12} />
            新建
          </button>
        </div>

        {activeTerminal && (
          <div className="terminal-toolbar-actions">
            <button
              type="button"
              className={`icon-btn icon-btn-sm ${searchOpen ? 'is-active' : ''}`}
              aria-pressed={searchOpen}
              title={`在终端输出中查找 (${shortcuts.terminalFind ? `${formatShortcutDisplay(shortcuts.terminalFind)} / ` : ''}Ctrl + F)`}
              aria-label="在终端输出中查找"
              onClick={() => (searchOpen ? closeSearchBar() : openSearchBar())}
            >
              <Search size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title={`清屏（同步清空回放缓存${shortcuts.terminalClear ? ` · ${formatShortcutDisplay(shortcuts.terminalClear)}` : ''}）`}
              aria-label="清屏"
              onClick={() => {
                getActiveHandle()?.clear()
                focusTerminalSoon()
              }}
            >
              <Eraser size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title={`回到底部${shortcuts.terminalScrollBottom ? ` (${formatShortcutDisplay(shortcuts.terminalScrollBottom)})` : ''}`}
              aria-label="回到底部"
              onClick={() => {
                getActiveHandle()?.scrollToBottom()
                focusTerminalSoon()
              }}
            >
              <ArrowDownToLine size={13} />
            </button>
            <div className="terminal-font-controls" aria-label="终端字号调节">
              <button
                type="button"
                className="ghost terminal-font-btn"
                disabled={fontSize <= TERMINAL_FONT_SIZE_MIN}
                title="减小字号 (Ctrl+-)"
                aria-label="减小终端字号"
                onClick={() => handleAdjustFontSize('out')}
              >
                A-
              </button>
              <button
                type="button"
                className="ghost terminal-font-readout"
                title={`当前字号 ${fontSize}（点击或按 Ctrl+0 重置默认 ${TERMINAL_FONT_SIZE_DEFAULT}）`}
                aria-label={`重置终端字号为默认 ${TERMINAL_FONT_SIZE_DEFAULT}`}
                onClick={() => handleAdjustFontSize('reset')}
              >
                {fontSize}
              </button>
              <button
                type="button"
                className="ghost terminal-font-btn"
                disabled={fontSize >= TERMINAL_FONT_SIZE_MAX}
                title="增大字号 (Ctrl+=)"
                aria-label="增大终端字号"
                onClick={() => handleAdjustFontSize('in')}
              >
                A+
              </button>
            </div>
          </div>
        )}
      </div>

      {searchOpen && activeTerminal && (
        <div className="terminal-find-bar" role="search" aria-label="终端输出搜索">
          <div className="terminal-find-input-wrap">
            <Search size={12} className="terminal-find-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              role="searchbox"
              className="terminal-find-input"
              placeholder="搜索终端滚动缓冲区输出..."
              aria-label="搜索终端输出"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onCompositionStart={() => {
                searchComposingRef.current = true
              }}
              onCompositionEnd={() => {
                searchComposingRef.current = false
              }}
              onKeyDown={(e) => {
                if (searchComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
                if (e.key === 'Enter' || e.key === 'F3') {
                  e.preventDefault()
                  e.stopPropagation()
                  handleStepSearchMatch(e.shiftKey ? 'prev' : 'next')
                }
              }}
            />
            {searchQuery && (
              <span
                className={`terminal-find-status ${searchMatches.length === 0 ? 'is-empty' : ''}`}
                aria-live="polite"
              >
                {searchMatches.length > 0
                  ? `第 ${searchActiveIndex >= 0 ? searchActiveIndex + 1 : 1}/${searchMatches.length} 处`
                  : '0/0 无匹配'}
              </span>
            )}
          </div>
          <button
            type="button"
            className={`ghost terminal-find-case-btn ${searchCaseSensitive ? 'is-active' : ''}`}
            aria-pressed={searchCaseSensitive}
            title="区分大小写"
            onClick={() => setSearchCaseSensitive((v) => !v)}
          >
            Aa
          </button>
          <div className="terminal-find-nav" role="group" aria-label="终端搜索结果导航">
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              disabled={searchMatches.length === 0}
              title="上一处匹配 (Shift+Enter)"
              aria-label="上一处匹配"
              onClick={() => handleStepSearchMatch('prev')}
            >
              <ChevronUp size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              disabled={searchMatches.length === 0}
              title="下一处匹配 (Enter)"
              aria-label="下一处匹配"
              onClick={() => handleStepSearchMatch('next')}
            >
              <ChevronDown size={13} />
            </button>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭搜索 (Esc)"
            aria-label="关闭终端搜索"
            onClick={closeSearchBar}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {activeTerminal && !activeTerminal.alive && (
        <div className="terminal-exited-banner" role="status">
          <span className="ellipsis">
            终端「{activeDisplayTitle}」已退出（{activeTerminal.shell} · exit code {activeExitCode}）
          </span>
          <button
            type="button"
            className="primary"
            disabled={restartingId === activeTerminal.terminalId}
            onClick={() => void handleRestartTerminal(activeTerminal)}
          >
            <RotateCw
              size={12}
              className={restartingId === activeTerminal.terminalId ? 'spin' : undefined}
            />
            重启终端
          </button>
        </div>
      )}

      {terminals.length === 0 ? (
        <div className="terminal-empty-state">
          <div className="workbench-empty-icon">
            <TerminalIcon size={22} />
          </div>
          <span className="terminal-empty-text">项目级持久化终端（切会话、切标签不中断运行）</span>
          <button
            type="button"
            className="primary"
            disabled={creating}
            onClick={() => void handleCreateTerminal()}
          >
            <Plus size={13} />
            打开终端
          </button>
        </div>
      ) : (
        <div className="terminal-hosts-stage">
          {terminals.map((t) => (
            <TerminalSessionHost
              key={t.terminalId}
              terminal={t}
              displayTitle={getDisplayTitle(t)}
              isActive={t.terminalId === activeTerminalId}
              visible={visible}
              fontSize={fontSize}
              shortcuts={shortcuts}
              registerHandle={registerHandle}
              onRequestFind={openSearchBar}
              onAdjustFontSize={handleAdjustFontSize}
              onOscTitleChange={handleOscTitleChange}
            />
          ))}
        </div>
      )}
    </div>
  )
}

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, Eraser, Plus, RotateCw, Terminal as TerminalIcon, X } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { TerminalEvent } from '@shared/events'
import type { TerminalTabInfo } from '@shared/types'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  TERMINAL_BUFFER_MAX_BYTES,
  TERMINAL_MAX_EXITED_BUFFERS,
  TERMINAL_SCROLLBACK_LIMIT,
  TerminalBufferRegistry
} from '../utils/outputTrim'
import {
  clampTerminalFontSize,
  resolveTerminalKeyAction,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN
} from '../utils/vcsUiHelpers'

interface TerminalPanelProps {
  projectId: string
  visible?: boolean
}

interface TerminalHandle {
  clear(): void
  scrollToBottom(): void
  focus(): void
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

// Persistent bounded global terminal output buffer & subscribers so output survives tab/project switches without unbounded growth
const terminalBuffers = new TerminalBufferRegistry({
  maxBytesPerTerminal: TERMINAL_BUFFER_MAX_BYTES,
  maxExitedTerminals: TERMINAL_MAX_EXITED_BUFFERS
})
const liveTerminalListeners = new Map<string, Set<(evt: TerminalEvent) => void>>()

export function clearGlobalTerminalBuffers(): void {
  terminalBuffers.clear()
  liveTerminalListeners.clear()
}

export function dispatchGlobalTerminalEvent(evt: TerminalEvent): void {
  if (evt.type === 'data' && evt.data) {
    terminalBuffers.append(evt.terminalId, evt.data)
  } else if (evt.type === 'exit') {
    terminalBuffers.markExited(evt.terminalId, evt.exitCode)
    useWorkbenchStore.getState().markTerminalExited(evt.projectId, evt.terminalId)
  }
  const subs = liveTerminalListeners.get(evt.terminalId)
  if (subs) {
    for (const fn of subs) fn(evt)
  }
  // If no UI listener is attached when a terminal exits naturally, remove empty listener bucket
  if (evt.type === 'exit' && (!subs || subs.size === 0)) {
    liveTerminalListeners.delete(evt.terminalId)
  }
}

interface TerminalSessionHostProps {
  terminal: TerminalTabInfo
  isActive: boolean
  visible: boolean
  fontSize: number
  registerHandle: (terminalId: string, handle: TerminalHandle | null) => void
}

const TerminalSessionHost: React.FC<TerminalSessionHostProps> = ({
  terminal,
  isActive,
  visible,
  fontSize,
  registerHandle
}) => {
  const { openMenu } = useContextMenuStore()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const xtermRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const scheduleFitRef = useRef<(() => void) | null>(null)
  const initialFontSizeRef = useRef(fontSize)
  initialFontSizeRef.current = fontSize

  const copySelection = useCallback((term: Terminal) => {
    const selected = term.getSelection()
    if (!selected) return
    void navigator.clipboard
      .writeText(selected)
      .then(() => {
        term.clearSelection()
      })
      .catch(() => {
        pushToast({ message: '复制终端选区失败', tone: 'error', durationMs: 2400 })
      })
  }, [])

  const pasteClipboard = useCallback((term: Terminal) => {
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (text) {
          term.paste(text)
        }
      })
      .catch(() => {
        pushToast({ message: '读取剪贴板粘贴到终端失败', tone: 'error', durationMs: 2400 })
      })
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new Terminal({
      cursorBlink: true,
      scrollback: TERMINAL_SCROLLBACK_LIMIT,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
      fontSize: initialFontSizeRef.current,
      lineHeight: 1.35,
      theme: OBSIDIAN_XTERM_THEME
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(container)
    xtermRef.current = term
    fitAddonRef.current = fitAddon

    registerHandle(terminal.terminalId, {
      clear: () => term.clear(),
      scrollToBottom: () => term.scrollToBottom(),
      focus: () => term.focus()
    })

    // Clipboard shortcut handling: Ctrl+C copies when selection exists, otherwise sends SIGINT (\x03)
    term.attachCustomKeyEventHandler((ev) => {
      const action = resolveTerminalKeyAction({
        type: ev.type,
        key: ev.key,
        ctrlKey: ev.ctrlKey,
        metaKey: ev.metaKey,
        shiftKey: ev.shiftKey,
        altKey: ev.altKey,
        hasSelection: term.hasSelection()
      })
      if (action === 'copy-selection') {
        ev.preventDefault()
        copySelection(term)
        return false
      }
      if (action === 'paste') {
        ev.preventDefault()
        pasteClipboard(term)
        return false
      }
      return true
    })

    // Replay bounded buffer on cold mount (stripping any broken leading ANSI fragment if byte-trimmed)
    const buffered = terminalBuffers.getReplay(terminal.terminalId)
    if (buffered) {
      term.write(buffered)
    }

    const inputDisp = term.onData((data) => {
      void transport.writeTerminal(terminal.terminalId, data)
    })

    const listener = (evt: TerminalEvent): void => {
      if (evt.type === 'data' && evt.data) {
        term.write(evt.data)
      } else if (evt.type === 'exit') {
        term.writeln(`\r\n[终端已退出, code=${evt.exitCode ?? 0}]`)
      }
    }
    let setForId = liveTerminalListeners.get(terminal.terminalId)
    if (!setForId) {
      setForId = new Set()
      liveTerminalListeners.set(terminal.terminalId, setForId)
    }
    setForId.add(listener)

    let rafId: number | null = null
    let debounceTimer: number | null = null
    let lastCols = 0
    let lastRows = 0

    const performFit = () => {
      if (container.clientWidth <= 32 || container.clientHeight <= 32) return
      try {
        fitAddon.fit()
        if (term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
          lastCols = term.cols
          lastRows = term.rows
          void transport.resizeTerminal(terminal.terminalId, term.cols, term.rows)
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
    if (container.clientWidth > 32 && container.clientHeight > 32) {
      performFit()
    }

    const ro = new ResizeObserver(() => {
      scheduleFit()
    })
    ro.observe(container)

    return () => {
      scheduleFitRef.current = null
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      ro.disconnect()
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
    openMenu({
      x: e.clientX,
      y: e.clientY,
      title: terminal.title,
      items: [
        {
          id: 'term-copy',
          label: '复制选区',
          hint: 'Ctrl+C',
          disabled: !hasSelection,
          onSelect: () => copySelection(term)
        },
        {
          id: 'term-paste',
          label: '粘贴',
          hint: 'Ctrl+V',
          onSelect: () => pasteClipboard(term)
        },
        {
          id: 'term-select-all',
          label: '全选',
          onSelect: () => term.selectAll()
        },
        {
          id: 'term-clear',
          label: '清屏',
          dividerBefore: true,
          onSelect: () => term.clear()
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

export const TerminalPanel: React.FC<TerminalPanelProps> = ({ projectId, visible = true }) => {
  const caps = useRemoteCapabilities()
  const { byProject, refreshTerminals, createTerminal, setActiveTerminal, closeTerminal } =
    useWorkbenchStore()
  const state = byProject[projectId]
  const terminals = state?.terminals ?? []
  const activeTerminalId = state?.activeTerminalId ?? null
  const activeTerminal = terminals.find((t) => t.terminalId === activeTerminalId) ?? null
  const [fontSize, setFontSize] = useState<number>(TERMINAL_FONT_SIZE_DEFAULT)
  const [creating, setCreating] = useState(false)
  const [restartingId, setRestartingId] = useState<string | null>(null)
  const handlesRef = useRef<Map<string, TerminalHandle>>(new Map())

  const registerHandle = useCallback((terminalId: string, handle: TerminalHandle | null) => {
    if (handle) {
      handlesRef.current.set(terminalId, handle)
    } else {
      handlesRef.current.delete(terminalId)
    }
  }, [])

  useEffect(() => {
    if (!caps.canUseTerminal) return
    void refreshTerminals(projectId).catch((err) => {
      pushToast({
        message: `加载终端列表失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    })
  }, [projectId, refreshTerminals, caps.canUseTerminal])

  // Prune buffers of exited terminals that are no longer tracked across any project
  useEffect(() => {
    const known = new Set<string>()
    for (const projState of Object.values(byProject)) {
      for (const t of projState.terminals) {
        known.add(t.terminalId)
      }
    }
    const removed = terminalBuffers.pruneExitedNotIn(known)
    for (const id of removed) {
      liveTerminalListeners.delete(id)
    }
  }, [byProject])

  const handleCreateTerminal = async () => {
    if (creating) return
    setCreating(true)
    try {
      await createTerminal(projectId)
    } catch (err) {
      pushToast({
        message: `创建终端失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3600
      })
    } finally {
      setCreating(false)
    }
  }

  const handleCloseTerminal = async (terminalId: string) => {
    terminalBuffers.delete(terminalId)
    liveTerminalListeners.delete(terminalId)
    try {
      await closeTerminal(projectId, terminalId)
    } catch (err) {
      pushToast({
        message: `关闭终端失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    }
  }

  const handleRestartTerminal = async (target: TerminalTabInfo) => {
    if (restartingId) return
    setRestartingId(target.terminalId)
    try {
      await createTerminal(projectId)
      terminalBuffers.delete(target.terminalId)
      liveTerminalListeners.delete(target.terminalId)
      await closeTerminal(projectId, target.terminalId)
    } catch (err) {
      pushToast({
        message: `重启终端失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3600
      })
    } finally {
      setRestartingId(null)
    }
  }

  const activeHandle = activeTerminalId ? handlesRef.current.get(activeTerminalId) : undefined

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

  return (
    <div className="terminal-panel-root">
      <div className="terminal-header-bar">
        <div className="terminal-tabs-strip" role="tablist" aria-label="终端实例列表">
          {terminals.map((t) => {
            const isActive = t.terminalId === activeTerminalId
            const statusText = t.alive ? '运行中' : '已退出'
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
              >
                <button
                  type="button"
                  className="terminal-tab-main"
                  title={`${t.title}\nShell: ${t.shell}\n目录: ${t.cwd}\n状态: ${statusText}（中键关闭）`}
                  onClick={() => setActiveTerminal(projectId, t.terminalId)}
                >
                  <span
                    className={`terminal-status-dot ${t.alive ? 'alive' : 'exited'}`}
                    aria-label={statusText}
                  />
                  <span className="ellipsis terminal-tab-title">{t.title}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm terminal-tab-close"
                  title={`关闭 ${t.title}`}
                  aria-label={`关闭 ${t.title}`}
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
            title="新建项目持久化终端"
            onClick={() => void handleCreateTerminal()}
          >
            <Plus size={12} />
            新建
          </button>
        </div>

        {activeTerminal && (
          <div className="terminal-toolbar-actions">
            {!activeTerminal.alive && (
              <button
                type="button"
                className="primary terminal-action-btn"
                disabled={restartingId === activeTerminal.terminalId}
                title="重新启动此终端实例"
                onClick={() => void handleRestartTerminal(activeTerminal)}
              >
                <RotateCw
                  size={12}
                  className={restartingId === activeTerminal.terminalId ? 'spin' : undefined}
                />
                重启
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="清屏"
              aria-label="清屏"
              onClick={() => activeHandle?.clear()}
            >
              <Eraser size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="回到底部"
              aria-label="回到底部"
              onClick={() => activeHandle?.scrollToBottom()}
            >
              <ArrowDownToLine size={13} />
            </button>
            <div className="terminal-font-controls" aria-label="终端字号调节">
              <button
                type="button"
                className="ghost terminal-font-btn"
                disabled={fontSize <= TERMINAL_FONT_SIZE_MIN}
                title="减小字号"
                aria-label="减小终端字号"
                onClick={() => setFontSize((s) => clampTerminalFontSize(s - 1))}
              >
                A-
              </button>
              <span className="terminal-font-readout" title="当前终端字号">
                {fontSize}
              </span>
              <button
                type="button"
                className="ghost terminal-font-btn"
                disabled={fontSize >= TERMINAL_FONT_SIZE_MAX}
                title="增大字号"
                aria-label="增大终端字号"
                onClick={() => setFontSize((s) => clampTerminalFontSize(s + 1))}
              >
                A+
              </button>
            </div>
          </div>
        )}
      </div>

      {activeTerminal && !activeTerminal.alive && (
        <div className="terminal-exited-banner" role="status">
          <span className="ellipsis">
            终端「{activeTerminal.title}」已退出（{activeTerminal.shell}）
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
              isActive={t.terminalId === activeTerminalId}
              visible={visible}
              fontSize={fontSize}
              registerHandle={registerHandle}
            />
          ))}
        </div>
      )}
    </div>
  )
}

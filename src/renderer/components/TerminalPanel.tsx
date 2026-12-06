import React, { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { TerminalEvent } from '@shared/events'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  TERMINAL_BUFFER_MAX_BYTES,
  TERMINAL_MAX_EXITED_BUFFERS,
  TERMINAL_SCROLLBACK_LIMIT,
  TerminalBufferRegistry
} from '../utils/outputTrim'

interface TerminalPanelProps {
  projectId: string
}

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

export const TerminalPanel: React.FC<TerminalPanelProps> = ({ projectId }) => {
  const caps = useRemoteCapabilities()
  const { byProject, refreshTerminals, createTerminal, setActiveTerminal, closeTerminal } =
    useWorkbenchStore()
  const state = byProject[projectId]
  const terminals = state?.terminals ?? []
  const activeTerminalId = state?.activeTerminalId ?? null
  const containerRef = useRef<HTMLDivElement | null>(null)
  const xtermRef = useRef<Terminal | null>(null)

  useEffect(() => {
    if (!caps.canUseTerminal) return
    void refreshTerminals(projectId)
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

  useEffect(() => {
    const container = containerRef.current
    if (!container || !activeTerminalId || !caps.canUseTerminal) return

    const term = new Terminal({
      cursorBlink: true,
      scrollback: TERMINAL_SCROLLBACK_LIMIT,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 1.35,
      theme: {
        background: '#0d0f13',
        foreground: '#e5e7eb',
        cursor: '#4f8cff',
        selectionBackground: 'rgba(79, 140, 255, 0.28)',
        black: '#1f2430',
        red: '#f87171',
        green: '#34d399',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e5e7eb'
      }
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(container)
    fitAddon.fit()
    xtermRef.current = term

    const buffered = terminalBuffers.get(activeTerminalId)
    if (buffered) {
      term.write(buffered)
    }

    const inputDisp = term.onData((data) => {
      void transport.writeTerminal(activeTerminalId, data)
    })

    const listener = (evt: TerminalEvent): void => {
      if (evt.type === 'data' && evt.data) {
        term.write(evt.data)
      } else if (evt.type === 'exit') {
        term.writeln(`\r\n[终端已退出, code=${evt.exitCode ?? 0}]`)
      }
    }
    let setForId = liveTerminalListeners.get(activeTerminalId)
    if (!setForId) {
      setForId = new Set()
      liveTerminalListeners.set(activeTerminalId, setForId)
    }
    setForId.add(listener)

    const ro = new ResizeObserver(() => {
      fitAddon.fit()
      void transport.resizeTerminal(activeTerminalId, term.cols, term.rows)
    })
    ro.observe(container)
    void transport.resizeTerminal(activeTerminalId, term.cols, term.rows)

    return () => {
      ro.disconnect()
      inputDisp.dispose()
      const currentSet = liveTerminalListeners.get(activeTerminalId)
      currentSet?.delete(listener)
      if (currentSet && currentSet.size === 0) {
        liveTerminalListeners.delete(activeTerminalId)
      }
      term.dispose()
      xtermRef.current = null
    }
  }, [activeTerminalId, caps.canUseTerminal])

  if (!caps.canUseTerminal) {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          padding: 24,
          textAlign: 'center',
          color: 'var(--text-1)'
        }}
      >
        <span className="badge policy-lock">远端策略受限 · 终端已禁用</span>
        <strong style={{ color: 'var(--text-0)' }}>当前远程主机未开放持久化终端</strong>
        <p style={{ margin: 0, maxWidth: 420, fontSize: 12, color: 'var(--text-2)', lineHeight: 1.6 }}>
          {caps.terminalReason ??
            '为防止远程任意 Shell 执行，主机默认禁止远端终端写入。如需在副机桌面使用主机终端，请在主机端「设置 → 远程访问」勾选『允许远端桌面使用终端』并重新连接。'}
        </p>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div
        style={{
          padding: '5px 8px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-0)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          overflowX: 'auto',
          flexShrink: 0
        }}
      >
        {terminals.map((t) => (
          <div
            key={t.terminalId}
            className={`tab-btn ${t.terminalId === activeTerminalId ? 'active' : ''}`}
            style={{
              borderRadius: 5,
              border: '1px solid var(--border)',
              height: 26,
              padding: '0 8px'
            }}
            onClick={() => setActiveTerminal(projectId, t.terminalId)}
          >
            <span>{t.title}</span>
            <button
              className="ghost"
              style={{ padding: '0 2px', fontSize: 11 }}
              onClick={(e) => {
                e.stopPropagation()
                terminalBuffers.delete(t.terminalId)
                liveTerminalListeners.delete(t.terminalId)
                void closeTerminal(projectId, t.terminalId)
              }}
            >
              ×
            </button>
          </div>
        ))}
        <button className="primary" onClick={() => void createTerminal(projectId)}>
          + 新建终端
        </button>
      </div>

      {!activeTerminalId ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            color: 'var(--text-2)'
          }}
        >
          <span>项目级持久化终端（切会话、切项目不中断运行）</span>
          <button className="primary" onClick={() => void createTerminal(projectId)}>
            打开终端
          </button>
        </div>
      ) : (
        <div ref={containerRef} style={{ flex: 1, minHeight: 0, padding: '6px 8px', background: '#0d0f13' }} />
      )}
    </div>
  )
}

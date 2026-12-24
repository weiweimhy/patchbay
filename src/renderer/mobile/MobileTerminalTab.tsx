import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Plus, RefreshCw, Send, Terminal as TerminalIcon, Trash2 } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { TerminalTabInfo } from '@shared/types'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'

interface MobileTerminalTabProps {
  readOnlyDegraded: boolean
}

const MAX_OUTPUT_CHARS = 120_000

function stripAnsiForFallback(raw: string): string {
  // Basic CSI / OSC strip for clean mobile scrollable output
  return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
}

export const MobileTerminalTab: React.FC<MobileTerminalTabProps> = ({ readOnlyDegraded }) => {
  const { projects, selectedProjectId, activeSessionId, sessions } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      sessions: s.sessions
    }))
  )

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )

  const [projectId, setProjectId] = useState<string>(
    () => activeSession?.projectId ?? selectedProjectId ?? projects[0]?.id ?? ''
  )
  const [tabs, setTabs] = useState<TerminalTabInfo[]>([])
  const [activeTermId, setActiveTermId] = useState<string | null>(null)
  const [outputById, setOutputById] = useState<Record<string, string>>({})
  const [cmdInput, setCmdInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const outputRef = useRef<HTMLPreElement | null>(null)

  useEffect(() => {
    if (projects.length === 0) {
      setProjectId('')
      return
    }
    if (!projectId || !projects.some((p) => p.id === projectId)) {
      setProjectId(activeSession?.projectId ?? selectedProjectId ?? projects[0]!.id)
    }
  }, [projects, projectId, activeSession?.projectId, selectedProjectId])

  const loadTerminals = useCallback(async (pid: string) => {
    if (!pid) {
      setTabs([])
      setActiveTermId(null)
      return
    }
    setError(null)
    try {
      const list = await transport.listTerminals(pid)
      setTabs(list)
      setActiveTermId((prev) =>
        prev && list.some((t) => t.terminalId === prev) ? prev : (list[0]?.terminalId ?? null)
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    if (!projectId) return
    void loadTerminals(projectId)
  }, [projectId, loadTerminals])

  useEffect(() => {
    const unsub = transport.subscribeTerminalEvents((ev) => {
      if (ev.type === 'data' && typeof ev.data === 'string') {
        const clean = stripAnsiForFallback(ev.data)
        if (!clean) return
        setOutputById((prev) => {
          const next = (prev[ev.terminalId] ?? '') + clean
          return {
            ...prev,
            [ev.terminalId]:
              next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next
          }
        })
      } else if (ev.type === 'exit') {
        setOutputById((prev) => ({
          ...prev,
          [ev.terminalId]: `${prev[ev.terminalId] ?? ''}\n[进程已退出 code=${ev.exitCode}]\n`
        }))
        if (projectId) void loadTerminals(projectId)
      }
    })
    return () => {
      unsub()
    }
  }, [projectId, loadTerminals])

  const activeOutput = activeTermId ? (outputById[activeTermId] ?? '') : ''
  useEffect(() => {
    const el = outputRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [activeOutput, activeTermId])

  const handleCreateTerminal = async () => {
    if (!projectId || busy || readOnlyDegraded) return
    setBusy(true)
    setError(null)
    try {
      const created = await transport.createTerminal(projectId)
      setTabs((prev) => [...prev.filter((t) => t.terminalId !== created.terminalId), created])
      setActiveTermId(created.terminalId)
      void transport.resizeTerminal(created.terminalId, 80, 24).catch(() => {})
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCloseTerminal = async (termId: string) => {
    if (busy || readOnlyDegraded) return
    setBusy(true)
    setError(null)
    try {
      await transport.closeTerminal(termId)
      setTabs((prev) => prev.filter((t) => t.terminalId !== termId))
      setActiveTermId((prev) => (prev === termId ? null : prev))
      if (projectId) await loadTerminals(projectId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const sendRaw = async (data: string) => {
    if (!activeTermId || readOnlyDegraded) return
    setError(null)
    try {
      await transport.writeTerminal(activeTermId, data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSubmitCommand = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeTermId || readOnlyDegraded) return
    const text = cmdInput
    setCmdInput('')
    await sendRaw(`${text}\r`)
  }

  return (
    <div className="mobile-tab-page mobile-terminal-page">
      <div className="mobile-section-bar">
        <select
          className="mobile-project-select"
          aria-label="选择终端所属项目"
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="mobile-touch-btn"
          disabled={!projectId || busy}
          onClick={() => void loadTerminals(projectId)}
        >
          <RefreshCw size={14} />
        </button>
        <button
          type="button"
          className="primary mobile-touch-btn"
          disabled={!projectId || busy || readOnlyDegraded}
          onClick={() => void handleCreateTerminal()}
        >
          <Plus size={14} />
          <span>新建终端</span>
        </button>
      </div>

      {error && <div className="mobile-error-banner">终端异常：{error}</div>}

      {tabs.length > 0 && (
        <div className="mobile-chip-row">
          {tabs.map((t) => (
            <div key={t.terminalId} className="mobile-term-chip-wrap">
              <button
                type="button"
                className={`mobile-chip ${activeTermId === t.terminalId ? 'active' : ''}`}
                onClick={() => setActiveTermId(t.terminalId)}
              >
                <TerminalIcon size={12} />
                <span>{t.title}</span>
              </button>
              <button
                type="button"
                className="ghost mobile-term-close-btn"
                aria-label={`关闭终端 ${t.title}`}
                disabled={busy || readOnlyDegraded}
                onClick={() => void handleCloseTerminal(t.terminalId)}
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      {!activeTermId ? (
        <div className="mobile-empty-card">
          <TerminalIcon size={20} />
          <span>当前项目暂无活跃主机终端，点击右上角「新建终端」启动。</span>
        </div>
      ) : (
        <>
          <pre ref={outputRef} className="mobile-term-output">
            {activeOutput || '已连接主机终端，在下方输入命令或按快捷控制键…'}
          </pre>

          <div className="mobile-term-quick-keys" role="group" aria-label="终端快捷控制键">
            <button type="button" className="ghost" onClick={() => void sendRaw('\x03')}>
              Ctrl+C
            </button>
            <button type="button" className="ghost" onClick={() => void sendRaw('\x04')}>
              Ctrl+D
            </button>
            <button type="button" className="ghost" onClick={() => void sendRaw('\t')}>
              Tab
            </button>
            <button type="button" className="ghost" onClick={() => void sendRaw('\x1b')}>
              Esc
            </button>
            <button type="button" className="ghost" onClick={() => void sendRaw('\x1b[A')}>
              ↑
            </button>
            <button type="button" className="ghost" onClick={() => void sendRaw('\x1b[B')}>
              ↓
            </button>
            <button type="button" className="ghost" onClick={() => void sendRaw('clear\r')}>
              清屏
            </button>
          </div>

          <form className="mobile-term-input-row" onSubmit={(e) => void handleSubmitCommand(e)}>
            <input
              type="text"
              className="mobile-search-input"
              value={cmdInput}
              onChange={(e) => setCmdInput(e.target.value)}
              placeholder="输入命令后发送…"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={readOnlyDegraded}
            />
            <button
              type="submit"
              className="primary mobile-touch-btn"
              disabled={readOnlyDegraded}
            >
              <Send size={14} />
              <span>发送</span>
            </button>
          </form>
        </>
      )}
    </div>
  )
}

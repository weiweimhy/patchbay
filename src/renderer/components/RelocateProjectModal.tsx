import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, FolderOpen, FolderSync, Info, X } from 'lucide-react'
import type { Project, RelocateProjectResult, Session } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { quickEditLifecycle } from '../stores/quickEditLifecycle'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { ModalShell } from './ModalShell'

function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? cleaned
}

function normalizeDisplayPathForCompare(rawPath: string): string {
  return rawPath.trim().replace(/[\\/]+$/, '')
}

function isAbsolutePathInput(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  // Windows drive root (`C:\...` or `C:/...`), UNC (`\\server\share`), or POSIX (`/path`)
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed) || trimmed.startsWith('/')
}

export interface RelocateProjectModalProps {
  open: boolean
  project: Project | null
  sessions: readonly Session[]
  onClose: () => void
  onRelocated?: (result: RelocateProjectResult) => void
}

export const RelocateProjectModal: React.FC<RelocateProjectModalProps> = ({
  open,
  project,
  sessions,
  onClose,
  onRelocated
}) => {
  const caps = useRemoteCapabilities()
  const sendingBySession = useChatStore((s) => s.sendingBySession)
  const pendingQuestionBySession = useChatStore((s) => s.pendingQuestionBySession)

  const [nextPath, setNextPath] = useState('')
  const [closeTerminals, setCloseTerminals] = useState(true)
  const [syncProjectName, setSyncProjectName] = useState(false)
  const [resetExternalSessions, setResetExternalSessions] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const projectId = project?.id ?? null
  const projectRootPath = project?.rootPath ?? ''
  const projectName = project?.name ?? ''

  useEffect(() => {
    if (!open || !projectId) return
    setNextPath(projectRootPath)
    setCloseTerminals(true)
    const oldBase = extractPathBasename(projectRootPath)
    setSyncProjectName(Boolean(oldBase && projectName.trim() === oldBase))
    setResetExternalSessions(false)
    setError(null)
    setSubmitting(false)
    setPicking(false)
  }, [open, projectId, projectRootPath, projectName])

  const busySessions = useMemo(() => {
    if (!project) return []
    return sessions.filter(
      (s) =>
        s.projectId === project.id &&
        (s.status === 'running' ||
          s.status === 'waiting-approval' ||
          s.status === 'waiting-input' ||
          Boolean(sendingBySession[s.id]) ||
          Boolean(pendingQuestionBySession[s.id]))
    )
  }, [project, sessions, sendingBySession, pendingQuestionBySession])

  const trimmedNext = nextPath.trim()
  const isValidAbsoluteInput = isAbsolutePathInput(trimmedNext)
  const newBasename = extractPathBasename(trimmedNext)
  const isUnchangedExact = Boolean(
    project &&
      normalizeDisplayPathForCompare(trimmedNext) ===
        normalizeDisplayPathForCompare(project.rootPath) &&
      !syncProjectName &&
      !resetExternalSessions
  )
  const canPickDirectory = !caps.isRemote

  const handleBrowse = async () => {
    if (!canPickDirectory || submitting || picking) return
    setPicking(true)
    setError(null)
    try {
      const chosen = await transport.pickDirectory()
      if (!mountedRef.current) return
      if (chosen) {
        setNextPath(chosen)
      }
    } catch (err) {
      if (!mountedRef.current) return
      setError(`打开文件夹选择器失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (mountedRef.current) {
        setPicking(false)
      }
    }
  }

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!project || submitting || busySessions.length > 0) return
    if (!trimmedNext || !isValidAbsoluteInput) {
      setError('请输入目标目录的绝对路径（如 D:\\workspace\\my-app 或 /path/to/repo）。')
      return
    }
    const guardOutcome = await quickEditLifecycle.requestRelocateProjectGuard(
      project.id,
      project.name
    )
    if (!guardOutcome.proceed || !mountedRef.current) {
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = await useWorkspaceStore.getState().relocateProject(project.id, trimmedNext, {
        closeTerminals,
        syncProjectName,
        resetExternalSessions
      })
      const notes: string[] = []
      if (result.previousVcsType !== result.project.vcsType) {
        notes.push(`VCS: ${result.project.vcsType.toUpperCase()}`)
      }
      if (result.closedTerminalIds.length > 0) {
        notes.push(`已关闭 ${result.closedTerminalIds.length} 个旧终端`)
      }
      const detail = notes.length > 0 ? `（${notes.join(' · ')}）` : ''
      pushToast({
        tone: 'success',
        message: `已更新「${result.project.name}」路径至 ${result.project.rootPath}${detail}`
      })
      onRelocated?.(result)
      onClose()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  return (
    <ModalShell
      open={open && Boolean(project)}
      onClose={onClose}
      busy={submitting}
      zIndexVar="confirm"
      ariaLabelledBy="relocate-project-modal-title"
      cardClassName="modal-card"
      initialFocusRef={inputRef}
      focusResetKey={project?.id}
    >
      {project && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          style={{ width: 'min(540px, 92vw)', display: 'flex', flexDirection: 'column' }}
        >
          <div className="modal-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <FolderSync size={16} />
              <h3
                id="relocate-project-modal-title"
                className="ellipsis"
                style={{ margin: 0, fontSize: 14, fontWeight: 600 }}
              >
                修改项目路径 · {project.name}
              </h3>
            </div>
            <button
              type="button"
              className="icon-btn"
              disabled={submitting}
              title="关闭 (Esc)"
              aria-label="关闭修改项目路径弹窗"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>

          <div
            className="modal-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '14px 16px' }}
          >
            {busySessions.length > 0 && (
              <div
                role="alert"
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '9px 11px',
                  borderRadius: 8,
                  border: '1px solid color-mix(in srgb, var(--amber) 45%, transparent)',
                  background: 'color-mix(in srgb, var(--amber) 12%, transparent)',
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: 'var(--text-0)'
                }}
              >
                <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0, marginTop: 2 }} />
                <div>
                  当前项目有 <strong>{busySessions.length}</strong> 个会话正在运行或等待审批/输入（
                  {busySessions
                    .slice(0, 2)
                    .map((s) => `「${s.title}」`)
                    .join('、')}
                  {busySessions.length > 2 ? ' 等' : ''}
                  ）。请先停止运行后再修改项目路径。
                </div>
              </div>
            )}

            {error && (
              <div className="wf-error-banner" role="alert">
                <span className="wf-inline-flex">
                  <AlertTriangle size={13} />
                  <span>{error}</span>
                </span>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label="关闭错误提示"
                  onClick={() => setError(null)}
                >
                  <X size={12} />
                </button>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-2)' }}>当前路径</span>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '7px 10px',
                  borderRadius: 6,
                  background: 'var(--bg-2)',
                  border: '1px solid var(--border-subtle)',
                  fontFamily: 'var(--mono)',
                  fontSize: 12,
                  color: project.rootPathMissing ? 'var(--red)' : 'var(--text-1)',
                  wordBreak: 'break-all'
                }}
              >
                <span>{project.rootPath}</span>
                {project.rootPathMissing && (
                  <span
                    className="badge"
                    style={{
                      flexShrink: 0,
                      color: 'var(--red)',
                      borderColor: 'color-mix(in srgb, var(--red) 45%, transparent)'
                    }}
                  >
                    目录不存在
                  </span>
                )}
              </div>
              {trimmedNext && !isValidAbsoluteInput && (
                <span style={{ fontSize: 11.5, color: 'var(--red)' }}>
                  请输入完整的绝对路径（例如 D:\workspace\my-app 或 /path/to/repo）。
                </span>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label
                htmlFor="relocate-project-path-input"
                style={{ fontSize: 12, color: 'var(--text-1)', fontWeight: 500 }}
              >
                新项目路径
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  id="relocate-project-path-input"
                  ref={inputRef}
                  type="text"
                  value={nextPath}
                  disabled={submitting}
                  placeholder="输入或选择新的项目文件夹绝对路径"
                  style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                  onChange={(e) => {
                    setNextPath(e.target.value)
                    if (error) setError(null)
                  }}
                />
                {canPickDirectory && (
                  <button
                    type="button"
                    disabled={submitting || picking}
                    onClick={() => void handleBrowse()}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}
                  >
                    <FolderOpen size={13} />
                    <span>{picking ? '选择中…' : '浏览…'}</span>
                  </button>
                )}
              </div>
              {trimmedNext && !isValidAbsoluteInput && (
                <span style={{ fontSize: 11.5, color: 'var(--red)' }}>
                  请输入完整的绝对路径（例如 D:\workspace\my-app 或 /path/to/repo）。
                </span>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: 'var(--text-1)',
                  cursor: submitting ? 'default' : 'pointer'
                }}
              >
                <input
                  type="checkbox"
                  checked={closeTerminals}
                  disabled={submitting}
                  onChange={(e) => setCloseTerminals(e.target.checked)}
                />
                <span>关闭该项目当前已打开的持久化终端（避免终端停留在旧目录）</span>
              </label>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: 'var(--text-1)',
                  cursor: submitting ? 'default' : 'pointer'
                }}
              >
                <input
                  type="checkbox"
                  checked={syncProjectName}
                  disabled={submitting}
                  onChange={(e) => setSyncProjectName(e.target.checked)}
                />
                <span>
                  同步将项目名称更新为新目录名
                  {newBasename ? `（${newBasename}）` : ''}
                </span>
              </label>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: 'var(--text-1)',
                  cursor: submitting ? 'default' : 'pointer'
                }}
              >
                <input
                  type="checkbox"
                  checked={resetExternalSessions}
                  disabled={submitting}
                  onChange={(e) => setResetExternalSessions(e.target.checked)}
                />
                <span>重置历史会话的底层引擎上下文（如切换到全新仓库，建议勾选以在新目录重新开线程）</span>
              </label>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                padding: '8px 10px',
                borderRadius: 8,
                background: 'var(--bg-2)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11.5,
                lineHeight: 1.5,
                color: 'var(--text-2)'
              }}
            >
              <Info size={13} style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                修改路径后，项目下的所有历史会话、分组、审批规则与 Token 统计将完整保留；历史会话中指向旧路径的文档链接会自动重映射到新目录，VCS 状态与文件树将按新目录重新加载。如切换到全新仓库，建议新建会话继续对话。
              </div>
            </div>
          </div>

          <div
            className="modal-footer"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 8,
              padding: '10px 16px',
              borderTop: '1px solid var(--border-subtle)'
            }}
          >
            <button type="button" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                submitting ||
                !trimmedNext ||
                !isValidAbsoluteInput ||
                busySessions.length > 0 ||
                isUnchangedExact
              }
            >
              {submitting ? '修改中…' : '确认修改路径'}
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  )
}

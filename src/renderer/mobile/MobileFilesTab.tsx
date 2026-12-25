import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileText,
  Folder,
  Loader2,
  RefreshCw,
  Search,
  X
} from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { FileContentResult, FileSearchMatch, FileTreeEntry } from '@shared/types'
import { ImagePreviewCanvas } from '../components/workbench/ImageFilePreview'
import { RichPreviewSurface } from '../components/workbench/RichFilePreview'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { canUseRemoteFileTransfer, triggerRemoteFileDownload } from '../utils/remoteFileTransfer'
import { formatByteSize } from '../utils/workbenchHelpers'

interface MobileFilesTabProps {
  readOnlyDegraded: boolean
  pendingOpenFile?: { projectId: string; relPath: string; nonce: number } | null
  onConsumePendingOpenFile?: () => void
}

export const MobileFilesTab: React.FC<MobileFilesTabProps> = ({
  readOnlyDegraded,
  pendingOpenFile = null,
  onConsumePendingOpenFile
}) => {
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
  const [relDir, setRelDir] = useState<string>('')
  const [entries, setEntries] = useState<FileTreeEntry[]>([])
  const [loadingDir, setLoadingDir] = useState(false)
  const [dirError, setDirError] = useState<string | null>(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<FileSearchMatch[]>([])
  const [searching, setSearching] = useState(false)

  const [previewPath, setPreviewPath] = useState<string | null>(null)
  const [previewFile, setPreviewFile] = useState<FileContentResult | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)

  const reqSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const canDownload = canUseRemoteFileTransfer(transport)

  // Keep project selection valid when workspace projects refresh
  useEffect(() => {
    if (projects.length === 0) {
      setProjectId('')
      return
    }
    if (!projectId || !projects.some((p) => p.id === projectId)) {
      setProjectId(activeSession?.projectId ?? selectedProjectId ?? projects[0]!.id)
      setRelDir('')
      setPreviewPath(null)
      setPreviewFile(null)
    }
  }, [projects, projectId, activeSession?.projectId, selectedProjectId])

  const effectiveWorktreePath = useMemo(() => {
    if (activeSession && activeSession.projectId === projectId) {
      return activeSession.worktreePath ?? null
    }
    return null
  }, [activeSession, projectId])

  const loadDirectory = useCallback(
    async (targetProjectId: string, targetDir: string) => {
      if (!targetProjectId) {
        setEntries([])
        return
      }
      const seq = ++reqSeqRef.current
      setLoadingDir(true)
      setDirError(null)
      try {
        const list = await transport.listDirectory(
          targetProjectId,
          targetDir,
          effectiveWorktreePath
        )
        if (seq !== reqSeqRef.current) return
        setEntries(list)
      } catch (err) {
        if (seq !== reqSeqRef.current) return
        setDirError(err instanceof Error ? err.message : String(err))
        setEntries([])
      } finally {
        if (seq === reqSeqRef.current) setLoadingDir(false)
      }
    },
    [effectiveWorktreePath]
  )

  useEffect(() => {
    if (!projectId || searchQuery.trim()) return
    void loadDirectory(projectId, relDir)
  }, [projectId, relDir, searchQuery, loadDirectory])

  // Debounced project file search
  useEffect(() => {
    const trimmed = searchQuery.trim()
    if (!trimmed || !projectId) {
      setSearchMatches([])
      setSearching(false)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      setSearching(true)
      void transport
        .searchProjectFiles(projectId, trimmed, 50, {
          includeDirectories: true,
          worktreePath: effectiveWorktreePath
        })
        .then((res) => {
          if (!cancelled) setSearchMatches(res)
        })
        .catch(() => {
          if (!cancelled) setSearchMatches([])
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, searchQuery, effectiveWorktreePath])

  const openFilePreview = useCallback(
    async (relPath: string, overrideProjectId?: string) => {
      const targetProjectId = overrideProjectId ?? projectId
      if (!targetProjectId) return
      const targetWorktreePath =
        activeSession && activeSession.projectId === targetProjectId
          ? activeSession.worktreePath ?? null
          : null
      const seq = ++previewSeqRef.current
      setPreviewPath(relPath)
      setPreviewFile(null)
      setPreviewError(null)
      setLoadingPreview(true)
      try {
        const file = await transport.readProjectFile(targetProjectId, relPath, targetWorktreePath)
        if (seq !== previewSeqRef.current) return
        setPreviewFile(file)
      } catch (err) {
        if (seq !== previewSeqRef.current) return
        setPreviewError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === previewSeqRef.current) setLoadingPreview(false)
      }
    },
    [projectId, activeSession]
  )

  useEffect(() => {
    if (!pendingOpenFile) return
    const { projectId: targetProjectId, relPath } = pendingOpenFile
    onConsumePendingOpenFile?.()
    if (targetProjectId && targetProjectId !== projectId) {
      setProjectId(targetProjectId)
    }
    const lastSlash = relPath.lastIndexOf('/')
    setRelDir(lastSlash > 0 ? relPath.slice(0, lastSlash) : '')
    void openFilePreview(relPath, targetProjectId)
  }, [pendingOpenFile, projectId, openFilePreview, onConsumePendingOpenFile])

  const handleDownloadCurrent = async () => {
    if (!projectId || !previewPath || !canDownload || downloading) return
    setDownloading(true)
    try {
      const fileName = await triggerRemoteFileDownload(transport, {
        projectId,
        relPath: previewPath,
        worktreePath: effectiveWorktreePath
      })
      pushToast({ message: `已开始下载：${fileName}`, tone: 'success', durationMs: 2200 })
    } catch (err) {
      pushToast({
        message: `下载失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    } finally {
      setDownloading(false)
    }
  }

  const breadcrumbs = useMemo(() => {
    if (!relDir) return []
    const parts = relDir.split('/').filter(Boolean)
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join('/')
    }))
  }, [relDir])

  // Full-screen Read-Only File Preview View
  if (previewPath) {
    return (
      <div className="mobile-tab-page mobile-files-preview-page">
        <div className="mobile-files-preview-bar">
          <button
            type="button"
            className="ghost mobile-touch-btn"
            onClick={() => {
              setPreviewPath(null)
              setPreviewFile(null)
              setPreviewError(null)
            }}
          >
            <ArrowLeft size={14} />
            <span>返回</span>
          </button>
          <span className="ellipsis mobile-files-preview-path" title={previewPath}>
            {previewPath}
          </span>
          <div className="mobile-files-preview-actions">
            <button
              type="button"
              className="ghost mobile-touch-btn"
              title="复制路径"
              onClick={() => {
                void copyToClipboard(previewPath).then((ok) => {
                  pushToast({
                    message: ok ? '已复制路径' : '复制路径失败',
                    tone: ok ? 'success' : 'error',
                    durationMs: 1800
                  })
                })
              }}
            >
              <Copy size={13} />
            </button>
            {canDownload && (
              <button
                type="button"
                className="primary mobile-touch-btn"
                disabled={downloading || readOnlyDegraded}
                onClick={() => void handleDownloadCurrent()}
              >
                {downloading ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                <span>下载</span>
              </button>
            )}
          </div>
        </div>

        <div className="mobile-files-preview-body">
          {loadingPreview ? (
            <div className="mobile-empty-card">
              <Loader2 size={16} className="spin" />
              <span>正在加载文件内容…</span>
            </div>
          ) : previewError ? (
            <div className="mobile-error-banner">
              <span>加载失败：{previewError}</span>
            </div>
          ) : !previewFile ? null : previewFile.isBinary ? (
            previewFile.imagePreview ? (
              <ImagePreviewCanvas
                relPath={previewFile.relPath}
                absPath={previewFile.absPath}
                imagePreview={previewFile.imagePreview}
              />
            ) : previewFile.richPreview ? (
              <RichPreviewSurface
                projectId={projectId}
                worktreePath={effectiveWorktreePath}
                relPath={previewFile.relPath}
                absPath={previewFile.absPath}
                richPreview={previewFile.richPreview}
              />
            ) : (
              <div className="mobile-empty-card">
                <span>二进制文件（{previewFile.relPath}），请点击上方「下载」在本机查看。</span>
              </div>
            )
          ) : (
            <div className="mobile-files-code-wrap">
              <div className="mobile-files-code-meta">
                <span className="badge">{previewFile.encoding}</span>
                <span className="badge">{previewFile.lineCount} 行</span>
                {typeof previewFile.fileSize === 'number' && (
                  <span className="badge">{formatByteSize(previewFile.fileSize)}</span>
                )}
                {previewFile.truncated && <span className="badge">已截断（仅前 2 MB）</span>}
              </div>
              <pre className="mobile-files-code-pre">{previewFile.content}</pre>
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="mobile-tab-page">
      <div className="mobile-section-bar">
        <select
          className="mobile-project-select"
          aria-label="选择项目"
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value)
            setRelDir('')
            setSearchQuery('')
          }}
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
          disabled={!projectId || loadingDir}
          onClick={() => void loadDirectory(projectId, relDir)}
        >
          <RefreshCw size={14} className={loadingDir ? 'spin' : ''} />
          <span>刷新</span>
        </button>
      </div>

      <div className="mobile-files-search-row">
        <Search size={14} className="mobile-files-search-icon" />
        <input
          type="search"
          className="mobile-search-input"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索项目内文件或文件夹…"
          disabled={!projectId}
        />
        {searchQuery && (
          <button
            type="button"
            className="ghost mobile-touch-btn"
            aria-label="清空搜索"
            onClick={() => setSearchQuery('')}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {!searchQuery.trim() && (
        <div className="mobile-files-breadcrumbs" role="navigation" aria-label="目录路径">
          <button
            type="button"
            className={`mobile-chip ${relDir === '' ? 'active' : ''}`}
            onClick={() => setRelDir('')}
          >
            根目录
          </button>
          {breadcrumbs.map((crumb) => (
            <React.Fragment key={crumb.path}>
              <ChevronRight size={12} style={{ opacity: 0.6, flexShrink: 0 }} />
              <button
                type="button"
                className={`mobile-chip ${relDir === crumb.path ? 'active' : ''}`}
                onClick={() => setRelDir(crumb.path)}
              >
                {crumb.label}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}

      {dirError && <div className="mobile-error-banner">读取目录失败：{dirError}</div>}

      {!projectId ? (
        <div className="mobile-empty-card">当前主机暂无可浏览项目。</div>
      ) : searchQuery.trim() ? (
        searching ? (
          <div className="mobile-empty-card">
            <Loader2 size={15} className="spin" />
            <span>搜索中…</span>
          </div>
        ) : searchMatches.length === 0 ? (
          <div className="mobile-empty-card">未找到匹配「{searchQuery.trim()}」的文件。</div>
        ) : (
          <div className="mobile-files-list">
            {searchMatches.map((m) => (
              <button
                key={m.relPath}
                type="button"
                className="mobile-file-row"
                onClick={() => {
                  if (m.isDirectory) {
                    setSearchQuery('')
                    setRelDir(m.relPath)
                  } else {
                    void openFilePreview(m.relPath)
                  }
                }}
              >
                {m.isDirectory ? <Folder size={15} /> : <FileCode2 size={15} />}
                <span className="mobile-file-row-copy">
                  <span className="mobile-file-row-name">{m.name}</span>
                  <span className="mobile-file-row-sub">{m.relPath}</span>
                </span>
              </button>
            ))}
          </div>
        )
      ) : loadingDir && entries.length === 0 ? (
        <div className="mobile-empty-card">
          <Loader2 size={15} className="spin" />
          <span>加载目录中…</span>
        </div>
      ) : entries.length === 0 ? (
        <div className="mobile-empty-card">当前目录为空。</div>
      ) : (
        <div className="mobile-files-list">
          {relDir && (
            <button
              type="button"
              className="mobile-file-row"
              onClick={() => {
                const parent = relDir.split('/').slice(0, -1).join('/')
                setRelDir(parent)
              }}
            >
              <ArrowLeft size={14} />
              <span className="mobile-file-row-name">..（返回上级）</span>
            </button>
          )}
          {entries.map((entry) => (
            <button
              key={entry.relPath}
              type="button"
              className="mobile-file-row"
              onClick={() => {
                if (entry.isDirectory) {
                  setRelDir(entry.relPath)
                } else {
                  void openFilePreview(entry.relPath)
                }
              }}
            >
              {entry.isDirectory ? <Folder size={15} /> : <FileText size={15} />}
              <span className="mobile-file-row-copy">
                <span className="mobile-file-row-name">{entry.name}</span>
              </span>
              {!entry.isDirectory && (
                <span className="mobile-file-row-size">{formatByteSize(entry.size)}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

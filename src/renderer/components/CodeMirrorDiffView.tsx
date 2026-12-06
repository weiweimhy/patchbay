import React, { useEffect, useRef, useState } from 'react'
import { Check, ExternalLink, RefreshCw, RotateCcw, Undo2 } from 'lucide-react'
import { EditorState } from '@codemirror/state'
import { EditorView, lineNumbers } from '@codemirror/view'
import { unifiedMergeView } from '@codemirror/merge'
import { oneDark } from '@codemirror/theme-one-dark'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { python } from '@codemirror/lang-python'
import type { DiffBaselineSource, FileDiffView } from '@shared/types'

interface CodeMirrorDiffViewProps {
  relPath: string
  view: FileDiffView
  readOnlyCommitDiff?: boolean
  sessionId?: string | null
  initialScrollTop?: number
  initialScrollLeft?: number
  onScrollChange?: (scrollTop: number, scrollLeft: number) => void
  onChangeBaselineSource?: (source: DiffBaselineSource) => void
  onAcceptHunk?: (hunkIndex: number) => Promise<void>
  onRevertHunk?: (hunkIndex: number) => Promise<void>
  onAcceptAll?: () => Promise<void>
  onRevertAll?: () => Promise<void>
  onUndo?: () => Promise<void>
  onRefresh?: () => Promise<void>
  onOpenInExternalIde?: (line?: number) => void
  onHeaderContextMenu?: (e: React.MouseEvent, line?: number) => void
  allowRevert?: boolean
  revertDisabledReason?: string | null
  allowExternalIde?: boolean
  externalIdeDisabledReason?: string | null
}

function languageExtensionFor(relPath: string) {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return javascript({ typescript: true, jsx: true })
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs'))
    return javascript({ jsx: true })
  if (lower.endsWith('.json')) return json()
  if (lower.endsWith('.md')) return markdown()
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return css()
  if (lower.endsWith('.html') || lower.endsWith('.xml')) return html()
  if (lower.endsWith('.py')) return python()
  return []
}

export const CodeMirrorDiffView: React.FC<CodeMirrorDiffViewProps> = ({
  relPath,
  view,
  readOnlyCommitDiff = false,
  sessionId,
  initialScrollTop = 0,
  initialScrollLeft = 0,
  onScrollChange,
  onChangeBaselineSource,
  onAcceptHunk,
  onRevertHunk,
  onAcceptAll,
  onRevertAll,
  onUndo,
  onRefresh,
  onOpenInExternalIde,
  onHeaderContextMenu,
  allowRevert = true,
  revertDisabledReason = null,
  allowExternalIde = true,
  externalIdeDisabledReason = null
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const onScrollChangeRef = useRef(onScrollChange)
  onScrollChangeRef.current = onScrollChange
  const latestScrollRef = useRef({ scrollTop: initialScrollTop, scrollLeft: initialScrollLeft })
  const [confirmRevertAll, setConfirmRevertAll] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    const state = EditorState.create({
      doc: view.diskContent,
      extensions: [
        lineNumbers(),
        oneDark,
        languageExtensionFor(relPath),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        unifiedMergeView({
          original: view.baselineContent,
          mergeControls: false,
          highlightChanges: true,
          gutter: true
        })
      ]
    })

    const editorView = new EditorView({ state, parent: container })
    const scrollDom = editorView.scrollDOM

    const restoreScroll = () => {
      const targetTop = latestScrollRef.current.scrollTop
      const targetLeft = latestScrollRef.current.scrollLeft
      if (targetTop > 0) scrollDom.scrollTop = targetTop
      if (targetLeft > 0) scrollDom.scrollLeft = targetLeft
    }
    restoreScroll()
    const restoreRaf = window.requestAnimationFrame(restoreScroll)

    let scrollRaf: number | null = null
    const handleScroll = () => {
      latestScrollRef.current = {
        scrollTop: scrollDom.scrollTop,
        scrollLeft: scrollDom.scrollLeft
      }
      if (scrollRaf !== null) return
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null
        onScrollChangeRef.current?.(
          latestScrollRef.current.scrollTop,
          latestScrollRef.current.scrollLeft
        )
      })
    }
    scrollDom.addEventListener('scroll', handleScroll, { passive: true })

    return () => {
      window.cancelAnimationFrame(restoreRaf)
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf)
        scrollRaf = null
      }
      latestScrollRef.current = {
        scrollTop: scrollDom.scrollTop,
        scrollLeft: scrollDom.scrollLeft
      }
      onScrollChangeRef.current?.(scrollDom.scrollTop, scrollDom.scrollLeft)
      scrollDom.removeEventListener('scroll', handleScroll)
      editorView.destroy()
    }
  }, [relPath, view.baselineContent, view.diskContent])

  const canMutateSession =
    !readOnlyCommitDiff && view.baselineSource === 'session' && Boolean(sessionId) && view.canMutate

  const runAction = async (fn?: () => Promise<void>) => {
    if (!fn || busy) return
    setBusy(true)
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const hasFileDiff = view.hunks.length > 0 || view.baselineExists !== view.diskExists ||
    view.baselineContent !== view.diskContent || (view.baselineSha256 !== undefined && view.baselineSha256 !== view.diskSha256)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* Diff Toolbar */}
      <div
        onContextMenu={(e) => {
          if (!onHeaderContextMenu) return
          const firstLine = view.hunks[0]?.newStart ?? 1
          onHeaderContextMenu(e, firstLine)
        }}
        style={{
          padding: '6px 10px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-0)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span
            className="ellipsis"
            style={{ fontFamily: 'var(--mono)', fontSize: 12, maxWidth: 260 }}
            title={relPath}
          >
            {relPath}
          </span>
          <span className="badge">{view.lineEnding}</span>
          <span className="badge">{view.hunks.length} Hunks</span>

          {!readOnlyCommitDiff && onChangeBaselineSource && (
            <div className="mode-lock" style={{ marginLeft: 4 }}>
              <button
                className={view.baselineSource === 'session' ? 'active' : ''}
                disabled={!sessionId}
                title={sessionId ? '对比本会话 Baseline' : '需选中会话才能使用 Session Baseline'}
                onClick={() => onChangeBaselineSource('session')}
              >
                Session Baseline
              </button>
              <button
                className={view.baselineSource === 'vcs' ? 'active' : ''}
                onClick={() => onChangeBaselineSource('vcs')}
              >
                VCS HEAD/BASE
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          {canMutateSession && (
            <>
              <button
                type="button"
                className="primary"
                disabled={busy || !hasFileDiff}
                onClick={() => void runAction(onAcceptAll)}
              >
                <Check size={12} />
                全部接受
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy || !hasFileDiff || !allowRevert}
                title={
                  allowRevert
                    ? '将整个文件回撤至 Session Baseline（自动备份至 trash/）'
                    : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
                }
                onClick={() => {
                  if (!allowRevert) return
                  setConfirmRevertAll(true)
                }}
              >
                <RotateCcw size={12} />
                全部回撤
              </button>
              <button
                type="button"
                disabled={busy || !view.canUndo}
                onClick={() => void runAction(onUndo)}
              >
                <Undo2 size={12} />
                Undo
              </button>
            </>
          )}
          {onOpenInExternalIde && (
            <button
              type="button"
              className="ghost"
              disabled={busy || !allowExternalIde}
              title={
                allowExternalIde
                  ? `在外部 IDE 打开 ${relPath}:${view.hunks[0]?.newStart ?? 1}`
                  : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
              }
              onClick={() => {
                if (!allowExternalIde) return
                onOpenInExternalIde(view.hunks[0]?.newStart ?? 1)
              }}
            >
              <ExternalLink size={12} />
              IDE
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="刷新 Diff"
              disabled={busy}
              onClick={() => void runAction(onRefresh)}
            >
              <RefreshCw size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Baseline unavailable / binary / action error notices */}
      {!readOnlyCommitDiff && view.baselineSource === 'session' && view.baselineState === 'unavailable' && (
        <div
          style={{
            padding: '6px 10px',
            background: 'rgba(148, 163, 184, 0.14)',
            color: 'var(--text-1)',
            fontSize: 12
          }}
        >
          当前文件缺少可靠的 Session Baseline 快照（未捕获或已过期），已自动禁用写回/回撤以防误删。
        </div>
      )}
      {view.isBinary && (
        <div
          style={{
            padding: '6px 10px',
            background: 'rgba(245, 158, 11, 0.14)',
            color: '#fcd34d',
            fontSize: 12
          }}
        >
          检测到二进制文件，不支持文本内联 Diff 或逐块写回。
        </div>
      )}
      {actionError && (
        <div
          style={{
            padding: '6px 10px',
            background: 'rgba(239, 68, 68, 0.15)',
            color: '#fca5a5',
            fontSize: 12
          }}
        >
          {actionError}
        </div>
      )}

      {/* External Disk Conflict Banner */}
      {view.externalConflict && (
        <div
          style={{
            padding: '6px 10px',
            background: 'rgba(245, 158, 11, 0.16)',
            color: '#fcd34d',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between'
          }}
        >
          <span>检测到外部程序或新 Turn 修改了磁盘文件，已保留旧 Baseline。</span>
          {onRefresh && <button onClick={() => void runAction(onRefresh)}>刷新磁盘视图</button>}
        </div>
      )}

      {/* Per-Hunk Accept / Revert Control Strip */}
      {canMutateSession && view.hunks.length > 0 && (
        <div
          style={{
            padding: '5px 10px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--bg-1)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            overflowX: 'auto',
            flexShrink: 0
          }}
        >
          <span style={{ fontSize: 11, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>
            逐块审阅：
          </span>
          {view.hunks.map((h) => (
            <div
              key={h.id}
              onContextMenu={(e) => {
                if (!onHeaderContextMenu) return
                onHeaderContextMenu(e, h.newStart)
              }}
              title="右键可在外部 IDE 定位到此 Hunk 起始行"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 6px',
                borderRadius: 5,
                border: '1px solid var(--border)',
                background: 'var(--bg-2)',
                whiteSpace: 'nowrap',
                fontSize: 11
              }}
            >
              <span>
                #{h.index + 1} (L{h.newStart} -{h.oldLines}/+{h.newLines})
              </span>
              <button
                className="ghost"
                style={{ color: '#86efac', padding: '1px 4px' }}
                disabled={busy}
                title="接受此 Hunk（合并进 Baseline）"
                onClick={() => void runAction(() => onAcceptHunk!(h.index))}
              >
                ✓
              </button>
              <button
                className="ghost"
                style={{ color: '#fca5a5', padding: '1px 4px' }}
                disabled={busy || !allowRevert}
                title={
                  allowRevert
                    ? '回撤此 Hunk（反向写回磁盘，可 Undo）'
                    : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
                }
                onClick={() => {
                  if (!allowRevert) return
                  void runAction(() => onRevertHunk!(h.index))
                }}
              >
                ↩
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Full-File Inline Diff Surface (CodeMirror 6 unifiedMergeView) */}
      <div ref={hostRef} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }} />

      {/* Mandatory Secondary Confirmation Modal for Revert All (Invariant #8) */}
      {confirmRevertAll && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ maxWidth: 460 }}>
            <div className="panel-header">
              <strong>确认全部回撤（安全护栏）</strong>
            </div>
            <div className="modal-body">
              <p style={{ margin: 0, lineHeight: 1.6 }}>
                即将把 <code>{relPath}</code> 全部回撤到 Session Baseline。回撤前会自动将当前磁盘版本备份至私有{' '}
                <code>trash/</code> 目录，随后可点击 <strong>Undo</strong> 一键恢复。
              </p>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button onClick={() => setConfirmRevertAll(false)}>取消</button>
                <button
                  className="danger"
                  onClick={async () => {
                    setConfirmRevertAll(false)
                    await runAction(onRevertAll)
                  }}
                >
                  确认全部回撤
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

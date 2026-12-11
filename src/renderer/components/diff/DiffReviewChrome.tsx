import React, { type RefObject } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  RotateCcw,
  Undo2,
  X
} from 'lucide-react'
import type { FileDiffView } from '@shared/types'
import { canShowAdoptDiskBaselineAction } from '../../utils/workbenchHelpers'

export interface DiffNoticeBannersProps {
  view: FileDiffView
  readOnlyCommitDiff: boolean
  shouldSkipEditor: boolean
  hasFileDiff: boolean
  isOnlyLineEndingOrBom: boolean
  actionError: string | null
  onDismissActionError: () => void
  busy: boolean
  canMutateSession: boolean
  allowRevert: boolean
  hasAcceptAll: boolean
  onRefresh?: () => void
  onAdoptDiskAsBaseline: () => void
}

export const DiffNoticeBanners: React.FC<DiffNoticeBannersProps> = ({
  view,
  readOnlyCommitDiff,
  shouldSkipEditor,
  hasFileDiff,
  isOnlyLineEndingOrBom,
  actionError,
  onDismissActionError,
  busy,
  canMutateSession,
  allowRevert,
  hasAcceptAll,
  onRefresh,
  onAdoptDiskAsBaseline
}) => {
  return (
    <>
      {/* Review Completed Banner */}
      {!hasFileDiff && !shouldSkipEditor && (
        <div className="diff-notice-banner diff-notice-success">
          <CheckCircle2 size={13} />
          <span>当前文件无未决改动（审阅已完成）。</span>
        </div>
      )}

      {/* GB18030 Read-Only Encoding Notice */}
      {!shouldSkipEditor && view.encoding === 'gb18030' && (
        <div className="diff-notice-banner diff-notice-info">
          <Info size={13} />
          <span>
            检测到 GB18030 / GBK 中文旧编码，已自动无乱码解码预览；为防止破坏原文件编码，仅支持只读 Diff 审阅。
          </span>
        </div>
      )}

      {/* Pure CRLF/LF or UTF-8 BOM Difference Notice */}
      {isOnlyLineEndingOrBom && (
        <div className="diff-notice-banner diff-notice-info">
          <Info size={13} />
          <span>
            仅换行符（CRLF ↔ LF）或 UTF-8 BOM 变更，文本正文内容完全一致（编辑器中无可视行差异）。
          </span>
        </div>
      )}

      {/* Baseline unavailable / action error notices */}
      {!readOnlyCommitDiff && view.baselineSource === 'session' && view.baselineState === 'unavailable' && (
        <div className="diff-notice-banner diff-notice-muted">
          当前文件缺少可靠的 Session Baseline 快照（未捕获或已过期），已自动禁用写回/回撤以防误删。
        </div>
      )}
      {!readOnlyCommitDiff &&
        !shouldSkipEditor &&
        view.baselineSource === 'vcs' &&
        view.baselineState === 'unavailable' && (
          <div className="diff-notice-banner diff-notice-muted">
            当前文件暂无 VCS HEAD/BASE 基线（如未跟踪新文件或非版本控制仓库），仅只读对比；如需清理未跟踪文件可在 VCS 面板执行安全 Discard。
          </div>
        )}
      {actionError && (
        <div className="diff-notice-banner diff-notice-danger">
          <span className="ellipsis">{actionError}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="关闭错误提示"
            onClick={onDismissActionError}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* External Disk Conflict Banner */}
      {view.externalConflict && (
        <div className="diff-notice-banner diff-notice-warn">
          <span className="diff-notice-warn-text">
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>
              检测到外部程序或新 Turn 修改了磁盘文件，已保留旧 Baseline；全部回撤将覆盖外部改动。
            </span>
          </span>
          <div className="diff-notice-actions">
            {onRefresh && (
              <button type="button" disabled={busy} onClick={onRefresh}>
                刷新磁盘视图
              </button>
            )}
            {canShowAdoptDiskBaselineAction({
              externalConflict: Boolean(view.externalConflict),
              canMutateSession,
              allowRevert,
              hasAcceptAll
            }) && (
              <button
                type="button"
                className="diff-notice-adopt-btn"
                disabled={busy}
                title="保留当前磁盘内容（含外部手改）并确认为新的 Session Baseline"
                onClick={onAdoptDiskAsBaseline}
              >
                <Check size={12} />
                采纳当前磁盘为新基线
              </button>
            )}
          </div>
        </div>
      )}
    </>
  )
}

export interface DiffFooterBarProps {
  view: FileDiffView
  shouldSkipEditor: boolean
  hunkCount: number
  activeHunkIndex: number
  canActionDiff: boolean
  canAcceptDiff: boolean
  canRevertDiff: boolean
  hasFileDiff: boolean
  busy: boolean
  allowRevert: boolean
  revertDisabledReason: string | null
  nextHunkButtonRef: RefObject<HTMLButtonElement | null>
  onNavigateHunk: (direction: 'prev' | 'next') => void
  onUndo: () => void
  onRevertAll: () => void
  onAcceptAll: () => void
}

export const DiffFooterBar: React.FC<DiffFooterBarProps> = ({
  view,
  shouldSkipEditor,
  hunkCount,
  activeHunkIndex,
  canActionDiff,
  canAcceptDiff,
  canRevertDiff,
  hasFileDiff,
  busy,
  allowRevert,
  revertDisabledReason,
  nextHunkButtonRef,
  onNavigateHunk,
  onUndo,
  onRevertAll,
  onAcceptAll
}) => {
  if (!((!shouldSkipEditor && hunkCount > 0) || canActionDiff)) {
    return null
  }

  return (
    <div className="diff-footer-bar" role="toolbar" aria-label="Diff 底部审阅操作栏">
      <div className="diff-footer-left">
        {!shouldSkipEditor && hunkCount > 0 && (
          <div className="diff-hunk-nav" role="group" aria-label="Hunk 块导航">
            <button
              type="button"
              className="icon-btn icon-btn-sm diff-hunk-nav-btn"
              title="上一块改动（Shift+F7；正文中也可按 Shift+Tab）"
              aria-label="上一块改动"
              onClick={() => onNavigateHunk('prev')}
            >
              <ChevronUp size={13} />
            </button>
            <span className="diff-hunk-nav-label">
              第 {activeHunkIndex >= 0 ? activeHunkIndex + 1 : '—'}/{hunkCount} 块
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm diff-hunk-nav-btn"
              ref={nextHunkButtonRef}
              title="下一块改动（F7；正文中也可按 Tab，Esc 返回操作栏）"
              aria-label="下一块改动"
              onClick={() => onNavigateHunk('next')}
            >
              <ChevronDown size={13} />
            </button>
          </div>
        )}

        {canAcceptDiff && hunkCount > 0 ? (
          <span className="diff-footer-hint">
            <kbd>Alt+Enter</kbd> 接受 · <kbd>Alt+⌫</kbd> 撤回
            {view.canUndo ? (
              <>
                {' '}· <kbd>Ctrl+Z</kbd> 撤销
              </>
            ) : null}
          </span>
        ) : !canAcceptDiff && canRevertDiff && hunkCount > 0 ? (
          <span className="diff-footer-hint">
            VCS HEAD/BASE · <kbd>Alt+⌫</kbd> 撤回改动块
            {view.canUndo ? (
              <>
                {' '}· <kbd>Ctrl+Z</kbd> 撤销
              </>
            ) : null}
          </span>
        ) : canActionDiff && view.canUndo ? (
          <span className="diff-footer-hint">
            <kbd>Ctrl+Z</kbd> 撤销上一步
          </span>
        ) : !canActionDiff && hunkCount > 0 ? (
          <span className="diff-footer-hint">只读对比 · Tab / F7 切换改动块</span>
        ) : null}
      </div>

      {canActionDiff && (
        <div className="diff-footer-right">
          <button
            type="button"
            className="diff-footer-btn diff-footer-btn--undo"
            disabled={busy || !view.canUndo || !allowRevert}
            title={
              !allowRevert
                ? revertDisabledReason ?? '主机远端安全策略已禁用回撤与还原操作'
                : '撤销上一次审阅写回操作 (Ctrl+Z)'
            }
            onClick={onUndo}
          >
            <Undo2 size={13} />
            <span>Undo</span>
          </button>

          <span className="diff-footer-sep" aria-hidden="true" />

          {canRevertDiff && (
            <button
              type="button"
              className="diff-footer-btn diff-footer-btn--revert"
              disabled={busy || !hasFileDiff || !allowRevert}
              title={
                allowRevert
                  ? view.baselineSource === 'vcs'
                    ? '将整个文件回撤至 VCS HEAD/BASE（自动备份至私有 trash/，可 Undo）'
                    : view.externalConflict
                      ? '高危警告：检测到外部手改冲突，全部回撤将覆盖外部修改（自动备份至 trash/）'
                      : '将整个文件回撤至 Session Baseline（自动备份至 trash/）'
                  : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
              }
              onClick={onRevertAll}
            >
              <RotateCcw size={13} />
              <span>全部回撤</span>
            </button>
          )}

          {canAcceptDiff && (
            <button
              type="button"
              className="diff-footer-btn diff-footer-btn--accept"
              disabled={busy || !hasFileDiff}
              title="接受当前文件的全部改动并更新 Session Baseline"
              onClick={onAcceptAll}
            >
              <Check size={13} />
              <span>全部接受</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

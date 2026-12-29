import React, { type RefObject } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  CornerDownRight,
  ExternalLink,
  Eye,
  FoldVertical,
  FolderSearch,
  MessageSquarePlus,
  MessagesSquare,
  RefreshCw,
  Search,
  WrapText
} from 'lucide-react'
import type {
  DiffBaselineSource,
  DiffReviewDispatchMode,
  FileDiffSummary,
  FileDiffView
} from '@shared/types'
import type { DiffReviewComment, SvgDiffViewMode } from '../../utils/diffReviewCommentsStore'
import { DiffReviewCapsulePopover } from './DiffAnnotationPopover'

export interface DiffToolbarHeaderProps {
  projectId: string | null
  relPath: string
  view: FileDiffView
  readOnlyCommitDiff: boolean
  isDetachedWindow: boolean
  sessionId?: string | null
  sessionTitle: string | null
  shouldSkipEditor: boolean
  displayHunkCount: number
  isOnlyLineEndingOrBom: boolean
  totalAdded: number
  totalRemoved: number
  busy: boolean
  targetIdeLine: number
  activeHunkIndex: number
  // Changed files switcher
  changedFiles: readonly FileDiffSummary[]
  visibleChangedFiles: readonly FileDiffSummary[]
  menuTestFileCount: number
  currentChangedIdx: number
  previousFile: FileDiffSummary | null
  nextFile: FileDiffSummary | null
  fileMenuOpen: boolean
  onToggleFileMenu: () => void
  onCloseFileMenu: () => void
  hideTestFilesInMenu: boolean
  onHideTestFilesInMenuChange: (next: boolean) => void
  fileSwitcherRef: RefObject<HTMLDivElement | null>
  onStepChangedFile: (direction: 'prev' | 'next') => void
  onSelectChangedFile?: (relPath: string) => void
  // SVG dual-mode toggle
  isSvgDualMode: boolean
  svgViewMode: SvgDiffViewMode
  onSvgViewModeChange: (mode: SvgDiffViewMode) => void
  // Review annotations
  isCommentComposerOpen: boolean
  onOpenCommentFromSelection: () => void
  reviewPopoverRef: RefObject<HTMLDivElement | null>
  reviewPopoverOpen: boolean
  onToggleReviewPopover: () => void
  onCloseReviewPopover: () => void
  projectCommentsCount: number
  projectCommentsByFile: ReadonlyArray<readonly [string, DiffReviewComment[]]>
  normalizedRelPath: string
  dispatchingComments: boolean
  onClearAllComments: () => void
  onOpenCommentFile?: (relPath: string) => void | Promise<void>
  onRemoveComment: (commentId: string) => void
  onDispatchComments: (mode: DiffReviewDispatchMode) => void
  // Editor utilities
  findOpen: boolean
  onToggleFind: () => void
  collapseUnchanged: boolean
  onToggleCollapseUnchanged?: () => void
  lineWrap: boolean
  onToggleLineWrap?: () => void
  onRevealInTree?: () => void
  onCopyRelPath: () => void
  allowExternalIde: boolean
  externalIdeDisabledReason: string | null
  hasExternalIdeHandler: boolean
  onOpenInExternalIde: (line?: number) => void
  onRefresh?: () => void
  onQuickAddToChat?: () => void
  onQuickAskInSideChat?: () => void
  // Row 2: baseline & hunk quick-jump
  onChangeBaselineSource?: (source: DiffBaselineSource) => void
  hunkStripRef: RefObject<HTMLDivElement | null>
  onScrollToHunk: (idx: number) => void
  onHeaderContextMenu?: (e: React.MouseEvent, line?: number) => void
}

export const DiffToolbarHeader: React.FC<DiffToolbarHeaderProps> = ({
  projectId,
  relPath,
  view,
  readOnlyCommitDiff,
  isDetachedWindow,
  sessionId,
  sessionTitle,
  shouldSkipEditor,
  displayHunkCount,
  isOnlyLineEndingOrBom,
  totalAdded,
  totalRemoved,
  busy,
  targetIdeLine,
  activeHunkIndex,
  changedFiles,
  visibleChangedFiles,
  menuTestFileCount,
  currentChangedIdx,
  previousFile,
  nextFile,
  fileMenuOpen,
  onToggleFileMenu,
  onCloseFileMenu,
  hideTestFilesInMenu,
  onHideTestFilesInMenuChange,
  fileSwitcherRef,
  onStepChangedFile,
  onSelectChangedFile,
  isSvgDualMode,
  svgViewMode,
  onSvgViewModeChange,
  isCommentComposerOpen,
  onOpenCommentFromSelection,
  reviewPopoverRef,
  reviewPopoverOpen,
  onToggleReviewPopover,
  onCloseReviewPopover,
  projectCommentsCount,
  projectCommentsByFile,
  normalizedRelPath,
  dispatchingComments,
  onClearAllComments,
  onOpenCommentFile,
  onRemoveComment,
  onDispatchComments,
  findOpen,
  onToggleFind,
  collapseUnchanged,
  onToggleCollapseUnchanged,
  lineWrap,
  onToggleLineWrap,
  onRevealInTree,
  onCopyRelPath,
  allowExternalIde,
  externalIdeDisabledReason,
  hasExternalIdeHandler,
  onOpenInExternalIde,
  onRefresh,
  onQuickAddToChat,
  onQuickAskInSideChat,
  onChangeBaselineSource,
  hunkStripRef,
  onScrollToHunk,
  onHeaderContextMenu
}) => {
  const showBaselineControls = !readOnlyCommitDiff && Boolean(onChangeBaselineSource)
  const showSessionHint =
    !readOnlyCommitDiff && view.baselineSource === 'session' && Boolean(sessionTitle)
  const showSecondaryLeft = showBaselineControls || showSessionHint
  const showHunkJumpStrip = !shouldSkipEditor && view.hunks.length > 0

  return (
    <div
      className="diff-toolbar"
      onContextMenu={(e) => {
        if (!onHeaderContextMenu) return
        onHeaderContextMenu(e, targetIdeLine)
      }}
    >
      {/* Row 1: Path, badges, session changed-file switcher & utility icons */}
      <div className="diff-toolbar-row diff-toolbar-row--primary">
        <div className="diff-toolbar-left">
          <span className="diff-toolbar-path" title={relPath}>
            {relPath}
          </span>
          <span className="badge">{view.lineEnding}</span>
          {view.encoding && view.encoding !== 'utf-8' && view.encoding !== 'binary' && (
            <span
              className="badge"
              title={`检测到文本编码：${view.encoding.toUpperCase()}`}
            >
              {view.encoding.toUpperCase()}
            </span>
          )}
          <span className="badge">{displayHunkCount} Hunks</span>
          {isOnlyLineEndingOrBom && (
            <span
              className="badge diff-eol-badge"
              title="仅换行符（CRLF ↔ LF）或 UTF-8 BOM 变更"
            >
              仅换行/BOM
            </span>
          )}
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="diff-stats-pill" title={`新增 ${totalAdded} 行，删除 ${totalRemoved} 行`}>
              <span className="diff-stat-add">+{totalAdded}</span>
              <span className="diff-stat-del">-{totalRemoved}</span>
            </span>
          )}
        </div>

        <div className="diff-toolbar-right">
          {changedFiles.length > 0 && onSelectChangedFile && (
            <div ref={fileSwitcherRef} className="diff-file-switcher">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                disabled={busy || !previousFile}
                title="上一个会话变更文件（Ctrl+PageUp）"
                aria-label="上一个会话变更文件"
                onClick={() => onStepChangedFile('prev')}
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                className={`ghost diff-file-switcher-trigger ${fileMenuOpen ? 'is-active' : ''}`}
                aria-haspopup="menu"
                aria-expanded={fileMenuOpen}
                title="查看并切换当前会话变更文件"
                onClick={onToggleFileMenu}
              >
                <span>
                  变更{' '}
                  {currentChangedIdx >= 0
                    ? `${currentChangedIdx + 1}/${visibleChangedFiles.length}`
                    : `(${visibleChangedFiles.length})`}
                </span>
                <ChevronDown size={11} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                disabled={busy || !nextFile}
                title="下一个会话变更文件（Ctrl+PageDown）"
                aria-label="下一个会话变更文件"
                onClick={() => onStepChangedFile('next')}
              >
                <ChevronRight size={13} />
              </button>

              {fileMenuOpen && (
                <div className="diff-file-switcher-menu" role="menu" aria-label="当前会话变更文件列表">
                  <div className="diff-file-switcher-menu-header">
                    <span>
                      当前会话变更文件 ({visibleChangedFiles.length}
                      {hideTestFilesInMenu && menuTestFileCount > 0 ? `/${changedFiles.length}` : ''})
                    </span>
                    <label
                      className={`diff-hide-tests-chip ${hideTestFilesInMenu ? 'is-active' : ''}`}
                      title={
                        menuTestFileCount > 0
                          ? `勾选隐藏测试文件（共 ${menuTestFileCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                          : '勾选隐藏测试文件（当前列表暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
                      }
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        className="diff-hide-tests-checkbox"
                        checked={hideTestFilesInMenu}
                        onChange={(e) => onHideTestFilesInMenuChange(e.target.checked)}
                      />
                      <span>隐藏测试文件 ({menuTestFileCount})</span>
                    </label>
                  </div>
                  <div className="diff-file-switcher-menu-list">
                    {visibleChangedFiles.length === 0 ? (
                      <div className="diff-file-switcher-empty">
                        当前变更均为测试文件
                      </div>
                    ) : (
                      visibleChangedFiles.map((item) => {
                        const isCurrent = item.relPath === relPath
                        return (
                          <button
                            key={item.relPath}
                            type="button"
                            role="menuitem"
                            className={`diff-file-switcher-item ${isCurrent ? 'active' : ''}`}
                            title={item.relPath}
                            onClick={() => {
                              onCloseFileMenu()
                              onSelectChangedFile(item.relPath)
                            }}
                          >
                            <span className="ellipsis diff-file-switcher-path">{item.relPath}</span>
                            <span className="diff-file-switcher-stats">
                              {item.statsSkipped ? (
                                <span className="badge">大文件</span>
                              ) : !item.hasBaseline ? (
                                <span
                                  className="badge"
                                  title="并发修改或缺少会话基线，仅只读审阅"
                                >
                                  只读
                                </span>
                              ) : (
                                <>
                                  <span className="diff-stat-add">+{item.addedLineCount}</span>
                                  <span className="diff-stat-del">-{item.removedLineCount}</span>
                                </>
                              )}
                            </span>
                          </button>
                        )
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {isSvgDualMode && (
            <div
              className="mode-lock diff-svg-mode-switch"
              role="group"
              aria-label="SVG Diff 视图模式切换"
              data-testid="svg-diff-mode-switch"
            >
              <button
                type="button"
                className={svgViewMode === 'visual' ? 'active' : ''}
                aria-pressed={svgViewMode === 'visual'}
                title="安全隔离的 SVG 视觉对比（禁用文本逐块写回）"
                onClick={() => onSvgViewModeChange('visual')}
              >
                <Eye size={12} />
                <span>视觉对比</span>
              </button>
              <button
                type="button"
                className={svgViewMode === 'source' ? 'active' : ''}
                aria-pressed={svgViewMode === 'source'}
                title="切换为源码内联 Diff（支持逐块接受 / 撤回与行内批注）"
                onClick={() => onSvgViewModeChange('source')}
              >
                <Code2 size={12} />
                <span>源码 Diff</span>
              </button>
            </div>
          )}

          {projectId && !shouldSkipEditor && (
            <button
              type="button"
              className={`ghost diff-add-comment-btn ${isCommentComposerOpen ? 'is-active' : ''}`}
              title="对当前行或选中代码行添加审阅批注（也可直接点击左侧行号）"
              aria-label="添加行内审阅批注"
              onClick={onOpenCommentFromSelection}
            >
              <MessageSquarePlus size={12} />
              <span>批注</span>
            </button>
          )}

          {projectId && projectCommentsCount > 0 && (
            <DiffReviewCapsulePopover
              reviewPopoverRef={reviewPopoverRef}
              reviewPopoverOpen={reviewPopoverOpen}
              onToggleOpen={onToggleReviewPopover}
              onClose={onCloseReviewPopover}
              projectCommentsCount={projectCommentsCount}
              projectCommentsByFile={projectCommentsByFile}
              normalizedRelPath={normalizedRelPath}
              isDetachedWindow={isDetachedWindow}
              dispatchingComments={dispatchingComments}
              onClearAll={onClearAllComments}
              onOpenCommentFile={onOpenCommentFile}
              onRemoveComment={onRemoveComment}
              onDispatchComments={onDispatchComments}
            />
          )}

          {!shouldSkipEditor && (
            <>
              <button
                type="button"
                className={`icon-btn icon-btn-sm ${findOpen ? 'is-active' : ''}`}
                title="文件内只读查找 (Ctrl+F) / 跳行 (Ctrl+G)"
                aria-label="文件内查找"
                aria-pressed={findOpen}
                onClick={onToggleFind}
              >
                <Search size={13} />
              </button>
              {onToggleCollapseUnchanged && (
                <button
                  type="button"
                  className={`icon-btn icon-btn-sm ${collapseUnchanged ? 'is-active' : ''}`}
                  title={collapseUnchanged ? '展开全部未改动行' : '折叠未改动行'}
                  aria-label="折叠未改动行"
                  aria-pressed={collapseUnchanged}
                  onClick={onToggleCollapseUnchanged}
                >
                  <FoldVertical size={13} />
                </button>
              )}
              {onToggleLineWrap && (
                <button
                  type="button"
                  className={`icon-btn icon-btn-sm ${lineWrap ? 'is-active' : ''}`}
                  title={lineWrap ? '关闭自动换行' : '开启自动换行'}
                  aria-label="切换自动换行"
                  aria-pressed={lineWrap}
                  onClick={onToggleLineWrap}
                >
                  <WrapText size={13} />
                </button>
              )}
            </>
          )}

          {!isDetachedWindow && onQuickAddToChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="将当前选区或文件上下文添加到对话"
              aria-label="添加到对话"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onQuickAddToChat}
            >
              <CornerDownRight size={13} />
            </button>
          )}
          {!isDetachedWindow && onQuickAskInSideChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在侧边聊天针对当前选区或文件提问（不污染主会话上下文）"
              aria-label="在侧边聊天提问"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onQuickAskInSideChat}
            >
              <MessagesSquare size={13} />
            </button>
          )}
          {onRevealInTree && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在文件树中定位此文件"
              aria-label="在文件树中定位此文件"
              onClick={onRevealInTree}
            >
              <FolderSearch size={13} />
            </button>
          )}

          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="复制相对路径"
            aria-label="复制相对路径"
            onClick={onCopyRelPath}
          >
            <Copy size={13} />
          </button>

          {hasExternalIdeHandler && (
            <button
              type="button"
              className="ghost"
              disabled={busy || !allowExternalIde}
              title={
                allowExternalIde
                  ? `在外部 IDE 打开 ${relPath}:${targetIdeLine}`
                  : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
              }
              onClick={() => onOpenInExternalIde(targetIdeLine)}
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
              aria-label="刷新 Diff"
              disabled={busy}
              onClick={onRefresh}
            >
              <RefreshCw size={13} className={busy ? 'spin' : undefined} />
            </button>
          )}
        </div>
      </div>

      {/* Row 2: Baseline switcher, session context & compact quick-jump hunk pills */}
      {(showSecondaryLeft || showHunkJumpStrip) && (
        <div className="diff-toolbar-row diff-toolbar-row--secondary">
          {showSecondaryLeft && (
            <div className="diff-toolbar-left">
              {showBaselineControls && onChangeBaselineSource && (
                <div className="mode-lock diff-baseline-switch">
                  <button
                    type="button"
                    className={view.baselineSource === 'session' ? 'active' : ''}
                    disabled={busy || !sessionId}
                    title={
                      sessionId
                        ? sessionTitle
                          ? `对比归属会话「${sessionTitle}」的 Session Baseline`
                          : '对比本会话 Baseline'
                        : '需选中会话才能使用 Session Baseline'
                    }
                    onClick={() => {
                      if (busy || !sessionId || view.baselineSource === 'session') return
                      onChangeBaselineSource('session')
                    }}
                  >
                    Session Baseline
                  </button>
                  <button
                    type="button"
                    className={view.baselineSource === 'vcs' ? 'active' : ''}
                    disabled={busy}
                    title="对比 VCS HEAD / BASE"
                    onClick={() => {
                      if (busy || view.baselineSource === 'vcs') return
                      onChangeBaselineSource('vcs')
                    }}
                  >
                    VCS HEAD/BASE
                  </button>
                </div>
              )}

              {showSessionHint && (
                <span className="diff-session-hint ellipsis" title={`归属会话：${sessionTitle}`}>
                  会话：{sessionTitle}
                </span>
              )}
            </div>
          )}

          {showHunkJumpStrip && (
            <div
              ref={hunkStripRef}
              className="diff-hunk-jump-strip"
              role="navigation"
              aria-label="改动块快速定位"
            >
              <span className="diff-hunk-jump-label">定位</span>
              {view.hunks.map((h, idx) => (
                <button
                  key={h.id}
                  type="button"
                  className={`diff-hunk-chip ${activeHunkIndex === idx ? 'active' : ''}`}
                  onClick={() => onScrollToHunk(idx)}
                  onContextMenu={(e) => {
                    if (!onHeaderContextMenu) return
                    onHeaderContextMenu(e, h.newStart)
                  }}
                  title={`跳转到改动块 #${h.index + 1}（L${h.newStart} · -${h.oldLines}/+${h.newLines}）；右键可在外部 IDE 打开`}
                >
                  <span className="diff-hunk-chip-idx">#{h.index + 1}</span>
                  <span className="diff-hunk-chip-line">L{h.newStart}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

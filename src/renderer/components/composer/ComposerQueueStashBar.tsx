import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CornerDownRight,
  CornerUpLeft,
  FileCode2,
  Hand,
  ListChecks,
  ListPlus,
  Loader2,
  Lock,
  Paperclip,
  Pencil,
  Pin,
  Play,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import type { PinnedSkillBinding } from '@shared/types'
import { formatEffortLabel } from '@shared/modelSpec'
import { pushToast } from '../../stores/toastStore'
import {
  resolveModelDisplay,
  resolveSelectedModelOption
} from '../../utils/composerPickerHelpers'
import type { QueuedPromptItem, QueuePauseState } from '../../utils/followUpQueueStore'
import {
  buildPromptStashPreview,
  MAX_STASH_ITEMS_PER_SESSION,
  type PromptStashItem
} from '../../utils/promptStashStore'

export interface ComposerQueueBarProps {
  sessionId: string
  sessionEngine: EngineId
  sessionModel: string | null
  focusSignal?: number
  models: ModelOption[]
  isSending: boolean
  isCompacting: boolean
  supportsSteer: boolean
  queuedItems: QueuedPromptItem[]
  queuePaused: QueuePauseState | null
  interruptingQueueItemId: string | null
  steeringQueueItemId: string | null
  onSteerQueueItem?: (itemId: string) => void | Promise<void>
  onUpdateQueueItem?: (itemId: string, nextText: string) => void
  onUpdateQueueItemOptions?: (
    itemId: string,
    patch: { model?: string | null; thoughtLevel?: string | null }
  ) => void
  onRemoveQueueItem?: (itemId: string) => void
  onMoveQueueItem?: (fromIndex: number, toIndex: number) => void
  onClearQueue?: () => void
  onResumeQueue?: () => void | Promise<void>
  onInterruptAndSendQueueItem?: (itemId: string) => void | Promise<void>
}

export const ComposerQueueBar: React.FC<ComposerQueueBarProps> = ({
  sessionId,
  sessionEngine,
  sessionModel,
  focusSignal,
  models,
  isSending,
  isCompacting,
  supportsSteer,
  queuedItems,
  queuePaused,
  interruptingQueueItemId,
  steeringQueueItemId,
  onSteerQueueItem,
  onUpdateQueueItem,
  onUpdateQueueItemOptions,
  onRemoveQueueItem,
  onMoveQueueItem,
  onClearQueue,
  onResumeQueue,
  onInterruptAndSendQueueItem
}) => {
  const queueEditComposingRef = useRef(false)
  const [queueCollapsed, setQueueCollapsed] = useState(false)
  const [editingQueueItemId, setEditingQueueItemId] = useState<string | null>(null)
  const [editingQueueText, setEditingQueueText] = useState('')
  const [modelEditingQueueItemId, setModelEditingQueueItemId] = useState<string | null>(null)

  useEffect(() => {
    setEditingQueueItemId(null)
    setEditingQueueText('')
    setModelEditingQueueItemId(null)
  }, [sessionId, focusSignal])

  // Reset inline queue editor / model picker if the edited item disappears (e.g. drained or removed)
  useEffect(() => {
    if (editingQueueItemId && !queuedItems.some((item) => item.id === editingQueueItemId)) {
      setEditingQueueItemId(null)
      setEditingQueueText('')
    }
    if (
      modelEditingQueueItemId &&
      !queuedItems.some((item) => item.id === modelEditingQueueItemId)
    ) {
      setModelEditingQueueItemId(null)
    }
  }, [editingQueueItemId, modelEditingQueueItemId, queuedItems])

  const startEditingQueueItem = useCallback((item: QueuedPromptItem) => {
    setQueueCollapsed(false)
    setEditingQueueItemId(item.id)
    setEditingQueueText(item.text)
  }, [])

  const cancelEditingQueueItem = useCallback(() => {
    setEditingQueueItemId(null)
    setEditingQueueText('')
    setModelEditingQueueItemId(null)
  }, [])

  const commitEditingQueueItem = useCallback(
    (item: QueuedPromptItem) => {
      const trimmed = editingQueueText.trim()
      if (!trimmed && (!item.attachments || item.attachments.length === 0)) {
        pushToast({
          id: 'followup-edit-empty',
          tone: 'warn',
          message: '追问文本不能为空，如需移除请点击删除按钮',
          durationMs: 2200
        })
        return
      }
      onUpdateQueueItem?.(item.id, trimmed)
      setEditingQueueItemId(null)
      setEditingQueueText('')
    },
    [editingQueueText, onUpdateQueueItem]
  )

  const hasLostQueuedImages = useMemo(
    () => queuedItems.some((item) => (item.lostImageCount ?? 0) > 0 && !item.attachments?.length),
    [queuedItems]
  )

  if (queuedItems.length === 0) return null

  return (
    <div
      className={`composer-queue-bar${queuePaused ? ' is-paused' : ''}${
        queueCollapsed ? ' is-collapsed' : ''
      }`}
      role="region"
      aria-label="待发追问队列"
    >
      <div className="composer-queue-header">
        <button
          type="button"
          className="composer-queue-toggle"
          aria-expanded={!queueCollapsed}
          onClick={() => setQueueCollapsed((v) => !v)}
        >
          {queueCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          <ListPlus size={12} className="composer-queue-icon" />
          <strong>待发队列 ({queuedItems.length})</strong>
          {queuePaused && (
            <span className="composer-queue-paused-pill">
              <AlertTriangle size={10} />
              <span>已暂停</span>
            </span>
          )}
        </button>

        <div className="composer-queue-header-actions">
          {queuePaused && onResumeQueue && (
            <button
              type="button"
              className="composer-queue-resume-btn"
              title="解除暂停并恢复队列自动发送"
              onClick={() => void onResumeQueue()}
            >
              <Play size={10} fill="currentColor" />
              <span>恢复自动发送</span>
            </button>
          )}
          {onClearQueue && (
            <button
              type="button"
              className="ghost composer-queue-clear-btn"
              title="清空当前会话全部待发追问"
              onClick={onClearQueue}
            >
              清空
            </button>
          )}
        </div>
      </div>

      {queuePaused && (
        <div className="composer-queue-pause-banner" role="status">
          <AlertTriangle size={12} style={{ flexShrink: 0 }} />
          <span className="ellipsis" title={queuePaused.reason}>
            {queuePaused.reason}
          </span>
        </div>
      )}

      {hasLostQueuedImages && !queueCollapsed && (
        <div className="composer-queue-lost-img-banner" role="status">
          <AlertTriangle size={11} style={{ flexShrink: 0 }} />
          <span>
            部分排队消息在刷新前包含内存图片，刷新后图片已失活（轻量文件路径已保留），请按需编辑或重新附加
          </span>
        </div>
      )}

      {!queueCollapsed && (
        <div className="composer-queue-list">
          {queuedItems.map((item, idx) => {
            const isEditing = editingQueueItemId === item.id
            const isModelEditing = modelEditingQueueItemId === item.id
            const isInterrupting = interruptingQueueItemId === item.id
            const attCount = item.attachments?.length ?? 0
            const refSessionCount = item.referencedSessions?.length ?? 0
            const lostImgCount = attCount === 0 ? (item.lostImageCount ?? 0) : 0
            const attTitle =
              attCount > 0 ? item.attachments!.map((a) => a.fileName).join('、') : undefined
            const refSessionTitle =
              refSessionCount > 0
                ? item.referencedSessions!.map((r) => r.title).join('、')
                : undefined
            const lostImgTitle =
              lostImgCount > 0
                ? `刷新前曾附带 ${lostImgCount} 张图片（${(item.lostImageNames ?? []).join('、') || '内存图片'}），刷新后已失活`
                : undefined
            const queueModelOption = resolveSelectedModelOption(item.model ?? sessionModel, models)
            const queueThoughtLevels = queueModelOption?.thoughtLevels ?? []
            const queueModelLabel = item.model
              ? resolveModelDisplay(item.model, models, sessionEngine).primary
              : null
            const queueEffortLabel = item.thoughtLevel ? formatEffortLabel(item.thoughtLevel) : null
            const queueOverrideSummary = [queueModelLabel, queueEffortLabel]
              .filter(Boolean)
              .join(' · ')
            return (
              <div
                key={item.id}
                className={`composer-queue-item${isEditing ? ' is-editing' : ''}${
                  isModelEditing ? ' has-model-picker' : ''
                }`}
              >
                <div className="composer-queue-item-main">
                  <span className="composer-queue-index">#{idx + 1}</span>
                  {isEditing ? (
                    <div className="composer-queue-edit-wrap">
                      <textarea
                        className="composer-queue-edit-input"
                        rows={2}
                        autoFocus
                        value={editingQueueText}
                        aria-label={`编辑第 ${idx + 1} 条待发追问`}
                        onChange={(e) => setEditingQueueText(e.target.value)}
                        onCompositionStart={() => {
                          queueEditComposingRef.current = true
                        }}
                        onCompositionEnd={() => {
                          queueEditComposingRef.current = false
                        }}
                        onKeyDown={(e) => {
                          if (
                            queueEditComposingRef.current ||
                            e.nativeEvent.isComposing ||
                            e.keyCode === 229
                          ) {
                            return
                          }
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            cancelEditingQueueItem()
                          } else if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
                            e.preventDefault()
                            commitEditingQueueItem(item)
                          }
                        }}
                      />
                      <div className="composer-queue-edit-actions">
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          title="保存修改 (Enter)"
                          aria-label="保存修改"
                          onClick={() => commitEditingQueueItem(item)}
                        >
                          <Check size={12} style={{ color: 'var(--green)' }} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          title="取消编辑 (Esc)"
                          aria-label="取消编辑"
                          onClick={cancelEditingQueueItem}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div
                        className="composer-queue-item-body"
                        title={item.text || refSessionTitle || attTitle || lostImgTitle || ''}
                        onDoubleClick={() => startEditingQueueItem(item)}
                      >
                        {item.isSlashCommand && (
                          <span
                            className="composer-queue-slash-badge"
                            title="出队时将走工作台斜杠命令/防重入压缩路由"
                          >
                            命令
                          </span>
                        )}
                        <span className="composer-queue-item-text">
                          {item.text ||
                            (refSessionCount > 0 && attCount === 0
                              ? '（引用历史对话）'
                              : attCount > 0
                                ? '（仅图片附件）'
                                : lostImgCount > 0
                                  ? '（原图片附件刷新后已失活）'
                                  : '（文件路径引用）')}
                        </span>
                        {!item.isSlashCommand && queueOverrideSummary && (
                          <span
                            className="composer-queue-model-badge"
                            title={`该条出队时单独使用：${queueOverrideSummary}`}
                          >
                            <Sparkles size={9} />
                            <span>{queueOverrideSummary}</span>
                          </span>
                        )}
                        {refSessionCount > 0 && (
                          <span
                            className="composer-queue-att-badge"
                            title={`引用对话：${refSessionTitle}`}
                          >
                            <span>@{refSessionCount} 对话</span>
                          </span>
                        )}
                        {attCount > 0 && (
                          <span className="composer-queue-att-badge" title={`附件：${attTitle}`}>
                            <Paperclip size={10} />
                            <span>{attCount}</span>
                          </span>
                        )}
                        {lostImgCount > 0 && (
                          <span className="composer-queue-lost-badge" title={lostImgTitle}>
                            <AlertTriangle size={10} />
                            <span>{lostImgCount} 图失活</span>
                          </span>
                        )}
                      </div>

                      <div className="composer-queue-item-actions">
                        {!item.isSlashCommand && onUpdateQueueItemOptions && models.length > 0 && (
                          <button
                            type="button"
                            className={`icon-btn icon-btn-sm composer-queue-model-btn${
                              item.model || item.thoughtLevel ? ' is-custom' : ''
                            }${isModelEditing ? ' is-open' : ''}`}
                            title="为该条追问单独指定模型或思考档"
                            aria-label="指定队列项模型或思考档"
                            aria-expanded={isModelEditing}
                            onClick={() =>
                              setModelEditingQueueItemId((cur) =>
                                cur === item.id ? null : item.id
                              )
                            }
                          >
                            <Sparkles size={11} />
                          </button>
                        )}
                        {supportsSteer && isSending && onSteerQueueItem && !item.isSlashCommand && (
                          <button
                            type="button"
                            className="composer-queue-steer-btn"
                            disabled={
                              isCompacting ||
                              steeringQueueItemId !== null ||
                              interruptingQueueItemId !== null
                            }
                            title="不中断当前正在执行的工具，将该条无损补充到当前回合（下一步推理生效）"
                            aria-label="补充到当前回合"
                            onClick={() => void onSteerQueueItem(item.id)}
                          >
                            {steeringQueueItemId === item.id ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <CornerDownRight size={11} />
                            )}
                            <span>补充</span>
                          </button>
                        )}
                        {onInterruptAndSendQueueItem && (
                          <button
                            type="button"
                            className="composer-queue-cutin-btn"
                            disabled={
                              isCompacting ||
                              steeringQueueItemId !== null ||
                              interruptingQueueItemId !== null
                            }
                            title={
                              isSending
                                ? '中止当前生成并立即执行此条追问'
                                : '立即执行此条追问'
                            }
                            aria-label={
                              isSending ? '中止当前并立即发送' : '立即发送此条追问'
                            }
                            onClick={() => void onInterruptAndSendQueueItem(item.id)}
                          >
                            {isInterrupting ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <Zap size={11} />
                            )}
                            <span>{isSending ? '插队发' : '立即发'}</span>
                          </button>
                        )}
                        {onUpdateQueueItem && (
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="编辑文本（保留原有附件）"
                            aria-label="编辑队列项"
                            onClick={() => startEditingQueueItem(item)}
                          >
                            <Pencil size={11} />
                          </button>
                        )}
                        {onMoveQueueItem && (
                          <>
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              disabled={idx === 0}
                              title="上移"
                              aria-label="上移队列项"
                              onClick={() => onMoveQueueItem(idx, idx - 1)}
                            >
                              <ChevronUp size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              disabled={idx === queuedItems.length - 1}
                              title="下移"
                              aria-label="下移队列项"
                              onClick={() => onMoveQueueItem(idx, idx + 1)}
                            >
                              <ChevronDown size={12} />
                            </button>
                          </>
                        )}
                        {onRemoveQueueItem && (
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm composer-queue-delete-btn"
                            title="删除此条"
                            aria-label="删除队列项"
                            onClick={() => onRemoveQueueItem(item.id)}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
                {isModelEditing && onUpdateQueueItemOptions && !item.isSlashCommand && (
                  <div className="composer-queue-model-row">
                    <span className="composer-queue-model-row-label">出队模型</span>
                    <select
                      className="composer-queue-model-select"
                      aria-label={`选择第 ${idx + 1} 条追问模型`}
                      value={item.model ?? ''}
                      onChange={(e) => {
                        const nextModel = e.target.value || null
                        const nextOpt = resolveSelectedModelOption(
                          nextModel ?? sessionModel,
                          models
                        )
                        const nextLevels = nextOpt?.thoughtLevels ?? []
                        const keepThought =
                          item.thoughtLevel && nextLevels.includes(item.thoughtLevel)
                            ? item.thoughtLevel
                            : null
                        onUpdateQueueItemOptions(item.id, {
                          model: nextModel,
                          thoughtLevel: keepThought
                        })
                      }}
                    >
                      <option value="">跟随会话模型</option>
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label || m.id}
                        </option>
                      ))}
                    </select>
                    {queueThoughtLevels.length > 0 && (
                      <select
                        className="composer-queue-effort-select"
                        aria-label={`选择第 ${idx + 1} 条追问思考档`}
                        value={item.thoughtLevel ?? ''}
                        onChange={(e) =>
                          onUpdateQueueItemOptions(item.id, {
                            thoughtLevel: e.target.value || null
                          })
                        }
                      >
                        <option value="">默认思考档</option>
                        {queueThoughtLevels.map((lvl) => (
                          <option key={lvl} value={lvl}>
                            {formatEffortLabel(lvl)}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      className="ghost composer-queue-model-done-btn"
                      onClick={() => setModelEditingQueueItemId(null)}
                    >
                      完成
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export interface ComposerStashBarProps {
  stashedItems: PromptStashItem[]
  onPopStashItem?: (itemId: string) => void
  onRemoveStashItem?: (itemId: string) => void
}

export const ComposerStashBar: React.FC<ComposerStashBarProps> = ({
  stashedItems,
  onPopStashItem,
  onRemoveStashItem
}) => {
  if (stashedItems.length === 0 || (!onPopStashItem && !onRemoveStashItem)) {
    return null
  }

  return (
    <div
      className="composer-stash-bar"
      role="region"
      aria-label="Prompt 暂存箱"
      data-testid="composer-stash-bar"
    >
      <span className="composer-stash-label">
        <Archive size={11} />
        <span>
          暂存箱 ({stashedItems.length}/{MAX_STASH_ITEMS_PER_SESSION})
        </span>
      </span>
      <div className="composer-stash-list">
        {stashedItems.map((item) => {
          const liveAtts = item.attachments?.length ?? 0
          const lostImgs = liveAtts === 0 ? (item.lostImageCount ?? 0) : 0
          const fileRefCount = item.fileRefs?.length ?? 0
          const preview = buildPromptStashPreview(item)
          const tooltipParts = [
            `点击恢复草稿：${item.text.trim() ? item.text.slice(0, 160) : preview}`,
            liveAtts > 0 ? `含 ${liveAtts} 个附件` : null,
            lostImgs > 0
              ? `刷新前曾附带 ${lostImgs} 张图片（${(item.lostImageNames ?? []).join('、') || '内存图片'}），刷新后已失活`
              : null,
            fileRefCount > 0 ? `文件引用：${item.fileRefs!.join('、')}` : null
          ].filter(Boolean)
          return (
            <div key={item.id} className="composer-stash-pill">
              <button
                type="button"
                className="composer-stash-pop-btn"
                title={tooltipParts.join('\n')}
                onClick={() => onPopStashItem?.(item.id)}
              >
                <span className="composer-stash-preview ellipsis">{preview}</span>
                {liveAtts > 0 && (
                  <span className="composer-stash-badge" title={`含 ${liveAtts} 个附件`}>
                    <Paperclip size={10} />
                    <span>{liveAtts}</span>
                  </span>
                )}
                {lostImgs > 0 && (
                  <span
                    className="composer-stash-badge is-warn"
                    title="刷新前曾含图片，已失活"
                  >
                    <AlertTriangle size={10} />
                    <span>{lostImgs}</span>
                  </span>
                )}
                {liveAtts === 0 && lostImgs === 0 && fileRefCount > 0 && (
                  <span className="composer-stash-badge" title={`含 ${fileRefCount} 个文件引用`}>
                    <FileCode2 size={10} />
                    <span>{fileRefCount}</span>
                  </span>
                )}
              </button>
              {onRemoveStashItem && (
                <button
                  type="button"
                  className="composer-stash-remove-btn"
                  title="删除此条暂存"
                  aria-label="删除暂存草稿"
                  onClick={() => onRemoveStashItem(item.id)}
                >
                  <X size={10} />
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface ComposerCardStripsProps {
  sessionMode: UnifiedMode
  isSending: boolean
  isCompacting: boolean
  aborting: boolean
  showTokenSpeedCap: boolean
  hasEnqueue: boolean
  onAbortClick: () => void | Promise<void>
  onForceStop?: () => void | Promise<void>
  editResendState: {
    messageId: string
    followingCount: number
    totalClearedCount: number
    previewText: string
  } | null
  onCancelEditResend?: () => void
  pinnedSkill: PinnedSkillBinding | null
  pinnedSkillCommand: string
  onPinnedSkillChange?: (skill: PinnedSkillBinding | null) => void | Promise<void>
  diffReviewCommentCount: number
  onInsertDiffReviewComments?: () => void
  onSendDiffReviewComments?: () => void
}

export const ComposerCardStrips: React.FC<ComposerCardStripsProps> = ({
  sessionMode,
  isSending,
  isCompacting,
  aborting,
  showTokenSpeedCap,
  hasEnqueue,
  onAbortClick,
  onForceStop,
  editResendState,
  onCancelEditResend,
  pinnedSkill,
  pinnedSkillCommand,
  onPinnedSkillChange,
  diffReviewCommentCount,
  onInsertDiffReviewComments,
  onSendDiffReviewComments
}) => {
  return (
    <>
      {/* Live Compacting / Aborting / First-turn Generating Status Strip */}
      {(isCompacting || (isSending && (aborting || !showTokenSpeedCap))) && (
        <div className="composer-status-strip" role="status">
          <div className="composer-status-strip-main">
            <Loader2 size={12} className="spin composer-status-spinner" />
            <span className="ellipsis">
              {isSending
                ? aborting
                  ? '正在中断生成…'
                  : hasEnqueue
                    ? '正在生成中 · 可继续输入并加入待发队列（Shift+Enter 换行）'
                    : '正在生成中 · 点击停止可中断（Enter 可继续起草换行）'
                : '正在压缩上下文并生成 Checkpoint…'}
            </span>
          </div>
          {isSending && (
            <div className="composer-status-stop-group">
              {!aborting && (
                <button
                  type="button"
                  className="composer-status-stop-btn"
                  disabled={aborting}
                  onClick={() => void onAbortClick()}
                >
                  <Square size={10} fill="currentColor" />
                  <span>停止</span>
                </button>
              )}
              {onForceStop && (
                <button
                  type="button"
                  className="composer-status-force-stop-btn"
                  title="软取消无响应时强杀底层 CLI 进程树并清理运行锁（二次确认）"
                  onClick={() => void onForceStop()}
                >
                  <span>强杀进程</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Active Edit-Resend Mode Strip (clears target & subsequent history on send) */}
      {editResendState && (
        <div className="composer-edit-resend-strip" role="status">
          <div className="composer-edit-resend-strip-main">
            <span className="composer-edit-resend-strip-icon" aria-hidden="true">
              <CornerUpLeft size={12} />
            </span>
            <strong>编辑重发</strong>
            <span className="composer-edit-resend-strip-desc ellipsis">
              {isSending
                ? '正在停止当前思考，完成后即可确认重发'
                : editResendState.followingCount > 0
                  ? `发送后将清除该消息及后续 ${editResendState.followingCount} 条聊天记录并重新生成`
                  : '发送后将替换该历史消息并重新生成'}
            </span>
          </div>
          {onCancelEditResend && (
            <button
              type="button"
              className="composer-edit-resend-strip-clear"
              title="退出编辑重发模式并恢复原草稿"
              aria-label="取消编辑重发"
              onClick={onCancelEditResend}
            >
              <X size={11} />
              <span>取消</span>
            </button>
          )}
        </div>
      )}

      {/* Persistent Always-on Skill Strip (survives across turns; obeys permission lock) */}
      {pinnedSkill && (
        <div className="composer-pinned-skill-strip" role="status">
          <div className="composer-collab-strip-main">
            <span className="composer-pinned-skill-icon" aria-hidden="true">
              <Pin size={12} />
            </span>
            <strong>常驻技能</strong>
            <code className="composer-pinned-skill-cmd">{pinnedSkillCommand}</code>
            {sessionMode === 'read-only' && (
              <span className="composer-pinned-skill-lock-tag is-readonly">
                <Lock size={10} aria-hidden="true" />
                <span>受只读锁约束</span>
              </span>
            )}
            {sessionMode === 'approve-edits' && (
              <span className="composer-pinned-skill-lock-tag">
                <Hand size={10} aria-hidden="true" />
                <span>服从审批锁</span>
              </span>
            )}
            {pinnedSkill.description && (
              <span className="composer-collab-strip-desc ellipsis">{pinnedSkill.description}</span>
            )}
          </div>
          {onPinnedSkillChange && (
            <button
              type="button"
              className="composer-collab-strip-clear"
              title={`解除常驻技能 ${pinnedSkillCommand}`}
              aria-label="解除常驻技能"
              onClick={() => void onPinnedSkillChange(null)}
            >
              <X size={11} />
              <span>解除</span>
            </button>
          )}
        </div>
      )}

      {/* Pending Diff Review Comments Quick Strip (P9.1) */}
      {diffReviewCommentCount > 0 &&
        (onInsertDiffReviewComments || onSendDiffReviewComments) && (
          <div
            className="composer-diff-review-bar"
            role="region"
            aria-label="待发 Diff 审阅批注"
          >
            <span className="composer-diff-review-label">
              <ListChecks size={12} />
              <span>当前项目有 {diffReviewCommentCount} 条待发 Diff 审阅批注</span>
            </span>
            <div className="composer-diff-review-actions">
              {onInsertDiffReviewComments && (
                <button type="button" className="ghost" onClick={onInsertDiffReviewComments}>
                  汇总插入输入框
                </button>
              )}
              {onSendDiffReviewComments && (
                <button
                  type="button"
                  className="primary"
                  disabled={isSending || isCompacting}
                  onClick={onSendDiffReviewComments}
                >
                  一键发送
                </button>
              )}
            </div>
          </div>
        )}
    </>
  )
}

export const ComposerQueueStashBar = {
  QueueBar: ComposerQueueBar,
  StashBar: ComposerStashBar,
  CardStrips: ComposerCardStrips
}

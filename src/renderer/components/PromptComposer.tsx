import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Upload } from 'lucide-react'
import type {
  EngineId,
  ModelOption,
  RateLimitInfo,
  ReasoningSummaryLevel,
  UnifiedMode
} from '@shared/events'
import type {
  ChatSessionReference,
  PinnedSkillBinding,
  Project,
  Session,
  StagedAttachment
} from '@shared/types'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import type { ChatQuoteItem } from '../utils/chatSelectionHelpers'
import { formatPinnedSkillCommand } from '../utils/collaborationModes'
import type { QueuedPromptItem, QueuePauseState } from '../utils/followUpQueueStore'
import type { PromptStashItem } from '../utils/promptStashStore'
import { ComposerCompletionPopup } from './ComposerCompletionPopup'
import {
  PromptTemplatePickerPopover,
  usePromptTemplatePicker
} from './PromptTemplatePickerPopover'
import { ComposerSpeedPopover } from './TokenSpeedChart'
import {
  ComposerAttachmentBar,
  ComposerAttachmentLightbox,
  ComposerQuotesBar,
  useComposerAttachmentLightbox,
  type ComposerAttachmentAnnotationBridge
} from './composer/ComposerAttachmentBar'
import {
  ComposerCardStrips,
  ComposerQueueBar,
  ComposerStashBar
} from './composer/ComposerQueueStashBar'
import {
  ComposerContextCap,
  ComposerContextPopover,
  ComposerTokenSpeedCap,
  useComposerContextMetrics,
  type ComposerHostContext,
  type ComposerTokenSpeedSource,
  type SessionContextMetrics
} from './composer/ComposerTokenSpeedCap'
import {
  ComposerToolbar,
  ComposerToolbarPopovers,
  useComposerPopovers
} from './composer/ComposerToolbar'
import {
  useComposerCompletions,
  type SlashCommandItem
} from './composer/useComposerCompletions'
import {
  useComposerCaretLayoutSync,
  useComposerDraft,
  type RunningSendMode
} from './composer/useComposerDraft'

export type {
  ComposerHostContext,
  ComposerTokenSpeedSource,
  RunningSendMode,
  SessionContextMetrics,
  SlashCommandItem
}

export interface PromptComposerProps {
  session: Session
  projectId: string | null
  project?: Project | null
  vcsBranch?: string | null
  vcsDirtyCount?: number
  hostContext?: ComposerHostContext | null
  hasConversation?: boolean
  tokenSpeedSource?: ComposerTokenSpeedSource | null
  rateLimit?: RateLimitInfo | null
  onOpenRemoteHost?: () => void
  onCopyProjectPath?: () => void | Promise<void>
  onOpenVcsPanel?: () => void
  value: string
  onChange: (next: string) => void
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  stagingCount?: number
  onStageFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  attachmentAnnotation?: ComposerAttachmentAnnotationBridge
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  quotes?: ChatQuoteItem[]
  onRemoveQuote?: (quoteId: string) => void
  onClearQuotes?: () => void
  referencedSessions?: ChatSessionReference[]
  onAddReferencedSession?: (ref: ChatSessionReference) => boolean | void
  onRemoveReferencedSession?: (sessionId: string) => void
  onOpenReferencedSession?: (sessionId: string) => void
  diffReviewCommentCount?: number
  onInsertDiffReviewComments?: () => void
  onSendDiffReviewComments?: () => void
  history: string[]
  models: ModelOption[]
  modelsLoading?: boolean
  onRefreshModels?: () => void
  onEnsureModelsLoaded?: () => void
  sessionContext?: SessionContextMetrics
  isSending: boolean
  isCompacting?: boolean
  canExport?: boolean
  collaborationModeId?: string
  onCollaborationModeChange?: (modeId: string) => void
  pinnedSkill?: PinnedSkillBinding | null
  onPinnedSkillChange?: (skill: PinnedSkillBinding | null) => void | Promise<void>
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode?: boolean
  turboModeReason?: string | null
  onSend: () => void | Promise<void>
  onBtwSubmit?: () => void | Promise<void>
  onSendAndMoveOn?: () => void | Promise<void>
  onCompactAndSend?: () => void | Promise<void>
  isCompactAndSending?: boolean
  nextActionableLabel?: string | null
  onAbort: () => void | Promise<void>
  onForceStop?: () => void | Promise<void>
  onModeChange: (mode: UnifiedMode) => void | Promise<void>
  onModelChange: (model: string | null) => void | Promise<void>
  modelPendingNextTurn?: boolean
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  onServiceTierChange?: (serviceTier: string | null) => void | Promise<void>
  onReasoningSummaryChange?: (summary: ReasoningSummaryLevel | null) => void | Promise<void>
  canSwitchEngineDirectly?: boolean
  onSwitchEmptyEngine?: (engine: EngineId) => void | Promise<void>
  onCompactContext?: () => void | Promise<void>
  onOpenSwitchEngine?: () => void
  onOpenContextSettings?: () => void
  onOpenGlobalUsage?: () => void
  onAnalyzeContextInSideChat?: () => void
  onOpenFilePreview?: (
    relPath: string,
    range?: { startLine?: number; endLine?: number }
  ) => void
  onSlashCommand: (commandId: string) => void
  focusSignal?: number
  editResendState?: {
    messageId: string
    followingCount: number
    totalClearedCount: number
    previewText: string
  } | null
  onCancelEditResend?: () => void
  queuedItems?: QueuedPromptItem[]
  queuePaused?: QueuePauseState | null
  interruptingQueueItemId?: string | null
  supportsSteer?: boolean
  steeringInFlight?: boolean
  steeringQueueItemId?: string | null
  onSteer?: () => void | Promise<void>
  onSteerQueueItem?: (itemId: string) => void | Promise<void>
  onEnqueue?: () => void | Promise<void>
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
  stashedItems?: PromptStashItem[]
  onStashDraft?: () => void
  onPopStashItem?: (itemId: string) => void
  onRemoveStashItem?: (itemId: string) => void
}

export const PromptComposer: React.FC<PromptComposerProps> = ({
  session,
  projectId,
  project = null,
  vcsBranch,
  vcsDirtyCount = 0,
  hostContext = null,
  hasConversation = false,
  tokenSpeedSource = null,
  rateLimit = null,
  onOpenRemoteHost,
  onCopyProjectPath,
  onOpenVcsPanel,
  value,
  onChange,
  attachments,
  previewUrls,
  stagingCount = 0,
  onStageFiles,
  onRemoveAttachment,
  attachmentAnnotation,
  onPaste,
  quotes = [],
  onRemoveQuote,
  onClearQuotes,
  referencedSessions = [],
  onAddReferencedSession,
  onRemoveReferencedSession,
  onOpenReferencedSession,
  diffReviewCommentCount = 0,
  onInsertDiffReviewComments,
  onSendDiffReviewComments,
  history,
  models,
  modelsLoading = false,
  onRefreshModels,
  onEnsureModelsLoaded,
  sessionContext,
  isSending,
  isCompacting = false,
  canExport = true,
  pinnedSkill = null,
  onPinnedSkillChange,
  canUseAutoMode,
  autoModeReason,
  canUseTurboMode = canUseAutoMode,
  turboModeReason = null,
  onSend,
  onBtwSubmit,
  onSendAndMoveOn,
  onCompactAndSend,
  isCompactAndSending = false,
  nextActionableLabel = null,
  onAbort,
  onForceStop,
  onModeChange,
  onModelChange,
  modelPendingNextTurn = false,
  serviceTier = null,
  reasoningSummary = null,
  onServiceTierChange,
  onReasoningSummaryChange,
  canSwitchEngineDirectly = false,
  onSwitchEmptyEngine,
  onCompactContext,
  onOpenSwitchEngine,
  onOpenContextSettings,
  onOpenGlobalUsage,
  onAnalyzeContextInSideChat,
  onOpenFilePreview,
  onSlashCommand,
  focusSignal,
  editResendState = null,
  onCancelEditResend,
  queuedItems = [],
  queuePaused = null,
  interruptingQueueItemId = null,
  supportsSteer = false,
  steeringInFlight = false,
  steeringQueueItemId = null,
  onSteer,
  onSteerQueueItem,
  onEnqueue,
  onUpdateQueueItem,
  onUpdateQueueItemOptions,
  onRemoveQueueItem,
  onMoveQueueItem,
  onClearQueue,
  onResumeQueue,
  onInterruptAndSendQueueItem,
  stashedItems = [],
  onStashDraft,
  onPopStashItem,
  onRemoveStashItem
}) => {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const editorShellRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composingRef = useRef(false)
  const [isComposing, setIsComposing] = useState(false)
  const [aborting, setAborting] = useState(false)

  const promptTemplates = useWorkspaceStore((s) => s.settings?.promptTemplates)
  const openSettingsTab = useWorkspaceStore((s) => s.openSettingsTab)

  const resetCompletionsRef = useRef<() => void>(() => {})
  const clearActiveTokenRef = useRef<() => void>(() => {})
  const closePopoversRef = useRef<() => void>(() => {})
  const openModelPopoverRef = useRef<() => void>(() => {})
  const restoreTemplateSelectionRef = useRef<(() => void) | null>(null)

  const focusTextarea = useCallback(() => {
    if (restoreTemplateSelectionRef.current) {
      restoreTemplateSelectionRef.current()
      return
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus())
  }, [])

  const handleSessionFocusReset = useCallback(() => {
    resetCompletionsRef.current()
    closePopoversRef.current()
    setAborting(false)
  }, [])

  const handleBeforeSubmitDispatch = useCallback(() => {
    closePopoversRef.current()
    clearActiveTokenRef.current()
  }, [])

  const handleOpenModelPopover = useCallback(() => {
    openModelPopoverRef.current()
  }, [])

  const hasEditResendState = Boolean(editResendState)

  const draft = useComposerDraft({
    sessionId: session.id,
    focusSignal,
    project,
    value,
    onChange,
    attachments,
    stagingCount,
    quotes,
    referencedSessionsCount: referencedSessions.length,
    onStageFiles,
    isSending,
    isCompacting,
    isCompactAndSending,
    hasEditResendState,
    supportsSteer,
    steeringInFlight,
    onSend,
    onBtwSubmit,
    onSendAndMoveOn,
    onSteer,
    onEnqueue,
    editorShellRef,
    textareaRef,
    backdropRef,
    composingRef,
    onSessionFocusReset: handleSessionFocusReset,
    onBeforeSubmitDispatch: handleBeforeSubmitDispatch
  })

  const completions = useComposerCompletions({
    sessionId: session.id,
    engine: session.engine,
    projectId,
    referencedSessions,
    onAddSessionReference: onAddReferencedSession,
    vcsBranch,
    value,
    normalizedPromptValue: draft.normalizedPromptValue,
    onChange,
    history,
    promptTemplates,
    isSending,
    isCompacting,
    canExport,
    canUseAutoMode,
    autoModeReason,
    canUseTurboMode,
    turboModeReason,
    canUseEnqueueAction: draft.canUseEnqueueAction,
    pinnedSkill,
    onPinnedSkillChange,
    onOpenVcsPanel,
    onOpenModelPopover: handleOpenModelPopover,
    onSlashCommand,
    textareaRef,
    scheduleCaretRestore: draft.scheduleCaretRestore,
    focusTextarea
  })

  resetCompletionsRef.current = completions.resetCompletionsOnSessionChange
  clearActiveTokenRef.current = completions.clearActiveToken

  const popovers = useComposerPopovers({
    shellRef,
    sessionEngine: session.engine,
    sessionMode: session.mode,
    hasActiveToken: Boolean(completions.activeToken),
    clearActiveToken: completions.clearActiveToken,
    canSwitchEngineDirectly,
    canUseAutoMode,
    canUseTurboMode,
    onEnsureModelsLoaded,
    onModelChange,
    onModeChange,
    onOpenSwitchEngine,
    onSwitchEmptyEngine,
    focusTextarea
  })

  closePopoversRef.current = popovers.closePopovers
  openModelPopoverRef.current = popovers.openModelPopover

  useComposerCaretLayoutSync({
    textareaRef,
    pendingCaretRef: draft.pendingCaretRef,
    value,
    hasInlineHighlights: completions.hasInlineHighlights,
    isComposing,
    syncTextareaLayout: draft.syncTextareaLayout,
    syncBackdropMetrics: draft.syncBackdropMetrics,
    syncBackdropScroll: draft.syncBackdropScroll
  })

  const lightbox = useComposerAttachmentLightbox({
    sessionId: session.id,
    focusSignal,
    attachments,
    previewUrls,
    onRemoveAttachment,
    attachmentAnnotation
  })

  const contextMetrics = useComposerContextMetrics({
    sessionContext,
    session,
    isCompacting,
    hasConversation
  })

  // Reset aborting transition once sending settles or when switching active sessions
  useEffect(() => {
    if (!isSending) {
      setAborting(false)
    }
  }, [isSending])

  useEffect(() => {
    setAborting(false)
  }, [session.id])

  const handleAbortClick = useCallback(async () => {
    if (aborting || !isSending) return
    setAborting(true)
    try {
      await onAbort()
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `停止生成失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setAborting(false)
    }
  }, [aborting, isSending, onAbort])

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    draft.clearPendingCaret()
    const next = e.target.value
    completions.resetHistoryBrowsing()
    onChange(next)
    if (composingRef.current) return
    completions.updateCaretToken(next, e.target.selectionStart ?? next.length)
  }

  const templatePicker = usePromptTemplatePicker({
    value,
    textareaRef,
    isOpen: popovers.openPopover === 'templates',
    activeSlashToken:
      completions.activeToken?.kind === '/'
        ? { start: completions.activeToken.start, end: completions.activeToken.end }
        : null,
    openPicker: popovers.toggleTemplatesPopover,
    closePicker: popovers.closePopovers,
    onChange,
    scheduleCaretRestore: draft.scheduleCaretRestore,
    onBeforeInsert: () => {
      completions.resetHistoryBrowsing()
      completions.clearActiveToken()
    }
  })
  restoreTemplateSelectionRef.current = templatePicker.restoreSelectionAndFocus

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Strictly guard CJK IME composition (never trigger send/select while choosing IME candidates!)
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '/') {
      e.preventDefault()
      templatePicker.toggleTemplatesPopover()
      return
    }
    if (completions.handleCompletionKeyDown(e)) return
    if (completions.handleHistoryKeyDown(e)) return
    draft.handleEnterKeyAction(e)
  }

  const pinnedSkillCommand = useMemo(
    () => (pinnedSkill ? formatPinnedSkillCommand(session.engine, pinnedSkill.name) : ''),
    [pinnedSkill, session.engine]
  )

  const isAutoModeDegraded =
    (session.mode === 'auto' && !canUseAutoMode) ||
    (session.mode === 'turbo' && !canUseTurboMode)
  const degradedModeReason =
    session.mode === 'turbo'
      ? (turboModeReason ?? '远端策略禁止完全权限模式，当前执行已降级锁定，建议切换为其他模式')
      : (autoModeReason ?? '远端策略禁止自动模式，当前执行已降级锁定，建议切换为「审批」或「只读」')

  const showTokenSpeedCap = Boolean(hasConversation)
  const showContextCap = !showTokenSpeedCap
  const hasCap = showTokenSpeedCap || showContextCap

  return (
    <div className="composer-dock">
      <div className="composer-shell" ref={shellRef}>
        {/* Token Speed Trend Bar Chart Popover anchored above Composer */}
        {popovers.speedPopoverOpen && showTokenSpeedCap && (
          <ComposerSpeedPopover
            sessionId={session.id}
            isSending={isSending}
            source={tokenSpeedSource}
            totalOutputTokens={contextMetrics.usage?.outputTokens ?? 0}
            onClose={popovers.closePopovers}
          />
        )}

        {/* Session Context & Usage Popover anchored above Composer */}
        {popovers.contextPopoverOpen && (
          <ComposerContextPopover
            metrics={contextMetrics}
            isSending={isSending}
            isCompacting={isCompacting}
            onClose={popovers.closePopovers}
            onAnalyzeContextInSideChat={onAnalyzeContextInSideChat}
            onCompactContext={onCompactContext}
            onOpenSwitchEngine={onOpenSwitchEngine}
            onOpenContextSettings={onOpenContextSettings}
            onOpenGlobalUsage={onOpenGlobalUsage}
          />
        )}

        {/* Toolbar Picker Popovers (Engine / Model / Always-on Skill / Permission Mode / Plus Menu) */}
        <ComposerToolbarPopovers
          session={session}
          projectId={projectId}
          openPopover={popovers.openPopover}
          setOpenPopover={popovers.setOpenPopover}
          models={models}
          modelsLoading={modelsLoading}
          onRefreshModels={onRefreshModels}
          serviceTier={serviceTier}
          reasoningSummary={reasoningSummary}
          onServiceTierChange={onServiceTierChange}
          onReasoningSummaryChange={onReasoningSummaryChange}
          canSwitchEngineDirectly={canSwitchEngineDirectly}
          selectDirectEngine={popovers.selectDirectEngine}
          selectModelId={popovers.selectModelId}
          pinnedSkill={pinnedSkill}
          onPinnedSkillChange={onPinnedSkillChange}
          composerCatalog={completions.composerCatalog}
          catalogLoading={completions.catalogLoading}
          refreshComposerCatalog={completions.refreshComposerCatalog}
          canUseAutoMode={canUseAutoMode}
          autoModeReason={autoModeReason}
          canUseTurboMode={canUseTurboMode}
          turboModeReason={turboModeReason}
          isAutoModeDegraded={isAutoModeDegraded}
          degradedModeReason={degradedModeReason}
          modeHighlightIdx={popovers.modeHighlightIdx}
          setModeHighlightIdx={popovers.setModeHighlightIdx}
          selectPermissionMode={popovers.selectPermissionMode}
          vcsDirtyCount={vcsDirtyCount}
          vcsFilesCount={completions.vcsFiles.length}
          onPickImages={() => fileInputRef.current?.click()}
          onTriggerAt={() => completions.triggerTokenFromMenu('@')}
          onTriggerSlash={() => completions.triggerTokenFromMenu('/')}
          onTriggerSkill={() =>
            completions.triggerTokenFromMenu(session.engine === 'codex' ? '$' : '/')
          }
          onOpenTemplates={templatePicker.toggleTemplatesPopover}
          promptTemplateCount={promptTemplates?.length ?? 0}
          onOpenPinnedSkills={onPinnedSkillChange ? popovers.toggleSkillPopover : undefined}
          onStashDraft={onStashDraft && !hasEditResendState ? onStashDraft : undefined}
          canStashDraft={Boolean(
            onStashDraft && !hasEditResendState && draft.hasStashableContent && stagingCount === 0
          )}
          onInsertVcsChanges={completions.handleInsertVcsChangesFromMenu}
          onTogglePlanMode={popovers.handleTogglePlanModeFromMenu}
          onCompactContext={onCompactContext}
          isSending={isSending}
          isCompacting={isCompacting}
          onOpenSwitchEngine={onOpenSwitchEngine}
          canExport={canExport}
          onExportMarkdown={() => onSlashCommand('export')}
          focusTextarea={focusTextarea}
        />

        {/* Dedicated Quick Prompt Templates Picker Popover (Toolbar button / Ctrl+/) */}
        {popovers.openPopover === 'templates' && (
          <PromptTemplatePickerPopover
            templates={promptTemplates}
            onPickTemplate={templatePicker.handlePickPromptTemplate}
            onClose={templatePicker.closeTemplatesPopover}
            onManagePromptTemplates={() => {
              templatePicker.clearSavedSelection()
              popovers.closePopovers()
              openSettingsTab('prompts')
            }}
          />
        )}

        {/* Unified Floating @context / /command / $skill Autocomplete Palette */}
        {completions.activeToken && (
          <ComposerCompletionPopup
            activeToken={completions.activeToken}
            engine={session.engine}
            hasProject={Boolean(projectId)}
            atItems={completions.atMentionItems}
            atLoading={completions.atLoading}
            slashItems={completions.slashPaletteItems}
            catalogLoading={completions.catalogLoading}
            onRefreshCatalog={completions.refreshComposerCatalog}
            onManagePromptTemplates={() => {
              completions.clearActiveToken()
              openSettingsTab('prompts')
            }}
            selectedIndex={completions.selectedIndex}
            onSelectIndex={completions.setSelectedIndex}
            onPickAtItem={completions.applyAtItemSelection}
            onPickSlashItem={completions.applySlashPaletteSelection}
            pinnedSkillName={pinnedSkill?.name ?? null}
            onTogglePinSkill={
              onPinnedSkillChange ? completions.handleTogglePinSkillFromPopup : undefined
            }
            itemRefs={completions.popupItemRefs}
          />
        )}

        {/* Antigravity-style Unified Frame: Context/Speed Cap + Embedded Follow-up Queue + Floating Composer Card */}
        <div
          className={`composer-frame${hasCap ? ' has-context-cap' : ''}${
            queuedItems.length > 0 ? ' has-queue' : ''
          }${queuedItems.length > 0 && queuePaused ? ' is-queue-paused' : ''}`}
        >
          {hasCap && (
            <div
              className="composer-context-cap"
              data-cap-mode={showTokenSpeedCap ? 'speed' : 'context'}
              aria-label={showTokenSpeedCap ? '当前会话 Token 输出速度' : '当前执行上下文'}
            >
              {showTokenSpeedCap ? (
                <ComposerTokenSpeedCap
                  sessionId={session.id}
                  engine={session.engine}
                  isSending={isSending}
                  isCompacting={isCompacting}
                  source={tokenSpeedSource}
                  rateLimit={rateLimit}
                  totalOutputTokens={contextMetrics.usage?.outputTokens ?? 0}
                  speedPopoverOpen={popovers.speedPopoverOpen}
                  onToggleSpeedPopover={popovers.toggleSpeedPopover}
                  onOpenGlobalUsage={onOpenGlobalUsage}
                  contextMetrics={contextMetrics}
                  contextPopoverOpen={popovers.contextPopoverOpen}
                  onToggleContextPopover={popovers.toggleContextPopover}
                  onCompactContext={onCompactContext}
                />
              ) : (
                <ComposerContextCap
                  engine={session.engine}
                  hostContext={hostContext}
                  project={project}
                  resolvedVcsBranch={completions.resolvedVcsBranch}
                  vcsDirtyCount={vcsDirtyCount}
                  rateLimit={rateLimit}
                  contextMetrics={contextMetrics}
                  contextPopoverOpen={popovers.contextPopoverOpen}
                  onToggleContextPopover={popovers.toggleContextPopover}
                  onCompactContext={onCompactContext}
                  isSending={isSending}
                  isCompacting={isCompacting}
                  onOpenRemoteHost={onOpenRemoteHost}
                  onCopyProjectPath={onCopyProjectPath}
                  onOpenVcsPanel={onOpenVcsPanel}
                  onOpenGlobalUsage={onOpenGlobalUsage}
                />
              )}
            </div>
          )}

          {/* Collapsible Per-Session Follow-up Queue Bar (P7.2, integrated inside composer-frame) */}
          <ComposerQueueBar
            sessionId={session.id}
            sessionEngine={session.engine}
            sessionModel={session.model}
            focusSignal={focusSignal}
            models={models}
            isSending={isSending}
            isCompacting={isCompacting}
            supportsSteer={supportsSteer}
            queuedItems={queuedItems}
            queuePaused={queuePaused}
            interruptingQueueItemId={interruptingQueueItemId}
            steeringQueueItemId={steeringQueueItemId}
            onSteerQueueItem={onSteerQueueItem}
            onUpdateQueueItem={onUpdateQueueItem}
            onUpdateQueueItemOptions={onUpdateQueueItemOptions}
            onRemoveQueueItem={onRemoveQueueItem}
            onMoveQueueItem={onMoveQueueItem}
            onClearQueue={onClearQueue}
            onResumeQueue={onResumeQueue}
            onInterruptAndSendQueueItem={onInterruptAndSendQueueItem}
          />

          {/* Main Floating Composer Card */}
          <div
            className={`composer-card ${draft.isDragging ? 'is-dragging' : ''}`}
            onDragOver={draft.handleDragOver}
            onDragLeave={draft.handleDragLeave}
            onDrop={draft.handleDrop}
          >
            {draft.isDragging && (
              <div className="composer-drop-overlay">
                <Upload size={16} />
                <span>
                  {draft.dragOverlayMode === 'chat-file'
                    ? '松开鼠标将文件引用添加到输入框'
                    : draft.dragOverlayMode === 'chat-text'
                      ? '松开鼠标将内容添加到输入框'
                      : '松开鼠标添加图片附件或本地文件（非图片自动转为路径引用）'}
                </span>
              </div>
            )}

            {/* Live Status / Edit-Resend / Always-on Skill / Diff Review Comments Strips */}
            <ComposerCardStrips
              sessionMode={session.mode}
              isSending={isSending}
              isCompacting={isCompacting}
              aborting={aborting}
              showTokenSpeedCap={showTokenSpeedCap}
              hasEnqueue={Boolean(onEnqueue)}
              onAbortClick={handleAbortClick}
              onForceStop={onForceStop}
              editResendState={editResendState}
              onCancelEditResend={onCancelEditResend}
              pinnedSkill={pinnedSkill}
              pinnedSkillCommand={pinnedSkillCommand}
              onPinnedSkillChange={onPinnedSkillChange}
              diffReviewCommentCount={diffReviewCommentCount}
              onInsertDiffReviewComments={onInsertDiffReviewComments}
              onSendDiffReviewComments={onSendDiffReviewComments}
            />

            {/* Per-session Prompt Stash Pills (P9.3, independent from AgentQuestionDock) */}
            <ComposerStashBar
              stashedItems={stashedItems}
              onPopStashItem={onPopStashItem}
              onRemoveStashItem={onRemoveStashItem}
            />

            {/* Quoted Selection Cards (Main Chat & Workbench Files) */}
            <ComposerQuotesBar
              quotes={quotes}
              onRemoveQuote={onRemoveQuote}
              onClearQuotes={onClearQuotes}
              onOpenFileQuote={onOpenFilePreview}
            />

            {/* Staged Image Thumbnails, Referenced @session & @file Chips */}
            <ComposerAttachmentBar
              attachments={attachments}
              previewUrls={previewUrls}
              stagingCount={stagingCount}
              referencedFiles={draft.referencedFiles}
              referencedSessions={referencedSessions}
              value={value}
              onChange={onChange}
              onRemoveAttachment={onRemoveAttachment}
              onOpenLightbox={lightbox.openLightbox}
              annotatedOrigins={lightbox.annotatedOrigins}
              onOpenAnnotator={lightbox.canAnnotateAttachments ? lightbox.openAnnotator : undefined}
              onRestoreOriginalAttachment={lightbox.canAnnotateAttachments ? lightbox.handleRestoreOriginalAttachment : undefined}
              onOpenFilePreview={onOpenFilePreview}
              onRemoveReferencedSession={onRemoveReferencedSession}
              onOpenReferencedSession={onOpenReferencedSession}
            />

            {/* Auto-growing Borderless Textarea with Antigravity-style inline token highlight overlay */}
            <div
              ref={editorShellRef}
              className={`composer-editor-shell${
                completions.hasInlineHighlights ? ' has-inline-highlights' : ''
              }${isComposing ? ' is-composing' : ''}`}
            >
              {completions.hasInlineHighlights && (
                <div
                  ref={backdropRef}
                  className="composer-textarea-backdrop"
                  aria-hidden="true"
                >
                  {completions.promptSegments.map((seg) =>
                    seg.kind === 'text' ? (
                      <React.Fragment key={seg.start}>{seg.text}</React.Fragment>
                    ) : (
                      <span
                        key={seg.start}
                        className={`composer-inline-token composer-inline-token-${seg.kind}`}
                      >
                        {seg.text}
                      </span>
                    )
                  )}
                  {draft.normalizedPromptValue.endsWith('\n') ? '\u200b' : null}
                </div>
              )}
              <textarea
                ref={textareaRef}
                rows={1}
                className="composer-textarea"
                placeholder={
                  isSending
                    ? draft.effectiveRunningMode === 'steer' && draft.canUseSteerAction
                      ? draft.canUseEnqueueAction
                        ? '正在生成中，输入补充指令注入当前回合（Alt+Enter 加入队列，Shift+Enter 换行）…'
                        : '正在生成中，输入补充指令注入当前回合（Shift+Enter 换行）…'
                      : draft.canUseEnqueueAction
                        ? draft.canUseSteerAction
                          ? '正在生成中，输入追问加入待发队列（Alt+Enter 补充当前轮，Shift+Enter 换行）…'
                          : '正在生成中，可继续输入追问并加入待发队列（Shift+Enter 换行）…'
                        : '正在生成中，可提前起草下一条指令…'
                    : quotes.length > 0
                      ? '针对以上引用内容继续提问或下达指令…（Enter 发送，Shift+Enter 换行）'
                      : `给 ${
                          session.engine === 'agy'
                            ? 'Antigravity'
                            : session.engine === 'codex'
                              ? 'Codex'
                              : 'WorkBuddy'
                        } 发送指令…  @ 文件与规则 · / 模板与命令（支持中文搜索）· Ctrl+/ 模板`
                }
                value={value}
                onChange={handleTextChange}
                onPaste={onPaste}
                onDragStart={() => {
                  draft.isInternalTextareaDragRef.current = true
                }}
                onDragEnd={() => {
                  draft.isInternalTextareaDragRef.current = false
                }}
                onScroll={() => {
                  draft.syncBackdropMetrics()
                  draft.syncBackdropScroll()
                }}
                onSelect={() => {
                  draft.syncBackdropMetrics()
                  draft.syncBackdropScroll()
                }}
                onFocusCapture={() => {
                  draft.syncTextareaLayout(true)
                }}
                onFocus={() => {
                  if (popovers.openPopover) popovers.closePopovers()
                }}
                onClick={(e) => {
                  if (popovers.openPopover) popovers.closePopovers()
                  completions.clearHistoryUnedited()
                  completions.updateCaretToken(value, e.currentTarget.selectionStart ?? value.length)
                  draft.syncBackdropScroll()
                }}
                onKeyUp={(e) => {
                  draft.syncBackdropScroll()
                  if (composingRef.current) return
                  if (
                    e.key === 'ArrowLeft' ||
                    e.key === 'ArrowRight' ||
                    e.key === 'Home' ||
                    e.key === 'End' ||
                    (!completions.activeToken && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
                  ) {
                    if (
                      e.key === 'ArrowLeft' ||
                      e.key === 'ArrowRight' ||
                      e.key === 'Home' ||
                      e.key === 'End'
                    ) {
                      completions.clearHistoryUnedited()
                    }
                    completions.updateCaretToken(
                      value,
                      e.currentTarget.selectionStart ?? value.length
                    )
                  }
                }}
                onBlur={() => {
                  composingRef.current = false
                  setIsComposing(false)
                }}
                onCompositionStart={() => {
                  composingRef.current = true
                  setIsComposing(true)
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false
                  setIsComposing(false)
                  completions.updateCaretToken(
                    e.currentTarget.value,
                    e.currentTarget.selectionStart ?? 0
                  )
                }}
                onKeyDown={handleKeyDown}
              />
            </div>

            {/* Hidden File Picker for Images & Local Files (non-image files auto-degrade to path references) */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                const picked = e.target.files ? [...e.target.files] : []
                if (picked.length > 0) draft.handleIncomingLocalFiles(picked)
                e.target.value = ''
              }}
            />

            {/* Bottom Micro-Toolbar */}
            <ComposerToolbar
              session={session}
              models={models}
              modelPendingNextTurn={modelPendingNextTurn}
              serviceTier={serviceTier}
              reasoningSummary={reasoningSummary}
              onServiceTierChange={onServiceTierChange}
              canSwitchEngineDirectly={canSwitchEngineDirectly}
              onOpenSwitchEngine={onOpenSwitchEngine}
              pinnedSkill={pinnedSkill}
              pinnedSkillCommand={pinnedSkillCommand}
              onPinnedSkillChange={onPinnedSkillChange}
              openPopover={popovers.openPopover}
              setOpenPopover={popovers.setOpenPopover}
              clearActiveToken={completions.clearActiveToken}
              onTogglePlusPopover={popovers.togglePlusPopover}
              onToggleTemplatesPopover={templatePicker.toggleTemplatesPopover}
              promptTemplateCount={promptTemplates?.length ?? 0}
              onToggleEnginePopover={popovers.toggleEnginePopover}
              onToggleModelPopover={popovers.toggleModelPopover}
              onToggleSkillPopover={popovers.toggleSkillPopover}
              onToggleModePopover={popovers.toggleModePopover}
              isAutoModeDegraded={isAutoModeDegraded}
              degradedModeReason={degradedModeReason}
              contextMetrics={contextMetrics}
              isSending={isSending}
              isCompacting={isCompacting}
              isCompactAndSending={isCompactAndSending}
              aborting={aborting}
              hasConversation={hasConversation}
              stagingCount={stagingCount}
              hasEditResendState={hasEditResendState}
              stashedItems={stashedItems}
              hasStashableContent={draft.hasStashableContent}
              onStashDraft={onStashDraft}
              sendOnEnter={draft.sendOnEnter}
              effectiveRunningMode={draft.effectiveRunningMode}
              canSwitchRunningMode={draft.canSwitchRunningMode}
              selectRunningSendMode={draft.selectRunningSendMode}
              canSubmitBtw={draft.canSubmitBtw}
              onBtwSubmit={onBtwSubmit}
              canUseSteerAction={draft.canUseSteerAction}
              canUseEnqueueAction={draft.canUseEnqueueAction}
              canSteer={draft.canSteer}
              canEnqueue={draft.canEnqueue}
              canSend={draft.canSend}
              hasQueueableContent={draft.hasQueueableContent}
              steeringInFlight={steeringInFlight}
              dispatchSteerOrSlashQueue={draft.dispatchSteerOrSlashQueue}
              onSteer={onSteer}
              onEnqueue={onEnqueue}
              onAbortClick={handleAbortClick}
              onSend={onSend}
              onSendAndMoveOn={onSendAndMoveOn}
              onCompactAndSend={onCompactAndSend}
              nextActionableLabel={nextActionableLabel}
            />
          </div>
        </div>
      </div>

      {/* Image Attachment Lightbox Preview (mounted outside .composer-shell container-type) */}
      <ComposerAttachmentLightbox lightbox={lightbox} />
    </div>
  )
}

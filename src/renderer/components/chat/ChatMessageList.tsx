import React, { memo } from 'react'
import type { EngineId } from '@shared/events'
import type { ChatMessage, ChatMessageFeedback } from '@shared/types'
import type {
  InheritedFoldPreference,
  SearchAutoExpandPatch
} from '../../utils/chatPaneHelpers'
import { ChatMessageCard, type ChatMessageCardProps } from './ChatMessageCard'
import type { MessageLightboxItem } from './MessageAttachmentsGallery'
import type { OpenWorkspacePathHandler } from './ToolCallItemView'

export interface ChatMessageListProps {
  visibleMessages: ChatMessage[]
  startIndex: number
  engine: EngineId
  measureMessageEl: (msgId: string) => (el: HTMLDivElement | null) => void
  activeEditResendTargetIndex: number | null
  isRetryBlocked: boolean
  retryTargetMessageId: string | null
  onRetryTurn: () => void
  retryDisabled: boolean
  retryingLastPrompt: boolean
  lastAssistantMessageId: string | null
  visibleErrorText: string | null
  visibleErrorCode: string | null
  foldStateByMsgId: Record<string, InheritedFoldPreference | undefined>
  globalProcessCollapsed: boolean
  defaultExpandThinking: boolean
  defaultExpandTools: boolean
  activeSearchExpand: SearchAutoExpandPatch | null
  searchMatchIdSet: ReadonlySet<string>
  activeSearchMatchMessageId: string | null
  searchPulseMessageId: string | null
  activeSearchQuery: string | null
  forkingMessageId: string | null
  activePendingQuestionMessageId: string | null
  visibleBackgroundTaskCallIds: ReadonlySet<string>
  focusedToolCall: { callId: string; nonce: number } | null
  expandedCodeBlocksByMsg: Record<string, Record<number, boolean> | undefined>
  onToggleFold: ChatMessageCardProps['onToggleFold']
  onToggleTurnProcessFold: (messageId: string, collapse: boolean) => void
  onExpandQuestionDock: () => void
  onReusePrompt: (msg: ChatMessage) => void
  onForkFromMessage: (messageId: string) => void
  onForkToWorktreeFromMessage?: (messageId: string) => void
  forkToWorktreeDisabled?: boolean
  forkToWorktreeDisabledReason?: string | null
  onSetFeedback: (messageId: string, feedback: ChatMessageFeedback | null) => void
  onOpenWorkspacePath: OpenWorkspacePathHandler
  onInspectSubagent: (callId: string) => void
  onInspectBackgroundTask: (callId: string) => void
  onOpenAttachmentLightbox: (items: MessageLightboxItem[], index: number) => void
  onOpenReferencedSession?: (sessionId: string) => void
}

export const ChatMessageList: React.FC<ChatMessageListProps> = memo(
  ({
    visibleMessages,
    startIndex,
    engine,
    measureMessageEl,
    activeEditResendTargetIndex,
    isRetryBlocked,
    retryTargetMessageId,
    onRetryTurn,
    retryDisabled,
    retryingLastPrompt,
    lastAssistantMessageId,
    visibleErrorText,
    visibleErrorCode,
    foldStateByMsgId,
    globalProcessCollapsed,
    defaultExpandThinking,
    defaultExpandTools,
    activeSearchExpand,
    searchMatchIdSet,
    activeSearchMatchMessageId,
    searchPulseMessageId,
    activeSearchQuery,
    forkingMessageId,
    activePendingQuestionMessageId,
    visibleBackgroundTaskCallIds,
    focusedToolCall,
    expandedCodeBlocksByMsg,
    onToggleFold,
    onToggleTurnProcessFold,
    onExpandQuestionDock,
    onReusePrompt,
    onForkFromMessage,
    onForkToWorktreeFromMessage,
    forkToWorktreeDisabled,
    forkToWorktreeDisabledReason,
    onSetFeedback,
    onOpenWorkspacePath,
    onInspectSubagent,
    onInspectBackgroundTask,
    onOpenAttachmentLightbox,
    onOpenReferencedSession
  }) => {
    return (
      <>
        {visibleMessages.map((msg, localIdx) => {
          const absoluteIdx = startIndex + localIdx
          const isEditResendTarget =
            activeEditResendTargetIndex !== null && absoluteIdx === activeEditResendTargetIndex
          const isPendingTruncate =
            activeEditResendTargetIndex !== null && absoluteIdx > activeEditResendTargetIndex
          const canRetryThisAssistant = !isRetryBlocked && retryTargetMessageId === msg.id
          return (
            <div key={msg.id} data-msg-id={msg.id} ref={measureMessageEl(msg.id)}>
              <ChatMessageCard
                msg={msg}
                engine={engine}
                foldPreference={foldStateByMsgId[msg.id]}
                globalProcessCollapsed={globalProcessCollapsed}
                defaultExpandThinking={defaultExpandThinking}
                defaultExpandTools={defaultExpandTools}
                searchForceExpand={activeSearchExpand?.messageId === msg.id ? activeSearchExpand : null}
                isTrailingErrorTurn={
                  msg.id === lastAssistantMessageId && Boolean(visibleErrorText)
                }
                externalErrorMessage={msg.id === lastAssistantMessageId ? visibleErrorText : null}
                externalErrorCode={msg.id === lastAssistantMessageId ? visibleErrorCode : null}
                onToggleFold={onToggleFold}
                onToggleTurnProcessFold={onToggleTurnProcessFold}
                expandedCodeBlocks={expandedCodeBlocksByMsg[msg.id]}
                isSearchMatch={searchMatchIdSet.has(msg.id)}
                isSearchActive={activeSearchMatchMessageId === msg.id}
                isSearchPulsing={searchPulseMessageId === msg.id}
                activeSearchQuery={activeSearchQuery}
                isForking={forkingMessageId === msg.id}
                forkDisabled={forkingMessageId !== null}
                isEditResendTarget={isEditResendTarget}
                isPendingTruncate={isPendingTruncate}
                isActiveQuestionMessage={activePendingQuestionMessageId === msg.id}
                onExpandQuestionDock={onExpandQuestionDock}
                onReusePrompt={onReusePrompt}
                onRetryTurn={canRetryThisAssistant ? onRetryTurn : undefined}
                retryDisabled={retryDisabled}
                isRetrying={retryingLastPrompt && canRetryThisAssistant}
                onForkFromMessage={onForkFromMessage}
                onForkToWorktreeFromMessage={onForkToWorktreeFromMessage}
                forkToWorktreeDisabled={forkToWorktreeDisabled}
                forkToWorktreeDisabledReason={forkToWorktreeDisabledReason}
                onSetFeedback={onSetFeedback}
                onOpenWorkspacePath={onOpenWorkspacePath}
                onInspectSubagent={onInspectSubagent}
                onInspectBackgroundTask={onInspectBackgroundTask}
                visibleBackgroundTaskCallIds={visibleBackgroundTaskCallIds}
                focusedToolCall={focusedToolCall}
                onOpenAttachmentLightbox={onOpenAttachmentLightbox}
                onOpenReferencedSession={onOpenReferencedSession}
              />
            </div>
          )
        })}
      </>
    )
  }
)

ChatMessageList.displayName = 'ChatMessageList'

import React from 'react'
import { AlertTriangle, KeyRound, Loader2, RotateCcw, X } from 'lucide-react'
import type { TrailingRetryContext } from '../../utils/chatPaneHelpers'

export interface ChatErrorCardProps {
  visibleErrorText: string
  errorKindLabel: string
  canResumeSession: boolean
  errorRetryTarget: TrailingRetryContext | null
  recoverableError: { code?: string | null } | null
  isRemote: boolean
  isResuming: boolean
  isSending: boolean
  retryingLastPrompt: boolean
  currentErrorKey: string | null
  onOpenEngineAuth: () => void
  onResumeSession: () => void
  onRetryLastUserMessage: (opts: {
    resumeFirst?: boolean
    target: TrailingRetryContext | null
  }) => void
  onDismissError: (key: string | null) => void
}

export const ChatErrorCard: React.FC<ChatErrorCardProps> = ({
  visibleErrorText,
  errorKindLabel,
  canResumeSession,
  errorRetryTarget,
  recoverableError,
  isRemote,
  isResuming,
  isSending,
  retryingLastPrompt,
  currentErrorKey,
  onOpenEngineAuth,
  onResumeSession,
  onRetryLastUserMessage,
  onDismissError
}) => (
  <div className="chat-error-card" role="alert">
    <div className="chat-error-main">
      <div className="chat-error-header">
        <span className="badge chat-error-kind-badge">
          <AlertTriangle size={11} />
          {errorKindLabel}
        </span>
        {canResumeSession && (
          <span className="chat-error-subhint">可保留历史上下文一键续接</span>
        )}
      </div>
      <div className="chat-error-message">{visibleErrorText}</div>
    </div>

    <div className="chat-error-actions">
      {recoverableError?.code === 'unauthorized' && !isRemote && (
        <button
          type="button"
          className="primary chat-watchdog-btn"
          title="打开引擎官方登录与热重载面板重新授权"
          onClick={onOpenEngineAuth}
        >
          <KeyRound size={12} />
          <span>前往引擎登录</span>
        </button>
      )}
      {canResumeSession && errorRetryTarget ? (
        <>
          <button
            type="button"
            className="ghost chat-watchdog-btn"
            disabled={isResuming || isSending || retryingLastPrompt}
            title="仅重启底层 CLI 进程并按原会话 ID 续接"
            onClick={onResumeSession}
          >
            {isResuming && !retryingLastPrompt ? (
              <Loader2 size={12} className="spin" />
            ) : (
              <RotateCcw size={12} />
            )}
            <span>{isResuming && !retryingLastPrompt ? '恢复中…' : '仅恢复'}</span>
          </button>
          <button
            type="button"
            className="primary chat-watchdog-btn"
            disabled={isResuming || isSending || retryingLastPrompt}
            title="重启底层 CLI 并一键重发上一条消息"
            onClick={() => onRetryLastUserMessage({ resumeFirst: true, target: errorRetryTarget })}
          >
            {retryingLastPrompt ? (
              <Loader2 size={12} className="spin" />
            ) : (
              <RotateCcw size={12} />
            )}
            <span>{retryingLastPrompt ? '重试中…' : '恢复并重试'}</span>
          </button>
        </>
      ) : canResumeSession ? (
        <button
          type="button"
          className="primary chat-watchdog-btn"
          disabled={isResuming || isSending}
          title="重启底层 CLI 进程并按原 externalSessionId 续接当前会话"
          onClick={onResumeSession}
        >
          {isResuming ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
          <span>{isResuming ? '恢复中…' : '恢复会话 (Resume)'}</span>
        </button>
      ) : (
        <>
          {errorRetryTarget && (
            <button
              type="button"
              className="primary chat-watchdog-btn"
              disabled={isSending || retryingLastPrompt}
              title="一键重发上一条消息"
              onClick={() => onRetryLastUserMessage({ target: errorRetryTarget })}
            >
              {retryingLastPrompt ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <RotateCcw size={12} />
              )}
              <span>{retryingLastPrompt ? '重试中…' : '重试'}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm chat-error-dismiss"
            title="关闭错误提示"
            aria-label="关闭错误提示"
            onClick={() => onDismissError(currentErrorKey)}
          >
            <X size={13} />
          </button>
        </>
      )}
    </div>
  </div>
)

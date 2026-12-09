import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  HelpCircle,
  Loader2,
  PenLine,
  Send,
  Sparkles
} from 'lucide-react'
import { pushToast } from '../stores/toastStore'
import {
  createEmptyDraftAnswer,
  extractStructuredQuestionAnswers,
  formatQuestionAnswersPrompt,
  getRecommendedOptionIndex,
  hasAnyRecommendedOption,
  isQuestionAnswered,
  type ParsedAgentQuestion,
  type QuestionDraftAnswer
} from '../utils/agentQuestionHelpers'

export interface AgentQuestionDockProps {
  messageId: string
  questions: readonly ParsedAgentQuestion[]
  disabled?: boolean
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  compact?: boolean
  onSubmitAnswers: (promptText: string) => Promise<boolean> | boolean | void
  onSubmitStructuredAnswers?: (
    answersByQuestionId: Record<string, string[]>,
    promptText: string
  ) => Promise<boolean> | boolean | void
  onFocusComposer?: () => void
}

export const AgentQuestionDock: React.FC<AgentQuestionDockProps> = ({
  messageId,
  questions,
  disabled = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  compact = false,
  onSubmitAnswers,
  onSubmitStructuredAnswers,
  onFocusComposer
}) => {
  const [internalCollapsed, setInternalCollapsed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [answersById, setAnswersById] = useState<Record<string, QuestionDraftAnswer>>({})
  const [submitting, setSubmitting] = useState(false)
  const customInputRef = useRef<HTMLInputElement | null>(null)
  const advanceTimerRef = useRef<number | null>(null)
  const submittingRef = useRef(false)
  const composingRef = useRef(false)
  const mountedRef = useRef(true)
  const controlledCollapsedRef = useRef(controlledCollapsed)
  controlledCollapsedRef.current = controlledCollapsed

  const collapsed = controlledCollapsed ?? internalCollapsed
  const setCollapsed = (next: boolean) => {
    if (controlledCollapsed === undefined) {
      setInternalCollapsed(next)
    }
    onCollapsedChange?.(next)
  }

  // Reset local interaction state ONLY when a new question message becomes active
  // (never clear user answers when toggling controlled collapsed state)
  useEffect(() => {
    setActiveIndex(0)
    setAnswersById({})
    submittingRef.current = false
    setSubmitting(false)
    if (controlledCollapsedRef.current === undefined) {
      setInternalCollapsed(false)
    }
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }
  }, [messageId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current)
      }
    }
  }, [])

  const safeIndex = Math.min(Math.max(0, activeIndex), Math.max(0, questions.length - 1))
  const activeQuestion = questions[safeIndex]

  const answeredCount = useMemo(
    () => questions.filter((q) => isQuestionAnswered(answersById[q.id])).length,
    [questions, answersById]
  )

  const hasRecommended = useMemo(() => hasAnyRecommendedOption(questions), [questions])

  const allRecommendedSelected = useMemo(() => {
    if (!hasRecommended) return false
    return questions.every((q) => {
      const recIdx = getRecommendedOptionIndex(q)
      if (recIdx < 0) return true
      const ans = answersById[q.id]
      return (
        Boolean(ans) &&
        !ans!.customEnabled &&
        ans!.selectedIndices.length === 1 &&
        ans!.selectedIndices[0] === recIdx
      )
    })
  }, [hasRecommended, questions, answersById])

  if (!activeQuestion) return null

  const activeAnswer = answersById[activeQuestion.id] ?? createEmptyDraftAnswer()
  const isBusy = disabled || submitting

  const findNextUnansweredIndex = (
    nextMap: Record<string, QuestionDraftAnswer>,
    fromIndex: number
  ): number => {
    for (let i = fromIndex + 1; i < questions.length; i++) {
      if (!isQuestionAnswered(nextMap[questions[i]!.id])) return i
    }
    for (let i = 0; i < fromIndex; i++) {
      if (!isQuestionAnswered(nextMap[questions[i]!.id])) return i
    }
    return -1
  }

  const handleToggleOption = (q: ParsedAgentQuestion, optIdx: number) => {
    if (isBusy) return
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }

    setAnswersById((prev) => {
      const cur = prev[q.id] ?? createEmptyDraftAnswer()
      let nextAnswer: QuestionDraftAnswer
      if (q.isMultiSelect) {
        const exists = cur.selectedIndices.includes(optIdx)
        nextAnswer = {
          ...cur,
          selectedIndices: exists
            ? cur.selectedIndices.filter((i) => i !== optIdx)
            : [...cur.selectedIndices, optIdx]
        }
      } else {
        nextAnswer = {
          ...cur,
          selectedIndices: [optIdx],
          customEnabled: false
        }
      }

      const nextMap = { ...prev, [q.id]: nextAnswer }
      if (!q.isMultiSelect && questions.length > 1) {
        const nextIdx = findNextUnansweredIndex(nextMap, safeIndex)
        if (nextIdx >= 0 && nextIdx !== safeIndex) {
          advanceTimerRef.current = window.setTimeout(() => {
            setActiveIndex(nextIdx)
            advanceTimerRef.current = null
          }, 120)
        }
      }
      return nextMap
    })
  }

  const handleActivateCustom = (q: ParsedAgentQuestion) => {
    if (isBusy) return
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }
    setAnswersById((prev) => {
      const cur = prev[q.id] ?? createEmptyDraftAnswer()
      const nextAnswer: QuestionDraftAnswer = q.isMultiSelect
        ? { ...cur, customEnabled: true }
        : { ...cur, selectedIndices: [], customEnabled: true }
      return { ...prev, [q.id]: nextAnswer }
    })
    window.requestAnimationFrame(() => {
      customInputRef.current?.focus()
    })
  }

  const handleCustomTextChange = (q: ParsedAgentQuestion, value: string) => {
    setAnswersById((prev) => {
      const cur = prev[q.id] ?? createEmptyDraftAnswer()
      const nextAnswer: QuestionDraftAnswer = q.isMultiSelect
        ? { ...cur, customEnabled: value.trim().length > 0 || cur.customEnabled, customText: value }
        : { ...cur, selectedIndices: [], customEnabled: true, customText: value }
      return { ...prev, [q.id]: nextAnswer }
    })
  }

  const handleSelectAllRecommended = () => {
    if (isBusy || !hasRecommended) return
    const nextMap: Record<string, QuestionDraftAnswer> = { ...answersById }
    for (const q of questions) {
      const recIdx = getRecommendedOptionIndex(q)
      if (recIdx >= 0) {
        nextMap[q.id] = {
          selectedIndices: [recIdx],
          customEnabled: false,
          customText: nextMap[q.id]?.customText ?? ''
        }
      }
    }
    setAnswersById(nextMap)
    if (collapsed) setCollapsed(false)
    if (questions.length > 1) {
      const nextUnanswered = findNextUnansweredIndex(nextMap, -1)
      if (nextUnanswered >= 0) {
        setActiveIndex(nextUnanswered)
      } else {
        setActiveIndex(questions.length - 1)
      }
    }
  }

  const handleSubmit = async () => {
    if (isBusy || submittingRef.current) return
    const prompt = formatQuestionAnswersPrompt(questions, answersById)
    if (!prompt) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      await (onSubmitStructuredAnswers
        ? onSubmitStructuredAnswers(
            extractStructuredQuestionAnswers(questions, answersById),
            prompt
          )
        : onSubmitAnswers(prompt))
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `提交待确认问题失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      submittingRef.current = false
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  const handleCustomInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      e.key !== 'Enter' ||
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229
    ) {
      return
    }
    e.preventDefault()
    if (!activeAnswer.customText.trim()) return
    if (questions.length > 1) {
      const nextIdx = findNextUnansweredIndex(answersById, safeIndex)
      if (nextIdx >= 0 && nextIdx !== safeIndex) {
        setActiveIndex(nextIdx)
        return
      }
    }
    void handleSubmit()
  }

  const handleFocusFreeInput = () => {
    setCollapsed(true)
    onFocusComposer?.()
  }

  return (
    <div
      className={`agent-question-dock${compact ? ' is-compact' : ''}${
        collapsed ? ' is-collapsed' : ''
      }`}
      role="region"
      aria-label="待确认问题"
    >
      <div className="agent-question-card">
        {/* Top Header Bar */}
        <div className="agent-question-header">
          <button
            type="button"
            className="agent-question-header-main"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed(!collapsed)}
          >
            <span className="agent-question-icon" aria-hidden="true">
              <HelpCircle size={13} />
            </span>
            <span className="agent-question-title">需要确认</span>
            {questions.length > 1 ? (
              <span className="agent-question-progress">
                {collapsed
                  ? `共 ${questions.length} 项 · 已选 ${answeredCount}/${questions.length}`
                  : `${safeIndex + 1} / ${questions.length}`}
              </span>
            ) : (
              collapsed && (
                <span className="agent-question-collapsed-preview ellipsis">
                  {activeQuestion.question}
                </span>
              )
            )}
          </button>

          <div className="agent-question-header-actions">
            {hasRecommended && !allRecommendedSelected && (
              <button
                type="button"
                className="agent-question-rec-btn"
                disabled={isBusy}
                title="一键选中所有带推荐标记的选项（选中后可确认或直接提交）"
                onClick={handleSelectAllRecommended}
              >
                <Sparkles size={11} />
                <span>{questions.length > 1 ? '全选推荐' : '选推荐'}</span>
              </button>
            )}

            {questions.length > 1 && !collapsed && (
              <div className="agent-question-nav-group" aria-label="切换问题">
                <button
                  type="button"
                  className="icon-btn icon-btn-sm agent-question-nav-btn"
                  disabled={safeIndex <= 0}
                  title="上一题"
                  aria-label="上一题"
                  onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm agent-question-nav-btn"
                  disabled={safeIndex >= questions.length - 1}
                  title="下一题"
                  aria-label="下一题"
                  onClick={() => setActiveIndex((i) => Math.min(questions.length - 1, i + 1))}
                >
                  <ChevronRight size={13} />
                </button>
              </div>
            )}

            <button
              type="button"
              className="icon-btn icon-btn-sm agent-question-collapse-btn"
              title={collapsed ? '展开选项面板' : '收起选项面板'}
              aria-label={collapsed ? '展开选项面板' : '收起选项面板'}
              aria-expanded={!collapsed}
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>
        </div>

        {!collapsed && (
          <>
            {/* Multi-question Pill Stepper */}
            {questions.length > 1 && (
              <div className="agent-question-tabs" role="tablist" aria-label="问题列表">
                {questions.map((q, idx) => {
                  const answered = isQuestionAnswered(answersById[q.id])
                  const isActive = idx === safeIndex
                  const tabLabel = q.header || q.question
                  return (
                    <button
                      key={q.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`agent-question-tab${isActive ? ' is-active' : ''}${
                        answered ? ' is-answered' : ''
                      }`}
                      title={q.question}
                      onClick={() => setActiveIndex(idx)}
                    >
                      <span className="agent-question-tab-num">
                        {answered ? <Check size={10} strokeWidth={2.6} /> : idx + 1}
                      </span>
                      <span className="agent-question-tab-text ellipsis">{tabLabel}</span>
                    </button>
                  )
                })}
              </div>
            )}

            {/* Active Question Body */}
            <div className="agent-question-body">
              <div className="agent-question-prompt-row">
                <div className="agent-question-prompt-text">{activeQuestion.question}</div>
                <span className="agent-question-mode-pill">
                  {activeQuestion.isMultiSelect ? '多选' : '单选'}
                </span>
              </div>

              <div
                className="agent-question-options"
                role={activeQuestion.isMultiSelect ? 'group' : 'radiogroup'}
                aria-label={activeQuestion.question}
              >
                {activeQuestion.options.map((opt) => {
                  const isSelected = activeAnswer.selectedIndices.includes(opt.index)
                  return (
                    <button
                      key={`${activeQuestion.id}-opt-${opt.index}`}
                      type="button"
                      role={activeQuestion.isMultiSelect ? 'checkbox' : 'radio'}
                      aria-checked={isSelected}
                      disabled={isBusy}
                      className={`agent-question-option${isSelected ? ' is-selected' : ''}${
                        opt.isRecommended ? ' is-recommended' : ''
                      }`}
                      onClick={() => handleToggleOption(activeQuestion, opt.index)}
                    >
                      <span
                        className={`agent-question-indicator${
                          activeQuestion.isMultiSelect ? ' is-multi' : ' is-single'
                        }${isSelected ? ' is-checked' : ''}`}
                        aria-hidden="true"
                      >
                        {isSelected &&
                          (activeQuestion.isMultiSelect ? (
                            <Check size={10} strokeWidth={3} />
                          ) : (
                            <span className="agent-question-radio-dot" />
                          ))}
                      </span>
                      <span className="agent-question-opt-index">{opt.index + 1}</span>
                      <span className="agent-question-opt-label">{opt.label}</span>
                      {opt.isRecommended && (
                        <span className="agent-question-rec-tag">推荐</span>
                      )}
                    </button>
                  )
                })}

                {/* Built-in Custom Input Option ("其他 / 自定义输入") */}
                <div
                  className={`agent-question-option agent-question-custom-row${
                    activeAnswer.customEnabled ? ' is-selected' : ''
                  }`}
                  onClick={() => {
                    if (!activeAnswer.customEnabled) {
                      handleActivateCustom(activeQuestion)
                    } else {
                      customInputRef.current?.focus()
                    }
                  }}
                >
                  <span
                    className={`agent-question-indicator${
                      activeQuestion.isMultiSelect ? ' is-multi' : ' is-single'
                    }${activeAnswer.customEnabled ? ' is-checked' : ''}`}
                    aria-hidden="true"
                  >
                    {activeAnswer.customEnabled &&
                      (activeQuestion.isMultiSelect ? (
                        <Check size={10} strokeWidth={3} />
                      ) : (
                        <span className="agent-question-radio-dot" />
                      ))}
                  </span>
                  <span className="agent-question-opt-index agent-question-custom-icon">
                    <PenLine size={11} />
                  </span>
                  <input
                    ref={customInputRef}
                    type={activeQuestion.isSecret ? 'password' : 'text'}
                    className="agent-question-custom-input"
                    disabled={isBusy}
                    value={activeAnswer.customText}
                    placeholder={
                      activeQuestion.isMultiSelect
                        ? '其他补充 / 自定义输入（按 Enter 提交）…'
                        : '其他，直接输入自定义回答（按 Enter 提交）…'
                    }
                    aria-label="自定义回答"
                    onFocus={() => {
                      if (!activeAnswer.customEnabled) {
                        handleActivateCustom(activeQuestion)
                      }
                    }}
                    onCompositionStart={() => {
                      composingRef.current = true
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false
                    }}
                    onBlur={() => {
                      composingRef.current = false
                    }}
                    onChange={(e) => handleCustomTextChange(activeQuestion, e.target.value)}
                    onKeyDown={handleCustomInputKeyDown}
                  />
                </div>
              </div>
            </div>

            {/* Footer Action Strip */}
            <div className="agent-question-footer">
              <div className="agent-question-footer-left">
                {questions.length > 1 ? (
                  <span className="agent-question-footer-hint">
                    已选 {answeredCount}/{questions.length} 项
                  </span>
                ) : (
                  <span className="agent-question-footer-hint">
                    点选上方选项，或在下方输入框直接自由回复
                  </span>
                )}
              </div>

              <div className="agent-question-footer-actions">
                {onFocusComposer && (
                  <button
                    type="button"
                    className="ghost agent-question-skip-btn"
                    disabled={isBusy}
                    title="收起面板并在下方输入框自由输入回复"
                    onClick={handleFocusFreeInput}
                  >
                    自行输入
                  </button>
                )}

                {questions.length > 1 && safeIndex < questions.length - 1 && (
                  <button
                    type="button"
                    className="ghost agent-question-next-btn"
                    disabled={isBusy}
                    onClick={() => setActiveIndex((i) => Math.min(questions.length - 1, i + 1))}
                  >
                    <span>下一题</span>
                    <ChevronRight size={12} />
                  </button>
                )}

                <button
                  type="button"
                  className="primary agent-question-submit-btn"
                  disabled={isBusy || answeredCount === 0}
                  onClick={() => void handleSubmit()}
                >
                  {submitting ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
                  <span>
                    {submitting
                      ? '发送中…'
                      : questions.length > 1
                        ? answeredCount === questions.length
                          ? '提交全部回答'
                          : `提交已选 (${answeredCount}/${questions.length})`
                        : '提交回答'}
                  </span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export interface AgentQuestionSummaryProps {
  questions: readonly ParsedAgentQuestion[]
  isActivePending: boolean
  onExpandPendingDock?: () => void
}

/**
 * Rendered inside ChatMessageCard for assistant messages carrying structured `ask_question` prompts.
 * - While active (pending user response above the composer): shows a minimal 1-line cue instead of
 *   duplicating the full option list inside the chat stream.
 * - Once answered (historical turn): shows a compact, readable summary card of the questions asked.
 */
export const AgentQuestionSummary: React.FC<AgentQuestionSummaryProps> = ({
  questions,
  isActivePending,
  onExpandPendingDock
}) => {
  const [expanded, setExpanded] = useState(false)

  if (questions.length === 0) return null

  if (isActivePending) {
    return (
      <button
        type="button"
        className="agent-question-inline-cue"
        onClick={() => onExpandPendingDock?.()}
        title="点击定位或展开输入框上方的待确认问题面板"
      >
        <HelpCircle size={13} className="agent-question-inline-cue-icon" />
        <span className="agent-question-inline-cue-text">
          已发起 {questions.length} 个待确认问题，请在下方输入框上方点选或自定义输入
        </span>
      </button>
    )
  }

  return (
    <div className={`agent-question-history-card${expanded ? ' is-open' : ''}`}>
      <button
        type="button"
        className="agent-question-history-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <ChevronRight
          size={12}
          className={`fold-chevron${expanded ? ' open' : ''}`}
          aria-hidden="true"
        />
        <HelpCircle size={12} className="agent-question-history-icon" />
        <span className="agent-question-history-title">
          已确认问题（{questions.length}）
        </span>
        <span className="agent-question-history-preview ellipsis">
          {questions[0]!.question}
        </span>
      </button>

      {expanded && (
        <div className="agent-question-history-body">
          {questions.map((q, qIdx) => (
            <div key={q.id} className="agent-question-history-item">
              <div className="agent-question-history-q">
                {questions.length > 1 ? `${qIdx + 1}. ` : ''}
                {q.question}
              </div>
              {q.options.length > 0 && (
                <ul className="agent-question-history-opts">
                  {q.options.map((opt) => (
                    <li key={opt.index} className="agent-question-history-opt">
                      <span className="agent-question-history-opt-idx">[{opt.index + 1}]</span>
                      <span>{opt.label}</span>
                      {opt.isRecommended && (
                        <span className="agent-question-rec-tag">推荐</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

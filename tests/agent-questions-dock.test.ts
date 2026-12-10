import { describe, expect, it } from 'vitest'
import {
  AgyAcpAdapter,
  extractAgyQuestionsUpdate,
  isAgyQuestionToolUpdate
} from '@core/adapters/agy/AgyAcpAdapter'
import { formatWatchdogActivityLabel } from '@core/services/TurnWatchdog'
import type { UnifiedEvent } from '@shared/events'
import type { ChatMessage } from '@shared/types'
import {
  extractMessageQuestions,
  findActivePendingQuestions,
  formatQuestionAnswersPrompt,
  getRecommendedOptionIndex,
  parseQuestionMarkdownDump,
  parseQuestionOption,
  stripQuestionDumpFromContent
} from '@renderer/utils/agentQuestionHelpers'
import { resolveStreamingPhaseLabel } from '@renderer/utils/chatProcessSummary'

const SAMPLE_AGY_CONTENT = `
你希望 Diff 的多标签页具体采用哪种层级结构？
- [1] (Recommended) 顶栏新增固定一级入口（文件树 / VCS / Diff / 终端），点进去后在下方展示多个可关闭 Tab（与「终端」结构完全一致）
- [2] 顶栏固定「文件树 / VCS / 终端」，打开 Diff 后在顶栏正下方出现第二行多 Tab 栏（切换上方功能区时也方便随时点回已开 Tab）
- [3] 放进 VCS 内部作为子视图/二级 Tab 栏（类似终端内部的多终端 Tab）

从文件树或对话链接打开的「只读文件预览」Tab 应该放哪？
- [1] (Recommended) 和 Diff 统一放在同一个多标签栏里（图标区分预览与 Diff，无 Git/SVN 的项目也能用）
- [2] 与 Diff 分开，文件预览归到「文件树」下面/内部，仅 Diff 按上面的位置放
`

const SAMPLE_AGY_QUESTIONS = [
  {
    question: '你希望 Diff 的多标签页具体采用哪种层级结构？',
    is_multi_select: false,
    options: [
      '(Recommended) 顶栏新增固定一级入口（文件树 / VCS / Diff / 终端），点进去后在下方展示多个可关闭 Tab（与「终端」结构完全一致）',
      '顶栏固定「文件树 / VCS / 终端」，打开 Diff 后在顶栏正下方出现第二行多 Tab 栏（切换上方功能区时也方便随时点回已开 Tab）',
      '放进 VCS 内部作为子视图/二级 Tab 栏（类似终端内部的多终端 Tab）'
    ]
  },
  {
    question: '从文件树或对话链接打开的「只读文件预览」Tab 应该放哪？',
    is_multi_select: false,
    options: [
      '(Recommended) 和 Diff 统一放在同一个多标签栏里（图标区分预览与 Diff，无 Git/SVN 的项目也能用）',
      '与 Diff 分开，文件预览归到「文件树」下面/内部，仅 Diff 按上面的位置放'
    ]
  }
]

describe('AgyAcpAdapter ask_question parsing', () => {
  it('intercepts ask_question tool_call without leaking stuck tool.call and deduplicates', () => {
    const adapter = new AgyAcpAdapter()
    const events: UnifiedEvent[] = []
    const runtime = {
      sessionId: 's-q-1',
      callbacks: {
        onEvent: (_sid: string, event: UnifiedEvent) => events.push(event)
      }
    }

    const handleSessionUpdate = (
      adapter as unknown as {
        handleSessionUpdate: (rt: unknown, rawParams: unknown) => void
      }
    ).handleSessionUpdate.bind(adapter)

    const payload = {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_aq_1',
        title: 'Run ask_question',
        status: 'in_progress',
        rawInput: { questions: SAMPLE_AGY_QUESTIONS }
      }
    }

    expect(isAgyQuestionToolUpdate(payload.update)).toBe(true)
    const extracted = extractAgyQuestionsUpdate(payload.update)
    expect(extracted).toHaveLength(2)
    expect(extracted![0]!.options).toHaveLength(3)

    handleSessionUpdate(runtime, payload)
    handleSessionUpdate(runtime, payload) // duplicate should be ignored

    expect(events).toHaveLength(1)
    expect(events[0]!.type).toBe('questions.updated')
    if (events[0]!.type === 'questions.updated') {
      expect(events[0]!.questions).toHaveLength(2)
      expect(events[0]!.questions[0]!.question).toContain('层级结构')
    }
  })

  it('ignores prior-turn ask_question completion updates across turns and after reconnect, while accepting new ask_question calls', () => {
    const adapter = new AgyAcpAdapter()
    const events: UnifiedEvent[] = []
    const runtime: {
      sessionId: string
      lastQuestionsSignature?: string
      seenQuestionToolCallIds?: Set<string>
      activeTurnQuestionToolCallIds?: Set<string>
      callbacks: { onEvent: (_sid: string, event: UnifiedEvent) => void }
    } = {
      sessionId: 's-q-multi-turn',
      callbacks: {
        onEvent: (_sid: string, event: UnifiedEvent) => events.push(event)
      }
    }

    const handleSessionUpdate = (
      adapter as unknown as {
        handleSessionUpdate: (rt: unknown, rawParams: unknown) => void
      }
    ).handleSessionUpdate.bind(adapter)

    // Turn 1: model asks questions
    handleSessionUpdate(runtime, {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_aq_turn1',
        title: 'Run ask_question',
        status: 'in_progress',
        rawInput: { questions: SAMPLE_AGY_QUESTIONS }
      }
    })
    expect(events).toHaveLength(1)
    expect(events[0]!.type).toBe('questions.updated')

    // Simulate start of Turn 2 (sendPrompt resets per-turn state but preserves seenQuestionToolCallIds)
    runtime.lastQuestionsSignature = undefined
    runtime.activeTurnQuestionToolCallIds?.clear()

    // Turn 2: agy acp settles prior turn's ask_question with status=completed and original rawInput
    handleSessionUpdate(runtime, {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_aq_turn1',
        title: 'Run ask_question',
        status: 'completed',
        rawInput: { questions: SAMPLE_AGY_QUESTIONS },
        rawOutput: { answers: {} }
      }
    })
    // Also ensure a title-less follow-up update for the same toolCallId does not leak as a generic tool.call
    handleSessionUpdate(runtime, {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_aq_turn1',
        status: 'completed'
      }
    })
    expect(events).toHaveLength(1)

    // Turn 2: if the model genuinely asks a NEW question with a new toolCallId, it MUST still be emitted
    handleSessionUpdate(runtime, {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_aq_turn2',
        title: 'Run ask_question',
        status: 'in_progress',
        rawInput: {
          questions: [
            {
              question: '第二轮的新确认问题？',
              options: ['(Recommended) 方案 X', '方案 Y']
            }
          ]
        }
      }
    })
    expect(events).toHaveLength(2)
    expect(events[1]!.type).toBe('questions.updated')

    // Reconnect scenario (fresh runtime after session/load): terminal update for an untracked prior call is ignored
    const reconnectedEvents: UnifiedEvent[] = []
    const reconnectedRuntime = {
      sessionId: 's-q-reconnected',
      callbacks: {
        onEvent: (_sid: string, event: UnifiedEvent) => reconnectedEvents.push(event)
      }
    }
    handleSessionUpdate(reconnectedRuntime, {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_aq_before_restart',
        title: 'Run ask_question',
        status: 'completed',
        rawInput: { questions: SAMPLE_AGY_QUESTIONS }
      }
    })
    expect(reconnectedEvents).toHaveLength(0)
  })

  it('reports friendly watchdog and streaming phase labels for questions.updated', () => {
    expect(
      formatWatchdogActivityLabel({
        type: 'questions.updated',
        questions: [{ question: '选哪个？', options: ['A', 'B'] }]
      })
    ).toBe('等待确认问题')

    expect(
      formatWatchdogActivityLabel({
        type: 'questions.updated',
        questions: [
          { question: 'Q1', options: ['A', 'B'] },
          { question: 'Q2', options: ['C', 'D'] }
        ]
      })
    ).toBe('等待确认 2 个问题')

    expect(
      resolveStreamingPhaseLabel({
        text: SAMPLE_AGY_CONTENT,
        thinking: '',
        questions: [{ question: 'Q1', options: ['A', 'B'] }],
        toolCalls: []
      })
    ).toBe('整理待确认问题…')
  })
})

describe('agentQuestionHelpers extraction, stripping, and answer formatting', () => {
  it('parses recommended prefixes/suffixes cleanly without losing option text', () => {
    const a = parseQuestionOption('(Recommended) 方案 A', 0)
    expect(a.isRecommended).toBe(true)
    expect(a.label).toBe('方案 A')

    const b = parseQuestionOption('方案 B（推荐）', 1)
    expect(b.isRecommended).toBe(true)
    expect(b.label).toBe('方案 B')

    const c = parseQuestionOption('普通选项 C', 2)
    expect(c.isRecommended).toBe(false)
    expect(c.label).toBe('普通选项 C')
  })

  it('extracts questions from structured msg.questions, legacy ask_question toolCalls, and truncated fallback', () => {
    // 1. Legacy toolCalls (like real messages.json persisted before this feature)
    const legacyMsg: ChatMessage = {
      id: 'm1',
      sessionId: 's1',
      role: 'assistant',
      content: SAMPLE_AGY_CONTENT,
      toolCalls: [
        {
          callId: 'call_1',
          name: 'Run ask_question',
          argsPreview: JSON.stringify({ questions: SAMPLE_AGY_QUESTIONS }),
          status: 'running'
        }
      ],
      createdAt: 1000
    }
    const fromLegacy = extractMessageQuestions(legacyMsg)
    expect(fromLegacy).toHaveLength(2)
    expect(getRecommendedOptionIndex(fromLegacy[0]!)).toBe(0)
    expect(fromLegacy[0]!.options[0]!.label.startsWith('顶栏新增固定一级入口')).toBe(true)

    // 2. Truncated argsPreview falls back cleanly to exact agy markdown dump
    const truncatedMsg: ChatMessage = {
      ...legacyMsg,
      toolCalls: [
        {
          callId: 'call_2',
          name: 'Run ask_question',
          argsPreview: '{"questions":[{"question":"truncated...',
          status: 'running'
        }
      ]
    }
    const fromTruncated = extractMessageQuestions(truncatedMsg)
    expect(fromTruncated).toHaveLength(2)
    expect(fromTruncated[1]!.options).toHaveLength(2)

    // 3. Normal bullet list without ask_question or (Recommended) is NEVER hijacked
    const normalList = parseQuestionMarkdownDump(
      '以下是修改要点：\n- [1] 修复布局\n- [2] 补充测试',
      { requireRecommendedHint: true }
    )
    expect(normalList).toEqual([])
  })

  it('strips duplicated raw agy question dump while preserving surrounding prose', () => {
    const questions = extractMessageQuestions({
      content: SAMPLE_AGY_CONTENT,
      questions: SAMPLE_AGY_QUESTIONS.map((q) => ({
        question: q.question,
        options: q.options,
        isMultiSelect: q.is_multi_select
      }))
    })

    // Pure dump -> empty string
    expect(stripQuestionDumpFromContent(SAMPLE_AGY_CONTENT, questions)).toBe('')

    // Prose before + dump -> keeps prose cleanly
    const withProse = `我检查了 RightWorkbench.tsx，先确认两个布局细节：\n${SAMPLE_AGY_CONTENT}\n补充：两种方案都支持快捷键切换。`
    expect(stripQuestionDumpFromContent(withProse, questions)).toBe(
      '我检查了 RightWorkbench.tsx，先确认两个布局细节：\n\n补充：两种方案都支持快捷键切换。'
    )
  })

  it('activates pending questions only when latest conversational turn is assistant with questions', () => {
    const assistantAsk: ChatMessage = {
      id: 'm-ask',
      sessionId: 's1',
      role: 'assistant',
      content: SAMPLE_AGY_CONTENT,
      questions: SAMPLE_AGY_QUESTIONS.map((q) => ({
        question: q.question,
        options: q.options
      })),
      createdAt: 1000
    }
    const userReply: ChatMessage = {
      id: 'm-reply',
      sessionId: 's1',
      role: 'user',
      content: '都按照推荐来',
      createdAt: 2000
    }

    expect(findActivePendingQuestions([assistantAsk])?.messageId).toBe('m-ask')
    expect(findActivePendingQuestions([assistantAsk], { isSending: true })).toBeNull()
    expect(findActivePendingQuestions([assistantAsk, userReply])).toBeNull()
  })

  it('formats single-select, multi-select, multi-question, and custom answers cleanly', () => {
    const questions = extractMessageQuestions({
      content: '',
      questions: [
        {
          id: 'q1',
          question: '选择层级结构？',
          options: ['(Recommended) 顶栏一级入口', '第二行多 Tab 栏']
        },
        {
          id: 'q2',
          question: '额外需要哪些特性？',
          isMultiSelect: true,
          options: ['快捷键切换', '中键关闭 Tab']
        }
      ]
    })

    const formatted = formatQuestionAnswersPrompt(questions, {
      q1: { selectedIndices: [0], customEnabled: false, customText: '' },
      q2: { selectedIndices: [0, 1], customEnabled: true, customText: '保留最近关闭恢复' }
    })

    expect(formatted).toContain('1. 选择层级结构？')
    expect(formatted).toContain('[1] 顶栏一级入口')
    expect(formatted).toContain('2. 额外需要哪些特性？')
    expect(formatted).toContain('[1] 快捷键切换；[2] 中键关闭 Tab')
    expect(formatted).toContain('补充：保留最近关闭恢复')

    // Single question custom-only answer
    const singleCustom = formatQuestionAnswersPrompt([questions[0]!], {
      q1: { selectedIndices: [], customEnabled: true, customText: '做成可拖拽停靠面板' }
    })
    expect(singleCustom).toBe('关于「选择层级结构？」：\n做成可拖拽停靠面板')
  })
})

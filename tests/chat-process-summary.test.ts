import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatToolCallItem } from '@shared/types'
import {
  extractThinkingPreview,
  formatCompactCharCount,
  formatElapsedDuration,
  resolveStreamingPhaseLabel,
  shortenToolPath,
  summarizeToolBatch,
  summarizeToolCall
} from '@renderer/utils/chatProcessSummary'

describe('chatProcessSummary', () => {
  it('extracts the latest meaningful line from thinking text and truncates cleanly', () => {
    const multi = [
      'First paragraph about architecture.',
      '',
      '  - Checking active files to map component structure.  ',
      ''
    ].join('\n')
    expect(extractThinkingPreview(multi)).toBe('Checking active files to map component structure.')

    const longLine = 'A'.repeat(150)
    const truncated = extractThinkingPreview(longLine, 40)
    expect(truncated.length).toBeLessThanOrEqual(40)
    expect(truncated.endsWith('…')).toBe(true)
    expect(extractThinkingPreview('   \n\n  ')).toBe('')
  })

  it('shortens long Windows and POSIX paths to trailing two segments', () => {
    expect(
      shortenToolPath('/C:/workspace/patchbay/src/renderer/components/SettingsModal.tsx')
    ).toBe('…/components/SettingsModal.tsx')
    expect(shortenToolPath('C:\\workspace\\patchbay\\package.json')).toBe(
      '…/patchbay/package.json'
    )
    expect(shortenToolPath('src/index.ts')).toBe('src/index.ts')
  })

  it('summarizes ACP File tool calls with shortened path and line range', () => {
    const tc: ChatToolCallItem = {
      callId: 'c1',
      name: 'File /C:/workspace/patchbay/src/renderer/components/SettingsModal.tsx',
      argsPreview:
        '{"EndLine":544,"Path":"C:\\\\workspace\\\\patchbay\\\\src\\\\renderer\\\\components\\\\SettingsModal.tsx","StartLine":121}',
      status: 'done',
      outputPreview: 'line1\nline2\nline3'
    }
    const summary = summarizeToolCall(tc)
    expect(summary).toEqual({
      title: 'File',
      detail: '…/components/SettingsModal.tsx:L121-544',
      hasPayload: true,
      outputLineCount: 3
    })
  })

  it('summarizes command tool calls using toolSummary instead of duplicating identical CommandLine', () => {
    const tc: ChatToolCallItem = {
      callId: 'c2',
      name: 'git status --short',
      argsPreview:
        '{"CommandLine":"git status --short","WaitMsBeforeAsync":5000,"toolSummary":"Check current git status"}',
      status: 'done',
      outputPreview: '{"output":"Command exited with code 0","exit_code":0}'
    }
    const summary = summarizeToolCall(tc)
    expect(summary.title).toBe('git status --short')
    expect(summary.detail).toBe('Check current git status')
    expect(summary.hasPayload).toBe(true)
  })

  it('falls back to regex extraction when argsPreview JSON is truncated', () => {
    const tc: ChatToolCallItem = {
      callId: 'c3',
      name: 'read_file',
      argsPreview: '{"Path":"D:\\\\repo\\\\src\\\\ChatPane.tsx","StartLine":10,"EndLine":80,"extra":"trun',
      status: 'running'
    }
    const summary = summarizeToolCall(tc)
    expect(summary.title).toBe('read_file')
    expect(summary.detail).toBe('…/src/ChatPane.tsx:L10-80')
  })

  it('aggregates batch counts and prioritizes running then error then latest tool', () => {
    const tools: ChatToolCallItem[] = [
      { callId: '1', name: 'git status --short', argsPreview: '', status: 'done' },
      { callId: '2', name: 'npm run typecheck', argsPreview: '', status: 'error' },
      {
        callId: '3',
        name: 'run_command',
        argsPreview: '{"CommandLine":"npm run test:run"}',
        status: 'running'
      }
    ]
    const runningBatch = summarizeToolBatch(tools)
    expect(runningBatch.total).toBe(3)
    expect(runningBatch.doneCount).toBe(1)
    expect(runningBatch.errorCount).toBe(1)
    expect(runningBatch.runningCount).toBe(1)
    expect(runningBatch.activeTool?.callId).toBe('3')
    expect(runningBatch.activeLabel).toBe('run_command · npm run test:run')
    expect(runningBatch.errorTools).toHaveLength(1)

    const settledBatch = summarizeToolBatch(tools.slice(0, 2))
    expect(settledBatch.runningCount).toBe(0)
    expect(settledBatch.activeTool?.callId).toBe('2')
    expect(settledBatch.activeLabel).toBe('npm run typecheck')

    // Settled mode ignores stale 'running' persisted on historical messages
    const staleHistoryTools: ChatToolCallItem[] = [
      { callId: 'd1', name: 'node editor.mjs', argsPreview: '{"IsDaemon":true}', status: 'running' },
      { callId: 'd2', name: 'curl health', argsPreview: '', status: 'done' }
    ]
    const settledWithStale = summarizeToolBatch(staleHistoryTools, { isStreaming: false })
    expect(settledWithStale.runningCount).toBe(0)
    expect(settledWithStale.doneCount).toBe(2)
    expect(settledWithStale.activeTool?.callId).toBe('d2')
  })

  it('formats compact char counts and elapsed turn durations cleanly', () => {
    expect(formatCompactCharCount(420)).toBe('420 字')
    expect(formatCompactCharCount(1520)).toBe('1.5k 字')
    expect(formatElapsedDuration(0)).toBe('0s')
    expect(formatElapsedDuration(45)).toBe('45s')
    expect(formatElapsedDuration(93)).toBe('1m 33s')
    expect(formatElapsedDuration(125)).toBe('2m 05s')
    expect(formatElapsedDuration(3665)).toBe('1h 01m')
  })

  it('resolves dynamic streaming phase labels across starting, thinking, tool, and text phases', () => {
    expect(resolveStreamingPhaseLabel({ text: '', thinking: '', toolCalls: [] })).toBe('正在启动…')
    expect(resolveStreamingPhaseLabel({ text: '', thinking: 'analyzing', toolCalls: [] })).toBe(
      '正在思考…'
    )
    expect(
      resolveStreamingPhaseLabel({
        text: '',
        thinking: 'analyzing',
        toolCalls: [{ status: 'done' }, { status: 'running' }]
      })
    ).toBe('正在执行工具…')
    expect(
      resolveStreamingPhaseLabel({
        text: 'Done!',
        thinking: 'analyzing',
        toolCalls: [{ status: 'running' }]
      })
    ).toBe('正在输出…')
  })

  it('does not hardcode open <details> blocks in streaming ChatPane rendering', () => {
    const chatPaneSrc = readFileSync(
      resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    expect(chatPaneSrc).not.toMatch(/<details\s+className="fold-box[^"]*"\s+open\b/)
    expect(chatPaneSrc).not.toContain('正在等待模型响应')
    expect(chatPaneSrc).toContain('ThinkingFold')
    expect(chatPaneSrc).toContain('ToolCallsFold')
  })

  it('dispatches desktop IPC sendPrompt via core.startPromptAsync so UI updates immediately', async () => {
    const ipcSrc = readFileSync(
      resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    expect(ipcSrc).toMatch(/method === 'sendPrompt'[\s\S]*core\.startPromptAsync/)

    const chatStoreModule = '@renderer/utils/chatStoreFactory'
    const { createChatStore } = await import(chatStoreModule)
    const persisted: Array<{ id: string; sessionId: string; role: 'user'; content: string; createdAt: number }> = []
    let resolveSend!: () => void
    let rejectNext = false
    const store = createChatStore({
      transport: {
        getSessionMessages: async () => [...persisted],
        getSessionRuntime: async () => ({
          models: [],
          pendingApprovals: [],
          recoverableError: null
        }),
        getSessionUsageSummary: async () => ({
          sessionId: 's1',
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          turnCount: 0
        }),
        sendPrompt: async (input: { sessionId: string; text: string }) => {
          if (rejectNext) {
            throw new Error('session busy')
          }
          await new Promise<void>((resolve) => {
            resolveSend = resolve
          })
          persisted.push({
            id: 'm1',
            sessionId: input.sessionId,
            role: 'user',
            content: input.text,
            createdAt: Date.now()
          })
        },
        setSessionMode: async () => {},
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => ({
          models: [],
          pendingApprovals: [],
          recoverableError: null
        }),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })

    const sendPromise = store.getState().sendPrompt({ sessionId: 's1', text: 'hello immediately' })
    // Optimistic message is visible synchronously BEFORE transport.sendPrompt resolves
    expect(store.getState().sendingBySession['s1']).toBe(true)
    expect(typeof store.getState().turnStartedAtBySession['s1']).toBe('number')
    expect(store.getState().messagesBySession['s1']).toHaveLength(1)
    expect(store.getState().messagesBySession['s1'][0]?.content).toBe('hello immediately')

    resolveSend()
    const ok = await sendPromise
    expect(ok).toBe(true)
    expect(store.getState().messagesBySession['s1']).toHaveLength(1)
    expect(store.getState().messagesBySession['s1'][0]?.id).toBe('m1')

    // Rejected send rolls back optimistic message without deleting prior persisted messages
    rejectNext = true
    const failed = await store.getState().sendPrompt({ sessionId: 's1', text: 'should rollback' })
    expect(failed).toBe(false)
    expect(store.getState().sendingBySession['s1']).toBe(false)
    expect(store.getState().turnStartedAtBySession['s1']).toBeUndefined()
    expect(store.getState().messagesBySession['s1']).toHaveLength(1)
    expect(store.getState().messagesBySession['s1'][0]?.id).toBe('m1')
    expect(store.getState().errorBySession['s1']).toBe('session busy')
  })
})

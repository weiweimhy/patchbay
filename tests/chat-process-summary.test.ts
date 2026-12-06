import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatToolCallItem } from '@shared/types'
import {
  extractThinkingPreview,
  formatCompactCharCount,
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
      shortenToolPath('/D:/WorkSapce/apps/patchbay/src/renderer/components/SettingsModal.tsx')
    ).toBe('…/components/SettingsModal.tsx')
    expect(shortenToolPath('D:\\WorkSapce\\apps\\patchbay\\package.json')).toBe(
      '…/patchbay/package.json'
    )
    expect(shortenToolPath('src/index.ts')).toBe('src/index.ts')
  })

  it('summarizes ACP File tool calls with shortened path and line range', () => {
    const tc: ChatToolCallItem = {
      callId: 'c1',
      name: 'File /D:/WorkSapce/apps/patchbay/src/renderer/components/SettingsModal.tsx',
      argsPreview:
        '{"EndLine":544,"Path":"D:\\\\WorkSapce\\\\apps\\\\patchbay\\\\src\\\\renderer\\\\components\\\\SettingsModal.tsx","StartLine":121}',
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
  })

  it('formats compact char counts cleanly', () => {
    expect(formatCompactCharCount(420)).toBe('420 字')
    expect(formatCompactCharCount(1520)).toBe('1.5k 字')
  })

  it('does not hardcode open <details> blocks in streaming ChatPane rendering', () => {
    const chatPaneSrc = readFileSync(
      resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    expect(chatPaneSrc).not.toMatch(/<details\s+className="fold-box[^"]*"\s+open\b/)
    expect(chatPaneSrc).toContain('ThinkingFold')
    expect(chatPaneSrc).toContain('ToolCallsFold')
  })
})

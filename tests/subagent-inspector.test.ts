import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SubagentInspectorService } from '@core/services/SubagentInspectorService'
import { summarizeToolCall } from '@renderer/utils/chatProcessSummary'
import {
  collectSubagentToolCalls,
  createSubagentPanelStore,
  isSubagentSpawnToolCall,
  isSubagentToolCall,
  SUBAGENT_PANEL_MAX_WIDTH,
  SUBAGENT_PANEL_MIN_WIDTH
} from '@renderer/utils/subagentPanelStore'
import type { UnifiedEvent } from '@shared/events'
import type { ChatToolCallItem } from '@shared/types'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeTranscript(brainDir: string, convId: string, lines: Record<string, unknown>[]): string {
  const filePath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')
  return filePath
}

class FakeCodexChild extends EventEmitter implements JsonRpcStdioChildProcess {
  public readonly pid = 49100
  public exitCode: number | null = null
  public killed = false
  public readonly stdin = new PassThrough()
  public readonly stdout = new PassThrough()
  public readonly stderr = new PassThrough()
  private buf = ''

  constructor(private readonly mainThreadId = 'thread-main-001') {
    super()
    this.stdin.on('data', (chunk) => {
      this.buf += chunk.toString('utf8')
      let nl = this.buf.indexOf('\n')
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (line) this.handleInbound(JSON.parse(line) as Record<string, unknown>)
        nl = this.buf.indexOf('\n')
      }
    })
  }

  public sendNotification(method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  private handleInbound(msg: Record<string, unknown>): void {
    const id = msg.id
    const method = msg.method
    if (typeof method !== 'string' || id === undefined) return
    if (method === 'initialize') {
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`)
      return
    }
    if (method === 'thread/start') {
      this.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, result: { thread: { id: this.mainThreadId } } })}\n`
      )
      return
    }
    if (method === 'turn/start') {
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-1' } } })}\n`)
      return
    }
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`)
  }

  kill(): boolean {
    this.killed = true
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('SubagentInspectorService (Agy live transcript + security)', () => {
  it('parses running Agy subagent steps, pairs tool outputs, tracks completion and kill states', async () => {
    const brainDir = makeTempDir('patchbay-agy-brain-')
    const parentId = 'parent-conv-1111'
    const childId = 'child-conv-2222'
    const killedChildId = 'child-conv-3333'

    const childLogPath = writeTranscript(brainDir, childId, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T10:00:01Z sender=${parentId} content=请审计渲染层性能瓶颈\n</SYSTEM_MESSAGE>`
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        model: 'gemini-4-hydrogen-tiered-high',
        input_tokens: 1200,
        cache_read_tokens: 800,
        output_tokens: 120,
        thinking: 'First inspect App.tsx and package.json to locate heavy subscriptions.',
        tool_calls: [
          { name: 'read_file', args: { Path: '"E:\\\\apps\\\\patchbay\\\\src\\\\renderer\\\\App.tsx"' } },
          { name: 'run_command', args: { CommandLine: '"npm run lint"' } }
        ]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:03Z',
        content: 'Created At: 2026-12-10T18:00:02+08:00\nCompleted At: 2026-12-10T18:00:03+08:00\nShowing lines 1-40 of 400'
      }
    ])

    const childLogUri = pathToFileURL(childLogPath).href
    const killedLogPath = path.join(brainDir, killedChildId, '.system_generated', 'logs', 'transcript.jsonl')
    const killedLogUri = pathToFileURL(killedLogPath).href

    writeTranscript(brainDir, parentId, [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: {
              TypeName: '"research"',
              Role: '"Renderer Perf Auditor"',
              Model: '"flash"',
              Prompt: '"请审计渲染层性能瓶颈"'
            }
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: '"research"',
              Role: '"Cancelled Auditor"',
              Model: '"flash"',
              Prompt: '"取消任务"'
            }
          }
        ]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: childId,
          logAbsoluteUri: childLogUri,
          workspaceUris: ['file:///E:/apps/patchbay']
        })}`
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: killedChildId,
          logAbsoluteUri: killedLogUri
        })}`
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:05Z',
        tool_calls: [
          {
            name: 'manage_subagents',
            args: {
              Action: '"kill"',
              ConversationIds: JSON.stringify([killedChildId])
            }
          }
        ]
      }
    ])

    const service = new SubagentInspectorService({
      agyBrainDir: brainDir,
      now: () => Date.parse('2026-12-10T10:00:10Z')
    })

    const runningSnap = await service.inspectSessionSubagents({
      sessionId: 'sess-1',
      engine: 'agy',
      externalSessionId: parentId,
      isSessionRunning: true,
      sessionToolCalls: [
        {
          callId: 'tc-invoke-1',
          name: 'Run invoke_subagent',
          argsPreview: JSON.stringify({ Role: 'Renderer Perf Auditor', TypeName: 'research', Model: 'flash' }),
          status: 'done',
          createdAt: Date.parse('2026-12-10T10:00:00Z')
        }
      ]
    })

    expect(runningSnap.subagents).toHaveLength(2)
    const auditor = runningSnap.subagents.find((s) => s.id === childId)!
    const cancelled = runningSnap.subagents.find((s) => s.id === killedChildId)!

    expect(auditor.callId).toBe('tc-invoke-1')
    expect(auditor.role).toBe('Renderer Perf Auditor')
    expect(auditor.model).toBe('gemini-4-hydrogen-tiered-high')
    expect(auditor.status).toBe('running')
    expect(auditor.toolCallCount).toBe(2)
    expect(auditor.usage?.totalTokens).toBe(2120)
    const stepEntry = auditor.entries.find((e) => e.kind === 'step')!
    expect(stepEntry.thinking).toContain('App.tsx')
    expect(stepEntry.toolCalls?.[0]?.status).toBe('done')
    expect(stepEntry.toolCalls?.[0]?.outputPreview).toContain('Showing lines 1-40')
    expect(stepEntry.toolCalls?.[1]?.status).toBe('running')
    expect(cancelled.status).toBe('interrupted')

    // Now append tool error + send_message report + final reply to complete child
    writeTranscript(brainDir, childId, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T10:00:01Z sender=${parentId} content=请审计渲染层性能瓶颈\n</SYSTEM_MESSAGE>`
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        model: 'gemini-4-hydrogen-tiered-high',
        tool_calls: [
          { name: 'read_file', args: { Path: '"E:\\\\apps\\\\patchbay\\\\src\\\\renderer\\\\App.tsx"' } },
          { name: 'run_command', args: { CommandLine: '"npm run lint"' } }
        ]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:03Z',
        content: 'Showing lines 1-40'
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:04Z',
        content: 'Command exited with code 1.\nLint failed'
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:06Z',
        tool_calls: [
          {
            name: 'send_message',
            args: { Recipient: `"${parentId}"`, Message: '"## 审计结论\\n发现 2 处订阅优化点。"' }
          }
        ]
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:06Z',
        content: `Message sent to "${parentId}".`
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:07Z',
        content: '审计已完成并汇报给主 Agent。'
      }
    ])

    // Touch mtime so stat cache invalidates cleanly
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(childLogPath, future, future)

    const doneSnap = await service.inspectSessionSubagents({
      sessionId: 'sess-1',
      engine: 'agy',
      externalSessionId: parentId,
      isSessionRunning: false,
      sessionToolCalls: []
    })

    const completedAuditor = doneSnap.subagents.find((s) => s.id === childId)!
    expect(completedAuditor.status).toBe('completed')
    expect(completedAuditor.finalReport).toContain('发现 2 处订阅优化点')
    expect(completedAuditor.entries.some((e) => e.kind === 'report')).toBe(true)
    const firstStep = completedAuditor.entries.find((e) => e.kind === 'step')!
    expect(firstStep.toolCalls?.[1]?.status).toBe('error')
  })

  it('provides immediate fallback card for in-flight invoke_subagent before transcript exists and blocks path traversal', async () => {
    const brainDir = makeTempDir('patchbay-agy-sec-')
    const outsideSecretFile = path.join(makeTempDir('patchbay-outside-'), '.env')
    fs.writeFileSync(outsideSecretFile, 'SECRET_KEY=should-never-be-read\n', 'utf8')

    const parentId = 'parent-sec-1001'
    writeTranscript(brainDir, parentId, [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: 'safe-child-9999',
          logAbsoluteUri: pathToFileURL(outsideSecretFile).href
        })}`
      }
    ])

    const service = new SubagentInspectorService({ agyBrainDir: brainDir })
    const snap = await service.inspectSessionSubagents({
      sessionId: 'sess-sec',
      engine: 'agy',
      externalSessionId: parentId,
      isSessionRunning: true,
      sessionToolCalls: [
        {
          callId: 'tc-early',
          name: 'Run invoke_subagent',
          argsPreview: JSON.stringify({
            Role: 'Early Researcher',
            TypeName: 'research',
            Model: 'flash',
            Prompt: '正在启动的早期任务'
          }),
          status: 'running'
        }
      ]
    })

    // Traversal target must never be read
    const safeChild = snap.subagents.find((s) => s.id === 'safe-child-9999')
    expect(safeChild).toBeDefined()
    expect(JSON.stringify(safeChild)).not.toContain('should-never-be-read')

    // When externalSessionId has no transcript yet, fallback card appears immediately
    const earlySnap = await service.inspectSessionSubagents({
      sessionId: 'sess-early',
      engine: 'agy',
      externalSessionId: null,
      isSessionRunning: true,
      sessionToolCalls: [
        {
          callId: 'tc-early-2',
          name: 'Run invoke_subagent',
          argsPreview: JSON.stringify({
            Role: 'Early Researcher',
            TypeName: 'research',
            Model: 'flash',
            Prompt: '检查核心模块'
          }),
          status: 'running'
        }
      ]
    })
    expect(earlySnap.subagents).toHaveLength(1)
    expect(earlySnap.subagents[0]?.role).toBe('Early Researcher')
    expect(earlySnap.subagents[0]?.status).toBe('starting')
    expect(earlySnap.subagents[0]?.callId).toBe('tc-early-2')
  })

  it('reads Agy parent/child transcripts when agyBrainDir is accessed via an alias/8.3-style path while still blocking outside symlinks', async () => {
    const realBrainDir = makeTempDir('patchbay-agy-real-brain-')
    const aliasHostDir = makeTempDir('patchbay-agy-alias-host-')
    const aliasBrainDir = path.join(aliasHostDir, 'RUNNER~1-brain')
    fs.symlinkSync(realBrainDir, aliasBrainDir, process.platform === 'win32' ? 'junction' : 'dir')

    const outsideDir = makeTempDir('patchbay-agy-outside-link-')
    const outsideTranscript = path.join(outsideDir, 'transcript.jsonl')
    fs.writeFileSync(
      outsideTranscript,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        content: 'OUTSIDE_SECRET_LEAK'
      })}\n`,
      'utf8'
    )

    const parentId = 'parent-alias-1001'
    const childId = 'child-alias-2002'
    const escapedChildId = 'child-escape-3003'

    const realChildLogPath = writeTranscript(realBrainDir, childId, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T10:00:01Z sender=${parentId} content=检查路径规范化\n</SYSTEM_MESSAGE>`
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        model: 'gemini-4-hydrogen-tiered-high',
        input_tokens: 400,
        cache_read_tokens: 100,
        output_tokens: 50,
        thinking: 'Checking canonical realpath boundary.',
        tool_calls: [{ name: 'read_file', args: { Path: '"src/core/services/SubagentInspectorService.ts"' } }]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:03Z',
        content: 'Showing lines 1-20'
      }
    ])

    // Create a junction inside brainDir pointing outside brainDir to verify containment still blocks it
    const escapedLogsParent = path.join(realBrainDir, escapedChildId, '.system_generated')
    fs.mkdirSync(escapedLogsParent, { recursive: true })
    fs.symlinkSync(
      outsideDir,
      path.join(escapedLogsParent, 'logs'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )

    writeTranscript(realBrainDir, parentId, [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: {
              TypeName: '"research"',
              Role: '"Alias Path Auditor"',
              Model: '"flash"',
              Prompt: '"检查路径规范化"'
            }
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: '"research"',
              Role: '"Escaped Junction"',
              Model: '"flash"',
              Prompt: '"越界测试"'
            }
          }
        ]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: childId,
          logAbsoluteUri: pathToFileURL(realChildLogPath).href
        })}`
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: escapedChildId,
          logAbsoluteUri: pathToFileURL(
            path.join(aliasBrainDir, escapedChildId, '.system_generated', 'logs', 'transcript.jsonl')
          ).href
        })}`
      }
    ])

    const service = new SubagentInspectorService({
      agyBrainDir: aliasBrainDir,
      now: () => Date.parse('2026-12-10T10:00:10Z')
    })

    const snap = await service.inspectSessionSubagents({
      sessionId: 'sess-alias',
      engine: 'agy',
      externalSessionId: parentId,
      isSessionRunning: true,
      sessionToolCalls: []
    })

    expect(snap.subagents).toHaveLength(2)
    const auditor = snap.subagents.find((s) => s.id === childId)
    expect(auditor).toBeDefined()
    expect(auditor?.role).toBe('Alias Path Auditor')
    expect(auditor?.model).toBe('gemini-4-hydrogen-tiered-high')
    expect(auditor?.toolCallCount).toBe(1)
    expect(auditor?.usage?.totalTokens).toBe(550)
    expect(auditor?.entries.some((e) => e.kind === 'step' && e.thinking?.includes('canonical realpath'))).toBe(true)

    const escaped = snap.subagents.find((s) => s.id === escapedChildId)
    expect(escaped).toBeDefined()
    expect(escaped?.toolCallCount).toBe(0)
    expect(JSON.stringify(escaped)).not.toContain('OUTSIDE_SECRET_LEAK')
  })
})

describe('CodexAppServerAdapter subagent tracking & child-thread isolation', () => {
  it('routes child-thread notifications into subagent tracker without polluting main chat stream', async () => {
    const child = new FakeCodexChild('thread-main-001')
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => child,
        killProcessTree: async (_pid, fb) => {
          fb?.()
        },
        killProcessTreeSync: (_pid, fb) => {
          fb?.()
        }
      }
    })

    const mainEvents: UnifiedEvent[] = []
    await adapter.ensureSession(
      {
        sessionId: 'codex-sess-1',
        cwd: process.cwd(),
        mode: 'read-only'
      },
      {
        onEvent: (_sid, event) => mainEvents.push(event)
      }
    )

    // 1. Main thread spawns a subagent via collabAgentToolCall
    child.sendNotification('item/started', {
      threadId: 'thread-main-001',
      turnId: 'turn-1',
      startedAtMs: Date.now(),
      item: {
        type: 'collabAgentToolCall',
        id: 'collab-1',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-main-001',
        receiverThreadIds: ['thread-sub-001'],
        prompt: 'Inspect Core services',
        model: 'o4-mini',
        reasoningEffort: 'medium',
        agentsStates: {
          'thread-sub-001': { status: 'running', message: null }
        }
      }
    })

    // 2. Child thread starts and emits thinking, tool call, message delta, token usage, and completes
    child.sendNotification('thread/started', {
      thread: {
        id: 'thread-sub-001',
        parentThreadId: 'thread-main-001',
        agentNickname: 'Core Scout',
        agentRole: 'explorer',
        model: 'o4-mini',
        preview: 'Inspect Core services',
        status: { type: 'active', activeFlags: [] }
      }
    })
    child.sendNotification('item/reasoning/textDelta', {
      threadId: 'thread-sub-001',
      turnId: 'sub-turn-1',
      itemId: 'sub-reason-1',
      delta: 'Checking PatchbayCore...'
    })
    child.sendNotification('item/started', {
      threadId: 'thread-sub-001',
      turnId: 'sub-turn-1',
      item: {
        type: 'commandExecution',
        id: 'sub-cmd-1',
        command: 'rg Subagent src/core',
        status: 'inProgress'
      }
    })
    child.sendNotification('item/completed', {
      threadId: 'thread-sub-001',
      turnId: 'sub-turn-1',
      item: {
        type: 'commandExecution',
        id: 'sub-cmd-1',
        command: 'rg Subagent src/core',
        status: 'completed',
        aggregatedOutput: 'SubagentInspectorService.ts'
      }
    })
    child.sendNotification('item/agentMessage/delta', {
      threadId: 'thread-sub-001',
      turnId: 'sub-turn-1',
      itemId: 'sub-msg-1',
      delta: 'Core inspection complete.'
    })
    child.sendNotification('thread/tokenUsage/updated', {
      threadId: 'thread-sub-001',
      turnId: 'sub-turn-1',
      tokenUsage: {
        total: {
          inputTokens: 500,
          cachedInputTokens: 200,
          outputTokens: 80,
          reasoningOutputTokens: 20,
          totalTokens: 780
        },
        last: {
          inputTokens: 500,
          cachedInputTokens: 200,
          outputTokens: 80,
          reasoningOutputTokens: 20,
          totalTokens: 780
        }
      }
    })
    child.sendNotification('turn/completed', {
      threadId: 'thread-sub-001',
      turn: { id: 'sub-turn-1', status: 'completed' }
    })

    // Wait deterministically for stdout PassThrough notifications to settle
    await vi.waitFor(
      () => {
        expect(adapter.getTrackedSubagents('codex-sess-1')[0]?.status).toBe('completed')
      },
      { timeout: 2000 }
    )

    // Main stream MUST NOT receive child text/thinking/command/turn.completed
    expect(mainEvents.some((e) => e.type === 'text.delta')).toBe(false)
    expect(mainEvents.some((e) => e.type === 'thinking.delta')).toBe(false)
    expect(mainEvents.some((e) => e.type === 'turn.completed')).toBe(false)
    expect(
      mainEvents.some((e) => e.type === 'tool.call' && e.name === 'collabAgentToolCall:spawnAgent')
    ).toBe(true)

    const tracked = adapter.getTrackedSubagents('codex-sess-1')
    expect(tracked).toHaveLength(1)
    expect(tracked[0]?.id).toBe('thread-sub-001')
    expect(tracked[0]?.role).toBe('Core Scout')
    expect(tracked[0]?.callId).toBe('collab-1')
    expect(tracked[0]?.status).toBe('completed')
    expect(tracked[0]?.toolCallCount).toBe(1)
    expect(tracked[0]?.usage?.totalTokens).toBe(780)
    expect(tracked[0]?.finalReport).toBe('Core inspection complete.')

    await adapter.disposeAll()
  })
})

describe('PatchbayCore.getSessionSubagents & RemotePolicyGuard', () => {
  it('exposes getSessionSubagents via core and allows it as read-only remote RPC', async () => {
    const dataRoot = makeTempDir('patchbay-core-sub-')
    const brainDir = makeTempDir('patchbay-core-brain-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const verdict = guard.evaluateRpc(
      'getSessionSubagents',
      ['sess-1'],
      {
        enabled: false,
        host: '127.0.0.1',
        port: 0,
        publicBaseUrl: null,
        maxActiveConnections: 4,
        allowRemoteDiscard: false,
        forceApprovalForRemote: true,
        allowRemoteTerminal: false,
        allowRemoteExternalIde: false
      },
      'remote-desktop'
    )
    expect(verdict.allowed).toBe(true)
    expect(verdict.level).toBe('L0')

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      subagentInspectorService: new SubagentInspectorService({ agyBrainDir: brainDir })
    })
    try {
      const project = core.createProject({ name: 'Demo', rootPath: dataRoot })
      const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Subagent Test' })
      const snap = await core.getSessionSubagents(session.id)
      expect(snap.sessionId).toBe(session.id)
      expect(snap.engine).toBe('agy')
      expect(snap.subagents).toEqual([])
    } finally {
      await core.dispose()
    }
  })
})

describe('subagentPanelStore & tool summary helpers', () => {
  it('recognizes Agy and Codex subagent tool calls and summarizes them cleanly', () => {
    const agyCall: ChatToolCallItem = {
      callId: 'c1',
      name: 'Run invoke_subagent',
      argsPreview: JSON.stringify({ Role: 'Renderer Auditor', TypeName: 'research', Model: 'flash' }),
      status: 'running'
    }
    const codexCall: ChatToolCallItem = {
      callId: 'c2',
      name: 'collabAgentToolCall:spawnAgent',
      argsPreview: JSON.stringify({ tool: 'spawnAgent', model: 'o4-mini', prompt: 'Check tests' }),
      status: 'done'
    }
    const regularCall: ChatToolCallItem = {
      callId: 'c3',
      name: 'read_file',
      argsPreview: '{}',
      status: 'done'
    }

    expect(isSubagentToolCall(agyCall)).toBe(true)
    expect(isSubagentSpawnToolCall(agyCall)).toBe(true)
    expect(isSubagentToolCall(codexCall)).toBe(true)
    expect(isSubagentSpawnToolCall(codexCall)).toBe(true)
    expect(isSubagentToolCall(regularCall)).toBe(false)

    expect(collectSubagentToolCalls([{ toolCalls: [regularCall, agyCall] }], [codexCall])).toHaveLength(2)

    const agySummary = summarizeToolCall(agyCall)
    expect(agySummary.title).toBe('启动子 Agent')
    expect(agySummary.detail).toContain('Renderer Auditor')
    expect(agySummary.detail).toContain('research')

    const codexSummary = summarizeToolCall(codexCall)
    expect(codexSummary.title).toBe('启动子 Agent')
    expect(codexSummary.detail).toContain('o4-mini')
  })

  it('auto-opens on new spawn, respects manual dismiss, re-opens on subsequent spawn, and clamps width', () => {
    const mem = new Map<string, string>()
    const store = createSubagentPanelStore({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v)
      },
      removeItem: (k) => {
        mem.delete(k)
      }
    })

    // First spawn auto-opens
    expect(store.getState().maybeAutoOpenForNewSpawn('s1', 1)).toBe(true)
    expect(store.getState().bySession.s1?.open).toBe(true)

    // User closes -> stays closed for same spawnCount
    store.getState().closePanel('s1', 1)
    expect(store.getState().bySession.s1?.open).toBe(false)
    expect(store.getState().maybeAutoOpenForNewSpawn('s1', 1)).toBe(false)
    expect(store.getState().bySession.s1?.open).toBe(false)

    // Second spawn re-opens automatically
    expect(store.getState().maybeAutoOpenForNewSpawn('s1', 2)).toBe(true)
    expect(store.getState().bySession.s1?.open).toBe(true)

    // Selecting by callId resolves once snapshot arrives
    store.getState().openPanel('s1', { callId: 'tc-2' })
    store.getState().setSnapshot('s1', {
      sessionId: 's1',
      engine: 'agy',
      updatedAt: 1000,
      subagents: [
        {
          id: 'sub-1',
          callId: 'tc-1',
          engine: 'agy',
          role: 'A',
          status: 'completed',
          startedAt: 100,
          updatedAt: 200,
          stepCount: 1,
          toolCallCount: 0,
          entries: []
        },
        {
          id: 'sub-2',
          callId: 'tc-2',
          engine: 'agy',
          role: 'B',
          status: 'running',
          startedAt: 300,
          updatedAt: 400,
          stepCount: 1,
          toolCallCount: 0,
          entries: []
        }
      ]
    })
    expect(store.getState().bySession.s1?.selectedSubagentId).toBe('sub-2')

    // Width clamping & persistence
    store.getState().setWidth(100, true)
    expect(store.getState().width).toBe(SUBAGENT_PANEL_MIN_WIDTH)
    store.getState().setWidth(9999, true)
    expect(store.getState().width).toBe(SUBAGENT_PANEL_MAX_WIDTH)
  })
})

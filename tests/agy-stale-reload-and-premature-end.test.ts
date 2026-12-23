import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { UnifiedEvent } from '@shared/events'
import {
  AgyAcpAdapter,
  classifyAgyAsyncWaitTool,
  detectAgyEmptyOrAbnormalEnd,
  detectAgyPrematureAsyncEnd,
  extractAgyLoadSessionCapability
} from '@core/adapters/agy/AgyAcpAdapter'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { AgentAdapterCallbacks } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { analyzeFailedOrRateLimitedTurn } from '@renderer/utils/chatPaneHelpers'

class FakeStdioChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 45454
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly sentMessages: Array<Record<string, unknown>> = []
  killed = false

  constructor(
    private readonly onRequest: (msg: Record<string, unknown>, child: FakeStdioChild) => void
  ) {
    super()
    let buffer = ''
    this.stdin.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString('utf8')
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          this.sentMessages.push(parsed)
          this.onRequest(parsed, this)
        }
        nl = buffer.indexOf('\n')
      }
    })
  }

  sendStdout(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, null)
    }
    return true
  }
}

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    const core = coresToDispose.pop()
    await core?.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Agy ACP stale-front -32002 reload & premature async end detection', () => {
  it('extracts loadSession capability and classifies async wait tools accurately', () => {
    expect(
      extractAgyLoadSessionCapability({
        agentCapabilities: { loadSession: true }
      })
    ).toBe(true)
    expect(
      extractAgyLoadSessionCapability({
        agent_capabilities: { load_session: true }
      })
    ).toBe(true)
    expect(extractAgyLoadSessionCapability({ protocolVersion: 1 })).toBe(false)

    expect(classifyAgyAsyncWaitTool({ title: 'Run swarm_wait' }, 'Run swarm_wait')).toBe(
      'swarm_wait'
    )
    expect(classifyAgyAsyncWaitTool({ title: 'Run invoke_subagent' }, 'Run invoke_subagent')).toBe(
      'subagent_async'
    )
    expect(classifyAgyAsyncWaitTool({ title: 'Run send_message' }, 'Run send_message')).toBe(
      'subagent_async'
    )
    expect(classifyAgyAsyncWaitTool({ title: 'Run read_board' }, 'Run read_board')).toBe('other')
  })

  it('auto-reloads externalSessionId on a fresh acp-front when a reused front returns -32002', async () => {
    let spawnCount = 0
    const children: FakeStdioChild[] = []
    const methodsByChild: string[][] = []
    const loadedSessionIds: string[] = []

    const adapter = new AgyAcpAdapter({
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          const idx = spawnCount++
          const methods: string[] = []
          methodsByChild.push(methods)
          let promptCountOnThisChild = 0
          const child = new FakeStdioChild((msg, c) => {
            if (typeof msg.method === 'string') methods.push(msg.method)
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true, load_session: true }
                }
              })
            } else if (msg.method === 'session/new') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'ext-original-ef1e' }
              })
            } else if (msg.method === 'session/load') {
              const params = (msg.params ?? {}) as Record<string, unknown>
              loadedSessionIds.push(String(params.sessionId ?? ''))
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: params.sessionId }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              promptCountOnThisChild += 1
              if (idx === 0 && promptCountOnThisChild === 1) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'end_turn' }
                })
              } else if (idx === 0 && promptCountOnThisChild === 2) {
                // Simulate stale acp-front whose worker exited: rejects with -32002
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32002, message: 'Session not found' }
                })
              } else {
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { text: '已恢复原上下文并继续回答。' }
                    }
                  }
                })
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'end_turn' }
                })
              }
            }
          })
          children.push(child)
          return child
        }
      }
    })

    const externalIds: string[] = []
    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = {
      onEvent: (_sid, e) => events.push(e),
      onExternalSessionId: (_sid, extId) => externalIds.push(extId)
    }

    // Turn 1 establishes ext-original-ef1e on child 0
    await adapter.sendPrompt(
      { sessionId: 's-reload-ok', cwd: os.tmpdir(), text: 'turn 1', mode: 'turbo' },
      callbacks
    )
    expect(spawnCount).toBe(1)
    expect(externalIds).toEqual(['ext-original-ef1e'])

    events.length = 0

    // Turn 2 hits stale -32002 on child 0 -> must kill child 0, spawn child 1, call session/load(ext-original-ef1e), and succeed
    await adapter.sendPrompt(
      {
        sessionId: 's-reload-ok',
        cwd: os.tmpdir(),
        text: 'turn 2',
        mode: 'turbo',
        externalSessionId: 'ext-original-ef1e'
      },
      callbacks
    )

    expect(spawnCount).toBe(2)
    expect(children[0]!.killed).toBe(true)
    expect(loadedSessionIds).toEqual(['ext-original-ef1e'])
    expect(methodsByChild[1]).toContain('session/load')
    expect(methodsByChild[1]).not.toContain('session/new')

    // Exactly one turn.started, zero error events, one informational recovery warning, and normal turn.completed
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0)
    const recoveryWarnings = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'warning' }> => e.type === 'warning'
    )
    expect(recoveryWarnings).toHaveLength(1)
    expect(recoveryWarnings[0]!.message).toContain('恢复原会话上下文')

    // Recovery warning must NOT trigger "回合异常" failure banner on a succeeded turn
    const uiAnalysis = analyzeFailedOrRateLimitedTurn({
      role: 'assistant',
      content: '已恢复原上下文并继续回答。',
      warnings: recoveryWarnings.map((w) => w.message)
    })
    expect(uiAnalysis.isFailedOrRateLimited).toBe(false)
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true)

    await adapter.disposeAll()
  })

  it('preserves externalSessionId in PatchbayCore when fresh session/load fails transiently, and clears it only when fresh session/load confirms -32002', async () => {
    let scenario: 'transient' | 'confirmed-missing' = 'transient'
    let spawnCount = 0

    const adapter = new AgyAcpAdapter({
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          const idx = spawnCount++
          let promptCount = 0
          return new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true }
                }
              })
            } else if (msg.method === 'session/new') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `ext-core-${idx}` }
              })
            } else if (msg.method === 'session/load') {
              if (scenario === 'transient') {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32603, message: 'write unix: broken pipe' }
                })
              } else {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32002, message: 'Session not found on disk' }
                })
              }
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              promptCount += 1
              if (promptCount === 1) {
                c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              } else {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32002, message: 'Session not found' }
                })
              }
            }
          })
        }
      }
    })

    const dataRoot = makeTempDir('patchbay-stale-reload-data-')
    const projDir = makeTempDir('patchbay-stale-reload-proj-')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: adapter }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Stale Reload Test', rootPath: projDir })

    // Scenario A: transient reload failure preserves externalSessionId
    const s1 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'turbo' })
    await core.sendPrompt({ sessionId: s1.id, text: 'first' })
    const s1AfterFirst = core.repo.getSession(s1.id)!
    expect(s1AfterFirst.externalSessionId).toBe('ext-core-0')

    await expect(core.sendPrompt({ sessionId: s1.id, text: 'second' })).rejects.toThrow(
      /broken pipe/i
    )
    expect(core.repo.getSession(s1.id)?.externalSessionId).toBe('ext-core-0')

    // Scenario B: fresh process confirms -32002 -> clears externalSessionId to null
    scenario = 'confirmed-missing'
    const s2 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'turbo' })
    await core.sendPrompt({ sessionId: s2.id, text: 'first' })
    expect(core.repo.getSession(s2.id)?.externalSessionId).toBeTruthy()

    await expect(core.sendPrompt({ sessionId: s2.id, text: 'second' })).rejects.toThrow(
      /Session not found on disk/
    )
    expect(core.repo.getSession(s2.id)?.externalSessionId).toBeNull()
  })

  it('emits premature-end warning when end_turn occurs right after swarm_wait or silent/waiting subagent dispatch, with zero false positives on normal turns', async () => {
    // Pure detector coverage
    expect(
      detectAgyPrematureAsyncEnd({
        stopReason: 'end_turn',
        lastToolKind: 'swarm_wait',
        lastToolName: 'Run swarm_wait',
        textAfterLastTool: '',
        silenceAfterLastActivityMs: 700
      })
    ).toContain('swarm_wait')

    expect(
      detectAgyPrematureAsyncEnd({
        stopReason: 'end_turn',
        lastToolKind: 'subagent_async',
        lastToolName: 'Run send_message',
        textAfterLastTool: '已向 DeepInvestigator 发送第 2 轮事实核查与补全指令，等待结果返回。',
        silenceAfterLastActivityMs: 500
      })
    ).toContain('Run send_message')

    expect(
      detectAgyPrematureAsyncEnd({
        stopReason: 'end_turn',
        lastToolKind: 'subagent_async',
        lastToolName: 'Run invoke_subagent',
        textAfterLastTool: '已委派调研任务。',
        silenceAfterLastActivityMs: 20_000
      })
    ).toContain('Run invoke_subagent')

    // Normal subagent completion: subagent returned, main agent streamed final report right before end_turn
    expect(
      detectAgyPrematureAsyncEnd({
        stopReason: 'end_turn',
        lastToolKind: 'subagent_async',
        lastToolName: 'Run invoke_subagent',
        textAfterLastTool: '## 最终调研结论\n\n五款候选项目的核心指标与验证路线如下...',
        silenceAfterLastActivityMs: 300
      })
    ).toBeNull()

    // Cancelled turns should not emit premature end warning
    expect(
      detectAgyPrematureAsyncEnd({
        stopReason: 'cancelled',
        lastToolKind: 'swarm_wait',
        lastToolName: 'Run swarm_wait',
        textAfterLastTool: '',
        silenceAfterLastActivityMs: 0
      })
    ).toBeNull()

    // End-to-end AgyAcpAdapter test with deterministic clock
    let fakeNow = 1_700_000_000_000
    let turnNumber = 0

    const adapter = new AgyAcpAdapter({
      idleClock: () => fakeNow,
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () =>
          new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
              })
            } else if (msg.method === 'session/new') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-premature' } })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              turnNumber += 1
              if (turnNumber === 1) {
                // Incident 2 replay: read_board -> swarm_wait -> immediate end_turn with no trailing text
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-rb',
                      title: 'Run read_board',
                      status: 'completed'
                    }
                  }
                })
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-sw',
                      title: 'Run swarm_wait',
                      status: 'completed'
                    }
                  }
                })
                fakeNow += 700
                c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              } else if (turnNumber === 2) {
                // Incident 1 replay: send_message -> waiting text -> 12 min silence -> abrupt end_turn
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-sm',
                      title: 'Run send_message',
                      status: 'completed'
                    }
                  }
                })
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { text: '已发送补充核查指令，等待结果返回。' }
                    }
                  }
                })
                fakeNow += 12 * 60_000
                c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              } else {
                // Normal turn: invoke_subagent -> subagent returns -> main agent streams full final report -> end_turn
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-sub',
                      title: 'Run invoke_subagent',
                      status: 'completed'
                    }
                  }
                })
                fakeNow += 60_000
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { text: '## 调研总结\n\n已完成全部竞品分析与孵化推荐，核心结论如下。' }
                    }
                  }
                })
                fakeNow += 500
                c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              }
            }
          })
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = { onEvent: (_sid, e) => events.push(e) }

    // Turn 1: swarm_wait premature end
    await adapter.sendPrompt(
      { sessionId: 's-premature', cwd: os.tmpdir(), text: '/swarm plan', mode: 'turbo' },
      callbacks
    )
    const t1Warnings = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'warning' }> => e.type === 'warning'
    )
    expect(t1Warnings).toHaveLength(1)
    expect(t1Warnings[0]!.message).toContain('swarm_wait')
    // Must be emitted BEFORE turn.completed so it persists on the assistant message
    expect(events.findIndex((e) => e.type === 'warning')).toBeLessThan(
      events.findIndex((e) => e.type === 'turn.completed')
    )
    // And surfaced prominently as a failure/anomaly banner in ChatMessageCard
    const t1Ui = analyzeFailedOrRateLimitedTurn({
      role: 'assistant',
      content: '已启动蜂群规划...',
      warnings: t1Warnings.map((w) => w.message)
    })
    expect(t1Ui.isFailedOrRateLimited).toBe(true)
    expect(t1Ui.kind).toBe('warning-error')

    // Turn 2: send_message premature silent end
    events.length = 0
    await adapter.sendPrompt(
      { sessionId: 's-premature', cwd: os.tmpdir(), text: '/boost research', mode: 'turbo' },
      callbacks
    )
    const t2Warnings = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'warning' }> => e.type === 'warning'
    )
    expect(t2Warnings).toHaveLength(1)
    expect(t2Warnings[0]!.message).toContain('Run send_message')

    // Turn 3: normal subagent completion -> zero warning
    events.length = 0
    await adapter.sendPrompt(
      { sessionId: 's-premature', cwd: os.tmpdir(), text: 'normal subagent', mode: 'turbo' },
      callbacks
    )
    expect(events.filter((e) => e.type === 'warning')).toHaveLength(0)

    await adapter.disposeAll()
  })

  it('detects AGY empty replies after tool calls, read-only permission blocks, and abnormal stopReasons', async () => {
    expect(
      detectAgyEmptyOrAbnormalEnd({
        stopReason: 'end_turn',
        hasTextOutput: false,
        hasThinkingOutput: true,
        hasQuestionsOutput: false,
        toolCallCount: 3
      })
    ).toContain('3 次工具调用后未输出回答正文')

    expect(
      detectAgyEmptyOrAbnormalEnd({
        stopReason: 'cancelled',
        hasTextOutput: false,
        hasThinkingOutput: true,
        hasQuestionsOutput: false,
        toolCallCount: 2,
        readOnlyBlockedTools: ['git log']
      })
    ).toContain('只读模式锁已拦截权限请求')

    expect(
      detectAgyEmptyOrAbnormalEnd({
        stopReason: 'max_tokens',
        hasTextOutput: true,
        hasThinkingOutput: true,
        hasQuestionsOutput: false,
        toolCallCount: 0
      })
    ).toContain('max_tokens')

    // Valid ask_question turn with empty text or user-aborted turn must NOT trigger empty-end warning
    expect(
      detectAgyEmptyOrAbnormalEnd({
        stopReason: 'end_turn',
        hasTextOutput: false,
        hasThinkingOutput: true,
        hasQuestionsOutput: true,
        toolCallCount: 3
      })
    ).toBeNull()
    expect(
      detectAgyEmptyOrAbnormalEnd({
        stopReason: 'cancelled',
        hasTextOutput: false,
        hasThinkingOutput: true,
        hasQuestionsOutput: false,
        toolCallCount: 3,
        abortedByUser: true
      })
    ).toBeNull()

    // Live adapter regression: read-only lock prefers reject option without `_once` over `cancelled`
    // AND emits an actionable warning when 3 tool calls finish with empty text
    let turnNum = 0
    let childRef: FakeStdioChild | null = null
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          childRef = new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-side-ro' } })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              turnNum += 1
              if (turnNum === 1) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'agent_thought_chunk',
                      content: { text: '先检查配置历史' }
                    }
                  }
                })
                for (let i = 1; i <= 3; i++) {
                  c.sendStdout({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      update: {
                        sessionUpdate: 'tool_call',
                        toolCallId: `tc-${i}`,
                        title: `read_file #${i}`,
                        status: 'completed'
                      }
                    }
                  })
                }
                // Permission request whose reject option lacks `_once` suffix must still select it (not `cancelled`)
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: 901,
                  method: 'session/request_permission',
                  params: {
                    toolCall: { title: 'run_command git log', kind: 'command' },
                    options: [
                      { optionId: 'allow', kind: 'allow' },
                      { optionId: 'reject', kind: 'reject' }
                    ]
                  }
                })
                setTimeout(() => {
                  c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
                }, 15)
              } else {
                // Turn 2: ask_question with empty text must NOT trigger empty-reply warning
                c.sendStdout({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'q-1',
                      name: 'ask_question',
                      status: 'in_progress',
                      rawInput: {
                        questions: [{ question: '需要查哪个分支？', options: ['main', 'v1'] }]
                      }
                    }
                  }
                })
                c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              }
            }
          })
          return childRef
        }
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = { onEvent: (_sid, e) => events.push(e) }

    await adapter.sendPrompt(
      { sessionId: 's-side-ro', cwd: os.tmpdir(), text: '之前配置是什么，v1是否修改过', mode: 'read-only' },
      callbacks
    )

    const permReply = childRef!.sentMessages.find((m) => m.id === 901 && !m.method)
    expect(permReply?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' }
    })

    const warnings = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'warning' }> => e.type === 'warning'
    )
    expect(warnings.some((w) => w.message.includes('只读模式锁已自动拦截权限请求'))).toBe(true)
    expect(warnings.some((w) => w.message.includes('未输出回答正文即异常提前结束'))).toBe(true)
    const analysis = analyzeFailedOrRateLimitedTurn({
      role: 'assistant',
      content: '',
      warnings: warnings.map((w) => w.message)
    })
    expect(analysis.isFailedOrRateLimited).toBe(true)
    expect(analysis.kind).toBe('warning-error')

    // Turn 2: ask_question without text should emit questions.updated and zero warnings
    events.length = 0
    await adapter.sendPrompt(
      { sessionId: 's-side-ro', cwd: os.tmpdir(), text: '继续', mode: 'read-only' },
      callbacks
    )
    expect(events.some((e) => e.type === 'questions.updated')).toBe(true)
    expect(events.filter((e) => e.type === 'warning')).toHaveLength(0)

    await adapter.disposeAll()
  })
})

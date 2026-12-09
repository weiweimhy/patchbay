import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'
import {
  AgyAcpAdapter,
  extractAgyApprovalDiffPreviews,
  extractAgyAutoReview,
  extractAgyAutoReviewCapability,
  extractAgyNativeForkCapability,
  extractAgyThoughtLevelConfig
} from '@core/adapters/agy/AgyAcpAdapter'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import {
  PatchbayHostMcpServer,
  type PatchbayHostMcpCore
} from '@core/mcp/PatchbayHostMcpServer'
import type { AgyQuotaService } from '@core/services/AgyQuotaService'
import type { CodexQuotaService } from '@core/services/CodexQuotaService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'

class FakeStdioChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 51515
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
const adaptersToDispose: AgyAcpAdapter[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createOfflineQuotaStubs(): {
  agyQuotaService: AgyQuotaService
  codexQuotaService: CodexQuotaService
} {
  return {
    agyQuotaService: {
      fetchQuotaWithMeta: async () => null
    } as unknown as AgyQuotaService,
    codexQuotaService: {
      fetchQuotaWithMeta: async () => null
    } as unknown as CodexQuotaService
  }
}

function createStubCodexAdapter(): IAgentAdapter {
  return {
    engine: 'codex',
    async ensureSession() {
      return 'codex-ext-1'
    },
    async sendPrompt(params, callbacks) {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't1' })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'codex ok' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 't1',
        stopReason: 'end_turn'
      })
    },
    async setMode() {},
    async respondApproval() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'noop' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
}

afterEach(async () => {
  while (adaptersToDispose.length > 0) {
    const adapter = adaptersToDispose.pop()
    await adapter?.disposeAll()
  }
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

describe('P8.3 Agy ACP Deep Protocol, Host MCP Timeout & Shared Approval / Native Fork Base', () => {
  it('detects autoReview & native fork capabilities, sanitizes autoReview metadata, and bounds multi-hunk diff previews', () => {
    expect(
      extractAgyAutoReviewCapability({
        agentCapabilities: { _meta: { antigravity: { autoReview: true } } }
      })
    ).toBe(true)
    expect(
      extractAgyAutoReviewCapability({
        agentCapabilities: { _meta: { antigravity: { autoReview: { enabled: false } } } }
      })
    ).toBe(false)
    expect(
      extractAgyNativeForkCapability({
        agentCapabilities: { sessionCapabilities: { fork: {} } }
      })
    ).toBe(true)
    expect(
      extractAgyNativeForkCapability({
        agentCapabilities: { sessionCapabilities: { fork: false } }
      })
    ).toBe(false)

    // Auto-review redaction + decision normalization + bounded reason
    const sanitized = extractAgyAutoReview({
      _meta: {
        antigravity: {
          autoReview: {
            decision: 'auto_approved',
            reason: `Safe read with Bearer superSecretToken123456 and sk-secretkey999999999 ${'x'.repeat(400)}`
          }
        }
      }
    })
    expect(sanitized?.decision).toBe('auto-approved')
    expect(sanitized?.reason).not.toContain('superSecretToken123456')
    expect(sanitized?.reason).not.toContain('sk-secretkey999999999')
    expect(sanitized?.reason).toContain('[REDACTED]')
    expect((sanitized?.reason ?? '').length).toBeLessThanOrEqual(320)

    // Multi-hunk diff extraction from ReplacementChunks with per-hunk and total caps
    const bigChunks = Array.from({ length: 12 }, (_, idx) => ({
      StartLine: idx * 20 + 1,
      EndLine: idx * 20 + 5,
      TargetContent: `oldLine_${idx}_${'A'.repeat(2000)}`,
      ReplacementContent: `newLine_${idx}_${'B'.repeat(2000)}`
    }))
    const previews = extractAgyApprovalDiffPreviews({
      toolCall: {
        rawInput: {
          TargetFile: 'src/app.ts',
          ReplacementChunks: bigChunks
        }
      }
    })
    expect(previews).toBeDefined()
    expect(previews!.length).toBeGreaterThan(0)
    expect(previews!.length).toBeLessThanOrEqual(8)
    let totalLen = 0
    for (const p of previews!) {
      expect(p.path).toBe('src/app.ts')
      expect(p.diff.length).toBeLessThanOrEqual(1600)
      totalLen += p.diff.length
    }
    expect(totalLen).toBeLessThanOrEqual(6000)

    // ACP standard toolCall.content[{ type: 'diff' }] extraction
    const acpDiffs = extractAgyApprovalDiffPreviews({
      toolCall: {
        content: [
          { type: 'text', text: 'ignored' },
          { type: 'diff', path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' },
          { type: 'diff', path: 'src/b.ts', diff: '@@ -1 +1 @@\n-foo\n+bar' }
        ]
      }
    })
    expect(acpDiffs).toHaveLength(2)
    expect(acpDiffs![0]).toEqual({ path: 'src/a.ts', diff: '- const a = 1\n+ const a = 2' })
    expect(acpDiffs![1]).toEqual({ path: 'src/b.ts', diff: '@@ -1 +1 @@\n-foo\n+bar' })

    // Thought level config extraction (grouped & flat options)
    const thoughtCfg = extractAgyThoughtLevelConfig({
      configOptions: [
        { id: 'mode', options: ['plan', 'default'] },
        {
          id: 'thought_level',
          currentValue: 'medium',
          options: [
            { group: 'Standard', options: [{ value: 'low' }, { value: 'medium' }] },
            { group: 'Deep', options: [{ value: 'high' }, { value: 'xhigh' }] }
          ]
        }
      ]
    })
    expect(thoughtCfg).toEqual({
      configId: 'thought_level',
      options: ['low', 'medium', 'high', 'xhigh'],
      currentValue: 'medium'
    })
  })

  it('emits sanitized autoReview on tool.call and escalationReason + diffPreviews on approval.request without leaking raw payload', async () => {
    const projectRoot = makeTempDir('patchbay-p83-review-')
    const events: UnifiedEvent[] = []
    let activeChild: FakeStdioChild | null = null

    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => {
          const child = new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  agentCapabilities: {
                    _meta: { antigravity: { autoReview: true } },
                    sessionCapabilities: { fork: {} }
                  }
                }
              })
            } else if (msg.method === 'session/new') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'ext-agy-review-1', modes: { availableModes: ['default', 'plan'] } }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              // 1. Auto-approved tool call
              c.sendStdout({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc-auto-1',
                    title: 'Read src/index.ts',
                    status: 'in_progress',
                    rawInput: { path: 'src/index.ts' },
                    _meta: {
                      antigravity: {
                        autoReview: {
                          decision: 'auto-approved',
                          reason: 'Read-only workspace file'
                        }
                      }
                    }
                  }
                }
              })
              // Subsequent tool_call_update without autoReview must preserve cached autoReview
              c.sendStdout({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'tc-auto-1',
                    title: 'Read src/index.ts',
                    status: 'completed',
                    rawOutput: 'console.log("ok")'
                  }
                }
              })
              // 2. Escalated edit_file permission request with multi-hunk diff previews
              c.sendStdout({
                jsonrpc: '2.0',
                id: 'perm-1',
                method: 'session/request_permission',
                params: {
                  secretTokenField: 'MUST_NOT_LEAK',
                  options: [
                    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'deny_once', kind: 'deny_once', name: 'Deny once' }
                  ],
                  toolCall: {
                    title: 'Edit src/core.ts',
                    kind: 'edit',
                    _meta: {
                      antigravity: {
                        autoReview: {
                          decision: 'escalated',
                          reason: 'Modifies security-sensitive auth guard'
                        }
                      }
                    },
                    content: [
                      { type: 'diff', path: 'src/core.ts', oldText: 'allow = true', newText: 'allow = false' },
                      { type: 'diff', path: 'src/core.ts', oldText: 'v1()', newText: 'v2()' }
                    ]
                  }
                }
              })
              // Complete prompt after response arrives
              setTimeout(() => {
                c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              }, 30)
            }
          })
          activeChild = child
          return child
        }
      }
    })
    adaptersToDispose.push(adapter)

    const callbacks: AgentAdapterCallbacks = {
      onEvent(_sid, ev) {
        events.push(ev)
        if (ev.type === 'approval.request') {
          void adapter.respondApproval('s1', ev.requestId, 'allow')
        }
      }
    }

    await adapter.sendPrompt(
      { sessionId: 's1', cwd: projectRoot, text: 'edit', mode: 'approve-edits' },
      callbacks
    )

    expect(activeChild).not.toBeNull()
    const toolEvents = events.filter((e) => e.type === 'tool.call')
    expect(toolEvents).toHaveLength(2)
    expect(toolEvents[0]!.autoReview).toEqual({
      decision: 'auto-approved',
      reason: 'Read-only workspace file'
    })
    expect(toolEvents[1]!.autoReview).toEqual({
      decision: 'auto-approved',
      reason: 'Read-only workspace file'
    })

    const approvalEvent = events.find((e) => e.type === 'approval.request')
    expect(approvalEvent).toBeDefined()
    if (approvalEvent?.type === 'approval.request') {
      expect(approvalEvent.escalationReason).toBe('Modifies security-sensitive auth guard')
      expect(approvalEvent.diffPreviews).toHaveLength(2)
      expect(approvalEvent.diffPreviews![0]!.path).toBe('src/core.ts')
      // Invariant #4: raw protocol payload never leaked
      expect(JSON.stringify(approvalEvent.rawPayload)).not.toContain('MUST_NOT_LEAK')
    }
  })

  it('learns thoughtLevels per modelId, passes session/set_config_option, degrades with warning on failure, and persists to meta.json', async () => {
    const dataRoot = makeTempDir('patchbay-p83-tl-data-')
    const projectRoot = makeTempDir('patchbay-p83-tl-proj-')
    const setConfigCalls: Array<Record<string, unknown>> = []
    let rejectNextSetConfig = false

    const agyAdapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () =>
          new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { agentCapabilities: {} }
              })
            } else if (msg.method === 'session/new' || msg.method === 'session/load') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'ext-tl-1',
                  modes: { availableModes: ['default', 'plan'] },
                  models: {
                    currentModelId: 'gemini-4-neon',
                    availableModels: [
                      { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                      { modelId: 'claude-opus', name: 'Claude Opus' }
                    ]
                  },
                  configOptions: [
                    {
                      id: 'thought_level',
                      currentValue: 'medium',
                      options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]
                    }
                  ]
                }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/set_model') {
              const p = msg.params as Record<string, unknown>
              const nextModel = String(p.modelId)
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result:
                  nextModel === 'claude-opus'
                    ? {
                        configOptions: [
                          {
                            id: 'effort',
                            currentValue: 'high',
                            options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }]
                          }
                        ]
                      }
                    : {}
              })
            } else if (msg.method === 'session/set_config_option') {
              const p = msg.params as Record<string, unknown>
              setConfigCalls.push(p)
              if (rejectNextSetConfig) {
                rejectNextSetConfig = false
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32602, message: 'config rejected by server' }
                })
                return
              }
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            }
          })
      }
    })
    adaptersToDispose.push(agyAdapter)

    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyAdapter, codex: createStubCodexAdapter() },
      ...createOfflineQuotaStubs()
    })
    coresToDispose.push(core)

    const seenWarnings: string[] = []
    core.subscribeSessionEvents((env) => {
      if (env.event.type === 'warning') seenWarnings.push(env.event.message)
    })

    const project = core.createProject({ name: 'TLProj', rootPath: projectRoot })
    const session = core.createSession({
      projectId: project.id,
      engine: 'agy',
      model: 'gemini-4-neon'
    })

    // 1. Send with explicit thoughtLevel='high' -> calls session/set_config_option and persists to meta.json
    await core.sendPrompt({ sessionId: session.id, text: 'turn 1', thoughtLevel: 'high' })
    expect(setConfigCalls).toHaveLength(1)
    expect(setConfigCalls[0]).toEqual({
      sessionId: 'ext-tl-1',
      configId: 'thought_level',
      value: 'high'
    })
    expect(core.messageStore.readMeta(session.id)?.thoughtLevel).toBe('high')
    expect(core.getSessionRuntime(session.id).thoughtLevel).toBe('high')

    // Model-scoped learning verified for gemini-4-neon
    const modelsAfterTurn1 = core.getSessionRuntime(session.id).models
    expect(modelsAfterTurn1.find((m) => m.id === 'gemini-4-neon')?.thoughtLevels).toEqual([
      'low',
      'medium',
      'high'
    ])
    expect(modelsAfterTurn1.find((m) => m.id === 'claude-opus')?.thoughtLevels).toBeUndefined()

    // 2. Switch to claude-opus with xhigh -> learns claude-opus's distinct options & configId='effort'
    await core.sendPrompt({
      sessionId: session.id,
      text: 'turn 2',
      model: 'claude-opus::xhigh'
    })
    expect(setConfigCalls).toHaveLength(2)
    expect(setConfigCalls[1]).toEqual({
      sessionId: 'ext-tl-1',
      configId: 'effort',
      value: 'xhigh'
    })
    expect(core.messageStore.readMeta(session.id)?.thoughtLevel).toBe('xhigh')
    const modelsAfterTurn2 = core.getSessionRuntime(session.id).models
    expect(modelsAfterTurn2.find((m) => m.id === 'gemini-4-neon')?.thoughtLevels).toEqual([
      'low',
      'medium',
      'high'
    ])
    expect(modelsAfterTurn2.find((m) => m.id === 'claude-opus')?.thoughtLevels).toEqual([
      'medium',
      'high',
      'xhigh'
    ])

    // 3. Unsupported level emits non-fatal warning and does not break prompt
    await core.sendPrompt({ sessionId: session.id, text: 'turn 3', thoughtLevel: 'minimal' })
    expect(seenWarnings.some((w) => w.includes('不支持思考档位「minimal」'))).toBe(true)

    // 4. RPC rejection on session/set_config_option degrades with non-fatal warning
    rejectNextSetConfig = true
    await core.sendPrompt({ sessionId: session.id, text: 'turn 4', thoughtLevel: 'medium' })
    expect(seenWarnings.some((w) => w.includes('切换思考档位至「medium」未获底层确认'))).toBe(true)

    // 5. Business repo remains clean (meta.json isolated in dataRoot)
    expect(fs.readdirSync(projectRoot)).toEqual([])
  })

  it('enforces bounded timeout in PatchbayHostMcpServer.ensureStarted and emits non-fatal warning in AgyAcpAdapter on MCP failure', async () => {
    const projectRoot = makeTempDir('patchbay-p83-mcp-')
    let closeCalled = false

    const hangingServer = new PatchbayHostMcpServer({} as PatchbayHostMcpCore, {
      startTimeoutMs: 40,
      createServer: () => {
        const fake = new EventEmitter() as unknown as http.Server
        fake.listen = (() => fake) as unknown as http.Server['listen']
        fake.address = () => null
        fake.close = (() => {
          closeCalled = true
          return fake
        }) as unknown as http.Server['close']
        fake.unref = () => fake
        return fake
      }
    })

    await expect(hangingServer.ensureStarted()).rejects.toThrow(/timed out after 40ms/i)
    expect(closeCalled).toBe(true)
    expect(hangingServer.getPort()).toBeNull()

    // AgyAcpAdapter surfaces a clear non-fatal warning instead of swallowing resolveHostMcp errors
    const events: UnifiedEvent[] = []
    const adapter = new AgyAcpAdapter({
      resolveHostMcp: async () => {
        throw new Error('PatchbayHostMcpServer startup timed out after 40ms')
      },
      clientOptions: {
        spawnFn: () =>
          new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { agentCapabilities: { mcpCapabilities: { http: true } } }
              })
            } else if (msg.method === 'session/new') {
              const p = msg.params as Record<string, unknown>
              expect(p.mcpServers).toEqual([])
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'ext-no-mcp', modes: { availableModes: ['default'] } }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            }
          })
      }
    })
    adaptersToDispose.push(adapter)

    const extId = await adapter.ensureSession(
      { sessionId: 's-mcp', cwd: projectRoot, mode: 'approve-edits' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )
    expect(extId).toBe('ext-no-mcp')
    expect(
      events.some(
        (e) =>
          e.type === 'warning' &&
          e.message.includes('宿主 MCP 服务启动超时或异常') &&
          e.message.includes('40ms')
      )
    ).toBe(true)
  })

  it('routes forkSessionFromMessage to native ACP session/fork at latest message and falls back to HandoffPackService on mid-thread, failure, or unsupported server', async () => {
    const dataRoot = makeTempDir('patchbay-p83-fork-data-')
    const projectRoot = makeTempDir('patchbay-p83-fork-proj-')
    let supportsFork = true
    let failForkRpc = false
    const forkRpcCalls: Array<Record<string, unknown>> = []
    const promptCalls: Array<{ sessionId: string; text: string }> = []

    const agyAdapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () =>
          new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  agentCapabilities: {
                    sessionCapabilities: supportsFork ? { fork: {} } : {}
                  }
                }
              })
            } else if (msg.method === 'session/new') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'ext-source-1', modes: { availableModes: ['default'] } }
              })
            } else if (msg.method === 'session/load') {
              const p = msg.params as Record<string, unknown>
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: p.sessionId, modes: { availableModes: ['default'] } }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/fork') {
              const p = msg.params as Record<string, unknown>
              forkRpcCalls.push(p)
              if (failForkRpc) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32603, message: 'fork failed internally' }
                })
                return
              }
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'ext-forked-native-1' }
              })
            } else if (msg.method === 'session/prompt') {
              const p = msg.params as Record<string, unknown>
              const blocks = Array.isArray(p.prompt) ? p.prompt : []
              const firstText = (blocks[0] as Record<string, unknown> | undefined)?.text
              promptCalls.push({
                sessionId: String(p.sessionId),
                text: typeof firstText === 'string' ? firstText : ''
              })
              c.sendStdout({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'reply ok' }
                  }
                }
              })
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            }
          })
      }
    })
    adaptersToDispose.push(agyAdapter)

    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyAdapter, codex: createStubCodexAdapter() },
      ...createOfflineQuotaStubs()
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'ForkProj', rootPath: projectRoot })
    const source = core.createSession({ projectId: project.id, engine: 'agy', title: '主线会话' })
    core.updateSession(source.id, { thoughtLevel: 'high' })

    await core.sendPrompt({ sessionId: source.id, text: '第一轮对话' })
    await core.sendPrompt({ sessionId: source.id, text: '第二轮对话' })

    const msgs = core.getSessionMessages(source.id)
    expect(msgs).toHaveLength(4)
    const firstAssistant = msgs[1]!
    const lastAssistant = msgs[3]!

    // 1. Mid-thread fork MUST bypass native session/fork and use HandoffPackService
    const midFork = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: firstAssistant.id
    })
    expect(forkRpcCalls).toHaveLength(0)
    expect(midFork.forkMode).toBe('handoff')
    expect(midFork.handoff).not.toBeNull()
    expect(midFork.copiedMessageCount).toBe(2)

    // 2. Latest-message fork on same engine uses native ACP session/fork
    const nativeFork = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: lastAssistant.id
    })
    expect(forkRpcCalls).toHaveLength(1)
    expect(forkRpcCalls[0]).toMatchObject({
      sessionId: 'ext-source-1',
      cwd: project.rootPath
    })
    expect(nativeFork.forkMode).toBe('native')
    expect(nativeFork.handoff).toBeNull()
    expect(nativeFork.newSession.externalSessionId).toBe('ext-forked-native-1')
    expect(nativeFork.newSession.handoffPath).toBeNull()
    expect(nativeFork.copiedMessageCount).toBe(4)
    expect(core.messageStore.readMeta(nativeFork.newSession.id)?.thoughtLevel).toBe('high')
    expect(core.messageStore.readMeta(nativeFork.newSession.id)?.handoffInjected).toBe(true)

    // Sending prompt in native-forked session uses ext-forked-native-1 directly without Markdown fork handoff injection
    promptCalls.length = 0
    await core.sendPrompt({ sessionId: nativeFork.newSession.id, text: '原生分支续接指令' })
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]).toEqual({
      sessionId: 'ext-forked-native-1',
      text: '原生分支续接指令'
    })

    // 3. Cross-engine fork bypasses native session/fork and uses HandoffPackService
    const crossFork = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: lastAssistant.id,
      targetEngine: 'codex'
    })
    expect(forkRpcCalls).toHaveLength(1)
    expect(crossFork.forkMode).toBe('handoff')
    expect(crossFork.newSession.engine).toBe('codex')
    expect(crossFork.handoff).not.toBeNull()

    // 4. Native session/fork RPC failure seamlessly falls back to HandoffPackService
    failForkRpc = true
    const failedNativeFork = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: lastAssistant.id
    })
    expect(forkRpcCalls).toHaveLength(2)
    expect(failedNativeFork.forkMode).toBe('handoff')
    expect(failedNativeFork.handoff).not.toBeNull()
    expect(failedNativeFork.newSession.externalSessionId).toBeNull()

    // 5. Server without sessionCapabilities.fork falls back cleanly (cold-start path)
    failForkRpc = false
    supportsFork = false
    await agyAdapter.closeSession(source.id)
    const unsupportedFork = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: lastAssistant.id
    })
    expect(forkRpcCalls).toHaveLength(2)
    expect(unsupportedFork.forkMode).toBe('handoff')
    expect(unsupportedFork.handoff).not.toBeNull()
  })

  it('propagates autoReview, escalationReason, and diffPreviews through chatStoreFactory and wires shared ApprovalRowCard UI', () => {
    const mockDeps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sessionId) => ({
          sessionId,
          models: [],
          pendingApprovals: []
        }),
        getSessionUsageSummary: async (sessionId) => ({
          sessionId,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0
        }),
        sendPrompt: async () => {},
        setSessionMode: async () => {
          throw new Error('unused')
        },
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => {
          throw new Error('unused')
        },
        triggerCompact: async () => {
          throw new Error('unused')
        }
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(mockDeps)
    const pushEnv = (seq: number, event: UnifiedEvent): void => {
      const env: EventEnvelope = {
        sessionId: 's-ui',
        seq,
        timestamp: 1_700_000_000_000 + seq * 100,
        event
      }
      store.getState().handleEnvelope(env)
    }

    pushEnv(1, { type: 'turn.started', turnId: 't1' })
    pushEnv(2, {
      type: 'tool.call',
      callId: 'c1',
      name: 'read_file',
      argsPreview: '{"path":"a.ts"}',
      status: 'running',
      autoReview: { decision: 'auto-approved', reason: 'Safe read' }
    })
    pushEnv(3, {
      type: 'tool.call',
      callId: 'c1',
      name: 'read_file',
      argsPreview: '{"path":"a.ts"}',
      status: 'done',
      outputPreview: 'ok'
    })
    pushEnv(4, {
      type: 'approval.request',
      requestId: 'req-1',
      kind: 'file',
      summary: 'Edit src/auth.ts',
      escalationReason: 'Touches authentication boundary',
      diffPreviews: [{ path: 'src/auth.ts', diff: '- allowAll()\n+ checkRole()' }],
      rawPayload: { kind: 'file', summary: 'Edit src/auth.ts' }
    })

    const state = store.getState()
    expect(state.streamingBySession['s-ui']?.toolCalls[0]?.autoReview).toEqual({
      decision: 'auto-approved',
      reason: 'Safe read'
    })
    expect(state.approvalsBySession['s-ui']?.[0]?.escalationReason).toBe(
      'Touches authentication boundary'
    )
    expect(state.approvalsBySession['s-ui']?.[0]?.diffPreviews).toEqual([
      { path: 'src/auth.ts', diff: '- allowAll()\n+ checkRole()' }
    ])

    // Structural check on shared ApprovalRowCard & ToolCallItemView UI
    const chatPaneSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    const stylesSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/styles.css'),
      'utf8'
    )
    expect(chatPaneSrc).toContain('approval-escalation-reason')
    expect(chatPaneSrc).toContain('approval-diff-box')
    expect(chatPaneSrc).toContain('tool-call-autoreview-badge')
    expect(chatPaneSrc).toContain('自动放行')
    expect(stylesSrc).toContain('.approval-escalation-reason {')
    expect(stylesSrc).toContain('.approval-diff-box {')
    expect(stylesSrc).toContain('.tool-call-autoreview-badge {')
  })
})

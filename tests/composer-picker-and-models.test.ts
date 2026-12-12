import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { PassThrough } from 'node:stream'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ModelOption, UnifiedEvent } from '@shared/events'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import {
  markAgyDefaultModel,
  ModelDiscoveryService,
  parseAgyModelsOutput,
  parseCodexModelListResult
} from '@core/services/ModelDiscoveryService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  formatModelEffortSpec,
  parseModelEffortSpec,
  resolveAdapterModelAndEffort
} from '@shared/modelSpec'
import {
  buildModelPickerEntries,
  buildModelPickerGroups,
  COMPOSER_MODES,
  getComposerModeMeta,
  resolveModelDisplay,
  splitModelLabel
} from '../src/renderer/utils/composerPickerHelpers'
import { createChatStore } from '../src/renderer/utils/chatStoreFactory'

class ModelListRpcPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 42424
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()

  constructor(private readonly modelListPayload: unknown, private readonly failModelList = false) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined || !msg.method) continue
        if (msg.method === 'model/list') {
          if (this.failModelList) {
            this.stdout.write(
              JSON.stringify({ id: msg.id, error: { code: -32601, message: 'unsupported' } }) + '\n'
            )
          } else {
            this.stdout.write(JSON.stringify({ id: msg.id, result: this.modelListPayload }) + '\n')
          }
        } else {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-1' } } }) + '\n'
          )
        }
      }
    })
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

const SAMPLE_MODELS: ModelOption[] = [
  {
    id: 'gemini-4-neon-high',
    label: 'Gemini 4 Neon (High)',
    description: '深度推理与复杂工程任务'
  },
  {
    id: 'gemini-4-neon-medium',
    label: 'Gemini 4 Neon Medium',
    description: '日常开发与均衡速度'
  },
  {
    id: 'gpt-5.4',
    label: 'GPT-5.4',
    description: '旗舰编程模型'
  }
]

describe('composerPickerHelpers', () => {
  it('splits parenthesized and trailing tier suffixes cleanly', () => {
    expect(splitModelLabel('Gemini 4 Neon (High)')).toEqual({
      primary: 'Gemini 4 Neon',
      secondary: 'High'
    })
    expect(splitModelLabel('Gemini 4 Neon High')).toEqual({
      primary: 'Gemini 4 Neon',
      secondary: 'High'
    })
    expect(splitModelLabel('gpt-5.4')).toEqual({
      primary: 'gpt-5.4',
      secondary: null
    })
  })

  it('resolves default, discovered, and custom model labels', () => {
    expect(resolveModelDisplay(null, SAMPLE_MODELS, 'agy')).toEqual({
      primary: '默认模型',
      secondary: 'AGY',
      isDefault: true,
      isCustom: false
    })

    expect(resolveModelDisplay('gemini-4-neon-high', SAMPLE_MODELS, 'agy')).toEqual({
      primary: 'Gemini 4 Neon',
      secondary: 'High',
      isDefault: false,
      isCustom: false
    })

    expect(resolveModelDisplay('my-custom-model', SAMPLE_MODELS, 'codex')).toEqual({
      primary: 'my-custom-model',
      secondary: '自定义',
      isDefault: false,
      isCustom: true
    })
  })

  it('builds filtered picker entries and offers one-step custom apply for unknown IDs', () => {
    const all = buildModelPickerEntries(null, SAMPLE_MODELS, 'agy', '')
    expect(all[0]).toMatchObject({ kind: 'default', id: null, selected: true })
    expect(all.map((e) => e.id)).toEqual([
      null,
      'gemini-4-neon-high',
      'gemini-4-neon-medium',
      'gpt-5.4'
    ])

    const filtered = buildModelPickerEntries('gemini-4-neon-high', SAMPLE_MODELS, 'agy', 'neon')
    expect(filtered.some((e) => e.id === 'gemini-4-neon-high' && e.selected)).toBe(true)
    expect(filtered.some((e) => e.id === 'gpt-5.4')).toBe(false)
    expect(filtered[filtered.length - 1]).toMatchObject({
      kind: 'custom-apply',
      id: 'neon'
    })

    const exact = buildModelPickerEntries(null, SAMPLE_MODELS, 'codex', 'gpt-5.4')
    expect(exact.some((e) => e.kind === 'custom-apply')).toBe(false)
    expect(exact).toHaveLength(1)
    expect(exact[0]).toMatchObject({ kind: 'model', id: 'gpt-5.4' })
  })

  it('exposes metadata for all 4 unified permission modes including turbo', () => {
    expect(COMPOSER_MODES.map((m) => m.id)).toEqual([
      'read-only',
      'approve-edits',
      'auto',
      'turbo'
    ])
    expect(getComposerModeMeta('read-only').tone).toBe('readonly')
    expect(getComposerModeMeta('approve-edits').tone).toBe('approve')
    expect(getComposerModeMeta('auto').tone).toBe('auto')
    expect(getComposerModeMeta('turbo').tone).toBe('turbo')
  })
})

describe('Codex model/list & engine-level model cache', () => {
  it('CodexAppServerAdapter emits non-hidden models from model/list via session.meta', async () => {
    const peer = new ModelListRpcPeer({
      data: [
        {
          id: 'm1',
          model: 'gpt-5.4',
          displayName: 'GPT-5.4',
          description: 'Flagship coding model',
          hidden: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'medium', description: '' },
            { reasoningEffort: 'high', description: '' }
          ],
          defaultReasoningEffort: 'medium'
        },
        {
          id: 'm2',
          model: 'internal-hidden',
          displayName: 'Hidden',
          description: 'Should be skipped',
          hidden: true,
          supportedReasoningEfforts: [],
          defaultReasoningEffort: 'low'
        }
      ],
      nextCursor: null
    })
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => { fallback?.() },
        killProcessTreeSync: (_pid, fallback) => { fallback?.() }
      }
    })
    onTestFinished(() => adapter.disposeAll())

    const events: UnifiedEvent[] = []
    await adapter.ensureSession(
      { sessionId: 's1', cwd: os.tmpdir(), mode: 'approve-edits' },
      { onEvent: (_sid, event) => events.push(event) }
    )

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'session.meta' && (e.models?.length ?? 0) > 0)).toBe(true)
    })

    const meta = events.find((e) => e.type === 'session.meta')
    expect(meta).toEqual({
      type: 'session.meta',
      models: [
        {
          id: 'gpt-5.4',
          label: 'GPT-5.4',
          description: 'Flagship coding model',
          thoughtLevels: ['medium', 'high'],
          defaultThoughtLevel: 'medium'
        }
      ]
    })
  })

  it('CodexAppServerAdapter tolerates unsupported model/list without failing session startup', async () => {
    const peer = new ModelListRpcPeer(null, true)
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => { fallback?.() },
        killProcessTreeSync: (_pid, fallback) => { fallback?.() }
      }
    })
    onTestFinished(() => adapter.disposeAll())

    const threadId = await adapter.ensureSession(
      { sessionId: 's2', cwd: os.tmpdir(), mode: 'read-only' },
      { onEvent: () => {} }
    )
    expect(threadId).toBe('thread-1')
  })

  it('PatchbayCore falls back to engine-level model cache for newly created sessions', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-model-cache-'))
    const repoDir = path.join(tempDir, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    const core = new PatchbayCore({
      dataRoot: path.join(tempDir, 'userdata'),
      inMemoryDb: true
    })
    onTestFinished(async () => {
      await core.dispose()
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    const project = core.createProject({ rootPath: repoDir, defaultEngine: 'agy' })
    const first = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    const second = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    const codexSession = core.createSession({
      projectId: project.id,
      engine: 'codex',
      mode: 'approve-edits'
    })

    // Simulate session.meta models event arriving on the first AGY session
    ;(
      core as unknown as {
        handleAdapterEvent: (p: typeof project, sid: string, ev: UnifiedEvent) => void
      }
    ).handleAdapterEvent(project, first.id, {
      type: 'session.meta',
      models: SAMPLE_MODELS.slice(0, 2)
    })

    expect(core.getSessionRuntime(first.id).models).toHaveLength(2)
    expect(core.getSessionRuntime(second.id).models).toEqual(SAMPLE_MODELS.slice(0, 2))
    expect(core.getSessionRuntime(codexSession.id).models).toEqual([])
  })

  it('parses `agy models` stdout and discovers models proactively via ModelDiscoveryService & PatchbayCore', async () => {
    const sampleStdout = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
      'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'gemini-4-neon-high\tGemini 4 Neon (High)' // duplicate ignored
    ].join('\n')

    const parsed = parseAgyModelsOutput(sampleStdout)
    expect(parsed).toHaveLength(7)
    expect(parsed[0]).toEqual({ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' })

    const agyRunner = vi.fn(async () => ({ stdout: sampleStdout, stderr: '', exitCode: 0 }))
    const codexPeer = () =>
      new ModelListRpcPeer({
        data: [
          {
            id: 'gpt-6.2-sol',
            model: 'gpt-6.2-sol',
            displayName: 'GPT-6.2-Sol',
            description: 'Fast coding model',
            hidden: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: '' },
              { reasoningEffort: 'high', description: '' }
            ],
            defaultReasoningEffort: 'low'
          }
        ],
        nextCursor: null
      })

    const discovery = new ModelDiscoveryService({
      agyRunner,
      codexClientOptions: {
        spawnFn: codexPeer,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-model-discovery-'))
    const repoDir = path.join(tempDir, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    const core = new PatchbayCore({
      dataRoot: path.join(tempDir, 'userdata'),
      inMemoryDb: true,
      modelDiscoveryService: discovery
    })
    onTestFinished(async () => {
      await core.dispose()
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    const agyModels = await core.listEngineModels('agy')
    expect(agyModels).toHaveLength(7)
    expect(agyRunner).toHaveBeenCalledTimes(1)

    // Subsequent call without refresh uses engine cache without re-invoking CLI
    const agyModelsCached = await core.listEngineModels('agy')
    expect(agyModelsCached).toEqual(agyModels)
    expect(agyRunner).toHaveBeenCalledTimes(1)

    // Refresh bypasses cache
    await core.listEngineModels('agy', { refresh: true })
    expect(agyRunner).toHaveBeenCalledTimes(2)

    // Newly created session immediately inherits proactively discovered models
    const project = core.createProject({ rootPath: repoDir, defaultEngine: 'agy' })
    const sess = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    expect(core.getSessionRuntime(sess.id).models).toHaveLength(7)

    // Codex discovery works over short-lived app-server RPC
    const codexModels = await core.listEngineModels('codex')
    expect(codexModels).toEqual([
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        description: 'Fast coding model',
        thoughtLevels: ['low', 'high'],
        defaultThoughtLevel: 'low'
      }
    ])
  })

  it('groups AGY families and Codex thoughtLevels into Antigravity-style picker groups', () => {
    const agyModels: ModelOption[] = [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
      { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' }
    ]

    const agyGroups = buildModelPickerGroups('gemini-4-neon-xhigh', agyModels, 'agy', '')
    expect(agyGroups.map((g) => g.primary)).toEqual([
      'Gemini 4 Neon',
      'Orchestrator',
      'Claude Opus 5.5',
      '默认模型'
    ])
    expect(agyGroups[0]).toMatchObject({
      brand: 'gemini',
      displayedTier: 'Extra High',
      directSelectId: 'gemini-4-neon-xhigh',
      selected: true,
      isEffortSubmenu: true
    })
    expect(agyGroups[0].variants.map((v) => v.tierLabel)).toEqual([
      'Low',
      'Medium',
      'High',
      'Extra High'
    ])
    expect(agyGroups[1]).toMatchObject({
      brand: 'orchestrator',
      displayedTier: 'Neon',
      directSelectId: 'gemini-pro-orchestrator-neon',
      isEffortSubmenu: false
    })
    // Claude lists Low first from CLI, so picker recommends Medium by default
    expect(agyGroups[2]).toMatchObject({
      brand: 'claude',
      displayedTier: 'Medium',
      directSelectId: 'claude-opus-5-5-medium'
    })

    const codexModels: ModelOption[] = [
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        description: 'Fast coding model',
        thoughtLevels: ['low', 'medium', 'high'],
        defaultThoughtLevel: 'low'
      }
    ]
    const codexGroups = buildModelPickerGroups('gpt-6.2-sol::high', codexModels, 'codex', '')
    expect(codexGroups[0]).toMatchObject({
      brand: 'openai',
      primary: 'GPT-6.2-Sol',
      displayedTier: 'High',
      directSelectId: 'gpt-6.2-sol::high',
      selected: true
    })
    expect(codexGroups[0].variants.map((v) => ({ id: v.id, tier: v.tierLabel }))).toEqual([
      { id: 'gpt-6.2-sol', tier: 'Low' },
      { id: 'gpt-6.2-sol::medium', tier: 'Medium' },
      { id: 'gpt-6.2-sol::high', tier: 'High' }
    ])
    expect(resolveModelDisplay('gpt-6.2-sol::high', codexModels, 'codex')).toEqual({
      primary: 'GPT-6.2-Sol',
      secondary: 'High',
      isDefault: false,
      isCustom: false
    })
  })

  it('splits encoded Codex model::effort spec cleanly for adapters', () => {
    expect(parseModelEffortSpec('gpt-6.2-sol::high')).toEqual({
      baseModel: 'gpt-6.2-sol',
      effort: 'high'
    })
    expect(parseModelEffortSpec('gpt-6.2-sol')).toEqual({
      baseModel: 'gpt-6.2-sol',
      effort: null
    })
    expect(formatModelEffortSpec('gpt-6.2-sol', 'low', 'low')).toBe('gpt-6.2-sol')
    expect(formatModelEffortSpec('gpt-6.2-sol', 'high', 'low')).toBe('gpt-6.2-sol::high')
    expect(resolveAdapterModelAndEffort('gpt-6.2-sol::high', 'xhigh')).toEqual({
      model: 'gpt-6.2-sol',
      thoughtLevel: 'xhigh'
    })
  })

  it('marks default models and displays concrete default model name in picker helpers', () => {
    const agyList = parseAgyModelsOutput(
      [
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)'
      ].join('\n')
    )

    // Valid CLI setting overrides first-item fallback
    const configured = markAgyDefaultModel(agyList, 'Gemini 4 Hydrogen (High)')
    expect(configured.find((m) => m.isDefault)?.id).toBe('gemini-4-hydrogen-high')

    // Stale/unknown setting cleanly falls back to first item
    const fallback = markAgyDefaultModel(agyList, 'Gemini 3.8 Flash (High)')
    expect(fallback.find((m) => m.isDefault)?.id).toBe('gemini-4-neon-high')

    // Codex model/list preserves isDefault
    const codexParsed = parseCodexModelListResult({
      data: [
        { id: 'm1', model: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini', isDefault: false },
        { id: 'm2', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }
      ]
    })
    expect(codexParsed.find((m) => m.isDefault)?.id).toBe('gpt-5.4')

    // Picker helpers show resolved default model label
    expect(resolveModelDisplay(null, fallback, 'agy')).toEqual({
      primary: '默认模型',
      secondary: 'Gemini 4 Neon (High)',
      isDefault: true,
      isCustom: false,
      defaultModelLabel: 'Gemini 4 Neon (High)'
    })
    const groups = buildModelPickerGroups(null, fallback, 'agy', '')
    const defaultGroup = groups.find((g) => g.kind === 'default')
    expect(defaultGroup).toMatchObject({
      primary: '默认模型',
      displayedTier: 'Gemini 4 Neon (High)',
      description: '当前默认：Gemini 4 Neon (High)（跟随 AGY CLI）'
    })
    const entries = buildModelPickerEntries(null, fallback, 'agy', 'neon')
    expect(entries.some((e) => e.kind === 'default' && e.secondary === 'Gemini 4 Neon (High)')).toBe(true)
  })

  it('AgyAcpAdapter reports server-confirmed default model via session.meta and turn.completed', async () => {
    class AgyDefaultModelPeer extends EventEmitter implements JsonRpcStdioChildProcess {
      readonly pid = 42425
      exitCode: number | null = null
      readonly stdin = new PassThrough()
      readonly stdout = new PassThrough()
      readonly stderr = new PassThrough()

      constructor() {
        super()
        this.stdin.on('data', (chunk: Buffer) => {
          for (const line of chunk.toString().split('\n')) {
            if (!line.trim()) continue
            const msg = JSON.parse(line) as JsonRpcMessage
            if (msg.id === undefined || !msg.method) continue
            if (msg.method === 'initialize') {
              this.stdout.write(JSON.stringify({ id: msg.id, result: { protocolVersion: 1 } }) + '\n')
            } else if (msg.method === 'session/new') {
              this.stdout.write(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    sessionId: 'agy-ext-1',
                    models: {
                      currentModelId: 'gemini-4-neon-high',
                      availableModels: [
                        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }
                      ]
                    }
                  }
                }) + '\n'
              )
            } else if (msg.method === 'session/set_mode') {
              this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
            } else if (msg.method === 'session/prompt') {
              this.stdout.write(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    stopReason: 'end_turn',
                    usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 }
                  }
                }) + '\n'
              )
            }
          }
        })
      }

      kill = vi.fn(() => {
        this.exitCode = 0
        this.emit('exit', 0, null)
        return true
      })
    }

    const peer = new AgyDefaultModelPeer()
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })
    onTestFinished(() => adapter.disposeAll())

    const events: UnifiedEvent[] = []
    await adapter.sendPrompt(
      {
        sessionId: 'agy-s1',
        cwd: os.tmpdir(),
        text: 'hello',
        mode: 'approve-edits',
        model: null
      },
      { onEvent: (_sid, event) => events.push(event) }
    )

    const meta = events.find((e) => e.type === 'session.meta')
    expect(meta).toMatchObject({
      type: 'session.meta',
      activeModel: 'gemini-4-neon-high'
    })
    if (meta && meta.type === 'session.meta') {
      expect(meta.models?.find((m) => m.id === 'gemini-4-neon-high')?.isDefault).toBe(true)
      expect(meta.models?.find((m) => m.id === 'gemini-4-carbon-medium')?.isDefault).toBeUndefined()
    }
    const completed = events.find((e) => e.type === 'turn.completed')
    expect(completed).toMatchObject({
      type: 'turn.completed',
      model: 'gemini-4-neon-high'
    })
  })

  it('CodexAppServerAdapter reports resolved thread default model via session.meta and turn.completed', async () => {
    class CodexDefaultModelPeer extends EventEmitter implements JsonRpcStdioChildProcess {
      readonly pid = 42426
      exitCode: number | null = null
      readonly stdin = new PassThrough()
      readonly stdout = new PassThrough()
      readonly stderr = new PassThrough()

      constructor() {
        super()
        this.stdin.on('data', (chunk: Buffer) => {
          for (const line of chunk.toString().split('\n')) {
            if (!line.trim()) continue
            const msg = JSON.parse(line) as JsonRpcMessage
            if (msg.id === undefined || !msg.method) continue
            if (msg.method === 'initialize') {
              this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
            } else if (msg.method === 'thread/start') {
              this.stdout.write(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    thread: { id: 'thread-default-1' },
                    model: 'gpt-5.4'
                  }
                }) + '\n'
              )
            } else if (msg.method === 'model/list') {
              this.stdout.write(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    data: [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }]
                  }
                }) + '\n'
              )
            } else if (msg.method === 'turn/start') {
              this.stdout.write(
                JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-1' } } }) + '\n'
              )
              setTimeout(() => {
                this.stdout.write(
                  JSON.stringify({
                    method: 'turn/completed',
                    params: { turn: { id: 'turn-1', status: 'completed' } }
                  }) + '\n'
                )
              }, 10)
            }
          }
        })
      }

      kill = vi.fn(() => {
        this.exitCode = 0
        this.emit('exit', 0, null)
        return true
      })
    }

    const peer = new CodexDefaultModelPeer()
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })
    onTestFinished(() => adapter.disposeAll())

    const events: UnifiedEvent[] = []
    await adapter.sendPrompt(
      {
        sessionId: 'codex-s1',
        cwd: os.tmpdir(),
        text: 'hello',
        mode: 'approve-edits',
        model: null
      },
      { onEvent: (_sid, event) => events.push(event) }
    )

    expect(events.some((e) => e.type === 'session.meta' && e.activeModel === 'gpt-5.4')).toBe(true)
    expect(events.find((e) => e.type === 'turn.completed')).toMatchObject({
      type: 'turn.completed',
      model: 'gpt-5.4'
    })
  })

  it('records resolved backend model in usage_records instead of default and preserves effort / mid-turn snapshot', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-usage-model-'))
    const repoDir = path.join(tempDir, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })

    let modeBehavior: 'default-model' | 'effort-spec' | 'mid-turn-switch' | 'backend-fallback' =
      'default-model'
    let onMidTurnHook: (() => void) | null = null

    const stubAgyAdapter = {
      engine: 'agy' as const,
      supportsSteer: false,
      ensureSession: vi.fn(async () => 'ext-1'),
      sendPrompt: vi.fn(async (params, callbacks) => {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          models: [
            { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', isDefault: true },
            { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' }
          ],
          activeModel: 'gemini-4-neon-high'
        })
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-1' })
        if (onMidTurnHook) onMidTurnHook()
        const usage = {
          engine: 'agy' as const,
          inputTokens: 100,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150
        }
        if (modeBehavior === 'default-model') {
          callbacks.onEvent(params.sessionId, {
            type: 'turn.completed',
            turnId: 't-1',
            usage,
            model: 'gemini-4-neon-high',
            stopReason: 'end_turn'
          })
        } else if (modeBehavior === 'effort-spec') {
          callbacks.onEvent(params.sessionId, {
            type: 'turn.completed',
            turnId: 't-1',
            usage,
            model: 'gpt-5.4',
            stopReason: 'end_turn'
          })
        } else if (modeBehavior === 'mid-turn-switch') {
          callbacks.onEvent(params.sessionId, {
            type: 'turn.completed',
            turnId: 't-1',
            usage,
            model: 'gemini-4-neon-high',
            stopReason: 'end_turn'
          })
        } else {
          callbacks.onEvent(params.sessionId, {
            type: 'turn.completed',
            turnId: 't-1',
            usage,
            model: 'gemini-4-carbon-medium',
            stopReason: 'end_turn'
          })
        }
      }),
      setMode: vi.fn(async () => {}),
      respondApproval: vi.fn(async () => {}),
      abortTurn: vi.fn(async () => {}),
      compactSession: vi.fn(async () => ({ method: 'none' })),
      closeSession: vi.fn(async () => {}),
      disposeAll: vi.fn(async () => {})
    }

    const core = new PatchbayCore({
      dataRoot: path.join(tempDir, 'userdata'),
      inMemoryDb: true,
      adapters: { agy: stubAgyAdapter }
    })
    onTestFinished(async () => {
      await core.dispose()
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    const project = core.createProject({ rootPath: repoDir, defaultEngine: 'agy' })

    // 1. Default session (model: null) records actual backend model instead of 'default'
    const s1 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits', model: null })
    modeBehavior = 'default-model'
    await core.sendPrompt({ sessionId: s1.id, text: 'turn 1' })

    const report1 = core.getUsageReport({ sessionId: s1.id })
    expect(report1.byEngineModel).toHaveLength(1)
    expect(report1.byEngineModel[0]).toMatchObject({
      engine: 'agy',
      model: 'gemini-4-neon-high',
      totalTokens: 150
    })

    // 2. Explicit model::effort spec keeps effort suffix when backend reports matching baseModel
    const s2 = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'approve-edits',
      model: 'gpt-5.4::high'
    })
    modeBehavior = 'effort-spec'
    await core.sendPrompt({ sessionId: s2.id, text: 'turn 2' })
    const report2 = core.getUsageReport({ sessionId: s2.id })
    expect(report2.byEngineModel[0]?.model).toBe('gpt-5.4::high')

    // 3. Mid-turn session.model switch does not corrupt the in-flight turn's usage record
    const s3 = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'approve-edits',
      model: 'gemini-4-neon-high'
    })
    modeBehavior = 'mid-turn-switch'
    onMidTurnHook = () => {
      core.updateSession(s3.id, { model: 'claude-opus-5-5-high' })
    }
    await core.sendPrompt({ sessionId: s3.id, text: 'turn 3' })
    onMidTurnHook = null
    const report3 = core.getUsageReport({ sessionId: s3.id })
    expect(report3.byEngineModel[0]?.model).toBe('gemini-4-neon-high')

    // 4. Backend fallback to a different actual model overrides requested model in ledger
    const s4 = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'approve-edits',
      model: 'claude-opus-5-5-high'
    })
    modeBehavior = 'backend-fallback'
    await core.sendPrompt({ sessionId: s4.id, text: 'turn 4' })
    const report4 = core.getUsageReport({ sessionId: s4.id })
    expect(report4.byEngineModel[0]?.model).toBe('gemini-4-carbon-medium')

    // 5. Merging newer models with explicit isDefault clears stale isDefault flag
    ;(
      core as unknown as {
        handleAdapterEvent: (p: typeof project, sid: string, ev: UnifiedEvent) => void
      }
    ).handleAdapterEvent(project, s1.id, {
      type: 'session.meta',
      models: [
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)', isDefault: true }
      ]
    })
    const mergedModels = core.getSessionRuntime(s1.id).models
    expect(mergedModels.filter((m) => m.isDefault).map((m) => m.id)).toEqual([
      'gemini-4-carbon-medium'
    ])
  })

  it('exposes compact permission labels for narrow composer toolbar layouts', () => {
    expect(COMPOSER_MODES.map((m) => [m.id, m.label, m.compactLabel])).toEqual([
      ['read-only', '只读', '只读'],
      ['approve-edits', '审批', '审批'],
      ['auto', '自动', '自动'],
      ['turbo', '完全权限', '全权']
    ])
  })

  it('clears stale session-scoped engine caches on empty-session engine switch', () => {
    const emptyRuntime = {
      sessionId: 's-switch',
      status: 'idle' as const,
      pendingApprovals: [],
      models: [],
      latestSeq: 0
    }
    const store = createChatStore({
      transport: {
        getSessionMessages: vi.fn(async () => []),
        getSessionRuntime: vi.fn(async () => emptyRuntime),
        getSessionUsageSummary: vi.fn(async () => ({
          sessionId: 's-switch',
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          turnCount: 0,
          latestContextUsed: null,
          latestContextWindow: null
        })),
        sendPrompt: vi.fn(async () => undefined),
        setSessionMode: vi.fn(async () => ({
          id: 's-switch',
          projectId: 'p1',
          groupId: null,
          title: 'test',
          engine: 'codex' as const,
          model: null,
          mode: 'approve-edits' as const,
          status: 'idle' as const,
          externalSessionId: null,
          pinned: false,
          neverExpire: false,
          unread: false,
          tags: [],
          sortOrder: 0,
          parentSessionId: null,
          handoffPath: null,
          archivedAt: null,
          createdAt: 0,
          lastActiveAt: 0
        })),
        respondApproval: vi.fn(async () => undefined),
        abortTurn: vi.fn(async () => undefined),
        resumeSession: vi.fn(async () => emptyRuntime),
        triggerCompact: vi.fn(async () => undefined)
      },
      refreshWorkspace: vi.fn(async () => undefined)
    })

    store.setState({
      modelsBySession: {
        's-switch': [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', isDefault: true }],
        's-other': [{ id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true }]
      },
      rateLimitBySession: {
        's-switch': { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 0 } }
      },
      supportsSteerBySession: { 's-switch': true },
      serviceTierBySession: { 's-switch': 'fast' },
      reasoningSummaryBySession: { 's-switch': 'detailed' }
    })

    store.getState().clearSessionEngineCache('s-switch')
    const after = store.getState()
    expect(after.modelsBySession['s-switch']).toBeUndefined()
    expect(after.rateLimitBySession['s-switch']).toBeUndefined()
    expect(after.supportsSteerBySession['s-switch']).toBeUndefined()
    expect(after.serviceTierBySession['s-switch']).toBeUndefined()
    expect(after.reasoningSummaryBySession['s-switch']).toBeUndefined()
    expect(after.modelsBySession['s-other']).toHaveLength(1)
  })
})

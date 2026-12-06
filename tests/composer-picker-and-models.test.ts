import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { PassThrough } from 'node:stream'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ModelOption, UnifiedEvent } from '@shared/events'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildModelPickerEntries,
  COMPOSER_MODES,
  getComposerModeMeta,
  resolveModelDisplay,
  splitModelLabel
} from '../src/renderer/utils/composerPickerHelpers'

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

  it('exposes metadata for all 3 unified permission modes', () => {
    expect(COMPOSER_MODES.map((m) => m.id)).toEqual(['read-only', 'approve-edits', 'auto'])
    expect(getComposerModeMeta('read-only').tone).toBe('readonly')
    expect(getComposerModeMeta('approve-edits').tone).toBe('approve')
    expect(getComposerModeMeta('auto').tone).toBe('auto')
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
})

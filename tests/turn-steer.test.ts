import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import type { EventEnvelope } from '@shared/events'
import type { StagedAttachment } from '@shared/types'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import {
  buildCodexUserInputs,
  classifyCodexSteerError,
  CodexAppServerAdapter
} from '@core/adapters/codex/CodexAppServerAdapter'
import type {
  JsonRpcMessage,
  JsonRpcStdioChildProcess,
  JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { formatWatchdogActivityLabel } from '@core/services/TurnWatchdog'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import { readRendererStyles } from './helpers/readRendererStyles'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class InteractiveCodexPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 62001
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  activeTurnId: string | null = null
  steerErrorMessage: string | null = null

  constructor(private readonly threadId = 'thread-steer-1') {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined || !msg.method) continue
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })

        if (msg.method === 'initialize') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        } else if (msg.method === 'thread/start') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { thread: { id: this.threadId } } }) + '\n'
          )
        } else if (msg.method === 'model/list') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: { data: [] } }) + '\n')
        } else if (msg.method === 'turn/start') {
          this.activeTurnId = 'turn-active-1'
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { turn: { id: this.activeTurnId } } }) + '\n'
          )
          this.stdout.write(
            JSON.stringify({
              method: 'turn/started',
              params: { turn: { id: this.activeTurnId } }
            }) + '\n'
          )
        } else if (msg.method === 'turn/steer') {
          if (this.steerErrorMessage) {
            this.stdout.write(
              JSON.stringify({
                id: msg.id,
                error: { code: -32000, message: this.steerErrorMessage }
              }) + '\n'
            )
          } else if (!this.activeTurnId || params.expectedTurnId !== this.activeTurnId) {
            this.stdout.write(
              JSON.stringify({
                id: msg.id,
                error: { code: -32000, message: 'expectedTurnId does not match active turn' }
              }) + '\n'
            )
          } else {
            this.stdout.write(
              JSON.stringify({ id: msg.id, result: { turnId: this.activeTurnId } }) + '\n'
            )
          }
        } else if (msg.method === 'turn/interrupt') {
          this.finishActiveTurn('interrupted')
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  emitDelta(text: string): void {
    this.stdout.write(
      JSON.stringify({
        method: 'item/agentMessage/delta',
        params: { delta: text }
      }) + '\n'
    )
  }

  finishActiveTurn(status = 'completed'): void {
    const turnId = this.activeTurnId ?? 'turn-active-1'
    this.activeTurnId = null
    this.stdout.write(
      JSON.stringify({
        method: 'turn/completed',
        params: { turn: { id: turnId, status } }
      }) + '\n'
    )
  }

  kill(): boolean {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('Mid-turn steering (Codex native turn/steer + capability-aware PatchbayCore & UI)', () => {
  it('builds Codex UserInput payloads and classifies steer errors deterministically', () => {
    const imgAtt: StagedAttachment = {
      id: 'att-img',
      fileName: 'diagram.png',
      mimeType: 'image/png',
      absPath: 'C:\\tmp\\diagram.png',
      size: 1024
    }
    const txtAtt: StagedAttachment = {
      id: 'att-txt',
      fileName: 'spec.md',
      mimeType: 'text/markdown',
      absPath: 'C:\\tmp\\spec.md',
      size: 512
    }

    expect(buildCodexUserInputs('不要改动公开 API', [imgAtt, txtAtt])).toEqual([
      { type: 'text', text: '不要改动公开 API', text_elements: [] },
      { type: 'localImage', path: 'C:\\tmp\\diagram.png' },
      { type: 'text', text: '[Attached file: spec.md at C:\\tmp\\spec.md]', text_elements: [] }
    ])
    expect(buildCodexUserInputs('', [imgAtt])).toEqual([
      { type: 'localImage', path: 'C:\\tmp\\diagram.png' }
    ])

    expect(classifyCodexSteerError(new Error('activeTurnNotSteerable: compact'))).toBe('not-steerable')
    expect(classifyCodexSteerError(new Error('Cannot steer review turn'))).toBe('not-steerable')
    expect(classifyCodexSteerError(new Error('expectedTurnId does not match active turn'))).toBe(
      'no-active-turn'
    )
    expect(classifyCodexSteerError(new Error('no active turn for thread'))).toBe('no-active-turn')
    expect(classifyCodexSteerError(new Error('internal server error'))).toBe('error')

    expect(
      formatWatchdogActivityLabel({
        type: 'turn.steered',
        messageId: 'm1',
        text: '补充约束',
        createdAt: Date.now()
      })
    ).toBe('已注入运行中补充指令')
  })

  it('sends JSON-RPC turn/steer with expectedTurnId in CodexAppServerAdapter and handles rejections', async () => {
    const peer = new InteractiveCodexPeer('thread-codex-steer')
    const clientOptions: JsonRpcStdioClientOptions = {
      spawnFn: () => peer
    }
    const adapter = new CodexAppServerAdapter({ clientOptions })
    expect(adapter.supportsSteer).toBe(true)

    const agyAdapter = new AgyAcpAdapter()
    expect(agyAdapter.supportsSteer).toBe(false)

    // No active turn before sendPrompt
    const idleResult = await adapter.steerTurn({ sessionId: 's1', text: '测试' })
    expect(idleResult).toMatchObject({ accepted: false, reason: 'no-active-turn' })

    const events: EventEnvelope['event'][] = []
    const turnDone = adapter.sendPrompt(
      {
        sessionId: 's1',
        cwd: process.cwd(),
        text: '先重构 parser',
        mode: 'approve-edits'
      },
      {
        onEvent: (_sid, ev) => events.push(ev)
      }
    )

    await waitFor(() => peer.activeTurnId === 'turn-active-1')

    // Native steer succeeds with matching threadId + expectedTurnId
    const steered = await adapter.steerTurn({
      sessionId: 's1',
      text: '保留旧导出并补单测'
    })
    expect(steered).toEqual({ accepted: true, turnId: 'turn-active-1' })

    const steerReq = peer.requests.find((r) => r.method === 'turn/steer')
    expect(steerReq?.params).toEqual({
      threadId: 'thread-codex-steer',
      expectedTurnId: 'turn-active-1',
      input: [{ type: 'text', text: '保留旧导出并补单测', text_elements: [] }]
    })

    // Non-steerable error classification
    peer.steerErrorMessage = 'activeTurnNotSteerable: compact'
    const nonSteerable = await adapter.steerTurn({ sessionId: 's1', text: '再补一句' })
    expect(nonSteerable.accepted).toBe(false)
    expect(nonSteerable.reason).toBe('not-steerable')

    peer.steerErrorMessage = null
    peer.emitDelta('已按补充要求保留旧导出。')
    peer.finishActiveTurn('completed')
    await turnDone

    // After completion, steer returns no-active-turn
    const afterDone = await adapter.steerTurn({ sessionId: 's1', text: '晚了一步' })
    expect(afterDone).toMatchObject({ accepted: false, reason: 'no-active-turn' })
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true)

    await adapter.disposeAll()
  })

  it('persists steered user message, broadcasts turn.steered, and gates engine capabilities in PatchbayCore', async () => {
    const appDataDir = makeTempDir('patchbay-steer-app-')
    const projectDir = makeTempDir('patchbay-steer-proj-')
    const peer = new InteractiveCodexPeer('thread-core-steer')
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: { spawnFn: () => peer }
    })
    const agyAdapter = new AgyAcpAdapter()
    const core = new PatchbayCore({
      dataRoot: appDataDir,
      inMemoryDb: true,
      adapters: { agy: agyAdapter, codex: codexAdapter }
    })
    cores.push(core)

    const project = core.createProject({ name: 'steer-proj', rootPath: projectDir })
    const codexSession = core.createSession({
      projectId: project.id,
      engine: 'codex',
      mode: 'approve-edits'
    })
    const agySession = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'approve-edits'
    })

    expect(core.getSessionRuntime(codexSession.id).supportsSteer).toBe(true)
    expect(core.getSessionRuntime(agySession.id).supportsSteer).toBe(false)

    // Agy session cleanly reports unsupported
    const agyRes = await core.steerSession({ sessionId: agySession.id, text: '补充一下' })
    expect(agyRes).toMatchObject({ accepted: false, reason: 'unsupported' })

    // Idle Codex session reports no-active-turn
    const idleCodexRes = await core.steerSession({ sessionId: codexSession.id, text: '补充一下' })
    expect(idleCodexRes).toMatchObject({ accepted: false, reason: 'no-active-turn' })

    const envelopes: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => envelopes.push(env))

    const runPromise = core.sendPrompt({
      sessionId: codexSession.id,
      text: '实现数据同步模块'
    })
    await waitFor(() => peer.activeTurnId === 'turn-active-1')

    // Reject path traversal attachments on steerSession
    await expect(
      core.steerSession({
        sessionId: codexSession.id,
        text: '带非法附件',
        attachments: [
          {
            id: 'bad',
            fileName: 'secret.txt',
            mimeType: 'text/plain',
            absPath: path.join(projectDir, 'outside.txt'),
            size: 10
          }
        ]
      })
    ).rejects.toThrow('附件不属于当前会话')

    const steerRes = await core.steerSession({
      sessionId: codexSession.id,
      text: '顺便把错误处理和类型导出补上'
    })
    expect(steerRes.accepted).toBe(true)
    expect(steerRes.turnId).toBe('turn-active-1')
    expect(steerRes.messageId).toBeTruthy()

    const steeredEvent = envelopes.find((e) => e.event.type === 'turn.steered')
    expect(steeredEvent?.event).toMatchObject({
      type: 'turn.steered',
      messageId: steerRes.messageId,
      text: '顺便把错误处理和类型导出补上',
      turnId: 'turn-active-1'
    })

    // Complete the active turn and confirm timeline order: initial user -> steered user -> assistant
    peer.emitDelta('已完成数据同步模块并补齐错误处理与类型导出。')
    peer.finishActiveTurn('completed')
    await runPromise
    unsub()

    const messages = core.getSessionMessages(codexSession.id)
    expect(messages.map((m) => ({ role: m.role, steered: Boolean(m.steered), content: m.content }))).toEqual([
      { role: 'user', steered: false, content: '实现数据同步模块' },
      { role: 'user', steered: true, content: '顺便把错误处理和类型导出补上' },
      { role: 'assistant', steered: false, content: '已完成数据同步模块并补齐错误处理与类型导出。' }
    ])
  })

  it('validates remote policy guard for steerSession and deduplicates turn.steered in chatStore', async () => {
    const appDataDir = makeTempDir('patchbay-steer-guard-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(appDataDir))
    const config = {
      enabled: true,
      host: '127.0.0.1' as const,
      port: 0,
      publicBaseUrl: '',
      maxActiveConnections: 4,
      allowRemoteDiscard: false,
      forceApprovalForRemote: true,
      allowRemoteTerminal: false,
      allowRemoteExternalIde: false
    }

    expect(
      guard.evaluateRpc('steerSession', [{ sessionId: 's1', text: '补充约束' }], config, 'mobile-pwa')
        .allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc('steerSession', [{ sessionId: '', text: '补充约束' }], config, 'mobile-pwa')
        .allowed
    ).toBe(false)
    expect(guard.evaluateRpc('steerSession', ['not-an-object'], config, 'mobile-pwa').allowed).toBe(false)

    const steerSession = vi.fn().mockResolvedValue({
      accepted: true,
      turnId: 't1',
      messageId: 'm-steer-1'
    })
    const chatStore = createChatStore({
      transport: {
        getSessionMessages: vi.fn().mockResolvedValue([]),
        getSessionRuntime: vi.fn().mockResolvedValue({
          sessionId: 's1',
          models: [],
          pendingApprovals: [],
          supportsSteer: true
        }),
        getSessionUsageSummary: vi.fn().mockResolvedValue({
          sessionId: 's1',
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedReadTokens: 0,
          totalCachedWriteTokens: 0,
          totalReasoningTokens: 0,
          totalTokens: 0,
          turnCount: 0
        }),
        sendPrompt: vi.fn().mockResolvedValue(undefined),
        steerSession,
        setSessionMode: vi.fn().mockResolvedValue({} as never),
        respondApproval: vi.fn().mockResolvedValue(undefined),
        abortTurn: vi.fn().mockResolvedValue(undefined),
        resumeSession: vi.fn().mockResolvedValue({
          sessionId: 's1',
          models: [],
          pendingApprovals: [],
          supportsSteer: true
        }),
        triggerCompact: vi.fn().mockResolvedValue(undefined)
      },
      refreshWorkspace: vi.fn().mockResolvedValue(undefined)
    })

    await chatStore.getState().loadSession('s1')
    expect(chatStore.getState().supportsSteerBySession['s1']).toBe(true)

    const res = await chatStore.getState().steerTurn({ sessionId: 's1', text: '顺手补单测' })
    expect(res).toMatchObject({ accepted: true, turnId: 't1' })

    chatStore.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1000,
      event: {
        type: 'turn.steered',
        messageId: 'm-steer-1',
        text: '顺手补单测',
        turnId: 't1',
        createdAt: 1000
      }
    })
    // Duplicate messageId on higher seq should not append twice
    chatStore.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 1001,
      event: {
        type: 'turn.steered',
        messageId: 'm-steer-1',
        text: '顺手补单测',
        turnId: 't1',
        createdAt: 1000
      }
    })

    const msgs = chatStore.getState().messagesBySession['s1'] ?? []
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      id: 'm-steer-1',
      role: 'user',
      content: '顺手补单测',
      steered: true
    })
  })

  it('wires mid-turn steer controls and timeline badge in renderer UI without breaking P7.2 queue guards', () => {
    const rendererRoot = path.resolve(__dirname, '../src/renderer')
    const composerSrc = readPromptComposerSource()
    const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
    const stylesSrc = readRendererStyles()

    expect(composerSrc).toContain('composer-running-mode-switch')
    expect(composerSrc).toContain('RUNNING_SEND_MODE_STORAGE')
    expect(composerSrc).toContain('composer-steer-btn')
    expect(composerSrc).toContain('composer-queue-steer-btn')
    expect(composerSrc).toContain('补充当前轮')
    expect(composerSrc).toContain('onSteerQueueItem')

    expect(chatPaneSrc).toContain('handleSteerCurrentTurn')
    expect(chatPaneSrc).toContain('handleSteerQueueItem')
    expect(chatPaneSrc).toContain('msg-steered-badge')
    expect(chatPaneSrc).toContain('运行中补充')

    expect(stylesSrc).toContain('.composer-running-mode-switch {')
    expect(stylesSrc).toContain('.composer-steer-btn {')
    expect(stylesSrc).toContain('.composer-queue-steer-btn {')
    expect(stylesSrc).toContain('.msg-steered-badge {')
  })
})

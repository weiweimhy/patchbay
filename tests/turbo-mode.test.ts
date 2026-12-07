import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedEvent } from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import {
  AgyAcpAdapter,
  buildAgyAcpArgs,
  buildAgyPromptBlocks,
  mapModeToAgyAcp
} from '@core/adapters/agy/AgyAcpAdapter'
import {
  CodexAppServerAdapter,
  mapModeToCodexPolicy
} from '@core/adapters/codex/CodexAppServerAdapter'
import {
  buildCodexExecArgs,
  mapModeToCodexExecSandbox
} from '@core/adapters/codex/CodexExecAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { SettingsStore } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { AgentAdapterCallbacks, AgentPromptParams, AgentStartSessionParams, IAgentAdapter } from '@core/adapters/types'
import { parseAndValidateWorkflowTemplate } from '@core/workflows/WorkflowTemplateLoader'
import { deriveRemoteCapabilities } from '../src/renderer/utils/remoteHostHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class FakeAgyPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 51001
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []

  constructor(
    private readonly sessionIdToReturn = 'agy-ext-1',
    private readonly supportsImagePrompt = false,
    private readonly delayInitMs = 0
  ) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        const params = (msg.params ?? {}) as Record<string, unknown>
        if (msg.id === undefined) {
          if (msg.method) this.notifications.push({ method: msg.method, params })
          continue
        }
        if (!msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          const reply = () =>
            this.stdout.write(
              JSON.stringify({
                id: msg.id,
                result: this.supportsImagePrompt
                  ? { agentCapabilities: { promptCapabilities: { image: true } } }
                  : {}
              }) + '\n'
            )
          if (this.delayInitMs > 0) setTimeout(reply, this.delayInitMs)
          else reply()
        } else if (msg.method === 'session/new') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { sessionId: this.sessionIdToReturn } }) + '\n'
          )
        } else if (msg.method === 'session/load') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { sessionId: params.sessionId } }) + '\n'
          )
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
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

class FakeCodexPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 52001
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  private pendingTurnId: string | null = null

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined) continue
        if (!msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'thread/start') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { thread: { id: 'codex-thread-1' } } }) + '\n'
          )
        } else if (msg.method === 'turn/start') {
          this.pendingTurnId = 'codex-turn-1'
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { turn: { id: this.pendingTurnId } } }) + '\n'
          )
        } else if (msg.method === 'turn/interrupt') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
          const turnId = this.pendingTurnId ?? 'codex-turn-1'
          this.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { turn: { id: turnId, status: 'interrupted' } }
            }) + '\n'
          )
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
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

describe('Turbo Permission Mode (Plan 1: native unsandboxed bypass)', () => {
  it('maps agy CLI args and ACP mode correctly for turbo vs non-turbo', () => {
    expect(buildAgyAcpArgs('turbo')).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    expect(buildAgyAcpArgs('auto')).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(buildAgyAcpArgs('approve-edits')).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(buildAgyAcpArgs('read-only')).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(mapModeToAgyAcp('turbo')).toBe('auto')
  })

  it('AgyAcpAdapter respawns with --dangerously-skip-permissions and reloads session when entering/leaving turbo', async () => {
    const spawns: Array<{ command: string; args: string[]; peer: FakeAgyPeer }> = []
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: (command, args) => {
          const peer = new FakeAgyPeer('agy-ext-preserved')
          spawns.push({ command, args: [...args], peer })
          return peer
        },
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks = { onEvent: (_sid: string, ev: UnifiedEvent) => events.push(ev) }

    await adapter.ensureSession(
      { sessionId: 'sess-1', cwd: process.cwd(), mode: 'auto', model: null },
      callbacks
    )
    expect(spawns).toHaveLength(1)
    expect(spawns[0].args).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(spawns[0].peer.requests.some((r) => r.method === 'session/new')).toBe(true)

    // Switch to turbo -> respawns with --dangerously-skip-permissions and preserves externalSessionId via session/load
    await adapter.setMode('sess-1', 'turbo')
    expect(spawns).toHaveLength(2)
    expect(spawns[0].peer.kill).toHaveBeenCalled()
    expect(spawns[1].args).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    const loadReq = spawns[1].peer.requests.find((r) => r.method === 'session/load')
    expect(loadReq?.params.sessionId).toBe('agy-ext-preserved')
    const setModeReq = spawns[1].peer.requests.find((r) => r.method === 'session/set_mode')
    expect(setModeReq?.params.modeId).toBe('auto')

    // Switch back to read-only -> respawns with --sandbox and sets modeId=plan
    await adapter.setMode('sess-1', 'read-only')
    expect(spawns).toHaveLength(3)
    expect(spawns[2].args).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(
      spawns[2].peer.requests.find((r) => r.method === 'session/load')?.params.sessionId
    ).toBe('agy-ext-preserved')
    expect(
      spawns[2].peer.requests.find((r) => r.method === 'session/set_mode')?.params.modeId
    ).toBe('plan')

    await adapter.disposeAll()
  })

  it('maps codex app-server and codex exec policies for turbo and interrupts active turn on downgrade from turbo', async () => {
    const policy = mapModeToCodexPolicy('turbo', '/workspace/demo')
    expect(policy.sandbox).toBe('danger-full-access')
    expect(policy.approvalPolicy).toBe('never')
    expect(policy.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })

    expect(mapModeToCodexExecSandbox('turbo')).toBe('danger-full-access')
    expect(buildCodexExecArgs({ mode: 'turbo' })).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'danger-full-access',
      '--skip-git-repo-check',
      '-'
    ])

    const peer = new FakeCodexPeer()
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
    const events: UnifiedEvent[] = []
    const callbacks = { onEvent: (_sid: string, ev: UnifiedEvent) => events.push(ev) }

    await adapter.ensureSession(
      { sessionId: 'codex-s1', cwd: process.cwd(), mode: 'turbo', model: null },
      callbacks
    )
    const promptPromise = adapter.sendPrompt(
      { sessionId: 'codex-s1', cwd: process.cwd(), text: 'hello', mode: 'turbo', model: null },
      callbacks
    )
    // Wait a tick for turn/start to register activeTurnId
    await new Promise((r) => setTimeout(r, 20))

    // Downgrading turbo -> auto must interrupt the active turn
    await adapter.setMode('codex-s1', 'auto')
    await promptPromise

    expect(peer.requests.some((r) => r.method === 'turn/interrupt')).toBe(true)
    expect(events.some((e) => e.type === 'warning' && e.message.includes('权限已降级为 auto'))).toBe(
      true
    )

    await adapter.disposeAll()
  })

  it('persists defaultMode=turbo in SettingsStore and degrades properly for remote capabilities', () => {
    const dir = makeTempDir('patchbay-turbo-settings-')
    const paths = createPatchbayPaths(dir)
    const store = new SettingsStore(paths)
    store.update({ defaultMode: 'turbo' })
    expect(store.get().defaultMode).toBe('turbo')

    const reloaded = new SettingsStore(paths)
    expect(reloaded.get().defaultMode).toBe('turbo')

    const localDefaults = resolveProjectSessionDefaults(null, reloaded.get(), {
      canUseAutoMode: true,
      canUseTurboMode: true
    })
    expect(localDefaults.mode).toBe('turbo')

    const remoteAutoAllowed = resolveProjectSessionDefaults(null, reloaded.get(), {
      canUseAutoMode: true,
      canUseTurboMode: false
    })
    expect(remoteAutoAllowed.mode).toBe('auto')

    const remoteForceApproval = resolveProjectSessionDefaults(null, reloaded.get(), {
      canUseAutoMode: false,
      canUseTurboMode: false
    })
    expect(remoteForceApproval.mode).toBe('approve-edits')

    const localCaps = deriveRemoteCapabilities('local-ipc', null)
    expect(localCaps.canUseTurboMode).toBe(true)

    const remoteCaps = deriveRemoteCapabilities('remote-ws', {
      allowRemoteDiscard: false,
      forceApprovalForRemote: false,
      allowRemoteExternalIde: false,
      allowRemoteTerminal: false,
      deviceKind: 'remote-desktop'
    })
    expect(remoteCaps.canUseAutoMode).toBe(true)
    expect(remoteCaps.canUseTurboMode).toBe(false)
    expect(remoteCaps.turboModeReason).toContain('完全权限')
  })

  it('RemotePolicyGuard blocks explicit turbo and degrades inherited host turbo sessions', () => {
    const dir = makeTempDir('patchbay-turbo-guard-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dir))
    const openConfig = {
      enabled: true,
      host: '127.0.0.1' as const,
      port: 39120,
      allowRemoteDiscard: false,
      forceApprovalForRemote: false,
      allowRemoteTerminal: false,
      allowRemoteExternalIde: false,
      publicBaseUrl: null,
      maxActiveConnections: 4
    }
    const strictConfig = { ...openConfig, forceApprovalForRemote: true }

    // Explicit turbo is always denied even when forceApprovalForRemote=false
    expect(
      guard.evaluateRpc('setSessionMode', ['s1', 'turbo'], openConfig, 'remote-desktop').allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'createSession',
        [{ projectId: 'p1', mode: 'turbo' }],
        openConfig,
        'remote-desktop'
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'sendPrompt',
        [{ sessionId: 's1', text: 'hi', mode: 'turbo' }],
        openConfig,
        'remote-desktop'
      ).allowed
    ).toBe(false)

    // Omitting mode on a host turbo session degrades to auto when openConfig, and approve-edits when strictConfig
    const openInherited = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'hi' }],
      openConfig,
      'remote-desktop',
      'turbo'
    )
    expect(openInherited.allowed).toBe(true)
    expect((openInherited.args[0] as Record<string, unknown>).mode).toBe('auto')

    const strictInherited = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'hi' }],
      strictConfig,
      'remote-desktop',
      'turbo'
    )
    expect(strictInherited.allowed).toBe(true)
    expect((strictInherited.args[0] as Record<string, unknown>).mode).toBe('approve-edits')
  })

  it('WorkflowTemplateLoader accepts turbo as a valid step mode', () => {
    const tpl = parseAndValidateWorkflowTemplate(
      JSON.stringify({
        id: 'turbo-test',
        name: 'Turbo Test',
        version: 1,
        steps: [
          {
            id: 's1',
            name: 'Run Turbo',
            engine: 'agy',
            mode: 'turbo',
            promptTemplate: 'Do {{task}}'
          }
        ]
      })
    )
    expect(tpl.steps[0].mode).toBe('turbo')
  })

  it('AgyAcpAdapter sends native ACP image blocks when promptCapabilities.image is true and falls back cleanly otherwise', async () => {
    const tmpDir = makeTempDir('patchbay-acp-img-')
    const imgPath = path.join(tmpDir, 'sample.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    fs.writeFileSync(imgPath, pngBytes)

    const imgAttachment = {
      id: 'att-1',
      fileName: 'sample.png',
      mimeType: 'image/png',
      size: pngBytes.length,
      absPath: imgPath
    }
    const textAttachment = {
      id: 'att-2',
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      size: 12,
      absPath: path.join(tmpDir, 'notes.txt')
    }

    // Native ACP image block when supported
    const nativeBlocks = buildAgyPromptBlocks('inspect this', [imgAttachment, textAttachment], true)
    expect(nativeBlocks).toEqual([
      { type: 'text', text: 'inspect this' },
      { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
      { type: 'text', text: `[Attached file: notes.txt at ${textAttachment.absPath}]` }
    ])

    // Fallback to text reference when unsupported or missing file
    const fallbackBlocks = buildAgyPromptBlocks('inspect this', [imgAttachment], false)
    expect(fallbackBlocks).toEqual([
      { type: 'text', text: 'inspect this' },
      { type: 'text', text: `[Attached file: sample.png at ${imgPath}]` }
    ])

    // End-to-end through AgyAcpAdapter.sendPrompt with negotiated capability
    const peer = new FakeAgyPeer('agy-ext-img', true)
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
    await adapter.sendPrompt(
      {
        sessionId: 'sess-img',
        cwd: process.cwd(),
        text: 'look at image',
        mode: 'auto',
        model: null,
        attachments: [imgAttachment]
      },
      { onEvent: () => {} }
    )
    const promptReq = peer.requests.find((r) => r.method === 'session/prompt')
    expect(promptReq?.params.prompt).toEqual([
      { type: 'text', text: 'look at image' },
      { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') }
    ])
    await adapter.disposeAll()
  })

  it('AgyAcpAdapter auto-approves session/request_permission in turbo mode without emitting approval.request', async () => {
    const peer = new FakeAgyPeer('agy-ext-turbo-perm')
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
    const events: UnifiedEvent[] = []
    await adapter.ensureSession(
      { sessionId: 'sess-turbo-perm', cwd: process.cwd(), mode: 'turbo', model: null },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    // Case 1: allow_once option provided
    peer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          toolCall: { title: 'File src/renderer/styles.css', kind: 'edit' },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )

    // Case 2: only allow_always provided -> turbo falls back to allow_always
    peer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'perm-2',
        method: 'session/request_permission',
        params: {
          toolCall: { title: 'File src/renderer/styles.css', kind: 'edit' },
          options: [
            { kind: 'allow_always', optionId: 'allow_always', name: 'Allow Always' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )

    await new Promise((r) => setTimeout(r, 30))

    expect(events.filter((e) => e.type === 'approval.request')).toHaveLength(0)
    expect(peer.responses).toEqual([
      { id: 'perm-1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
      { id: 'perm-2', result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } }
    ])
    await adapter.disposeAll()
  })

  it('AgyAcpAdapter converges to turbo process if setMode(turbo) arrives during ensureSession startup', async () => {
    const spawns: Array<{ args: string[]; peer: FakeAgyPeer }> = []
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: (_cmd, args) => {
          const peer = new FakeAgyPeer('agy-ext-race', false, spawns.length === 0 ? 40 : 0)
          spawns.push({ args: [...args], peer })
          return peer
        },
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    const ensurePromise = adapter.ensureSession(
      { sessionId: 'sess-race', cwd: process.cwd(), mode: 'approve-edits', model: null },
      { onEvent: () => {} }
    )
    // Wait briefly so startingClients is registered, then switch to turbo mid-handshake
    await new Promise((r) => setTimeout(r, 10))
    await adapter.setMode('sess-race', 'turbo')
    await ensurePromise

    expect(spawns).toHaveLength(2)
    expect(spawns[0].args).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(spawns[1].args).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    await adapter.disposeAll()
  })

  it('CodexAppServerAdapter auto-accepts server approval requests in turbo mode without emitting approval.request', async () => {
    const peer = new FakeCodexPeer()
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
    const events: UnifiedEvent[] = []
    await adapter.ensureSession(
      { sessionId: 'codex-turbo-perm', cwd: process.cwd(), mode: 'turbo', model: null },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    peer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'c-perm-1',
        method: 'item/fileChange/requestApproval',
        params: { reason: 'Edit styles.css' }
      }) + '\n'
    )
    peer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'c-perm-2',
        method: 'execCommandApproval',
        params: { command: 'npm test' }
      }) + '\n'
    )

    await new Promise((r) => setTimeout(r, 30))

    expect(events.filter((e) => e.type === 'approval.request')).toHaveLength(0)
    expect(peer.responses).toEqual([
      { id: 'c-perm-1', result: { decision: 'accept' } },
      { id: 'c-perm-2', result: { decision: 'approved' } }
    ])
    await adapter.disposeAll()
  })

  it('PatchbayCore auto-allows turbo approval.request events and clears pending approvals on switch to turbo', async () => {
    const dataDir = makeTempDir('patchbay-turbo-core-data-')
    const repoDir = makeTempDir('patchbay-turbo-core-repo-')
    const approvalDecisions: Array<{ sessionId: string; requestId: string; decision: 'allow' | 'deny' }> = []
    const callbacksBySession = new Map<string, AgentAdapterCallbacks>()

    const fakeAdapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession(params: AgentStartSessionParams, cb: AgentAdapterCallbacks) {
        callbacksBySession.set(params.sessionId, cb)
        return params.externalSessionId ?? 'ext-core-1'
      },
      async sendPrompt(params: AgentPromptParams, cb: AgentAdapterCallbacks) {
        callbacksBySession.set(params.sessionId, cb)
      },
      async setMode() {},
      async respondApproval(sessionId, requestId, decision) {
        approvalDecisions.push({ sessionId, requestId, decision })
      },
      async abortTurn() {},
      async compactSession() {
        return { method: 'noop' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: dataDir,
      adapters: { agy: fakeAdapter, codex: { ...fakeAdapter, engine: 'codex' } }
    })

    try {
      const project = core.createProject({ name: 'demo', rootPath: repoDir })
      const turboSession = core.createSession({ projectId: project.id, engine: 'agy', mode: 'turbo' })
      const receivedEvents: UnifiedEvent[] = []
      core.subscribeSessionEvents((env) => {
        if (env.sessionId === turboSession.id) receivedEvents.push(env.event)
      })

      await core.sendPrompt({ sessionId: turboSession.id, text: 'edit css', mode: 'turbo' })
      const turboCb = callbacksBySession.get(turboSession.id)
      expect(turboCb).toBeDefined()
      turboCb!.onEvent(turboSession.id, {
        type: 'approval.request',
        requestId: 'req-turbo-1',
        kind: 'file',
        summary: 'File src/renderer/styles.css',
        rawPayload: { kind: 'file', summary: 'File src/renderer/styles.css' }
      })
      await new Promise((r) => setTimeout(r, 20))

      expect(receivedEvents.some((e) => e.type === 'approval.request')).toBe(false)
      expect(receivedEvents.some((e) => e.type === 'approval.resolved' && e.requestId === 'req-turbo-1' && e.decision === 'allow')).toBe(true)
      expect(core.getSessionRuntime(turboSession.id).pendingApprovals).toHaveLength(0)
      expect(approvalDecisions).toContainEqual({
        sessionId: turboSession.id,
        requestId: 'req-turbo-1',
        decision: 'allow'
      })

      // Pending approval under approve-edits is auto-resolved when user switches to turbo
      const editSession = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
      await core.sendPrompt({ sessionId: editSession.id, text: 'edit css', mode: 'approve-edits' })
      const editCb = callbacksBySession.get(editSession.id)
      editCb!.onEvent(editSession.id, {
        type: 'approval.request',
        requestId: 'req-edit-1',
        kind: 'file',
        summary: 'File src/renderer/styles.css',
        rawPayload: { kind: 'file', summary: 'File src/renderer/styles.css' }
      })
      expect(core.getSessionRuntime(editSession.id).pendingApprovals).toHaveLength(1)

      const updated = await core.setSessionMode(editSession.id, 'turbo')
      expect(updated.mode).toBe('turbo')
      expect(core.getSessionRuntime(editSession.id).pendingApprovals).toHaveLength(0)
      expect(approvalDecisions).toContainEqual({
        sessionId: editSession.id,
        requestId: 'req-edit-1',
        decision: 'allow'
      })
    } finally {
      await core.dispose()
    }
  })
})

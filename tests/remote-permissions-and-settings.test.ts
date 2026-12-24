import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IAgentAdapter, AgentAdapterCallbacks, AgentPromptParams } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { computeSha256Hex } from '@core/files/QuickEditCodec'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { clampRemoteTurnMode, isTurnApprovalForced } from '@core/services/TurnExecutionService'
import type { EngineId, UnifiedMode } from '@shared/events'
import type { GatewayServerFrame, RemoteEffectivePolicy } from '@shared/gateway'
import type { FileContentResult, WriteProjectFileInput } from '@shared/types'
import { deriveRemoteCapabilities, summarizePolicyBadges } from '@renderer/utils/remoteHostHelpers'
import {
  buildGatewayDraftFromConfig,
  countGatewayDraftChanges,
  isGatewayDraftDirty
} from '@renderer/utils/settingsHelpers'
import { getWorktreeActionDisabledReason } from '@renderer/utils/worktreeHelpers'

// Load browser-side helpers at runtime without pulling DOM sources into tsconfig.test.json.
const { getAllowedMobileModes } = await vi.importActual<{
  getAllowedMobileModes(policy: RemoteEffectivePolicy | null | undefined): UnifiedMode[]
}>('@renderer/mobile/weakNetworkHelpers')
const { resolveQuickEditCapability } = await vi.importActual<{
  resolveQuickEditCapability(input: {
    isDetachedWindow?: boolean
    isRemote?: boolean
    canQuickEditRemote?: boolean
    isExternal?: boolean
    file: Pick<FileContentResult, 'editability' | 'sha256' | 'isBinary' | 'truncated' | 'isExternal'>
  }): { visible: boolean; allowed: boolean; disabledReason: string | null }
}>('@renderer/components/workbench/useQuickEditController')

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cores.length > 0) {
    const c = cores.pop()!
    await c.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function httpPostJson(
  port: number,
  urlPath: string,
  body: unknown
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c as Buffer))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, data: text ? JSON.parse(text) : {} })
        })
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

async function openPairedWs(
  core: PatchbayCore,
  port: number,
  deviceKind: 'mobile-pwa' | 'mobile-android' | 'remote-desktop',
  opts?: { supportsPolicyUpdates?: boolean }
) {
  const ticket = core.createPairingCode({
    allowedKind: deviceKind === 'remote-desktop' ? 'remote-desktop' : 'mobile'
  })
  const exchanged = await httpPostJson(port, '/api/pair/exchange', {
    code: ticket.code,
    deviceName: `Test-${deviceKind}`,
    deviceKind
  })
  expect(exchanged.status).toBe(200)
  const token = String(exchanged.data.token)
  const deviceId = String(exchanged.data.deviceId)

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const queue: GatewayServerFrame[] = []
  const waiters: Array<(frame: GatewayServerFrame) => void> = []

  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as GatewayServerFrame
    const waiter = waiters.shift()
    if (waiter) waiter(frame)
    else queue.push(frame)
  })

  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })

  const nextFrame = (timeoutMs = 3000): Promise<GatewayServerFrame> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS frame timeout')), timeoutMs)
      waiters.push((frame) => {
        clearTimeout(timer)
        resolve(frame)
      })
    })
  }

  ws.send(
    JSON.stringify({
      type: 'auth.hello',
      token,
      clientKind: deviceKind,
      ...(opts?.supportsPolicyUpdates ? { supportsPolicyUpdates: true } : {})
    })
  )
  const authOk = await nextFrame()
  expect(authOk.type).toBe('auth.ok')

  let rpcSeq = 0
  const rpc = async (method: string, args: unknown[] = []) => {
    const id = `rpc-${++rpcSeq}`
    ws.send(JSON.stringify({ type: 'rpc.req', id, method, args }))
    while (true) {
      const frame = await nextFrame()
      if (frame.type === 'rpc.res' && frame.id === id) {
        return frame
      }
    }
  }

  const close = () =>
    new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve()
      ws.once('close', () => resolve())
      ws.close()
    })

  return {
    ws,
    deviceId,
    policy: (authOk as Extract<GatewayServerFrame, { type: 'auth.ok' }>).policy,
    rpc,
    nextFrame,
    close
  }
}

function createFakeAdapter(
  engine: EngineId,
  hooks?: {
    onSendPrompt?: (params: AgentPromptParams, callbacks: AgentAdapterCallbacks) => Promise<void>
    onRespondApproval?: (sessionId: string, requestId: string, decision: 'allow' | 'deny') => void
  }
): IAgentAdapter {
  return {
    engine,
    async sendPrompt(params, callbacks) {
      if (hooks?.onSendPrompt) {
        await hooks.onSendPrompt(params, callbacks)
        return
      }
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-1' })
      callbacks.onEvent(params.sessionId, { type: 'turn.completed', turnId: 't-1', stopReason: 'end_turn' })
    },
    async steerTurn() {
      return { accepted: true }
    },
    async abortTurn() {},
    async respondApproval(sessionId, requestId, decision) {
      hooks?.onRespondApproval?.(sessionId, requestId, decision)
    },
    async ensureSession() {
      return 'ext-fake-1'
    },
    async compactSession() {
      return { method: 'fake' }
    },
    async setMode() {},
    async closeSession() {},
    async disposeAll() {}
  }
}

describe('Phase A + C: Remote security baseline, turbo authorization, Quick Edit, Worktree, and live policy push', () => {
  it('enforces inheritedMode for resumeSession & triggerCompact over real WS and honors allowRemoteTurbo', async () => {
    const sandbox = makeTempDir('pb-phase-a-resume-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })

    const core = new PatchbayCore({
      dataRoot: path.join(sandbox, 'data'),
      adapters: { agy: createFakeAdapter('agy'), codex: createFakeAdapter('codex') }
    })
    cores.push(core)

    const project = core.createProject({ name: 'ResumeRepo', rootPath: repoDir })
    const turboSession = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'turbo',
      title: 'Turbo Session'
    })

    // Default: forceApprovalForRemote=false, allowRemoteTurbo=false -> resume/compact on turbo session MUST be denied
    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        forceApprovalForRemote: false,
        allowRemoteTurbo: false
      }
    })
    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWs(core, status.port!, 'mobile-pwa', {
      supportsPolicyUpdates: true
    })
    try {
      const deniedResume = await client.rpc('resumeSession', [turboSession.id])
      expect(deniedResume.ok).toBe(false)
      expect(!deniedResume.ok && deniedResume.code).toBe('REMOTE_POLICY_DENIED')

      const deniedCompact = await client.rpc('triggerCompact', [turboSession.id, 'manual'])
      expect(deniedCompact.ok).toBe(false)
      expect(!deniedCompact.ok && deniedCompact.code).toBe('REMOTE_POLICY_DENIED')

      // Enable allowRemoteTurbo -> client immediately receives policy.updated & resume/compact succeed
      core.updateSettings({
        remoteGateway: {
          ...core.getSettings().remoteGateway!,
          forceApprovalForRemote: false,
          allowRemoteTurbo: true
        }
      })
      const pushFrame = await client.nextFrame()
      expect(pushFrame.type).toBe('policy.updated')
      if (pushFrame.type === 'policy.updated') {
        expect(pushFrame.policy.allowRemoteTurbo).toBe(true)
      }

      const allowedCompact = await client.rpc('triggerCompact', [turboSession.id, 'manual'])
      expect(allowedCompact.ok).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('blocks sensitive credential files in remote listDirectory / readProjectFile / searchProjectFiles / resolveWorkspaceLink while preserving .env.example and local host reads', async () => {
    const sandbox = makeTempDir('pb-phase-a-files-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(repoDir, '.ssh'), { recursive: true })
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=top-secret\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, '.env.local'), 'LOCAL_SECRET=123\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'SECRET_KEY=placeholder\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, '.ssh', 'id_rsa'), 'PRIVATE KEY', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'server.pem'), 'CERT', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const ok = true\n', 'utf8')

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'SensRepo', rootPath: repoDir })

    // Local host read still works
    const localEnv = await core.readProjectFile(project.id, '.env')
    expect(localEnv.content).toContain('SECRET_KEY=top-secret')

    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWs(core, status.port!, 'mobile-pwa')
    try {
      const listRes = await client.rpc('listDirectory', [project.id, ''])
      expect(listRes.ok).toBe(true)
      const names = (listRes.ok ? (listRes.data as Array<{ name: string }>) : []).map((e) => e.name)
      expect(names).toContain('.env.example')
      expect(names).toContain('src')
      expect(names).not.toContain('.env')
      expect(names).not.toContain('.env.local')
      expect(names).not.toContain('.ssh')
      expect(names).not.toContain('server.pem')

      const envRead = await client.rpc('readProjectFile', [project.id, '.env'])
      expect(envRead.ok).toBe(false)

      const keyRead = await client.rpc('readProjectFile', [project.id, '.ssh/id_rsa'])
      expect(keyRead.ok).toBe(false)

      const exampleRead = await client.rpc('readProjectFile', [project.id, '.env.example'])
      expect(exampleRead.ok).toBe(true)
      expect((exampleRead.ok ? (exampleRead.data as { content: string }).content : '')).toContain('placeholder')

      const searchRes = await client.rpc('searchProjectFiles', [project.id, 'env', 20])
      expect(searchRes.ok).toBe(true)
      const searchPaths = (searchRes.ok ? (searchRes.data as Array<{ relPath: string }>) : []).map(
        (m) => m.relPath
      )
      expect(searchPaths).toContain('.env.example')
      expect(searchPaths).not.toContain('.env')
      expect(searchPaths).not.toContain('.env.local')

      const linkEnv = await client.rpc('resolveWorkspaceLink', [project.id, '.env'])
      expect(linkEnv.ok).toBe(true)
      expect((linkEnv.ok ? (linkEnv.data as { isWorkspaceFile: boolean }).isWorkspaceFile : true)).toBe(false)

      const linkApp = await client.rpc('resolveWorkspaceLink', [project.id, 'src/app.ts'])
      expect(linkApp.ok).toBe(true)
      expect((linkApp.ok ? (linkApp.data as { isWorkspaceFile: boolean }).isWorkspaceFile : false)).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('unlocks full remote turbo execution without approval locks when authorized, attributes auto-approval to remote device, and never auto-approves pre-existing host pending approvals on remote setSessionMode', async () => {
    const sandbox = makeTempDir('pb-phase-c-turbo-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })

    const observedParams: AgentPromptParams[] = []
    const respondedApprovals: Array<{ sessionId: string; requestId: string; decision: string }> = []
    let releaseHostTurn: (() => void) | undefined

    const fakeAgy = createFakeAdapter('agy', {
      async onSendPrompt(params, callbacks) {
        observedParams.push(params)
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-2' })
        if (params.text === 'host-pending-turn') {
          callbacks.onEvent(params.sessionId, {
            type: 'approval.request',
            requestId: 'req-host-1',
            kind: 'command',
            summary: 'run host cmd',
            rawPayload: {}
          })
          await new Promise<void>((resolve) => {
            releaseHostTurn = resolve
          })
        } else {
          callbacks.onEvent(params.sessionId, {
            type: 'approval.request',
            requestId: 'req-remote-turbo-1',
            kind: 'command',
            summary: 'run remote turbo cmd',
            rawPayload: {}
          })
        }
        callbacks.onEvent(params.sessionId, { type: 'turn.completed', turnId: 't-2', stopReason: 'end_turn' })
      },
      onRespondApproval(sessionId, requestId, decision) {
        respondedApprovals.push({ sessionId, requestId, decision })
      }
    })

    const core = new PatchbayCore({
      dataRoot: path.join(sandbox, 'data'),
      adapters: { agy: fakeAgy, codex: createFakeAdapter('codex') }
    })
    cores.push(core)

    // Verify forceApprovalForRemote always overrides allowRemoteTurbo in SettingsStore
    const clampedSettings = core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        forceApprovalForRemote: true,
        allowRemoteTurbo: true
      }
    })
    expect(clampedSettings.remoteGateway?.allowRemoteTurbo).toBe(false)

    // Now enable remote turbo cleanly
    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        forceApprovalForRemote: false,
        allowRemoteTurbo: true
      }
    })

    const project = core.createProject({ name: 'TurboProj', rootPath: repoDir })
    const remoteSess = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'turbo',
      title: 'Remote Turbo'
    })
    const hostSess = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'approve-edits',
      title: 'Host Pending'
    })

    const resolvedEvents: Array<{ resolvedBy?: string; deviceId?: string }> = []
    const unsub = core.subscribeSessionEvents((env) => {
      if (env.sessionId === remoteSess.id && env.event.type === 'approval.resolved') {
        resolvedEvents.push({
          resolvedBy: env.event.resolvedBy,
          deviceId: env.event.deviceId
        })
      }
    })

    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWs(core, status.port!, 'mobile-pwa')
    try {
      // 1. Remote turbo turn passes forceApproval: false and mode: 'turbo' to adapter, auto-approves with remote attribution
      const sendRes = await client.rpc('sendPrompt', [
        { sessionId: remoteSess.id, text: 'remote-turbo-turn', mode: 'turbo' }
      ])
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => {
        expect(observedParams.some((p) => p.text === 'remote-turbo-turn')).toBe(true)
        expect(resolvedEvents.length).toBeGreaterThanOrEqual(1)
      })
      const remoteParam = observedParams.find((p) => p.text === 'remote-turbo-turn')!
      expect(remoteParam.mode).toBe('turbo')
      expect(remoteParam.forceApproval).toBe(false)
      expect(resolvedEvents[0]).toEqual({
        resolvedBy: 'remote',
        deviceId: client.deviceId
      })

      // 2. Host turn waiting on approval -> remote setSessionMode('turbo') must NOT auto-approve host pending approval!
      const hostTurnPromise = core.sendPrompt({ sessionId: hostSess.id, text: 'host-pending-turn' })
      await vi.waitFor(() => {
        expect(core.getSessionRuntime(hostSess.id).pendingApprovals.length).toBe(1)
      })
      const modeRes = await client.rpc('setSessionMode', [hostSess.id, 'turbo'])
      expect(modeRes.ok).toBe(true)
      // Pending approval on hostSess must still be waiting (NOT auto-allowed!)
      expect(core.getSessionRuntime(hostSess.id).pendingApprovals.length).toBe(1)
      expect(respondedApprovals.some((r) => r.requestId === 'req-host-1')).toBe(false)

      // Clean up host turn
      await core.respondApproval({ sessionId: hostSess.id, requestId: 'req-host-1', decision: 'deny' })
      if (releaseHostTurn) releaseHostTurn()
      await hostTurnPromise
    } finally {
      unsub()
      await client.close()
    }
  })

  it('gates remote Quick Edit (writeProjectFile) & Worktree creation while keeping removeWorktree/pruneWorktrees host-only', async () => {
    const sandbox = makeTempDir('pb-phase-c-qe-wt-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    const filePath = path.join(repoDir, 'hello.txt')
    const initialBuf = Buffer.from('v1\n', 'utf8')
    fs.writeFileSync(filePath, initialBuf)
    fs.writeFileSync(path.join(repoDir, '.env'), 'TOKEN=1\n', 'utf8')

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'QeWtRepo', rootPath: repoDir })

    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        forceApprovalForRemote: false,
        allowRemoteQuickEdit: true,
        allowRemoteWorktree: true,
        allowRemoteMobileTerminal: true
      }
    })
    const status = await core.gateway.start({ port: 0 })
    const mobileClient = await openPairedWs(core, status.port!, 'mobile-pwa')
    try {
      expect(mobileClient.policy.allowRemoteQuickEdit).toBe(true)
      expect(mobileClient.policy.allowRemoteWorktree).toBe(true)
      expect(mobileClient.policy.allowRemoteTerminal).toBe(true)
      expect(mobileClient.policy.allowRemoteMobileTerminal).toBe(true)

      // Authorized Quick Edit writes normal file
      const writeRes = await mobileClient.rpc('writeProjectFile', [
        {
          projectId: project.id,
          worktreePath: null,
          relPath: 'hello.txt',
          expectedSha256: computeSha256Hex(initialBuf),
          content: 'v2-from-remote\n'
        } satisfies WriteProjectFileInput
      ])
      expect(writeRes.ok).toBe(true)
      expect((writeRes.ok ? (writeRes.data as { ok: boolean }).ok : false)).toBe(true)
      expect(fs.readFileSync(filePath, 'utf8')).toBe('v2-from-remote\n')

      // Sensitive file still blocked by QuickEditService even when remote Quick Edit is enabled
      const envWriteRes = await mobileClient.rpc('writeProjectFile', [
        {
          projectId: project.id,
          worktreePath: null,
          relPath: '.env',
          expectedSha256: computeSha256Hex(Buffer.from('TOKEN=1\n', 'utf8')),
          content: 'TOKEN=hacked\n'
        } satisfies WriteProjectFileInput
      ])
      expect(envWriteRes.ok).toBe(true)
      expect((envWriteRes.ok ? (envWriteRes.data as { ok: boolean; code?: string }).ok : true)).toBe(false)
      expect(fs.readFileSync(path.join(repoDir, '.env'), 'utf8')).toBe('TOKEN=1\n')

      // Destructive worktree operations remain permanently denied remotely
      const removeRes = await mobileClient.rpc('removeWorktree', [
        project.id,
        { worktreePath: repoDir }
      ])
      expect(removeRes.ok).toBe(false)
      expect(!removeRes.ok && removeRes.code).toBe('REMOTE_POLICY_DENIED')

      const pruneRes = await mobileClient.rpc('pruneWorktrees', [project.id])
      expect(pruneRes.ok).toBe(false)
      expect(!pruneRes.ok && pruneRes.code).toBe('REMOTE_POLICY_DENIED')
    } finally {
      await mobileClient.close()
    }
  })

  it('verifies pure helper contracts for turbo clamp, mobile modes, capabilities, Quick Edit, Worktree, and gateway draft dirty tracking', () => {
    expect(isTurnApprovalForced({ isRemoteTriggered: true, forceApproval: false, allowRemoteTurbo: true })).toBe(false)
    expect(isTurnApprovalForced({ isRemoteTriggered: true, forceApproval: false, allowRemoteTurbo: false })).toBe(true)
    expect(isTurnApprovalForced({ isRemoteTriggered: true, forceApproval: true, allowRemoteTurbo: true })).toBe(true)

    expect(clampRemoteTurnMode('turbo', { isRemoteTriggered: true, forceApproval: false, allowRemoteTurbo: true })).toBe('turbo')
    expect(clampRemoteTurnMode('turbo', { isRemoteTriggered: true, forceApproval: false, allowRemoteTurbo: false })).toBe('auto')
    expect(clampRemoteTurnMode('turbo', { isRemoteTriggered: true, forceApproval: true, allowRemoteTurbo: true })).toBe('approve-edits')

    const authorizedMobilePolicy: RemoteEffectivePolicy = {
      deviceKind: 'mobile-pwa',
      forceApprovalForRemote: false,
      allowRemoteTurbo: true,
      allowRemoteDiscard: true,
      allowRemoteTerminal: true,
      allowRemoteMobileTerminal: true,
      allowRemoteQuickEdit: true,
      allowRemoteWorktree: true,
      allowRemoteExternalIde: false
    }
    expect(getAllowedMobileModes(authorizedMobilePolicy)).toEqual([
      'read-only',
      'approve-edits',
      'auto',
      'turbo'
    ])
    const caps = deriveRemoteCapabilities('remote-ws', authorizedMobilePolicy)
    expect(caps.canUseTurboMode).toBe(true)
    expect(caps.canUseTerminal).toBe(true)
    expect(caps.canQuickEdit).toBe(true)
    expect(caps.canCreateWorktree).toBe(true)
    expect(summarizePolicyBadges(authorizedMobilePolicy).some((b) => b.label.includes('完全权限'))).toBe(true)
    expect(summarizePolicyBadges(authorizedMobilePolicy).some((b) => b.label.includes('轻编辑'))).toBe(true)
    expect(summarizePolicyBadges(authorizedMobilePolicy).some((b) => b.label.includes('Worktree'))).toBe(true)

    // Quick Edit capability respects remote opt-in
    const editableFile = {
      editability: { allowed: true as const },
      sha256: 'a'.repeat(64),
      isBinary: false,
      truncated: false,
      isExternal: false
    }
    expect(resolveQuickEditCapability({ isRemote: true, canQuickEditRemote: false, file: editableFile }).allowed).toBe(false)
    expect(resolveQuickEditCapability({ isRemote: true, canQuickEditRemote: true, file: editableFile }).allowed).toBe(true)

    // Worktree action guard respects remote create opt-in
    expect(getWorktreeActionDisabledReason({ vcsType: 'git', rootPathMissing: false }, true, false)).not.toBeNull()
    expect(getWorktreeActionDisabledReason({ vcsType: 'git', rootPathMissing: false }, true, true)).toBeNull()

    // Gateway draft dirty counter covers new fields
    const draft = buildGatewayDraftFromConfig(DEFAULT_REMOTE_GATEWAY)
    expect(isGatewayDraftDirty(DEFAULT_REMOTE_GATEWAY, draft)).toBe(false)
    expect(countGatewayDraftChanges(DEFAULT_REMOTE_GATEWAY, draft)).toBe(0)
    const modified = {
      ...draft,
      forceApproval: false,
      allowTurbo: true,
      allowQuickEdit: true,
      allowWorktree: true,
      allowMobileTerminal: true
    }
    expect(isGatewayDraftDirty(DEFAULT_REMOTE_GATEWAY, modified)).toBe(true)
    expect(countGatewayDraftChanges(DEFAULT_REMOTE_GATEWAY, modified)).toBe(5)
  })
})

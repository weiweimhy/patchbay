import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY, SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import { FileTreeService } from '@core/files/FileTreeService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore, type PatchbayCoreOptions } from '@core/services/PatchbayCore'
import { GIT_NON_INTERACTIVE_ENV, GitProvider } from '@core/vcs/GitProvider'
import { runBoundedVcsCommand } from '@core/vcs/runVcsCommand'
import { buildSvnCommandArgs, parseSvnStatusXml, SvnProvider } from '@core/vcs/SvnProvider'
import { VcsService } from '@core/vcs/VcsService'
import type { GatewayClientFrame, GatewayServerFrame, PairExchangeResponse } from '@shared/gateway'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCore(options?: PatchbayCoreOptions): PatchbayCore {
  const core = new PatchbayCore({ dataRoot: makeTempDir('patchbay-r1f1d-core-'), ...options })
  cores.push(core)
  return core
}

function httpPost(port: number, route: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: route, method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

async function pairAndLogin(core: PatchbayCore, port: number) {
  const { code } = core.createPairingCode({ allowedKind: 'remote-desktop' })
  const pairRes = await httpPost(port, '/api/pair/exchange', {
    code,
    deviceName: 'R1F1d Client',
    deviceKind: 'remote-desktop'
  })
  expect(pairRes.status).toBe(200)
  const { token } = JSON.parse(pairRes.text) as PairExchangeResponse

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const frames: GatewayServerFrame[] = []
  let wake: ((frame: GatewayServerFrame) => void) | undefined
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as GatewayServerFrame
    if (wake) {
      const fn = wake
      wake = undefined
      fn(frame)
    } else {
      frames.push(frame)
    }
  })
  const next = () =>
    frames.length > 0
      ? Promise.resolve(frames.shift()!)
      : new Promise<GatewayServerFrame>((resolve) => {
          wake = resolve
        })
  const send = (frame: GatewayClientFrame) => ws.send(JSON.stringify(frame))
  const roundTrip = (frame: GatewayClientFrame) => {
    send(frame)
    return next()
  }
  await once(ws, 'open')
  expect(await roundTrip({ type: 'auth.hello', clientKind: 'remote-desktop', token })).toMatchObject({
    type: 'auth.ok'
  })
  return {
    ws,
    next,
    rpc: (method: string, ...args: unknown[]) =>
      roundTrip({ type: 'rpc.req', id: `req-${Math.random().toString(36).slice(2)}`, method, args })
  }
}

afterEach(async () => {
  try {
    for (const core of cores.splice(0)) {
      await core.dispose()
    }
  } finally {
    vi.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('R1.F1d Core Gateway, Policy, Attachment & Audit Fixes (RV-033, RV-036, RV-037, RV-044)', () => {
  it('blocks remote steerSession against host auto/turbo/unlocked turns while allowing locked remote or read-only turns (RV-033)', async () => {
    const steerTurn = vi.fn(async () => ({ accepted: true as const, turnId: 'turn-1' }))
    const releaseBySession = new Map<string, () => void>()
    const startedSessions = new Set<string>()

    const steerableAdapter: IAgentAdapter = {
      engine: 'codex',
      supportsSteer: true,
      async ensureSession(p) {
        return p.sessionId
      },
      async sendPrompt(p, cb) {
        startedSessions.add(p.sessionId)
        cb.onEvent(p.sessionId, { type: 'turn.started', turnId: 'turn-1' })
        await new Promise<void>((resolve) => {
          releaseBySession.set(p.sessionId, resolve)
        })
        cb.onEvent(p.sessionId, { type: 'turn.completed', turnId: 'turn-1', stopReason: 'end_turn' })
      },
      steerTurn,
      async setMode() {},
      async respondApproval() {},
      async abortTurn(sid) {
        releaseBySession.get(sid)?.()
      },
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = makeCore({ adapters: { codex: steerableAdapter } })
    const project = core.createProject({ rootPath: makeTempDir('patchbay-r1f1d-steer-') })
    const autoSess = core.createSession({ projectId: project.id, engine: 'codex', mode: 'auto' })
    const turboSess = core.createSession({ projectId: project.id, engine: 'codex', mode: 'turbo' })
    const readonlySess = core.createSession({ projectId: project.id, engine: 'codex', mode: 'read-only' })
    const remoteSess = core.createSession({ projectId: project.id, engine: 'codex', mode: 'approve-edits' })

    const port = (await core.gateway.start({ port: 0 })).port!
    const client = await pairAndLogin(core, port)

    // 1. Host runs auto turn -> remote steerSession MUST be denied under forceApprovalForRemote=true
    const autoTurn = core.sendPrompt({ sessionId: autoSess.id, text: 'host auto task' })
    await vi.waitFor(() => expect(startedSessions.has(autoSess.id)).toBe(true))
    expect(await client.rpc('steerSession', { sessionId: autoSess.id, text: 'inject shell' })).toMatchObject({
      ok: false,
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(steerTurn).not.toHaveBeenCalled()

    // 2. Host runs turbo turn -> remote steerSession MUST be denied even when forceApprovalForRemote=false
    core.updateSettings({
      remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, forceApprovalForRemote: false }
    })
    const turboTurn = core.sendPrompt({ sessionId: turboSess.id, text: 'host turbo task' })
    await vi.waitFor(() => expect(startedSessions.has(turboSess.id)).toBe(true))
    expect(await client.rpc('steerSession', { sessionId: turboSess.id, text: 'inject turbo' })).toMatchObject({
      ok: false,
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(steerTurn).not.toHaveBeenCalled()

    // Restore forceApprovalForRemote=true
    core.updateSettings({
      remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, forceApprovalForRemote: true }
    })

    // 3. Read-only turn allows remote steer
    const roTurn = core.sendPrompt({ sessionId: readonlySess.id, text: 'analyze only' })
    await vi.waitFor(() => expect(startedSessions.has(readonlySess.id)).toBe(true))
    expect(await client.rpc('steerSession', { sessionId: readonlySess.id, text: 'check module B too' })).toMatchObject({
      ok: true,
      data: { accepted: true }
    })
    expect(steerTurn).toHaveBeenCalledTimes(1)

    // 4. Remote-triggered turn (forceApproval=true) allows remote steer
    expect(
      await client.rpc('sendPrompt', { sessionId: remoteSess.id, text: 'remote start' })
    ).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(startedSessions.has(remoteSess.id)).toBe(true))
    expect(await client.rpc('steerSession', { sessionId: remoteSess.id, text: 'add tests' })).toMatchObject({
      ok: true,
      data: { accepted: true }
    })
    expect(steerTurn).toHaveBeenCalledTimes(2)

    for (const sid of [autoSess.id, turboSess.id, readonlySess.id, remoteSess.id]) {
      releaseBySession.get(sid)?.()
    }
    await Promise.allSettled([autoTurn, turboTurn, roTurn])
    client.ws.close()
  })

  it('RV-033 (R2): blocks remote steerSession after mid-turn setSessionMode escalation and never downgrades active turn high-water mark', async () => {
    const steerTurn = vi.fn(async () => ({ accepted: true as const, turnId: 'turn-r2' }))
    const releaseBySession = new Map<string, () => void>()
    const startedSessions = new Set<string>()

    const steerableAdapter: IAgentAdapter = {
      engine: 'codex',
      supportsSteer: true,
      async ensureSession(p) {
        return p.sessionId
      },
      async sendPrompt(p, cb) {
        startedSessions.add(p.sessionId)
        cb.onEvent(p.sessionId, { type: 'turn.started', turnId: 'turn-r2' })
        await new Promise<void>((resolve) => {
          releaseBySession.set(p.sessionId, resolve)
        })
        cb.onEvent(p.sessionId, { type: 'turn.completed', turnId: 'turn-r2', stopReason: 'end_turn' })
      },
      steerTurn,
      async setMode() {},
      async respondApproval() {},
      async abortTurn(sid) {
        releaseBySession.get(sid)?.()
      },
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = makeCore({ adapters: { codex: steerableAdapter } })
    const project = core.createProject({ rootPath: makeTempDir('patchbay-rv033-r2-') })
    const roSess1 = core.createSession({ projectId: project.id, engine: 'codex', mode: 'read-only' })
    const roSess2 = core.createSession({ projectId: project.id, engine: 'codex', mode: 'read-only' })

    const port = (await core.gateway.start({ port: 0 })).port!
    const client = await pairAndLogin(core, port)

    // 1. Host starts read-only turn (forceApproval=false). Remote elevates session to approve-edits.
    const turn1 = core.sendPrompt({ sessionId: roSess1.id, text: 'readonly start' })
    await vi.waitFor(() => expect(startedSessions.has(roSess1.id)).toBe(true))
    expect(await client.rpc('setSessionMode', roSess1.id, 'approve-edits')).toMatchObject({ ok: true })
    expect(core.getActiveTurnPolicyContext(roSess1.id)).toMatchObject({
      active: true,
      turnMode: 'approve-edits',
      sessionMode: 'approve-edits',
      forceApproval: false
    })
    // Remote steer MUST now be denied
    expect(
      await client.rpc('steerSession', { sessionId: roSess1.id, text: 'bypass after hot-switch' })
    ).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    expect(steerTurn).not.toHaveBeenCalled()

    // 2. Downgrade spoof attempt: remote switches session back to read-only mid-turn.
    //    Active turn high-water mark MUST stay approve-edits so steer stays denied!
    expect(await client.rpc('setSessionMode', roSess1.id, 'read-only')).toMatchObject({ ok: true })
    expect(core.getActiveTurnPolicyContext(roSess1.id)).toMatchObject({
      active: true,
      turnMode: 'approve-edits',
      sessionMode: 'read-only',
      forceApproval: false
    })
    expect(
      await client.rpc('steerSession', { sessionId: roSess1.id, text: 'bypass after downgrade spoof' })
    ).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    expect(steerTurn).not.toHaveBeenCalled()

    // 3. Host starts read-only turn and host hot-switches to auto -> remote steer MUST be denied
    const turn2 = core.sendPrompt({ sessionId: roSess2.id, text: 'readonly start 2' })
    await vi.waitFor(() => expect(startedSessions.has(roSess2.id)).toBe(true))
    await core.setSessionMode(roSess2.id, 'auto')
    expect(core.getActiveTurnPolicyContext(roSess2.id)).toMatchObject({
      active: true,
      turnMode: 'auto',
      sessionMode: 'auto',
      forceApproval: false
    })
    expect(
      await client.rpc('steerSession', { sessionId: roSess2.id, text: 'hijack host auto' })
    ).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    expect(steerTurn).not.toHaveBeenCalled()

    // 4. Direct RemotePolicyGuard defense-in-depth check: both turnMode and inheritedMode must be read-only
    const guard = new RemotePolicyGuard(createPatchbayPaths(makeTempDir('patchbay-rv033-r2-audit-')))
    const cfg = { ...DEFAULT_REMOTE_GATEWAY, forceApprovalForRemote: true }
    expect(
      guard.evaluateRpc(
        'steerSession',
        [{ sessionId: 's1', text: 'hi' }],
        cfg,
        'mobile-pwa',
        'approve-edits',
        { active: true, turnMode: 'read-only', forceApproval: false }
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'steerSession',
        [{ sessionId: 's1', text: 'hi' }],
        cfg,
        'mobile-pwa',
        'read-only',
        { active: true, turnMode: 'approve-edits', forceApproval: false }
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'steerSession',
        [{ sessionId: 's1', text: 'hi' }],
        cfg,
        'mobile-pwa',
        'read-only',
        { active: true, turnMode: 'read-only', forceApproval: false }
      ).allowed
    ).toBe(true)

    releaseBySession.get(roSess1.id)?.()
    releaseBySession.get(roSess2.id)?.()
    await Promise.allSettled([turn1, turn2])
    client.ws.close()
  })

  it('RV-095 (R2): rejects invalid targetEngine in forkSessionFromMessage across RemotePolicyGuard, PatchbayCore, and HandoffPackService', async () => {
    const core = makeCore()
    const project = core.createProject({ rootPath: makeTempDir('patchbay-rv095-repo-') })
    const session = core.createSession({ projectId: project.id, engine: 'codex', mode: 'read-only' })
    const msgId = 'msg-rv095-1'
    core.messageStore.appendMessage(session.id, {
      id: msgId,
      sessionId: session.id,
      role: 'user',
      content: 'hello',
      createdAt: Date.now()
    })

    const port = (await core.gateway.start({ port: 0 })).port!
    const client = await pairAndLogin(core, port)

    // 1. Remote WS RPC rejects invalid targetEngine values at policy layer
    for (const badEngine of ['invalid-engine', '__proto__', 'constructor', '', 123]) {
      expect(
        await client.rpc('forkSessionFromMessage', {
          sourceSessionId: session.id,
          upToMessageId: msgId,
          targetEngine: badEngine
        })
      ).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    }

    // 2. PatchbayCore.forkSessionFromMessage rejects invalid targetEngine before touching SQLite
    await expect(
      core.forkSessionFromMessage({
        sourceSessionId: session.id,
        upToMessageId: msgId,
        targetEngine: 'invalid-engine' as unknown as 'codex'
      })
    ).rejects.toThrow(/不支持的目标引擎/)

    // 3. HandoffPackService.forkSessionFromMessage rejects invalid targetEngine directly
    expect(() =>
      core.handoffPack.forkSessionFromMessage({
        sourceSessionId: session.id,
        upToMessageId: msgId,
        targetEngine: '__proto__' as unknown as 'agy'
      })
    ).toThrow(/不支持的目标引擎/)

    // Confirm no poisoned session row was persisted
    expect(core.repo.listSessions(project.id)).toHaveLength(1)

    // 4. Valid targetEngine ('agy' and omitted) still succeeds cleanly
    const validFork = await client.rpc('forkSessionFromMessage', {
      sourceSessionId: session.id,
      upToMessageId: msgId,
      targetEngine: 'agy'
    })
    expect(validFork).toMatchObject({
      ok: true,
      data: { newSession: { engine: 'agy', mode: 'read-only' } }
    })
    expect(core.repo.listSessions(project.id)).toHaveLength(2)

    client.ws.close()
  })

  it('hardens paths.assertSafeSegment, PatchbayCore.stageImageAttachment session check, and safe image extension/MIME sanitization (RV-037)', async () => {
    const dataRoot = makeTempDir('patchbay-r1f1d-att-')
    const paths = createPatchbayPaths(dataRoot)

    // assertSafeSegment blocks '.', '..', '_vcs_trash', control chars, leading/trailing dots/spaces
    for (const badId of ['', ' ', '.', '..', '_vcs_trash', '_VCS_TRASH', 'a\x00b', 'a\nb', '.hidden', 'trail.', ' lead', 'a/b']) {
      expect(() => paths.sessionDir(badId), JSON.stringify(badId)).toThrow(/Invalid session identifier/)
    }

    // PatchbayCore.stageImageAttachment rejects nonexistent sessionId
    const core = makeCore()
    await expect(
      core.stageImageAttachment({
        sessionId: 'nonexistent-session-id',
        fileName: 'shot.png',
        mimeType: 'image/png',
        base64Data: 'YQ=='
      })
    ).rejects.toThrow(/Session not found/)

    // FileTreeService sanitizes executable/HTML extensions and rejects injected MIME hints
    const files = new FileTreeService(paths)
    const stagedExe = await files.stageImageAttachment({
      sessionId: 'sess-valid-1',
      fileName: 'evil.exe',
      mimeType: 'application/octet-stream',
      base64Data: Buffer.from('binary-payload').toString('base64')
    })
    expect(path.extname(stagedExe.absPath)).toBe('.bin')

    const stagedBatWithPngMime = await files.stageImageAttachment({
      sessionId: 'sess-valid-1',
      fileName: 'payload.bat\r\n',
      mimeType: 'image/png',
      base64Data: Buffer.from('png-bytes').toString('base64')
    })
    expect(path.extname(stagedBatWithPngMime.absPath)).toBe('.png')

    // Injected MIME hint with parameters/newlines must not be accepted on non-raster .bin file
    expect(
      await files.readSessionAttachment({
        sessionId: 'sess-valid-1',
        absPath: stagedExe.absPath,
        mimeType: 'image/png; charset=utf-8; evil=1'
      })
    ).toBeNull()
  })

  it('releases connection slots immediately on authError and keeps RPCs alive when audit log rotation fails (RV-044, RV-036)', async () => {
    const core = makeCore({ gatewayAuthTimeoutMs: 60 })
    core.updateSettings({
      remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, maxActiveConnections: 1 }
    })
    const port = (await core.gateway.start({ port: 0 })).port!

    // Connect a client that sends invalid auth; slot MUST be freed immediately on authError
    const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    await once(badWs, 'open')
    const errFramePromise = new Promise<GatewayServerFrame>((resolve) => {
      badWs.once('message', (raw) => resolve(JSON.parse(raw.toString()) as GatewayServerFrame))
    })
    badWs.send(JSON.stringify({ type: 'auth.hello', clientKind: 'mobile-pwa', token: 'bad-token' }))
    expect(await errFramePromise).toMatchObject({ type: 'auth.err', code: 'INVALID_TOKEN' })
    expect(core.getGatewayStatus().activeConnections).toBe(0)

    // Immediately connect a valid client while maxActiveConnections === 1
    const client = await pairAndLogin(core, port)

    // RV-036 end-to-end: undoDiffAction denied while allowRemoteDiscard=false
    expect(await client.rpc('undoDiffAction', 's1', 'a.ts')).toMatchObject({
      ok: false,
      code: 'REMOTE_POLICY_DENIED'
    })

    const project = core.createProject({ rootPath: makeTempDir('patchbay-r1f1d-audit-') })

    // RV-044: delete logsDir & force renameSync EPERM during rotation -> RPC must STILL return ok:true
    fs.rmSync(core.paths.logsDir, { recursive: true, force: true })
    const guard = new RemotePolicyGuard(core.paths, { maxAuditFileBytes: 1 })
    guard.writeAudit({ event: 'rpc', allowed: true, method: 'getWorkspace' })
    expect(fs.existsSync(core.paths.remoteAuditLogPath)).toBe(true)

    const origRenameSync = fs.renameSync.bind(fs)
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (String(src).endsWith('.jsonl') || String(dst).endsWith('.jsonl')) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return origRenameSync(src, dst)
    })
    expect(() =>
      guard.writeAudit({ event: 'rpc', allowed: true, method: 'getWorkspace' })
    ).not.toThrow()

    const rpcRes = await client.rpc('createSession', { projectId: project.id, engine: 'agy' })
    expect(rpcRes).toMatchObject({ ok: true })
    renameSpy.mockRestore()
    client.ws.close()
  })
})

describe('R1.F1d Diff, Baseline & Trash Security Fixes (RV-034, RV-038, RV-039)', () => {
  it('blocks VcsService.restoreFromTrash from restoring raw BaselineManager backups without valid .meta.json (RV-034)', () => {
    const dataRoot = makeTempDir('patchbay-r1f1d-trash-data-')
    const repoA = makeTempDir('patchbay-r1f1d-repoA-')
    const repoB = makeTempDir('patchbay-r1f1d-repoB-')
    fs.writeFileSync(path.join(repoA, 'secretA.txt'), 'content-from-A\n', 'utf8')
    fs.writeFileSync(path.join(repoB, 'victimB.txt'), 'original-B\n', 'utf8')

    const paths = createPatchbayPaths(dataRoot)
    const db = new PatchbayDatabase(paths, true)
    try {
      const repo = new PatchbayRepository(db.db)
      const settings = new SettingsStore(paths)
      const vcs = new VcsService(paths, settings)
      const baselines = new BaselineManager(paths, repo)

      const vcsTrashPath = baselines.backupFileToVcsTrash(repoA, 'secretA.txt')!
      expect(fs.existsSync(vcsTrashPath)).toBe(true)
      expect(() => vcs.restoreFromTrash(repoB, 'victimB.txt', vcsTrashPath)).toThrow(/缺少有效回收元数据/)
      expect(fs.readFileSync(path.join(repoB, 'victimB.txt'), 'utf8')).toBe('original-B\n')

      const sessionTrashPath = baselines.softDeleteToTrash('sess-a', repoA, 'secretA.txt')!
      expect(fs.existsSync(sessionTrashPath)).toBe(true)
      expect(() => vcs.restoreFromTrash(repoB, 'victimB.txt', sessionTrashPath)).toThrow(/缺少有效回收元数据/)
      expect(fs.readFileSync(path.join(repoB, 'victimB.txt'), 'utf8')).toBe('original-B\n')

      // Corrupted .meta.json must also be rejected
      fs.writeFileSync(`${vcsTrashPath}.meta.json`, JSON.stringify({ repo: repoB }), 'utf8')
      expect(() => vcs.restoreFromTrash(repoB, 'victimB.txt', vcsTrashPath)).toThrow(/回收元数据格式无效/)
      expect(fs.readFileSync(path.join(repoB, 'victimB.txt'), 'utf8')).toBe('original-B\n')
    } finally {
      db.close()
    }
  })

  it('backs up existing files to private trash before revertHunk and blocks VCS revert/undo TOCTOU external overwrites (RV-038)', async () => {
    const dataRoot = makeTempDir('patchbay-r1f1d-diff-data-')
    const repoDir = makeTempDir('patchbay-r1f1d-diff-repo-')
    const fileAbs = path.join(repoDir, 'app.ts')
    fs.writeFileSync(fileAbs, 'line1\nline2\nline3\n', 'utf8')

    const paths = createPatchbayPaths(dataRoot)
    const db = new PatchbayDatabase(paths, true)
    try {
      const repo = new PatchbayRepository(db.db)
      const settings = new SettingsStore(paths)
      let onBaseFetch: (() => void) | null = null
      const vcs = new VcsService(paths, settings)
      vi.spyOn(vcs, 'getFileBaseContent').mockImplementation(async () => {
        onBaseFetch?.()
        return Buffer.from('line1\nline2\nline3\n', 'utf8')
      })

      const baselines = new BaselineManager(paths, repo)
      const diff = new DiffService(baselines, vcs)
      const project = repo.createProject({ name: 'DiffProj', rootPath: repoDir, vcsType: 'git' })
      const session = repo.createSession({ projectId: project.id, title: 'S', engine: 'agy', mode: 'auto' })

      // 1. Session revertHunk on modified file MUST back up previous disk content into sessions/<id>/trash/
      baselines.captureIfMissing(session.id, repoDir, 'app.ts')
      fs.writeFileSync(fileAbs, 'line1-edited\nline2\nline3\n', 'utf8')
      const beforeView = await diff.getFileDiff(repoDir, 'app.ts', { sessionId: session.id, source: 'session' })
      const reverted = await diff.revertHunk(
        session.id,
        repoDir,
        'app.ts',
        0,
        'git',
        beforeView.diskSha256,
        beforeView.baselineSha256,
        beforeView.hunks[0]!.id
      )
      expect(reverted.trashPath).toBeTruthy()
      expect(reverted.trashPath!.startsWith(paths.sessionTrashDir(session.id))).toBe(true)
      expect(fs.readFileSync(reverted.trashPath!, 'utf8')).toBe('line1-edited\nline2\nline3\n')
      expect(fs.readFileSync(fileAbs, 'utf8')).toBe('line1\nline2\nline3\n')

      // 2. TOCTOU during revertVcsHunk: external edit happens while awaiting vcs.getFileBaseContent
      fs.writeFileSync(fileAbs, 'line1-local\nline2\nline3\n', 'utf8')
      const vcsView = await diff.getFileDiff(repoDir, 'app.ts', { source: 'vcs', vcsKind: 'git' })
      onBaseFetch = () => {
        fs.writeFileSync(fileAbs, 'external-concurrent-edit\n', 'utf8')
      }
      await expect(
        diff.revertVcsHunk(
          repoDir,
          'app.ts',
          0,
          'git',
          vcsView.diskSha256,
          vcsView.baselineSha256,
          vcsView.hunks[0]!.id
        )
      ).rejects.toThrow(/外部修改/)
      expect(fs.readFileSync(fileAbs, 'utf8')).toBe('external-concurrent-edit\n')

      // 3. TOCTOU during undoVcsAction: clean revert succeeds, then external edit during undo's VCS base verify is blocked
      onBaseFetch = null
      fs.writeFileSync(fileAbs, 'line1-local\nline2\nline3\n', 'utf8')
      const vcsView2 = await diff.getFileDiff(repoDir, 'app.ts', { source: 'vcs', vcsKind: 'git' })
      const vcsReverted = await diff.revertAllVcs(
        repoDir,
        'app.ts',
        'git',
        vcsView2.diskSha256,
        vcsView2.baselineSha256
      )
      onBaseFetch = () => {
        fs.writeFileSync(fileAbs, 'external-edit-during-undo\n', 'utf8')
      }
      await expect(
        diff.undoVcsAction(
          repoDir,
          'app.ts',
          'git',
          vcsReverted.view.diskSha256,
          vcsReverted.view.baselineSha256,
          vcsReverted.undoId
        )
      ).rejects.toThrow(/外部程序改写/)
      expect(fs.readFileSync(fileAbs, 'utf8')).toBe('external-edit-during-undo\n')
    } finally {
      db.close()
    }
  })

  it('enforces global DiffService undo byte budget via LRU eviction and releases memory on deleteSession/deleteProject (RV-039)', async () => {
    const dataRoot = makeTempDir('patchbay-r1f1d-mem-data-')
    const repoDir = makeTempDir('patchbay-r1f1d-mem-repo-')
    const paths = createPatchbayPaths(dataRoot)
    const db = new PatchbayDatabase(paths, true)
    try {
      const repo = new PatchbayRepository(db.db)
      const settings = new SettingsStore(paths)
      const vcs = new VcsService(paths, settings)
      const baselines = new BaselineManager(paths, repo)
      // Tiny 2 KiB global undo budget
      const diff = new DiffService(baselines, vcs, { maxTotalUndoBytes: 2048 })
      const project = repo.createProject({ name: 'MemProj', rootPath: repoDir, vcsType: 'none' })
      const session = repo.createSession({ projectId: project.id, title: 'S', engine: 'agy', mode: 'auto' })

      for (let i = 1; i <= 4; i++) {
        const rel = `file-${i}.txt`
        const abs = path.join(repoDir, rel)
        fs.writeFileSync(abs, `base-${i}-` + 'a'.repeat(400), 'utf8')
        baselines.captureIfMissing(session.id, repoDir, rel)
        fs.writeFileSync(abs, `edit-${i}-` + 'b'.repeat(400), 'utf8')
        await diff.acceptAll(session.id, repoDir, rel)
      }

      // Total memory must remain within budget and oldest snapshot (file-1.txt) must be evicted
      expect(diff.getUndoMemoryBytes()).toBeLessThanOrEqual(2048)
      const view1 = await diff.getFileDiff(repoDir, 'file-1.txt', { sessionId: session.id, source: 'session' })
      const view4 = await diff.getFileDiff(repoDir, 'file-4.txt', { sessionId: session.id, source: 'session' })
      expect(view1.canUndo).toBe(false)
      expect(view4.canUndo).toBe(true)

      // clearSession frees both DiffService undo stacks and BaselineManager observed hashes
      expect(baselines.getObservedHashCount()).toBeGreaterThan(0)
      diff.clearSession(session.id)
      baselines.clearSession(session.id)
      expect(diff.getUndoMemoryBytes()).toBe(0)
      expect(baselines.getObservedHashCount()).toBe(0)
    } finally {
      db.close()
    }

    // Also verify PatchbayCore.deleteSession / deleteProject invoke cleanup
    const core = makeCore()
    const projDir = makeTempDir('patchbay-r1f1d-core-mem-')
    const f = path.join(projDir, 'note.txt')
    fs.writeFileSync(f, 'before\n', 'utf8')
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy' })
    core.baselines.captureIfMissing(sess.id, projDir, 'note.txt')
    fs.writeFileSync(f, 'after\n', 'utf8')
    await core.acceptAllDiff(sess.id, 'note.txt')
    expect(core.diff.getUndoMemoryBytes()).toBeGreaterThan(0)
    expect(core.baselines.getObservedHashCount()).toBeGreaterThan(0)

    await core.deleteSession(sess.id)
    expect(core.diff.getUndoMemoryBytes()).toBe(0)
    expect(core.baselines.getObservedHashCount()).toBe(0)
  })
})

describe('R1.F1d Git & SVN Provider Boundary Fixes (RV-040, RV-041)', () => {
  it('injects --non-interactive, bounds hung commands with process tree cleanup, and fixes SVN status/commitDiff/blame/revertFile (RV-040)', async () => {
    // 1. --non-interactive injection without duplication
    expect(buildSvnCommandArgs(['status', '--xml'])).toEqual(['status', '--non-interactive', '--xml'])
    expect(buildSvnCommandArgs(['status', '--non-interactive', '--xml'])).toEqual([
      'status',
      '--non-interactive',
      '--xml'
    ])

    // 2. Bounded runner kills hung process tree on timeout
    const killedPids: Array<number | undefined | null> = []
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 43210,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true)
    })
    const timedOutRes = await runBoundedVcsCommand({
      command: 'fake-svn',
      args: ['log'],
      cwd: process.cwd(),
      timeoutMs: 60,
      spawnFn: (() => fakeChild) as unknown as typeof import('node:child_process').spawn,
      killProcessTree: async (pid) => {
        killedPids.push(pid)
      }
    })
    expect(timedOutRes.timedOut).toBe(true)
    expect(timedOutRes.exitCode).toBe(124)
    expect(killedPids).toEqual([43210])

    // 3. parseSvnStatusXml filters root '.' property modification
    const statuses = parseSvnStatusXml(`<?xml version="1.0" encoding="UTF-8"?>
<status><target path=".">
  <entry path="."><wc-status item="normal" props="modified"/></entry>
  <entry path="src/main.ts"><wc-status item="modified" props="none"/></entry>
</target></status>`)
    expect(statuses.map((s) => s.relPath)).toEqual(['src/main.ts'])

    // 4. getCommitDiff skips kind="dir", fetches deleted file via repo root URL + peg revision, decodes GB18030 & omits binary
    // GB18030 bytes for "中文" = 0xD6 0xD0 0xCE 0xC4
    const gb18030Hello = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
    const catTargets: string[] = []
    const svn = new SvnProvider(
      () => 'svn',
      async (_exe, _cwd, args) => {
        if (args[0] === 'info') {
          return {
            stdout: Buffer.from(
              '<info><entry><relative-url>^/trunk/app</relative-url><repository><root>https://svn.example.com/repo</root></repository></entry></info>',
              'utf8'
            ),
            stderr: '',
            exitCode: 0
          }
        }
        if (args[0] === 'log') {
          return {
            stdout: Buffer.from(
              `<log><logentry revision="20"><paths>
                <path kind="dir" action="M">/trunk/app/src</path>
                <path kind="file" action="D">/trunk/app/src/old.txt</path>
                <path kind="file" action="A">/trunk/app/assets/logo.png</path>
              </paths></logentry></log>`,
              'utf8'
            ),
            stderr: '',
            exitCode: 0
          }
        }
        if (args[0] === 'cat') {
          const target = args[args.length - 1]!
          catTargets.push(target)
          if (target.includes('old.txt@19')) {
            return { stdout: gb18030Hello, stderr: '', exitCode: 0 }
          }
          if (target.includes('logo.png@20')) {
            return { stdout: binaryPayload, stderr: '', exitCode: 0 }
          }
        }
        if (args[0] === 'blame') {
          return {
            stdout: Buffer.from(
              '<blame><target><entry line-number="1"><commit revision="5"><author>dev</author><date>2026-12-01T00:00:00Z</date></commit></entry></target></blame>',
              'utf8'
            ),
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: Buffer.alloc(0), stderr: 'not found', exitCode: 1 }
      }
    )

    const diffs = await svn.getCommitDiff(makeTempDir('patchbay-r1f1d-svn-'), 'r20')
    expect(diffs).toHaveLength(2)
    expect(diffs[0]).toEqual({
      relPath: 'src/old.txt',
      status: 'deleted',
      oldContent: '中文\n',
      newContent: ''
    })
    expect(diffs[1]).toEqual({
      relPath: 'assets/logo.png',
      status: 'added',
      oldContent: '',
      newContent: ''
    })
    expect(catTargets).toContain('https://svn.example.com/repo/trunk/app/src/old.txt@19')

    // 5. getBlame decodes GB18030 files cleanly
    const blameDir = makeTempDir('patchbay-r1f1d-svn-blame-')
    fs.writeFileSync(path.join(blameDir, 'gbk.txt'), gb18030Hello)
    const blame = await svn.getBlame(blameDir, 'gbk.txt')
    expect(blame[0]?.content).toBe('中文')

    // 6. revertFile guards against case-only mismatch on case-insensitive FS (Windows)
    if (process.platform === 'win32') {
      const caseDir = makeTempDir('patchbay-r1f1d-svn-case-')
      fs.writeFileSync(path.join(caseDir, 'widget.ts'), 'export const a = 1\n', 'utf8')
      const caseSvn = new SvnProvider(
        () => 'svn',
        async (_exe, _cwd, args) => {
          if (args[0] === 'status') {
            return {
              stdout: Buffer.from(
                '<status><target path="."><entry path="Widget.ts"><wc-status item="unversioned"/></entry></target></status>',
                'utf8'
              ),
              stderr: '',
              exitCode: 0
            }
          }
          return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
        }
      )
      await expect(caseSvn.revertFile(caseDir, 'Widget.ts')).rejects.toThrow(/大小写变更/)
      expect(fs.existsSync(path.join(caseDir, 'widget.ts'))).toBe(true)
    }
  })

  it('restores Git index at full repo-relative path for monorepo subdirectory projects and sets non-interactive env (RV-041)', async () => {
    expect(GIT_NON_INTERACTIVE_ENV).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never'
    })

    const repoRoot = makeTempDir('patchbay-r1f1d-git-monorepo-')
    const subDir = path.join(repoRoot, 'packages', 'app')
    fs.mkdirSync(subDir, { recursive: true })
    execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' })
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoRoot })
    execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoRoot })
    execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoRoot })

    const targetFile = path.join(subDir, 'feature.ts')
    fs.writeFileSync(targetFile, 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', 'packages/app/feature.ts'], { cwd: repoRoot })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'ignore' })

    // Stage an index change and write a different worktree version
    fs.writeFileSync(targetFile, 'export const v = 2 // staged\n', 'utf8')
    execFileSync('git', ['add', 'packages/app/feature.ts'], { cwd: repoRoot })
    fs.writeFileSync(targetFile, 'export const v = 3 // worktree\n', 'utf8')

    const paths = createPatchbayPaths(makeTempDir('patchbay-r1f1d-git-data-'))
    const settings = new SettingsStore(paths)
    const vcs = new VcsService(paths, settings, new GitProvider())

    // Safe discard from subdirectory project root -> restores HEAD
    const [discarded] = await vcs.safeRevertFiles(subDir, ['feature.ts'], null, 'git')
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('export const v = 1\n')

    // Undo discard -> MUST restore staged index at packages/app/feature.ts and NEVER create a ghost top-level feature.ts
    await vcs.restoreFromTrash(subDir, 'feature.ts', discarded.trashPath!)
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('export const v = 3 // worktree\n')
    expect(
      execFileSync('git', ['show', ':packages/app/feature.ts'], { cwd: repoRoot }).toString('utf8')
    ).toBe('export const v = 2 // staged\n')
    const stagedList = execFileSync('git', ['ls-files', '--stage'], { cwd: repoRoot })
      .toString('utf8')
      .trim()
      .split(/\r?\n/)
    expect(stagedList.some((line) => line.endsWith('\tpackages/app/feature.ts'))).toBe(true)
    expect(stagedList.some((line) => line.endsWith('\tfeature.ts'))).toBe(false)
  })
})

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY, SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { VcsService } from '@core/vcs/VcsService'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import { scrollSearchRangeIntoView } from '@renderer/utils/chatSearchHighlight'
import type { EventEnvelope } from '@shared/events'
import type { GatewayServerFrame } from '@shared/gateway'
import type { ChatMessage, ForkSessionResult, Session, VcsFileDiff, WorktreeInfo } from '@shared/types'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir, stdio: 'ignore' })
}

function gitCommitAll(repoDir: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' })
}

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
  deviceKind: 'mobile-pwa' | 'remote-desktop'
) {
  const ticket = core.createPairingCode({
    allowedKind: deviceKind === 'remote-desktop' ? 'remote-desktop' : 'mobile'
  })
  const exchanged = await httpPostJson(port, '/api/pair/exchange', {
    code: ticket.code,
    deviceName: `P0-${deviceKind}`,
    deviceKind
  })
  expect(exchanged.status).toBe(200)
  const token = String(exchanged.data.token)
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

  const nextFrame = (timeoutMs = 5000): Promise<GatewayServerFrame> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS frame timeout')), timeoutMs)
      waiters.push((frame) => {
        clearTimeout(timer)
        resolve(frame)
      })
    })
  }

  ws.send(JSON.stringify({ type: 'auth.hello', token, clientKind: deviceKind }))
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

  return { ws, rpc, close }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (cores.length > 0) {
    const c = cores.pop()!
    await c.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Audit P0 regression suite (P0-1 ~ P0-7)', () => {
  it('P0-1: blocks remote L0 getFileDiff/getVcsBlame/getVcsCommitDiff on sensitive paths while allowing normal & deleted files', async () => {
    const sandbox = makeTempDir('pb-p0-1-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=top-secret-1\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'secret.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'SECRET_KEY=example\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const v = 1\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'src', 'deleted.ts'), 'export const old = true\n', 'utf8')
    gitCommitAll(repoDir, 'initial commit')

    // Modify files + delete a normal file
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=top-secret-2\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'SECRET_KEY=example-2\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const v = 2\n', 'utf8')
    fs.unlinkSync(path.join(repoDir, 'src', 'deleted.ts'))

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'SecRepo', rootPath: repoDir })
    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWs(core, status.port!, 'mobile-pwa')

    try {
      // Sensitive files MUST be blocked across getFileDiff & getVcsBlame
      const envDiff = await client.rpc('getFileDiff', [project.id, '.env', { source: 'vcs' }])
      expect(envDiff.ok).toBe(false)

      const gitCfgDiff = await client.rpc('getFileDiff', [project.id, '.git/config', { source: 'vcs' }])
      expect(gitCfgDiff.ok).toBe(false)

      const pemDiff = await client.rpc('getFileDiff', [project.id, 'secret.pem', { source: 'vcs' }])
      expect(pemDiff.ok).toBe(false)

      const envBlame = await client.rpc('getVcsBlame', [project.id, '.env'])
      expect(envBlame.ok).toBe(false)

      // Commit diff MUST strip sensitive files while preserving normal files & .env.example
      const commitDiff = await client.rpc('getVcsCommitDiff', [project.id, 'HEAD'])
      expect(commitDiff.ok).toBe(true)
      const diffs = (commitDiff.ok ? commitDiff.data : []) as VcsFileDiff[]
      const paths = diffs.map((d) => d.relPath)
      expect(paths).not.toContain('.env')
      expect(paths).not.toContain('secret.pem')
      expect(paths).toContain('src/app.ts')
      expect(paths).toContain('.env.example')

      // Legitimate normal, exempt .env.example, and deleted normal files MUST remain readable
      const appDiff = await client.rpc('getFileDiff', [project.id, 'src/app.ts', { source: 'vcs' }])
      expect(appDiff.ok).toBe(true)

      const exampleDiff = await client.rpc('getFileDiff', [project.id, '.env.example', { source: 'vcs' }])
      expect(exampleDiff.ok).toBe(true)

      const deletedDiff = await client.rpc('getFileDiff', [project.id, 'src/deleted.ts', { source: 'vcs' }])
      expect(deletedDiff.ok).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('P0-2: aligns remote worktree create/session/fork contract when allowRemoteWorktree is true and blocks host overrides', async () => {
    const sandbox = makeTempDir('pb-p0-2-')
    const repoDir = path.join(sandbox, 'repo')
    const wtRoot = path.join(sandbox, 'worktrees')
    initGitRepo(repoDir)
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8')
    gitCommitAll(repoDir, 'init')

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'WtRepo', rootPath: repoDir })
    core.updateSettings({
      worktreeRootDir: wtRoot,
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        allowRemoteWorktree: true
      }
    })
    const baseSession = core.createSession({ projectId: project.id, title: 'Base', engine: 'agy' })
    const userMsg: ChatMessage = {
      id: 'msg-u1',
      sessionId: baseSession.id,
      role: 'user',
      content: 'hello',
      createdAt: Date.now()
    }
    core.messageStore.appendMessage(baseSession.id, userMsg)

    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWs(core, status.port!, 'remote-desktop')

    try {
      // Valid CreateWorktreeInput works end-to-end
      const wtRes = await client.rpc('createWorktree', [
        project.id,
        { branch: 'feat/remote-p0-2', slug: 'remote-p0-2', baseRef: 'HEAD' }
      ])
      expect(wtRes.ok).toBe(true)
      const wtInfo = (wtRes.ok ? wtRes.data : null) as WorktreeInfo | null
      expect(wtInfo?.branch).toBe('feat/remote-p0-2')

      // Host-internal overrides remain denied
      const badRoot = await client.rpc('createWorktree', [
        project.id,
        { branch: 'feat/evil', rootDir: path.join(sandbox, 'evil-dir') }
      ])
      expect(badRoot.ok).toBe(false)
      expect(!badRoot.ok && badRoot.code).toBe('REMOTE_POLICY_DENIED')

      // createSession with mode: 'create' succeeds; legacy mode: 'new' is rejected
      const sessRes = await client.rpc('createSession', [
        {
          projectId: project.id,
          title: 'Remote WT Session',
          worktree: { mode: 'create', branch: 'feat/remote-sess-p0-2', baseRef: 'HEAD' }
        }
      ])
      expect(sessRes.ok).toBe(true)
      const createdSess = (sessRes.ok ? sessRes.data : null) as Session | null
      expect(createdSess?.worktreeBranch).toBe('feat/remote-sess-p0-2')

      const legacyRes = await client.rpc('createSession', [
        {
          projectId: project.id,
          worktree: { mode: 'new', branchName: 'feat/legacy' }
        }
      ])
      expect(legacyRes.ok).toBe(false)
      expect(!legacyRes.ok && legacyRes.code).toBe('REMOTE_POLICY_DENIED')

      // forkSessionFromMessage with mode: 'create' succeeds
      const forkRes = await client.rpc('forkSessionFromMessage', [
        {
          sourceSessionId: baseSession.id,
          upToMessageId: userMsg.id,
          worktree: { mode: 'create', branch: 'feat/remote-fork-p0-2', baseRef: 'HEAD' }
        }
      ])
      expect(forkRes.ok).toBe(true)
      const forkedResult = (forkRes.ok ? forkRes.data : null) as ForkSessionResult | null
      expect(forkedResult?.newSession.worktreeBranch).toBe('feat/remote-fork-p0-2')
    } finally {
      await client.close()
    }
  })

  it('P0-3 (backend): emits visible error event, releases activeTurns, and persists usage when appendMessage fails on turn.completed', async () => {
    const sandbox = makeTempDir('pb-p0-3-be-')
    const projDir = path.join(sandbox, 'proj')
    fs.mkdirSync(projDir, { recursive: true })

    const fakeAdapter: IAgentAdapter = {
      engine: 'codex',
      async ensureSession() {
        return 'ext-1'
      },
      async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'important reply' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 'turn-1',
          stopReason: 'end_turn',
          usage: {
            engine: 'codex',
            inputTokens: 100,
            outputTokens: 50,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150
          }
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: path.join(sandbox, 'data'),
      inMemoryDb: true,
      adapters: { codex: fakeAdapter }
    })
    cores.push(core)
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'auto' })

    const events: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => events.push(env))
    try {

    const realAppend = core.messageStore.appendMessage.bind(core.messageStore)
    vi.spyOn(core.messageStore, 'appendMessage').mockImplementation((sid, msg) => {
      if (msg.role === 'assistant') {
        throw new Error('ENOSPC: simulated disk full')
      }
      return realAppend(sid, msg)
    })

    await core.sendPrompt({ sessionId: sess.id, text: 'hello' })

    // Error event was visibly emitted instead of being silently swallowed
    const persistErr = events.find(
      (e) => e.event.type === 'error' && e.event.message.includes('ENOSPC: simulated disk full')
    )
    expect(persistErr).toBeDefined()
    // Active turn lock released & billable usage still recorded
    expect(core.getSessionRuntime(sess.id).hasActiveTurn).toBe(false)
    expect(core.listUsageRecords(sess.id).some((u) => u.totalTokens === 150)).toBe(true)
    } finally {
      unsub()
    }
  })

  it('P0-3 (frontend): preserves streaming snapshot and surfaces sessionLoadError when loadSession fails on turn.completed', async () => {
    let shouldFailLoad = true
    const persisted: ChatMessage[] = [
      { id: 'm-user', sessionId: 's1', role: 'user', content: 'hi', createdAt: 1000 },
      { id: 'm-asst', sessionId: 's1', role: 'assistant', content: 'persisted answer', createdAt: 2000 }
    ]

    const store = createChatStore({
      transport: {
        getSessionMessages: async () => {
          if (shouldFailLoad) throw new Error('network timeout')
          return persisted
        },
        getSessionRuntime: async () => ({
          sessionId: 's1',
          engine: 'agy',
          status: 'idle',
          models: [],
          pendingApprovals: [],
          hasActiveTurn: false,
          externalSessionId: null,
          rateLimit: undefined,
          recoverableError: null
        }),
        getSessionUsageSummary: async () => ({
          sessionId: 's1',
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
        setSessionMode: async () => ({} as Session),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => ({
          sessionId: 's1',
          engine: 'agy',
          status: 'idle',
          models: [],
          pendingApprovals: [],
          hasActiveTurn: false,
          externalSessionId: null,
          rateLimit: undefined,
          recoverableError: null
        }),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })

    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1400,
      event: { type: 'turn.started', turnId: 't-1' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 1500,
      event: { type: 'text.delta', text: 'streamed reply before disconnect' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 3,
      timestamp: 1600,
      event: { type: 'turn.completed', turnId: 't-1', stopReason: 'end_turn' }
    })

    await vi.waitFor(() => {
      expect(store.getState().sessionLoadErrorBySession['s1']).toContain('network timeout')
    })
    expect(store.getState().errorBySession['s1']).toContain('network timeout')
    const preserved = store.getState().messagesBySession['s1'] ?? []
    expect(preserved.some((m) => m.content === 'streamed reply before disconnect')).toBe(true)

    // Subsequent retry succeeds and cleanly replaces fallback snapshot + clears load error
    shouldFailLoad = false
    await store.getState().loadSession('s1')
    expect(store.getState().sessionLoadErrorBySession['s1']).toBeNull()
    expect(store.getState().messagesBySession['s1']).toEqual(persisted)
  })

  it('P0-4: abortTurn releases activeTurns and escalates to closeSession after 8s timeout so follow-up prompts succeed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const sandbox = makeTempDir('pb-p0-4-')
    const projDir = path.join(sandbox, 'proj')
    fs.mkdirSync(projDir, { recursive: true })

    let promptCount = 0
    let releaseHungTurn!: () => void
    let markPartial!: () => void
    const partialReady = new Promise<void>((r) => {
      markPartial = r
    })
    const closedSessions: string[] = []
    const hungAdapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession() {
        return 'ext-hung'
      },
      async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
        promptCount += 1
        if (promptCount === 1) {
          callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'stuck partial' })
          markPartial()
          await new Promise<void>((r) => {
            releaseHungTurn = r
          })
          return
        }
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'recovered reply' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 'turn-2',
          stopReason: 'end_turn'
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {
        // Hung abort that never resolves
        await new Promise<void>(() => {})
      },
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession(sid) {
        closedSessions.push(sid)
      },
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: path.join(sandbox, 'data'),
      inMemoryDb: true,
      adapters: { agy: hungAdapter }
    })
    cores.push(core)
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'auto' })

    await core.startPromptAsync({ sessionId: sess.id, text: 'turn 1' })
    await partialReady
    expect(core.getSessionRuntime(sess.id).hasActiveTurn).toBe(true)

    const abortPromise = core.abortTurn(sess.id)
    await vi.advanceTimersByTimeAsync(8_100)
    await abortPromise
    vi.useRealTimers()

    expect(closedSessions).toContain(sess.id)
    expect(core.getSessionRuntime(sess.id).hasActiveTurn).toBe(false)
    expect(core.repo.getSession(sess.id)?.status).toBe('idle')

    // Follow-up turn must NOT fail with "当前会话已有进行中的回合"
    await core.sendPrompt({ sessionId: sess.id, text: 'turn 2' })
    const messages = core.getSessionMessages(sess.id)
    expect(messages.some((m) => m.content === 'recovered reply')).toBe(true)
    releaseHungTurn()
  })

  it('P0-5a: SessionMessageStore preserves sync appendMessage occurring during async ensureSessionDirsAsync window', async () => {
    const sandbox = makeTempDir('pb-p0-5a-')
    const paths = createPatchbayPaths(sandbox)
    const store = new SessionMessageStore(paths)
    const sid = 'sess-race'
    paths.ensureSessionDirs(sid)

    const mInitial: ChatMessage = { id: 'm1', sessionId: sid, role: 'user', content: 'initial', createdAt: 1 }
    const mSync: ChatMessage = { id: 'm2-sync', sessionId: sid, role: 'assistant', content: 'sync-during-await', createdAt: 2 }

    const origMkdir = fs.promises.mkdir.bind(fs.promises)
    let injected = false
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (dirPath, opts) => {
      const res = await origMkdir(dirPath, opts)
      if (!injected && String(dirPath).includes(sid)) {
        injected = true
        // Synchronous append arrives while saveMessagesAsync is suspended on ensureSessionDirsAsync
        store.appendMessage(sid, mSync)
      }
      return res
    })

    await store.saveMessagesAsync(sid, [mInitial])
    const finalMessages = store.readMessages(sid)
    expect(finalMessages.map((m) => m.id)).toEqual(['m1', 'm2-sync'])
  })

  it('P0-5b: AgyAcpAdapter does not spawn orphan process when closeSession occurs during pendingModes turbo restart', async () => {
    const adapter = new AgyAcpAdapter()
    const internal = adapter as unknown as {
      closedGenerations: Map<string, number>
      ensureSessionInternal: (
        params: Record<string, unknown>,
        callbacks: AgentAdapterCallbacks,
        inheritedExpectedGen?: number
      ) => Promise<string>
    }
    // Simulate generation bumped by closeSession after recursive call captured expectedGen=0
    internal.closedGenerations.set('s-orphan', 1)
    await expect(
      internal.ensureSessionInternal(
        { sessionId: 's-orphan', cwd: process.cwd(), mode: 'turbo' },
        { onEvent: () => {} },
        0
      )
    ).rejects.toThrow(/closed or disposed/i)
    await adapter.disposeAll()
  })

  it('P0-5c: VcsService.safeRevertFiles persists afterDiskSha256 before indexSignature so Undo still succeeds on index lock', async () => {
    const sandbox = makeTempDir('pb-p0-5c-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)
    const filePath = path.join(repoDir, 'tracked.txt')
    fs.writeFileSync(filePath, 'v1\n', 'utf8')
    gitCommitAll(repoDir, 'v1')

    // Stage a change so indexMode is recorded
    fs.writeFileSync(filePath, 'v2-staged\n', 'utf8')
    execFileSync('git', ['add', 'tracked.txt'], { cwd: repoDir, stdio: 'ignore' })

    const paths = createPatchbayPaths(path.join(sandbox, 'data'))
    const vcs = new VcsService(paths, new SettingsStore(paths))
    const gitProvider = (
      vcs as unknown as {
        git: {
          indexSignature: (r: string, p: string) => Promise<string>
          revertFile: (r: string, p: string, opts?: unknown) => Promise<void>
        }
      }
    ).git
    const origIndexSig = gitProvider.indexSignature.bind(gitProvider)
    const origRevertFile = gitProvider.revertFile.bind(gitProvider)
    let revertedOnce = false
    let failedFinallyOnce = false
    vi.spyOn(gitProvider, 'revertFile').mockImplementation(async (r, p, opts) => {
      await origRevertFile(r, p, opts)
      revertedOnce = true
    })
    vi.spyOn(gitProvider, 'indexSignature').mockImplementation(async (r, p) => {
      // Fail ONLY on the post-revert finally call (simulating transient .git/index.lock)
      if (revertedOnce && !failedFinallyOnce) {
        failedFinallyOnce = true
        throw new Error('fatal: Unable to create .git/index.lock: File exists')
      }
      return origIndexSig(r, p)
    })

    const results = await vcs.safeRevertFiles(repoDir, ['tracked.txt'])
    expect(results).toHaveLength(1)
    const metaPath = `${results[0]!.trashPath!}.meta.json`
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { afterDiskSha256?: string }
    expect(typeof meta.afterDiskSha256).toBe('string')

    // Restore from trash must succeed even though post-revert indexSignature failed
    await vcs.restoreFromTrash(repoDir, 'tracked.txt', results[0]!.trashPath!)
    expect(fs.readFileSync(filePath, 'utf8')).toBe('v2-staged\n')
  })

  it('P0-6: MobileChatTab wires streaming questionRequestId + respondUserInput + file link navigation', () => {
    const mobileChatSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/mobile/MobileChatTab.tsx'),
      'utf8'
    )
    expect(mobileChatSrc).toContain('respondUserInput')
    expect(mobileChatSrc).toContain('activeStreamingQuestionRequest')
    expect(mobileChatSrc).toContain('onSubmitStructuredAnswers={handleSubmitStreamingQuestionAnswers}')
    expect(mobileChatSrc).toContain('onOpenFile(activeProject.id, rel)')
  })

  it('P0-7: scrollSearchRangeIntoView scrolls nested vertically scrollable ancestors and ChatPane stays <= 1650 lines', () => {
    const chatPaneLines = fs
      .readFileSync(path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'), 'utf8')
      .split('\n').length
    expect(chatPaneLines).toBeLessThanOrEqual(1650)

    const origNode = (globalThis as { Node?: unknown }).Node
    const origWindow = (globalThis as { window?: unknown }).window
    try {
      ;(globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1 }
      ;(globalThis as { window?: unknown }).window = {
        getComputedStyle: (el: { __overflowY?: string; __overflowX?: string }) => ({
          overflowY: el.__overflowY ?? 'visible',
          overflowX: el.__overflowX ?? 'visible'
        })
      }

      const outerContainer = {
        tagName: 'DIV',
        scrollTop: 0,
        scrollLeft: 0,
        scrollHeight: 2000,
        clientHeight: 500,
        scrollWidth: 400,
        clientWidth: 400,
        parentElement: null,
        getBoundingClientRect: () => ({ top: 0, bottom: 500, left: 0, right: 400, width: 400, height: 500 })
      }
      const nestedExpandedMsg = {
        tagName: 'DIV',
        __overflowY: 'auto',
        scrollTop: 0,
        scrollLeft: 0,
        scrollHeight: 1200,
        clientHeight: 300,
        scrollWidth: 380,
        clientWidth: 380,
        parentElement: outerContainer,
        getBoundingClientRect: () => ({ top: 50, bottom: 350, left: 10, right: 390, width: 380, height: 300 })
      }
      const textNode = {
        nodeType: 3,
        parentElement: nestedExpandedMsg
      }
      const fakeRange = {
        startContainer: textNode,
        getBoundingClientRect: () => ({
          top: 900 - nestedExpandedMsg.scrollTop,
          bottom: 920 - nestedExpandedMsg.scrollTop,
          left: 20,
          right: 120,
          width: 100,
          height: 20
        })
      } as unknown as Range

      const scrolled = scrollSearchRangeIntoView(
        outerContainer as unknown as HTMLElement,
        fakeRange,
        { forceCenter: true }
      )
      expect(scrolled).toBe(true)
      expect(nestedExpandedMsg.scrollTop).toBeGreaterThan(500)
    } finally {
      if (origNode === undefined) delete (globalThis as { Node?: unknown }).Node
      else (globalThis as { Node?: unknown }).Node = origNode
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = origWindow
    }
  })

  it('R2-P0-A: aborting during ensureSession prevents superseded Turn 1 from executing after Turn 2 arrives', async () => {
    const adapter = new AgyAcpAdapter()
    const sentPrompts: string[] = []
    let resolveEnsure!: () => void
    const ensureGate = new Promise<void>((r) => {
      resolveEnsure = r
    })

    const fakeRuntime = {
      sessionId: 's-race',
      cwd: process.cwd(),
      client: {
        isRunning: () => true,
        request: vi.fn(async (_method: string, params: { prompt?: Array<{ text?: string }> }) => {
          sentPrompts.push(params.prompt?.[0]?.text ?? '')
          return { stopReason: 'end_turn' }
        }),
        notify: vi.fn(),
        watchTurn: vi.fn(),
        stopHeartbeat: vi.fn(),
        kill: vi.fn(async () => {})
      },
      externalSessionId: 'ext-race',
      mode: 'auto',
      turboProcess: false,
      supportsLoadSession: false,
      supportsAutoReview: false,
      supportsNativeFork: false,
      models: [],
      confirmedModel: null,
      confirmedThoughtLevel: null,
      callbacks: { onEvent: () => {} },
      terminalErrorEmitted: false,
      hasActiveTurn: false,
      activeTurnForceApproval: false,
      approvals: new Map()
    }

    vi.spyOn(adapter, 'ensureSession').mockImplementation(async () => {
      await ensureGate
      ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s-race', fakeRuntime)
      return 'ext-race'
    })

    const cb1Events: unknown[] = []
    const cb2Events: unknown[] = []
    const turn1 = adapter.sendPrompt(
      { sessionId: 's-race', cwd: process.cwd(), mode: 'auto', text: 'aborted-turn-1' },
      { onEvent: (_sid, ev) => cb1Events.push(ev) }
    )
    // Abort while ensureSession is still pending (sessions map has no runtime yet)
    await adapter.abortTurn('s-race')

    // Turn 2 arrives before ensureSession resolves
    const turn2 = adapter.sendPrompt(
      { sessionId: 's-race', cwd: process.cwd(), mode: 'auto', text: 'live-turn-2' },
      { onEvent: (_sid, ev) => cb2Events.push(ev) }
    )

    resolveEnsure()
    await Promise.all([turn1, turn2])

    // Only Turn 2 should have executed; aborted Turn 1 must never send its prompt or hijack callbacks
    expect(sentPrompts).toEqual(['live-turn-2'])
    expect(cb1Events).toHaveLength(0)
    expect(cb2Events.some((e) => (e as { type?: string }).type === 'turn.completed')).toBe(true)
    await adapter.disposeAll()
  })

  it('R2-P0-B: executePrompt rejects new prompts while abortTurn is still in flight even after Turn 1 settles', async () => {
    const sandbox = makeTempDir('pb-r2-p0-b-')
    const projDir = path.join(sandbox, 'proj')
    fs.mkdirSync(projDir, { recursive: true })

    let releaseTurn1!: () => void
    let releaseAbort!: () => void
    let markStarted!: () => void
    const started = new Promise<void>((r) => {
      markStarted = r
    })

    const fakeAdapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession() {
        return 'ext-1'
      },
      async sendPrompt(_params, _callbacks) {
        markStarted()
        await new Promise<void>((r) => {
          releaseTurn1 = r
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {
        // Simulate Turn 1 settling immediately while abortTurn is still awaiting cleanup
        releaseTurn1()
        await new Promise<void>((r) => {
          releaseAbort = r
        })
      },
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: path.join(sandbox, 'data'),
      inMemoryDb: true,
      adapters: { agy: fakeAdapter }
    })
    cores.push(core)
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'auto' })

    await core.startPromptAsync({ sessionId: sess.id, text: 'turn 1' })
    await started

    const abortPromise = core.abortTurn(sess.id)
    // Wait a tick so Turn 1's sendPrompt settles and deletes itself from activeTurns while abortTurn is still running
    await new Promise((r) => setTimeout(r, 20))

    await expect(core.sendPrompt({ sessionId: sess.id, text: 'turn 2 mid-abort' })).rejects.toThrow(
      /正在中止上一回合/
    )

    releaseAbort()
    await abortPromise
  })

  it('R2-P0-C & P1: preserves partial stream on error+loadSession failure and ignores stale loadSession rejections', async () => {
    let loadAttempt = 0
    let rejectFirstLoad!: (err: Error) => void
    const persisted: ChatMessage[] = [
      { id: 'm-ok', sessionId: 's1', role: 'assistant', content: 'authoritative reply', createdAt: 3000 }
    ]

    const store = createChatStore({
      transport: {
        getSessionMessages: async () => {
          loadAttempt += 1
          if (loadAttempt === 1) {
            throw new Error('err-sync-down')
          }
          if (loadAttempt === 2) {
            return new Promise<ChatMessage[]>((_res, rej) => {
              rejectFirstLoad = rej
            })
          }
          return persisted
        },
        getSessionRuntime: async () => ({
          sessionId: 's1',
          engine: 'agy',
          status: 'idle',
          models: [],
          pendingApprovals: [],
          hasActiveTurn: false,
          externalSessionId: null,
          rateLimit: undefined,
          recoverableError: null
        }),
        getSessionUsageSummary: async () => ({
          sessionId: 's1',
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
        setSessionMode: async () => ({} as Session),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => ({
          sessionId: 's1',
          engine: 'agy',
          status: 'idle',
          models: [],
          pendingApprovals: [],
          hasActiveTurn: false,
          externalSessionId: null,
          rateLimit: undefined,
          recoverableError: null
        }),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })

    // Case 1: error event clears streaming, loadSession fails -> partial output is preserved
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1000,
      event: { type: 'turn.started', turnId: 't-err' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 1100,
      event: { type: 'text.delta', text: 'partial before crash' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 3,
      timestamp: 1200,
      event: { type: 'error', fatal: false, message: 'rate limit' }
    })

    await vi.waitFor(() => {
      expect(store.getState().sessionLoadErrorBySession['s1']).toContain('err-sync-down')
    })
    expect(
      (store.getState().messagesBySession['s1'] ?? []).some((m) => m.content === 'partial before crash')
    ).toBe(true)

    // Case 2: turn.completed starts loadAttempt #2 (pending), then manual loadSession (#3) succeeds first;
    // when #2 later rejects, it MUST NOT overwrite state or append duplicate fallback message.
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 4,
      timestamp: 2000,
      event: { type: 'turn.started', turnId: 't-2' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 5,
      timestamp: 2100,
      event: { type: 'text.delta', text: 'stale snapshot text' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 6,
      timestamp: 2200,
      event: { type: 'turn.completed', turnId: 't-2', stopReason: 'end_turn' }
    })
    await store.getState().loadSession('s1')
    expect(store.getState().messagesBySession['s1']).toEqual(persisted)
    expect(store.getState().sessionLoadErrorBySession['s1']).toBeNull()

    rejectFirstLoad(new Error('stale rejection'))
    await new Promise((r) => setTimeout(r, 20))
    expect(store.getState().messagesBySession['s1']).toEqual(persisted)
    expect(store.getState().sessionLoadErrorBySession['s1']).toBeNull()
  })

  it('R2-P1 (security): strips renamed sensitive oldRelPath in getVcsCommitDiff and blocks implicit worktree fork when allowRemoteWorktree=false', async () => {
    const sandbox = makeTempDir('pb-r2-p1-sec-')
    const repoDir = path.join(sandbox, 'repo')
    const wtRoot = path.join(sandbox, 'worktrees')
    initGitRepo(repoDir)
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=leak-me\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'ok.txt'), 'hello\n', 'utf8')
    gitCommitAll(repoDir, 'commit secret')

    // Rename .env -> .env.example in a subsequent commit
    execFileSync('git', ['mv', '.env', '.env.example'], { cwd: repoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'ok.txt'), 'hello v2\n', 'utf8')
    gitCommitAll(repoDir, 'rename env to example')

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'RenameSec', rootPath: repoDir })
    core.updateSettings({
      worktreeRootDir: wtRoot,
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        allowRemoteWorktree: false
      }
    })
    const wtSess = await core.createSession({
      projectId: project.id,
      title: 'Host WT Session',
      worktree: { mode: 'create', branch: 'feat/host-only-wt' }
    })
    core.messageStore.appendMessage(wtSess.id, {
      id: 'm-wt-u1',
      sessionId: wtSess.id,
      role: 'user',
      content: 'hi',
      createdAt: Date.now()
    })

    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWs(core, status.port!, 'mobile-pwa')
    try {
      const commitDiff = await client.rpc('getVcsCommitDiff', [project.id, 'HEAD'])
      expect(commitDiff.ok).toBe(true)
      const diffs = (commitDiff.ok ? commitDiff.data : []) as VcsFileDiff[]
      expect(diffs.some((d) => d.relPath === '.env.example')).toBe(false)
      expect(diffs.some((d) => d.relPath === 'ok.txt')).toBe(true)

      // Implicit worktree inheritance on fork MUST be denied when allowRemoteWorktree is false
      const forkDeny = await client.rpc('forkSessionFromMessage', [
        { sourceSessionId: wtSess.id, upToMessageId: 'm-wt-u1' }
      ])
      expect(forkDeny.ok).toBe(false)
      expect(!forkDeny.ok && forkDeny.code).toBe('REMOTE_POLICY_DENIED')
    } finally {
      await client.close()
    }
  })

  it('R3-P0-1: SessionMessageStore preserves restored sync ops across a failed reconcile onto the next async write', async () => {
    const sandbox = makeTempDir('pb-r3-p0-1-')
    const paths = createPatchbayPaths(sandbox)
    const store = new SessionMessageStore(paths)
    const sid = 'sess-reconcile-retry'
    paths.ensureSessionDirs(sid)

    const mA: ChatMessage = { id: 'mA', sessionId: sid, role: 'user', content: 'A', createdAt: 1 }
    const mSync: ChatMessage = { id: 'mSync', sessionId: sid, role: 'assistant', content: 'SYNC', createdAt: 2 }
    const mB: ChatMessage = { id: 'mB', sessionId: sid, role: 'user', content: 'B', createdAt: 3 }

    const origRename = fs.promises.rename.bind(fs.promises)
    let renameCalls = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameCalls += 1
      if (renameCalls === 1) {
        // Sync write arrives right before primary async rename overwrites disk
        store.appendMessage(sid, mSync)
        return origRename(oldPath, newPath)
      }
      if (renameCalls === 2) {
        // Reconcile write fails transiently
        throw new Error('EIO: simulated reconcile failure')
      }
      return origRename(oldPath, newPath)
    })

    await expect(store.appendMessageAsync(sid, mA)).rejects.toThrow(/simulated reconcile failure/)

    // Next async write MUST NOT wipe the restored pendingSyncMessageOps entry for mSync
    await store.appendMessageAsync(sid, mB)
    const finalIds = store.readMessages(sid).map((m) => m.id)
    expect(finalIds).toContain('mA')
    expect(finalIds).toContain('mSync')
    expect(finalIds).toContain('mB')
  })

  it('R3-P0-2: external closeSession during Agy pre-prompt setup throws instead of silently returning and leaking activeTurns', async () => {
    const sandbox = makeTempDir('pb-r3-p0-2-')
    const projDir = path.join(sandbox, 'proj')
    fs.mkdirSync(projDir, { recursive: true })

    const adapter = new AgyAcpAdapter()
    const fakeRuntime = {
      sessionId: '',
      cwd: projDir,
      client: {
        isRunning: () => true,
        request: vi.fn(async (method: string) => {
          if (method === 'session/set_model') {
            // Simulate external closeSession occurring while pre-prompt applyModel is awaiting
            await adapter.closeSession(fakeRuntime.sessionId)
            throw new Error('Client killed')
          }
          return { stopReason: 'end_turn' }
        }),
        notify: vi.fn(),
        respond: vi.fn(),
        watchTurn: vi.fn(),
        stopHeartbeat: vi.fn(),
        kill: vi.fn(async () => {})
      },
      externalSessionId: 'ext-r3-close',
      mode: 'auto',
      turboProcess: false,
      supportsLoadSession: false,
      supportsAutoReview: false,
      supportsNativeFork: false,
      models: [{ id: 'm-new', name: 'M New' }],
      confirmedModel: 'm-old',
      confirmedThoughtLevel: null,
      callbacks: { onEvent: () => {} },
      terminalErrorEmitted: false,
      hasActiveTurn: false,
      activeTurnForceApproval: false,
      approvals: new Map()
    }
    vi.spyOn(adapter, 'ensureSession').mockImplementation(async (p) => {
      fakeRuntime.sessionId = p.sessionId
      ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set(p.sessionId, fakeRuntime)
      return 'ext-r3-close'
    })

    const core = new PatchbayCore({
      dataRoot: path.join(sandbox, 'data'),
      inMemoryDb: true,
      adapters: { agy: adapter }
    })
    cores.push(core)
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'auto', model: 'm-new' })

    await expect(core.sendPrompt({ sessionId: sess.id, text: 'closed mid-setup' })).rejects.toThrow(
      /closed during prompt execution/i
    )
    expect(core.getSessionRuntime(sess.id).hasActiveTurn).toBe(false)
    expect(core.repo.getSession(sess.id)?.status).not.toBe('running')
  })

  it('R3-P0-3: AgyAcpAdapter superseded Prompt #1 catch/finally does not clear Prompt #2 active state or kill its process', async () => {
    const adapter = new AgyAcpAdapter()
    let rejectPrompt1!: (err: Error) => void
    let resolvePrompt2!: (val: { stopReason: string }) => void
    let reqCount = 0
    const killSpy = vi.fn(async () => {})
    const stopHeartbeatSpy = vi.fn()
    const respondSpy = vi.fn()

    const fakeRuntime = {
      sessionId: 's-agy-r3',
      cwd: process.cwd(),
      client: {
        isRunning: () => true,
        request: vi.fn((method: string) => {
          if (method === 'session/prompt') {
            reqCount += 1
            if (reqCount === 1) {
              return new Promise((_res, rej) => {
                rejectPrompt1 = rej
              })
            }
            return new Promise((res) => {
              resolvePrompt2 = res as (val: { stopReason: string }) => void
            })
          }
          return Promise.resolve({})
        }),
        notify: vi.fn(),
        respond: respondSpy,
        watchTurn: vi.fn(),
        stopHeartbeat: stopHeartbeatSpy,
        kill: killSpy
      },
      externalSessionId: 'ext-agy-r3',
      mode: 'auto',
      turboProcess: false,
      supportsLoadSession: false,
      supportsAutoReview: false,
      supportsNativeFork: false,
      models: [],
      confirmedModel: null,
      confirmedThoughtLevel: null,
      callbacks: { onEvent: () => {} },
      terminalErrorEmitted: false,
      hasActiveTurn: false,
      activeTurnForceApproval: false,
      approvals: new Map<string, { rpcId: number; options: unknown[] }>()
    }

    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s-agy-r3', fakeRuntime)
    vi.spyOn(adapter, 'ensureSession').mockResolvedValue('ext-agy-r3')

    const p1 = adapter.sendPrompt(
      { sessionId: 's-agy-r3', cwd: process.cwd(), mode: 'auto', text: 'turn 1' },
      { onEvent: () => {} }
    )
    await vi.waitFor(() => expect(reqCount).toBe(1))
    await adapter.abortTurn('s-agy-r3')

    const p2Events: unknown[] = []
    const p2 = adapter.sendPrompt(
      { sessionId: 's-agy-r3', cwd: process.cwd(), mode: 'auto', text: 'turn 2', forceApproval: true },
      { onEvent: (_sid, ev) => p2Events.push(ev) }
    )
    await vi.waitFor(() => expect(reqCount).toBe(2))
    // Attach an approval owned by Prompt #2
    fakeRuntime.approvals.set('apr-p2', { rpcId: 99, options: [] })

    // Prompt #1 fails with a retireSession-class error after Prompt #2 is live
    rejectPrompt1(new Error('session not found'))
    await p1

    // Prompt #2's state, approval, heartbeat, and process MUST remain untouched
    expect(fakeRuntime.hasActiveTurn).toBe(true)
    expect(fakeRuntime.activeTurnForceApproval).toBe(true)
    expect(fakeRuntime.approvals.has('apr-p2')).toBe(true)
    expect(stopHeartbeatSpy).not.toHaveBeenCalled()
    expect(killSpy).not.toHaveBeenCalled()

    resolvePrompt2({ stopReason: 'end_turn' })
    await p2
    expect(p2Events.some((e) => (e as { type?: string }).type === 'turn.completed')).toBe(true)
    await adapter.disposeAll()
  })

  it('R3-P0-4: CodexAppServerAdapter quarantines stale turn/start & turn/completed so Prompt #1 never aborts or completes Prompt #2', async () => {
    const adapter = new CodexAppServerAdapter()
    let resolveStart1!: (val: unknown) => void
    let resolveStart2!: (val: unknown) => void
    let startCount = 0
    const interruptedTurnIds: string[] = []

    const fakeRuntime = {
      terminalErrorEmitted: false,
      sessionId: 's-cdx-r3',
      cwd: process.cwd(),
      client: {
        isRunning: () => true,
        request: vi.fn((method: string, params: Record<string, unknown>) => {
          if (method === 'turn/start') {
            startCount += 1
            if (startCount === 1) {
              return new Promise((res) => {
                resolveStart1 = res
              })
            }
            return new Promise((res) => {
              resolveStart2 = res
            })
          }
          if (method === 'turn/interrupt') {
            interruptedTurnIds.push(String(params.turnId))
            return Promise.resolve({})
          }
          return Promise.resolve({})
        }),
        respond: vi.fn(),
        watchTurn: vi.fn(),
        stopHeartbeat: vi.fn(),
        kill: vi.fn(async () => {})
      },
      threadId: 'th-r3',
      mode: 'auto' as const,
      confirmedModel: null,
      activeTurnModel: null,
      activeTurnId: null as string | null,
      usageTracker: {
        onTurnStarting: vi.fn(),
        onTurnStarted: vi.fn(),
        onTurnCompleted: vi.fn(() => undefined),
        onTurnEndedWithoutCompletion: vi.fn()
      },
      callbacks: { onEvent: () => {} },
      approvals: new Map(),
      pendingUserInputs: new Map()
    }

    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s-cdx-r3', fakeRuntime)
    vi.spyOn(adapter, 'ensureSession').mockResolvedValue('th-r3')

    const p1 = adapter.sendPrompt(
      { sessionId: 's-cdx-r3', cwd: process.cwd(), mode: 'auto', text: 'codex turn 1' },
      { onEvent: () => {} }
    )
    await vi.waitFor(() => expect(startCount).toBe(1))
    await adapter.abortTurn('s-cdx-r3')

    const p2Events: unknown[] = []
    let p2Done = false
    const p2 = adapter
      .sendPrompt(
        { sessionId: 's-cdx-r3', cwd: process.cwd(), mode: 'auto', text: 'codex turn 2' },
        { onEvent: (_sid, ev) => p2Events.push(ev) }
      )
      .then(() => {
        p2Done = true
      })
    await vi.waitFor(() => expect(startCount).toBe(2))

    // Stale turn/start #1 resolves first -> must only interrupt turn-1, never abort or claim turn-2
    resolveStart1({ turn: { id: 'turn-1' } })
    await p1
    await vi.waitFor(() => expect(interruptedTurnIds).toEqual(['turn-1']))

    // Prompt #2's turn/start resolves -> activeTurnId becomes turn-2
    resolveStart2({ turn: { id: 'turn-2' } })
    await vi.waitFor(() => expect(fakeRuntime.activeTurnId).toBe('turn-2'))

    // Stale turn/completed for turn-1 arrives -> MUST be ignored and MUST NOT complete Prompt #2
    const handleNotif = (
      adapter as unknown as {
        handleNotification: (rt: unknown, method: string, params: unknown) => void
      }
    ).handleNotification.bind(adapter)
    handleNotif(fakeRuntime, 'turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } })
    await new Promise((r) => setTimeout(r, 15))
    expect(p2Done).toBe(false)
    expect(fakeRuntime.activeTurnId).toBe('turn-2')

    // Real turn/completed for turn-2 completes Prompt #2 cleanly
    handleNotif(fakeRuntime, 'turn/completed', { turn: { id: 'turn-2', status: 'completed' } })
    await p2
    expect(p2Done).toBe(true)
    expect(p2Events.some((e) => (e as { type?: string; turnId?: string }).type === 'turn.completed' && (e as { turnId?: string }).turnId === 'turn-2')).toBe(true)
    await adapter.disposeAll()
  })

  it('R4-P0-1: appendMessageAsync does not lose appended message when sync saveMessages runs during ensureSessionDirsAsync', async () => {
    const sandbox = makeTempDir('pb-r4-p0-1-')
    const paths = createPatchbayPaths(sandbox)
    const store = new SessionMessageStore(paths)
    const sid = 'sess-r4-p0-1'
    paths.ensureSessionDirs(sid)

    const mA: ChatMessage = { id: 'mA', sessionId: sid, role: 'user', content: 'A', createdAt: 1 }
    const mB: ChatMessage = { id: 'mB', sessionId: sid, role: 'assistant', content: 'B', createdAt: 2 }

    const origMkdir = fs.promises.mkdir.bind(fs.promises)
    let injected = false
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (dirPath, opts) => {
      const res = await origMkdir(dirPath, opts)
      if (!injected && String(dirPath).includes(sid)) {
        injected = true
        store.saveMessages(sid, [mA])
      }
      return res
    })

    const out = await store.appendMessageAsync(sid, mB)
    expect(out.map((m) => m.id)).toEqual(['mA', 'mB'])
    expect(store.readMessages(sid).map((m) => m.id)).toEqual(['mA', 'mB'])
  })

  it('R4-P0-2: failed reconcile sync ops do not resurrect after a subsequent unlocked sync saveMessages([])', async () => {
    const sandbox = makeTempDir('pb-r4-p0-2-')
    const paths = createPatchbayPaths(sandbox)
    const store = new SessionMessageStore(paths)
    const sid = 'sess-r4-p0-2'
    paths.ensureSessionDirs(sid)

    const mA: ChatMessage = { id: 'mA', sessionId: sid, role: 'user', content: 'A', createdAt: 1 }
    const mB: ChatMessage = { id: 'mB', sessionId: sid, role: 'assistant', content: 'B-old', createdAt: 2 }
    const mD: ChatMessage = { id: 'mD', sessionId: sid, role: 'user', content: 'D-new', createdAt: 3 }

    const origRename = fs.promises.rename.bind(fs.promises)
    let renameCalls = 0
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameCalls += 1
      if (renameCalls === 1) {
        store.appendMessage(sid, mB)
        return origRename(oldPath, newPath)
      }
      if (renameCalls === 2) {
        throw new Error('EIO: reconcile fail')
      }
      return origRename(oldPath, newPath)
    })

    await expect(store.appendMessageAsync(sid, mA)).rejects.toThrow(/reconcile fail/)

    // Unlocked sync saveMessages([]) clears history — must NOT let mB resurrect on next async write!
    store.saveMessages(sid, [])
    await store.appendMessageAsync(sid, mD)
    expect(store.readMessages(sid).map((m) => m.id)).toEqual(['mD'])
  })

  it('R4-P0-3: CodexAppServerAdapter prevents stale turn/started notification from hijacking activeTurnId and hanging Prompt #2', async () => {
    const adapter = new CodexAppServerAdapter()
    let resolveStart1!: (val: unknown) => void
    let resolveStart2!: (val: unknown) => void
    let startCount = 0

    const fakeRuntime = {
      terminalErrorEmitted: false,
      sessionId: 's-cdx-r4',
      cwd: process.cwd(),
      client: {
        isRunning: () => true,
        request: vi.fn((method: string) => {
          if (method === 'turn/start') {
            startCount += 1
            if (startCount === 1) {
              return new Promise((res) => {
                resolveStart1 = res
              })
            }
            return new Promise((res) => {
              resolveStart2 = res
            })
          }
          return Promise.resolve({})
        }),
        respond: vi.fn(),
        watchTurn: vi.fn(),
        stopHeartbeat: vi.fn(),
        kill: vi.fn(async () => {})
      },
      threadId: 'th-r4',
      mode: 'auto' as const,
      confirmedModel: null,
      activeTurnModel: null,
      activeTurnId: null as string | null,
      usageTracker: {
        onTurnStarting: vi.fn(),
        onTurnStarted: vi.fn(),
        onTurnCompleted: vi.fn(() => undefined),
        onTurnEndedWithoutCompletion: vi.fn()
      },
      callbacks: { onEvent: () => {} },
      approvals: new Map(),
      pendingUserInputs: new Map()
    }

    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s-cdx-r4', fakeRuntime)
    vi.spyOn(adapter, 'ensureSession').mockResolvedValue('th-r4')

    const handleNotif = (
      adapter as unknown as {
        handleNotification: (rt: unknown, method: string, params: unknown) => void
      }
    ).handleNotification.bind(adapter)

    const p1 = adapter.sendPrompt(
      { sessionId: 's-cdx-r4', cwd: process.cwd(), mode: 'auto', text: 't1' },
      { onEvent: () => {} }
    )
    await vi.waitFor(() => expect(startCount).toBe(1))
    await adapter.abortTurn('s-cdx-r4')

    const p2Events: unknown[] = []
    const p2 = adapter.sendPrompt(
      { sessionId: 's-cdx-r4', cwd: process.cwd(), mode: 'auto', text: 't2' },
      { onEvent: (_sid, ev) => p2Events.push(ev) }
    )
    await vi.waitFor(() => expect(startCount).toBe(2))

    // Stale turn/started(turn-1) arrives BEFORE either turn/start RPC resolves!
    handleNotif(fakeRuntime, 'turn/started', { turn: { id: 'turn-1' } })
    // Must NOT hijack activeTurnId
    expect(fakeRuntime.activeTurnId).toBeNull()

    // Prompt #1's turn/start resolves -> quarantines turn-1
    resolveStart1({ turn: { id: 'turn-1' } })
    await p1

    // Prompt #2's turn/start resolves -> sets activeTurnId = turn-2
    resolveStart2({ turn: { id: 'turn-2' } })
    await vi.waitFor(() => expect(fakeRuntime.activeTurnId).toBe('turn-2'))

    // Stale turn/completed(turn-1) ignored, real turn/completed(turn-2) resolves Prompt #2 cleanly!
    handleNotif(fakeRuntime, 'turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } })
    handleNotif(fakeRuntime, 'turn/completed', { turn: { id: 'turn-2', status: 'completed' } })
    await p2
    expect(
      p2Events.some(
        (e) =>
          (e as { type?: string; turnId?: string }).type === 'turn.completed' &&
          (e as { turnId?: string }).turnId === 'turn-2'
      )
    ).toBe(true)
    await adapter.disposeAll()
  })
})

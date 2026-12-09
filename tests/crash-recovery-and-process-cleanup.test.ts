import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { IPty } from '@lydell/node-pty'
import type { UnifiedEvent } from '@shared/events'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { TerminalManager } from '@core/terminal/TerminalManager'
import { terminateProcessTree, terminateProcessTreeSync } from '@core/utils/processTree'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

// Real stdio framing with a scripted peer: no installed agent, shell or network.
class RpcPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 12345
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: JsonRpcMessage[] = []
  readonly prompt = deferred<JsonRpcMessage>()

  constructor(holdStart = false, failResume = false, holdInterrupt = false) {
    super()
    this.stdin.on('data', (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as JsonRpcMessage
      this.requests.push(msg)
      if (msg.method === 'turn/start' || msg.method === 'session/prompt') {
        this.prompt.resolve(msg)
        if (msg.method === 'turn/start' && !holdStart) this.reply(msg, { turn: { id: 'turn' } })
      } else if (holdInterrupt && msg.method === 'turn/interrupt') {
        return
      } else if (failResume && (msg.method === 'session/load' || msg.method === 'thread/resume')) {
        this.send({ id: msg.id, error: { message: 'resume refused' } })
      } else if (msg.id !== undefined && msg.method) {
        this.reply(msg, { sessionId: 'external-1', thread: { id: 'external-1' } })
      }
    })
  }

  send(message: JsonRpcMessage): void {
    this.stdout.write(JSON.stringify(message) + '\n')
  }

  reply(request: JsonRpcMessage, result: unknown): void {
    this.send({ id: request.id, result })
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code
    this.emit('exit', code, signal)
  }

  kill = vi.fn(() => {
    this.exit(null, 'SIGKILL')
    return true
  })
}

const params = { sessionId: 's', cwd: os.tmpdir(), text: 'hello', mode: 'approve-edits' as const }

function fixture(engine: 'agy' | 'codex', holdStart = false) {
  const child = new RpcPeer(holdStart)
  const kill = vi.fn(async (_pid, fallback) => { fallback() })
  const killSync = vi.fn((_pid, fallback) => { fallback() })
  const options = {
    heartbeatTimeoutMs: 80, heartbeatCheckIntervalMs: 10,
    clientOptions: { spawnFn: () => child, killProcessTree: kill, killProcessTreeSync: killSync }
  }
  const adapter = engine === 'agy' ? new AgyAcpAdapter(options) : new CodexAppServerAdapter(options)
  const events: UnifiedEvent[] = []
  const callbacks = { onEvent: (_sid: string, event: UnifiedEvent) => { events.push(event) } }
  const errors = () => events.filter((event) => event.type === 'error')
  async function start() {
    const outcome = adapter.sendPrompt(params, callbacks).then(() => 'completed', (err: Error) => err)
    await child.prompt.promise
    return { outcome }
  }
  onTestFinished(() => adapter.disposeAll())
  return { adapter, child, errors, start, callbacks, events, kill, killSync }
}

afterEach(() => vi.useRealTimers())

it('R1-11 interrupts Codex when the delayed start acknowledgement first reveals its turn ID', async () => {
  const { child, adapter, start } = fixture('codex', true)
  const { outcome } = await start()
  await adapter.abortTurn('s')
  child.reply(await child.prompt.promise, { turn: { id: 'delayed' } })
  await vi.waitFor(() => expect(child.requests).toContainEqual(expect.objectContaining({
    method: 'turn/interrupt', params: { threadId: 'external-1', turnId: 'delayed' }
  })))
  child.send({ method: 'turn/completed', params: { turn: { id: 'delayed', status: 'interrupted' } } })
  await outcome
})

it('R1-07 cancels allow when ACP offers only persistent authorization', async () => {
  const { child, adapter, callbacks, events } = fixture('agy')
  await adapter.ensureSession(params, callbacks)
  child.send({ id: 245, method: 'session/request_permission', params: { toolCall: { title: 'permission' },
    options: [{ kind: 'allow_always', optionId: 'allow_always' }, { kind: 'allow_once', optionId: 'allowAll' }] } })
  const request = events.find(e => e.type === 'approval.request')
  if (request?.type !== 'approval.request') throw new Error('missing approval')
  expect(request.summary).toContain('一次性')
  await adapter.respondApproval('s', request.requestId, 'allow')
  expect(child.requests).toContainEqual(expect.objectContaining({ id: 245, result: { outcome: { outcome: 'cancelled' } } }))
  expect(events.some(e => e.type === 'warning' && e.message.includes('已取消'))).toBe(true)
})

describe.each(['agy', 'codex'] as const)('%s RPC process lifecycle', (engine) => {
  it.each([[1, null], [null, engine === 'agy' ? 'SIGKILL' : 'SIGTERM'], [0, null]] as const)(
    'reports exit (%s, %s) exactly once during a turn', async (code, signal) => {
      const { child, start, errors } = fixture(engine, code === 1)
      const { outcome } = await start()
      child.stderr.write('omit-old-line\nrecent-one\nrecent-two' + 'x'.repeat(2000) + '\n')
      child.exit(code, signal)
      expect(await outcome).toBeInstanceOf(Error)
      expect(errors()).toEqual([expect.objectContaining({
        code: 'process-exited', fatal: true, recoverable: true,
        message: expect.stringContaining(`code=${code}, signal=${signal}`)
      })])
      expect(errors()[0].message).toContain('recent-one | recent-two')
      expect(errors()[0].message).not.toContain('omit-old-line')
      expect(errors()[0].message.length).toBeLessThan(500)
    }
  )

  it('rejects an active turn without a crash report on intentional close', async () => {
    const { adapter, start, errors, kill, child } = fixture(engine)
    const { outcome } = await start()
    await adapter.closeSession(params.sessionId)
    expect(await outcome).toBeInstanceOf(Error)
    expect(kill).toHaveBeenCalledWith(child.pid, expect.any(Function))
    expect(errors()).toEqual([])
  })

  it('does not time out idle sessions or report a clean idle exit', async () => {
    vi.useFakeTimers()
    const { adapter, callbacks, child, errors, kill } = fixture(engine)
    await adapter.ensureSession(params, callbacks)
    await vi.advanceTimersByTimeAsync(1000)
    child.exit(0)
    expect(kill).not.toHaveBeenCalled()
    expect(errors()).toEqual([])
  })

  it('reports a startup crash even before the external session ID is available', async () => {
    const { adapter, callbacks, child, errors } = fixture(engine)
    const starting = adapter.ensureSession(params, callbacks)
    child.exit(2)
    await expect(starting).rejects.toThrow()
    expect(errors()).toEqual([expect.objectContaining({ code: 'process-exited', recoverable: true })])
  })

  it('resets the activity window on stderr, then kills a silent turn exactly once', async () => {
    vi.useFakeTimers()
    const { child, start, errors, kill } = fixture(engine)
    const { outcome } = await start()
    await vi.advanceTimersByTimeAsync(70)
    child.stderr.write('still working\n')
    await vi.advanceTimersByTimeAsync(70)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20)
    expect(await outcome).toBeInstanceOf(Error)
    expect(kill).toHaveBeenCalledWith(child.pid, expect.any(Function))
    expect(errors()).toEqual([expect.objectContaining({ code: 'heartbeat-timeout', recoverable: true, fatal: true })])
  })

  it('suspends the heartbeat for approval and gives the reply a fresh window', async () => {
    vi.useFakeTimers()
    const { adapter, child, start, events, errors, kill } = fixture(engine)
    const { outcome } = await start()
    child.send({ id: 800, method: engine === 'agy' ? 'session/request_permission' : 'item/fileChange/requestApproval' })
    const approval = events.find((event) => event.type === 'approval.request')
    expect(approval).toBeDefined()
    await vi.advanceTimersByTimeAsync(310_000)
    await adapter.respondApproval(params.sessionId, approval!.requestId, 'deny')
    await vi.advanceTimersByTimeAsync(70)
    expect(errors()).toEqual([])
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20)
    expect(await outcome).toBeInstanceOf(Error)
    expect(errors().map((event) => event.code)).toEqual(['heartbeat-timeout'])
  })

  it('does not force-kill long silent turns by default when heartbeatTimeoutMs is unset', async () => {
    vi.useFakeTimers()
    const child = new RpcPeer()
    const kill = vi.fn(async (_pid, fallback) => { fallback() })
    const killSync = vi.fn((_pid, fallback) => { fallback() })
    const options = {
      clientOptions: { spawnFn: () => child, killProcessTree: kill, killProcessTreeSync: killSync }
    }
    const adapter = engine === 'agy' ? new AgyAcpAdapter(options) : new CodexAppServerAdapter(options)
    onTestFinished(() => adapter.disposeAll())
    const events: UnifiedEvent[] = []
    const callbacks = { onEvent: (_sid: string, event: UnifiedEvent) => { events.push(event) } }

    const outcome = adapter.sendPrompt(params, callbacks).then(() => 'completed', (err: Error) => err)
    const promptReq = await child.prompt.promise
    await vi.advanceTimersByTimeAsync(600_000)

    expect(kill).not.toHaveBeenCalled()
    expect(events.filter((event) => event.type === 'error')).toEqual([])

    if (engine === 'agy') {
      child.reply(promptReq, { stopReason: 'end_turn' })
    } else {
      child.send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } })
    }
    expect(await outcome).toBe('completed')
  })

  it('emergency cleanup retires the session and kills its PID synchronously', async () => {
    const { adapter, child, start, errors, killSync } = fixture(engine)
    const { outcome } = await start()
    adapter.disposeAllSync()
    adapter.disposeAllSync()
    expect(killSync).toHaveBeenCalledTimes(1)
    expect(killSync).toHaveBeenCalledWith(child.pid, expect.any(Function))
    expect(await outcome).toBeInstanceOf(Error)
    expect(errors()).toEqual([])
  })
})

it('bounds Codex turn/interrupt RPC timeout when the child is unresponsive', async () => {
  vi.useFakeTimers()
  const child = new RpcPeer(false, false, true)
  const adapter = new CodexAppServerAdapter({
    clientOptions: {
      spawnFn: () => child,
      killProcessTree: async (_pid, fallback) => { fallback?.() },
      killProcessTreeSync: (_pid, fallback) => { fallback?.() }
    }
  })
  onTestFinished(() => adapter.disposeAll())
  const callbacks = { onEvent: () => {} }
  const turnOutcome = adapter.sendPrompt(params, callbacks).then(() => 'completed', (err: Error) => err)
  await child.prompt.promise

  let abortSettled = false
  const abortPromise = adapter.abortTurn(params.sessionId).then(() => {
    abortSettled = true
  })
  await vi.advanceTimersByTimeAsync(5_000)
  await abortPromise
  expect(abortSettled).toBe(true)

  child.send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'interrupted' } } })
  expect(await turnOutcome).toBe('completed')
})

function createCore(options: ConstructorParameters<typeof PatchbayCore>[0] = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-recovery-'))
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-project-'))
  const core = new PatchbayCore({ dataRoot: root, inMemoryDb: true, ...options })
  onTestFinished(async () => {
    await core.dispose()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(projectRoot, { recursive: true, force: true })
  })
  return { core, projectRoot }
}

describe('PatchbayCore recovery and shutdown', () => {
  it('recovers the original external session after a crash, including a failed first retry', async () => {
    const first = new RpcPeer()
    const failed = new RpcPeer(false, true)
    const resumed = new RpcPeer()
    const spawnFn = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(failed).mockReturnValueOnce(resumed)
    const agy = new AgyAcpAdapter({
      clientOptions: { spawnFn, killProcessTree: async (_pid, fallback) => fallback?.() }
    })
    const { core, projectRoot } = createCore({ adapters: { agy } })
    const project = core.createProject({ rootPath: projectRoot })
    const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    const sessionId = session.id
    const runtime = () => core.getSessionRuntime(sessionId)
    const meta = () => JSON.parse(fs.readFileSync(core.paths.sessionMetaPath(sessionId), 'utf8'))
    const interrupted = core.sendPrompt({ sessionId, text: 'first' }).catch((error: Error) => error)
    await first.prompt.promise
    first.send({ method: 'session/request_permission', id: 'approval' })
    expect(runtime().pendingApprovals).toHaveLength(1)
    await expect(core.resumeSession(sessionId)).rejects.toThrow(/进行中的回合/)
    first.exit(1)
    expect(await interrupted).toBeInstanceOf(Error)
    expect(runtime()).toMatchObject({
      pendingApprovals: [], recoverableError: { code: 'process-exited', recoverable: true }
    })
    expect(core.repo.getSession(sessionId)?.status).toBe('error')
    expect(meta().status).toBe('error')

    await expect(core.resumeSession(sessionId)).rejects.toThrow('resume refused')
    expect(failed.requests.map((msg) => msg.method)).not.toContain('session/new')
    expect(runtime().recoverableError?.message).toContain('resume refused')
    expect(core.repo.getSession(sessionId)?.status).toBe('error')
    const recovery = core.resumeSession(sessionId)
    const duplicate = core.resumeSession(sessionId)
    await expect(core.sendPrompt({ sessionId, text: 'too early' })).rejects.toThrow(/正在恢复/)
    await expect(recovery).resolves.toMatchObject({ recoverableError: null, pendingApprovals: [] })
    await expect(duplicate).resolves.toMatchObject({ recoverableError: null })
    expect(spawnFn).toHaveBeenCalledTimes(3)
    expect(resumed.requests.find((msg) => msg.method === 'session/load')?.params)
      .toMatchObject({ sessionId: 'external-1', cwd: projectRoot })
    expect(core.repo.getSession(sessionId)).toMatchObject({ status: 'idle', externalSessionId: 'external-1' })
    expect(meta()).toMatchObject({ status: 'idle', externalSessionId: 'external-1' })

    const next = core.sendPrompt({ sessionId, text: 'second' })
    resumed.reply(await resumed.prompt.promise, { stopReason: 'end_turn' })
    await next
    expect(core.repo.getSession(sessionId)?.status).toBe('completed-unread')
    expect(runtime().recoverableError).toBeNull()
    expect(fs.readdirSync(projectRoot)).toEqual([])
  })

  it('shares one disposal promise and waits for remaining modules after an adapter throws', async () => {
    const agy = new AgyAcpAdapter()
    const codex = new CodexAppServerAdapter()
    const terminals = new TerminalManager()
    const { core } = createCore({ adapters: { agy, codex }, terminals })
    const release = deferred<void>()
    const started = deferred<void>()
    const terminal = vi.spyOn(terminals, 'disposeAllAsync').mockImplementation(() => {
      started.resolve()
      return release.promise
    })
    const bad = vi.spyOn(agy, 'disposeAll').mockImplementation(() => { throw new Error('cleanup fault') })
    const other = vi.spyOn(codex, 'disposeAll')
    const database = vi.spyOn(core.database, 'close')
    const disposed = core.dispose()
    expect(core.dispose()).toBe(disposed)
    await started.promise
    expect(database).not.toHaveBeenCalled()
    release.resolve()
    await disposed
    await core.dispose()
    for (const spy of [bad, other, terminal, database]) expect(spy).toHaveBeenCalledTimes(1)
  })

  it('emergency cleanup synchronously visits PTY, exec, both RPC adapters and SQLite', async () => {
    const agy = new AgyAcpAdapter()
    const codex = new CodexAppServerAdapter()
    const { core } = createCore({ adapters: { agy, codex } })
    const spies = [
      vi.spyOn(core.terminals, 'disposeAllSync'),
      vi.spyOn(agy, 'disposeAllSync').mockImplementation(() => { throw new Error('fault') }),
      vi.spyOn(codex, 'disposeAllSync')
    ]
    const database = vi.spyOn(core.database, 'close')
    core.forceCleanupSync()
    for (const spy of spies) expect(spy).toHaveBeenCalledOnce()
    expect(database).toHaveBeenCalledOnce()
    await core.dispose()
    expect(database).toHaveBeenCalledOnce()
  })
})

describe('process and PTY tree cleanup', () => {
  it('retires PTYs immediately, waits for outstanding tree kills and has a sync path', async () => {
    let pid = 100
    const release = deferred<void>()
    const kill = vi.fn(() => release.promise)
    const killSync = vi.fn()
    const manager = new TerminalManager({
      spawnPty: () => ({ pid: ++pid, onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() } as unknown as IPty),
      killProcessTree: kill, killProcessTreeSync: killSync
    })
    const first = manager.create('p', os.tmpdir())
    manager.create('p', os.tmpdir())
    manager.close(first.terminalId)
    expect(manager.listByProject('p')).toHaveLength(1)
    const done = vi.fn()
    const disposing = manager.disposeAllAsync().then(done)
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    expect(manager.listByProject('p')).toEqual([])
    expect(kill.mock.calls).toEqual([[101, expect.any(Function)], [102, expect.any(Function)]])
    release.resolve()
    await disposing
    expect(() => manager.create('p', os.tmpdir())).toThrow(/已关闭/)

    const syncManager = new TerminalManager({
      spawnPty: () => ({ pid: ++pid, onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() } as unknown as IPty),
      killProcessTree: kill, killProcessTreeSync: killSync
    })
    syncManager.create('p', os.tmpdir())
    syncManager.disposeAllSync()
    expect(killSync.mock.calls).toEqual([[103, expect.any(Function)]])
    expect(syncManager.listByProject('p')).toEqual([])
  })

  it.each(['ok', 'nonzero', 'error', 'timeout'])('handles Windows taskkill result: %s', async (result) => {
    vi.useFakeTimers()
    const killer = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) })
    const spawnFn = vi.fn(() => killer)
    const fallback = vi.fn()
    const done = terminateProcessTree(75, fallback, { platform: 'win32', spawnFn, timeoutMs: 10 })
    expect(spawnFn).toHaveBeenCalledWith('taskkill', ['/PID', '75', '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    if (result === 'timeout') await vi.advanceTimersByTimeAsync(10)
    else if (result === 'error') killer.emit('error', new Error('spawn fault'))
    else killer.emit('exit', result === 'ok' ? 0 : 1)
    await done
    killer.emit('exit', 1)
    expect(fallback).toHaveBeenCalledTimes(result === 'ok' ? 0 : 1)
  })

  it('bounds synchronous taskkill and tolerates missing PIDs and already-dead handles', async () => {
    const fallback = vi.fn(() => { throw new Error('already dead') })
    const spawnSyncFn = vi.fn(() => ({ status: 1 }))
    terminateProcessTreeSync(75, fallback, { platform: 'win32', spawnSyncFn })
    expect(spawnSyncFn).toHaveBeenCalledWith('taskkill', ['/PID', '75', '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 2500
    })
    await terminateProcessTree(null, fallback)
    terminateProcessTreeSync(0, fallback)
    expect(fallback).toHaveBeenCalledTimes(3)
  })

  it('terminates an actual Node parent and its independently living child', async () => {
    const script = [
      "const { spawn } = require('node:child_process')",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })",
      "child.on('spawn', () => process.send(child.pid))",
      "process.on('SIGTERM', () => { if (child.exitCode !== null || child.signalCode) process.exit(); else child.once('exit', () => process.exit()) })",
      "setTimeout(() => process.exit(), 15000)"
    ].join('\n')
    const parent = spawn(process.execPath, ['-e', script], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    const alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
        throw err
      }
    }
    let childPid: number | undefined
    try {
      const [reported] = await once(parent, 'message', { signal: AbortSignal.timeout(4000) })
      expect(typeof reported).toBe('number')
      childPid = Number(reported)
      expect(alive(childPid)).toBe(true)
      await terminateProcessTree(parent.pid)
      const deadline = Date.now() + 3000
      while ((alive(parent.pid!) || alive(childPid)) && Date.now() < deadline) await delay(25)
      expect(alive(parent.pid!)).toBe(false)
      expect(alive(childPid)).toBe(false)
    } finally {
      if (childPid && alive(childPid)) process.kill(childPid, 'SIGKILL')
      if (parent.pid && alive(parent.pid)) parent.kill('SIGKILL')
    }
  }, 12_000)
})

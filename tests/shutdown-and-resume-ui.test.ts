import { describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import type { SessionRuntimeInfo, SessionUsageSummary } from '@shared/types'
import { ShutdownCoordinator } from '../src/main/lifecycle/ShutdownCoordinator'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('P3.1b Electron ShutdownCoordinator', () => {
  it('intercepts before-quit once, awaits async shutdown, then quits cleanly', async () => {
    const deferred = createDeferred()
    const shutdownAsync = vi.fn(() => deferred.promise)
    const forceCleanupSync = vi.fn()
    const quitApp = vi.fn()
    const exitProcess = vi.fn()

    const coordinator = new ShutdownCoordinator({
      shutdownAsync,
      forceCleanupSync,
      quitApp,
      exitProcess,
      timeoutMs: 200
    })

    const firstEvent = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuit(firstEvent)
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(shutdownAsync).toHaveBeenCalledTimes(1)
    expect(coordinator.isShuttingDown()).toBe(true)

    // will-quit while async shutdown is running should defer instead of crashing
    const willQuitWhileRunning = { preventDefault: vi.fn() }
    coordinator.handleWillQuit(willQuitWhileRunning)
    expect(willQuitWhileRunning.preventDefault).toHaveBeenCalledTimes(1)
    expect(forceCleanupSync).not.toHaveBeenCalled()

    deferred.resolve()
    await new Promise((r) => setTimeout(r, 20))

    expect(coordinator.isCompleted()).toBe(true)
    expect(quitApp).toHaveBeenCalledTimes(1)
    expect(forceCleanupSync).not.toHaveBeenCalled()

    // Second before-quit after completion must allow Electron to exit
    const secondEvent = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuit(secondEvent)
    expect(secondEvent.preventDefault).not.toHaveBeenCalled()

    // Process exit after completion is a no-op
    coordinator.handleProcessExit()
    expect(forceCleanupSync).not.toHaveBeenCalled()
  })

  it('triggers forceCleanupSync when async shutdown hangs past timeoutMs', async () => {
    const neverEnding = createDeferred()
    const forceCleanupSync = vi.fn()
    const quitApp = vi.fn()

    const coordinator = new ShutdownCoordinator({
      shutdownAsync: () => neverEnding.promise,
      forceCleanupSync,
      quitApp,
      exitProcess: vi.fn(),
      timeoutMs: 40
    })

    coordinator.handleBeforeQuit({ preventDefault: vi.fn() })
    await new Promise((r) => setTimeout(r, 90))

    expect(forceCleanupSync).toHaveBeenCalledTimes(1)
    expect(quitApp).toHaveBeenCalledTimes(1)
    expect(coordinator.isCompleted()).toBe(true)
  })

  it('runs forceCleanupSync directly on unexpected will-quit or process exit', () => {
    const forceCleanupSync = vi.fn()
    const coordinator = new ShutdownCoordinator({
      shutdownAsync: async () => {},
      forceCleanupSync,
      quitApp: vi.fn(),
      exitProcess: vi.fn(),
      timeoutMs: 100
    })

    coordinator.handleWillQuit({ preventDefault: vi.fn() })
    coordinator.handleProcessExit()
    expect(forceCleanupSync).toHaveBeenCalledTimes(1)
    expect(coordinator.isCompleted()).toBe(true)
  })

  it('handles SIGINT/SIGTERM gracefully and forces immediate sync cleanup on second signal', async () => {
    const deferred = createDeferred()
    const forceCleanupSync = vi.fn()
    const exitProcess = vi.fn()

    const coordinator = new ShutdownCoordinator({
      shutdownAsync: () => deferred.promise,
      forceCleanupSync,
      quitApp: vi.fn(),
      exitProcess,
      timeoutMs: 500
    })

    coordinator.handleSignal()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(forceCleanupSync).not.toHaveBeenCalled()

    // Second signal forces immediate sync cleanup + exit
    coordinator.handleSignal()
    expect(forceCleanupSync).toHaveBeenCalledTimes(1)
    expect(exitProcess).toHaveBeenCalledWith(0)
  })
})

describe('P3.1b ChatStore crash state & one-click resumeSession', () => {
  function makeDeps(overrides?: Partial<ChatStoreDeps['transport']>): {
    deps: ChatStoreDeps
    refreshWorkspace: ReturnType<typeof vi.fn>
    resumeSession: ReturnType<typeof vi.fn>
  } {
    const refreshWorkspace = vi.fn(async () => {})
    const defaultRuntime: SessionRuntimeInfo = {
      sessionId: 'sess-1',
      models: [{ id: 'model-a', label: 'Model A' }],
      pendingApprovals: [],
      recoverableError: null
    }
    const defaultUsage: SessionUsageSummary = {
      sessionId: 'sess-1',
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
    }
    const resumeSession = vi.fn(async () => defaultRuntime)
    const deps: ChatStoreDeps = {
      refreshWorkspace,
      transport: {
        getSessionMessages: vi.fn(async () => []),
        getSessionRuntime: vi.fn(async () => defaultRuntime),
        getSessionUsageSummary: vi.fn(async () => defaultUsage),
        sendPrompt: vi.fn(async () => {}),
        setSessionMode: vi.fn(async () => {
          throw new Error('unused')
        }),
        respondApproval: vi.fn(async () => {}),
        abortTurn: vi.fn(async () => {}),
        resumeSession,
        triggerCompact: vi.fn(async () => {}),
        ...overrides
      }
    }
    return { deps, refreshWorkspace, resumeSession }
  }

  it('records recoverable crash error, clears stale stream/approvals, and clears state on resumeSession', async () => {
    const { deps, refreshWorkspace, resumeSession } = makeDeps()
    const store = createChatStore(deps)

    // Start turn + pending approval
    const events: EventEnvelope[] = [
      { sessionId: 'sess-1', seq: 1, timestamp: 1000, event: { type: 'turn.started', turnId: 't1' } },
      {
        sessionId: 'sess-1',
        seq: 2,
        timestamp: 1010,
        event: {
          type: 'approval.request',
          requestId: 'apr-1',
          kind: 'command',
          summary: 'npm test',
          rawPayload: {}
        }
      },
      {
        sessionId: 'sess-1',
        seq: 3,
        timestamp: 1020,
        event: {
          type: 'error',
          code: 'process-exited',
          fatal: true,
          recoverable: true,
          message: 'agy 进程退出 (code=null, signal=SIGKILL)'
        }
      }
    ]
    for (const env of events) {
      store.getState().handleEnvelope(env)
    }

    const crashed = store.getState()
    expect(crashed.sendingBySession['sess-1']).toBe(false)
    expect(crashed.streamingBySession['sess-1']).toBeUndefined()
    expect(crashed.approvalsBySession['sess-1']).toEqual([])
    expect(crashed.recoverableErrorBySession['sess-1']).toMatchObject({
      code: 'process-exited',
      recoverable: true,
      message: 'agy 进程退出 (code=null, signal=SIGKILL)'
    })

    const ok = await store.getState().resumeSession('sess-1')
    expect(ok).toBe(true)
    expect(resumeSession).toHaveBeenCalledWith('sess-1')
    expect(refreshWorkspace).toHaveBeenCalled()

    const recovered = store.getState()
    expect(recovered.resumingBySession['sess-1']).toBe(false)
    expect(recovered.errorBySession['sess-1']).toBeNull()
    expect(recovered.recoverableErrorBySession['sess-1']).toBeNull()
    expect(recovered.modelsBySession['sess-1']).toHaveLength(1)
  })

  it('hydrates recoverableError from loadSession and keeps recoverable state if resume fails', async () => {
    const { deps } = makeDeps({
      getSessionRuntime: vi.fn(async () => ({
        sessionId: 'sess-1',
        models: [],
        pendingApprovals: [],
        recoverableError: {
          code: 'heartbeat-timeout' as const,
          recoverable: true,
          message: 'codex 心跳超时',
          occurredAt: 2000
        }
      })),
      resumeSession: vi.fn(async () => {
        throw new Error('CLI 启动失败：找不到可执行文件')
      })
    })
    const store = createChatStore(deps)

    await store.getState().loadSession('sess-1')
    expect(store.getState().recoverableErrorBySession['sess-1']?.code).toBe('heartbeat-timeout')
    expect(store.getState().errorBySession['sess-1']).toBe('codex 心跳超时')

    const ok = await store.getState().resumeSession('sess-1')
    expect(ok).toBe(false)
    expect(store.getState().resumingBySession['sess-1']).toBe(false)
    expect(store.getState().errorBySession['sess-1']).toBe('CLI 启动失败：找不到可执行文件')
    expect(store.getState().recoverableErrorBySession['sess-1']?.recoverable).toBe(true)
  })
})

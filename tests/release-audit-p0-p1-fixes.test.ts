import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { WorkBuddyAcpAdapter } from '@core/adapters/workbuddy/WorkBuddyAcpAdapter'
import type { WorkBuddyLaunchSpec } from '@core/adapters/workbuddy/workbuddyCliLocator'
import { EngineAuthService } from '@core/services/EngineAuthService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  createQuickEditLifecycleCoordinator,
  type QuickEditDraftLike
} from '@renderer/utils/quickEditLifecycle'
import { createRemoteHostStore } from '@renderer/utils/remoteHostStoreFactory'
import { createSubagentPanelStore } from '@renderer/utils/subagentPanelStore'
import type { IPatchbayTransport } from '@shared/transport'
import type { WriteProjectFileResult } from '@shared/types'

const wsTransportModPath = '@renderer/transport/WebSocketTransport'
const { WebSocketTransport } = (await import(wsTransportModPath)) as {
  WebSocketTransport: new (opts: {
    baseUrl: string
    token: string
    autoConnect?: boolean
  }) => {
    probeEnvironment: IPatchbayTransport['probeEnvironment']
    dispose: () => void
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

class FakeCliChild extends EventEmitter {
  readonly pid = 44556
  exitCode: number | null = null
  killed = false
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, null)
      this.emit('close', 0, null)
    }
    return true
  }
}

class FakeAcpChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid: number
  exitCode: number | null = null
  killed = false
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly sentMessages: Array<Record<string, unknown>> = []

  constructor(
    pid: number,
    private readonly onMessage: (msg: Record<string, unknown>, child: FakeAcpChild) => void
  ) {
    super()
    this.pid = pid
    let buf = ''
    this.stdin.on('data', (chunk: Buffer | string) => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          this.sentMessages.push(parsed)
          this.onMessage(parsed, this)
        }
        nl = buf.indexOf('\n')
      }
    })
  }

  sendJson(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, null)
      this.emit('close', 0, null)
    }
    return true
  }
}

describe('Release Audit P0/P1 Regression Guards', () => {
  it('P0-1: EngineAuthService absorbs async EPIPE on child.stdin and catches sync write errors in submitLoginCode', async () => {
    const fakeChild = new FakeCliChild()
    const auth = new EngineAuthService({
      spawnFn: () => fakeChild as unknown as ChildProcess
    })

    const attempt = await auth.startLogin({ engine: 'agy', method: 'no-browser' })
    expect(attempt.status).toBe('pending')

    // Emitting async EPIPE on child.stdin must NOT throw an unhandled error event
    expect(() => {
      fakeChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    }).not.toThrow()

    // Synchronous throw during submitLoginCode must settle attempt as failed rather than crash
    vi.spyOn(fakeChild.stdin, 'write').mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    })
    await expect(auth.submitLoginCode(attempt.attemptId, 'test-auth-code')).rejects.toThrow()
    const afterFail = auth.getAttempt(attempt.attemptId)
    expect(afterFail?.status).toBe('failed')

    await auth.dispose()
  })

  it('P0-2: WorkBuddyAcpAdapter buffers setMode(read-only) during startup handshake and respawns out of turbo', async () => {
    const launchedArgs: string[][] = []
    let releaseFirstSessionNew: (() => void) | null = null
    let pidSeq = 70000

    const spec: WorkBuddyLaunchSpec = {
      command: 'codebuddy',
      argsPrefix: [],
      acpArgs: ['--acp'],
      versionArgs: ['--version'],
      env: {},
      displayPath: 'codebuddy',
      variant: 'standalone',
      source: 'path'
    }

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => spec,
      clientOptions: {
        spawnFn: (_cmd, args) => {
          const spawnIndex = launchedArgs.length
          launchedArgs.push([...args])
          const child = new FakeAcpChild(++pidSeq, (msg, c) => {
            const id = msg.id
            const method = msg.method
            if (method === 'initialize') {
              c.sendJson({
                jsonrpc: '2.0',
                id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
              })
              return
            }
            if (method === 'session/new') {
              const respondNew = () => {
                c.sendJson({
                  jsonrpc: '2.0',
                  id,
                  result: {
                    sessionId: `wb-ext-${spawnIndex + 1}`,
                    modes: {
                      availableModes: [
                        { id: 'default' },
                        { id: 'plan' },
                        { id: 'bypassPermissions' }
                      ]
                    }
                  }
                })
              }
              if (spawnIndex === 0) {
                releaseFirstSessionNew = respondNew
              } else {
                respondNew()
              }
              return
            }
            if (method === 'session/load') {
              c.sendJson({
                jsonrpc: '2.0',
                id,
                result: {
                  sessionId: (msg.params as { sessionId?: string })?.sessionId ?? 'wb-ext-1',
                  modes: {
                    availableModes: [
                      { id: 'default' },
                      { id: 'plan' },
                      { id: 'bypassPermissions' }
                    ]
                  }
                }
              })
              return
            }
            if (method === 'session/set_mode' || method === 'session/set_config_option') {
              c.sendJson({ jsonrpc: '2.0', id, result: {} })
            }
          })
          return child
        }
      }
    })

    const callbacks = {
      onEvent: vi.fn(),
      onExternalSessionId: vi.fn()
    }

    const ensurePromise = adapter.ensureSession(
      {
        sessionId: 'sess-wb-1',
        cwd: os.tmpdir(),
        mode: 'turbo',
        model: null
      },
      callbacks
    )

    // Wait until the first process is parked inside `session/new`
    for (let i = 0; i < 40 && !releaseFirstSessionNew; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(releaseFirstSessionNew).not.toBeNull()

    // While startup is still in-flight (turboProcess), tighten mode to `read-only`
    await adapter.setMode('sess-wb-1', 'read-only')

    // Now unblock the initial turbo handshake
    releaseFirstSessionNew!()
    await ensurePromise

    // Adapter MUST have respawned a second non-turbo process with plan/read-only flags
    expect(launchedArgs.length).toBe(2)
    expect(launchedArgs[0]).toContain('bypassPermissions')
    expect(launchedArgs[1]).not.toContain('bypassPermissions')
    expect(launchedArgs[1]).toContain('plan')

    await adapter.disposeAll()
  })

  it('P0-3 & P1-2: PatchbayCore blocks writes during restoreBackupArchive, runs onBeforeApply before DB mutation, and emits subscribeProjectFileSaved', async () => {
    const dataRoot = makeTempDir('patchbay-p0-core-')
    const repoDir = makeTempDir('patchbay-p0-repo-')
    const filePath = path.join(repoDir, 'hello.txt')
    fs.writeFileSync(filePath, 'hello v1\n', 'utf8')

    const core = new PatchbayCore({ dataRoot })
    try {
      const project = core.createProject({ rootPath: repoDir, name: 'Repo' })
      const savedEvents: Array<{
        projectId: string
        relPath: string
        sourceTag?: string
        sha256?: string
      }> = []
      const unsub = core.quickEdit.subscribeFileSaved((evt) => {
        savedEvents.push({
          projectId: evt.projectId,
          relPath: evt.relPath,
          sourceTag: evt.sourceTag,
          sha256: evt.sha256
        })
      })

      const expectedSha = crypto.createHash('sha256').update(Buffer.from('hello v1\n')).digest('hex')
      // Remote-style call (no sourceTag) still fires subscribeProjectFileSaved so desktop windows sync
      const writeRes = await core.writeProjectFile({
        projectId: project.id,
        worktreePath: null,
        relPath: 'hello.txt',
        expectedSha256: expectedSha,
        content: 'hello v2\n'
      })
      expect(writeRes.ok).toBe(true)
      expect(savedEvents).toHaveLength(1)
      expect(savedEvents[0]?.projectId).toBe(project.id)
      expect(savedEvents[0]?.relPath).toBe('hello.txt')
      expect(savedEvents[0]?.sourceTag).toBeUndefined()

      // Backup & verify write barrier during restoreBackupArchive
      const backupInfo = await core.createBackupNow()
      const restoreEvents: string[] = []
      const origRestoreFromFile = core.database.restoreFromFile.bind(core.database)
      let blockedCreateDuringRestore = false

      vi.spyOn(core.database, 'restoreFromFile').mockImplementation((srcDbPath: string) => {
        restoreEvents.push('database.restoreFromFile')
        try {
          core.createProject({ rootPath: makeTempDir('patchbay-blocked-'), name: 'Blocked' })
        } catch {
          blockedCreateDuringRestore = true
        }
        return origRestoreFromFile(srcDbPath)
      })
      const origGatewayStop = core.gateway.stop.bind(core.gateway)
      vi.spyOn(core.gateway, 'stop').mockImplementation(async () => {
        restoreEvents.push('gateway.stop')
        return origGatewayStop()
      })

      const restored = await core.restoreBackupArchive({ fileName: backupInfo.fileName })
      expect(restored.restored).toBe(true)
      expect(blockedCreateDuringRestore).toBe(true)
      // Gateway must be stopped BEFORE live DB is mutated
      expect(restoreEvents.indexOf('gateway.stop')).toBeGreaterThanOrEqual(0)
      expect(restoreEvents.indexOf('database.restoreFromFile')).toBeGreaterThan(
        restoreEvents.indexOf('gateway.stop')
      )

      unsub()
    } finally {
      await core.dispose()
    }
  })

  it('P0-4: Quick Edit lifecycle guards host switches and project relocations before discarding drafts', async () => {
    const drafts: Record<string, QuickEditDraftLike> = {
      'p1::main::a.ts': {
        scopeKey: 'p1::main::a.ts',
        projectId: 'p1',
        worktreePath: null,
        canonicalWorktreePath: '',
        relPath: 'a.ts',
        tabId: 'preview:a.ts',
        dirty: true,
        status: 'dirty',
        orphanedWorktree: false,
        errorMessage: null
      },
      'p2::main::b.ts': {
        scopeKey: 'p2::main::b.ts',
        projectId: 'p2',
        worktreePath: null,
        canonicalWorktreePath: '',
        relPath: 'b.ts',
        tabId: 'preview:b.ts',
        dirty: true,
        status: 'dirty',
        orphanedWorktree: false,
        errorMessage: null
      }
    }

    const prompts: string[] = []
    let nextChoice: 'primary' | 'secondary' | 'cancel' = 'cancel'
    const saveDraft = vi.fn(async (): Promise<WriteProjectFileResult> => ({
      ok: true,
      changed: true,
      file: {
        relPath: 'a.ts',
        absPath: '/tmp/a.ts',
        content: 'updated',
        encoding: 'utf-8',
        lineCount: 1,
        fileSize: 7,
        mtimeMs: Date.now(),
        isBinary: false,
        truncated: false,
        lineEnding: 'LF',
        sha256: '0'.repeat(64)
      }
    }))
    const discardDraft = vi.fn((scopeKey: string) => {
      delete drafts[scopeKey]
    })

    const coordinator = createQuickEditLifecycleCoordinator({
      getTabsForProject: () => [],
      getDrafts: () => drafts,
      saveDraft,
      discardDraft,
      closeTabNow: vi.fn(),
      closeOtherTabsNow: vi.fn(),
      closeTabsToRightNow: vi.fn(),
      closeAllClosableTabsNow: vi.fn(),
      promptChoice: async (opts) => {
        prompts.push(opts.title)
        return nextChoice
      },
      resolveProjectName: (pid) => (pid === 'p1' ? 'Alpha' : 'Beta')
    })

    // 1. Relocate project p1 only prompts for p1 drafts and cancels safely
    nextChoice = 'cancel'
    const cancelRelocate = await coordinator.requestRelocateProjectGuard('p1', 'Alpha')
    expect(cancelRelocate.proceed).toBe(false)
    expect(cancelRelocate.decision).toBe('cancelled')
    expect(prompts[0]).toContain('修改项目路径')
    expect(discardDraft).not.toHaveBeenCalled()

    // 2. Host switch guard blocks createRemoteHostStore.switchToLocal when user cancels
    const setActiveTransport = vi.fn()
    const resetWorkspaceStores = vi.fn()
    const remoteStore = createRemoteHostStore({
      localTransport: {} as IPatchbayTransport,
      hasLocalIpc: () => true,
      setActiveTransport,
      createWsTransport: vi.fn(),
      resetWorkspaceStores,
      beforeSwitchHostGuard: async (label) => {
        const out = await coordinator.requestSwitchHostGuard(label)
        return out.proceed
      },
      bootstrapWorkspace: vi.fn(async () => {}),
      refreshWorkspace: vi.fn(async () => {}),
      storage: null
    })

    nextChoice = 'cancel'
    await remoteStore.getState().switchToLocal()
    expect(setActiveTransport).not.toHaveBeenCalled()
    expect(resetWorkspaceStores).not.toHaveBeenCalled()

    // Choosing discard proceeds cleanly and clears drafts
    nextChoice = 'secondary'
    await remoteStore.getState().switchToLocal()
    expect(discardDraft).toHaveBeenCalledTimes(2)
    expect(setActiveTransport).toHaveBeenCalledTimes(1)
    expect(resetWorkspaceStores).toHaveBeenCalledTimes(1)
  })

  it('P1-9: subagentPanelStore.reset clears state and WebSocketTransport forwards probeEnvironment options', async () => {
    const subStore = createSubagentPanelStore(null)
    subStore.getState().selectActivityTarget('s1', { kind: 'subagent', id: 'sub-1' })
    subStore.getState().requestToolCallJump('s1', 'call-1')
    expect(Object.keys(subStore.getState().bySession)).toContain('s1')
    expect(subStore.getState().pendingToolJump).not.toBeNull()

    subStore.getState().reset()
    expect(subStore.getState().bySession).toEqual({})
    expect(subStore.getState().pendingToolJump).toBeNull()

    const ws = new WebSocketTransport({
      baseUrl: 'https://example.test',
      token: 'tok-test',
      autoConnect: false
    })
    const invokeSpy = vi.fn(async () => ({ ok: true }))
    ;(ws as unknown as { invokeRpc: (...args: unknown[]) => Promise<unknown> }).invokeRpc = invokeSpy
    await ws.probeEnvironment({ svnPathOverride: 'C:\\svn\\svn.exe' })
    expect(invokeSpy).toHaveBeenCalledWith('probeEnvironment', {
      svnPathOverride: 'C:\\svn\\svn.exe'
    })
    ws.dispose()
  })
})

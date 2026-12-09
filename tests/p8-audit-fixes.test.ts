import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { decodeTextBuffer } from '@core/files/FileTreeService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { PatchbayHostMcpServer, type PatchbayHostMcpCore } from '@core/mcp/PatchbayHostMcpServer'
import { createPatchbayPaths } from '@core/paths'
import { AgyQuotaService } from '@core/services/AgyQuotaService'
import { createFollowUpDrainController, useFollowUpQueueStore } from '@renderer/utils/followUpQueueStore'
import type { UnifiedMode } from '@shared/events'
import type { Project, Session } from '@shared/types'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P8 Post-Checkpoint Audit Regression Fixes', () => {
  it('clamps MCP create_session when mode is omitted and project inherits global turbo/auto defaultMode', async () => {
    const createdModes: Array<UnifiedMode | undefined> = []
    const project: Project = {
      id: 'proj-1',
      name: 'Demo',
      rootPath: os.tmpdir(),
      vcsType: 'git',
      defaultEngine: 'agy',
      defaultModel: null,
      defaultMode: null,
      groupId: null,
      sortOrder: 0,
      createdAt: 1
    }
    const callerSession: Session = {
      id: 'sess-caller',
      projectId: project.id,
      groupId: null,
      title: 'Caller',
      engine: 'agy',
      model: null,
      mode: 'approve-edits',
      externalSessionId: null,
      status: 'running',
      pinned: false,
      neverExpire: false,
      unread: false,
      tags: [],
      archivedAt: null,
      sortOrder: 0,
      parentSessionId: null,
      handoffPath: null,
      lastActiveAt: 1,
      createdAt: 1
    }
    let forceApproval = false
    const fakeCore: PatchbayHostMcpCore = {
      getWorkspace: () => ({
        projects: [project],
        projectGroups: [],
        sessionGroups: [],
        sessions: [callerSession]
      }),
      getSession: (id) => (id === callerSession.id ? callerSession : null),
      getProject: (id) => (id === project.id ? project : null),
      getSessionRuntime: () => ({
        sessionId: callerSession.id,
        status: 'running',
        models: [],
        pendingApprovals: [],
        pendingUserInput: null,
        recoverableError: null,
        coldStartInterrupted: null,
        historyCorruption: null,
        thoughtLevel: null,
        serviceTier: null,
        reasoningSummary: null
      }),
      hasActiveTurn: () => false,
      getSessionMessageStats: () => ({ messageCount: 0, lastRole: null, lastPreview: null }),
      getCachedEngineModels: () => [],
      getTurnSecurityContext: () => ({ isRemoteTriggered: forceApproval, forceApproval }),
      resolveProjectDefaultMode: () => 'turbo',
      createSession: (input) => {
        createdModes.push(input.mode)
        return {
          ...callerSession,
          id: `created-${createdModes.length}`,
          mode: input.mode ?? 'turbo'
        }
      },
      updateSession: () => callerSession,
      startPromptAsync: async () => {},
      notifySessionWorkspaceMeta: () => {}
    }

    const server = new PatchbayHostMcpServer(fakeCore)
    try {
      const endpoint = await server.issueSessionEndpoint(callerSession.id)
      expect(endpoint).not.toBeNull()
      const callCreate = async () => {
        const res = await fetch(endpoint!.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${endpoint!.token}`
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'create_session',
              arguments: { projectId: project.id, title: 'Spawned' }
            }
          })
        })
        expect(res.status).toBe(200)
        return res.json()
      }

      // Non-turbo caller omitting mode must not inherit global turbo
      await callCreate()
      expect(createdModes[0]).toBe('approve-edits')

      // Remote forceApproval caller omitting mode must also clamp inherited turbo/auto
      forceApproval = true
      await callCreate()
      expect(createdModes[1]).toBe('approve-edits')
    } finally {
      await server.stop()
    }
  })

  it('rejects non-string answer array elements in RemotePolicyGuard.respondUserInput', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-guard-'))
    tempDirs.push(tmp)
    const guard = new RemotePolicyGuard(createPatchbayPaths(tmp))
    const bad = guard.evaluateRpc(
      'respondUserInput',
      [{ sessionId: 's1', requestId: 'r1', answers: { q1: [123 as unknown as string] } }],
      DEFAULT_REMOTE_GATEWAY,
      'remote-desktop'
    )
    expect(bad.allowed).toBe(false)

    const good = guard.evaluateRpc(
      'respondUserInput',
      [{ sessionId: 's1', requestId: 'r1', answers: { q1: ['option-a'] } }],
      DEFAULT_REMOTE_GATEWAY,
      'remote-desktop'
    )
    expect(good.allowed).toBe(true)
  })

  it('prevents AgyQuotaService forceRefresh from reusing stale non-forced inFlight or letting stale probe overwrite cache', async () => {
    let resolveSlow!: (res: { stdout: string; stderr: string; exitCode: number }) => void
    let resolveFast!: (res: { stdout: string; stderr: string; exitCode: number }) => void
    let callCount = 0

    const makeJson = (remaining: number) =>
      JSON.stringify({
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: remaining }]
              }
            ]
          }
        }
      })

    const svc = new AgyQuotaService({
      runner: () => {
        callCount += 1
        return new Promise((resolve) => {
          if (callCount === 1) resolveSlow = resolve
          else resolveFast = resolve
        })
      }
    })

    const pSlow = svc.fetchQuota({ forceRefresh: false })
    const pForced = svc.fetchQuota({ forceRefresh: true })
    expect(callCount).toBe(2)

    // Forced probe settles first with 20% remaining (80% used)
    resolveFast({ stdout: makeJson(0.2), stderr: '', exitCode: 0 })
    const forcedRes = await pForced
    expect(forcedRes?.primary?.usedPercent).toBe(80)

    // Stale slow probe settles later with 90% remaining (10% used) — must NOT overwrite cache
    resolveSlow({ stdout: makeJson(0.9), stderr: '', exitCode: 0 })
    await pSlow
    expect(svc.getCached()?.primary?.usedPercent).toBe(80)
  })

  it('classifies pure 7-bit control-heavy data without NUL as binary in decodeTextBuffer', () => {
    const bytes = Buffer.from(
      'ABC\x01\x02\x07DEF\x01\x02\x07GHI\x01\x02\x07JKL\x01\x02\x07',
      'latin1'
    )
    const decoded = decodeTextBuffer(bytes)
    expect(decoded.isBinary).toBe(true)
    expect(decoded.encoding).toBe('binary')
  })

  it('pauses follow-up queue when compaction ends with blocking error instead of auto-draining', async () => {
    const sid = `sess-compact-err-${Date.now()}`
    useFollowUpQueueStore.getState().clearSession(sid)
    useFollowUpQueueStore.getState().enqueue(sid, { text: 'follow up after compact' })

    const sendQueuedPrompt = vi.fn(async () => true)
    const onPaused = vi.fn()
    const controller = createFollowUpDrainController({
      store: useFollowUpQueueStore,
      isSessionSending: () => false,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => true,
      isCompacting: () => false,
      sendQueuedPrompt,
      abortTurn: async () => {},
      onPaused
    })

    controller.syncCompactingSessions({ [sid]: true })
    controller.syncCompactingSessions({ [sid]: false })
    await Promise.resolve()

    expect(sendQueuedPrompt).not.toHaveBeenCalled()
    expect(onPaused).toHaveBeenCalledWith(sid, expect.stringContaining('压缩失败'))
    expect(useFollowUpQueueStore.getState().pausedBySession[sid]).toBeTruthy()
    useFollowUpQueueStore.getState().clearSession(sid)
  })
})

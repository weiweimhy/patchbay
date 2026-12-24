import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { readChatPaneSource, readPromptComposerSource } from './helpers/readComponentBundle'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import type { ChatMessage, InterruptedSessionRecoveryItem, Session, SessionRuntimeState, SessionUsageSummary } from '@shared/types'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type {
  JsonRpcMessage,
  JsonRpcStdioChildProcess,
  JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { BaselineManager } from '@core/diff/BaselineManager'
import { TurnBaselineTracker } from '@core/diff/TurnBaselineTracker'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { VcsService } from '@core/vcs/VcsService'
import {
  analyzeFailedOrRateLimitedTurn,
  COLD_START_RECOVERY_WINDOW_MS,
  COMPACTING_STEER_QUEUE_TOAST,
  filterVisibleInterruptedSessions,
  filterWarningsDedupedWithRootCause,
  formatInterruptedRecoverySummary,
  hasMessageProcessDetails,
  isCompactingSteerError,
  isUserAbortedWarning,
  resolveMessageProcessVisibility,
  resolveSearchAutoExpandPatch,
  searchChatMessages
} from '@renderer/utils/chatPaneHelpers'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'
import {
  createFollowUpDrainController,
  createFollowUpQueueStore
} from '@renderer/utils/followUpQueueStore'
import { createWorkspaceStore } from '@renderer/utils/workspaceStoreFactory'
import { readRendererStyles } from './helpers/readRendererStyles'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []
const dbs: PatchbayDatabase[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(): string {
  const dir = makeTempDir('patchbay-p86a-git-')
  execFileSync('git', ['init'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.dev'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: dir })
  return dir
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (dbs.length > 0) {
    dbs.pop()!.close()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class SteerableCodexPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 68601
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  activeTurnId: string | null = null

  constructor(private readonly threadId = 'thread-p86a-steer') {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined || !msg.method) continue
        if (msg.method === 'initialize') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        } else if (msg.method === 'thread/start') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { thread: { id: this.threadId } } }) + '\n'
          )
        } else if (msg.method === 'model/list') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: { data: [] } }) + '\n')
        } else if (msg.method === 'turn/start') {
          this.activeTurnId = 'turn-p86a-1'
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
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { turnId: this.activeTurnId } }) + '\n'
          )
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
    const turnId = this.activeTurnId ?? 'turn-p86a-1'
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

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function makeChatStoreDeps(): ChatStoreDeps {
  return {
    transport: {
      getSessionMessages: vi.fn().mockResolvedValue([]),
      getSessionRuntime: vi.fn().mockResolvedValue({
        sessionId: 's1',
        models: [],
        pendingApprovals: [],
        supportsSteer: true
      } satisfies SessionRuntimeState),
      getSessionUsageSummary: vi.fn().mockResolvedValue({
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
      } satisfies SessionUsageSummary),
      sendPrompt: vi.fn().mockResolvedValue(undefined),
      setSessionMode: vi.fn().mockResolvedValue({} as Session),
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
  }
}

describe('P8.6a Item 1: Steer visual segmentation & compacting auto-queue', () => {
  it('freezes pre-steer partial assistant output above the steered user bubble in PatchbayCore and keeps post-steer reply separate', async () => {
    const appDataDir = makeTempDir('patchbay-p86a-steer-core-')
    const projectDir = makeTempDir('patchbay-p86a-steer-proj-')
    const peer = new SteerableCodexPeer()
    const clientOptions: JsonRpcStdioClientOptions = { spawnFn: () => peer }
    const codexAdapter = new CodexAppServerAdapter({ clientOptions })

    const core = new PatchbayCore({
      dataRoot: appDataDir,
      inMemoryDb: true,
      adapters: { codex: codexAdapter }
    })
    cores.push(core)

    const project = core.createProject({ name: 'steer-seg', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, engine: 'codex', mode: 'approve-edits' })

    const envelopes: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => envelopes.push(env))

    const runPromise = core.sendPrompt({ sessionId: session.id, text: '先实现方案 A' })
    await waitFor(() => peer.activeTurnId === 'turn-p86a-1')

    // Stream partial reply BEFORE first steer
    peer.emitDelta('正在按方案 A 编写前半段…')
    await waitFor(() => envelopes.some((e) => e.event.type === 'text.delta'))

    const steer1 = await core.steerSession({ sessionId: session.id, text: '改用方案 B 并保留接口' })
    expect(steer1.accepted).toBe(true)

    const steerEvent1 = envelopes.find(
      (e) => e.event.type === 'turn.steered' && e.event.messageId === steer1.messageId
    )
    expect(steerEvent1?.event.type === 'turn.steered' && steerEvent1.event.frozenAssistantMessageId).toBeTruthy()

    // Stream post-steer reply and perform a second steer
    peer.emitDelta('好的，切换方案 B 第一步…')
    await waitFor(
      () =>
        envelopes.filter((e) => e.event.type === 'text.delta').length >= 2
    )

    const steer2 = await core.steerSession({ sessionId: session.id, text: '顺便补齐中文注释' })
    expect(steer2.accepted).toBe(true)

    peer.emitDelta('最终已按方案 B 完成并补齐中文注释。')
    peer.finishActiveTurn('completed')
    await runPromise
    unsub()

    const messages = core.getSessionMessages(session.id)
    expect(
      messages.map((m) => ({ role: m.role, steered: Boolean(m.steered), content: m.content }))
    ).toEqual([
      { role: 'user', steered: false, content: '先实现方案 A' },
      { role: 'assistant', steered: false, content: '正在按方案 A 编写前半段…' },
      { role: 'user', steered: true, content: '改用方案 B 并保留接口' },
      { role: 'assistant', steered: false, content: '好的，切换方案 B 第一步…' },
      { role: 'user', steered: true, content: '顺便补齐中文注释' },
      { role: 'assistant', steered: false, content: '最终已按方案 B 完成并补齐中文注释。' }
    ])
    // Every frozen segment and the final assistant reply must have distinct IDs
    const assistantIds = messages.filter((m) => m.role === 'assistant').map((m) => m.id)
    expect(new Set(assistantIds).size).toBe(3)
  })

  it('freezes live streaming content above steered bubble in chatStoreFactory and retains only still-running tools below', () => {
    const store = createChatStore(makeChatStoreDeps())
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1000,
      event: { type: 'turn.started', turnId: 't1' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 2,
      timestamp: 1010,
      event: { type: 'thinking.delta', text: '先检查旧逻辑' }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 3,
      timestamp: 1020,
      event: {
        type: 'tool.call',
        callId: 'tc-done',
        name: 'read_file',
        argsPreview: '{"Path":"a.ts"}',
        status: 'done'
      }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 4,
      timestamp: 1030,
      event: {
        type: 'tool.call',
        callId: 'tc-running',
        name: 'run_command',
        argsPreview: '{"CommandLine":"npm test"}',
        status: 'running'
      }
    })
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 5,
      timestamp: 1040,
      event: { type: 'text.delta', text: '已生成半截输出' }
    })

    // Mid-turn steer arrives
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 6,
      timestamp: 1050,
      event: {
        type: 'turn.steered',
        messageId: 'm-steer-1',
        frozenAssistantMessageId: 'm-partial-1',
        text: '请改用异步方案',
        turnId: 't1',
        createdAt: 1050
      }
    })

    // Post-steer new text arrives
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 7,
      timestamp: 1060,
      event: { type: 'text.delta', text: '已改用异步方案继续处理' }
    })

    const msgs = store.getState().messagesBySession['s1'] ?? []
    expect(msgs.map((m) => ({ id: m.id, role: m.role, content: m.content, steered: Boolean(m.steered) }))).toEqual([
      { id: 'm-partial-1', role: 'assistant', content: '已生成半截输出', steered: false },
      { id: 'm-steer-1', role: 'user', content: '请改用异步方案', steered: true }
    ])
    expect(msgs[0]?.thinking).toBe('先检查旧逻辑')
    expect(msgs[0]?.toolCalls?.map((t) => t.callId)).toEqual(['tc-done'])

    const stream = store.getState().streamingBySession['s1']
    expect(stream?.text).toBe('已改用异步方案继续处理')
    expect(stream?.thinking).toBe('')
    expect(stream?.toolCalls.map((t) => t.callId)).toEqual(['tc-running'])
  })

  it('returns compacting queue hint from PatchbayCore.steerSession and auto-drains follow-up queue once compaction finishes', async () => {
    const appDataDir = makeTempDir('patchbay-p86a-compact-core-')
    const projectDir = makeTempDir('patchbay-p86a-compact-proj-')
    let releaseCompact!: () => void
    const compactGate = new Promise<void>((resolve) => {
      releaseCompact = resolve
    })

    const mockCodex: IAgentAdapter = {
      engine: 'codex',
      supportsSteer: true,
      async ensureSession() {
        return 'ext-c1'
      },
      async sendPrompt() {},
      async steerTurn() {
        return { accepted: true, turnId: 't1' }
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        await compactGate
        return { method: 'mock-compact' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: appDataDir,
      inMemoryDb: true,
      adapters: { codex: mockCodex }
    })
    cores.push(core)

    const proj = core.createProject({ name: 'compact-proj', rootPath: projectDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'approve-edits' })

    const compactPromise = core.triggerCompact(sess.id, '测试压缩期排队')
    // Steer while compacting returns non-steerable with compacting toast message
    const steerDuringCompact = await core.steerSession({
      sessionId: sess.id,
      text: '压缩完立即执行这句'
    })
    expect(steerDuringCompact.accepted).toBe(false)
    expect(steerDuringCompact.reason).toBe('not-steerable')
    expect(steerDuringCompact.errorMessage).toBe(COMPACTING_STEER_QUEUE_TOAST)
    expect(isCompactingSteerError(steerDuringCompact.errorMessage)).toBe(true)

    releaseCompact()
    await compactPromise

    // Verify followUpDrainController auto-drains queued prompt as soon as compacting transitions true -> false
    const queueStore = createFollowUpQueueStore()
    let compacting = true
    const sentPrompts: string[] = []
    const controller = createFollowUpDrainController({
      store: queueStore,
      isSessionSending: () => false,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isCompacting: () => compacting,
      sendQueuedPrompt: async (_sid, item) => {
        sentPrompts.push(item.text)
        return true
      },
      abortTurn: async () => {},
      scheduleMicrotask: (fn) => fn()
    })

    controller.syncCompactingSessions({ [sess.id]: true })
    queueStore.getState().enqueue(sess.id, { text: '压缩后自动发送的指令' })
    expect(sentPrompts).toEqual([])

    compacting = false
    controller.syncCompactingSessions({ [sess.id]: false })
    await waitFor(() => sentPrompts.length === 1)
    expect(sentPrompts).toEqual(['压缩后自动发送的指令'])
    expect(queueStore.getState().itemsBySession[sess.id] ?? []).toEqual([])
  })
})

describe('P8.6a Item 2: Cold-start 24h interrupted session reconciliation & non-silent recovery', () => {
  it('reconciles orphaned running/waiting-approval sessions to idle on cold start, surfaces only <=24h non-archived ones, and never auto-sends prompts', async () => {
    const appDataDir = makeTempDir('patchbay-p86a-coldstart-')
    const projectDir = makeTempDir('patchbay-p86a-coldstart-proj-')
    const baseNow = Date.UTC(2026, 11, 9, 12, 0, 0)

    // Boot 1: create sessions and simulate orphaned active states in SQLite
    const core1 = new PatchbayCore({
      dataRoot: appDataDir,
      now: () => baseNow
    })
    const proj = core1.createProject({ name: 'AlphaRepo', rootPath: projectDir })
    const sRunningRecent = core1.createSession({ projectId: proj.id, title: '重构 Diff 状态机', engine: 'codex' })
    const sApprovalRecent = core1.createSession({ projectId: proj.id, title: '执行脚本待审批', engine: 'agy' })
    const sTooOld = core1.createSession({ projectId: proj.id, title: '30 小时前旧任务', engine: 'codex' })
    const sArchived = core1.createSession({ projectId: proj.id, title: '已归档中断任务', engine: 'codex' })
    const sNormalIdle = core1.createSession({ projectId: proj.id, title: '普通空闲会话', engine: 'agy' })

    const recentRunningAt = baseNow - 2 * 60 * 60 * 1000
    const recentApprovalAt = baseNow - 8 * 60 * 60 * 1000
    const oldRunningAt = baseNow - (COLD_START_RECOVERY_WINDOW_MS + 6 * 60 * 60 * 1000)

    core1.repo.updateSession(sRunningRecent.id, {
      status: 'running',
      externalSessionId: 'ext-run-1',
      lastActiveAt: recentRunningAt
    })
    core1.repo.updateSession(sApprovalRecent.id, {
      status: 'waiting-approval',
      externalSessionId: 'ext-app-1',
      lastActiveAt: recentApprovalAt
    })
    core1.repo.updateSession(sTooOld.id, {
      status: 'running',
      externalSessionId: 'ext-old-1',
      lastActiveAt: oldRunningAt
    })
    core1.repo.updateSession(sArchived.id, {
      status: 'running',
      lastActiveAt: baseNow - 30 * 60 * 1000,
      archivedAt: baseNow - 15 * 60 * 1000
    })
    await core1.dispose()

    // Boot 2 (cold start): inject spy adapters to verify ZERO silent sendPrompt calls
    const sendPromptSpy = vi.fn(async () => {})
    const ensureSessionSpy = vi.fn(async (params: { externalSessionId?: string | null }) => params.externalSessionId ?? 'ext-reconnected')
    const makeSpyAdapter = (engine: 'agy' | 'codex'): IAgentAdapter => ({
      engine,
      ensureSession: ensureSessionSpy,
      sendPrompt: sendPromptSpy,
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    })

    const core2 = new PatchbayCore({
      dataRoot: appDataDir,
      now: () => baseNow,
      adapters: {
        agy: makeSpyAdapter('agy'),
        codex: makeSpyAdapter('codex')
      }
    })
    cores.push(core2)

    const ws = core2.getWorkspace()
    // All orphaned running/waiting-approval rows converged cleanly to idle with preserved lastActiveAt
    const byId = new Map(ws.sessions.map((s) => [s.id, s]))
    expect(byId.get(sRunningRecent.id)?.status).toBe('idle')
    expect(byId.get(sRunningRecent.id)?.lastActiveAt).toBe(recentRunningAt)
    expect(byId.get(sApprovalRecent.id)?.status).toBe('idle')
    expect(byId.get(sTooOld.id)?.status).toBe('idle')
    expect(byId.get(sArchived.id)?.status).toBe('idle')
    expect(byId.get(sNormalIdle.id)?.status).toBe('idle')

    // Only <= 24h non-archived interrupted sessions appear in banner list (newest first)
    expect(ws.interruptedSessions).toEqual([
      {
        sessionId: sRunningRecent.id,
        projectId: proj.id,
        projectName: 'AlphaRepo',
        title: '重构 Diff 状态机',
        engine: 'codex',
        previousStatus: 'running',
        lastActiveAt: recentRunningAt
      },
      {
        sessionId: sApprovalRecent.id,
        projectId: proj.id,
        projectName: 'AlphaRepo',
        title: '执行脚本待审批',
        engine: 'agy',
        previousStatus: 'waiting-approval',
        lastActiveAt: recentApprovalAt
      }
    ])

    // Must NEVER silently send any message on cold start
    expect(sendPromptSpy).not.toHaveBeenCalled()
    expect(ensureSessionSpy).not.toHaveBeenCalled()

    // Explicit one-click resume uses P3.1b resumeSession (ensureSession with requireResume: true) and still NEVER sends a prompt
    await core2.resumeSession(sRunningRecent.id)
    expect(ensureSessionSpy).toHaveBeenCalledTimes(1)
    expect(ensureSessionSpy.mock.calls[0]?.[0]).toMatchObject({
      sessionId: sRunningRecent.id,
      requireResume: true,
      externalSessionId: 'ext-run-1'
    })
    expect(sendPromptSpy).not.toHaveBeenCalled()

    // Resumed session is removed from interruptedSessions while the remaining one stays
    expect(core2.getWorkspace().interruptedSessions?.map((i) => i.sessionId)).toEqual([
      sApprovalRecent.id
    ])
  })

  it('hydrates and dismisses interrupted sessions in workspaceStoreFactory cleanly', async () => {
    const items: InterruptedSessionRecoveryItem[] = [
      {
        sessionId: 's1',
        projectId: 'p1',
        projectName: 'Demo',
        title: '任务 A',
        engine: 'codex',
        previousStatus: 'running',
        lastActiveAt: Date.now() - 1000
      }
    ]
    const session: Session = {
      id: 's1',
      projectId: 'p1',
      groupId: null,
      title: '任务 A',
      engine: 'codex',
      externalSessionId: 'ext-1',
      model: null,
      mode: 'approve-edits',
      status: 'idle',
      unread: false,
      pinned: false,
      neverExpire: false,
      sortOrder: 0,
      tags: [],
      lastActiveAt: items[0]!.lastActiveAt,
      archivedAt: null,
      createdAt: 1,
      parentSessionId: null,
      handoffPath: null
    }
    const store = createWorkspaceStore({
      getTransportMode: () => 'local-ipc',
      transport: {
        getWorkspace: async () => ({
          projectGroups: [],
          projects: [
            {
              id: 'p1',
              groupId: null,
              name: 'Demo',
              rootPath: 'C:\\demo',
              vcsType: 'git',
              sortOrder: 0,
              defaultEngine: 'codex',
              defaultModel: null,
              defaultMode: null,
              createdAt: 1
            }
          ],
          sessionGroups: [],
          sessions: [session],
          interruptedSessions: items
        }),
        getSettings: async () => ({ onboardingCompleted: true } as never),
        probeEnvironment: async () => ({ checkedAt: 1, agy: { available: true }, codex: { available: true }, git: { available: true }, svn: { available: false } } as never),
        updateSettings: async (p) => p as never,
        pickDirectory: async () => null,
        createProjectGroup: async () => ({} as never),
        updateProjectGroup: async () => ({} as never),
        deleteProjectGroup: async () => {},
        reorderProjectGroups: async () => {},
        createProject: async () => ({} as never),
        updateProject: async () => ({} as never),
        deleteProject: async () => {},
        reorderProjects: async () => {},
        createSessionGroup: async () => ({} as never),
        updateSessionGroup: async () => ({} as never),
        deleteSessionGroup: async () => {},
        reorderSessionGroups: async () => {},
        createSession: async () => session,
        updateSession: async () => session,
        reorderSessions: async () => {},
        batchSessions: async () => ({ affectedIds: [] } as never),
        deleteSession: async () => {}
      }
    })

    await store.getState().bootstrap()
    expect(store.getState().interruptedSessions).toHaveLength(1)
    expect(formatInterruptedRecoverySummary(store.getState().interruptedSessions)).toContain('Demo')
    expect(
      filterVisibleInterruptedSessions(
        store.getState().interruptedSessions,
        store.getState().dismissedInterruptedIds
      )
    ).toHaveLength(1)

    store.getState().dismissInterruptedSessions()
    expect(
      filterVisibleInterruptedSessions(
        store.getState().interruptedSessions,
        store.getState().dismissedInterruptedIds
      )
    ).toEqual([])
  })

  it('guards rapid selectSession error回写 and createSession focus hijacking in workspaceStoreFactory', async () => {
    let rejectFirstUnread!: (err: Error) => void
    let resolveCreateSession!: (session: Session) => void
    const makeSession = (id: string, unread = false): Session => ({
      id,
      projectId: 'p1',
      groupId: null,
      title: id,
      engine: 'codex',
      externalSessionId: null,
      model: null,
      mode: 'approve-edits',
      status: unread ? 'completed-unread' : 'idle',
      unread,
      pinned: false,
      neverExpire: false,
      sortOrder: 0,
      tags: [],
      lastActiveAt: 1000,
      archivedAt: null,
      createdAt: 1000,
      parentSessionId: null,
      handoffPath: null
    })
    const sA = makeSession('sA', true)
    const sB = makeSession('sB', false)
    const sCreated = makeSession('sNew', false)
    const store = createWorkspaceStore({
      getTransportMode: () => 'local-ipc',
      transport: {
        getWorkspace: async () => ({
          projectGroups: [],
          projects: [
            {
              id: 'p1',
              groupId: null,
              name: 'Demo',
              rootPath: 'C:\\demo',
              vcsType: 'git',
              sortOrder: 0,
              defaultEngine: 'codex',
              defaultModel: null,
              defaultMode: null,
              createdAt: 1
            }
          ],
          sessionGroups: [],
          sessions: [sA, sB]
        }),
        getSettings: async () => ({ onboardingCompleted: true } as never),
        probeEnvironment: async () =>
          ({ checkedAt: 1, agy: { available: true }, codex: { available: true }, git: { available: true }, svn: { available: false } } as never),
        updateSettings: async (p) => p as never,
        pickDirectory: async () => null,
        createProjectGroup: async () => ({} as never),
        updateProjectGroup: async () => ({} as never),
        deleteProjectGroup: async () => {},
        reorderProjectGroups: async () => {},
        createProject: async () => ({} as never),
        updateProject: async () => ({} as never),
        deleteProject: async () => {},
        reorderProjects: async () => {},
        createSessionGroup: async () => ({} as never),
        updateSessionGroup: async () => ({} as never),
        deleteSessionGroup: async () => {},
        reorderSessionGroups: async () => {},
        createSession: () =>
          new Promise<Session>((resolve) => {
            resolveCreateSession = resolve
          }),
        updateSession: (id) => {
          if (id === 'sA') {
            return new Promise<Session>((_resolve, reject) => {
              rejectFirstUnread = reject
            })
          }
          return Promise.resolve(sB)
        },
        reorderSessions: async () => {},
        batchSessions: async () => ({ affectedIds: [] } as never),
        deleteSession: async () => {}
      }
    })

    await store.getState().bootstrap()
    const selectAPromise = store.getState().selectSession('sA')
    await store.getState().selectSession('sB')
    expect(store.getState().activeSessionId).toBe('sB')
    rejectFirstUnread(new Error('stale sA update failed'))
    await selectAPromise
    expect(store.getState().error).toBeNull()

    // Selecting another session while createSession is pending prevents hijacking activeSessionId
    const createPromise = store.getState().createSession({ projectId: 'p1', engine: 'codex' })
    await store.getState().selectSession('sB')
    resolveCreateSession(sCreated)
    await createPromise
    expect(store.getState().activeSessionId).toBe('sB')
  })
})

describe('P8.6a Item 3: Process detail collapse, failed/rate-limit auto-fold & Ctrl+F auto-expand', () => {
  const failedTurnMsg: ChatMessage = {
    id: 'msg-fail-1',
    sessionId: 's1',
    role: 'assistant',
    content: '部分分析已完成。',
    thinking: 'HiddenTraceTokenAlpha: 检查数据库连接池配置',
    toolCalls: [
      {
        callId: 'tc-1',
        name: 'read_config_file',
        argsPreview: '{"Path":"config.ts"}',
        status: 'done',
        outputPreview: 'ConfigLoadedMarkerBeta'
      },
      {
        callId: 'tc-2',
        name: 'run_migration_cmd',
        argsPreview: '{"CommandLine":"npm run migrate"}',
        status: 'error',
        outputPreview: 'ECONNREFUSED 5432'
      }
    ],
    steps: [
      { title: '读取配置文件', status: 'done' },
      { title: 'StepMarkerGamma 执行迁移脚本', status: 'failed' }
    ],
    warnings: ['已触达 5 小时滚动限额，请稍后再试'],
    createdAt: 2000
  }

  const normalTurnMsg: ChatMessage = {
    id: 'msg-ok-1',
    sessionId: 's1',
    role: 'assistant',
    content: '已修复边界条件。',
    thinking: '核对索引边界',
    toolCalls: [{ callId: 'tc-ok', name: 'edit_file', argsPreview: '{}', status: 'done' }],
    steps: [{ title: '更新单测', status: 'done' }],
    createdAt: 1000
  }

  it('auto-collapses prior succeeded tools & thinking on failed/rate-limited turns and highlights root cause', () => {
    expect(hasMessageProcessDetails(failedTurnMsg)).toBe(true)
    const analysis = analyzeFailedOrRateLimitedTurn(failedTurnMsg)
    expect(analysis.isFailedOrRateLimited).toBe(true)
    expect(analysis.kind).toBe('rate-limit')
    expect(analysis.rootCauseSummary).toContain('5 小时滚动限额')
    expect(analysis.succeededToolCount).toBe(1)
    expect(analysis.failedToolCount).toBe(1)

    // Even when user globally enables defaultExpandThinking/Tools, failed turn auto-folds process noise
    const vis = resolveMessageProcessVisibility({
      msg: failedTurnMsg,
      globalProcessCollapsed: false,
      defaultExpandThinking: true,
      defaultExpandTools: true,
      failedAnalysis: analysis
    })
    expect(vis.thinkingOpen).toBe(false)
    expect(vis.toolsOpen).toBe(false)
    expect(vis.stepsOpen).toBe(false)
    expect(vis.collapseSucceededTools).toBe(true)
    expect(vis.isTurnProcessCollapsed).toBe(true)

    // Normal turn respects global process collapse toggle
    const okAnalysis = analyzeFailedOrRateLimitedTurn(normalTurnMsg)
    expect(okAnalysis.isFailedOrRateLimited).toBe(false)
    const okExpanded = resolveMessageProcessVisibility({
      msg: normalTurnMsg,
      globalProcessCollapsed: false,
      defaultExpandThinking: true,
      defaultExpandTools: true,
      failedAnalysis: okAnalysis
    })
    expect(okExpanded.thinkingOpen).toBe(true)
    expect(okExpanded.toolsOpen).toBe(true)
    expect(okExpanded.stepsOpen).toBe(true)

    const okCollapsed = resolveMessageProcessVisibility({
      msg: normalTurnMsg,
      globalProcessCollapsed: true,
      defaultExpandThinking: true,
      defaultExpandTools: true,
      failedAnalysis: okAnalysis
    })
    expect(okCollapsed.thinkingOpen).toBe(false)
    expect(okCollapsed.toolsOpen).toBe(false)
    expect(okCollapsed.stepsOpen).toBe(false)
    expect(okCollapsed.isTurnProcessCollapsed).toBe(true)
  })

  it('keeps collapsed thinking, toolCalls (including succeeded outputs), and steps searchable via Ctrl+F and auto-expands matched regions', () => {
    const analysis = analyzeFailedOrRateLimitedTurn(failedTurnMsg)

    // 1. Match inside folded thinking
    const thinkingHits = searchChatMessages([failedTurnMsg], 'HiddenTraceTokenAlpha')
    expect(thinkingHits).toEqual([
      { messageIndex: 0, messageId: 'msg-fail-1', matchedFields: ['thinking'] }
    ])
    const thinkingPatch = resolveSearchAutoExpandPatch(thinkingHits[0])
    const visThinking = resolveMessageProcessVisibility({
      msg: failedTurnMsg,
      globalProcessCollapsed: true,
      defaultExpandThinking: false,
      defaultExpandTools: false,
      failedAnalysis: analysis,
      searchForceExpand: thinkingPatch
    })
    expect(visThinking.thinkingOpen).toBe(true)
    expect(visThinking.toolsOpen).toBe(false)

    // 2. Match inside a previously-succeeded tool output on a failed turn
    const toolHits = searchChatMessages([failedTurnMsg], 'ConfigLoadedMarkerBeta')
    expect(toolHits).toEqual([
      { messageIndex: 0, messageId: 'msg-fail-1', matchedFields: ['toolCalls'] }
    ])
    const toolPatch = resolveSearchAutoExpandPatch(toolHits[0])
    const visTool = resolveMessageProcessVisibility({
      msg: failedTurnMsg,
      globalProcessCollapsed: true,
      defaultExpandThinking: false,
      defaultExpandTools: false,
      failedAnalysis: analysis,
      searchForceExpand: toolPatch
    })
    expect(visTool.toolsOpen).toBe(true)
    expect(visTool.collapseSucceededTools).toBe(false)

    // 3. Match inside collapsed steps
    const stepHits = searchChatMessages([failedTurnMsg], 'StepMarkerGamma')
    expect(stepHits).toEqual([
      { messageIndex: 0, messageId: 'msg-fail-1', matchedFields: ['steps'] }
    ])
    const stepPatch = resolveSearchAutoExpandPatch(stepHits[0])
    const visStep = resolveMessageProcessVisibility({
      msg: failedTurnMsg,
      globalProcessCollapsed: true,
      defaultExpandThinking: false,
      defaultExpandTools: false,
      failedAnalysis: analysis,
      searchForceExpand: stepPatch
    })
    expect(visStep.stepsOpen).toBe(true)
  })

  it('does not treat manual user-aborted turns as failed root-cause banners and deduplicates promoted warnings', () => {
    const userAbortedMsg: ChatMessage = {
      id: 'msg-abort-1',
      sessionId: 's1',
      role: 'assistant',
      content: '',
      thinking: 'Target instruction reiterates a strict workflow...',
      warnings: ['本回合已被用户中止，已保留已生成的部分内容。'],
      createdAt: 3000
    }

    expect(isUserAbortedWarning(userAbortedMsg.warnings![0]!)).toBe(true)
    const abortAnalysis = analyzeFailedOrRateLimitedTurn(userAbortedMsg)
    expect(abortAnalysis.isFailedOrRateLimited).toBe(false)
    expect(abortAnalysis.kind).toBeNull()
    expect(abortAnalysis.rootCauseSummary).toBeNull()

    // Remaining non-duplicate warning still shows once when no root-cause banner is active
    expect(
      filterWarningsDedupedWithRootCause(
        userAbortedMsg.warnings,
        abortAnalysis.isFailedOrRateLimited ? abortAnalysis.rootCauseSummary : null
      )
    ).toEqual(['本回合已被用户中止，已保留已生成的部分内容。'])

    // If a real tool failure occurred before user abort, keep surfacing the tool error while preserving the abort warning
    const abortWithToolErrMsg: ChatMessage = {
      ...userAbortedMsg,
      id: 'msg-abort-tool-err',
      toolCalls: [
        {
          callId: 'tc-err-abort',
          name: 'run_command',
          argsPreview: '{"cmd":"git push"}',
          status: 'error',
          outputPreview: 'remote rejected'
        }
      ]
    }
    const toolErrAnalysis = analyzeFailedOrRateLimitedTurn(abortWithToolErrMsg)
    expect(toolErrAnalysis.isFailedOrRateLimited).toBe(true)
    expect(toolErrAnalysis.kind).toBe('tool-error')

    // When a warning is already promoted to the top root-cause banner (e.g. rate-limit / warning-error),
    // deduplicate it from the lower warning box so the same sentence is not rendered twice.
    expect(
      filterWarningsDedupedWithRootCause(
        ['已触达 5 小时滚动限额，请稍后再试', '其他补充告警'],
        '已触达 5 小时滚动限额，请稍后再试'
      )
    ).toEqual(['其他补充告警'])
    expect(
      filterWarningsDedupedWithRootCause(
        ['  网络请求超时  '],
        '网络请求超时'
      )
    ).toEqual([])
  })
})

describe('P8.6a Item 4: Abort & rate-limit baseline preservation under async discover races', () => {
  it('never attributes unverified external edits on interrupt under requireToolEvidence=true, while preserving protocol-reported paths', async () => {
    const repoDir = initGitRepo()
    const fileA = path.join(repoDir, 'a.ts')
    const fileExternal = path.join(repoDir, 'ext.ts')
    fs.writeFileSync(fileA, 'export const v = 1\n', 'utf8')
    fs.writeFileSync(fileExternal, 'export const ext = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const dataDir = makeTempDir('patchbay-p86a-tracker-')
    const paths = createPatchbayPaths(dataDir)
    paths.ensureBaseDirs()
    const settings = new SettingsStore(paths)
    settings.init()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const vcs = new VcsService(paths, settings)
    const baselines = new BaselineManager(paths, repo)
    const tracker = new TurnBaselineTracker(vcs, baselines, paths.dataRoot)

    const proj = repo.createProject({ name: 'RaceRepo', rootPath: repoDir, vcsType: 'git', defaultEngine: 'codex' })
    const sess = repo.createSession({ projectId: proj.id, engine: 'codex', mode: 'turbo' })

    await tracker.begin(sess.id, proj, () => false, { requireToolEvidence: true })
    // External edit without any protocol file-mutation evidence
    fs.writeFileSync(fileExternal, 'export const ext = 2\n', 'utf8')

    // Interrupted / aborted discovery with NO protocol path evidence MUST NOT sweep external workspace edits
    tracker.markInterrupted(sess.id)
    await tracker.discover(sess.id, { allowUnverifiedFallback: true })
    expect(baselines.listBaselines(sess.id)).toHaveLength(0)

    // Once protocol reports explicit file path (e.g. fileChange / turn/diff/updated), interrupted discovery preserves ONLY that file
    fs.writeFileSync(fileA, 'export const v = 2\n', 'utf8')
    tracker.recordToolActivity(sess.id, { kind: 'paths', paths: [fileA] })
    await tracker.discover(sess.id, { allowUnverifiedFallback: true })
    tracker.end(sess.id)

    const records = baselines.listBaselines(sess.id)
    expect(records.map((r) => ({ relPath: r.relPath, status: r.status }))).toEqual([
      { relPath: 'a.ts', status: 'modified' }
    ])
    expect(records[0]?.baselineBlobPath).toBeTruthy()
    expect(fs.readFileSync(records[0]!.baselineBlobPath!, 'utf8')).toBe('export const v = 1\n')
  })

  it('survives async discoverAsync race and preserves protocol-reported files flushed right before/during abortTurn and non-fatal rate-limit errors', async () => {
    const repoDir = initGitRepo()
    const fileA = path.join(repoDir, 'a.ts')
    const fileB = path.join(repoDir, 'b.ts')
    const fileC = path.join(repoDir, 'c.ts')
    const fileExternal = path.join(repoDir, 'external.ts')
    fs.writeFileSync(fileA, 'export const a = 1\n', 'utf8')
    fs.writeFileSync(fileB, 'export const b = 1\n', 'utf8')
    fs.writeFileSync(fileC, 'export const c = 1\n', 'utf8')
    fs.writeFileSync(fileExternal, 'export const ext = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    let releaseAbortTurn!: () => void
    let abortTurnReady = false
    let activeAbortCallbacks: AgentAdapterCallbacks | null = null
    let activeAbortSessionId = ''

    const adapter: IAgentAdapter = {
      engine: 'codex',
      async ensureSession() {
        return 'ext-race'
      },
      async sendPrompt(params, callbacks) {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${params.text}` })
        if (params.text === 'abort-race') {
          activeAbortCallbacks = callbacks
          activeAbortSessionId = params.sessionId
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'edit-a',
            name: 'fileChange',
            argsPreview: JSON.stringify([{ path: 'a.ts' }]),
            status: 'done',
            mutation: { kind: 'paths', paths: [fileA] }
          })
          fs.writeFileSync(fileA, 'export const a = 2\n', 'utf8')
          // External file edited concurrently must NOT be swept in on abort
          fs.writeFileSync(fileExternal, 'export const ext = 2\n', 'utf8')
          abortTurnReady = true
          await new Promise<void>((resolve) => {
            releaseAbortTurn = resolve
          })
          return
        }
        if (params.text === 'rate-limit-mid-turn') {
          callbacks.onTurnDiffPaths?.(params.sessionId, ['c.ts'])
          fs.writeFileSync(fileC, 'export const c = 2\n', 'utf8')
          callbacks.onEvent(params.sessionId, {
            type: 'error',
            code: 'rate-limit-5h',
            fatal: false,
            message: '已触达 5 小时滚动限额'
          })
          callbacks.onEvent(params.sessionId, {
            type: 'turn.completed',
            turnId: 't-rl',
            stopReason: 'failed'
          })
        }
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {
        // Simulate second file write + turn/diff/updated flushing right as abort is delivered to CLI
        fs.writeFileSync(fileB, 'export const b = 2\n', 'utf8')
        activeAbortCallbacks?.onTurnDiffPaths?.(activeAbortSessionId, ['b.ts'])
        releaseAbortTurn?.()
      },
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-p86a-race-core-'),
      adapters: { codex: adapter }
    })
    cores.push(core)

    // Slow down vcs.getStatus slightly to exercise concurrent in-flight discoverAsync during abortTurn
    const origGetStatus = core.vcs.getStatus.bind(core.vcs)
    let delayStatus = true
    vi.spyOn(core.vcs, 'getStatus').mockImplementation(async (root, kind) => {
      if (delayStatus) {
        await new Promise((r) => setTimeout(r, 40))
      }
      return origGetStatus(root, kind)
    })

    const proj = core.createProject({ name: 'RaceCoreRepo', rootPath: repoDir })
    const sessAbort = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'turbo' })
    const sessRateLimit = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'turbo' })

    const pAbort = core.sendPrompt({ sessionId: sessAbort.id, text: 'abort-race' })
    await waitFor(() => abortTurnReady)

    // Kick off a mid-turn listSessionDiffs right as abortTurn fires to create an async discoverAsync race
    const midPoll = Promise.resolve(core.listSessionDiffs(sessAbort.id))
    await core.abortTurn(sessAbort.id)
    await Promise.all([pAbort, midPoll])

    delayStatus = false
    const abortDiffs = await core.listSessionDiffs(sessAbort.id)
    expect(abortDiffs.map((d) => d.relPath).sort()).toEqual(['a.ts', 'b.ts'])
    const viewA = await core.getFileDiff(proj.id, 'a.ts', { sessionId: sessAbort.id, source: 'session' })
    expect(viewA.canMutate).toBe(true)
    expect(viewA.baselineContent).toBe('export const a = 1\n')
    const viewB = await core.getFileDiff(proj.id, 'b.ts', { sessionId: sessAbort.id, source: 'session' })
    expect(viewB.canMutate).toBe(true)
    expect(viewB.baselineContent).toBe('export const b = 1\n')

    // Non-fatal rate-limit-5h interruption also preserves flushed edit c.ts
    await core.sendPrompt({ sessionId: sessRateLimit.id, text: 'rate-limit-mid-turn' })
    const rlDiffs = await core.listSessionDiffs(sessRateLimit.id)
    expect(rlDiffs.map((d) => d.relPath)).toContain('c.ts')
    const viewC = await core.getFileDiff(proj.id, 'c.ts', { sessionId: sessRateLimit.id, source: 'session' })
    expect(viewC.canMutate).toBe(true)
    expect(viewC.baselineContent).toBe('export const c = 1\n')
  })
})

describe('P8.6a Renderer wiring smoke check', () => {
  it('wires cold-start recovery banner, compacting steer queue, process fold switches, and root-cause highlight', () => {
    const rendererRoot = path.resolve(__dirname, '../src/renderer')
    const appSrc = fs.readFileSync(path.join(rendererRoot, 'App.tsx'), 'utf8')
    const chatPaneSrc = readChatPaneSource()
    const composerSrc = readPromptComposerSource()
    const stepsSrc = fs.readFileSync(path.join(rendererRoot, 'components/AgentStepsCard.tsx'), 'utf8')
    const stylesSrc = readRendererStyles()

    expect(appSrc).toContain('cold-start-recovery-banner')
    expect(appSrc).toContain('一键恢复')
    expect(appSrc).toContain('保持暂停')
    expect(appSrc).toContain('resumeSession')

    expect(chatPaneSrc).toContain('COMPACTING_STEER_QUEUE_TOAST')
    expect(chatPaneSrc).toContain('syncCompactingSessions')
    expect(chatPaneSrc).toContain('globalProcessCollapsed')
    expect(chatPaneSrc).toContain('msg-root-cause-banner')
    expect(chatPaneSrc).toContain('msg-process-toggle-btn')
    expect(chatPaneSrc).toContain('tool-succeeded-fold-bar')
    expect(chatPaneSrc).toContain('resolveSearchAutoExpandPatch')

    expect(composerSrc).toContain('正在压缩上下文，点击后将自动转入压缩后待发队列')
    expect(stepsSrc).toContain('agent-steps-fold-trigger')

    expect(stylesSrc).toContain('.cold-start-recovery-banner {')
    expect(stylesSrc).toContain('.msg-root-cause-banner {')
    expect(stylesSrc).toContain('.msg-process-toggle-btn {')
    expect(stylesSrc).toContain('.tool-succeeded-fold-bar {')
  })
})

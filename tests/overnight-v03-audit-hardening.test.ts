import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IAgentAdapter } from '@core/adapters/types'
import { analyzeQuickEditBuffer, isQuickEditSensitiveRelPath } from '@core/files/QuickEditCodec'
import { QuickEditService, type QuickEditFileHandle } from '@core/files/QuickEditService'
import { HandoffStore } from '@core/handoff/HandoffStore'
import {
  HOST_DISPATCH_RATE_LIMIT,
  MAX_HANDOFF_CONTENT_CHARS,
  type HostMcpEndpoint
} from '@core/mcp/PatchbayHostMcpServer'
import { createPatchbayPaths } from '@core/paths'
import { SessionFtsIndexService } from '@core/search/SessionFtsIndexService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SessionSearchService } from '@core/services/SessionSearchService'
import type { TerminalManager } from '@core/terminal/TerminalManager'
import { WorkspaceFileLock } from '@core/utils/WorkspaceFileLock'
import { GIT_COMMON_ARGS, GIT_NON_INTERACTIVE_ENV } from '@core/vcs/GitProvider'
import { WorktreeError } from '@core/vcs/GitWorktreeService'
import type { ChatMessage, Session, TerminalTabInfo } from '@shared/types'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackCore(core: PatchbayCore): PatchbayCore {
  activeCores.push(core)
  return core
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', [...GIT_COMMON_ARGS, ...args], {
    cwd,
    env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true })
  runGit(repoDir, ['init', '-b', 'main'])
  runGit(repoDir, ['config', 'user.name', 'Patchbay Test'])
  runGit(repoDir, ['config', 'user.email', 'test@patchbay.local'])
  runGit(repoDir, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\nmain-initial\n', 'utf8')
  runGit(repoDir, ['add', 'app.txt'])
  runGit(repoDir, ['commit', '-m', 'chore: initial commit'])
}

function createFakeTerminalManager() {
  const tabs = new Map<string, TerminalTabInfo>()
  let seq = 0
  const manager = {
    listByProject(projectId: string) {
      return [...tabs.values()].filter((t) => t.projectId === projectId)
    },
    listAll() {
      return [...tabs.values()]
    },
    create(projectId: string, cwd: string, title?: string): TerminalTabInfo {
      const id = `term-${++seq}`
      const tab: TerminalTabInfo = {
        terminalId: id,
        projectId,
        title: title ?? `Terminal ${seq}`,
        cwd,
        shell: 'pwsh',
        alive: true,
        createdAt: Date.now()
      }
      tabs.set(id, tab)
      return tab
    },
    write() {},
    resize() {},
    close(terminalId: string) {
      tabs.delete(terminalId)
    },
    subscribe() {
      return () => {}
    },
    disposeAll() {
      tabs.clear()
    }
  }
  return manager as unknown as TerminalManager
}

function createControllableAdapter(
  engine: 'agy' | 'codex',
  opts?: {
    holdTurn?: boolean
    closeHook?: (sessionId: string) => Promise<void>
    forkExternalSession?: IAgentAdapter['forkExternalSession']
  }
): IAgentAdapter & { releaseAllTurns: () => void; closedSessionIds: string[] } {
  const resolvers: Array<() => void> = []
  const closedSessionIds: string[] = []
  return {
    engine,
    supportsSteer: engine === 'codex',
    closedSessionIds,
    ensureSession: vi.fn(async (params) => params.externalSessionId ?? `ext-${params.sessionId}`),
    sendPrompt: vi.fn(async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `turn-${Date.now()}` })
      if (opts?.holdTurn) {
        await new Promise<void>((resolve) => resolvers.push(resolve))
      }
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: `reply:${params.text}` })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: `turn-${Date.now()}`,
        stopReason: 'end_turn'
      })
    }),
    ...(opts?.forkExternalSession ? { forkExternalSession: opts.forkExternalSession } : {}),
    setMode: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    abortTurn: vi.fn(async () => {
      while (resolvers.length > 0) resolvers.pop()!()
    }),
    compactSession: vi.fn(async () => ({ method: 'noop' })),
    closeSession: vi.fn(async (sessionId: string) => {
      closedSessionIds.push(sessionId)
      await opts?.closeHook?.(sessionId)
    }),
    disposeAll: vi.fn(async () => {
      while (resolvers.length > 0) resolvers.pop()!()
    }),
    releaseAllTurns: () => {
      while (resolvers.length > 0) resolvers.pop()!()
    }
  }
}

async function callTool(
  endpoint: HostMcpEndpoint,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${endpoint.token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  })
  expect(res.status).toBe(200)
  const json = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text: string }> }
  }
  return {
    isError: json.result?.isError === true,
    payload: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
  }
}

afterEach(async () => {
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.0 audit hardening — Host MCP 15-tool boundary & concurrency guards', () => {
  it('rejects mixed batch assignments with groupId/sortOrder, invalid groupId/pinned/archived/title types, archiving active turns, and sanitizes title control chars', async () => {
    const dataRoot = makeTempDir('pb-v03-mcp-data-')
    const repoDir = makeTempDir('pb-v03-mcp-repo-')
    const agyAdapter = createControllableAdapter('agy', { holdTurn: true })
    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: { agy: agyAdapter, codex: createControllableAdapter('codex') }
      })
    )

    const project = core.createProject({ name: 'AuditProj', rootPath: repoDir })
    const caller = core.createSession({ projectId: project.id, title: 'Caller', mode: 'auto' })
    const runningTarget = core.createSession({
      projectId: project.id,
      title: 'Running Worker',
      engine: 'agy',
      mode: 'auto'
    })
    const ep = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    // 1. update_project must reject mixing batch assignments with groupId or sortOrder
    const mixedGroup = await callTool(ep, 'update_project', {
      assignments: [{ projectId: project.id, groupId: null }],
      groupId: null
    })
    expect(mixedGroup.isError).toBe(true)
    expect(String(mixedGroup.payload.error)).toContain('Cannot combine batch "assignments"')

    const mixedOrder = await callTool(ep, 'update_project', {
      assignments: [{ projectId: project.id, groupId: null }],
      sortOrder: 0
    })
    expect(mixedOrder.isError).toBe(true)
    expect(String(mixedOrder.payload.error)).toContain('Cannot combine batch "assignments"')

    // 2. create_session rejects non-string groupId and sanitizes control characters in title
    const badGroupId = await callTool(ep, 'create_session', {
      title: 'Bad Group',
      groupId: 12345
    })
    expect(badGroupId.isError).toBe(true)
    expect(String(badGroupId.payload.error)).toContain('Invalid groupId')

    const sanitizedCreate = await callTool(ep, 'create_session', {
      title: 'Line1\r\nLine2\t\x00End'
    })
    expect(sanitizedCreate.isError).toBe(false)
    expect((sanitizedCreate.payload.session as Record<string, unknown>).title).toBe('Line1 Line2 End')

    // 3. update_session rejects non-boolean pinned/archived, non-string title, and sanitizes control chars
    const badPinned = await callTool(ep, 'update_session', { pinned: 'true' })
    expect(badPinned.isError).toBe(true)
    expect(String(badPinned.payload.error)).toContain('Invalid pinned')

    const badArchived = await callTool(ep, 'update_session', { archived: 1 })
    expect(badArchived.isError).toBe(true)
    expect(String(badArchived.payload.error)).toContain('Invalid archived')

    const badTitle = await callTool(ep, 'update_session', { title: 42 })
    expect(badTitle.isError).toBe(true)
    expect(String(badTitle.payload.error)).toContain('Invalid title')

    const sanitizedUpdate = await callTool(ep, 'update_session', {
      title: 'Clean\nTitle\x07Here'
    })
    expect(sanitizedUpdate.isError).toBe(false)
    expect((sanitizedUpdate.payload.session as Record<string, unknown>).title).toBe('Clean Title Here')

    // 4. update_session must refuse archiving an actively running session (both target and self)
    await core.startPromptAsync({ sessionId: runningTarget.id, text: 'Long running work' })
    await vi.waitFor(() => {
      expect(core.getSessionRuntime(runningTarget.id).hasActiveTurn).toBe(true)
      expect(agyAdapter.sendPrompt).toHaveBeenCalled()
    })

    const archiveRunningErr = await callTool(ep, 'update_session', {
      sessionId: runningTarget.id,
      archived: true
    })
    expect(archiveRunningErr.isError).toBe(true)
    expect(String(archiveRunningErr.payload.error)).toContain('正在运行中')
    expect(core.repo.getSession(runningTarget.id)?.archivedAt).toBeNull()

    // Self-archiving while calling session itself has an active turn is also refused
    const runningEp = (await core.hostMcp.issueSessionEndpoint(runningTarget.id))!
    const selfArchiveErr = await callTool(runningEp, 'update_session', { archived: true })
    expect(selfArchiveErr.isError).toBe(true)
    expect(String(selfArchiveErr.payload.error)).toContain('正在运行中')

    agyAdapter.releaseAllTurns()
    await vi.waitFor(() =>
      expect(core.getSessionRuntime(runningTarget.id).hasActiveTurn).toBe(false)
    )

    // Once idle, archiving succeeds cleanly
    const archiveIdleOk = await callTool(ep, 'update_session', {
      sessionId: runningTarget.id,
      archived: true
    })
    expect(archiveIdleOk.isError).toBe(false)
    expect((archiveIdleOk.payload.session as Record<string, unknown>).archived).toBe(true)
  })

  it('truncates multi-byte UTF-8 and emoji handoff documents without emitting U+FFFD or broken surrogate pairs', async () => {
    const dataRoot = makeTempDir('pb-v03-handoff-data-')
    const repoDir = makeTempDir('pb-v03-handoff-repo-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new HandoffStore(paths)

    // 1. Direct HandoffStore.readBoundedAsync cut mid-UTF-8 sequence (3-byte Chinese + 4-byte emoji)
    const cjkBody = '中文交接文档测试内容'.repeat(20) // 30 bytes per repeat
    store.write('sess-utf8', 'cjk-handoff.md', cjkBody)
    // Cut at 10 bytes (3 * 3 + 1 trailing byte of the 4th Chinese char)
    const boundedCjk = await store.readBoundedAsync('sess-utf8', 'cjk-handoff.md', 10)
    expect(boundedCjk.bytesTruncated).toBe(true)
    expect(boundedCjk.content).toBe('中文交')
    expect(boundedCjk.content).not.toContain('\uFFFD')

    const emojiBody = '🚀🔥✨🎯'.repeat(10) // 4 bytes per emoji
    store.write('sess-utf8', 'emoji-handoff.md', emojiBody)
    // Cut at 6 bytes (4 bytes for 🚀 + 2 trailing bytes of 🔥)
    const boundedEmoji = await store.readBoundedAsync('sess-utf8', 'emoji-handoff.md', 6)
    expect(boundedEmoji.bytesTruncated).toBe(true)
    expect(boundedEmoji.content).toBe('🚀')
    expect(boundedEmoji.content).not.toContain('\uFFFD')

    // 2. Host MCP get_session_review char-level truncation must not split a UTF-16 surrogate pair
    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: {
          agy: createControllableAdapter('agy'),
          codex: createControllableAdapter('codex')
        }
      })
    )
    const project = core.createProject({ name: 'HandoffProj', rootPath: repoDir })
    const sess = core.createSession({ projectId: project.id, title: 'Review', mode: 'auto' })
    const ep = (await core.hostMcp.issueSessionEndpoint(sess.id))!

    // Place a 2-code-unit surrogate pair (`🚀`) straddling index MAX_HANDOFF_CONTENT_CHARS - 1 and MAX_HANDOFF_CONTENT_CHARS
    const straddlingContent = `${'A'.repeat(MAX_HANDOFF_CONTENT_CHARS - 1)}🚀TAIL`
    core.handoffs.write(sess.id, 'surrogate-boundary.md', straddlingContent)

    const review = await callTool(ep, 'get_session_review', {
      sessionId: sess.id,
      handoffFileName: 'surrogate-boundary.md'
    })
    expect(review.isError).toBe(false)
    const doc = review.payload.handoffDocument as {
      content: string
      truncated: boolean
      sizeBytes: number
    }
    expect(doc.truncated).toBe(true)
    expect(doc.content.length).toBe(MAX_HANDOFF_CONTENT_CHARS - 1)
    // Verify zero lone UTF-16 surrogates in returned string
    const lastCharCode = doc.content.charCodeAt(doc.content.length - 1)
    expect(lastCharCode < 0xd800 || lastCharCode > 0xdfff).toBe(true)
  })

  it('enforces per-session and host-wide dispatch rate limits atomically under concurrent Promise.all bursts', async () => {
    const dataRoot = makeTempDir('pb-v03-rate-data-')
    const repoDir = makeTempDir('pb-v03-rate-repo-')
    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: {
          agy: createControllableAdapter('agy'),
          codex: createControllableAdapter('codex')
        }
      })
    )
    const project = core.createProject({ name: 'BurstProj', rootPath: repoDir })
    const callers = Array.from({ length: 4 }, (_, i) =>
      core.createSession({ projectId: project.id, title: `Caller-${i}`, mode: 'auto' })
    )
    const endpoints = await Promise.all(
      callers.map(async (s) => (await core.hostMcp.issueSessionEndpoint(s.id))!)
    )

    // Burst 15 concurrent create_session calls from caller 0 -> exactly 10 succeed, 5 rate-limited
    const burst0 = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        callTool(endpoints[0]!, 'create_session', { title: `Burst0-${i}` })
      )
    )
    expect(burst0.filter((r) => !r.isError)).toHaveLength(10)
    expect(burst0.filter((r) => r.isError)).toHaveLength(5)

    // Burst 10 each from callers 1, 2, 3 concurrently (30 more -> total allowed host-wide = 30, so 20 succeed & 10 rejected)
    const burstRest = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) =>
        callTool(endpoints[1]!, 'create_session', { title: `Burst1-${i}` })
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        callTool(endpoints[2]!, 'create_session', { title: `Burst2-${i}` })
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        callTool(endpoints[3]!, 'create_session', { title: `Burst3-${i}` })
      )
    ])
    const totalSucceeded =
      burst0.filter((r) => !r.isError).length + burstRest.filter((r) => !r.isError).length
    expect(totalSucceeded).toBe(HOST_DISPATCH_RATE_LIMIT)
  })
})

describe('v0.3.0 audit hardening — Worktree lifecycle concurrency & native fork cleanup', () => {
  it('blocks concurrent forkSessionFromMessage, writeProjectFile, and createTerminal while removeWorktree is shutting down', async () => {
    const dataRoot = makeTempDir('pb-v03-wt-race-data-')
    const repoDir = makeTempDir('pb-v03-wt-race-repo-')
    initGitRepo(repoDir)

    let releaseClose!: () => void
    let enteredClose!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    const closeEntered = new Promise<void>((resolve) => {
      enteredClose = resolve
    })

    const agyAdapter = createControllableAdapter('agy', {
      closeHook: async (sessionId) => {
        if (sessionId === wtSession.id) {
          enteredClose()
          await closeGate
        }
      }
    })
    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        terminals: createFakeTerminalManager(),
        adapters: { agy: agyAdapter, codex: createControllableAdapter('codex') }
      })
    )

    const project = core.createProject({ name: 'WtRace', rootPath: repoDir })
    const wtSession = await core.createSession({
      projectId: project.id,
      title: 'WT Session',
      engine: 'agy',
      mode: 'auto',
      worktree: { mode: 'create', branch: 'wt/race-check' }
    })
    const wtPath = wtSession.worktreePath!
    expect(wtPath).toBeTruthy()

    // Seed a message so forkSessionFromMessage can target a valid messageId
    const seedMsg: ChatMessage = {
      id: 'msg-seed-1',
      sessionId: wtSession.id,
      role: 'user',
      content: 'hello worktree',
      createdAt: Date.now()
    }
    await core.messageStore.saveMessagesAsync(wtSession.id, [seedMsg])

    const wtFileBuf = fs.readFileSync(path.join(wtPath, 'app.txt'))
    const analyzed = analyzeQuickEditBuffer(wtFileBuf)

    // Start removeWorktree and pause inside adapter.closeSession while removingWorktrees lock is held
    const removePromise = core.removeWorktree(project.id, {
      worktreePath: wtPath,
      force: true,
      deleteBranch: true,
      forceDeleteBranch: true
    })
    await closeEntered

    // 1. Concurrent fork inheriting sourceSession.worktreePath must be rejected
    await expect(
      core.forkSessionFromMessage({
        sourceSessionId: wtSession.id,
        upToMessageId: seedMsg.id
      })
    ).rejects.toThrow(/正在删除中/)

    // 2. Concurrent Quick Edit writeProjectFile targeting removing worktree must return WORKTREE_UNAVAILABLE
    const writeRes = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: wtPath,
      relPath: 'app.txt',
      expectedSha256: analyzed.sha256!,
      content: 'mutated during remove\n'
    })
    expect(writeRes.ok).toBe(false)
    if (!writeRes.ok) {
      expect(writeRes.code).toBe('WORKTREE_UNAVAILABLE')
    }

    // 3. Concurrent createTerminal targeting removing worktree must reject before spawning PTY
    await expect(core.createTerminal(project.id, 'Late Term', wtPath)).rejects.toThrow(/正在删除中/)

    // Release shutdown gate and verify removeWorktree completes cleanly
    releaseClose()
    const removed = await removePromise
    expect(removed.removedPath).toBe(wtPath)
    expect(removed.branchDeleted).toBe(true)
  })

  it('rejects forkSessionFromMessage when inherited worktree directory was deleted externally and closes leaked native fork adapter on persistence failure', async () => {
    const dataRoot = makeTempDir('pb-v03-wt-fork-data-')
    const repoDir = makeTempDir('pb-v03-wt-fork-repo-')
    initGitRepo(repoDir)

    let forkedTargetId: string | null = null
    const codexAdapter = createControllableAdapter('codex', {
      forkExternalSession: vi.fn(async (params) => {
        forkedTargetId = params.targetSessionId
        return { externalSessionId: `ext-forked-${params.targetSessionId}` }
      })
    })
    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: { agy: createControllableAdapter('agy'), codex: codexAdapter }
      })
    )

    const project = core.createProject({ name: 'ForkGuard', rootPath: repoDir })

    // Case A: Native fork succeeds on adapter, then createNativeForkedSession fails -> adapter.closeSession MUST be called and new worktree rolled back
    const source = core.createSession({
      projectId: project.id,
      title: 'Native Source',
      engine: 'codex',
      mode: 'auto'
    })
    core.repo.updateSession(source.id, { externalSessionId: 'ext-source-1' })
    const msg: ChatMessage = {
      id: 'msg-native-1',
      sessionId: source.id,
      role: 'assistant',
      content: 'done',
      turnId: 'turn-1',
      createdAt: Date.now()
    }
    await core.messageStore.saveMessagesAsync(source.id, [msg])

    const spy = vi
      .spyOn(core.handoffPack, 'createNativeForkedSession')
      .mockImplementationOnce(() => {
        throw new Error('simulated sqlite failure during native fork commit')
      })

    await expect(
      core.forkSessionFromMessage({
        sourceSessionId: source.id,
        upToMessageId: msg.id,
        worktree: { mode: 'create', branch: 'wt/native-fail-rollback' }
      })
    ).rejects.toThrow('simulated sqlite failure')

    spy.mockRestore()
    expect(forkedTargetId).toBeTruthy()
    expect(codexAdapter.closedSessionIds).toContain(forkedTargetId)

    // Newly created worktree was also rolled back
    const remainingWts = await core.listWorktrees(project.id, { includeStatus: false })
    expect(remainingWts.some((w) => w.branch === 'wt/native-fail-rollback')).toBe(false)

    // Case B: Inherited worktree directory deleted externally on disk -> forkSessionFromMessage fails with WORKTREE_NOT_FOUND
    const wtSess = await core.createSession({
      projectId: project.id,
      title: 'Externally Deleted WT',
      engine: 'codex',
      mode: 'auto',
      worktree: { mode: 'create', branch: 'wt/external-del' }
    })
    await core.messageStore.saveMessagesAsync(wtSess.id, [
      { id: 'msg-wt-1', sessionId: wtSess.id, role: 'user', content: 'hi', createdAt: Date.now() }
    ])
    fs.rmSync(wtSess.worktreePath!, { recursive: true, force: true })

    await expect(
      core.forkSessionFromMessage({
        sourceSessionId: wtSess.id,
        upToMessageId: 'msg-wt-1'
      })
    ).rejects.toThrow(WorktreeError)
  })
})

describe('v0.3.0 audit hardening — FTS5 concurrent cold-start search & QuickEdit empty/sensitive edge cases', () => {
  it('never drops search hits when concurrent searchAsync calls supersede each other on a cold unindexed session', async () => {
    const dataRoot = makeTempDir('pb-v03-fts-race-')
    const paths = createPatchbayPaths(dataRoot)
    const now = Date.now()

    const project = {
      id: 'proj-fts-race',
      groupId: null,
      name: 'FtsRace',
      rootPath: dataRoot,
      vcsType: 'none' as const,
      sortOrder: 0,
      defaultEngine: 'agy' as const,
      defaultModel: null,
      defaultMode: null,
      createdAt: now
    }
    const coldSession: Session = {
      id: 'sess-cold-race',
      projectId: project.id,
      groupId: null,
      title: 'Cold Session',
      engine: 'agy',
      externalSessionId: null,
      model: null,
      mode: 'auto',
      status: 'idle',
      unread: false,
      pinned: false,
      neverExpire: false,
      tags: [],
      sortOrder: 0,
      archivedAt: null,
      parentSessionId: null,
      handoffPath: null,
      createdAt: now,
      lastActiveAt: now
    }

    paths.ensureSessionDirs(coldSession.id)
    const messages: ChatMessage[] = [
      {
        id: 'm-race-1',
        sessionId: coldSession.id,
        role: 'assistant',
        content: 'Found critical race token QuantumNeedle42 in cold unindexed session.',
        createdAt: now
      }
    ]
    fs.writeFileSync(paths.sessionMessagesPath(coldSession.id), JSON.stringify(messages), 'utf8')

    const repoStub = {
      listSessions: () => [coldSession],
      listProjects: () => [project]
    }
    const fts = new SessionFtsIndexService(paths, repoStub, {
      inMemory: true,
      reconcileInitialDelayMs: 60_000
    })
    const search = new SessionSearchService(paths, repoStub, { ftsIndex: fts })

    try {
      // Trigger two concurrent searchAsync calls against the same cold unindexed session.
      // Call #1's indexSessionAsync is superseded by Call #2 while awaiting fs.promises.stat/readFile.
      // Neither call may silently miss the match!
      const [res1, res2] = await Promise.all([
        search.searchAsync({ query: 'QuantumNeedle42' }),
        search.searchAsync({ query: 'QuantumNeedle42' })
      ])

      expect(res1.hits).toHaveLength(1)
      expect(res1.hits[0]?.sessionId).toBe(coldSession.id)
      expect(res2.hits).toHaveLength(1)
      expect(res2.hits[0]?.sessionId).toBe(coldSession.id)
    } finally {
      search.dispose()
    }
  })

  it('handles 0-byte QuickEdit transitions, empty-file rollback, and NTFS sensitive filename edge variants', async () => {
    const repoDir = makeTempDir('pb-v03-qe-edge-')
    const fileLock = new WorkspaceFileLock()
    const svc = new QuickEditService({ fileLock })

    // 1. 0-byte empty file -> non-empty -> cleared back to 0-byte
    const emptyFile = path.join(repoDir, 'empty.txt')
    fs.writeFileSync(emptyFile, Buffer.alloc(0))
    const emptyMeta = analyzeQuickEditBuffer(fs.readFileSync(emptyFile))
    expect(emptyMeta.contentEditability).toEqual({ allowed: true })

    const growRes = await svc.writeFile(repoDir, 'empty.txt', emptyMeta.sha256!, 'hello\nworld')
    expect(growRes.ok).toBe(true)
    if (!growRes.ok) throw new Error('expected growRes ok')
    expect(growRes.changed).toBe(true)
    expect(fs.readFileSync(emptyFile, 'utf8')).toBe('hello\nworld')

    const clearRes = await svc.writeFile(repoDir, 'empty.txt', growRes.file.sha256!, '')
    expect(clearRes.ok).toBe(true)
    if (!clearRes.ok) throw new Error('expected clearRes ok')
    expect(clearRes.changed).toBe(true)
    expect(fs.readFileSync(emptyFile).length).toBe(0)

    // 2. Partial write failure on an originally 0-byte file rolls back cleanly to exact 0 bytes
    const failOnceFile = path.join(repoDir, 'rollback-empty.txt')
    fs.writeFileSync(failOnceFile, Buffer.alloc(0))
    const rollbackMeta = analyzeQuickEditBuffer(fs.readFileSync(failOnceFile))

    let failFirstWrite = true
    const flakySvc = new QuickEditService({
      fileLock,
      fsOps: {
        open: async (targetPath, flags) => {
          const realHandle = await fs.promises.open(targetPath, flags)
          const wrapped: QuickEditFileHandle = {
            stat: () => realHandle.stat(),
            read: (b, o, l, p) => realHandle.read(b, o, l, p),
            write: async (b, o, l, p) => {
              if (failFirstWrite && l > 3) {
                failFirstWrite = false
                // Write partial 3 bytes then simulate I/O failure
                await realHandle.write(b, o, 3, p)
                throw Object.assign(new Error('Simulated mid-write EIO'), { code: 'EIO' })
              }
              return realHandle.write(b, o, l, p)
            },
            truncate: (len) => realHandle.truncate(len),
            datasync: () => realHandle.datasync(),
            close: () => realHandle.close()
          }
          return wrapped
        }
      }
    })
    const failWriteRes = await flakySvc.writeFile(
      repoDir,
      'rollback-empty.txt',
      rollbackMeta.sha256!,
      'partial write content'
    )
    expect(failWriteRes.ok).toBe(false)
    if (!failWriteRes.ok) {
      expect(failWriteRes.code).toBe('WRITE_FAILED')
      expect(failWriteRes.message).toContain('已回滚')
    }
    expect(fs.readFileSync(failOnceFile).length).toBe(0)

    // 3. NTFS trailing space/dot, ADS stream, and reserved device names blocked while .env.example stays allowed
    expect(isQuickEditSensitiveRelPath('.env.local ')).toBe(true)
    expect(isQuickEditSensitiveRelPath('.git./config')).toBe(true)
    expect(isQuickEditSensitiveRelPath('notes.txt:stream')).toBe(true)
    expect(isQuickEditSensitiveRelPath('.env.example')).toBe(false)
    expect(isQuickEditSensitiveRelPath('.env.template')).toBe(false)

    const envExamplePath = path.join(repoDir, '.env.example')
    fs.writeFileSync(envExamplePath, 'API_URL=http://localhost\n', 'utf8')
    const envMeta = analyzeQuickEditBuffer(fs.readFileSync(envExamplePath))
    const envWrite = await svc.writeFile(
      repoDir,
      '.env.example',
      envMeta.sha256!,
      'API_URL=http://127.0.0.1\n'
    )
    expect(envWrite.ok).toBe(true)

    const reservedRes = await svc.writeFile(repoDir, 'sub/con.txt', envMeta.sha256!, 'blocked')
    expect(reservedRes.ok).toBe(false)
    if (!reservedRes.ok) {
      expect(reservedRes.code).toBe('PATH_DENIED')
    }
  })
})

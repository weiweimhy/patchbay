import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { TerminalManager } from '@core/terminal/TerminalManager'
import { GIT_COMMON_ARGS, GIT_NON_INTERACTIVE_ENV } from '@core/vcs/GitProvider'
import { normalizeWorktreePathKey, WorktreeError } from '@core/vcs/GitWorktreeService'
import type { RemoteGatewayConfig } from '@shared/gateway'
import type { TerminalTabInfo } from '@shared/types'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackCore(core: PatchbayCore): PatchbayCore {
  cores.push(core)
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
  const closedIds: string[] = []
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
      if (tabs.delete(terminalId)) {
        closedIds.push(terminalId)
      }
    },
    subscribe() {
      return () => {}
    },
    disposeAll() {
      tabs.clear()
    }
  }
  return { manager: manager as unknown as TerminalManager, tabs, closedIds }
}

function createRecordingAdapter(
  engine: 'agy' | 'codex',
  opts?: {
    onFork?: IAgentAdapter['forkExternalSession']
    sendApprovalOnPrompt?: boolean
  }
) {
  const sendCwds: string[] = []
  const ensureCwds: string[] = []
  const closedSessionIds: string[] = []
  const approvalResponses: Array<{ sessionId: string; requestId: string; decision: string }> = []

  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params) {
      ensureCwds.push(params.cwd)
      return params.externalSessionId ?? `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      sendCwds.push(params.cwd)
      callbacks.onExternalSessionId?.(params.sessionId, `ext-${engine}-${params.sessionId}`)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `turn-${sendCwds.length}` })
      if (opts?.sendApprovalOnPrompt) {
        callbacks.onEvent(params.sessionId, {
          type: 'approval.request',
          requestId: 'req-wt-1',
          kind: 'file',
          summary: 'Write src/ok.ts',
          rawPayload: { path: path.join(params.cwd, 'src', 'ok.ts') }
        })
      }
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'ok' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: `turn-${sendCwds.length}`,
        stopReason: 'end_turn'
      })
    },
    async respondApproval(sessionId, requestId, decision) {
      approvalResponses.push({ sessionId, requestId, decision })
    },
    async setMode() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'native' }
    },
    async closeSession(sessionId) {
      closedSessionIds.push(sessionId)
    },
    async disposeAll() {},
    ...(opts?.onFork ? { forkExternalSession: opts.onFork } : {})
  }

  return { adapter, sendCwds, ensureCwds, closedSessionIds, approvalResponses }
}

const baseGatewayConfig: RemoteGatewayConfig = {
  ...DEFAULT_SETTINGS.remoteGateway!,
  enabled: true,
  allowRemoteDiscard: false,
  forceApprovalForRemote: true,
  allowRemoteTerminal: false,
  allowRemoteExternalIde: false
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

describe('P10.2 Worktree lifecycle, effectiveCwd propagation & guards', () => {
  it('isolates effectiveCwd across turns, resume, diff, VCS, files, terminal, IDE, export, handoff, approval and rejects arbitrary path injection', async () => {
    const sandbox = makeTempDir('pb-p102-iso-')
    const repoDir = path.join(sandbox, 'demo-repo')
    const outsideDir = path.join(sandbox, 'outside-dir')
    const dataRoot = path.join(sandbox, 'appdata')
    initGitRepo(repoDir)
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8')

    const agyRec = createRecordingAdapter('agy', { sendApprovalOnPrompt: true })
    const codexRec = createRecordingAdapter('codex')
    const fakeTerms = createFakeTerminalManager()
    const ideOpens: string[] = []

    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        adapters: { agy: agyRec.adapter, codex: codexRec.adapter },
        terminals: fakeTerms.manager,
        externalIdeService: {
          listPresets: async () => [],
          open: async (projectRoot: string) => {
            ideOpens.push(projectRoot)
            return { launched: true, executablePath: 'code', args: [projectRoot] }
          },
          testLaunch: async () => ({ launched: true, executablePath: 'code', args: [] })
        } as unknown as PatchbayCore['externalIde']
      })
    )

    const project = core.createProject({ rootPath: repoDir, name: 'demo' })
    const wt = await core.createWorktree(project.id, { branch: 'feat/wt-iso' })
    expect(wt.branch).toBe('feat/wt-iso')
    expect(fs.existsSync(wt.path)).toBe(true)

    // Write distinct content to main vs worktree
    fs.writeFileSync(path.join(wt.path, 'wt-only.txt'), 'hello from wt\n', 'utf8')

    // Sync createSession when worktree is omitted
    const mainSession = core.createSession({ projectId: project.id, engine: 'agy', title: 'Main' })
    expect(mainSession.worktreePath).toBeNull()

    // Async createSession when worktree is supplied
    const wtSession = await core.createSession({
      projectId: project.id,
      engine: 'agy',
      title: 'WT',
      mode: 'approve-edits',
      worktree: { mode: 'existing', worktreePath: wt.path }
    })
    expect(normalizeWorktreePathKey(wtSession.worktreePath!)).toBe(normalizeWorktreePathKey(wt.path))
    expect(wtSession.worktreeBranch).toBe('feat/wt-iso')

    // Approval rule added with absolute path inside worktree normalizes relative to worktree
    const rule = core.addApprovalRule({
      scope: 'session',
      sessionId: wtSession.id,
      kind: 'file',
      matchType: 'exact',
      pattern: path.join(wt.path, 'src', 'ok.ts')
    })
    expect(rule.pattern).toBe('src/ok.ts')

    // sendPrompt & resumeSession pass effectiveCwd
    await core.sendPrompt({ sessionId: mainSession.id, text: 'hi main' })
    await core.sendPrompt({ sessionId: wtSession.id, text: 'hi wt' })
    expect(normalizeWorktreePathKey(agyRec.sendCwds[0]!)).toBe(normalizeWorktreePathKey(repoDir))
    expect(normalizeWorktreePathKey(agyRec.sendCwds[1]!)).toBe(normalizeWorktreePathKey(wt.path))

    // Wait a tick for rule-based auto-approval response dispatch
    await new Promise((r) => setTimeout(r, 20))
    expect(agyRec.approvalResponses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: wtSession.id, requestId: 'req-wt-1', decision: 'allow' })
      ])
    )

    await core.resumeSession(wtSession.id)
    expect(normalizeWorktreePathKey(agyRec.ensureCwds[0]!)).toBe(normalizeWorktreePathKey(wt.path))

    // Session Diff & Baseline isolation
    await core.captureBaseline(wtSession.id, 'app.txt')
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\nmain-edited\n', 'utf8')
    fs.writeFileSync(path.join(wt.path, 'app.txt'), 'line1\nwt-edited\n', 'utf8')

    const wtDiffs = await core.listSessionDiffs(wtSession.id)
    expect(wtDiffs.map((d) => d.relPath)).toContain('app.txt')
    const wtFileDiff = await core.getFileDiff(project.id, 'app.txt', {
      source: 'session',
      sessionId: wtSession.id
    })
    expect(wtFileDiff.diskContent).toContain('wt-edited')
    expect(wtFileDiff.diskContent).not.toContain('main-edited')

    // Reverting wt session diff only restores wt file, leaving main untouched
    await core.revertAllDiff(wtSession.id, 'app.txt')
    expect(fs.readFileSync(path.join(wt.path, 'app.txt'), 'utf8')).toContain('main-initial')
    expect(fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8')).toContain('main-edited')

    // Project-scoped VCS & file tree honor validated worktreePath
    expect(await core.getVcsBranch(project.id)).toBe('main')
    expect(await core.getVcsBranch(project.id, wt.path)).toBe('feat/wt-iso')
    const wtStatus = await core.getVcsStatus(project.id, wt.path)
    expect(wtStatus.some((s) => s.relPath === 'wt-only.txt')).toBe(true)
    const wtRead = await core.readProjectFile(project.id, 'wt-only.txt', wt.path)
    expect(wtRead.content).toContain('hello from wt')
    const wtEntries = await core.listDirectory(project.id, '', wt.path)
    expect(wtEntries.some((e) => e.name === 'wt-only.txt')).toBe(true)
    const wtSearch = await core.searchProjectFiles(project.id, 'wt-only', 10, {
      worktreePath: wt.path
    })
    expect(wtSearch.some((m) => m.relPath === 'wt-only.txt')).toBe(true)

    // Arbitrary unregistered path injection must be rejected
    await expect(core.readProjectFile(project.id, 'secret.txt', outsideDir)).rejects.toMatchObject({
      code: 'WORKTREE_INVALID_PATH'
    })
    await expect(core.getVcsStatus(project.id, outsideDir)).rejects.toMatchObject({
      code: 'WORKTREE_INVALID_PATH'
    })
    await expect(
      core.getFileDiff(project.id, 'secret.txt', { source: 'vcs', worktreePath: outsideDir })
    ).rejects.toMatchObject({
      code: 'WORKTREE_INVALID_PATH'
    })

    // Terminal & External IDE use validated worktree root
    const term = await core.createTerminal(project.id, 'wt', wt.path)
    expect(normalizeWorktreePathKey(term.cwd)).toBe(normalizeWorktreePathKey(wt.path))
    await expect(core.createTerminal(project.id, 'bad', outsideDir)).rejects.toMatchObject({
      code: 'WORKTREE_INVALID_PATH'
    })
    await core.openInExternalIde({ projectId: project.id, worktreePath: wt.path })
    expect(normalizeWorktreePathKey(ideOpens[0]!)).toBe(normalizeWorktreePathKey(wt.path))

    // Markdown export reflects worktree path & branch
    const exported = core.exportSessionMarkdown(wtSession.id, {
      includeUsageHeader: false,
      includeThinking: false,
      includeToolCalls: false
    })
    expect(exported.markdown).toContain('feat/wt-iso')
    expect(exported.markdown).toContain(path.basename(wt.path))

    // Engine switch handoff reads from worktree and preserves worktree binding
    const preview = await core.prepareEngineSwitchHandoff(wtSession.id, 'codex')
    expect(preview.handoffMarkdown).toContain('feat/wt-iso')
    expect(preview.handoffMarkdown).toContain('wt-only.txt')
    const switched = await core.switchSessionEngine({
      sourceSessionId: wtSession.id,
      targetEngine: 'codex',
      handoffMarkdown: preview.handoffMarkdown
    })
    expect(normalizeWorktreePathKey(switched.newSession.worktreePath!)).toBe(
      normalizeWorktreePathKey(wt.path)
    )
    expect(switched.newSession.worktreeBranch).toBe('feat/wt-iso')
  })

  it('atomically rolls back newly created worktrees on createSession/fork failure, preserves existing branches, and annotates handoff forks', async () => {
    const sandbox = makeTempDir('pb-p102-rb-')
    const repoDir = path.join(sandbox, 'demo-repo')
    const dataRoot = path.join(sandbox, 'appdata')
    initGitRepo(repoDir)
    runGit(repoDir, ['branch', 'pre-existing-branch'])

    const agyRec = createRecordingAdapter('agy', {
      onFork: async () => null
    })
    const core = trackCore(new PatchbayCore({ dataRoot, adapters: { agy: agyRec.adapter } }))
    const project = core.createProject({ rootPath: repoDir, name: 'demo' })

    // 1. createSession rollback on DB failure
    const origCreate = core.repo.createSession.bind(core.repo)
    const createSpy = vi.spyOn(core.repo, 'createSession').mockImplementationOnce(() => {
      throw new Error('simulated db failure on create')
    })
    await expect(
      core.createSession({
        projectId: project.id,
        engine: 'agy',
        worktree: { mode: 'create', branch: 'wt/rollback-create' }
      })
    ).rejects.toThrow('simulated db failure on create')
    createSpy.mockImplementation(origCreate)

    expect((await core.listWorktrees(project.id, { includeStatus: false })).length).toBe(1)
    expect(runGit(repoDir, ['branch', '--list', 'wt/rollback-create'])).toBe('')

    // 2. Seed source session with 1 message for fork tests
    const source = core.createSession({ projectId: project.id, engine: 'agy', title: 'Source' })
    await core.sendPrompt({ sessionId: source.id, text: 'hello' })
    const msgs = core.getSessionMessages(source.id)
    const lastMsg = msgs[msgs.length - 1]!

    // 3. forkSessionFromMessage rollback on handoff write failure (removes worktree AND new branch)
    const writeSpy = vi.spyOn(core.handoffs, 'write').mockImplementationOnce(() => {
      throw new Error('simulated handoff failure')
    })
    await expect(
      core.forkSessionFromMessage({
        sourceSessionId: source.id,
        upToMessageId: lastMsg.id,
        worktree: { mode: 'create', branch: 'wt/rollback-fork' }
      })
    ).rejects.toThrow('simulated handoff failure')
    writeSpy.mockRestore()

    expect((await core.listWorktrees(project.id, { includeStatus: false })).length).toBe(1)
    expect(runGit(repoDir, ['branch', '--list', 'wt/rollback-fork'])).toBe('')

    // 4. forkSessionFromMessage rollback with useExistingBranch removes worktree but keeps pre-existing branch
    const writeSpy2 = vi.spyOn(core.handoffs, 'write').mockImplementationOnce(() => {
      throw new Error('simulated handoff failure 2')
    })
    await expect(
      core.forkSessionFromMessage({
        sourceSessionId: source.id,
        upToMessageId: lastMsg.id,
        worktree: { mode: 'create', branch: 'pre-existing-branch', useExistingBranch: true }
      })
    ).rejects.toThrow('simulated handoff failure 2')
    writeSpy2.mockRestore()

    expect((await core.listWorktrees(project.id, { includeStatus: false })).length).toBe(1)
    expect(runGit(repoDir, ['branch', '--list', 'pre-existing-branch'])).toContain(
      'pre-existing-branch'
    )

    // 5. Successful handoff fork into new worktree persists columns & annotates markdown header
    const forked = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: lastMsg.id,
      worktree: { mode: 'create', branch: 'wt/fork-ok', baseRef: 'main' }
    })
    expect(forked.forkMode).toBe('handoff')
    expect(forked.newSession.worktreeBranch).toBe('wt/fork-ok')
    expect(forked.newSession.worktreeBaseRef).toBe('main')
    expect(forked.newSession.worktreePath).toBeTruthy()
    const handoffContent = core.readSessionHandoff(
      forked.newSession.id,
      forked.handoff!.fileName
    )
    expect(handoffContent.content).toContain('目标 Worktree')
    expect(handoffContent.content).toContain('wt/fork-ok')
  })

  it('skips reusing live sourceRuntime in AgyAcpAdapter and CodexAppServerAdapter when forking across cwd', async () => {
    const sandbox = makeTempDir('pb-p102-adapter-')
    const mainDir = path.join(sandbox, 'main')
    const wtDir = path.join(sandbox, 'wt')
    fs.mkdirSync(mainDir, { recursive: true })
    fs.mkdirSync(wtDir, { recursive: true })

    // AgyAcpAdapter: inject fake live sourceRuntime bound to mainDir
    const agyAdapter = new AgyAcpAdapter()
    const agyRequestSpy = vi.fn(async () => ({ sessionId: 'should-not-use' }))
    const agySessions = (agyAdapter as unknown as { sessions: Map<string, unknown> }).sessions
    agySessions.set('s-main', {
      cwd: mainDir,
      supportsNativeFork: true,
      hasActiveTurn: false,
      client: { isRunning: () => true, request: agyRequestSpy }
    })
    // Set lastKnownSupportsNativeFork = false so fallback tempClient returns null without spawning CLI
    ;(agyAdapter as unknown as { lastKnownSupportsNativeFork: boolean | null }).lastKnownSupportsNativeFork =
      false

    const agyCross = await agyAdapter.forkExternalSession(
      {
        sourceSessionId: 's-main',
        targetSessionId: 's-wt',
        cwd: wtDir,
        mode: 'approve-edits',
        sourceExternalSessionId: 'ext-1',
        isLatestMessage: true
      },
      { onEvent: () => {} }
    )
    expect(agyCross).toBeNull()
    expect(agyRequestSpy).not.toHaveBeenCalled()

    // Same cwd DOES reuse sourceRuntime
    const agySame = await agyAdapter.forkExternalSession(
      {
        sourceSessionId: 's-main',
        targetSessionId: 's-same',
        cwd: mainDir,
        mode: 'approve-edits',
        sourceExternalSessionId: 'ext-1',
        isLatestMessage: true
      },
      { onEvent: () => {} }
    )
    expect(agySame).toEqual({ externalSessionId: 'should-not-use' })
    expect(agyRequestSpy).toHaveBeenCalledTimes(1)

    // CodexAppServerAdapter: inject fake live sourceRuntime bound to mainDir
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: { command: 'nonexistent-codex-binary-for-test' } as never
    })
    const codexRequestSpy = vi.fn(async () => ({ thread: { id: 'should-not-use' } }))
    const codexSessions = (codexAdapter as unknown as { sessions: Map<string, unknown> }).sessions
    codexSessions.set('c-main', {
      cwd: mainDir,
      activeTurnId: null,
      startingTurnPromise: null,
      client: { isRunning: () => true, request: codexRequestSpy }
    })

    // Cross cwd skips sourceRuntime and attempts tempClient (which rejects or returns null)
    await codexAdapter
      .forkExternalSession(
        {
          sourceSessionId: 'c-main',
          targetSessionId: 'c-wt',
          cwd: wtDir,
          mode: 'approve-edits',
          sourceExternalSessionId: 'thread-1',
          isLatestMessage: true
        },
        { onEvent: () => {} }
      )
      .catch(() => null)
    expect(codexRequestSpy).not.toHaveBeenCalled()

    // Same cwd DOES reuse sourceRuntime
    const codexSame = await codexAdapter.forkExternalSession(
      {
        sourceSessionId: 'c-main',
        targetSessionId: 'c-same',
        cwd: mainDir,
        mode: 'approve-edits',
        sourceExternalSessionId: 'thread-1',
        isLatestMessage: true
      },
      { onEvent: () => {} }
    )
    expect(codexSame).toEqual({ externalSessionId: 'should-not-use' })
    expect(codexRequestSpy).toHaveBeenCalledTimes(1)
  })

  it('blocks removeWorktree for main/busy sessions, closes adapter/terminals on remove, preserves history & usage_records, keeps dir on deleteSession, and prunes stale entries', async () => {
    const sandbox = makeTempDir('pb-p102-rm-')
    const repoDir = path.join(sandbox, 'demo-repo')
    const dataRoot = path.join(sandbox, 'appdata')
    initGitRepo(repoDir)

    const agyRec = createRecordingAdapter('agy')
    const fakeTerms = createFakeTerminalManager()
    const core = trackCore(
      new PatchbayCore({
        dataRoot,
        adapters: { agy: agyRec.adapter },
        terminals: fakeTerms.manager
      })
    )
    const project = core.createProject({ rootPath: repoDir, name: 'demo' })
    const wt = await core.createWorktree(project.id, { branch: 'feat/remove-me' })

    // Cannot remove main worktree
    await expect(
      core.removeWorktree(project.id, { worktreePath: repoDir })
    ).rejects.toMatchObject({ code: 'WORKTREE_CANNOT_REMOVE_MAIN' })
    try {
      await core.removeWorktree(project.id, { worktreePath: repoDir })
    } catch (err) {
      expect(err).toBeInstanceOf(WorktreeError)
    }

    const s1 = await core.createSession({
      projectId: project.id,
      engine: 'agy',
      title: 'BusySession',
      worktree: { mode: 'existing', worktreePath: wt.path }
    })
    const s2 = await core.createSession({
      projectId: project.id,
      engine: 'agy',
      title: 'DisposableSession',
      worktree: { mode: 'existing', worktreePath: wt.path }
    })

    // Seed message & usage record on s1
    await core.sendPrompt({ sessionId: s1.id, text: 'persist me' })
    core.repo.insertUsageRecord({
      sessionId: s1.id,
      projectId: project.id,
      engine: 'agy',
      model: 'test-model',
      turnId: 't-1',
      inputTokens: 100,
      outputTokens: 50,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 150,
      contextUsed: null,
      contextWindow: null,
      durationMs: 10
    })

    const mainTerm = core.createTerminal(project.id, 'main')
    const wtTerm = await core.createTerminal(project.id, 'wt', wt.path)

    // deleteSession MUST NOT delete worktree on disk
    await core.deleteSession(s2.id)
    expect(fs.existsSync(wt.path)).toBe(true)

    // Busy session blocks removal and does not close terminals
    core.repo.updateSession(s1.id, { status: 'waiting-approval' })
    await expect(core.removeWorktree(project.id, { worktreePath: wt.path })).rejects.toThrow(
      /BusySession/
    )
    expect(fakeTerms.closedIds).not.toContain(wtTerm.terminalId)
    expect(fs.existsSync(wt.path)).toBe(true)

    // Idle session allows removal
    core.repo.updateSession(s1.id, { status: 'idle' })
    const revokeSpy = vi.spyOn(core.hostMcp, 'revokeSessionEndpoint')
    const removed = await core.removeWorktree(project.id, {
      worktreePath: wt.path,
      deleteBranch: true
    })
    expect(normalizeWorktreePathKey(removed.removedPath)).toBe(normalizeWorktreePathKey(wt.path))
    expect(removed.branchDeleted).toBe(true)
    expect(fs.existsSync(wt.path)).toBe(false)

    // Adapter closed, MCP revoked, wt terminal closed, main terminal preserved
    expect(agyRec.closedSessionIds).toContain(s1.id)
    expect(revokeSpy).toHaveBeenCalledWith(s1.id)
    expect(fakeTerms.closedIds).toContain(wtTerm.terminalId)
    expect(fakeTerms.closedIds).not.toContain(mainTerm.terminalId)

    // Session record, messages, and usage_records are preserved with worktree_* cleared
    const afterSession = core.repo.getSession(s1.id)!
    expect(afterSession).toBeTruthy()
    expect(afterSession.worktreePath).toBeNull()
    expect(afterSession.worktreeBranch).toBeNull()
    expect(afterSession.worktreeBaseRef).toBeNull()
    expect(core.getSessionMessages(s1.id).some((m) => m.content === 'persist me')).toBe(true)
    expect(core.listUsageRecords(s1.id).length).toBe(1)

    // Prune after external deletion clears stale binding
    const wt2 = await core.createWorktree(project.id, { branch: 'feat/prune-me' })
    const s3 = await core.createSession({
      projectId: project.id,
      engine: 'agy',
      title: 'PruneSession',
      worktree: { mode: 'existing', worktreePath: wt2.path }
    })
    fs.rmSync(wt2.path, { recursive: true, force: true })
    const pruned = await core.pruneWorktrees(project.id)
    expect(pruned.prunedPaths.map(normalizeWorktreePathKey)).toContain(
      normalizeWorktreePathKey(wt2.path)
    )
    expect(core.repo.getSession(s3.id)?.worktreePath).toBeNull()
  })

  it('keeps valid registered worktree terminals and closes stale ones during resetWorkspaceAfterBackupRestore', async () => {
    const sandbox = makeTempDir('pb-p102-restore-')
    const repoDir = path.join(sandbox, 'demo-repo')
    const dataRoot = path.join(sandbox, 'appdata')
    const staleDir = path.join(sandbox, 'stale-dir')
    initGitRepo(repoDir)
    fs.mkdirSync(staleDir, { recursive: true })

    const fakeTerms = createFakeTerminalManager()
    const core = trackCore(new PatchbayCore({ dataRoot, terminals: fakeTerms.manager }))
    const project = core.createProject({ rootPath: repoDir, name: 'demo' })
    const wt = await core.createWorktree(project.id, { branch: 'feat/keep-term' })

    const mainTerm = core.createTerminal(project.id, 'main')
    const wtTerm = await core.createTerminal(project.id, 'wt', wt.path)
    const staleTerm = fakeTerms.manager.create(project.id, staleDir, 'stale')

    const lifecycle = (
      core as unknown as {
        sessionLifecycle: { resetWorkspaceAfterBackupRestore: (s: unknown[]) => Promise<void> }
      }
    ).sessionLifecycle
    await lifecycle.resetWorkspaceAfterBackupRestore([])

    expect(fakeTerms.tabs.has(mainTerm.terminalId)).toBe(true)
    expect(fakeTerms.tabs.has(wtTerm.terminalId)).toBe(true)
    expect(fakeTerms.tabs.has(staleTerm.terminalId)).toBe(false)
  })

  it('enforces RemotePolicyGuard for worktree RPCs, createSession/forkSessionFromMessage worktree blocking, and settings redaction', () => {
    const dataRoot = makeTempDir('pb-p102-policy-')
    const core = trackCore(new PatchbayCore({ dataRoot }))
    const guard = new RemotePolicyGuard(core.paths)

    // listWorktrees is L0 read-only
    expect(guard.evaluateRpc('listWorktrees', ['proj-1'], baseGatewayConfig, 'mobile-pwa')).toMatchObject({
      allowed: true,
      level: 'L0'
    })
    expect(
      guard.evaluateRpc('listWorktrees', ['proj-1', { includeStatus: false }], baseGatewayConfig, 'mobile-pwa')
    ).toMatchObject({ allowed: true, level: 'L0' })
    expect(
      guard.evaluateRpc('listWorktrees', ['proj-1', { extra: true }], baseGatewayConfig, 'mobile-pwa').allowed
    ).toBe(false)
    expect(guard.evaluateRpc('listWorktrees', [''], baseGatewayConfig, 'mobile-pwa').allowed).toBe(false)

    // Write worktree RPCs are hostWrites (denied remotely at L2)
    for (const method of ['createWorktree', 'removeWorktree', 'pruneWorktrees']) {
      expect(guard.evaluateRpc(method, ['proj-1', {}], baseGatewayConfig, 'remote-desktop')).toMatchObject({
        allowed: false,
        level: 'L2',
        code: 'REMOTE_POLICY_DENIED'
      })
    }

    // createSession & forkSessionFromMessage disallow remote worktree parameter
    expect(
      guard.evaluateRpc(
        'createSession',
        [{ projectId: 'proj-1', engine: 'agy', worktree: { mode: 'create' } }],
        baseGatewayConfig,
        'remote-desktop'
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'createSession',
        [{ projectId: 'proj-1', engine: 'agy' }],
        baseGatewayConfig,
        'remote-desktop'
      ).allowed
    ).toBe(true)

    expect(
      guard.evaluateRpc(
        'forkSessionFromMessage',
        [
          {
            sourceSessionId: 's1',
            upToMessageId: 'm1',
            worktree: { mode: 'create' }
          }
        ],
        baseGatewayConfig,
        'remote-desktop'
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'forkSessionFromMessage',
        [{ sourceSessionId: 's1', upToMessageId: 'm1' }],
        baseGatewayConfig,
        'remote-desktop'
      ).allowed
    ).toBe(true)

    // getVcsLog / getFileDiff reject control chars in worktreePath
    expect(
      guard.evaluateRpc(
        'getVcsLog',
        ['proj-1', { limit: 10, worktreePath: 'C:\\bad\x00path' }],
        baseGatewayConfig,
        'mobile-pwa'
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'getFileDiff',
        ['proj-1', 'a.ts', { source: 'vcs', worktreePath: 'C:\\bad\npath' }],
        baseGatewayConfig,
        'mobile-pwa'
      ).allowed
    ).toBe(false)

    // redactSettings masks worktreeRootDir
    const redacted = guard.redactSettings({
      ...DEFAULT_SETTINGS,
      worktreeRootDir: 'D:\\secret\\worktrees'
    })
    expect(redacted.worktreeRootDir).toBe('[configured]')
  })

  it('P1-5: rejects concurrent sendPrompt during removeWorktree async shutdown window', async () => {
    const sandbox = makeTempDir('pb-p10-remove-send-race-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)

    let markCloseEntered!: () => void
    const closeEntered = new Promise<void>((resolve) => {
      markCloseEntered = resolve
    })
    let releaseClose!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    let sendPromptCalls = 0
    const racingAdapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession(params) {
        return params.externalSessionId ?? `ext-${params.sessionId}`
      },
      async sendPrompt(params, callbacks) {
        sendPromptCalls += 1
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-1' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't-1',
          stopReason: 'end_turn'
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'noop' }
      },
      async closeSession() {
        markCloseEntered()
        await closeGate
      },
      async disposeAll() {}
    }

    const core = trackCore(
      new PatchbayCore({
        dataRoot: path.join(sandbox, 'data'),
        adapters: { agy: racingAdapter }
      })
    )
    const project = core.createProject({ name: 'RaceRepo', rootPath: repoDir })
    const wt = await core.createWorktree(project.id, { branch: 'feat/remove-race' })
    const wtSession = await core.createSession({
      projectId: project.id,
      title: 'WT Session',
      worktree: { mode: 'existing', worktreePath: wt.path }
    })

    const removePromise = core.removeWorktree(project.id, { worktreePath: wt.path, force: true })
    await closeEntered

    // While removeWorktree is awaiting closeSession, concurrent sendPrompt MUST be blocked
    await expect(
      core.sendPrompt({ sessionId: wtSession.id, text: 'sneak turn during remove' })
    ).rejects.toThrow(/Worktree 正在删除中/)
    expect(sendPromptCalls).toBe(0)

    releaseClose()
    const removeRes = await removePromise
    expect(normalizeWorktreePathKey(removeRes.removedPath)).toBe(normalizeWorktreePathKey(wt.path))
    expect(core.repo.getSession(wtSession.id)?.worktreePath).toBeNull()
  })

  it('P1-5: removeWorktree guards busy sessions, closes terminals, and clears bindings across monorepo sibling subdirectory projects', async () => {
    const sandbox = makeTempDir('pb-p10-monorepo-remove-')
    const repoDir = path.join(sandbox, 'monorepo')
    initGitRepo(repoDir)
    const pkgADir = path.join(repoDir, 'packages', 'pkg-a')
    const pkgBDir = path.join(repoDir, 'packages', 'pkg-b')
    fs.mkdirSync(pkgADir, { recursive: true })
    fs.mkdirSync(pkgBDir, { recursive: true })
    fs.writeFileSync(path.join(pkgADir, 'index.ts'), 'export const a = 1\n', 'utf8')
    fs.writeFileSync(path.join(pkgBDir, 'index.ts'), 'export const b = 2\n', 'utf8')
    runGit(repoDir, ['add', '.'])
    runGit(repoDir, ['commit', '-m', 'chore: add monorepo packages'])

    const fakeTerminals = createFakeTerminalManager()
    const agyRec = createRecordingAdapter('agy')
    const core = trackCore(
      new PatchbayCore({
        dataRoot: path.join(sandbox, 'data'),
        adapters: { agy: agyRec.adapter },
        terminals: fakeTerminals.manager
      })
    )

    const projectA = core.createProject({ name: 'PkgA', rootPath: pkgADir })
    const projectB = core.createProject({ name: 'PkgB', rootPath: pkgBDir })

    const wt = await core.createWorktree(projectA.id, { branch: 'feat/monorepo-wt' })
    const sessionA = await core.createSession({
      projectId: projectA.id,
      title: 'Session A',
      worktree: { mode: 'existing', worktreePath: wt.path }
    })
    const sessionB = await core.createSession({
      projectId: projectB.id,
      title: 'Session B',
      worktree: { mode: 'existing', worktreePath: wt.path }
    })
    const termB = fakeTerminals.manager.create(
      projectB.id,
      path.join(wt.path, 'packages', 'pkg-b'),
      'PkgB WT Term'
    )

    // Mark sibling project B's session as running -> removeWorktree from project A MUST be blocked
    core.repo.updateSession(sessionB.id, { status: 'running' })
    await expect(
      core.removeWorktree(projectA.id, { worktreePath: wt.path, force: true })
    ).rejects.toThrow(/Session B/)
    expect(fs.existsSync(wt.path)).toBe(true)

    // Once sibling session B is idle -> removeWorktree succeeds, closes project B's terminal, and clears BOTH bindings
    core.repo.updateSession(sessionB.id, { status: 'idle' })
    const removed = await core.removeWorktree(projectA.id, { worktreePath: wt.path, force: true })
    expect(normalizeWorktreePathKey(removed.removedPath)).toBe(normalizeWorktreePathKey(wt.path))
    expect(fakeTerminals.closedIds).toContain(termB.terminalId)
    expect(core.repo.getSession(sessionA.id)?.worktreePath).toBeNull()
    expect(core.repo.getSession(sessionB.id)?.worktreePath).toBeNull()
    expect(core.repo.getSession(sessionB.id)?.worktreeBranch).toBeNull()
    expect(core.repo.getSession(sessionB.id)?.worktreeBaseRef).toBeNull()
  })
})

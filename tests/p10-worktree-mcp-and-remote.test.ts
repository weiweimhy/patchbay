import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyAgyToolCall, classifyCodexItem } from '@core/diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME,
  PATCHBAY_HOST_SYSTEM_INSTRUCTION,
  type HostMcpEndpoint
} from '@core/mcp/PatchbayHostMcpServer'
import type { IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { normalizeWorktreePathKey } from '@core/vcs/GitWorktreeService'
import type {
  GatewayClientFrame,
  GatewayServerFrame,
  PairExchangeResponse,
  RemoteDeviceKind
} from '@shared/gateway'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { PatchbaySettings, WorktreeInfo } from '@shared/types'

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

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'core.quotepath=false', '-c', 'i18n.logOutputEncoding=utf-8', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    }
  ).trim()
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true })
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.name', 'Patchbay Test'])
  git(repoDir, ['config', 'user.email', 'test@patchbay.local'])
  git(repoDir, ['config', 'commit.gpgsign', 'false'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Main Repo\n', 'utf8')
  git(repoDir, ['add', 'README.md'])
  git(repoDir, ['commit', '-m', 'initial commit'])
}

function createRecordingAdapter(engine: 'agy' | 'codex') {
  const prompts: Array<{ sessionId: string; cwd: string; text: string }> = []
  const adapter: IAgentAdapter = {
    engine,
    ensureSession: vi.fn(async (params) => params.externalSessionId ?? `ext-${params.sessionId}`),
    sendPrompt: vi.fn(async (params, callbacks) => {
      prompts.push({ sessionId: params.sessionId, cwd: params.cwd, text: params.text })
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-1' })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: `ok:${params.cwd}` })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-1',
        stopReason: 'end_turn'
      })
    }),
    setMode: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    abortTurn: vi.fn(async () => {}),
    compactSession: vi.fn(async () => ({ method: 'noop' })),
    closeSession: vi.fn(async () => {}),
    disposeAll: vi.fn(async () => {})
  }
  return { adapter, prompts }
}

async function mcpRpc(endpoint: HostMcpEndpoint, body: Record<string, unknown>) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${endpoint.token}`
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null
  }
}

async function callMcpTool(
  endpoint: HostMcpEndpoint,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const { status, json } = await mcpRpc(endpoint, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  expect(status).toBe(200)
  const result = (json?.result ?? {}) as {
    isError?: boolean
    content?: Array<{ type: string; text: string }>
  }
  return {
    isError: result.isError === true,
    payload: JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>
  }
}

function httpRequest(
  port: number,
  route: string,
  options: { body?: unknown; method?: string } = {}
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' }
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode!, text }))
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })
}

async function openPairedWsClient(
  core: PatchbayCore,
  port: number,
  deviceKind: RemoteDeviceKind = 'remote-desktop'
) {
  const ticket = core.createPairingCode(
    deviceKind === 'remote-desktop' ? { allowedKind: 'remote-desktop' } : undefined
  )
  const exchanged = await httpRequest(port, '/api/pair/exchange', {
    body: { code: ticket.code, deviceName: 'P10.5 Remote Test', deviceKind }
  })
  expect(exchanged.status).toBe(200)
  const pair = JSON.parse(exchanged.text) as PairExchangeResponse

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const frames: GatewayServerFrame[] = []
  let wake: ((frame: GatewayServerFrame) => void) | undefined
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as GatewayServerFrame
    if (wake) {
      const deliver = wake
      wake = undefined
      deliver(frame)
    } else {
      frames.push(frame)
    }
  })
  const next = (): Promise<GatewayServerFrame> =>
    frames.length ? Promise.resolve(frames.shift()!) : new Promise((resolve) => (wake = resolve))

  await once(ws, 'open')
  ws.send(
    JSON.stringify({
      type: 'auth.hello',
      token: pair.token,
      clientKind: deviceKind
    } satisfies GatewayClientFrame)
  )
  const authOk = await next()
  expect(authOk.type).toBe('auth.ok')

  let seq = 1
  const rpc = async (method: string, args: unknown[] = []) => {
    const id = `req-${seq++}`
    ws.send(JSON.stringify({ type: 'rpc.req', id, method, args } satisfies GatewayClientFrame))
    const reply = await next()
    expect(reply.type).toBe('rpc.res')
    return reply as {
      type: 'rpc.res'
      id: string
      ok: boolean
      data?: unknown
      code?: string
      error?: string
    }
  }

  return {
    ws,
    rpc,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN) {
        const closed = once(ws, 'close')
        ws.close()
        await closed
      }
    }
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

describe('P10.5 Host MCP Worktree Integration & Remote Gateway Gates', () => {
  it('registers read-only list_worktrees, documents worktree guidance, and never exposes remove_worktree', async () => {
    const sandbox = makeTempDir('pb-p105-tools-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)
    const core = trackCore(new PatchbayCore({ dataRoot: path.join(sandbox, 'data'), inMemoryDb: true }))
    const project = core.createProject({ name: 'Demo', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, title: 'Caller', mode: 'auto' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(session.id))!

    expect(PATCHBAY_HOST_MCP_READ_ONLY_TOOLS.has('list_worktrees')).toBe(true)
    expect(PATCHBAY_HOST_MCP_ALL_TOOLS.has('list_worktrees')).toBe(true)
    expect(PATCHBAY_HOST_MCP_ALL_TOOLS.has('remove_worktree')).toBe(false)
    expect(PATCHBAY_HOST_MCP_ALL_TOOLS.has('delete_worktree')).toBe(false)
    expect(PATCHBAY_HOST_MCP_ALL_TOOLS.has('prune_worktrees')).toBe(false)
    expect(PATCHBAY_HOST_SYSTEM_INSTRUCTION).toContain('list_worktrees')
    expect(PATCHBAY_HOST_SYSTEM_INSTRUCTION).toContain('worktree')

    // Mutation classifiers recognize patchbay:list_worktrees as read-only
    expect(
      classifyAgyToolCall({
        name: 'call_mcp_tool',
        rawInput: { ServerName: PATCHBAY_HOST_MCP_SERVER_NAME, ToolName: 'list_worktrees' }
      })
    ).toEqual({ kind: 'none' })
    expect(
      classifyCodexItem({
        type: 'mcpToolCall',
        server: PATCHBAY_HOST_MCP_SERVER_NAME,
        tool: 'list_worktrees'
      })
    ).toEqual({ kind: 'none' })

    const listRes = await mcpRpc(endpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(listRes.status).toBe(200)
    const tools = (listRes.json?.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools
    const toolNames = tools.map((t) => t.name)
    expect(toolNames).toContain('list_worktrees')
    expect(toolNames).not.toContain('remove_worktree')
    expect(toolNames).not.toContain('delete_worktree')
    expect(toolNames).not.toContain('prune_worktrees')
    expect(tools.find((t) => t.name === 'list_worktrees')?.annotations?.readOnlyHint).toBe(true)

    const removeAttempt = await callMcpTool(endpoint, 'remove_worktree', { worktreePath: repoDir })
    expect(removeAttempt.isError).toBe(true)
    expect(String(removeAttempt.payload.error)).toContain('Unknown Patchbay tool')
  })

  it('supports list_worktrees (including in read-only mode) and create_session create/existing modes with effectiveCwd & summary fields', async () => {
    const sandbox = makeTempDir('pb-p105-create-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)
    const agyRec = createRecordingAdapter('agy')
    const core = trackCore(
      new PatchbayCore({
        dataRoot: path.join(sandbox, 'data'),
        inMemoryDb: true,
        adapters: { agy: agyRec.adapter }
      })
    )
    const project = core.createProject({ name: 'DemoGit', rootPath: repoDir, defaultMode: 'auto' })
    const caller = core.createSession({ projectId: project.id, title: 'MainCaller', mode: 'auto' })
    const readOnlyCaller = core.createSession({
      projectId: project.id,
      title: 'ReadOnlyCaller',
      mode: 'read-only'
    })
    // Internal side chat should be excluded from boundSessionIds
    const sideChat = core.createSession({ projectId: project.id, title: 'Side', mode: 'read-only' })
    core.updateSession(sideChat.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })

    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!
    const roEndpoint = (await core.hostMcp.issueSessionEndpoint(readOnlyCaller.id))!

    // 1. Create a new session in a newly created worktree
    const createdRes = await callMcpTool(endpoint, 'create_session', {
      title: 'Feature Auth',
      prompt: 'Implement auth in isolated worktree',
      worktree: { mode: 'create', branch: 'feat/mcp-auth', baseRef: 'main' }
    })
    expect(createdRes.isError).toBe(false)
    expect(createdRes.payload.ok).toBe(true)
    expect(createdRes.payload.promptSubmitted).toBe(true)
    const createdSummary = createdRes.payload.session as Record<string, unknown>
    expect(typeof createdSummary.worktreePath).toBe('string')
    expect(createdSummary.worktreeBranch).toBe('feat/mcp-auth')
    expect(createdSummary.worktreeBaseRef).toBe('main')

    const wtPath = String(createdSummary.worktreePath)
    expect(fs.existsSync(wtPath)).toBe(true)
    await vi.waitFor(() => {
      expect(agyRec.prompts).toHaveLength(1)
    })
    expect(normalizeWorktreePathKey(agyRec.prompts[0]!.cwd)).toBe(normalizeWorktreePathKey(wtPath))

    // 2. Attach a second session to the existing worktree
    const existingRes = await callMcpTool(endpoint, 'create_session', {
      title: 'Review Auth',
      prompt: 'Review auth worktree',
      worktree: { mode: 'existing', worktreePath: wtPath }
    })
    expect(existingRes.isError).toBe(false)
    const existingSummary = existingRes.payload.session as Record<string, unknown>
    expect(normalizeWorktreePathKey(String(existingSummary.worktreePath))).toBe(
      normalizeWorktreePathKey(wtPath)
    )
    expect(existingSummary.worktreeBranch).toBe('feat/mcp-auth')
    await vi.waitFor(() => {
      expect(agyRec.prompts).toHaveLength(2)
    })
    expect(normalizeWorktreePathKey(agyRec.prompts[1]!.cwd)).toBe(normalizeWorktreePathKey(wtPath))
    await vi.waitFor(() => {
      expect(core.getSessionRuntime(String(createdSummary.id)).hasActiveTurn).toBe(false)
      expect(core.getSessionRuntime(String(existingSummary.id)).hasActiveTurn).toBe(false)
    })

    // 3. get_session includes worktree metadata on bound session and omits them on main session
    const getBound = await callMcpTool(endpoint, 'get_session', { sessionId: String(createdSummary.id) })
    expect(getBound.isError).toBe(false)
    expect((getBound.payload.session as Record<string, unknown>).worktreeBranch).toBe('feat/mcp-auth')

    const getMain = await callMcpTool(endpoint, 'get_session', { sessionId: caller.id })
    expect(getMain.isError).toBe(false)
    expect((getMain.payload.session as Record<string, unknown>).worktreePath).toBeUndefined()
    expect((getMain.payload.session as Record<string, unknown>).worktreeBranch).toBeUndefined()

    // 4. list_worktrees works from a read-only session and reports boundSessionIds accurately
    const listWt = await callMcpTool(roEndpoint, 'list_worktrees', { includeStatus: true })
    expect(listWt.isError).toBe(false)
    expect(listWt.payload.ok).toBe(true)
    expect(listWt.payload.linkedCount).toBe(1)
    const entries = listWt.payload.worktrees as Array<WorktreeInfo & { boundSessionIds: string[] }>
    expect(entries).toHaveLength(2)
    const mainEntry = entries.find((e) => e.isMain)!
    const linkedEntry = entries.find((e) => !e.isMain)!
    expect(mainEntry.boundSessionIds).toContain(caller.id)
    expect(mainEntry.boundSessionIds).toContain(readOnlyCaller.id)
    expect(mainEntry.boundSessionIds).not.toContain(sideChat.id)
    expect(linkedEntry.branch).toBe('feat/mcp-auth')
    expect(linkedEntry.boundSessionIds).toEqual(
      expect.arrayContaining([String(createdSummary.id), String(existingSummary.id)])
    )
  })

  it('enforces read-only denial, rollback on failure, per-project cap, non-Git rejection, and rate limit', async () => {
    const sandbox = makeTempDir('pb-p105-guards-')
    const gitRepoDir = path.join(sandbox, 'git-repo')
    const plainDir = path.join(sandbox, 'plain-dir')
    initGitRepo(gitRepoDir)
    fs.mkdirSync(plainDir, { recursive: true })

    let fakeNow = 1_700_000_000_000
    const core = trackCore(
      new PatchbayCore({
        dataRoot: path.join(sandbox, 'data'),
        inMemoryDb: true,
        now: () => fakeNow
      })
    )
    core.updateSettings({ maxManagedWorktreesPerProject: 2 })

    const gitProject = core.createProject({ name: 'GitProj', rootPath: gitRepoDir, defaultMode: 'auto' })
    const plainProject = core.createProject({ name: 'PlainProj', rootPath: plainDir, defaultMode: 'auto' })
    expect(plainProject.vcsType).toBe('none')

    const autoSession = core.createSession({ projectId: gitProject.id, title: 'Auto', mode: 'auto' })
    const roSession = core.createSession({ projectId: gitProject.id, title: 'RO', mode: 'read-only' })
    const autoEp = (await core.hostMcp.issueSessionEndpoint(autoSession.id))!
    const roEp = (await core.hostMcp.issueSessionEndpoint(roSession.id))!

    // 1. Read-only caller cannot call create_session with worktree
    const roCreate = await callMcpTool(roEp, 'create_session', {
      title: 'Blocked RO',
      worktree: { mode: 'create', branch: 'feat/ro-blocked' }
    })
    expect(roCreate.isError).toBe(true)
    expect(String(roCreate.payload.error)).toContain('只读模式')
    expect(await core.listWorktrees(gitProject.id, { includeStatus: false })).toHaveLength(1)

    // 2. Reject forbidden worktree properties (cannot bypass enforceLimit or inject rootDir)
    const badProp = await callMcpTool(autoEp, 'create_session', {
      title: 'Bypass Attempt',
      worktree: { mode: 'create', enforceLimit: false }
    })
    expect(badProp.isError).toBe(true)
    expect(String(badProp.payload.error)).toContain('Unsupported worktree property')

    // 3. Non-Git project rejects list_worktrees and create_session (both create and existing modes) with zero orphans
    const plainList = await callMcpTool(autoEp, 'list_worktrees', { projectId: plainProject.id })
    expect(plainList.isError).toBe(true)

    const plainCreate = await callMcpTool(autoEp, 'create_session', {
      projectId: plainProject.id,
      title: 'NoGitCreate',
      worktree: { mode: 'create', branch: 'feat/nope' }
    })
    expect(plainCreate.isError).toBe(true)
    expect(String(plainCreate.payload.error)).toContain('WORKTREE_UNSUPPORTED_VCS')

    const plainExisting = await callMcpTool(autoEp, 'create_session', {
      projectId: plainProject.id,
      title: 'NoGitExisting',
      worktree: { mode: 'existing', worktreePath: plainDir }
    })
    expect(plainExisting.isError).toBe(true)
    expect(String(plainExisting.payload.error)).toContain('WORKTREE_UNSUPPORTED_VCS')
    expect(core.repo.listSessions(plainProject.id)).toHaveLength(0)

    // 4. Rollback worktree & branch when DB createSession fails after worktree creation
    const origCreateSession = core.repo.createSession.bind(core.repo)
    const createSpy = vi.spyOn(core.repo, 'createSession').mockImplementationOnce(() => {
      throw new Error('simulated sqlite write failure')
    })
    const rollbackRes = await callMcpTool(autoEp, 'create_session', {
      title: 'Will Rollback',
      worktree: { mode: 'create', branch: 'feat/rollback-mcp' }
    })
    expect(createSpy).toHaveBeenCalledTimes(1)
    createSpy.mockRestore()
    expect(rollbackRes.isError).toBe(true)
    expect(String(rollbackRes.payload.error)).toContain('simulated sqlite write failure')
    expect(await core.listWorktrees(gitProject.id, { includeStatus: false })).toHaveLength(1)
    const branchesAfterRollback = git(gitRepoDir, ['branch', '--list', 'feat/rollback-mcp'])
    expect(branchesAfterRollback).toBe('')
    expect(core.repo.listSessions(gitProject.id)).toHaveLength(2) // only autoSession + roSession
    expect(origCreateSession).toBeTypeOf('function')

    // 5. Per-project managed worktree cap (maxManagedWorktreesPerProject = 2)
    const wt1 = await callMcpTool(autoEp, 'create_session', {
      title: 'WT 1',
      worktree: { mode: 'create', branch: 'feat/cap-1' }
    })
    expect(wt1.isError).toBe(false)
    const wt2 = await callMcpTool(autoEp, 'create_session', {
      title: 'WT 2',
      worktree: { mode: 'create', branch: 'feat/cap-2' }
    })
    expect(wt2.isError).toBe(false)

    const sessionsBeforeCap = core.repo.listSessions(gitProject.id).length
    const wt3 = await callMcpTool(autoEp, 'create_session', {
      title: 'WT 3 Over Cap',
      worktree: { mode: 'create', branch: 'feat/cap-3' }
    })
    expect(wt3.isError).toBe(true)
    expect(String(wt3.payload.error)).toContain('上限')
    expect(core.repo.listSessions(gitProject.id)).toHaveLength(sessionsBeforeCap)
    expect(await core.listWorktrees(gitProject.id, { includeStatus: false })).toHaveLength(3) // 1 main + 2 linked

    // 6. CREATE_RATE_LIMIT (10/min) applies across MCP create_session calls
    const existingWtPath = String((wt1.payload.session as Record<string, unknown>).worktreePath)
    // Earlier calls within this minute: rollback (1) + wt1 (2) + wt2 (3) + wt3 (4) = 4 consumed
    for (let i = 0; i < 6; i++) {
      const ok = await callMcpTool(autoEp, 'create_session', {
        title: `Rate ${i}`,
        worktree: { mode: 'existing', worktreePath: existingWtPath }
      })
      expect(ok.isError).toBe(false)
    }
    const rateLimited = await callMcpTool(autoEp, 'create_session', {
      title: 'Rate Exceeded',
      worktree: { mode: 'existing', worktreePath: existingWtPath }
    })
    expect(rateLimited.isError).toBe(true)
    expect(String(rateLimited.payload.error)).toContain('过于频繁')
    fakeNow += 61_000
    const afterWindow = await callMcpTool(autoEp, 'create_session', {
      title: 'After Rate Window',
      worktree: { mode: 'existing', worktreePath: existingWtPath }
    })
    expect(afterWindow.isError).toBe(false)
  })

  it('enforces remote gateway worktree gates end-to-end over WebSocket (read-only allowed, writes blocked, unregistered paths rejected, settings redacted)', async () => {
    const sandbox = makeTempDir('pb-p105-remote-')
    const repoDir = path.join(sandbox, 'repo')
    const outsideDir = path.join(sandbox, 'outside-secret')
    initGitRepo(repoDir)
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8')

    const core = trackCore(new PatchbayCore({ dataRoot: path.join(sandbox, 'data') }))
    core.updateSettings({ worktreeRootDir: path.join(sandbox, 'custom-wt-root') })

    const project = core.createProject({ name: 'RemoteGit', rootPath: repoDir })
    const mainSession = core.createSession({ projectId: project.id, title: 'Main' })
    const wt = await core.createWorktree(project.id, { branch: 'feat/remote-view' })
    fs.writeFileSync(path.join(wt.path, 'wt-only.txt'), 'hello from linked worktree\n', 'utf8')

    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWsClient(core, status.port!, 'remote-desktop')
    try {
      // 1. L0 listWorktrees succeeds remotely
      const listRes = await client.rpc('listWorktrees', [project.id])
      expect(listRes.ok).toBe(true)
      const listData = listRes.data as WorktreeInfo[]
      expect(listData.some((w) => w.isMain)).toBe(true)
      expect(listData.some((w) => w.branch === 'feat/remote-view')).toBe(true)

      // 2. Read-only file & VCS RPCs work against registered worktreePath
      const branchRes = await client.rpc('getVcsBranch', [project.id, wt.path])
      expect(branchRes.ok).toBe(true)
      expect(branchRes.data).toBe('feat/remote-view')

      const readRes = await client.rpc('readProjectFile', [project.id, 'wt-only.txt', wt.path])
      expect(readRes.ok).toBe(true)
      expect((readRes.data as { content: string }).content).toContain('hello from linked worktree')

      const diffRes = await client.rpc('getFileDiff', [
        project.id,
        'wt-only.txt',
        { source: 'vcs', worktreePath: wt.path }
      ])
      expect(diffRes.ok).toBe(true)
      expect((diffRes.data as { diskContent: string }).diskContent).toContain(
        'hello from linked worktree'
      )

      // 3. Unregistered outside path is rejected without leaking host paths
      const badRead = await client.rpc('readProjectFile', [project.id, 'secret.txt', outsideDir])
      expect(badRead.ok).toBe(false)
      expect(badRead.code).toBe('RPC_FAILED')
      expect(badRead.error).not.toContain(outsideDir)

      const badListDir = await client.rpc('listDirectory', [project.id, '', outsideDir])
      expect(badListDir.ok).toBe(false)
      expect(badListDir.code).toBe('RPC_FAILED')

      // 4. Write worktree RPCs are denied at L2 (REMOTE_POLICY_DENIED)
      for (const method of ['createWorktree', 'removeWorktree', 'pruneWorktrees']) {
        const denied = await client.rpc(method, [project.id, { worktreePath: wt.path }])
        expect(denied.ok).toBe(false)
        expect(denied.code).toBe('REMOTE_POLICY_DENIED')
      }

      // 5. createSession & forkSessionFromMessage reject remote worktree binding
      const deniedCreate = await client.rpc('createSession', [
        { projectId: project.id, title: 'RemoteWT', worktree: { mode: 'create' } }
      ])
      expect(deniedCreate.ok).toBe(false)
      expect(deniedCreate.code).toBe('REMOTE_POLICY_DENIED')

      const deniedFork = await client.rpc('forkSessionFromMessage', [
        {
          sourceSessionId: mainSession.id,
          upToMessageId: 'msg-1',
          worktree: { mode: 'existing', worktreePath: wt.path }
        }
      ])
      expect(deniedFork.ok).toBe(false)
      expect(deniedFork.code).toBe('REMOTE_POLICY_DENIED')

      // 6. getSettings redacts worktreeRootDir
      const settingsRes = await client.rpc('getSettings', [])
      expect(settingsRes.ok).toBe(true)
      expect((settingsRes.data as PatchbaySettings).worktreeRootDir).toBe('[configured]')
    } finally {
      await client.close()
    }
  })

  it('P1-2: blocks concurrent Promise.all MCP create_session calls from exceeding maxManagedWorktreesPerProject', async () => {
    const sandbox = makeTempDir('pb-p10-mcp-concurrent-limit-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)

    const agy = createRecordingAdapter('agy')
    const codex = createRecordingAdapter('codex')
    const core = trackCore(
      new PatchbayCore({
        dataRoot: path.join(sandbox, 'data'),
        adapters: { agy: agy.adapter, codex: codex.adapter }
      })
    )
    core.updateSettings({ maxManagedWorktreesPerProject: 2 })

    const project = core.createProject({ name: 'RaceRepo', rootPath: repoDir })
    const caller = core.createSession({ projectId: project.id, title: 'Caller', mode: 'auto' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        callMcpTool(endpoint, 'create_session', {
          title: `Concurrent WT ${idx}`,
          worktree: { mode: 'create', branch: `feat/mcp-race-${idx}` }
        })
      )
    )

    const okResponses = responses.filter((r) => !r.isError)
    const errResponses = responses.filter((r) => r.isError)
    expect(okResponses).toHaveLength(2)
    expect(errResponses).toHaveLength(3)
    for (const errRes of errResponses) {
      expect(String(errRes.payload.error ?? '')).toMatch(/上限|WORKTREE_LIMIT_EXCEEDED/i)
    }

    const worktrees = await core.listWorktrees(project.id)
    expect(worktrees.filter((w) => !w.isMain)).toHaveLength(2)
  })
})

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import { formatPatchbayHostMcpSummary } from '@core/adapters/agy/agyPayloadParsers'
import type { IAgentAdapter } from '@core/adapters/types'
import { classifyAgyToolCall } from '@core/diff/toolMutationClassifier'
import {
  HOST_DISPATCH_RATE_LIMIT,
  MAX_HANDOFF_CONTENT_CHARS,
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME,
  PATCHBAY_HOST_SYSTEM_INSTRUCTION,
  PROJECT_CREATE_RATE_LIMIT,
  PatchbayHostMcpServer,
  type HostMcpEndpoint,
  type PatchbayHostMcpCore
} from '@core/mcp/PatchbayHostMcpServer'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createControllableAdapter(
  engine: 'agy' | 'codex',
  opts?: {
    supportsSteer?: boolean
    holdTurn?: boolean
    onPrompt?: (params: { sessionId: string; text: string; mode: string; model?: string | null }) => void
    onSteer?: (sessionId: string, text: string) => void
  }
): IAgentAdapter & { releaseAllTurns: () => void } {
  const resolvers: Array<() => void> = []
  return {
    engine,
    supportsSteer: opts?.supportsSteer ?? false,
    ensureSession: vi.fn(async (params) => `ext-${params.sessionId}`),
    sendPrompt: vi.fn(async (params, callbacks) => {
      opts?.onPrompt?.({
        sessionId: params.sessionId,
        text: params.text,
        mode: params.mode,
        model: params.model
      })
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
    steerTurn: opts?.supportsSteer
      ? vi.fn(async (params) => {
          opts?.onSteer?.(params.sessionId, params.text)
          return { accepted: true }
        })
      : undefined,
    setMode: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    abortTurn: vi.fn(async () => {
      while (resolvers.length > 0) resolvers.pop()!()
    }),
    compactSession: vi.fn(async () => ({ method: 'noop' })),
    closeSession: vi.fn(async () => {}),
    disposeAll: vi.fn(async () => {
      while (resolvers.length > 0) resolvers.pop()!()
    }),
    releaseAllTurns: () => {
      while (resolvers.length > 0) resolvers.pop()!()
    }
  }
}

async function rpcCall(
  endpoint: HostMcpEndpoint,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> | null }> {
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

async function callTool(
  endpoint: HostMcpEndpoint,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const { status, json } = await rpcCall(endpoint, {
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

afterEach(async () => {
  while (activeCores.length > 0) {
    const core = activeCores.pop()!
    await core.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Patchbay Host MCP P0 + P1 capabilities, audit fixes & security', () => {
  it('exposes the cohesive 16-tool catalog, keeps destructive actions forbidden, and classifies all tools cleanly', async () => {
    const dataRoot = makeTempDir('pb-mcp-cat-data-')
    const repoDir = makeTempDir('pb-mcp-cat-repo-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'CatalogRepo', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, title: 'Main', mode: 'auto' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(session.id))!

    const listRes = await rpcCall(endpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = ((listRes.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name
    )

    expect(new Set(tools)).toEqual(PATCHBAY_HOST_MCP_ALL_TOOLS)
    expect(tools).toHaveLength(17)
    expect(PATCHBAY_HOST_MCP_READ_ONLY_TOOLS.size).toBe(8)
    expect(PATCHBAY_HOST_MCP_MUTATING_TOOLS.size).toBe(9)

    // Safety red line: no destructive delete/commit/settings/write-file tools
    for (const forbidden of [
      'delete_project',
      'delete_session',
      'delete_project_group',
      'delete_session_group',
      'remove_worktree',
      'vcs_commit',
      'write_project_file',
      'update_settings'
    ]) {
      expect(PATCHBAY_HOST_MCP_ALL_TOOLS.has(forbidden)).toBe(false)
    }

    // Instructions warn against editing patchbay.db directly
    expect(PATCHBAY_HOST_SYSTEM_INSTRUCTION).toContain('patchbay.db')

    // Every registered Host MCP tool is classified as non-mutating for workspace file diffs
    // and has a human-readable Chinese summary
    for (const toolName of PATCHBAY_HOST_MCP_ALL_TOOLS) {
      expect(
        classifyAgyToolCall({
          name: 'call_mcp_tool',
          rawInput: {
            ServerName: PATCHBAY_HOST_MCP_SERVER_NAME,
            ToolName: toolName,
            Arguments: {}
          }
        })
      ).toEqual({ kind: 'none' })
      const summary = formatPatchbayHostMcpSummary(toolName, {})
      expect(summary).toMatch(/^Patchbay：/)
      expect(summary).not.toBe(`Patchbay：${toolName}`)
    }
  })

  it('supports P0 project group management, batch project assignments, live UI refresh, and mode clamping', async () => {
    const dataRoot = makeTempDir('pb-mcp-pg-data-')
    const repoA = makeTempDir('pb-mcp-pg-a-')
    const repoB = makeTempDir('pb-mcp-pg-b-')
    const repoC = makeTempDir('pb-mcp-pg-c-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    const pA = core.createProject({ name: 'patchbay', rootPath: repoA })
    const pB = core.createProject({ name: 'agent-skills', rootPath: repoB })
    const pC = core.createProject({ name: 'pixel-game', rootPath: repoC })
    const caller = core.createSession({ projectId: pA.id, title: 'Organizer', mode: 'approve-edits' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    const events: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => events.push(env))

    // Create two project groups (second collapsed)
    const g1 = await callTool(endpoint, 'manage_project_groups', {
      action: 'create',
      name: 'AI 工作台',
      color: '#4f8cff'
    })
    expect(g1.isError).toBe(false)
    const g1Id = String((g1.payload.group as Record<string, unknown>).id)

    const g2 = await callTool(endpoint, 'manage_project_groups', {
      action: 'create',
      name: '游戏开发',
      color: '#fbbf24',
      collapsed: true
    })
    expect(g2.isError).toBe(false)
    expect((g2.payload.group as Record<string, unknown>).collapsed).toBe(true)
    const g2Id = String((g2.payload.group as Record<string, unknown>).id)

    // Invalid hex color rejected
    const badColor = await callTool(endpoint, 'manage_project_groups', {
      action: 'create',
      name: 'Bad',
      color: 'not-a-color'
    })
    expect(badColor.isError).toBe(true)

    // Update & reorder project groups
    const upd = await callTool(endpoint, 'manage_project_groups', {
      action: 'update',
      groupId: g1Id,
      name: 'AI 工作台（核心）'
    })
    expect(upd.isError).toBe(false)
    expect((upd.payload.group as Record<string, unknown>).name).toBe('AI 工作台（核心）')

    const reord = await callTool(endpoint, 'manage_project_groups', {
      action: 'reorder',
      orderedIds: [g1Id, g2Id]
    })
    expect(reord.isError).toBe(false)
    expect(
      (reord.payload.projectGroups as Array<Record<string, unknown>>).map((g) => g.id)
    ).toEqual([g1Id, g2Id])

    // Batch assign all 3 projects atomically
    const batch = await callTool(endpoint, 'update_project', {
      assignments: [
        { projectId: pA.id, groupId: g1Id },
        { projectId: pB.id, groupId: g1Id },
        { projectId: pC.id, groupId: g2Id }
      ]
    })
    expect(batch.isError).toBe(false)
    expect(batch.payload.updatedCount).toBe(3)

    // list_projects returns both projectGroups and each project's groupId + sortOrder
    const listed = await callTool(endpoint, 'list_projects')
    expect(listed.isError).toBe(false)
    const listedGroups = listed.payload.projectGroups as Array<Record<string, unknown>>
    const listedProjects = listed.payload.projects as Array<Record<string, unknown>>
    expect(listedGroups.map((g) => g.id)).toEqual([g1Id, g2Id])
    expect(listedProjects.find((p) => p.id === pA.id)?.groupId).toBe(g1Id)
    expect(listedProjects.find((p) => p.id === pB.id)?.groupId).toBe(g1Id)
    expect(listedProjects.find((p) => p.id === pB.id)?.sortOrder).toBe(1)
    expect(listedProjects.find((p) => p.id === pC.id)?.groupId).toBe(g2Id)

    // Single update_project clamps defaultMode escalation from approve-edits caller
    const escalated = await callTool(endpoint, 'update_project', {
      projectId: pA.id,
      defaultMode: 'turbo'
    })
    expect(escalated.isError).toBe(false)
    expect((escalated.payload.project as Record<string, unknown>).defaultMode).toBe('approve-edits')
    expect(typeof escalated.payload.warning).toBe('string')

    // Broadcast refresh events were emitted so sidebar updates live
    expect(events.some((e) => e.sessionId === caller.id && e.event.type === 'session.meta')).toBe(
      true
    )
  })

  it('supports P0 session group management, returns sessionGroups in list_sessions, and blocks assigning archived groups', async () => {
    const dataRoot = makeTempDir('pb-mcp-sg-data-')
    const repoDir = makeTempDir('pb-mcp-sg-repo-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'SessionGrpRepo', rootPath: repoDir })
    const caller = core.createSession({ projectId: project.id, title: 'Main', mode: 'auto' })
    const other = core.createSession({ projectId: project.id, title: 'Worker', mode: 'auto' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    const sg1 = await callTool(endpoint, 'manage_session_groups', {
      action: 'create',
      name: '阶段一'
    })
    expect(sg1.isError).toBe(false)
    const sg1Id = String((sg1.payload.group as Record<string, unknown>).id)

    const sg2 = await callTool(endpoint, 'manage_session_groups', {
      action: 'create',
      name: '阶段二'
    })
    expect(sg2.isError).toBe(false)
    const sg2Id = String((sg2.payload.group as Record<string, unknown>).id)

    // Reorder session groups
    const reord = await callTool(endpoint, 'manage_session_groups', {
      action: 'reorder',
      orderedIds: [sg1Id, sg2Id]
    })
    expect(reord.isError).toBe(false)

    // Move worker session into sg1
    const moved = await callTool(endpoint, 'update_session', {
      sessionId: other.id,
      groupId: sg1Id
    })
    expect(moved.isError).toBe(false)

    // Archiving sg1 while it has an unarchived session fails
    const archiveFail = await callTool(endpoint, 'manage_session_groups', {
      action: 'update',
      groupId: sg1Id,
      archived: true
    })
    expect(archiveFail.isError).toBe(true)

    // Archive worker session, then archive sg1
    await callTool(endpoint, 'update_session', { sessionId: other.id, archived: true })
    const archiveOk = await callTool(endpoint, 'manage_session_groups', {
      action: 'update',
      groupId: sg1Id,
      archived: true
    })
    expect(archiveOk.isError).toBe(false)

    // Audit fix: update_session rejects moving an active session into an archived group
    const assignArchived = await callTool(endpoint, 'update_session', {
      sessionId: caller.id,
      groupId: sg1Id
    })
    expect(assignArchived.isError).toBe(true)
    expect(String(assignArchived.payload.error)).toContain('archived')

    // list_sessions returns only active sessionGroups by default, and includes archived when requested
    const activeList = await callTool(endpoint, 'list_sessions')
    expect(
      (activeList.payload.sessionGroups as Array<Record<string, unknown>>).map((g) => g.id)
    ).toEqual([sg2Id])

    const allList = await callTool(endpoint, 'list_sessions', { includeArchived: true })
    expect(
      (allList.payload.sessionGroups as Array<Record<string, unknown>>).map((g) => g.id)
    ).toEqual([sg1Id, sg2Id])
  })

  it('supports P0 cross-session full-text search while always excluding internal side-chats', async () => {
    const dataRoot = makeTempDir('pb-mcp-search-data-')
    const repoA = makeTempDir('pb-mcp-search-a-')
    const repoB = makeTempDir('pb-mcp-search-b-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    const pA = core.createProject({ name: 'Alpha', rootPath: repoA })
    const pB = core.createProject({ name: 'Beta', rootPath: repoB })
    const caller = core.createSession({ projectId: pA.id, title: 'Caller', mode: 'read-only' })
    const sB = core.createSession({
      projectId: pB.id,
      title: 'Tailscale Notes',
      engine: 'codex',
      mode: 'auto'
    })
    const sideChat = core.createSession({
      projectId: pB.id,
      title: 'Secret Side Chat',
      mode: 'auto'
    })
    core.updateSession(sideChat.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })

    core.messageStore.appendMessage(sB.id, {
      id: 'm1',
      sessionId: sB.id,
      role: 'user',
      content: 'Discuss Tailscale certificate rotation token',
      createdAt: Date.now()
    })
    core.messageStore.appendMessage(sideChat.id, {
      id: 'm2',
      sessionId: sideChat.id,
      role: 'user',
      content: 'Discuss Tailscale certificate rotation secret sidechat',
      createdAt: Date.now()
    })
    core.sessionSearch.markSessionDirty(sB.id)
    core.sessionSearch.markSessionDirty(sideChat.id)

    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    // Read-only caller can search across all projects by default
    const res = await callTool(endpoint, 'search_sessions', { query: 'Tailscale certificate' })
    expect(res.isError).toBe(false)
    const hits = res.payload.hits as Array<Record<string, unknown>>
    expect(hits).toHaveLength(1)
    expect(hits[0]?.sessionId).toBe(sB.id)
    expect(hits[0]?.projectId).toBe(pB.id)
    expect(hits[0]?.messageIndex).toBe(0)

    // Scoped by engine filter
    const agyOnly = await callTool(endpoint, 'search_sessions', {
      query: 'Tailscale',
      engine: 'agy'
    })
    expect((agyOnly.payload.hits as unknown[]).length).toBe(0)
  })

  it('supports P1 send_session_prompt (idle dispatch + steer + self-send & privilege guards)', async () => {
    const dataRoot = makeTempDir('pb-mcp-send-data-')
    const repoDir = makeTempDir('pb-mcp-send-repo-')
    const prompts: Array<{ sessionId: string; text: string; mode: string }> = []
    const steers: Array<{ sessionId: string; text: string }> = []

    const agyAdapter = createControllableAdapter('agy', {
      onPrompt: (p) => prompts.push(p)
    })
    const codexAdapter = createControllableAdapter('codex', {
      supportsSteer: true,
      holdTurn: true,
      onPrompt: (p) => prompts.push(p),
      onSteer: (sid, text) => steers.push({ sessionId: sid, text })
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyAdapter, codex: codexAdapter }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'OrchRepo', rootPath: repoDir })
    const approveCaller = core.createSession({
      projectId: project.id,
      title: 'Approve Caller',
      mode: 'approve-edits'
    })
    const autoCaller = core.createSession({
      projectId: project.id,
      title: 'Auto Caller',
      mode: 'auto'
    })
    const turboIdleTarget = core.createSession({
      projectId: project.id,
      title: 'Turbo Target',
      engine: 'agy',
      mode: 'turbo'
    })
    const runningCodexTarget = core.createSession({
      projectId: project.id,
      title: 'Running Codex',
      engine: 'codex',
      mode: 'auto'
    })

    const approveEp = (await core.hostMcp.issueSessionEndpoint(approveCaller.id))!
    const autoEp = (await core.hostMcp.issueSessionEndpoint(autoCaller.id))!

    // Cannot target calling session itself
    const selfErr = await callTool(approveEp, 'send_session_prompt', {
      sessionId: approveCaller.id,
      prompt: 'loop myself'
    })
    expect(selfErr.isError).toBe(true)

    // Approve-edits caller driving a turbo target session is clamped to approve-edits
    const dispatched = await callTool(approveEp, 'send_session_prompt', {
      sessionId: turboIdleTarget.id,
      prompt: 'Run check'
    })
    expect(dispatched.isError).toBe(false)
    expect(dispatched.payload.action).toBe('started')
    expect(typeof dispatched.payload.warning).toBe('string')
    await vi.waitFor(() => {
      expect(prompts.some((p) => p.sessionId === turboIdleTarget.id && p.mode === 'approve-edits')).toBe(
        true
      )
    })

    // Start a held turn on runningCodexTarget
    await core.startPromptAsync({
      sessionId: runningCodexTarget.id,
      text: 'Long running task',
      mode: 'auto'
    })
    await vi.waitFor(() => expect(core.getSessionRuntime(runningCodexTarget.id).hasActiveTurn).toBe(true))

    // Without steer: true -> rejected as busy
    const busyErr = await callTool(autoEp, 'send_session_prompt', {
      sessionId: runningCodexTarget.id,
      prompt: 'extra note'
    })
    expect(busyErr.isError).toBe(true)

    // Approve-edits caller attempting to steer a higher-privilege auto turn -> blocked
    const steerEscErr = await callTool(approveEp, 'send_session_prompt', {
      sessionId: runningCodexTarget.id,
      prompt: 'escalated steer',
      steer: true
    })
    expect(steerEscErr.isError).toBe(true)

    // Auto caller steering an auto turn -> accepted
    const steered = await callTool(autoEp, 'send_session_prompt', {
      sessionId: runningCodexTarget.id,
      prompt: 'focus on tests',
      steer: true
    })
    expect(steered.isError).toBe(false)
    expect(steered.payload.action).toBe('steered')
    expect(steers).toEqual([{ sessionId: runningCodexTarget.id, text: 'focus on tests' }])

    codexAdapter.releaseAllTurns()
  })

  it('supports P1 fork_session, get_session_review (diffs + handoffs + lineage), and get_engine_status', async () => {
    const dataRoot = makeTempDir('pb-mcp-p1-data-')
    const repoDir = makeTempDir('pb-mcp-p1-repo-')
    fs.writeFileSync(path.join(repoDir, 'demo.ts'), 'export const v = 1\n', 'utf8')

    const promptLog: Array<{ sessionId: string; text: string }> = []
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy', { onPrompt: (p) => promptLog.push(p) }),
        codex: createControllableAdapter('codex', { onPrompt: (p) => promptLog.push(p) })
      }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'ReviewRepo', rootPath: repoDir })
    const parent = core.createSession({
      projectId: project.id,
      title: 'Parent Turbo',
      engine: 'agy',
      mode: 'turbo'
    })
    const caller = core.createSession({
      projectId: project.id,
      title: 'Reviewer Approve',
      engine: 'agy',
      mode: 'approve-edits'
    })

    // Seed messages, baseline diff, and usage record on parent
    core.messageStore.appendMessage(parent.id, {
      id: 'pm-1',
      sessionId: parent.id,
      role: 'user',
      content: 'Initial question',
      createdAt: Date.now() - 2000
    })
    core.messageStore.appendMessage(parent.id, {
      id: 'pm-2',
      sessionId: parent.id,
      role: 'assistant',
      content: 'Initial answer',
      createdAt: Date.now() - 1000
    })
    await core.captureBaseline(parent.id, 'demo.ts')
    fs.writeFileSync(path.join(repoDir, 'demo.ts'), 'export const v = 2\nexport const w = 3\n', 'utf8')
    core.repo.insertUsageRecord({
      sessionId: parent.id,
      projectId: project.id,
      engine: 'agy',
      model: 'gemini-neon-high',
      turnId: 'turn-usage-1',
      inputTokens: 1200,
      outputTokens: 400,
      cachedReadTokens: 300,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1600,
      contextUsed: 1600,
      contextWindow: 128_000,
      durationMs: 900
    })

    const callerEp = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    // Fork parent session (omitting upToMessageId defaults to pm-2; mode clamped from turbo -> approve-edits)
    const forked = await callTool(callerEp, 'fork_session', {
      sourceSessionId: parent.id,
      title: 'Forked Branch',
      targetEngine: 'codex',
      prompt: 'Try alternative design'
    })
    expect(forked.isError).toBe(false)
    const forkedSession = forked.payload.session as Record<string, unknown>
    expect(forkedSession.title).toBe('Forked Branch')
    expect(forkedSession.engine).toBe('codex')
    expect(forkedSession.mode).toBe('approve-edits')
    expect(forked.payload.upToMessageId).toBe('pm-2')
    expect(forked.payload.promptSubmitted).toBe(true)
    expect(typeof forked.payload.warning).toBe('string')

    await vi.waitFor(() => {
      expect(
        promptLog.some(
          (p) =>
            p.sessionId === String(forkedSession.id) && p.text.includes('Try alternative design')
        )
      ).toBe(true)
    })

    // Inspect review context on parent (diffs + lineage showing forked child)
    const parentReview = await callTool(callerEp, 'get_session_review', { sessionId: parent.id })
    expect(parentReview.isError).toBe(false)
    const diffTotals = parentReview.payload.diffTotals as Record<string, unknown>
    expect(diffTotals.totalFiles).toBe(1)
    expect(diffTotals.totalAddedLines).toBeGreaterThanOrEqual(1)
    const parentLineage = parentReview.payload.lineage as {
      parent: unknown
      children: Array<Record<string, unknown>>
    }
    expect(parentLineage.children.map((c) => c.id)).toContain(String(forkedSession.id))

    // Inspect handoff document on forked child
    const childReview = await callTool(callerEp, 'get_session_review', {
      sessionId: String(forkedSession.id)
    })
    expect(childReview.isError).toBe(false)
    const handoffs = childReview.payload.handoffs as Array<{ fileName: string }>
    expect(handoffs.length).toBeGreaterThanOrEqual(1)

    const withDoc = await callTool(callerEp, 'get_session_review', {
      sessionId: String(forkedSession.id),
      handoffFileName: handoffs[0]!.fileName
    })
    expect(withDoc.isError).toBe(false)
    const doc = withDoc.payload.handoffDocument as { fileName: string; content: string; truncated: boolean }
    expect(doc.fileName).toBe(handoffs[0]!.fileName)
    expect(doc.content).toContain('Initial question')

    // get_engine_status returns cached models, quota shape, and session usage without spawning CLIs
    const status = await callTool(callerEp, 'get_engine_status', { sessionId: parent.id })
    expect(status.isError).toBe(false)
    const engines = status.payload.engines as Array<{ engine: string; models: unknown[]; quota: unknown }>
    expect(engines.map((e) => e.engine)).toEqual(['agy', 'codex', 'workbuddy'])
    const usage = status.payload.sessionUsage as Record<string, unknown>
    expect(usage.inputTokens).toBe(1200)
    expect(usage.outputTokens).toBe(400)
  })

  it('blocks read-only sessions from all mutating MCP tools while allowing all read-only tools', async () => {
    const dataRoot = makeTempDir('pb-mcp-ro-data-')
    const repoDir = makeTempDir('pb-mcp-ro-repo-')
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'RoRepo', rootPath: repoDir })
    const roSession = core.createSession({ projectId: project.id, title: 'RO', mode: 'read-only' })
    const peer = core.createSession({ projectId: project.id, title: 'Peer', mode: 'auto' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(roSession.id))!

    // Mutating tools all rejected
    const mutatingCalls: Array<[string, Record<string, unknown>]> = [
      ['create_session', { title: 'Nope' }],
      ['update_session', { title: 'Nope' }],
      ['send_session_prompt', { sessionId: peer.id, prompt: 'Nope' }],
      ['fork_session', { sourceSessionId: peer.id }],
      ['create_project', { rootPath: repoDir }],
      ['manage_project_groups', { action: 'create', name: 'Nope' }],
      ['update_project', { projectId: project.id, name: 'Nope' }],
      ['relocate_project', { projectId: project.id, rootPath: repoDir }],
      ['manage_session_groups', { action: 'create', name: 'Nope' }]
    ]
    for (const [tool, args] of mutatingCalls) {
      const res = await callTool(endpoint, tool, args)
      expect(res.isError, `Expected ${tool} to fail in read-only mode`).toBe(true)
      expect(String(res.payload.error)).toContain('只读模式')
    }

    // Read-only tools all succeed (including list_worktrees on non-git project returning [])
    for (const [tool, args] of [
      ['list_projects', {}],
      ['list_sessions', {}],
      ['get_session', {}],
      ['get_session_messages', {}],
      ['search_sessions', { query: 'hello' }],
      ['list_worktrees', {}],
      ['get_session_review', {}],
      ['get_engine_status', {}]
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await callTool(endpoint, tool, args)
      expect(res.isError, `Expected ${tool} to succeed in read-only mode`).toBe(false)
    }
  })

  it('enforces P1-1..P1-5 and P2-6..P2-10 review hardening guards', async () => {
    const dataRoot = makeTempDir('pb-mcp-hard-data-')
    const repoA = makeTempDir('pb-mcp-hard-a-')
    const repoB = makeTempDir('pb-mcp-hard-b-')
    const repoC = makeTempDir('pb-mcp-hard-c-')
    const promptLog: Array<{ sessionId: string; text: string; mode: string }> = []

    const agyAdapter = createControllableAdapter('agy', {
      supportsSteer: false,
      holdTurn: true,
      onPrompt: (p) => promptLog.push(p)
    })
    const codexAdapter = createControllableAdapter('codex', {
      supportsSteer: true,
      holdTurn: true,
      onPrompt: (p) => promptLog.push(p)
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyAdapter, codex: codexAdapter }
    })
    activeCores.push(core)

    // P1-3: Global defaultMode = turbo -> approve-edits caller cannot clear project defaultMode
    core.updateSettings({ defaultMode: 'turbo' })
    const pA = core.createProject({ name: 'P-A', rootPath: repoA, defaultMode: 'approve-edits' })
    const pB = core.createProject({ name: 'P-B', rootPath: repoB })
    const pC = core.createProject({ name: 'P-C', rootPath: repoC })

    const approveCaller = core.createSession({
      projectId: pA.id,
      title: 'Approve',
      mode: 'approve-edits'
    })
    const autoCaller = core.createSession({
      projectId: pA.id,
      title: 'Auto',
      mode: 'auto'
    })
    const roTarget = core.createSession({
      projectId: pA.id,
      title: 'ReadOnly Target',
      engine: 'agy',
      mode: 'read-only'
    })
    const runningAgy = core.createSession({
      projectId: pA.id,
      title: 'Running Agy',
      engine: 'agy',
      mode: 'auto'
    })
    const downgradedCodex = core.createSession({
      projectId: pA.id,
      title: 'Downgraded Codex',
      engine: 'codex',
      mode: 'auto'
    })

    const approveEp = (await core.hostMcp.issueSessionEndpoint(approveCaller.id))!
    const autoEp = (await core.hostMcp.issueSessionEndpoint(autoCaller.id))!

    // P1-3: clearing defaultMode when global default is turbo is rejected for approve-edits caller
    const clearModeErr = await callTool(approveEp, 'update_project', {
      projectId: pA.id,
      defaultMode: null
    })
    expect(clearModeErr.isError).toBe(true)
    expect(String(clearModeErr.payload.error)).toContain('间接提权')

    // P2-10: unresolved agy tier alias rejected instead of persisted raw
    const badAlias = await callTool(autoEp, 'update_project', {
      projectId: pA.id,
      defaultModel: 'flash'
    })
    expect(badAlias.isError).toBe(true)
    expect(String(badAlias.payload.error)).toContain('无法解析')
    expect(core.repo.getProject(pA.id)?.defaultModel).toBeNull()

    // P2-6: partial batch assignment produces contiguous collision-free sortOrder, duplicate explicit sortOrder rejected
    const grp = await callTool(autoEp, 'manage_project_groups', {
      action: 'create',
      name: 'G1',
      color: '#4f8cff'
    })
    const gid = String((grp.payload.group as Record<string, unknown>).id)
    await callTool(autoEp, 'update_project', {
      assignments: [
        { projectId: pA.id, groupId: gid },
        { projectId: pB.id, groupId: gid }
      ]
    })
    const dupOrderErr = await callTool(autoEp, 'update_project', {
      assignments: [
        { projectId: pA.id, groupId: gid, sortOrder: 0 },
        { projectId: pC.id, groupId: gid, sortOrder: 0 }
      ]
    })
    expect(dupOrderErr.isError).toBe(true)
    const partialMove = await callTool(autoEp, 'update_project', {
      assignments: [{ projectId: pC.id, groupId: gid }]
    })
    expect(partialMove.isError).toBe(false)
    const ordersInG1 = core
      .getWorkspace()
      .projects.filter((p) => p.groupId === gid)
      .map((p) => p.sortOrder)
      .sort((a, b) => a - b)
    expect(ordersInG1).toEqual([0, 1, 2])

    // P1-5: send_session_prompt NEVER elevates an existing read-only target session
    const roDispatched = await callTool(autoEp, 'send_session_prompt', {
      sessionId: roTarget.id,
      prompt: 'Inspect only',
      mode: 'auto'
    })
    expect(roDispatched.isError).toBe(false)
    expect(typeof roDispatched.payload.warning).toBe('string')
    await vi.waitFor(() => {
      expect(promptLog.some((p) => p.sessionId === roTarget.id && p.mode === 'read-only')).toBe(
        true
      )
    })
    expect(core.repo.getSession(roTarget.id)?.mode).toBe('read-only')

    // P2-8: Agy rejecting steer returns MCP isError: true
    await core.startPromptAsync({ sessionId: runningAgy.id, text: 'Hold agy', mode: 'auto' })
    await vi.waitFor(() => expect(core.getSessionRuntime(runningAgy.id).hasActiveTurn).toBe(true))
    const agySteerErr = await callTool(autoEp, 'send_session_prompt', {
      sessionId: runningAgy.id,
      prompt: 'Cannot steer agy',
      steer: true
    })
    expect(agySteerErr.isError).toBe(true)
    expect(String(agySteerErr.payload.error)).toContain('Steer 失败')

    // P1-1: Codex turn started in `auto` then downgraded to `approve-edits` still blocks steer from approve-edits caller
    await core.startPromptAsync({
      sessionId: downgradedCodex.id,
      text: 'Hold codex',
      mode: 'auto'
    })
    await vi.waitFor(() =>
      expect(
        promptLog.some((p) => p.sessionId === downgradedCodex.id && p.mode === 'auto')
      ).toBe(true)
    )
    await core.setSessionMode(downgradedCodex.id, 'approve-edits')
    const downgradedSteerErr = await callTool(approveEp, 'send_session_prompt', {
      sessionId: downgradedCodex.id,
      prompt: 'Should be blocked by active turnMode high watermark',
      steer: true
    })
    expect(downgradedSteerErr.isError).toBe(true)
    expect(String(downgradedSteerErr.payload.error)).toContain('实际回合权限')

    // P2-9: Large handoff file is bounded via readBoundedAsync and flagged truncated
    const bigBody = 'A'.repeat(MAX_HANDOFF_CONTENT_CHARS + 5000)
    core.handoffs.write(autoCaller.id, 'huge-handoff.md', bigBody)
    const reviewBig = await callTool(autoEp, 'get_session_review', {
      sessionId: autoCaller.id,
      handoffFileName: 'huge-handoff.md'
    })
    expect(reviewBig.isError).toBe(false)
    const bigDoc = reviewBig.payload.handoffDocument as {
      content: string
      truncated: boolean
      sizeBytes: number
    }
    expect(bigDoc.truncated).toBe(true)
    expect(bigDoc.content.length).toBe(MAX_HANDOFF_CONTENT_CHARS)
    expect(bigDoc.sizeBytes).toBe(bigBody.length)

    agyAdapter.releaseAllTurns()
    codexAdapter.releaseAllTurns()
  })

  it('enforces remote update_project block, remote forceApproval steer parity, remote implicit worktree fork block, and host-wide rate limit before history read', async () => {
    const project = {
      id: 'proj-1',
      groupId: null,
      name: 'RemoteRepo',
      rootPath: '/repo',
      vcsType: 'git' as const,
      sortOrder: 0,
      defaultEngine: 'codex' as const,
      defaultModel: null,
      defaultMode: 'approve-edits' as const,
      createdAt: 1
    }
    const baseSession = {
      projectId: project.id,
      groupId: null,
      engine: 'codex' as const,
      externalSessionId: null,
      model: null,
      status: 'idle' as const,
      unread: false,
      pinned: false,
      neverExpire: false,
      tags: [] as string[],
      sortOrder: 0,
      archivedAt: null,
      parentSessionId: null,
      handoffPath: null,
      createdAt: 1,
      lastActiveAt: 1
    }
    const sessions = new Map([
      ['s-remote', { ...baseSession, id: 's-remote', title: 'Remote Caller', mode: 'approve-edits' as const }],
      ['s-local-running', { ...baseSession, id: 's-local-running', title: 'Local Running', mode: 'approve-edits' as const }],
      [
        's-wt-source',
        {
          ...baseSession,
          id: 's-wt-source',
          title: 'WT Source',
          mode: 'approve-edits' as const,
          worktreePath: '/repo-wt-1',
          worktreeBranch: 'wt/feat'
        }
      ],
      ['s-1', { ...baseSession, id: 's-1', title: 'C1', mode: 'auto' as const }],
      ['s-2', { ...baseSession, id: 's-2', title: 'C2', mode: 'auto' as const }],
      ['s-3', { ...baseSession, id: 's-3', title: 'C3', mode: 'auto' as const }],
      ['s-4', { ...baseSession, id: 's-4', title: 'C4', mode: 'auto' as const }]
    ])

    let readMessagesCalls = 0
    const fakeCore: PatchbayHostMcpCore = {
      getWorkspace: () => ({
        projectGroups: [],
        projects: [project],
        sessions: [...sessions.values()],
        sessionGroups: []
      }),
      getSession: (id) => sessions.get(id) ?? null,
      getProject: (id) => (id === project.id ? project : null),
      getSessionRuntime: (id) => ({
        sessionId: id,
        models: [],
        pendingApprovals: [],
        recoverableError: null,
        historyCorruption: null,
        thoughtLevel: null,
        serviceTier: null,
        reasoningSummary: null
      }),
      hasActiveTurn: (id) => id === 's-local-running',
      getSessionMessageStats: () => ({ messageCount: 1, lastRole: 'user', lastPreview: 'hi' }),
      readSessionMessages: () => {
        readMessagesCalls++
        return [{ id: 'm-1', sessionId: 's-1', role: 'user', content: 'hi', createdAt: 1 }]
      },
      getCachedEngineModels: () => [],
      getTurnSecurityContext: (id) =>
        id === 's-remote'
          ? { isRemoteTriggered: true, forceApproval: true, allowRemoteWorktree: false }
          : { isRemoteTriggered: false, forceApproval: false, allowRemoteWorktree: true },
      getActiveTurnPolicyContext: (id) =>
        id === 's-local-running'
          ? { active: true, turnMode: 'approve-edits', sessionMode: 'approve-edits', forceApproval: false }
          : { active: false, forceApproval: false },
      updateProject: () => project,
      reorderProjects: () => {},
      createSession: (input) => ({
        ...baseSession,
        id: `created-${Math.random()}`,
        title: input.title ?? 'New',
        mode: input.mode ?? 'auto'
      }),
      updateSession: (id) => sessions.get(id)!,
      startPromptAsync: async () => {},
      steerSession: async () => ({ accepted: true }),
      forkSessionFromMessage: async (input) => ({
        newSession: { ...baseSession, id: 'forked-1', title: input.title ?? 'Fork', mode: input.mode ?? 'auto' },
        handoff: null,
        sourceSessionId: input.sourceSessionId,
        upToMessageId: input.upToMessageId,
        copiedMessageCount: 1,
        forkMode: 'handoff'
      }),
      notifySessionWorkspaceMeta: () => {}
    }

    const server = new PatchbayHostMcpServer(fakeCore)
    try {
      const remoteEp = (await server.issueSessionEndpoint('s-remote'))!

      // P1-2: Remote caller blocked from single-project update_project, allowed batch assignments
      const remoteUpd = await callTool(remoteEp, 'update_project', {
        projectId: project.id,
        name: 'Hijacked'
      })
      expect(remoteUpd.isError).toBe(true)
      expect(String(remoteUpd.payload.error)).toContain('远端受控策略')

      const remoteBatch = await callTool(remoteEp, 'update_project', {
        assignments: [{ projectId: project.id, groupId: null }]
      })
      expect(remoteBatch.isError).toBe(false)

      // P1-1: Remote forceApproval caller blocked from steering a local non-forceApproval approve-edits turn
      const remoteSteerErr = await callTool(remoteEp, 'send_session_prompt', {
        sessionId: 's-local-running',
        prompt: 'bypass approval',
        steer: true
      })
      expect(remoteSteerErr.isError).toBe(true)
      expect(String(remoteSteerErr.payload.error)).toContain('强制审批')

      // P1-4: Remote caller with allowRemoteWorktree=false blocked from implicitly inheriting worktree via fork_session
      const remoteForkErr = await callTool(remoteEp, 'fork_session', {
        sourceSessionId: 's-wt-source'
      })
      expect(remoteForkErr.isError).toBe(true)
      expect(String(remoteForkErr.payload.error)).toContain('Worktree')

      // P2-7: Host-wide dispatch budget (30/min across sessions) blocks 31st call AND fails fast before reading history
      for (const sid of ['s-1', 's-2', 's-3']) {
        const ep = (await server.issueSessionEndpoint(sid))!
        for (let i = 0; i < 10; i++) {
          const ok = await callTool(ep, 'create_session', { title: `${sid}-${i}` })
          expect(ok.isError).toBe(false)
        }
      }
      expect(HOST_DISPATCH_RATE_LIMIT).toBe(30)
      const ep4 = (await server.issueSessionEndpoint('s-4'))!
      readMessagesCalls = 0
      const hostLimitedFork = await callTool(ep4, 'fork_session', { sourceSessionId: 's-1' })
      expect(hostLimitedFork.isError).toBe(true)
      expect(String(hostLimitedFork.payload.error)).toContain('全局上限')
      expect(readMessagesCalls).toBe(0)
    } finally {
      await server.stop()
    }
  })

  it('supports controlled create_project with idempotency, path/dataRoot guards, privilege clamping, remote block, and rate limit', async () => {
    const dataRoot = makeTempDir('pb-mcp-cp-data-')
    const existingRepo = makeTempDir('pb-mcp-cp-base-')
    const newGitRepo = makeTempDir('pb-mcp-cp-git-')
    const newPlainRepo = makeTempDir('pb-mcp-cp-plain-')
    execFileSync('git', ['init'], { cwd: newGitRepo, stdio: 'ignore' })
    const aFile = path.join(existingRepo, 'not-a-dir.txt')
    fs.writeFileSync(aFile, 'hello', 'utf8')
    const dataSubdir = path.join(dataRoot, 'sessions', 'internal-dir')
    fs.mkdirSync(dataSubdir, { recursive: true })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    // Global defaultMode = turbo to verify indirect escalation protection
    core.updateSettings({ defaultMode: 'turbo' })
    const baseProject = core.createProject({ name: 'BaseRepo', rootPath: existingRepo })
    const group = core.createProjectGroup({ name: 'Workspace Tools', color: '#4f8cff' })
    const approveCaller = core.createSession({
      projectId: baseProject.id,
      title: 'Approve Caller',
      mode: 'approve-edits'
    })
    const autoCaller = core.createSession({
      projectId: baseProject.id,
      title: 'Auto Caller',
      mode: 'auto'
    })

    const approveEp = (await core.hostMcp.issueSessionEndpoint(approveCaller.id))!
    const autoEp = (await core.hostMcp.issueSessionEndpoint(autoCaller.id))!

    const events: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => events.push(env))

    // 1. Register an existing Git directory with explicit name, group, engine, and clamped defaultMode
    const createdGit = await callTool(approveEp, 'create_project', {
      rootPath: newGitRepo,
      name: 'New Git App',
      groupId: group.id,
      defaultEngine: 'codex',
      defaultModel: 'gpt-5.4',
      defaultMode: 'turbo'
    })
    expect(createdGit.isError).toBe(false)
    expect(createdGit.payload.created).toBe(true)
    expect(typeof createdGit.payload.warning).toBe('string')
    const gitProj = createdGit.payload.project as Record<string, unknown>
    expect(gitProj.name).toBe('New Git App')
    expect(gitProj.vcsType).toBe('git')
    expect(gitProj.groupId).toBe(group.id)
    expect(gitProj.defaultEngine).toBe('codex')
    expect(gitProj.defaultModel).toBe('gpt-5.4')
    expect(gitProj.defaultMode).toBe('approve-edits')
    expect(
      events.some((e) => e.sessionId === approveCaller.id && e.event.type === 'session.meta')
    ).toBe(true)

    // 2. Idempotency: re-registering same path (with trailing separator) returns existing project without overwriting settings
    const duplicate = await callTool(autoEp, 'create_project', {
      rootPath: `${newGitRepo}${path.sep}`,
      name: 'Attempted Overwrite',
      defaultEngine: 'agy'
    })
    expect(duplicate.isError).toBe(false)
    expect(duplicate.payload.created).toBe(false)
    expect(typeof duplicate.payload.note).toBe('string')
    const dupProj = duplicate.payload.project as Record<string, unknown>
    expect(dupProj.id).toBe(gitProj.id)
    expect(dupProj.name).toBe('New Git App')
    expect(dupProj.defaultEngine).toBe('codex')

    // 3. Omitting defaultMode when global default is turbo clamps new project defaultMode for approve-edits caller
    const createdPlain = await callTool(approveEp, 'create_project', {
      rootPath: newPlainRepo
    })
    expect(createdPlain.isError).toBe(false)
    expect(createdPlain.payload.created).toBe(true)
    const plainProj = createdPlain.payload.project as Record<string, unknown>
    expect(plainProj.name).toBe(path.basename(newPlainRepo))
    expect(plainProj.vcsType).toBe('none')
    expect(plainProj.defaultMode).toBe('approve-edits')
    expect(String(createdPlain.payload.warning)).toContain('已自动钳制')

    // 4. Path & parameter safety guards
    const missingDir = path.join(existingRepo, 'does-not-exist-subdir')
    const badPathCases: Array<[Record<string, unknown>, string]> = [
      [{ rootPath: missingDir }, 'does not exist'],
      [{ rootPath: aFile }, 'not a directory'],
      [{ rootPath: 'relative/path' }, 'absolute'],
      [{ rootPath: '\\\\server\\share\\repo' }, 'UNC'],
      [{ rootPath: '//server/share/repo' }, 'UNC'],
      [{ rootPath: path.parse(existingRepo).root }, 'filesystem root'],
      [{ rootPath: dataRoot }, '内部数据目录'],
      [{ rootPath: dataSubdir }, '内部数据目录'],
      [{ rootPath: newPlainRepo, groupId: 'non-existent-group' }, 'ProjectGroup not found'],
      [{ rootPath: newPlainRepo, defaultEngine: 'agy', defaultModel: 'flash' }, '无法解析']
    ]
    for (const [args, expectedText] of badPathCases) {
      const res = await callTool(autoEp, 'create_project', args)
      expect(res.isError, `Expected error for ${JSON.stringify(args)}`).toBe(true)
      expect(String(res.payload.error)).toContain(expectedText)
    }
    // Verify missing directory was never created on disk
    expect(fs.existsSync(missingDir)).toBe(false)

    // 5. Human-readable approval summary for create_project
    expect(
      formatPatchbayHostMcpSummary('create_project', { name: 'MyApp', rootPath: newGitRepo })
    ).toBe('Patchbay：注册新项目「MyApp」')
    expect(formatPatchbayHostMcpSummary('create_project', { rootPath: newGitRepo })).toBe(
      `Patchbay：注册新项目「${path.basename(newGitRepo)}」`
    )

    // 6. Rate limit enforcement on repeated distinct registrations
    const rateCaller = core.createSession({
      projectId: baseProject.id,
      title: 'Rate Caller',
      mode: 'auto'
    })
    const rateEp = (await core.hostMcp.issueSessionEndpoint(rateCaller.id))!
    for (let i = 0; i < PROJECT_CREATE_RATE_LIMIT; i++) {
      const dir = makeTempDir(`pb-mcp-cp-rate-${i}-`)
      const ok = await callTool(rateEp, 'create_project', { rootPath: dir })
      expect(ok.isError).toBe(false)
    }
    const extraDir = makeTempDir('pb-mcp-cp-rate-extra-')
    const rateLimited = await callTool(rateEp, 'create_project', { rootPath: extraDir })
    expect(rateLimited.isError).toBe(true)
    expect(String(rateLimited.payload.error)).toContain('单会话每分钟上限')

    // 7. Remote triggered sessions are blocked from registering projects
    const remoteDir = makeTempDir('pb-mcp-cp-remote-')
    const fakeServer = new PatchbayHostMcpServer({
      getWorkspace: () => ({
        projectGroups: [],
        projects: [baseProject],
        sessions: [approveCaller],
        sessionGroups: []
      }),
      getSession: (id) => (id === approveCaller.id ? approveCaller : null),
      getProject: (id) => (id === baseProject.id ? baseProject : null),
      getSessionRuntime: (id) => ({
        sessionId: id,
        models: [],
        pendingApprovals: [],
        recoverableError: null,
        historyCorruption: null,
        thoughtLevel: null,
        serviceTier: null,
        reasoningSummary: null
      }),
      hasActiveTurn: () => false,
      getSessionMessageStats: () => ({ messageCount: 0, lastRole: null, lastPreview: null }),
      getCachedEngineModels: () => [],
      getTurnSecurityContext: () => ({
        isRemoteTriggered: true,
        forceApproval: true,
        allowRemoteWorktree: false
      }),
      createProject: (input) => core.createProject(input),
      createSession: () => approveCaller,
      updateSession: () => approveCaller,
      startPromptAsync: async () => {},
      notifySessionWorkspaceMeta: () => {}
    })
    try {
      const remoteEp = (await fakeServer.issueSessionEndpoint(approveCaller.id))!
      const remoteErr = await callTool(remoteEp, 'create_project', { rootPath: remoteDir })
      expect(remoteErr.isError).toBe(true)
      expect(String(remoteErr.payload.error)).toContain('远端受控策略')
    } finally {
      await fakeServer.stop()
    }
  })

  it('supports controlled relocate_project with VCS re-detection, live events, self/busy/conflict/path/dataRoot guards, and remote block', async () => {
    const dataRoot = makeTempDir('pb-mcp-rp-data-')
    const callerRepo = makeTempDir('pb-mcp-rp-caller-')
    const oldTargetDir = makeTempDir('pb-mcp-rp-old-')
    const newGitTargetDir = makeTempDir('pb-mcp-rp-new-git-')
    const otherBoundDir = makeTempDir('pb-mcp-rp-other-')
    execFileSync('git', ['init'], { cwd: newGitTargetDir, stdio: 'ignore' })
    const aFile = path.join(callerRepo, 'not-a-dir.txt')
    fs.writeFileSync(aFile, 'hello', 'utf8')
    const dataSubdir = path.join(dataRoot, 'sessions', 'internal-relocate')
    fs.mkdirSync(dataSubdir, { recursive: true })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createControllableAdapter('agy'),
        codex: createControllableAdapter('codex')
      }
    })
    activeCores.push(core)

    const callerProject = core.createProject({ name: 'CallerRepo', rootPath: callerRepo })
    const targetProject = core.createProject({ name: 'LegacyApp', rootPath: oldTargetDir })
    const otherProject = core.createProject({ name: 'OtherRepo', rootPath: otherBoundDir })

    const callerSession = core.createSession({
      projectId: callerProject.id,
      title: 'Relocate Caller',
      mode: 'auto'
    })
    const targetSession = core.createSession({
      projectId: targetProject.id,
      title: 'Target Idle Session',
      mode: 'auto'
    })
    core.repo.updateSession(targetSession.id, { externalSessionId: 'ext-old-123' })

    const callerEp = (await core.hostMcp.issueSessionEndpoint(callerSession.id))!

    const sessionEvents: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => sessionEvents.push(env))
    const relocatedEvents: Array<{
      projectId: string
      previousRootPath: string
      nextRootPath: string
    }> = []
    core.subscribeProjectRelocated((evt) => relocatedEvents.push(evt))

    // 1. Simulate old folder removed on disk before relocating, then relocate with syncProjectName & resetExternalSessions
    fs.rmSync(oldTargetDir, { recursive: true, force: true })
    const relocated = await callTool(callerEp, 'relocate_project', {
      projectId: targetProject.id,
      rootPath: newGitTargetDir,
      syncProjectName: true,
      resetExternalSessions: true,
      closeTerminals: false
    })
    expect(relocated.isError).toBe(false)
    expect(relocated.payload.ok).toBe(true)
    expect(relocated.payload.pathChanged).toBe(true)
    expect(relocated.payload.previousRootPath).toBe(oldTargetDir)
    expect(relocated.payload.previousVcsType).toBe('none')
    expect(relocated.payload.closedTerminalCount).toBe(0)
    const proj = relocated.payload.project as Record<string, unknown>
    expect(proj.id).toBe(targetProject.id)
    expect(proj.rootPath).toBe(newGitTargetDir)
    expect(proj.vcsType).toBe('git')
    expect(proj.name).toBe(path.basename(newGitTargetDir))
    expect(proj.isCurrentProject).toBe(false)
    expect(core.repo.getSession(targetSession.id)?.externalSessionId).toBeNull()
    expect(relocatedEvents).toHaveLength(1)
    expect(relocatedEvents[0]).toEqual({
      projectId: targetProject.id,
      previousRootPath: oldTargetDir,
      nextRootPath: newGitTargetDir
    })
    expect(
      sessionEvents.some((e) => e.sessionId === callerSession.id && e.event.type === 'session.meta')
    ).toBe(true)

    // 2. Idempotent same-path relocate reports pathChanged: false
    const noopRelocate = await callTool(callerEp, 'relocate_project', {
      projectId: targetProject.id,
      rootPath: `${newGitTargetDir}${path.sep}`
    })
    expect(noopRelocate.isError).toBe(false)
    expect(noopRelocate.payload.pathChanged).toBe(false)

    // 3. Cannot relocate the calling session's own project
    const extraDir = makeTempDir('pb-mcp-rp-extra-')
    const selfErr = await callTool(callerEp, 'relocate_project', {
      projectId: callerProject.id,
      rootPath: extraDir
    })
    expect(selfErr.isError).toBe(true)
    expect(String(selfErr.payload.error)).toContain('当前项目自身')

    // 4. Cannot relocate a target project with a busy/running session
    core.repo.updateSession(targetSession.id, { status: 'running' })
    const busyErr = await callTool(callerEp, 'relocate_project', {
      projectId: targetProject.id,
      rootPath: extraDir
    })
    expect(busyErr.isError).toBe(true)
    expect(String(busyErr.payload.error)).toContain('正在运行')
    core.repo.updateSession(targetSession.id, { status: 'idle' })

    // 5. Cannot relocate to a path already bound to another project
    const conflictErr = await callTool(callerEp, 'relocate_project', {
      projectId: targetProject.id,
      rootPath: otherProject.rootPath
    })
    expect(conflictErr.isError).toBe(true)
    expect(String(conflictErr.payload.error)).toContain('OtherRepo')

    // 6. Path & parameter validation guards
    const missingDir = path.join(callerRepo, 'relocate-does-not-exist')
    const badCases: Array<[Record<string, unknown>, string]> = [
      [{ rootPath: extraDir }, 'Missing required parameter: projectId'],
      [{ projectId: 'missing-proj-id', rootPath: extraDir }, 'Project not found'],
      [{ projectId: targetProject.id, rootPath: missingDir }, 'does not exist'],
      [{ projectId: targetProject.id, rootPath: aFile }, 'not a directory'],
      [{ projectId: targetProject.id, rootPath: 'relative/path' }, 'absolute'],
      [{ projectId: targetProject.id, rootPath: '\\\\server\\share\\repo' }, 'UNC'],
      [{ projectId: targetProject.id, rootPath: '//server/share/repo' }, 'UNC'],
      [{ projectId: targetProject.id, rootPath: path.parse(callerRepo).root }, 'filesystem root'],
      [{ projectId: targetProject.id, rootPath: dataRoot }, '内部数据目录'],
      [{ projectId: targetProject.id, rootPath: dataSubdir }, '内部数据目录'],
      [
        { projectId: targetProject.id, rootPath: extraDir, closeTerminals: 'yes' },
        'Invalid closeTerminals'
      ],
      [
        { projectId: targetProject.id, rootPath: extraDir, syncProjectName: 1 },
        'Invalid syncProjectName'
      ],
      [
        { projectId: targetProject.id, rootPath: extraDir, resetExternalSessions: 'no' },
        'Invalid resetExternalSessions'
      ]
    ]
    for (const [args, expectedText] of badCases) {
      const res = await callTool(callerEp, 'relocate_project', args)
      expect(res.isError, `Expected error for ${JSON.stringify(args)}`).toBe(true)
      expect(String(res.payload.error)).toContain(expectedText)
    }
    expect(fs.existsSync(missingDir)).toBe(false)

    // 7. Human-readable approval summary for relocate_project
    expect(formatPatchbayHostMcpSummary('relocate_project', { rootPath: newGitTargetDir })).toBe(
      `Patchbay：修改项目路径至「${path.basename(newGitTargetDir)}」`
    )
    expect(formatPatchbayHostMcpSummary('relocate_project', {})).toBe('Patchbay：修改项目路径')

    // 8. Remote triggered sessions are blocked from relocating projects
    const fakeServer = new PatchbayHostMcpServer({
      getWorkspace: () => ({
        projectGroups: [],
        projects: [callerProject, targetProject],
        sessions: [callerSession],
        sessionGroups: []
      }),
      getSession: (id) => (id === callerSession.id ? callerSession : null),
      getProject: (id) =>
        id === callerProject.id ? callerProject : id === targetProject.id ? targetProject : null,
      getSessionRuntime: (id) => ({
        sessionId: id,
        models: [],
        pendingApprovals: [],
        recoverableError: null,
        historyCorruption: null,
        thoughtLevel: null,
        serviceTier: null,
        reasoningSummary: null
      }),
      hasActiveTurn: () => false,
      getSessionMessageStats: () => ({ messageCount: 0, lastRole: null, lastPreview: null }),
      getCachedEngineModels: () => [],
      getTurnSecurityContext: () => ({
        isRemoteTriggered: true,
        forceApproval: true,
        allowRemoteWorktree: false
      }),
      relocateProject: (id, nextPath, opts) => core.relocateProject(id, nextPath, opts),
      createSession: () => callerSession,
      updateSession: () => callerSession,
      startPromptAsync: async () => {},
      notifySessionWorkspaceMeta: () => {}
    })
    try {
      const remoteEp = (await fakeServer.issueSessionEndpoint(callerSession.id))!
      const remoteErr = await callTool(remoteEp, 'relocate_project', {
        projectId: targetProject.id,
        rootPath: extraDir
      })
      expect(remoteErr.isError).toBe(true)
      expect(String(remoteErr.payload.error)).toContain('远端受控策略')
    } finally {
      await fakeServer.stop()
    }
  })
})

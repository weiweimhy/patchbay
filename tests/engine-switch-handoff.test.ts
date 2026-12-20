import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  IAgentAdapter
} from '@core/adapters/types'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EngineId, UnifiedMode, UnifiedUsage } from '@shared/events'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeUsage(engine: EngineId, input: number, output: number, cached = 0): UnifiedUsage {
  return {
    engine,
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cached,
    cachedWriteTokens: 0,
    reasoningTokens: 10,
    totalTokens: input + output,
    contextUsed: input + output,
    contextWindow: 200_000
  }
}

function createRecordingAdapter(
  engine: EngineId,
  usage: { input: number; output: number; cached?: number }
): {
  adapter: IAgentAdapter
  receivedPrompts: AgentPromptParams[]
} {
  const receivedPrompts: AgentPromptParams[] = []
  let turnCounter = 0

  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params) {
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      receivedPrompts.push({ ...params })
      const turnId = `t-${engine}-${++turnCounter}`
      callbacks.onExternalSessionId?.(params.sessionId, `ext-${engine}-${params.sessionId}`)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      callbacks.onEvent(params.sessionId, {
        type: 'text.delta',
        text: `${engine.toUpperCase()} 回复 #${turnCounter}：已收到指令。`
      })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        stopReason: 'end_turn',
        usage: makeUsage(engine, usage.input, usage.output, usage.cached ?? 0)
      })
    },
    async setMode(_sessionId: string, _mode: UnifiedMode) {},
    async respondApproval() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  return { adapter, receivedPrompts }
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P2.2 Engine Lock, Idempotent Lineage Migration & Bidirectional Switch Handoff', () => {
  it('migrates legacy sessions table idempotently to add parent_session_id, handoff_path & index without losing rows', () => {
    const dataRoot = makeTempDir('patchbay-p22-mig-data-')
    const repoDir = makeTempDir('patchbay-p22-mig-repo-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // Simulate a pre-P2.2 database where sessions has NO parent_session_id / handoff_path columns
    const rawDb = new Database(paths.dbPath)
    rawDb.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        group_id TEXT NULL,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        vcs_type TEXT NOT NULL DEFAULT 'none',
        sort_order INTEGER NOT NULL DEFAULT 0,
        default_engine TEXT NOT NULL DEFAULT 'agy',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        group_id TEXT NULL,
        title TEXT NOT NULL,
        engine TEXT NOT NULL,
        external_session_id TEXT NULL,
        model TEXT NULL,
        mode TEXT NOT NULL DEFAULT 'approve-edits',
        status TEXT NOT NULL DEFAULT 'idle',
        unread INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        never_expire INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        last_active_at INTEGER NOT NULL,
        archived_at INTEGER NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO projects (id, name, root_path, vcs_type, sort_order, default_engine, created_at)
      VALUES ('p-legacy', '旧版项目', '${repoDir.replace(/'/g, "''")}', 'none', 0, 'agy', 1000);
      INSERT INTO sessions (id, project_id, title, engine, mode, status, last_active_at, created_at)
      VALUES ('s-legacy', 'p-legacy', '旧版会话', 'agy', 'read-only', 'idle', 1000, 1000);
    `)
    rawDb.close()

    // First open triggers incremental migration
    const db1 = new PatchbayDatabase(paths)
    const cols1 = (
      db1.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(cols1).toContain('parent_session_id')
    expect(cols1).toContain('handoff_path')

    const indexes = (
      db1.db.prepare('PRAGMA index_list(sessions)').all() as Array<{ name: string }>
    ).map((i) => i.name)
    expect(indexes).toContain('idx_sessions_parent')

    const repo1 = new PatchbayRepository(db1.db)
    const legacy = repo1.getSession('s-legacy')
    expect(legacy).not.toBeNull()
    expect(legacy?.title).toBe('旧版会话')
    expect(legacy?.parentSessionId).toBeNull()
    expect(legacy?.handoffPath).toBeNull()
    db1.close()

    // Second open MUST be completely idempotent
    const db2 = new PatchbayDatabase(paths)
    const repo2 = new PatchbayRepository(db2.db)
    expect(repo2.getSession('s-legacy')?.engine).toBe('agy')
    db2.close()
  })

  it('locks session engine against mutation in both PatchbayRepository and PatchbayCore', async () => {
    const dataRoot = makeTempDir('patchbay-p22-lock-data-')
    const repoDir = makeTempDir('patchbay-p22-lock-repo-')

    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'LockProj', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: '引擎锁定测试' })

    expect(() =>
      core.repo.updateSession(session.id, { engine: 'codex' } as unknown as Record<string, never>)
    ).toThrow(/引擎已锁定/)
    expect(() =>
      core.updateSession(session.id, { engine: 'codex' } as unknown as Record<string, never>)
    ).toThrow(/引擎已锁定/)
    expect(core.repo.getSession(session.id)?.engine).toBe('agy')

    await expect(core.prepareEngineSwitchHandoff(session.id, 'agy')).rejects.toThrow(/相同/)
    await expect(
      core.switchSessionEngine({
        sourceSessionId: session.id,
        targetEngine: 'agy',
        handoffMarkdown: '# invalid'
      })
    ).rejects.toThrow(/相同/)
  })

  it('supports bidirectional agy <-> codex switching with handoff preview, first-turn-only injection across restart, lineage & full billing/baseline isolation', async () => {
    const dataRoot = makeTempDir('patchbay-p22-flow-data-')
    const repoDir = makeTempDir('patchbay-p22-flow-repo-')

    // Initialize a real local Git repo so VCS summary & pending diffs are genuinely verified
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const version = 1\n', 'utf8')
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir })
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

    const agyRec1 = createRecordingAdapter('agy', { input: 1000, output: 250, cached: 400 })
    const codexRec1 = createRecordingAdapter('codex', { input: 800, output: 200, cached: 100 })

    const core1 = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyRec1.adapter, codex: codexRec1.adapter }
    })
    coresToDispose.push(core1)

    const project = core1.createProject({ name: 'SwitchDemo', rootPath: repoDir })
    const agySession = core1.createSession({
      projectId: project.id,
      engine: 'agy',
      title: '重构登录状态机',
      mode: 'approve-edits'
    })

    // Turn 1 in AGY + capture baseline and create a pending diff in workspace
    await core1.sendPrompt({
      sessionId: agySession.id,
      text: '先帮我梳理 app.ts 的版本逻辑并准备升级。'
    })
    await core1.captureBaseline(agySession.id, 'app.ts')
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const version = 2\n', 'utf8')

    // 1. Prepare switch preview: AGY -> Codex
    const previewToCodex = await core1.prepareEngineSwitchHandoff(agySession.id, 'codex')
    expect(previewToCodex.sourceEngine).toBe('agy')
    expect(previewToCodex.targetEngine).toBe('codex')
    expect(previewToCodex.suggestedTitle).toBe('重构登录状态机 · Codex 续接')
    expect(previewToCodex.defaultFileName).toMatch(/^switch-engine-agy-to-codex-.*\.md$/)
    expect(previewToCodex.pendingDiffFiles).toContain('app.ts')
    expect(previewToCodex.vcsSummary).toContain('GIT')
    expect(previewToCodex.handoffMarkdown).toContain('app.ts')
    expect(previewToCodex.handoffMarkdown).toContain('梳理 app.ts 的版本逻辑')

    // 2. Switch AGY -> Codex with user-tweaked handoff and autoSend: false
    const editedHandoff = `${previewToCodex.handoffMarkdown}\n## 用户补充备注\n- 优先检查边界条件\n`
    const switchToCodex = await core1.switchSessionEngine({
      sourceSessionId: agySession.id,
      targetEngine: 'codex',
      mode: 'read-only',
      handoffMarkdown: editedHandoff,
      autoSend: false
    })

    const codexSession = switchToCodex.newSession
    expect(codexSession.engine).toBe('codex')
    expect(codexSession.mode).toBe('read-only')
    expect(codexSession.parentSessionId).toBe(agySession.id)
    expect(codexSession.handoffPath).toBe(switchToCodex.handoff.filePath)
    expect(switchToCodex.handoff.fileName).toMatch(/^switch-engine-agy-to-codex-.*\.md$/)
    expect(switchToCodex.handoff.filePath.startsWith(path.resolve(dataRoot))).toBe(true)

    // Verify bidirectional lineage & safe handoff read
    const parentLineage = core1.getSessionLineage(agySession.id)
    expect(parentLineage.parent).toBeNull()
    expect(parentLineage.children.map((c) => c.id)).toEqual([codexSession.id])

    const childLineage = core1.getSessionLineage(codexSession.id)
    expect(childLineage.parent?.id).toBe(agySession.id)
    expect(childLineage.handoffFileName).toBe(switchToCodex.handoff.fileName)
    const storedHandoff = core1.readSessionHandoff(codexSession.id, childLineage.handoffFileName!)
    expect(storedHandoff.content).toContain('优先检查边界条件')

    // Verify zero pollution in user business repo (only .git and app.ts)
    expect(fs.readdirSync(repoDir).sort()).toEqual(['.git', 'app.ts'])

    // 3. Simulate cold restart BEFORE Turn 1 on the switched Codex session
    await core1.dispose()
    coresToDispose.pop()

    const agyRec2 = createRecordingAdapter('agy', { input: 600, output: 150, cached: 300 })
    const codexRec2 = createRecordingAdapter('codex', { input: 900, output: 220, cached: 500 })
    const core2 = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyRec2.adapter, codex: codexRec2.adapter }
    })
    coresToDispose.push(core2)

    // Turn 1 on Codex session MUST auto-inject handoff into adapter prompt while persisting clean user message
    await core2.sendPrompt({
      sessionId: codexSession.id,
      text: '请只读审查 app.ts 的改动。'
    })
    expect(codexRec2.receivedPrompts).toHaveLength(1)
    expect(codexRec2.receivedPrompts[0].text).toContain('<handoff_context>')
    expect(codexRec2.receivedPrompts[0].text).toContain('优先检查边界条件')
    expect(codexRec2.receivedPrompts[0].text).toContain('请只读审查 app.ts 的改动。')

    const codexUserMsgsAfterT1 = core2
      .getSessionMessages(codexSession.id)
      .filter((m) => m.role === 'user')
    expect(codexUserMsgsAfterT1).toHaveLength(1)
    expect(codexUserMsgsAfterT1[0].content).toBe('请只读审查 app.ts 的改动。')

    // Turn 2 on Codex session MUST NOT re-inject handoff context
    await core2.sendPrompt({
      sessionId: codexSession.id,
      text: '再补一条边界建议。'
    })
    expect(codexRec2.receivedPrompts).toHaveLength(2)
    expect(codexRec2.receivedPrompts[1].text).toBe('再补一条边界建议。')
    expect(codexRec2.receivedPrompts[1].text).not.toContain('<handoff_context>')

    // 4. Reverse switch: Codex -> AGY with autoSend: true
    const previewBackToAgy = await core2.prepareEngineSwitchHandoff(codexSession.id, 'agy')
    expect(previewBackToAgy.sourceEngine).toBe('codex')
    expect(previewBackToAgy.targetEngine).toBe('agy')
    // Repeated switch strips old suffix instead of stacking titles
    expect(previewBackToAgy.suggestedTitle).toBe('重构登录状态机 · AGY 续接')
    expect(previewBackToAgy.defaultFileName).toMatch(/^switch-engine-codex-to-agy-.*\.md$/)
    expect(previewBackToAgy.handoffMarkdown).toContain('请只读审查 app.ts 的改动')

    const switchBack = await core2.switchSessionEngine({
      sourceSessionId: codexSession.id,
      targetEngine: 'agy',
      handoffMarkdown: previewBackToAgy.handoffMarkdown,
      initialPrompt: '根据 Codex 审查结论落地最终修复。',
      autoSend: true
    })
    const agyChild = switchBack.newSession
    expect(agyChild.engine).toBe('agy')
    expect(agyChild.parentSessionId).toBe(codexSession.id)
    expect(agyRec2.receivedPrompts).toHaveLength(1)
    expect(agyRec2.receivedPrompts[0].text).toContain('<handoff_context>')
    expect(agyRec2.receivedPrompts[0].text).toContain('根据 Codex 审查结论落地最终修复。')

    // 5. Verify 3-level lineage and strict isolation of messages, baselines & usage_records
    const midLineage = core2.getSessionLineage(codexSession.id)
    expect(midLineage.parent?.id).toBe(agySession.id)
    expect(midLineage.children.map((c) => c.id)).toEqual([agyChild.id])

    // Original AGY session history, baselines & usage remain completely independent
    const agyOrigMsgs = core2.getSessionMessages(agySession.id)
    expect(agyOrigMsgs.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(core2.baselines.listBaselines(agySession.id).map((b) => b.relPath)).toEqual(['app.ts'])

    const agyOrigUsage = core2.getSessionUsageSummary(agySession.id)
    const codexUsage = core2.getSessionUsageSummary(codexSession.id)
    const agyChildUsage = core2.getSessionUsageSummary(agyChild.id)

    expect(agyOrigUsage.turnCount).toBe(1)
    expect(agyOrigUsage.inputTokens).toBe(1000)
    expect(agyOrigUsage.outputTokens).toBe(250)

    expect(codexUsage.turnCount).toBe(2)
    expect(codexUsage.inputTokens).toBe(1800)
    expect(codexUsage.outputTokens).toBe(440)

    expect(agyChildUsage.turnCount).toBe(1)
    expect(agyChildUsage.inputTokens).toBe(600)
    expect(agyChildUsage.outputTokens).toBe(150)

    // Verify usage_records engine attribution matches each session's locked engine
    expect(core2.listUsageRecords(agySession.id).every((r) => r.engine === 'agy')).toBe(true)
    expect(core2.listUsageRecords(codexSession.id).every((r) => r.engine === 'codex')).toBe(true)
    expect(core2.listUsageRecords(agyChild.id).every((r) => r.engine === 'agy')).toBe(true)

    // Zero business repo pollution throughout the entire round-trip
    expect(fs.readdirSync(repoDir).sort()).toEqual(['.git', 'app.ts'])
  })

  it('registers all 3 frozen P2.2 IPC methods in Main allowlist and ElectronIpcTransport', () => {
    const requiredMethods = [
      'prepareEngineSwitchHandoff',
      'switchSessionEngine',
      'getSessionLineage'
    ]

    const registerIpcSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    const transportSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/transport/ElectronIpcTransport.ts'),
      'utf8'
    )

    for (const method of requiredMethods) {
      expect(registerIpcSrc, `Missing IPC allowlist method: ${method}`).toContain(`'${method}'`)
      expect(transportSrc, `Missing ElectronIpcTransport method: ${method}`).toContain(
        `${method} =`
      )
    }
  })
})

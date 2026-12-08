import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import { TurnBaselineTracker } from '@core/diff/TurnBaselineTracker'
import {
  classifyAgyToolCall,
  classifyCodexItem,
  isProvablyReadOnlyCommand
} from '@core/diff/toolMutationClassifier'
import type { UnifiedEvent } from '@shared/events'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { VcsService } from '@core/vcs/VcsService'
import { summarizePendingSessionDiffs } from '@renderer/utils/chatPaneHelpers'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(): string {
  const repoDir = makeTempDir('patchbay-diff-git-')
  execFileSync('git', ['init'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir })
  return repoDir
}

function createFakeAdapter(
  onPrompt: (sessionId: string, callbacks: AgentAdapterCallbacks) => void | Promise<void>
): IAgentAdapter {
  return {
    engine: 'agy',
    async ensureSession() {
      return 'ext-session'
    },
    async sendPrompt(params, callbacks) {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-1' })
      await onPrompt(params.sessionId, callbacks)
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
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P1.4 Full-File Inline Diff, Baseline Isolation, CRLF & Undo Stack', () => {
  it('supports per-hunk accept/revert, CRLF preservation, Chinese path, soft-delete trash & Undo', async () => {
    const dataRoot = makeTempDir('patchbay-diff-data-')
    const repoDir = makeTempDir('patchbay-diff-repo-')
    const paths = createPatchbayPaths(dataRoot)
    const settings = new SettingsStore(paths)
    settings.init()
    const database = new PatchbayDatabase(paths)
    const repo = new PatchbayRepository(database.db)
    const vcs = new VcsService(paths, settings)
    const baselines = new BaselineManager(paths, repo)
    const diff = new DiffService(baselines, vcs)

    const proj = repo.createProject({ name: '中文仓', rootPath: repoDir, vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, engine: 'agy', title: 'Diff测试' })

    const relPath = '目录/测试 文件.txt'
    const absPath = path.join(repoDir, '目录', '测试 文件.txt')
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    const originalContent = 'line1\r\nline2\r\nline3\r\nline4\r\nline5\r\n'
    fs.writeFileSync(absPath, originalContent, 'utf8')

    // Capture baseline in %APPDATA%\patchbay\sessions\<id>\baselines\
    diff.captureBaseline(sess.id, repoDir, relPath)

    // Simulate agent making 2 separate hunks while keeping CRLF
    const editedContent = 'line1-changed\r\nline2\r\nline3\r\nline4\r\nline5-changed\r\n'
    fs.writeFileSync(absPath, editedContent, 'utf8')

    const initialView = await diff.getFileDiff(repoDir, relPath, {
      sessionId: sess.id,
      source: 'session'
    })
    expect(initialView.lineEnding).toBe('CRLF')
    expect(initialView.hunks).toHaveLength(2)

    // Accept hunk 0 (line1 -> line1-changed)
    const afterAccept = await diff.acceptHunk(sess.id, repoDir, relPath, 0)
    expect(afterAccept.view.hunks).toHaveLength(1)
    expect(afterAccept.view.canUndo).toBe(true)

    // Revert remaining hunk 0 (line5-changed -> line5)
    const afterRevert = await diff.revertHunk(sess.id, repoDir, relPath, 0)
    expect(afterRevert.view.hunks).toHaveLength(0)
    const diskNow = fs.readFileSync(absPath, 'utf8')
    expect(diskNow).toBe('line1-changed\r\nline2\r\nline3\r\nline4\r\nline5\r\n')
    expect(diskNow.includes('\r\n')).toBe(true)

    // Undo revert -> restores line5-changed on disk
    const afterUndo = await diff.undoAction(sess.id, repoDir, relPath)
    expect(afterUndo.view.hunks).toHaveLength(1)
    expect(fs.readFileSync(absPath, 'utf8')).toBe(editedContent)

    // Test newly added file -> Revert All moves to trash/, Undo restores it
    const newRel = '目录/新增文件.ts'
    const newAbs = path.join(repoDir, '目录', '新增文件.ts')
    diff.captureBaseline(sess.id, repoDir, newRel)
    fs.writeFileSync(newAbs, 'export const v = 1\n', 'utf8')

    const revertedNew = await diff.revertAll(sess.id, repoDir, newRel)
    expect(fs.existsSync(newAbs)).toBe(false)
    expect(revertedNew.trashPath).toBeTruthy()
    expect(fs.existsSync(revertedNew.trashPath!)).toBe(true)

    await diff.undoAction(sess.id, repoDir, newRel)
    expect(fs.existsSync(newAbs)).toBe(true)
    expect(fs.readFileSync(newAbs, 'utf8')).toBe('export const v = 1\n')

    // External disk conflict detection
    fs.writeFileSync(absPath, 'external-edit\r\n', 'utf8')
    const conflictView = await diff.getFileDiff(repoDir, relPath, {
      sessionId: sess.id,
      source: 'session'
    })
    expect(conflictView.externalConflict).toBe(true)

    // Invariant #1: User repo contains ONLY the expected source folder, ZERO Patchbay cache files
    expect(fs.readdirSync(repoDir)).toEqual(['目录'])

    database.close()
  })

  it('does not trigger session review diffs for pre-existing Git dirty files when a turn makes no edits', async () => {
    const repoDir = initGitRepo()
    fs.writeFileSync(path.join(repoDir, 'tracked.ts'), 'export const v = 1\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'large.txt'), 'a'.repeat(240 * 1024), 'utf8')
    fs.writeFileSync(path.join(repoDir, 'removed.ts'), 'gone\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    // Pre-existing dirty working tree BEFORE the session even starts
    fs.writeFileSync(path.join(repoDir, 'tracked.ts'), 'export const v = 2 // dirty before turn\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'large.txt'), 'b'.repeat(240 * 1024), 'utf8')
    fs.unlinkSync(path.join(repoDir, 'removed.ts'))
    fs.writeFileSync(path.join(repoDir, 'untracked.ts'), 'export const draft = true\n', 'utf8')

    const core = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-dirty-noop-data-'),
      adapters: { agy: createFakeAdapter(() => {}) }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: repoDir, name: 'DirtyRepo' })
    expect(proj.vcsType).toBe('git')
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'read-only' })

    await core.sendPrompt({ sessionId: sess.id, text: '只回答问题，不改任何文件' })

    const diffs = await core.listSessionDiffs(sess.id)
    expect(diffs).toEqual([])
    expect(core.baselines.listBaselines(sess.id)).toEqual([])
    expect(summarizePendingSessionDiffs(diffs).fileCount).toBe(0)
  })

  it('attributes only actually modified dirty files using pre-turn dirty content as baseline and ignores mtime-only touches', async () => {
    const repoDir = initGitRepo()
    fs.writeFileSync(path.join(repoDir, 'dirtyA.ts'), 'head-a\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'dirtyB.ts'), 'head-b\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'dirtyDel.ts'), 'head-del\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'preDeleted.ts'), 'head-pre-del\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    // Make all four files dirty prior to the turn
    fs.writeFileSync(path.join(repoDir, 'dirtyA.ts'), 'pre-turn-dirty-a\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'dirtyB.ts'), 'pre-turn-dirty-b\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'dirtyDel.ts'), 'pre-turn-dirty-del\n', 'utf8')
    fs.unlinkSync(path.join(repoDir, 'preDeleted.ts'))

    const core = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-dirty-partial-data-'),
      adapters: {
        agy: createFakeAdapter(() => {
          // Modify dirtyA, only touch mtime on dirtyB, delete dirtyDel, recreate preDeleted
          fs.writeFileSync(path.join(repoDir, 'dirtyA.ts'), 'agent-edited-a\n', 'utf8')
          const future = new Date(Date.now() + 60_000)
          fs.utimesSync(path.join(repoDir, 'dirtyB.ts'), future, future)
          fs.unlinkSync(path.join(repoDir, 'dirtyDel.ts'))
          fs.writeFileSync(path.join(repoDir, 'preDeleted.ts'), 'recreated-by-agent\n', 'utf8')
        })
      }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: repoDir, name: 'PartialDirty' })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'auto' })

    await core.sendPrompt({ sessionId: sess.id, text: 'edit subset' })

    const diffs = await core.listSessionDiffs(sess.id)
    expect(diffs.map((d) => d.relPath).sort()).toEqual(['dirtyA.ts', 'dirtyDel.ts', 'preDeleted.ts'])
    expect(diffs.find((d) => d.relPath === 'dirtyB.ts')).toBeUndefined()

    // dirtyA baseline must be pre-turn dirty content (not Git HEAD), and Revert restores pre-turn dirty content
    const viewA = await core.getFileDiff(proj.id, 'dirtyA.ts', {
      sessionId: sess.id,
      source: 'session'
    })
    expect(viewA.baselineContent).toBe('pre-turn-dirty-a\n')
    expect(viewA.diskContent).toBe('agent-edited-a\n')
    expect(viewA.canMutate).toBe(true)

    await core.revertAllDiff(sess.id, 'dirtyA.ts', { expectedProjectId: proj.id })
    expect(fs.readFileSync(path.join(repoDir, 'dirtyA.ts'), 'utf8')).toBe('pre-turn-dirty-a\n')

    // dirtyDel baseline restores pre-turn dirty content on Revert
    const viewDel = await core.getFileDiff(proj.id, 'dirtyDel.ts', {
      sessionId: sess.id,
      source: 'session'
    })
    expect(viewDel.baselineContent).toBe('pre-turn-dirty-del\n')
    expect(viewDel.diskExists).toBe(false)
    await core.revertAllDiff(sess.id, 'dirtyDel.ts', { expectedProjectId: proj.id })
    expect(fs.readFileSync(path.join(repoDir, 'dirtyDel.ts'), 'utf8')).toBe('pre-turn-dirty-del\n')

    // preDeleted was absent before turn -> confirmed-new
    const viewRecreated = await core.getFileDiff(proj.id, 'preDeleted.ts', {
      sessionId: sess.id,
      source: 'session'
    })
    expect(viewRecreated.baselineState).toBe('confirmed-new')
    expect(viewRecreated.canMutate).toBe(true)
  })

  it('filters out legacy unchanged baselines (including >200KB files) and resurfaces them once truly edited', async () => {
    const repoDir = makeTempDir('patchbay-legacy-unchanged-repo-')
    const core = new PatchbayCore({ dataRoot: makeTempDir('patchbay-legacy-unchanged-data-') })
    cores.push(core)

    const proj = core.createProject({ rootPath: repoDir, name: 'LegacySession' })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy' })

    const smallFile = path.join(repoDir, 'small.ts')
    const bigFile = path.join(repoDir, 'big.bin')
    fs.writeFileSync(smallFile, 'const ok = true\n', 'utf8')
    const bigBytes = Buffer.alloc(240 * 1024, 0x41)
    fs.writeFileSync(bigFile, bigBytes)

    // Simulate legacy sessions where baselines were captured without any subsequent edits
    core.captureBaseline(sess.id, 'small.ts')
    core.captureBaseline(sess.id, 'big.bin')
    core.captureBaseline(sess.id, 'never-created.ts')

    const emptyDiffs = await core.listSessionDiffs(sess.id)
    expect(emptyDiffs).toEqual([])
    expect(summarizePendingSessionDiffs(emptyDiffs).fileCount).toBe(0)

    // Once a file is genuinely modified, it immediately appears
    fs.writeFileSync(smallFile, 'const ok = false\n', 'utf8')
    const mutatedDiffs = await core.listSessionDiffs(sess.id)
    expect(mutatedDiffs.map((d) => d.relPath)).toEqual(['small.ts'])
    expect(mutatedDiffs[0].addedLineCount).toBe(1)
    expect(mutatedDiffs[0].removedLineCount).toBe(1)

    // Reverting the file manually back to exact baseline bytes hides it from pending review again
    fs.writeFileSync(smallFile, 'const ok = true\n', 'utf8')
    expect(await core.listSessionDiffs(sess.id)).toEqual([])

    // Editing a single byte in the >200KB file (same file size) is accurately detected
    const mutatedBig = Buffer.from(bigBytes)
    mutatedBig[mutatedBig.length - 1] = 0x42
    fs.writeFileSync(bigFile, mutatedBig)
    const bigDiffs = await core.listSessionDiffs(sess.id)
    expect(bigDiffs).toHaveLength(1)
    expect(bigDiffs[0]).toMatchObject({ relPath: 'big.bin', statsSkipped: true })
  })

  it('classifies read-only commands, AGY tool calls, and Codex items accurately', () => {
    // Read-only shell commands (including compound PowerShell/Git inspections)
    expect(
      isProvablyReadOnlyCommand('git status --short; Write-Output "---LOG---"; git log -n 5 --stat')
    ).toBe(true)
    expect(isProvablyReadOnlyCommand('git diff --stat src/renderer/')).toBe(true)
    expect(isProvablyReadOnlyCommand('rg -n "foo" src/ | Select-Object -First 20')).toBe(true)
    expect(isProvablyReadOnlyCommand('git -c core.quotepath=false status --porcelain 2>&1')).toBe(true)

    // Potentially mutating shell commands
    expect(isProvablyReadOnlyCommand('git status --short > status.txt')).toBe(false)
    expect(isProvablyReadOnlyCommand('git diff --output=out.patch')).toBe(false)
    expect(isProvablyReadOnlyCommand('npm run build')).toBe(false)
    expect(isProvablyReadOnlyCommand('node -e "require(\'fs\').writeFileSync(\'a\', \'b\')"')).toBe(false)
    expect(isProvablyReadOnlyCommand('Get-Content a.txt | Where-Object { Remove-Item $_ }')).toBe(false)
    expect(isProvablyReadOnlyCommand('echo $(touch pwn)')).toBe(false)

    // AGY tool calls
    expect(
      classifyAgyToolCall({
        title: 'File /E:/apps/patchbay/src/renderer/styles.css',
        rawInput: { Path: 'E:\\apps\\patchbay\\src\\renderer\\styles.css', StartLine: 1, EndLine: 80 }
      })
    ).toEqual({ kind: 'none' })
    expect(
      classifyAgyToolCall({
        title: 'File /E:/apps/patchbay/src/renderer/styles.css',
        rawInput: { Path: 'E:\\apps\\patchbay\\src\\renderer\\styles.css', Target: 'a', Replacement: 'b' }
      })
    ).toEqual({ kind: 'paths', paths: ['E:/apps/patchbay/src/renderer/styles.css'] })
    expect(
      classifyAgyToolCall(
        { title: 'File /E:/apps/patchbay/src/renderer/styles.css', status: 'completed' },
        { hasExisting: true }
      )
    ).toBeNull()
    expect(
      classifyAgyToolCall({ name: 'invoke_subagent', rawInput: { TypeName: 'research' } })
    ).toEqual({ kind: 'none' })
    expect(
      classifyAgyToolCall({ name: 'invoke_subagent', rawInput: { TypeName: 'self' } })
    ).toEqual({ kind: 'broad' })

    // Codex items
    expect(classifyCodexItem({ type: 'webSearch', query: 'electron' })).toEqual({ kind: 'none' })
    expect(
      classifyCodexItem({
        type: 'fileChange',
        changes: [
          { path: 'src/a.ts', kind: { type: 'update', move_path: 'src/b.ts' }, diff: '' }
        ]
      })
    ).toEqual({ kind: 'paths', paths: ['src/a.ts', 'src/b.ts'] })
    expect(
      classifyCodexItem({
        type: 'commandExecution',
        command: 'some-read-helper',
        commandActions: [{ type: 'read', command: 'some-read-helper', name: 'cat', path: 'a.ts' }]
      })
    ).toEqual({ kind: 'none' })
    expect(
      classifyCodexItem({ type: 'mcpToolCall', tool: 'query', readOnlyHint: true })
    ).toEqual({ kind: 'none' })
    expect(
      classifyCodexItem({ type: 'mcpToolCall', tool: 'mutate', readOnlyHint: false })
    ).toEqual({ kind: 'broad' })
  })

  it('does not attribute external workspace edits to a read-only turn, pure Q&A turn, or unrelated targeted edit turn', async () => {
    const repoDir = initGitRepo()
    const stylesPath = path.join(repoDir, 'styles.css')
    const chatPanePath = path.join(repoDir, 'ChatPane.tsx')
    const ownedPath = path.join(repoDir, 'owned.ts')
    const scriptOutPath = path.join(repoDir, 'generated.ts')

    fs.writeFileSync(stylesPath, 'a'.repeat(230 * 1024), 'utf8')
    fs.writeFileSync(chatPanePath, 'b'.repeat(220 * 1024), 'utf8')
    fs.writeFileSync(ownedPath, 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    // Scenario 1: Read-only inspection turn while external process modifies >200KB files
    const coreReadOnly = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-ro-ext-data-'),
      adapters: {
        agy: createFakeAdapter((sid, cb) => {
          cb.onEvent(sid, {
            type: 'tool.call',
            callId: 'c-1',
            name: 'git status --short; Write-Output "---LOG---"; git log -n 5 --stat',
            argsPreview: '{"CommandLine":"git status --short; Write-Output \\"---LOG---\\"; git log -n 5 --stat"}',
            status: 'done',
            mutation: { kind: 'none' }
          })
          cb.onEvent(sid, {
            type: 'tool.call',
            callId: 'c-2',
            name: 'git diff --stat src/renderer/',
            argsPreview: '{"CommandLine":"git diff --stat src/renderer/"}',
            status: 'done',
            mutation: { kind: 'none' }
          })
          // External agent/editor mutates two >200KB files during this read-only turn
          fs.writeFileSync(stylesPath, 'a'.repeat(230 * 1024) + '\n/* external edit */\n', 'utf8')
          fs.writeFileSync(chatPanePath, 'b'.repeat(220 * 1024) + '\n// external edit\n', 'utf8')
        })
      }
    })
    cores.push(coreReadOnly)
    const proj1 = coreReadOnly.createProject({ rootPath: repoDir, name: 'ExternalEditRepo' })
    const sess1 = coreReadOnly.createSession({ projectId: proj1.id, engine: 'agy', mode: 'turbo' })

    const emittedEvents: UnifiedEvent[] = []
    coreReadOnly.subscribeSessionEvents((env) => {
      if (env.sessionId === sess1.id) emittedEvents.push(env.event)
    })

    await coreReadOnly.sendPrompt({ sessionId: sess1.id, text: '现在这里的颜色会不会太多了' })

    expect(await coreReadOnly.listSessionDiffs(sess1.id)).toEqual([])
    expect(coreReadOnly.baselines.listBaselines(sess1.id)).toEqual([])
    // Internal mutation metadata is stripped before emitting to UI/transport
    const toolEvent = emittedEvents.find((e) => e.type === 'tool.call')
    expect(toolEvent && 'mutation' in toolEvent).toBe(false)

    // Scenario 2: Pure Q&A turn (0 tool calls) with requireToolEvidence=true ignores external edits
    const dataRoot2 = makeTempDir('patchbay-qa-tracker-data-')
    const paths2 = createPatchbayPaths(dataRoot2)
    const settings2 = new SettingsStore(paths2)
    settings2.init()
    const db2 = new PatchbayDatabase(paths2, true)
    const repo2 = new PatchbayRepository(db2.db)
    const vcs2 = new VcsService(paths2, settings2)
    const baselines2 = new BaselineManager(paths2, repo2)
    const tracker2 = new TurnBaselineTracker(vcs2, baselines2, paths2.dataRoot)
    const proj2 = repo2.createProject({ name: 'QaRepo', rootPath: repoDir, vcsType: 'git' })
    const sess2 = repo2.createSession({ projectId: proj2.id, engine: 'agy', mode: 'turbo' })

    await tracker2.begin(sess2.id, proj2, () => false, { requireToolEvidence: true })
    fs.writeFileSync(stylesPath, 'a'.repeat(230 * 1024) + '\n/* external edit 2 */\n', 'utf8')
    await tracker2.discover(sess2.id)
    tracker2.end(sess2.id)
    expect(baselines2.listBaselines(sess2.id)).toEqual([])
    db2.close()

    // Scenario 3: Targeted edit_file turn attributes ONLY owned.ts and ignores concurrent external edit to styles.css
    const coreTargeted = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-targeted-data-'),
      adapters: {
        agy: createFakeAdapter((sid, cb) => {
          cb.onEvent(sid, {
            type: 'tool.call',
            callId: 'c-edit',
            name: `File /${ownedPath.replace(/\\/g, '/')}`,
            argsPreview: JSON.stringify({ Path: ownedPath }),
            status: 'done',
            mutation: { kind: 'paths', paths: [ownedPath] }
          })
          fs.writeFileSync(ownedPath, 'export const v = 2\n', 'utf8')
          fs.writeFileSync(stylesPath, 'a'.repeat(230 * 1024) + '\n/* external edit 3 */\n', 'utf8')
        })
      }
    })
    cores.push(coreTargeted)
    const proj3 = coreTargeted.createProject({ rootPath: repoDir, name: 'TargetedRepo' })
    const sess3 = coreTargeted.createSession({ projectId: proj3.id, engine: 'agy', mode: 'turbo' })
    await coreTargeted.sendPrompt({ sessionId: sess3.id, text: '只改 owned.ts' })

    const targetedDiffs = await coreTargeted.listSessionDiffs(sess3.id)
    expect(targetedDiffs.map((d) => d.relPath)).toEqual(['owned.ts'])

    // Scenario 4: Broad mutating shell command captures workspace file generated by script
    const coreBroad = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-broad-data-'),
      adapters: {
        agy: createFakeAdapter((sid, cb) => {
          cb.onEvent(sid, {
            type: 'tool.call',
            callId: 'c-cmd',
            name: 'node generate.js',
            argsPreview: '{"CommandLine":"node generate.js"}',
            status: 'done',
            mutation: { kind: 'broad' }
          })
          fs.writeFileSync(scriptOutPath, 'export const generated = true\n', 'utf8')
        })
      }
    })
    cores.push(coreBroad)
    const proj4 = coreBroad.createProject({ rootPath: repoDir, name: 'BroadRepo' })
    const sess4 = coreBroad.createSession({ projectId: proj4.id, engine: 'agy', mode: 'turbo' })
    await coreBroad.sendPrompt({ sessionId: sess4.id, text: '运行脚本生成文件' })

    const broadDiffs = await coreBroad.listSessionDiffs(sess4.id)
    expect(broadDiffs.map((d) => d.relPath)).toEqual(['generated.ts'])
  })

  it('preserves read-only mutation scope across AgyAcpAdapter tool_call -> tool_call_update and CodexAppServerAdapter item lifecycle', () => {
    const agy = new AgyAcpAdapter()
    const agyEvents: UnifiedEvent[] = []
    const agyRuntime = {
      sessionId: 's-agy',
      callbacks: { onEvent: (_sid: string, ev: UnifiedEvent) => agyEvents.push(ev) }
    }
    const handleAgyUpdate = (
      agy as unknown as { handleSessionUpdate: (rt: unknown, params: unknown) => void }
    ).handleSessionUpdate.bind(agy)

    handleAgyUpdate(agyRuntime, {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-ro',
        kind: 'read',
        title: 'File /E:/apps/patchbay/src/renderer/styles.css',
        status: 'in_progress',
        rawInput: { Path: 'E:\\apps\\patchbay\\src\\renderer\\styles.css', StartLine: 1, EndLine: 50 }
      }
    })
    // Completion update omits kind & rawInput, only sends title + status + rawOutput
    handleAgyUpdate(agyRuntime, {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-ro',
        title: 'File /E:/apps/patchbay/src/renderer/styles.css',
        status: 'completed',
        rawOutput: 'body {}'
      }
    })

    expect(agyEvents).toHaveLength(2)
    expect(agyEvents[0]).toMatchObject({ type: 'tool.call', mutation: { kind: 'none' } })
    expect(agyEvents[1]).toMatchObject({ type: 'tool.call', mutation: { kind: 'none' } })

    const codex = new CodexAppServerAdapter()
    const codexEvents: UnifiedEvent[] = []
    const codexRuntime = {
      sessionId: 's-codex',
      activeTurnId: 'turn-1',
      turnUsageByTurnId: new Map(),
      callbacks: { onEvent: (_sid: string, ev: UnifiedEvent) => codexEvents.push(ev) }
    }
    const handleCodexNotif = (
      codex as unknown as {
        handleNotification: (rt: unknown, method: string, params: unknown) => void
      }
    ).handleNotification.bind(codex)

    handleCodexNotif(codexRuntime, 'item/completed', {
      item: {
        type: 'fileChange',
        id: 'fc-1',
        status: 'completed',
        changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '@@' }]
      }
    })
    expect(codexEvents).toHaveLength(1)
    expect(codexEvents[0]).toMatchObject({
      type: 'tool.call',
      mutation: { kind: 'paths', paths: ['src/a.ts'] }
    })
  })

  it('keeps per-session Review diffs working across concurrent sessions on the same project with per-file ownership and contested read-only guard', async () => {
    const repoDir = initGitRepo()
    const fileA = path.join(repoDir, 'layoutStore.ts')
    const fileB = path.join(repoDir, 'safeMarkdown.ts')
    const sharedFile = path.join(repoDir, 'styles.css')
    fs.writeFileSync(fileA, 'export const a = 1\n', 'utf8')
    fs.writeFileSync(fileB, 'export const b = 1\n', 'utf8')
    fs.writeFileSync(sharedFile, 'body { color: #111; }\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const releaseBySession = new Map<string, () => void>()
    const startedSessions = new Set<string>()
    const adapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession() {
        return 'ext'
      },
      async sendPrompt(params, callbacks) {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${params.sessionId}` })
        startedSessions.add(params.sessionId)
        await new Promise<void>((resolve) => {
          releaseBySession.set(params.sessionId, resolve)
        })
        if (params.text === 'edit-A') {
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'a-1',
            name: `File /${fileA.replace(/\\/g, '/')}`,
            argsPreview: JSON.stringify({ Path: fileA }),
            status: 'done',
            mutation: { kind: 'paths', paths: [fileA] }
          })
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'a-shared',
            name: `File /${sharedFile.replace(/\\/g, '/')}`,
            argsPreview: JSON.stringify({ Path: sharedFile }),
            status: 'done',
            mutation: { kind: 'paths', paths: [sharedFile] }
          })
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'a-build',
            name: 'npm run build',
            argsPreview: '{"CommandLine":"npm run build"}',
            status: 'done',
            mutation: { kind: 'broad' }
          })
          fs.writeFileSync(fileA, 'export const a = 2\n', 'utf8')
          fs.writeFileSync(sharedFile, 'body { color: #222; }\n', 'utf8')
        } else if (params.text === 'edit-B') {
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'b-1',
            name: `File /${fileB.replace(/\\/g, '/')}`,
            argsPreview: JSON.stringify({ Path: fileB }),
            status: 'done',
            mutation: { kind: 'paths', paths: [fileB] }
          })
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'b-shared',
            name: `File /${sharedFile.replace(/\\/g, '/')}`,
            argsPreview: JSON.stringify({ Path: sharedFile }),
            status: 'done',
            mutation: { kind: 'paths', paths: [sharedFile] }
          })
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'b-build',
            name: 'npm run build',
            argsPreview: '{"CommandLine":"npm run build"}',
            status: 'done',
            mutation: { kind: 'broad' }
          })
          fs.writeFileSync(fileB, 'export const b = 2\n', 'utf8')
          fs.writeFileSync(sharedFile, 'body { color: #333; }\n', 'utf8')
        } else if (params.text === 'read-only-C') {
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'c-ro',
            name: 'git status --short',
            argsPreview: '{"CommandLine":"git status --short"}',
            status: 'done',
            mutation: { kind: 'none' }
          })
        }
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: `t-${params.sessionId}`,
          stopReason: 'end_turn'
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: makeTempDir('patchbay-concurrent-review-data-'),
      adapters: { agy: adapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: repoDir, name: 'ConcurrentRepo' })
    const sessA = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'turbo' })
    const sessB = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'turbo' })
    const sessC = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'turbo' })

    const pA = core.sendPrompt({ sessionId: sessA.id, text: 'edit-A' })
    const pB = core.sendPrompt({ sessionId: sessB.id, text: 'edit-B' })
    const pC = core.sendPrompt({ sessionId: sessC.id, text: 'read-only-C' })

    while (startedSessions.size < 3) {
      await new Promise((r) => setTimeout(r, 10))
    }

    releaseBySession.get(sessA.id)?.()
    releaseBySession.get(sessB.id)?.()
    releaseBySession.get(sessC.id)?.()
    await Promise.all([pA, pB, pC])

    const diffsA = await core.listSessionDiffs(sessA.id)
    const diffsB = await core.listSessionDiffs(sessB.id)
    const diffsC = await core.listSessionDiffs(sessC.id)

    // Read-only sibling gets zero Review items
    expect(diffsC).toEqual([])

    // Each editing session sees its own disjoint file + the shared file, NEVER stealing the sibling's disjoint file
    expect(diffsA.map((d) => d.relPath).sort()).toEqual(['layoutStore.ts', 'styles.css'])
    expect(diffsB.map((d) => d.relPath).sort()).toEqual(['safeMarkdown.ts', 'styles.css'])

    // Disjoint files keep full writable session baselines (canMutate: true)
    const viewA = await core.getFileDiff(proj.id, 'layoutStore.ts', {
      sessionId: sessA.id,
      source: 'session'
    })
    expect(viewA.canMutate).toBe(true)
    expect(viewA.baselineContent).toBe('export const a = 1\n')

    const viewB = await core.getFileDiff(proj.id, 'safeMarkdown.ts', {
      sessionId: sessB.id,
      source: 'session'
    })
    expect(viewB.canMutate).toBe(true)
    expect(viewB.baselineContent).toBe('export const b = 1\n')

    // Concurrently-edited shared file is surfaced in Review as read-only (canMutate: false) to prevent clobbering sibling edits
    const sharedViewA = await core.getFileDiff(proj.id, 'styles.css', {
      sessionId: sessA.id,
      source: 'session'
    })
    expect(sharedViewA.canMutate).toBe(false)
    expect(sharedViewA.baselineState).toBe('unavailable')
  })
})

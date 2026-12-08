import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { IAgentAdapter } from '@core/adapters/types'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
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
  onPrompt: (sessionId: string) => void | Promise<void>
): IAgentAdapter {
  return {
    engine: 'agy',
    async ensureSession() {
      return 'ext-session'
    },
    async sendPrompt(params, callbacks) {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-1' })
      await onPrompt(params.sessionId)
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
})

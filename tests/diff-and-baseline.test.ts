import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import { createPatchbayPaths } from '@core/paths'
import { VcsService } from '@core/vcs/VcsService'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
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
})

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY, SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import { TurnBaselineTracker } from '@core/diff/TurnBaselineTracker'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { GitProvider } from '@core/vcs/GitProvider'
import { SvnProvider, type SvnRunner } from '@core/vcs/SvnProvider'
import { VcsService } from '@core/vcs/VcsService'
import type { Project } from '@shared/types'
import { buildDiffRevertAllConfirmOptions } from '../src/renderer/utils/workbenchHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix = 'patchbay-svn-vcs-diff-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(): string {
  const repoDir = makeTempDir('patchbay-git-vcs-diff-')
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir })
  return repoDir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('SVN unversioned directory baseline tracking', () => {
  it('captures writable session baselines for edited, created, and deleted files inside SVN unversioned directories', async () => {
    const dataRoot = makeTempDir('patchbay-data-')
    const repoRoot = makeTempDir('patchbay-svn-repo-')
    fs.mkdirSync(path.join(repoRoot, '.svn'), { recursive: true })

    // Existing unversioned directory before turn begins (svn status --xml only reports the directory itself)
    const unversionedDir = path.join(repoRoot, 'Docs~', 'DebugSnapshot')
    fs.mkdirSync(unversionedDir, { recursive: true })
    const existingFile = path.join(unversionedDir, 'existing.md')
    const obsoleteFile = path.join(unversionedDir, 'obsolete.md')
    fs.writeFileSync(existingFile, 'line1\nline2\n', 'utf8')
    fs.writeFileSync(obsoleteFile, 'old doc\n', 'utf8')

    let statusXml = `<?xml version="1.0" encoding="UTF-8"?>
<status><target path=".">
  <entry path="Docs~\\DebugSnapshot"><wc-status item="unversioned" props="none"/></entry>
</target></status>`

    const runner: SvnRunner = async (_exe, _cwd, args) => {
      if (args[0] === 'status') {
        return { stdout: Buffer.from(statusXml, 'utf8'), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'cat') {
        return { stdout: Buffer.alloc(0), stderr: 'svn: E155010: node not found', exitCode: 1 }
      }
      return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
    }

    const paths = createPatchbayPaths(dataRoot)
    const db = new PatchbayDatabase(paths)
    try {
      const repo = new PatchbayRepository(db.db)
      const settings = new SettingsStore(paths)
      const vcs = new VcsService(paths, settings, new GitProvider(), new SvnProvider(() => 'svn', runner))
      const baselines = new BaselineManager(paths, repo)
      const diff = new DiffService(baselines, vcs)
      const tracker = new TurnBaselineTracker(vcs, baselines, paths.dataRoot)

      const project: Project = repo.createProject({
        name: 'Kami',
        rootPath: repoRoot,
        vcsType: 'svn'
      })
      const session = repo.createSession({
        projectId: project.id,
        title: 'SVN Unversioned Test',
        engine: 'agy',
        mode: 'auto'
      })

      await tracker.begin(session.id, project, () => false, { requireToolEvidence: true })

      // Agent edits existing file, creates a new file inside existing unversioned dir,
      // deletes an old file, and creates a brand-new unversioned directory with a file
      const createdFile = path.join(unversionedDir, 'created.md')
      const newDirFile = path.join(repoRoot, 'NewNotes', 'sub', 'plan.md')
      fs.writeFileSync(existingFile, 'line1\nline2-edited\n', 'utf8')
      fs.writeFileSync(createdFile, '# New File\n', 'utf8')
      fs.unlinkSync(obsoleteFile)
      fs.mkdirSync(path.dirname(newDirFile), { recursive: true })
      fs.writeFileSync(newDirFile, '# Brand New Dir\n', 'utf8')

      statusXml = `<?xml version="1.0" encoding="UTF-8"?>
<status><target path=".">
  <entry path="Docs~\\DebugSnapshot"><wc-status item="unversioned" props="none"/></entry>
  <entry path="NewNotes"><wc-status item="unversioned" props="none"/></entry>
</target></status>`

      tracker.recordToolActivity(session.id, {
        kind: 'paths',
        paths: [existingFile, createdFile, obsoleteFile, newDirFile]
      })

      await tracker.discover(session.id)
      tracker.end(session.id)

      const existingView = await diff.getFileDiff(repoRoot, 'Docs~/DebugSnapshot/existing.md', {
        sessionId: session.id,
        source: 'session',
        vcsKind: 'svn'
      })
      expect(existingView.canMutate).toBe(true)
      expect(existingView.baselineState).toBe('snapshot')
      expect(existingView.baselineContent).toBe('line1\nline2\n')
      expect(existingView.diskContent).toBe('line1\nline2-edited\n')
      expect(existingView.hunks).toHaveLength(1)

      // Accept & revert work end-to-end on the SVN unversioned directory file
      const reverted = await diff.revertHunk(
        session.id,
        repoRoot,
        'Docs~/DebugSnapshot/existing.md',
        0,
        'svn'
      )
      expect(reverted.view.hunks).toHaveLength(0)
      expect(fs.readFileSync(existingFile, 'utf8')).toBe('line1\nline2\n')

      const undone = await diff.undoAction(session.id, repoRoot, 'Docs~/DebugSnapshot/existing.md', 'svn')
      expect(undone.view.hunks).toHaveLength(1)
      expect(fs.readFileSync(existingFile, 'utf8')).toBe('line1\nline2-edited\n')

      const createdView = await diff.getFileDiff(repoRoot, 'Docs~/DebugSnapshot/created.md', {
        sessionId: session.id,
        source: 'session',
        vcsKind: 'svn'
      })
      expect(createdView.canMutate).toBe(true)
      expect(createdView.baselineState).toBe('confirmed-new')

      const obsoleteView = await diff.getFileDiff(repoRoot, 'Docs~/DebugSnapshot/obsolete.md', {
        sessionId: session.id,
        source: 'session',
        vcsKind: 'svn'
      })
      expect(obsoleteView.canMutate).toBe(true)
      expect(obsoleteView.baselineState).toBe('snapshot')
      expect(obsoleteView.baselineContent).toBe('old doc\n')
      expect(obsoleteView.diskExists).toBe(false)

      const newDirView = await diff.getFileDiff(repoRoot, 'NewNotes/sub/plan.md', {
        sessionId: session.id,
        source: 'session',
        vcsKind: 'svn'
      })
      expect(newDirView.canMutate).toBe(true)
      expect(newDirView.baselineState).toBe('confirmed-new')
    } finally {
      db.close()
    }
  })
})

describe('VCS HEAD/BASE hunk revert, revert-all, trash backup, and undo (SVN & Git)', () => {
  it('supports per-hunk revert, revert-all, trash backup, undo, and guards for SVN BASE diffs', async () => {
    const dataRoot = makeTempDir('patchbay-vcs-svn-data-')
    const repoRoot = makeTempDir('patchbay-vcs-svn-repo-')
    fs.mkdirSync(path.join(repoRoot, '.svn'), { recursive: true })

    const baseContent = 'alpha\nkeep1\nkeep2\nkeep3\nomega\n'
    const diskContent = 'ALPHA\nkeep1\nkeep2\nkeep3\nOMEGA\n'
    const trackedFile = path.join(repoRoot, 'script.lua')
    const untrackedFile = path.join(repoRoot, 'untracked.lua')
    const binaryFile = path.join(repoRoot, 'blob.bin')
    fs.writeFileSync(trackedFile, diskContent, 'utf8')
    fs.writeFileSync(untrackedFile, 'local x = 1\n', 'utf8')
    fs.writeFileSync(binaryFile, Buffer.from([0x00, 0x01, 0x02, 0x03]))

    const runner: SvnRunner = async (_exe, _cwd, args) => {
      if (args[0] === 'cat' && args.includes('script.lua')) {
        return { stdout: Buffer.from(baseContent, 'utf8'), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'cat' && args.includes('blob.bin')) {
        return { stdout: Buffer.from([0x00, 0x09, 0x08]), stderr: '', exitCode: 0 }
      }
      return { stdout: Buffer.alloc(0), stderr: 'not under version control', exitCode: 1 }
    }

    const paths = createPatchbayPaths(dataRoot)
    const db = new PatchbayDatabase(paths)
    try {
      const repo = new PatchbayRepository(db.db)
      const settings = new SettingsStore(paths)
      const vcs = new VcsService(paths, settings, new GitProvider(), new SvnProvider(() => 'svn', runner))
      const baselines = new BaselineManager(paths, repo)
      const diff = new DiffService(baselines, vcs)
      // 1. Tracked SVN file in VCS mode: canMutate=false, canRevert=true, 2 hunks
      const initial = await diff.getFileDiff(repoRoot, 'script.lua', {
        source: 'vcs',
        vcsKind: 'svn'
      })
      expect(initial.canMutate).toBe(false)
      expect(initial.canRevert).toBe(true)
      expect(initial.canUndo).toBe(false)
      expect(initial.hunks).toHaveLength(2)

      // 2. Revert only hunk #0 -> hunk #1 remains, trash backup created outside repo
      const res1 = await diff.revertVcsHunk(
        repoRoot,
        'script.lua',
        0,
        'svn',
        initial.diskSha256,
        initial.baselineSha256,
        initial.hunks[0].id
      )
      expect(res1.trashPath).toBeTruthy()
      expect(res1.trashPath!.startsWith(paths.sessionsDir)).toBe(true)
      expect(fs.existsSync(res1.trashPath!)).toBe(true)
      expect(fs.readFileSync(res1.trashPath!, 'utf8')).toBe(diskContent)
      expect(fs.readFileSync(trackedFile, 'utf8')).toBe('alpha\nkeep1\nkeep2\nkeep3\nOMEGA\n')
      expect(res1.view.hunks).toHaveLength(1)
      expect(res1.view.canUndo).toBe(true)
      expect(res1.view.latestUndoId).toBe(res1.undoId)

      // 3. Stale disk SHA guard rejects external edits before revert/undo
      fs.writeFileSync(trackedFile, 'external-edit\n', 'utf8')
      await expect(
        diff.undoVcsAction(repoRoot, 'script.lua', 'svn', res1.view.diskSha256, res1.view.baselineSha256, res1.undoId)
      ).rejects.toThrow('外部程序改写')

      // Restore post-hunk-0 state so undo can proceed cleanly
      fs.writeFileSync(trackedFile, 'alpha\nkeep1\nkeep2\nkeep3\nOMEGA\n', 'utf8')
      const undone1 = await diff.undoVcsAction(
        repoRoot,
        'script.lua',
        'svn',
        res1.view.diskSha256,
        res1.view.baselineSha256,
        res1.undoId
      )
      expect(fs.readFileSync(trackedFile, 'utf8')).toBe(diskContent)
      expect(undone1.view.hunks).toHaveLength(2)
      expect(undone1.view.canUndo).toBe(false)

      // 4. Revert All restores exact BASE bytes and is undoable
      const revertedAll = await diff.revertAllVcs(
        repoRoot,
        'script.lua',
        'svn',
        undone1.view.diskSha256,
        undone1.view.baselineSha256
      )
      expect(fs.readFileSync(trackedFile, 'utf8')).toBe(baseContent)
      expect(revertedAll.view.hunks).toHaveLength(0)
      expect(revertedAll.view.canUndo).toBe(true)

      const undoneAll = await diff.undoVcsAction(
        repoRoot,
        'script.lua',
        'svn',
        revertedAll.view.diskSha256,
        revertedAll.view.baselineSha256,
        revertedAll.undoId
      )
      expect(fs.readFileSync(trackedFile, 'utf8')).toBe(diskContent)
      expect(undoneAll.view.hunks).toHaveLength(2)

      // 5. Untracked file (no BASE) cannot be reverted via VCS Diff (prevents accidental deletion)
      const untrackedView = await diff.getFileDiff(repoRoot, 'untracked.lua', {
        source: 'vcs',
        vcsKind: 'svn'
      })
      expect(untrackedView.baselineState).toBe('unavailable')
      expect(untrackedView.canRevert).toBe(false)
      await expect(diff.revertAllVcs(repoRoot, 'untracked.lua', 'svn')).rejects.toThrow('基线快照')

      // 6. Binary file cannot be reverted via text VCS Diff
      const binaryView = await diff.getFileDiff(repoRoot, 'blob.bin', {
        source: 'vcs',
        vcsKind: 'svn'
      })
      expect(binaryView.isBinary).toBe(true)
      expect(binaryView.canRevert).toBe(false)
      await expect(diff.revertAllVcs(repoRoot, 'blob.bin', 'svn')).rejects.toThrow('二进制')
    } finally {
      db.close()
    }
  })

  it('works end-to-end through PatchbayCore on a real Git repo with zero active sessions', async () => {
    const dataRoot = makeTempDir('patchbay-core-git-data-')
    const repoRoot = initGitRepo()
    const file = path.join(repoRoot, 'app.ts')
    fs.writeFileSync(file, 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n', 'utf8')
    execFileSync('git', ['add', 'app.ts'], { cwd: repoRoot })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot })
    fs.writeFileSync(file, 'const a = 10\nconst b = 2\nconst c = 3\nconst d = 40\n', 'utf8')

    const core = new PatchbayCore({ dataRoot })
    try {
      const project = core.createProject({ name: 'git-proj', rootPath: repoRoot })
      // Zero sessions created (Invariant #2: decoupled right workbench)
      const initial = await core.getFileDiff(project.id, 'app.ts', { source: 'vcs' })
      expect(initial.canMutate).toBe(false)
      expect(initial.canRevert).toBe(true)
      expect(initial.hunks).toHaveLength(2)

      const res = await core.revertVcsDiffHunk(project.id, 'app.ts', 1, {
        expectedDiskSha256: initial.diskSha256,
        expectedBaselineSha256: initial.baselineSha256,
        expectedHunkId: initial.hunks[1].id
      })
      expect(fs.readFileSync(file, 'utf8')).toBe('const a = 10\nconst b = 2\nconst c = 3\nconst d = 4\n')
      expect(res.view.hunks).toHaveLength(1)
      expect(res.view.canUndo).toBe(true)

      const undone = await core.undoVcsDiffAction(project.id, 'app.ts', {
        expectedDiskSha256: res.view.diskSha256,
        expectedBaselineSha256: res.view.baselineSha256,
        expectedUndoId: res.undoId
      })
      expect(fs.readFileSync(file, 'utf8')).toBe('const a = 10\nconst b = 2\nconst c = 3\nconst d = 40\n')
      expect(undone.view.hunks).toHaveLength(2)

      const allReverted = await core.revertAllVcsDiff(project.id, 'app.ts', {
        expectedDiskSha256: undone.view.diskSha256,
        expectedBaselineSha256: undone.view.baselineSha256
      })
      expect(fs.readFileSync(file, 'utf8')).toBe('const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n')
      expect(allReverted.view.hunks).toHaveLength(0)
    } finally {
      await core.dispose()
    }
  })

  it('guards VCS diff revert/undo RPCs under RemotePolicyGuard L2 allowRemoteDiscard and formats VCS confirm copy', () => {
    const paths = createPatchbayPaths(makeTempDir('patchbay-policy-'))
    const guard = new RemotePolicyGuard(paths)

    for (const method of ['revertVcsDiffHunk', 'revertAllVcsDiff', 'undoVcsDiffAction']) {
      const denied = guard.evaluateRpc(method, ['proj-1', 'a.ts'], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
      expect(denied).toMatchObject({ allowed: false, level: 'L2', code: 'REMOTE_POLICY_DENIED' })

      const allowed = guard.evaluateRpc(
        method,
        ['proj-1', 'a.ts'],
        { ...DEFAULT_REMOTE_GATEWAY, allowRemoteDiscard: true },
        'remote-desktop'
      )
      expect(allowed).toMatchObject({ allowed: true, level: 'L2' })
    }

    const copy = buildDiffRevertAllConfirmOptions('src/a.lua', false, 'vcs')
    expect(copy.title).toContain('VCS HEAD/BASE')
    expect(copy.message).toContain('VCS HEAD/BASE')
    expect(copy.message).toContain('trash/')
  })
})

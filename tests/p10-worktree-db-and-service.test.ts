import Database from 'better-sqlite3'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { createPatchbayPaths } from '@core/paths'
import { WorkspaceFileLock } from '@core/utils/WorkspaceFileLock'
import { GIT_COMMON_ARGS, GIT_NON_INTERACTIVE_ENV, type GitRunner } from '@core/vcs/GitProvider'
import {
  GitWorktreeService,
  MAX_WINDOWS_WORKTREE_PATH_LENGTH,
  MAX_WORKTREE_SLUG_LENGTH,
  normalizeWorktreePathKey,
  sanitizeWorktreeSlug,
  WorktreeError
} from '@core/vcs/GitWorktreeService'

const tempDirs: string[] = []
const openDbs: PatchbayDatabase[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackDb(db: PatchbayDatabase): PatchbayDatabase {
  openDbs.push(db)
  return db
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', [...GIT_COMMON_ARGS, ...args], {
    cwd,
    env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function initGitRepo(repoDir: string, withInitialCommit = true): void {
  fs.mkdirSync(repoDir, { recursive: true })
  runGit(repoDir, ['init', '-b', 'main'])
  runGit(repoDir, ['config', 'user.name', 'Patchbay Test'])
  runGit(repoDir, ['config', 'user.email', 'test@patchbay.local'])
  runGit(repoDir, ['config', 'core.autocrlf', 'false'])
  if (withInitialCommit) {
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n', 'utf8')
    runGit(repoDir, ['add', 'README.md'])
    runGit(repoDir, ['commit', '-m', 'chore: initial commit'])
  }
}

async function expectWorktreeError(
  promise: Promise<unknown>,
  expectedCode: WorktreeError['code']
): Promise<WorktreeError> {
  try {
    await promise
  } catch (err) {
    expect(err).toBeInstanceOf(WorktreeError)
    expect((err as WorktreeError).code).toBe(expectedCode)
    return err as WorktreeError
  }
  throw new Error(`Expected WorktreeError(${expectedCode}), but promise resolved`)
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close()
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P10.1 SQLite Migration, Repositories & Settings', () => {
  it('adds nullable worktree columns and partial index idempotently, and restores legacy v0.1.0 backups', () => {
    const dataRoot = makeTempDir('pb-p10-db-')
    const paths = createPatchbayPaths(dataRoot)
    const db1 = trackDb(new PatchbayDatabase(paths))

    const cols = (db1.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string; notnull: number }>)
    const colMap = new Map(cols.map((c) => [c.name, c]))
    expect(colMap.get('worktree_path')?.notnull).toBe(0)
    expect(colMap.get('worktree_branch')?.notnull).toBe(0)
    expect(colMap.get('worktree_base_ref')?.notnull).toBe(0)

    const idx = db1.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_worktree_path'")
      .get() as { sql: string } | undefined
    expect(idx?.sql).toContain('WHERE worktree_path IS NOT NULL')

    // Reopen DB to verify migration idempotency
    db1.close()
    const db2 = trackDb(new PatchbayDatabase(paths))

    // Build a legacy v0.1.0 database snapshot lacking the 3 worktree_* columns
    const legacyPath = path.join(makeTempDir('pb-p10-legacy-'), 'legacy.db')
    const legacy = new Database(legacyPath)
    legacy.exec(`
      CREATE TABLE project_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, sort_order INTEGER NOT NULL, collapsed INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, group_id TEXT NULL, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE, vcs_type TEXT NOT NULL, sort_order INTEGER NOT NULL, default_engine TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE session_groups (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, sort_order INTEGER NOT NULL, collapsed INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, group_id TEXT NULL, title TEXT NOT NULL,
        engine TEXT NOT NULL, external_session_id TEXT NULL, model TEXT NULL, mode TEXT NOT NULL,
        status TEXT NOT NULL, unread INTEGER NOT NULL, pinned INTEGER NOT NULL, never_expire INTEGER NOT NULL,
        sort_order INTEGER NOT NULL, tags_json TEXT NOT NULL, last_active_at INTEGER NOT NULL,
        archived_at INTEGER NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE usage_records (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_id TEXT NOT NULL, engine TEXT NOT NULL,
        model TEXT NULL, turn_id TEXT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        cached_read_tokens INTEGER NOT NULL, cached_write_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL, context_used INTEGER NULL, context_window INTEGER NULL,
        duration_ms INTEGER NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE diff_baselines (session_id TEXT NOT NULL, rel_path TEXT NOT NULL, baseline_blob_path TEXT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, rel_path));
      CREATE TABLE global_plugins (id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL, entry_url_or_path TEXT NOT NULL, sort_order INTEGER NOT NULL, enabled INTEGER NOT NULL, pinned INTEGER NOT NULL);
      INSERT INTO projects VALUES ('p1', NULL, 'LegacyProj', 'D:\\Legacy', 'git', 0, 'agy', 100);
      INSERT INTO sessions VALUES ('s1', 'p1', NULL, 'Old Session', 'agy', NULL, NULL, 'approve-edits', 'idle', 0, 0, 0, 0, '[]', 200, NULL, 100);
      INSERT INTO usage_records VALUES ('u1', 's1', 'p1', 'agy', 'm1', 't1', 10, 5, 0, 0, 0, 15, 15, 1000, 50, 200);
    `)
    legacy.close()

    // Restore legacy snapshot into live DB
    db2.restoreFromFile(legacyPath)
    const repo2 = new PatchbayRepository(db2.db)
    const restored = repo2.getSession('s1')
    expect(restored?.title).toBe('Old Session')
    expect(restored?.worktreePath).toBeNull()
    expect(restored?.worktreeBranch).toBeNull()
    expect(restored?.worktreeBaseRef).toBeNull()
    expect(repo2.listUsageRecords('s1')).toHaveLength(1)
  })

  it('persists, queries, and clears worktree bindings with normalized path matching while preserving usage records', () => {
    const dataRoot = makeTempDir('pb-p10-repo-')
    const projRoot = makeTempDir('pb-p10-proj-')
    const otherProjRoot = makeTempDir('pb-p10-proj2-')
    const wtDir = makeTempDir('pb-p10-wt-')
    const db = trackDb(new PatchbayDatabase(createPatchbayPaths(dataRoot)))
    const repo = new PatchbayRepository(db.db)

    const p1 = repo.createProject({ name: 'P1', rootPath: projRoot, vcsType: 'git' })
    const p2 = repo.createProject({ name: 'P2', rootPath: otherProjRoot, vcsType: 'git' })

    const sMain = repo.createSession({ projectId: p1.id, engine: 'agy', title: 'Main' })
    expect(sMain.worktreePath).toBeNull()
    expect(sMain.worktreeBranch).toBeNull()
    expect(sMain.worktreeBaseRef).toBeNull()

    const s1 = repo.createSession({
      projectId: p1.id,
      engine: 'agy',
      title: 'WT-1',
      worktreePath: `${wtDir}${path.sep}`,
      worktreeBranch: 'wt/feat-a1b2',
      worktreeBaseRef: 'main'
    })
    expect(s1.worktreePath).toBe(path.resolve(wtDir))
    expect(s1.worktreeBranch).toBe('wt/feat-a1b2')
    expect(s1.worktreeBaseRef).toBe('main')

    const s2 = repo.createSession({ projectId: p1.id, engine: 'codex', title: 'WT-2' })
    const s2Updated = repo.updateSession(s2.id, {
      worktreePath: wtDir.replace(/\\/g, '/'),
      worktreeBranch: 'wt/feat-a1b2',
      worktreeBaseRef: 'main'
    })
    expect(s2Updated.worktreePath).toBe(path.resolve(wtDir))

    // Another project referencing the same path must remain isolated
    repo.createSession({
      projectId: p2.id,
      engine: 'agy',
      title: 'Other',
      worktreePath: wtDir,
      worktreeBranch: 'wt/feat-a1b2'
    })

    repo.insertUsageRecord({
      sessionId: s1.id,
      projectId: p1.id,
      engine: 'agy',
      model: 'm1',
      turnId: 't1',
      inputTokens: 100,
      outputTokens: 50,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 150,
      contextUsed: 150,
      contextWindow: 1000,
      durationMs: 10
    })

    const lookupVariant =
      process.platform === 'win32' ? wtDir.toUpperCase().replace(/\\/g, '/') + '/' : `${wtDir}/`
    const bound = repo.listSessionsByWorktreePath(p1.id, lookupVariant)
    expect(bound.map((s) => s.id).sort()).toEqual([s1.id, s2.id].sort())
    expect(repo.listSessionsByWorktreePath(p1.id, '   ')).toEqual([])

    const clearedCount = repo.clearWorktreeBinding(p1.id, lookupVariant)
    expect(clearedCount).toBe(2)
    expect(repo.listSessionsByWorktreePath(p1.id, wtDir)).toEqual([])
    expect(repo.getSession(s1.id)?.worktreePath).toBeNull()
    expect(repo.getSession(s1.id)?.worktreeBranch).toBeNull()
    expect(repo.getSession(s1.id)?.worktreeBaseRef).toBeNull()
    // Session history and permanent usage ledger remain intact
    expect(repo.getSession(s1.id)?.title).toBe('WT-1')
    expect(repo.listUsageRecords(s1.id)).toHaveLength(1)
    // Other project untouched
    expect(repo.listSessionsByWorktreePath(p2.id, wtDir)).toHaveLength(1)
  })

  it('sanitizes worktreeRootDir and maxManagedWorktreesPerProject in SettingsStore', () => {
    const dataRoot = makeTempDir('pb-p10-settings-')
    const store = new SettingsStore(createPatchbayPaths(dataRoot))

    const initial = store.init()
    expect(initial.worktreeRootDir).toBeNull()
    expect(initial.maxManagedWorktreesPerProject).toBe(10)

    const updated = store.update({
      worktreeRootDir: '  D:\\Worktrees  ',
      maxManagedWorktreesPerProject: 25
    })
    expect(updated.worktreeRootDir).toBe('D:\\Worktrees')
    expect(updated.maxManagedWorktreesPerProject).toBe(25)

    const clamped = store.update({
      worktreeRootDir: 'bad\0path',
      maxManagedWorktreesPerProject: 999
    })
    expect(clamped.worktreeRootDir).toBeNull()
    expect(clamped.maxManagedWorktreesPerProject).toBe(100)

    const low = store.update({ maxManagedWorktreesPerProject: 0 })
    expect(low.maxManagedWorktreesPerProject).toBe(1)
  })
})

describe('P10.1 WorkspaceFileLock.evictRootKey', () => {
  it('evicts cached realpath mappings including case variants', () => {
    const dir = makeTempDir('pb-p10-lock-')
    const lock = new WorkspaceFileLock()
    const cache = (lock as unknown as { realRootCache: Map<string, string> }).realRootCache

    lock.fileKey(dir, 'a.ts')
    expect(cache.size).toBe(1)

    const variant = process.platform === 'win32' ? dir.toUpperCase() : dir
    lock.evictRootKey(variant)
    expect(cache.size).toBe(0)
  })
})

describe('P10.1 GitWorktreeService slug & path builder', () => {
  it('sanitizes reserved Windows names, non-ASCII, and length limits', () => {
    expect(sanitizeWorktreeSlug('CON')).toBe('wt-con')
    expect(sanitizeWorktreeSlug('nul')).toBe('wt-nul')
    expect(sanitizeWorktreeSlug('COM1')).toBe('wt-com1')
    expect(sanitizeWorktreeSlug('LPT9')).toBe('wt-lpt9')
    expect(sanitizeWorktreeSlug('  中文 功能 !@#  ')).toBe('wt')
    expect(sanitizeWorktreeSlug('Feat/Fix__Auth--Bug!')).toBe('feat-fix-auth-bug')
    const longSlug = sanitizeWorktreeSlug('a'.repeat(80))
    expect(longSlug.length).toBeLessThanOrEqual(MAX_WORKTREE_SLUG_LENGTH)
  })

  it('builds sibling container path, drive-root fallback, auto branch, and enforces 180-char Windows guard', () => {
    const service = new GitWorktreeService()
    const sandbox = makeTempDir('pb-p10-slug-')
    const repo = path.join(sandbox, 'demo-repo')

    const auto = service.buildSlugAndPath(repo, { slug: 'Fix Auth', suffix: 'a3f1' })
    expect(auto.branch).toBe('wt/fix-auth-a3f1')
    expect(auto.slug).toBe('fix-auth-a3f1')
    expect(auto.containerDir).toBe(path.join(sandbox, 'demo-repo.worktrees'))
    expect(auto.targetPath).toBe(path.join(sandbox, 'demo-repo.worktrees', 'fix-auth-a3f1'))

    if (process.platform === 'win32') {
      const driveRoot = service.buildSlugAndPath('D:\\', {
        projectId: 'proj12345678',
        slug: 'hotfix',
        suffix: 'beef'
      })
      expect(driveRoot.containerDir).toBe('D:\\.patchbay-worktrees\\proj1234')
    }

    // Shortens slug automatically when near 180 chars
    const nearLimitRoot = path.join(sandbox, 'x'.repeat(Math.max(10, 165 - sandbox.length)))
    const shortened = service.buildSlugAndPath(repo, {
      rootDir: nearLimitRoot,
      slug: 'very-long-feature-branch-name-here',
      suffix: 'cafe',
      enforceWindowsPathLimit: true
    })
    expect(shortened.targetPath.length).toBeLessThanOrEqual(MAX_WINDOWS_WORKTREE_PATH_LENGTH)
    expect(shortened.slug.endsWith('-cafe')).toBe(true)

    // Throws when container directory itself leaves no room
    const tooDeepRoot = path.join(sandbox, 'd'.repeat(185))
    expect(() =>
      service.buildSlugAndPath(repo, {
        rootDir: tooDeepRoot,
        slug: 'a',
        suffix: '1234',
        enforceWindowsPathLimit: true
      })
    ).toThrow(WorktreeError)
  })
})

describe('P10.1 GitWorktreeService real Git integration', () => {
  it('rejects non-Git directories, non-git vcsType hints, and unborn HEAD repos', async () => {
    const service = new GitWorktreeService()
    const plainDir = makeTempDir('pb-p10-plain-')
    await expectWorktreeError(service.list(plainDir), 'WORKTREE_UNSUPPORTED_VCS')
    await expectWorktreeError(
      service.list(plainDir, { vcsType: 'svn' }),
      'WORKTREE_UNSUPPORTED_VCS'
    )
    await expectWorktreeError(
      service.create(plainDir, { vcsType: 'none' }),
      'WORKTREE_UNSUPPORTED_VCS'
    )

    const unbornRepo = path.join(makeTempDir('pb-p10-unborn-'), 'empty-repo')
    initGitRepo(unbornRepo, false)
    const listed = await service.list(unbornRepo)
    expect(listed).toHaveLength(1)
    expect(listed[0]!.isMain).toBe(true)
    expect(listed[0]!.head).toBeNull()
    await expectWorktreeError(service.create(unbornRepo), 'WORKTREE_UNBORN_HEAD')
  })

  it('supports create, Chinese/space paths, duplicate branch checks, limits, dirty/ahead-behind, merge/cherry-pick detection, remove, and prune', async () => {
    const service = new GitWorktreeService()
    const sandbox = makeTempDir('pb-p10-git-')
    const repoDir = path.join(sandbox, '中文 项目')
    initGitRepo(repoDir)

    // Reject option-like branch & custom rootDir inside repo
    await expectWorktreeError(service.create(repoDir, { branch: '-bad' }), 'WORKTREE_INVALID_BRANCH')
    await expectWorktreeError(
      service.create(repoDir, { branch: 'feat/inside', rootDir: path.join(repoDir, 'sub-wt') }),
      'WORKTREE_INVALID_PATH'
    )

    // 1. Create worktree with auto branch
    const wt1 = await service.create(repoDir, { slug: 'fix-auth' })
    expect(wt1.isMain).toBe(false)
    expect(wt1.branch).toMatch(/^wt\/fix-auth-[0-9a-f]{4}$/)
    expect(fs.existsSync(wt1.path)).toBe(true)
    expect(wt1.dirtyCount).toBe(0)
    expect(wt1.ahead).toBe(0)
    expect(wt1.behind).toBe(0)
    expect(wt1.mergeStatus).toBe('ancestor')
    expect(wt1.baseRef).toBe('main')
    // Ensure main repo itself was not polluted with temporary files
    expect(fs.readdirSync(repoDir).filter((n) => n !== '.git')).toEqual(['README.md'])

    // Duplicate branch in use & existing branch guard
    await expectWorktreeError(
      service.create(repoDir, { branch: wt1.branch! }),
      'WORKTREE_BRANCH_IN_USE'
    )
    runGit(repoDir, ['branch', 'existing-local'])
    await expectWorktreeError(
      service.create(repoDir, { branch: 'existing-local' }),
      'WORKTREE_BRANCH_EXISTS'
    )

    // Enforce linked-worktree cap
    await expectWorktreeError(
      service.create(repoDir, { branch: 'feat/over', enforceLimit: true, maxManagedWorktrees: 1 }),
      'WORKTREE_LIMIT_EXCEEDED'
    )

    // 2. Make commit & dirty file in wt1 -> ahead=1, dirtyCount=2 (1 modified + 1 untracked)
    fs.writeFileSync(path.join(wt1.path, 'auth.ts'), 'export const auth = true\n', 'utf8')
    runGit(wt1.path, ['add', 'auth.ts'])
    runGit(wt1.path, ['commit', '-m', 'feat: add auth'])
    fs.writeFileSync(path.join(wt1.path, 'README.md'), '# dirty\n', 'utf8')
    fs.writeFileSync(path.join(wt1.path, 'temp.txt'), 'untracked\n', 'utf8')

    // Advance main by 1 commit -> wt1 behind=1
    fs.writeFileSync(path.join(repoDir, 'main-only.txt'), 'main\n', 'utf8')
    runGit(repoDir, ['add', 'main-only.txt'])
    runGit(repoDir, ['commit', '-m', 'chore: main advance'])

    const afterCommit = await service.list(repoDir, { baseRefsByPath: { [wt1.path]: 'main' } })
    const wt1Info = afterCommit.find((w) => normalizeWorktreePathKey(w.path) === normalizeWorktreePathKey(wt1.path))!
    expect(wt1Info.dirtyCount).toBe(2)
    expect(wt1Info.ahead).toBe(1)
    expect(wt1Info.behind).toBe(1)
    expect(wt1Info.mergeStatus).toBe('unmerged')

    // Cannot remove main or dirty worktree without --force
    await expectWorktreeError(service.remove(repoDir, { worktreePath: repoDir }), 'WORKTREE_CANNOT_REMOVE_MAIN')
    await expectWorktreeError(service.remove(repoDir, { worktreePath: wt1.path }), 'WORKTREE_GIT_FAILED')

    // Remove dirty worktree with force=true and deleteBranch=true (unmerged -> branchDeleteError without throwing)
    const rm1 = await service.remove(repoDir, {
      worktreePath: wt1.path,
      force: true,
      deleteBranch: true
    })
    expect(rm1.branchDeleted).toBe(false)
    expect(rm1.branchDeleteError).toBeTruthy()
    expect(fs.existsSync(wt1.path)).toBe(false)

    // 3. Attach existing branch with useExistingBranch=true, merge into main -> ancestor, then remove with deleteBranch
    const wtMerged = await service.create(repoDir, {
      branch: wt1.branch!,
      useExistingBranch: true
    })
    runGit(repoDir, ['merge', '--no-edit', wt1.branch!])
    const mergedList = await service.list(repoDir)
    const mergedInfo = mergedList.find((w) => w.branch === wt1.branch)!
    expect(mergedInfo.mergeStatus).toBe('ancestor')
    expect(mergedInfo.ahead).toBe(0)

    const rmMerged = await service.remove(repoDir, {
      worktreePath: wtMerged.path,
      deleteBranch: true
    })
    expect(rmMerged.branchDeleted).toBe(true)

    // 4. Cherry-pick / rebase equivalent -> patch-equivalent (diverge main first so SHAs differ)
    const wtCherry = await service.create(repoDir, { branch: 'feat/cherry-item' })
    fs.writeFileSync(path.join(wtCherry.path, 'cherry.ts'), 'export const c = 1\n', 'utf8')
    runGit(wtCherry.path, ['add', 'cherry.ts'])
    runGit(wtCherry.path, ['commit', '-m', 'feat: cherry'])
    const cherrySha = runGit(wtCherry.path, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(repoDir, 'main-diverge.txt'), 'diverge\n', 'utf8')
    runGit(repoDir, ['add', 'main-diverge.txt'])
    runGit(repoDir, ['commit', '-m', 'chore: diverge main before cherry-pick'])
    runGit(repoDir, ['cherry-pick', cherrySha])

    const cherryList = await service.list(repoDir)
    const cherryInfo = cherryList.find((w) => w.branch === 'feat/cherry-item')!
    expect(cherryInfo.mergeStatus).toBe('patch-equivalent')

    // 5. External deletion -> missing/prunable -> prune
    fs.rmSync(wtCherry.path, { recursive: true, force: true })
    const beforePrune = await service.list(repoDir)
    const missingInfo = beforePrune.find((w) => w.branch === 'feat/cherry-item')!
    expect(missingInfo.missing).toBe(true)
    expect(missingInfo.prunable).toBe(true)
    expect(missingInfo.mergeStatus).toBe('unknown')

    const pruned = await service.prune(repoDir)
    expect(pruned.prunedPaths.map(normalizeWorktreePathKey)).toContain(
      normalizeWorktreePathKey(wtCherry.path)
    )
    const afterPrune = await service.list(repoDir)
    expect(afterPrune.some((w) => w.branch === 'feat/cherry-item')).toBe(false)
  })

  it('validates worktree paths and preserves subdirectory prefix in resolveValidatedWorkRoot', async () => {
    const service = new GitWorktreeService()
    const sandbox = makeTempDir('pb-p10-subdir-')
    const repoDir = path.join(sandbox, 'mono')
    const subDir = path.join(repoDir, 'packages', 'app')
    initGitRepo(repoDir)
    fs.mkdirSync(subDir, { recursive: true })
    fs.writeFileSync(path.join(subDir, 'index.ts'), 'export {}\n', 'utf8')
    runGit(repoDir, ['add', '.'])
    runGit(repoDir, ['commit', '-m', 'feat: add app'])

    const wt = await service.create(subDir, { branch: 'feat/sub' })
    expect(await service.resolveValidatedWorkRoot(subDir, null)).toBe(path.resolve(subDir))
    expect(await service.resolveValidatedWorkRoot(subDir, subDir)).toBe(path.resolve(subDir))

    const resolved = await service.resolveValidatedWorkRoot(subDir, wt.path)
    expect(normalizeWorktreePathKey(resolved)).toBe(
      normalizeWorktreePathKey(path.join(wt.path, 'packages', 'app'))
    )

    // Reject arbitrary outside path and NUL byte
    const outside = makeTempDir('pb-p10-outside-')
    await expectWorktreeError(
      service.resolveValidatedWorkRoot(subDir, outside),
      'WORKTREE_INVALID_PATH'
    )
    await expectWorktreeError(
      service.resolveValidatedWorkRoot(subDir, `${wt.path}\0evil`),
      'WORKTREE_INVALID_PATH'
    )
  })

  it('retries remove on Windows EBUSY/Permission denied up to 3 times and stops with WORKTREE_REMOVE_LOCKED', async () => {
    const sandbox = makeTempDir('pb-p10-retry-')
    const repoDir = path.join(sandbox, 'repo')
    const wtDir = path.join(sandbox, 'repo.worktrees', 'locked-wt')
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
    fs.mkdirSync(wtDir, { recursive: true })

    let removeCalls = 0
    const porcelain = [
      `worktree ${repoDir.replace(/\\/g, '/')}`,
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      `worktree ${wtDir.replace(/\\/g, '/')}`,
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/wt/locked',
      ''
    ].join('\n')

    const flakyRunner: GitRunner = async (_cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return { stdout: Buffer.from(repoDir), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--show-prefix') {
        return { stdout: Buffer.from(''), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: Buffer.from(porcelain), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removeCalls += 1
        if (removeCalls < 3) {
          return {
            stdout: Buffer.alloc(0),
            stderr: 'error: failed to delete directory: Permission denied (EBUSY)',
            exitCode: 128
          }
        }
        return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
      }
      return { stdout: Buffer.alloc(0), stderr: 'unexpected', exitCode: 1 }
    }

    const serviceOk = new GitWorktreeService({
      runner: flakyRunner,
      removeMaxAttempts: 3,
      removeRetryDelayMs: 5
    })
    const okRes = await serviceOk.remove(repoDir, { worktreePath: wtDir })
    expect(removeCalls).toBe(3)
    expect(okRes.branch).toBe('wt/locked')

    let failCalls = 0
    const alwaysLockedRunner: GitRunner = async (cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        failCalls += 1
        return {
          stdout: Buffer.alloc(0),
          stderr: 'error: failed to delete: Permission denied',
          exitCode: 128
        }
      }
      return flakyRunner(cwd, args)
    }

    const serviceFail = new GitWorktreeService({
      runner: alwaysLockedRunner,
      removeMaxAttempts: 3,
      removeRetryDelayMs: 5
    })
    await expectWorktreeError(
      serviceFail.remove(repoDir, { worktreePath: wtDir }),
      'WORKTREE_REMOVE_LOCKED'
    )
    expect(failCalls).toBe(3)
    // Must NEVER rm -rf the locked directory on failure
    expect(fs.existsSync(wtDir)).toBe(true)
  })

  it('P1-1: resolves ancestor symlinks/junctions for non-existent paths (allows external junction root, blocks in-repo junction escape)', async () => {
    const sandbox = makeTempDir('pb-p10-junction-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)
    const repoSubDir = path.join(repoDir, 'sub')
    fs.mkdirSync(repoSubDir, { recursive: true })

    const realExternalContainer = path.join(sandbox, 'real-external-wt')
    fs.mkdirSync(realExternalContainer, { recursive: true })

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const externalLink = path.join(sandbox, 'wt-link-external')
    const inRepoLink = path.join(sandbox, 'wt-link-into-repo')
    fs.symlinkSync(realExternalContainer, externalLink, linkType)
    fs.symlinkSync(repoSubDir, inRepoLink, linkType)

    // Non-existent nested path under junction must canonicalize to real ancestor + relative tail
    expect(normalizeWorktreePathKey(path.join(externalLink, 'nonexistent', 'leaf'))).toBe(
      normalizeWorktreePathKey(path.join(realExternalContainer, 'nonexistent', 'leaf'))
    )
    expect(normalizeWorktreePathKey(path.join(inRepoLink, 'wt-box', 'slug'))).toBe(
      normalizeWorktreePathKey(path.join(repoSubDir, 'wt-box', 'slug'))
    )

    const service = new GitWorktreeService()

    // Positive: legitimate external container accessed via junction/symlink must succeed
    const created = await service.create(repoDir, {
      rootDir: externalLink,
      slug: 'via-junction'
    })
    expect(created.isMain).toBe(false)
    expect(normalizeWorktreePathKey(created.path)).toBe(
      normalizeWorktreePathKey(path.join(realExternalContainer, path.basename(created.path)))
    )

    // Negative: non-existent rootDir beneath a junction pointing inside main repo MUST be blocked
    const escapedRootDir = path.join(inRepoLink, 'wt-box')
    await expectWorktreeError(
      service.create(repoDir, {
        rootDir: escapedRootDir,
        slug: 'escape-attempt'
      }),
      'WORKTREE_INVALID_PATH'
    )
    expect(fs.existsSync(path.join(repoSubDir, 'wt-box'))).toBe(false)
  })

  it('P1-2: serializes concurrent create calls per repo to prevent TOCTOU bypass of maxManagedWorktrees', async () => {
    const sandbox = makeTempDir('pb-p10-concurrent-limit-')
    const repoDir = path.join(sandbox, 'repo')
    initGitRepo(repoDir)
    const service = new GitWorktreeService()

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) =>
        service.create(repoDir, {
          slug: `race-${idx}`,
          enforceLimit: true,
          maxManagedWorktrees: 2
        })
      )
    )

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(fulfilled).toHaveLength(2)
    expect(rejected).toHaveLength(3)
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(WorktreeError)
      expect((rej.reason as WorktreeError).code).toBe('WORKTREE_LIMIT_EXCEEDED')
    }

    const listed = await service.list(repoDir, { includeStatus: false })
    expect(listed.filter((w) => !w.isMain)).toHaveLength(2)
  })
})

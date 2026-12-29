import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  CreateWorktreeInput,
  Project,
  PruneWorktreesResult,
  RemoveWorktreeInput,
  RemoveWorktreeResult,
  Session,
  VcsKind,
  WorktreeInfo,
  WorktreeMergeStatus
} from '@shared/types'
import { DEFAULT_MAX_MANAGED_WORKTREES_PER_PROJECT } from '../config/SettingsStore'
import { normalizeRelPath } from '../files/FileTreeService'
import { resolveTrustedExecutableAsync } from '../utils/resolveExecutable'
import {
  buildGitCommandArgs,
  GIT_NON_INTERACTIVE_ENV,
  GIT_READ_ONLY_ENV,
  isGitRepo,
  type GitCommandResult,
  type GitRunner
} from './GitProvider'
import { runBoundedVcsCommand } from './runVcsCommand'

const GIT_WORKTREE_READ_TIMEOUT_MS = 30_000
const GIT_WORKTREE_MUTATE_TIMEOUT_MS = 60_000
const DEFAULT_REMOVE_MAX_ATTEMPTS = 3
const DEFAULT_REMOVE_RETRY_DELAY_MS = 300
const DEFAULT_LIST_CONCURRENCY = 4

export const MAX_WORKTREE_SLUG_LENGTH = 36
export const MAX_WINDOWS_WORKTREE_PATH_LENGTH = 180

const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

export type WorktreeErrorCode =
  | 'WORKTREE_UNSUPPORTED_VCS'
  | 'WORKTREE_UNBORN_HEAD'
  | 'WORKTREE_INVALID_BRANCH'
  | 'WORKTREE_BRANCH_IN_USE'
  | 'WORKTREE_BRANCH_EXISTS'
  | 'WORKTREE_BRANCH_NOT_FOUND'
  | 'WORKTREE_INVALID_BASE_REF'
  | 'WORKTREE_PATH_EXISTS'
  | 'WORKTREE_PATH_TOO_LONG'
  | 'WORKTREE_INVALID_PATH'
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_CANNOT_REMOVE_MAIN'
  | 'WORKTREE_LIMIT_EXCEEDED'
  | 'WORKTREE_REMOVE_LOCKED'
  | 'WORKTREE_GIT_FAILED'

export class WorktreeError extends Error {
  public readonly code: WorktreeErrorCode

  constructor(code: WorktreeErrorCode, message: string) {
    super(message)
    this.name = 'WorktreeError'
    this.code = code
  }
}

export interface GitWorktreeServiceOptions {
  runner?: GitRunner
  removeMaxAttempts?: number
  removeRetryDelayMs?: number
  maxConcurrency?: number
}

export interface BuildSlugAndPathInput {
  branch?: string
  slug?: string
  rootDir?: string | null
  projectId?: string
  /** Optional deterministic 4-char suffix (primarily for collision retries and tests). */
  suffix?: string
  /** Force appending `-<suffix>` to the directory slug even when `branch` is explicitly given. */
  forceSuffix?: boolean
  /** Override platform check for Windows 180-char path-length guard (defaults to `process.platform === 'win32'`). */
  enforceWindowsPathLimit?: boolean
}

export interface BuildSlugAndPathResult {
  slug: string
  branch: string
  containerDir: string
  targetPath: string
}

export interface ListWorktreesOptions {
  vcsType?: VcsKind
  /** Optional base refs keyed by worktree path (used for ahead/behind and merge detection). */
  baseRefsByPath?: Record<string, string | null | undefined>
  /** When false, skips per-worktree dirty/ahead-behind/merge checks (default true). */
  includeStatus?: boolean
}

export interface ParsedPorcelainWorktree {
  path: string
  head: string | null
  branch: string | null
  detached: boolean
  bare: boolean
  isMain: boolean
  locked: boolean
  lockReason: string | null
  prunable: boolean
  prunableReason: string | null
}

function resolveCanonicalPath(resolvedPath: string): string {
  try {
    return fs.realpathSync.native(resolvedPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return resolvedPath
    }
  }

  const missingSegments: string[] = []
  let current = resolvedPath
  while (true) {
    const parent = path.dirname(current)
    if (parent === current) {
      return resolvedPath
    }
    const base = path.basename(current)
    if (base) {
      missingSegments.push(base)
    }
    current = parent
    try {
      const realAncestor = fs.realpathSync.native(current)
      missingSegments.reverse()
      return path.join(realAncestor, ...missingSegments)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolvedPath
      }
    }
  }
}

/**
 * Canonicalizes a filesystem path for equality comparison across slashes, trailing separators,
 * Windows drive/path casing, symlinks/junctions, and 8.3 short paths (e.g. `RUNNER~1`).
 * For non-existent target paths, resolves the nearest existing ancestor via `realpathSync.native`
 * before re-attaching the remaining relative segments.
 */
export function normalizeWorktreePathKey(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const resolved = path.resolve(trimmed)
  const canonical = resolveCanonicalPath(resolved)
  const stripped = canonical.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

function isWindowsReservedName(name: string): boolean {
  const lower = name.toLowerCase()
  if (WINDOWS_RESERVED_DEVICE_NAMES.has(lower)) return true
  const base = lower.split('.')[0] ?? ''
  return WINDOWS_RESERVED_DEVICE_NAMES.has(base)
}

export function sanitizeWorktreeSlug(raw: string, maxLength = MAX_WORKTREE_SLUG_LENGTH): string {
  const limit = Math.max(1, Math.floor(maxLength))
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')

  if (cleaned.length > limit) {
    cleaned = cleaned.slice(0, limit).replace(/[-.]+$/g, '')
  }
  if (!cleaned) {
    cleaned = limit >= 2 ? 'wt' : 'w'
  }
  if (isWindowsReservedName(cleaned)) {
    const prefixed = `wt-${cleaned}`
    cleaned = prefixed.slice(0, limit).replace(/[-.]+$/g, '')
    if (!cleaned || isWindowsReservedName(cleaned)) {
      cleaned = limit >= 2 ? 'wt' : 'w'
    }
  }
  return cleaned
}

export function isPathInsideOrEqual(parentPath: string, candidatePath: string): boolean {
  const parentKey = normalizeWorktreePathKey(parentPath)
  const candidateKey = normalizeWorktreePathKey(candidatePath)
  if (!parentKey || !candidateKey) return false
  if (parentKey === candidateKey) return true
  const rel = path.relative(parentKey, candidateKey)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isDriveOrFsRoot(resolvedPath: string): boolean {
  return path.dirname(resolvedPath) === resolvedPath
}

function resolveContainerDir(
  repoTopLevel: string,
  options?: { rootDir?: string | null; projectId?: string }
): string {
  if (typeof options?.rootDir === 'string' && options.rootDir.trim()) {
    const trimmed = options.rootDir.trim()
    if (trimmed.includes('\0')) {
      throw new WorktreeError('WORKTREE_INVALID_PATH', 'Worktree 根目录包含非法空字符。')
    }
    return path.resolve(trimmed)
  }
  const resolved = path.resolve(repoTopLevel)
  const parent = path.dirname(resolved)
  if (parent === resolved) {
    const seed =
      options?.projectId?.trim() ||
      crypto.createHash('sha256').update(resolved).digest('hex')
    const proj8 = seed.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'repo'
    return path.join(resolved, '.patchbay-worktrees', proj8)
  }
  const repoName = path.basename(resolved)
  return path.join(parent, `${repoName}.worktrees`)
}

export function parseWorktreeListPorcelain(stdout: string): ParsedPorcelainWorktree[] {
  const entries: ParsedPorcelainWorktree[] = []
  let current: ParsedPorcelainWorktree | null = null

  const flush = (): void => {
    if (current) {
      entries.push(current)
      current = null
    }
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine === '') {
      flush()
      continue
    }
    if (rawLine.startsWith('worktree ')) {
      flush()
      const wtPath = path.resolve(rawLine.slice('worktree '.length))
      current = {
        path: wtPath,
        head: null,
        branch: null,
        detached: false,
        bare: false,
        isMain: entries.length === 0,
        locked: false,
        lockReason: null,
        prunable: false,
        prunableReason: null
      }
      continue
    }
    if (!current) continue
    if (rawLine.startsWith('HEAD ')) {
      const sha = rawLine.slice('HEAD '.length).trim()
      current.head = sha && !/^0+$/.test(sha) ? sha : null
    } else if (rawLine.startsWith('branch ')) {
      const ref = rawLine.slice('branch '.length).trim()
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref || null
    } else if (rawLine === 'detached') {
      current.detached = true
    } else if (rawLine === 'bare') {
      current.bare = true
    } else if (rawLine === 'locked') {
      current.locked = true
      current.lockReason = null
    } else if (rawLine.startsWith('locked ')) {
      current.locked = true
      current.lockReason = rawLine.slice('locked '.length).trim() || null
    } else if (rawLine === 'prunable') {
      current.prunable = true
      current.prunableReason = null
    } else if (rawLine.startsWith('prunable ')) {
      current.prunable = true
      current.prunableReason = rawLine.slice('prunable '.length).trim() || null
    }
  }
  flush()
  return entries
}

function countDirtyStatusEntries(stdout: Buffer): number {
  const raw = stdout.toString('utf8')
  if (!raw) return 0
  const tokens = raw.split('\0')
  let count = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    const x = token[0]
    const y = token[1]
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1
    }
    count += 1
  }
  return count
}

function isRetryableRemoveError(stderr: string): boolean {
  if (/contains modified or untracked files|use --force|is locked/i.test(stderr)) {
    return false
  }
  return /EBUSY|EPERM|EACCES|Permission denied|Directory not empty|failed to delete|cannot unlink|Device or resource busy|being used by another process|unlink of file .* failed/i.test(
    stderr
  )
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) return
      results[idx] = await worker(items[idx]!, idx)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function defaultWorktreeGitRunner(
  repoPath: string,
  args: string[]
): Promise<GitCommandResult> {
  try {
    const spec = await resolveTrustedExecutableAsync('git')
    const isMutating =
      (args[0] === 'worktree' && (args[1] === 'add' || args[1] === 'remove' || args[1] === 'prune')) ||
      args[0] === 'branch'
    const res = await runBoundedVcsCommand({
      command: spec.command,
      args: buildGitCommandArgs(args, spec.argsPrefix),
      cwd: repoPath,
      env: { ...process.env, ...(isMutating ? GIT_NON_INTERACTIVE_ENV : GIT_READ_ONLY_ENV) },
      timeoutMs: isMutating ? GIT_WORKTREE_MUTATE_TIMEOUT_MS : GIT_WORKTREE_READ_TIMEOUT_MS
    })
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode
    }
  } catch (err: unknown) {
    const e = err as { message?: string }
    return {
      stdout: Buffer.alloc(0),
      stderr: String(e?.message ?? 'git failed'),
      exitCode: 1
    }
  }
}

export class GitWorktreeService {
  private readonly runner: GitRunner
  private readonly removeMaxAttempts: number
  private readonly removeRetryDelayMs: number
  private readonly maxConcurrency: number
  private readonly repoMutationChains = new Map<string, Promise<void>>()

  constructor(options: GitWorktreeServiceOptions = {}) {
    this.runner = options.runner ?? defaultWorktreeGitRunner
    this.removeMaxAttempts = Math.max(1, options.removeMaxAttempts ?? DEFAULT_REMOVE_MAX_ATTEMPTS)
    this.removeRetryDelayMs = Math.max(0, options.removeRetryDelayMs ?? DEFAULT_REMOVE_RETRY_DELAY_MS)
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_LIST_CONCURRENCY)
  }

  private async withRepoMutationLock<T>(topLevel: string, fn: () => Promise<T>): Promise<T> {
    const key = normalizeWorktreePathKey(topLevel) || path.resolve(topLevel)
    const previous = this.repoMutationChains.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.repoMutationChains.set(key, tail)

    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.repoMutationChains.get(key) === tail) {
        this.repoMutationChains.delete(key)
      }
    }
  }

  buildSlugAndPath(
    repoTopLevel: string,
    input: BuildSlugAndPathInput = {}
  ): BuildSlugAndPathResult {
    const containerDir = resolveContainerDir(repoTopLevel, input)
    const rawSuffix = input.suffix?.trim() || crypto.randomBytes(2).toString('hex')
    const suffix = rawSuffix.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'wt01'
    const explicitBranch = input.branch?.trim() || ''

    let branch: string
    let slug: string

    if (explicitBranch) {
      branch = explicitBranch
      const slugSource = input.slug?.trim() || explicitBranch.replace(/^refs\/heads\//, '')
      if (input.forceSuffix) {
        const prefix = sanitizeWorktreeSlug(slugSource, MAX_WORKTREE_SLUG_LENGTH - suffix.length - 1)
        slug = `${prefix}-${suffix}`
      } else {
        slug = sanitizeWorktreeSlug(slugSource, MAX_WORKTREE_SLUG_LENGTH)
      }
    } else {
      const hint = input.slug?.trim() || 'task'
      const prefix = sanitizeWorktreeSlug(hint, MAX_WORKTREE_SLUG_LENGTH - suffix.length - 1)
      slug = `${prefix}-${suffix}`
      branch = `wt/${slug}`
    }

    let targetPath = path.join(containerDir, slug)
    const enforceLimit = input.enforceWindowsPathLimit ?? process.platform === 'win32'

    if (enforceLimit && targetPath.length > MAX_WINDOWS_WORKTREE_PATH_LENGTH) {
      const available = MAX_WINDOWS_WORKTREE_PATH_LENGTH - containerDir.length - 1
      const minWithSuffix = suffix.length + 2 // e.g. "w-a1b2"
      if (available < minWithSuffix) {
        throw new WorktreeError(
          'WORKTREE_PATH_TOO_LONG',
          `Worktree 目标路径过长（容器目录已占 ${containerDir.length} 字符，上限 ${MAX_WINDOWS_WORKTREE_PATH_LENGTH}）。请在设置中配置更短的 worktreeRootDir。`
        )
      }
      const prefixMax = available - suffix.length - 1
      const shortPrefix = sanitizeWorktreeSlug(slug, prefixMax)
      slug = `${shortPrefix}-${suffix}`
      if (isWindowsReservedName(slug)) {
        slug = `w-${suffix}`.slice(0, available)
      }
      targetPath = path.join(containerDir, slug)
      if (targetPath.length > MAX_WINDOWS_WORKTREE_PATH_LENGTH) {
        throw new WorktreeError(
          'WORKTREE_PATH_TOO_LONG',
          `Worktree 目标路径超过 ${MAX_WINDOWS_WORKTREE_PATH_LENGTH} 字符上限。请在设置中配置更短的 worktreeRootDir。`
        )
      }
    }

    if (!isPathInsideOrEqual(containerDir, targetPath) || normalizeWorktreePathKey(targetPath) === normalizeWorktreePathKey(containerDir)) {
      throw new WorktreeError('WORKTREE_INVALID_PATH', `生成的 Worktree 路径越界：${targetPath}`)
    }

    return { slug, branch, containerDir, targetPath }
  }

  private async assertGitRepo(
    projectRoot: string,
    vcsTypeHint?: VcsKind
  ): Promise<{ topLevel: string; subdirPrefix: string }> {
    if (vcsTypeHint !== undefined && vcsTypeHint !== 'git') {
      throw new WorktreeError(
        'WORKTREE_UNSUPPORTED_VCS',
        `当前项目 VCS 类型为「${vcsTypeHint}」，仅 Git 仓库支持 Worktree 托管。`
      )
    }
    const trimmed = projectRoot.trim()
    if (!trimmed || !fs.existsSync(trimmed) || !isGitRepo(trimmed)) {
      throw new WorktreeError(
        'WORKTREE_UNSUPPORTED_VCS',
        `目标目录不是有效的 Git 仓库：${projectRoot}`
      )
    }
    const [topRes, prefixRes] = await Promise.all([
      this.runner(trimmed, ['rev-parse', '--show-toplevel']),
      this.runner(trimmed, ['rev-parse', '--show-prefix'])
    ])
    if (topRes.exitCode !== 0) {
      throw new WorktreeError(
        'WORKTREE_UNSUPPORTED_VCS',
        `无法解析 Git 仓库根目录：${topRes.stderr.trim() || projectRoot}`
      )
    }
    const rawTop = topRes.stdout.toString('utf8').replace(/\r?\n$/, '')
    if (!rawTop) {
      throw new WorktreeError('WORKTREE_UNSUPPORTED_VCS', `目标目录不是有效的 Git 工作区：${projectRoot}`)
    }
    const topLevel = path.resolve(rawTop)
    const rawPrefix =
      prefixRes.exitCode === 0 ? prefixRes.stdout.toString('utf8').replace(/\r?\n$/, '') : ''
    const subdirPrefix = normalizeRelPath(rawPrefix)
    return { topLevel, subdirPrefix }
  }

  private async readPorcelainList(topLevel: string): Promise<ParsedPorcelainWorktree[]> {
    const res = await this.runner(topLevel, ['worktree', 'list', '--porcelain'])
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        'WORKTREE_GIT_FAILED',
        `git worktree list 失败：${res.stderr.trim() || `exit ${res.exitCode}`}`
      )
    }
    return parseWorktreeListPorcelain(res.stdout.toString('utf8'))
  }

  private async resolveDefaultBaseRef(
    topLevel: string,
    entries: readonly ParsedPorcelainWorktree[]
  ): Promise<string | null> {
    const main = entries.find((e) => e.isMain)
    if (main?.branch) return main.branch
    for (const candidate of ['main', 'master']) {
      const check = await this.runner(topLevel, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${candidate}`
      ])
      if (check.exitCode === 0) return candidate
    }
    return null
  }

  private async detectAheadBehindAndMerge(
    worktreePath: string,
    baseRef: string
  ): Promise<{ ahead: number | null; behind: number | null; mergeStatus: WorktreeMergeStatus }> {
    const countsRes = await this.runner(worktreePath, [
      'rev-list',
      '--left-right',
      '--count',
      `${baseRef}...HEAD`
    ])
    if (countsRes.exitCode !== 0) {
      return { ahead: null, behind: null, mergeStatus: 'unknown' }
    }
    const parts = countsRes.stdout.toString('utf8').trim().split(/\s+/)
    const behind = Number.parseInt(parts[0] ?? '', 10)
    const ahead = Number.parseInt(parts[1] ?? '', 10)
    if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
      return { ahead: null, behind: null, mergeStatus: 'unknown' }
    }

    const ancestorRes = await this.runner(worktreePath, [
      'merge-base',
      '--is-ancestor',
      'HEAD',
      baseRef
    ])
    if (ancestorRes.exitCode === 0) {
      return { ahead, behind, mergeStatus: 'ancestor' }
    }

    const cherryRes = await this.runner(worktreePath, ['cherry', baseRef, 'HEAD'])
    if (cherryRes.exitCode === 0) {
      const lines = cherryRes.stdout
        .toString('utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      if (lines.length > 0 && lines.every((line) => line.startsWith('-'))) {
        return { ahead, behind, mergeStatus: 'patch-equivalent' }
      }
      if (lines.length === 0 && ahead === 0) {
        return { ahead, behind, mergeStatus: 'ancestor' }
      }
      return { ahead, behind, mergeStatus: 'unmerged' }
    }

    return { ahead, behind, mergeStatus: 'unknown' }
  }

  async list(projectRoot: string, options: ListWorktreesOptions = {}): Promise<WorktreeInfo[]> {
    const { topLevel } = await this.assertGitRepo(projectRoot, options.vcsType)
    const parsed = await this.readPorcelainList(topLevel)
    const includeStatus = options.includeStatus !== false

    const baseRefMap = new Map<string, string>()
    if (options.baseRefsByPath) {
      for (const [wtPath, ref] of Object.entries(options.baseRefsByPath)) {
        const key = normalizeWorktreePathKey(wtPath)
        const trimmedRef = typeof ref === 'string' ? ref.trim() : ''
        if (key && trimmedRef) {
          baseRefMap.set(key, trimmedRef)
        }
      }
    }

    const defaultBaseRef = includeStatus ? await this.resolveDefaultBaseRef(topLevel, parsed) : null

    return mapWithConcurrency(parsed, this.maxConcurrency, async (entry): Promise<WorktreeInfo> => {
      const missing = !entry.bare && !fs.existsSync(entry.path)
      const explicitBase = baseRefMap.get(normalizeWorktreePathKey(entry.path)) ?? null
      const baseRef = entry.isMain
        ? null
        : explicitBase || (defaultBaseRef && defaultBaseRef !== entry.branch ? defaultBaseRef : null)

      if (!includeStatus || entry.bare || missing) {
        return {
          ...entry,
          missing,
          dirtyCount: 0,
          ahead: null,
          behind: null,
          baseRef,
          mergeStatus: 'unknown'
        }
      }

      const statusRes = await this.runner(entry.path, ['status', '--porcelain=v1', '-z'])
      const dirtyCount = statusRes.exitCode === 0 ? countDirtyStatusEntries(statusRes.stdout) : 0

      if (entry.isMain || !entry.head || !baseRef || baseRef.startsWith('-')) {
        return {
          ...entry,
          missing,
          dirtyCount,
          ahead: null,
          behind: null,
          baseRef,
          mergeStatus: 'unknown'
        }
      }

      const stats = await this.detectAheadBehindAndMerge(entry.path, baseRef)
      return {
        ...entry,
        missing,
        dirtyCount,
        ahead: stats.ahead,
        behind: stats.behind,
        baseRef,
        mergeStatus: stats.mergeStatus
      }
    })
  }

  async create(
    projectRoot: string,
    input: CreateWorktreeInput & { vcsType?: VcsKind } = {}
  ): Promise<WorktreeInfo> {
    const { topLevel } = await this.assertGitRepo(projectRoot, input.vcsType)
    return this.withRepoMutationLock(topLevel, () => this.createLocked(projectRoot, topLevel, input))
  }

  private async createLocked(
    projectRoot: string,
    topLevel: string,
    input: CreateWorktreeInput & { vcsType?: VcsKind }
  ): Promise<WorktreeInfo> {

    const headRes = await this.runner(topLevel, ['rev-parse', '--verify', 'HEAD'])
    if (headRes.exitCode !== 0) {
      throw new WorktreeError(
        'WORKTREE_UNBORN_HEAD',
        '当前仓库尚无任何提交（unborn HEAD），请先完成首次提交后再创建 Worktree。'
      )
    }

    const existing = await this.readPorcelainList(topLevel)

    if (input.enforceLimit) {
      const limit = Math.max(
        1,
        Math.floor(input.maxManagedWorktrees ?? DEFAULT_MAX_MANAGED_WORKTREES_PER_PROJECT)
      )
      const linkedCount = existing.filter((w) => !w.isMain && !w.bare).length
      if (linkedCount >= limit) {
        throw new WorktreeError(
          'WORKTREE_LIMIT_EXCEEDED',
          `当前项目已存在 ${linkedCount} 个 Worktree，达到上限（${limit}）。请先清理不再使用的 Worktree。`
        )
      }
    }

    const explicitBranch = input.branch?.trim() || ''
    if (input.useExistingBranch && !explicitBranch) {
      throw new WorktreeError('WORKTREE_INVALID_BRANCH', '复用已有分支时必须指定 branch 名称。')
    }
    if (explicitBranch) {
      if (explicitBranch.startsWith('-') || explicitBranch.includes('\0')) {
        throw new WorktreeError('WORKTREE_INVALID_BRANCH', `无效的分支名称：${explicitBranch}`)
      }
      const refCheck = await this.runner(topLevel, ['check-ref-format', '--branch', explicitBranch])
      if (refCheck.exitCode !== 0) {
        throw new WorktreeError('WORKTREE_INVALID_BRANCH', `无效的 Git 分支名称：${explicitBranch}`)
      }
    }

    let plan = this.buildSlugAndPath(topLevel, {
      branch: explicitBranch || undefined,
      slug: input.slug,
      rootDir: input.rootDir,
      projectId: input.projectId
    })

    // Prevent collisions when auto-generating branch names or explicit directory names
    for (let attempt = 0; attempt < 4; attempt++) {
      const branchTaken = existing.some((w) => w.branch === plan.branch)
      const pathTaken = fs.existsSync(plan.targetPath)
      if (!explicitBranch && (branchTaken || pathTaken)) {
        plan = this.buildSlugAndPath(topLevel, {
          slug: input.slug,
          rootDir: input.rootDir,
          projectId: input.projectId
        })
        continue
      }
      if (explicitBranch && pathTaken) {
        plan = this.buildSlugAndPath(topLevel, {
          branch: explicitBranch,
          slug: input.slug,
          rootDir: input.rootDir,
          projectId: input.projectId,
          forceSuffix: true
        })
        continue
      }
      break
    }

    if (existing.some((w) => w.branch === plan.branch)) {
      throw new WorktreeError(
        'WORKTREE_BRANCH_IN_USE',
        `分支「${plan.branch}」已在其他 Worktree 中检出，无法重复挂载。`
      )
    }

    if (fs.existsSync(plan.targetPath)) {
      throw new WorktreeError(
        'WORKTREE_PATH_EXISTS',
        `Worktree 目标目录已存在：${plan.targetPath}`
      )
    }

    if (!isDriveOrFsRoot(topLevel) && isPathInsideOrEqual(topLevel, plan.targetPath)) {
      throw new WorktreeError(
        'WORKTREE_INVALID_PATH',
        `Worktree 目录不能位于主 Git 仓库内部：${plan.targetPath}`
      )
    }

    const branchRef = `refs/heads/${plan.branch}`
    const branchExistsRes = await this.runner(topLevel, [
      'show-ref',
      '--verify',
      '--quiet',
      branchRef
    ])
    const branchExists = branchExistsRes.exitCode === 0

    let resolvedBaseRefForRecord: string | null = null
    let addArgs: string[]

    if (input.useExistingBranch) {
      if (!branchExists) {
        throw new WorktreeError(
          'WORKTREE_BRANCH_NOT_FOUND',
          `本地分支「${plan.branch}」不存在，无法挂载到 Worktree。`
        )
      }
      addArgs = ['worktree', 'add', plan.targetPath, plan.branch]
    } else {
      if (branchExists) {
        throw new WorktreeError(
          'WORKTREE_BRANCH_EXISTS',
          `本地分支「${plan.branch}」已存在，请更换分支名或启用 useExistingBranch。`
        )
      }
      const rawBaseRef = input.baseRef?.trim() || 'HEAD'
      if (rawBaseRef.startsWith('-') || rawBaseRef.includes('\0')) {
        throw new WorktreeError('WORKTREE_INVALID_BASE_REF', `无效的基线 ref：${rawBaseRef}`)
      }
      const verifyBase = await this.runner(topLevel, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${rawBaseRef}^{commit}`
      ])
      if (verifyBase.exitCode !== 0) {
        throw new WorktreeError(
          'WORKTREE_INVALID_BASE_REF',
          `基线 ref「${rawBaseRef}」不存在或不是有效提交。`
        )
      }
      if (input.baseRef?.trim()) {
        resolvedBaseRefForRecord = input.baseRef.trim()
      } else {
        const sym = await this.runner(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
        resolvedBaseRefForRecord = sym.exitCode === 0 ? sym.stdout.toString('utf8').trim() || null : null
      }
      addArgs = ['worktree', 'add', '-b', plan.branch, plan.targetPath, rawBaseRef]
    }

    fs.mkdirSync(plan.containerDir, { recursive: true })
    const addRes = await this.runner(topLevel, addArgs)
    if (addRes.exitCode !== 0) {
      throw new WorktreeError(
        'WORKTREE_GIT_FAILED',
        `git worktree add 失败：${addRes.stderr.trim() || `exit ${addRes.exitCode}`}`
      )
    }

    const baseRefsByPath = resolvedBaseRefForRecord
      ? { [plan.targetPath]: resolvedBaseRefForRecord }
      : undefined
    const listed = await this.list(topLevel, { baseRefsByPath })
    const targetKey = normalizeWorktreePathKey(plan.targetPath)
    const created = listed.find((w) => normalizeWorktreePathKey(w.path) === targetKey)
    if (!created) {
      throw new WorktreeError(
        'WORKTREE_GIT_FAILED',
        `Worktree 创建后未能在 git worktree list 中找到：${plan.targetPath}`
      )
    }
    return created
  }

  async remove(
    projectRoot: string,
    input: RemoveWorktreeInput & { vcsType?: VcsKind }
  ): Promise<RemoveWorktreeResult> {
    const { topLevel } = await this.assertGitRepo(projectRoot, input.vcsType)
    return this.withRepoMutationLock(topLevel, () => this.removeLocked(topLevel, input))
  }

  private async removeLocked(
    topLevel: string,
    input: RemoveWorktreeInput & { vcsType?: VcsKind }
  ): Promise<RemoveWorktreeResult> {
    const targetKey = normalizeWorktreePathKey(input.worktreePath)
    if (!targetKey) {
      throw new WorktreeError('WORKTREE_INVALID_PATH', 'Worktree 路径不能为空。')
    }

    const existing = await this.readPorcelainList(topLevel)
    const target = existing.find((w) => normalizeWorktreePathKey(w.path) === targetKey)
    if (!target) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `未找到已注册的 Worktree：${input.worktreePath}`
      )
    }
    if (target.isMain) {
      throw new WorktreeError('WORKTREE_CANNOT_REMOVE_MAIN', '严禁删除主仓库 Worktree。')
    }

    const removeArgs = ['worktree', 'remove', ...(input.force ? ['--force'] : []), target.path]
    let lastStderr = ''
    let removed = false

    for (let attempt = 1; attempt <= this.removeMaxAttempts; attempt++) {
      const res = await this.runner(topLevel, removeArgs)
      if (res.exitCode === 0) {
        removed = true
        break
      }
      lastStderr = res.stderr.trim() || `exit ${res.exitCode}`
      const retryable = isRetryableRemoveError(lastStderr)
      if (!retryable) {
        throw new WorktreeError('WORKTREE_GIT_FAILED', `删除 Worktree 失败：${lastStderr}`)
      }
      if (attempt < this.removeMaxAttempts) {
        await sleep(this.removeRetryDelayMs)
      }
    }

    if (!removed) {
      throw new WorktreeError(
        'WORKTREE_REMOVE_LOCKED',
        `无法删除 Worktree（已重试 ${this.removeMaxAttempts} 次，目录可能被外部进程、终端或 IDE 占用）：${lastStderr}`
      )
    }

    let branchDeleted = false
    let branchDeleteError: string | undefined
    if (input.deleteBranch && target.branch) {
      const flag = input.forceDeleteBranch ? '-D' : '-d'
      const delRes = await this.runner(topLevel, ['branch', flag, target.branch])
      if (delRes.exitCode === 0) {
        branchDeleted = true
      } else {
        branchDeleteError = delRes.stderr.trim() || `git branch ${flag} 失败`
      }
    }

    return {
      removedPath: target.path,
      branch: target.branch,
      branchDeleted,
      ...(branchDeleteError ? { branchDeleteError } : {})
    }
  }

  async prune(
    projectRoot: string,
    options: { vcsType?: VcsKind } = {}
  ): Promise<PruneWorktreesResult> {
    const { topLevel } = await this.assertGitRepo(projectRoot, options.vcsType)
    return this.withRepoMutationLock(topLevel, () => this.pruneLocked(topLevel))
  }

  private async pruneLocked(topLevel: string): Promise<PruneWorktreesResult> {
    const before = await this.readPorcelainList(topLevel)
    const res = await this.runner(topLevel, ['worktree', 'prune', '--verbose'])
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        'WORKTREE_GIT_FAILED',
        `git worktree prune 失败：${res.stderr.trim() || `exit ${res.exitCode}`}`
      )
    }
    const after = await this.readPorcelainList(topLevel)
    const afterKeys = new Set(after.map((w) => normalizeWorktreePathKey(w.path)))
    const prunedPaths = before
      .filter((w) => !afterKeys.has(normalizeWorktreePathKey(w.path)))
      .map((w) => w.path)
    const output = `${res.stdout.toString('utf8')}${res.stderr}`.trim()
    return { prunedPaths, output }
  }

  /**
   * Validates that `worktreePath` is either `projectRoot` itself or a registered non-bare Git
   * worktree of the same repository, rejecting arbitrary path injection. For subdirectory projects
   * (`--show-prefix` non-empty), appends the relative subdirectory prefix to the matched worktree root.
   */
  async resolveValidatedWorkRoot(
    projectRoot: string,
    worktreePath?: string | null,
    options: { vcsType?: VcsKind } = {}
  ): Promise<string> {
    const resolvedProjectRoot = path.resolve(projectRoot)
    if (!worktreePath || !worktreePath.trim()) {
      return resolvedProjectRoot
    }
    if (worktreePath.includes('\0')) {
      throw new WorktreeError('WORKTREE_INVALID_PATH', 'Worktree 路径包含非法空字符。')
    }
    const targetKey = normalizeWorktreePathKey(worktreePath)
    if (targetKey === normalizeWorktreePathKey(resolvedProjectRoot)) {
      return resolvedProjectRoot
    }

    const { topLevel, subdirPrefix } = await this.assertGitRepo(
      resolvedProjectRoot,
      options.vcsType
    )
    const registered = await this.readPorcelainList(topLevel)
    const matched = registered.find((w) => normalizeWorktreePathKey(w.path) === targetKey)
    if (!matched || matched.bare) {
      throw new WorktreeError(
        'WORKTREE_INVALID_PATH',
        `拒绝访问未注册的 Worktree 路径：${worktreePath}`
      )
    }
    return subdirPrefix ? path.join(matched.path, subdirPrefix) : matched.path
  }
}

export interface WorktreeRootResolver {
  resolveProjectWorkRoot(project: Project, worktreePath?: string | null): Promise<string>
  resolveSessionWorkRoot(session: Session, project: Project): Promise<string>
  resolveSessionWorkRootSync(session: { worktreePath?: string | null }, project: Project): string
}

/**
 * Shared effective-cwd resolver backed by `GitWorktreeService.resolveValidatedWorkRoot`, caching
 * each project's git `--show-prefix` subdirectory for synchronous callers (approval normalization,
 * Markdown export).
 */
export function createWorktreeRootResolver(worktrees: GitWorktreeService): WorktreeRootResolver {
  const subdirPrefixCache = new Map<string, string>()

  const resolveProjectWorkRoot = async (
    project: Project,
    worktreePath?: string | null
  ): Promise<string> => {
    if (!worktreePath || !worktreePath.trim()) {
      return path.resolve(project.rootPath)
    }
    const effective = await worktrees.resolveValidatedWorkRoot(project.rootPath, worktreePath, {
      vcsType: project.vcsType
    })
    const projectKey = normalizeWorktreePathKey(project.rootPath)
    if (normalizeWorktreePathKey(worktreePath) !== projectKey) {
      const rel = path.relative(path.resolve(worktreePath), effective)
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        subdirPrefixCache.set(projectKey, rel)
      } else {
        subdirPrefixCache.delete(projectKey)
      }
    }
    return effective
  }

  return {
    resolveProjectWorkRoot,
    resolveSessionWorkRoot: (session, project) =>
      resolveProjectWorkRoot(project, session.worktreePath),
    resolveSessionWorkRootSync: (session, project) => {
      const raw = session.worktreePath?.trim()
      if (!raw) return path.resolve(project.rootPath)
      const resolvedWt = path.resolve(raw)
      const prefix = subdirPrefixCache.get(normalizeWorktreePathKey(project.rootPath))
      return prefix ? path.join(resolvedWt, prefix) : resolvedWt
    }
  }
}

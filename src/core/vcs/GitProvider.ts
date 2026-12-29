import fs from 'node:fs'
import path from 'node:path'
import type { VcsBlameLine, VcsCommit, VcsFileDiff, VcsFileStatus } from '@shared/types'
import {
  decodeTextBuffer,
  inspectExactDiskPathCase,
  normalizeRelPath,
  resolveProjectFile
} from '../files/FileTreeService'
import { resolveTrustedExecutableAsync } from '../utils/resolveExecutable'
import { runBoundedVcsCommand } from './runVcsCommand'
import type { IVcsProvider } from './types'

const renamedCommitDiffOldPaths = new WeakMap<VcsFileDiff, string>()

export function getRenamedCommitDiffOldPath(diff: VcsFileDiff): string | undefined {
  return renamedCommitDiffOldPaths.get(diff)
}

export const GIT_NON_INTERACTIVE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never'
} as const

export const GIT_READ_ONLY_ENV = {
  ...GIT_NON_INTERACTIVE_ENV,
  GIT_OPTIONAL_LOCKS: '0'
} as const

const GIT_MUTATING_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'restore',
  'rm',
  'reset',
  'checkout',
  'update-index',
  'hash-object'
])

export function isGitMutatingArgs(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break
    if (arg.startsWith('-')) continue
    return GIT_MUTATING_SUBCOMMANDS.has(arg)
  }
  return false
}

const GIT_DEFAULT_TIMEOUT_MS = 30_000
const GIT_COMMIT_TIMEOUT_MS = 120_000

// Invariant #7 + P8.6b: Always disable octal path quoting, force UTF-8 log output on Windows,
// and disable automatic background git gc/maintenance to prevent `.git/index.lock` contention.
export const GIT_COMMON_ARGS = [
  '-c',
  'core.quotepath=false',
  '-c',
  'i18n.logOutputEncoding=utf-8',
  '-c',
  'maintenance.auto=0',
  '-c',
  'gc.auto=0'
] as const

export function buildGitCommandArgs(
  args: readonly string[],
  argsPrefix: readonly string[] = []
): string[] {
  return [...argsPrefix, ...GIT_COMMON_ARGS, ...args]
}

export interface GitCommandResult {
  stdout: Buffer
  stderr: string
  exitCode: number
}

export type GitRunner = (repoPath: string, args: string[]) => Promise<GitCommandResult>

async function defaultGitRunner(repoPath: string, args: string[]): Promise<GitCommandResult> {
  try {
    const spec = await resolveTrustedExecutableAsync('git')
    const isMutating = isGitMutatingArgs(args)
    const timeoutMs = args.includes('commit') ? GIT_COMMIT_TIMEOUT_MS : GIT_DEFAULT_TIMEOUT_MS
    const res = await runBoundedVcsCommand({
      command: spec.command,
      args: buildGitCommandArgs(args, spec.argsPrefix),
      cwd: repoPath,
      env: { ...process.env, ...(isMutating ? GIT_NON_INTERACTIVE_ENV : GIT_READ_ONLY_ENV) },
      timeoutMs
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

export class GitProvider implements IVcsProvider {
  public readonly kind = 'git' as const

  constructor(private readonly runner: GitRunner = defaultGitRunner) {}

  private async getSubdirPrefix(repoPath: string): Promise<string | null> {
    const res = await this.runner(repoPath, ['rev-parse', '--show-prefix'])
    if (res.exitCode !== 0) return null
    return normalizeRelPath(res.stdout.toString('utf8').replace(/\r?\n$/, ''))
  }

  async getStatus(repoPath: string): Promise<VcsFileStatus[]> {
    const [res, subdirPrefix] = await Promise.all([
      this.runner(repoPath, ['status', '--porcelain=v1', '-uall', '-z', '--', '.']),
      this.getSubdirPrefix(repoPath)
    ])
    if (res.exitCode !== 0) {
      throw new Error(`git status failed: ${res.stderr.trim()}`)
    }
    const raw = res.stdout.toString('utf8')
    if (!raw) return []

    const stripPrefix = (p: string): string | null => {
      const norm = normalizeRelPath(p)
      if (!subdirPrefix) return norm
      if (norm.startsWith(`${subdirPrefix}/`)) return norm.slice(subdirPrefix.length + 1)
      return null
    }

    const tokens = raw.split('\0')
    const items: VcsFileStatus[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token || token.length < 4) continue
      const x = token[0]
      const y = token[1]
      const rawPath = token.slice(3)
      let origPath: string | undefined
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        const origRaw = tokens[++i] ?? ''
        origPath = stripPrefix(origRaw) ?? normalizeRelPath(origRaw)
      }

      const filePath = stripPrefix(rawPath)
      if (!filePath) continue

      let status: VcsFileStatus['status'] = 'modified'
      if (x === '?' && y === '?') status = 'untracked'
      else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D'))
        status = 'conflicted'
      else if (x === 'R' || y === 'R') status = 'renamed'
      else if (x === 'A') status = 'added'
      else if (x === 'D' || y === 'D') status = 'deleted'
      else status = 'modified'

      items.push({
        relPath: filePath,
        status,
        staged: x !== ' ' && x !== '?',
        origPath
      })
    }
    return items
  }

  async head(repoPath: string): Promise<string | null> {
    const result = await this.runner(repoPath, ['rev-parse', '--verify', 'HEAD'])
    if (result.exitCode === 0) return result.stdout.toString().trim()
    const symbolic = await this.runner(repoPath, ['symbolic-ref', '--quiet', 'HEAD'])
    const ref = symbolic.stdout.toString().trim()
    if (symbolic.exitCode !== 0 || !ref.startsWith('refs/heads/')) return null
    const exists = await this.runner(repoPath, ['show-ref', '--verify', '--quiet', ref])
    return exists.exitCode === 1 ? 'unborn:' + ref : null
  }

  async getBranch(repoPath: string): Promise<string | null> {
    const symbolic = await this.runner(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const branch = symbolic.stdout.toString('utf8').trim()
    if (symbolic.exitCode === 0 && branch) return branch
    const shortHead = await this.runner(repoPath, ['rev-parse', '--short', 'HEAD'])
    const sha = shortHead.stdout.toString('utf8').trim()
    if (shortHead.exitCode === 0 && sha) return `@${sha}`
    return null
  }

  async blobSize(root: string, rel: string, rev = 'HEAD'): Promise<number | null> {
    const result = await this.runner(root, ['cat-file', '-s', `${rev}:./${rel}`])
    return result.exitCode === 0 ? Number(result.stdout.toString().trim()) : null
  }

  async headEntryMode(root: string, file: string): Promise<string | null> {
    const entry = await this.runner(root, ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', file])
    if (entry.exitCode !== 0 || !entry.stdout.length) return null
    const match = /^([0-7]{6}) /.exec(entry.stdout.toString('utf8'))
    return match ? match[1] : null
  }

  async readOrigin(root: string, file: string, rev: string): Promise<Buffer | null | undefined> {
    if (rev.startsWith('unborn:')) return null
    const entry = await this.runner(root, ['--literal-pathspecs', 'ls-tree', '-z', rev, '--', file])
    if (entry.exitCode !== 0) return undefined
    if (!entry.stdout.length) return null
    if (!/^100(?:644|755) blob /.test(entry.stdout.toString())) return undefined
    const filtered = await this.runner(root, ['cat-file', '--filters', `${rev}:./${normalizeRelPath(file)}`])
    if (filtered.exitCode === 0) return filtered.stdout
    return (await this.getFileBaseContent(root, file, rev)) ?? undefined
  }

  async indexSignature(root: string, rel: string): Promise<string> {
    const index = await this.runner(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', rel])
    if (index.exitCode !== 0) throw new Error('无法核验暂存区指纹')
    return index.stdout.toString('utf8')
  }

  async backupIndex(root: string, rel: string, backup: string): Promise<string | null> {
    const index = await this.indexSignature(root, rel)
    if (!index) return null
    const match = /^(100644|100755) ([0-9a-f]{40,64}) 0\t/.exec(index)
    if (!match) throw new Error('特殊暂存区状态不支持无损回撤')
    const blob = await this.runner(root, ['cat-file', 'blob', match[2]])
    if (blob.exitCode !== 0) throw new Error('无法备份暂存区内容')
    fs.writeFileSync(backup, blob.stdout, { flag: 'wx' })
    return match[1]
  }

  async restoreIndex(root: string, rel: string, backup: string, mode: string | null): Promise<void> {
    const normalizedRel = normalizeRelPath(rel)
    let args = ['--literal-pathspecs', 'update-index', '--force-remove', '--', normalizedRel]
    if (mode !== null) {
      if (!['100644', '100755'].includes(mode)) throw new Error('无效的暂存区备份')
      const [blob, prefix] = await Promise.all([
        this.runner(root, ['hash-object', '-w', '--no-filters', '--', backup]),
        this.getSubdirPrefix(root)
      ])
      if (blob.exitCode !== 0) throw new Error('恢复暂存区对象失败')
      if (prefix === null) throw new Error('无法解析 Git 仓库子目录前缀')
      const repoRel = prefix ? `${prefix}/${normalizedRel}` : normalizedRel
      args = ['update-index', '--add', '--cacheinfo', `${mode},${blob.stdout.toString().trim()},${repoRel}`]
    }
    const result = await this.runner(root, args)
    if (result.exitCode !== 0) throw new Error('恢复暂存区失败：' + result.stderr)
  }

  async getFileBaseContent(
    repoPath: string,
    relPath: string,
    rev = 'HEAD'
  ): Promise<Buffer | null> {
    const normalized = normalizeRelPath(relPath)
    const res = await this.runner(repoPath, ['show', `${rev}:./${normalized}`])
    if (res.exitCode !== 0) return null
    return res.stdout
  }

  async getLog(
    repoPath: string,
    opts: { limit: number; filePath?: string; offset?: number }
  ): Promise<VcsCommit[]> {
    const sep = '\x1f'
    const recSep = '\x1e'
    const args = [
      '--literal-pathspecs',
      'log',
      `--max-count=${Math.max(1, opts.limit)}`,
      ...(opts.offset ? [`--skip=${opts.offset}`] : []),
      `--pretty=format:%H${sep}%h${sep}%an${sep}%aI${sep}%s${recSep}`
    ]
    if (opts.filePath) {
      args.push('--follow', '--', normalizeRelPath(opts.filePath))
    }
    const res = await this.runner(repoPath, args)
    if (res.exitCode !== 0) return []
    const text = res.stdout.toString('utf8')
    const commits: VcsCommit[] = []
    for (const chunk of text.split(recSep)) {
      const trimmed = chunk.trim()
      if (!trimmed) continue
      const [rev, shortRev, author, date, message] = trimmed.split(sep)
      if (!rev) continue
      commits.push({
        rev,
        shortRev: shortRev || rev.slice(0, 7),
        author: author || '',
        date: date || '',
        message: message || ''
      })
    }
    return commits
  }

  async getCommitDiff(repoPath: string, rev: string): Promise<VcsFileDiff[]> {
    const res = await this.runner(repoPath, [
      'diff-tree',
      '--no-commit-id',
      '--name-status',
      '-M',
      '-r',
      '--root',
      rev
    ])
    if (res.exitCode !== 0 || !res.stdout.length) return []
    const prefix = await this.getSubdirPrefix(repoPath)
    if (prefix === null) return []
    const projectPath = (file: string): string =>
      !prefix ? file : file.startsWith(prefix + '/') ? file.slice(prefix.length + 1) : ''

    const diffs: VcsFileDiff[] = []
    for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
      const parts = line.split('\t')
      const code = parts[0]
      const rename = /^R\d{0,3}$/.test(code)
      if ((!rename && !/^[ADMTU]$/.test(code)) || parts.length !== (rename ? 3 : 2) ||
          parts.some((part) => !part)) continue
      const oldPath = projectPath(normalizeRelPath(parts[1]))
      const newPath = rename ? projectPath(normalizeRelPath(parts[2])) : oldPath
      const relPath = newPath || oldPath
      if (!relPath) continue

      let status: VcsFileDiff['status'] = 'modified'
      if (code === 'A' || !oldPath) status = 'added'
      else if (code === 'D' || !newPath) status = 'deleted'
      else if (rename) status = 'renamed'

      const [oldBuf, newBuf] = await Promise.all([
        status === 'added' ? Promise.resolve(null) : this.getFileBaseContent(repoPath, oldPath, `${rev}~1`),
        status === 'deleted' ? Promise.resolve(null) : this.getFileBaseContent(repoPath, relPath, rev)
      ])

      const oldDecoded = oldBuf ? decodeTextBuffer(oldBuf) : null
      const newDecoded = newBuf ? decodeTextBuffer(newBuf) : null
      const entry: VcsFileDiff = {
        relPath,
        status,
        oldContent: oldDecoded && !oldDecoded.isBinary ? oldDecoded.content : '',
        newContent: newDecoded && !newDecoded.isBinary ? newDecoded.content : ''
      }
      if (rename && oldPath && oldPath !== relPath) {
        renamedCommitDiffOldPaths.set(entry, oldPath)
      }
      diffs.push(entry)
    }
    return diffs
  }

  async getBlame(repoPath: string, relPath: string): Promise<VcsBlameLine[]> {
    const normalized = normalizeRelPath(relPath)
    const res = await this.runner(repoPath, ['--literal-pathspecs', 'blame', '--line-porcelain', '--', normalized])
    if (res.exitCode !== 0) return []

    const lines = res.stdout.toString('utf8').split(/\r?\n/)
    const result: VcsBlameLine[] = []
    let currentRev = ''
    let currentAuthor = ''
    let currentDate = ''
    let currentLineNo = 0

    for (const line of lines) {
      const header = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/)
      if (header) {
        currentRev = header[1].slice(0, 8)
        currentLineNo = Number.parseInt(header[2], 10)
        continue
      }
      if (line.startsWith('author ')) {
        currentAuthor = line.slice(7).trim()
        continue
      }
      if (line.startsWith('author-time ')) {
        const ts = Number.parseInt(line.slice(12).trim(), 10)
        currentDate = Number.isFinite(ts) ? new Date(ts * 1000).toISOString().slice(0, 10) : ''
        continue
      }
      if (line.startsWith('\t')) {
        result.push({
          lineNumber: currentLineNo || result.length + 1,
          rev: currentRev,
          author: currentAuthor,
          date: currentDate,
          content: line.slice(1)
        })
      }
    }
    return result
  }

  async revertFile(repoPath: string, relPath: string, opts?: { worktreeOnly?: boolean }): Promise<void> {
    const { absPath: abs, relPath: normalized } = resolveProjectFile(repoPath, relPath)
    const statuses = await this.getStatus(repoPath)
    const entry = statuses.find((s) => s.relPath === normalized)
    if (!entry) {
      throw new Error(`无法确认文件 Git 状态，已停止 Discard：${normalized}`)
    }

    const stat = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (stat && stat.isDirectory()) {
      throw new Error(`为防止误删目录，暂不支持对目录执行安全 Discard：${normalized}`)
    }

    const caseCheck = inspectExactDiskPathCase(repoPath, normalized)
    if (caseCheck.caseMismatch) {
      throw new Error(
        `检测到磁盘路径大小写变更（目标「${normalized}」，磁盘实际为「${caseCheck.actualRelPath}」），已阻止安全 Discard 以防误删仅改大小写的同名文件。`
      )
    }

    if (entry.status === 'untracked') {
      if (stat && stat.isFile() && caseCheck.exactMatch) {
        fs.unlinkSync(abs)
      }
      return
    }

    if (entry.status === 'added' && entry.staged) {
      const resetRes = await this.runner(repoPath, ['--literal-pathspecs', 'rm', '-f', '--cached', '--', normalized])
      if (resetRes.exitCode !== 0) {
        throw new Error(`git rm --cached 失败，已停止 Discard：${resetRes.stderr.trim()}`)
      }
      if (stat && stat.isFile() && caseCheck.exactMatch) {
        fs.unlinkSync(abs)
      }
      return
    }

    // Tracked modified/deleted/renamed file: restore strictly via git; NEVER delete on git failure
    const restoreArgs = opts?.worktreeOnly
      ? ['--literal-pathspecs', 'restore', '--source=HEAD', '--worktree', '--', normalized]
      : ['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--worktree', '--', normalized]
    const restore = await this.runner(repoPath, restoreArgs)
    if (restore.exitCode !== 0) {
      throw new Error(`git restore HEAD 失败，已停止 Discard（未删任何文件）：${restore.stderr.trim()}`)
    }
  }

  async commit(repoPath: string, files: string[], message: string): Promise<string> {
    if (!message.trim()) throw new Error('Commit message cannot be empty')
    if (files.length === 0) throw new Error('No files selected for commit')
    const requested = [...new Set(files.map(normalizeRelPath))]
    let statuses: VcsFileStatus[]
    try {
      statuses = await this.getStatus(repoPath)
    } catch (err) {
      throw new Error(
        `Git commit aborted: failed to read repository status for ${repoPath}: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    const addPaths: string[] = []
    const commitPaths: string[] = []
    const seenCommit = new Set<string>()
    const seenAdd = new Set<string>()
    for (const rel of requested) {
      const entry = statuses.find((s) => s.relPath === rel)
      if (entry?.origPath && !seenCommit.has(entry.origPath)) {
        seenCommit.add(entry.origPath)
        commitPaths.push(entry.origPath)
        // Only stage origPath if it still exists on disk; already-staged rename deletions are already in the index
        const origAbs = resolveProjectFile(repoPath, entry.origPath).absPath
        if (fs.existsSync(origAbs) && !seenAdd.has(entry.origPath)) {
          seenAdd.add(entry.origPath)
          addPaths.push(entry.origPath)
        }
      }
      if (!seenCommit.has(rel)) {
        seenCommit.add(rel)
        commitPaths.push(rel)
      }
      if (!seenAdd.has(rel)) {
        seenAdd.add(rel)
        addPaths.push(rel)
      }
    }
    if (addPaths.length > 0) {
      const addRes = await this.runner(repoPath, ['--literal-pathspecs', 'add', '-A', '--', ...addPaths])
      if (addRes.exitCode !== 0) {
        throw new Error(`git add failed: ${addRes.stderr.trim()}`)
      }
    }
    const commitRes = await this.runner(repoPath, [
      '--literal-pathspecs',
      'commit',
      '-m',
      message.trim(),
      '--',
      ...commitPaths
    ])
    if (commitRes.exitCode !== 0) {
      throw new Error(`git commit failed: ${commitRes.stderr.trim()}`)
    }
    const revRes = await this.runner(repoPath, ['rev-parse', '--short', 'HEAD'])
    return revRes.exitCode === 0
      ? revRes.stdout.toString('utf8').trim()
      : commitRes.stdout.toString('utf8').trim()
  }
}

export function isGitRepo(rootPath: string): boolean {
  let cur = path.resolve(rootPath)
  for (let i = 0; i <= 64; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

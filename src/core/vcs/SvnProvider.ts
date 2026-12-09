import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { VcsBlameLine, VcsCommit, VcsFileDiff, VcsFileStatus } from '@shared/types'
import { normalizeRelPath, resolveProjectFile, resolveSafeProjectPath } from '../files/FileTreeService'
import { resolveTrustedExecutable } from '../utils/resolveExecutable'
import type { IVcsProvider } from './types'

const execFileAsync = promisify(execFile)

export interface SvnCommandResult {
  stdout: Buffer
  stderr: string
  exitCode: number
}

export type SvnRunner = (
  svnExecutable: string,
  repoPath: string,
  args: string[]
) => Promise<SvnCommandResult>

async function defaultSvnRunner(
  svnExecutable: string,
  repoPath: string,
  args: string[]
): Promise<SvnCommandResult> {
  try {
    const spec = resolveTrustedExecutable(svnExecutable)
    const { stdout, stderr } = await execFileAsync(spec.command, [...spec.argsPrefix, ...args], {
      cwd: repoPath,
      windowsHide: true,
      shell: false,
      encoding: 'buffer',
      maxBuffer: 20 * 1024 * 1024
    })
    return {
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''),
      stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
      exitCode: 0
    }
  } catch (err: unknown) {
    const e = err as {
      stdout?: Buffer | string
      stderr?: Buffer | string
      code?: number | string
      message?: string
    }
    if (e.code === 'ENOENT' || e.message?.includes('未在系统 PATH 中找到')) {
      return { stdout: Buffer.alloc(0), exitCode: 1,
        stderr: '未找到 svn.exe，SVN 功能已降级。请安装 SVN 命令行工具并在设置页配置 svn.exe 路径。' }
    }
    return {
      stdout: Buffer.isBuffer(e.stdout) ? e.stdout : Buffer.from(e.stdout ?? ''),
      stderr: Buffer.isBuffer(e.stderr)
        ? e.stderr.toString('utf8')
        : String(e.stderr ?? e.message ?? 'svn failed'),
      exitCode: typeof e.code === 'number' ? e.code : 1
    }
  }
}

export function decodeXmlEntities(str: string): string {
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }
  return str.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[\da-fA-F]+);/g, (entity, key: string) => {
    if (named[key]) return named[key]
    const point = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1))
    return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : entity
  })
}

function getAttr(tag: string, attr: string): string {
  const m = tag.match(new RegExp(`(?:^|\\s)${attr}=(?:"([^"]*)"|'([^']*)')`))
  return m ? decodeXmlEntities(m[1] ?? m[2]) : ''
}

function getTagText(block: string, tagName: string): string {
  const m = block.match(new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`))
  return m ? decodeXmlEntities(m[1]) : ''
}

export function parseSvnStatusXml(xml: string): VcsFileStatus[] {
  const items: VcsFileStatus[] = []
  const entryRe = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g
  let m: RegExpExecArray | null
  while ((m = entryRe.exec(xml)) !== null) {
    const entryAttrs = m[1]
    const body = m[2]
    const relPath = normalizeRelPath(getAttr(entryAttrs, 'path'))
    if (!relPath) continue
    const wcStatusMatch = body.match(/<wc-status\b([^>]*)>/)
    const itemStatus = wcStatusMatch ? getAttr(wcStatusMatch[1], 'item') : ''
    if (!wcStatusMatch || !itemStatus || ['none', 'external', 'ignored'].includes(itemStatus) ||
        (itemStatus === 'normal' && getAttr(wcStatusMatch[1], 'props') !== 'modified')) continue
    let status: VcsFileStatus['status'] = 'modified'
    switch (itemStatus) {
      case 'added':
        status = 'added'
        break
      case 'deleted':
      case 'missing':
        status = 'deleted'
        break
      case 'unversioned':
        status = 'untracked'
        break
      case 'conflicted':
        status = 'conflicted'
        break
      case 'modified':
      case 'replaced':
      default:
        status = 'modified'
        break
    }
    const props = getAttr(wcStatusMatch[1], 'props')
    const unsafe = !['modified', 'missing', 'unversioned'].includes(itemStatus) ||
      (!!props && !['normal', 'none'].includes(props)) || getAttr(wcStatusMatch[1], 'tree-conflicted') === 'true'
    items.push({ relPath, status, ...(unsafe ? { discardBlocked: true } : {}) })
  }
  return items
}

export function parseSvnLogXml(xml: string): VcsCommit[] {
  const commits: VcsCommit[] = []
  const entryRe = /<logentry\b([^>]*)>([\s\S]*?)<\/logentry>/g
  let m: RegExpExecArray | null
  while ((m = entryRe.exec(xml)) !== null) {
    const rev = getAttr(m[1], 'revision')
    const body = m[2]
    const author = getTagText(body, 'author')
    const date = getTagText(body, 'date')
    const message = getTagText(body, 'msg').trim()
    const files: string[] = []
    const pathRe = /<path\b[^>]*>([\s\S]*?)<\/path>/g
    let pm: RegExpExecArray | null
    while ((pm = pathRe.exec(body)) !== null) {
      files.push(normalizeRelPath(decodeXmlEntities(pm[1].trim())))
    }
    commits.push({
      rev,
      shortRev: `r${rev}`,
      author,
      date,
      message,
      files: files.length > 0 ? files : undefined
    })
  }
  return commits
}

export function parseSvnBlameXml(xml: string, fileContent: string): VcsBlameLine[] {
  const fileLines = fileContent.split(/\r\n|\n/)
  const result: VcsBlameLine[] = []
  const entryRe = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g
  let m: RegExpExecArray | null
  while ((m = entryRe.exec(xml)) !== null) {
    const lineNo = Number.parseInt(getAttr(m[1], 'line-number'), 10)
    const body = m[2]
    const commitMatch = body.match(/<commit\b([^>]*)>([\s\S]*?)<\/commit>/)
    const rev = commitMatch ? getAttr(commitMatch[1], 'revision') : ''
    const author = commitMatch ? getTagText(commitMatch[2], 'author') : ''
    const date = commitMatch ? getTagText(commitMatch[2], 'date').slice(0, 10) : ''
    result.push({
      lineNumber: Number.isFinite(lineNo) ? lineNo : result.length + 1,
      rev: rev ? `r${rev}` : '',
      author,
      date,
      content: fileLines[(Number.isFinite(lineNo) ? lineNo : result.length + 1) - 1] ?? ''
    })
  }
  return result
}

export function extractSvnBranchLabel(relativePath: string): string | null {
  const parts = normalizeRelPath(relativePath).split('/').filter(Boolean)
  if (parts.length === 0) return null
  if (parts[0] === 'trunk') return 'trunk'
  if ((parts[0] === 'branches' || parts[0] === 'tags') && parts[1]) {
    return `${parts[0]}/${parts[1]}`
  }
  return parts[0]
}

export class SvnProvider implements IVcsProvider {
  public readonly kind = 'svn' as const

  constructor(
    private readonly getSvnExecutable: () => string,
    private readonly runner: SvnRunner = defaultSvnRunner
  ) {}

  async getStatus(repoPath: string): Promise<VcsFileStatus[]> {
    // Invariant #7: Always use --xml for UTF-8 safe parsing on Windows
    const res = await this.runner(this.getSvnExecutable(), repoPath, ['status', '--xml'])
    if (res.exitCode !== 0) {
      throw new Error(`svn status failed: ${res.stderr.trim()}`)
    }
    return parseSvnStatusXml(res.stdout.toString('utf8'))
  }

  private localTarget(relPath: string): string {
    const normalized = normalizeRelPath(relPath)
    return normalized.includes('@') ? `${normalized}@` : normalized
  }

  async baseSize(root: string, rel: string): Promise<number | null> {
    const target = this.localTarget(rel)
    const executable = this.getSvnExecutable()
    const info = await this.runner(executable, root, ['info', '--xml', '--', target])
    if (info.exitCode !== 0) return null
    const xml = info.stdout.toString('utf8')
    const wcRoot = getTagText(xml, 'wcroot-abspath')
    const checksum = getTagText(xml, 'checksum')
    if (wcRoot && /^[a-f0-9]{40}$/.test(checksum)) {
      const pristine = path.join(wcRoot, '.svn', 'pristine', checksum.slice(0, 2), checksum + '.svn-base')
      const stat = fs.statSync(pristine, { throwIfNoEntry: false })
      if (stat?.isFile()) return stat.size
    }
    // Newer working copies can omit pristine blobs; request repository metadata, not svn cat.
    const size = await this.runner(executable, root, ['info', '-r', 'BASE', '--show-item', 'repos-size', '--', target])
    const value = size.stdout.toString().trim()
    if (size.exitCode === 0 && /^\d+$/.test(value)) return Number(value)
    return null
  }

  async getFileBaseContent(
    repoPath: string,
    relPath: string,
    rev = 'BASE'
  ): Promise<Buffer | null> {
    const target = this.localTarget(relPath)
    const res = await this.runner(this.getSvnExecutable(), repoPath, [
      'cat',
      '-r',
      rev,
      '--',
      target
    ])
    if (res.exitCode !== 0) return null
    return res.stdout
  }

  async getLog(
    repoPath: string,
    opts: { limit: number; filePath?: string; offset?: number }
  ): Promise<VcsCommit[]> {
    const offset = Math.max(0, opts.offset ?? 0)
    const limit = Math.max(1, opts.limit)
    const args = ['log', '--xml', '-v', '-l', String(offset + limit)]
    if (opts.filePath) {
      args.push('--', this.localTarget(opts.filePath))
    }
    const res = await this.runner(this.getSvnExecutable(), repoPath, args)
    if (res.exitCode !== 0) return []
    const all = parseSvnLogXml(res.stdout.toString('utf8'))
    return all.slice(offset, offset + limit)
  }

  private async getRepoRelativePrefix(repoPath: string): Promise<string | null> {
    const infoRes = await this.runner(this.getSvnExecutable(), repoPath, ['info', '--xml'])
    if (infoRes.exitCode !== 0) return null
    const xml = infoRes.stdout.toString('utf8')
    const relUrlRaw = getTagText(xml, 'relative-url').trim()
    let decoded = relUrlRaw
    try {
      decoded = decodeURIComponent(relUrlRaw)
    } catch {
      // keep raw if malformed
    }
    // e.g. "^/trunk/client" -> "trunk/client"
    return normalizeRelPath(decoded.replace(/^\^\/?/, ''))
  }

  async getBranch(repoPath: string): Promise<string | null> {
    const prefix = await this.getRepoRelativePrefix(repoPath)
    if (!prefix) return null
    return extractSvnBranchLabel(prefix)
  }

  async getCommitDiff(repoPath: string, rev: string): Promise<VcsFileDiff[]> {
    const cleanRev = rev.replace(/^r/i, '')
    const numRev = Number.parseInt(cleanRev, 10)
    const [logRes, repoPrefix] = await Promise.all([
      this.runner(this.getSvnExecutable(), repoPath, ['log', '--xml', '-v', '-r', cleanRev]),
      this.getRepoRelativePrefix(repoPath)
    ])
    if (logRes.exitCode !== 0 || repoPrefix === null) return []

    const xml = logRes.stdout.toString('utf8')
    const pathRe = /<path\b([^>]*)>([\s\S]*?)<\/path>/g
    const diffs: VcsFileDiff[] = []
    let m: RegExpExecArray | null
    while ((m = pathRe.exec(xml)) !== null) {
      const action = getAttr(m[1], 'action')
      const repoPathRaw = normalizeRelPath(decodeXmlEntities(m[2].trim()))
      if (!repoPathRaw) continue

      let wcRelPath = repoPathRaw
      if (repoPrefix) {
        if (repoPathRaw === repoPrefix) continue
        if (repoPathRaw.startsWith(`${repoPrefix}/`)) {
          wcRelPath = repoPathRaw.slice(repoPrefix.length + 1)
        } else {
          // Path is outside this subdirectory working copy
          continue
        }
      }

      const status: VcsFileDiff['status'] =
        action === 'A' ? 'added' : action === 'D' ? 'deleted' : 'modified'
      const prevRev = Number.isFinite(numRev) && numRev > 1 ? String(numRev - 1) : ''
      const [oldBuf, newBuf] = await Promise.all([
        status === 'added' || !prevRev
          ? Promise.resolve(null)
          : this.getFileBaseContent(repoPath, wcRelPath, prevRev),
        status === 'deleted'
          ? Promise.resolve(null)
          : this.getFileBaseContent(repoPath, wcRelPath, cleanRev)
      ])
      diffs.push({
        relPath: wcRelPath,
        status,
        oldContent: oldBuf ? oldBuf.toString('utf8') : '',
        newContent: newBuf ? newBuf.toString('utf8') : ''
      })
    }
    return diffs
  }

  async getBlame(repoPath: string, relPath: string): Promise<VcsBlameLine[]> {
    const target = this.localTarget(relPath)
    const res = await this.runner(this.getSvnExecutable(), repoPath, [
      'blame',
      '--xml',
      '--',
      target
    ])
    if (res.exitCode !== 0) return []
    const abs = resolveSafeProjectPath(repoPath, relPath)
    const content = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''
    return parseSvnBlameXml(res.stdout.toString('utf8'), content)
  }

  async revertFile(repoPath: string, relPath: string): Promise<void> {
    const { absPath: abs, relPath: normalized } = resolveProjectFile(repoPath, relPath)
    const statuses = await this.getStatus(repoPath)
    const entry = statuses.find((s) => s.relPath === normalized)
    if (!entry) {
      throw new Error(`无法确认文件 SVN 状态，已停止 Discard：${normalized}`)
    }

    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      throw new Error(`为防止误删目录，暂不支持对目录执行安全 Discard：${normalized}`)
    }

    if (entry.status === 'untracked') {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        fs.unlinkSync(abs)
      }
      return
    }

    if (entry.discardBlocked) throw new Error('SVN 调度或属性改动无法无损恢复，已停止 Discard')

    // Versioned file: strictly run svn revert and NEVER delete on non-zero exit
    const res = await this.runner(this.getSvnExecutable(), repoPath, ['revert', '--', this.localTarget(normalized)])
    if (res.exitCode !== 0) {
      throw new Error(`svn revert 失败，已停止 Discard（未删任何文件）：${res.stderr.trim()}`)
    }
  }

  async commit(repoPath: string, files: string[], message: string): Promise<string> {
    if (!message.trim()) throw new Error('Commit message cannot be empty')
    if (files.length === 0) throw new Error('No files selected for commit')
    const targets = files.map((f) => this.localTarget(f))
    const res = await this.runner(this.getSvnExecutable(), repoPath, [
      'commit',
      '-m',
      message.trim(),
      '--',
      ...targets
    ])
    if (res.exitCode !== 0) {
      throw new Error(`svn commit failed: ${res.stderr.trim()}`)
    }
    const out = res.stdout.toString('utf8')
    const revMatch = out.match(/Committed revision (\d+)/i)
    return revMatch ? `r${revMatch[1]}` : out.trim()
  }
}

export function isSvnRepo(rootPath: string): boolean {
  let cur = path.resolve(rootPath)
  for (let i = 0; i <= 64; i++) {
    if (fs.existsSync(path.join(cur, '.svn'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

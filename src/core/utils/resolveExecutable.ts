import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface ResolvedExecutable {
  command: string
  argsPrefix: string[]
  resolvedPath: string
}

const resolvedCache = new Map<string, string>()
const missingCache = new Map<string, number>()
const MISSING_CACHE_TTL_MS = 30_000

export function clearResolvedExecutableCache(): void {
  resolvedCache.clear()
  missingCache.clear()
}

/**
 * Resolve bare CLI executable names strictly outside the user's project cwd (from Windows SystemRoot)
 * so a malicious script/binary inside an untrusted repo directory can never shadow agy/codex/git/svn.
 */
export function resolveTrustedExecutable(command: string): ResolvedExecutable {
  const trimmed = command.trim()
  if (!trimmed) {
    throw new Error('Executable name cannot be empty')
  }

  // If explicit path is provided, never go through shell lookup
  if (trimmed.includes('\\') || trimmed.includes('/') || path.isAbsolute(trimmed)) {
    const resolvedPath = path.resolve(trimmed)
    return buildSpawnSpec(resolvedPath)
  }

  if (process.platform !== 'win32') {
    return { command: trimmed, argsPrefix: [], resolvedPath: trimmed }
  }

  // Reject shell metacharacters in bare command names
  if (/[&|<>^%!"'`$;]/.test(trimmed)) {
    throw new Error(`Unsafe executable name: ${trimmed}`)
  }

  const cacheKey = trimmed.toLowerCase()
  const cached = resolvedCache.get(cacheKey)
  if (cached && fs.existsSync(cached)) {
    return buildSpawnSpec(cached)
  }
  const missingUntil = missingCache.get(cacheKey)
  if (missingUntil !== undefined && Date.now() < missingUntil) {
    throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
  }

  const safeCwd = process.env.SystemRoot || 'C:\\Windows'
  try {
    const out = execFileSync('where.exe', [trimmed], {
      cwd: safeCwd,
      windowsHide: true,
      encoding: 'utf8'
    })
    const candidates = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && fs.existsSync(l))

    // Prefer native .exe over .cmd/.bat shims
    const preferred =
      candidates.find((c) => /\.exe$/i.test(c)) ??
      candidates.find((c) => /\.(cmd|bat)$/i.test(c)) ??
      candidates[0]

    if (preferred) {
      missingCache.delete(cacheKey)
      resolvedCache.set(cacheKey, preferred)
      return buildSpawnSpec(preferred)
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('批处理')) throw err
    // Not found in PATH
  }

  missingCache.set(cacheKey, Date.now() + MISSING_CACHE_TTL_MS)
  throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
}

function resolveShimEntry(dir: string, entry: string): string {
  const file = path.resolve(dir, entry)
  const rel = path.relative(dir, file)
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw new Error('批处理入口不在启动器目录内')
  return file
}

function buildSpawnSpec(resolvedPath: string): ResolvedExecutable {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const native = resolvedPath.replace(/\.(cmd|bat)$/i, '.exe')
    if (fs.statSync(native, { throwIfNoEntry: false })?.isFile()) {
      return { command: native, argsPrefix: [], resolvedPath }
    }
    if (!fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) throw new Error(`找不到批处理启动器：${resolvedPath}`)
    const shim = fs.readFileSync(resolvedPath, 'utf8')
    const entry = shim.match(/(?:^|&)\s*@?(?:"(?:%_prog%|(?:%dp0%|%~dp0)[\\/]?node(?:\.exe)?|node(?:\.exe)?)"|node(?:\.exe)?)\s+"(?:%dp0%|%~dp0)[\\/]?([^"%<>|&\r\n]+?\.(?:cjs|mjs|js))"\s+%\*\s*$/im)
    if (entry) {
      const dir = path.dirname(resolvedPath)
      const script = resolveShimEntry(dir, entry[1])
      const localNode = path.join(dir, 'node.exe')
      const nodeExe = fs.existsSync(localNode) ? localNode : resolveTrustedExecutable('node.exe').command
      if (path.extname(nodeExe).toLowerCase() === '.exe' && fs.statSync(script, { throwIfNoEntry: false })?.isFile()) {
        return { command: nodeExe, argsPrefix: [script], resolvedPath }
      }
    }
    throw new Error(`无法安全解析批处理启动器，请指定原生 .exe：${resolvedPath}`)
  }
  return {
    command: resolvedPath,
    argsPrefix: [],
    resolvedPath
  }
}

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { pathExists, safeStat } from './asyncFs'

const execFileAsync = promisify(execFile)

export interface ResolvedExecutable {
  command: string
  argsPrefix: string[]
  resolvedPath: string
}

export interface ResolveExecutableOptions {
  timeoutMs?: number
  signal?: AbortSignal
  execWhere?: (
    command: string,
    opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }
  ) => Promise<string>
}

const resolvedCache = new Map<string, string>()
const missingCache = new Map<string, number>()
const inflightLookups = new Map<string, Promise<ResolvedExecutable>>()
const MISSING_CACHE_TTL_MS = 30_000
export const DEFAULT_EXECUTABLE_RESOLVE_TIMEOUT_MS = 4_000

const SHIM_ENTRY_REGEX =
  /(?:^|&)\s*@?(?:"(?:%_prog%|(?:%dp0%|%~dp0)[\\/]?node(?:\.exe)?|node(?:\.exe)?)"|node(?:\.exe)?)\s+"(?:%dp0%|%~dp0)[\\/]?([^"%<>|&\r\n]+?\.(?:cjs|mjs|js))"\s+%\*\s*$/im

const INDIRECT_NODE_SHIM_INVOKE_REGEX =
  /^\s*"%NODE_EXE%"\s+"%([A-Za-z_][A-Za-z0-9_]*)%"\s+%\*\s*$/im

function extractNodeShimEntry(shim: string): string | null {
  const direct = shim.match(SHIM_ENTRY_REGEX)
  if (direct?.[1]) return direct[1]

  // Recognize official Windows Node.js npm.cmd / npx.cmd shims that bind a local
  // `%~dp0\...\*.js` script to an uppercase variable and invoke `"%NODE_EXE%" "%VAR%" %*`.
  const indirectInvoke = shim.match(INDIRECT_NODE_SHIM_INVOKE_REGEX)
  if (!indirectInvoke?.[1]) return null
  const varName = indirectInvoke[1]
  const assignRe = new RegExp(
    `^\\s*SET\\s+"${varName}=%~dp0[\\\\/]?([^"%<>|&\\r\\n]+?\\.(?:cjs|mjs|js))"\\s*$`,
    'im'
  )
  const assigned = shim.match(assignRe)
  return assigned?.[1] ?? null
}

export function clearResolvedExecutableCache(): void {
  resolvedCache.clear()
  missingCache.clear()
  inflightLookups.clear()
}

function createAbortError(message = '可执行文件探测已取消'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown }
  return e.name === 'AbortError' || e.code === 'ABORT_ERR'
}

function isTimeoutLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { killed?: unknown; code?: unknown; signal?: unknown }
  return e.killed === true || e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM'
}

async function defaultExecWhere(
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }
): Promise<string> {
  if (opts.signal?.aborted) {
    throw createAbortError()
  }
  const { stdout } = await execFileAsync('where.exe', [command], {
    cwd: opts.cwd,
    windowsHide: true,
    encoding: 'utf8',
    timeout: opts.timeoutMs,
    signal: opts.signal
  })
  return stdout
}

function buildWindowsPathSearchList(command: string): string[] {
  const pathEnv = process.env.PATH || process.env.Path || ''
  const pathExtRaw = process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM'
  const exts = pathExtRaw
    .split(';')
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
  const hasExt = path.extname(command).length > 0
  const dirs = pathEnv
    .split(';')
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter((d) => d.length > 0)

  const candidates: string[] = []
  for (const dir of dirs) {
    if (hasExt) {
      candidates.push(path.join(dir, command))
      continue
    }
    for (const ext of exts) {
      candidates.push(path.join(dir, `${command}${ext}`))
    }
  }
  return candidates
}

function resolveWindowsPathCandidatesSync(command: string): string[] {
  const candidates: string[] = []
  for (const candidate of buildWindowsPathSearchList(command)) {
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      candidates.push(candidate)
    }
  }
  return candidates
}

async function resolveWindowsPathCandidatesAsync(
  command: string,
  signal?: AbortSignal
): Promise<string[]> {
  const candidates: string[] = []
  for (const candidate of buildWindowsPathSearchList(command)) {
    if (signal?.aborted) {
      throw createAbortError()
    }
    const st = await safeStat(candidate)
    if (st?.isFile()) {
      candidates.push(candidate)
    }
  }
  return candidates
}

function pickPreferredCandidate(candidates: string[]): string | undefined {
  return (
    candidates.find((c) => /\.exe$/i.test(c)) ??
    candidates.find((c) => /\.(cmd|bat)$/i.test(c)) ??
    candidates[0]
  )
}

function resolveShimEntry(dir: string, entry: string): string {
  const file = path.resolve(dir, entry)
  const rel = path.relative(dir, file)
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
    throw new Error('批处理入口不在启动器目录内')
  }
  return file
}

function buildSpawnSpecSync(resolvedPath: string): ResolvedExecutable {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const native = resolvedPath.replace(/\.(cmd|bat)$/i, '.exe')
    if (fs.statSync(native, { throwIfNoEntry: false })?.isFile()) {
      return { command: native, argsPrefix: [], resolvedPath }
    }
    if (!fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`找不到批处理启动器：${resolvedPath}`)
    }
    const shim = fs.readFileSync(resolvedPath, 'utf8')
    const entry = extractNodeShimEntry(shim)
    if (entry) {
      const dir = path.dirname(resolvedPath)
      const script = resolveShimEntry(dir, entry)
      const localNode = path.join(dir, 'node.exe')
      const nodeExe = fs.existsSync(localNode)
        ? localNode
        : resolveTrustedExecutable('node.exe').command
      if (
        path.extname(nodeExe).toLowerCase() === '.exe' &&
        fs.statSync(script, { throwIfNoEntry: false })?.isFile()
      ) {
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

async function buildSpawnSpecAsync(
  resolvedPath: string,
  options?: ResolveExecutableOptions
): Promise<ResolvedExecutable> {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const native = resolvedPath.replace(/\.(cmd|bat)$/i, '.exe')
    if ((await safeStat(native))?.isFile()) {
      return { command: native, argsPrefix: [], resolvedPath }
    }
    if (!(await safeStat(resolvedPath))?.isFile()) {
      throw new Error(`找不到批处理启动器：${resolvedPath}`)
    }
    const shim = await fs.promises.readFile(resolvedPath, 'utf8')
    const entry = extractNodeShimEntry(shim)
    if (entry) {
      const dir = path.dirname(resolvedPath)
      const script = resolveShimEntry(dir, entry)
      const localNode = path.join(dir, 'node.exe')
      const nodeExe = (await pathExists(localNode))
        ? localNode
        : (await resolveTrustedExecutableAsync('node.exe', options)).command
      if (
        path.extname(nodeExe).toLowerCase() === '.exe' &&
        (await safeStat(script))?.isFile()
      ) {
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

/**
 * Asynchronous, timeout-protected & cancellable executable resolver.
 * Uses async `where.exe` from Windows SystemRoot so untrusted repo directories can never shadow binaries
 * and never blocks the Electron main-process event loop.
 */
export async function resolveTrustedExecutableAsync(
  command: string,
  options?: ResolveExecutableOptions
): Promise<ResolvedExecutable> {
  const trimmed = command.trim()
  if (!trimmed) {
    throw new Error('Executable name cannot be empty')
  }
  if (options?.signal?.aborted) {
    throw createAbortError()
  }

  // If explicit path is provided, never go through shell lookup
  if (trimmed.includes('\\') || trimmed.includes('/') || path.isAbsolute(trimmed)) {
    const resolvedPath = path.resolve(trimmed)
    return buildSpawnSpecAsync(resolvedPath, options)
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
  if (cached && (await pathExists(cached))) {
    return buildSpawnSpecAsync(cached, options)
  }
  const missingUntil = missingCache.get(cacheKey)
  if (missingUntil !== undefined && Date.now() < missingUntil) {
    throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
  }

  const canShareInflight = !options?.execWhere && !options?.signal
  if (canShareInflight) {
    const existing = inflightLookups.get(cacheKey)
    if (existing) return existing
  }

  const runLookup = async (): Promise<ResolvedExecutable> => {
    const timeoutMs = Math.max(50, options?.timeoutMs ?? DEFAULT_EXECUTABLE_RESOLVE_TIMEOUT_MS)

    // Primary Windows lookup: scan UTF-16 PATH + PATHEXT natively to avoid OEM/CP936 encoding
    // mangling from `where.exe` when PATH contains Chinese/non-ASCII characters.
    if (!options?.execWhere) {
      const directCandidates = await resolveWindowsPathCandidatesAsync(trimmed, options?.signal)
      const directPreferred = pickPreferredCandidate(directCandidates)
      if (directPreferred) {
        missingCache.delete(cacheKey)
        resolvedCache.set(cacheKey, directPreferred)
        return buildSpawnSpecAsync(directPreferred, options)
      }
    }

    const safeCwd = process.env.SystemRoot || 'C:\\Windows'
    const execWhere = options?.execWhere ?? defaultExecWhere

    let out: string
    try {
      out = await execWhere(trimmed, {
        cwd: safeCwd,
        timeoutMs,
        signal: options?.signal
      })
    } catch (err) {
      if (options?.signal?.aborted || isAbortLikeError(err)) {
        throw createAbortError()
      }
      if (isTimeoutLikeError(err)) {
        throw new Error(`探测可执行文件超时（${timeoutMs}ms）：${trimmed}`)
      }
      missingCache.set(cacheKey, Date.now() + MISSING_CACHE_TTL_MS)
      throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
    }

    const rawCandidates = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)

    const existingCandidates: string[] = []
    for (const candidate of rawCandidates) {
      if (await pathExists(candidate)) {
        existingCandidates.push(candidate)
      }
    }

    const preferred = pickPreferredCandidate(existingCandidates)
    if (preferred) {
      missingCache.delete(cacheKey)
      resolvedCache.set(cacheKey, preferred)
      return buildSpawnSpecAsync(preferred, options)
    }

    missingCache.set(cacheKey, Date.now() + MISSING_CACHE_TTL_MS)
    throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
  }

  const promise = runLookup()
  if (canShareInflight) {
    inflightLookups.set(cacheKey, promise)
    try {
      return await promise
    } finally {
      if (inflightLookups.get(cacheKey) === promise) {
        inflightLookups.delete(cacheKey)
      }
    }
  }
  return promise
}

export async function prewarmTrustedExecutables(
  commands: readonly string[],
  options?: ResolveExecutableOptions
): Promise<void> {
  await Promise.allSettled(
    commands.map((cmd) => resolveTrustedExecutableAsync(cmd, options))
  )
}

/**
 * Synchronous compatibility resolver (never spawns synchronous subprocesses; uses warm cache or pure PATH lookup).
 * Prefer `resolveTrustedExecutableAsync` in all async call paths.
 */
export function resolveTrustedExecutable(command: string): ResolvedExecutable {
  const trimmed = command.trim()
  if (!trimmed) {
    throw new Error('Executable name cannot be empty')
  }

  if (trimmed.includes('\\') || trimmed.includes('/') || path.isAbsolute(trimmed)) {
    const resolvedPath = path.resolve(trimmed)
    return buildSpawnSpecSync(resolvedPath)
  }

  if (process.platform !== 'win32') {
    return { command: trimmed, argsPrefix: [], resolvedPath: trimmed }
  }

  if (/[&|<>^%!"'`$;]/.test(trimmed)) {
    throw new Error(`Unsafe executable name: ${trimmed}`)
  }

  const cacheKey = trimmed.toLowerCase()
  const cached = resolvedCache.get(cacheKey)
  if (cached && fs.existsSync(cached)) {
    return buildSpawnSpecSync(cached)
  }
  const missingUntil = missingCache.get(cacheKey)
  if (missingUntil !== undefined && Date.now() < missingUntil) {
    throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
  }

  const candidates = resolveWindowsPathCandidatesSync(trimmed)
  const preferred = pickPreferredCandidate(candidates)
  if (preferred) {
    missingCache.delete(cacheKey)
    resolvedCache.set(cacheKey, preferred)
    return buildSpawnSpecSync(preferred)
  }

  missingCache.set(cacheKey, Date.now() + MISSING_CACHE_TTL_MS)
  throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
}

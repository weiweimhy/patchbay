import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface ResolvedExecutable {
  command: string
  argsPrefix: string[]
  resolvedPath: string
}

const resolvedCache = new Map<string, string>()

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

  const cached = resolvedCache.get(trimmed.toLowerCase())
  if (cached && fs.existsSync(cached)) {
    return buildSpawnSpec(cached)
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
      resolvedCache.set(trimmed.toLowerCase(), preferred)
      return buildSpawnSpec(preferred)
    }
  } catch {
    // Not found in PATH
  }

  throw new Error(`未在系统 PATH 中找到可信可执行文件：${trimmed}`)
}

function buildSpawnSpec(resolvedPath: string): ResolvedExecutable {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'
    return {
      command: comspec,
      argsPrefix: ['/d', '/s', '/c', resolvedPath],
      resolvedPath
    }
  }
  return {
    command: resolvedPath,
    argsPrefix: [],
    resolvedPath
  }
}

import fs from 'node:fs'
import { isSafeExternalUrl } from '@core/plugins/PluginService'
import { isCredentialBlacklistedPath } from '@core/security/credentialPaths'

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

const FATAL_ERROR_REDACT_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[REDACTED]'
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]'
  },
  {
    pattern:
      /("(?:api[_-]?key|access[_-]?token|auth[_-]?token|pairing[_-]?token|token|secret|password|cookie)"\s*:\s*")[^"]*(")/gi,
    replacement: '$1[REDACTED]$2'
  },
  {
    pattern:
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|pairing[_-]?token|secret|password|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;'"`]+)/gi,
    replacement: '$1=[REDACTED]'
  }
]

/**
 * Production Content-Security-Policy for Patchbay's own renderer BrowserWindows.
 * Allows local bundle scripts/styles, data:/blob:/https: image previews, and
 * loopback or HTTPS/WSS gateway connections while blocking eval, plugins, and remote scripts.
 */
export const PRODUCTION_RENDERER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ')

export interface HeadersReceivedDetailsLike {
  url?: string
  responseHeaders?: Record<string, string[]>
}

export interface WebRequestLike {
  onHeadersReceived(
    listener:
      | ((
          details: HeadersReceivedDetailsLike,
          callback: (response: { responseHeaders?: Record<string, string[]> }) => void
        ) => void)
      | null
  ): void
}

export interface DefaultSessionLike {
  webRequest: WebRequestLike
}

export function applyProductionCspHeaders(
  responseHeaders: Record<string, string[]> | undefined,
  csp: string = PRODUCTION_RENDERER_CSP
): Record<string, string[]> {
  const next: Record<string, string[]> = {}
  if (responseHeaders) {
    for (const [key, value] of Object.entries(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') continue
      next[key] = value
    }
  }
  next['Content-Security-Policy'] = [csp]
  return next
}

export function installProductionRendererCsp(
  targetSession: DefaultSessionLike,
  isDevMode: boolean,
  csp: string = PRODUCTION_RENDERER_CSP
): boolean {
  if (isDevMode) return false
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: applyProductionCspHeaders(details.responseHeaders, csp)
    })
  })
  return true
}

const BLOCKED_LOCAL_OPEN_EXECUTABLE_EXTS = new Set([
  '.exe',
  '.msi',
  '.msp',
  '.msix',
  '.appx',
  '.appxbundle',
  '.msixbundle',
  '.com',
  '.scr',
  '.pif',
  '.cpl',
  '.hta',
  '.lnk',
  '.url',
  '.reg',
  '.dll',
  '.sys',
  '.drv',
  '.ocx',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.ps1xml',
  '.psc1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.jar',
  '.msc',
  '.chm',
  '.inf',
  '.scf',
  '.settingcontent-ms',
  '.library-ms',
  '.search-ms',
  '.gadget',
  '.app',
  '.command',
  '.action',
  '.workflow',
  '.appref-ms',
  '.diagcab',
  '.application',
  '.py',
  '.pyw',
  '.sh',
  '.iso',
  '.img',
  '.vhd',
  '.vhdx',
  '.website'
])

function isUncOrDeviceNetworkPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  return (
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    /^\\\?\?\\UNC\\/i.test(trimmed) ||
    /^\\\\\?\\UNC\\/i.test(trimmed)
  )
}

/**
 * Prevents `shell.openPath` from directly executing binaries, installers, shortcuts,
 * or OS script launchers when a user clicks a local file path. Callers fall back to
 * `shell.showItemInFolder` for these extensions instead.
 */
export function isBlockedLocalOpenExecutable(absPath: string): boolean {
  const trimmed = absPath.trim()
  if (trimmed.replace(/^[a-z]:/i, '').includes(':')) {
    return true
  }
  const cleaned = trimmed.replace(/[.\s]+$/g, '').toLowerCase()
  const dotIdx = cleaned.lastIndexOf('.')
  if (dotIdx <= 0) return false
  const slashIdx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  if (dotIdx < slashIdx) return false
  return BLOCKED_LOCAL_OPEN_EXECUTABLE_EXTS.has(cleaned.slice(dotIdx))
}

export type LocalOpenTargetDecision =
  | { ok: true; mode: 'open' | 'reveal'; absPath: string; targetPath: string }
  | { ok: false; error: string }

/**
 * Validates a local path asynchronously before Electron calls `shell.openPath` / `showItemInFolder`:
 * blocks blacklisted credential paths (lexically and after symlink resolution) and forces reveal
 * in folder when either the link or its canonical target is an executable/launcher.
 */
export async function resolveLocalOpenTargetDecision(
  absPath: string,
  opts?: { revealInFolder?: boolean }
): Promise<LocalOpenTargetDecision> {
  if (isUncOrDeviceNetworkPath(absPath)) {
    return { ok: false, error: '已阻止访问远程网络 (UNC) 路径' }
  }
  if (isCredentialBlacklistedPath(absPath)) {
    return { ok: false, error: `已阻止访问敏感凭证路径：${absPath}` }
  }

  let lstat: fs.Stats
  try {
    lstat = await fs.promises.lstat(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, error: `目标不存在：${absPath}` }
    }
    return {
      ok: false,
      error: `无法访问目标路径：${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (lstat.isSymbolicLink()) {
    let linkTarget: string
    try {
      linkTarget = await fs.promises.readlink(absPath)
    } catch (err) {
      return {
        ok: false,
        error: `读取符号链接目标失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
    if (isUncOrDeviceNetworkPath(linkTarget)) {
      return { ok: false, error: '已阻止访问指向远程网络 (UNC) 的符号链接' }
    }
  }

  let realPath: string
  try {
    realPath = await fs.promises.realpath(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, error: `目标不存在：${absPath}` }
    }
    return {
      ok: false,
      error: `解析目标路径失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (isUncOrDeviceNetworkPath(realPath)) {
    return { ok: false, error: '已阻止访问远程网络 (UNC) 路径' }
  }

  if (isCredentialBlacklistedPath(realPath)) {
    return { ok: false, error: `已阻止访问敏感凭证路径：${absPath}` }
  }

  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(realPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, error: `目标不存在：${absPath}` }
    }
    return {
      ok: false,
      error: `读取目标状态失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  const isExec =
    !stat.isDirectory() &&
    (isBlockedLocalOpenExecutable(absPath) ||
      isBlockedLocalOpenExecutable(realPath) ||
      (lstat.isSymbolicLink() && isBlockedLocalOpenExecutable(realPath)))
  const mustReveal = opts?.revealInFolder === true || isExec
  return {
    ok: true,
    mode: mustReveal ? 'reveal' : 'open',
    absPath,
    targetPath: mustReveal ? absPath : realPath
  }
}

/**
 * Strict URL allowlist for IPC `openExternalUrl` (http/https only, no control chars, valid host).
 */
export function normalizeSafeExternalHttpUrl(rawUrl: string): string | null {
  if (!isSafeExternalUrl(rawUrl)) return null
  try {
    return new URL(rawUrl.trim()).toString()
  } catch {
    return null
  }
}

/**
 * Strict URL allowlist for Electron host window `setWindowOpenHandler` (http/https/mailto).
 */
export function isSafeWindowOpenUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null

  const httpUrl = normalizeSafeExternalHttpUrl(trimmed)
  if (httpUrl) return httpUrl

  if (/^mailto:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol.toLowerCase() !== 'mailto:') return null
      if (!parsed.pathname.trim()) return null
      return parsed.toString()
    } catch {
      return null
    }
  }

  return null
}

/**
 * Produces a credential-redacted, bounded summary of a fatal main-process error.
 */
export function sanitizeFatalMainError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message || err.name || '未知错误'
      : typeof err === 'string'
        ? err
        : String(err ?? '未知错误')

  let sanitized = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim()
  for (const rule of FATAL_ERROR_REDACT_PATTERNS) {
    sanitized = sanitized.replace(rule.pattern, rule.replacement)
  }
  if (!sanitized) return '未知错误'
  return sanitized.length > 600 ? `${sanitized.slice(0, 600)}…` : sanitized
}

export interface ProcessEventTargetLike {
  on(event: 'uncaughtException', listener: (err: unknown) => void): unknown
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown
  removeListener?(event: 'uncaughtException', listener: (err: unknown) => void): unknown
  removeListener?(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown
}

export interface MainProcessErrorGuardDeps {
  processTarget?: ProcessEventTargetLike
  cleanupSync: () => void
  exitProcess: (code: number) => void
  showErrorBox?: (title: string, content: string) => void
  logError?: (message: string) => void
}

export interface MainProcessErrorGuardHandle {
  handleStartupFailure: (err: unknown) => void
  dispose: () => void
}

/**
 * Installs uncaughtException / unhandledRejection guards and provides a single
 * idempotent startup-failure handler so fatal faults always release single-instance
 * locks, powerSaveBlocker, and child process trees cleanly.
 */
export function installMainProcessErrorGuards(
  deps: MainProcessErrorGuardDeps
): MainProcessErrorGuardHandle {
  const processTarget = deps.processTarget ?? process
  const logError = deps.logError ?? ((msg: string) => console.error(msg))
  let handlingFatal = false

  const terminateAfterFatal = (source: string, err: unknown, showDialog: boolean): void => {
    if (handlingFatal) return
    handlingFatal = true

    const safeDetail = sanitizeFatalMainError(err)
    try {
      logError(`[Patchbay Main] Fatal error (${source}): ${safeDetail}`)
    } catch {
      // ignore logger errors during fatal teardown
    }

    if (showDialog && deps.showErrorBox) {
      try {
        deps.showErrorBox(
          'Patchbay 启动失败',
          `应用初始化过程中发生致命错误，即将退出以释放资源：\n\n${safeDetail}`
        )
      } catch {
        // ignore dialog errors if Electron app is not ready
      }
    }

    try {
      deps.cleanupSync()
    } catch {
      // never throw during forced cleanup
    }

    deps.exitProcess(1)
  }

  const onUncaughtException = (err: unknown): void => {
    terminateAfterFatal('uncaughtException', err, false)
  }

  const onUnhandledRejection = (reason: unknown): void => {
    const safeDetail = sanitizeFatalMainError(reason)
    try {
      logError(`[Patchbay Main] Unhandled promise rejection: ${safeDetail}`)
    } catch {
      // ignore logger errors
    }
  }

  processTarget.on('uncaughtException', onUncaughtException)
  processTarget.on('unhandledRejection', onUnhandledRejection)

  return {
    handleStartupFailure(err: unknown) {
      terminateAfterFatal('whenReady', err, true)
    },
    dispose() {
      processTarget.removeListener?.('uncaughtException', onUncaughtException)
      processTarget.removeListener?.('unhandledRejection', onUnhandledRejection)
    }
  }
}

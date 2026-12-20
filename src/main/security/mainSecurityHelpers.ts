import fs from 'node:fs'
import { isSafeExternalUrl } from '@core/plugins/PluginService'
import { isCredentialBlacklistedPath } from '@core/security/credentialPaths'
import {
  buildProductionMetaCsp,
  PRODUCTION_RENDERER_CSP,
  PRODUCTION_RENDERER_META_CSP
} from '@shared/rendererCsp'

export { buildProductionMetaCsp, PRODUCTION_RENDERER_CSP, PRODUCTION_RENDERER_META_CSP }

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

export interface DefaultSessionPermissionLike {
  setPermissionRequestHandler?: (
    handler:
      | ((
          webContents: unknown,
          permission: string,
          callback: (granted: boolean) => void,
          details?: unknown
        ) => void)
      | null
  ) => void
  setPermissionCheckHandler?: (
    handler:
      | ((
          webContents: unknown,
          permission: string,
          requestingOrigin: string,
          details?: unknown
        ) => boolean)
      | null
  ) => void
}

export const DEFAULT_SESSION_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'notifications'
])

export interface PermissionWebContentsLike {
  getURL?: () => string
}

export interface PermissionDetailsLike {
  requestingUrl?: string
  isMainFrame?: boolean
  embeddingOrigin?: string
  securityOrigin?: string
}

/**
 * Limits `webRequest.onHeadersReceived` CSP injection and defaultSession permission
 * grants strictly to local renderer documents (`file://`, `http://127.0.0.1`,
 * `http://localhost`) so external HTTPS origins are never trusted or mutated.
 */
export function isLocalRendererCspUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'file:') {
      return parsed.hostname === '' || parsed.hostname === 'localhost'
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function readNonEmptyOriginSignal(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function isLocalFileProtocolUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'file:' && (parsed.hostname === '' || parsed.hostname === 'localhost')
  } catch {
    return false
  }
}

/**
 * Validates that a permission request/check originates strictly from a local
 * main-frame renderer document (`file://`, `http://127.0.0.1`, `http://localhost`).
 * Subframes (`isMainFrame === false`), external origins, and missing origins fail closed.
 */
export function isLocalMainFramePermissionOrigin(params: {
  webContents?: unknown
  requestingOrigin?: string
  details?: unknown
}): { allowed: boolean; resolvedOrigin?: string } {
  const details =
    params.details && typeof params.details === 'object'
      ? (params.details as PermissionDetailsLike)
      : undefined
  const wc =
    params.webContents && typeof params.webContents === 'object'
      ? (params.webContents as PermissionWebContentsLike)
      : undefined

  let wcUrl: string | undefined
  if (typeof wc?.getURL === 'function') {
    try {
      wcUrl = readNonEmptyOriginSignal(wc.getURL())
    } catch {
      wcUrl = undefined
    }
  }

  const reqUrl = readNonEmptyOriginSignal(details?.requestingUrl)
  const reqOrigin = readNonEmptyOriginSignal(params.requestingOrigin)
  const embedOrigin = readNonEmptyOriginSignal(details?.embeddingOrigin)
  const secOrigin = readNonEmptyOriginSignal(details?.securityOrigin)
  const resolvedOrigin = reqOrigin ?? reqUrl ?? wcUrl ?? embedOrigin ?? secOrigin

  if (details?.isMainFrame === false) {
    return { allowed: false, resolvedOrigin }
  }

  const verifiedLocalSignals: string[] = []
  for (const urlCandidate of [wcUrl, reqUrl]) {
    if (!urlCandidate) continue
    if (!isLocalRendererCspUrl(urlCandidate)) {
      return { allowed: false, resolvedOrigin: urlCandidate }
    }
    verifiedLocalSignals.push(urlCandidate)
  }

  // Chromium/Electron may pass opaque `'null'` origin for local `file://` documents
  // while `details.requestingUrl` / `webContents.getURL()` confirms the `file://` main frame.
  const isLocalFileContext = isLocalFileProtocolUrl(reqUrl) || isLocalFileProtocolUrl(wcUrl)
  for (const originCandidate of [reqOrigin, embedOrigin, secOrigin]) {
    if (!originCandidate) continue
    if (originCandidate === 'null') {
      if (!isLocalFileContext) {
        return { allowed: false, resolvedOrigin: originCandidate }
      }
      continue
    }
    if (!isLocalRendererCspUrl(originCandidate)) {
      return { allowed: false, resolvedOrigin: originCandidate }
    }
    verifiedLocalSignals.push(originCandidate)
  }

  if (verifiedLocalSignals.length === 0) {
    return { allowed: false, resolvedOrigin }
  }

  return { allowed: true, resolvedOrigin: verifiedLocalSignals[0] }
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
    if (!isLocalRendererCspUrl(details.url)) {
      callback({ responseHeaders: details.responseHeaders })
      return
    }
    callback({
      responseHeaders: applyProductionCspHeaders(details.responseHeaders, csp)
    })
  })
  return true
}

export function isAllowedDefaultSessionPermission(
  permission: string,
  allowedPermissions: ReadonlySet<string> = DEFAULT_SESSION_ALLOWED_PERMISSIONS
): boolean {
  return typeof permission === 'string' && allowedPermissions.has(permission)
}

/**
 * Installs default-deny permission request and check handlers on Electron's
 * `session.defaultSession`, allowing only explicitly whitelisted desktop capabilities
 * (`clipboard-read`, `clipboard-sanitized-write`, `notifications`) strictly for
 * verified local main-frame origins (`file://`, `http://127.0.0.1`, `http://localhost`).
 */
export function installDefaultSessionPermissionGuards(
  targetSession: DefaultSessionPermissionLike,
  options?: {
    allowedPermissions?: ReadonlySet<string>
    onDenied?: (permission: string, kind: 'request' | 'check', requestingOrigin?: string) => void
  }
): { requestHandlerInstalled: boolean; checkHandlerInstalled: boolean } {
  const allowed = options?.allowedPermissions ?? DEFAULT_SESSION_ALLOWED_PERMISSIONS
  let requestHandlerInstalled = false
  let checkHandlerInstalled = false

  if (typeof targetSession.setPermissionRequestHandler === 'function') {
    targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const originCheck = isLocalMainFramePermissionOrigin({ webContents, details })
      const granted =
        originCheck.allowed && isAllowedDefaultSessionPermission(permission, allowed)
      if (!granted) {
        options?.onDenied?.(permission, 'request', originCheck.resolvedOrigin)
      }
      callback(granted)
    })
    requestHandlerInstalled = true
  }

  if (typeof targetSession.setPermissionCheckHandler === 'function') {
    targetSession.setPermissionCheckHandler(
      (webContents, permission, requestingOrigin, details) => {
        const originCheck = isLocalMainFramePermissionOrigin({
          webContents,
          requestingOrigin,
          details
        })
        const granted =
          originCheck.allowed && isAllowedDefaultSessionPermission(permission, allowed)
        if (!granted) {
          options?.onDenied?.(permission, 'check', originCheck.resolvedOrigin)
        }
        return granted
      }
    )
    checkHandlerInstalled = true
  }

  return { requestHandlerInstalled, checkHandlerInstalled }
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

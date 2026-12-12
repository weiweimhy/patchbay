import type { Event as ElectronEvent, WebContents, WebPreferences } from 'electron'
import {
  buildPluginPartition,
  extractPluginIdFromPartition,
  isSafeExternalUrl,
  validateResolvedPluginUrl,
  type PluginSecurityDecision
} from '@core/plugins/PluginService'

export interface PreventableEventLike {
  preventDefault(): void
  url?: string
}

export interface WebPreferencesLike {
  preload?: string
  nodeIntegration?: boolean
  nodeIntegrationInWorker?: boolean
  nodeIntegrationInSubFrames?: boolean
  contextIsolation?: boolean
  sandbox?: boolean
  webSecurity?: boolean
  allowRunningInsecureContent?: boolean
  webviewTag?: boolean
  experimentalFeatures?: boolean
  partition?: string
  [key: string]: unknown
}

export interface GuestSessionLike {
  storagePath?: string | null
  getStoragePath?: () => string | null
  setPermissionRequestHandler?: (
    handler:
      | ((
          webContents: unknown,
          permission: string,
          callback: (permissionGranted: boolean) => void,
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

export interface GuestWebContentsLike {
  getURL?: () => string
  session?: GuestSessionLike
  partition?: string
  setWindowOpenHandler(
    handler: (details: { url: string }) => { action: 'deny' | 'allow' }
  ): void
  on(event: 'will-navigate', listener: (event: PreventableEventLike, url: string) => void): unknown
  on(
    event: 'will-redirect',
    listener: (event: PreventableEventLike, url?: string) => void
  ): unknown
  on(
    event: 'will-frame-navigate',
    listener: (event: PreventableEventLike, url?: string) => void
  ): unknown
  on(
    event: 'will-attach-webview',
    listener: (
      event: PreventableEventLike,
      webPreferences: WebPreferencesLike,
      params: Record<string, string>
    ) => void
  ): unknown
}

export interface HostWebContentsLike {
  on(
    event: 'will-attach-webview',
    listener: (
      event: PreventableEventLike,
      webPreferences: WebPreferencesLike,
      params: Record<string, string>
    ) => void
  ): unknown
  on(
    event: 'did-attach-webview',
    listener: (event: unknown, guestContents: GuestWebContentsLike) => void
  ): unknown
  removeListener?(event: string, listener: (...args: never[]) => void): unknown
}

export interface PluginSecurityGuardOptions {
  /**
   * Optional authorizer backed by PluginService.authorizeWebviewAttachment.
   * When omitted, falls back to strict partition format + URL allowlist validation.
   */
  authorizeAttachment?: (partition: string, src: string) => PluginSecurityDecision
  /**
   * Optional authorizer backed by PluginService.authorizeGuestNavigation.
   * When omitted, falls back to strict protocol allowlist + anti-escalation checks.
   */
  authorizeNavigation?: (
    currentUrl: string,
    targetUrl: string,
    partition?: string
  ) => PluginSecurityDecision
  /**
   * Optional resolver mapping a plugin partition (`persist:plugin-<id>`) to its Electron Session
   * for deterministic partition binding and permission denial hardening.
   */
  resolvePartitionSession?: (partition: string) => GuestSessionLike | null | undefined
  /**
   * Invoked when a guest webview triggers window.open / target="_blank" for a safe http(s) URL.
   * All popups are still strictly denied ({ action: 'deny' }) inside Electron.
   */
  onExternalLink?: (url: string) => void
  /** Optional clock provider for deterministic popup rate-limit testing. */
  now?: () => number
  /** Optional hook for diagnostics/auditing when an attachment, navigation, popup, or permission is blocked. */
  onBlocked?: (detail: {
    kind: 'attach' | 'navigate' | 'popup' | 'permission'
    url: string
    reason: string
  }) => void
}

const MAX_GUEST_POPUPS_PER_WINDOW = 3
const GUEST_POPUP_WINDOW_MS = 5000

const PARTITION_STORAGE_PATH_RE = /[\\/]Partitions[\\/]plugin-([a-zA-Z0-9_-]{1,80})[\\/]?$/i
const hardenedSessions = new WeakSet<object>()

/**
 * Installs default-deny permission handlers on a plugin partition Session so guests
 * cannot access camera/microphone/geolocation/notifications/clipboard-read/openExternal/etc.
 */
export function hardenPluginPartitionSession(
  guestSession: GuestSessionLike | null | undefined,
  options?: Pick<PluginSecurityGuardOptions, 'onBlocked'>
): void {
  if (!guestSession || typeof guestSession !== 'object') return
  if (hardenedSessions.has(guestSession)) return
  hardenedSessions.add(guestSession)

  if (typeof guestSession.setPermissionRequestHandler === 'function') {
    guestSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      options?.onBlocked?.({
        kind: 'permission',
        url: '',
        reason: `已拒绝插件敏感权限请求：${permission}`
      })
      callback(false)
    })
  }
  if (typeof guestSession.setPermissionCheckHandler === 'function') {
    guestSession.setPermissionCheckHandler(() => false)
  }
}

function inferPartitionFromGuest(
  guestContents: GuestWebContentsLike,
  sessionToPartition: WeakMap<object, string>
): string | undefined {
  if (guestContents.session && typeof guestContents.session === 'object') {
    const mapped = sessionToPartition.get(guestContents.session)
    if (mapped) return mapped
  }
  if (typeof guestContents.partition === 'string' && extractPluginIdFromPartition(guestContents.partition)) {
    return guestContents.partition.trim()
  }
  const rawStoragePath =
    typeof guestContents.session?.getStoragePath === 'function'
      ? guestContents.session.getStoragePath()
      : guestContents.session?.storagePath
  if (typeof rawStoragePath === 'string') {
    const match = PARTITION_STORAGE_PATH_RE.exec(rawStoragePath.trim())
    if (match?.[1]) {
      try {
        return buildPluginPartition(match[1])
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

/**
 * Applies mandatory hard sandbox flags and validates partition + src inside will-attach-webview.
 * Exported directly so unit tests can verify every hardening invariant without an Electron GUI.
 */
export function enforceWebviewAttachPolicy(
  event: PreventableEventLike,
  webPreferences: WebPreferencesLike,
  params: Record<string, string>,
  options?: PluginSecurityGuardOptions
): PluginSecurityDecision {
  // 1. Always strip any preload scripts unconditionally (even if later denied)
  delete webPreferences.preload
  delete webPreferences.preloadURL

  // 2. Always enforce strict Chromium sandbox isolation flags
  webPreferences.nodeIntegration = false
  webPreferences.nodeIntegrationInWorker = false
  webPreferences.nodeIntegrationInSubFrames = false
  webPreferences.contextIsolation = true
  webPreferences.sandbox = true
  webPreferences.webSecurity = true
  webPreferences.allowRunningInsecureContent = false
  webPreferences.webviewTag = false
  webPreferences.experimentalFeatures = false
  if ('enableRemoteModule' in webPreferences) {
    webPreferences.enableRemoteModule = false
  }

  const rawPartition = typeof params?.partition === 'string' ? params.partition.trim() : ''
  const rawSrc = typeof params?.src === 'string' ? params.src.trim() : ''

  // 3. Enforce dedicated per-plugin persistent partition
  const pluginId = extractPluginIdFromPartition(rawPartition)
  if (!pluginId) {
    event.preventDefault()
    const reason = `已拦截非法插件 partition：${rawPartition || '<empty>'}`
    options?.onBlocked?.({ kind: 'attach', url: rawSrc, reason })
    return { allowed: false, reason }
  }
  webPreferences.partition = rawPartition

  // 4. Enforce URL protocol allowlist (https://, http://localhost, http://127.0.0.1, local existing .html/.htm)
  if (!rawSrc) {
    event.preventDefault()
    const reason = '已拦截空 src 的插件 <webview> 挂载。'
    options?.onBlocked?.({ kind: 'attach', url: rawSrc, reason })
    return { allowed: false, pluginId, reason }
  }

  try {
    validateResolvedPluginUrl(rawSrc)
  } catch (err) {
    event.preventDefault()
    const reason = err instanceof Error ? err.message : String(err)
    options?.onBlocked?.({ kind: 'attach', url: rawSrc, reason })
    return { allowed: false, pluginId, reason }
  }

  // 5. Cross-check against registered enabled plugins when core authorizer is wired
  if (options?.authorizeAttachment) {
    const decision = options.authorizeAttachment(rawPartition, rawSrc)
    if (!decision.allowed) {
      event.preventDefault()
      const reason = decision.reason || '插件未通过注册与启用状态校验。'
      options.onBlocked?.({ kind: 'attach', url: rawSrc, reason })
      return { allowed: false, pluginId: decision.pluginId ?? pluginId, reason }
    }
  }

  return { allowed: true, pluginId }
}

function defaultAuthorizeNavigation(
  currentUrl: string,
  targetUrl: string,
  partition?: string
): PluginSecurityDecision {
  try {
    const target = validateResolvedPluginUrl(targetUrl)
    if (target.kind === 'local-html' && (!partition || !extractPluginIdFromPartition(partition))) {
      return { allowed: false, reason: '缺少合法插件 partition，禁止本地 file:// 导航。' }
    }
    if (currentUrl) {
      try {
        const currentParsed = new URL(currentUrl)
        const currentProto = currentParsed.protocol.toLowerCase()
        if ((currentProto === 'https:' || currentProto === 'http:') && target.kind === 'local-html') {
          return { allowed: false, reason: '禁止网络插件跳转至本地 file:// 资源。' }
        }
        if (currentProto === 'https:' && target.kind === 'http-localhost') {
          return { allowed: false, reason: '禁止 HTTPS 插件跳转至本机回环 HTTP 服务。' }
        }
        if (currentProto === 'file:' && target.kind === 'http-localhost') {
          return { allowed: false, reason: '禁止本地 HTML 插件跳转至本机回环 HTTP 服务。' }
        }
        if (currentProto === 'file:' && target.kind === 'https') {
          return { allowed: false, reason: '禁止本地 HTML 插件在容器内跳往外部 HTTPS 页面。' }
        }
        if (
          currentProto === 'https:' &&
          (target.kind !== 'https' ||
            new URL(target.resolvedEntryUrl).origin !== currentParsed.origin)
        ) {
          return { allowed: false, reason: 'HTTPS 插件仅允许在同源地址内导航。' }
        }
        if (
          currentProto === 'http:' &&
          (target.kind !== 'http-localhost' ||
            new URL(target.resolvedEntryUrl).origin !== currentParsed.origin)
        ) {
          return { allowed: false, reason: '本地回环 HTTP 插件仅允许同源导航。' }
        }
      } catch {
        // ignore unparseable currentUrl
      }
    }
    return { allowed: true }
  } catch (err) {
    return { allowed: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Attaches popup blocking (setWindowOpenHandler), navigation/redirect/subframe allowlist,
 * and nested webview blocking to a newly attached guest <webview> WebContents.
 */
export function attachGuestWebContentsGuard(
  guestContents: GuestWebContentsLike,
  options?: PluginSecurityGuardOptions & { partition?: string }
): void {
  // Defense-in-depth: harden the guest's session permissions if present
  hardenPluginPartitionSession(guestContents.session, options)

  // Always deny creating new Electron windows; safely delegate only http(s) links to OS browser (rate-limited per guest)
  const popupTimestamps: number[] = []
  guestContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      const now = options?.now ? options.now() : Date.now()
      while (popupTimestamps.length > 0 && now - popupTimestamps[0] >= GUEST_POPUP_WINDOW_MS) {
        popupTimestamps.shift()
      }
      if (popupTimestamps.length >= MAX_GUEST_POPUPS_PER_WINDOW) {
        options?.onBlocked?.({
          kind: 'popup',
          url,
          reason: `插件外链弹窗过于频繁（${GUEST_POPUP_WINDOW_MS / 1000}s 内超过 ${MAX_GUEST_POPUPS_PER_WINDOW} 次），已节流拦截。`
        })
      } else {
        popupTimestamps.push(now)
        options?.onExternalLink?.(new URL(url.trim()).toString())
      }
    } else {
      options?.onBlocked?.({
        kind: 'popup',
        url,
        reason: `已拦截非白名单协议外链弹窗：${url}`
      })
    }
    return { action: 'deny' }
  })

  const guardNavigation = (event: PreventableEventLike, rawUrl?: string): void => {
    const targetUrl =
      typeof rawUrl === 'string' && rawUrl.length > 0
        ? rawUrl
        : typeof event?.url === 'string'
          ? event.url
          : ''
    const currentUrl = guestContents.getURL ? guestContents.getURL() : ''
    const decision = options?.authorizeNavigation
      ? options.authorizeNavigation(currentUrl, targetUrl, options.partition)
      : defaultAuthorizeNavigation(currentUrl, targetUrl, options?.partition)

    if (!decision.allowed) {
      event.preventDefault()
      options?.onBlocked?.({
        kind: 'navigate',
        url: targetUrl,
        reason: decision.reason || '已拦截非法插件导航目标。'
      })
    }
  }

  // Block in-guest top-level navigations, HTTP redirects, and subframe navigations
  guestContents.on('will-navigate', (event, targetUrl) => {
    guardNavigation(event, targetUrl)
  })
  guestContents.on('will-redirect', (event, targetUrl) => {
    guardNavigation(event, targetUrl)
  })
  guestContents.on('will-frame-navigate', (event, targetUrl) => {
    guardNavigation(event, targetUrl)
  })

  // Defense-in-depth: never allow nested <webview> inside a plugin guest
  guestContents.on('will-attach-webview', (event) => {
    event.preventDefault()
    options?.onBlocked?.({
      kind: 'attach',
      url: '',
      reason: '禁止插件内嵌套挂载子 <webview>。'
    })
  })
}

/**
 * Installs Electron main-process hard sandbox interception on the host BrowserWindow WebContents.
 * Returns a cleanup callback to remove listeners.
 */
export function installPluginSecurityGuard(
  hostWebContents: WebContents | HostWebContentsLike,
  options?: PluginSecurityGuardOptions
): () => void {
  const pendingAttachments: Array<{ partition: string; src: string }> = []
  const sessionToPartition = new WeakMap<object, string>()

  const onWillAttachWebview = (
    event: ElectronEvent | PreventableEventLike,
    webPreferences: WebPreferences | WebPreferencesLike,
    params: Record<string, string>
  ): void => {
    const decision = enforceWebviewAttachPolicy(
      event,
      webPreferences as WebPreferencesLike,
      params,
      options
    )
    if (decision.allowed && params?.partition && params?.src) {
      const normalizedPartition = params.partition.trim()
      const normalizedSrc = params.src.trim()
      const partitionSession = options?.resolvePartitionSession?.(normalizedPartition)
      if (partitionSession && typeof partitionSession === 'object') {
        sessionToPartition.set(partitionSession, normalizedPartition)
        hardenPluginPartitionSession(partitionSession, options)
      }
      pendingAttachments.push({
        partition: normalizedPartition,
        src: normalizedSrc
      })
      // Keep queue bounded in case a webview attach is cancelled before did-attach-webview
      if (pendingAttachments.length > 32) {
        pendingAttachments.shift()
      }
    }
  }

  const onDidAttachWebview = (
    _event: unknown,
    guestContents: WebContents | GuestWebContentsLike
  ): void => {
    const guest = guestContents as GuestWebContentsLike
    const guestUrl = typeof guest.getURL === 'function' ? guest.getURL() : ''
    let matchedPartition = inferPartitionFromGuest(guest, sessionToPartition)

    if (matchedPartition) {
      const idx = pendingAttachments.findIndex((item) => item.partition === matchedPartition)
      if (idx >= 0) {
        pendingAttachments.splice(idx, 1)
      }
    } else if (pendingAttachments.length > 0) {
      if (guestUrl) {
        const idx = pendingAttachments.findIndex((item) => item.src === guestUrl)
        if (idx >= 0) {
          matchedPartition = pendingAttachments.splice(idx, 1)[0]?.partition
        }
      } else if (pendingAttachments.length === 1) {
        // Only pop FIFO when unambiguous (single pending attach); ambiguous multi-attach stays fail-closed
        matchedPartition = pendingAttachments.shift()?.partition
      }
    }

    attachGuestWebContentsGuard(guest, {
      ...options,
      partition: matchedPartition
    })
  }

  const target = hostWebContents as HostWebContentsLike
  target.on('will-attach-webview', onWillAttachWebview)
  target.on('did-attach-webview', onDidAttachWebview)

  return () => {
    target.removeListener?.('will-attach-webview', onWillAttachWebview as (...args: never[]) => void)
    target.removeListener?.('did-attach-webview', onDidAttachWebview as (...args: never[]) => void)
    pendingAttachments.length = 0
  }
}

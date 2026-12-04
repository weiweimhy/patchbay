import type { Event as ElectronEvent, WebContents, WebPreferences } from 'electron'
import {
  extractPluginIdFromPartition,
  isSafeExternalUrl,
  validateResolvedPluginUrl,
  type PluginSecurityDecision
} from '@core/plugins/PluginService'

export interface PreventableEventLike {
  preventDefault(): void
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

export interface GuestWebContentsLike {
  getURL?: () => string
  setWindowOpenHandler(
    handler: (details: { url: string }) => { action: 'deny' | 'allow' }
  ): void
  on(event: 'will-navigate', listener: (event: PreventableEventLike, url: string) => void): unknown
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
   * Invoked when a guest webview triggers window.open / target="_blank" for a safe http(s) URL.
   * All popups are still strictly denied ({ action: 'deny' }) inside Electron.
   */
  onExternalLink?: (url: string) => void
  /** Optional hook for diagnostics/auditing when an attachment, navigation, or popup is blocked. */
  onBlocked?: (detail: { kind: 'attach' | 'navigate' | 'popup'; url: string; reason: string }) => void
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

function defaultAuthorizeNavigation(currentUrl: string, targetUrl: string): PluginSecurityDecision {
  try {
    const target = validateResolvedPluginUrl(targetUrl)
    if (currentUrl) {
      try {
        const currentProto = new URL(currentUrl).protocol.toLowerCase()
        if ((currentProto === 'https:' || currentProto === 'http:') && target.kind === 'local-html') {
          return { allowed: false, reason: '禁止网络插件跳转至本地 file:// 资源。' }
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
 * Attaches popup blocking (setWindowOpenHandler), navigation allowlist, and nested webview blocking
 * to a newly attached guest <webview> WebContents.
 */
export function attachGuestWebContentsGuard(
  guestContents: GuestWebContentsLike,
  options?: PluginSecurityGuardOptions & { partition?: string }
): void {
  // Always deny creating new Electron windows; safely delegate only http(s) links to OS browser
  guestContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      options?.onExternalLink?.(url)
    } else {
      options?.onBlocked?.({
        kind: 'popup',
        url,
        reason: `已拦截非白名单协议外链弹窗：${url}`
      })
    }
    return { action: 'deny' }
  })

  // Block in-guest navigation to disallowed protocols or unauthorized local files
  guestContents.on('will-navigate', (event, targetUrl) => {
    const currentUrl = guestContents.getURL ? guestContents.getURL() : ''
    const decision = options?.authorizeNavigation
      ? options.authorizeNavigation(currentUrl, targetUrl, options.partition)
      : defaultAuthorizeNavigation(currentUrl, targetUrl)

    if (!decision.allowed) {
      event.preventDefault()
      options?.onBlocked?.({
        kind: 'navigate',
        url: targetUrl,
        reason: decision.reason || '已拦截非法插件导航目标。'
      })
    }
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
      pendingAttachments.push({
        partition: params.partition.trim(),
        src: params.src.trim()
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
    const guestUrl = typeof guestContents.getURL === 'function' ? guestContents.getURL() : ''
    let matchedPartition: string | undefined

    if (pendingAttachments.length > 0) {
      const idx = guestUrl
        ? pendingAttachments.findIndex((item) => item.src === guestUrl)
        : 0
      const resolvedIdx = idx >= 0 ? idx : 0
      matchedPartition = pendingAttachments.splice(resolvedIdx, 1)[0]?.partition
    }

    attachGuestWebContentsGuard(guestContents as GuestWebContentsLike, {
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

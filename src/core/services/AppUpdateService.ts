import os from 'node:os'
import path from 'node:path'
import type {
  AppUpdateAssetKind,
  AppUpdateAssetSummary,
  AppUpdateCheckOptions,
  AppUpdateCheckResult,
  AppUpdateDownloadState
} from '@shared/types'
import { redactDiagnosticText } from '../diagnostics/DiagnosticRedactor'
import {
  AppUpdateInstallerService,
  type AppInstallEnvironment,
  type UpdateDownloadFetchFn
} from './AppUpdateInstallerService'
import { compareSemver, isVersionNewer, normalizeSemverString, parseSemver } from './VersionUtils'

export const DEFAULT_GITHUB_REPO_OWNER = 'weiweimhy'
export const DEFAULT_GITHUB_REPO_NAME = 'patchbay'
export const DEFAULT_AUTO_CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000 // 24 hours
export const DEFAULT_UPDATE_TIMEOUT_MS = 8_000
const MAX_RESPONSE_BYTES = 512 * 1024
const MAX_RELEASE_NOTES_CHARS = 8_000
const MAX_ASSETS = 16

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

export type UpdateFetchFn = (
  input: string,
  init?: RequestInit
) => Promise<{
  ok: boolean
  status: number
  headers?: { get(name: string): string | null }
  text(): Promise<string>
}>

export interface AppUpdateServiceOptions {
  appVersion: string
  repoOwner?: string
  repoName?: string
  cooldownMs?: number
  timeoutMs?: number
  fetchFn?: UpdateFetchFn
  downloadFetchFn?: UpdateDownloadFetchFn
  updatesDir?: string
  installEnvironment?: AppInstallEnvironment
  now?: () => number
  getSkippedVersion?: () => string | null
  getIncludePrerelease?: () => boolean
}

interface GitHubReleaseAssetPayload {
  name?: unknown
  size?: unknown
  browser_download_url?: unknown
}

interface GitHubReleasePayload {
  tag_name?: unknown
  name?: unknown
  html_url?: unknown
  published_at?: unknown
  prerelease?: unknown
  draft?: unknown
  body?: unknown
  assets?: unknown
}

interface CachedReleaseSnapshot {
  includePrerelease: boolean
  etag: string | null
  latestVersion: string
  releaseTag: string
  releaseName: string | null
  releaseUrl: string
  publishedAt: string | null
  prerelease: boolean
  releaseNotes: string | null
  assets: AppUpdateAssetSummary[]
  checkedAt: number
}

function classifyAssetKind(name: string): AppUpdateAssetKind {
  const lower = name.toLowerCase()
  if (lower.includes('setup') && lower.endsWith('.exe')) return 'nsis'
  if (lower.includes('portable') && lower.endsWith('.exe')) return 'portable'
  if (lower.includes('sha256') || lower.endsWith('.sha256') || lower === 'sha256sums.txt') {
    return 'checksums'
  }
  return 'other'
}

export function sanitizeGitHubReleaseUrl(
  rawUrl: unknown,
  repoOwner: string,
  repoName: string
): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.port) return null
    const host = parsed.hostname.toLowerCase()
    if (!ALLOWED_DOWNLOAD_HOSTS.has(host)) return null
    if (host === 'github.com') {
      const expectedPrefix = `/${repoOwner}/${repoName}/`.toLowerCase()
      if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
        return null
      }
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function sanitizeReleaseNotes(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return null
  const truncated =
    normalized.length > MAX_RELEASE_NOTES_CHARS
      ? `${normalized.slice(0, MAX_RELEASE_NOTES_CHARS).trimEnd()}\n\n…（完整更新日志请前往 GitHub Release 页面查看）`
      : normalized
  return truncated
}

function sanitizeReleaseAssets(
  rawAssets: unknown,
  repoOwner: string,
  repoName: string
): AppUpdateAssetSummary[] {
  if (!Array.isArray(rawAssets)) return []
  const out: AppUpdateAssetSummary[] = []
  for (const item of rawAssets) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as GitHubReleaseAssetPayload
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    const downloadUrl = sanitizeGitHubReleaseUrl(
      candidate.browser_download_url,
      repoOwner,
      repoName
    )
    if (!name || !downloadUrl) continue
    const rawSize = typeof candidate.size === 'number' && Number.isFinite(candidate.size) ? candidate.size : 0
    out.push({
      name: name.slice(0, 160),
      sizeBytes: Math.max(0, Math.floor(rawSize)),
      downloadUrl,
      kind: classifyAssetKind(name)
    })
    if (out.length >= MAX_ASSETS) break
  }
  return out
}

function extractReleaseSnapshot(
  payload: GitHubReleasePayload,
  includePrerelease: boolean,
  etag: string | null,
  checkedAt: number,
  repoOwner: string,
  repoName: string
): CachedReleaseSnapshot | null {
  if (payload.draft === true) return null
  const releaseTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
  const parsedVersion = parseSemver(releaseTag)
  if (!releaseTag || !parsedVersion) return null
  const fallbackReleaseUrl = `https://github.com/${repoOwner}/${repoName}/releases/tag/${encodeURIComponent(releaseTag)}`
  const releaseUrl =
    sanitizeGitHubReleaseUrl(payload.html_url, repoOwner, repoName) ?? fallbackReleaseUrl
  const releaseName =
    typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 160) : null
  const publishedAt =
    typeof payload.published_at === 'string' && payload.published_at.trim()
      ? payload.published_at.trim().slice(0, 64)
      : null
  return {
    includePrerelease,
    etag,
    latestVersion: parsedVersion.normalized,
    releaseTag,
    releaseName,
    releaseUrl,
    publishedAt,
    prerelease: payload.prerelease === true,
    releaseNotes: sanitizeReleaseNotes(payload.body),
    assets: sanitizeReleaseAssets(payload.assets, repoOwner, repoName),
    checkedAt
  }
}

function pickBestReleaseFromList(
  list: unknown,
  includePrerelease: boolean,
  etag: string | null,
  checkedAt: number,
  repoOwner: string,
  repoName: string
): CachedReleaseSnapshot | null {
  if (!Array.isArray(list)) return null
  let best: CachedReleaseSnapshot | null = null
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const payload = item as GitHubReleasePayload
    if (payload.draft === true) continue
    if (!includePrerelease && payload.prerelease === true) continue
    const snap = extractReleaseSnapshot(
      payload,
      includePrerelease,
      etag,
      checkedAt,
      repoOwner,
      repoName
    )
    if (!snap) continue
    if (!best || compareSemver(snap.latestVersion, best.latestVersion) === 1) {
      best = snap
    }
  }
  return best
}

export class AppUpdateService {
  private readonly appVersion: string
  private readonly repoOwner: string
  private readonly repoName: string
  private readonly cooldownMs: number
  private readonly timeoutMs: number
  private readonly fetchFn: UpdateFetchFn
  private readonly nowFn: () => number
  private readonly getSkippedVersion: () => string | null
  private readonly getIncludePrerelease: () => boolean
  private readonly installer: AppUpdateInstallerService

  private cachedSnapshot: CachedReleaseSnapshot | null = null
  private lastResult: AppUpdateCheckResult | null = null
  private inFlight: { includePrerelease: boolean; promise: Promise<AppUpdateCheckResult> } | null =
    null
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(options: AppUpdateServiceOptions) {
    this.appVersion = normalizeSemverString(options.appVersion) ?? (options.appVersion.trim() || '0.1.0')
    this.repoOwner = options.repoOwner ?? DEFAULT_GITHUB_REPO_OWNER
    this.repoName = options.repoName ?? DEFAULT_GITHUB_REPO_NAME
    this.cooldownMs = options.cooldownMs ?? DEFAULT_AUTO_CHECK_COOLDOWN_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS
    this.fetchFn = options.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.nowFn = options.now ?? (() => Date.now())
    this.getSkippedVersion = options.getSkippedVersion ?? (() => null)
    this.getIncludePrerelease = options.getIncludePrerelease ?? (() => false)
    this.installer = new AppUpdateInstallerService({
      appVersion: this.appVersion,
      updatesDir: options.updatesDir ?? path.join(os.tmpdir(), 'patchbay-updates'),
      getLatestRelease: () => this.getCachedStatus(),
      checkLatestRelease: () => this.checkForUpdates({ force: false }),
      repoOwner: this.repoOwner,
      repoName: this.repoName,
      ...(options.installEnvironment ? { installEnvironment: options.installEnvironment } : {}),
      ...(options.downloadFetchFn ? { fetchFn: options.downloadFetchFn } : {}),
      now: this.nowFn
    })
  }

  getDownloadState(): AppUpdateDownloadState {
    return this.installer.getState()
  }

  startDownload(): Promise<AppUpdateDownloadState> {
    return this.installer.startDownload()
  }

  cancelDownload(): AppUpdateDownloadState {
    return this.installer.cancelDownload()
  }

  subscribeDownloadState(listener: (state: AppUpdateDownloadState) => void): () => void {
    return this.installer.subscribe(listener)
  }

  markInstalling(): AppUpdateDownloadState {
    return this.installer.markInstalling()
  }

  restoreReadyAfterInstallAbort(errorMessage?: string | null): AppUpdateDownloadState {
    return this.installer.restoreReadyAfterInstallAbort(errorMessage)
  }

  getVerifiedInstallPayload(): ReturnType<AppUpdateInstallerService['getVerifiedInstallPayload']> {
    return this.installer.getVerifiedInstallPayload()
  }

  verifyInstallPayloadIntegrity(
    payload: ReturnType<AppUpdateInstallerService['getVerifiedInstallPayload']>
  ): Promise<void> {
    return this.installer.verifyInstallPayloadIntegrity(payload)
  }

  cleanupStaleUpdates(): { removedCount: number } {
    return this.installer.cleanupStaleUpdates()
  }

  getCachedStatus(): AppUpdateCheckResult | null {
    const includePrerelease = this.getIncludePrerelease()
    if (this.cachedSnapshot) {
      if (this.cachedSnapshot.includePrerelease !== includePrerelease) {
        return null
      }
      return this.materializeSnapshot(this.cachedSnapshot, true)
    }
    if (this.lastResult) {
      if (this.lastResult.prerelease && !includePrerelease) {
        return null
      }
      return {
        ...this.lastResult,
        skippedVersion: normalizeSemverString(this.getSkippedVersion())
      }
    }
    return null
  }

  private materializeSnapshot(
    snapshot: CachedReleaseSnapshot,
    fromCache: boolean
  ): AppUpdateCheckResult {
    const skippedVersion = normalizeSemverString(this.getSkippedVersion())
    const newer = isVersionNewer(snapshot.latestVersion, this.appVersion)
    const status = !newer
      ? 'up-to-date'
      : skippedVersion !== null && compareSemver(snapshot.latestVersion, skippedVersion) === 0
        ? 'skipped'
        : 'update-available'

    return {
      status,
      currentVersion: this.appVersion,
      latestVersion: snapshot.latestVersion,
      releaseTag: snapshot.releaseTag,
      releaseName: snapshot.releaseName,
      releaseUrl: snapshot.releaseUrl,
      publishedAt: snapshot.publishedAt,
      prerelease: snapshot.prerelease,
      releaseNotes: snapshot.releaseNotes,
      assets: snapshot.assets.map((a) => ({ ...a })),
      checkedAt: snapshot.checkedAt,
      fromCache,
      skippedVersion,
      errorMessage: null
    }
  }

  private buildErrorResult(errorMessage: string, checkedAt: number): AppUpdateCheckResult {
    const skippedVersion = normalizeSemverString(this.getSkippedVersion())
    return {
      status: 'error',
      currentVersion: this.appVersion,
      latestVersion: this.cachedSnapshot?.latestVersion ?? null,
      releaseTag: this.cachedSnapshot?.releaseTag ?? null,
      releaseName: this.cachedSnapshot?.releaseName ?? null,
      releaseUrl: this.cachedSnapshot?.releaseUrl ?? null,
      publishedAt: this.cachedSnapshot?.publishedAt ?? null,
      prerelease: this.cachedSnapshot?.prerelease ?? false,
      releaseNotes: this.cachedSnapshot?.releaseNotes ?? null,
      assets: this.cachedSnapshot ? this.cachedSnapshot.assets.map((a) => ({ ...a })) : [],
      checkedAt,
      fromCache: false,
      skippedVersion,
      errorMessage: redactDiagnosticText(errorMessage).slice(0, 260)
    }
  }

  async checkForUpdates(options?: AppUpdateCheckOptions): Promise<AppUpdateCheckResult> {
    const now = this.nowFn()
    if (this.disposed) {
      return this.buildErrorResult('更新检查服务已释放', now)
    }
    const force = options?.force === true
    const includePrerelease =
      typeof options?.includePrerelease === 'boolean'
        ? options.includePrerelease
        : this.getIncludePrerelease()

    if (
      !force &&
      this.cachedSnapshot &&
      this.cachedSnapshot.includePrerelease === includePrerelease &&
      now - this.cachedSnapshot.checkedAt < this.cooldownMs
    ) {
      const result = this.materializeSnapshot(this.cachedSnapshot, true)
      this.lastResult = result
      return result
    }

    if (this.inFlight && this.inFlight.includePrerelease === includePrerelease) {
      return this.inFlight.promise
    }

    const promise = this.performCheck(includePrerelease).finally(() => {
      if (this.inFlight?.promise === promise) {
        this.inFlight = null
      }
    })
    this.inFlight = { includePrerelease, promise }
    return promise
  }

  private async performCheck(includePrerelease: boolean): Promise<AppUpdateCheckResult> {
    const checkedAt = this.nowFn()
    const endpoint = includePrerelease
      ? `https://api.github.com/repos/${this.repoOwner}/${this.repoName}/releases?per_page=10`
      : `https://api.github.com/repos/${this.repoOwner}/${this.repoName}/releases/latest`

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `Patchbay/${this.appVersion}`
    }
    if (
      this.cachedSnapshot &&
      this.cachedSnapshot.includePrerelease === includePrerelease &&
      this.cachedSnapshot.etag
    ) {
      headers['If-None-Match'] = this.cachedSnapshot.etag
    }

    const ac = new AbortController()
    this.activeControllers.add(ac)
    const timer = setTimeout(() => ac.abort(), this.timeoutMs)

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'GET',
        headers,
        signal: ac.signal
      })

      if (
        response.status === 304 &&
        this.cachedSnapshot &&
        this.cachedSnapshot.includePrerelease === includePrerelease
      ) {
        this.cachedSnapshot = {
          ...this.cachedSnapshot,
          checkedAt
        }
        const res = this.materializeSnapshot(this.cachedSnapshot, true)
        this.lastResult = res
        return res
      }

      if (response.status === 404) {
        const res = this.buildErrorResult('GitHub 仓库尚未发布正式 Release 版本', checkedAt)
        this.lastResult = res
        return res
      }

      if (response.status === 403 || response.status === 429) {
        const res = this.buildErrorResult(
          'GitHub API 触发匿名访问频率限制，请稍后重试检查更新',
          checkedAt
        )
        this.lastResult = res
        return res
      }

      if (!response.ok) {
        const res = this.buildErrorResult(
          `GitHub Releases 查询失败（HTTP ${response.status}）`,
          checkedAt
        )
        this.lastResult = res
        return res
      }

      const rawText = await response.text()
      if (Buffer.byteLength(rawText, 'utf8') > MAX_RESPONSE_BYTES) {
        const res = this.buildErrorResult('GitHub Releases 响应体积异常，已安全拦截', checkedAt)
        this.lastResult = res
        return res
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        const res = this.buildErrorResult('GitHub Releases 响应 JSON 无法解析', checkedAt)
        this.lastResult = res
        return res
      }

      const etag = response.headers?.get('etag')?.trim() || null
      const snapshot = includePrerelease
        ? pickBestReleaseFromList(
            parsed,
            includePrerelease,
            etag,
            checkedAt,
            this.repoOwner,
            this.repoName
          )
        : parsed && typeof parsed === 'object'
          ? extractReleaseSnapshot(
              parsed as GitHubReleasePayload,
              includePrerelease,
              etag,
              checkedAt,
              this.repoOwner,
              this.repoName
            )
          : null

      if (!snapshot) {
        const res = this.buildErrorResult('未找到可解析版本号的 GitHub Release', checkedAt)
        this.lastResult = res
        return res
      }

      this.cachedSnapshot = snapshot
      const result = this.materializeSnapshot(snapshot, false)
      this.lastResult = result
      return result
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'AbortError'
          ? '检查更新超时（请检查网络连接或代理设置）'
          : `检查更新网络异常：${err instanceof Error ? err.message : String(err)}`
      const res = this.buildErrorResult(msg, checkedAt)
      this.lastResult = res
      return res
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(ac)
    }
  }

  dispose(): void {
    this.disposed = true
    this.installer.dispose()
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
  }

  disposeSync(): void {
    this.dispose()
  }
}

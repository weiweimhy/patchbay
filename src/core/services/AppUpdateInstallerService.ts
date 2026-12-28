import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  AppInstallKind,
  AppUpdateAssetSummary,
  AppUpdateCheckResult,
  AppUpdateDownloadState
} from '@shared/types'
import { redactDiagnosticText } from '../diagnostics/DiagnosticRedactor'
import {
  DEFAULT_GITHUB_REPO_NAME,
  DEFAULT_GITHUB_REPO_OWNER,
  sanitizeGitHubReleaseUrl
} from './AppUpdateService'
import { compareSemver, normalizeSemverString, parseSemver } from './VersionUtils'

const MAX_REDIRECTS = 5
const MAX_CHECKSUMS_BYTES = 256 * 1024
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024 // 512 MiB
const CHECKSUM_TIMEOUT_MS = 15_000
const DOWNLOAD_STALL_TIMEOUT_MS = 45_000
const PROGRESS_EMIT_INTERVAL_MS = 120
const STALE_SCRIPT_MAX_AGE_MS = 60 * 60 * 1000 // 1 hour

export interface UpdateDownloadResponseLike {
  ok: boolean
  status: number
  headers?: { get(name: string): string | null }
  body?: ReadableStream<Uint8Array> | null
  text?(): Promise<string>
  arrayBuffer?(): Promise<ArrayBuffer>
}

export type UpdateDownloadFetchFn = (
  input: string,
  init?: RequestInit
) => Promise<UpdateDownloadResponseLike>

export interface AppInstallEnvironment {
  installKind: AppInstallKind
  canAutoInstall: boolean
  unsupportedReason: string | null
  installDir: string | null
  targetExePath: string | null
}

export interface DetectInstallEnvironmentInput {
  platform?: NodeJS.Platform
  isPackaged?: boolean
  execPath?: string
  portableExecutableFile?: string | null
}

export function detectAppInstallEnvironment(
  input: DetectInstallEnvironmentInput = {}
): AppInstallEnvironment {
  const platform = input.platform ?? process.platform
  const isPackaged = input.isPackaged === true
  const execPath = typeof input.execPath === 'string' && input.execPath.trim()
    ? path.resolve(input.execPath.trim())
    : process.execPath
  const rawPortable =
    input.portableExecutableFile !== undefined
      ? input.portableExecutableFile
      : process.env.PORTABLE_EXECUTABLE_FILE ?? null
  const portablePath =
    typeof rawPortable === 'string' && rawPortable.trim() ? path.resolve(rawPortable.trim()) : null

  if (platform !== 'win32') {
    return {
      installKind: 'unsupported',
      canAutoInstall: false,
      unsupportedReason: '当前系统平台暂不支持一键自动更新，请前往 GitHub Releases 手动下载。',
      installDir: null,
      targetExePath: null
    }
  }

  if (!isPackaged) {
    return {
      installKind: 'dev',
      canAutoInstall: false,
      unsupportedReason: '当前处于开发模式，仅打包后的 Windows 安装版或便携版支持应用内一键更新。',
      installDir: null,
      targetExePath: null
    }
  }

  if (portablePath) {
    return {
      installKind: 'portable',
      canAutoInstall: true,
      unsupportedReason: null,
      installDir: path.dirname(portablePath),
      targetExePath: portablePath
    }
  }

  return {
    installKind: 'nsis',
    canAutoInstall: true,
    unsupportedReason: null,
    installDir: path.dirname(execPath),
    targetExePath: execPath
  }
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>()
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (!match) continue
    const hash = match[1]!.toLowerCase()
    const rawName = match[2]!.trim().replace(/^\.[\\/]/, '')
    if (!rawName) continue
    map.set(rawName, hash)
  }
  return map
}

export function lookupExpectedSha256(
  sums: Map<string, string>,
  assetName: string
): string | null {
  const exact = sums.get(assetName)
  if (exact) return exact
  const lowerTarget = assetName.toLowerCase()
  for (const [name, hash] of sums.entries()) {
    if (name.toLowerCase() === lowerTarget) {
      return hash
    }
  }
  return null
}

function sanitizeSafeSegment(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    /[\\/:*?"<>|\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('..')
  ) {
    throw new Error(`不安全的${label}：${raw}`)
  }
  return trimmed
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()))
  })
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // ignore cleanup failure
  }
}

export interface AppUpdateInstallerServiceOptions {
  appVersion: string
  updatesDir: string
  getLatestRelease: () => AppUpdateCheckResult | null
  checkLatestRelease?: () => Promise<AppUpdateCheckResult>
  installEnvironment?: AppInstallEnvironment
  repoOwner?: string
  repoName?: string
  fetchFn?: UpdateDownloadFetchFn
  now?: () => number
}

export class AppUpdateInstallerService {
  private readonly appVersion: string
  private readonly updatesDir: string
  private readonly getLatestRelease: () => AppUpdateCheckResult | null
  private readonly checkLatestRelease?: () => Promise<AppUpdateCheckResult>
  private readonly env: AppInstallEnvironment
  private readonly repoOwner: string
  private readonly repoName: string
  private readonly fetchFn: UpdateDownloadFetchFn
  private readonly nowFn: () => number

  private state: AppUpdateDownloadState
  private readonly listeners = new Set<(state: AppUpdateDownloadState) => void>()
  private activeAbort: AbortController | null = null
  private inFlightPromise: Promise<AppUpdateDownloadState> | null = null
  private activeTargetVersion: string | null = null
  private activeRunId = 0
  private stateRevision = 0
  private disposed = false

  constructor(options: AppUpdateInstallerServiceOptions) {
    this.appVersion =
      normalizeSemverString(options.appVersion) ?? (options.appVersion.trim() || '0.1.0')
    this.updatesDir = path.resolve(options.updatesDir)
    this.getLatestRelease = options.getLatestRelease
    this.checkLatestRelease = options.checkLatestRelease
    this.env = options.installEnvironment ?? detectAppInstallEnvironment()
    this.repoOwner = options.repoOwner ?? DEFAULT_GITHUB_REPO_OWNER
    this.repoName = options.repoName ?? DEFAULT_GITHUB_REPO_NAME
    this.fetchFn = options.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.nowFn = options.now ?? (() => Date.now())
    this.state = this.createIdleState()
  }

  getInstallEnvironment(): AppInstallEnvironment {
    return { ...this.env }
  }

  getUpdatesDir(): string {
    return this.updatesDir
  }

  getState(): AppUpdateDownloadState {
    return { ...this.state }
  }

  subscribe(listener: (state: AppUpdateDownloadState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private createIdleState(): AppUpdateDownloadState {
    return {
      revision: this.stateRevision,
      phase: 'idle',
      installKind: this.env.installKind,
      canAutoInstall: this.env.canAutoInstall,
      unsupportedReason: this.env.unsupportedReason,
      targetVersion: null,
      releaseTag: null,
      assetName: null,
      assetKind: null,
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: 0,
      sha256Expected: null,
      sha256Actual: null,
      verified: false,
      downloadedFilePath: null,
      errorMessage: null,
      updatedAt: this.nowFn()
    }
  }

  private setState(patch: Partial<AppUpdateDownloadState>): AppUpdateDownloadState {
    this.stateRevision += 1
    this.state = {
      ...this.state,
      ...patch,
      revision: this.stateRevision,
      installKind: this.env.installKind,
      canAutoInstall: this.env.canAutoInstall,
      unsupportedReason: this.env.unsupportedReason,
      updatedAt: this.nowFn()
    }
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // ignore subscriber errors
      }
    }
    return snapshot
  }

  private selectTargetAsset(assets: readonly AppUpdateAssetSummary[]): AppUpdateAssetSummary | null {
    if (this.env.installKind === 'nsis') {
      return assets.find((a) => a.kind === 'nsis') ?? null
    }
    if (this.env.installKind === 'portable') {
      return assets.find((a) => a.kind === 'portable') ?? null
    }
    return null
  }

  private async fetchWithSafeRedirects(
    initialUrl: string,
    signal: AbortSignal
  ): Promise<UpdateDownloadResponseLike> {
    let currentUrl = sanitizeGitHubReleaseUrl(initialUrl, this.repoOwner, this.repoName)
    if (!currentUrl) {
      throw new Error('更新下载地址未通过 GitHub 安全白名单校验')
    }

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // Pass the caller's signal directly so aborting after headers arrive still interrupts body streaming.
      const res = await this.fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': `Patchbay/${this.appVersion}`
        },
        signal
      })

      if (isRedirectStatus(res.status)) {
        const location = res.headers?.get('location')?.trim()
        if (!location) {
          throw new Error(`下载重定向缺少目标地址（HTTP ${res.status}）`)
        }
        const resolved = new URL(location, currentUrl).toString()
        const safeNext = sanitizeGitHubReleaseUrl(resolved, this.repoOwner, this.repoName)
        if (!safeNext) {
          throw new Error('下载重定向目标不在允许的 GitHub 域名白名单内，已安全拦截')
        }
        currentUrl = safeNext
        continue
      }

      return res
    }

    throw new Error('更新下载重定向次数过多，已中止')
  }

  private async fetchExpectedSha256(
    checksumAsset: AppUpdateAssetSummary,
    targetAssetName: string,
    signal: AbortSignal
  ): Promise<string> {
    const checksumController = new AbortController()
    const onParentAbort = () => checksumController.abort()
    if (signal.aborted) {
      checksumController.abort()
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(() => checksumController.abort(), CHECKSUM_TIMEOUT_MS)

    try {
      const res = await this.fetchWithSafeRedirects(
        checksumAsset.downloadUrl,
        checksumController.signal
      )
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => undefined)
        throw new Error(`下载校验清单 ${checksumAsset.name} 失败（HTTP ${res.status}）`)
      }
      const text =
        typeof res.text === 'function'
          ? await res.text()
          : typeof res.arrayBuffer === 'function'
            ? Buffer.from(await res.arrayBuffer()).toString('utf8')
            : ''
      if (Buffer.byteLength(text, 'utf8') > MAX_CHECKSUMS_BYTES) {
        throw new Error('SHA256SUMS.txt 体积异常，已安全拦截')
      }
      const sums = parseSha256Sums(text)
      const expected = lookupExpectedSha256(sums, targetAssetName)
      if (!expected) {
        throw new Error(`校验清单 ${checksumAsset.name} 中未找到 ${targetAssetName} 的 SHA-256 记录`)
      }
      return expected
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onParentAbort)
    }
  }

  async startDownload(): Promise<AppUpdateDownloadState> {
    if (this.disposed) {
      return this.setState({
        phase: 'error',
        errorMessage: '更新下载服务已关闭'
      })
    }

    if (!this.env.canAutoInstall) {
      return this.setState({
        phase: 'error',
        errorMessage: this.env.unsupportedReason ?? '当前运行环境不支持应用内一键更新'
      })
    }

    if (this.state.phase === 'installing') {
      return this.getState()
    }

    let release = this.getLatestRelease()
    if (!release && this.checkLatestRelease) {
      release = await this.checkLatestRelease()
      if (this.disposed || this.getState().phase === 'installing') {
        return this.getState()
      }
    }

    if (
      !release ||
      (release.status !== 'update-available' && release.status !== 'skipped') ||
      !release.latestVersion
    ) {
      return this.setState({
        phase: 'error',
        errorMessage: '当前未检测到可下载的新版本，请先检查更新'
      })
    }

    const targetVersion = normalizeSemverString(release.latestVersion) ?? release.latestVersion
    if (this.inFlightPromise && this.activeTargetVersion === targetVersion) {
      return this.inFlightPromise
    }

    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }

    const asset = this.selectTargetAsset(release.assets)
    if (!asset) {
      const kindLabel = this.env.installKind === 'portable' ? 'Portable 便携版' : 'NSIS 安装版'
      return this.setState({
        phase: 'error',
        targetVersion,
        releaseTag: release.releaseTag,
        errorMessage: `当前发行版未提供适配的 ${kindLabel} 安装包，请前往 GitHub 手动下载`
      })
    }

    const checksumAsset = release.assets.find((a) => a.kind === 'checksums') ?? null
    if (!checksumAsset) {
      return this.setState({
        phase: 'error',
        targetVersion,
        releaseTag: release.releaseTag,
        assetName: asset.name,
        assetKind: asset.kind,
        errorMessage: '当前发行版缺少 SHA256SUMS.txt 校验清单，为确保安全请前往 GitHub 手动下载'
      })
    }

    const runId = ++this.activeRunId
    const controller = new AbortController()
    this.activeAbort = controller
    this.activeTargetVersion = targetVersion

    const promise = this.performDownload(
      runId,
      release,
      targetVersion,
      asset,
      checksumAsset,
      controller
    ).finally(() => {
      if (this.activeAbort === controller) {
        this.activeAbort = null
      }
      if (this.inFlightPromise === promise) {
        this.inFlightPromise = null
        this.activeTargetVersion = null
      }
    })

    this.inFlightPromise = promise
    return promise
  }

  private async performDownload(
    runId: number,
    release: AppUpdateCheckResult,
    targetVersion: string,
    asset: AppUpdateAssetSummary,
    checksumAsset: AppUpdateAssetSummary,
    controller: AbortController
  ): Promise<AppUpdateDownloadState> {
    const versionDirName = sanitizeSafeSegment(targetVersion, '版本号')
    const safeFileName = sanitizeSafeSegment(asset.name, '安装包文件名')
    const versionDir = path.join(this.updatesDir, versionDirName)
    const destPath = path.join(versionDir, safeFileName)
    const partPath = `${destPath}.${runId}.part`

    const isActiveRun = (): boolean => !this.disposed && this.activeRunId === runId
    const totalExpectedHint = asset.sizeBytes > 0 ? asset.sizeBytes : null

    this.setState({
      phase: 'downloading',
      targetVersion,
      releaseTag: release.releaseTag,
      assetName: safeFileName,
      assetKind: asset.kind,
      downloadedBytes: 0,
      totalBytes: totalExpectedHint,
      bytesPerSecond: 0,
      sha256Expected: null,
      sha256Actual: null,
      verified: false,
      downloadedFilePath: null,
      errorMessage: null
    })

    let writeStream: fs.WriteStream | null = null
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    let stalled = false

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        stalled = true
        controller.abort()
      }, DOWNLOAD_STALL_TIMEOUT_MS)
    }

    try {
      fs.mkdirSync(versionDir, { recursive: true })

      // 1. Fetch and parse SHA256SUMS.txt first so we fail fast if manifest is missing/mismatched
      const expectedSha256 = await this.fetchExpectedSha256(
        checksumAsset,
        asset.name,
        controller.signal
      )

      if (!isActiveRun() || controller.signal.aborted) {
        return this.handleAborted(runId, partPath, stalled)
      }

      // 2. Reuse existing verified file on disk if hash matches
      if (fs.existsSync(destPath)) {
        this.setState({
          phase: 'verifying',
          sha256Expected: expectedSha256
        })
        try {
          const existingHash = await computeFileSha256(destPath)
          if (!isActiveRun() || controller.signal.aborted) {
            return this.handleAborted(runId, partPath, stalled)
          }
          if (existingHash === expectedSha256) {
            const stat = fs.statSync(destPath)
            return this.setState({
              phase: 'ready',
              downloadedBytes: stat.size,
              totalBytes: stat.size,
              bytesPerSecond: 0,
              sha256Expected: expectedSha256,
              sha256Actual: existingHash,
              verified: true,
              downloadedFilePath: destPath,
              errorMessage: null
            })
          }
        } catch {
          if (!isActiveRun() || controller.signal.aborted) {
            return this.handleAborted(runId, partPath, stalled)
          }
          // Fall through to re-download
        }
        safeUnlink(destPath)
      }

      if (!isActiveRun() || controller.signal.aborted) {
        return this.handleAborted(runId, partPath, stalled)
      }

      this.setState({
        phase: 'downloading',
        sha256Expected: expectedSha256
      })

      // 3. Stream installer binary through allowlisted redirects
      resetStallTimer()
      const response = await this.fetchWithSafeRedirects(asset.downloadUrl, controller.signal)
      if (!isActiveRun() || controller.signal.aborted) {
        await response.body?.cancel?.().catch(() => undefined)
        return this.handleAborted(runId, partPath, stalled)
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined)
        throw new Error(`安装包下载失败（HTTP ${response.status}）`)
      }

      const contentLengthHeader = response.headers?.get('content-length')
      const headerLength =
        contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())
          ? Number.parseInt(contentLengthHeader.trim(), 10)
          : null
      const totalBytes =
        headerLength && headerLength > 0 ? headerLength : totalExpectedHint

      if (totalBytes !== null && totalBytes > MAX_INSTALLER_BYTES) {
        await response.body?.cancel?.().catch(() => undefined)
        throw new Error('安装包体积超过安全上限（512 MB），已中止下载')
      }

      safeUnlink(partPath)
      const ws = fs.createWriteStream(partPath)
      writeStream = ws
      let streamError: Error | null = null
      const onStreamError = (err: Error) => {
        streamError = err
      }
      ws.on('error', onStreamError)

      const waitForDrain = async (): Promise<void> => {
        if (streamError) throw streamError
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            ws.off('drain', onDrain)
            ws.off('error', onErr)
            ws.off('close', onClose)
          }
          const onDrain = () => {
            cleanup()
            resolve()
          }
          const onErr = (err: Error) => {
            cleanup()
            reject(err)
          }
          const onClose = () => {
            cleanup()
            if (streamError) reject(streamError)
            else resolve()
          }
          ws.once('drain', onDrain)
          ws.once('error', onErr)
          ws.once('close', onClose)
        })
      }

      const hash = crypto.createHash('sha256')
      let downloadedBytes = 0
      let lastEmitAt = this.nowFn()
      let lastWindowAt = lastEmitAt
      let lastWindowBytes = 0
      let currentBps = 0

      const writeChunk = async (chunk: Uint8Array): Promise<void> => {
        if (streamError) throw streamError
        downloadedBytes += chunk.byteLength
        if (downloadedBytes > MAX_INSTALLER_BYTES) {
          throw new Error('安装包下载大小超过安全上限（512 MB），已中止')
        }
        hash.update(chunk)
        if (!ws.write(chunk)) {
          await waitForDrain()
        }
        if (streamError) throw streamError
        resetStallTimer()
        const now = this.nowFn()
        if (isActiveRun() && now - lastEmitAt >= PROGRESS_EMIT_INTERVAL_MS) {
          const dtSec = Math.max(0.05, (now - lastWindowAt) / 1000)
          currentBps = Math.round((downloadedBytes - lastWindowBytes) / dtSec)
          if (now - lastWindowAt >= 1000) {
            lastWindowAt = now
            lastWindowBytes = downloadedBytes
          }
          lastEmitAt = now
          this.setState({
            phase: 'downloading',
            downloadedBytes,
            totalBytes,
            bytesPerSecond: Math.max(0, currentBps)
          })
        }
      }

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader()
        let finishedReading = false
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) {
              finishedReading = true
              break
            }
            if (!isActiveRun() || controller.signal.aborted) {
              break
            }
            if (value && value.byteLength > 0) {
              await writeChunk(value)
            }
          }
        } finally {
          if (!finishedReading) {
            await reader.cancel().catch(() => undefined)
          }
          reader.releaseLock?.()
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const buf = new Uint8Array(await response.arrayBuffer())
        if (isActiveRun() && !controller.signal.aborted && buf.byteLength > 0) {
          await writeChunk(buf)
        }
      } else {
        throw new Error('当前下载响应缺少可读数据流')
      }

      if (stallTimer) {
        clearTimeout(stallTimer)
        stallTimer = null
      }

      writeStream = null
      if (streamError) {
        ws.off('error', onStreamError)
        try {
          ws.destroy()
        } catch {
          // ignore
        }
        throw streamError
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          ws.off('error', onEndError)
          ws.off('finish', onFinish)
          ws.off('error', onStreamError)
        }
        const onEndError = (err: Error) => {
          cleanup()
          reject(err)
        }
        const onFinish = () => {
          cleanup()
          resolve()
        }
        ws.once('error', onEndError)
        ws.once('finish', onFinish)
        ws.end()
      })

      if (!isActiveRun() || controller.signal.aborted) {
        return this.handleAborted(runId, partPath, stalled)
      }

      // 4. Verify SHA-256 checksum
      this.setState({
        phase: 'verifying',
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        bytesPerSecond: 0
      })

      const actualSha256 = hash.digest('hex').toLowerCase()
      if (actualSha256 !== expectedSha256) {
        safeUnlink(partPath)
        if (!isActiveRun()) {
          return this.getState()
        }
        return this.setState({
          phase: 'error',
          sha256Expected: expectedSha256,
          sha256Actual: actualSha256,
          verified: false,
          downloadedFilePath: null,
          errorMessage: '安装包 SHA-256 校验不匹配，已自动删除损坏文件，请重试或前往 GitHub 手动下载'
        })
      }

      if (!isActiveRun() || controller.signal.aborted) {
        return this.handleAborted(runId, partPath, stalled)
      }

      // 5. Promote verified .part file to final installer path
      safeUnlink(destPath)
      fs.renameSync(partPath, destPath)

      return this.setState({
        phase: 'ready',
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        bytesPerSecond: 0,
        sha256Expected: expectedSha256,
        sha256Actual: actualSha256,
        verified: true,
        downloadedFilePath: destPath,
        errorMessage: null
      })
    } catch (err) {
      if (stallTimer) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
      if (writeStream) {
        try {
          writeStream.destroy()
        } catch {
          // ignore
        }
        writeStream = null
      }
      if (!isActiveRun() || controller.signal.aborted) {
        return this.handleAborted(runId, partPath, stalled)
      }
      safeUnlink(partPath)
      const message = redactDiagnosticText(
        err instanceof Error ? err.message : String(err)
      ).slice(0, 260)
      return this.setState({
        phase: 'error',
        bytesPerSecond: 0,
        verified: false,
        downloadedFilePath: null,
        errorMessage: message || '下载更新失败，请稍后重试'
      })
    }
  }

  private handleAborted(runId: number, partPath: string, stalled: boolean): AppUpdateDownloadState {
    safeUnlink(partPath)
    // Stale run superseded by cancel or a newer download must never mutate current state
    if (this.disposed || this.activeRunId !== runId) {
      return this.getState()
    }
    if (stalled) {
      return this.setState({
        phase: 'error',
        bytesPerSecond: 0,
        verified: false,
        downloadedFilePath: null,
        errorMessage: '下载连接长时间无响应，已超时中止，请检查网络或代理后重试'
      })
    }
    return this.setState({
      phase: 'idle',
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: 0,
      sha256Expected: null,
      sha256Actual: null,
      verified: false,
      downloadedFilePath: null,
      errorMessage: null
    })
  }

  cancelDownload(): AppUpdateDownloadState {
    if (this.state.phase === 'installing') {
      return this.getState()
    }
    this.activeRunId += 1
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    this.inFlightPromise = null
    this.activeTargetVersion = null
    if (this.state.phase === 'downloading' || this.state.phase === 'verifying') {
      return this.setState({
        phase: 'idle',
        downloadedBytes: 0,
        totalBytes: null,
        bytesPerSecond: 0,
        sha256Expected: null,
        sha256Actual: null,
        verified: false,
        downloadedFilePath: null,
        errorMessage: null
      })
    }
    return this.getState()
  }

  markInstalling(): AppUpdateDownloadState {
    return this.setState({
      phase: 'installing',
      errorMessage: null
    })
  }

  restoreReadyAfterInstallAbort(errorMessage?: string | null): AppUpdateDownloadState {
    if (this.state.verified && this.state.downloadedFilePath && fs.existsSync(this.state.downloadedFilePath)) {
      return this.setState({
        phase: 'ready',
        errorMessage: errorMessage ? redactDiagnosticText(errorMessage).slice(0, 260) : null
      })
    }
    return this.setState({
      phase: errorMessage ? 'error' : 'idle',
      errorMessage: errorMessage ? redactDiagnosticText(errorMessage).slice(0, 260) : null
    })
  }

  /**
   * Validates that a verified downloaded artifact exists strictly within `updatesDir`
   * and returns the launch descriptor needed by the desktop main process.
   */
  getVerifiedInstallPayload(): {
    installKind: 'nsis' | 'portable'
    installerPath: string
    targetVersion: string
    installDir: string
    targetExePath: string
    updatesDir: string
    expectedSha256: string
  } {
    if (!this.env.canAutoInstall || (this.env.installKind !== 'nsis' && this.env.installKind !== 'portable')) {
      throw new Error(this.env.unsupportedReason ?? '当前运行环境不支持一键安装')
    }
    if (!this.env.installDir || !this.env.targetExePath) {
      throw new Error('无法定位当前应用安装路径')
    }
    if (this.state.phase === 'installing') {
      throw new Error('更新安装正在进行中，请勿重复启动')
    }
    if (
      this.state.phase !== 'ready' ||
      !this.state.verified ||
      !this.state.downloadedFilePath ||
      !this.state.targetVersion ||
      !this.state.sha256Expected
    ) {
      throw new Error('更新安装包尚未完成下载与 SHA-256 校验')
    }
    const resolvedFile = path.resolve(this.state.downloadedFilePath)
    const relative = path.relative(this.updatesDir, resolvedFile)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('更新安装包路径超出隔离更新目录，已拒绝执行')
    }
    if (!fs.existsSync(resolvedFile)) {
      throw new Error('已下载的安装包文件不存在，请重新下载')
    }
    return {
      installKind: this.env.installKind,
      installerPath: resolvedFile,
      targetVersion: this.state.targetVersion,
      installDir: this.env.installDir,
      targetExePath: this.env.targetExePath,
      updatesDir: this.updatesDir,
      expectedSha256: this.state.sha256Expected
    }
  }

  /**
   * Re-verifies on-disk installer integrity immediately before launching the update helper
   * so any tampering or partial corruption after download is caught (TOCTOU protection).
   */
  async verifyInstallPayloadIntegrity(payload: {
    installerPath: string
    expectedSha256: string
  }): Promise<void> {
    const resolvedFile = path.resolve(payload.installerPath)
    const relative = path.relative(this.updatesDir, resolvedFile)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('更新安装包路径超出隔离更新目录，已拒绝执行')
    }
    if (!fs.existsSync(resolvedFile)) {
      throw new Error('已下载的安装包文件不存在，请重新下载')
    }
    const actualSha256 = await computeFileSha256(resolvedFile)
    if (actualSha256 !== payload.expectedSha256.toLowerCase()) {
      safeUnlink(resolvedFile)
      this.setState({
        phase: 'error',
        sha256Actual: actualSha256,
        verified: false,
        downloadedFilePath: null,
        errorMessage: '安装前复核 SHA-256 校验失败，已删除损坏文件，请重新下载'
      })
      throw new Error('安装前复核 SHA-256 校验失败，已删除损坏文件，请重新下载')
    }
  }

  /**
   * Removes cached installer directories for versions <= current appVersion and stale helper scripts.
   */
  cleanupStaleUpdates(): { removedCount: number } {
    if (!fs.existsSync(this.updatesDir)) return { removedCount: 0 }
    let removedCount = 0
    const now = this.nowFn()
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(this.updatesDir, { withFileTypes: true })
    } catch {
      return { removedCount: 0 }
    }

    for (const entry of entries) {
      const fullPath = path.join(this.updatesDir, entry.name)
      try {
        if (entry.isDirectory()) {
          if (entry.name === 'rollback') {
            const stat = fs.statSync(fullPath)
            if (now - stat.mtimeMs > STALE_SCRIPT_MAX_AGE_MS && this.state.phase !== 'installing') {
              fs.rmSync(fullPath, { recursive: true, force: true })
              removedCount += 1
            }
            continue
          }
          if (this.activeTargetVersion && entry.name === this.activeTargetVersion) {
            continue
          }
          const parsed = parseSemver(entry.name)
          const cmp = parsed ? compareSemver(parsed.normalized, this.appVersion) : null
          if (cmp !== null && cmp <= 0) {
            fs.rmSync(fullPath, { recursive: true, force: true })
            removedCount += 1
          }
        } else if (entry.isFile() && /^apply-update-.*\.(ps1|json)$/i.test(entry.name)) {
          const stat = fs.statSync(fullPath)
          if (now - stat.mtimeMs > STALE_SCRIPT_MAX_AGE_MS && this.state.phase !== 'installing') {
            fs.unlinkSync(fullPath)
            removedCount += 1
          }
        }
      } catch {
        // Ignore locked or already-removed entries
      }
    }
    return { removedCount }
  }

  dispose(): void {
    this.disposed = true
    this.activeRunId += 1
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    this.inFlightPromise = null
    this.activeTargetVersion = null
    this.listeners.clear()
  }

  disposeSync(): void {
    this.dispose()
  }
}

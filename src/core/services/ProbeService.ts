import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isEngineId } from '@shared/events'
import type {
  CliProbeItem,
  CliRemoteUpdateItem,
  CliUpdatesCheckResult,
  DoctorCheckSeverity,
  DoctorCliCheckItem,
  DoctorDatabaseCheckResult,
  DoctorDiagnosticsReport,
  DoctorSearchIndexCheckResult,
  DoctorSettingsCheckResult,
  DoctorStorageCheckResult,
  EnvironmentProbeResult,
  SessionSearchIndexStatus
} from '@shared/types'
import { redactDiagnosticText } from '../diagnostics/DiagnosticRedactor'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { FtsHealthCheckResult } from '../search/SessionFtsIndexService'
import { runBoundedCommand } from '../utils/runBoundedCommand'
import {
  resolveWorkBuddyCli,
  type WorkBuddyLaunchSpec
} from '../adapters/workbuddy/workbuddyCliLocator'
import type { UpdateFetchFn } from './AppUpdateService'
import {
  CLI_VERSION_BASELINES,
  evaluateCliCompatibility,
  isVersionNewer,
  normalizeSemverString
} from './VersionUtils'

const MAX_PROBE_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_PROBE_STDERR_BYTES = 256 * 1024
const CLI_UPDATE_FETCH_TIMEOUT_MS = 8_000
const CLI_UPDATE_MAX_RESPONSE_BYTES = 256 * 1024
const CODEX_NPM_LATEST_URL = 'https://registry.npmjs.org/@openai/codex/latest'
const CODEX_GITHUB_LATEST_URL = 'https://api.github.com/repos/openai/codex/releases/latest'
const CODEX_RELEASES_PAGE_URL = 'https://github.com/openai/codex/releases'
const WORKBUDDY_NPM_LATEST_URL = 'https://registry.npmjs.org/@tencent-ai/codebuddy-code/latest'
const WORKBUDDY_RELEASES_PAGE_URL = 'https://www.npmjs.com/package/@tencent-ai/codebuddy-code'

export interface CommandRunnerResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type ProbeCommandRunner = (
  command: string,
  args: string[],
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv
) => Promise<CommandRunnerResult>

export interface DoctorStatfsLike {
  bavail: number
  blocks: number
  bsize: number
}

export interface DoctorSearchIndexProbeInput {
  health: FtsHealthCheckResult
  status: SessionSearchIndexStatus
}

export interface DoctorDiagnosticsOptions {
  settingsPath: string
  dataRoot: string
  svnPath?: string | null
  workbuddyPath?: string | null
  appVersion?: string
  checkDatabase?: () => { ok: boolean; details: string[] }
  checkSearchIndex?: () => DoctorSearchIndexProbeInput | Promise<DoctorSearchIndexProbeInput>
  statfsFn?: (targetPath: string) => DoctorStatfsLike
}

const LOW_DISK_WARN_BYTES = 512 * 1024 * 1024 // 512 MB

export function sanitizeDoctorText(raw: string): string {
  return redactDiagnosticText(raw, { preserveNewlines: true })
}

function sanitizeProbeStderr(stderr: string, fallback: string): string {
  const trimmed = stderr.trim()
  if (!trimmed) return fallback
  const summary = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' | ')
    .slice(0, 300)
  return summary ? sanitizeDoctorText(summary) : fallback
}

function sanitizeCodexStartupDetails(parsed: Record<string, unknown>): Record<string, unknown> | undefined {
  const safe: Record<string, unknown> = {}
  const safeStringKeys = [
    'appServerVersion',
    'protocolVersion',
    'apiVersion',
    'model',
    'sandboxMode',
    'approvalPolicy'
  ] as const
  for (const key of safeStringKeys) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim()) {
      safe[key] = sanitizeDoctorText(value.trim().slice(0, 160))
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      safe[key] = value
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined
}

function formatDoctorBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '未知'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getUpgradeHint(name: 'agy' | 'codex' | 'workbuddy' | 'git' | 'svn'): string {
  switch (name) {
    case 'agy':
      return 'agy update'
    case 'codex':
      return 'codex update（或 npm i -g @openai/codex@latest）'
    case 'workbuddy':
      return 'npm i -g @tencent-ai/codebuddy-code@latest（或在终端执行 codebuddy update）'
    case 'git':
      return process.platform === 'win32'
        ? 'winget upgrade --id Git.Git -e'
        : '通过系统包管理器升级 git'
    case 'svn':
      return process.platform === 'win32'
        ? 'winget install --id TortoiseSVN.TortoiseSVN -e（勾选 CLI 工具并在设置页指定 svn.exe）'
        : '通过系统包管理器安装 subversion'
  }
}

export function inspectSettingsFileForDoctor(settingsPath: string): DoctorSettingsCheckResult {
  if (!fs.existsSync(settingsPath)) {
    return {
      severity: 'ok',
      exists: false,
      validJson: true,
      issues: [],
      summary: '尚未写入自定义 settings.json（使用内置默认配置）'
    }
  }

  let parsed: unknown
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8')
    parsed = JSON.parse(stripUtf8Bom(raw))
  } catch {
    return {
      severity: 'error',
      exists: true,
      validJson: false,
      issues: ['settings.json JSON 语法无效，运行时已回退为默认配置'],
      summary: 'settings.json 无法解析（JSON 语法错误）'
    }
  }

  if (!isPlainRecord(parsed)) {
    return {
      severity: 'error',
      exists: true,
      validJson: false,
      issues: ['settings.json 根节点必须为 JSON 对象'],
      summary: 'settings.json 根结构无效'
    }
  }

  const issues: string[] = []

  if (parsed.defaultEngine !== undefined && !isEngineId(parsed.defaultEngine)) {
    issues.push('defaultEngine 值无效（应为 agy、codex 或 workbuddy）')
  }
  if (
    parsed.defaultMode !== undefined &&
    parsed.defaultMode !== 'read-only' &&
    parsed.defaultMode !== 'approve-edits' &&
    parsed.defaultMode !== 'auto' &&
    parsed.defaultMode !== 'turbo'
  ) {
    issues.push('defaultMode 值无效（应为 read-only / approve-edits / auto / turbo）')
  }

  if (parsed.remoteGateway !== undefined) {
    if (!isPlainRecord(parsed.remoteGateway)) {
      issues.push('remoteGateway 配置节必须为对象')
    } else {
      const gw = parsed.remoteGateway
      if (gw.host !== undefined && gw.host !== '127.0.0.1') {
        issues.push('remoteGateway.host 非回环地址（已强制收敛为 127.0.0.1）')
      }
      if (
        gw.port !== undefined &&
        (typeof gw.port !== 'number' || !Number.isInteger(gw.port) || gw.port < 1024 || gw.port > 65535)
      ) {
        issues.push('remoteGateway.port 超出合法范围（须为 1024–65535 整数）')
      }
      if (gw.publicBaseUrl !== undefined && gw.publicBaseUrl !== null) {
        if (typeof gw.publicBaseUrl !== 'string' || !URL.canParse(gw.publicBaseUrl)) {
          issues.push('remoteGateway.publicBaseUrl 不是合法 URL')
        } else {
          const u = new URL(gw.publicBaseUrl)
          if (!['http:', 'https:'].includes(u.protocol)) {
            issues.push('remoteGateway.publicBaseUrl 仅支持 http/https 协议')
          }
          if (u.username || u.password) {
            issues.push('remoteGateway.publicBaseUrl 包含非法内嵌凭据（已被忽略）')
          }
        }
      }
    }
  }

  if (parsed.autoCompact !== undefined) {
    if (!isPlainRecord(parsed.autoCompact)) {
      issues.push('autoCompact 配置节必须为对象')
    } else {
      const ac = parsed.autoCompact
      if (
        ac.maxTokens !== undefined &&
        ac.maxTokens !== null &&
        (typeof ac.maxTokens !== 'number' || !Number.isFinite(ac.maxTokens) || ac.maxTokens <= 0)
      ) {
        issues.push('autoCompact.maxTokens 须为正数或 null')
      }
      if (
        ac.contextRatio !== undefined &&
        ac.contextRatio !== null &&
        (typeof ac.contextRatio !== 'number' ||
          !Number.isFinite(ac.contextRatio) ||
          ac.contextRatio <= 0 ||
          ac.contextRatio > 1)
      ) {
        issues.push('autoCompact.contextRatio 须在 (0, 1] 之间或 null')
      }
    }
  }

  if (parsed.watchdog !== undefined) {
    if (!isPlainRecord(parsed.watchdog)) {
      issues.push('watchdog 配置节必须为对象')
    } else {
      const wd = parsed.watchdog
      if (
        wd.stallThresholdSeconds !== undefined &&
        (typeof wd.stallThresholdSeconds !== 'number' ||
          !Number.isFinite(wd.stallThresholdSeconds) ||
          wd.stallThresholdSeconds < 30 ||
          wd.stallThresholdSeconds > 600)
      ) {
        issues.push('watchdog.stallThresholdSeconds 超出 30–600 秒范围（运行时自动夹紧）')
      }
    }
  }

  if (typeof parsed.svnPath === 'string' && parsed.svnPath.trim() && !fs.existsSync(parsed.svnPath.trim())) {
    issues.push('svnPath 指向的可执行文件不存在')
  }

  if (
    typeof parsed.workbuddyPath === 'string' &&
    parsed.workbuddyPath.trim() &&
    !fs.existsSync(parsed.workbuddyPath.trim())
  ) {
    issues.push('workbuddyPath 指向的可执行文件或目录不存在')
  }

  if (isPlainRecord(parsed.externalIde)) {
    const exe = parsed.externalIde.executablePath
    if (typeof exe === 'string' && exe.trim() && !fs.existsSync(exe.trim())) {
      issues.push('externalIde.executablePath 指向的可执行文件不存在')
    }
  }

  if (issues.length === 0) {
    return {
      severity: 'ok',
      exists: true,
      validJson: true,
      issues: [],
      summary: 'settings.json 格式与配置项校验通过'
    }
  }
  return {
    severity: 'warn',
    exists: true,
    validJson: true,
    issues,
    summary: `检测到 ${issues.length} 项配置告警（已安全降级或需人工修正）`
  }
}

function checkPrivateStorageHealth(
  dataRoot: string,
  statfsFn?: (targetPath: string) => DoctorStatfsLike
): DoctorStorageCheckResult {
  let writable = false
  try {
    fs.mkdirSync(dataRoot, { recursive: true })
    const probeFile = path.join(dataRoot, `.doctor-write-probe-${crypto.randomUUID()}.tmp`)
    fs.writeFileSync(probeFile, 'ok', 'utf8')
    fs.rmSync(probeFile, { force: true })
    writable = true
  } catch {
    writable = false
  }

  let availableBytes: number | null = null
  let totalBytes: number | null = null
  try {
    const stats = statfsFn ? statfsFn(dataRoot) : fs.statfsSync(dataRoot)
    const bsize = Number(stats.bsize)
    const bavail = Number(stats.bavail)
    const blocks = Number(stats.blocks)
    if (Number.isFinite(bsize) && bsize > 0) {
      if (Number.isFinite(bavail) && bavail >= 0) availableBytes = Math.floor(bavail * bsize)
      if (Number.isFinite(blocks) && blocks >= 0) totalBytes = Math.floor(blocks * bsize)
    }
  } catch {
    availableBytes = null
    totalBytes = null
  }

  if (!writable) {
    return {
      severity: 'error',
      writable: false,
      availableBytes,
      totalBytes,
      summary: '私有数据目录不可写，请检查磁盘权限或存储空间'
    }
  }

  if (availableBytes !== null && availableBytes < LOW_DISK_WARN_BYTES) {
    return {
      severity: 'warn',
      writable: true,
      availableBytes,
      totalBytes,
      summary: `私有数据目录可写，但磁盘可用空间偏低（剩余 ${formatDoctorBytes(availableBytes)}）`
    }
  }

  return {
    severity: 'ok',
    writable: true,
    availableBytes,
    totalBytes,
    summary:
      availableBytes !== null
        ? `私有数据目录可写 · 磁盘可用 ${formatDoctorBytes(availableBytes)}${totalBytes !== null ? ` / 共 ${formatDoctorBytes(totalBytes)}` : ''}`
        : '私有数据目录可写'
  }
}

function maxSeverity(list: readonly DoctorCheckSeverity[]): DoctorCheckSeverity {
  if (list.includes('error')) return 'error'
  if (list.includes('warn')) return 'warn'
  return 'ok'
}

export interface ProbeServiceOptions {
  fetchFn?: UpdateFetchFn
  now?: () => number
  cliUpdateTimeoutMs?: number
  resolveWorkBuddyCliFn?: (customPath?: string | null) => WorkBuddyLaunchSpec | null
}

export class ProbeService {
  private readonly runner: ProbeCommandRunner
  private readonly fetchFn: UpdateFetchFn
  private readonly nowFn: () => number
  private readonly cliUpdateTimeoutMs: number
  private readonly resolveWorkBuddyCliFn: (customPath?: string | null) => WorkBuddyLaunchSpec | null
  private readonly activeControllers = new Set<AbortController>()
  private cliUpdatesInFlight: Promise<CliUpdatesCheckResult> | null = null
  private disposed = false

  constructor(runner?: ProbeCommandRunner, options?: ProbeServiceOptions) {
    this.runner =
      runner ?? ((cmd, args, timeoutMs, env) => this.runTrackedCommand(cmd, args, timeoutMs, env))
    this.fetchFn = options?.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.nowFn = options?.now ?? (() => Date.now())
    this.cliUpdateTimeoutMs = options?.cliUpdateTimeoutMs ?? CLI_UPDATE_FETCH_TIMEOUT_MS
    this.resolveWorkBuddyCliFn =
      options?.resolveWorkBuddyCliFn ?? ((customPath) => resolveWorkBuddyCli({ customPath }))
  }

  private async runTrackedCommand(
    command: string,
    args: string[],
    timeoutMs = 8000,
    env?: NodeJS.ProcessEnv
  ): Promise<CommandRunnerResult> {
    if (this.disposed) {
      return { stdout: '', stderr: 'ProbeService is disposed', exitCode: 1 }
    }
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      const res = await runBoundedCommand(command, args, {
        timeoutMs,
        maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
        maxStderrBytes: MAX_PROBE_STDERR_BYTES,
        ...(env ? { env: { ...process.env, ...env } } : {}),
        signal: ac.signal
      })
      return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode }
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
  }

  disposeSync(): void {
    this.dispose()
  }

  async probeAll(options?: {
    svnPath?: string | null
    workbuddyPath?: string | null
  }): Promise<EnvironmentProbeResult> {
    const [agy, codex, workbuddy, git, svn] = await Promise.all([
      this.probeAgy(),
      this.probeCodex(),
      this.probeWorkBuddy(options?.workbuddyPath ?? null),
      this.probeGit(),
      this.probeSvn(options?.svnPath ?? null)
    ])

    return {
      checkedAt: Date.now(),
      agy,
      codex,
      workbuddy,
      git,
      svn
    }
  }

  async probeAgy(): Promise<CliProbeItem> {
    const minRecommendedVersion = CLI_VERSION_BASELINES.agy
    const res = await this.runner('agy', ['--version'])
    if (res.exitCode === 0) {
      const rawVersion = res.stdout.trim().split(/\r?\n/)[0] || null
      const version = rawVersion ? sanitizeDoctorText(rawVersion) : null
      const compatibility = evaluateCliCompatibility(true, version, minRecommendedVersion)
      const baseMsg = version ? `Antigravity CLI 就绪 (${version})` : 'Antigravity CLI 就绪'
      const message =
        compatibility === 'outdated'
          ? `${baseMsg}，低于推荐基线 ${minRecommendedVersion}，部分 ACP 能力可能异常，建议运行 agy update 升级`
          : baseMsg
      return {
        name: 'agy',
        available: true,
        version,
        executablePath: 'agy',
        message,
        minRecommendedVersion,
        compatibility,
        upgradeCommand: 'agy update'
      }
    }
    return {
      name: 'agy',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 agy CLI：${sanitizeProbeStderr(res.stderr, '请确认已安装并加入 PATH')}`,
      minRecommendedVersion,
      compatibility: 'missing',
      upgradeCommand: 'agy update'
    }
  }

  async probeCodex(): Promise<CliProbeItem> {
    const minRecommendedVersion = CLI_VERSION_BASELINES.codex
    const res = await this.runner('codex', ['app-server', '--print-startup-config'])
    if (res.exitCode === 0) {
      let version: string | null = null
      let details: Record<string, unknown> | undefined
      try {
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>
        if (typeof parsed.appServerVersion === 'string') {
          version = sanitizeDoctorText(parsed.appServerVersion)
        }
        details = sanitizeCodexStartupDetails(parsed)
      } catch {
        const rawVersion = res.stdout.trim().split(/\r?\n/)[0] || null
        version = rawVersion ? sanitizeDoctorText(rawVersion) : null
      }
      const compatibility = evaluateCliCompatibility(true, version, minRecommendedVersion)
      const baseMsg = version ? `Codex app-server 就绪 (${version})` : 'Codex app-server 就绪'
      const message =
        compatibility === 'outdated'
          ? `${baseMsg}，低于推荐基线 ${minRecommendedVersion}，部分 app-server 协议可能异常，建议运行 codex update 升级`
          : baseMsg
      return {
        name: 'codex',
        available: true,
        version,
        executablePath: 'codex',
        message,
        minRecommendedVersion,
        compatibility,
        upgradeCommand: 'codex update',
        ...(details ? { details } : {})
      }
    }
    return {
      name: 'codex',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 codex CLI：${sanitizeProbeStderr(res.stderr, '请确认已安装并加入 PATH')}`,
      minRecommendedVersion,
      compatibility: 'missing',
      upgradeCommand: 'codex update'
    }
  }

  async probeWorkBuddy(configuredPath?: string | null): Promise<CliProbeItem> {
    const minRecommendedVersion = CLI_VERSION_BASELINES.workbuddy
    const trimmedCustom = configuredPath?.trim() || null
    const spec = this.resolveWorkBuddyCliFn(trimmedCustom)
    if (!spec) {
      return {
        name: 'workbuddy',
        available: false,
        version: null,
        executablePath: trimmedCustom ? sanitizeDoctorText(trimmedCustom) : null,
        message: trimmedCustom
          ? `已配置的 WorkBuddy CLI 路径无效：${sanitizeDoctorText(trimmedCustom)}`
          : '未检测到 WorkBuddy / CodeBuddy CLI（可选；可执行 npm i -g @tencent-ai/codebuddy-code 安装后运行 codebuddy 登录）',
        minRecommendedVersion,
        compatibility: 'missing',
        upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest'
      }
    }

    const res = await this.runner(
      spec.command,
      [...spec.argsPrefix, ...spec.versionArgs],
      undefined,
      spec.env
    )
    if (res.exitCode === 0) {
      const rawVersion = res.stdout.trim().split(/\r?\n/)[0] || null
      const version = rawVersion ? sanitizeDoctorText(rawVersion) : null
      const compatibility = evaluateCliCompatibility(true, version, minRecommendedVersion)
      const variantLabel =
        spec.variant === 'desktop-lite-wb'
          ? '（WorkBuddy 桌面端内置 CLI，推荐安装独立版 codebuddy 完成登录）'
          : ''
      const baseMsg = version
        ? `WorkBuddy CLI 就绪 (${version})${variantLabel}`
        : `WorkBuddy CLI 就绪${variantLabel}`
      const message =
        compatibility === 'outdated'
          ? `${baseMsg}，低于推荐基线 ${minRecommendedVersion}，建议升级 @tencent-ai/codebuddy-code`
          : baseMsg
      return {
        name: 'workbuddy',
        available: true,
        version,
        executablePath: sanitizeDoctorText(spec.displayPath),
        message,
        minRecommendedVersion,
        compatibility,
        upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest',
        details: {
          variant: spec.variant,
          source: spec.source
        }
      }
    }

    return {
      name: 'workbuddy',
      available: false,
      version: null,
      executablePath: sanitizeDoctorText(spec.displayPath),
      message: `WorkBuddy CLI 检测失败：${sanitizeProbeStderr(res.stderr, '无法读取版本号')}`,
      minRecommendedVersion,
      compatibility: 'missing',
      upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest'
    }
  }

  async probeGit(): Promise<CliProbeItem> {
    const res = await this.runner('git', ['--version'])
    if (res.exitCode === 0) {
      const rawVersion = res.stdout.trim().split(/\r?\n/)[0] || null
      const version = rawVersion ? sanitizeDoctorText(rawVersion) : null
      return {
        name: 'git',
        available: true,
        version,
        executablePath: 'git',
        message: version ? `Git 就绪 (${version})` : 'Git 就绪'
      }
    }
    return {
      name: 'git',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 git：${sanitizeProbeStderr(res.stderr, 'Git VCS 能力将不可用')}`
    }
  }

  async probeSvn(configuredPath: string | null): Promise<CliProbeItem> {
    const target = configuredPath && configuredPath.trim() ? configuredPath.trim() : 'svn'
    if (configuredPath && configuredPath.trim() && !fs.existsSync(configuredPath.trim())) {
      const safePath = sanitizeDoctorText(configuredPath.trim())
      return {
        name: 'svn',
        available: false,
        version: null,
        executablePath: safePath,
        message: `已配置的 svn.exe 路径不存在（降级跳过，不影响启动）：${safePath}`
      }
    }

    const res = await this.runner(target, ['--version', '--quiet'])
    if (res.exitCode === 0) {
      const rawVersion = res.stdout.trim().split(/\r?\n/)[0] || null
      const version = rawVersion ? sanitizeDoctorText(rawVersion) : null
      return {
        name: 'svn',
        available: true,
        version,
        executablePath: sanitizeDoctorText(target),
        message: version ? `SVN 就绪 (${version})` : 'SVN 就绪'
      }
    }
    return {
      name: 'svn',
      available: false,
      version: null,
      executablePath: configuredPath ? sanitizeDoctorText(configuredPath) : null,
      message:
        '未检测到 svn.exe（已降级，不影响应用启动；如需 SVN 支持请安装 TortoiseSVN CLI / SlikSVN 并在设置页指定路径）'
    }
  }

  private async fetchJsonWithTimeout(
    url: string,
    headers: Record<string, string>
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    if (this.disposed) {
      return { ok: false, error: 'ProbeService 已释放' }
    }
    const ac = new AbortController()
    this.activeControllers.add(ac)
    const timer = setTimeout(() => ac.abort(), this.cliUpdateTimeoutMs)
    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers,
        signal: ac.signal
      })
      if (response.status === 403 || response.status === 429) {
        return { ok: false, error: '上游版本查询触发频率限制，请稍后重试' }
      }
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}` }
      }
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > CLI_UPDATE_MAX_RESPONSE_BYTES) {
        return { ok: false, error: '响应体积超出安全上限' }
      }
      const parsed = JSON.parse(text) as unknown
      if (!isPlainRecord(parsed)) {
        return { ok: false, error: '响应 JSON 格式无效' }
      }
      return { ok: true, data: parsed }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { ok: false, error: '查询超时，请检查网络连接' }
      }
      return {
        ok: false,
        error: sanitizeDoctorText(err instanceof Error ? err.message : String(err)).slice(0, 180)
      }
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(ac)
    }
  }

  private async fetchLatestCodexVersion(): Promise<
    { ok: true; latestVersion: string; releaseUrl: string } | { ok: false; error: string }
  > {
    const npmRes = await this.fetchJsonWithTimeout(CODEX_NPM_LATEST_URL, {
      Accept: 'application/json',
      'User-Agent': 'Patchbay'
    })
    if (npmRes.ok) {
      const ver = normalizeSemverString(
        typeof npmRes.data.version === 'string' ? npmRes.data.version : null
      )
      if (ver) {
        return { ok: true, latestVersion: ver, releaseUrl: CODEX_RELEASES_PAGE_URL }
      }
    }

    const ghRes = await this.fetchJsonWithTimeout(CODEX_GITHUB_LATEST_URL, {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Patchbay'
    })
    if (ghRes.ok) {
      const tag = typeof ghRes.data.tag_name === 'string' ? ghRes.data.tag_name : null
      const ver = normalizeSemverString(tag)
      if (ver) {
        return { ok: true, latestVersion: ver, releaseUrl: CODEX_RELEASES_PAGE_URL }
      }
    }

    return {
      ok: false,
      error: npmRes.ok ? '未解析到有效版本号' : npmRes.error
    }
  }

  private async fetchLatestWorkBuddyVersion(): Promise<
    { ok: true; latestVersion: string; releaseUrl: string } | { ok: false; error: string }
  > {
    const npmRes = await this.fetchJsonWithTimeout(WORKBUDDY_NPM_LATEST_URL, {
      Accept: 'application/json',
      'User-Agent': 'Patchbay'
    })
    if (npmRes.ok) {
      const ver = normalizeSemverString(
        typeof npmRes.data.version === 'string' ? npmRes.data.version : null
      )
      if (ver) {
        return { ok: true, latestVersion: ver, releaseUrl: WORKBUDDY_RELEASES_PAGE_URL }
      }
    }
    return {
      ok: false,
      error: npmRes.ok ? '未解析到有效版本号' : npmRes.error
    }
  }

  /**
   * Manually triggered, strictly read-only CLI remote update check:
   * - `codex`: queries public npm registry (with GitHub Releases fallback) via HTTP without running updates.
   * - `agy`: explicitly reports `unsupported` because `agy update` has no read-only check flag and no public version API.
   * - `workbuddy`: queries public npm registry for `@tencent-ai/codebuddy-code`.
   */
  async checkCliUpdates(options?: { workbuddyPath?: string | null }): Promise<CliUpdatesCheckResult> {
    if (this.cliUpdatesInFlight) {
      return this.cliUpdatesInFlight
    }
    const promise = this.performCheckCliUpdates(options?.workbuddyPath ?? null).finally(() => {
      if (this.cliUpdatesInFlight === promise) {
        this.cliUpdatesInFlight = null
      }
    })
    this.cliUpdatesInFlight = promise
    return promise
  }

  private async performCheckCliUpdates(workbuddyPath?: string | null): Promise<CliUpdatesCheckResult> {
    const [agyProbe, codexProbe, workbuddyProbe, codexRemote, workbuddyRemote] = await Promise.all([
      this.probeAgy(),
      this.probeCodex(),
      this.probeWorkBuddy(workbuddyPath),
      this.fetchLatestCodexVersion(),
      this.fetchLatestWorkBuddyVersion()
    ])
    const checkedAt = this.nowFn()

    const codexCurrent = normalizeSemverString(codexProbe.version) ?? codexProbe.version
    const codexCompat = codexProbe.compatibility ?? 'missing'
    let codexItem: CliRemoteUpdateItem
    if (!codexRemote.ok) {
      codexItem = {
        name: 'codex',
        availableLocally: codexProbe.available,
        currentVersion: codexCurrent,
        minRecommendedVersion: CLI_VERSION_BASELINES.codex,
        compatibility: codexCompat,
        remoteStatus: 'error',
        latestVersion: null,
        releaseUrl: CODEX_RELEASES_PAGE_URL,
        upgradeCommand: 'codex update',
        alternativeUpgradeCommand: 'npm i -g @openai/codex@latest',
        message: `Codex 远端版本查询失败：${codexRemote.error}`,
        checkedAt
      }
    } else if (!codexProbe.available) {
      codexItem = {
        name: 'codex',
        availableLocally: false,
        currentVersion: null,
        minRecommendedVersion: CLI_VERSION_BASELINES.codex,
        compatibility: 'missing',
        remoteStatus: 'update-available',
        latestVersion: codexRemote.latestVersion,
        releaseUrl: codexRemote.releaseUrl,
        upgradeCommand: 'npm i -g @openai/codex@latest',
        alternativeUpgradeCommand: 'codex update',
        message: `本机未安装 codex CLI；官方最新版本为 ${codexRemote.latestVersion}`,
        checkedAt
      }
    } else if (isVersionNewer(codexRemote.latestVersion, codexCurrent)) {
      codexItem = {
        name: 'codex',
        availableLocally: true,
        currentVersion: codexCurrent,
        minRecommendedVersion: CLI_VERSION_BASELINES.codex,
        compatibility: codexCompat,
        remoteStatus: 'update-available',
        latestVersion: codexRemote.latestVersion,
        releaseUrl: codexRemote.releaseUrl,
        upgradeCommand: 'codex update',
        alternativeUpgradeCommand: 'npm i -g @openai/codex@latest',
        message: `发现 Codex CLI 新版本：${codexCurrent ?? '未知'} → ${codexRemote.latestVersion}（建议在无活跃任务时手动升级）`,
        checkedAt
      }
    } else {
      codexItem = {
        name: 'codex',
        availableLocally: true,
        currentVersion: codexCurrent,
        minRecommendedVersion: CLI_VERSION_BASELINES.codex,
        compatibility: codexCompat,
        remoteStatus: 'up-to-date',
        latestVersion: codexRemote.latestVersion,
        releaseUrl: codexRemote.releaseUrl,
        upgradeCommand: 'codex update',
        alternativeUpgradeCommand: 'npm i -g @openai/codex@latest',
        message: `Codex CLI 已是最新版本 (${codexCurrent ?? codexRemote.latestVersion})`,
        checkedAt
      }
    }

    const agyCurrent = normalizeSemverString(agyProbe.version) ?? agyProbe.version
    const agyCompat = agyProbe.compatibility ?? 'missing'
    const agyItem: CliRemoteUpdateItem = {
      name: 'agy',
      availableLocally: agyProbe.available,
      currentVersion: agyCurrent,
      minRecommendedVersion: CLI_VERSION_BASELINES.agy,
      compatibility: agyCompat,
      remoteStatus: 'unsupported',
      latestVersion: null,
      releaseUrl: null,
      upgradeCommand: 'agy update',
      alternativeUpgradeCommand: null,
      message: !agyProbe.available
        ? '本机未检测到 agy CLI；Antigravity CLI 暂未提供公开只读版本查询接口。'
        : agyCompat === 'outdated'
          ? `当前 agy ${agyCurrent ?? ''} 低于推荐基线 ${CLI_VERSION_BASELINES.agy}；agy 暂不支持只读远端版本检测，请在无活跃任务时手动执行 agy update。`
          : `当前 agy ${agyCurrent ?? '已就绪'}（满足基线 >= ${CLI_VERSION_BASELINES.agy}）；agy 暂不支持无副作用远端检查，如需更新请在无活跃任务时手动执行 agy update。`,
      checkedAt
    }

    const wbCurrent = normalizeSemverString(workbuddyProbe.version) ?? workbuddyProbe.version
    const wbCompat = workbuddyProbe.compatibility ?? 'missing'
    let workbuddyItem: CliRemoteUpdateItem
    if (!workbuddyRemote.ok) {
      workbuddyItem = {
        name: 'workbuddy',
        availableLocally: workbuddyProbe.available,
        currentVersion: wbCurrent,
        minRecommendedVersion: CLI_VERSION_BASELINES.workbuddy,
        compatibility: wbCompat,
        remoteStatus: 'error',
        latestVersion: null,
        releaseUrl: WORKBUDDY_RELEASES_PAGE_URL,
        upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest',
        alternativeUpgradeCommand: 'codebuddy update',
        message: `WorkBuddy 远端版本查询失败：${workbuddyRemote.error}`,
        checkedAt
      }
    } else if (!workbuddyProbe.available) {
      workbuddyItem = {
        name: 'workbuddy',
        availableLocally: false,
        currentVersion: null,
        minRecommendedVersion: CLI_VERSION_BASELINES.workbuddy,
        compatibility: 'missing',
        remoteStatus: 'update-available',
        latestVersion: workbuddyRemote.latestVersion,
        releaseUrl: workbuddyRemote.releaseUrl,
        upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest',
        alternativeUpgradeCommand: 'codebuddy update',
        message: `本机未安装 WorkBuddy / CodeBuddy CLI；官方最新版本为 ${workbuddyRemote.latestVersion}`,
        checkedAt
      }
    } else if (isVersionNewer(workbuddyRemote.latestVersion, wbCurrent)) {
      workbuddyItem = {
        name: 'workbuddy',
        availableLocally: true,
        currentVersion: wbCurrent,
        minRecommendedVersion: CLI_VERSION_BASELINES.workbuddy,
        compatibility: wbCompat,
        remoteStatus: 'update-available',
        latestVersion: workbuddyRemote.latestVersion,
        releaseUrl: workbuddyRemote.releaseUrl,
        upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest',
        alternativeUpgradeCommand: 'codebuddy update',
        message: `发现 WorkBuddy CLI 新版本：${wbCurrent ?? '未知'} → ${workbuddyRemote.latestVersion}`,
        checkedAt
      }
    } else {
      workbuddyItem = {
        name: 'workbuddy',
        availableLocally: true,
        currentVersion: wbCurrent,
        minRecommendedVersion: CLI_VERSION_BASELINES.workbuddy,
        compatibility: wbCompat,
        remoteStatus: 'up-to-date',
        latestVersion: workbuddyRemote.latestVersion,
        releaseUrl: workbuddyRemote.releaseUrl,
        upgradeCommand: 'npm i -g @tencent-ai/codebuddy-code@latest',
        alternativeUpgradeCommand: 'codebuddy update',
        message: `WorkBuddy CLI 已是最新版本 (${wbCurrent ?? workbuddyRemote.latestVersion})`,
        checkedAt
      }
    }

    return {
      checkedAt,
      codex: codexItem,
      agy: agyItem,
      workbuddy: workbuddyItem
    }
  }

  async runDoctorDiagnostics(options: DoctorDiagnosticsOptions): Promise<DoctorDiagnosticsReport> {
    const probe = await this.probeAll({
      svnPath: options.svnPath ?? null,
      workbuddyPath: options.workbuddyPath ?? null
    })
    const workbuddyProbe: CliProbeItem =
      probe.workbuddy ?? (await this.probeWorkBuddy(options.workbuddyPath ?? null))
    const checkedAt = Date.now()
    const allEnginesMissing =
      !probe.agy.available && !probe.codex.available && !workbuddyProbe.available

    const toDoctorCli = (item: CliProbeItem, severity: DoctorCheckSeverity): DoctorCliCheckItem => ({
      name: item.name,
      available: item.available,
      severity,
      version: item.version ? sanitizeDoctorText(item.version) : null,
      executablePath: item.executablePath ? sanitizeDoctorText(item.executablePath) : null,
      message: sanitizeDoctorText(item.message),
      upgradeHint: getUpgradeHint(item.name),
      ...(item.minRecommendedVersion !== undefined
        ? { minRecommendedVersion: item.minRecommendedVersion }
        : {}),
      ...(item.compatibility !== undefined ? { compatibility: item.compatibility } : {})
    })

    const hasConfiguredSvn = Boolean(options.svnPath && options.svnPath.trim())
    const hasConfiguredWorkBuddy = Boolean(options.workbuddyPath && options.workbuddyPath.trim())
    const resolveEngineSeverity = (item: CliProbeItem, optional = false): DoctorCheckSeverity => {
      if (!item.available) {
        if (allEnginesMissing) return 'error'
        if (optional) return hasConfiguredWorkBuddy ? 'warn' : 'ok'
        return 'warn'
      }
      if (item.compatibility === 'outdated') return 'warn'
      return 'ok'
    }
    const cli = {
      agy: toDoctorCli(probe.agy, resolveEngineSeverity(probe.agy)),
      codex: toDoctorCli(probe.codex, resolveEngineSeverity(probe.codex)),
      workbuddy: toDoctorCli(workbuddyProbe, resolveEngineSeverity(workbuddyProbe, true)),
      git: toDoctorCli(probe.git, probe.git.available ? 'ok' : 'warn'),
      svn: toDoctorCli(probe.svn, probe.svn.available ? 'ok' : hasConfiguredSvn ? 'warn' : 'ok')
    }

    const settings = inspectSettingsFileForDoctor(options.settingsPath)

    const dbRaw = options.checkDatabase
      ? options.checkDatabase()
      : { ok: true, details: ['ok'] }
    const safeDbDetails = dbRaw.details.map((line) => sanitizeDoctorText(line)).slice(0, 12)
    const database: DoctorDatabaseCheckResult = {
      severity: dbRaw.ok ? 'ok' : 'error',
      ok: dbRaw.ok,
      details: safeDbDetails,
      summary: dbRaw.ok
        ? 'SQLite PRAGMA quick_check 通过'
        : `SQLite 完整性异常：${safeDbDetails[0] ?? '请检查或从备份还原'}`
    }

    const storage = checkPrivateStorageHealth(options.dataRoot, options.statfsFn)

    let searchIndex: DoctorSearchIndexCheckResult | undefined
    if (options.checkSearchIndex) {
      try {
        const probeRes = await options.checkSearchIndex()
        const { health, status } = probeRes
        const safeDetails = health.details.map((line) => sanitizeDoctorText(line)).slice(0, 12)
        const rawDegraded = status.degradedReason ?? health.degradedReason
        const safeDegraded = rawDegraded ? sanitizeDoctorText(rawDegraded) : null
        const safeSqliteVersion =
          status.sqliteVersion ?? health.sqliteVersion
            ? sanitizeDoctorText((status.sqliteVersion ?? health.sqliteVersion)!)
            : null

        let severity: DoctorCheckSeverity = 'ok'
        let ok = true
        let summary: string
        if (status.state === 'disabled') {
          severity = 'ok'
          ok = true
          summary = 'FTS5 全文索引未启用（当前使用内存搜索）'
        } else if (
          status.state === 'degraded-memory' ||
          !health.ok ||
          !health.quickCheckOk ||
          !health.ftsIntegrityOk
        ) {
          severity = 'warn'
          ok = false
          summary = safeDegraded
            ? `FTS5 全文索引已降级为内存搜索：${safeDegraded}`
            : 'FTS5 全文索引完整性异常，已自动降级为内存搜索（建议点击重建全文索引）'
        } else if (status.state === 'indexing' || status.rebuilding) {
          severity = 'ok'
          ok = true
          summary = `FTS5 全文索引构建中（已索引 ${status.indexedSessions}/${status.totalSessions} 会话，${status.indexedMessages} 条消息）`
        } else {
          severity = 'ok'
          ok = true
          summary = `FTS5 全文索引正常（已索引 ${status.indexedSessions}/${status.totalSessions} 会话，${status.indexedMessages} 条消息，占用 ${formatDoctorBytes(status.dbSizeBytes)}）`
        }

        searchIndex = {
          severity,
          ok,
          state: status.state,
          sqliteVersion: safeSqliteVersion,
          fts5Available: status.fts5Available || health.fts5Available,
          quickCheckOk: health.quickCheckOk,
          ftsIntegrityOk: health.ftsIntegrityOk,
          indexedSessions: status.indexedSessions,
          indexedMessages: status.indexedMessages,
          totalSessions: status.totalSessions,
          dbSizeBytes: status.dbSizeBytes,
          corruptRecoveryCount: Math.max(status.corruptRecoveryCount, health.corruptRecoveryCount),
          degradedReason: safeDegraded,
          details: safeDetails,
          summary
        }
      } catch (err) {
        const msg = sanitizeDoctorText(err instanceof Error ? err.message : String(err))
        searchIndex = {
          severity: 'warn',
          ok: false,
          state: 'degraded-memory',
          sqliteVersion: null,
          fts5Available: false,
          quickCheckOk: false,
          ftsIntegrityOk: false,
          indexedSessions: 0,
          indexedMessages: 0,
          totalSessions: 0,
          dbSizeBytes: 0,
          corruptRecoveryCount: 0,
          degradedReason: msg,
          details: [msg],
          summary: `FTS5 全文索引自检异常（已降级）：${msg}`
        }
      }
    }

    const severities: DoctorCheckSeverity[] = [
      cli.agy.severity,
      cli.codex.severity,
      cli.workbuddy.severity,
      cli.git.severity,
      cli.svn.severity,
      settings.severity,
      database.severity,
      storage.severity
    ]
    if (searchIndex) {
      severities.push(searchIndex.severity)
    }
    const overallStatus = maxSeverity(severities)

    const appVersion = options.appVersion ? sanitizeDoctorText(options.appVersion) : '0.1.0'
    const platform = `${process.platform}-${process.arch}`
    const nodeVersion = process.version

    const summaryLines = [
      '=== Patchbay Doctor Diagnostics (Redacted / Zero-Credential) ===',
      `CheckedAt: ${new Date(checkedAt).toISOString()}`,
      `Overall: ${overallStatus.toUpperCase()}`,
      `App: Patchbay ${appVersion} | Platform: ${platform} | Node: ${nodeVersion}`,
      '',
      '[CLI]',
      ...(['agy', 'codex', 'workbuddy', 'git', 'svn'] as const).map((k) => {
        const c = cli[k]
        const ver = c.version ?? 'n/a'
        const statusLabel = c.severity.toUpperCase()
        return `- ${k}: ${statusLabel} (version=${ver}) | ${c.message}`
      }),
      '',
      '[Settings]',
      `- Status: ${settings.severity.toUpperCase()} | ${settings.summary}`,
      ...settings.issues.map((issue) => `  * ${issue}`),
      '',
      '[Database]',
      `- PRAGMA quick_check: ${database.ok ? 'OK' : 'ERROR'} | ${database.summary}`,
      '',
      '[Storage]',
      `- PrivateDataDir: ${storage.writable ? 'WRITABLE' : 'UNWRITABLE'} | ${storage.summary}`
    ]

    if (searchIndex) {
      summaryLines.push(
        '',
        '[SearchIndex]',
        `- FTS5: ${searchIndex.severity.toUpperCase()} (state=${searchIndex.state}, sqlite=${searchIndex.sqliteVersion ?? 'n/a'}, fts5=${searchIndex.fts5Available ? 'yes' : 'no'}, quickCheck=${searchIndex.quickCheckOk ? 'ok' : 'fail'}, ftsIntegrity=${searchIndex.ftsIntegrityOk ? 'ok' : 'fail'}) | ${searchIndex.summary}`
      )
      if (searchIndex.degradedReason) {
        summaryLines.push(`  * DegradedReason: ${searchIndex.degradedReason}`)
      }
    }

    const redactedSummaryText = sanitizeDoctorText(summaryLines.join('\n'))

    return {
      checkedAt,
      overallStatus,
      platform,
      nodeVersion,
      appVersion,
      cli,
      settings,
      database,
      storage,
      ...(searchIndex ? { searchIndex } : {}),
      redactedSummaryText
    }
  }
}

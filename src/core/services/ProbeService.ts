import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  CliProbeItem,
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

const MAX_PROBE_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_PROBE_STDERR_BYTES = 256 * 1024

export interface CommandRunnerResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type ProbeCommandRunner = (
  command: string,
  args: string[],
  timeoutMs?: number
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

function getUpgradeHint(name: 'agy' | 'codex' | 'git' | 'svn'): string {
  switch (name) {
    case 'agy':
      return '通过 Antigravity 官方更新渠道升级 agy CLI'
    case 'codex':
      return 'npm i -g @openai/codex@latest'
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

  if (parsed.defaultEngine !== undefined && parsed.defaultEngine !== 'agy' && parsed.defaultEngine !== 'codex') {
    issues.push('defaultEngine 值无效（应为 agy 或 codex）')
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

export class ProbeService {
  private readonly runner: ProbeCommandRunner
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(runner?: ProbeCommandRunner) {
    this.runner = runner ?? ((cmd, args, timeoutMs) => this.runTrackedCommand(cmd, args, timeoutMs))
  }

  private async runTrackedCommand(
    command: string,
    args: string[],
    timeoutMs = 8000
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

  async probeAll(options?: { svnPath?: string | null }): Promise<EnvironmentProbeResult> {
    const [agy, codex, git, svn] = await Promise.all([
      this.probeAgy(),
      this.probeCodex(),
      this.probeGit(),
      this.probeSvn(options?.svnPath ?? null)
    ])

    return {
      checkedAt: Date.now(),
      agy,
      codex,
      git,
      svn
    }
  }

  async probeAgy(): Promise<CliProbeItem> {
    const res = await this.runner('agy', ['--version'])
    if (res.exitCode === 0) {
      const rawVersion = res.stdout.trim().split(/\r?\n/)[0] || null
      const version = rawVersion ? sanitizeDoctorText(rawVersion) : null
      return {
        name: 'agy',
        available: true,
        version,
        executablePath: 'agy',
        message: version ? `Antigravity CLI 就绪 (${version})` : 'Antigravity CLI 就绪'
      }
    }
    return {
      name: 'agy',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 agy CLI：${sanitizeProbeStderr(res.stderr, '请确认已安装并加入 PATH')}`
    }
  }

  async probeCodex(): Promise<CliProbeItem> {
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
      return {
        name: 'codex',
        available: true,
        version,
        executablePath: 'codex',
        message: version ? `Codex app-server 就绪 (${version})` : 'Codex app-server 就绪',
        ...(details ? { details } : {})
      }
    }
    return {
      name: 'codex',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 codex CLI：${sanitizeProbeStderr(res.stderr, '请确认已安装并加入 PATH')}`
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

  async runDoctorDiagnostics(options: DoctorDiagnosticsOptions): Promise<DoctorDiagnosticsReport> {
    const probe = await this.probeAll({ svnPath: options.svnPath ?? null })
    const checkedAt = Date.now()
    const bothEnginesMissing = !probe.agy.available && !probe.codex.available

    const toDoctorCli = (item: CliProbeItem, severity: DoctorCheckSeverity): DoctorCliCheckItem => ({
      name: item.name,
      available: item.available,
      severity,
      version: item.version ? sanitizeDoctorText(item.version) : null,
      executablePath: item.executablePath ? sanitizeDoctorText(item.executablePath) : null,
      message: sanitizeDoctorText(item.message),
      upgradeHint: getUpgradeHint(item.name)
    })

    const hasConfiguredSvn = Boolean(options.svnPath && options.svnPath.trim())
    const cli = {
      agy: toDoctorCli(probe.agy, probe.agy.available ? 'ok' : bothEnginesMissing ? 'error' : 'warn'),
      codex: toDoctorCli(probe.codex, probe.codex.available ? 'ok' : bothEnginesMissing ? 'error' : 'warn'),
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
      ...(['agy', 'codex', 'git', 'svn'] as const).map((k) => {
        const c = cli[k]
        const ver = c.version ?? 'n/a'
        const statusLabel = c.available ? 'OK' : c.severity.toUpperCase()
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

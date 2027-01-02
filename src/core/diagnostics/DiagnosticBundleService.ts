import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import type {
  CacheStats,
  DiagnosticZipEntrySummary,
  DiagnosticZipExportOptions,
  DiagnosticZipExportResult,
  DoctorDiagnosticsReport,
  PatchbaySettings,
  SessionSearchIndexStatus
} from '@shared/types'
import type { PatchbayPaths } from '../paths'
import {
  assertNotBlacklistedEntryName,
  assertNotBlacklistedSourcePath,
  DIAGNOSTIC_REDACTOR_VERSION,
  redactDiagnosticTextWithStats,
  redactDiagnosticValue,
  runPostSanitizeAuditGate,
  type DiagnosticRedactorOptions,
  type PostSanitizeAuditOptions
} from './DiagnosticRedactor'
import { ZeroDepZipWriter } from './ZeroDepZipWriter'

export const DIAGNOSTIC_MANIFEST_MAX_BYTES = 32 * 1024
export const DIAGNOSTIC_DOCTOR_JSON_MAX_BYTES = 64 * 1024
export const DIAGNOSTIC_DOCTOR_SUMMARY_MAX_BYTES = 32 * 1024
export const DIAGNOSTIC_RUNTIME_STATS_MAX_BYTES = 32 * 1024
export const DIAGNOSTIC_SETTINGS_SUMMARY_MAX_BYTES = 32 * 1024
export const DIAGNOSTIC_MAIN_LOG_MAX_BYTES = 256 * 1024
export const DIAGNOSTIC_REMOTE_AUDIT_MAX_BYTES = 64 * 1024

export interface DiagnosticBundleDatabaseCounts {
  projectGroups: number
  projects: number
  sessionGroups: number
  sessions: number
  usageRecords: number
  diffBaselines: number
  globalPlugins: number
  pairedDevicesTotal: number
  pairedDevicesActive: number
}

export interface DiagnosticBundleAdapterRuntimeStats {
  agy: { liveSessions: number; activeTurns: number; liveClients: number }
  codex: { liveSessions: number; activeTurns: number; liveClients: number }
  workbuddy?: { liveSessions: number; activeTurns: number; liveClients: number }
}

export interface DiagnosticBundleServiceDeps {
  paths: PatchbayPaths
  getSettings: () => PatchbaySettings
  runDoctorDiagnostics: () => Promise<DoctorDiagnosticsReport>
  getRuntimeDiagnostics?: () => DiagnosticBundleAdapterRuntimeStats
  getDatabaseTableCounts?: () => DiagnosticBundleDatabaseCounts
  getSearchIndexStatus?: () => SessionSearchIndexStatus
  getCacheStats?: () => Promise<CacheStats>
  appVersion?: string
  now?: () => number
  redactorOptions?: DiagnosticRedactorOptions
  postAuditOptions?: PostSanitizeAuditOptions
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function formatDiagnosticZipFileName(timestampMs = Date.now()): string {
  const d = new Date(timestampMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `patchbay-diagnostics-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.zip`
}

/**
 * Safely collects ONLY row counts from core SQLite tables (zero user data, zero credentials,
 * zero `paired_devices` token/salt/hash/IP fields).
 */
export function collectDatabaseTableCounts(db: Database.Database): DiagnosticBundleDatabaseCounts {
  const countQuery = (sql: string): number => {
    try {
      const row = db.prepare(sql).get() as { cnt?: number } | undefined
      return typeof row?.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : 0
    } catch {
      return 0
    }
  }

  return {
    projectGroups: countQuery('SELECT COUNT(*) AS cnt FROM project_groups'),
    projects: countQuery('SELECT COUNT(*) AS cnt FROM projects'),
    sessionGroups: countQuery('SELECT COUNT(*) AS cnt FROM session_groups'),
    sessions: countQuery('SELECT COUNT(*) AS cnt FROM sessions'),
    usageRecords: countQuery('SELECT COUNT(*) AS cnt FROM usage_records'),
    diffBaselines: countQuery('SELECT COUNT(*) AS cnt FROM diff_baselines'),
    globalPlugins: countQuery('SELECT COUNT(*) AS cnt FROM global_plugins'),
    pairedDevicesTotal: countQuery('SELECT COUNT(*) AS cnt FROM paired_devices'),
    pairedDevicesActive: countQuery('SELECT COUNT(*) AS cnt FROM paired_devices WHERE revoked_at IS NULL')
  }
}

/**
 * Projects `PatchbaySettings` strictly through an explicit field whitelist:
 * - Replaces executable/host/URL/directory paths with `"[configured]"`
 * - Empties `recentProjects`, `previousRootPathsByProject`, `approvalRulesByProject`,
 *   `promptTemplates`, retaining only counts
 */
function redactDoctorReportHostPaths(
  report: DoctorDiagnosticsReport,
  settings: PatchbaySettings
): DoctorDiagnosticsReport {
  const copy = structuredClone(report)
  const configuredPaths = [settings.workbuddyPath, settings.svnPath]
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim())

  const hasPathLikeChars = (value: string): boolean => /[\\/]/.test(value) || /^[a-zA-Z]:/.test(value)
  const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const replaceAllPaths = (text: string, paths: string[]): string => {
    let out = text
    for (const raw of paths) {
      if (!raw) continue
      for (const variant of [raw, raw.replace(/\\/g, '/'), raw.replace(/\//g, '\\')]) {
        if (!variant) continue
        const flags = process.platform === 'win32' || /^[a-zA-Z]:/.test(variant) ? 'gi' : 'g'
        const re = new RegExp(escapeRegExp(variant), flags)
        out = out.replace(re, '[configured]')
      }
    }
    return out
  }

  const extraPaths: string[] = [...configuredPaths]
  const cliItems = [copy.cli.agy, copy.cli.codex, copy.cli.workbuddy, copy.cli.git, copy.cli.svn]
  for (const item of cliItems) {
    if (!item) continue
    if (typeof item.executablePath === 'string' && item.executablePath.trim()) {
      const trimmed = item.executablePath.trim()
      if (hasPathLikeChars(trimmed)) {
        extraPaths.push(trimmed)
        item.executablePath = '[configured]'
      }
    }
  }
  for (const item of cliItems) {
    if (!item) continue
    if (typeof item.message === 'string' && item.message) {
      item.message = replaceAllPaths(item.message, extraPaths)
    }
  }
  if (typeof copy.redactedSummaryText === 'string' && copy.redactedSummaryText) {
    copy.redactedSummaryText = replaceAllPaths(copy.redactedSummaryText, extraPaths)
  }
  return copy
}

export function projectRedactedSettingsSummary(
  settings: PatchbaySettings,
  redactorOptions?: DiagnosticRedactorOptions
): { summary: Record<string, unknown>; redactions: number } {
  const approvalRulesByProject = settings.approvalRulesByProject ?? {}
  let approvalRuleTotalCount = 0
  for (const list of Object.values(approvalRulesByProject)) {
    if (Array.isArray(list)) approvalRuleTotalCount += list.length
  }

  const gw = settings.remoteGateway
  const rawSummary: Record<string, unknown> = {
    defaultEngine: settings.defaultEngine,
    defaultModel: settings.defaultModel ?? null,
    defaultMode: settings.defaultMode,
    svnPath: settings.svnPath && settings.svnPath.trim() ? '[configured]' : null,
    workbuddyPath:
      settings.workbuddyPath && settings.workbuddyPath.trim() ? '[configured]' : null,
    onboardingCompleted: Boolean(settings.onboardingCompleted),
    confirmBeforeDeleteSession: settings.confirmBeforeDeleteSession !== false,
    worktreeRootDir:
      settings.worktreeRootDir && settings.worktreeRootDir.trim() ? '[configured]' : null,
    maxManagedWorktreesPerProject: settings.maxManagedWorktreesPerProject ?? 10,
    autoCompact: {
      enabled: settings.autoCompact.enabled,
      maxTokens: settings.autoCompact.maxTokens,
      contextRatio: settings.autoCompact.contextRatio,
      overrideCount: Object.keys(settings.autoCompact.overrides ?? {}).length
    },
    ttl: {
      tmpAndTrashDays: settings.ttl.tmpAndTrashDays,
      acceptedBaselinesDays: settings.ttl.acceptedBaselinesDays,
      pendingBaselinesDays: settings.ttl.pendingBaselinesDays,
      checkpointsAndHandoffDays: settings.ttl.checkpointsAndHandoffDays,
      maxDiskBytes: settings.ttl.maxDiskBytes
    },
    pluginDock: {
      collapsed: settings.pluginDock.collapsed,
      width: settings.pluginDock.width,
      hasActivePlugin: Boolean(settings.pluginDock.activePluginId),
      autoHibernateMinutes: settings.pluginDock.autoHibernateMinutes ?? null
    },
    externalIde: {
      preset: settings.externalIde.preset,
      executablePath:
        settings.externalIde.executablePath && settings.externalIde.executablePath.trim()
          ? '[configured]'
          : null,
      argsTemplateCount: Array.isArray(settings.externalIde.argsTemplate)
        ? settings.externalIde.argsTemplate.length
        : 0
    },
    remoteGateway: gw
      ? {
          enabled: gw.enabled,
          host: gw.host,
          port: gw.port,
          publicBaseUrl: gw.publicBaseUrl && gw.publicBaseUrl.trim() ? '[configured]' : null,
          extraAllowedOriginsCount: Array.isArray(gw.extraAllowedOrigins)
            ? gw.extraAllowedOrigins.length
            : 0,
          allowRemoteDiscard: gw.allowRemoteDiscard,
          forceApprovalForRemote: gw.forceApprovalForRemote,
          allowRemoteTurbo: gw.forceApprovalForRemote ? false : gw.allowRemoteTurbo === true,
          allowRemoteTerminal: gw.allowRemoteTerminal,
          allowRemoteMobileTerminal: gw.allowRemoteMobileTerminal === true,
          allowRemoteQuickEdit: gw.allowRemoteQuickEdit === true,
          allowRemoteWorktree: gw.allowRemoteWorktree === true,
          allowRemoteExternalIde: gw.allowRemoteExternalIde,
          maxActiveConnections: gw.maxActiveConnections,
          keepAwakeWhileRunning: gw.keepAwakeWhileRunning === true,
          notifyOnNewDevice: gw.notifyOnNewDevice !== false,
          lanTls: gw.lanTls
            ? {
                enabled: gw.lanTls.enabled,
                port: gw.lanTls.port,
                bindHost: gw.lanTls.bindHost && gw.lanTls.bindHost.trim() ? '[configured]' : ''
              }
            : null,
          voiceTranscribe: gw.voiceTranscribe
            ? {
                enabled: gw.voiceTranscribe.enabled === true,
                provider: gw.voiceTranscribe.provider,
                hasApiKey: Boolean(gw.voiceTranscribe.apiKey && gw.voiceTranscribe.apiKey.trim())
              }
            : null
        }
      : null,
    desktop: settings.desktop
      ? {
          closeBehavior: settings.desktop.closeBehavior,
          trayEnabled: settings.desktop.trayEnabled,
          notifications: {
            enabled: settings.desktop.notifications.enabled,
            onApproval: settings.desktop.notifications.onApproval,
            onCompleted: settings.desktop.notifications.onCompleted,
            onError: settings.desktop.notifications.onError,
            soundEnabled: settings.desktop.notifications.soundEnabled,
            dnd: settings.desktop.notifications.dnd
          }
        }
      : null,
    watchdog: settings.watchdog
      ? {
          enabled: settings.watchdog.enabled,
          stallThresholdSeconds: settings.watchdog.stallThresholdSeconds
        }
      : null,
    backup: settings.backup
      ? {
          autoEnabled: settings.backup.autoEnabled,
          keepCount: settings.backup.keepCount,
          intervalHours: settings.backup.intervalHours
        }
      : null,
    appearance: settings.appearance
      ? {
          colorMode: settings.appearance.colorMode ?? 'dark',
          accentTheme: settings.appearance.accentTheme,
          uiDensity: settings.appearance.uiDensity,
          chatFontSize: settings.appearance.chatFontSize,
          codeFontSize: settings.appearance.codeFontSize
        }
      : null,
    chatBehavior: settings.chatBehavior
      ? {
          sendOnEnter: settings.chatBehavior.sendOnEnter,
          defaultExpandThinking: settings.chatBehavior.defaultExpandThinking,
          defaultExpandTools: settings.chatBehavior.defaultExpandTools,
          autoTagNewSessions: settings.chatBehavior.autoTagNewSessions !== false
        }
      : null,
    workbench: settings.workbench
      ? {
          diffLineWrap: settings.workbench.diffLineWrap,
          diffCollapseUnchanged: settings.workbench.diffCollapseUnchanged,
          terminalShell: settings.workbench.terminalShell,
          terminalFontSize: settings.workbench.terminalFontSize
        }
      : null,
    recentProjects: [],
    recentProjectsCount: settings.recentProjects?.length ?? 0,
    previousRootPathsByProject: {},
    previousRootPathProjectCount: Object.keys(settings.previousRootPathsByProject ?? {}).length,
    approvalRulesByProject: {},
    approvalRuleProjectCount: Object.keys(approvalRulesByProject).length,
    approvalRuleTotalCount,
    promptTemplates: [],
    promptTemplateCount: settings.promptTemplates?.length ?? 0,
    pinnedProjectGroupCount: settings.pinnedProjectGroupIds?.length ?? 0,
    pinnedSessionGroupCount: settings.pinnedSessionGroupIds?.length ?? 0
  }

  const sanitized = redactDiagnosticValue(rawSummary, redactorOptions)
  return {
    summary: sanitized.value as Record<string, unknown>,
    redactions: sanitized.redactions
  }
}

async function readFileTailUtf8(
  filePath: string,
  maxBytes: number,
  dataRoot: string
): Promise<{ text: string; truncated: boolean } | null> {
  assertNotBlacklistedSourcePath(filePath, dataRoot)
  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(filePath)
  } catch {
    return null
  }
  if (!stat.isFile()) return null
  if (stat.size === 0) return { text: '', truncated: false }

  const readBytes = Math.min(stat.size, maxBytes)
  const startOffset = stat.size - readBytes
  const truncated = startOffset > 0
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(readBytes)
    const { bytesRead } = await handle.read(buf, 0, readBytes, startOffset)
    let text = buf.subarray(0, bytesRead).toString('utf8')
    if (truncated) {
      const firstNl = text.indexOf('\n')
      text = firstNl >= 0 ? text.slice(firstNl + 1) : ''
    }
    return { text, truncated }
  } finally {
    await handle.close()
  }
}

function truncateTailLinesToBytes(lines: readonly string[], maxBytes: number): string {
  const kept: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const lineWithNl = `${line}\n`
    const len = Buffer.byteLength(lineWithNl, 'utf8')
    if (bytes + len > maxBytes) {
      if (kept.length === 0) {
        // Single line exceeds cap: slice safely by UTF-8 characters from head
        let trimmed = line
        while (trimmed.length > 0 && Buffer.byteLength(`${trimmed}\n`, 'utf8') > maxBytes) {
          trimmed = trimmed.slice(0, Math.floor(trimmed.length * 0.8))
        }
        if (trimmed.length > 0) kept.push(`${trimmed}\n`)
      }
      break
    }
    kept.push(lineWithNl)
    bytes += len
  }
  kept.reverse()
  return kept.join('')
}

function truncateHeadUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n...[truncated]\n'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  const buf = Buffer.from(text, 'utf8')
  let end = budget
  // Avoid cutting inside a multi-byte UTF-8 continuation sequence
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return `${buf.subarray(0, end).toString('utf8')}${suffix}`
}

function serializeJsonWithinCap(obj: unknown, maxBytes: number): string {
  const pretty = `${JSON.stringify(obj, null, 2)}\n`
  if (Buffer.byteLength(pretty, 'utf8') <= maxBytes) return pretty
  const compact = `${JSON.stringify(obj)}\n`
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) return compact
  throw new Error(
    `Diagnostic JSON payload exceeds byte cap (${Buffer.byteLength(compact, 'utf8')} > ${maxBytes})`
  )
}

function hashOpaqueDeviceId(deviceId: string): string {
  return `dev_${crypto.createHash('sha256').update(deviceId).digest('hex').slice(0, 12)}`
}

async function writeFileAtomicWithRetry(destPath: string, content: Buffer): Promise<void> {
  const resolvedDest = path.resolve(destPath)
  const dir = path.dirname(resolvedDest)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmpPath = path.join(dir, `.patchbay-diag-${process.pid}-${crypto.randomUUID()}.tmp`)
  try {
    await fs.promises.writeFile(tmpPath, content, { mode: 0o600, flag: 'wx' })
    const maxAttempts = process.platform === 'win32' ? 4 : 1
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await fs.promises.rename(tmpPath, resolvedDest)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code === 'EXDEV') {
          await fs.promises.copyFile(tmpPath, resolvedDest)
          await fs.promises.rm(tmpPath, { force: true })
          return
        }
        const retryable =
          process.platform === 'win32' &&
          attempt < maxAttempts - 1 &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        if (!retryable) throw err
        await sleepAsync(15 * (attempt + 1))
      }
    }
  } finally {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
  }
}

interface PreparedEntry {
  name: string
  content: string
  buffer: Buffer
  sha256: string
}

/**
 * Four-layer redacted diagnostic bundle exporter:
 * 1. Strict whitelist collection (never scans user repos, `sessions/`, `certs/`, `backups/`)
 * 2. Hard filename/segment blacklist enforcement
 * 3. Unified secondary content redaction (`DiagnosticRedactor`)
 * 4. Pre-pack post-sanitize leak audit gate (`runPostSanitizeAuditGate`)
 */
export class DiagnosticBundleService {
  private readonly deps: DiagnosticBundleServiceDeps

  constructor(deps: DiagnosticBundleServiceDeps) {
    this.deps = deps
  }

  private async collectMainLogTail(
    redactorOptions?: DiagnosticRedactorOptions
  ): Promise<{ content: string; redactions: number } | null> {
    const primaryPath = path.join(this.deps.paths.logsDir, 'main.log')
    const rotatedPath = path.join(this.deps.paths.logsDir, 'main.log.1')

    const primaryTail = await readFileTailUtf8(
      primaryPath,
      DIAGNOSTIC_MAIN_LOG_MAX_BYTES,
      this.deps.paths.dataRoot
    )
    if (!primaryTail) return null

    let combinedRaw = primaryTail.text
    const primaryBytes = Buffer.byteLength(combinedRaw, 'utf8')
    if (primaryBytes < DIAGNOSTIC_MAIN_LOG_MAX_BYTES) {
      const remaining = DIAGNOSTIC_MAIN_LOG_MAX_BYTES - primaryBytes
      const rotatedTail = await readFileTailUtf8(
        rotatedPath,
        remaining,
        this.deps.paths.dataRoot
      )
      if (rotatedTail && rotatedTail.text.length > 0) {
        combinedRaw = `${rotatedTail.text}\n${combinedRaw}`
      }
    }

    // Redact the complete multi-line log block first so multi-line PEM private keys
    // and orphan tail blocks are scrubbed as a whole before line splitting and truncation.
    const redactedBlock = redactDiagnosticTextWithStats(combinedRaw, {
      ...redactorOptions,
      preserveNewlines: true
    })
    const redactedLines = redactedBlock.text
      .split(/\r?\n/)
      .map((line) => line.replace(/[\u0000-\u001f\u007f]+/g, ' '))
      .filter((line) => line.length > 0)

    return {
      content: truncateTailLinesToBytes(redactedLines, DIAGNOSTIC_MAIN_LOG_MAX_BYTES),
      redactions: redactedBlock.redactions
    }
  }

  private async collectRemoteAuditTail(
    redactorOptions?: DiagnosticRedactorOptions
  ): Promise<{ content: string; redactions: number } | null> {
    const auditPath = this.deps.paths.remoteAuditLogPath
    const tail = await readFileTailUtf8(
      auditPath,
      DIAGNOSTIC_REMOTE_AUDIT_MAX_BYTES,
      this.deps.paths.dataRoot
    )
    if (!tail) return null

    const rawLines = tail.text.split(/\r?\n/).filter((line) => line.trim().length > 0)
    const safeLines: string[] = []
    let redactions = 0

    for (const line of rawLines) {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const row = parsed as Record<string, unknown>

      // Strictly reconstruct by field whitelist; strip remoteAddr, deviceName, sessionId, etc.
      const out: Record<string, unknown> = {}
      if (typeof row.ts === 'number' && Number.isFinite(row.ts)) out.ts = row.ts
      if (typeof row.event === 'string' && row.event.trim()) {
        const res = redactDiagnosticTextWithStats(row.event.trim().slice(0, 64), {
          ...redactorOptions,
          preserveNewlines: false
        })
        out.event = res.text
        redactions += res.redactions
      }
      if (typeof row.allowed === 'boolean') out.allowed = row.allowed
      if (typeof row.method === 'string' && row.method.trim()) {
        const res = redactDiagnosticTextWithStats(row.method.trim().slice(0, 80), {
          ...redactorOptions,
          preserveNewlines: false
        })
        out.method = res.text
        redactions += res.redactions
      }
      if (typeof row.level === 'string' && row.level.trim()) out.level = row.level.trim().slice(0, 16)
      if (row.decision === 'allow' || row.decision === 'deny') out.decision = row.decision
      if (typeof row.deviceKind === 'string' && row.deviceKind.trim()) {
        out.deviceKind = row.deviceKind.trim().slice(0, 32)
      }
      if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) {
        out.durationMs = row.durationMs
      }
      if (typeof row.deviceId === 'string' && row.deviceId.trim()) {
        out.deviceIdHash = hashOpaqueDeviceId(row.deviceId.trim())
        redactions += 1
      }
      if (typeof row.reason === 'string' && row.reason.trim()) {
        const res = redactDiagnosticTextWithStats(row.reason.trim().slice(0, 160), {
          ...redactorOptions,
          preserveNewlines: false
        })
        out.reason = res.text
        redactions += res.redactions
      }
      if (row.remoteAddr !== undefined && row.remoteAddr !== null && row.remoteAddr !== '') {
        redactions += 1
      }

      if (Object.keys(out).length > 0) {
        safeLines.push(JSON.stringify(out))
      }
    }

    return {
      content: truncateTailLinesToBytes(safeLines, DIAGNOSTIC_REMOTE_AUDIT_MAX_BYTES),
      redactions
    }
  }

  private sanitizeSearchIndexForRuntime(
    status: SessionSearchIndexStatus | null,
    redactorOptions?: DiagnosticRedactorOptions
  ): { value: Record<string, unknown> | null; redactions: number } {
    if (!status) return { value: null, redactions: 0 }
    const raw: Record<string, unknown> = {
      state: status.state,
      engine: status.engine,
      hasDbFile: Boolean(status.dbPath),
      sqliteVersion: status.sqliteVersion,
      fts5Available: status.fts5Available,
      tokenizer: status.tokenizer,
      schemaVersion: status.schemaVersion,
      indexedSessions: status.indexedSessions,
      indexedMessages: status.indexedMessages,
      totalSessions: status.totalSessions,
      pendingDirtySessions: status.pendingDirtySessions,
      dbSizeBytes: status.dbSizeBytes,
      lastReconcileAt: status.lastReconcileAt,
      rebuilding: status.rebuilding,
      corruptRecoveryCount: status.corruptRecoveryCount,
      degradedReason: status.degradedReason
    }
    const sanitized = redactDiagnosticValue(raw, redactorOptions)
    return {
      value: sanitized.value as Record<string, unknown>,
      redactions: sanitized.redactions
    }
  }

  private sanitizeCacheStatsForRuntime(cache: CacheStats | null): Record<string, unknown> | null {
    if (!cache) return null
    return {
      totalBytes: cache.totalBytes,
      maxDiskBytes: cache.maxDiskBytes,
      sessionCount: cache.sessionCount,
      pinnedOrExemptCount: cache.pinnedOrExemptCount,
      categories: cache.categories.map((cat) => ({
        category: cat.category,
        bytes: cat.bytes,
        fileCount: cat.fileCount
      }))
    }
  }

  /**
   * Builds the complete redacted diagnostic ZIP archive in memory after passing all four guardrails.
   */
  async buildBundleBufferAsync(options?: DiagnosticZipExportOptions): Promise<{
    buffer: Buffer
    createdAt: number
    entries: DiagnosticZipEntrySummary[]
    redactionCount: number
    postAuditRedactions: number
    includedMainLog: boolean
    includedRemoteAudit: boolean
  }> {
    const includeMainLog = options?.includeMainLog !== false
    const includeRemoteAudit = options?.includeRemoteAudit === true
    const createdAt = this.deps.now ? this.deps.now() : Date.now()
    const redactorOptions = this.deps.redactorOptions
    const postAuditOptions: PostSanitizeAuditOptions = {
      ...redactorOptions,
      ...this.deps.postAuditOptions
    }

    let totalRedactions = 0
    let totalPostAuditRedactions = 0

    // 1. Live Doctor report (explicitly redact configured/host executable paths before general text redaction)
    const currentSettings = this.deps.getSettings()
    const doctorReport = redactDoctorReportHostPaths(
      await this.deps.runDoctorDiagnostics(),
      currentSettings
    )
    const sanitizedDoctorRes = redactDiagnosticValue(doctorReport, redactorOptions)
    totalRedactions += sanitizedDoctorRes.redactions
    const doctorSummaryRes = redactDiagnosticTextWithStats(
      doctorReport.redactedSummaryText,
      redactorOptions
    )
    totalRedactions += doctorSummaryRes.redactions
    const doctorSummaryText = truncateHeadUtf8ToBytes(
      doctorSummaryRes.text,
      DIAGNOSTIC_DOCTOR_SUMMARY_MAX_BYTES
    )

    let doctorJsonText: string
    const sanitizedDoctorObj = sanitizedDoctorRes.value as Record<string, unknown>
    try {
      doctorJsonText = serializeJsonWithinCap(sanitizedDoctorObj, DIAGNOSTIC_DOCTOR_JSON_MAX_BYTES)
    } catch {
      const compactDoctor = {
        ...sanitizedDoctorObj,
        redactedSummaryText: '[see doctor-summary.txt]'
      }
      doctorJsonText = serializeJsonWithinCap(compactDoctor, DIAGNOSTIC_DOCTOR_JSON_MAX_BYTES)
    }

    // 2. Runtime stats (memory, adapters, DB row counts only, FTS5 status, tiered cache bytes only)
    const mem = process.memoryUsage()
    const adapterStats = this.deps.getRuntimeDiagnostics
      ? this.deps.getRuntimeDiagnostics()
      : {
          agy: { liveSessions: 0, activeTurns: 0, liveClients: 0 },
          codex: { liveSessions: 0, activeTurns: 0, liveClients: 0 },
          workbuddy: { liveSessions: 0, activeTurns: 0, liveClients: 0 }
        }
    const dbCounts = this.deps.getDatabaseTableCounts ? this.deps.getDatabaseTableCounts() : null
    const rawSearchStatus = this.deps.getSearchIndexStatus
      ? this.deps.getSearchIndexStatus()
      : null
    const searchRuntime = this.sanitizeSearchIndexForRuntime(rawSearchStatus, redactorOptions)
    totalRedactions += searchRuntime.redactions

    let cacheStats: CacheStats | null = null
    if (this.deps.getCacheStats) {
      try {
        cacheStats = await this.deps.getCacheStats()
      } catch {
        cacheStats = null
      }
    }

    const runtimeStatsObj = {
      capturedAt: new Date(createdAt).toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      memory: {
        rssMB: round1(mem.rss / (1024 * 1024)),
        heapUsedMB: round1(mem.heapUsed / (1024 * 1024)),
        heapTotalMB: round1(mem.heapTotal / (1024 * 1024)),
        externalMB: round1(mem.external / (1024 * 1024))
      },
      adapters: adapterStats,
      database: dbCounts,
      searchIndex: searchRuntime.value,
      cache: this.sanitizeCacheStatsForRuntime(cacheStats)
    }
    const runtimeStatsText = serializeJsonWithinCap(
      runtimeStatsObj,
      DIAGNOSTIC_RUNTIME_STATS_MAX_BYTES
    )

    // 3. Settings whitelist summary
    const settingsProjected = projectRedactedSettingsSummary(
      this.deps.getSettings(),
      redactorOptions
    )
    totalRedactions += settingsProjected.redactions
    const settingsSummaryText = serializeJsonWithinCap(
      settingsProjected.summary,
      DIAGNOSTIC_SETTINGS_SUMMARY_MAX_BYTES
    )

    // 4. Optional logs (whitelist-only: main.log default on; remote-audit.jsonl default off)
    let includedMainLog = false
    let mainLogText: string | null = null
    if (includeMainLog) {
      const collected = await this.collectMainLogTail(redactorOptions)
      if (collected) {
        mainLogText = collected.content
        totalRedactions += collected.redactions
        includedMainLog = true
      }
    }

    let includedRemoteAudit = false
    let remoteAuditText: string | null = null
    if (includeRemoteAudit) {
      const collected = await this.collectRemoteAuditTail(redactorOptions)
      if (collected) {
        remoteAuditText = collected.content
        totalRedactions += collected.redactions
        includedRemoteAudit = true
      }
    }

    // 5. Run Guardrail #4 (Post-Sanitize Leak Audit Gate) on every non-manifest entry
    const rawEntries: Array<{ name: string; content: string }> = [
      { name: 'doctor-report.json', content: doctorJsonText },
      { name: 'doctor-summary.txt', content: doctorSummaryText },
      { name: 'runtime-stats.json', content: runtimeStatsText },
      { name: 'settings-summary.json', content: settingsSummaryText }
    ]
    if (mainLogText !== null) {
      rawEntries.push({ name: 'logs/main.log.txt', content: mainLogText })
    }
    if (remoteAuditText !== null) {
      rawEntries.push({ name: 'logs/remote-audit-summary.jsonl', content: remoteAuditText })
    }

    const preparedEntries: PreparedEntry[] = []
    for (const item of rawEntries) {
      assertNotBlacklistedEntryName(item.name)
      const audited = runPostSanitizeAuditGate(item.name, item.content, postAuditOptions)
      totalPostAuditRedactions += audited.postAuditRedactions
      const buf = Buffer.from(audited.content, 'utf8')
      preparedEntries.push({
        name: item.name,
        content: audited.content,
        buffer: buf,
        sha256: sha256Hex(buf)
      })
    }

    // 6. Build and audit manifest.json
    const sqliteVersion =
      rawSearchStatus?.sqliteVersion ?? doctorReport.searchIndex?.sqliteVersion ?? null
    const fts5Available = Boolean(
      rawSearchStatus?.fts5Available ?? doctorReport.searchIndex?.fts5Available ?? false
    )
    const appVersion = this.deps.appVersion ?? doctorReport.appVersion ?? '0.1.0'

    const manifestObj = {
      formatVersion: 1,
      exportedAt: new Date(createdAt).toISOString(),
      exportedAtMs: createdAt,
      appVersion,
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      sqliteVersion,
      fts5Available,
      redactorVersion: DIAGNOSTIC_REDACTOR_VERSION,
      redactionCount: totalRedactions,
      postAuditRedactions: totalPostAuditRedactions,
      containsCredentials: false as const,
      containsChatTranscripts: false as const,
      options: {
        includeMainLog,
        includeRemoteAudit
      },
      entries: preparedEntries.map((entry) => ({
        name: entry.name,
        sizeBytes: entry.buffer.length,
        sha256: entry.sha256
      }))
    }
    const sanitizedManifestRes = redactDiagnosticValue(manifestObj, redactorOptions)
    const rawManifestText = serializeJsonWithinCap(
      sanitizedManifestRes.value,
      DIAGNOSTIC_MANIFEST_MAX_BYTES
    )
    const auditedManifest = runPostSanitizeAuditGate(
      'manifest.json',
      rawManifestText,
      postAuditOptions
    )
    totalPostAuditRedactions += auditedManifest.postAuditRedactions
    const manifestBuf = Buffer.from(auditedManifest.content, 'utf8')

    // 7. Pack standard ZIP v2.0 archive via ZeroDepZipWriter
    const mtime = new Date(createdAt)
    const writer = new ZeroDepZipWriter()
    const summaries: DiagnosticZipEntrySummary[] = []

    const manifestRec = writer.addEntry('manifest.json', manifestBuf, { mtime })
    summaries.push({
      name: manifestRec.name,
      sizeBytes: manifestRec.uncompressedBytes,
      compressedBytes: manifestRec.compressedBytes,
      sha256: sha256Hex(manifestBuf),
      method: manifestRec.method
    })

    for (const entry of preparedEntries) {
      const rec = writer.addEntry(entry.name, entry.buffer, { mtime })
      summaries.push({
        name: rec.name,
        sizeBytes: rec.uncompressedBytes,
        compressedBytes: rec.compressedBytes,
        sha256: entry.sha256,
        method: rec.method
      })
    }

    const buffer = writer.build()
    return {
      buffer,
      createdAt,
      entries: summaries,
      redactionCount: totalRedactions,
      postAuditRedactions: totalPostAuditRedactions,
      includedMainLog,
      includedRemoteAudit
    }
  }

  /**
   * Builds and atomically writes a strictly redacted diagnostic ZIP archive to `destPath`.
   */
  async exportBundleAsync(
    destPath: string,
    options?: DiagnosticZipExportOptions
  ): Promise<DiagnosticZipExportResult> {
    if (!destPath || !destPath.trim()) {
      throw new Error('Destination path for diagnostic ZIP export must be non-empty')
    }
    const resolvedDest = path.resolve(destPath.trim())
    // Refuse writing over blacklisted credential/database filenames (without blocking user-chosen parent folders)
    assertNotBlacklistedEntryName(path.basename(resolvedDest))

    const built = await this.buildBundleBufferAsync(options)
    await writeFileAtomicWithRetry(resolvedDest, built.buffer)

    return {
      canceled: false,
      fileName: path.basename(resolvedDest),
      savedPath: resolvedDest,
      sizeBytes: built.buffer.length,
      entryCount: built.entries.length,
      entries: built.entries,
      redactionCount: built.redactionCount,
      postAuditRedactions: built.postAuditRedactions,
      includedMainLog: built.includedMainLog,
      includedRemoteAudit: built.includedRemoteAudit,
      createdAt: built.createdAt
    }
  }
}

import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import os from 'node:os'
import { isEngineId, type EngineId } from '@shared/events'
import { asRecord, toNonEmptyString } from '@shared/runtimeGuards'
import type {
  EngineAuthQueryOptions,
  EngineAuthStatusItem,
  EngineLoginAttemptSnapshot,
  EngineLoginFlowMethod,
  EngineLoginStartInput,
  EngineLogoutResult,
  WorkBuddyAuthEnvironment
} from '@shared/types'
import type { InitializeParams } from '@core/adapters/codex/generated/InitializeParams'
import type { AccountLoginCompletedNotification } from '@core/adapters/codex/generated/v2/AccountLoginCompletedNotification'
import type { CancelLoginAccountParams } from '@core/adapters/codex/generated/v2/CancelLoginAccountParams'
import type { GetAccountParams } from '@core/adapters/codex/generated/v2/GetAccountParams'
import type { GetAccountResponse } from '@core/adapters/codex/generated/v2/GetAccountResponse'
import type { LoginAccountParams } from '@core/adapters/codex/generated/v2/LoginAccountParams'
import type { LoginAccountResponse } from '@core/adapters/codex/generated/v2/LoginAccountResponse'
import {
  JsonRpcStdioClient,
  type JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import {
  resolveWorkBuddyCli,
  type WorkBuddyLaunchSpec
} from '@core/adapters/workbuddy/workbuddyCliLocator'
import { redactDiagnosticText } from '@core/diagnostics/DiagnosticRedactor'
import { terminateProcessTree, terminateProcessTreeSync } from '@core/utils/processTree'
import { resolveTrustedExecutableAsync } from '@core/utils/resolveExecutable'
import { runBoundedCommand } from '@core/utils/runBoundedCommand'
import type { ProbeCommandRunner } from './ProbeService'

const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_STATUS_TIMEOUT_MS = 12_000
const DEFAULT_LOGIN_TTL_MS = 5 * 60_000
const MAX_AUTH_STDOUT_BYTES = 256 * 1024
const MAX_AUTH_STDERR_BYTES = 128 * 1024
const MAX_RETAINED_ATTEMPTS = 24
const MAX_LOGIN_CODE_LENGTH = 4096
const URL_SETTLE_QUIET_MS = 180
const URL_CAPTURE_RE = /https?:\/\/[^\s"'<>)\]]+/gi
const EMAIL_CAPTURE_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i

export type EngineAuthSpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; windowsHide: boolean; env?: NodeJS.ProcessEnv }
) => ChildProcess

const WORKBUDDY_STREAM_JSON_ARGS = [
  '--print',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json'
] as const

const WORKBUDDY_ENV_LABELS: Record<WorkBuddyAuthEnvironment, string> = {
  internal: '国内版',
  external: '海外版',
  ioa: 'iOA',
  cloudhosted: '专有云',
  selfhosted: '企业专有域'
}

const VALID_WORKBUDDY_ENVIRONMENTS = new Set<WorkBuddyAuthEnvironment>([
  'internal',
  'external',
  'ioa',
  'cloudhosted',
  'selfhosted'
])

export function isWorkBuddyAuthEnvironment(value: unknown): value is WorkBuddyAuthEnvironment {
  return (
    typeof value === 'string' &&
    VALID_WORKBUDDY_ENVIRONMENTS.has(value as WorkBuddyAuthEnvironment)
  )
}

export function normalizeWorkBuddyEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512 || /[\r\n\0\s]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username || parsed.password) return null
    return parsed.origin + parsed.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function normalizeWorkBuddyAuthEnvHint(raw: unknown): WorkBuddyAuthEnvironment | null {
  if (typeof raw !== 'string') return null
  const lower = raw.trim().toLowerCase()
  if (lower === 'internal' || lower === 'cn' || lower === 'wechat') return 'internal'
  if (lower === 'external' || lower === 'intl' || lower === 'global') return 'external'
  if (lower === 'ioa') return 'ioa'
  if (lower === 'cloudhosted') return 'cloudhosted'
  if (lower === 'selfhosted' || lower === 'enterprise') return 'selfhosted'
  return null
}

function formatWorkBuddyEnvLabel(env: WorkBuddyAuthEnvironment | null): string | null {
  return env ? WORKBUDDY_ENV_LABELS[env] : null
}

function extractSafeWorkBuddyAccountFields(rawAccount: unknown): {
  label: string | null
  enterpriseName: string | null
  envHint: WorkBuddyAuthEnvironment | null
} | null {
  const rec = asRecord(rawAccount)
  if (Object.keys(rec).length === 0) return null
  // Strict allowlist only — never read, log, or forward `token` / `accessToken`
  const nickname =
    toNonEmptyString(rec.userNickname) ??
    toNonEmptyString(rec.nickname) ??
    toNonEmptyString(rec.userName) ??
    toNonEmptyString(rec.userId) ??
    toNonEmptyString(rec.uid)
  const enterpriseName =
    toNonEmptyString(rec.enterpriseName) ?? toNonEmptyString(rec.enterprise) ?? null
  const envHint =
    normalizeWorkBuddyAuthEnvHint(rec.type) ?? normalizeWorkBuddyAuthEnvHint(rec.authType)
  if (!nickname && !enterpriseName && !envHint) return null
  return {
    label: nickname ?? null,
    enterpriseName,
    envHint
  }
}

export function parseWorkBuddyAccountResponse(
  rawInitResponse: unknown,
  checkedAt: number
): EngineAuthStatusItem {
  const rec = asRecord(rawInitResponse)
  const accountRaw = rec.account ?? rec.userInfo ?? rec.userinfo ?? null
  const safe = accountRaw ? extractSafeWorkBuddyAccountFields(accountRaw) : null

  if (!safe) {
    return {
      engine: 'workbuddy',
      available: true,
      state: 'unauthenticated',
      authMethod: 'oauth',
      supportsOfficialLogin: true,
      supportsLogout: true,
      message: 'WorkBuddy CLI 当前未登录，可直接选择国内版或海外版发起官方登录。',
      checkedAt
    }
  }

  const label = safe.label ?? 'WorkBuddy 账号'
  const envLabel = formatWorkBuddyEnvLabel(safe.envHint)
  const parts = [label]
  if (envLabel) parts.push(envLabel)
  if (safe.enterpriseName) parts.push(safe.enterpriseName)

  return {
    engine: 'workbuddy',
    available: true,
    state: 'authenticated',
    authMethod: 'oauth',
    accountLabel: label,
    workspaceName: safe.enterpriseName,
    authEnvironment: safe.envHint,
    supportsOfficialLogin: true,
    supportsLogout: true,
    message: `已登录：${parts.join(' · ')}`,
    checkedAt
  }
}

export interface EngineAuthServiceOptions {
  runner?: ProbeCommandRunner
  spawnFn?: EngineAuthSpawnFn
  codexClientOptions?: JsonRpcStdioClientOptions
  getWorkBuddyCliPath?: () => string | null
  resolveWorkBuddyCliFn?: () => WorkBuddyLaunchSpec | null
  cacheTtlMs?: number
  statusTimeoutMs?: number
  loginTimeoutMs?: number
  now?: () => number
  onAuthChanged?: (engine: EngineId) => void
}

interface ActiveLoginHandle {
  snapshot: EngineLoginAttemptSnapshot
  codexClient?: JsonRpcStdioClient
  codexLoginId?: string | null
  workbuddyRequestId?: string | null
  child?: ChildProcess
  timeoutTimer?: NodeJS.Timeout
  urlQuietTimer?: NodeJS.Timeout
  exitDrainTimer?: NodeJS.Timeout
  pendingUrlCandidate?: string | null
  authUrlLocked?: boolean
  outputBuffer: string
  settled: boolean
}

function sanitizeAuthMessage(raw: string, fallback: string, literalSecret?: string): string {
  let working = raw
  if (literalSecret && literalSecret.length >= 6) {
    working = working.split(literalSecret).join('[REDACTED]')
  }
  const cleaned = redactDiagnosticText(working, { preserveNewlines: false })
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return fallback
  return cleaned.length > 260 ? `${cleaned.slice(0, 260)}...` : cleaned
}

export function extractAuthUrlFromStream(
  text: string
): { url: string; complete: boolean } | null {
  URL_CAPTURE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_CAPTURE_RE.exec(text)) !== null) {
    const rawMatch = match[0]
    const endIdx = match.index + rawMatch.length
    const hasDelimiterAfter = endIdx < text.length
    const cleaned = rawMatch.replace(/[.,;:]+$/, '')
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return { url: parsed.toString(), complete: hasDelimiterAfter }
      }
    } catch {
      // ignore malformed URL fragment
    }
  }
  return null
}

export function extractFirstAuthUrl(text: string): string | null {
  return extractAuthUrlFromStream(text)?.url ?? null
}

function extractEmail(text: string): string | null {
  const match = text.match(EMAIL_CAPTURE_RE)
  return match?.[0] ?? null
}

function isCommandNotFound(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`
  return /ENOENT|not recognized as an internal or external command|command not found|无法将.*识别为|找不到/i.test(
    combined
  )
}

export function parseAgyLoginStatusOutput(
  res: { stdout: string; stderr: string; exitCode: number },
  checkedAt: number
): EngineAuthStatusItem {
  const combined = `${res.stdout}\n${res.stderr}`.trim()
  if (res.exitCode === 0) {
    const email = extractEmail(combined)
    const cleanSummary = sanitizeAuthMessage(
      combined,
      email ? `已登录（${email}）` : 'Antigravity CLI 已登录'
    )
    return {
      engine: 'agy',
      available: true,
      state: 'authenticated',
      authMethod: 'oauth',
      accountLabel: email,
      supportsOfficialLogin: true,
      supportsNoBrowserLogin: true,
      supportsLogout: true,
      message: email ? `已登录：${email}` : cleanSummary,
      checkedAt
    }
  }

  if (isCommandNotFound(res.stderr, res.stdout)) {
    return {
      engine: 'agy',
      available: false,
      state: 'unavailable',
      supportsOfficialLogin: false,
      supportsNoBrowserLogin: false,
      supportsLogout: false,
      message: '未检测到 agy 可执行文件，请先安装 Antigravity CLI。',
      checkedAt
    }
  }

  const looksSignedOut =
    res.exitCode === 1 ||
    /not signed in|not logged in|unauthenticated|unauthorized|no credentials|sign in/i.test(
      combined
    )
  return {
    engine: 'agy',
    available: true,
    state: looksSignedOut ? 'unauthenticated' : 'unknown',
    supportsOfficialLogin: true,
    supportsNoBrowserLogin: true,
    supportsLogout: true,
    message: looksSignedOut
      ? 'Antigravity CLI 当前未登录，可直接发起官方登录。'
      : sanitizeAuthMessage(combined, `无法确认 Antigravity 登录状态 (exit=${res.exitCode})`),
    checkedAt
  }
}

export function parseCodexAccountResponse(
  raw: unknown,
  checkedAt: number
): EngineAuthStatusItem {
  const rec = asRecord(raw) as Partial<GetAccountResponse>
  const account = rec.account ? asRecord(rec.account) : null
  const requiresOpenaiAuth = rec.requiresOpenaiAuth === true

  if (!account) {
    return {
      engine: 'codex',
      available: true,
      state: requiresOpenaiAuth ? 'unauthenticated' : 'unknown',
      supportsOfficialLogin: true,
      supportsDeviceCodeLogin: true,
      supportsLogout: true,
      message: requiresOpenaiAuth
        ? 'Codex 当前未登录，可通过官方浏览器 OAuth 或设备码登录。'
        : 'Codex 未检测到 ChatGPT/API 凭据（可能使用自定义本地 Provider）。',
      checkedAt
    }
  }

  const type = toNonEmptyString(account.type)
  if (type === 'chatgpt') {
    const email = toNonEmptyString(account.email)
    const planType = toNonEmptyString(account.planType)
    const workspaceName = toNonEmptyString(account.workspaceName)
    const parts = [email ?? 'ChatGPT 账号']
    if (planType && planType !== 'unknown') parts.push(planType)
    if (workspaceName) parts.push(workspaceName)
    return {
      engine: 'codex',
      available: true,
      state: 'authenticated',
      authMethod: 'oauth',
      accountLabel: email ?? 'ChatGPT 账号',
      planType: planType ?? null,
      workspaceName: workspaceName ?? null,
      supportsOfficialLogin: true,
      supportsDeviceCodeLogin: true,
      supportsLogout: true,
      message: `已登录：${parts.join(' · ')}`,
      checkedAt
    }
  }

  if (type === 'apiKey') {
    return {
      engine: 'codex',
      available: true,
      state: 'authenticated',
      authMethod: 'api-key',
      accountLabel: 'API Key',
      supportsOfficialLogin: true,
      supportsDeviceCodeLogin: true,
      supportsLogout: true,
      message: '已通过 OpenAI API Key 认证。',
      checkedAt
    }
  }

  if (type === 'amazonBedrock' || type === 'gcp') {
    return {
      engine: 'codex',
      available: true,
      state: 'authenticated',
      authMethod: 'unknown',
      accountLabel: type === 'amazonBedrock' ? 'Amazon Bedrock' : 'GCP',
      supportsOfficialLogin: true,
      supportsDeviceCodeLogin: true,
      supportsLogout: true,
      message: `已配置外部云认证模式（${type}）。`,
      checkedAt
    }
  }

  return {
    engine: 'codex',
    available: true,
    state: 'unknown',
    supportsOfficialLogin: true,
    supportsDeviceCodeLogin: true,
    supportsLogout: true,
    message: '已连接 Codex App-Server，但返回了未识别的账号类型。',
    checkedAt
  }
}

function cloneStatus(item: EngineAuthStatusItem): EngineAuthStatusItem {
  return { ...item }
}

function cloneAttempt(snapshot: EngineLoginAttemptSnapshot): EngineLoginAttemptSnapshot {
  return { ...snapshot }
}

/**
 * Pure Node.js official-protocol authentication & login orchestrator (zero Electron imports).
 *
 * Strictly delegates all sign-in / sign-out / account reads to official CLI protocols:
 * - Codex: `codex app-server` (`capabilities.experimentalApi = false`, Invariant #4)
 *   `account/read`, `account/login/start`, `account/login/cancel`, `account/logout`.
 * - Antigravity: `agy login --status`, `agy login [--no-browser]`, `agy logout`.
 * - WorkBuddy: `codebuddy --print --input-format stream-json --output-format stream-json`
 *   official control protocol (`initialize`, `authenticate` with CN/Global/Enterprise site,
 *   `control_cancel_request`, `logout`).
 *
 * Never reads, parses, stores, or mutates external credential files (`auth.json`,
 * `state.vscdb`, OS credential vaults, etc.) and never retains or logs returned tokens.
 */
export class EngineAuthService {
  private readonly runner: ProbeCommandRunner
  private readonly spawnFn: EngineAuthSpawnFn
  private readonly hasCustomSpawn: boolean
  private readonly codexClientOptions?: JsonRpcStdioClientOptions
  private readonly getWorkBuddyCliPath?: () => string | null
  private readonly resolveWorkBuddyCliFn?: () => WorkBuddyLaunchSpec | null
  private readonly cacheTtlMs: number
  private readonly statusTimeoutMs: number
  private readonly loginTimeoutMs: number
  private readonly now: () => number
  private readonly onAuthChanged?: (engine: EngineId) => void

  private readonly statusCache = new Map<EngineId, EngineAuthStatusItem>()
  private readonly statusInFlight = new Map<EngineId, Promise<EngineAuthStatusItem>>()
  private readonly statusSeq = new Map<EngineId, number>()
  private readonly loginEpochByEngine = new Map<EngineId, number>()
  private readonly activeControllers = new Set<AbortController>()
  private readonly shortLivedClients = new Set<JsonRpcStdioClient>()
  private readonly shortLivedChildren = new Set<ChildProcess>()
  private readonly attempts = new Map<string, ActiveLoginHandle>()
  private disposed = false

  constructor(options: EngineAuthServiceOptions = {}) {
    this.runner =
      options.runner ?? ((cmd, args, timeoutMs) => this.runTrackedCommand(cmd, args, timeoutMs))
    this.hasCustomSpawn = typeof options.spawnFn === 'function'
    const rawSpawnFn: EngineAuthSpawnFn =
      options.spawnFn ??
      ((command, args, opts) =>
        spawn(command, args, {
          cwd: opts.cwd,
          windowsHide: opts.windowsHide,
          ...(opts.env ? { env: opts.env } : {}),
          stdio: ['pipe', 'pipe', 'pipe']
        }))
    this.spawnFn = (command, args, opts) => {
      const child = rawSpawnFn(command, args, opts)
      // Always absorb async EPIPE / broken-pipe stream errors on child.stdin so a dying CLI
      // process can never trigger an uncaughtException and terminate the Electron main process.
      child.stdin?.on('error', () => {
        /* ignore EPIPE on exiting child stdin */
      })
      return child
    }
    this.codexClientOptions = options.codexClientOptions
    this.getWorkBuddyCliPath = options.getWorkBuddyCliPath
    this.resolveWorkBuddyCliFn = options.resolveWorkBuddyCliFn
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.statusTimeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS
    this.loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TTL_MS
    this.now = options.now ?? (() => Date.now())
    this.onAuthChanged = options.onAuthChanged
  }

  private async runTrackedCommand(
    command: string,
    args: string[],
    timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.disposed) {
      return { stdout: '', stderr: 'EngineAuthService is disposed', exitCode: 1 }
    }
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      const res = await runBoundedCommand(command, args, {
        timeoutMs: timeoutMs ?? this.statusTimeoutMs,
        maxStdoutBytes: MAX_AUTH_STDOUT_BYTES,
        maxStderrBytes: MAX_AUTH_STDERR_BYTES,
        signal: ac.signal
      })
      return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode }
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  clearCache(engine?: EngineId): void {
    if (engine) {
      this.statusCache.delete(engine)
      this.statusSeq.set(engine, (this.statusSeq.get(engine) ?? 0) + 1)
    } else {
      this.statusCache.clear()
      for (const eng of ['agy', 'codex', 'workbuddy'] as const) {
        this.statusSeq.set(eng, (this.statusSeq.get(eng) ?? 0) + 1)
      }
    }
  }

  async getStatus(options?: EngineAuthQueryOptions): Promise<EngineAuthStatusItem[]> {
    const forceRefresh = options?.forceRefresh === true
    const includePendingAttempt = options?.includePendingAttempt === true
    const filtered = Array.isArray(options?.engines)
      ? [...new Set(options.engines.filter((e): e is EngineId => isEngineId(e)))]
      : []
    const targets: EngineId[] = filtered.length > 0 ? filtered : ['agy', 'codex', 'workbuddy']
    const results = await Promise.all(
      targets.map((engine) => this.getSingleEngineStatus(engine, forceRefresh))
    )
    return results.map((item) => {
      const cloned = cloneStatus(item)
      if (includePendingAttempt) {
        const pending = this.findPendingAttemptForEngine(item.engine)
        cloned.pendingAttempt = pending ? cloneAttempt(pending.snapshot) : null
      }
      return cloned
    })
  }

  private findPendingAttemptForEngine(engine: EngineId): ActiveLoginHandle | null {
    let latest: ActiveLoginHandle | null = null
    for (const handle of this.attempts.values()) {
      if (handle.settled || handle.snapshot.status !== 'pending') continue
      if (handle.snapshot.engine !== engine) continue
      if (!latest || handle.snapshot.updatedAt >= latest.snapshot.updatedAt) {
        latest = handle
      }
    }
    return latest
  }

  private async getSingleEngineStatus(
    engine: EngineId,
    forceRefresh: boolean
  ): Promise<EngineAuthStatusItem> {
    if (!forceRefresh) {
      const cached = this.statusCache.get(engine)
      if (cached && this.now() - cached.checkedAt <= this.cacheTtlMs) {
        return cached
      }
      const pending = this.statusInFlight.get(engine)
      if (pending) return pending
    }

    const seq = (this.statusSeq.get(engine) ?? 0) + 1
    this.statusSeq.set(engine, seq)

    const promise = (
      engine === 'agy'
        ? this.probeAgyStatus()
        : engine === 'codex'
          ? this.probeCodexStatus()
          : this.probeWorkBuddyStatus()
    )
      .then((item) => {
        if ((this.statusSeq.get(engine) ?? 0) === seq) {
          this.statusCache.set(engine, item)
        }
        return item
      })
      .finally(() => {
        if (this.statusInFlight.get(engine) === promise) {
          this.statusInFlight.delete(engine)
        }
      })

    this.statusInFlight.set(engine, promise)
    return promise
  }

  private async probeAgyStatus(): Promise<EngineAuthStatusItem> {
    const checkedAt = this.now()
    try {
      const res = await this.runner('agy', ['login', '--status'], this.statusTimeoutMs)
      return parseAgyLoginStatusOutput(res, checkedAt)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const missing = isCommandNotFound(msg, '')
      return {
        engine: 'agy',
        available: !missing,
        state: missing ? 'unavailable' : 'unknown',
        supportsOfficialLogin: !missing,
        supportsNoBrowserLogin: !missing,
        supportsLogout: !missing,
        message: missing
          ? '未检测到 agy 可执行文件，请先安装 Antigravity CLI。'
          : sanitizeAuthMessage(msg, '探测 Antigravity 登录状态失败。'),
        checkedAt
      }
    }
  }

  private async probeCodexStatus(): Promise<EngineAuthStatusItem> {
    const checkedAt = this.now()
    if (this.disposed) {
      return {
        engine: 'codex',
        available: false,
        state: 'unknown',
        supportsOfficialLogin: false,
        supportsDeviceCodeLogin: false,
        supportsLogout: false,
        message: '服务正在关闭。',
        checkedAt
      }
    }

    const client = this.createCodexClient(() => {})
    this.shortLivedClients.add(client)
    try {
      await this.initializeCodexClient(client)
      const params: GetAccountParams = { refreshToken: false }
      const raw = await client.request('account/read', params, this.statusTimeoutMs)
      return parseCodexAccountResponse(raw, checkedAt)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const missing = isCommandNotFound(msg, '')
      return {
        engine: 'codex',
        available: !missing,
        state: missing ? 'unavailable' : 'unknown',
        supportsOfficialLogin: !missing,
        supportsDeviceCodeLogin: !missing,
        supportsLogout: !missing,
        message: missing
          ? '未检测到 codex 可执行文件，请先安装 OpenAI Codex CLI。'
          : sanitizeAuthMessage(msg, '探测 Codex 登录状态失败。'),
        checkedAt
      }
    } finally {
      this.shortLivedClients.delete(client)
      await client.kill().catch(() => {})
    }
  }

  private resolveWorkBuddySpec(): WorkBuddyLaunchSpec | null {
    return (
      this.resolveWorkBuddyCliFn?.() ??
      resolveWorkBuddyCli({ customPath: this.getWorkBuddyCliPath?.() ?? null })
    )
  }

  private spawnWorkBuddyControlProcess(spec: WorkBuddyLaunchSpec): ChildProcess {
    return this.spawnFn(spec.command, [...spec.argsPrefix, ...WORKBUDDY_STREAM_JSON_ARGS], {
      cwd: os.tmpdir(),
      windowsHide: true,
      env: { ...process.env, ...spec.env }
    })
  }

  private async runWorkBuddyControlSequence(
    spec: WorkBuddyLaunchSpec,
    requests: Array<{ requestId: string; request: Record<string, unknown> }>,
    timeoutMs: number
  ): Promise<Map<string, Record<string, unknown>>> {
    if (this.disposed) {
      throw new Error('EngineAuthService is disposed')
    }
    const child = this.spawnWorkBuddyControlProcess(spec)
    this.shortLivedChildren.add(child)

    return new Promise<Map<string, Record<string, unknown>>>((resolve, reject) => {
      const results = new Map<string, Record<string, unknown>>()
      let settled = false
      let stdoutBuf = ''
      let stderrBuf = ''
      let nextStepIdx = 0

      const cleanupAndFinish = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.shortLivedChildren.delete(child)
        const killPromise =
          child.exitCode === null && !child.killed
            ? terminateProcessTree(child.pid, () => {
                try {
                  child.kill()
                } catch {
                  // ignore
                }
              }).catch(() => {})
            : Promise.resolve()
        void killPromise.finally(() => {
          if (err) reject(err)
          else resolve(results)
        })
      }

      const sendNext = () => {
        const step = requests[nextStepIdx]
        if (!step) {
          cleanupAndFinish()
          return
        }
        if (!child.stdin || child.stdin.destroyed) {
          cleanupAndFinish(new Error('WorkBuddy 控制通道输入流已关闭。'))
          return
        }
        try {
          child.stdin.write(
            `${JSON.stringify({
              type: 'control_request',
              request_id: step.requestId,
              request: step.request
            })}\n`
          )
        } catch (writeErr) {
          cleanupAndFinish(
            writeErr instanceof Error ? writeErr : new Error(String(writeErr))
          )
        }
      }

      const timer = setTimeout(() => {
        cleanupAndFinish(new Error('WorkBuddy CLI 认证接口响应超时。'))
      }, timeoutMs)
      timer.unref?.()

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (text) stderrBuf = `${stderrBuf}${text}`.slice(-8_192)
      })

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (!text) return
        stdoutBuf += text
        if (stdoutBuf.length > MAX_AUTH_STDOUT_BYTES) {
          stdoutBuf = stdoutBuf.slice(-MAX_AUTH_STDOUT_BYTES)
        }
        let nlIdx = stdoutBuf.indexOf('\n')
        while (nlIdx >= 0 && !settled) {
          const line = stdoutBuf.slice(0, nlIdx).trim()
          stdoutBuf = stdoutBuf.slice(nlIdx + 1)
          nlIdx = stdoutBuf.indexOf('\n')
          if (!line.startsWith('{')) continue
          let parsed: Record<string, unknown>
          try {
            parsed = asRecord(JSON.parse(line))
          } catch {
            continue
          }
          if (parsed.type !== 'control_response') continue
          const resp = asRecord(parsed.response)
          const reqId = toNonEmptyString(resp.request_id)
          const activeStep = requests[nextStepIdx]
          if (!activeStep || reqId !== activeStep.requestId) continue

          if (resp.subtype === 'success') {
            results.set(reqId, asRecord(resp.response))
            nextStepIdx += 1
            sendNext()
          } else {
            const errText =
              toNonEmptyString(resp.error) ??
              toNonEmptyString(asRecord(resp.error).message) ??
              'WorkBuddy CLI 返回认证错误'
            cleanupAndFinish(new Error(errText))
          }
        }
      })

      child.once('error', (err) => {
        cleanupAndFinish(err)
      })

      child.once('exit', (code, signal) => {
        if (settled) return
        cleanupAndFinish(
          new Error(
            sanitizeAuthMessage(
              stderrBuf,
              `WorkBuddy CLI 控制进程提前退出 (exit=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})`
            )
          )
        )
      })

      sendNext()
    })
  }

  private async probeWorkBuddyStatus(): Promise<EngineAuthStatusItem> {
    const checkedAt = this.now()
    if (this.disposed) {
      return {
        engine: 'workbuddy',
        available: false,
        state: 'unknown',
        supportsOfficialLogin: false,
        supportsLogout: false,
        message: '服务正在关闭。',
        checkedAt
      }
    }
    const spec = this.resolveWorkBuddySpec()
    if (!spec) {
      return {
        engine: 'workbuddy',
        available: false,
        state: 'unavailable',
        supportsOfficialLogin: false,
        supportsLogout: false,
        message: '未检测到 WorkBuddy / CodeBuddy CLI（可执行 npm i -g @tencent-ai/codebuddy-code 安装或在设置页指定路径）。',
        checkedAt
      }
    }
    try {
      const responses = await this.runWorkBuddyControlSequence(
        spec,
        [{ requestId: 'init_1', request: { subtype: 'initialize' } }],
        this.statusTimeoutMs
      )
      return parseWorkBuddyAccountResponse(responses.get('init_1'), checkedAt)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const missing = isCommandNotFound(msg, '')
      return {
        engine: 'workbuddy',
        available: !missing,
        state: missing ? 'unavailable' : 'unknown',
        authMethod: 'oauth',
        supportsOfficialLogin: !missing,
        supportsLogout: !missing,
        message: missing
          ? '未检测到 WorkBuddy / CodeBuddy CLI 可执行文件，请检查安装路径。'
          : sanitizeAuthMessage(msg, '探测 WorkBuddy 登录状态失败，仍可尝试发起官方登录。'),
        checkedAt
      }
    }
  }

  async startLogin(input: EngineLoginStartInput): Promise<EngineLoginAttemptSnapshot> {
    if (this.disposed) {
      throw new Error('工作台正在关闭，无法发起引擎登录。')
    }
    if (!input || !isEngineId(input.engine)) {
      throw new Error('不支持的引擎类型，无法发起官方登录。')
    }
    const epoch = this.bumpLoginEpoch(input.engine)
    this.pruneOldAttempts()
    // Cancel any existing pending attempt for the same engine so we never leak overlapping login flows
    await this.cancelPendingForEngine(input.engine)
    if (this.disposed || this.getLoginEpoch(input.engine) !== epoch) {
      throw new Error('当前登录请求已被新的操作替代。')
    }

    if (input.engine === 'codex') {
      return this.startCodexLogin(input, epoch)
    }
    if (input.engine === 'agy') {
      return this.startAgyLogin(input, epoch)
    }
    return this.startWorkBuddyLogin(input, epoch)
  }

  private bumpLoginEpoch(engine: EngineId): number {
    const next = (this.loginEpochByEngine.get(engine) ?? 0) + 1
    this.loginEpochByEngine.set(engine, next)
    return next
  }

  private getLoginEpoch(engine: EngineId): number {
    return this.loginEpochByEngine.get(engine) ?? 0
  }

  getAttempt(attemptId: string): EngineLoginAttemptSnapshot | null {
    if (typeof attemptId !== 'string' || !attemptId.trim()) return null
    const handle = this.attempts.get(attemptId)
    return handle ? cloneAttempt(handle.snapshot) : null
  }

  async submitLoginCode(attemptId: string, code: string): Promise<EngineLoginAttemptSnapshot> {
    if (typeof attemptId !== 'string' || !attemptId.trim()) {
      throw new Error('未找到对应的登录会话，请重新发起登录。')
    }
    const handle = this.attempts.get(attemptId)
    if (!handle) {
      throw new Error('未找到对应的登录会话，请重新发起登录。')
    }
    if (handle.settled || handle.snapshot.status !== 'pending') {
      return cloneAttempt(handle.snapshot)
    }
    if (handle.snapshot.engine !== 'agy' || !handle.child?.stdin || handle.child.stdin.destroyed) {
      throw new Error('当前登录流程不接受授权码提交，请在浏览器完成授权或重新发起。')
    }
    if (typeof code !== 'string') {
      throw new Error('请粘贴官方页面返回的授权码。')
    }
    const cleanCode = code.trim()
    if (!cleanCode) {
      throw new Error('请粘贴官方页面返回的授权码。')
    }
    if (cleanCode.length > MAX_LOGIN_CODE_LENGTH) {
      throw new Error('授权码长度超出合理范围，请检查是否粘贴了多余内容。')
    }
    if (/[\r\n\0]/.test(cleanCode)) {
      throw new Error('授权码格式无效（不可包含换行符）。')
    }

    handle.snapshot.awaitingCodeInput = false
    handle.snapshot.message = '已提交授权码，正在等待 Antigravity CLI 校验登录结果…'
    handle.snapshot.updatedAt = this.now()
    try {
      handle.child.stdin.write(`${cleanCode}\n`)
    } catch (err) {
      const safeErr = sanitizeAuthMessage(
        err instanceof Error ? err.message : String(err),
        '提交授权码失败：登录进程输入通道已关闭，请重新发起登录。',
        cleanCode
      )
      await this.finalizeAttempt(handle, 'failed', { error: safeErr })
      throw new Error(safeErr)
    }
    return cloneAttempt(handle.snapshot)
  }

  async cancelLogin(attemptId: string): Promise<EngineLoginAttemptSnapshot | null> {
    if (typeof attemptId !== 'string' || !attemptId.trim()) return null
    const handle = this.attempts.get(attemptId)
    if (!handle) return null
    await this.finalizeAttempt(handle, 'cancelled', {
      message: '已取消本次登录。',
      sendCodexCancel: true
    })
    return cloneAttempt(handle.snapshot)
  }

  async logout(engine: EngineId): Promise<EngineLogoutResult> {
    if (this.disposed) {
      return { engine, ok: false, message: '工作台正在关闭。' }
    }
    if (!isEngineId(engine)) {
      return { engine, ok: false, message: '不支持的引擎类型。' }
    }
    this.bumpLoginEpoch(engine)
    await this.cancelPendingForEngine(engine)

    if (engine === 'agy') {
      try {
        const res = await this.runner('agy', ['logout'], this.statusTimeoutMs)
        this.clearCache('agy')
        if (res.exitCode === 0) {
          this.onAuthChanged?.('agy')
          return {
            engine: 'agy',
            ok: true,
            message: sanitizeAuthMessage(res.stdout, 'Antigravity CLI 已退出登录并清除本地凭证。')
          }
        }
        return {
          engine: 'agy',
          ok: false,
          message: sanitizeAuthMessage(res.stderr || res.stdout, `agy logout 失败 (exit=${res.exitCode})`)
        }
      } catch (err) {
        return {
          engine: 'agy',
          ok: false,
          message: sanitizeAuthMessage(err instanceof Error ? err.message : String(err), '执行 agy logout 失败。')
        }
      }
    }

    if (engine === 'codex') {
      const client = this.createCodexClient(() => {})
      this.shortLivedClients.add(client)
      try {
        await this.initializeCodexClient(client)
        await client.request('account/logout', undefined, this.statusTimeoutMs)
        this.clearCache('codex')
        this.onAuthChanged?.('codex')
        return {
          engine: 'codex',
          ok: true,
          message: 'Codex 已通过官方协议退出登录。'
        }
      } catch (err) {
        return {
          engine: 'codex',
          ok: false,
          message: sanitizeAuthMessage(
            err instanceof Error ? err.message : String(err),
            'Codex 退出登录失败。'
          )
        }
      } finally {
        this.shortLivedClients.delete(client)
        await client.kill().catch(() => {})
      }
    }

    const spec = this.resolveWorkBuddySpec()
    if (!spec) {
      return {
        engine: 'workbuddy',
        ok: false,
        message: '未检测到 WorkBuddy / CodeBuddy CLI，无法执行退出登录。'
      }
    }
    try {
      await this.runWorkBuddyControlSequence(
        spec,
        [
          { requestId: 'init_1', request: { subtype: 'initialize' } },
          { requestId: 'logout_1', request: { subtype: 'logout' } }
        ],
        this.statusTimeoutMs
      )
      this.clearCache('workbuddy')
      this.onAuthChanged?.('workbuddy')
      return {
        engine: 'workbuddy',
        ok: true,
        message: 'WorkBuddy CLI 已通过官方协议退出登录并清除本地凭证。'
      }
    } catch (err) {
      return {
        engine: 'workbuddy',
        ok: false,
        message: sanitizeAuthMessage(
          err instanceof Error ? err.message : String(err),
          'WorkBuddy 退出登录失败。'
        )
      }
    }
  }

  private async startCodexLogin(
    input: EngineLoginStartInput,
    epoch: number
  ): Promise<EngineLoginAttemptSnapshot> {
    const method: EngineLoginFlowMethod = input.method ?? 'browser'
    if (method === 'no-browser') {
      throw new Error('Codex 请使用「浏览器 OAuth」或「设备码登录」。')
    }
    const trimmedApiKey = method === 'api-key' ? (input.apiKey?.trim() ?? '') : ''
    if (method === 'api-key' && !trimmedApiKey) {
      throw new Error('请输入有效的 OpenAI API Key。')
    }

    const attemptId = crypto.randomUUID()
    const startedAt = this.now()
    const handle: ActiveLoginHandle = {
      snapshot: {
        attemptId,
        engine: 'codex',
        method,
        status: 'pending',
        message: '正在向 Codex App-Server 请求官方登录会话…',
        startedAt,
        updatedAt: startedAt
      },
      outputBuffer: '',
      settled: false
    }
    this.attempts.set(attemptId, handle)

    const client = this.createCodexClient(
      (rpcMethod, params) => {
        if (rpcMethod !== 'account/login/completed') return
        const payload = asRecord(params) as Partial<AccountLoginCompletedNotification>
        if (
          handle.codexLoginId &&
          payload.loginId &&
          payload.loginId !== handle.codexLoginId
        ) {
          return
        }
        if (payload.success === true) {
          this.clearCache('codex')
          this.onAuthChanged?.('codex')
          void this.finalizeAttempt(handle, 'completed', {
            message: 'Codex 官方登录已完成，正在刷新账号与配额状态。'
          })
        } else {
          void this.finalizeAttempt(handle, 'failed', {
            error: sanitizeAuthMessage(
              typeof payload.error === 'string' ? payload.error : '',
              'Codex 登录未完成或已被拒绝。',
              trimmedApiKey
            )
          })
        }
      },
      {
        onStderr: (line) => {
          if (handle.settled || !line) return
          handle.outputBuffer = `${handle.outputBuffer}\n${line}`.slice(-8_192)
        },
        onExit: (code, signal, info) => {
          if (handle.settled || info?.intentional) return
          void this.finalizeAttempt(handle, 'failed', {
            error: sanitizeAuthMessage(
              handle.outputBuffer,
              `Codex 登录进程异常退出 (exit=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})，请检查本地回调端口或重试。`,
              trimmedApiKey
            )
          })
        }
      }
    )
    handle.codexClient = client

    try {
      await this.initializeCodexClient(client)
      if (this.disposed || this.getLoginEpoch('codex') !== epoch) {
        await this.finalizeAttempt(handle, 'cancelled', {
          message: '已被新的登录或登出请求替代。',
          sendCodexCancel: false
        })
        return cloneAttempt(handle.snapshot)
      }

      const params: LoginAccountParams =
        method === 'device-code'
          ? { type: 'chatgptDeviceCode' }
          : method === 'api-key'
            ? { type: 'apiKey', apiKey: trimmedApiKey }
            : { type: 'chatgpt' }

      const raw = await client.request('account/login/start', params, this.statusTimeoutMs)
      const res = asRecord(raw) as Partial<LoginAccountResponse>

      if (this.disposed || this.getLoginEpoch('codex') !== epoch) {
        handle.codexLoginId =
          res.type === 'chatgpt' || res.type === 'chatgptDeviceCode'
            ? toNonEmptyString(res.loginId)
            : null
        await this.finalizeAttempt(handle, 'cancelled', {
          message: '已被新的登录或登出请求替代。',
          sendCodexCancel: true
        })
        return cloneAttempt(handle.snapshot)
      }

      if (res.type === 'apiKey') {
        this.clearCache('codex')
        this.onAuthChanged?.('codex')
        await this.finalizeAttempt(handle, 'completed', {
          message: '已通过官方协议写入 Codex API Key 认证。'
        })
        return cloneAttempt(handle.snapshot)
      }

      if (res.type === 'chatgpt') {
        handle.codexLoginId = toNonEmptyString(res.loginId)
        handle.snapshot.authUrl = toNonEmptyString(res.authUrl)
        handle.snapshot.message = '请在浏览器中完成 ChatGPT 官方授权，授权后将自动同步回 Patchbay。'
        handle.snapshot.updatedAt = this.now()
      } else if (res.type === 'chatgptDeviceCode') {
        handle.codexLoginId = toNonEmptyString(res.loginId)
        handle.snapshot.verificationUrl = toNonEmptyString(res.verificationUrl)
        handle.snapshot.userCode = toNonEmptyString(res.userCode)
        handle.snapshot.message = '请打开下方验证链接并输入一次性设备码完成官方登录。'
        handle.snapshot.updatedAt = this.now()
      } else {
        await this.finalizeAttempt(handle, 'failed', {
          error: 'Codex App-Server 返回了未知的登录响应类型。'
        })
        return cloneAttempt(handle.snapshot)
      }

      this.armAttemptTimeout(handle)
      return cloneAttempt(handle.snapshot)
    } catch (err) {
      await this.finalizeAttempt(handle, 'failed', {
        error: sanitizeAuthMessage(
          err instanceof Error ? err.message : String(err),
          '发起 Codex 官方登录失败。',
          trimmedApiKey
        )
      })
      return cloneAttempt(handle.snapshot)
    }
  }

  private async startAgyLogin(
    input: EngineLoginStartInput,
    epoch: number
  ): Promise<EngineLoginAttemptSnapshot> {
    const method: EngineLoginFlowMethod = input.method ?? 'browser'
    if (method !== 'browser' && method !== 'no-browser') {
      throw new Error('Antigravity CLI 仅支持「浏览器登录」或「无浏览器链接登录」。')
    }

    const attemptId = crypto.randomUUID()
    const startedAt = this.now()
    const handle: ActiveLoginHandle = {
      snapshot: {
        attemptId,
        engine: 'agy',
        method,
        status: 'pending',
        awaitingCodeInput: method === 'no-browser',
        message:
          method === 'no-browser'
            ? '正在启动 agy login --no-browser 并获取官方授权链接…'
            : '正在启动 agy login，请在弹出的浏览器页面完成官方登录…',
        startedAt,
        updatedAt: startedAt
      },
      outputBuffer: '',
      settled: false
    }
    this.attempts.set(attemptId, handle)

    let command = 'agy'
    let argsPrefix: string[] = []
    if (!this.hasCustomSpawn) {
      try {
        const resolved = await resolveTrustedExecutableAsync('agy')
        command = resolved.command
        argsPrefix = resolved.argsPrefix
      } catch {
        // fall back to bare `agy`
      }
    }

    if (this.disposed || this.getLoginEpoch('agy') !== epoch) {
      await this.finalizeAttempt(handle, 'cancelled', {
        message: '已被新的登录或登出请求替代。'
      })
      return cloneAttempt(handle.snapshot)
    }

    const cliArgs = method === 'no-browser' ? ['login', '--no-browser'] : ['login']
    let child: ChildProcess
    try {
      child = this.spawnFn(command, [...argsPrefix, ...cliArgs], {
        cwd: os.tmpdir(),
        windowsHide: true
      })
    } catch (err) {
      await this.finalizeAttempt(handle, 'failed', {
        error: sanitizeAuthMessage(
          err instanceof Error ? err.message : String(err),
          '启动 agy login 失败。'
        )
      })
      return cloneAttempt(handle.snapshot)
    }

    handle.child = child
    this.armAttemptTimeout(handle)

    const applyAuthUrl = (url: string, lock: boolean) => {
      if (handle.settled) return
      const prev = handle.snapshot.authUrl
      if (!prev || (url.length >= prev.length && url !== prev)) {
        handle.snapshot.authUrl = url
        handle.snapshot.message =
          method === 'no-browser'
            ? '请打开下方官方授权链接登录，并将页面返回的授权码粘贴到输入框提交。'
            : '已在系统浏览器发起登录；如未自动打开，可点击下方链接手动打开。'
        handle.snapshot.updatedAt = this.now()
      }
      if (lock) {
        handle.authUrlLocked = true
        handle.pendingUrlCandidate = null
        if (handle.urlQuietTimer) {
          clearTimeout(handle.urlQuietTimer)
          handle.urlQuietTimer = undefined
        }
      }
    }

    const onOutput = (chunk: Buffer | string) => {
      if (handle.settled) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      handle.outputBuffer = `${handle.outputBuffer}${text}`.slice(-16_384)
      if (handle.authUrlLocked) return

      const extracted = extractAuthUrlFromStream(handle.outputBuffer)
      if (!extracted) return

      if (extracted.complete) {
        applyAuthUrl(extracted.url, true)
        return
      }

      // URL currently reaches the end of the chunk buffer — wait briefly for the trailing chunk
      // before publishing so long OAuth URLs split across pipe chunks are never truncated.
      handle.pendingUrlCandidate = extracted.url
      if (handle.urlQuietTimer) clearTimeout(handle.urlQuietTimer)
      handle.urlQuietTimer = setTimeout(() => {
        handle.urlQuietTimer = undefined
        if (!handle.settled && !handle.authUrlLocked && handle.pendingUrlCandidate) {
          applyAuthUrl(handle.pendingUrlCandidate, false)
        }
      }, URL_SETTLE_QUIET_MS)
      handle.urlQuietTimer.unref?.()
    }

    child.stdout?.on('data', onOutput)
    child.stderr?.on('data', onOutput)

    child.once('error', (err) => {
      void this.finalizeAttempt(handle, 'failed', {
        error: sanitizeAuthMessage(err.message, '启动 agy login 进程失败。')
      })
    })

    let exitFinalized = false
    const settleFromExitCode = (code: number | null) => {
      if (exitFinalized || handle.settled) return
      exitFinalized = true
      if (handle.exitDrainTimer) {
        clearTimeout(handle.exitDrainTimer)
        handle.exitDrainTimer = undefined
      }
      if (code === 0) {
        this.clearCache('agy')
        this.onAuthChanged?.('agy')
        void this.finalizeAttempt(handle, 'completed', {
          message: 'Antigravity CLI 官方登录已完成。'
        })
      } else {
        void this.finalizeAttempt(handle, 'failed', {
          error: sanitizeAuthMessage(
            handle.outputBuffer,
            `agy login 未完成 (exit=${code ?? 'null'})`
          )
        })
      }
    }

    child.once('close', (code) => {
      settleFromExitCode(code)
    })

    child.once('exit', (code) => {
      if (exitFinalized || handle.settled) return
      // Allow stdout/stderr pipe buffers to drain before finalizing when 'close' arrives shortly
      // after 'exit', while still settling promptly if stdio is inherited or mocked without 'close'.
      handle.exitDrainTimer = setTimeout(() => {
        handle.exitDrainTimer = undefined
        settleFromExitCode(code)
      }, 40)
      handle.exitDrainTimer.unref?.()
    })

    // Give `agy login --no-browser` a brief window to print the official URL before returning
    await this.waitBrieflyForUrlOrSettle(handle, method === 'no-browser' ? 1800 : 600)
    if (!handle.settled && !handle.snapshot.authUrl && handle.pendingUrlCandidate) {
      applyAuthUrl(handle.pendingUrlCandidate, false)
    }
    return cloneAttempt(handle.snapshot)
  }

  private async startWorkBuddyLogin(
    input: EngineLoginStartInput,
    epoch: number
  ): Promise<EngineLoginAttemptSnapshot> {
    const method: EngineLoginFlowMethod = input.method ?? 'browser'
    if (method !== 'browser') {
      throw new Error('WorkBuddy 官方登录请使用浏览器 OAuth 流程（可选国内版、海外版或企业专有域）。')
    }

    const rawEnv = input.workbuddyEnvironment
    if (rawEnv !== undefined && !isWorkBuddyAuthEnvironment(rawEnv)) {
      throw new Error('无效的 WorkBuddy 站点环境参数。')
    }
    const targetEnv: WorkBuddyAuthEnvironment = rawEnv ?? 'internal'
    let normalizedEndpoint: string | null = null
    if (targetEnv === 'selfhosted') {
      normalizedEndpoint = normalizeWorkBuddyEndpoint(input.workbuddyEndpoint)
      if (!normalizedEndpoint) {
        throw new Error('请输入有效的企业专有域地址（例如 https://codebuddy.example.com）。')
      }
    }

    const spec = this.resolveWorkBuddySpec()
    if (!spec) {
      throw new Error(
        '未检测到 WorkBuddy / CodeBuddy CLI。请先运行 npm i -g @tencent-ai/codebuddy-code 安装或在设置页指定 CLI 路径。'
      )
    }

    const envLabel = WORKBUDDY_ENV_LABELS[targetEnv]
    const attemptId = crypto.randomUUID()
    const startedAt = this.now()
    const handle: ActiveLoginHandle = {
      snapshot: {
        attemptId,
        engine: 'workbuddy',
        method: 'browser',
        status: 'pending',
        message: `正在向 WorkBuddy CLI 请求「${envLabel}」官方登录链接…`,
        startedAt,
        updatedAt: startedAt
      },
      outputBuffer: '',
      settled: false
    }
    this.attempts.set(attemptId, handle)

    if (this.disposed || this.getLoginEpoch('workbuddy') !== epoch) {
      await this.finalizeAttempt(handle, 'cancelled', {
        message: '已被新的登录或登出请求替代。'
      })
      return cloneAttempt(handle.snapshot)
    }

    let child: ChildProcess
    try {
      child = this.spawnWorkBuddyControlProcess(spec)
    } catch (err) {
      await this.finalizeAttempt(handle, 'failed', {
        error: sanitizeAuthMessage(
          err instanceof Error ? err.message : String(err),
          '启动 WorkBuddy CLI 官方登录进程失败。'
        )
      })
      return cloneAttempt(handle.snapshot)
    }

    handle.child = child
    this.armAttemptTimeout(handle)

    const authRequestId = 'auth_1'
    let stdoutBuf = ''
    let authSent = false

    const sendControl = (payload: Record<string, unknown>): boolean => {
      if (handle.settled || !child.stdin || child.stdin.destroyed) return false
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
        return true
      } catch {
        return false
      }
    }

    const completeFromUserinfo = (rawUserinfo: unknown) => {
      const safe = extractSafeWorkBuddyAccountFields(rawUserinfo)
      const who = safe?.label ? `（${safe.label}）` : ''
      this.clearCache('workbuddy')
      this.onAuthChanged?.('workbuddy')
      void this.finalizeAttempt(handle, 'completed', {
        message: `WorkBuddy「${envLabel}」官方登录已完成${who}，正在重载空闲进程并刷新模型列表。`
      })
    }

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (handle.settled) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (text) handle.outputBuffer = `${handle.outputBuffer}${text}`.slice(-8_192)
    })

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (handle.settled) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      stdoutBuf += text
      if (stdoutBuf.length > MAX_AUTH_STDOUT_BYTES) {
        stdoutBuf = stdoutBuf.slice(-MAX_AUTH_STDOUT_BYTES)
      }

      let nlIdx = stdoutBuf.indexOf('\n')
      while (nlIdx >= 0 && !handle.settled) {
        const line = stdoutBuf.slice(0, nlIdx).trim()
        stdoutBuf = stdoutBuf.slice(nlIdx + 1)
        nlIdx = stdoutBuf.indexOf('\n')
        if (!line.startsWith('{')) continue
        let msg: Record<string, unknown>
        try {
          msg = asRecord(JSON.parse(line))
        } catch {
          continue
        }

        if (msg.type === 'control_response') {
          const resp = asRecord(msg.response)
          const reqId = toNonEmptyString(resp.request_id)

          if (reqId === 'init_1' && !authSent) {
            if (resp.subtype !== 'success') {
              const errMsg =
                toNonEmptyString(resp.error) ?? 'WorkBuddy CLI 初始化认证通道失败。'
              void this.finalizeAttempt(handle, 'failed', {
                error: sanitizeAuthMessage(errMsg, 'WorkBuddy CLI 初始化认证通道失败。')
              })
              return
            }
            if (this.disposed || this.getLoginEpoch('workbuddy') !== epoch) {
              void this.finalizeAttempt(handle, 'cancelled', {
                message: '已被新的登录或登出请求替代。'
              })
              return
            }
            authSent = true
            handle.workbuddyRequestId = authRequestId
            const authReq: Record<string, unknown> =
              targetEnv === 'selfhosted'
                ? { subtype: 'authenticate', endpoint: normalizedEndpoint }
                : { subtype: 'authenticate', environment: targetEnv }
            const sent = sendControl({
              type: 'control_request',
              request_id: authRequestId,
              request: authReq
            })
            if (!sent) {
              void this.finalizeAttempt(handle, 'failed', {
                error: '向 WorkBuddy CLI 发送登录请求失败。'
              })
            }
            continue
          }

          if (reqId === authRequestId) {
            if (resp.subtype === 'success') {
              const body = asRecord(resp.response)
              if (body.success === false) {
                const errObj = asRecord(body.error)
                void this.finalizeAttempt(handle, 'failed', {
                  error: sanitizeAuthMessage(
                    toNonEmptyString(errObj.message) ?? '',
                    `WorkBuddy「${envLabel}」登录未完成。`
                  )
                })
              } else {
                completeFromUserinfo(body.userinfo ?? body.account)
              }
            } else {
              const errMsg =
                toNonEmptyString(resp.error) ??
                toNonEmptyString(asRecord(resp.error).message) ??
                ''
              void this.finalizeAttempt(handle, 'failed', {
                error: sanitizeAuthMessage(errMsg, `WorkBuddy「${envLabel}」登录失败或已超时。`)
              })
            }
          }
          continue
        }

        if (msg.type === 'control_request') {
          const req = asRecord(msg.request)
          const subtype = toNonEmptyString(req.subtype)
          const incomingReqId = toNonEmptyString(msg.request_id)

          if (subtype === 'auth_url_callback') {
            const authState = asRecord(req.authState)
            const rawUrl = toNonEmptyString(authState.authUrl)
            if (rawUrl) {
              try {
                const parsed = new URL(rawUrl)
                if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                  handle.snapshot.authUrl = parsed.toString()
                  handle.snapshot.message = `已在浏览器发起 WorkBuddy「${envLabel}」官方授权；如未自动打开或需切换浏览器账号，可点击下方按钮打开或复制链接。`
                  handle.snapshot.updatedAt = this.now()
                  handle.authUrlLocked = true
                }
              } catch {
                // ignore malformed URL
              }
            }
            if (incomingReqId) {
              sendControl({
                type: 'control_response',
                response: { subtype: 'success', request_id: incomingReqId, response: {} }
              })
            }
            continue
          }

          if (subtype === 'auth_result_callback') {
            if (incomingReqId) {
              sendControl({
                type: 'control_response',
                response: { subtype: 'success', request_id: incomingReqId, response: {} }
              })
            }
            if (req.success === true) {
              completeFromUserinfo(req.userinfo)
            } else {
              const errObj = asRecord(req.error)
              const errType = toNonEmptyString(errObj.type)
              if (errType === 'cancelled') {
                void this.finalizeAttempt(handle, 'cancelled', {
                  message: '已取消本次 WorkBuddy 登录。'
                })
              } else {
                void this.finalizeAttempt(handle, 'failed', {
                  error: sanitizeAuthMessage(
                    toNonEmptyString(errObj.message) ?? '',
                    `WorkBuddy「${envLabel}」登录未完成。`
                  )
                })
              }
            }
          }
        }
      }
    })

    child.once('error', (err) => {
      void this.finalizeAttempt(handle, 'failed', {
        error: sanitizeAuthMessage(err.message, '启动 WorkBuddy CLI 进程失败。')
      })
    })

    let exitFinalized = false
    const settleFromExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitFinalized || handle.settled) return
      exitFinalized = true
      if (handle.exitDrainTimer) {
        clearTimeout(handle.exitDrainTimer)
        handle.exitDrainTimer = undefined
      }
      void this.finalizeAttempt(handle, 'failed', {
        error: sanitizeAuthMessage(
          handle.outputBuffer,
          `WorkBuddy 登录进程意外退出 (exit=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})。`
        )
      })
    }

    child.once('close', (code, signal) => {
      settleFromExit(code, signal)
    })

    child.once('exit', (code, signal) => {
      if (exitFinalized || handle.settled) return
      handle.exitDrainTimer = setTimeout(() => {
        handle.exitDrainTimer = undefined
        settleFromExit(code, signal)
      }, 40)
      handle.exitDrainTimer.unref?.()
    })

    const initSent = sendControl({
      type: 'control_request',
      request_id: 'init_1',
      request: { subtype: 'initialize' }
    })
    if (!initSent) {
      await this.finalizeAttempt(handle, 'failed', {
        error: '无法初始化 WorkBuddy CLI 官方登录通道。'
      })
      return cloneAttempt(handle.snapshot)
    }

    await this.waitBrieflyForUrlOrSettle(handle, 3500)
    return cloneAttempt(handle.snapshot)
  }

  private waitBrieflyForUrlOrSettle(handle: ActiveLoginHandle, maxWaitMs: number): Promise<void> {
    if (handle.settled || handle.authUrlLocked) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const started = this.now()
      const timer = setInterval(() => {
        if (handle.settled || handle.authUrlLocked || this.now() - started >= maxWaitMs) {
          clearInterval(timer)
          resolve()
        }
      }, 60)
      timer.unref?.()
    })
  }

  private armAttemptTimeout(handle: ActiveLoginHandle): void {
    if (handle.timeoutTimer) clearTimeout(handle.timeoutTimer)
    handle.timeoutTimer = setTimeout(() => {
      if (handle.settled) return
      void this.finalizeAttempt(handle, 'failed', {
        error: '登录等待超时，请重新发起官方登录。',
        sendCodexCancel: true
      })
    }, this.loginTimeoutMs)
    handle.timeoutTimer.unref?.()
  }

  private async finalizeAttempt(
    handle: ActiveLoginHandle,
    status: 'completed' | 'failed' | 'cancelled',
    opts?: { message?: string; error?: string; sendCodexCancel?: boolean }
  ): Promise<void> {
    if (handle.settled) return
    handle.settled = true
    if (handle.timeoutTimer) {
      clearTimeout(handle.timeoutTimer)
      handle.timeoutTimer = undefined
    }
    if (handle.urlQuietTimer) {
      clearTimeout(handle.urlQuietTimer)
      handle.urlQuietTimer = undefined
    }
    if (handle.exitDrainTimer) {
      clearTimeout(handle.exitDrainTimer)
      handle.exitDrainTimer = undefined
    }
    handle.pendingUrlCandidate = null
    handle.snapshot.status = status
    handle.snapshot.awaitingCodeInput = false
    if (opts?.message !== undefined) handle.snapshot.message = opts.message
    if (opts?.error !== undefined) handle.snapshot.error = opts.error
    handle.snapshot.updatedAt = this.now()

    const codexClient = handle.codexClient
    const codexLoginId = handle.codexLoginId
    handle.codexClient = undefined
    handle.codexLoginId = undefined

    if (codexClient) {
      if (opts?.sendCodexCancel && codexLoginId) {
        const cancelParams: CancelLoginAccountParams = { loginId: codexLoginId }
        await codexClient.request('account/login/cancel', cancelParams, 2_500).catch(() => {})
      }
      await codexClient.kill().catch(() => {})
    }

    const child = handle.child
    const workbuddyReqId = handle.workbuddyRequestId
    handle.child = undefined
    handle.workbuddyRequestId = undefined
    if (child && child.exitCode === null && !child.killed) {
      if (workbuddyReqId && status !== 'completed' && child.stdin && !child.stdin.destroyed) {
        try {
          child.stdin.write(
            `${JSON.stringify({ type: 'control_cancel_request', request_id: workbuddyReqId })}\n`
          )
        } catch {
          // ignore write error on dying stdin
        }
      }
      await terminateProcessTree(child.pid, () => {
        try {
          child.kill()
        } catch {
          // ignore
        }
      }).catch(() => {})
    }
  }

  private async cancelPendingForEngine(engine: EngineId): Promise<void> {
    const matching = [...this.attempts.values()].filter(
      (h) => !h.settled && h.snapshot.engine === engine
    )
    await Promise.allSettled(
      matching.map((h) =>
        this.finalizeAttempt(h, 'cancelled', {
          message: '已被新的登录请求替代。',
          sendCodexCancel: true
        })
      )
    )
  }

  private pruneOldAttempts(): void {
    if (this.attempts.size <= MAX_RETAINED_ATTEMPTS) return
    const entries = [...this.attempts.entries()].sort(
      (a, b) => a[1].snapshot.updatedAt - b[1].snapshot.updatedAt
    )
    for (const [id, handle] of entries) {
      if (this.attempts.size <= MAX_RETAINED_ATTEMPTS) break
      if (handle.settled) {
        this.attempts.delete(id)
      }
    }
  }

  private createCodexClient(
    onNotification: (method: string, params: unknown) => void,
    extraHandlers?: {
      onStderr?: (line: string) => void
      onExit?: (
        code: number | null,
        signal: NodeJS.Signals | null,
        info?: { intentional: boolean }
      ) => void
    }
  ): JsonRpcStdioClient {
    const client = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      os.tmpdir(),
      {
        onNotification,
        onServerRequest: (rpcId) => {
          client.respondError(rpcId, -32601, 'Not supported during account operation')
        },
        ...(extraHandlers?.onStderr ? { onStderr: extraHandlers.onStderr } : {}),
        ...(extraHandlers?.onExit ? { onExit: extraHandlers.onExit } : {})
      },
      undefined,
      this.codexClientOptions
    )
    return client
  }

  private async initializeCodexClient(client: JsonRpcStdioClient): Promise<void> {
    await client.startAsync()
    if (this.disposed) {
      throw new Error('EngineAuthService is disposed')
    }
    // Invariant #4: Always pin capabilities.experimentalApi = false
    const initParams: InitializeParams = {
      clientInfo: {
        name: 'patchbay',
        title: 'Patchbay',
        version: '0.1.0'
      },
      capabilities: {
        experimentalApi: false,
        requestAttestation: false
      }
    }
    await client.request('initialize', initParams, this.statusTimeoutMs)
    client.notify('initialized', {})
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
    const clients = [...this.shortLivedClients]
    this.shortLivedClients.clear()
    const shortChildren = [...this.shortLivedChildren]
    this.shortLivedChildren.clear()
    const attempts = [...this.attempts.values()]
    await Promise.allSettled([
      ...clients.map((c) => c.kill().catch(() => {})),
      ...shortChildren.map((child) =>
        child.exitCode === null && !child.killed
          ? terminateProcessTree(child.pid, () => {
              try {
                child.kill()
              } catch {
                // ignore
              }
            }).catch(() => {})
          : Promise.resolve()
      ),
      ...attempts.map((h) =>
        this.finalizeAttempt(h, 'cancelled', {
          message: '工作台正在关闭。',
          sendCodexCancel: false
        })
      )
    ])
  }

  disposeSync(): void {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
    for (const client of this.shortLivedClients) {
      try {
        client.killSync()
      } catch {
        // ignore
      }
    }
    this.shortLivedClients.clear()
    for (const child of this.shortLivedChildren) {
      if (child.exitCode === null && !child.killed) {
        try {
          terminateProcessTreeSync(child.pid)
        } catch {
          // ignore
        }
      }
    }
    this.shortLivedChildren.clear()
    for (const handle of this.attempts.values()) {
      if (handle.timeoutTimer) {
        clearTimeout(handle.timeoutTimer)
        handle.timeoutTimer = undefined
      }
      if (handle.urlQuietTimer) {
        clearTimeout(handle.urlQuietTimer)
        handle.urlQuietTimer = undefined
      }
      if (handle.exitDrainTimer) {
        clearTimeout(handle.exitDrainTimer)
        handle.exitDrainTimer = undefined
      }
      handle.settled = true
      if (handle.codexClient) {
        try {
          handle.codexClient.killSync()
        } catch {
          // ignore
        }
        handle.codexClient = undefined
      }
      if (handle.child && handle.child.exitCode === null && !handle.child.killed) {
        try {
          terminateProcessTreeSync(handle.child.pid)
        } catch {
          // ignore
        }
        handle.child = undefined
      }
    }
  }
}

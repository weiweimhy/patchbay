import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EngineId, ModelOption, ModelServiceTierOption } from '@shared/events'
import { asRecord } from '@shared/runtimeGuards'
import type { InitializeParams } from '@core/adapters/codex/generated/InitializeParams'
import {
  isWorkBuddyBenignBannerLine,
  parseWorkBuddyAvailableModels
} from '../adapters/workbuddy/WorkBuddyAcpAdapter'
import {
  buildWorkBuddyAcpArgs,
  resolveWorkBuddyCli,
  type WorkBuddyLaunchSpec
} from '../adapters/workbuddy/workbuddyCliLocator'
import { JsonRpcStdioClient, type JsonRpcStdioClientOptions } from '@core/adapters/JsonRpcStdioClient'
import { runBoundedCommand } from '@core/utils/runBoundedCommand'
import type { ProbeCommandRunner } from './ProbeService'

const MAX_DISCOVERY_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_DISCOVERY_STDERR_BYTES = 256 * 1024

/**
 * Parses `agy models` stdout lines (`<model-id>\t<Display Label>`), skipping status banners.
 */
export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const seen = new Set<string>()
  const models: ModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tabIdx = line.indexOf('\t')
    if (tabIdx <= 0) continue
    const id = line.slice(0, tabIdx).trim()
    const label = line.slice(tabIdx + 1).trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    models.push({
      id,
      label: label || id
    })
  }
  return models
}

/**
 * Reads the configured default `model` preference from `~/.gemini/antigravity-cli/settings.json`
 * (best-effort, non-secret preference key only).
 */
export async function readAgyCliConfiguredModelAsync(
  settingsPath?: string | null
): Promise<string | null> {
  if (settingsPath === null) return null
  const targetPath =
    settingsPath ?? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')
  try {
    const raw = await fs.promises.readFile(targetPath, 'utf8')
    const parsed = asRecord(JSON.parse(raw))
    return typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : null
  } catch {
    return null
  }
}

export function readAgyCliConfiguredModel(settingsPath?: string | null): string | null {
  if (settingsPath === null) return null
  const targetPath =
    settingsPath ?? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')
  try {
    if (!fs.existsSync(targetPath)) return null
    const raw = fs.readFileSync(targetPath, 'utf8')
    const parsed = asRecord(JSON.parse(raw))
    return typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : null
  } catch {
    return null
  }
}

/**
 * Marks the effective default AGY model on a parsed model list:
 * prefers an exact match (by ID or display label) against CLI settings.json if present & valid,
 * otherwise falls back to the first model returned by `agy models`.
 * Live `agy acp` `session/new` responses later override this with the server-confirmed `currentModelId`.
 */
export function markAgyDefaultModel(
  models: ModelOption[],
  configuredModel?: string | null
): ModelOption[] {
  if (models.length === 0) return models
  const cleanConfigured = configuredModel?.trim().toLowerCase() ?? ''
  let defaultIdx = -1
  if (cleanConfigured) {
    defaultIdx = models.findIndex(
      (m) => m.id.toLowerCase() === cleanConfigured || m.label.toLowerCase() === cleanConfigured
    )
  }
  if (defaultIdx < 0) {
    defaultIdx = 0
  }
  return models.map((m, idx) => (idx === defaultIdx ? { ...m, isDefault: true } : m))
}

/**
 * Parses Codex `model/list` JSON-RPC result into Patchbay's engine-agnostic `ModelOption[]`.
 */
export function parseCodexModelListResult(raw: unknown): ModelOption[] {
  const res = asRecord(raw)
  const data = Array.isArray(res.data) ? res.data : []
  const seen = new Set<string>()
  const models: ModelOption[] = []
  for (const item of data) {
    const rec = asRecord(item)
    if (rec.hidden === true) continue
    const id =
      typeof rec.model === 'string' && rec.model.trim()
        ? rec.model.trim()
        : typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : id
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined
    const efforts = Array.isArray(rec.supportedReasoningEfforts)
      ? rec.supportedReasoningEfforts
          .map((entry) => asRecord(entry).reasoningEffort)
          .filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
    const defaultThoughtLevel =
      typeof rec.defaultReasoningEffort === 'string' && rec.defaultReasoningEffort
        ? rec.defaultReasoningEffort
        : undefined
    const serviceTiers: ModelServiceTierOption[] = []
    const seenTierIds = new Set<string>()
    if (Array.isArray(rec.serviceTiers)) {
      for (const rawTier of rec.serviceTiers) {
        const tierRec = asRecord(rawTier)
        const tierId = typeof tierRec.id === 'string' ? tierRec.id.trim() : ''
        if (!tierId || seenTierIds.has(tierId)) continue
        seenTierIds.add(tierId)
        const tierName =
          typeof tierRec.name === 'string' && tierRec.name.trim() ? tierRec.name.trim() : tierId
        const tierDesc =
          typeof tierRec.description === 'string' && tierRec.description.trim()
            ? tierRec.description.trim()
            : undefined
        serviceTiers.push({
          id: tierId,
          name: tierName,
          ...(tierDesc ? { description: tierDesc } : {})
        })
      }
    } else if (Array.isArray(rec.additionalSpeedTiers)) {
      for (const rawTierId of rec.additionalSpeedTiers) {
        const tierId = typeof rawTierId === 'string' ? rawTierId.trim() : ''
        if (!tierId || seenTierIds.has(tierId)) continue
        seenTierIds.add(tierId)
        serviceTiers.push({ id: tierId, name: tierId })
      }
    }
    const defaultServiceTier =
      typeof rec.defaultServiceTier === 'string' && rec.defaultServiceTier.trim()
        ? rec.defaultServiceTier.trim()
        : undefined
    models.push({
      id,
      label,
      description,
      ...(rec.isDefault === true ? { isDefault: true } : {}),
      thoughtLevels: efforts.length > 0 ? efforts : undefined,
      defaultThoughtLevel,
      ...(serviceTiers.length > 0 ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {})
    })
  }
  return models
}

export interface ModelDiscoveryServiceOptions {
  agyRunner?: ProbeCommandRunner
  agySettingsPath?: string | null
  codexClientOptions?: JsonRpcStdioClientOptions
  workbuddyClientOptions?: JsonRpcStdioClientOptions
  getWorkBuddyCliPath?: () => string | null | undefined
  resolveWorkBuddyCliFn?: () => WorkBuddyLaunchSpec | null
  cacheTtlMs?: number
  agyTimeoutMs?: number
  codexTimeoutMs?: number
  workbuddyTimeoutMs?: number
}

interface CachedEngineModels {
  models: ModelOption[]
  fetchedAt: number
}

/**
 * Discovers available models directly from local CLIs (`agy models` / `codex app-server model/list`)
 * before any chat session is started, with TTL caching and in-flight deduplication.
 */
export class ModelDiscoveryService {
  private readonly agyRunner: ProbeCommandRunner
  private readonly agySettingsPath?: string | null
  private readonly codexClientOptions?: JsonRpcStdioClientOptions
  private readonly workbuddyClientOptions?: JsonRpcStdioClientOptions
  private readonly getWorkBuddyCliPath?: () => string | null | undefined
  private readonly resolveWorkBuddyCliFn?: () => WorkBuddyLaunchSpec | null
  private readonly cacheTtlMs: number
  private readonly agyTimeoutMs: number
  private readonly codexTimeoutMs: number
  private readonly workbuddyTimeoutMs: number
  private readonly cache = new Map<EngineId, CachedEngineModels>()
  private readonly cacheEpoch = new Map<EngineId, number>()
  private readonly probeSeq = new Map<EngineId, number>()
  private readonly inFlight = new Map<EngineId, Promise<ModelOption[]>>()
  private readonly inFlightForced = new Map<EngineId, boolean>()
  private readonly activeControllers = new Set<AbortController>()
  private readonly activeClients = new Set<JsonRpcStdioClient>()
  private disposed = false

  constructor(options: ModelDiscoveryServiceOptions = {}) {
    this.agyRunner = options.agyRunner ?? ((cmd, args, timeoutMs) => this.runTrackedCommand(cmd, args, timeoutMs))
    this.agySettingsPath = options.agySettingsPath
    this.codexClientOptions = options.codexClientOptions
    this.workbuddyClientOptions = options.workbuddyClientOptions
    this.getWorkBuddyCliPath = options.getWorkBuddyCliPath
    this.resolveWorkBuddyCliFn = options.resolveWorkBuddyCliFn
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60_000
    this.agyTimeoutMs = options.agyTimeoutMs ?? 15_000
    this.codexTimeoutMs = options.codexTimeoutMs ?? 12_000
    this.workbuddyTimeoutMs = options.workbuddyTimeoutMs ?? 15_000
  }

  private async runTrackedCommand(
    command: string,
    args: string[],
    timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.disposed) {
      return { stdout: '', stderr: 'ModelDiscoveryService is disposed', exitCode: 1 }
    }
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      const res = await runBoundedCommand(command, args, {
        timeoutMs: timeoutMs ?? 15_000,
        maxStdoutBytes: MAX_DISCOVERY_STDOUT_BYTES,
        maxStderrBytes: MAX_DISCOVERY_STDERR_BYTES,
        signal: ac.signal
      })
      return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode }
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
    const clients = [...this.activeClients]
    this.activeClients.clear()
    await Promise.allSettled(clients.map((client) => client.kill().catch(() => {})))
  }

  disposeSync(): void {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
    const clients = [...this.activeClients]
    this.activeClients.clear()
    for (const client of clients) {
      try {
        client.killSync()
      } catch {
        // ignore emergency teardown errors
      }
    }
  }

  getCached(engine: EngineId): ModelOption[] | null {
    const hit = this.cache.get(engine)
    if (!hit) return null
    if (Date.now() - hit.fetchedAt > this.cacheTtlMs) return null
    return hit.models
  }

  seedCache(engine: EngineId, models: ModelOption[]): void {
    if (models.length === 0) return
    this.cacheEpoch.set(engine, (this.cacheEpoch.get(engine) ?? 0) + 1)
    this.cache.set(engine, { models, fetchedAt: Date.now() })
  }

  /**
   * Invalidates cached and in-flight model discovery results for an engine
   * (e.g. when a custom CLI path setting changes).
   */
  invalidate(engine: EngineId): void {
    this.cacheEpoch.set(engine, (this.cacheEpoch.get(engine) ?? 0) + 1)
    this.probeSeq.set(engine, (this.probeSeq.get(engine) ?? 0) + 1)
    this.cache.delete(engine)
    this.inFlight.delete(engine)
    this.inFlightForced.delete(engine)
  }

  clearCache(engine?: EngineId): void {
    if (engine) {
      this.cache.delete(engine)
      this.cacheEpoch.set(engine, (this.cacheEpoch.get(engine) ?? 0) + 1)
      this.probeSeq.set(engine, (this.probeSeq.get(engine) ?? 0) + 1)
      return
    }
    this.cache.clear()
    for (const eng of ['agy', 'codex', 'workbuddy'] as const) {
      this.cacheEpoch.set(eng, (this.cacheEpoch.get(eng) ?? 0) + 1)
      this.probeSeq.set(eng, (this.probeSeq.get(eng) ?? 0) + 1)
    }
  }

  async discover(engine: EngineId, options?: { refresh?: boolean }): Promise<ModelOption[]> {
    const forceRefresh = options?.refresh === true
    if (!forceRefresh) {
      const cached = this.getCached(engine)
      if (cached && cached.length > 0) return cached
    }

    const existing = this.inFlight.get(engine)
    const existingForced = this.inFlightForced.get(engine) === true
    if (existing && (!forceRefresh || existingForced)) {
      return existing
    }

    const epochAtStart = this.cacheEpoch.get(engine) ?? 0
    const seq = (this.probeSeq.get(engine) ?? 0) + 1
    this.probeSeq.set(engine, seq)

    const promise = (
      engine === 'agy'
        ? this.discoverAgy()
        : engine === 'codex'
          ? this.discoverCodex()
          : this.discoverWorkBuddy()
    )
      .then((models) => {
        const currentEpoch = this.cacheEpoch.get(engine) ?? 0
        if (currentEpoch !== epochAtStart) {
          // Either seedCache() wrote fresher models OR invalidate() discarded this probe
          const seeded = this.cache.get(engine)?.models
          return seeded && seeded.length > 0 ? seeded : []
        }
        if (models.length > 0) {
          if (seq === (this.probeSeq.get(engine) ?? 0)) {
            this.cache.set(engine, { models, fetchedAt: Date.now() })
          }
          return models
        }
        return this.cache.get(engine)?.models ?? []
      })
      .catch(() => {
        // Best-effort discovery: fall back to stale cache if available, otherwise empty
        return this.cache.get(engine)?.models ?? []
      })
      .finally(() => {
        if (this.inFlight.get(engine) === promise) {
          this.inFlight.delete(engine)
          this.inFlightForced.delete(engine)
        }
      })

    this.inFlight.set(engine, promise)
    this.inFlightForced.set(engine, forceRefresh)
    return promise
  }

  private async discoverAgy(): Promise<ModelOption[]> {
    const res = await this.agyRunner('agy', ['models'], this.agyTimeoutMs)
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || `agy models exited with code ${res.exitCode}`)
    }
    const parsed = parseAgyModelsOutput(res.stdout)
    if (res.exitCode !== 0 && parsed.length === 0) {
      throw new Error(res.stderr.trim() || `agy models failed (exitCode=${res.exitCode})`)
    }
    return markAgyDefaultModel(parsed, await readAgyCliConfiguredModelAsync(this.agySettingsPath))
  }

  private async discoverCodex(): Promise<ModelOption[]> {
    if (this.disposed) return []
    const client = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      os.tmpdir(),
      {
        onNotification: () => {},
        onServerRequest: (rpcId) => {
          client.respondError(rpcId, -32601, 'Not supported during model discovery')
        }
      },
      undefined,
      this.codexClientOptions
    )

    this.activeClients.add(client)
    try {
      await client.startAsync()
      if (this.disposed) return []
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
      await client.request('initialize', initParams, this.codexTimeoutMs)
      client.notify('initialized', {})
      const res = await client.request('model/list', { includeHidden: false }, this.codexTimeoutMs)
      return parseCodexModelListResult(res)
    } finally {
      this.activeClients.delete(client)
      await client.kill().catch(() => {})
    }
  }

  private async discoverWorkBuddy(): Promise<ModelOption[]> {
    if (this.disposed) return []
    const spec =
      this.resolveWorkBuddyCliFn?.() ??
      resolveWorkBuddyCli({ customPath: this.getWorkBuddyCliPath?.() ?? null })
    if (!spec) return []

    const client = new JsonRpcStdioClient(
      spec.command,
      buildWorkBuddyAcpArgs(spec, 'read-only'),
      os.tmpdir(),
      {
        onNotification: () => {},
        onServerRequest: (rpcId) => {
          client.respondError(rpcId, -32601, 'Not supported during model discovery')
        }
      },
      undefined,
      {
        ...this.workbuddyClientOptions,
        shouldIgnoreNonJsonStdout: (line: string) =>
          isWorkBuddyBenignBannerLine(line) ||
          Boolean(this.workbuddyClientOptions?.shouldIgnoreNonJsonStdout?.(line)),
        env: {
          ...spec.env,
          ...(this.workbuddyClientOptions?.env ?? {})
        }
      }
    )

    this.activeClients.add(client)
    try {
      await client.startAsync()
      if (this.disposed) return []
      await client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false
          },
          clientInfo: { name: 'patchbay', version: '0.1.0' }
        },
        this.workbuddyTimeoutMs
      )
      const res = await client.request(
        'session/new',
        { cwd: os.tmpdir(), mcpServers: [] },
        this.workbuddyTimeoutMs
      )
      return parseWorkBuddyAvailableModels(
        res && typeof res === 'object' ? (res as Record<string, unknown>) : {}
      )
    } finally {
      this.activeClients.delete(client)
      await client.kill().catch(() => {})
    }
  }
}

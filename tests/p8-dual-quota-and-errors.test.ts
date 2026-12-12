import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import type { EngineId, RateLimitInfo, UnifiedEvent } from '@shared/events'
import {
  AgyAcpAdapter,
  classifyAgyRpcError,
  extractAgyResetTimeHint
} from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import { JsonRpcError, type JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import {
  AgyQuotaService,
  parseAgyResetTime,
  parseAgyUsageJson
} from '@core/services/AgyQuotaService'
import {
  CodexQuotaService,
  parseCodexRateLimitsPayload
} from '@core/services/CodexQuotaService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildQuotaGroupSummaryLines,
  evaluateQuotaWindowTone,
  formatResetCountdown,
  isQuotaLowWatermark
} from '@renderer/utils/usageReportHelpers'

class FakeStdioChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 42424
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly sentMessages: Array<Record<string, unknown>> = []
  killed = false

  constructor(
    private readonly onRequest: (
      msg: Record<string, unknown>,
      child: FakeStdioChild
    ) => void
  ) {
    super()
    let buffer = ''
    this.stdin.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString('utf8')
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          this.sentMessages.push(parsed)
          this.onRequest(parsed, this)
        }
        nl = buffer.indexOf('\n')
      }
    })
  }

  sendStdout(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, null)
    }
    return true
  }
}

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    const core = coresToDispose.pop()
    await core?.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('P8.2 Dual-Engine Session-Free Quotas, Agy Error Classification & <=20% Low-Watermark Alerts', () => {
  it('parses `agy usage --json` multi-group payload, clamps fractions, and normalizes epoch-zero reset_time', () => {
    const sampleStdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Claude and GPT models',
              description: 'Claude Opus 5.5, Claude Sonnet 5.5',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1.2,
                  reset_time: '1970-01-01T00:00:00Z'
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: -0.1,
                  reset_time: '2026-12-09T10:00:00Z'
                }
              ]
            },
            {
              name: 'Gemini Models',
              description: 'Gemini 4 Neon, Gemini 4 Hydrogen',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.6068,
                  reset_time: '2026-12-13T13:35:45Z'
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.184,
                  reset_time: '2026-12-09T06:31:43Z'
                }
              ]
            }
          ]
        }
      }
    })

    const parsed = parseAgyUsageJson(sampleStdout)
    expect(parsed).not.toBeNull()
    // Primary group prioritizes Gemini Models even when listed second
    expect(parsed!.limitName).toBe('Gemini Models')
    expect(parsed!.primary).toEqual({
      usedPercent: 82,
      windowDurationMins: 300,
      resetsAt: Math.floor(Date.parse('2026-12-09T06:31:43Z') / 1000)
    })
    expect(parsed!.secondary).toEqual({
      usedPercent: 39,
      windowDurationMins: 10080,
      resetsAt: Math.floor(Date.parse('2026-12-13T13:35:45Z') / 1000)
    })
    expect(parsed!.groups).toHaveLength(2)

    const thirdParty = parsed!.groups!.find((g) => g.name === 'Claude and GPT models')!
    expect(thirdParty.secondary?.usedPercent).toBe(0) // clamped from 1.2
    expect(thirdParty.secondary?.resetsAt).toBe(0) // 1970-01-01T00:00:00Z -> 0
    expect(thirdParty.primary?.usedPercent).toBe(100) // clamped from -0.1

    expect(parseAgyResetTime('1970-01-01T00:00:00Z')).toBe(0)
    expect(parseAgyResetTime('')).toBe(0)
    expect(parseAgyUsageJson('not json')).toBeNull()
  })

  it('enforces TTL cache, concurrent deduplication, forceRefresh, and silent null fallback in AgyQuotaService', async () => {
    let clock = 1_000_000
    let callCount = 0
    let remaining = 0.75
    let failNext = false

    const service = new AgyQuotaService({
      cacheTtlMs: 180_000,
      now: () => clock,
      runner: async (_cmd, args) => {
        expect(args).toEqual(['usage', '--json'])
        callCount += 1
        await new Promise((r) => setTimeout(r, 15))
        if (failNext) {
          return { stdout: '', stderr: 'not logged in', exitCode: 1 }
        }
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [{ window: '5h', remaining_fraction: remaining }]
                  }
                ]
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
    })

    // 3 concurrent calls deduplicate into 1 CLI invocation
    const [a, b, c] = await Promise.all([
      service.fetchQuota(),
      service.fetchQuota(),
      service.fetchQuota()
    ])
    expect(callCount).toBe(1)
    expect(a?.primary?.usedPercent).toBe(25)
    expect(b?.primary?.usedPercent).toBe(25)
    expect(c?.primary?.usedPercent).toBe(25)

    // Mutating returned object must not corrupt cached copy
    a!.primary!.usedPercent = 99
    const hit = await service.fetchQuota()
    expect(callCount).toBe(1)
    expect(hit?.primary?.usedPercent).toBe(25)

    // forceRefresh bypasses TTL
    remaining = 0.2
    const forced = await service.fetchQuota({ forceRefresh: true })
    expect(callCount).toBe(2)
    expect(forced?.primary?.usedPercent).toBe(80)

    // Advancing clock beyond TTL triggers new probe; failure degrades silently to null
    clock += 181_000
    failNext = true
    const failed = await service.fetchQuota()
    expect(callCount).toBe(3)
    expect(failed).toBeNull()
  })

  it('parses Codex account/rateLimits/read top-level and inner snapshot fields (multi-bucket, credits, individualLimit, spendControlReached)', () => {
    const response = {
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: 'codex',
        limitName: 'Codex Default',
        normalModelSlug: 'gpt-5.3-codex',
        planType: 'prolite',
        primary: { usedPercent: 84, windowDurationMins: 300, resetsAt: 1796889440 },
        secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1797400000 },
        credits: { hasCredits: true, unlimited: false, balance: '$12.50' },
        individualLimit: {
          limit: '$50.00',
          used: '$42.50',
          remainingPercent: 15,
          resetsAt: 1797500000
        },
        spendControlReached: true,
        rateLimitReachedType: 'usageLimit'
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          limitName: 'Codex Default',
          normalModelSlug: 'gpt-5.3-codex',
          planType: 'prolite',
          primary: { usedPercent: 84, windowDurationMins: 300, resetsAt: 1796889440 },
          secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1797400000 },
          credits: { hasCredits: true, unlimited: false, balance: '$12.50' },
          individualLimit: {
            limit: '$50.00',
            used: '$42.50',
            remainingPercent: 15,
            resetsAt: 1797500000
          },
          spendControlReached: true,
          rateLimitReachedType: null
        },
        codex_bengalfox: {
          limitId: 'codex_bengalfox',
          limitName: 'Spark Fast',
          normalModelSlug: 'gpt-5.3-codex-spark',
          planType: 'prolite',
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796889440 },
          secondary: null,
          credits: null,
          individualLimit: null,
          spendControlReached: false,
          rateLimitReachedType: null
        }
      },
      rateLimitResetCredits: null,
      accountId: 'acc-1',
      rateLimitUpsell: null
    }

    const parsed = parseCodexRateLimitsPayload(response)
    expect(parsed).not.toBeNull()
    expect(parsed!.ordinaryUsageAllowed).toBe(false)
    expect(parsed!.spendControlReached).toBe(true)
    expect(parsed!.planType).toBe('prolite')
    expect(parsed!.limitId).toBe('codex')
    expect(parsed!.limitName).toBe('Codex Default')
    expect(parsed!.primary?.usedPercent).toBe(84)
    expect(parsed!.secondary?.usedPercent).toBe(42)
    expect(parsed!.credits).toEqual({ hasCredits: true, unlimited: false, balance: '$12.50' })
    expect(parsed!.individualLimit).toEqual({
      limit: '$50.00',
      used: '$42.50',
      remainingPercent: 15,
      resetsAt: 1797500000
    })
    expect(parsed!.groups).toHaveLength(2)
    expect(parsed!.groups![1]).toMatchObject({
      id: 'codex_bengalfox',
      name: 'Spark Fast',
      description: 'gpt-5.3-codex-spark',
      spendControlReached: false,
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796889440 }
    })
  })

  it('queries Codex account/rateLimits/read with experimentalApi=false, excludeResetCreditDetails=true, TTL cache, dedupe, and clean teardown', async () => {
    let clock = 2_000_000
    let spawnCount = 0
    const spawnedChildren: FakeStdioChild[] = []
    let failRpc = false

    const service = new CodexQuotaService({
      cacheTtlMs: 180_000,
      now: () => clock,
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          spawnCount += 1
          const child = new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              const caps = (msg.params as { capabilities?: { experimentalApi?: boolean } })
                ?.capabilities
              expect(caps?.experimentalApi).toBe(false)
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.175.0' } })
            } else if (msg.method === 'account/rateLimits/read') {
              expect(msg.params).toEqual({ excludeResetCreditDetails: true })
              setTimeout(() => {
                if (failRpc) {
                  c.sendStdout({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32000, message: 'not logged in' }
                  })
                  return
                }
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    ordinaryUsageAllowed: true,
                    rateLimits: {
                      limitId: 'codex',
                      limitName: 'Codex',
                      normalModelSlug: null,
                      planType: 'plus',
                      primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1796889440 },
                      secondary: null,
                      credits: { hasCredits: false, unlimited: false, balance: null },
                      individualLimit: null,
                      spendControlReached: false,
                      rateLimitReachedType: null
                    },
                    rateLimitsByLimitId: null,
                    rateLimitResetCredits: null,
                    accountId: null,
                    rateLimitUpsell: null
                  }
                })
              }, 10)
            }
          })
          spawnedChildren.push(child)
          return child
        }
      }
    })

    const [r1, r2] = await Promise.all([service.fetchQuota(), service.fetchQuota()])
    expect(spawnCount).toBe(1)
    expect(r1?.primary?.usedPercent).toBe(30)
    expect(r2?.ordinaryUsageAllowed).toBe(true)
    expect(spawnedChildren[0]!.killed).toBe(true)

    // Within TTL: no second spawn
    const r3 = await service.fetchQuota()
    expect(spawnCount).toBe(1)
    expect(r3?.planType).toBe('plus')

    // After TTL expiration: fails gracefully to null and still kills child process
    clock += 181_000
    failRpc = true
    const r4 = await service.fetchQuota()
    expect(spawnCount).toBe(2)
    expect(r4).toBeNull()
    expect(spawnedChildren[1]!.killed).toBe(true)
  })

  it('forwards rich Codex account/rateLimits/updated payload via CodexAppServerAdapter', async () => {
    let activeChild: FakeStdioChild | null = null
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          const child = new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'thread/start') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } })
            } else if (msg.method === 'model/list') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { data: [] } })
            }
          })
          activeChild = child
          return child
        }
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = {
      onEvent: (_sid, event) => events.push(event)
    }

    await adapter.ensureSession(
      { sessionId: 's-codex-rl', cwd: os.tmpdir(), mode: 'read-only' },
      callbacks
    )

    activeChild!.sendStdout({
      jsonrpc: '2.0',
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex Pro',
          planType: 'pro',
          primary: { usedPercent: 81, windowDurationMins: 300, resetsAt: 1796889440 },
          secondary: null,
          credits: { hasCredits: true, unlimited: true, balance: null },
          individualLimit: {
            limit: '$100',
            used: '$85',
            remainingPercent: 15,
            resetsAt: 1797000000
          },
          spendControlReached: true
        }
      }
    })

    await new Promise((r) => setTimeout(r, 20))
    const metaEvt = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'session.meta' }> =>
        e.type === 'session.meta' && Boolean(e.rateLimit)
    )
    expect(metaEvt?.rateLimit?.limitName).toBe('Codex Pro')
    expect(metaEvt?.rateLimit?.credits?.unlimited).toBe(true)
    expect(metaEvt?.rateLimit?.individualLimit?.remainingPercent).toBe(15)
    expect(metaEvt?.rateLimit?.spendControlReached).toBe(true)

    await adapter.disposeAll()
  })

  it('classifies agy 5-hour rolling usage limit with ISO/relative reset countdown and JSON-RPC -32002 session-not-found', async () => {
    const fixedNow = Date.parse('2026-12-09T10:00:00Z')

    // ISO timestamp extraction
    const isoHint = extractAgyResetTimeHint(
      'You have reached your 5-hour usage limit. Resets at 2026-12-09T11:30:00Z.',
      fixedNow
    )
    expect(isoHint).toContain('1 小时 30 分钟后重置')

    // Relative duration extraction must NOT misread "5-hour" from the limit name
    const relErr = classifyAgyRpcError(
      new Error('Rolling 5-hour usage limit reached. Please try again in 1 hour, 25 minutes.'),
      fixedNow
    )
    expect(relErr.code).toBe('rate-limit-5h')
    expect(relErr.fatal).toBe(false)
    expect(relErr.message).toContain('1 小时 25 分钟后重置')
    expect(relErr.message).not.toContain('5 小时后重置')

    // -32002 via JsonRpcError
    const notFoundErr = classifyAgyRpcError(
      new JsonRpcError('Unknown sessionId: ext-stale', -32002)
    )
    expect(notFoundErr.code).toBe('session-not-found')
    expect(notFoundErr.recoverable).toBe(true)
    expect(notFoundErr.retireSession).toBe(true)

    // End-to-end AgyAcpAdapter test: -32002 emits session-not-found, retires runtime, and respawns cleanly on next turn
    let spawnCount = 0
    const children: FakeStdioChild[] = []
    let promptAttempt = 0

    const adapter = new AgyAcpAdapter({
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          spawnCount += 1
          const child = new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `ext-${spawnCount}` }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              promptAttempt += 1
              if (promptAttempt === 1) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: 'You hit the five hour limit. Resets in 45 minutes.'
                  }
                })
              } else if (promptAttempt === 2) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32002,
                    message: 'Session not found'
                  }
                })
              } else {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'end_turn' }
                })
              }
            }
          })
          children.push(child)
          return child
        }
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = { onEvent: (_sid, e) => events.push(e) }

    // Attempt 1: 5-hour rolling limit (non-fatal, keeps runtime alive)
    await expect(
      adapter.sendPrompt({ sessionId: 's-agy-err', cwd: os.tmpdir(), text: 'hi', mode: 'read-only' }, callbacks)
    ).rejects.toThrow(/five hour limit/i)

    const limitEvt = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'error' }> =>
        e.type === 'error' && e.code === 'rate-limit-5h'
    )
    expect(limitEvt).toBeDefined()
    expect(limitEvt!.fatal).toBe(false)
    expect(limitEvt!.message).toContain('45 分钟后重置')
    expect(children[0]!.killed).toBe(false)

    // Attempt 2: -32002 retires stale runtime and kills old process
    await expect(
      adapter.sendPrompt({ sessionId: 's-agy-err', cwd: os.tmpdir(), text: 'hi again', mode: 'read-only' }, callbacks)
    ).rejects.toThrow(/Session not found/)

    const staleEvt = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'error' }> =>
        e.type === 'error' && e.code === 'session-not-found'
    )
    expect(staleEvt).toBeDefined()
    expect(staleEvt!.recoverable).toBe(true)
    expect(staleEvt!.fatal).toBe(false)
    expect(children[0]!.killed).toBe(true)

    // Attempt 3: clean respawn succeeds on a fresh child process
    await adapter.sendPrompt(
      { sessionId: 's-agy-err', cwd: os.tmpdir(), text: 'retry', mode: 'read-only' },
      callbacks
    )
    expect(spawnCount).toBe(2)

    await adapter.disposeAll()
  })

  it('classifies agy worker-exited / broken-pipe / OOM RPC errors as recoverable process-exited and retires zombie front process', async () => {
    for (const msg of [
      'worker 1 exited',
      'front: worker 1 exited',
      'acp worker terminated unexpectedly',
      'write unix: broken pipe',
      'rpc error: code = Unavailable desc = transport is closing',
      'TRAJ_STORAGE_V1_OTHER: op=append_gen_metadata sqlite_ext_rc=1 errno=0: out of memory'
    ]) {
      const classified = classifyAgyRpcError(new JsonRpcError(msg, -32603))
      expect(classified.code).toBe('process-exited')
      expect(classified.fatal).toBe(true)
      expect(classified.recoverable).toBe(true)
      expect(classified.retireSession).toBe(true)
    }

    const benign = classifyAgyRpcError(new JsonRpcError('invalid prompt argument', -32602))
    expect(benign.retireSession).toBeUndefined()
    expect(benign.fatal).toBe(false)

    let spawnCount = 0
    const children: FakeStdioChild[] = []
    let promptAttempt = 0
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          spawnCount += 1
          const child = new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `ext-worker-${spawnCount}` }
              })
            } else if (msg.method === 'session/set_mode') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              promptAttempt += 1
              if (promptAttempt === 1) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32603, message: 'worker 1 exited' }
                })
              } else {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'end_turn' }
                })
              }
            }
          })
          children.push(child)
          return child
        }
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = { onEvent: (_sid, e) => events.push(e) }

    await expect(
      adapter.sendPrompt(
        { sessionId: 's-agy-worker-exit', cwd: os.tmpdir(), text: 'run', mode: 'turbo' },
        callbacks
      )
    ).rejects.toThrow(/worker 1 exited/)

    const errorEvents = events.filter((e) => e.type === 'error')
    expect(errorEvents).toHaveLength(1)
    expect(errorEvents[0]).toMatchObject({
      type: 'error',
      code: 'process-exited',
      fatal: true,
      recoverable: true
    })
    expect(children[0]!.killed).toBe(true)

    await adapter.sendPrompt(
      { sessionId: 's-agy-worker-exit', cwd: os.tmpdir(), text: 'retry', mode: 'turbo' },
      callbacks
    )
    expect(spawnCount).toBe(2)

    await adapter.disposeAll()
  })

  it('merges session-free quotas with existing tier/planType in PatchbayCore and enforces TTL on RemotePolicyGuard', async () => {
    const dataRoot = makeTempDir('patchbay-p82-core-data-')
    const projDir = makeTempDir('patchbay-p82-core-proj-')

    let agyCalls = 0
    let codexCalls = 0

    const agyQuotaService = new AgyQuotaService({
      cacheTtlMs: 180_000,
      runner: async () => {
        agyCalls += 1
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      {
                        window: '5h',
                        remaining_fraction: 0.19,
                        reset_time: '2026-12-09T16:00:00Z'
                      },
                      {
                        window: 'weekly',
                        remaining_fraction: 0.65,
                        reset_time: '2026-12-13T16:00:00Z'
                      }
                    ]
                  }
                ]
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
    })

    const codexQuotaService = new CodexQuotaService({
      cacheTtlMs: 180_000,
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () =>
          new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'account/rateLimits/read') {
              codexCalls += 1
              c.sendStdout({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  ordinaryUsageAllowed: true,
                  rateLimits: {
                    limitId: 'codex',
                    limitName: 'Codex',
                    normalModelSlug: null,
                    planType: 'plus',
                    primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1796889440 },
                    secondary: null,
                    credits: null,
                    individualLimit: null,
                    spendControlReached: false,
                    rateLimitReachedType: null
                  },
                  rateLimitsByLimitId: null,
                  rateLimitResetCredits: null,
                  accountId: null,
                  rateLimitUpsell: null
                }
              })
            }
          })
      }
    })

    const makeStubAdapter = (engine: EngineId, rl?: RateLimitInfo): IAgentAdapter => ({
      engine,
      async ensureSession(p, cb) {
        if (rl) cb.onEvent(p.sessionId, { type: 'session.meta', rateLimit: rl })
        return `ext-${engine}`
      },
      async sendPrompt(p, cb) {
        if (rl) cb.onEvent(p.sessionId, { type: 'session.meta', rateLimit: rl })
        cb.onEvent(p.sessionId, { type: 'turn.started', turnId: 't1' })
        cb.onEvent(p.sessionId, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'noop' }
      },
      async closeSession() {},
      async disposeAll() {}
    })

    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: makeStubAdapter('agy', { tier: 'Google AI Ultra' }),
        codex: makeStubAdapter('codex')
      },
      agyQuotaService,
      codexQuotaService
    })
    coresToDispose.push(core)

    // Session-free quota query works before any session exists
    const initial = await core.getEngineQuotas()
    expect(agyCalls).toBe(1)
    expect(codexCalls).toBe(1)
    expect(initial.find((q) => q.engine === 'agy')?.rateLimit?.primary?.usedPercent).toBe(81)
    expect(initial.find((q) => q.engine === 'codex')?.rateLimit?.primary?.usedPercent).toBe(22)

    // Session pushes AGY tier metadata -> preserved across subsequent quota reads
    const proj = core.createProject({ name: 'Quota Merge Proj', rootPath: projDir })
    const agySession = core.createSession({ projectId: proj.id, engine: 'agy', title: 'AGY' })
    await core.sendPrompt({ sessionId: agySession.id, text: 'hello' })

    const afterSession = await core.getEngineQuotas()
    const agyAfter = afterSession.find((q) => q.engine === 'agy')!
    expect(agyAfter.rateLimit?.tier).toBe('Google AI Ultra')
    expect(agyAfter.rateLimit?.primary?.usedPercent).toBe(81)
    expect(agyCalls).toBe(1) // TTL still respected

    // Local forceRefresh refreshes underlying services while preserving tier
    const forced = await core.getEngineQuotas({ forceRefresh: true })
    expect(agyCalls).toBe(2)
    expect(codexCalls).toBe(2)
    expect(forced.find((q) => q.engine === 'agy')?.rateLimit?.tier).toBe('Google AI Ultra')

    // RemotePolicyGuard allows getEngineQuotas as L0 read-only AND strips forceRefresh to respect TTL
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const verdict = guard.evaluateRpc(
      'getEngineQuotas',
      [{ forceRefresh: true }],
      {
        enabled: true,
        host: '127.0.0.1',
        port: 7391,
        publicBaseUrl: null,
        forceApprovalForRemote: true,
        allowRemoteDiscard: false,
        allowRemoteTerminal: false,
        allowRemoteExternalIde: false,
        maxActiveConnections: 5
      },
      'mobile-pwa'
    )
    expect(verdict.allowed).toBe(true)
    expect(verdict.level).toBe('L0')
    expect(verdict.args).toEqual([])
  })

  it('applies unified <=20% (usedPercent >= 80) and spendControlReached low-watermark threshold across helpers & UI', () => {
    // Threshold boundary: 79% used (21% left) is warn, 80% used (20% left) is danger
    expect(evaluateQuotaWindowTone(64)).toBe('ok')
    expect(evaluateQuotaWindowTone(65)).toBe('warn')
    expect(evaluateQuotaWindowTone(79)).toBe('warn')
    expect(evaluateQuotaWindowTone(80)).toBe('danger')
    expect(evaluateQuotaWindowTone(95)).toBe('danger')
    expect(evaluateQuotaWindowTone(10, true)).toBe('danger')

    expect(
      isQuotaLowWatermark({
        primary: { usedPercent: 79, windowDurationMins: 300, resetsAt: 0 }
      })
    ).toBe(false)
    expect(
      isQuotaLowWatermark({
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 0 }
      })
    ).toBe(true)
    expect(
      isQuotaLowWatermark({
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 0 },
        spendControlReached: true
      })
    ).toBe(true)
    expect(
      isQuotaLowWatermark({
        ordinaryUsageAllowed: false
      })
    ).toBe(true)
    expect(
      isQuotaLowWatermark({
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 0 },
        groups: [
          {
            id: 'secondary-group',
            name: 'Claude & GPT',
            primary: { usedPercent: 82, windowDurationMins: 300, resetsAt: 0 }
          }
        ]
      })
    ).toBe(true)

    const now = Date.parse('2026-12-09T10:00:00Z')
    const resetIn90m = Math.floor(Date.parse('2026-12-09T11:30:00Z') / 1000)
    expect(formatResetCountdown(resetIn90m, now)).toBe('1 小时 30 分钟后')
    expect(formatResetCountdown(0, now)).toBeNull()

    const groupLines = buildQuotaGroupSummaryLines(
      {
        groups: [
          {
            id: 'gemini',
            name: 'Gemini Models',
            primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: resetIn90m }
          },
          {
            id: 'codex',
            name: 'Codex',
            spendControlReached: true,
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 0 }
          }
        ]
      },
      now
    )
    expect(groupLines[0]).toContain('Gemini Models：5h 剩余 20%（1 小时 30 分钟后）')
    expect(groupLines[1]).toContain('已达消费限额')

    // Regression guard: ensure UI components use the unified threshold helper and dropped legacy <=15 / >=85 thresholds
    const composerSrc = readPromptComposerSource()
    const usageModalSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/UsageReportModal.tsx'),
      'utf8'
    )
    expect(composerSrc).toContain('evaluateQuotaWindowTone')
    expect(composerSrc).toContain('isQuotaLowWatermark')
    expect(composerSrc).not.toContain('remainingPct <= 15')
    expect(usageModalSrc).toContain('evaluateQuotaWindowTone')
    expect(usageModalSrc).toContain('isQuotaLowWatermark')
    expect(usageModalSrc).not.toContain('usedPct >= 85')
  })

  it('supports single-engine quota refresh without blocking on sibling CLI, replaces stale full snapshots, and syncs sparse rolling updates into multi-bucket groups', async () => {
    const dataRoot = makeTempDir('patchbay-codex-refresh-data-')
    const projDir = makeTempDir('patchbay-codex-refresh-proj-')

    let agyCalls = 0
    let codexCalls = 0
    let codexReadPhase = 1

    const agyQuotaService = new AgyQuotaService({
      cacheTtlMs: 180_000,
      runner: async () => {
        agyCalls += 1
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [{ window: '5h', remaining_fraction: 0.7 }]
                  }
                ]
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
    })

    const codexQuotaService = new CodexQuotaService({
      cacheTtlMs: 180_000,
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () =>
          new FakeStdioChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'account/rateLimits/read') {
              codexCalls += 1
              if (codexReadPhase === 1) {
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    ordinaryUsageAllowed: false,
                    rateLimits: {
                      limitId: 'codex',
                      limitName: 'Codex Default',
                      normalModelSlug: null,
                      planType: 'plus',
                      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1796889440 },
                      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797400000 },
                      credits: null,
                      individualLimit: null,
                      spendControlReached: true,
                      rateLimitReachedType: null
                    },
                    rateLimitsByLimitId: {
                      codex: {
                        limitId: 'codex',
                        limitName: 'Codex Default',
                        normalModelSlug: null,
                        planType: 'plus',
                        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1796889440 },
                        secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797400000 },
                        credits: null,
                        individualLimit: null,
                        spendControlReached: true,
                        rateLimitReachedType: null
                      },
                      codex_spark: {
                        limitId: 'codex_spark',
                        limitName: 'Spark Fast',
                        normalModelSlug: 'gpt-5.3-codex-spark',
                        planType: 'plus',
                        primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1796889440 },
                        secondary: null,
                        credits: null,
                        individualLimit: null,
                        spendControlReached: false,
                        rateLimitReachedType: null
                      }
                    },
                    rateLimitResetCredits: null,
                    accountId: null,
                    rateLimitUpsell: null
                  }
                })
              } else {
                // Phase 2 full snapshot clears spendControlReached and collapses to single bucket
                c.sendStdout({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    ordinaryUsageAllowed: true,
                    rateLimits: {
                      limitId: 'codex',
                      limitName: 'Codex Default',
                      normalModelSlug: null,
                      planType: 'plus',
                      primary: { usedPercent: 62, windowDurationMins: 300, resetsAt: 1796889999 },
                      secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1797400000 },
                      credits: null,
                      individualLimit: null,
                      spendControlReached: false,
                      rateLimitReachedType: null
                    },
                    rateLimitsByLimitId: null,
                    rateLimitResetCredits: null,
                    accountId: null,
                    rateLimitUpsell: null
                  }
                })
              }
            }
          })
      }
    })

    let emitCodexEvent: ((sid: string, evt: UnifiedEvent) => void) | null = null
    const codexStub: IAgentAdapter = {
      engine: 'codex',
      async ensureSession(p, cb) {
        emitCodexEvent = cb.onEvent
        return `ext-${p.sessionId}`
      },
      async sendPrompt(p, cb) {
        emitCodexEvent = cb.onEvent
        cb.onEvent(p.sessionId, { type: 'turn.started', turnId: 't1' })
        cb.onEvent(p.sessionId, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'noop' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: { ...codexStub, engine: 'agy' }, codex: codexStub },
      agyQuotaService,
      codexQuotaService
    })
    coresToDispose.push(core)

    // 1) Probing ONLY Codex must not invoke AGY CLI
    const codexOnly = await core.getEngineQuotas({ forceRefresh: true, engines: ['codex'] })
    expect(codexCalls).toBe(1)
    expect(agyCalls).toBe(0)
    const initialCodex = codexOnly.find((q) => q.engine === 'codex')!
    expect(initialCodex.rateLimit?.primary?.usedPercent).toBe(40)
    expect(initialCodex.rateLimit?.groups).toHaveLength(2)
    expect(initialCodex.rateLimit?.spendControlReached).toBe(true)

    // 2) Sparse rolling update (without groups) for primary bucket updates BOTH primary AND matching group
    const proj = core.createProject({ name: 'Codex Refresh Proj', rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Codex' })
    await core.sendPrompt({ sessionId: sess.id, text: 'hi' })
    emitCodexEvent!(sess.id, {
      type: 'session.meta',
      rateLimit: {
        limitId: 'codex',
        primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1796889440 },
        secondary: { usedPercent: 11, windowDurationMins: 10080, resetsAt: 1797400000 }
      }
    })

    const afterPrimaryRolling = await core.getEngineQuotas({ engines: ['codex'] })
    const rlPrimaryRolling = afterPrimaryRolling.find((q) => q.engine === 'codex')!.rateLimit!
    expect(rlPrimaryRolling.primary?.usedPercent).toBe(55)
    expect(rlPrimaryRolling.groups?.find((g) => g.id === 'codex')?.primary?.usedPercent).toBe(55)
    expect(rlPrimaryRolling.groups?.find((g) => g.id === 'codex_spark')?.primary?.usedPercent).toBe(15)

    // 3) Sparse rolling update for secondary bucket updates ONLY that bucket without overwriting primary
    emitCodexEvent!(sess.id, {
      type: 'session.meta',
      rateLimit: {
        limitId: 'codex_spark',
        primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1796889440 }
      }
    })
    const afterSecondaryRolling = await core.getEngineQuotas({ engines: ['codex'] })
    const rlSecondaryRolling = afterSecondaryRolling.find((q) => q.engine === 'codex')!.rateLimit!
    expect(rlSecondaryRolling.primary?.usedPercent).toBe(55)
    expect(rlSecondaryRolling.groups?.find((g) => g.id === 'codex_spark')?.primary?.usedPercent).toBe(28)

    // 4) Full forceRefresh replaces cleared alerts & stale multi-bucket groups cleanly
    codexReadPhase = 2
    const refreshed = await core.getEngineQuotas({ forceRefresh: true, engines: ['codex'] })
    expect(codexCalls).toBe(2)
    expect(agyCalls).toBe(0)
    const rlRefreshed = refreshed.find((q) => q.engine === 'codex')!.rateLimit!
    expect(rlRefreshed.primary?.usedPercent).toBe(62)
    expect(rlRefreshed.spendControlReached).toBe(false)
    expect(rlRefreshed.ordinaryUsageAllowed).toBe(true)
    expect(rlRefreshed.groups).toBeUndefined()

    // 5) UI guard: UsageReportModal decouples quota refresh from ledger query and probes engines independently
    const usageModalSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/UsageReportModal.tsx'),
      'utf8'
    )
    expect(usageModalSrc).toContain('quotaSeqByEngineRef')
    expect(usageModalSrc).toContain('engines: [targetEngine]')
    expect(usageModalSrc).toContain('loadQuotas(!caps.isRemote)')
    expect(usageModalSrc).toContain('usage-quota-refresh-btn')
  })
})

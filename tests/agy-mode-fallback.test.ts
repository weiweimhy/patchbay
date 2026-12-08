import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { UnifiedEvent } from '@shared/events'
import {
  AgyAcpAdapter,
  buildAgyAcpArgs,
  isAgyAutoModeUnavailableError,
  mapModeToAgyAcp
} from '@core/adapters/agy/AgyAcpAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'

interface FakeAgyOptions {
  sessionId?: string
  availableModes?: Array<{ id: string; name?: string }>
  rejectModes?: Record<string, string>
}

class FakeAgyPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 51234
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []

  constructor(private readonly opts: FakeAgyOptions = {}) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined || !msg.method) continue
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })

        if (msg.method === 'initialize') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        } else if (msg.method === 'session/new') {
          this.stdout.write(
            JSON.stringify({
              id: msg.id,
              result: {
                sessionId: this.opts.sessionId ?? 'agy-ext-fallback-1',
                ...(this.opts.availableModes
                  ? { modes: { currentModeId: 'default', availableModes: this.opts.availableModes } }
                  : {})
              }
            }) + '\n'
          )
        } else if (msg.method === 'session/load') {
          this.stdout.write(
            JSON.stringify({
              id: msg.id,
              result: {
                sessionId: params.sessionId,
                ...(this.opts.availableModes
                  ? { modes: { currentModeId: 'default', availableModes: this.opts.availableModes } }
                  : {})
              }
            }) + '\n'
          )
        } else if (msg.method === 'session/set_mode') {
          const modeId = String(params.modeId ?? '')
          const rejectMsg = this.opts.rejectModes?.[modeId]
          if (rejectMsg) {
            this.stdout.write(
              JSON.stringify({ id: msg.id, error: { code: -32602, message: rejectMsg } }) + '\n'
            )
          } else {
            this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
          }
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

const AUTO_UNAVAILABLE_MSG =
  'Auto mode is not available: it needs the OS terminal sandbox and may not be rolled out to you yet'

describe('AgyAcpAdapter turbo & auto mode compatibility', () => {
  it('maps turbo to default ACP mode while spawning with --dangerously-skip-permissions', () => {
    expect(buildAgyAcpArgs('turbo')).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    expect(mapModeToAgyAcp('turbo')).toBe('default')
    expect(mapModeToAgyAcp('auto')).toBe('auto')
    expect(mapModeToAgyAcp('approve-edits')).toBe('default')
    expect(mapModeToAgyAcp('read-only')).toBe('plan')
    expect(isAgyAutoModeUnavailableError(AUTO_UNAVAILABLE_MSG)).toBe(true)
  })

  it('starts and switches into turbo without requesting ACP auto mode even when agy rejects auto', async () => {
    const spawns: Array<{ args: string[]; peer: FakeAgyPeer }> = []
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: (_cmd, args) => {
          const peer = new FakeAgyPeer({
            sessionId: 'agy-turbo-ok',
            rejectModes: { auto: AUTO_UNAVAILABLE_MSG }
          })
          spawns.push({ args: [...args], peer })
          return peer
        },
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks = { onEvent: (_sid: string, ev: UnifiedEvent) => events.push(ev) }

    await adapter.ensureSession(
      { sessionId: 's-turbo', cwd: process.cwd(), mode: 'read-only', model: null },
      callbacks
    )
    expect(spawns[0].args).toEqual(['acp', '--sandbox', '--process-per-session'])
    expect(
      spawns[0].peer.requests.find((r) => r.method === 'session/set_mode')?.params.modeId
    ).toBe('plan')

    await adapter.setMode('s-turbo', 'turbo')
    expect(spawns).toHaveLength(2)
    expect(spawns[1].args).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    const setModeCalls = spawns[1].peer.requests.filter((r) => r.method === 'session/set_mode')
    expect(setModeCalls.map((r) => r.params.modeId)).toEqual(['default'])
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0)

    await adapter.disposeAll()
  })

  it('falls back to accept-edits with a warning when sandboxed auto mode is unavailable in agy', async () => {
    const peer = new FakeAgyPeer({
      sessionId: 'agy-auto-fallback',
      availableModes: [
        { id: 'default' },
        { id: 'accept-edits' },
        { id: 'auto' },
        { id: 'plan' }
      ],
      rejectModes: { auto: AUTO_UNAVAILABLE_MSG }
    })
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    const events: UnifiedEvent[] = []
    await adapter.ensureSession(
      { sessionId: 's-auto', cwd: process.cwd(), mode: 'auto', model: null },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    const setModeCalls = peer.requests
      .filter((r) => r.method === 'session/set_mode')
      .map((r) => r.params.modeId)
    expect(setModeCalls).toEqual(['auto', 'accept-edits'])
    expect(
      events.some((e) => e.type === 'warning' && e.message.includes('accept-edits'))
    ).toBe(true)

    await adapter.disposeAll()
  })

  it('skips requesting auto directly when availableModes omits auto and falls back to default', async () => {
    const peer = new FakeAgyPeer({
      sessionId: 'agy-no-auto-advertised',
      availableModes: [{ id: 'default' }, { id: 'plan' }]
    })
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    const events: UnifiedEvent[] = []
    await adapter.ensureSession(
      { sessionId: 's-auto-no-adv', cwd: process.cwd(), mode: 'auto', model: null },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    const setModeCalls = peer.requests
      .filter((r) => r.method === 'session/set_mode')
      .map((r) => r.params.modeId)
    expect(setModeCalls).toEqual(['default'])
    expect(events.some((e) => e.type === 'warning' && e.message.includes('default'))).toBe(true)

    await adapter.disposeAll()
  })

  it('still throws when read-only plan mode fails (never weakens read-only lock)', async () => {
    const peer = new FakeAgyPeer({
      sessionId: 'agy-plan-fail',
      rejectModes: { plan: 'Plan mode rejected by server' }
    })
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })

    await expect(
      adapter.ensureSession(
        { sessionId: 's-readonly', cwd: process.cwd(), mode: 'read-only', model: null },
        { onEvent: () => {} }
      )
    ).rejects.toThrow(/agy 切换权限模式至 read-only 失败/)

    await adapter.disposeAll()
  })
})

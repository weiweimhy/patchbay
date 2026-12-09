import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import type * as pty from '@lydell/node-pty'
import { TerminalManager } from '@core/terminal/TerminalManager'

function createFakePty(pid: number) {
  let dataCb: ((data: string) => void) | null = null
  let exitCb: ((evt: { exitCode: number; signal?: number }) => void) | null = null
  const disposeData = vi.fn(() => {
    dataCb = null
  })
  const disposeExit = vi.fn(() => {
    exitCb = null
  })
  const write = vi.fn()
  const resize = vi.fn()
  const kill = vi.fn()

  const proc = {
    pid,
    cols: 100,
    rows: 26,
    process: 'fake',
    handleFlowControl: false,
    onData: vi.fn((cb: (data: string) => void) => {
      dataCb = cb
      return { dispose: disposeData }
    }),
    onExit: vi.fn((cb: (evt: { exitCode: number; signal?: number }) => void) => {
      exitCb = cb
      return { dispose: disposeExit }
    }),
    write,
    resize,
    kill
  } as unknown as pty.IPty

  return {
    proc,
    write,
    resize,
    kill,
    disposeData,
    disposeExit,
    emitData: (data: string) => dataCb?.(data),
    emitExit: (exitCode: number) => exitCb?.({ exitCode })
  }
}

describe('P1.3 Persistent Project-Scoped TerminalManager', () => {
  it('spawns a real PTY shell, receives output, resizes, and cleans up on disposeAll', async () => {
    const manager = new TerminalManager()
    let output = ''
    const unsub = manager.subscribe((evt) => {
      if (evt.type === 'data' && evt.data) {
        output += evt.data
      }
    })

    try {
      const tab = manager.create('proj-1', os.tmpdir(), '测试终端')
      expect(tab.alive).toBe(true)
      expect(manager.listByProject('proj-1')).toHaveLength(1)

      manager.resize(tab.terminalId, 120, 30)
      manager.write(tab.terminalId, 'echo PATCHBAY_PTY_OK\r\n')

      const deadline = Date.now() + 8000
      while (Date.now() < deadline && !output.includes('PATCHBAY_PTY_OK')) {
        await new Promise((r) => setTimeout(r, 150))
      }

      expect(output).toContain('PATCHBAY_PTY_OK')
    } finally {
      unsub()
      manager.disposeAll()
      expect(manager.listByProject('proj-1')).toHaveLength(0)
    }
  }, 15_000)

  it('isolates subscriber errors on exit/data, tolerates write failures, disposes listeners, guards disposed state, and enforces concurrency limits (RV-042)', () => {
    let nextPid = 500
    const fakes: Array<ReturnType<typeof createFakePty>> = []
    const manager = new TerminalManager({
      maxPerProject: 2,
      maxTotal: 3,
      spawnPty: () => {
        const fake = createFakePty(++nextPid)
        fakes.push(fake)
        return fake.proc
      },
      killProcessTree: async () => {},
      killProcessTreeSync: () => {}
    })

    const receivedTypes: string[] = []
    manager.subscribe(() => {
      throw new Error('broken subscriber')
    })
    manager.subscribe((evt) => {
      receivedTypes.push(`${evt.type}:${evt.terminalId}`)
    })

    const t1 = manager.create('proj-a', os.tmpdir(), 'T1')
    const fake1 = fakes[0]

    // Subscriber error during data must not break subsequent subscribers
    expect(() => fake1.emitData('hello')).not.toThrow()
    expect(receivedTypes).toContain(`data:${t1.terminalId}`)

    // Synchronous write() error from ConPTY race must be swallowed gracefully
    fake1.write.mockImplementationOnce(() => {
      throw new Error('EPIPE broken pipe')
    })
    expect(() => manager.write(t1.terminalId, 'ls\r\n')).not.toThrow()

    // Subscriber error during onExit must NOT leak instance and must dispose listeners
    expect(() => fake1.emitExit(0)).not.toThrow()
    expect(manager.listByProject('proj-a')).toHaveLength(0)
    expect(receivedTypes).toContain(`exit:${t1.terminalId}`)
    expect(fake1.disposeData).toHaveBeenCalledTimes(1)
    expect(fake1.disposeExit).toHaveBeenCalledTimes(1)

    // Concurrency limits: per-project (2) and global (3)
    const t2 = manager.create('proj-a', os.tmpdir(), 'T2')
    manager.create('proj-a', os.tmpdir(), 'T3')
    expect(() => manager.create('proj-a', os.tmpdir(), 'T4')).toThrow(/上限/)

    manager.create('proj-b', os.tmpdir(), 'TB1')
    expect(() => manager.create('proj-b', os.tmpdir(), 'TB2')).toThrow(/上限/)

    // Closing a terminal disposes its data listener immediately (suppressing late chunks),
    // and disposes exit listener once onExit fires
    const fake2 = fakes[1]
    const prevCount = receivedTypes.length
    manager.close(t2.terminalId)
    expect(fake2.disposeData).toHaveBeenCalledTimes(1)
    expect(fake2.disposeExit).toHaveBeenCalledTimes(0)
    fake2.emitData('late-chunk')
    expect(receivedTypes).toHaveLength(prevCount)
    fake2.emitExit(0)
    expect(fake2.disposeExit).toHaveBeenCalledTimes(1)
    expect(receivedTypes).toContain(`exit:${t2.terminalId}`)

    // Disposed manager refuses creating new terminals
    manager.disposeAll()
    expect(() => manager.create('proj-c', os.tmpdir(), 'AfterDispose')).toThrow(/已关闭/)
  })

  it('clamps NaN/invalid resize dimensions, ignores unknown terminal IDs, and awaits disposeAllAsync cleanly (RV-090)', async () => {
    const fakes: Array<ReturnType<typeof createFakePty>> = []
    const killedPids: number[] = []
    const manager = new TerminalManager({
      spawnPty: () => {
        const fake = createFakePty(9100 + fakes.length)
        fakes.push(fake)
        return fake.proc
      },
      killProcessTree: async (pid) => {
        if (pid) killedPids.push(pid)
      },
      killProcessTreeSync: () => {}
    })

    const tab = manager.create('proj-guard', os.tmpdir(), 'Guard')
    const fake = fakes[0]

    // Invalid NaN/negative/Infinity dimensions must be clamped safely instead of throwing
    expect(() => manager.resize(tab.terminalId, Number.NaN, -5)).not.toThrow()
    expect(() => manager.resize(tab.terminalId, Number.POSITIVE_INFINITY, 0)).not.toThrow()
    expect(fake.resize).toHaveBeenCalled()
    for (const [cols, rows] of fake.resize.mock.calls) {
      expect(Number.isFinite(cols)).toBe(true)
      expect(Number.isFinite(rows)).toBe(true)
      expect(cols).toBeGreaterThanOrEqual(10)
      expect(cols).toBeLessThanOrEqual(500)
      expect(rows).toBeGreaterThanOrEqual(4)
      expect(rows).toBeLessThanOrEqual(200)
    }

    // Unknown terminal IDs degrade safely without throwing
    expect(() => manager.write('unknown-id', 'ls\r\n')).not.toThrow()
    expect(() => manager.resize('unknown-id', 80, 24)).not.toThrow()
    expect(() => manager.close('unknown-id')).not.toThrow()
    expect(manager.listAll()).toHaveLength(1)

    // disposeAllAsync awaits killProcessTree, clears all instances, and blocks future creates
    await manager.disposeAllAsync()
    expect(killedPids).toEqual([9100])
    expect(manager.listAll()).toHaveLength(0)
    expect(fake.disposeData).toHaveBeenCalledTimes(1)
    expect(() => manager.create('proj-guard', os.tmpdir(), 'AfterAsyncDispose')).toThrow(/已关闭/)
  })
})

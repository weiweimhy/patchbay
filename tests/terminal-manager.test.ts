import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { TerminalManager } from '@core/terminal/TerminalManager'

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
})

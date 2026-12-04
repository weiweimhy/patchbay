import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProbeService } from '@core/services/ProbeService'

function collectTsFiles(dir: string): string[] {
  const result: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'generated') continue
      result.push(...collectTsFiles(full))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      result.push(full)
    }
  }
  return result
}

describe('P0 Core Architecture & ProbeService', () => {
  it('enforces Invariant #10: src/core/ has ZERO electron imports', () => {
    const coreDir = path.resolve(__dirname, '../src/core')
    const files = collectTsFiles(coreDir)
    expect(files.length).toBeGreaterThan(5)

    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8')
      expect(text, `Found forbidden electron import in ${file}`).not.toMatch(
        /from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/
      )
    }
  })

  it('gracefully degrades when svn.exe is missing without throwing', async () => {
    const probe = new ProbeService(async (cmd) => {
      if (cmd === 'agy') return { stdout: '1.5.23\n', stderr: '', exitCode: 0 }
      if (cmd === 'codex') {
        return {
          stdout: JSON.stringify({ appServerVersion: '0.174.0' }),
          stderr: '',
          exitCode: 0
        }
      }
      if (cmd === 'git') return { stdout: 'git version 2.54.0.windows.1\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: 'not found', exitCode: 1 }
    })

    const res = await probe.probeAll({ svnPath: null })
    expect(res.agy.available).toBe(true)
    expect(res.codex.available).toBe(true)
    expect(res.codex.version).toBe('0.174.0')
    expect(res.git.available).toBe(true)
    expect(res.svn.available).toBe(false)
    expect(res.svn.message).toContain('降级')
  })

  it('reports missing configured svn.exe path gracefully', async () => {
    const probe = new ProbeService(async () => ({ stdout: '', stderr: '', exitCode: 1 }))
    const res = await probe.probeSvn('C:\\non-existent-dir\\svn.exe')
    expect(res.available).toBe(false)
    expect(res.message).toContain('不存在')
  })
})

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProbeService } from '@core/services/ProbeService'

function collectSourceFiles(dir: string): string[] {
  const result: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'generated') continue
      result.push(...collectSourceFiles(full))
    } else if (/\.(?:ts|tsx|js|mjs|cjs)$/i.test(entry.name)) {
      result.push(full)
    }
  }
  return result
}

const FORBIDDEN_ELECTRON_RE =
  /from\s+['"]electron(?:\/[^'"]*)?['"]|require\(\s*['"]electron(?:\/[^'"]*)?['"]\s*\)|import\(\s*['"]electron(?:\/[^'"]*)?['"]\s*\)/

describe('P0 Core Architecture & ProbeService', () => {
  it('enforces Invariant #10: src/core/ has ZERO electron imports (static, require, or dynamic)', () => {
    const coreDir = path.resolve(__dirname, '../src/core')
    const files = collectSourceFiles(coreDir)
    expect(files.length).toBeGreaterThan(20)

    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8')
      expect(text, `Found forbidden electron import in ${file}`).not.toMatch(FORBIDDEN_ELECTRON_RE)
    }
  })

  it('enforces Invariant #10: src/renderer/ has zero electron imports and only ElectronIpcTransport accesses patchbayApi', () => {
    const rendererDir = path.resolve(__dirname, '../src/renderer')
    const allowedApiFile = path.resolve(rendererDir, 'transport/ElectronIpcTransport.ts')
    const files = collectSourceFiles(rendererDir)
    expect(files.length).toBeGreaterThan(10)

    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8')
      expect(text, `Found forbidden electron import in renderer file ${file}`).not.toMatch(
        FORBIDDEN_ELECTRON_RE
      )
      if (path.resolve(file) !== allowedApiFile) {
        expect(
          text,
          `Renderer file ${file} must communicate via IPatchbayTransport, not window.patchbayApi`
        ).not.toMatch(/\bpatchbayApi\b/)
      }
    }
  })

  it('keeps IPatchbayTransport methods wired across registerIpc.ts and ElectronIpcTransport.ts', () => {
    const transportIfaceSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/shared/transport.ts'),
      'utf8'
    )
    const ipcSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    const implSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/transport/ElectronIpcTransport.ts'),
      'utf8'
    )

    const ifaceBlock = transportIfaceSrc.match(
      /export interface IPatchbayTransport\s*\{([\s\S]*?)\n\}/
    )
    expect(ifaceBlock).toBeTruthy()

    const methodNames = [
      ...ifaceBlock![1].matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*\(/gm)
    ].map((m) => m[1])
    expect(methodNames.length).toBeGreaterThan(50)

    const eventOnlyMethods = new Set(['subscribeSessionEvents', 'subscribeTerminalEvents'])
    const customIpcHandlers = new Set([
      'pickDirectory',
      'pickExecutable',
      'pickPluginHtmlFile',
      'exportSessionMarkdown',
      'exportUsageReport',
      'openExternalUrl'
    ])

    for (const method of methodNames) {
      expect(implSrc, `ElectronIpcTransport missing method: ${method}`).toMatch(
        new RegExp(`\\b${method}\\s*=`)
      )
      if (eventOnlyMethods.has(method)) continue
      if (customIpcHandlers.has(method)) {
        expect(ipcSrc, `registerIpc missing custom handler: ${method}`).toContain(
          `method === '${method}'`
        )
      } else {
        expect(ipcSrc, `registerIpc ALLOWED_CORE_METHODS missing: ${method}`).toContain(
          `'${method}'`
        )
      }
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

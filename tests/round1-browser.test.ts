import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { PatchbayCore } from '@core/services/PatchbayCore'

const fixtures = path.resolve('tests/fixtures/round1')
const aliases = { '@shared': path.resolve('src/shared'), '@core': path.resolve('src/core') }

it('R1-09/17/18/21/22/24/25/26: exercises file-origin Electron IPC and mobile interactions in Chromium', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-browser-round1-'))
  const publicDir = path.join(root, 'web')
  const core = new PatchbayCore({ dataRoot: path.join(root, 'data'), gatewayStaticDir: publicDir })
  try {
    // Use source, not possibly stale out/ bundles. All runtime/test artifacts live in this private fixture.
    const common = { configFile: false as const, logLevel: 'silent' as const, resolve: { alias: aliases } }
    await build({ ...common, esbuild: { jsxDev: false }, define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      build: { outDir: publicDir, lib: { entry: path.join(fixtures, 'browser.jsx'), name: 'Round1', formats: ['iife'], fileName: () => 'browser.js' } } })
    for (const [entry, fileName] of [['src/main/ipc/registerIpc.ts', 'bridge.cjs'], ['src/preload/index.ts', 'preload.cjs']]) {
      await build({ ...common, build: { ssr: path.resolve(entry), outDir: root, emptyOutDir: false, rollupOptions: {
        external: ['electron', 'ws'], output: { format: 'cjs', entryFileNames: fileName, paths: { ws: createRequire(import.meta.url).resolve('ws') } } } } })
    }
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="./browser.js"></script>')
    fs.copyFileSync(path.join(fixtures, 'main.cjs'), path.join(root, 'main.cjs'))
    core.createProject({ rootPath: root, name: 'bridge-test' })
    await core.gateway.start({ port: 0 })
    const pairing = core.createPairingCode()
    const device = core.pairing.exchangePairingCode({ code: pairing.code, deviceName: 'Round1 PWA', deviceKind: 'mobile-pwa' })
    if (!device.ok) throw new Error('Mobile fixture pairing failed')
    const ticket = core.createPairingCode({ allowedKind: 'remote-desktop' })
    const electron = createRequire(import.meta.url)('electron') as string
    const config = JSON.stringify({ ticket: { baseUrl: ticket.baseUrl, code: ticket.code },
        mobile: { baseUrl: pairing.baseUrl, deviceId: device.deviceId, deviceName: 'Round1 PWA', token: device.token, pairedAt: Date.now() } })
    const output = await new Promise<string>((resolve, reject) => {
      execFile(electron, [path.join(root, 'main.cjs')], {
        windowsHide: true, timeout: 30000, env: { ...process.env, PATCHBAY_BROWSER_FIXTURE: config }
      }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message))
        else resolve(stdout)
      })

    })
    expect(output).toContain('ROUND1_BROWSER_OK')
  } finally {
    await core.dispose()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 60000)

import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import {
  AppUpdateInstallerService,
  detectAppInstallEnvironment,
  lookupExpectedSha256,
  parseSha256Sums,
  type UpdateDownloadFetchFn
} from '@core/services/AppUpdateInstallerService'
import { sanitizeGitHubReleaseUrl } from '@core/services/AppUpdateService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { AppUpdateCheckResult, AppUpdateDownloadState } from '@shared/types'
import {
  buildWindowsUpdateScriptContent,
  createAppUpdateInstallCoordinator,
  launchWindowsUpdateHelper,
  resolveWindowsCmdPath,
  resolveWindowsPowerShellPath
} from '../src/main/lifecycle/AppUpdateLauncher'
import {
  createElectronUpdateDownloadFetch,
  type ElectronClientRequestLike,
  type ElectronIncomingMessageLike
} from '../src/main/lifecycle/ElectronUpdateFetch'
import {
  countActiveSessionsForUpdate,
  isDownloadMatchingRelease
} from '../src/renderer/utils/appUpdateUiHelpers'
import {
  createWorkspaceStore,
  type WorkspaceStoreDeps
} from '../src/renderer/utils/workspaceStoreFactory'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function makeStreamResponse(
  status: number,
  chunks: Uint8Array[],
  headers: Record<string, string> = {}
) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const totalBuf = Buffer.concat(chunks.map((c) => Buffer.from(c)))
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    }
  })
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => lower.get(name.toLowerCase()) ?? null
    },
    body: stream,
    text: async () => totalBuf.toString('utf8'),
    arrayBuffer: async () =>
      totalBuf.buffer.slice(totalBuf.byteOffset, totalBuf.byteOffset + totalBuf.byteLength)
  }
}

function makeRelease(version = '0.2.5'): AppUpdateCheckResult {
  return {
    status: 'update-available',
    currentVersion: '0.2.4',
    latestVersion: version,
    releaseTag: `v${version}`,
    releaseName: `Patchbay v${version}`,
    releaseUrl: `https://github.com/weiweimhy/patchbay/releases/tag/v${version}`,
    publishedAt: '2026-12-24T08:00:00Z',
    prerelease: false,
    releaseNotes: '## What changed\n- In-app update installer',
    assets: [
      {
        name: `Patchbay-${version}-win-x64-setup.exe`,
        sizeBytes: 128,
        downloadUrl: `https://github.com/weiweimhy/patchbay/releases/download/v${version}/Patchbay-${version}-win-x64-setup.exe`,
        kind: 'nsis'
      },
      {
        name: `Patchbay-${version}-win-x64-portable.exe`,
        sizeBytes: 128,
        downloadUrl: `https://github.com/weiweimhy/patchbay/releases/download/v${version}/Patchbay-${version}-win-x64-portable.exe`,
        kind: 'portable'
      },
      {
        name: 'SHA256SUMS.txt',
        sizeBytes: 160,
        downloadUrl: `https://github.com/weiweimhy/patchbay/releases/download/v${version}/SHA256SUMS.txt`,
        kind: 'checksums'
      }
    ],
    checkedAt: 1_700_000_000_000,
    fromCache: false,
    skippedVersion: null,
    errorMessage: null
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('AppUpdateInstallerService environment detection & SHA-256 parsing', () => {
  it('detects dev, unsupported platform, NSIS, and Portable runtime environments accurately', () => {
    const unsupported = detectAppInstallEnvironment({
      platform: 'darwin',
      isPackaged: true,
      execPath: '/Applications/Patchbay.app/Contents/MacOS/Patchbay',
      portableExecutableFile: null
    })
    expect(unsupported.installKind).toBe('unsupported')
    expect(unsupported.canAutoInstall).toBe(false)

    const dev = detectAppInstallEnvironment({
      platform: 'win32',
      isPackaged: false,
      execPath: 'C:\\repo\\node_modules\\electron\\dist\\electron.exe',
      portableExecutableFile: null
    })
    expect(dev.installKind).toBe('dev')
    expect(dev.canAutoInstall).toBe(false)

    const nsis = detectAppInstallEnvironment({
      platform: 'win32',
      isPackaged: true,
      execPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Patchbay\\Patchbay.exe',
      portableExecutableFile: null
    })
    expect(nsis.installKind).toBe('nsis')
    expect(nsis.canAutoInstall).toBe(true)
    expect(nsis.installDir).toBe(path.resolve('C:\\Users\\demo\\AppData\\Local\\Programs\\Patchbay'))

    const portable = detectAppInstallEnvironment({
      platform: 'win32',
      isPackaged: true,
      execPath: 'C:\\Temp\\extracted\\Patchbay.exe',
      portableExecutableFile: 'D:\\Tools\\Patchbay-0.2.4-win-x64-portable.exe'
    })
    expect(portable.installKind).toBe('portable')
    expect(portable.canAutoInstall).toBe(true)
    expect(portable.targetExePath).toBe(path.resolve('D:\\Tools\\Patchbay-0.2.4-win-x64-portable.exe'))
  })

  it('parses standard and prefixed SHA256SUMS.txt manifests', () => {
    const h1 = 'a'.repeat(64)
    const h2 = 'B'.repeat(64)
    const map = parseSha256Sums(
      `# comment\n${h1}  Patchbay-0.2.5-win-x64-setup.exe\n${h2} *./Patchbay-0.2.5-win-x64-portable.exe\n`
    )
    expect(lookupExpectedSha256(map, 'Patchbay-0.2.5-win-x64-setup.exe')).toBe(h1)
    expect(lookupExpectedSha256(map, 'patchbay-0.2.5-win-x64-portable.exe')).toBe('b'.repeat(64))
    expect(lookupExpectedSha256(map, 'missing.exe')).toBeNull()
  })
})

describe('AppUpdateInstallerService download, redirect allowlist, SHA-256 verify & cleanup', () => {
  it('downloads NSIS setup via allowlisted redirect, verifies SHA-256, and reuses cached file on repeat', async () => {
    const updatesDir = makeTempDir('patchbay-updates-')
    const binaryPayload = Buffer.from('MZ-mock-nsis-installer-binary-payload-v0.2.5')
    const binaryHash = sha256Hex(binaryPayload)
    const checksumsText = `${binaryHash}  Patchbay-0.2.5-win-x64-setup.exe\n`
    const release = makeRelease('0.2.5')

    let binaryDownloads = 0
    const fetchFn: UpdateDownloadFetchFn = async (url) => {
      if (url.endsWith('/SHA256SUMS.txt')) {
        return makeStreamResponse(200, [Buffer.from(checksumsText, 'utf8')])
      }
      if (url.startsWith('https://github.com/')) {
        return makeStreamResponse(302, [], {
          location: 'https://objects.githubusercontent.com/release-bucket/Patchbay-0.2.5-win-x64-setup.exe'
        })
      }
      if (url.startsWith('https://objects.githubusercontent.com/')) {
        binaryDownloads += 1
        return makeStreamResponse(
          200,
          [binaryPayload.subarray(0, 12), binaryPayload.subarray(12)],
          { 'content-length': String(binaryPayload.byteLength) }
        )
      }
      return makeStreamResponse(404, [])
    }

    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn
    })

    const observedPhases: string[] = []
    service.subscribe((s) => observedPhases.push(s.phase))

    const first = await service.startDownload()
    expect(first.phase).toBe('ready')
    expect(first.verified).toBe(true)
    expect(first.sha256Expected).toBe(binaryHash)
    expect(first.sha256Actual).toBe(binaryHash)
    expect(first.assetKind).toBe('nsis')
    expect(first.downloadedFilePath).toBe(
      path.join(updatesDir, '0.2.5', 'Patchbay-0.2.5-win-x64-setup.exe')
    )
    expect(fs.existsSync(first.downloadedFilePath!)).toBe(true)
    expect(binaryDownloads).toBe(1)
    expect(observedPhases).toContain('downloading')
    expect(observedPhases).toContain('verifying')
    expect(observedPhases[observedPhases.length - 1]).toBe('ready')

    const payload = service.getVerifiedInstallPayload()
    expect(payload.installKind).toBe('nsis')
    expect(payload.installerPath).toBe(first.downloadedFilePath)

    // Repeat call should verify and reuse cached verified file without downloading binary again
    const second = await service.startDownload()
    expect(second.phase).toBe('ready')
    expect(second.verified).toBe(true)
    expect(binaryDownloads).toBe(1)
  })

  it('selects portable asset when running as Windows portable executable', async () => {
    const updatesDir = makeTempDir('patchbay-updates-portable-')
    const portableBinary = Buffer.from('MZ-mock-portable-exe-v0.2.5')
    const portableHash = sha256Hex(portableBinary)
    const release = makeRelease('0.2.5')

    const fetchFn: UpdateDownloadFetchFn = async (url) => {
      if (url.endsWith('/SHA256SUMS.txt')) {
        return makeStreamResponse(200, [
          Buffer.from(`${portableHash}  Patchbay-0.2.5-win-x64-portable.exe\n`, 'utf8')
        ])
      }
      if (url.endsWith('portable.exe')) {
        return makeStreamResponse(200, [portableBinary], {
          'content-length': String(portableBinary.byteLength)
        })
      }
      return makeStreamResponse(404, [])
    }

    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Temp\\Patchbay.exe',
        portableExecutableFile: 'D:\\Portable\\Patchbay-0.2.4-win-x64-portable.exe'
      }),
      fetchFn
    })

    const res = await service.startDownload()
    expect(res.phase).toBe('ready')
    expect(res.assetKind).toBe('portable')
    expect(res.assetName).toBe('Patchbay-0.2.5-win-x64-portable.exe')
    const installPayload = service.getVerifiedInstallPayload()
    expect(installPayload.installKind).toBe('portable')
    expect(installPayload.targetExePath).toBe(
      path.resolve('D:\\Portable\\Patchbay-0.2.4-win-x64-portable.exe')
    )
  })

  it('blocks redirects to untrusted hosts and rejects corrupted SHA-256 downloads', async () => {
    const updatesDir = makeTempDir('patchbay-updates-sec-')
    const release = makeRelease('0.2.5')

    // Case 1: Untrusted redirect
    const redirectService = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: async (url) => {
        if (url.endsWith('/SHA256SUMS.txt')) {
          return makeStreamResponse(200, [
            Buffer.from(`${'c'.repeat(64)}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
          ])
        }
        return makeStreamResponse(302, [], {
          location: 'https://evil.example.com/Patchbay-0.2.5-win-x64-setup.exe'
        })
      }
    })

    const blocked = await redirectService.startDownload()
    expect(blocked.phase).toBe('error')
    expect(blocked.verified).toBe(false)
    expect(blocked.errorMessage).toContain('白名单')

    // Case 2: SHA-256 mismatch deletes partial file and refuses install payload
    const badHashService = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: async (url) => {
        if (url.endsWith('/SHA256SUMS.txt')) {
          return makeStreamResponse(200, [
            Buffer.from(`${'d'.repeat(64)}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
          ])
        }
        return makeStreamResponse(200, [Buffer.from('corrupted-bytes')])
      }
    })

    const tampered = await badHashService.startDownload()
    expect(tampered.phase).toBe('error')
    expect(tampered.verified).toBe(false)
    expect(tampered.errorMessage).toContain('SHA-256')
    expect(() => badHashService.getVerifiedInstallPayload()).toThrow()
    expect(
      fs.existsSync(path.join(updatesDir, '0.2.5', 'Patchbay-0.2.5-win-x64-setup.exe.part'))
    ).toBe(false)
  })

  it('cancels an active download cleanly and cleans stale cached updates <= currentVersion', async () => {
    const updatesDir = makeTempDir('patchbay-updates-cleanup-')
    const release = makeRelease('0.2.5')
    let nowMs = 1_700_000_000_000

    // Seed old version dirs and stale script + config
    fs.mkdirSync(path.join(updatesDir, '0.2.3'), { recursive: true })
    fs.mkdirSync(path.join(updatesDir, '0.2.4'), { recursive: true })
    fs.mkdirSync(path.join(updatesDir, '0.2.5'), { recursive: true })
    const oldScript = path.join(updatesDir, 'apply-update-1.ps1')
    const oldConfig = path.join(updatesDir, 'apply-update-1.json')
    fs.writeFileSync(oldScript, '# old', 'utf8')
    fs.writeFileSync(oldConfig, '{}', 'utf8')
    const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000)
    fs.utimesSync(oldScript, twoHoursAgo, twoHoursAgo)
    fs.utimesSync(oldConfig, twoHoursAgo, twoHoursAgo)

    let abortSignalSeen: AbortSignal | undefined
    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      now: () => nowMs,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: async (_url, init) => {
        abortSignalSeen = init?.signal ?? undefined
        return await new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
      }
    })

    const pending = service.startDownload()
    const canceled = service.cancelDownload()
    expect(canceled.phase).toBe('idle')
    expect(abortSignalSeen?.aborted).toBe(true)
    const settled = await pending
    expect(settled.phase).toBe('idle')

    const cleaned = service.cleanupStaleUpdates()
    expect(cleaned.removedCount).toBe(4)
    expect(fs.existsSync(path.join(updatesDir, '0.2.3'))).toBe(false)
    expect(fs.existsSync(path.join(updatesDir, '0.2.4'))).toBe(false)
    expect(fs.existsSync(oldScript)).toBe(false)
    expect(fs.existsSync(oldConfig)).toBe(false)
    expect(fs.existsSync(path.join(updatesDir, '0.2.5'))).toBe(true)
  })
})

describe('AppUpdateLauncher Windows helper script & RemotePolicyGuard hostOnly enforcement', () => {
  it('generates safe PowerShell script and launches detached cmd.exe wrapper with JSON config & env vars', async () => {
    const updatesDir = makeTempDir('patchbay-launcher-')
    const installerPath = path.join(updatesDir, '0.2.5', 'Patchbay-0.2.5-win-x64-setup.exe')
    const logPath = path.join(updatesDir, 'logs', 'updater.log')
    fs.mkdirSync(path.dirname(installerPath), { recursive: true })
    fs.writeFileSync(installerPath, 'mock', 'utf8')

    const script = buildWindowsUpdateScriptContent()
    expect(script).toContain('/S --updated /D=$cleanInstallDir')
    expect(script).toContain('[System.IO.Directory]::CreateDirectory($RollbackDir)')
    expect(script).toContain('$stillRunning = Get-Process -Id $OldPid')
    expect(script).toContain('Move-Item -LiteralPath $stagingPath -Destination $TargetExePath -Force')
    expect(script).toContain('Remove-Item -LiteralPath $PSCommandPath -Force')
    expect(script).toContain('Remove-Item -LiteralPath $ConfigPath -Force')

    if (process.platform === 'win32') {
      const syntaxScriptPath = path.join(updatesDir, 'syntax-check.ps1')
      fs.writeFileSync(syntaxScriptPath, script, 'utf8')
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$errs = $null; [System.Management.Automation.Language.Parser]::ParseFile($env:PATCHBAY_SYNTAX_TEST_PS1, [ref]$null, [ref]$errs) | Out-Null; if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }; Write-Output OK'
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, PATCHBAY_SYNTAX_TEST_PS1: syntaxScriptPath }
        }
      )
      expect(out.trim()).toBe('OK')
      expect(resolveWindowsCmdPath().toLowerCase()).toContain('cmd.exe')
      expect(resolveWindowsPowerShellPath().toLowerCase()).toContain('powershell.exe')
    }

    const unref = vi.fn()
    const spawnFn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { pid: 4242, unref })
      queueMicrotask(() => child.emit('spawn'))
      return child
    })

    const launched = await launchWindowsUpdateHelper(
      {
        installKind: 'nsis',
        installerPath,
        targetVersion: '0.2.5',
        installDir: 'C:\\Program Files\\Patchbay',
        targetExePath: 'C:\\Program Files\\Patchbay\\Patchbay.exe',
        updatesDir,
        logPath
      },
      {
        pid: 1234,
        now: () => 99999,
        cmdPath: 'C:\\Windows\\System32\\cmd.exe',
        powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        spawnFn
      }
    )

    expect(launched.helperPid).toBe(4242)
    expect(fs.existsSync(launched.scriptPath)).toBe(true)
    expect(fs.existsSync(launched.configPath)).toBe(true)
    const writtenConfig = JSON.parse(fs.readFileSync(launched.configPath, 'utf8'))
    expect(writtenConfig).toEqual({
      mode: 'nsis',
      oldPid: 1234,
      installerPath,
      targetExePath: 'C:\\Program Files\\Patchbay\\Patchbay.exe',
      installDir: 'C:\\Program Files\\Patchbay',
      rollbackDir: path.join(updatesDir, 'rollback'),
      versionDir: path.dirname(installerPath),
      targetVersion: '0.2.5',
      logPath
    })
    expect(unref).toHaveBeenCalledTimes(1)
    expect(spawnFn).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      [
        '/d',
        '/s',
        '/c',
        '""%PATCHBAY_UPDATE_PS_EXE%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%PATCHBAY_UPDATE_PS_SCRIPT%" -ConfigPath "%PATCHBAY_UPDATE_CONFIG_PATH%""'
      ],
      expect.objectContaining({
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: expect.objectContaining({
          PATCHBAY_UPDATE_PS_EXE: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
          PATCHBAY_UPDATE_PS_SCRIPT: launched.scriptPath,
          PATCHBAY_UPDATE_CONFIG_PATH: launched.configPath
        })
      })
    )
  })

  it('catches async spawn error events, cleans up helper script and config, and never reports success', async () => {
    const updatesDir = makeTempDir('patchbay-launcher-err-')
    const installerPath = path.join(updatesDir, '0.2.5', 'Patchbay-0.2.5-win-x64-setup.exe')
    fs.mkdirSync(path.dirname(installerPath), { recursive: true })
    fs.writeFileSync(installerPath, 'mock', 'utf8')

    const unref = vi.fn()
    const spawnFn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { pid: undefined, unref })
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
      return child
    })

    await expect(
      launchWindowsUpdateHelper(
        {
          installKind: 'nsis',
          installerPath,
          targetVersion: '0.2.5',
          installDir: 'C:\\Apps\\Patchbay',
          targetExePath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
          updatesDir
        },
        { pid: 1234, now: () => 88888, spawnFn }
      )
    ).rejects.toThrow('ENOENT')

    expect(unref).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(updatesDir, 'apply-update-88888-1234.ps1'))).toBe(false)
    expect(fs.existsSync(path.join(updatesDir, 'apply-update-88888-1234.json'))).toBe(false)
  })

  if (process.platform === 'win32') {
    const waitForCondition = async (
      check: () => boolean,
      timeoutMs = 15_000,
      intervalMs = 150
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (check()) return true
        await new Promise((r) => setTimeout(r, intervalMs))
      }
      return check()
    }

    it(
      'actually runs the detached Windows helper end-to-end in portable mode with Unicode & special-character paths',
      async () => {
        const root = makeTempDir('patchbay-win-e2e-portable-')
        const specialDir = path.join(root, "中文 & 100% (dir) $1 'q'")
        const updatesDir = path.join(specialDir, 'updates')
        const versionDir = path.join(updatesDir, '0.3.2')
        const installDir = path.join(specialDir, 'app')
        const logPath = path.join(specialDir, 'logs', 'updater.log')
        fs.mkdirSync(versionDir, { recursive: true })
        fs.mkdirSync(installDir, { recursive: true })

        const targetExe = path.join(installDir, 'Patchbay-portable.cmd')
        const relaunchMarker = path.join(specialDir, 'relaunched.txt')
        const installerFile = path.join(versionDir, 'Patchbay-0.3.2-win-x64-portable.cmd')
        fs.writeFileSync(targetExe, '@echo off\r\necho OLD\r\n', 'utf8')
        fs.writeFileSync(
          installerFile,
          `@echo off\r\necho NEW_V032> "${relaunchMarker}"\r\n`,
          'utf8'
        )

        // Spawn a real short-lived dummy process so the helper genuinely waits for OldPid to exit
        const dummyProc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 400)'], {
          stdio: 'ignore',
          windowsHide: true
        })
        expect(dummyProc.pid).toBeGreaterThan(0)

        const launched = await launchWindowsUpdateHelper(
          {
            installKind: 'portable',
            installerPath: installerFile,
            targetVersion: '0.3.2',
            installDir,
            targetExePath: targetExe,
            updatesDir,
            logPath
          },
          { pid: dummyProc.pid! }
        )

        expect(launched.helperPid).toBeGreaterThan(0)

        const done = await waitForCondition(
          () =>
            fs.existsSync(targetExe) &&
            fs.readFileSync(targetExe, 'utf8').includes('NEW_V032') &&
            !fs.existsSync(launched.scriptPath) &&
            !fs.existsSync(launched.configPath)
        )
        expect(done).toBe(true)
        expect(fs.existsSync(versionDir)).toBe(false)
        expect(fs.existsSync(logPath)).toBe(true)
        const logText = fs.readFileSync(logPath, 'utf8')
        expect(logText).toContain('helper.started mode=portable')
        expect(logText).toContain('portable.replace.ok')
      },
      25_000
    )

    it(
      'actually runs the detached Windows helper end-to-end in NSIS mode: verifies upgrade & falls back on no-op exit 0',
      async () => {
        // Case 1: silent installer succeeds and updates Patchbay.exe -> relaunches & removes versionDir
        const okRoot = makeTempDir('patchbay-win-e2e-nsis-ok-')
        const okUpdates = path.join(okRoot, 'updates')
        const okVersionDir = path.join(okUpdates, '0.3.2')
        const okInstallDir = path.join(okRoot, 'Install Dir')
        const okLog = path.join(okRoot, 'logs', 'updater.log')
        fs.mkdirSync(okVersionDir, { recursive: true })
        fs.mkdirSync(okInstallDir, { recursive: true })

        // Use a real runnable .cmd target (instead of a bogus plain-text .exe) so Windows
        // does not pop a modal "This app can't run on your PC" dialog during Start-Process relaunch.
        const okTarget = path.join(okInstallDir, 'Patchbay-relaunch.cmd')
        const okRelaunchMarker = path.join(okRoot, 'relaunched.txt')
        fs.writeFileSync(okTarget, '@echo off\r\necho OLD-BINARY-0.2.7\r\n', 'utf8')
        const okArgsRecord = path.join(okRoot, 'nsis-args.txt')
        const okMockInstaller = path.join(okVersionDir, 'mock-setup.cmd')
        fs.writeFileSync(
          okMockInstaller,
          [
            '@echo off',
            `echo %*> "${okArgsRecord}"`,
            `echo @echo off> "${okTarget}"`,
            `echo echo NEW-BINARY-0.3.2-UPGRADED^> "${okRelaunchMarker}">> "${okTarget}"`,
            'exit /b 0'
          ].join('\r\n'),
          'utf8'
        )

        const okLaunched = await launchWindowsUpdateHelper(
          {
            installKind: 'nsis',
            installerPath: okMockInstaller,
            targetVersion: '0.3.2',
            installDir: okInstallDir,
            targetExePath: okTarget,
            updatesDir: okUpdates,
            logPath: okLog
          },
          { pid: 999999 }
        )

        const okDone = await waitForCondition(
          () =>
            fs.existsSync(okArgsRecord) &&
            fs.existsSync(okRelaunchMarker) &&
            !fs.existsSync(okVersionDir) &&
            !fs.existsSync(okLaunched.scriptPath) &&
            !fs.existsSync(okLaunched.configPath)
        )
        expect(okDone).toBe(true)
        expect(fs.readFileSync(okArgsRecord, 'utf8').trim()).toBe(
          `/S --updated /D=${okInstallDir}`
        )
        expect(fs.readFileSync(okRelaunchMarker, 'utf8')).toContain('NEW-BINARY-0.3.2-UPGRADED')
        const okLogText = fs.readFileSync(okLog, 'utf8')
        expect(okLogText).toContain('nsis.silent.done exitCode=0 upgraded=True')

        // Case 2: silent installer exits 0 WITHOUT modifying files (e.g. cancelled per-machine UAC)
        // -> helper must keep versionDir and trigger interactive fallback
        const fbRoot = makeTempDir('patchbay-win-e2e-nsis-fb-')
        const fbUpdates = path.join(fbRoot, 'updates')
        const fbVersionDir = path.join(fbUpdates, '0.3.2')
        const fbInstallDir = path.join(fbRoot, 'Install Dir')
        const fbLog = path.join(fbRoot, 'logs', 'updater.log')
        fs.mkdirSync(fbVersionDir, { recursive: true })
        fs.mkdirSync(fbInstallDir, { recursive: true })

        const fbTarget = path.join(fbInstallDir, 'Patchbay.exe')
        fs.writeFileSync(fbTarget, 'OLD-BINARY-0.2.7', 'utf8')
        const fbInvocations = path.join(fbRoot, 'invocations.txt')
        const fbMockInstaller = path.join(fbVersionDir, 'mock-noop-setup.cmd')
        fs.writeFileSync(
          fbMockInstaller,
          [
            '@echo off',
            `echo INVOKED:[%*]>> "${fbInvocations}"`,
            'exit /b 0'
          ].join('\r\n'),
          'utf8'
        )

        const fbLaunched = await launchWindowsUpdateHelper(
          {
            installKind: 'nsis',
            installerPath: fbMockInstaller,
            targetVersion: '0.3.2',
            installDir: fbInstallDir,
            targetExePath: fbTarget,
            updatesDir: fbUpdates,
            logPath: fbLog
          },
          { pid: 999999 }
        )

        const fbDone = await waitForCondition(
          () =>
            fs.existsSync(fbInvocations) &&
            fs.readFileSync(fbInvocations, 'utf8').trim().split(/\r?\n/).length >= 2 &&
            !fs.existsSync(fbLaunched.scriptPath) &&
            !fs.existsSync(fbLaunched.configPath)
        )
        expect(fbDone).toBe(true)
        // Must preserve downloaded installer so fallback/manual retry works
        expect(fs.existsSync(fbMockInstaller)).toBe(true)
        const calls = fs.readFileSync(fbInvocations, 'utf8').trim().split(/\r?\n/)
        expect(calls[0]).toContain('/S --updated /D=')
        expect(calls[1]).toBe('INVOKED:[]')
        const fbLogText = fs.readFileSync(fbLog, 'utf8')
        expect(fbLogText).toContain('nsis.silent.done exitCode=0 upgraded=False')
        expect(fbLogText).toContain('nsis.fallback.interactive')
      },
      25_000
    )
  }

  it('denies all in-app update download/install RPC methods from remote clients as L3 hostOnly', () => {
    const dataRoot = makeTempDir('patchbay-policy-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    for (const method of [
      'getAppUpdateDownloadState',
      'downloadAppUpdate',
      'cancelAppUpdateDownload',
      'installDownloadedAppUpdate'
    ]) {
      const verdict = guard.evaluateRpc(method, [], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
      expect(verdict.allowed).toBe(false)
      expect(verdict.level).toBe('L3')
      expect(verdict.code).toBe('REMOTE_POLICY_DENIED')
    }
  })

  it('wires download state subscription through PatchbayCore', async () => {
    const dataRoot = makeTempDir('patchbay-core-update-')
    const payload = Buffer.from('MZ-core-installer-v0.2.5')
    const hash = sha256Hex(payload)
    const releaseBody = {
      tag_name: 'v0.2.5',
      name: 'Patchbay v0.2.5',
      html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.2.5',
      published_at: '2026-12-24T08:00:00Z',
      prerelease: false,
      draft: false,
      body: 'Release notes',
      assets: [
        {
          name: 'Patchbay-0.2.5-win-x64-setup.exe',
          size: payload.byteLength,
          browser_download_url:
            'https://github.com/weiweimhy/patchbay/releases/download/v0.2.5/Patchbay-0.2.5-win-x64-setup.exe'
        },
        {
          name: 'SHA256SUMS.txt',
          size: 120,
          browser_download_url:
            'https://github.com/weiweimhy/patchbay/releases/download/v0.2.5/SHA256SUMS.txt'
        }
      ]
    }

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      appVersion: '0.2.4',
      appInstallEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      appUpdateFetchFn: async (url) => {
        if (url.includes('api.github.com')) {
          return makeStreamResponse(200, [Buffer.from(JSON.stringify(releaseBody), 'utf8')])
        }
        if (url.endsWith('/SHA256SUMS.txt')) {
          return makeStreamResponse(200, [
            Buffer.from(`${hash}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
          ])
        }
        return makeStreamResponse(200, [payload], { 'content-length': String(payload.byteLength) })
      }
    })

    try {
      const states: AppUpdateDownloadState[] = []
      const unsub = core.appUpdates.subscribeDownloadState((s) => states.push(s))
      const checked = await core.checkAppUpdates({ force: true })
      expect(checked.status).toBe('update-available')

      const downloaded = await core.appUpdates.startDownload()
      unsub()
      expect(downloaded.phase).toBe('ready')
      expect(downloaded.verified).toBe(true)
      expect(core.appUpdates.getDownloadState().phase).toBe('ready')
      expect(states.some((s) => s.phase === 'ready')).toBe(true)
    } finally {
      await core.dispose()
    }
  })
})

describe('In-app update regressions: Electron manual redirect, streaming abort, single-flight install & UI guards', () => {
  it('handles manual 302 redirects and streaming body abort via createElectronUpdateDownloadFetch', async () => {
    const updatesDir = makeTempDir('patchbay-electron-fetch-')
    const binaryPayload = Buffer.from('MZ-electron-net-request-binary-v0.2.5')
    const binaryHash = sha256Hex(binaryPayload)
    const release = makeRelease('0.2.5')

    const seenUrls: string[] = []
    let abortedRedirectCount = 0

    const electronFetch = createElectronUpdateDownloadFetch((opts) => {
      seenUrls.push(opts.url)
      const reqEmitter = new EventEmitter()
      const req: ElectronClientRequestLike = Object.assign(reqEmitter, {
        setHeader: vi.fn(),
        abort: vi.fn(() => {
          if (opts.url.startsWith('https://github.com/')) {
            abortedRedirectCount += 1
          }
        }),
        end: vi.fn(() => {
          queueMicrotask(() => {
            if (
              opts.url.startsWith('https://github.com/') &&
              opts.url.endsWith('/SHA256SUMS.txt')
            ) {
              reqEmitter.emit(
                'redirect',
                302,
                'GET',
                'https://release-assets.githubusercontent.com/checksums/SHA256SUMS.txt',
                {}
              )
              return
            }
            if (opts.url.includes('/checksums/SHA256SUMS.txt')) {
              const res = Object.assign(new EventEmitter(), {
                statusCode: 200,
                headers: { 'content-type': 'text/plain' }
              }) as unknown as ElectronIncomingMessageLike
              reqEmitter.emit('response', res)
              ;(res as unknown as EventEmitter).emit(
                'data',
                Buffer.from(`${binaryHash}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
              )
              ;(res as unknown as EventEmitter).emit('end')
              return
            }
            if (opts.url.startsWith('https://github.com/')) {
              reqEmitter.emit(
                'redirect',
                302,
                'GET',
                'https://objects.githubusercontent.com/assets/Patchbay-0.2.5-win-x64-setup.exe',
                {}
              )
              return
            }
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              headers: { 'content-length': String(binaryPayload.byteLength) }
            }) as unknown as ElectronIncomingMessageLike
            reqEmitter.emit('response', res)
            ;(res as unknown as EventEmitter).emit('data', binaryPayload.subarray(0, 10))
            ;(res as unknown as EventEmitter).emit('data', binaryPayload.subarray(10))
            ;(res as unknown as EventEmitter).emit('end')
          })
        })
      })
      return req
    })

    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: electronFetch
    })

    const result = await service.startDownload()
    expect(result.phase).toBe('ready')
    expect(result.verified).toBe(true)
    expect(abortedRedirectCount).toBe(2)
    expect(seenUrls).toEqual([
      'https://github.com/weiweimhy/patchbay/releases/download/v0.2.5/SHA256SUMS.txt',
      'https://release-assets.githubusercontent.com/checksums/SHA256SUMS.txt',
      'https://github.com/weiweimhy/patchbay/releases/download/v0.2.5/Patchbay-0.2.5-win-x64-setup.exe',
      'https://objects.githubusercontent.com/assets/Patchbay-0.2.5-win-x64-setup.exe'
    ])
    expect(
      sanitizeGitHubReleaseUrl(
        'https://github.com:8443/weiweimhy/patchbay/releases/download/v0.2.5/a.exe',
        'weiweimhy',
        'patchbay'
      )
    ).toBeNull()
  })

  it('aborts active body streaming after headers arrive and allows immediate restart without deadlocking', async () => {
    const updatesDir = makeTempDir('patchbay-stream-abort-')
    const goodPayload = Buffer.from('MZ-good-retry-binary-v0.2.5')
    const goodHash = sha256Hex(goodPayload)
    const release = makeRelease('0.2.5')

    let binaryAttempt = 0
    let firstStreamAborted = false
    let markFirstChunkDelivered!: () => void
    const firstChunkDelivered = new Promise<void>((resolve) => {
      markFirstChunkDelivered = resolve
    })

    const fetchFn: UpdateDownloadFetchFn = async (url, init) => {
      if (url.endsWith('/SHA256SUMS.txt')) {
        return makeStreamResponse(200, [
          Buffer.from(`${goodHash}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
        ])
      }
      binaryAttempt += 1
      if (binaryAttempt === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(Buffer.from('partial-')))
            markFirstChunkDelivered()
            init?.signal?.addEventListener(
              'abort',
              () => {
                firstStreamAborted = true
                const err = new Error('aborted during streaming')
                err.name = 'AbortError'
                controller.error(err)
              },
              { once: true }
            )
          }
        })
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(goodPayload.byteLength) },
          body
        }
      }
      return makeStreamResponse(200, [goodPayload], {
        'content-length': String(goodPayload.byteLength)
      })
    }

    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn
    })

    const firstDownload = service.startDownload()
    await firstChunkDelivered
    const cancelled = service.cancelDownload()
    expect(cancelled.phase).toBe('idle')
    expect(firstStreamAborted).toBe(true)

    // Immediately start a retry before awaiting the first download to settle
    const retryResult = await service.startDownload()
    await firstDownload

    expect(retryResult.phase).toBe('ready')
    expect(retryResult.verified).toBe(true)
    expect(service.getState().phase).toBe('ready')
    expect(binaryAttempt).toBe(2)
  })

  it('prevents stale aborted version downloads from clobbering a newer target version download', async () => {
    const updatesDir = makeTempDir('patchbay-version-race-')
    let currentRelease = makeRelease('0.2.5')
    const payload26 = Buffer.from('MZ-installer-v0.2.6-beta.1')
    const hash26 = sha256Hex(payload26)

    let releaseFirstAbort!: () => void
    const firstFetchEntered = new Promise<void>((resolve) => {
      releaseFirstAbort = resolve
    })

    const fetchFn: UpdateDownloadFetchFn = async (url, init) => {
      if (url.includes('v0.2.5')) {
        releaseFirstAbort()
        return await new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            setTimeout(() => {
              const err = new Error('aborted v0.2.5')
              err.name = 'AbortError'
              reject(err)
            }, 15)
          })
        })
      }
      if (url.endsWith('/SHA256SUMS.txt')) {
        return makeStreamResponse(200, [
          Buffer.from(`${hash26}  Patchbay-0.2.6-win-x64-setup.exe\n`, 'utf8')
        ])
      }
      return makeStreamResponse(200, [payload26], {
        'content-length': String(payload26.byteLength)
      })
    }

    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => currentRelease,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn
    })

    const firstRun = service.startDownload()
    await firstFetchEntered

    currentRelease = makeRelease('0.2.6')
    const secondRun = service.startDownload()
    const [secondState] = await Promise.all([secondRun, firstRun])

    expect(secondState.phase).toBe('ready')
    expect(secondState.targetVersion).toBe('0.2.6')
    expect(service.getState().phase).toBe('ready')
    expect(service.getState().targetVersion).toBe('0.2.6')
  })

  it('enforces single-flight install, active-task fallback prompt, TOCTOU SHA-256 recheck, and rollback on spawn failure', async () => {
    const updatesDir = makeTempDir('patchbay-install-coord-')
    const binaryPayload = Buffer.from('MZ-coord-installer-v0.2.5')
    const binaryHash = sha256Hex(binaryPayload)
    const release = makeRelease('0.2.5')

    const service = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: async (url) => {
        if (url.endsWith('/SHA256SUMS.txt')) {
          return makeStreamResponse(200, [
            Buffer.from(`${binaryHash}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
          ])
        }
        return makeStreamResponse(200, [binaryPayload], {
          'content-length': String(binaryPayload.byteLength)
        })
      }
    })

    await service.startDownload()

    // Case 1: Main-process fallback active-task prompt cancels cleanly when waiting-approval exists
    const confirmActiveTasks = vi.fn(async () => false)
    const launchHelper = vi.fn(async () => ({ scriptPath: 's.ps1', helperPid: 9001 }))
    const requestSafeQuit = vi.fn()
    const coordCancelActive = createAppUpdateInstallCoordinator({
      getVerifiedInstallPayload: () => service.getVerifiedInstallPayload(),
      verifyInstallPayloadIntegrity: (p) => service.verifyInstallPayloadIntegrity(p),
      markInstalling: () => {
        service.markInstalling()
      },
      restoreReadyAfterInstallAbort: (m) => {
        service.restoreReadyAfterInstallAbort(m)
      },
      getActiveTaskSummary: () => ({ runningCount: 0, waitingApprovalCount: 1, totalActiveCount: 1 }),
      confirmActiveTasks,
      launchHelper,
      requestSafeQuit,
      quitDelayMs: 0
    })

    const activeDeclined = await coordCancelActive({ confirmedActiveTasks: false })
    expect(activeDeclined.started).toBe(false)
    expect(confirmActiveTasks).toHaveBeenCalledTimes(1)
    expect(launchHelper).not.toHaveBeenCalled()
    expect(requestSafeQuit).not.toHaveBeenCalled()

    // Case 2: Concurrent calls while confirmRendererClose is pending only launch once
    let resolveClose!: (decision: 'allow' | 'cancel') => void
    const confirmRendererClose = vi.fn(
      () =>
        new Promise<'allow' | 'cancel'>((resolve) => {
          resolveClose = resolve
        })
    )
    const coordSingleFlight = createAppUpdateInstallCoordinator({
      getVerifiedInstallPayload: () => service.getVerifiedInstallPayload(),
      verifyInstallPayloadIntegrity: (p) => service.verifyInstallPayloadIntegrity(p),
      markInstalling: () => {
        service.markInstalling()
      },
      restoreReadyAfterInstallAbort: (m) => {
        service.restoreReadyAfterInstallAbort(m)
      },
      getActiveTaskSummary: () => ({ runningCount: 0, waitingApprovalCount: 0, totalActiveCount: 0 }),
      confirmRendererClose,
      launchHelper,
      requestSafeQuit,
      quitDelayMs: 0
    })

    const call1 = coordSingleFlight({ confirmedActiveTasks: true })
    const call2 = await coordSingleFlight({ confirmedActiveTasks: true })
    expect(call2.started).toBe(false)
    expect(call2.error).toContain('请勿重复')

    resolveClose('allow')
    const res1 = await call1
    expect(res1.started).toBe(true)
    expect(launchHelper).toHaveBeenCalledTimes(1)
    expect(requestSafeQuit).toHaveBeenCalledTimes(1)
    // While installing, getVerifiedInstallPayload must refuse re-entry
    expect(() => service.getVerifiedInstallPayload()).toThrow('请勿重复启动')

    // Case 3: Restore ready, tamper file on disk before install -> TOCTOU SHA-256 check blocks launch
    service.restoreReadyAfterInstallAbort(null)
    const payload = service.getVerifiedInstallPayload()
    fs.writeFileSync(payload.installerPath, 'tampered-bytes', 'utf8')

    const launchTampered = vi.fn(async () => ({ scriptPath: 's.ps1', helperPid: 9002 }))
    const quitTampered = vi.fn()
    const coordTampered = createAppUpdateInstallCoordinator({
      getVerifiedInstallPayload: () => service.getVerifiedInstallPayload(),
      verifyInstallPayloadIntegrity: (p) => service.verifyInstallPayloadIntegrity(p),
      markInstalling: () => {
        service.markInstalling()
      },
      restoreReadyAfterInstallAbort: (m) => {
        service.restoreReadyAfterInstallAbort(m)
      },
      getActiveTaskSummary: () => ({ runningCount: 0, waitingApprovalCount: 0, totalActiveCount: 0 }),
      launchHelper: launchTampered,
      requestSafeQuit: quitTampered,
      quitDelayMs: 0
    })
    const tamperedRes = await coordTampered({ confirmedActiveTasks: true })
    expect(tamperedRes.started).toBe(false)
    expect(tamperedRes.error).toContain('SHA-256')
    expect(launchTampered).not.toHaveBeenCalled()
    expect(quitTampered).not.toHaveBeenCalled()
    expect(fs.existsSync(payload.installerPath)).toBe(false)
  })

  it('guards renderer store against out-of-order revisions and aligns active-session & version checks', async () => {
    let resolveSlowRefresh!: (state: AppUpdateDownloadState) => void
    const slowRefresh = new Promise<AppUpdateDownloadState>((resolve) => {
      resolveSlowRefresh = resolve
    })
    const baseState: AppUpdateDownloadState = {
      revision: 1,
      phase: 'downloading',
      installKind: 'nsis',
      canAutoInstall: true,
      unsupportedReason: null,
      targetVersion: '0.2.5',
      releaseTag: 'v0.2.5',
      assetName: 'Patchbay-0.2.5-win-x64-setup.exe',
      assetKind: 'nsis',
      downloadedBytes: 50,
      totalBytes: 100,
      bytesPerSecond: 10,
      sha256Expected: null,
      sha256Actual: null,
      verified: false,
      downloadedFilePath: null,
      errorMessage: null,
      updatedAt: 1000
    }

    const store = createWorkspaceStore({
      transport: {
        getAppUpdateDownloadState: () => slowRefresh
      } as unknown as WorkspaceStoreDeps['transport'],
      getTransportMode: () => 'local-ipc'
    })

    const pendingRefresh = store.getState().refreshAppUpdateDownloadState()
    // Newer broadcast arrives before slow IPC refresh resolves
    store.getState().applyAppUpdateDownloadState({
      ...baseState,
      revision: 5,
      phase: 'ready',
      downloadedBytes: 100,
      verified: true,
      updatedAt: 2000
    })
    resolveSlowRefresh(baseState)
    await pendingRefresh

    expect(store.getState().appUpdateDownload?.revision).toBe(5)
    expect(store.getState().appUpdateDownload?.phase).toBe('ready')

    // Active session count merges workspace running/waiting-approval + chat sending + approvals without double counting
    expect(
      countActiveSessionsForUpdate({
        sessions: [
          { id: 's1', status: 'running' },
          { id: 's2', status: 'waiting-approval' },
          { id: 's3', status: 'idle' }
        ],
        sendingBySession: { s1: true, s4: true },
        approvalsBySession: { s2: [{ id: 'a1' }], s3: [{ id: 'a2' }] }
      })
    ).toBe(4)

    // Version matching helper returns false when release advanced to a newer version
    expect(isDownloadMatchingRelease(store.getState().appUpdateDownload, makeRelease('0.2.5'))).toBe(
      true
    )
    expect(isDownloadMatchingRelease(store.getState().appUpdateDownload, makeRelease('0.2.6'))).toBe(
      false
    )
  })

  it('cancels response streams on non-2xx/read errors, attaches end before data, and stops after dispose during check', async () => {
    const updatesDir = makeTempDir('patchbay-stream-cleanup-')
    const release = makeRelease('0.2.5')
    const hash = 'e'.repeat(64)

    // 1. Non-2xx response cancels underlying body stream immediately
    let cancelledOn503 = false
    const errStream = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        cancelledOn503 = true
      }
    })
    const svc503 = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => release,
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: async (url) => {
        if (url.endsWith('/SHA256SUMS.txt')) {
          return makeStreamResponse(200, [
            Buffer.from(`${hash}  Patchbay-0.2.5-win-x64-setup.exe\n`, 'utf8')
          ])
        }
        return {
          ok: false,
          status: 503,
          headers: { get: () => null },
          body: errStream
        }
      }
    })
    const res503 = await svc503.startDownload()
    expect(res503.phase).toBe('error')
    expect(cancelledOn503).toBe(true)

    // 2. createElectronUpdateDownloadFetch registers 'end' before 'data' and aborts req on body.cancel()
    const eventOrder: string[] = []
    let abortedOnCancel = false
    const electronFetch = createElectronUpdateDownloadFetch(() => {
      const reqEmitter = new EventEmitter()
      const req: ElectronClientRequestLike = Object.assign(reqEmitter, {
        setHeader: vi.fn(),
        abort: vi.fn(() => {
          abortedOnCancel = true
        }),
        end: vi.fn(() => {
          queueMicrotask(() => {
            const resEmitter = new EventEmitter()
            const origOn = resEmitter.on.bind(resEmitter)
            resEmitter.on = ((ev: string, fn: (...a: unknown[]) => void) => {
              eventOrder.push(ev)
              return origOn(ev, fn)
            }) as typeof resEmitter.on
            const res = Object.assign(resEmitter, {
              statusCode: 200,
              headers: {}
            }) as unknown as ElectronIncomingMessageLike
            reqEmitter.emit('response', res)
          })
        })
      })
      return req
    })
    const electronRes = await electronFetch('https://objects.githubusercontent.com/test.exe')
    expect(eventOrder.indexOf('end')).toBeGreaterThanOrEqual(0)
    expect(eventOrder.indexOf('data')).toBeGreaterThan(eventOrder.indexOf('end'))
    await electronRes.body?.cancel()
    expect(abortedOnCancel).toBe(true)

    // 3. Disposing while awaiting checkLatestRelease prevents starting download
    let resolveCheck!: (r: AppUpdateCheckResult) => void
    let downloadFetched = false
    const svcDispose = new AppUpdateInstallerService({
      appVersion: '0.2.4',
      updatesDir,
      getLatestRelease: () => null,
      checkLatestRelease: () =>
        new Promise<AppUpdateCheckResult>((resolve) => {
          resolveCheck = resolve
        }),
      installEnvironment: detectAppInstallEnvironment({
        platform: 'win32',
        isPackaged: true,
        execPath: 'C:\\Apps\\Patchbay\\Patchbay.exe',
        portableExecutableFile: null
      }),
      fetchFn: async () => {
        downloadFetched = true
        return makeStreamResponse(200, [])
      }
    })
    const pending = svcDispose.startDownload()
    svcDispose.dispose()
    resolveCheck(release)
    await pending
    expect(downloadFetched).toBe(false)
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsStore } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import {
  AppUpdateService,
  sanitizeGitHubReleaseUrl,
  type UpdateFetchFn
} from '@core/services/AppUpdateService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { ProbeService, type ProbeCommandRunner } from '@core/services/ProbeService'
import {
  CLI_VERSION_BASELINES,
  compareSemver,
  evaluateCliCompatibility,
  isVersionNewer,
  parseSemver
} from '@core/services/VersionUtils'
import {
  applySettingsDraftPatch,
  buildSettingsDraftFromSettings,
  getDirtySettingsTabs,
  resetSettingsDraftTabToDefaults,
  searchSettingsCatalog
} from '../src/renderer/utils/settingsHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMockResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
) {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body)
  const lowerHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  )
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => lowerHeaders.get(name.toLowerCase()) ?? null
    },
    text: async () => textBody
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P13 VersionUtils & SemVer compatibility baseline', () => {
  it('parses and compares SemVer strings including prefixes and prereleases', () => {
    expect(parseSemver('v0.2.0')?.normalized).toBe('0.2.0')
    expect(parseSemver('codex-cli 0.179.0')?.normalized).toBe('0.179.0')
    expect(parseSemver('rust-v0.180.0-alpha.2')?.normalized).toBe('0.180.0-alpha.2')
    expect(parseSemver('1.6.1')?.normalized).toBe('1.6.1')
    expect(parseSemver('not-a-version')).toBeNull()

    expect(compareSemver('0.2.0', '0.1.0')).toBe(1)
    expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBe(-1)
    expect(compareSemver('0.2.0-beta.2', '0.2.0-beta.10')).toBe(-1)
    expect(compareSemver('0.2.0', 'v0.2.0')).toBe(0)
    expect(isVersionNewer('0.2.0', '0.1.0')).toBe(true)
    expect(isVersionNewer('0.1.0', '0.1.0')).toBe(false)
    expect(isVersionNewer('0.2.0-rc.1', '0.1.0')).toBe(true)
  })

  it('evaluates CLI compatibility against recommended baselines', () => {
    expect(evaluateCliCompatibility(false, null, CLI_VERSION_BASELINES.agy)).toBe('missing')
    expect(evaluateCliCompatibility(true, '1.5.20', CLI_VERSION_BASELINES.agy)).toBe('outdated')
    expect(evaluateCliCompatibility(true, '1.5.21', CLI_VERSION_BASELINES.agy)).toBe('compatible')
    expect(evaluateCliCompatibility(true, '1.6.1', CLI_VERSION_BASELINES.agy)).toBe('compatible')
    expect(evaluateCliCompatibility(true, '0.171.9', CLI_VERSION_BASELINES.codex)).toBe('outdated')
    expect(evaluateCliCompatibility(true, '0.179.0', CLI_VERSION_BASELINES.codex)).toBe('compatible')
    expect(evaluateCliCompatibility(true, 'dev-build', CLI_VERSION_BASELINES.codex)).toBe('unknown')
  })
})

describe('P13 AppUpdateService (GitHub Releases read-only check)', () => {
  it('detects a newer release, enforces URL allowlist, and respects ETag/304 & 24h cooldown', async () => {
    let nowMs = 1_700_000_000_000
    let skippedVersion: string | null = null
    const fetchCalls: Array<{ url: string; headers?: Record<string, string> }> = []

    const fetchFn: UpdateFetchFn = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      fetchCalls.push({ url, headers })
      if (headers['If-None-Match'] === '"etag-v020"') {
        return makeMockResponse(304, '')
      }
      return makeMockResponse(
        200,
        {
          tag_name: 'v0.2.0',
          name: 'Patchbay v0.2.0',
          html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.2.0',
          published_at: '2026-12-20T10:00:00Z',
          prerelease: false,
          draft: false,
          body: '## Highlights\n- Worktree & FTS5 & Canvas Annotator',
          assets: [
            {
              name: 'Patchbay-0.2.0-win-x64-setup.exe',
              size: 85_000_000,
              browser_download_url:
                'https://github.com/weiweimhy/patchbay/releases/download/v0.2.0/Patchbay-0.2.0-win-x64-setup.exe'
            },
            {
              name: 'Patchbay-0.2.0-win-x64-portable.exe',
              size: 86_000_000,
              browser_download_url:
                'https://github.com/weiweimhy/patchbay/releases/download/v0.2.0/Patchbay-0.2.0-win-x64-portable.exe'
            },
            {
              name: 'SHA256SUMS.txt',
              size: 420,
              browser_download_url:
                'https://github.com/weiweimhy/patchbay/releases/download/v0.2.0/SHA256SUMS.txt'
            },
            {
              name: 'evil.exe',
              size: 123,
              browser_download_url: 'https://evil.example.com/patchbay.exe'
            }
          ]
        },
        { etag: '"etag-v020"' }
      )
    }

    const svc = new AppUpdateService({
      appVersion: '0.1.0',
      fetchFn,
      now: () => nowMs,
      getSkippedVersion: () => skippedVersion
    })

    const first = await svc.checkForUpdates()
    expect(first.status).toBe('update-available')
    expect(first.latestVersion).toBe('0.2.0')
    expect(first.fromCache).toBe(false)
    expect(first.assets.map((a) => a.kind)).toEqual(['nsis', 'portable', 'checksums'])
    expect(first.assets.some((a) => a.name === 'evil.exe')).toBe(false)
    expect(fetchCalls).toHaveLength(1)

    // Within 24h cooldown with force=false: serves cache without hitting network
    nowMs += 60_000
    const cached = await svc.checkForUpdates({ force: false })
    expect(cached.fromCache).toBe(true)
    expect(fetchCalls).toHaveLength(1)

    // Skipping v0.2.0 reflects immediately in cached status
    skippedVersion = '0.2.0'
    expect(svc.getCachedStatus()?.status).toBe('skipped')

    // Force check sends If-None-Match and reuses snapshot on 304
    nowMs += 60_000
    skippedVersion = null
    const revalidated = await svc.checkForUpdates({ force: true })
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[1]?.headers?.['If-None-Match']).toBe('"etag-v020"')
    expect(revalidated.status).toBe('update-available')
    expect(revalidated.fromCache).toBe(true)
    svc.dispose()
  })

  it('supports prerelease channel filtering drafts and picks highest semver', async () => {
    const fetchFn: UpdateFetchFn = async (url) => {
      expect(url).toContain('/releases?per_page=10')
      return makeMockResponse(200, [
        {
          tag_name: 'v0.3.0-draft',
          draft: true,
          prerelease: true,
          html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.3.0-draft'
        },
        {
          tag_name: 'v0.2.0-rc.1',
          draft: false,
          prerelease: true,
          html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.2.0-rc.1'
        },
        {
          tag_name: 'v0.1.0',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.1.0'
        }
      ])
    }

    const svc = new AppUpdateService({
      appVersion: '0.1.0',
      fetchFn
    })
    const res = await svc.checkForUpdates({ force: true, includePrerelease: true })
    expect(res.status).toBe('update-available')
    expect(res.latestVersion).toBe('0.2.0-rc.1')
    expect(res.prerelease).toBe(true)
  })

  it('validates GitHub release URLs strictly and handles rate limits / errors gracefully', async () => {
    expect(
      sanitizeGitHubReleaseUrl(
        'https://github.com/weiweimhy/patchbay/releases/tag/v0.2.0',
        'weiweimhy',
        'patchbay'
      )
    ).toBe('https://github.com/weiweimhy/patchbay/releases/tag/v0.2.0')
    expect(
      sanitizeGitHubReleaseUrl(
        'https://github.com/other/repo/releases/tag/v0.2.0',
        'weiweimhy',
        'patchbay'
      )
    ).toBeNull()
    expect(
      sanitizeGitHubReleaseUrl(
        'http://github.com/weiweimhy/patchbay/releases/tag/v0.2.0',
        'weiweimhy',
        'patchbay'
      )
    ).toBeNull()
    expect(
      sanitizeGitHubReleaseUrl(
        'https://user:pass@github.com/weiweimhy/patchbay/releases/tag/v0.2.0',
        'weiweimhy',
        'patchbay'
      )
    ).toBeNull()

    const rateLimited = new AppUpdateService({
      appVersion: '0.1.0',
      fetchFn: async () => makeMockResponse(403, { message: 'API rate limit exceeded' })
    })
    const res = await rateLimited.checkForUpdates({ force: true })
    expect(res.status).toBe('error')
    expect(res.errorMessage).toContain('频率限制')
  })

  it('coalesces concurrent in-flight update checks', async () => {
    let calls = 0
    const svc = new AppUpdateService({
      appVersion: '0.2.0',
      fetchFn: async () => {
        calls += 1
        await new Promise((r) => setTimeout(r, 20))
        return makeMockResponse(200, {
          tag_name: 'v0.2.0',
          html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.2.0'
        })
      }
    })
    const [a, b] = await Promise.all([
      svc.checkForUpdates({ force: true }),
      svc.checkForUpdates({ force: true })
    ])
    expect(calls).toBe(1)
    expect(a.status).toBe('up-to-date')
    expect(b.status).toBe('up-to-date')
  })
})

describe('P13 ProbeService CLI compatibility baselines & manual remote check', () => {
  it('flags outdated agy/codex CLI versions in probeAll and runDoctorDiagnostics', async () => {
    const dir = makeTempDir('patchbay-p13-probe-')
    const runner: ProbeCommandRunner = async (cmd) => {
      if (cmd === 'agy') return { stdout: '1.4.0\n', stderr: '', exitCode: 0 }
      if (cmd === 'codex') {
        return {
          stdout: JSON.stringify({ appServerVersion: '0.160.0' }),
          stderr: '',
          exitCode: 0
        }
      }
      if (cmd === 'git') return { stdout: 'git version 2.47.1\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: 'not found', exitCode: 1 }
    }
    const probe = new ProbeService(runner)
    const env = await probe.probeAll()
    expect(env.agy.compatibility).toBe('outdated')
    expect(env.agy.minRecommendedVersion).toBe(CLI_VERSION_BASELINES.agy)
    expect(env.agy.message).toContain('低于推荐基线')
    expect(env.codex.compatibility).toBe('outdated')
    expect(env.codex.minRecommendedVersion).toBe(CLI_VERSION_BASELINES.codex)

    const report = await probe.runDoctorDiagnostics({
      settingsPath: path.join(dir, 'settings.json'),
      dataRoot: dir
    })
    expect(report.overallStatus).toBe('warn')
    expect(report.cli.agy.severity).toBe('warn')
    expect(report.cli.agy.upgradeHint).toBe('agy update')
    expect(report.cli.codex.severity).toBe('warn')
    expect(report.cli.codex.upgradeHint).toContain('codex update')
    expect(report.redactedSummaryText).toContain('- agy: WARN')
    expect(report.redactedSummaryText).toContain('- codex: WARN')
  })

  it('checks codex remote latest version via npm (with GitHub fallback) and keeps agy read-only unsupported', async () => {
    const executedCommands: string[] = []
    const runner: ProbeCommandRunner = async (cmd, args) => {
      executedCommands.push(`${cmd} ${args.join(' ')}`)
      if (cmd === 'agy') return { stdout: '1.6.1\n', stderr: '', exitCode: 0 }
      if (cmd === 'codex') {
        return {
          stdout: JSON.stringify({ appServerVersion: '0.179.0' }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: '', exitCode: 1 }
    }

    const fetchFn: UpdateFetchFn = async (url) => {
      if (url.includes('registry.npmjs.org')) {
        return makeMockResponse(503, 'upstream unavailable')
      }
      if (url.includes('api.github.com/repos/openai/codex/releases/latest')) {
        return makeMockResponse(200, { tag_name: 'rust-v0.185.0' })
      }
      return makeMockResponse(404, '')
    }

    const probe = new ProbeService(runner, { fetchFn })
    const res = await probe.checkCliUpdates()

    expect(res.codex.remoteStatus).toBe('update-available')
    expect(res.codex.currentVersion).toBe('0.179.0')
    expect(res.codex.latestVersion).toBe('0.185.0')
    expect(res.codex.compatibility).toBe('compatible')
    expect(res.codex.upgradeCommand).toBe('codex update')

    expect(res.agy.remoteStatus).toBe('unsupported')
    expect(res.agy.currentVersion).toBe('1.6.1')
    expect(res.agy.compatibility).toBe('compatible')
    expect(res.agy.upgradeCommand).toBe('agy update')

    // Never executes `agy update` or `codex update`
    expect(executedCommands.some((c) => c.includes('update'))).toBe(false)
  })
})

describe('P13 Settings persistence, RemotePolicyGuard & PatchbayCore wiring', () => {
  it('persists updates preferences in SettingsStore and enforces RemotePolicyGuard boundaries', async () => {
    const dataRoot = makeTempDir('patchbay-p13-core-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SettingsStore(paths)
    const initial = store.init()
    expect(initial.updates).toEqual({
      autoCheckEnabled: true,
      includePrerelease: false,
      skippedVersion: null
    })

    const updated = store.update({
      updates: {
        autoCheckEnabled: false,
        includePrerelease: true,
        skippedVersion: 'v0.2.0'
      }
    })
    expect(updated.updates).toEqual({
      autoCheckEnabled: false,
      includePrerelease: true,
      skippedVersion: '0.2.0'
    })

    const guard = new RemotePolicyGuard(paths)
    const gatewayCfg = DEFAULT_SETTINGS.remoteGateway!
    expect(guard.evaluateRpc('getAppUpdateStatus', [], gatewayCfg, 'remote-desktop').allowed).toBe(
      true
    )
    expect(
      guard.evaluateRpc('checkAppUpdates', [{ force: true }], gatewayCfg, 'remote-desktop')
    ).toMatchObject({
      allowed: false,
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(guard.evaluateRpc('checkCliUpdates', [], gatewayCfg, 'remote-desktop')).toMatchObject({
      allowed: false,
      code: 'REMOTE_POLICY_DENIED'
    })

    const fetchMock = vi.fn<UpdateFetchFn>(async () =>
      makeMockResponse(200, {
        tag_name: 'v0.2.0',
        html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.2.0'
      })
    )
    const appUpdateService = new AppUpdateService({
      appVersion: '0.1.0',
      fetchFn: fetchMock,
      getSkippedVersion: () => store.get().updates?.skippedVersion ?? null
    })
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      appVersion: '0.1.0',
      appUpdateService
    })
    try {
      expect(core.getAppUpdateStatus()).toBeNull()
      const checkRes = await core.checkAppUpdates({ force: true })
      expect(checkRes.status).toBe('skipped')
      expect(core.getAppUpdateStatus()?.latestVersion).toBe('0.2.0')
    } finally {
      await core.dispose()
    }
  })

  it('tracks update preferences in SettingsDraftSnapshot and exposes section in Settings Search', () => {
    const baseline = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(baseline.updateAutoCheckEnabled).toBe(true)
    expect(baseline.updateIncludePrerelease).toBe(false)

    const modified = applySettingsDraftPatch(baseline, {
      updateAutoCheckEnabled: false,
      updateIncludePrerelease: true
    })
    const dirtyTabs = getDirtySettingsTabs(baseline, modified, false)
    expect(dirtyTabs.has('general')).toBe(true)
    expect(dirtyTabs.has('cache')).toBe(false)

    const reset = resetSettingsDraftTabToDefaults(modified, 'general')
    expect(reset.updateAutoCheckEnabled).toBe(true)
    expect(reset.updateIncludePrerelease).toBe(false)
    expect(getDirtySettingsTabs(baseline, reset, false).has('general')).toBe(false)

    expect(searchSettingsCatalog('更新').some((e) => e.sectionId === 'section-app-updates')).toBe(
      true
    )
    expect(searchSettingsCatalog('github').some((e) => e.sectionId === 'section-app-updates')).toBe(
      true
    )
  })

  it('invalidates cached prerelease status immediately when includePrerelease channel is turned off', async () => {
    let includePrerelease = true
    const fetchMock = vi.fn(async () =>
      makeMockResponse(200, [
        {
          tag_name: 'v0.3.0-beta.1',
          name: 'Patchbay v0.3.0-beta.1',
          html_url: 'https://github.com/weiweimhy/patchbay/releases/tag/v0.3.0-beta.1',
          prerelease: true,
          draft: false,
          assets: []
        }
      ])
    )
    const svc = new AppUpdateService({
      appVersion: '0.2.0',
      fetchFn: fetchMock,
      getIncludePrerelease: () => includePrerelease
    })
    const pre = await svc.checkForUpdates({ force: true })
    expect(pre.status).toBe('update-available')
    expect(svc.getCachedStatus()?.latestVersion).toBe('0.3.0-beta.1')

    includePrerelease = false
    expect(svc.getCachedStatus()).toBeNull()
  })
})

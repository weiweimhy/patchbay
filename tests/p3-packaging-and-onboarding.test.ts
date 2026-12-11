import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { resolveUnpackedAsarPath } from '@core/terminal/TerminalManager'
import {
  getCliInstallHint,
  pickRecommendedIdePreset,
  shouldShowOnboarding,
  summarizeProbeReadiness
} from '@renderer/utils/onboardingHelpers'
import type { EnvironmentProbeResult, ExternalIdePresetInfo } from '@shared/types'

const tempDirs: string[] = []
const repoRoot = path.resolve(__dirname, '..')

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeProbe(overrides?: Partial<Record<'agy' | 'codex' | 'git' | 'svn', boolean>>): EnvironmentProbeResult {
  const flags = { agy: true, codex: true, git: true, svn: false, ...overrides }
  return {
    checkedAt: 1700000000000,
    agy: {
      name: 'agy',
      available: flags.agy,
      version: flags.agy ? '1.5.21' : null,
      executablePath: flags.agy ? 'agy' : null,
      message: flags.agy ? 'Antigravity CLI 就绪' : '未检测到 agy'
    },
    codex: {
      name: 'codex',
      available: flags.codex,
      version: flags.codex ? '0.172.0' : null,
      executablePath: flags.codex ? 'codex' : null,
      message: flags.codex ? 'Codex app-server 就绪' : '未检测到 codex'
    },
    git: {
      name: 'git',
      available: flags.git,
      version: flags.git ? '2.50.0' : null,
      executablePath: flags.git ? 'git' : null,
      message: flags.git ? 'Git 就绪' : '未检测到 git'
    },
    svn: {
      name: 'svn',
      available: flags.svn,
      version: flags.svn ? '1.14.3' : null,
      executablePath: flags.svn ? 'svn.exe' : null,
      message: flags.svn ? 'SVN 就绪' : '未检测到 svn.exe'
    }
  }
}

describe('P3.3.2 Onboarding Settings & Helpers', () => {
  it('defaults onboardingCompleted to false in SettingsStore and persists updates cleanly', () => {
    const dataRoot = makeTempDir('patchbay-p33-settings-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SettingsStore(paths)

    const initial = store.init()
    expect(DEFAULT_SETTINGS.onboardingCompleted).toBe(false)
    expect(DEFAULT_SETTINGS.confirmBeforeDeleteSession).toBe(true)
    expect(initial.onboardingCompleted).toBe(false)
    expect(initial.confirmBeforeDeleteSession).toBe(true)

    const updated = store.update({
      onboardingCompleted: true,
      confirmBeforeDeleteSession: false
    })
    expect(updated.onboardingCompleted).toBe(true)
    expect(updated.confirmBeforeDeleteSession).toBe(false)

    const reloaded = new SettingsStore(paths).get()
    expect(reloaded.onboardingCompleted).toBe(true)
    expect(reloaded.confirmBeforeDeleteSession).toBe(false)
  })

  it('shows onboarding only for fresh setups without projects and never disturbs existing workspaces', () => {
    expect(shouldShowOnboarding(null, 0)).toBe(false)
    expect(shouldShowOnboarding({ onboardingCompleted: false }, 0)).toBe(true)
    expect(shouldShowOnboarding({ onboardingCompleted: undefined }, 0)).toBe(true)
    expect(shouldShowOnboarding({ onboardingCompleted: true }, 0)).toBe(false)
    // Existing user with projects is automatically treated as onboarded
    expect(shouldShowOnboarding({ onboardingCompleted: false }, 1)).toBe(false)
    expect(shouldShowOnboarding({ onboardingCompleted: undefined }, 3)).toBe(false)
  })

  it('summarizes probe readiness and recommends an available engine & IDE preset', () => {
    const bothReady = summarizeProbeReadiness(makeProbe({ agy: true, codex: true, git: true, svn: false }))
    expect(bothReady.readyCount).toBe(3)
    expect(bothReady.hasAnyAgent).toBe(true)
    expect(bothReady.hasVcs).toBe(true)
    expect(bothReady.recommendedEngine).toBe('agy')
    expect(bothReady.missingAgents).toEqual([])
    expect(bothReady.missingOptional).toEqual(['svn'])

    const codexOnly = summarizeProbeReadiness(makeProbe({ agy: false, codex: true, git: false, svn: false }))
    expect(codexOnly.readyCount).toBe(1)
    expect(codexOnly.hasAnyAgent).toBe(true)
    expect(codexOnly.hasVcs).toBe(false)
    expect(codexOnly.recommendedEngine).toBe('codex')
    expect(codexOnly.missingAgents).toEqual(['agy'])

    const noneReady = summarizeProbeReadiness(makeProbe({ agy: false, codex: false, git: false, svn: false }))
    expect(noneReady.hasAnyAgent).toBe(false)
    expect(noneReady.readyCount).toBe(0)

    expect(getCliInstallHint('svn').hint).toContain('svn.exe')
    expect(getCliInstallHint('agy').title).toContain('agy')
    expect(getCliInstallHint('codex').title).toContain('codex')
    expect(getCliInstallHint('git').title).toContain('git')

    const presets: ExternalIdePresetInfo[] = [
      { id: 'vscode', label: 'VS Code', defaultArgsTemplate: ['--goto', '{file}:{line}:{col}'], detectedPath: null, available: false },
      { id: 'antigravity', label: 'Antigravity IDE', defaultArgsTemplate: ['--goto', '{file}:{line}:{col}'], detectedPath: 'C:\\Tools\\agy.exe', available: true },
      { id: 'rider', label: 'JetBrains Rider', defaultArgsTemplate: ['--line', '{line}', '{file}'], detectedPath: null, available: false },
      { id: 'custom', label: '自定义', defaultArgsTemplate: ['--goto', '{file}:{line}:{col}'], detectedPath: null, available: false }
    ]
    expect(pickRecommendedIdePreset(presets, 'vscode')).toBe('antigravity')
    expect(pickRecommendedIdePreset(presets, 'custom')).toBe('custom')
  })
})

describe('P3.3.1 Windows Packaging, Native ASAR Unpack & Icon Contracts', () => {
  it('maps app.asar module paths to app.asar.unpacked cleanly on both Windows and POSIX separators', () => {
    expect(
      resolveUnpackedAsarPath(
        'C:\\Program Files\\Patchbay\\resources\\app.asar\\node_modules\\@lydell\\node-pty\\index.js'
      )
    ).toBe(
      'C:\\Program Files\\Patchbay\\resources\\app.asar.unpacked\\node_modules\\@lydell\\node-pty\\index.js'
    )
    expect(
      resolveUnpackedAsarPath('/opt/patchbay/resources/app.asar/node_modules/@lydell/node-pty/index.js')
    ).toBe('/opt/patchbay/resources/app.asar.unpacked/node_modules/@lydell/node-pty/index.js')
    // Non-asar paths stay untouched
    expect(
      resolveUnpackedAsarPath('D:\\WorkSapce\\apps\\patchbay\\node_modules\\@lydell\\node-pty\\index.js')
    ).toBe('D:\\WorkSapce\\apps\\patchbay\\node_modules\\@lydell\\node-pty\\index.js')
  })

  it('enforces v0.1.0 private package.json & electron-builder.yml native unpack / NSIS safety rules', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
      private: boolean
      license: string
      scripts: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(pkg.version).toBe('0.1.0')
    expect(pkg.private).toBe(true)
    expect(pkg.license).toBe('MIT')
    expect(pkg.devDependencies['electron-builder']).toBeTruthy()
    expect(pkg.scripts['pack:dir']).toContain('electron-builder --win --dir')
    expect(pkg.scripts['dist:win']).toContain('electron-builder --win nsis portable')
    expect(pkg.scripts['checksums:win']).toContain('generate-sha256sums.ps1')

    const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')
    expect(builderYml).toContain('npmRebuild: false')
    expect(builderYml).toContain('**/node_modules/better-sqlite3/prebuilds/win32-x64.node')
    expect(builderYml).toContain('**/node_modules/@lydell/**')
    expect(builderYml).toContain('target: nsis')
    expect(builderYml).toContain('target: portable')
    expect(builderYml).toContain('oneClick: false')
    expect(builderYml).toContain('allowToChangeInstallationDirectory: true')
    expect(builderYml).toContain('deleteAppDataOnUninstall: false')

    // Valid PNG and ICO icon binaries exist under resources/
    const pngBytes = fs.readFileSync(path.join(repoRoot, 'resources/icon.png'))
    expect(pngBytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))

    const icoBytes = fs.readFileSync(path.join(repoRoot, 'resources/icon.ico'))
    expect(icoBytes.readUInt16LE(0)).toBe(0) // reserved
    expect(icoBytes.readUInt16LE(2)).toBe(1) // ICO type
    expect(icoBytes.readUInt16LE(4)).toBeGreaterThanOrEqual(4) // multi-size icons
  })

  it('keeps package.json runtime dependencies strictly limited to main/core external packages and enforces noUnused* tsconfigs', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      '@lydell/node-pty',
      'better-sqlite3',
      'ws'
    ])
    for (const rendererPkg of [
      'react',
      'react-dom',
      'zustand',
      'lucide-react',
      'marked',
      'codemirror',
      '@codemirror/merge',
      '@xterm/xterm',
      '@xterm/addon-fit'
    ]) {
      expect(pkg.dependencies[rendererPkg]).toBeUndefined()
      expect(pkg.devDependencies[rendererPkg]).toBeTruthy()
    }

    for (const tsconfigName of ['tsconfig.node.json', 'tsconfig.web.json']) {
      const tsconfig = JSON.parse(fs.readFileSync(path.join(repoRoot, tsconfigName), 'utf8')) as {
        compilerOptions: { noUnusedLocals?: boolean; noUnusedParameters?: boolean }
      }
      expect(tsconfig.compilerOptions.noUnusedLocals).toBe(true)
      expect(tsconfig.compilerOptions.noUnusedParameters).toBe(true)
    }
  })
})

describe('P3.3.3 & P3.3.4 CI Workflows & Open-Source Governance Docs', () => {
  it('provides GitHub Actions CI & Windows draft release workflows', () => {
    const ciYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    expect(ciYml).toContain('runs-on: windows-latest')
    expect(ciYml).toContain('npm run typecheck')
    expect(ciYml).toContain('npm run test:run')
    expect(ciYml).toContain('npm run build')

    const releaseYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).toContain('runs-on: windows-latest')
    expect(releaseYml).toContain('npm run dist:win')
    expect(releaseYml).toContain('npm run checksums:win')
    expect(releaseYml).toContain('SHA256SUMS.txt')
    expect(releaseYml).toContain('--draft')
  })

  it('ships complete MIT open-source governance documents aligned with v0.1.0', () => {
    const license = fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8')
    expect(license).toContain('MIT License')

    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8')
    expect(readme).toContain('v0.1.0')
    expect(readme).toContain('MIT License')
    expect(readme).toContain('SHA256SUMS.txt')
    expect(readme).toContain('SmartScreen')

    const contributing = fs.readFileSync(path.join(repoRoot, 'CONTRIBUTING.md'), 'utf8')
    expect(contributing).toContain('src/core/')
    expect(contributing).toContain('src/core/adapters/codex/generated/')
    expect(contributing).toContain('npm run typecheck')

    const security = fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8')
    expect(security).toContain('read-only')
    expect(security).toContain('PluginSecurityGuard')
    expect(security).toContain('%APPDATA%\\patchbay\\')

    const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8')
    expect(changelog).toContain('## [0.1.0]')
  })
})

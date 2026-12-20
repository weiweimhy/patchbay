import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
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
      resolveUnpackedAsarPath('C:\\workspace\\patchbay\\node_modules\\@lydell\\node-pty\\index.js')
    ).toBe('C:\\workspace\\patchbay\\node_modules\\@lydell\\node-pty\\index.js')
  })

  it('enforces SemVer private package.json & electron-builder.yml native unpack / NSIS safety rules', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
      private: boolean
      license: string
      scripts: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(pkg.private).toBe(true)
    expect(pkg.license).toBe('MIT')
    expect(pkg.devDependencies['electron-builder']).toBeTruthy()
    expect(pkg.scripts['pack:dir']).toContain('electron-builder --win --dir')
    expect(pkg.scripts['pack:dir']).toContain('--publish never')
    expect(pkg.scripts['dist:win']).toContain('electron-builder --win nsis portable')
    expect(pkg.scripts['dist:win']).toContain('--publish never')
    expect(pkg.scripts['dist:win']).toContain('npm run checksums:win')
    expect(pkg.scripts['dist:win']).toContain('npm run checksums:win:verify')
    expect(pkg.scripts['dist:win:nsis']).toContain('--publish never')
    expect(pkg.scripts['dist:win:portable']).toContain('--publish never')
    expect(pkg.scripts['checksums:win']).toContain('generate-sha256sums.ps1')
    expect(pkg.scripts['checksums:win:verify']).toContain('verify-sha256sums.ps1')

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
  it('provides GitHub Actions CI & Windows draft release workflows with fail-fast gates and no duplicate generation', () => {
    const ciYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    expect(ciYml).toContain('runs-on: windows-latest')
    expect(ciYml).toMatch(/^\s+run:\s*npm run lint\s*$/m)
    expect(ciYml).toMatch(/^\s+run:\s*npm run typecheck\s*$/m)
    expect(ciYml).toMatch(/^\s+run:\s*npm run test:run\s*$/m)
    expect(ciYml).toMatch(/^\s+run:\s*npm run build\s*$/m)
    expect(ciYml).toContain('PATCHBAY_REQUIRE_BUILD_ARTIFACTS: "1"')
    expect(ciYml).toContain('npm run test:run -- tests/security-and-build-smoke.test.ts')

    const releaseYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).toContain('runs-on: windows-latest')
    expect(releaseYml).toMatch(/^\s+run:\s*npm run lint\s*$/m)
    expect(releaseYml).toMatch(/^\s+run:\s*npm run typecheck\s*$/m)
    expect(releaseYml).toMatch(/^\s+run:\s*npm run test:run\s*$/m)
    expect(releaseYml).toMatch(/^\s+run:\s*npm run dist:win\s*$/m)
    // dist:win already builds and generates + verifies SHA256SUMS.txt; workflow must not duplicate either
    expect(releaseYml).not.toContain('npm run checksums:win')
    expect(releaseYml).not.toMatch(/^\s+run:\s*npm run build\s*$/m)
    expect(releaseYml).toContain('PATCHBAY_REQUIRE_BUILD_ARTIFACTS: "1"')
    expect(releaseYml).toContain('npm run test:run -- tests/security-and-build-smoke.test.ts')
    expect(releaseYml).toContain('SHA256SUMS.txt')
    expect(releaseYml).toContain('--draft')
    expect(releaseYml).toContain('-draft-$shortSha')

    // Ordering guarantees: tag gate before dist:win; post-build smoke test after dist:win and before upload/release
    const tagGateIdx = releaseYml.indexOf('Validate release tag matches package.json version')
    const lintIdx = releaseYml.search(/^\s+run:\s*npm run lint\s*$/m)
    const typecheckIdx = releaseYml.search(/^\s+run:\s*npm run typecheck\s*$/m)
    const unitTestIdx = releaseYml.search(/^\s+run:\s*npm run test:run\s*$/m)
    const distIdx = releaseYml.search(/^\s+run:\s*npm run dist:win\s*$/m)
    const smokeIdx = releaseYml.indexOf('npm run test:run -- tests/security-and-build-smoke.test.ts')
    const uploadIdx = releaseYml.indexOf('uses: actions/upload-artifact@v4')
    const draftIdx = releaseYml.indexOf('gh release create')
    expect(tagGateIdx).toBeGreaterThan(-1)
    expect(tagGateIdx).toBeLessThan(lintIdx)
    expect(lintIdx).toBeLessThan(typecheckIdx)
    expect(typecheckIdx).toBeLessThan(unitTestIdx)
    expect(unitTestIdx).toBeLessThan(distIdx)
    expect(distIdx).toBeLessThan(smokeIdx)
    expect(smokeIdx).toBeLessThan(uploadIdx)
    expect(uploadIdx).toBeLessThan(draftIdx)
  })

  it('ships complete MIT open-source governance documents aligned with current package version', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
    }
    const license = fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8')
    expect(license).toContain('MIT License')

    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8')
    expect(readme).toContain(`v${pkg.version}`)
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
    expect(changelog).toContain(`## [${pkg.version}]`)

    const coc = fs.readFileSync(path.join(repoRoot, 'CODE_OF_CONDUCT.md'), 'utf8')
    expect(coc).toContain('Contributor Covenant')
  })
})

function resolvePowerShellExe(): string {
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
    encoding: 'utf8',
    windowsHide: true
  })
  return probe.status === 0 ? 'pwsh' : 'powershell'
}

function sha256Hex(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function runPsScript(
  psExe: string,
  scriptRelPath: string,
  args: string[],
  envOverrides?: Record<string, string>
) {
  return spawnSync(
    psExe,
    ['-NoProfile', '-File', path.join(repoRoot, scriptRelPath), ...args],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      env: envOverrides ? { ...process.env, ...envOverrides } : process.env
    }
  )
}

function readCurrentPackageVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    version: string
  }
  return pkg.version
}

function createFakeReleaseFixture(version = readCurrentPackageVersion()) {
  const dir = makeTempDir('patchbay-release-gate-')
  const portableName = `Patchbay-${version}-win-x64-portable.exe`
  const setupName = `Patchbay-${version}-win-x64-setup.exe`
  const portableBytes = Buffer.from(`fake-portable-binary-${version}`, 'utf8')
  const setupBytes = Buffer.from(`fake-setup-binary-${version}`, 'utf8')

  fs.writeFileSync(path.join(dir, portableName), portableBytes)
  fs.writeFileSync(path.join(dir, setupName), setupBytes)
  // Realistic electron-builder sidecar metadata & unpacked subfolder should not trigger false positives
  fs.writeFileSync(path.join(dir, `${setupName}.blockmap`), 'blockmap-data', 'utf8')
  fs.writeFileSync(path.join(dir, 'builder-effective-config.yaml'), 'productName: Patchbay\n', 'utf8')
  const unpackedDir = path.join(dir, 'win-unpacked')
  fs.mkdirSync(unpackedDir, { recursive: true })
  fs.writeFileSync(path.join(unpackedDir, 'Patchbay.exe'), 'unpacked-exe', 'utf8')

  return {
    dir,
    version,
    portableName,
    setupName,
    portableBytes,
    setupBytes,
    manifestPath: path.join(dir, 'SHA256SUMS.txt')
  }
}

describe('Release Gate: SHA256SUMS Generation, Independent Verification & Tag Validation', () => {
  const psExe = resolvePowerShellExe()

  it('generates and independently verifies SHA256SUMS.txt for exact two current-version non-empty EXEs', () => {
    const fixture = createFakeReleaseFixture()

    const gen = runPsScript(psExe, 'scripts/generate-sha256sums.ps1', [
      '-ReleaseDir',
      fixture.dir
    ])
    expect(gen.status, gen.stderr || gen.stdout).toBe(0)
    expect(fs.existsSync(fixture.manifestPath)).toBe(true)

    const rawBytes = fs.readFileSync(fixture.manifestPath)
    // Must be UTF-8 without BOM
    expect(rawBytes.subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
    const expectedManifest =
      `${sha256Hex(fixture.portableBytes)}  ${fixture.portableName}\n` +
      `${sha256Hex(fixture.setupBytes)}  ${fixture.setupName}\n`
    expect(rawBytes.toString('utf8')).toBe(expectedManifest)

    const verify = runPsScript(psExe, 'scripts/verify-sha256sums.ps1', [
      '-ReleaseDir',
      fixture.dir
    ])
    expect(verify.status, verify.stderr || verify.stdout).toBe(0)
  })

  it('rejects missing EXEs, empty (0-byte) EXEs, and mixed/unexpected release binaries', () => {
    // 1. Missing portable EXE
    const missingFixture = createFakeReleaseFixture()
    fs.unlinkSync(path.join(missingFixture.dir, missingFixture.portableName))
    const genMissing = runPsScript(psExe, 'scripts/generate-sha256sums.ps1', [
      '-ReleaseDir',
      missingFixture.dir
    ])
    expect(genMissing.status).not.toBe(0)
    expect(fs.existsSync(missingFixture.manifestPath)).toBe(false)

    // 2. Empty (0-byte) EXE rejected by both generator and verifier (even with matching empty-file SHA256)
    const emptyFixture = createFakeReleaseFixture()
    fs.writeFileSync(path.join(emptyFixture.dir, emptyFixture.setupName), Buffer.alloc(0))
    const genEmpty = runPsScript(psExe, 'scripts/generate-sha256sums.ps1', [
      '-ReleaseDir',
      emptyFixture.dir
    ])
    expect(genEmpty.status).not.toBe(0)

    fs.writeFileSync(
      emptyFixture.manifestPath,
      `${sha256Hex(emptyFixture.portableBytes)}  ${emptyFixture.portableName}\n` +
        `${sha256Hex(Buffer.alloc(0))}  ${emptyFixture.setupName}\n`,
      'utf8'
    )
    const verifyEmpty = runPsScript(psExe, 'scripts/verify-sha256sums.ps1', [
      '-ReleaseDir',
      emptyFixture.dir
    ])
    expect(verifyEmpty.status).not.toBe(0)

    // 3. Mixed old-version EXE rejected by both generator and verifier
    const mixedExeFixture = createFakeReleaseFixture()
    const genValid = runPsScript(psExe, 'scripts/generate-sha256sums.ps1', [
      '-ReleaseDir',
      mixedExeFixture.dir
    ])
    expect(genValid.status).toBe(0)

    fs.writeFileSync(
      path.join(mixedExeFixture.dir, 'Patchbay-0.0.9-win-x64-setup.exe'),
      'stale-old-version'
    )
    const genMixedExe = runPsScript(psExe, 'scripts/generate-sha256sums.ps1', [
      '-ReleaseDir',
      mixedExeFixture.dir
    ])
    expect(genMixedExe.status).not.toBe(0)
    const verifyMixedExe = runPsScript(psExe, 'scripts/verify-sha256sums.ps1', [
      '-ReleaseDir',
      mixedExeFixture.dir
    ])
    expect(verifyMixedExe.status).not.toBe(0)

    // 4. Mixed .zip / .msi binary rejected by both generator and verifier
    const mixedZipFixture = createFakeReleaseFixture()
    expect(
      runPsScript(psExe, 'scripts/generate-sha256sums.ps1', ['-ReleaseDir', mixedZipFixture.dir]).status
    ).toBe(0)
    fs.writeFileSync(
      path.join(mixedZipFixture.dir, `Patchbay-${mixedZipFixture.version}-win-x64.zip`),
      'unexpected-zip'
    )
    expect(
      runPsScript(psExe, 'scripts/generate-sha256sums.ps1', ['-ReleaseDir', mixedZipFixture.dir]).status
    ).not.toBe(0)
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', mixedZipFixture.dir]).status
    ).not.toBe(0)
  })

  it('rejects duplicate entries, missing manifest lines, unexpected manifest entries, tampering, and malformed manifests', () => {
    const fixture = createFakeReleaseFixture()
    expect(
      runPsScript(psExe, 'scripts/generate-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).toBe(0)
    const validManifest = fs.readFileSync(fixture.manifestPath, 'utf8')
    const [portableLine, setupLine] = validManifest.trim().split('\n')

    // 1. Duplicate exact entry
    fs.writeFileSync(
      fixture.manifestPath,
      `${portableLine}\n${setupLine}\n${setupLine}\n`,
      'utf8'
    )
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)

    // 2. Duplicate case-variant entry
    fs.writeFileSync(
      fixture.manifestPath,
      `${portableLine}\n${setupLine}\n${setupLine.replace('Patchbay', 'patchbay')}\n`,
      'utf8'
    )
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)

    // 3. Missing one manifest line
    fs.writeFileSync(fixture.manifestPath, `${portableLine}\n`, 'utf8')
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)

    // 4. Extra unexpected entry in manifest
    fs.writeFileSync(
      fixture.manifestPath,
      `${portableLine}\n${setupLine}\n${sha256Hex('extra')}  extra.exe\n`,
      'utf8'
    )
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)

    // 5. Tampered hash in manifest
    const flippedHashChar = portableLine.startsWith('0') ? '1' : '0'
    fs.writeFileSync(
      fixture.manifestPath,
      `${flippedHashChar}${portableLine.slice(1)}\n${setupLine}\n`,
      'utf8'
    )
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)

    // 6. Malformed spacing / BOM in manifest
    fs.writeFileSync(fixture.manifestPath, validManifest.replace('  ', ' '), 'utf8')
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)
    fs.writeFileSync(
      fixture.manifestPath,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validManifest, 'utf8')])
    )
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)

    // 7. Restore valid manifest, then tamper EXE bytes on disk -> must fail independent recomputation
    fs.writeFileSync(fixture.manifestPath, validManifest, 'utf8')
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).toBe(0)
    fs.appendFileSync(path.join(fixture.dir, fixture.portableName), 'X')
    expect(
      runPsScript(psExe, 'scripts/verify-sha256sums.ps1', ['-ReleaseDir', fixture.dir]).status
    ).not.toBe(0)
  })

  it('enforces release.yml pre-packaging tag gate for push tags and explicit manual tags while allowing manual no-tag drafts', () => {
    const releaseYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    const match = releaseYml.match(
      /- name: Validate release tag matches package\.json version[\s\S]*?run: \|\r?\n([\s\S]*?)\r?\n\r?\n\s+- name: Setup Node\.js/
    )
    expect(match, 'Failed to extract tag validation PowerShell block from release.yml').toBeTruthy()
    const tagGateScript = match![1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^ {10}/, ''))
      .join('\n')

    const tempDir = makeTempDir('patchbay-tag-gate-')
    const scriptPath = path.join(tempDir, 'tag-gate.ps1')
    fs.writeFileSync(scriptPath, tagGateScript, 'utf8')

    const runTagGate = (env: Record<string, string>) => {
      const outputFile = path.join(tempDir, `github-output-${crypto.randomUUID()}.txt`)
      const result = spawnSync(psExe, ['-NoProfile', '-File', scriptPath], {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: '',
          GITHUB_REF: '',
          GITHUB_REF_NAME: '',
          INPUT_RELEASE_TAG: '',
          GITHUB_OUTPUT: outputFile,
          ...env
        }
      })
      const output = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : ''
      return { result, output }
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
    }
    const ver = pkg.version
    const matchingTag = `v${ver}`
    const wrongCaseTag = `V${ver}`

    // Push matching tag v<pkg.version> -> pass
    const pushOk = runTagGate({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: `refs/tags/${matchingTag}`,
      GITHUB_REF_NAME: matchingTag
    })
    expect(pushOk.result.status, pushOk.result.stderr || pushOk.result.stdout).toBe(0)
    expect(pushOk.output).toContain(`version=${ver}`)
    expect(pushOk.output).toContain(`expected_tag=${matchingTag}`)

    // Push mismatched tag v99.99.99 -> fail
    const pushMismatch = runTagGate({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/tags/v99.99.99',
      GITHUB_REF_NAME: 'v99.99.99'
    })
    expect(pushMismatch.result.status).not.toBe(0)

    // Push wrong-case tag V<pkg.version> -> fail
    const pushWrongCase = runTagGate({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: `refs/tags/${wrongCaseTag}`,
      GITHUB_REF_NAME: wrongCaseTag
    })
    expect(pushWrongCase.result.status).not.toBe(0)

    // Manual dispatch with explicit matching release_tag -> pass
    const manualExplicitOk = runTagGate({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_NAME: 'main',
      INPUT_RELEASE_TAG: matchingTag
    })
    expect(
      manualExplicitOk.result.status,
      manualExplicitOk.result.stderr || manualExplicitOk.result.stdout
    ).toBe(0)

    // Manual dispatch with explicit mismatched release_tag -> fail
    const manualExplicitMismatch = runTagGate({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_NAME: 'main',
      INPUT_RELEASE_TAG: `${matchingTag}-rc1`
    })
    expect(manualExplicitMismatch.result.status).not.toBe(0)

    // Manual dispatch without release_tag -> pass (preserves manual no-tag draft)
    const manualNoTag = runTagGate({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_NAME: 'main',
      INPUT_RELEASE_TAG: ''
    })
    expect(manualNoTag.result.status, manualNoTag.result.stderr || manualNoTag.result.stdout).toBe(0)
    expect(manualNoTag.output).toContain(`version=${ver}`)
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveTrustedExecutable } from '../../utils/resolveExecutable'

export type WorkBuddyCliVariant = 'standalone' | 'desktop-lite-wb'

export type WorkBuddyCliSource =
  | 'settings'
  | 'env'
  | 'path'
  | 'standard-dir'
  | 'desktop-bundled'

export interface WorkBuddyLaunchSpec {
  /** Executable path or command to spawn directly (shell: false). */
  command: string
  /** Leading arguments before CLI flags (e.g. `[entryScript]` when launched via node). */
  argsPrefix: string[]
  /** ACP stdio startup flags for this variant. */
  acpArgs: string[]
  /** Fast version check flags. */
  versionArgs: string[]
  /** Additional process environment variables required by this CLI variant. */
  env: Record<string, string>
  /** Human-readable resolved entry/executable path shown in UI and diagnostics. */
  displayPath: string
  /** Whether the resolved CLI is a full standalone install or WorkBuddy Desktop's lite-wb bundle. */
  variant: WorkBuddyCliVariant
  /** Discovery source priority bucket. */
  source: WorkBuddyCliSource
}

export interface WorkBuddyLocatorDeps {
  customPath?: string | null
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  cwd?: string
  existsSync?: (targetPath: string) => boolean
  statSync?: (targetPath: string) => { isFile(): boolean; isDirectory(): boolean } | null
  readdirSync?: (dirPath: string) => string[]
  readFileHead?: (filePath: string, maxBytes: number) => Buffer | null
  resolveExecutable?: (cmd: string) => { command: string; argsPrefix: string[]; resolvedPath: string }
  execPath?: string
}

function defaultStatSync(targetPath: string): { isFile(): boolean; isDirectory(): boolean } | null {
  try {
    return fs.statSync(targetPath)
  } catch {
    return null
  }
}

function defaultReaddirSync(dirPath: string): string[] {
  try {
    return fs.readdirSync(dirPath)
  } catch {
    return []
  }
}

function defaultReadFileHead(filePath: string, maxBytes = 128): Buffer | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
    return bytesRead > 0 ? buf.subarray(0, bytesRead) : null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close failure
      }
    }
  }
}

function getPlatformPathApi(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function isBareCommandName(candidate: string): boolean {
  return !/[\\/]/.test(candidate) && !/^[a-zA-Z]:/.test(candidate)
}

function resolveCandidatePathForPlatform(
  candidate: string,
  platform: NodeJS.Platform,
  cwd: string
): string {
  const pApi = getPlatformPathApi(platform)
  if (pApi.isAbsolute(candidate)) {
    return pApi.normalize(candidate)
  }
  return pApi.resolve(cwd, candidate)
}

function hasNodeShebang(head: Buffer | null): boolean {
  if (!head || head.length < 2) return false
  // Must start with "#!" (excludes ELF/Mach-O/PE native binaries)
  if (head[0] !== 0x23 || head[1] !== 0x21) return false
  const text = head.toString('utf8')
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  return /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?(?:[^\r\n]*\s+)?node\b|[^\r\n]*\/node(?:\s|$))/i.test(
    firstLine
  )
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a
    .replace(/^v/i, '')
    .split(/[^\d]+/)
    .filter(Boolean)
    .map((n) => Number.parseInt(n, 10))
  const pb = b
    .replace(/^v/i, '')
    .split(/[^\d]+/)
    .filter(Boolean)
    .map((n) => Number.parseInt(n, 10))
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const va = Number.isFinite(pa[i]) ? pa[i]! : 0
    const vb = Number.isFinite(pb[i]) ? pb[i]! : 0
    if (va !== vb) return vb - va
  }
  return b.localeCompare(a)
}

function detectVariantFromEntryPath(
  entryPath: string,
  existsSync: (p: string) => boolean,
  platform: NodeJS.Platform
): WorkBuddyCliVariant {
  const pApi = getPlatformPathApi(platform)
  const normalized = pApi.normalize(entryPath)
  const parentDir = pApi.dirname(normalized)
  const rootDir =
    pApi.basename(parentDir).toLowerCase() === 'bin' ? pApi.dirname(parentDir) : parentDir
  const distDir = pApi.join(rootDir, 'dist')
  const hasLiteWb = existsSync(pApi.join(distDir, 'codebuddy-lite-wb.mjs'))
  const hasHeadless =
    existsSync(pApi.join(distDir, 'codebuddy-headless.js')) ||
    existsSync(pApi.join(distDir, 'codebuddy.js'))
  if (hasLiteWb && !hasHeadless) {
    return 'desktop-lite-wb'
  }
  return 'standalone'
}

function isNodeScriptEntry(
  filePath: string,
  platform: NodeJS.Platform,
  variant: WorkBuddyCliVariant,
  readFileHead: (p: string, maxBytes: number) => Buffer | null
): boolean {
  const pApi = getPlatformPathApi(platform)
  const ext = pApi.extname(filePath).toLowerCase()
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return true
  if (variant === 'desktop-lite-wb') return true
  if (ext === '') {
    if (platform === 'win32') {
      const base = pApi.basename(filePath).toLowerCase()
      return base === 'codebuddy' || base === 'cbc' || base === 'codebuddy-code'
    }
    // On POSIX, native Mach-O/ELF binaries and #!/bin/sh wrappers MUST be executed directly;
    // only wrap with Node when the file header explicitly declares a Node shebang.
    return hasNodeShebang(readFileHead(filePath, 128))
  }
  return false
}

function resolvePosixCommandOnPath(
  cmd: string,
  env: NodeJS.ProcessEnv,
  statSync: (p: string) => { isFile(): boolean; isDirectory(): boolean } | null
): string | null {
  const pathEnv = env.PATH || ''
  for (const dir of pathEnv.split(':')) {
    const cleanDir = dir.trim()
    if (!cleanDir) continue
    const candidate = path.posix.join(cleanDir, cmd)
    const st = statSync(candidate)
    if (!st?.isFile()) continue
    try {
      // When using real fs (defaultStatSync), verify execute permission bit on POSIX
      if (statSync === defaultStatSync) {
        fs.accessSync(candidate, fs.constants.X_OK)
      }
      return candidate
    } catch {
      continue
    }
  }
  return null
}

function resolveCommandOnPlatform(
  cmd: string,
  deps: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    statSync: (p: string) => { isFile(): boolean; isDirectory(): boolean } | null
    resolveExec: (c: string) => { command: string; argsPrefix: string[]; resolvedPath: string }
    hasCustomResolver: boolean
  }
): { command: string; argsPrefix: string[]; resolvedPath: string } | null {
  if (deps.platform !== 'win32' && !deps.hasCustomResolver && !cmd.includes('/')) {
    const found = resolvePosixCommandOnPath(cmd, deps.env, deps.statSync)
    if (!found) return null
    return { command: found, argsPrefix: [], resolvedPath: found }
  }
  try {
    return deps.resolveExec(cmd)
  } catch {
    return null
  }
}

function resolveNodeRuntime(
  deps: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    statSync: (p: string) => { isFile(): boolean; isDirectory(): boolean } | null
    resolveExec: (cmd: string) => { command: string; argsPrefix: string[]; resolvedPath: string }
    hasCustomResolver: boolean
    execPath: string
  }
): { command: string; env: Record<string, string> } {
  const resolved = resolveCommandOnPlatform('node', deps)
  if (resolved?.command) {
    return { command: resolved.command, env: {} }
  }
  const baseName = path.basename(deps.execPath).toLowerCase()
  const isNodeBinary = baseName === 'node' || baseName === 'node.exe'
  return {
    command: deps.execPath,
    env: isNodeBinary ? {} : { ELECTRON_RUN_AS_NODE: '1' }
  }
}

function buildLaunchSpecForCandidate(
  candidatePath: string,
  source: WorkBuddyCliSource,
  deps: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    cwd: string
    existsSync: (p: string) => boolean
    statSync: (p: string) => { isFile(): boolean; isDirectory(): boolean } | null
    readdirSync: (d: string) => string[]
    readFileHead: (p: string, maxBytes: number) => Buffer | null
    resolveExec: (cmd: string) => { command: string; argsPrefix: string[]; resolvedPath: string }
    hasCustomResolver: boolean
    execPath: string
  }
): WorkBuddyLaunchSpec | null {
  const trimmed = candidatePath.trim().replace(/^"+|"+$/g, '')
  if (!trimmed) return null

  const pApi = getPlatformPathApi(deps.platform)
  const bareCommand = isBareCommandName(trimmed)

  let command: string
  let argsPrefix: string[] = []
  let displayPath: string
  let extraNodeEnv: Record<string, string> = {}
  let scriptEntryForVariant: string | null = null
  let preDetectedVariant: WorkBuddyCliVariant | null = null

  if (source === 'path' || bareCommand) {
    // Bare command names MUST resolve strictly from trusted PATH, NEVER from host cwd.
    const resolved = resolveCommandOnPlatform(trimmed, deps)
    if (!resolved) return null
    command = resolved.command
    argsPrefix = resolved.argsPrefix
    displayPath = resolved.resolvedPath || resolved.command
    scriptEntryForVariant = resolved.argsPrefix[0] ?? displayPath

    // On POSIX, unify PATH-discovered Node shebang scripts with customPath so GUI Electron
    // launches with minimal PATH still fall back to ELECTRON_RUN_AS_NODE=1 when `node` is absent.
    if (
      deps.platform !== 'win32' &&
      argsPrefix.length === 0 &&
      displayPath &&
      hasNodeShebang(deps.readFileHead(displayPath, 128))
    ) {
      const nodeRt = resolveNodeRuntime(deps)
      command = nodeRt.command
      argsPrefix = [displayPath]
      extraNodeEnv = nodeRt.env
      scriptEntryForVariant = displayPath
    }
  } else {
    // Normalize and absolutize every path candidate before stat/execution so spawning with
    // a different project cwd can never execute a same-named script inside an untrusted repo.
    const absoluteCandidate = resolveCandidatePathForPlatform(trimmed, deps.platform, deps.cwd)
    const stat = deps.statSync(absoluteCandidate)
    if (stat?.isDirectory()) {
      const nested = findEntryInsideDirectory(
        absoluteCandidate,
        deps.existsSync,
        deps.readdirSync,
        deps.platform
      )
      if (!nested) return null
      return buildLaunchSpecForCandidate(nested, source, deps)
    }
    if (!stat?.isFile()) {
      return null
    }

    const ext = pApi.extname(absoluteCandidate).toLowerCase()
    if (ext === '.cmd' || ext === '.bat') {
      try {
        const unwrapped = deps.resolveExec(absoluteCandidate)
        command = unwrapped.command
        argsPrefix = unwrapped.argsPrefix.map((arg, idx) =>
          idx === 0 && !isBareCommandName(arg)
            ? resolveCandidatePathForPlatform(arg, deps.platform, deps.cwd)
            : arg
        )
        displayPath = unwrapped.resolvedPath || absoluteCandidate
        scriptEntryForVariant = argsPrefix[0] ?? displayPath
      } catch {
        return null
      }
    } else {
      const detectedVariant = !/\.exe$/i.test(absoluteCandidate)
        ? detectVariantFromEntryPath(absoluteCandidate, deps.existsSync, deps.platform)
        : 'standalone'
      preDetectedVariant = detectedVariant

      if (isNodeScriptEntry(absoluteCandidate, deps.platform, detectedVariant, deps.readFileHead)) {
        const nodeRt = resolveNodeRuntime(deps)
        command = nodeRt.command
        argsPrefix = [absoluteCandidate]
        displayPath = absoluteCandidate
        extraNodeEnv = nodeRt.env
        scriptEntryForVariant = absoluteCandidate
      } else {
        command = absoluteCandidate
        argsPrefix = []
        displayPath = absoluteCandidate
        scriptEntryForVariant = absoluteCandidate
      }
    }
  }

  const variant: WorkBuddyCliVariant =
    preDetectedVariant ??
    (scriptEntryForVariant && !/\.exe$/i.test(scriptEntryForVariant)
      ? detectVariantFromEntryPath(scriptEntryForVariant, deps.existsSync, deps.platform)
      : 'standalone')

  const env: Record<string, string> = {
    CODEBUDDY_SKIP_GIT_BASH_CHECK: '1',
    ...extraNodeEnv,
    ...(variant === 'desktop-lite-wb' ? { CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1' } : {})
  }

  // Note: for desktop-lite-wb we intentionally omit `--auth none` so the embedded
  // local HTTP sidecar stays password-protected while ACP communicates over stdio.
  const acpArgs =
    variant === 'desktop-lite-wb'
      ? ['--serve', '--acp', '--acp-transport', 'stdio', '--port', '0']
      : ['--acp', '--acp-transport', 'stdio']

  return {
    command,
    argsPrefix,
    acpArgs,
    versionArgs: ['--version'],
    env,
    displayPath,
    variant,
    source
  }
}

function findEntryInsideDirectory(
  dirPath: string,
  existsSync: (p: string) => boolean,
  readdirSync: (d: string) => string[],
  platform: NodeJS.Platform = process.platform
): string | null {
  const pApi = getPlatformPathApi(platform)
  const directCandidates = [
    pApi.join(dirPath, 'codebuddy.exe'),
    pApi.join(dirPath, 'codebuddy.cmd'),
    pApi.join(dirPath, 'bin', 'codebuddy.exe'),
    pApi.join(dirPath, 'bin', 'codebuddy.cmd'),
    pApi.join(dirPath, 'bin', 'codebuddy'),
    pApi.join(dirPath, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
    pApi.join(dirPath, 'cli', 'bin', 'codebuddy')
  ]
  for (const candidate of directCandidates) {
    if (existsSync(candidate)) return candidate
  }

  // Check WorkBuddyAI/versions/<semver>/resources/app.asar.unpacked/cli/bin/codebuddy
  const versionsDir = pApi.join(dirPath, 'versions')
  if (existsSync(versionsDir)) {
    const versionEntries = readdirSync(versionsDir)
      .filter((name) => !name.startsWith('.') && /^\d/.test(name))
      .sort(compareSemverDesc)
    for (const ver of versionEntries) {
      const bundled = pApi.join(
        versionsDir,
        ver,
        'resources',
        'app.asar.unpacked',
        'cli',
        'bin',
        'codebuddy'
      )
      if (existsSync(bundled)) return bundled
    }
  }

  return null
}

function collectStandardStandaloneCandidates(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  readdirSync: (d: string) => string[]
): string[] {
  const pApi = getPlatformPathApi(platform)
  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || pApi.join(homeDir, 'AppData', 'Local')
    const appData = env.APPDATA || pApi.join(homeDir, 'AppData', 'Roaming')
    candidates.push(
      pApi.join(localAppData, 'codebuddy', 'bin', 'codebuddy.exe'),
      pApi.join(localAppData, 'codebuddy', 'bin', 'codebuddy.cmd'),
      pApi.join(homeDir, '.local', 'bin', 'codebuddy.exe'),
      pApi.join(homeDir, '.local', 'bin', 'codebuddy.cmd'),
      pApi.join(homeDir, '.local', 'bin', 'cbc.exe'),
      pApi.join(homeDir, '.local', 'bin', 'cbc.cmd'),
      pApi.join(appData, 'npm', 'codebuddy.cmd'),
      pApi.join(appData, 'npm', 'cbc.cmd'),
      pApi.join(appData, 'npm', 'codebuddy-code.cmd')
    )
    const wbNodeVersions = pApi.join(homeDir, '.workbuddy', 'binaries', 'node', 'versions')
    for (const ver of readdirSync(wbNodeVersions).sort(compareSemverDesc)) {
      candidates.push(
        pApi.join(wbNodeVersions, ver, 'codebuddy.cmd'),
        pApi.join(wbNodeVersions, ver, 'codebuddy.exe')
      )
    }
  } else {
    candidates.push(
      pApi.join(homeDir, '.local', 'bin', 'codebuddy'),
      pApi.join(homeDir, '.local', 'bin', 'cbc'),
      '/usr/local/bin/codebuddy',
      '/opt/homebrew/bin/codebuddy'
    )
  }
  return candidates
}

function collectDesktopBundledRoots(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv
): string[] {
  const pApi = getPlatformPathApi(platform)
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || pApi.join(homeDir, 'AppData', 'Local')
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    return [
      pApi.join(localAppData, 'Programs', 'WorkBuddyAI'),
      pApi.join(localAppData, 'Programs', 'WorkBuddy'),
      pApi.join(localAppData, 'WorkBuddyAI'),
      pApi.join(programFiles, 'WorkBuddyAI'),
      pApi.join(programFilesX86, 'WorkBuddyAI')
    ]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/WorkBuddy AI.app/Contents',
      '/Applications/WorkBuddy.app/Contents',
      pApi.join(homeDir, 'Applications', 'WorkBuddy AI.app', 'Contents')
    ]
  }
  return ['/opt/WorkBuddyAI', pApi.join(homeDir, '.local', 'share', 'WorkBuddyAI')]
}

/**
 * Resolves the WorkBuddy / CodeBuddy CLI executable with strict priority:
 * 1. Explicit `settings.workbuddyPath` (strict fail-fast when configured)
 * 2. Environment overrides (`PATCHBAY_WORKBUDDY_BIN`, `CROSS_AGENT_WORKBUDDY_BIN`)
 * 3. System `PATH` (`codebuddy`, `cbc`, `codebuddy-code`)
 * 4. Standard standalone install directories
 * 5. Bundled CLI inside WorkBuddy Desktop installation (`lite-wb` fallback)
 */
export function resolveWorkBuddyCli(deps: WorkBuddyLocatorDeps = {}): WorkBuddyLaunchSpec | null {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const homeDir = deps.homeDir ?? os.homedir()
  const cwd = deps.cwd ?? process.cwd()
  const existsSync = deps.existsSync ?? fs.existsSync
  const statSync = deps.statSync ?? defaultStatSync
  const readdirSync = deps.readdirSync ?? defaultReaddirSync
  const readFileHead = deps.readFileHead ?? defaultReadFileHead
  const resolveExec = deps.resolveExecutable ?? resolveTrustedExecutable
  const hasCustomResolver = typeof deps.resolveExecutable === 'function'
  const execPath = deps.execPath ?? process.execPath
  const commonDeps = {
    platform,
    env,
    cwd,
    existsSync,
    statSync,
    readdirSync,
    readFileHead,
    resolveExec,
    hasCustomResolver,
    execPath
  }

  // 1. Settings override (explicit user configuration): fail-fast, never silently fall back
  if (deps.customPath && deps.customPath.trim()) {
    return buildLaunchSpecForCandidate(deps.customPath, 'settings', commonDeps)
  }

  // 2. Environment variable overrides
  for (const envKey of ['PATCHBAY_WORKBUDDY_BIN', 'CROSS_AGENT_WORKBUDDY_BIN'] as const) {
    const envVal = env[envKey]
    if (typeof envVal === 'string' && envVal.trim()) {
      const fromEnv = buildLaunchSpecForCandidate(envVal, 'env', commonDeps)
      if (fromEnv) return fromEnv
    }
  }

  // 3. System PATH standalone CLI
  for (const cmd of ['codebuddy', 'cbc', 'codebuddy-code'] as const) {
    const fromPath = buildLaunchSpecForCandidate(cmd, 'path', commonDeps)
    if (fromPath) return fromPath
  }

  // 4. Standard standalone install directories
  for (const candidate of collectStandardStandaloneCandidates(platform, homeDir, env, readdirSync)) {
    if (!existsSync(candidate)) continue
    const fromStd = buildLaunchSpecForCandidate(candidate, 'standard-dir', commonDeps)
    if (fromStd) return fromStd
  }

  // 5. WorkBuddy Desktop bundled CLI fallback
  for (const root of collectDesktopBundledRoots(platform, homeDir, env)) {
    if (!existsSync(root)) continue
    const entry = findEntryInsideDirectory(root, existsSync, readdirSync, platform)
    if (!entry) continue
    const fromDesktop = buildLaunchSpecForCandidate(entry, 'desktop-bundled', commonDeps)
    if (fromDesktop) return fromDesktop
  }

  return null
}

/**
 * Maps Patchbay's UnifiedMode to WorkBuddy / CodeBuddy ACP mode IDs.
 */
export function mapModeToWorkBuddyAcp(
  mode: 'read-only' | 'approve-edits' | 'auto' | 'turbo',
  availableModes?: string[]
): string {
  const has = (id: string): boolean => !availableModes || availableModes.length === 0 || availableModes.includes(id)
  switch (mode) {
    case 'read-only':
      return 'plan'
    case 'approve-edits':
      return 'default'
    case 'auto':
      if (has('auto')) return 'auto'
      if (has('acceptEdits')) return 'acceptEdits'
      return 'default'
    case 'turbo':
      if (has('bypassPermissions')) return 'bypassPermissions'
      if (has('fullAccess')) return 'fullAccess'
      if (has('acceptEdits')) return 'acceptEdits'
      return 'default'
  }
}

export function buildWorkBuddyAcpArgs(
  spec: WorkBuddyLaunchSpec,
  mode: 'read-only' | 'approve-edits' | 'auto' | 'turbo'
): string[] {
  const permissionMode = mapModeToWorkBuddyAcp(mode)
  return [...spec.argsPrefix, ...spec.acpArgs, '--permission-mode', permissionMode]
}

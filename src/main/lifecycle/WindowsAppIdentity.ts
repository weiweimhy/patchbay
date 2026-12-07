import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const APP_DISPLAY_NAME = 'Patchbay'
export const WINDOWS_APP_USER_MODEL_ID = 'dev.patchbay.desktop'

export interface WindowsIdentityFsOps {
  existsSync: (filePath: string) => boolean
  readFileSync: (filePath: string) => Buffer
  mkdirSync: (dirPath: string, options: { recursive: boolean }) => void
  writeFileSync: (filePath: string, data: Buffer) => void
}

export interface EnsureWindowsToastIdentityOptions {
  appUserModelId?: string
  displayName?: string
  sourceIconPath?: string
  targetIconPath?: string
  platform?: NodeJS.Platform
  fsOps?: WindowsIdentityFsOps
  runReg?: (args: string[]) => string
}

export interface EnsureWindowsToastIdentityResult {
  appUserModelId: string
  displayName: string
  iconPath: string | undefined
  registryUpdated: boolean
}

const DEFAULT_FS_OPS: WindowsIdentityFsOps = {
  existsSync: (p) => fs.existsSync(p),
  readFileSync: (p) => fs.readFileSync(p),
  mkdirSync: (p, opts) => {
    fs.mkdirSync(p, opts)
  },
  writeFileSync: (p, data) => {
    fs.writeFileSync(p, data)
  }
}

function defaultRunReg(args: string[]): string {
  return execFileSync('reg.exe', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

/**
 * Copies the application icon (which may live inside an ASAR archive when packaged)
 * to a real filesystem path under Patchbay's own appData directory so Windows Shell /
 * ToastNotificationManager can read it via IconUri.
 */
export function materializeNotificationIcon(
  sourceIconPath: string | undefined,
  targetIconPath: string | undefined,
  fsOps: WindowsIdentityFsOps = DEFAULT_FS_OPS
): string | undefined {
  if (!sourceIconPath) return undefined

  let sourceBytes: Buffer
  try {
    if (!fsOps.existsSync(sourceIconPath)) return undefined
    sourceBytes = fsOps.readFileSync(sourceIconPath)
    if (sourceBytes.length === 0) return undefined
  } catch {
    return undefined
  }

  if (!targetIconPath) {
    return sourceIconPath
  }

  try {
    if (fsOps.existsSync(targetIconPath)) {
      const existing = fsOps.readFileSync(targetIconPath)
      if (existing.equals(sourceBytes)) {
        return targetIconPath
      }
    }
    fsOps.mkdirSync(path.dirname(targetIconPath), { recursive: true })
    fsOps.writeFileSync(targetIconPath, sourceBytes)
    return targetIconPath
  } catch {
    return sourceIconPath
  }
}

function parseRegQueryValue(output: string, valueName: string): string | null {
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(`^\\s*${escaped}\\s+REG_\\w+\\s+(.*)$`, 'im')
  const match = output.match(regex)
  return match ? match[1].trim() : null
}

/**
 * Ensures Windows Per-User HKCU AppUserModelId metadata (DisplayName + IconUri) is registered
 * so native Toast notifications display "Patchbay" and the Patchbay icon even in dev mode or
 * portable builds without an NSIS Start Menu shortcut.
 */
export function ensureWindowsToastIdentity(
  options: EnsureWindowsToastIdentityOptions = {}
): EnsureWindowsToastIdentityResult {
  const appUserModelId = options.appUserModelId ?? WINDOWS_APP_USER_MODEL_ID
  const displayName = options.displayName ?? APP_DISPLAY_NAME
  const platform = options.platform ?? process.platform
  const fsOps = options.fsOps ?? DEFAULT_FS_OPS
  const runReg = options.runReg ?? defaultRunReg

  if (platform !== 'win32') {
    return {
      appUserModelId,
      displayName,
      iconPath: options.sourceIconPath,
      registryUpdated: false
    }
  }

  const iconPath = materializeNotificationIcon(
    options.sourceIconPath,
    options.targetIconPath,
    fsOps
  )

  const regKey = `HKCU\\Software\\Classes\\AppUserModelId\\${appUserModelId}`
  let currentOutput = ''
  try {
    currentOutput = runReg(['query', regKey])
  } catch {
    currentOutput = ''
  }

  const desiredEntries: Array<[string, string]> = [
    ['DisplayName', displayName],
    ['IconBackgroundColor', '0']
  ]
  if (iconPath) {
    desiredEntries.push(['IconUri', iconPath])
  }

  let registryUpdated = false
  for (const [name, expected] of desiredEntries) {
    const existing = currentOutput ? parseRegQueryValue(currentOutput, name) : null
    if (existing !== null && existing.toLowerCase() === expected.toLowerCase()) {
      continue
    }
    try {
      runReg(['add', regKey, '/v', name, '/t', 'REG_SZ', '/d', expected, '/f'])
      registryUpdated = true
    } catch {
      // Never block desktop startup if HKCU registry write is restricted
    }
  }

  return {
    appUserModelId,
    displayName,
    iconPath,
    registryUpdated
  }
}

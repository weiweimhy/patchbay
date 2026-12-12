import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DEFAULT_REG_TIMEOUT_MS = 3_000

export const APP_DISPLAY_NAME = 'Patchbay'
export const WINDOWS_APP_USER_MODEL_ID = 'dev.patchbay.desktop'

export interface WindowsIdentityFsOps {
  existsSync: (filePath: string) => boolean
  readFileSync: (filePath: string) => Buffer
  mkdirSync: (dirPath: string, options: { recursive: boolean }) => void
  writeFileSync: (filePath: string, data: Buffer) => void
  unlinkSync?: (filePath: string) => void
}

export interface WindowsShortcutDetails {
  target?: string
  appUserModelId?: string
  icon?: string
}

export interface CleanupStaleElectronShortcutOptions {
  appDataDir?: string
  appUserModelId?: string
  platform?: NodeJS.Platform
  fsOps?: WindowsIdentityFsOps
  readShortcutLink?: (shortcutPath: string) => WindowsShortcutDetails
}

export interface CleanupStaleElectronShortcutResult {
  shortcutPath: string | undefined
  removed: boolean
  reason: 'non-win32' | 'missing' | 'unreadable' | 'foreign-shortcut' | 'removed' | 'unlink-failed'
}

export interface EnsureWindowsToastIdentityOptions {
  appUserModelId?: string
  displayName?: string
  sourceIconPath?: string
  targetIconPath?: string
  platform?: NodeJS.Platform
  fsOps?: WindowsIdentityFsOps
  runReg?: (args: string[]) => string | Promise<string>
  regTimeoutMs?: number
  signal?: AbortSignal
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
  },
  unlinkSync: (p) => {
    fs.unlinkSync(p)
  }
}

async function defaultRunRegAsync(
  args: string[],
  timeoutMs = DEFAULT_REG_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<string> {
  const { stdout } = await execFileAsync('reg.exe', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    signal
  })
  return stdout
}

async function materializeNotificationIconAsync(
  sourceIconPath: string | undefined,
  targetIconPath: string | undefined
): Promise<string | undefined> {
  if (!sourceIconPath) return undefined

  let sourceBytes: Buffer
  try {
    sourceBytes = await fs.promises.readFile(sourceIconPath)
    if (sourceBytes.length === 0) return undefined
  } catch {
    return undefined
  }

  if (!targetIconPath) {
    return sourceIconPath
  }

  try {
    try {
      const existing = await fs.promises.readFile(targetIconPath)
      if (existing.equals(sourceBytes)) {
        return targetIconPath
      }
    } catch {
      // Target does not exist or is unreadable; write fresh copy below
    }
    await fs.promises.mkdir(path.dirname(targetIconPath), { recursive: true })
    await fs.promises.writeFile(targetIconPath, sourceBytes)
    return targetIconPath
  } catch {
    return sourceIconPath
  }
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
export async function ensureWindowsToastIdentity(
  options: EnsureWindowsToastIdentityOptions = {}
): Promise<EnsureWindowsToastIdentityResult> {
  const appUserModelId = options.appUserModelId ?? WINDOWS_APP_USER_MODEL_ID
  const displayName = options.displayName ?? APP_DISPLAY_NAME
  const platform = options.platform ?? process.platform
  const runReg =
    options.runReg ??
    ((args: string[]) =>
      defaultRunRegAsync(args, options.regTimeoutMs ?? DEFAULT_REG_TIMEOUT_MS, options.signal))

  if (platform !== 'win32') {
    return {
      appUserModelId,
      displayName,
      iconPath: options.sourceIconPath,
      registryUpdated: false
    }
  }

  const iconPath = options.fsOps
    ? materializeNotificationIcon(options.sourceIconPath, options.targetIconPath, options.fsOps)
    : await materializeNotificationIconAsync(options.sourceIconPath, options.targetIconPath)

  const regKey = `HKCU\\Software\\Classes\\AppUserModelId\\${appUserModelId}`
  let currentOutput = ''
  try {
    currentOutput = await runReg(['query', regKey])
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
      await runReg(['add', regKey, '/v', name, '/t', 'REG_SZ', '/d', expected, '/f'])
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

/**
 * Removes an auto-generated `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Electron.lnk`
 * shortcut ONLY when it explicitly claims Patchbay's AUMID and targets `electron.exe`.
 *
 * Why: Electron's Windows notification activator can create `Electron.lnk` with an empty
 * icon (`electron.exe,0`) bound to `dev.patchbay.desktop`. Once present, Windows Taskbar
 * matches the AUMID to `Electron.lnk` and overrides `BrowserWindow`'s custom icon with
 * the default Electron atom icon. Toast identity is already registered in HKCU
 * `AppUserModelId\dev.patchbay.desktop` (`DisplayName` + `IconUri`), so removing this
 * stale unbranded shortcut restores the Patchbay taskbar icon without breaking toasts.
 */
export function cleanupStaleElectronStartMenuShortcut(
  options: CleanupStaleElectronShortcutOptions = {}
): CleanupStaleElectronShortcutResult {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32' || !options.appDataDir) {
    return { shortcutPath: undefined, removed: false, reason: 'non-win32' }
  }

  const appUserModelId = options.appUserModelId ?? WINDOWS_APP_USER_MODEL_ID
  const fsOps = options.fsOps ?? DEFAULT_FS_OPS
  const shortcutPath = path.join(
    options.appDataDir,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Electron.lnk'
  )

  if (!fsOps.existsSync(shortcutPath)) {
    return { shortcutPath, removed: false, reason: 'missing' }
  }

  if (!options.readShortcutLink) {
    return { shortcutPath, removed: false, reason: 'unreadable' }
  }

  let details: WindowsShortcutDetails
  try {
    details = options.readShortcutLink(shortcutPath)
  } catch {
    return { shortcutPath, removed: false, reason: 'unreadable' }
  }

  const shortcutAumid = (details.appUserModelId ?? '').trim().toLowerCase()
  const targetBase = path.win32.basename((details.target ?? '').trim()).toLowerCase()
  const isOwnedElectronShortcut =
    shortcutAumid === appUserModelId.toLowerCase() && targetBase === 'electron.exe'

  if (!isOwnedElectronShortcut) {
    return { shortcutPath, removed: false, reason: 'foreign-shortcut' }
  }

  const unlink = fsOps.unlinkSync ?? ((p: string) => fs.unlinkSync(p))
  try {
    unlink(shortcutPath)
    return { shortcutPath, removed: true, reason: 'removed' }
  } catch {
    return { shortcutPath, removed: false, reason: 'unlink-failed' }
  }
}

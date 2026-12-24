import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { AppUpdateInstallOptions, AppUpdateInstallResult } from '@shared/types'
import type { ActiveTaskSummary } from './TrayAndCloseGuard'

export interface LaunchAppUpdatePayload {
  installKind: 'nsis' | 'portable'
  installerPath: string
  targetVersion: string
  installDir: string
  targetExePath: string
  updatesDir: string
  expectedSha256?: string
}

export type SpawnedUpdateHelperLike = Pick<ChildProcess, 'pid' | 'unref'> & {
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface AppUpdateLauncherDeps {
  pid?: number
  now?: () => number
  powershellPath?: string
  spawnFn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ) => SpawnedUpdateHelperLike
}

export function resolveWindowsPowerShellPath(
  systemRoot: string | undefined = process.env.SystemRoot
): string {
  const root = systemRoot && systemRoot.trim() ? systemRoot.trim() : 'C:\\Windows'
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  } catch {
    // fall back to PATH lookup if stat fails
  }
  return 'powershell.exe'
}

/**
 * Generates an ASCII-only Windows PowerShell helper script that waits for the
 * current Patchbay process to exit, then performs either:
 * - NSIS silent in-place upgrade (`/S /D=<installDir>`) + relaunch (falling back to GUI wizard on failure)
 * - Portable in-place exe replacement with rollback backup in `%APPDATA%\patchbay\updates\rollback` + relaunch
 *
 * All dynamic paths are passed via `-File` parameters rather than string interpolation
 * so spaces, Chinese characters, quotes, and `$` signs are handled safely.
 */
export function buildWindowsUpdateScriptContent(): string {
  return [
    'param(',
    '  [Parameter(Mandatory = $true)][ValidateSet("nsis", "portable")][string]$Mode,',
    '  [Parameter(Mandatory = $true)][int]$OldPid,',
    '  [Parameter(Mandatory = $true)][string]$InstallerPath,',
    '  [Parameter(Mandatory = $true)][string]$TargetExePath,',
    '  [Parameter(Mandatory = $true)][string]$InstallDir,',
    '  [Parameter(Mandatory = $true)][string]$RollbackDir,',
    '  [Parameter(Mandatory = $true)][string]$VersionDir',
    ')',
    '',
    '$ErrorActionPreference = "Stop"',
    '',
    '# Wait for the primary Electron process to exit cleanly',
    '$deadline = (Get-Date).AddSeconds(30)',
    'while ((Get-Date) -lt $deadline) {',
    '  $existing = Get-Process -Id $OldPid -ErrorAction SilentlyContinue',
    '  if ($null -eq $existing) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'Start-Sleep -Milliseconds 700',
    '$stillRunning = Get-Process -Id $OldPid -ErrorAction SilentlyContinue',
    '',
    'if ($Mode -eq "nsis") {',
    '  $cleanInstallDir = $InstallDir.TrimEnd("\\")',
    '  # NSIS requires /D= to be the final argument with NO surrounding quotes',
    '  $nsisArgs = "/S /D=$cleanInstallDir"',
    '  $exitCode = -1',
    '  if ($null -eq $stillRunning) {',
    '    try {',
    '      $proc = Start-Process -FilePath $InstallerPath -ArgumentList $nsisArgs -PassThru -Wait',
    '      if ($null -ne $proc) { $exitCode = [int]$proc.ExitCode }',
    '    } catch {',
    '      $exitCode = -1',
    '    }',
    '  }',
    '',
    '  if ($exitCode -eq 0) {',
    '    $launchExe = Join-Path $cleanInstallDir "Patchbay.exe"',
    '    if (-not (Test-Path -LiteralPath $launchExe)) {',
    '      $launchExe = $TargetExePath',
    '    }',
    '    if (Test-Path -LiteralPath $launchExe) {',
    '      try { Start-Process -FilePath $launchExe | Out-Null } catch {}',
    '    }',
    '    try {',
    '      if (Test-Path -LiteralPath $VersionDir) {',
    '        Remove-Item -LiteralPath $VersionDir -Recurse -Force -ErrorAction SilentlyContinue',
    '      }',
    '    } catch {}',
    '  } else {',
    '    # Fallback to interactive NSIS installer when silent upgrade fails (e.g. UAC or busy process)',
    '    try { Start-Process -FilePath $InstallerPath | Out-Null } catch {}',
    '  }',
    '} else {',
    '  if ($null -ne $stillRunning) {',
    '    # Old process failed to exit within timeout; abort replacement safely and keep downloaded artifact',
    '    try {',
    '      if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {',
    '        Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    '      }',
    '    } catch {}',
    '    exit 1',
    '  }',
    '  # Portable mode: wait until the outer portable wrapper releases the exe lock',
    '  $unlocked = $false',
    '  for ($i = 0; $i -lt 40; $i++) {',
    '    try {',
    '      $stream = [System.IO.File]::Open(',
    '        $TargetExePath,',
    '        [System.IO.FileMode]::Open,',
    '        [System.IO.FileAccess]::ReadWrite,',
    '        [System.IO.FileShare]::None',
    '      )',
    '      $stream.Close()',
    '      $unlocked = $true',
    '      break',
    '    } catch {',
    '      Start-Sleep -Milliseconds 250',
    '    }',
    '  }',
    '',
    '  $backupPath = Join-Path $RollbackDir ((Split-Path -Leaf $TargetExePath) + ".bak")',
    '  $stagingPath = "$TargetExePath.patchbay-updating"',
    '  $replaced = $false',
    '',
    '  try {',
    '    [System.IO.Directory]::CreateDirectory($RollbackDir) | Out-Null',
    '    if (Test-Path -LiteralPath $TargetExePath) {',
    '      Copy-Item -LiteralPath $TargetExePath -Destination $backupPath -Force',
    '    }',
    '    Copy-Item -LiteralPath $InstallerPath -Destination $stagingPath -Force',
    '    if (-not $unlocked) {',
    '      Start-Sleep -Milliseconds 1000',
    '    }',
    '    Move-Item -LiteralPath $stagingPath -Destination $TargetExePath -Force',
    '    $replaced = $true',
    '  } catch {',
    '    try {',
    '      if (Test-Path -LiteralPath $stagingPath) {',
    '        Remove-Item -LiteralPath $stagingPath -Force -ErrorAction SilentlyContinue',
    '      }',
    '    } catch {}',
    '    try {',
    '      if ((Test-Path -LiteralPath $backupPath) -and (-not (Test-Path -LiteralPath $TargetExePath))) {',
    '        Copy-Item -LiteralPath $backupPath -Destination $TargetExePath -Force',
    '      }',
    '    } catch {}',
    '  }',
    '',
    '  if ($replaced) {',
    '    try { Start-Process -FilePath $TargetExePath | Out-Null } catch {}',
    '    try {',
    '      if (Test-Path -LiteralPath $VersionDir) {',
    '        Remove-Item -LiteralPath $VersionDir -Recurse -Force -ErrorAction SilentlyContinue',
    '      }',
    '    } catch {}',
    '    try {',
    '      if (Test-Path -LiteralPath $backupPath) {',
    '        Remove-Item -LiteralPath $backupPath -Force -ErrorAction SilentlyContinue',
    '      }',
    '    } catch {}',
    '  } elseif (Test-Path -LiteralPath $TargetExePath) {',
    '    try { Start-Process -FilePath $TargetExePath | Out-Null } catch {}',
    '  }',
    '}',
    '',
    'try {',
    '  if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {',
    '    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    '  }',
    '} catch {}',
    ''
  ].join('\r\n')
}

function cleanupScriptFile(scriptPath: string): void {
  try {
    if (fs.existsSync(scriptPath)) {
      fs.unlinkSync(scriptPath)
    }
  } catch {
    // ignore cleanup failure
  }
}

export async function launchWindowsUpdateHelper(
  payload: LaunchAppUpdatePayload,
  deps: AppUpdateLauncherDeps = {}
): Promise<{ scriptPath: string; helperPid: number | undefined }> {
  const now = deps.now ?? (() => Date.now())
  const pid = deps.pid ?? process.pid
  const powershellExe = deps.powershellPath ?? resolveWindowsPowerShellPath()
  const spawnFn = deps.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))

  fs.mkdirSync(payload.updatesDir, { recursive: true })
  const scriptPath = path.join(payload.updatesDir, `apply-update-${now()}-${pid}.ps1`)
  const rollbackDir = path.join(payload.updatesDir, 'rollback')
  const versionDir = path.dirname(payload.installerPath)

  fs.writeFileSync(scriptPath, buildWindowsUpdateScriptContent(), { encoding: 'utf8' })

  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    scriptPath,
    '-Mode',
    payload.installKind,
    '-OldPid',
    String(pid),
    '-InstallerPath',
    payload.installerPath,
    '-TargetExePath',
    payload.targetExePath,
    '-InstallDir',
    payload.installDir,
    '-RollbackDir',
    rollbackDir,
    '-VersionDir',
    versionDir
  ]

  try {
    const child = spawnFn(powershellExe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })

    if (typeof child.once === 'function') {
      await new Promise<void>((resolve, reject) => {
        const detach = () => {
          child.off?.('spawn', onSpawn)
          child.off?.('error', onError)
          child.removeListener?.('spawn', onSpawn)
          child.removeListener?.('error', onError)
        }
        const onSpawn = () => {
          detach()
          resolve()
        }
        const onError = (err: unknown) => {
          detach()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
        child.once!('spawn', onSpawn)
        child.once!('error', onError)
      })
    }

    if (typeof child.pid !== 'number' || !Number.isFinite(child.pid) || child.pid <= 0) {
      throw new Error('更新辅助进程未能获取有效 PID')
    }

    child.unref()
    return { scriptPath, helperPid: child.pid }
  } catch (err) {
    cleanupScriptFile(scriptPath)
    throw err
  }
}

export interface VerifiedInstallPayload extends LaunchAppUpdatePayload {
  expectedSha256: string
}

export interface AppUpdateInstallCoordinatorDeps {
  getVerifiedInstallPayload: () => VerifiedInstallPayload
  verifyInstallPayloadIntegrity: (payload: VerifiedInstallPayload) => Promise<void>
  markInstalling: () => void
  restoreReadyAfterInstallAbort: (errorMessage?: string | null) => void
  getActiveTaskSummary: () => ActiveTaskSummary
  confirmActiveTasks?: (summary: ActiveTaskSummary) => Promise<boolean>
  confirmRendererClose?: () => Promise<'allow' | 'cancel'>
  launchHelper?: (
    payload: LaunchAppUpdatePayload
  ) => Promise<{ scriptPath: string; helperPid: number | undefined }>
  requestSafeQuit: () => void
  quitDelayMs?: number
  onLaunched?: (info: {
    installKind: 'nsis' | 'portable'
    targetVersion: string
    helperPid: number | null
  }) => void
  onFailed?: (err: unknown) => void
}

/**
 * Coordinates single-flight in-app update installation in the desktop main process:
 * - Prevents concurrent/re-entrant helper launches across multiple windows or pending prompts
 * - Re-checks active tasks (fallback guard), renderer Quick Edit drafts, and on-disk SHA-256
 * - Only triggers app quit after the Windows PowerShell update helper has genuinely spawned
 */
export function createAppUpdateInstallCoordinator(deps: AppUpdateInstallCoordinatorDeps): (
  options?: AppUpdateInstallOptions
) => Promise<AppUpdateInstallResult> {
  const launchHelper = deps.launchHelper ?? ((p) => launchWindowsUpdateHelper(p))
  const quitDelayMs = Math.max(0, deps.quitDelayMs ?? 80)
  let installInFlight = false
  let installStarted = false

  return async (options?: AppUpdateInstallOptions): Promise<AppUpdateInstallResult> => {
    if (installStarted) {
      return { started: true }
    }
    if (installInFlight) {
      return {
        started: false,
        error: '更新安装正在进行中，请勿重复操作'
      }
    }

    installInFlight = true
    let markedInstalling = false
    try {
      // 1. Fail fast before prompting if no verified installer is ready
      deps.getVerifiedInstallPayload()

      // 2. Fallback active-task guard when caller did not already confirm active sessions
      if (options?.confirmedActiveTasks !== true && deps.confirmActiveTasks) {
        const summary = deps.getActiveTaskSummary()
        if (summary.totalActiveCount > 0) {
          const allowed = await deps.confirmActiveTasks(summary)
          if (!allowed) {
            return { started: false }
          }
        }
      }

      // 3. Renderer unsaved Quick Edit draft guard
      if (deps.confirmRendererClose) {
        const decision = await deps.confirmRendererClose()
        if (decision !== 'allow') {
          return { started: false }
        }
      }

      // 4. Re-validate state and on-disk SHA-256 after async confirmations (TOCTOU guard)
      const freshPayload = deps.getVerifiedInstallPayload()
      await deps.verifyInstallPayloadIntegrity(freshPayload)

      deps.markInstalling()
      markedInstalling = true

      const launched = await launchHelper(freshPayload)
      installStarted = true
      deps.onLaunched?.({
        installKind: freshPayload.installKind,
        targetVersion: freshPayload.targetVersion,
        helperPid: launched.helperPid ?? null
      })

      if (quitDelayMs > 0) {
        setTimeout(() => {
          deps.requestSafeQuit()
        }, quitDelayMs)
      } else {
        deps.requestSafeQuit()
      }

      return { started: true }
    } catch (err) {
      const errorMessage = markedInstalling
        ? `启动更新安装程序失败：${err instanceof Error ? err.message : String(err)}`
        : err instanceof Error
          ? err.message
          : String(err)
      if (markedInstalling) {
        deps.restoreReadyAfterInstallAbort(errorMessage)
        deps.onFailed?.(err)
      }
      return { started: false, error: errorMessage }
    } finally {
      if (!installStarted) {
        installInFlight = false
      }
    }
  }
}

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
  logPath?: string
}

export type SpawnedUpdateHelperLike = Pick<ChildProcess, 'pid' | 'unref'> & {
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface AppUpdateLauncherDeps {
  pid?: number
  now?: () => number
  cmdPath?: string
  powershellPath?: string
  spawnFn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ) => SpawnedUpdateHelperLike
}

export function resolveWindowsCmdPath(
  systemRoot: string | undefined = process.env.SystemRoot,
  comSpec: string | undefined = process.env.ComSpec
): string {
  if (comSpec && comSpec.trim()) {
    const trimmed = comSpec.trim()
    try {
      if (fs.existsSync(trimmed)) {
        return trimmed
      }
    } catch {
      // fall through to System32 lookup
    }
  }
  const root = systemRoot && systemRoot.trim() ? systemRoot.trim() : 'C:\\Windows'
  const candidate = path.join(root, 'System32', 'cmd.exe')
  try {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  } catch {
    // fall back to PATH lookup if stat fails
  }
  return 'cmd.exe'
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

export interface WindowsUpdateHelperConfig {
  mode: 'nsis' | 'portable'
  oldPid: number
  installerPath: string
  targetExePath: string
  installDir: string
  rollbackDir: string
  versionDir: string
  targetVersion: string
  logPath: string
}

/**
 * Generates an ASCII-only Windows PowerShell helper script that reads all
 * runtime paths from a UTF-8 JSON config file (`-ConfigPath`), waits for the
 * exiting Patchbay process tree, then performs either:
 * - NSIS silent in-place upgrade (`/S --updated /D=<installDir>`) + post-install
 *   verification + relaunch (falling back to the interactive GUI wizard on failure
 *   or unverified no-op exit such as cancelled per-machine UAC)
 * - Portable in-place exe replacement with rollback backup in
 *   `%APPDATA%\patchbay\updates\rollback` + relaunch
 *
 * Launching PowerShell directly from Node/Electron with `detached: true` on Windows
 * passes `DETACHED_PROCESS` which causes `powershell.exe` / `pwsh.exe` to exit
 * immediately with code 0 without running `-File`. We therefore spawn `cmd.exe`
 * detached (which creates a normal hidden process group for PowerShell) and pass
 * all paths through environment variables and this JSON config file so spaces,
 * Chinese characters, quotes, `&`, `^`, `%`, and `$` signs are handled safely.
 */
export function buildWindowsUpdateScriptContent(): string {
  return [
    'param(',
    '  [Parameter(Mandatory = $true)][string]$ConfigPath',
    ')',
    '',
    '$ErrorActionPreference = "Stop"',
    '',
    '$LogPath = ""',
    'function Write-UpdateLog([string]$Message) {',
    '  if (-not $LogPath) { return }',
    '  try {',
    '    $logDir = Split-Path -Parent $LogPath',
    '    if ($logDir -and (-not (Test-Path -LiteralPath $logDir))) {',
    '      [System.IO.Directory]::CreateDirectory($logDir) | Out-Null',
    '    }',
    '    $ts = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")',
    '    $line = "$ts $Message" + [Environment]::NewLine',
    '    [System.IO.File]::AppendAllText($LogPath, $line, [System.Text.UTF8Encoding]::new($false))',
    '  } catch {}',
    '}',
    '',
    'function Get-FileSignature([string]$FilePath) {',
    '  if (-not $FilePath -or (-not (Test-Path -LiteralPath $FilePath))) { return "" }',
    '  try {',
    '    $item = Get-Item -LiteralPath $FilePath -ErrorAction Stop',
    '    return "$($item.Length):$($item.LastWriteTimeUtc.Ticks)"',
    '  } catch {',
    '    return ""',
    '  }',
    '}',
    '',
    'function Normalize-VersionString([string]$Raw) {',
    '  if (-not $Raw) { return "" }',
    '  $v = $Raw.Trim().TrimStart("v", "V")',
    '  if ($v -match "^(\\d+\\.\\d+\\.\\d+)\\.0$") { return $Matches[1] }',
    '  return $v',
    '}',
    '',
    'function Get-ExeVersionCandidates([string]$ExePath) {',
    '  $versions = @()',
    '  if (-not $ExePath -or (-not (Test-Path -LiteralPath $ExePath))) { return $versions }',
    '  try {',
    '    $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($ExePath)',
    '    if ($vi.ProductVersion) { $versions += (Normalize-VersionString $vi.ProductVersion) }',
    '    if ($vi.FileVersion) { $versions += (Normalize-VersionString $vi.FileVersion) }',
    '  } catch {}',
    '  return $versions',
    '}',
    '',
    'function Get-InstallDirPids([string]$DirPrefix) {',
    '  $pids = @()',
    '  if (-not $DirPrefix) { return $pids }',
    '  try {',
    '    $procs = Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($DirPrefix, [System.StringComparison]::OrdinalIgnoreCase)',
    '    }',
    '    foreach ($p in $procs) {',
    '      if ($p.ProcessId -and ([int]$p.ProcessId -ne $PID)) {',
    '        $pids += [int]$p.ProcessId',
    '      }',
    '    }',
    '  } catch {}',
    '  return $pids',
    '}',
    '',
    'try {',
    '  if (-not (Test-Path -LiteralPath $ConfigPath)) {',
    '    exit 1',
    '  }',
    '  $cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '  $Mode = [string]$cfg.mode',
    '  $OldPid = [int]$cfg.oldPid',
    '  $InstallerPath = [string]$cfg.installerPath',
    '  $TargetExePath = [string]$cfg.targetExePath',
    '  $InstallDir = [string]$cfg.installDir',
    '  $RollbackDir = [string]$cfg.rollbackDir',
    '  $VersionDir = [string]$cfg.versionDir',
    '  $TargetVersion = Normalize-VersionString ([string]$cfg.targetVersion)',
    '  $LogPath = [string]$cfg.logPath',
    '',
    '  Write-UpdateLog "helper.started mode=$Mode oldPid=$OldPid targetVersion=$TargetVersion installDir=$InstallDir"',
    '',
    '  # Wait for the primary Electron process to exit cleanly',
    '  $deadline = (Get-Date).AddSeconds(30)',
    '  while ((Get-Date) -lt $deadline) {',
    '    $existing = Get-Process -Id $OldPid -ErrorAction SilentlyContinue',
    '    if ($null -eq $existing) { break }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  $stillRunning = Get-Process -Id $OldPid -ErrorAction SilentlyContinue',
    '  if ($null -ne $stillRunning) {',
    '    Write-UpdateLog "helper.wait_old_pid_timeout oldPid=$OldPid"',
    '  }',
    '',
    '  if ($Mode -eq "nsis") {',
    '    $cleanInstallDir = $InstallDir.TrimEnd("\\")',
    '    $dirPrefix = "$cleanInstallDir\\"',
    '    if ($null -eq $stillRunning) {',
    '      # Wait for lingering Electron renderer/GPU/utility child processes inside InstallDir',
    '      $childDeadline = (Get-Date).AddSeconds(15)',
    '      while ((Get-Date) -lt $childDeadline) {',
    '        $remaining = @(Get-InstallDirPids $dirPrefix)',
    '        if ($remaining.Count -eq 0) { break }',
    '        Start-Sleep -Milliseconds 250',
    '      }',
    '    }',
    '    Start-Sleep -Milliseconds 500',
    '',
    '    $launchExe = Join-Path $cleanInstallDir "Patchbay.exe"',
    '    if (-not (Test-Path -LiteralPath $launchExe)) {',
    '      $launchExe = $TargetExePath',
    '    }',
    '    $asarPath = Join-Path $cleanInstallDir "resources\\app.asar"',
    '    $beforeExeExists = Test-Path -LiteralPath $launchExe',
    '    $beforeExeSig = Get-FileSignature $launchExe',
    '    $beforeAsarSig = Get-FileSignature $asarPath',
    '',
    '    # NSIS requires /D= to be the final argument with NO surrounding quotes',
    '    $nsisArgs = "/S --updated /D=$cleanInstallDir"',
    '    $exitCode = -1',
    '    if ($null -eq $stillRunning) {',
    '      Write-UpdateLog "nsis.silent.start installer=$InstallerPath args=$nsisArgs"',
    '      try {',
    '        $proc = Start-Process -FilePath $InstallerPath -ArgumentList $nsisArgs -PassThru',
    '        if ($null -ne $proc) {',
    '          $null = $proc.Handle',
    '          $proc.WaitForExit()',
    '          if ($null -ne $proc.ExitCode) {',
    '            $exitCode = [int]$proc.ExitCode',
    '          }',
    '        }',
    '      } catch {',
    '        Write-UpdateLog ("nsis.silent.exception error=" + $_.Exception.Message)',
    '        $exitCode = -1',
    '      }',
    '    }',
    '',
    '    $afterExe = Join-Path $cleanInstallDir "Patchbay.exe"',
    '    if (-not (Test-Path -LiteralPath $afterExe)) {',
    '      $afterExe = $TargetExePath',
    '    }',
    '    $afterExeExists = Test-Path -LiteralPath $afterExe',
    '    $afterExeSig = Get-FileSignature $afterExe',
    '    $afterAsarSig = Get-FileSignature $asarPath',
    '    $afterVersions = @(Get-ExeVersionCandidates $afterExe)',
    '    $versionMatched = ($TargetVersion -ne "") -and ($afterVersions -contains $TargetVersion)',
    '    $binaryChanged = (-not $beforeExeExists -and $afterExeExists) -or ($afterAsarSig -ne "" -and $afterAsarSig -ne $beforeAsarSig) -or ($afterExeSig -ne "" -and $afterExeSig -ne $beforeExeSig)',
    '    $upgraded = ($exitCode -eq 0) -and $afterExeExists -and ($versionMatched -or $binaryChanged)',
    '',
    '    $joinedVersions = $afterVersions -join ","',
    '    Write-UpdateLog "nsis.silent.done exitCode=$exitCode upgraded=$upgraded versionMatched=$versionMatched binaryChanged=$binaryChanged afterVersions=$joinedVersions"',
    '',
    '    if ($upgraded) {',
    '      try {',
    '        if (Test-Path -LiteralPath $VersionDir) {',
    '          Remove-Item -LiteralPath $VersionDir -Recurse -Force -ErrorAction SilentlyContinue',
    '        }',
    '      } catch {}',
    '      try {',
    '        Start-Process -FilePath $afterExe | Out-Null',
    '        Write-UpdateLog "nsis.relaunch.ok exe=$afterExe"',
    '      } catch {',
    '        Write-UpdateLog ("nsis.relaunch.error error=" + $_.Exception.Message)',
    '      }',
    '    } else {',
    '      # Fallback to interactive NSIS installer when silent upgrade fails or made no change (e.g. UAC or busy process)',
    '      Write-UpdateLog "nsis.fallback.interactive installer=$InstallerPath"',
    '      try { Start-Process -FilePath $InstallerPath | Out-Null } catch {',
    '        Write-UpdateLog ("nsis.fallback.error error=" + $_.Exception.Message)',
    '      }',
    '    }',
    '  } elseif ($Mode -eq "portable") {',
    '    if ($null -ne $stillRunning) {',
    '      Write-UpdateLog "portable.abort old_process_still_running"',
    '      exit 1',
    '    }',
    '    Start-Sleep -Milliseconds 500',
    '    # Portable mode: wait up to 30s until the outer portable wrapper finishes cleanup and releases the exe lock',
    '    $unlocked = $false',
    '    for ($i = 0; $i -lt 120; $i++) {',
    '      try {',
    '        $stream = [System.IO.File]::Open(',
    '          $TargetExePath,',
    '          [System.IO.FileMode]::Open,',
    '          [System.IO.FileAccess]::ReadWrite,',
    '          [System.IO.FileShare]::None',
    '        )',
    '        $stream.Close()',
    '        $unlocked = $true',
    '        break',
    '      } catch {',
    '        Start-Sleep -Milliseconds 250',
    '      }',
    '    }',
    '    Write-UpdateLog "portable.lock_check unlocked=$unlocked"',
    '',
    '    $backupPath = Join-Path $RollbackDir ((Split-Path -Leaf $TargetExePath) + ".bak")',
    '    $stagingPath = "$TargetExePath.patchbay-updating"',
    '    $replaced = $false',
    '',
    '    try {',
    '      [System.IO.Directory]::CreateDirectory($RollbackDir) | Out-Null',
    '      if (Test-Path -LiteralPath $TargetExePath) {',
    '        Copy-Item -LiteralPath $TargetExePath -Destination $backupPath -Force',
    '      }',
    '      Copy-Item -LiteralPath $InstallerPath -Destination $stagingPath -Force',
    '      if (-not $unlocked) {',
    '        Start-Sleep -Milliseconds 1000',
    '      }',
    '      Move-Item -LiteralPath $stagingPath -Destination $TargetExePath -Force',
    '      $replaced = $true',
    '      Write-UpdateLog "portable.replace.ok target=$TargetExePath"',
    '    } catch {',
    '      Write-UpdateLog ("portable.replace.error error=" + $_.Exception.Message)',
    '      try {',
    '        if (Test-Path -LiteralPath $stagingPath) {',
    '          Remove-Item -LiteralPath $stagingPath -Force -ErrorAction SilentlyContinue',
    '        }',
    '      } catch {}',
    '      try {',
    '        if ((Test-Path -LiteralPath $backupPath) -and (-not (Test-Path -LiteralPath $TargetExePath))) {',
    '          Copy-Item -LiteralPath $backupPath -Destination $TargetExePath -Force',
    '        }',
    '      } catch {}',
    '    }',
    '',
    '    if ($replaced) {',
    '      try { Start-Process -FilePath $TargetExePath | Out-Null } catch {',
    '        Write-UpdateLog ("portable.relaunch.error error=" + $_.Exception.Message)',
    '      }',
    '      try {',
    '        if (Test-Path -LiteralPath $VersionDir) {',
    '          Remove-Item -LiteralPath $VersionDir -Recurse -Force -ErrorAction SilentlyContinue',
    '        }',
    '      } catch {}',
    '      try {',
    '        if (Test-Path -LiteralPath $backupPath) {',
    '          Remove-Item -LiteralPath $backupPath -Force -ErrorAction SilentlyContinue',
    '        }',
    '      } catch {}',
    '    } elseif (Test-Path -LiteralPath $TargetExePath) {',
    '      Write-UpdateLog "portable.relaunch.fallback_old target=$TargetExePath"',
    '      try { Start-Process -FilePath $TargetExePath | Out-Null } catch {}',
    '    }',
    '  }',
    '} catch {',
    '  Write-UpdateLog ("helper.fatal error=" + $_.Exception.Message)',
    '} finally {',
    '  try {',
    '    if ($ConfigPath -and (Test-Path -LiteralPath $ConfigPath)) {',
    '      Remove-Item -LiteralPath $ConfigPath -Force -ErrorAction SilentlyContinue',
    '    }',
    '  } catch {}',
    '  try {',
    '    if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {',
    '      Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    '    }',
    '  } catch {}',
    '}',
    ''
  ].join('\r\n')
}

function cleanupFileSafe(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // ignore cleanup failure
  }
}

export async function launchWindowsUpdateHelper(
  payload: LaunchAppUpdatePayload,
  deps: AppUpdateLauncherDeps = {}
): Promise<{ scriptPath: string; configPath: string; helperPid: number | undefined }> {
  const now = deps.now ?? (() => Date.now())
  const pid = deps.pid ?? process.pid
  const cmdExe = deps.cmdPath ?? resolveWindowsCmdPath()
  const powershellExe = deps.powershellPath ?? resolveWindowsPowerShellPath()
  const spawnFn = deps.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))

  fs.mkdirSync(payload.updatesDir, { recursive: true })
  const stamp = `${now()}-${pid}`
  const scriptPath = path.join(payload.updatesDir, `apply-update-${stamp}.ps1`)
  const configPath = path.join(payload.updatesDir, `apply-update-${stamp}.json`)
  const rollbackDir = path.join(payload.updatesDir, 'rollback')
  const versionDir = path.dirname(payload.installerPath)
  const logPath = payload.logPath ?? path.join(payload.updatesDir, 'updater.log')

  const config: WindowsUpdateHelperConfig = {
    mode: payload.installKind,
    oldPid: pid,
    installerPath: payload.installerPath,
    targetExePath: payload.targetExePath,
    installDir: payload.installDir,
    rollbackDir,
    versionDir,
    targetVersion: payload.targetVersion,
    logPath
  }

  fs.writeFileSync(scriptPath, buildWindowsUpdateScriptContent(), { encoding: 'utf8' })
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { encoding: 'utf8' })

  // Wrap PowerShell inside detached cmd.exe /d /s /c so libuv's DETACHED_PROCESS
  // flag does not cause powershell.exe to silently exit with code 0 before executing -File.
  // Passing paths via env vars avoids cmd.exe metacharacter parsing (&, ^, %, spaces, Unicode).
  const cmdCommand =
    '"' +
    '"%PATCHBAY_UPDATE_PS_EXE%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%PATCHBAY_UPDATE_PS_SCRIPT%" -ConfigPath "%PATCHBAY_UPDATE_CONFIG_PATH%"' +
    '"'
  const args = ['/d', '/s', '/c', cmdCommand]

  try {
    const child = spawnFn(cmdExe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: {
        ...process.env,
        PATCHBAY_UPDATE_PS_EXE: powershellExe,
        PATCHBAY_UPDATE_PS_SCRIPT: scriptPath,
        PATCHBAY_UPDATE_CONFIG_PATH: configPath
      }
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
    return { scriptPath, configPath, helperPid: child.pid }
  } catch (err) {
    cleanupFileSafe(scriptPath)
    cleanupFileSafe(configPath)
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

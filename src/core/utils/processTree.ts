import { spawn, spawnSync, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

interface TaskkillProcess {
  readonly stdout?: NodeJS.ReadableStream | null
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number | null) => void): unknown
  on(event: 'close', listener: (code: number | null) => void): unknown
  kill(): boolean
}

export interface ProcessTreeKillOptions {
  platform?: NodeJS.Platform
  timeoutMs?: number
  spawnFn?: (command: string, args: string[], options: SpawnOptions) => TaskkillProcess
  spawnSyncFn?: (command: string, args: string[], options: SpawnOptions & { timeout: number }) =>
    { status: number | null; error?: Error }
  /**
   * Optional Windows hook invoked with PIDs belonging to the killed tree rooted at `pid`
   * (excluding Patchbay's own PID/PPID). When supplied without a custom `spawnFn`,
   * `taskkill` stdout is captured so callers can sweep any TOCTOU-escaped grandchildren.
   */
  onKilledPids?: (pids: number[]) => void
}

const MAX_TASKKILL_STDOUT_BYTES = 64 * 1024

function safely(action?: () => void): void {
  try {
    action?.()
  } catch {
    // Cleanup can race with natural process exit.
  }
}

function isKillablePid(pid: number, excluded: ReadonlySet<number>): boolean {
  return Number.isSafeInteger(pid) && pid > 4 && !excluded.has(pid)
}

/**
 * Extracts PIDs belonging to `rootPid`'s process tree from `taskkill /PID <rootPid> /T /F` stdout.
 * Uses pure ASCII `PID <digits>` matching (safe under GBK/OEM/UTF-8 locales) and BFS reachability
 * from `rootPid` while strictly excluding `selfPid`, `selfPpid`, and Windows system PIDs (<= 4).
 */
export function parseTaskkillKilledPids(
  stdout: string,
  rootPid: number,
  selfPid = process.pid,
  selfPpid = process.ppid
): number[] {
  const excluded = new Set<number>([selfPid, selfPpid])
  const lines = stdout.split(/\r?\n/)
  const pairs: Array<[number, number]> = []

  for (const line of lines) {
    if (!line.trim()) continue
    const matches = [...line.matchAll(/\bPID\s*[:=]?\s*(\d+)\b/gi)]
    if (matches.length >= 2) {
      const a = Number(matches[0]![1])
      const b = Number(matches[1]![1])
      if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a > 0 && b > 0) {
        pairs.push([a, b])
      }
    }
  }

  // Detect whether a hypothetical locale prints parent PID before child PID using the root line.
  const reversed = pairs.some(([a, b]) => a === selfPid && b === rootPid)
  const childrenByParent = new Map<number, number[]>()
  for (const [a, b] of pairs) {
    const child = reversed ? b : a
    const parent = reversed ? a : b
    let list = childrenByParent.get(parent)
    if (!list) {
      list = []
      childrenByParent.set(parent, list)
    }
    list.push(child)
  }

  const result = new Set<number>()
  const queue: number[] = []
  if (isKillablePid(rootPid, excluded)) {
    result.add(rootPid)
    queue.push(rootPid)
  }
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const child of childrenByParent.get(cur) ?? []) {
      if (isKillablePid(child, excluded) && !result.has(child)) {
        result.add(child)
        queue.push(child)
      }
    }
  }
  return [...result]
}

function needsTaskkill(pid: number | null | undefined, platform: NodeJS.Platform, fallback?: () => void): pid is number {
  if (pid && Number.isSafeInteger(pid) && pid > 0) {
    if (platform === 'win32') return true
    safely(() => process.kill(-pid, 'SIGTERM'))
  }
  safely(fallback)
  return false
}

export async function terminateProcessTree(
  pid: number | undefined | null,
  fallbackKill?: () => void,
  options: ProcessTreeKillOptions = {}
): Promise<void> {
  if (!needsTaskkill(pid, options.platform ?? process.platform, fallbackKill)) return
  const captureKilledPids = Boolean(options.onKilledPids && !options.spawnFn)
  await new Promise<void>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0

    const finish = (success: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!success) safely(fallbackKill)
      if (options.onKilledPids) {
        const rawOut = captureKilledPids ? Buffer.concat(stdoutChunks).toString('latin1') : ''
        const killedPids = parseTaskkillKilledPids(rawOut, pid)
        safely(() => options.onKilledPids?.(killedPids))
      }
      resolve()
    }
    try {
      const spawnOpts: SpawnOptions = captureKilledPids
        ? {
            cwd: process.env.SystemRoot || 'C:\\Windows',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore']
          }
        : {
            windowsHide: true,
            stdio: 'ignore'
          }
      const killer = (options.spawnFn ?? spawn)('taskkill', ['/PID', String(pid), '/T', '/F'], spawnOpts)
      if (captureKilledPids && killer.stdout) {
        killer.stdout.on('data', (raw: Buffer | string) => {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'latin1')
          if (stdoutBytes >= MAX_TASKKILL_STDOUT_BYTES) return
          const remain = MAX_TASKKILL_STDOUT_BYTES - stdoutBytes
          const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
          stdoutBytes += slice.length
          stdoutChunks.push(slice)
        })
      }
      timer = setTimeout(() => {
        finish(false)
        safely(() => killer.kill())
      }, options.timeoutMs ?? 4000)
      timer.unref?.()
      killer.on('error', () => finish(false))
      if (captureKilledPids) {
        killer.on('close', (code) => finish(code === 0))
      } else {
        killer.on('exit', (code) => finish(code === 0))
      }
    } catch {
      finish(false)
    }
  })
}

export interface WindowsOrphanSweepOptions {
  platform?: NodeJS.Platform
  timeoutMs?: number
  /**
   * Optional exact `KEY=VALUE` environment marker injected into the spawned root child's env
   * (e.g. `PATCHBAY_CMD_TREE_ID=<hex>`). Must match `/^[A-Z0-9_]+=[a-f0-9]{16,64}$/`.
   * Allows catching escaped grandchildren even when an intermediate shell (`cmd.exe`)
   * spawned them and exited before `taskkill` observed it.
   */
  envMarker?: string
}

const SAFE_ENV_MARKER_RE = /^[A-Z0-9_]+=[a-f0-9]{16,64}$/

/**
 * Builds the Windows PowerShell script used by `sweepWindowsOrphanDescendants`.
 *
 * Security invariant (zero PID-reuse false-kill):
 * - NEVER kills a process solely by matching a previously exited PID or dead parent PID.
 * - Requires a cryptographically random `KEY=<hex>` environment marker verified directly in
 *   each target process's live PEB environment block (`HasExactEnvEntry`).
 * - Across retry rounds, caches verified instances by `(ProcessId, CreationDate.Ticks)` so a
 *   reused PID with a newer creation timestamp cannot inherit an old instance's verification.
 * - May expand direct children ONLY from a parent that is STILL ALIVE in the same snapshot,
 *   already verified, and satisfies `child.CreationDate >= parent.CreationDate`.
 */
export function buildWindowsOrphanSweepScript(params: {
  envMarker: string
  spawnedAtMs: number
  selfPid?: number
  selfPpid?: number
}): string | null {
  if (!SAFE_ENV_MARKER_RE.test(params.envMarker)) return null
  const selfPid = params.selfPid ?? process.pid
  const selfPpid = params.selfPpid ?? process.ppid
  const minTimeMs = Math.max(0, Math.floor(params.spawnedAtMs) - 5_000)

  const lines: string[] = [
    `$selfPid = ${selfPid}`,
    `$selfPpid = ${selfPpid}`,
    `$minTime = [DateTimeOffset]::FromUnixTimeMilliseconds(${minTimeMs}).LocalDateTime`,
    `$marker = '${params.envMarker}'`,
    `$verifiedInstances = New-Object 'System.Collections.Generic.HashSet[string]'`,
    `$pebReady = $false`,
    `try {`,
    `  Add-Type -ErrorAction Stop -TypeDefinition @'`,
    `using System;`,
    `using System.Runtime.InteropServices;`,
    `using System.Text;`,
    `public static class PatchbayPebEnvScanner {`,
    `  [StructLayout(LayoutKind.Sequential)] struct PBI {`,
    `    public IntPtr R1, PebBaseAddress, R2, R3, UniqueProcessId, R4;`,
    `  }`,
    `  [StructLayout(LayoutKind.Sequential)] struct MBI64 {`,
    `    public IntPtr BaseAddress, AllocationBase;`,
    `    public uint AllocationProtect, Align1;`,
    `    public IntPtr RegionSize;`,
    `    public uint State, Protect, Type, Align2;`,
    `  }`,
    `  [StructLayout(LayoutKind.Sequential)] struct MBI32 {`,
    `    public IntPtr BaseAddress, AllocationBase;`,
    `    public uint AllocationProtect;`,
    `    public IntPtr RegionSize;`,
    `    public uint State, Protect, Type;`,
    `  }`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);`,
    `  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "VirtualQueryEx")] static extern IntPtr VirtualQueryEx64(IntPtr h, IntPtr addr, out MBI64 mbi, IntPtr len);`,
    `  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "VirtualQueryEx")] static extern IntPtr VirtualQueryEx32(IntPtr h, IntPtr addr, out MBI32 mbi, IntPtr len);`,
    `  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int ret);`,
    `  public static bool HasExactEnvEntry(int pid, string entry) {`,
    `    IntPtr h = OpenProcess(0x0410, false, pid);`,
    `    if (h == IntPtr.Zero) return false;`,
    `    try {`,
    `      PBI pbi = new PBI();`,
    `      int retLen;`,
    `      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(typeof(PBI)), out retLen) != 0) return false;`,
    `      if (pbi.PebBaseAddress == IntPtr.Zero) return false;`,
    `      int ptrSize = IntPtr.Size;`,
    `      byte[] ptrBuf = new byte[ptrSize];`,
    `      IntPtr read;`,
    `      if (!ReadProcessMemory(h, new IntPtr(pbi.PebBaseAddress.ToInt64() + (ptrSize == 8 ? 0x20 : 0x10)), ptrBuf, ptrSize, out read)) return false;`,
    `      long ppAddr = ptrSize == 8 ? BitConverter.ToInt64(ptrBuf, 0) : BitConverter.ToUInt32(ptrBuf, 0);`,
    `      if (ppAddr == 0) return false;`,
    `      if (!ReadProcessMemory(h, new IntPtr(ppAddr + (ptrSize == 8 ? 0x80 : 0x48)), ptrBuf, ptrSize, out read)) return false;`,
    `      long envAddr = ptrSize == 8 ? BitConverter.ToInt64(ptrBuf, 0) : BitConverter.ToUInt32(ptrBuf, 0);`,
    `      if (envAddr == 0) return false;`,
    `      long avail;`,
    `      if (ptrSize == 8) {`,
    `        MBI64 mbi;`,
    `        if (VirtualQueryEx64(h, new IntPtr(envAddr), out mbi, new IntPtr(Marshal.SizeOf(typeof(MBI64)))) == IntPtr.Zero) return false;`,
    `        avail = (mbi.BaseAddress.ToInt64() + mbi.RegionSize.ToInt64()) - envAddr;`,
    `      } else {`,
    `        MBI32 mbi;`,
    `        if (VirtualQueryEx32(h, new IntPtr(envAddr), out mbi, new IntPtr(Marshal.SizeOf(typeof(MBI32)))) == IntPtr.Zero) return false;`,
    `        avail = (mbi.BaseAddress.ToInt64() + mbi.RegionSize.ToInt64()) - envAddr;`,
    `      }`,
    `      if (avail <= 0) return false;`,
    `      int toRead = (int)Math.Min(avail, 512 * 1024);`,
    `      byte[] envBuf = new byte[toRead];`,
    `      if (!ReadProcessMemory(h, new IntPtr(envAddr), envBuf, toRead, out read) || read.ToInt64() <= 1) return false;`,
    `      int byteLen = (int)(read.ToInt64() & ~1L);`,
    `      string s = Encoding.Unicode.GetString(envBuf, 0, byteLen);`,
    `      int end = s.IndexOf("\\0\\0", StringComparison.Ordinal);`,
    `      if (end >= 0) s = s.Substring(0, end);`,
    `      foreach (string part in s.Split('\\0')) {`,
    `        if (string.Equals(part, entry, StringComparison.Ordinal)) return true;`,
    `      }`,
    `      return false;`,
    `    } catch { return false; } finally { CloseHandle(h); }`,
    `  }`,
    `}`,
    `'@`,
    `  $pebReady = $true`,
    `} catch { $pebReady = $false }`,
    `if (-not $pebReady) { exit 0 }`,
    `for ($round = 0; $round -lt 5; $round++) {`,
    `  $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)`,
    `  $verifiedLive = @{}`,
    `  $toKill = New-Object 'System.Collections.Generic.List[int]'`,
    `  $roundQueued = New-Object 'System.Collections.Generic.HashSet[int]'`,
    `  foreach ($pr in $procs) {`,
    `    $id = [int]$pr.ProcessId`,
    `    if ($id -le 4 -or $id -eq $selfPid -or $id -eq $selfPpid -or $id -eq $PID) { continue }`,
    `    if ($null -eq $pr.CreationDate -or $pr.CreationDate -lt $minTime) { continue }`,
    `    $instKey = "$id|$($pr.CreationDate.Ticks)"`,
    `    $isOwner = $verifiedInstances.Contains($instKey)`,
    `    if (-not $isOwner) {`,
    `      $isOwner = [PatchbayPebEnvScanner]::HasExactEnvEntry($id, $marker)`,
    `      if ($isOwner) { [void]$verifiedInstances.Add($instKey) }`,
    `    }`,
    `    if ($isOwner) {`,
    `      $verifiedLive[$id] = $pr.CreationDate`,
    `      if ($roundQueued.Add($id)) { $toKill.Add($id) }`,
    `    }`,
    `  }`,
    `  $added = $true`,
    `  while ($added) {`,
    `    $added = $false`,
    `    foreach ($pr in $procs) {`,
    `      $id = [int]$pr.ProcessId`,
    `      $ppid = [int]$pr.ParentProcessId`,
    `      if ($id -le 4 -or $id -eq $selfPid -or $id -eq $selfPpid -or $id -eq $PID) { continue }`,
    `      if ($null -eq $pr.CreationDate -or $pr.CreationDate -lt $minTime) { continue }`,
    `      if (-not $verifiedLive.ContainsKey($id) -and $verifiedLive.ContainsKey($ppid)) {`,
    `        if ($pr.CreationDate -ge $verifiedLive[$ppid]) {`,
    `          $instKey = "$id|$($pr.CreationDate.Ticks)"`,
    `          [void]$verifiedInstances.Add($instKey)`,
    `          $verifiedLive[$id] = $pr.CreationDate`,
    `          if ($roundQueued.Add($id)) { $toKill.Add($id) }`,
    `          $added = $true`,
    `        }`,
    `      }`,
    `    }`,
    `  }`,
    `  if ($toKill.Count -eq 0) { break }`,
    `  for ($i = $toKill.Count - 1; $i -ge 0; $i--) {`,
    `    Stop-Process -Id $toKill[$i] -Force -ErrorAction SilentlyContinue`,
    `  }`,
    `  Start-Sleep -Milliseconds 40`,
    `}`
  ]
  return lines.join('\n')
}

/**
 * Windows-only fallback sweep for descendants that spawned in the TOCTOU window between
 * `taskkill /T /F` snapshotting the process table and terminating an intermediate parent
 * (e.g. `npm` -> `cmd.exe` -> `node.exe`).
 *
 * Strictly requires `options.envMarker` (`PATCHBAY_CMD_TREE_ID=<hex>`) verified inside each
 * live process's PEB environment block; never terminates processes by bare exited PIDs so
 * Windows PID reuse can never cause false kills of unrelated processes.
 */
export async function sweepWindowsOrphanDescendants(
  _seedPids: readonly number[],
  spawnedAtMs: number,
  options: WindowsOrphanSweepOptions = {}
): Promise<void> {
  if ((options.platform ?? process.platform) !== 'win32') return
  const validMarker =
    typeof options.envMarker === 'string' && SAFE_ENV_MARKER_RE.test(options.envMarker)
      ? options.envMarker
      : null
  if (!validMarker) return

  const script = buildWindowsOrphanSweepScript({
    envMarker: validMarker,
    spawnedAtMs
  })
  if (!script) return

  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const fullPsPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const psExe = fs.existsSync(fullPsPath) ? fullPsPath : 'powershell.exe'
  const encodedScript = Buffer.from(script, 'utf16le').toString('base64')

  await new Promise<void>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    try {
      const sweeper = spawn(
        psExe,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
        {
          cwd: systemRoot,
          windowsHide: true,
          stdio: 'ignore'
        }
      )
      timer = setTimeout(() => {
        safely(() => sweeper.kill('SIGKILL'))
        done()
      }, options.timeoutMs ?? 2_500)
      timer.unref?.()
      sweeper.on('error', done)
      sweeper.on('close', done)
    } catch {
      done()
    }
  })
}

export function terminateProcessTreeSync(
  pid: number | undefined | null,
  fallbackKill?: () => void,
  options: ProcessTreeKillOptions = {}
): void {
  if (!needsTaskkill(pid, options.platform ?? process.platform, fallbackKill)) return
  try {
    const result = (options.spawnSyncFn ?? spawnSync)('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: options.timeoutMs ?? 2500
    })
    if (!result.error && result.status === 0) return
  } catch {
    // Fall through to the caller's direct process handle.
  }
  safely(fallbackKill)
}

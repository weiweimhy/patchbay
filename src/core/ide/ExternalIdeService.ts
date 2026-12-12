import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  ExternalIdeConfig,
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  OpenInExternalIdeInput,
  OpenInExternalIdeResult
} from '@shared/types'
import {
  DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET,
  type SettingsStore
} from '../config/SettingsStore'
import { resolveSafeReadableProjectPathAsync } from '../files/FileTreeService'
import { pathExists, safeStat } from '../utils/asyncFs'

const execFileAsync = promisify(execFile)
const DEFAULT_WHERE_LOOKUP_TIMEOUT_MS = 4_000

export interface ExternalIdePresetDefinition {
  id: ExternalIdePresetId
  label: string
  defaultArgsTemplate: string[]
}

export const EXTERNAL_IDE_PRESETS: ReadonlyArray<ExternalIdePresetDefinition> = [
  {
    id: 'vscode',
    label: 'VS Code',
    defaultArgsTemplate: [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET.vscode]
  },
  {
    id: 'cursor',
    label: 'Cursor',
    defaultArgsTemplate: [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET.cursor]
  },
  {
    id: 'antigravity',
    label: 'Antigravity IDE',
    defaultArgsTemplate: [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET.antigravity]
  },
  {
    id: 'rider',
    label: 'JetBrains Rider',
    defaultArgsTemplate: [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET.rider]
  },
  {
    id: 'custom',
    label: '自定义外部 IDE',
    defaultArgsTemplate: [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET.custom]
  }
]

export interface IdeTemplateVars {
  file: string
  line: number
  col: number
  project: string
}

export interface IdeSpawnOptions {
  shell: false
  detached: true
  stdio: 'ignore'
  windowsHide: boolean
}

export interface IdeSpawnHandle {
  unref?: () => void
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export type IdeSpawnFn = (
  command: string,
  args: string[],
  options: IdeSpawnOptions
) => IdeSpawnHandle

export interface ExternalIdeServiceDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  existsSync?: (targetPath: string) => boolean
  statSync?: (targetPath: string) => { isFile(): boolean; isDirectory(): boolean }
  readdirSync?: (dirPath: string) => string[]
  whereLookup?: (command: string) => string[] | Promise<string[]>
  whereLookupTimeoutMs?: number
  spawnProcess?: IdeSpawnFn
}

const PLACEHOLDER_REGEX = /\{(file|line|col|project)\}/g
const WINDOWS_SCRIPT_SHIM_REGEX = /\.(cmd|bat|ps1|vbs|js|wsf|sh)$/i
const WINDOWS_NATIVE_EXE_REGEX = /\.(exe|com)$/i

export function normalizeOneBasedPosition(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.max(1, Math.floor(value))
}

/**
 * Single-pass placeholder expansion into an argv array (never concatenated into a shell string).
 * Single-pass replacement guarantees that file/project paths containing literal `{line}` or `{col}`
 * are never double-substituted.
 */
export function expandIdeArgsTemplate(
  argsTemplate: ReadonlyArray<string>,
  vars: IdeTemplateVars
): string[] {
  if (!Array.isArray(argsTemplate) || argsTemplate.length === 0) {
    throw new Error('外部 IDE 参数模板不能为空')
  }

  const values: Record<'file' | 'line' | 'col' | 'project', string> = {
    file: vars.file,
    line: String(normalizeOneBasedPosition(vars.line)),
    col: String(normalizeOneBasedPosition(vars.col)),
    project: vars.project
  }

  for (const val of Object.values(values)) {
    if (val.includes('\0')) {
      throw new Error('外部 IDE 参数包含非法空字节')
    }
  }

  const expanded: string[] = []
  for (const rawToken of argsTemplate) {
    if (typeof rawToken !== 'string') {
      throw new Error('外部 IDE 参数模板项必须为字符串')
    }
    const token = rawToken.trim()
    if (!token) continue
    if (token.includes('\0')) {
      throw new Error('外部 IDE 参数模板包含非法空字节')
    }
    expanded.push(
      token.replace(PLACEHOLDER_REGEX, (_match, key: 'file' | 'line' | 'col' | 'project') => {
        return values[key]
      })
    )
  }

  if (expanded.length === 0) {
    throw new Error('外部 IDE 参数模板展开后为空')
  }
  return expanded
}

/**
 * Resolve Windows CLI shim scripts (e.g. Scoop/VS Code `bin/code.cmd`, `bin/antigravity.cmd`,
 * `bin/rider.bat`) to their native `.exe` GUI binary so we can always spawn with `shell: false`.
 */
export function resolveNativeIdeExecutable(
  candidatePath: string,
  existsSync: (targetPath: string) => boolean = fs.existsSync,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = candidatePath.trim()
  if (!trimmed) return trimmed
  if (platform !== 'win32') return trimmed

  const resolved = path.win32.resolve(trimmed)
  if (/\.exe$/i.test(resolved)) {
    return resolved
  }

  const dir = path.win32.dirname(resolved)
  const baseLower = path.win32.basename(resolved).toLowerCase()
  const parentDir = path.win32.dirname(dir)
  const stem = baseLower.replace(/\.(cmd|bat|sh)$/i, '')

  const siblingCandidates: string[] = []
  if (stem === 'code' || stem === 'code-insiders') {
    siblingCandidates.push(
      path.win32.join(parentDir, 'Code.exe'),
      path.win32.join(parentDir, 'Code - Insiders.exe'),
      path.win32.join(dir, 'Code.exe')
    )
  } else if (stem === 'cursor') {
    siblingCandidates.push(
      path.win32.join(parentDir, 'Cursor.exe'),
      path.win32.join(dir, 'Cursor.exe')
    )
  } else if (stem === 'antigravity') {
    siblingCandidates.push(
      path.win32.join(parentDir, 'Antigravity.exe'),
      path.win32.join(dir, 'Antigravity.exe')
    )
  } else if (stem === 'rider' || stem === 'rider64') {
    siblingCandidates.push(
      path.win32.join(dir, 'rider64.exe'),
      path.win32.join(parentDir, 'bin', 'rider64.exe'),
      path.win32.join(parentDir, 'rider64.exe')
    )
  } else if (WINDOWS_SCRIPT_SHIM_REGEX.test(resolved)) {
    siblingCandidates.push(
      path.win32.join(dir, `${stem}.exe`),
      path.win32.join(parentDir, `${stem}.exe`)
    )
  }

  for (const candidate of siblingCandidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }

  return resolved
}

async function resolveNativeIdeExecutableAsync(
  candidatePath: string,
  existsAsync: (targetPath: string) => Promise<boolean>,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const trimmed = candidatePath.trim()
  if (!trimmed) return trimmed
  if (platform !== 'win32') return trimmed

  const resolved = path.win32.resolve(trimmed)
  if (/\.exe$/i.test(resolved)) {
    return resolved
  }

  const dir = path.win32.dirname(resolved)
  const baseLower = path.win32.basename(resolved).toLowerCase()
  const parentDir = path.win32.dirname(dir)
  const stem = baseLower.replace(/\.(cmd|bat|sh)$/i, '')

  const siblingCandidates: string[] = []
  if (stem === 'code' || stem === 'code-insiders') {
    siblingCandidates.push(
      path.win32.join(parentDir, 'Code.exe'),
      path.win32.join(parentDir, 'Code - Insiders.exe'),
      path.win32.join(dir, 'Code.exe')
    )
  } else if (stem === 'cursor') {
    siblingCandidates.push(
      path.win32.join(parentDir, 'Cursor.exe'),
      path.win32.join(dir, 'Cursor.exe')
    )
  } else if (stem === 'antigravity') {
    siblingCandidates.push(
      path.win32.join(parentDir, 'Antigravity.exe'),
      path.win32.join(dir, 'Antigravity.exe')
    )
  } else if (stem === 'rider' || stem === 'rider64') {
    siblingCandidates.push(
      path.win32.join(dir, 'rider64.exe'),
      path.win32.join(parentDir, 'bin', 'rider64.exe'),
      path.win32.join(parentDir, 'rider64.exe')
    )
  } else if (WINDOWS_SCRIPT_SHIM_REGEX.test(resolved)) {
    siblingCandidates.push(
      path.win32.join(dir, `${stem}.exe`),
      path.win32.join(parentDir, `${stem}.exe`)
    )
  }

  for (const candidate of siblingCandidates) {
    if (await existsAsync(candidate)) {
      return candidate
    }
  }

  return resolved
}

async function defaultWhereLookupAsync(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_WHERE_LOOKUP_TIMEOUT_MS
): Promise<string[]> {
  if (!command || /[&|<>^%!"'`$;]/.test(command)) return []
  try {
    if (platform === 'win32') {
      const safeCwd = env.SystemRoot || 'C:\\Windows'
      const { stdout } = await execFileAsync('where.exe', [command], {
        cwd: safeCwd,
        windowsHide: true,
        encoding: 'utf8',
        timeout: timeoutMs
      })
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    }

    const { stdout } = await execFileAsync('which', [command], {
      encoding: 'utf8',
      timeout: timeoutMs
    })
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

function defaultSpawnProcess(
  command: string,
  args: string[],
  options: IdeSpawnOptions
): IdeSpawnHandle {
  return spawn(command, args, options)
}

export class ExternalIdeService {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly existsAsync: (targetPath: string) => Promise<boolean>
  private readonly statAsync: (
    targetPath: string
  ) => Promise<{ isFile(): boolean; isDirectory(): boolean } | null>
  private readonly readdirAsync: (dirPath: string) => Promise<string[]>
  private readonly whereLookup: (command: string) => Promise<string[]>
  private readonly spawnProcess: IdeSpawnFn
  private presetCache: { expiresAt: number; items: ExternalIdePresetInfo[] } | null = null
  private inFlightPresets: Promise<ExternalIdePresetInfo[]> | null = null
  private static readonly PRESET_CACHE_TTL_MS = 30_000

  constructor(
    private readonly settings: SettingsStore,
    deps?: ExternalIdeServiceDeps
  ) {
    this.platform = deps?.platform ?? process.platform
    this.env = deps?.env ?? process.env
    this.existsAsync = deps?.existsSync
      ? async (targetPath) => deps.existsSync!(targetPath)
      : pathExists
    this.statAsync = deps?.statSync
      ? async (targetPath) => {
          try {
            return deps.statSync!(targetPath)
          } catch {
            return null
          }
        }
      : safeStat
    this.readdirAsync = deps?.readdirSync
      ? async (dirPath) => {
          try {
            return deps.readdirSync!(dirPath)
          } catch {
            return []
          }
        }
      : async (dirPath) => {
          try {
            return await fs.promises.readdir(dirPath)
          } catch {
            return []
          }
        }
    const whereTimeoutMs = deps?.whereLookupTimeoutMs ?? DEFAULT_WHERE_LOOKUP_TIMEOUT_MS
    this.whereLookup = deps?.whereLookup
      ? async (cmd) => {
          try {
            return await deps.whereLookup!(cmd)
          } catch {
            return []
          }
        }
      : (cmd) => defaultWhereLookupAsync(cmd, this.platform, this.env, whereTimeoutMs)
    this.spawnProcess = deps?.spawnProcess ?? defaultSpawnProcess
  }

  clearPresetCache(): void {
    this.presetCache = null
    this.inFlightPresets = null
  }

  async listPresets(forceRefresh = false): Promise<ExternalIdePresetInfo[]> {
    const now = Date.now()
    if (!forceRefresh && this.presetCache && now < this.presetCache.expiresAt) {
      return this.presetCache.items.map((item) => ({
        ...item,
        defaultArgsTemplate: [...item.defaultArgsTemplate]
      }))
    }
    if (!forceRefresh && this.inFlightPresets) {
      const items = await this.inFlightPresets
      return items.map((item) => ({
        ...item,
        defaultArgsTemplate: [...item.defaultArgsTemplate]
      }))
    }

    const loadPromise = Promise.all(
      EXTERNAL_IDE_PRESETS.map(async (preset) => {
        const detectedPath = preset.id === 'custom' ? null : await this.detectPresetPath(preset.id)
        return {
          id: preset.id,
          label: preset.label,
          defaultArgsTemplate: [...preset.defaultArgsTemplate],
          detectedPath,
          available: Boolean(detectedPath)
        }
      })
    )
    if (!forceRefresh) {
      this.inFlightPresets = loadPromise
    }
    try {
      const items = await loadPromise
      this.presetCache = {
        expiresAt: Date.now() + ExternalIdeService.PRESET_CACHE_TTL_MS,
        items
      }
      return items.map((item) => ({
        ...item,
        defaultArgsTemplate: [...item.defaultArgsTemplate]
      }))
    } finally {
      if (this.inFlightPresets === loadPromise) {
        this.inFlightPresets = null
      }
    }
  }

  async detectPresetPath(presetId: ExternalIdePresetId): Promise<string | null> {
    if (presetId === 'custom') return null

    const candidates: string[] = []
    const pathLib = this.platform === 'win32' ? path.win32 : path.posix

    const appendWhere = async (commands: string[]): Promise<void> => {
      for (const cmd of commands) {
        for (const hit of await this.whereLookup(cmd)) {
          candidates.push(hit)
        }
      }
    }

    if (this.platform === 'win32') {
      const localAppData = this.env.LOCALAPPDATA || ''
      const programFiles = this.env.ProgramFiles || 'C:\\Program Files'
      const programFilesX86 = this.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'

      if (presetId === 'vscode') {
        if (localAppData) {
          candidates.push(pathLib.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'))
        }
        candidates.push(
          pathLib.join(programFiles, 'Microsoft VS Code', 'Code.exe'),
          pathLib.join(programFilesX86, 'Microsoft VS Code', 'Code.exe')
        )
        await appendWhere(['code.exe', 'code'])
      } else if (presetId === 'cursor') {
        if (localAppData) {
          candidates.push(
            pathLib.join(localAppData, 'Programs', 'cursor', 'Cursor.exe'),
            pathLib.join(localAppData, 'Programs', 'Cursor', 'Cursor.exe')
          )
        }
        candidates.push(
          pathLib.join(programFiles, 'Cursor', 'Cursor.exe'),
          pathLib.join(programFilesX86, 'Cursor', 'Cursor.exe')
        )
        await appendWhere(['cursor.exe', 'cursor'])
      } else if (presetId === 'antigravity') {
        if (localAppData) {
          candidates.push(pathLib.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'))
        }
        candidates.push(
          pathLib.join(programFiles, 'Antigravity', 'Antigravity.exe'),
          pathLib.join(programFilesX86, 'Antigravity', 'Antigravity.exe')
        )
        await appendWhere(['antigravity.exe', 'antigravity'])
      } else if (presetId === 'rider') {
        if (localAppData) {
          candidates.push(
            pathLib.join(localAppData, 'Programs', 'Rider', 'bin', 'rider64.exe'),
            pathLib.join(localAppData, 'Programs', 'Rider 2', 'bin', 'rider64.exe')
          )
          const toolboxCh0 = pathLib.join(localAppData, 'JetBrains', 'Toolbox', 'apps', 'Rider', 'ch-0')
          for (const versionDir of await this.listSubdirsDescending(toolboxCh0)) {
            candidates.push(pathLib.join(toolboxCh0, versionDir, 'bin', 'rider64.exe'))
          }
          const installationsDir = pathLib.join(localAppData, 'JetBrains', 'Installations')
          for (const dir of await this.listSubdirsDescending(installationsDir)) {
            if (/^rider/i.test(dir)) {
              candidates.push(pathLib.join(installationsDir, dir, 'bin', 'rider64.exe'))
            }
          }
        }
        const jetbrainsDir = pathLib.join(programFiles, 'JetBrains')
        for (const dir of await this.listSubdirsDescending(jetbrainsDir)) {
          if (/rider/i.test(dir)) {
            candidates.push(pathLib.join(jetbrainsDir, dir, 'bin', 'rider64.exe'))
          }
        }
        await appendWhere(['rider64.exe', 'rider'])
      }
    } else {
      if (presetId === 'vscode') await appendWhere(['code'])
      if (presetId === 'cursor') await appendWhere(['cursor'])
      if (presetId === 'antigravity') await appendWhere(['antigravity'])
      if (presetId === 'rider') await appendWhere(['rider'])
    }

    for (const rawCandidate of candidates) {
      const normalized = await resolveNativeIdeExecutableAsync(
        rawCandidate,
        this.existsAsync,
        this.platform
      )
      if (await this.isLaunchableNativeFile(normalized)) {
        return normalized
      }
    }

    return null
  }

  async open(projectRoot: string, input: OpenInExternalIdeInput): Promise<OpenInExternalIdeResult> {
    const config = this.settings.get().externalIde
    const resolvedRoot = path.resolve(projectRoot)
    const trimmedRel = typeof input.relPath === 'string' ? input.relPath.trim() : ''

    // Enforce project root (or enclosing VCS root for subdirectory projects) boundary
    // strictly before inspecting executable or launching
    const absTarget = trimmedRel
      ? (await resolveSafeReadableProjectPathAsync(resolvedRoot, trimmedRel)).absPath
      : resolvedRoot

    if (!(await this.existsAsync(absTarget))) {
      return {
        launched: false,
        executablePath: config.executablePath ?? '',
        args: [],
        message: `目标路径不存在：${trimmedRel || resolvedRoot}`
      }
    }

    const exeCheck = await this.resolveConfiguredExecutable(config)
    if (!exeCheck.ok) {
      return {
        launched: false,
        executablePath: exeCheck.executablePath,
        args: [],
        message: exeCheck.error
      }
    }

    const isDirectory = await this.safeIsDirectory(absTarget)
    const line = normalizeOneBasedPosition(input.line)
    const col = normalizeOneBasedPosition(input.column)

    let args: string[]
    if (isDirectory) {
      const usesFile = config.argsTemplate.some((t) => t.includes('{file}'))
      const usesProject = config.argsTemplate.some((t) => t.includes('{project}'))
      if (!usesFile && usesProject) {
        args = expandIdeArgsTemplate(config.argsTemplate, {
          file: absTarget,
          line: 1,
          col: 1,
          project: absTarget
        })
      } else {
        args = [absTarget]
      }
    } else {
      args = expandIdeArgsTemplate(config.argsTemplate, {
        file: absTarget,
        line,
        col,
        project: resolvedRoot
      })
    }

    return this.spawnDetachedIde(exeCheck.executablePath, args)
  }

  async testLaunch(configOverride?: Partial<ExternalIdeConfig>): Promise<OpenInExternalIdeResult> {
    const current = this.settings.get().externalIde
    const preset: ExternalIdePresetId = configOverride?.preset ?? current.preset
    const executablePath =
      configOverride && 'executablePath' in configOverride
        ? typeof configOverride.executablePath === 'string' &&
          configOverride.executablePath.trim().length > 0
          ? configOverride.executablePath.trim()
          : null
        : current.executablePath

    const argsTemplate =
      configOverride?.argsTemplate && configOverride.argsTemplate.length > 0
        ? [...configOverride.argsTemplate]
        : configOverride?.preset && configOverride.preset !== current.preset
          ? [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET[preset]]
          : [...current.argsTemplate]

    // Dry-run validate argsTemplate before attempting to launch
    try {
      expandIdeArgsTemplate(argsTemplate, {
        file: 'sample.ts',
        line: 1,
        col: 1,
        project: 'project'
      })
    } catch (err) {
      return {
        launched: false,
        executablePath: executablePath ?? '',
        args: [],
        message: err instanceof Error ? err.message : String(err)
      }
    }

    const exeCheck = await this.resolveConfiguredExecutable({
      preset,
      executablePath,
      argsTemplate
    })
    if (!exeCheck.ok) {
      return {
        launched: false,
        executablePath: exeCheck.executablePath,
        args: [],
        message: exeCheck.error
      }
    }

    return this.spawnDetachedIde(exeCheck.executablePath, [], '外部 IDE 测试唤起成功')
  }

  private async resolveConfiguredExecutable(
    config: ExternalIdeConfig
  ): Promise<
    { ok: true; executablePath: string } | { ok: false; executablePath: string; error: string }
  > {
    const manual = config.executablePath?.trim() || null
    if (manual) {
      if (manual.includes('\0')) {
        return {
          ok: false,
          executablePath: '',
          error: '外部 IDE 可执行文件路径包含非法空字节'
        }
      }
      const normalized = await resolveNativeIdeExecutableAsync(
        manual,
        this.existsAsync,
        this.platform
      )
      const isFile =
        (await this.existsAsync(normalized)) && Boolean((await this.statAsync(normalized))?.isFile())
      if (!isFile) {
        return {
          ok: false,
          executablePath: normalized,
          error: `配置的外部 IDE 可执行文件不存在：${manual}`
        }
      }
      if (this.platform === 'win32' && WINDOWS_SCRIPT_SHIM_REGEX.test(normalized)) {
        return {
          ok: false,
          executablePath: normalized,
          error: '出于防命令注入安全策略，请配置原生可执行文件（.exe），禁止直接唤起 .cmd/.bat 脚本。'
        }
      }
      if (this.platform === 'win32' && !WINDOWS_NATIVE_EXE_REGEX.test(normalized)) {
        return {
          ok: false,
          executablePath: normalized,
          error: 'Windows 平台仅允许唤起原生可执行文件（.exe），请重新选择 IDE 主程序路径。'
        }
      }
      return { ok: true, executablePath: normalized }
    }

    if (config.preset === 'custom') {
      return {
        ok: false,
        executablePath: '',
        error: '自定义外部 IDE 预设需要先在设置页指定可执行文件路径（.exe）。'
      }
    }

    const detected = await this.detectPresetPath(config.preset)
    if (!detected) {
      const label =
        EXTERNAL_IDE_PRESETS.find((p) => p.id === config.preset)?.label ?? config.preset
      return {
        ok: false,
        executablePath: '',
        error: `未自动探测到 ${label} 可执行文件，请在设置页手动指定路径或切换预设。`
      }
    }

    return { ok: true, executablePath: detected }
  }

  private async spawnDetachedIde(
    executablePath: string,
    args: string[],
    successMessage?: string
  ): Promise<OpenInExternalIdeResult> {
    if (this.platform === 'win32' && WINDOWS_SCRIPT_SHIM_REGEX.test(executablePath)) {
      return {
        launched: false,
        executablePath,
        args: [],
        message: '出于防命令注入安全策略，禁止直接唤起 Windows 脚本封装器（.cmd/.bat）。'
      }
    }

    try {
      const child = this.spawnProcess(executablePath, args, {
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })

      if (typeof child.once !== 'function') {
        child.unref?.()
        return {
          launched: true,
          executablePath,
          args,
          message: successMessage
        }
      }

      return await new Promise<OpenInExternalIdeResult>((resolve) => {
        let settled = false
        const swallowDelayedError = (): void => {
          // Keep a fallback error listener after timeout settlement so delayed spawn errors
          // never turn into an uncaught "Unhandled 'error' event" in the main process.
        }
        const finish = (result: OpenInExternalIdeResult, preserveErrorFallback = false) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          child.removeListener?.('spawn', onSpawn)
          if (preserveErrorFallback) {
            child.once!('error', swallowDelayedError)
          }
          child.removeListener?.('error', onError)
          resolve(result)
        }

        const onSpawn = () => {
          child.unref?.()
          finish({
            launched: true,
            executablePath,
            args,
            message: successMessage
          })
        }

        const onError = (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          finish({
            launched: false,
            executablePath,
            args,
            message: `唤起外部 IDE 失败：${msg}`
          })
        }

        const timer = setTimeout(() => {
          child.unref?.()
          finish(
            {
              launched: true,
              executablePath,
              args,
              message: successMessage
            },
            true
          )
        }, 400)

        child.once!('spawn', onSpawn)
        child.once!('error', onError)
      })
    } catch (err) {
      return {
        launched: false,
        executablePath,
        args,
        message: `唤起外部 IDE 失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  private async isLaunchableNativeFile(targetPath: string): Promise<boolean> {
    if (!targetPath || !(await this.existsAsync(targetPath))) return false
    if (!(await this.safeIsFile(targetPath))) return false
    if (this.platform === 'win32') {
      return WINDOWS_NATIVE_EXE_REGEX.test(targetPath)
    }
    return true
  }

  private async safeIsFile(targetPath: string): Promise<boolean> {
    const st = await this.statAsync(targetPath)
    return Boolean(st?.isFile())
  }

  private async safeIsDirectory(targetPath: string): Promise<boolean> {
    const st = await this.statAsync(targetPath)
    return Boolean(st?.isDirectory())
  }

  private async listSubdirsDescending(dirPath: string): Promise<string[]> {
    if (!(await this.existsAsync(dirPath))) return []
    const entries = await this.readdirAsync(dirPath)
    return [...entries].sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
    )
  }
}

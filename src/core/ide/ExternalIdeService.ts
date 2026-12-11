import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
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
import { resolveSafeReadableProjectPath } from '../files/FileTreeService'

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
  whereLookup?: (command: string) => string[]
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

function defaultWhereLookup(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): string[] {
  if (!command || /[&|<>^%!"'`$;]/.test(command)) return []
  try {
    if (platform === 'win32') {
      const safeCwd = env.SystemRoot || 'C:\\Windows'
      const out = execFileSync('where.exe', [command], {
        cwd: safeCwd,
        windowsHide: true,
        encoding: 'utf8'
      })
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    }

    const out = execFileSync('which', [command], {
      encoding: 'utf8'
    })
    return out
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
  private readonly existsSync: (targetPath: string) => boolean
  private readonly statSync: (targetPath: string) => { isFile(): boolean; isDirectory(): boolean }
  private readonly readdirSync: (dirPath: string) => string[]
  private readonly whereLookup: (command: string) => string[]
  private readonly spawnProcess: IdeSpawnFn
  private presetCache: { expiresAt: number; items: ExternalIdePresetInfo[] } | null = null
  private static readonly PRESET_CACHE_TTL_MS = 30_000

  constructor(
    private readonly settings: SettingsStore,
    deps?: ExternalIdeServiceDeps
  ) {
    this.platform = deps?.platform ?? process.platform
    this.env = deps?.env ?? process.env
    this.existsSync = deps?.existsSync ?? fs.existsSync
    this.statSync = deps?.statSync ?? fs.statSync
    this.readdirSync =
      deps?.readdirSync ??
      ((dirPath: string) => {
        try {
          return fs.readdirSync(dirPath)
        } catch {
          return []
        }
      })
    this.whereLookup =
      deps?.whereLookup ?? ((cmd) => defaultWhereLookup(cmd, this.platform, this.env))
    this.spawnProcess = deps?.spawnProcess ?? defaultSpawnProcess
  }

  clearPresetCache(): void {
    this.presetCache = null
  }

  listPresets(forceRefresh = false): ExternalIdePresetInfo[] {
    const now = Date.now()
    if (!forceRefresh && this.presetCache && now < this.presetCache.expiresAt) {
      return this.presetCache.items.map((item) => ({
        ...item,
        defaultArgsTemplate: [...item.defaultArgsTemplate]
      }))
    }
    const items = EXTERNAL_IDE_PRESETS.map((preset) => {
      const detectedPath = preset.id === 'custom' ? null : this.detectPresetPath(preset.id)
      return {
        id: preset.id,
        label: preset.label,
        defaultArgsTemplate: [...preset.defaultArgsTemplate],
        detectedPath,
        available: Boolean(detectedPath)
      }
    })
    this.presetCache = {
      expiresAt: now + ExternalIdeService.PRESET_CACHE_TTL_MS,
      items
    }
    return items.map((item) => ({
      ...item,
      defaultArgsTemplate: [...item.defaultArgsTemplate]
    }))
  }

  detectPresetPath(presetId: ExternalIdePresetId): string | null {
    if (presetId === 'custom') return null

    const candidates: string[] = []
    const pathLib = this.platform === 'win32' ? path.win32 : path.posix

    const appendWhere = (commands: string[]) => {
      for (const cmd of commands) {
        for (const hit of this.whereLookup(cmd)) {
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
        appendWhere(['code.exe', 'code'])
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
        appendWhere(['cursor.exe', 'cursor'])
      } else if (presetId === 'antigravity') {
        if (localAppData) {
          candidates.push(pathLib.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'))
        }
        candidates.push(
          pathLib.join(programFiles, 'Antigravity', 'Antigravity.exe'),
          pathLib.join(programFilesX86, 'Antigravity', 'Antigravity.exe')
        )
        appendWhere(['antigravity.exe', 'antigravity'])
      } else if (presetId === 'rider') {
        if (localAppData) {
          candidates.push(
            pathLib.join(localAppData, 'Programs', 'Rider', 'bin', 'rider64.exe'),
            pathLib.join(localAppData, 'Programs', 'Rider 2', 'bin', 'rider64.exe')
          )
          const toolboxCh0 = pathLib.join(localAppData, 'JetBrains', 'Toolbox', 'apps', 'Rider', 'ch-0')
          for (const versionDir of this.listSubdirsDescending(toolboxCh0)) {
            candidates.push(pathLib.join(toolboxCh0, versionDir, 'bin', 'rider64.exe'))
          }
          const installationsDir = pathLib.join(localAppData, 'JetBrains', 'Installations')
          for (const dir of this.listSubdirsDescending(installationsDir)) {
            if (/^rider/i.test(dir)) {
              candidates.push(pathLib.join(installationsDir, dir, 'bin', 'rider64.exe'))
            }
          }
        }
        const jetbrainsDir = pathLib.join(programFiles, 'JetBrains')
        for (const dir of this.listSubdirsDescending(jetbrainsDir)) {
          if (/rider/i.test(dir)) {
            candidates.push(pathLib.join(jetbrainsDir, dir, 'bin', 'rider64.exe'))
          }
        }
        appendWhere(['rider64.exe', 'rider'])
      }
    } else {
      if (presetId === 'vscode') appendWhere(['code'])
      if (presetId === 'cursor') appendWhere(['cursor'])
      if (presetId === 'antigravity') appendWhere(['antigravity'])
      if (presetId === 'rider') appendWhere(['rider'])
    }

    for (const rawCandidate of candidates) {
      const normalized = resolveNativeIdeExecutable(rawCandidate, this.existsSync, this.platform)
      if (this.isLaunchableNativeFile(normalized)) {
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
      ? resolveSafeReadableProjectPath(resolvedRoot, trimmedRel).absPath
      : resolvedRoot

    if (!this.existsSync(absTarget)) {
      return {
        launched: false,
        executablePath: config.executablePath ?? '',
        args: [],
        message: `目标路径不存在：${trimmedRel || resolvedRoot}`
      }
    }

    const exeCheck = this.resolveConfiguredExecutable(config)
    if (!exeCheck.ok) {
      return {
        launched: false,
        executablePath: exeCheck.executablePath,
        args: [],
        message: exeCheck.error
      }
    }

    const isDirectory = this.safeIsDirectory(absTarget)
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

    const exeCheck = this.resolveConfiguredExecutable({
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

  private resolveConfiguredExecutable(
    config: ExternalIdeConfig
  ): { ok: true; executablePath: string } | { ok: false; executablePath: string; error: string } {
    const manual = config.executablePath?.trim() || null
    if (manual) {
      if (manual.includes('\0')) {
        return {
          ok: false,
          executablePath: '',
          error: '外部 IDE 可执行文件路径包含非法空字节'
        }
      }
      const normalized = resolveNativeIdeExecutable(manual, this.existsSync, this.platform)
      if (!this.existsSync(normalized) || !this.safeIsFile(normalized)) {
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

    const detected = this.detectPresetPath(config.preset)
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

  private isLaunchableNativeFile(targetPath: string): boolean {
    if (!targetPath || !this.existsSync(targetPath)) return false
    if (!this.safeIsFile(targetPath)) return false
    if (this.platform === 'win32') {
      return WINDOWS_NATIVE_EXE_REGEX.test(targetPath)
    }
    return true
  }

  private safeIsFile(targetPath: string): boolean {
    try {
      return this.statSync(targetPath).isFile()
    } catch {
      return false
    }
  }

  private safeIsDirectory(targetPath: string): boolean {
    try {
      return this.statSync(targetPath).isDirectory()
    } catch {
      return false
    }
  }

  private listSubdirsDescending(dirPath: string): string[] {
    if (!this.existsSync(dirPath)) return []
    return [...this.readdirSync(dirPath)].sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
    )
  }
}

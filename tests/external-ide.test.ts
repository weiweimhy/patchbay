import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EXTERNAL_IDE, SettingsStore } from '@core/config/SettingsStore'
import {
  ExternalIdeService,
  expandIdeArgsTemplate,
  normalizeOneBasedPosition,
  resolveNativeIdeExecutable,
  type IdeSpawnOptions
} from '@core/ide/ExternalIdeService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  clampContextMenuPosition,
  externalIdePresetDisplayName,
  formatArgsTemplateLines,
  formatExternalIdeMenuLabel,
  parseArgsTemplateLines
} from '@renderer/utils/externalIdeHelpers'

const tempDirs: string[] = []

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

describe('P2.5 ExternalIdeService: Presets, Safe Argv Expansion & Launch Guards', () => {
  it('expands {file}, {line}, {col}, {project} with Chinese/space paths & shell metacharacters without double-substitution', () => {
    const vars = {
      file: 'D:\\我的工作区\\项目 A & B\\src\\routes\\{line}\\{project}\\组件 01.tsx',
      line: 42.9,
      col: 7,
      project: 'D:\\我的工作区\\项目 A & B'
    }

    const vscodeArgs = expandIdeArgsTemplate(['--goto', '{file}:{line}:{col}'], vars)
    expect(vscodeArgs).toEqual([
      '--goto',
      'D:\\我的工作区\\项目 A & B\\src\\routes\\{line}\\{project}\\组件 01.tsx:42:7'
    ])

    const riderArgs = expandIdeArgsTemplate(
      ['{project}', '--line', '{line}', '--column', '{col}', '{file}'],
      vars
    )
    expect(riderArgs).toEqual([
      'D:\\我的工作区\\项目 A & B',
      '--line',
      '42',
      '--column',
      '7',
      'D:\\我的工作区\\项目 A & B\\src\\routes\\{line}\\{project}\\组件 01.tsx'
    ])

    // Metacharacters stay literal argv values (never shell-interpreted)
    const maliciousArgs = expandIdeArgsTemplate(['--goto', '{file}:{line}:{col}'], {
      file: 'D:\\repo\\a & calc.exe | $(whoami) %TEMP%.ts',
      line: -5,
      col: 0,
      project: 'D:\\repo'
    })
    expect(maliciousArgs).toEqual(['--goto', 'D:\\repo\\a & calc.exe | $(whoami) %TEMP%.ts:1:1'])

    expect(normalizeOneBasedPosition(undefined)).toBe(1)
    expect(normalizeOneBasedPosition(null)).toBe(1)
    expect(normalizeOneBasedPosition(-3)).toBe(1)
    expect(normalizeOneBasedPosition(18.7)).toBe(18)

    expect(() => expandIdeArgsTemplate([], vars)).toThrow(/不能为空/)
    expect(() => expandIdeArgsTemplate(['--goto', '{file}\0'], vars)).toThrow(/非法空字节/)
  })

  it('maps Windows .cmd/.bat shims to native sibling .exe and detects presets cleanly', async () => {
    const existingFiles = new Set([
      'D:\\Scoop\\apps\\vscode\\current\\bin\\code.cmd',
      'D:\\Scoop\\apps\\vscode\\current\\Code.exe',
      'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
      'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
      'C:\\Program Files\\JetBrains\\JetBrains Rider 2025.3\\bin\\rider64.exe',
      'C:\\Program Files\\JetBrains\\JetBrains Rider 2026.1\\bin\\rider64.exe'
    ])
    const lowerSet = new Set([...existingFiles].map((p) => p.toLowerCase()))
    const fakeExists = (p: string) =>
      lowerSet.has(p.toLowerCase()) ||
      p.toLowerCase() === 'c:\\program files\\jetbrains'

    expect(
      resolveNativeIdeExecutable(
        'D:\\Scoop\\apps\\vscode\\current\\bin\\code.cmd',
        fakeExists,
        'win32'
      )
    ).toBe('D:\\Scoop\\apps\\vscode\\current\\Code.exe')

    const dataRoot = makeTempDir('patchbay-ide-detect-')
    const settings = new SettingsStore(createPatchbayPaths(dataRoot))
    settings.init()

    const service = new ExternalIdeService(settings, {
      platform: 'win32',
      env: {
        LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
        ProgramFiles: 'C:\\Program Files'
      },
      existsSync: fakeExists,
      statSync: (p) => ({
        isFile: () => lowerSet.has(p.toLowerCase()),
        isDirectory: () => p.toLowerCase() === 'c:\\program files\\jetbrains'
      }),
      readdirSync: (dir) =>
        dir.toLowerCase() === 'c:\\program files\\jetbrains'
          ? ['JetBrains Rider 2025.3', 'JetBrains Rider 2026.1']
          : [],
      whereLookup: (cmd) =>
        cmd === 'code' ? ['D:\\Scoop\\apps\\vscode\\current\\bin\\code.cmd'] : []
    })

    const presets = await service.listPresets()
    expect(presets.map((p) => p.id)).toEqual(['vscode', 'cursor', 'antigravity', 'rider', 'custom'])

    const vscode = presets.find((p) => p.id === 'vscode')!
    expect(vscode.available).toBe(true)
    expect(vscode.detectedPath).toBe('D:\\Scoop\\apps\\vscode\\current\\Code.exe')

    const cursor = presets.find((p) => p.id === 'cursor')!
    expect(cursor.available).toBe(true)
    expect(cursor.detectedPath).toBe('C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe')

    const agy = presets.find((p) => p.id === 'antigravity')!
    expect(agy.available).toBe(true)
    expect(agy.detectedPath).toBe(
      'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe'
    )

    const rider = presets.find((p) => p.id === 'rider')!
    expect(rider.available).toBe(true)
    // Picks newest versioned directory first
    expect(rider.detectedPath).toBe(
      'C:\\Program Files\\JetBrains\\JetBrains Rider 2026.1\\bin\\rider64.exe'
    )
  })

  it('spawns with shell:false + detached:true + stdio:ignore, supports Chinese/space paths, and blocks traversal/.cmd injection', async () => {
    const dataRoot = makeTempDir('patchbay-ide-launch-data-')
    const projectDir = makeTempDir('patchbay-ide-项目 空格-')
    const fakeIdeDir = makeTempDir('patchbay-fake-ide-')

    const fakeCodeExe = path.join(fakeIdeDir, 'Code.exe')
    const fakeRiderExe = path.join(fakeIdeDir, 'rider64.exe')
    const unsafeCmdShim = path.join(fakeIdeDir, 'unsafe-ide.cmd')
    fs.writeFileSync(fakeCodeExe, '', 'utf8')
    fs.writeFileSync(fakeRiderExe, '', 'utf8')
    fs.writeFileSync(unsafeCmdShim, '@echo off\n', 'utf8')

    const nestedDir = path.join(projectDir, '源码 目录')
    fs.mkdirSync(nestedDir, { recursive: true })
    const chineseFile = path.join(nestedDir, '核心 逻辑.ts')
    fs.writeFileSync(chineseFile, 'export const a = 1\nexport const b = 2\n', 'utf8')

    const settings = new SettingsStore(createPatchbayPaths(dataRoot))
    settings.init()
    settings.update({
      externalIde: {
        preset: 'vscode',
        executablePath: fakeCodeExe,
        argsTemplate: ['--goto', '{file}:{line}:{col}']
      }
    })

    const calls: Array<{ command: string; args: string[]; options: IdeSpawnOptions; unreffed: boolean }> = []
    const service = new ExternalIdeService(settings, {
      platform: 'win32',
      spawnProcess: (command, args, options) => {
        const record = { command, args: [...args], options, unreffed: false }
        calls.push(record)
        const emitter = new EventEmitter()
        queueMicrotask(() => emitter.emit('spawn'))
        return {
          unref: () => {
            record.unreffed = true
          },
          once: emitter.once.bind(emitter),
          removeListener: emitter.removeListener.bind(emitter)
        }
      }
    })

    // 1. Open Chinese/space file at specific line & col
    const res1 = await service.open(projectDir, {
      projectId: 'p1',
      relPath: '源码 目录/核心 逻辑.ts',
      line: 2,
      column: 5
    })
    expect(res1.launched).toBe(true)
    expect(res1.executablePath).toBe(fakeCodeExe)
    expect(res1.args).toEqual(['--goto', `${chineseFile}:2:5`])
    expect(calls[0].options).toEqual({
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    expect(calls[0].unreffed).toBe(true)

    // 2. Open directory & project root directly (without --goto folder:1:1)
    const resDir = await service.open(projectDir, { projectId: 'p1', relPath: '源码 目录' })
    expect(resDir.launched).toBe(true)
    expect(resDir.args).toEqual([nestedDir])

    const resRoot = await service.open(projectDir, { projectId: 'p1' })
    expect(resRoot.launched).toBe(true)
    expect(resRoot.args).toEqual([path.resolve(projectDir)])

    // 3. Rider preset args expansion
    settings.update({
      externalIde: {
        preset: 'rider',
        executablePath: fakeRiderExe,
        argsTemplate: ['--line', '{line}', '--column', '{col}', '{file}']
      }
    })
    const resRider = await service.open(projectDir, {
      projectId: 'p1',
      relPath: '源码 目录/核心 逻辑.ts',
      line: 12,
      column: 3
    })
    expect(resRider.launched).toBe(true)
    expect(resRider.args).toEqual(['--line', '12', '--column', '3', chineseFile])

    // 4. Path traversal outside project root MUST throw
    await expect(
      service.open(projectDir, { projectId: 'p1', relPath: '..\\outside.ts', line: 1 })
    ).rejects.toThrow(/escapes project root/i)

    // 5. Missing file returns launched=false gracefully
    const resMissing = await service.open(projectDir, {
      projectId: 'p1',
      relPath: '源码 目录/不存在.ts',
      line: 1
    })
    expect(resMissing.launched).toBe(false)
    expect(resMissing.message).toContain('不存在')

    // 6. Unresolved .cmd shim MUST be rejected (anti-command-injection guard)
    const resUnsafeCmd = await service.testLaunch({
      preset: 'custom',
      executablePath: unsafeCmdShim,
      argsTemplate: ['{file}']
    })
    expect(resUnsafeCmd.launched).toBe(false)
    expect(resUnsafeCmd.message).toContain('防命令注入')

    // 7. testLaunch with valid draft override succeeds
    const resTest = await service.testLaunch({
      preset: 'vscode',
      executablePath: fakeCodeExe
    })
    expect(resTest.launched).toBe(true)
    expect(resTest.executablePath).toBe(fakeCodeExe)
    expect(resTest.args).toEqual([])
  })

  it('handles async child spawn error gracefully without crashing', async () => {
    const dataRoot = makeTempDir('patchbay-ide-err-data-')
    const fakeIdeDir = makeTempDir('patchbay-ide-err-bin-')
    const fakeExe = path.join(fakeIdeDir, 'Code.exe')
    fs.writeFileSync(fakeExe, '', 'utf8')

    const settings = new SettingsStore(createPatchbayPaths(dataRoot))
    settings.init()
    const service = new ExternalIdeService(settings, {
      platform: 'win32',
      spawnProcess: () => {
        const emitter = new EventEmitter()
        queueMicrotask(() => emitter.emit('error', new Error('EACCES denied')))
        return {
          once: emitter.once.bind(emitter),
          removeListener: emitter.removeListener.bind(emitter)
        }
      }
    })

    const res = await service.testLaunch({ preset: 'vscode', executablePath: fakeExe })
    expect(res.launched).toBe(false)
    expect(res.message).toContain('EACCES denied')
  })

  it('keeps an error fallback listener after the 400ms timeout so delayed spawn errors never crash the main process (RV-045)', async () => {
    vi.useFakeTimers()
    try {
      const dataRoot = makeTempDir('patchbay-ide-delayed-err-data-')
      const fakeIdeDir = makeTempDir('patchbay-ide-delayed-err-bin-')
      const fakeExe = path.join(fakeIdeDir, 'Code.exe')
      fs.writeFileSync(fakeExe, '', 'utf8')

      let onSpawned!: () => void
      const spawnedPromise = new Promise<void>((resolve) => {
        onSpawned = resolve
      })
      const emitter = new EventEmitter()
      const settings = new SettingsStore(createPatchbayPaths(dataRoot))
      settings.init()
      const service = new ExternalIdeService(settings, {
        platform: 'win32',
        spawnProcess: () => {
          onSpawned()
          return {
            unref: () => undefined,
            once: emitter.once.bind(emitter),
            removeListener: emitter.removeListener.bind(emitter)
          }
        }
      })

      const launchPromise = service.testLaunch({ preset: 'vscode', executablePath: fakeExe })
      await spawnedPromise
      await vi.advanceTimersByTimeAsync(450)
      const res = await launchPromise
      expect(res.launched).toBe(true)

      // Delayed spawn failure after 400ms must NOT throw Unhandled 'error' event
      expect(() => emitter.emit('error', new Error('delayed EBUSY'))).not.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it('merges externalIde settings backward-compatibly and integrates with PatchbayCore with zero repo pollution', async () => {
    const dataRoot = makeTempDir('patchbay-core-ide-data-')
    const projectDir = makeTempDir('patchbay-core-ide-proj-')
    const fakeIdeDir = makeTempDir('patchbay-core-ide-bin-')
    const fakeExe = path.join(fakeIdeDir, 'Antigravity.exe')
    fs.writeFileSync(fakeExe, '', 'utf8')

    const sampleFile = path.join(projectDir, '中文 入口.ts')
    fs.writeFileSync(sampleFile, 'console.log("hi")\n', 'utf8')

    // Simulate legacy settings.json written before P2.5 (missing externalIde field)
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    fs.writeFileSync(paths.settingsPath, JSON.stringify({ defaultEngine: 'agy' }), 'utf8')

    const spawned: Array<{ cmd: string; args: string[] }> = []
    const core = new PatchbayCore({
      dataRoot,
      externalIdeDeps: {
        platform: 'win32',
        spawnProcess: (cmd, args) => {
          spawned.push({ cmd, args: [...args] })
          return { unref: () => undefined }
        }
      }
    })
    expect(core.getSettings().externalIde).toEqual(DEFAULT_EXTERNAL_IDE)

    const project = core.createProject({ name: '外部IDE测试仓', rootPath: projectDir })

    // Updating preset & executablePath persists cleanly and takes effect immediately on core
    const updatedSettings = core.updateSettings({
      externalIde: {
        preset: 'antigravity',
        executablePath: fakeExe,
        argsTemplate: ['--goto', '{file}:{line}:{col}']
      }
    })
    expect(updatedSettings.externalIde.preset).toBe('antigravity')
    expect(updatedSettings.externalIde.executablePath).toBe(fakeExe)

    const openRes = await core.openInExternalIde({
      projectId: project.id,
      relPath: '中文 入口.ts',
      line: 1,
      column: 1
    })
    expect(openRes.launched).toBe(true)
    expect(spawned).toEqual([
      {
        cmd: fakeExe,
        args: ['--goto', `${sampleFile}:1:1`]
      }
    ])

    const testRes = await core.testExternalIde()
    expect(testRes.launched).toBe(true)
    expect(testRes.executablePath).toBe(fakeExe)

    // Invariant #1: zero temp files created inside user project repo
    expect(fs.readdirSync(projectDir)).toEqual(['中文 入口.ts'])

    await core.dispose()
  })

  it('covers renderer externalIdeHelpers pure formatting, parsing & viewport clamping', () => {
    expect(formatArgsTemplateLines(['--goto', '{file}:{line}:{col}'])).toBe(
      '--goto\n{file}:{line}:{col}'
    )
    expect(parseArgsTemplateLines(' --line \r\n\n {line} \n {file} \n')).toEqual([
      '--line',
      '{line}',
      '{file}'
    ])
    expect(clampContextMenuPosition(1250, 790, 240, 180, 1280, 800)).toEqual({
      left: 1032,
      top: 612
    })
    expect(clampContextMenuPosition(-20, -10, 240, 180, 1280, 800)).toEqual({
      left: 8,
      top: 8
    })
    expect(formatExternalIdeMenuLabel(null)).toBe('在外部 IDE 打开项目根目录')
    expect(formatExternalIdeMenuLabel('src/dir', null, true)).toBe('在外部 IDE 打开此目录')
    expect(formatExternalIdeMenuLabel('src/app.ts', 25)).toBe('在外部 IDE 打开（定位 :25）')
    expect(formatExternalIdeMenuLabel('src/app.ts', null)).toBe('在外部 IDE 打开')
    expect(externalIdePresetDisplayName('rider')).toBe('JetBrains Rider')
  })
})

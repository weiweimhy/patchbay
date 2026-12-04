import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import type { CliProbeItem, EnvironmentProbeResult } from '@shared/types'
import { resolveTrustedExecutable } from '../utils/resolveExecutable'

const execFileAsync = promisify(execFile)

export interface CommandRunnerResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type ProbeCommandRunner = (
  command: string,
  args: string[],
  timeoutMs?: number
) => Promise<CommandRunnerResult>

async function defaultCommandRunner(
  command: string,
  args: string[],
  timeoutMs = 8000
): Promise<CommandRunnerResult> {
  try {
    const spec = resolveTrustedExecutable(command)
    const { stdout, stderr } = await execFileAsync(spec.command, [...spec.argsPrefix, ...args], {
      timeout: timeoutMs,
      windowsHide: true,
      shell: false,
      encoding: 'utf8'
    })
    return { stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 }
  } catch (err: unknown) {
    const e = err as {
      stdout?: string
      stderr?: string
      code?: number | string
      message?: string
    }
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? 'Command failed',
      exitCode: typeof e.code === 'number' ? e.code : 1
    }
  }
}

export class ProbeService {
  constructor(private readonly runner: ProbeCommandRunner = defaultCommandRunner) {}

  async probeAll(options?: { svnPath?: string | null }): Promise<EnvironmentProbeResult> {
    const [agy, codex, git, svn] = await Promise.all([
      this.probeAgy(),
      this.probeCodex(),
      this.probeGit(),
      this.probeSvn(options?.svnPath ?? null)
    ])

    return {
      checkedAt: Date.now(),
      agy,
      codex,
      git,
      svn
    }
  }

  async probeAgy(): Promise<CliProbeItem> {
    const res = await this.runner('agy', ['--version'])
    if (res.exitCode === 0) {
      const version = res.stdout.trim().split(/\r?\n/)[0] || null
      return {
        name: 'agy',
        available: true,
        version,
        executablePath: 'agy',
        message: version ? `Antigravity CLI 就绪 (${version})` : 'Antigravity CLI 就绪'
      }
    }
    return {
      name: 'agy',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 agy CLI：${res.stderr.trim() || '请确认已安装并加入 PATH'}`
    }
  }

  async probeCodex(): Promise<CliProbeItem> {
    const res = await this.runner('codex', ['app-server', '--print-startup-config'])
    if (res.exitCode === 0) {
      let version: string | null = null
      let details: Record<string, unknown> | undefined
      try {
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>
        if (typeof parsed.appServerVersion === 'string') {
          version = parsed.appServerVersion
        }
        details = parsed
      } catch {
        version = res.stdout.trim().split(/\r?\n/)[0] || null
      }
      return {
        name: 'codex',
        available: true,
        version,
        executablePath: 'codex',
        message: version ? `Codex app-server 就绪 (${version})` : 'Codex app-server 就绪',
        details
      }
    }
    return {
      name: 'codex',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 codex CLI：${res.stderr.trim() || '请确认已安装并加入 PATH'}`
    }
  }

  async probeGit(): Promise<CliProbeItem> {
    const res = await this.runner('git', ['--version'])
    if (res.exitCode === 0) {
      const version = res.stdout.trim().split(/\r?\n/)[0] || null
      return {
        name: 'git',
        available: true,
        version,
        executablePath: 'git',
        message: version ? `Git 就绪 (${version})` : 'Git 就绪'
      }
    }
    return {
      name: 'git',
      available: false,
      version: null,
      executablePath: null,
      message: `未检测到 git：${res.stderr.trim() || 'Git VCS 能力将不可用'}`
    }
  }

  async probeSvn(configuredPath: string | null): Promise<CliProbeItem> {
    const target = configuredPath && configuredPath.trim() ? configuredPath.trim() : 'svn'
    if (configuredPath && configuredPath.trim() && !fs.existsSync(configuredPath.trim())) {
      return {
        name: 'svn',
        available: false,
        version: null,
        executablePath: configuredPath.trim(),
        message: `已配置的 svn.exe 路径不存在（降级跳过，不影响启动）：${configuredPath.trim()}`
      }
    }

    const res = await this.runner(target, ['--version', '--quiet'])
    if (res.exitCode === 0) {
      const version = res.stdout.trim().split(/\r?\n/)[0] || null
      return {
        name: 'svn',
        available: true,
        version,
        executablePath: target,
        message: version ? `SVN 就绪 (${version})` : 'SVN 就绪'
      }
    }
    return {
      name: 'svn',
      available: false,
      version: null,
      executablePath: configuredPath ?? null,
      message:
        '未检测到 svn.exe（已降级，不影响应用启动；如需 SVN 支持请安装 TortoiseSVN CLI / SlikSVN 并在设置页指定路径）'
    }
  }
}

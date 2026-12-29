import type { EngineId } from '@shared/events'
import type {
  CliProbeItem,
  EnvironmentProbeResult,
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  PatchbaySettings
} from '@shared/types'

export interface ProbeReadinessSummary {
  readyCount: number
  totalCount: number
  hasAnyAgent: boolean
  hasVcs: boolean
  recommendedEngine: EngineId
  missingAgents: EngineId[]
  missingOptional: Array<'git' | 'svn'>
}

export interface CliCommandSnippet {
  label: string
  command: string
}

export interface CliInstallHint {
  title: string
  required: boolean
  hint: string
  commands: CliCommandSnippet[]
}

/**
 * Determines whether the first-launch onboarding wizard should open automatically.
 * - Existing users who already have configured projects are treated as onboarded
 *   so upgrades never interrupt established workspaces.
 * - When environment probe results are supplied and at least one Agent CLI (agy / codex)
 *   is already available, skip the blocking modal so users land directly on the clean
 *   Welcome Hero (the hero still displays live CLI status pills and a 1-click wizard link).
 */
export function shouldShowOnboarding(
  settings: Pick<PatchbaySettings, 'onboardingCompleted'> | null | undefined,
  projectCount: number,
  probe?: EnvironmentProbeResult | null
): boolean {
  if (!settings) return false
  if (settings.onboardingCompleted === true) return false
  if (projectCount > 0) return false
  if (probe && summarizeProbeReadiness(probe).hasAnyAgent) return false
  return true
}

export function summarizeProbeReadiness(probe: EnvironmentProbeResult | null): ProbeReadinessSummary {
  if (!probe) {
    return {
      readyCount: 0,
      totalCount: 5,
      hasAnyAgent: false,
      hasVcs: false,
      recommendedEngine: 'agy',
      missingAgents: ['agy', 'codex', 'workbuddy'],
      missingOptional: ['git', 'svn']
    }
  }

  const wbProbe = probe.workbuddy
  const items = wbProbe
    ? [probe.agy, probe.codex, wbProbe, probe.git, probe.svn]
    : [probe.agy, probe.codex, probe.git, probe.svn]
  const readyCount = items.filter((item) => item.available).length
  const missingAgents: EngineId[] = []
  if (!probe.agy.available) missingAgents.push('agy')
  if (!probe.codex.available) missingAgents.push('codex')
  if (wbProbe && !wbProbe.available) missingAgents.push('workbuddy')

  const missingOptional: Array<'git' | 'svn'> = []
  if (!probe.git.available) missingOptional.push('git')
  if (!probe.svn.available) missingOptional.push('svn')

  const recommendedEngine: EngineId = probe.agy.available
    ? 'agy'
    : probe.codex.available
      ? 'codex'
      : wbProbe?.available
        ? 'workbuddy'
        : 'agy'

  return {
    readyCount,
    totalCount: items.length,
    hasAnyAgent: probe.agy.available || probe.codex.available || Boolean(wbProbe?.available),
    hasVcs: probe.git.available || probe.svn.available,
    recommendedEngine,
    missingAgents,
    missingOptional
  }
}

export function getCliInstallHint(name: CliProbeItem['name']): CliInstallHint {
  switch (name) {
    case 'agy':
      return {
        title: 'Antigravity CLI (agy)',
        required: false,
        hint: '建议至少安装 agy 或 codex 之一。安装 Antigravity CLI 并完成登录后，确认 agy 已加入系统 PATH。',
        commands: [
          { label: '检查 PATH', command: 'agy --version' },
          { label: '登录认证', command: 'agy login' }
        ]
      }
    case 'codex':
      return {
        title: 'OpenAI Codex CLI (codex)',
        required: false,
        hint: '安装 @openai/codex 并完成认证后，确认 codex 已加入 PATH，即可启用 Codex 会话与跨 Agent 编排复核。',
        commands: [
          { label: '全局安装', command: 'npm install -g @openai/codex' },
          { label: '登录认证', command: 'codex login' }
        ]
      }
    case 'workbuddy':
      return {
        title: 'WorkBuddy / CodeBuddy CLI (codebuddy)',
        required: false,
        hint: '安装官方 @tencent-ai/codebuddy-code 并在终端运行 codebuddy 完成登录，即可通过原生 ACP 接入 WorkBuddy 会话（亦兼容 WorkBuddy 桌面端内置 CLI）。',
        commands: [
          { label: '全局安装', command: 'npm install -g @tencent-ai/codebuddy-code' },
          { label: '交互登录', command: 'codebuddy' }
        ]
      }
    case 'git':
      return {
        title: 'Git CLI (git)',
        required: false,
        hint: '用于 Git 仓库状态、Commit Log、单文件历史与 Blame；未安装不影响无 VCS 目录浏览。',
        commands: [{ label: 'Winget 安装', command: 'winget install --id Git.Git -e' }]
      }
    case 'svn':
      return {
        title: 'Subversion CLI (svn.exe · 可选)',
        required: false,
        hint: 'Windows 默认不在 PATH 中；如需 SVN 视图，可安装 TortoiseSVN（勾选 Command Line Client Tools）并在下方指定 svn.exe 路径。',
        commands: [
          { label: 'Winget 安装', command: 'winget install --id TortoiseSVN.TortoiseSVN -e' }
        ]
      }
  }
}

export function resolveOnboardingDefaultEngine(
  probe: EnvironmentProbeResult | null,
  preferred: EngineId
): EngineId {
  if (!probe) return preferred
  if (preferred === 'codex' && probe.codex.available) return 'codex'
  if (preferred === 'workbuddy' && probe.workbuddy?.available) return 'workbuddy'
  if (preferred === 'agy' && probe.agy.available) return 'agy'
  return summarizeProbeReadiness(probe).recommendedEngine
}

export function pickRecommendedIdePreset(
  presets: ReadonlyArray<ExternalIdePresetInfo>,
  current: ExternalIdePresetId
): ExternalIdePresetId {
  if (current === 'custom') return 'custom'
  const currentInfo = presets.find((p) => p.id === current)
  if (currentInfo?.available) return current
  const firstAvailable = presets.find((p) => p.id !== 'custom' && p.available)
  return firstAvailable ? firstAvailable.id : current
}

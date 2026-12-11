import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as codexAdapter from '@core/adapters/codex/CodexAppServerAdapter'
import * as codexMappers from '@core/adapters/codex/codexEventMappers'
import * as agyAdapter from '@core/adapters/agy/AgyAcpAdapter'
import * as agyParsers from '@core/adapters/agy/agyPayloadParsers'

const repoRoot = path.resolve(__dirname, '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

describe('G2.2 GlobalPluginDock & dual-engine adapter pure module split', () => {
  it('preserves GlobalPluginDock export and splits PluginWebviewSlot / PluginManageModal into plugins/', async () => {
    const dockMod = await vi.importActual<{ GlobalPluginDock: unknown }>(
      '../src/renderer/components/GlobalPluginDock'
    )
    const slotMod = await vi.importActual<{ PluginWebviewSlot: unknown }>(
      '../src/renderer/components/plugins/PluginWebviewSlot'
    )
    const modalMod = await vi.importActual<{ PluginManageModal: unknown }>(
      '../src/renderer/components/plugins/PluginManageModal'
    )
    const iconsMod = await vi.importActual<{
      ICON_PRESETS: unknown[]
      ICON_PRESET_KEYS: string[]
      renderPluginIcon: unknown
      formatStatusLabel: (status?: 'active' | 'hibernated' | 'disabled') => string
      formatIndicatorLabel: (indicator: 'loading' | 'error' | 'active' | 'disabled' | 'hibernated') => string
    }>('../src/renderer/components/plugins/pluginIcons')

    expect(dockMod.GlobalPluginDock).toBeTruthy()
    expect(slotMod.PluginWebviewSlot).toBeTruthy()
    expect(typeof modalMod.PluginManageModal).toBe('function')
    expect(Array.isArray(iconsMod.ICON_PRESETS)).toBe(true)
    expect(iconsMod.ICON_PRESET_KEYS.length).toBeGreaterThanOrEqual(10)
    expect(typeof iconsMod.renderPluginIcon).toBe('function')
    expect(iconsMod.formatStatusLabel('active')).toBe('运行中')
    expect(iconsMod.formatStatusLabel('disabled')).toBe('已禁用')
    expect(iconsMod.formatStatusLabel('hibernated')).toBe('已休眠')
    expect(iconsMod.formatIndicatorLabel('error')).toBe('加载异常')
  })

  it('converges GlobalPluginDock.tsx, CodexAppServerAdapter.ts, and AgyAcpAdapter.ts sizes within targets', () => {
    const dockLines = readRepoFile('src/renderer/components/GlobalPluginDock.tsx').split(/\r?\n/).length
    const codexLines = readRepoFile('src/core/adapters/codex/CodexAppServerAdapter.ts').split(/\r?\n/).length
    const agyLines = readRepoFile('src/core/adapters/agy/AgyAcpAdapter.ts').split(/\r?\n/).length

    expect(dockLines).toBeLessThan(1100)
    expect(codexLines).toBeLessThan(2250)
    expect(agyLines).toBeLessThan(1800)

    // Core zero-electron invariant on newly created adapter pure modules
    const codexMappersSrc = readRepoFile('src/core/adapters/codex/codexEventMappers.ts')
    const agyParsersSrc = readRepoFile('src/core/adapters/agy/agyPayloadParsers.ts')
    expect(codexMappersSrc).not.toMatch(/from\s+['"]electron['"]/)
    expect(agyParsersSrc).not.toMatch(/from\s+['"]electron['"]/)
  })

  it('re-exports all public Codex mapper functions identically from CodexAppServerAdapter', () => {
    expect(codexAdapter.mapModeToCodexPolicy).toBe(codexMappers.mapModeToCodexPolicy)
    expect(codexAdapter.normalizeCodexServiceTier).toBe(codexMappers.normalizeCodexServiceTier)
    expect(codexAdapter.normalizeCodexReasoningSummary).toBe(codexMappers.normalizeCodexReasoningSummary)
    expect(codexAdapter.extractCodexGuardianAutoReview).toBe(codexMappers.extractCodexGuardianAutoReview)
    expect(codexAdapter.extractCodexStrictReviewNotice).toBe(codexMappers.extractCodexStrictReviewNotice)
    expect(codexAdapter.extractCodexPatchPreviews).toBe(codexMappers.extractCodexPatchPreviews)
    expect(codexAdapter.buildCodexHostMcpConfig).toBe(codexMappers.buildCodexHostMcpConfig)
    expect(codexAdapter.isUnsupportedThreadConfigError).toBe(codexMappers.isUnsupportedThreadConfigError)
    expect(codexAdapter.toGrantedPermissionProfile).toBe(codexMappers.toGrantedPermissionProfile)
    expect(codexAdapter.formatCodexPermissionsApprovalSummary).toBe(
      codexMappers.formatCodexPermissionsApprovalSummary
    )
    expect(codexAdapter.formatCodexCommandApprovalSummary).toBe(
      codexMappers.formatCodexCommandApprovalSummary
    )
    expect(codexAdapter.extractCodexUserInputQuestions).toBe(codexMappers.extractCodexUserInputQuestions)
    expect(codexAdapter.classifyCodexTurnError).toBe(codexMappers.classifyCodexTurnError)
    expect(codexAdapter.formatCodexModelReroutedWarning).toBe(codexMappers.formatCodexModelReroutedWarning)
    expect(codexAdapter.extractCodexPlanSteps).toBe(codexMappers.extractCodexPlanSteps)
    expect(codexAdapter.buildCodexUserInputs).toBe(codexMappers.buildCodexUserInputs)
    expect(codexAdapter.classifyCodexSteerError).toBe(codexMappers.classifyCodexSteerError)
  })

  it('re-exports all public Agy parser functions identically from AgyAcpAdapter', () => {
    expect(agyAdapter.extractAgyImagePromptCapability).toBe(agyParsers.extractAgyImagePromptCapability)
    expect(agyAdapter.extractAgyHttpMcpCapability).toBe(agyParsers.extractAgyHttpMcpCapability)
    expect(agyAdapter.extractAgySystemPromptAppendCapability).toBe(
      agyParsers.extractAgySystemPromptAppendCapability
    )
    expect(agyAdapter.extractAgyAutoReviewCapability).toBe(agyParsers.extractAgyAutoReviewCapability)
    expect(agyAdapter.extractAgyNativeForkCapability).toBe(agyParsers.extractAgyNativeForkCapability)
    expect(agyAdapter.extractAgyAutoReview).toBe(agyParsers.extractAgyAutoReview)
    expect(agyAdapter.extractAgyEscalationReason).toBe(agyParsers.extractAgyEscalationReason)
    expect(agyAdapter.extractAgyApprovalDiffPreviews).toBe(agyParsers.extractAgyApprovalDiffPreviews)
    expect(agyAdapter.extractAgyThoughtLevelConfig).toBe(agyParsers.extractAgyThoughtLevelConfig)
    expect(agyAdapter.extractPatchbayHostMcpCall).toBe(agyParsers.extractPatchbayHostMcpCall)
    expect(agyAdapter.buildAgyPromptBlocks).toBe(agyParsers.buildAgyPromptBlocks)
    expect(agyAdapter.buildAgyAcpArgs).toBe(agyParsers.buildAgyAcpArgs)
    expect(agyAdapter.mapModeToAgyAcp).toBe(agyParsers.mapModeToAgyAcp)
    expect(agyAdapter.isAgyAutoModeUnavailableError).toBe(agyParsers.isAgyAutoModeUnavailableError)
    expect(agyAdapter.extractAgyResetTimeHint).toBe(agyParsers.extractAgyResetTimeHint)
    expect(agyAdapter.isAgySessionNotFoundError).toBe(agyParsers.isAgySessionNotFoundError)
    expect(agyAdapter.classifyAgyRpcError).toBe(agyParsers.classifyAgyRpcError)
    expect(agyAdapter.normalizeAgyUsage).toBe(agyParsers.normalizeAgyUsage)
    expect(agyAdapter.normalizeAgentStepStatus).toBe(agyParsers.normalizeAgentStepStatus)
    expect(agyAdapter.isAgyStepsToolUpdate).toBe(agyParsers.isAgyStepsToolUpdate)
    expect(agyAdapter.isAgyFocusToolUpdate).toBe(agyParsers.isAgyFocusToolUpdate)
    expect(agyAdapter.isAgyQuestionToolUpdate).toBe(agyParsers.isAgyQuestionToolUpdate)
    expect(agyAdapter.extractAgyQuestionsUpdate).toBe(agyParsers.extractAgyQuestionsUpdate)
    expect(agyAdapter.extractAgyStepsUpdate).toBe(agyParsers.extractAgyStepsUpdate)
    expect(agyAdapter.extractAgyFocusUpdate).toBe(agyParsers.extractAgyFocusUpdate)
    expect(agyAdapter.extractAgyRateLimitInfo).toBe(agyParsers.extractAgyRateLimitInfo)
  })
})

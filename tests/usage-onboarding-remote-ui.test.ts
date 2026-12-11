import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { EnvironmentProbeResult, UsageTotals, UsageTrendBucket } from '@shared/types'
import {
  getCliInstallHint,
  resolveOnboardingDefaultEngine
} from '@renderer/utils/onboardingHelpers'
import {
  formatPairingCodeInput,
  getPairingCodeValidationState
} from '@renderer/utils/remoteHostHelpers'
import {
  buildStackedBarSegments,
  buildTokenBreakdownSegments,
  buildTrendChartModel,
  buildTrendLineChartModel,
  computeTrendLineHitZones,
  formatQuotaWindowPercentages,
  resolveModelsForEngine,
  shouldClearModelOnEngineChange,
  validateCustomDateRange
} from '@renderer/utils/usageReportHelpers'

const repoRoot = path.resolve(__dirname, '..')

function makeProbe(agyOk: boolean, codexOk: boolean): EnvironmentProbeResult {
  return {
    checkedAt: 1700000000000,
    agy: {
      name: 'agy',
      available: agyOk,
      version: agyOk ? '1.5.21' : null,
      executablePath: agyOk ? 'agy' : null,
      message: agyOk ? 'ok' : 'missing'
    },
    codex: {
      name: 'codex',
      available: codexOk,
      version: codexOk ? '0.172.0' : null,
      executablePath: codexOk ? 'codex' : null,
      message: codexOk ? 'ok' : 'missing'
    },
    git: {
      name: 'git',
      available: true,
      version: '2.50.0',
      executablePath: 'git',
      message: 'ok'
    },
    svn: {
      name: 'svn',
      available: false,
      version: null,
      executablePath: null,
      message: 'missing'
    }
  }
}

describe('P5.8b UsageReport, OnboardingWizard & RemoteHostConnect UI Helpers & Guards', () => {
  describe('UsageReport pure chart, stacked bar & filter helpers', () => {
    it('builds responsive line chart coordinates, area paths, and bounded xTicks cleanly', () => {
      const empty = buildTrendLineChartModel([])
      expect(empty.points).toHaveLength(0)
      expect(empty.totalLinePath).toBe('')
      expect(empty.xTicks).toHaveLength(0)

      const makeBucket = (day: number, total: number, cached: number): UsageTrendBucket => ({
        bucketKey: `2026-12-${String(day).padStart(2, '0')}`,
        bucketStartTs: Date.UTC(2026, 11, day),
        turnCount: total > 0 ? 2 : 0,
        inputTokens: total,
        outputTokens: 0,
        cachedReadTokens: cached,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: total,
        cacheHitRate: total > 0 ? cached / total : 0,
        avgDurationMs: 120
      })

      // Single point centers horizontally with no area polygon
      const single = buildTrendLineChartModel([makeBucket(1, 50_000, 10_000)], {
        width: 400,
        height: 140
      })
      expect(single.points).toHaveLength(1)
      expect(single.points[0].x).toBe(200)
      expect(single.totalAreaPath).toBe('')
      expect(single.xTicks).toHaveLength(1)

      // Many buckets sample xTicks to <= maxXTicks and clamp cached <= total
      const manyBuckets = Array.from({ length: 14 }, (_, i) =>
        makeBucket(i + 1, (i + 1) * 100_000, i === 5 ? 999_999 : i * 40_000)
      )
      const multi = buildTrendLineChartModel(manyBuckets, { width: 680, height: 148, maxXTicks: 7 })
      expect(multi.points).toHaveLength(14)
      expect(multi.maxTokens).toBe(1_400_000)
      expect(multi.midTokens).toBe(700_000)
      expect(multi.totalLinePath.startsWith('M')).toBe(true)
      expect(multi.totalAreaPath.endsWith('Z')).toBe(true)
      expect(multi.cachedLinePath.startsWith('M')).toBe(true)
      expect(multi.xTicks.length).toBeLessThanOrEqual(7)
      // Defensive clamp: cachedY must never rise above totalY
      expect(multi.points[5].cachedY).toBeGreaterThanOrEqual(multi.points[5].totalY)

      // Hit zones align tightly around actual point xPct midpoints and tile [0, 100] without gaps
      const three = buildTrendLineChartModel(
        [makeBucket(1, 100, 10), makeBucket(2, 200, 20), makeBucket(3, 300, 30)],
        { width: 680, height: 148 }
      )
      const zones = computeTrendLineHitZones(three.points)
      expect(zones).toHaveLength(3)
      expect(zones[0].leftPct).toBe(0)
      expect(zones[2].leftPct + zones[2].widthPct).toBeCloseTo(100, 1)
      // Each point lies strictly inside its own hit zone and adjacent zones touch seamlessly
      for (let i = 0; i < three.points.length; i++) {
        const pt = three.points[i]!
        const z = zones[i]!
        expect(pt.xPct).toBeGreaterThanOrEqual(z.leftPct)
        expect(pt.xPct).toBeLessThanOrEqual(z.leftPct + z.widthPct)
        if (i > 0) {
          const prev = zones[i - 1]!
          expect(z.leftPct).toBeCloseTo(prev.leftPct + prev.widthPct, 1)
        }
      }
      // Middle point at 50% spans symmetrically from ~26% to ~74% instead of flex 33.3%..66.7%
      expect(zones[1].leftPct).toBeLessThan(30)
      expect(zones[1].leftPct + zones[1].widthPct).toBeGreaterThan(70)
    })

    it('computes bounded CSS bar heights and cached ratios with readable short labels', () => {
      const buckets: UsageTrendBucket[] = [
        {
          bucketKey: '2026-12-01',
          bucketStartTs: 1796083200000,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          avgDurationMs: null
        },
        {
          bucketKey: '2026-12-02',
          bucketStartTs: 1796169600000,
          turnCount: 1,
          inputTokens: 10,
          outputTokens: 5,
          cachedReadTokens: 20, // defensive clamp: cached > total must clamp to 100%
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 15,
          cacheHitRate: 1,
          avgDurationMs: 250
        },
        {
          bucketKey: '2026-12-03',
          bucketStartTs: 1796256000000,
          turnCount: 4,
          inputTokens: 100_000,
          outputTokens: 20_000,
          cachedReadTokens: 60_000,
          cachedWriteTokens: 500,
          reasoningTokens: 1_000,
          totalTokens: 120_000,
          cacheHitRate: 0.6,
          avgDurationMs: 1200
        },
        {
          bucketKey: '2026-W49',
          bucketStartTs: 1796342400000,
          turnCount: 2,
          inputTokens: 50_000,
          outputTokens: 10_000,
          cachedReadTokens: 15_000,
          cachedWriteTokens: 200,
          reasoningTokens: 400,
          totalTokens: 60_000,
          cacheHitRate: 0.3,
          avgDurationMs: 800
        }
      ]

      const model = buildTrendChartModel(buckets)
      expect(model.maxTokens).toBe(120_000)
      expect(model.midTokens).toBe(60_000)
      expect(model.bars).toHaveLength(4)

      // Zero bucket stays zero height
      expect(model.bars[0].isZero).toBe(true)
      expect(model.bars[0].totalHeightPct).toBe(0)
      expect(model.bars[0].shortLabel).toBe('12-01')

      // Tiny non-zero bucket gets 4% minimum visible height; cached overlay clamped at 100%
      expect(model.bars[1].isZero).toBe(false)
      expect(model.bars[1].totalHeightPct).toBe(4)
      expect(model.bars[1].cachedHeightPct).toBe(100)

      // Peak bucket reaches 100% with 50% cached read ratio (60k / 120k)
      expect(model.bars[2].totalHeightPct).toBe(100)
      expect(model.bars[2].cachedHeightPct).toBe(50)

      // Half bucket reaches 50%, week key stays short
      expect(model.bars[3].totalHeightPct).toBe(50)
      expect(model.bars[3].shortLabel).toBe('W49')
      expect(buildTrendChartModel([]).bars).toEqual([])
    })

    it('builds non-overflowing flex-grow stacked bar segments with Obsidian CSS tokens and empty state', () => {
      const zeroTotals: UsageTotals = {
        turnCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        cacheHitRate: 0,
        avgDurationMs: null
      }
      const zeroSegments = buildTokenBreakdownSegments(zeroTotals)
      expect(buildStackedBarSegments(zeroSegments)).toEqual([])
      for (const seg of zeroSegments) {
        expect(seg.color.startsWith('var(--')).toBe(true)
      }

      const skewedTotals: UsageTotals = {
        turnCount: 3,
        inputTokens: 1_000_000,
        outputTokens: 2,
        cachedReadTokens: 999_998,
        cachedWriteTokens: 1,
        reasoningTokens: 1,
        totalTokens: 1_000_002,
        cacheHitRate: 0.999998,
        avgDurationMs: 420
      }
      const stacked = buildStackedBarSegments(buildTokenBreakdownSegments(skewedTotals))
      expect(stacked).toHaveLength(5)
      expect(stacked.every((s) => s.flexGrow === s.tokens && s.flexGrow > 0)).toBe(true)
      expect(stacked.reduce((acc, s) => acc + s.tokens, 0)).toBe(skewedTotals.totalTokens)
      expect(stacked.reduce((acc, s) => acc + s.ratio, 0)).toBeCloseTo(1, 10)
    })

    it('validates reversed custom date ranges and engine/model filter coupling', () => {
      expect(validateCustomDateRange('7d', '2026-12-10', '2026-12-01')).toBeNull()
      expect(validateCustomDateRange('custom', '2026-12-01', '2026-12-10')).toBeNull()
      expect(validateCustomDateRange('custom', '2026-12-10', '2026-12-10')).toBeNull()
      expect(validateCustomDateRange('custom', '2026-12-10', '2026-12-01')).toMatch(/开始日期不能晚于结束日期/)

      const pairs = [
        { engine: 'agy' as const, model: 'gemini-4-neon' },
        { engine: 'agy' as const, model: 'gemini-4-flash' },
        { engine: 'codex' as const, model: 'gpt-5-codex' }
      ]
      expect(resolveModelsForEngine(pairs, 'agy', '')).toEqual(['gemini-4-flash', 'gemini-4-neon'])
      expect(resolveModelsForEngine(pairs, 'codex', '')).toEqual(['gpt-5-codex'])
      expect(resolveModelsForEngine(pairs, '', '')).toEqual([
        'gemini-4-flash',
        'gemini-4-neon',
        'gpt-5-codex'
      ])

      expect(shouldClearModelOnEngineChange(pairs, 'codex', 'gemini-4-neon')).toBe(true)
      expect(shouldClearModelOnEngineChange(pairs, 'agy', 'gemini-4-neon')).toBe(false)
      expect(shouldClearModelOnEngineChange(pairs, '', 'gemini-4-neon')).toBe(false)

      expect(formatQuotaWindowPercentages(18.4)).toEqual({ usedPct: 18, remainingPct: 82 })
      expect(formatQuotaWindowPercentages(120)).toEqual({ usedPct: 100, remainingPct: 0 })
      expect(formatQuotaWindowPercentages(-5)).toEqual({ usedPct: 0, remainingPct: 100 })
    })
  })

  describe('OnboardingWizard CLI copy snippets & dynamic engine recommendation', () => {
    it('provides copyable CLI commands for every probed tool', () => {
      for (const tool of ['agy', 'codex', 'git', 'svn'] as const) {
        const hint = getCliInstallHint(tool)
        expect(hint.commands.length).toBeGreaterThan(0)
        for (const snippet of hint.commands) {
          expect(snippet.label.trim().length).toBeGreaterThan(0)
          expect(snippet.command.trim().length).toBeGreaterThan(0)
        }
      }
      expect(getCliInstallHint('codex').commands.some((c) => c.command.includes('@openai/codex'))).toBe(
        true
      )
      expect(getCliInstallHint('agy').commands.some((c) => c.command.includes('agy'))).toBe(true)
    })

    it('dynamically picks an available engine when preferred engine is unavailable', () => {
      expect(resolveOnboardingDefaultEngine(makeProbe(false, true), 'agy')).toBe('codex')
      expect(resolveOnboardingDefaultEngine(makeProbe(true, false), 'codex')).toBe('agy')
      expect(resolveOnboardingDefaultEngine(makeProbe(true, true), 'codex')).toBe('codex')
      expect(resolveOnboardingDefaultEngine(null, 'codex')).toBe('codex')
    })
  })

  describe('RemoteHost live pairing code formatting & validation', () => {
    it('formats typing into XXXX-XXXX and reports character count, illegal chars, and valid state', () => {
      expect(formatPairingCodeInput('')).toBe('')
      expect(formatPairingCodeInput('abcd')).toBe('ABCD')
      expect(formatPairingCodeInput('abcd23')).toBe('ABCD-23')
      expect(formatPairingCodeInput('abcd-2345-extra')).toBe('ABCD-2345')

      expect(getPairingCodeValidationState('')).toMatchObject({
        charCount: 0,
        isValid: false,
        status: 'empty',
        message: '0/8'
      })
      expect(getPairingCodeValidationState('abc')).toMatchObject({
        charCount: 3,
        isValid: false,
        status: 'incomplete',
        message: '3/8'
      })
      expect(getPairingCodeValidationState('ABCD01IO')).toMatchObject({
        charCount: 8,
        isValid: false,
        hasInvalidChars: true,
        status: 'invalid-chars'
      })
      expect(getPairingCodeValidationState('abcd2345')).toMatchObject({
        formatted: 'ABCD-2345',
        charCount: 8,
        isValid: true,
        hasInvalidChars: false,
        status: 'valid'
      })
    })
  })

  describe('Component structural & regression guards', () => {
    it('removes SVG stretch chart from UsageReportModal and wires ModalShell across all 3 modals', () => {
      const usageSrc = fs.readFileSync(
        path.join(repoRoot, 'src/renderer/components/UsageReportModal.tsx'),
        'utf8'
      )
      const onboardingSrc = fs.readFileSync(
        path.join(repoRoot, 'src/renderer/components/OnboardingWizardModal.tsx'),
        'utf8'
      )
      const remoteSrc = fs.readFileSync(
        path.join(repoRoot, 'src/renderer/components/RemoteHostConnectView.tsx'),
        'utf8'
      )

      expect(usageSrc).not.toContain('preserveAspectRatio="none"')
      expect(usageSrc).not.toContain('<svg')
      expect(usageSrc).toContain('<ModalShell')
      expect(usageSrc).toContain('usage-bar-chart')

      expect(onboardingSrc).toContain('<ModalShell')
      expect(onboardingSrc).toContain('onboarding-stepper')
      expect(onboardingSrc).toContain('onboarding-cli-cmds')
      // Duplicate IDE <select> removed in favor of semantic radio cards
      expect(onboardingSrc).not.toContain('<option value="vscode">')
      expect(onboardingSrc).toContain('role="radiogroup"')

      expect(remoteSrc).toContain('<ModalShell')
      expect(remoteSrc).toContain('confirmAction(')
      expect(remoteSrc).toContain('e.stopPropagation()')
      expect(remoteSrc).toContain('isValidPairingCode')
      expect(remoteSrc).toContain('formatPairingCodeInput')
      // Browser desktop outage banner must no longer be gated behind `&& isLocalElectron`
      expect(remoteSrc).not.toContain('banner.showReconnectNow && isLocalElectron')
      expect(remoteSrc).toContain('返回配对页')
    })
  })
})

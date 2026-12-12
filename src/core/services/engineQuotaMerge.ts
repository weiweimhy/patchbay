import type { RateLimitInfo } from '@shared/events'
import { cloneRateLimitInfo } from './AgyQuotaService'

/**
 * Pure helper that reconciles an incoming engine quota / rate-limit snapshot with the
 * previously cached snapshot:
 * - `'replace'`: full probe refresh (e.g. CLI quota poll) replaces windows & alerts cleanly
 *   while preserving supplementary session metadata (`tier`) omitted by CLI probes.
 * - `'merge'`: sparse rolling session update (e.g. Codex `account/rateLimits/updated`)
 *   synchronizes matching multi-bucket `groups` entries without clobbering primary windows
 *   when the update belongs exclusively to a secondary bucket.
 */
export function mergeEngineQuotaRateLimit(
  prev: RateLimitInfo | null,
  rateLimit: RateLimitInfo,
  mode: 'merge' | 'replace' = 'merge'
): RateLimitInfo {
  if (mode === 'replace') {
    const nextReplaced: RateLimitInfo = {
      ...cloneRateLimitInfo(rateLimit),
      // Preserve supplementary session metadata (e.g. AGY tier) not returned by CLI usage probes
      ...(rateLimit.tier === undefined && prev?.tier !== undefined ? { tier: prev.tier } : {})
    }
    return cloneRateLimitInfo(nextReplaced)
  }

  let nextGroups =
    rateLimit.groups && rateLimit.groups.length > 0 ? rateLimit.groups : prev?.groups
  let isSecondaryBucketOnly = false

  // When a sparse rolling update (e.g. Codex `account/rateLimits/updated`) omits `groups`,
  // keep any cached multi-bucket `groups` in sync so multi-bucket cards reflect the latest window.
  if ((!rateLimit.groups || rateLimit.groups.length === 0) && prev?.groups && prev.groups.length > 0) {
    const targetId = rateLimit.limitId ?? prev.limitId
    const targetIdx = targetId
      ? prev.groups.findIndex((g) => g.id.toLowerCase() === targetId.toLowerCase())
      : prev.groups.findIndex((g) => g.id.toLowerCase() === 'codex')
    const resolvedIdx = targetIdx >= 0 ? targetIdx : !rateLimit.limitId ? 0 : -1
    if (resolvedIdx >= 0) {
      const prevGroup = prev.groups[resolvedIdx]!
      if (
        rateLimit.limitId &&
        prev.limitId &&
        rateLimit.limitId.toLowerCase() !== prev.limitId.toLowerCase()
      ) {
        isSecondaryBucketOnly = true
      }
      nextGroups = prev.groups.map((g, idx) =>
        idx !== resolvedIdx
          ? g
          : {
              ...g,
              ...(rateLimit.limitName ? { name: rateLimit.limitName } : {}),
              primary: rateLimit.primary
                ? { ...rateLimit.primary }
                : prevGroup.primary
                  ? { ...prevGroup.primary }
                  : undefined,
              secondary: rateLimit.secondary
                ? { ...rateLimit.secondary }
                : prevGroup.secondary
                  ? { ...prevGroup.secondary }
                  : undefined,
              credits: rateLimit.credits !== undefined ? rateLimit.credits : prevGroup.credits,
              individualLimit:
                rateLimit.individualLimit !== undefined
                  ? rateLimit.individualLimit
                  : prevGroup.individualLimit,
              spendControlReached:
                rateLimit.spendControlReached !== undefined
                  ? rateLimit.spendControlReached
                  : prevGroup.spendControlReached
            }
      )
    }
  }

  const nextMerged: RateLimitInfo =
    isSecondaryBucketOnly && prev
      ? {
          ...prev,
          planType: rateLimit.planType ?? prev.planType,
          tier: rateLimit.tier ?? prev.tier,
          groups: nextGroups,
          ordinaryUsageAllowed:
            rateLimit.ordinaryUsageAllowed !== undefined
              ? rateLimit.ordinaryUsageAllowed
              : prev.ordinaryUsageAllowed
        }
      : {
          limitId: rateLimit.limitId ?? prev?.limitId,
          limitName: rateLimit.limitName ?? prev?.limitName,
          planType: rateLimit.planType ?? prev?.planType,
          tier: rateLimit.tier ?? prev?.tier,
          primary: rateLimit.primary
            ? { ...rateLimit.primary }
            : prev?.primary
              ? { ...prev.primary }
              : undefined,
          secondary: rateLimit.secondary
            ? { ...rateLimit.secondary }
            : prev?.secondary
              ? { ...prev.secondary }
              : undefined,
          groups: nextGroups,
          credits: rateLimit.credits !== undefined ? rateLimit.credits : prev?.credits,
          individualLimit:
            rateLimit.individualLimit !== undefined
              ? rateLimit.individualLimit
              : prev?.individualLimit,
          spendControlReached:
            rateLimit.spendControlReached !== undefined
              ? rateLimit.spendControlReached
              : prev?.spendControlReached,
          ordinaryUsageAllowed:
            rateLimit.ordinaryUsageAllowed !== undefined
              ? rateLimit.ordinaryUsageAllowed
              : prev?.ordinaryUsageAllowed
        }

  return cloneRateLimitInfo(nextMerged)
}

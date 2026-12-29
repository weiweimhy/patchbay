import type { CliCompatibilityStatus } from '@shared/types'

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: readonly (number | string)[]
  /** Canonical SemVer string without leading "v", e.g. "0.2.0" or "0.2.0-beta.1". */
  normalized: string
}

/**
 * Recommended minimum CLI versions aligned with Patchbay's verified protocol baselines:
 * - agy >= 1.5.21: verified `agy acp --sandbox --process-per-session` baseline
 * - codex >= 0.172.0: verified `codex app-server` v2 stable protocol subset baseline
 * - workbuddy >= 2.180.0: verified CodeBuddy Code / WorkBuddy `--acp` baseline
 */
export const CLI_VERSION_BASELINES = {
  agy: '1.5.21',
  codex: '0.172.0',
  workbuddy: '2.180.0'
} as const

const SEMVER_EXTRACT_RE =
  /(?:^|[^0-9A-Za-z])(?:rust-v|v)?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/

function parsePrereleaseIdentifiers(raw: string | undefined): (number | string)[] {
  if (!raw) return []
  return raw
    .split('.')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part.toLowerCase()))
}

/**
 * Extract the first semantic version from arbitrary CLI output or Git tags
 * (e.g. "v0.2.0", "codex-cli 0.179.0", "rust-v0.179.0", "1.6.1").
 */
export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = SEMVER_EXTRACT_RE.exec(trimmed)
  if (!match) return null
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prerelease = parsePrereleaseIdentifiers(match[4])
  const prereleaseSuffix = prerelease.length > 0 ? `-${prerelease.join('.')}` : ''
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prereleaseSuffix}`
  }
}

export function normalizeSemverString(raw: string | null | undefined): string | null {
  return parseSemver(raw)?.normalized ?? null
}

/**
 * Compare two SemVer strings according to SemVer 2.0.0 precedence rules.
 * Returns -1 if a < b, 0 if a == b, 1 if a > b, or null if either side cannot be parsed.
 */
export function compareSemver(
  a: string | ParsedSemver | null | undefined,
  b: string | ParsedSemver | null | undefined
): -1 | 0 | 1 | null {
  const pa = typeof a === 'string' || a == null ? parseSemver(a) : a
  const pb = typeof b === 'string' || b == null ? parseSemver(b) : b
  if (!pa || !pb) return null

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') {
      return ai > bi ? 1 : -1
    }
    // Numeric identifiers always have lower precedence than non-numeric identifiers
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai > bi ? 1 : -1
  }
  return 0
}

export function isVersionNewer(
  candidate: string | null | undefined,
  current: string | null | undefined
): boolean {
  const cmp = compareSemver(candidate, current)
  return cmp === 1
}

export const DEFAULT_GITHUB_REPO_OWNER = 'weiweimhy'
export const DEFAULT_GITHUB_REPO_NAME = 'patchbay'

const ALLOWED_GITHUB_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

export function sanitizeGitHubReleaseUrl(
  rawUrl: unknown,
  repoOwner: string,
  repoName: string
): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.port) return null
    const host = parsed.hostname.toLowerCase()
    if (!ALLOWED_GITHUB_DOWNLOAD_HOSTS.has(host)) return null
    if (host === 'github.com') {
      const expectedPrefix = `/${repoOwner}/${repoName}/`.toLowerCase()
      if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
        return null
      }
    }
    return parsed.toString()
  } catch {
    return null
  }
}

export function evaluateCliCompatibility(
  available: boolean,
  detectedVersion: string | null,
  minRecommendedVersion: string | null
): CliCompatibilityStatus {
  if (!available) return 'missing'
  if (!minRecommendedVersion) return 'compatible'
  const cmp = compareSemver(detectedVersion, minRecommendedVersion)
  if (cmp === null) return 'unknown'
  return cmp < 0 ? 'outdated' : 'compatible'
}

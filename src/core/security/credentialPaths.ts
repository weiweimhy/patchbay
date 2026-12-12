const CREDENTIAL_DIR_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.azure'
])

const CREDENTIAL_EXACT_FILENAMES = new Set([
  'auth.json',
  'oauth_creds.json',
  'cookies.txt',
  'cookies.sqlite',
  'credentials.json',
  'application_default_credentials.json',
  'token.json',
  'tokens.json',
  'secret.json',
  'secrets.json',
  'keychain.json',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_ecdsa.pub',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials'
])

const CREDENTIAL_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^auth[._-].+\.json$/i,
  /^oauth[._-].+\.json$/i,
  /\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx|crt|cer|der)$/i
]

function normalizeSegmentForMatch(rawSegment: string, isLeadingWinDrive: boolean): string {
  if (isLeadingWinDrive) return rawSegment.toLowerCase()
  return rawSegment
    .replace(/:.*$/, '')
    .replace(/[.\s]+$/g, '')
    .toLowerCase()
}

/**
 * Checks whether a path points inside known credential directories or matches sensitive
 * token/key filenames, normalizing mixed Windows/POSIX slashes, trailing dots/spaces, and NTFS ADS.
 */
export function isCredentialBlacklistedPath(targetPath: string): boolean {
  if (typeof targetPath !== 'string') return false
  const trimmed = targetPath.trim()
  if (!trimmed) return false
  const normalized = trimmed.replace(/\\/g, '/')
  const rawSegments = normalized.split('/').filter(Boolean)
  if (rawSegments.length === 0) return false

  const cleanedSegments = rawSegments.map((seg, idx) =>
    normalizeSegmentForMatch(seg, idx === 0 && /^[a-z]:$/i.test(seg))
  )

  for (let i = 0; i < cleanedSegments.length; i++) {
    const seg = cleanedSegments[i]
    if (CREDENTIAL_DIR_SEGMENTS.has(seg)) {
      return true
    }
    if (
      i > 0 &&
      seg === 'hosts.yml' &&
      cleanedSegments[i - 1] === 'gh'
    ) {
      return true
    }
  }

  const base = cleanedSegments[cleanedSegments.length - 1]
  if (!base || /^[a-z]:$/i.test(base)) return false
  if (CREDENTIAL_EXACT_FILENAMES.has(base)) return true
  for (const re of CREDENTIAL_BASENAME_PATTERNS) {
    if (re.test(base)) return true
  }
  return false
}

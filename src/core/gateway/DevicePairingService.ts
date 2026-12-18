import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  PairedDeviceInfo,
  PairExchangeRequest,
  PairingAllowedKind,
  PairingTicketView,
  RemoteDeviceKind
} from '@shared/gateway'
import { isPrivateIpv4, validateGatewayPublicBaseUrl } from '@shared/gatewayUrl'
import { MAX_PAIRING_LAN_URLS, TLS_PIN_SHA256_RE } from '@shared/pairing'

export type PairingSource = 'loopback' | 'lan'

type RevocationListener = (deviceId: string, reason: string) => void
interface PairingOptions {
  now?: () => number
  pairingTtlMs?: number
  cooldownMs?: number
  maxFailedAttempts?: number
  authWindowMs?: number
  authCooldownMs?: number
  maxAuthFailedAttempts?: number
  onDeviceRevoked?: RevocationListener
}
interface DeviceRow {
  id: string
  name: string
  device_kind: RemoteDeviceKind
  token_prefix: string
  token_salt: string
  token_hash: string
  scopes_json: string
  created_at: number
  last_seen_at: number | null
  last_remote_addr: string | null
  revoked_at: number | null
}

function deviceInfo(row: DeviceRow, activeConnections = 0): PairedDeviceInfo {
  return {
    id: row.id, name: row.name, deviceKind: row.device_kind, tokenPrefix: row.token_prefix,
    scopes: JSON.parse(row.scopes_json), createdAt: row.created_at, lastSeenAt: row.last_seen_at,
    lastRemoteAddr: row.last_remote_addr, revokedAt: row.revoked_at, activeConnections
  }
}

const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

export class DevicePairingService {
  private readonly now: () => number
  private readonly listeners = new Set<RevocationListener>()
  private ticket: { code: string; expiresAt: number; failures: number; allowedKind: PairingAllowedKind } | null = null
  private readonly pairFailures = new Map<PairingSource, { failures: number[]; lockedUntil: number }>()
  private globalPairFailures: number[] = []
  private readonly authFailures = new Map<string, { failures: number[]; lockedUntil: number }>()

  constructor(private readonly db: Database.Database, private readonly options: PairingOptions = {}) {
    this.now = options.now ?? Date.now
    if (options.onDeviceRevoked) this.listeners.add(options.onDeviceRevoked)
  }

  onDeviceRevoked(listener: RevocationListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  createPairingCode(
    baseUrl: string,
    options?: { lanUrls?: string[]; tlsPinSha256?: string; allowedKind?: PairingAllowedKind }
  ): PairingTicketView {
    const code = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('')
    const ttlMs = this.options.pairingTtlMs ?? 120_000
    const expiresAt = this.now() + ttlMs
    const allowedKind: PairingAllowedKind =
      options?.allowedKind === 'remote-desktop' ? 'remote-desktop' : 'mobile'
    this.ticket = { code, expiresAt, failures: 0, allowedKind }
    const validLanUrls: string[] = []
    if (Array.isArray(options?.lanUrls)) {
      const seen = new Set<string>()
      for (const raw of options.lanUrls) {
        if (typeof raw !== 'string') continue
        const validated = validateGatewayPublicBaseUrl(raw)
        if (!validated.valid || !validated.normalized || !validated.normalized.startsWith('https://')) continue
        if (!isPrivateIpv4(new URL(validated.normalized).hostname)) continue
        if (seen.has(validated.normalized)) continue
        seen.add(validated.normalized)
        validLanUrls.push(validated.normalized)
        if (validLanUrls.length >= MAX_PAIRING_LAN_URLS) break
      }
    }
    const validPin =
      typeof options?.tlsPinSha256 === 'string' && TLS_PIN_SHA256_RE.test(options.tlsPinSha256)
        ? options.tlsPinSha256
        : null
    if (validLanUrls.length > 0 && validPin) {
      return {
        code,
        ttlMs,
        expiresAt,
        baseUrl,
        entryUrl: baseUrl,
        allowedKind,
        lanUrls: validLanUrls,
        tlsPinSha256: validPin,
        qrPayload: JSON.stringify({
          v: 2,
          baseUrl,
          code,
          expiresAt,
          lanUrls: validLanUrls,
          tlsPinSha256: validPin
        })
      }
    }
    return {
      code,
      ttlMs,
      expiresAt,
      baseUrl,
      entryUrl: baseUrl,
      allowedKind,
      qrPayload: JSON.stringify({ v: 1, baseUrl, code, expiresAt })
    }
  }

  clearPendingPairingTicket(): void {
    this.ticket = null
  }

  private getPairBucket(source: PairingSource) {
    let bucket = this.pairFailures.get(source)
    if (!bucket) {
      bucket = { failures: [], lockedUntil: 0 }
      this.pairFailures.set(source, bucket)
    }
    return bucket
  }

  exchangePairingCode(input: PairExchangeRequest & { remoteAddr?: string | null; source?: PairingSource }) {
    const now = this.now()
    const limit = this.options.maxFailedAttempts ?? 5
    const globalLimit = limit * 4
    const source: PairingSource = input.source === 'lan' ? 'lan' : 'loopback'
    const bucket = this.getPairBucket(source)
    bucket.failures = bucket.failures.filter(ts => ts > now - 60_000)
    this.globalPairFailures = this.globalPairFailures.filter(ts => ts > now - 60_000)
    const computeRetryAfterSec = () => {
      const candidates: number[] = []
      if (bucket.lockedUntil > now) candidates.push(bucket.lockedUntil - now)
      if (bucket.failures.length >= limit && bucket.failures[0] !== undefined) {
        candidates.push(bucket.failures[0] + 60_000 - now)
      }
      if (this.globalPairFailures.length >= globalLimit && this.globalPairFailures[0] !== undefined) {
        candidates.push(this.globalPairFailures[0] + 60_000 - now)
      }
      const waitMs = candidates.length > 0 ? Math.max(...candidates) : (this.options.cooldownMs ?? 60_000)
      return Math.max(1, Math.ceil(waitMs / 1000))
    }
    if (this.ticket && now >= this.ticket.expiresAt) this.ticket = null
    if (now < bucket.lockedUntil || bucket.failures.length >= limit || this.globalPairFailures.length >= globalLimit) {
      return { ok: false, rateLimited: true, forbidden: false, retryAfterSec: computeRetryAfterSec() } as const
    }
    const code = typeof input.code === 'string' ? input.code.replace(/[\s-]/g, '').toUpperCase() : ''
    const bytes = Buffer.from(code)
    const name = typeof input.deviceName === 'string' ? input.deviceName.trim() : ''
    const kind = input.deviceKind ?? 'mobile-pwa'
    const recordFailure = () => {
      bucket.failures.push(now)
      this.globalPairFailures.push(now)
      if (this.ticket && ++this.ticket.failures >= limit) {
        this.ticket = null
      }
      if (bucket.failures.length >= limit) {
        bucket.lockedUntil = now + (this.options.cooldownMs ?? 60_000)
      }
      return bucket.failures.length >= limit || bucket.lockedUntil > now || this.globalPairFailures.length >= globalLimit
    }
    if (!this.ticket || bytes.length !== 8 || !crypto.timingSafeEqual(bytes, Buffer.from(this.ticket.code)) ||
        !name ||
        name.length > 160 ||
        (kind !== 'mobile-pwa' && kind !== 'mobile-android' && kind !== 'remote-desktop')) {
      const rateLimited = recordFailure()
      return { ok: false, rateLimited, forbidden: false, ...(rateLimited ? { retryAfterSec: computeRetryAfterSec() } : {}) } as const
    }
    const kindAllowed =
      this.ticket.allowedKind === 'remote-desktop'
        ? kind === 'remote-desktop'
        : kind === 'mobile-pwa' || kind === 'mobile-android'
    if (!kindAllowed) {
      const rateLimited = recordFailure()
      return { ok: false, rateLimited, forbidden: true, ...(rateLimited ? { retryAfterSec: computeRetryAfterSec() } : {}) } as const
    }
    this.ticket = null
    const deviceId = crypto.randomUUID()
    const token = 'pb_dev_' + crypto.randomBytes(32).toString('base64url')
    const salt = crypto.randomBytes(16).toString('hex')
    const hash = crypto.createHmac('sha256', salt).update(token).digest('hex')
    this.db.prepare(
      'INSERT INTO paired_devices (id,name,device_kind,token_prefix,token_salt,token_hash,created_at,last_remote_addr) VALUES (?,?,?,?,?,?,?,?)'
    ).run(deviceId, name, kind, token.slice(0, 10), salt, hash, now, input.remoteAddr ?? null)
    return { ok: true, deviceId, deviceName: name, deviceKind: kind, token } as const
  }

  private isAuthBucketLocked(key: string, now: number, windowMs: number, limit: number): boolean {
    const bucket = this.authFailures.get(key)
    if (!bucket) return false
    if (bucket.lockedUntil > 0) {
      if (bucket.lockedUntil > now) return true
      this.authFailures.delete(key)
      return false
    }
    bucket.failures = bucket.failures.filter((ts) => now - ts < windowMs)
    if (bucket.failures.length >= limit) {
      return true
    }
    if (bucket.failures.length === 0) {
      this.authFailures.delete(key)
    }
    return false
  }

  private recordAuthFailure(
    key: string,
    now: number,
    windowMs: number,
    cooldownMs: number,
    limit: number
  ): boolean {
    let bucket = this.authFailures.get(key)
    if (!bucket) {
      if (this.authFailures.size >= 256) {
        const oldestKey = this.authFailures.keys().next().value
        if (oldestKey !== undefined) this.authFailures.delete(oldestKey)
      }
      bucket = { failures: [], lockedUntil: 0 }
      this.authFailures.set(key, bucket)
    }
    bucket.failures = bucket.failures.filter((ts) => now - ts < windowMs)
    bucket.failures.push(now)
    if (bucket.failures.length >= limit) {
      bucket.lockedUntil = now + cooldownMs
      return true
    }
    return false
  }

  verifyDeviceToken(token: string, remoteAddr: string | null = null) {
    const now = this.now()
    const authWindowMs = this.options.authWindowMs ?? 60_000
    const authCooldownMs = this.options.authCooldownMs ?? 30_000
    const maxAuthFailures = this.options.maxAuthFailedAttempts ?? 8
    const globalLimit = maxAuthFailures * 4
    const addrKey = `addr:${remoteAddr || 'unknown'}`
    if (
      this.isAuthBucketLocked(addrKey, now, authWindowMs, maxAuthFailures) ||
      this.isAuthBucketLocked('__global__', now, authWindowMs, globalLimit)
    ) {
      return { ok: false, code: 'RATE_LIMITED', rateLimited: true } as const
    }

    if (typeof token === 'string' && /^pb_dev_[\w-]{43}$/.test(token)) {
      const candidates = this.db.prepare('SELECT * FROM paired_devices WHERE token_prefix = ?')
        .all(token.slice(0, 10)) as DeviceRow[]
      for (const row of candidates) {
        const hash = crypto.createHmac('sha256', row.token_salt).update(token).digest()
        const expected = Buffer.from(row.token_hash, 'hex')
        if (expected.length !== hash.length || !crypto.timingSafeEqual(hash, expected)) continue
        if (row.revoked_at !== null) {
          this.recordAuthFailure(addrKey, now, authWindowMs, authCooldownMs, maxAuthFailures)
          this.recordAuthFailure('__global__', now, authWindowMs, authCooldownMs, globalLimit)
          return { ok: false, code: 'REVOKED', deviceId: row.id } as const
        }
        this.authFailures.delete(addrKey)
        const isFirstConnection = row.last_seen_at === null
        row.last_seen_at = now
        row.last_remote_addr = remoteAddr
        this.db.prepare('UPDATE paired_devices SET last_seen_at=?, last_remote_addr=? WHERE id=?')
          .run(row.last_seen_at, remoteAddr, row.id)
        return { ok: true, device: deviceInfo(row), isFirstConnection } as const
      }
    }
    this.recordAuthFailure(addrKey, now, authWindowMs, authCooldownMs, maxAuthFailures)
    this.recordAuthFailure('__global__', now, authWindowMs, authCooldownMs, globalLimit)
    return { ok: false, code: 'INVALID_TOKEN' } as const
  }

  listDevices(activeConnectionCounts?: ReadonlyMap<string, number>): PairedDeviceInfo[] {
    const rows = this.db.prepare('SELECT * FROM paired_devices ORDER BY revoked_at IS NOT NULL, COALESCE(last_seen_at, created_at) DESC').all() as DeviceRow[]
    return rows.map(row => deviceInfo(row, activeConnectionCounts?.get(row.id)))
  }

  countActiveDevices(): number {
    return this.db.prepare('SELECT COUNT(*) FROM paired_devices WHERE revoked_at IS NULL').pluck().get() as number
  }

  revokeDevice(deviceId: string, reason = '设备已被主机吊销'): PairedDeviceInfo | null {
    const changed = this.db.prepare('UPDATE paired_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(this.now(), deviceId).changes
    if (changed) for (const listener of this.listeners) listener(deviceId, reason)
    const row = this.db.prepare('SELECT * FROM paired_devices WHERE id=?').get(deviceId) as DeviceRow | undefined
    return row ? deviceInfo(row) : null
  }
}

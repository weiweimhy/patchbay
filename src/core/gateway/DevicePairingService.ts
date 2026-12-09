import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import type { PairedDeviceInfo, PairExchangeRequest, PairingTicketView, RemoteDeviceKind } from '@shared/gateway'

type RevocationListener = (deviceId: string, reason: string) => void
interface PairingOptions {
  now?: () => number
  pairingTtlMs?: number
  cooldownMs?: number
  maxFailedAttempts?: number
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
  private ticket: { code: string; expiresAt: number; failures: number } | null = null
  private failures: number[] = []
  private lockedUntil = 0

  constructor(private readonly db: Database.Database, private readonly options: PairingOptions = {}) {
    this.now = options.now ?? Date.now
    if (options.onDeviceRevoked) this.listeners.add(options.onDeviceRevoked)
  }

  onDeviceRevoked(listener: RevocationListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  createPairingCode(baseUrl: string): PairingTicketView {
    const code = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('')
    const ttlMs = this.options.pairingTtlMs ?? 120_000
    const expiresAt = this.now() + ttlMs
    this.ticket = { code, expiresAt, failures: 0 }
    return { code, ttlMs, expiresAt, baseUrl, qrPayload: JSON.stringify({ v: 1, baseUrl, code, expiresAt }) }
  }

  clearPendingPairingTicket(): void {
    this.ticket = null
  }

  exchangePairingCode(input: PairExchangeRequest & { remoteAddr?: string | null }) {
    const now = this.now()
    const limit = this.options.maxFailedAttempts ?? 5
    this.failures = this.failures.filter(ts => ts > now - 60_000)
    if (this.ticket && now >= this.ticket.expiresAt) this.ticket = null
    if (now < this.lockedUntil || this.failures.length >= limit) {
      return { ok: false, rateLimited: true } as const
    }
    const code = typeof input.code === 'string' ? input.code.replace(/[\s-]/g, '').toUpperCase() : ''
    const bytes = Buffer.from(code)
    const name = typeof input.deviceName === 'string' ? input.deviceName.trim() : ''
    const kind = input.deviceKind ?? 'mobile-pwa'
    if (!this.ticket || bytes.length !== 8 || !crypto.timingSafeEqual(bytes, Buffer.from(this.ticket.code)) ||
        !name || name.length > 160 || (kind !== 'mobile-pwa' && kind !== 'remote-desktop')) {
      this.failures.push(now)
      if (this.ticket && ++this.ticket.failures >= limit) {
        this.ticket = null
        this.lockedUntil = now + (this.options.cooldownMs ?? 60_000)
      }
      return { ok: false, rateLimited: this.failures.length >= limit || this.lockedUntil > now } as const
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

  verifyDeviceToken(token: string, remoteAddr: string | null = null) {
    if (typeof token === 'string' && /^pb_dev_[\w-]{43}$/.test(token)) {
      const candidates = this.db.prepare('SELECT * FROM paired_devices WHERE token_prefix = ?')
        .all(token.slice(0, 10)) as DeviceRow[]
      for (const row of candidates) {
        const hash = crypto.createHmac('sha256', row.token_salt).update(token).digest()
        const expected = Buffer.from(row.token_hash, 'hex')
        if (expected.length !== hash.length || !crypto.timingSafeEqual(hash, expected)) continue
        if (row.revoked_at !== null) return { ok: false, code: 'REVOKED', deviceId: row.id } as const
        const isFirstConnection = row.last_seen_at === null
        row.last_seen_at = this.now()
        row.last_remote_addr = remoteAddr
        this.db.prepare('UPDATE paired_devices SET last_seen_at=?, last_remote_addr=? WHERE id=?')
          .run(row.last_seen_at, remoteAddr, row.id)
        return { ok: true, device: deviceInfo(row), isFirstConnection } as const
      }
    }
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

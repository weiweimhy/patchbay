import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LanNetworkInterface } from '@shared/gateway'
import { isPrivateIpv4 } from '@shared/gatewayUrl'
import { pad2 } from '@shared/runtimeGuards'
import type { PatchbayPaths } from '../paths'

export { isPrivateIpv4 }

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const LEADING_ZERO_RE = /^0\d/
const ENCRYPTED_KEY_PREFIX = 'PATCHBAY_ENC_V1:'
const MAX_SAN_IPS = 8

const OID_ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2'
const OID_COMMON_NAME = '2.5.4.3'
const OID_KEY_USAGE = '2.5.29.15'
const OID_SUBJECT_ALT_NAME = '2.5.29.17'
const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_EXT_KEY_USAGE = '2.5.29.37'
const OID_KP_SERVER_AUTH = '1.3.6.1.5.5.7.3.1'

const DEFAULT_VALIDITY_DAYS = 825
const CLOCK_SKEW_MS = 5 * 60 * 1000
const EXPIRY_RENEW_MARGIN_MS = 24 * 60 * 60 * 1000
const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface LanTlsCertBundle {
  certPem: string
  keyPem: string
  tlsPinSha256: string
  expiresAt: number
  sanIps: string[]
}

export interface LanTlsCertInfo {
  tlsPinSha256: string
  expiresAt: number
  sanIps: string[]
}

/**
 * Optional OS-backed secret storage adapter (e.g. Electron `safeStorage` / Windows DPAPI).
 * Injected from `src/main/` so `src/core/` stays strictly free of `electron` imports.
 */
export interface LanTlsSecretStorage {
  encrypt(plain: string): Buffer
  decrypt(cipher: Buffer): string
}

export interface LanTlsCertServiceOptions {
  now?: () => number
  validityDays?: number
  secretStorage?: LanTlsSecretStorage
}

export function listPrivateLanInterfaces(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): LanNetworkInterface[] {
  const seen = new Set<string>()
  const result: LanNetworkInterface[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.internal) continue
      const family = String(entry.family)
      if (family !== 'IPv4' && family !== '4') continue
      if (!isPrivateIpv4(entry.address)) continue
      if (seen.has(entry.address)) continue
      seen.add(entry.address)
      result.push({
        name,
        address: entry.address,
        netmask: entry.netmask,
        cidr: entry.cidr ?? null
      })
    }
  }
  result.sort((a, b) => a.address.localeCompare(b.address) || a.name.localeCompare(b.name))
  return result
}

export function isAllowedLanBindHost(
  host: string,
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>
): boolean {
  if (!isPrivateIpv4(host)) return false
  return listPrivateLanInterfaces(interfaces).some((iface) => iface.address === host)
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let rem = length
  while (rem > 0) {
    bytes.unshift(rem & 0xff)
    rem >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]))
}

function derInteger(input: number | Buffer): Buffer {
  let buf: Buffer
  if (typeof input === 'number') {
    if (input === 0) {
      buf = Buffer.from([0x00])
    } else {
      const bytes: number[] = []
      let rem = input
      while (rem > 0) {
        bytes.unshift(rem & 0xff)
        rem = Math.floor(rem / 256)
      }
      buf = Buffer.from(bytes)
    }
  } else {
    buf = Buffer.from(input)
  }
  let start = 0
  while (start < buf.length - 1 && buf[start] === 0x00) {
    start++
  }
  buf = buf.subarray(start)
  if ((buf[0]! & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0x00]), buf])
  }
  return derTag(0x02, buf)
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]))
}

function derOctetString(content: Buffer): Buffer {
  return derTag(0x04, content)
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'))
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((part) => Number.parseInt(part, 10))
  const bytes: number[] = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let value = parts[i]!
    if (value < 0x80) {
      bytes.push(value)
      continue
    }
    const encoded: number[] = [value & 0x7f]
    value >>>= 7
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80)
      value >>>= 7
    }
    bytes.push(...encoded)
  }
  return derTag(0x06, Buffer.from(bytes))
}

function derContext(tagNumber: number, content: Buffer, constructed = true): Buffer {
  return derTag((constructed ? 0xa0 : 0x80) | tagNumber, content)
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear()
  const body =
    `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad2(year % 100)}${body}`, 'ascii'))
  }
  return derTag(0x18, Buffer.from(`${String(year).padStart(4, '0')}${body}`, 'ascii'))
}

function ipv4ToBytes(ip: string): Buffer | null {
  const match = IPV4_RE.exec(ip)
  if (!match) return null
  const out = Buffer.alloc(4)
  for (let i = 0; i < 4; i++) {
    const part = match[i + 1]!
    if (LEADING_ZERO_RE.test(part)) return null
    const val = Number.parseInt(part, 10)
    if (val < 0 || val > 255) return null
    out[i] = val
  }
  return out
}

function derExtension(oid: string, critical: boolean, valueDer: Buffer): Buffer {
  const items: Buffer[] = [derOid(oid)]
  if (critical) items.push(derBoolean(true))
  items.push(derOctetString(valueDer))
  return derSequence(items)
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines: string[] = [`-----BEGIN ${label}-----`]
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64))
  }
  lines.push(`-----END ${label}-----`, '')
  return lines.join('\n')
}

export function computeSpkiPinSha256(x509: crypto.X509Certificate): string {
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256/${crypto.createHash('sha256').update(spkiDer).digest('base64')}`
}

export function extractSanIps(x509: crypto.X509Certificate): string[] {
  const raw = x509.subjectAltName ?? ''
  const ips: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed.startsWith('IP Address:')) continue
    const ip = trimmed.slice('IP Address:'.length).trim()
    if (ip && !ips.includes(ip)) ips.push(ip)
  }
  return ips
}

function writeFileAtomic(filePath: string, content: string, mode: number): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      fs.chmodSync(tmpPath, mode)
    } catch {
      // Windows ignores POSIX permission bits; OS user-profile isolation (or DPAPI wrapper) applies.
    }
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // ignore temp cleanup failure
    }
    throw err
  }
}

function signSelfSignedLanCert(
  privateKey: crypto.KeyObject,
  publicKey: crypto.KeyObject,
  options: {
    sanIps?: readonly string[]
    now?: number
    validityDays?: number
  } = {}
): LanTlsCertBundle {
  const now = options.now ?? Date.now()
  const validityDays = Math.max(1, Math.min(3650, Math.floor(options.validityDays ?? DEFAULT_VALIDITY_DAYS)))
  const notBefore = new Date(now - CLOCK_SKEW_MS)
  const notAfter = new Date(now + validityDays * MS_PER_DAY)

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

  const serialBytes = crypto.randomBytes(16)
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01

  // RFC 5758: ecdsa-with-SHA256 MUST omit algorithm parameters (no NULL).
  const sigAlg = derSequence([derOid(OID_ECDSA_WITH_SHA256)])
  const cnAttr = derSequence([derOid(OID_COMMON_NAME), derUtf8String('Patchbay LAN Gateway')])
  const name = derSequence([derSet([cnAttr])])
  const validity = derSequence([derTime(notBefore), derTime(notAfter)])

  const sanEntries: Buffer[] = [
    derContext(2, Buffer.from('patchbay.local', 'ascii'), false)
  ]
  const seenIps = new Set<string>()
  for (const rawIp of options.sanIps ?? []) {
    const ip = rawIp.trim()
    if (!ip || seenIps.has(ip) || !isPrivateIpv4(ip)) continue
    const ipBytes = ipv4ToBytes(ip)
    if (!ipBytes) continue
    seenIps.add(ip)
    sanEntries.push(derContext(7, ipBytes, false))
  }

  const extensions = derContext(
    3,
    derSequence([
      // basicConstraints: cA=FALSE (omitted per DER default rule)
      derExtension(OID_BASIC_CONSTRAINTS, true, derSequence([])),
      // keyUsage: digitalSignature (bit 0 -> 0x80, 7 unused trailing bits)
      derExtension(OID_KEY_USAGE, true, derBitString(Buffer.from([0x80]), 7)),
      // extKeyUsage: id-kp-serverAuth
      derExtension(OID_EXT_KEY_USAGE, false, derSequence([derOid(OID_KP_SERVER_AUTH)])),
      // subjectAltName: DNS:patchbay.local + private IPv4 addresses
      derExtension(OID_SUBJECT_ALT_NAME, false, derSequence(sanEntries))
    ])
  )

  const tbsCertificate = derSequence([
    derContext(0, derInteger(2)), // version v3 (2)
    derInteger(serialBytes),
    sigAlg,
    name, // issuer
    validity,
    name, // subject
    spkiDer,
    extensions
  ])

  const signature = crypto.sign('sha256', tbsCertificate, {
    key: privateKey,
    dsaEncoding: 'der'
  })

  const certDer = derSequence([tbsCertificate, sigAlg, derBitString(signature)])
  const certPem = derToPem('CERTIFICATE', certDer)

  const x509 = new crypto.X509Certificate(certPem)
  if (!x509.verify(publicKey)) {
    throw new Error('Generated LAN TLS certificate failed self-verification')
  }
  const tlsPinSha256 = computeSpkiPinSha256(x509)
  const expiresAt = x509.validToDate.getTime()

  return { certPem, keyPem, tlsPinSha256, expiresAt, sanIps: extractSanIps(x509) }
}

/**
 * Generates a zero-dependency self-signed ECDSA P-256 X.509v3 server certificate
 * with a fresh ECDSA P-256 key pair for LAN HTTPS/WSS transport with SPKI pinning.
 */
export function generateSelfSignedLanCert(options: {
  sanIps?: readonly string[]
  now?: number
  validityDays?: number
} = {}): LanTlsCertBundle {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1'
  })
  return signSelfSignedLanCert(privateKey, publicKey, options)
}

/**
 * Manages the persisted LAN TLS self-signed certificate and private key under
 * `<dataRoot>/certs/`. When an OS `secretStorage` adapter (e.g. Electron `safeStorage` / DPAPI)
 * is injected, private keys are encrypted at rest; otherwise they rely on OS user-directory
 * isolation (POSIX `0o600` on Unix; Windows ACLs on `%APPDATA%`). Private keys are never
 * exposed via RPC, logs, or status snapshots.
 */
export class LanTlsCertService {
  private readonly now: () => number
  private readonly validityDays: number
  private readonly secretStorage?: LanTlsSecretStorage
  private cachedInfo: { certMtimeMs: number; certSize: number; keyMtimeMs: number; keySize: number; info: LanTlsCertInfo } | null = null

  constructor(
    private readonly paths: PatchbayPaths,
    options: LanTlsCertServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.validityDays = options.validityDays ?? DEFAULT_VALIDITY_DAYS
    this.secretStorage = options.secretStorage
  }

  get keyProtection(): 'os-protected' | 'file-only' {
    return this.secretStorage ? 'os-protected' : 'file-only'
  }

  ensureCert(sanIps?: readonly string[]): LanTlsCertBundle {
    const loaded = this.loadValidCertWithMeta()
    if (loaded) {
      const requiredIps = (sanIps ?? []).map((ip) => ip.trim()).filter(isPrivateIpv4)
      const missingSan = requiredIps.some((ip) => !loaded.bundle.sanIps.includes(ip))
      if (!missingSan) {
        if (this.secretStorage && !loaded.wasEncrypted) {
          this.persistKeyAndCert(loaded.bundle.keyPem, loaded.bundle.certPem)
        }
        this.refreshCache(loaded.bundle)
        return loaded.bundle
      }
      // Re-sign using the EXISTING private key so the SPKI fingerprint stays unchanged for pinned clients.
      const privateKey = crypto.createPrivateKey(loaded.bundle.keyPem)
      const publicKey = crypto.createPublicKey(privateKey)
      const mergedIps = [
        ...new Set([...loaded.bundle.sanIps.filter(isPrivateIpv4), ...requiredIps])
      ].slice(-MAX_SAN_IPS)
      const resigned = signSelfSignedLanCert(privateKey, publicKey, {
        sanIps: mergedIps,
        now: this.now(),
        validityDays: this.validityDays
      })
      if (this.secretStorage && !loaded.wasEncrypted) {
        this.persistKeyAndCert(resigned.keyPem, resigned.certPem)
      } else {
        writeFileAtomic(this.paths.lanTlsCertPath, resigned.certPem, 0o600)
      }
      this.refreshCache(resigned)
      return resigned
    }
    return this.rotate(sanIps)
  }

  rotate(sanIps?: readonly string[]): LanTlsCertBundle {
    const bundle = generateSelfSignedLanCert({
      sanIps,
      now: this.now(),
      validityDays: this.validityDays
    })
    this.persistKeyAndCert(bundle.keyPem, bundle.certPem)
    this.refreshCache(bundle)
    return bundle
  }

  private persistKeyAndCert(keyPem: string, certPem: string): void {
    const encodedKey = this.secretStorage
      ? `${ENCRYPTED_KEY_PREFIX}${this.secretStorage.encrypt(keyPem).toString('base64')}\n`
      : keyPem
    const prevKey = fs.existsSync(this.paths.lanTlsKeyPath)
      ? fs.readFileSync(this.paths.lanTlsKeyPath, 'utf8')
      : null
    writeFileAtomic(this.paths.lanTlsKeyPath, encodedKey, 0o600)
    try {
      writeFileAtomic(this.paths.lanTlsCertPath, certPem, 0o600)
    } catch (err) {
      // Roll back key file on cert write failure to avoid leaving a mismatched half-written pair.
      try {
        if (prevKey !== null) {
          writeFileAtomic(this.paths.lanTlsKeyPath, prevKey, 0o600)
        } else {
          fs.rmSync(this.paths.lanTlsKeyPath, { force: true })
        }
      } catch {
        // ignore rollback error
      }
      this.cachedInfo = null
      throw err
    }
  }

  getCertInfo(): LanTlsCertInfo | null {
    const certStat = fs.statSync(this.paths.lanTlsCertPath, { throwIfNoEntry: false })
    const keyStat = fs.statSync(this.paths.lanTlsKeyPath, { throwIfNoEntry: false })
    if (!certStat || !keyStat) {
      this.cachedInfo = null
      return null
    }
    const currentNow = this.now()
    if (
      this.cachedInfo &&
      this.cachedInfo.certMtimeMs === certStat.mtimeMs &&
      this.cachedInfo.certSize === certStat.size &&
      this.cachedInfo.keyMtimeMs === keyStat.mtimeMs &&
      this.cachedInfo.keySize === keyStat.size &&
      this.cachedInfo.info.expiresAt > currentNow + EXPIRY_RENEW_MARGIN_MS
    ) {
      return this.cachedInfo.info
    }
    const existing = this.loadValidCert()
    if (!existing) {
      this.cachedInfo = null
      return null
    }
    const info: LanTlsCertInfo = {
      tlsPinSha256: existing.tlsPinSha256,
      expiresAt: existing.expiresAt,
      sanIps: existing.sanIps
    }
    this.cachedInfo = {
      certMtimeMs: certStat.mtimeMs,
      certSize: certStat.size,
      keyMtimeMs: keyStat.mtimeMs,
      keySize: keyStat.size,
      info
    }
    return info
  }

  private refreshCache(bundle: LanTlsCertBundle): void {
    const certStat = fs.statSync(this.paths.lanTlsCertPath, { throwIfNoEntry: false })
    const keyStat = fs.statSync(this.paths.lanTlsKeyPath, { throwIfNoEntry: false })
    if (!certStat || !keyStat) {
      this.cachedInfo = null
      return
    }
    this.cachedInfo = {
      certMtimeMs: certStat.mtimeMs,
      certSize: certStat.size,
      keyMtimeMs: keyStat.mtimeMs,
      keySize: keyStat.size,
      info: {
        tlsPinSha256: bundle.tlsPinSha256,
        expiresAt: bundle.expiresAt,
        sanIps: bundle.sanIps
      }
    }
  }

  private loadValidCert(): LanTlsCertBundle | null {
    return this.loadValidCertWithMeta()?.bundle ?? null
  }

  private loadValidCertWithMeta(): { bundle: LanTlsCertBundle; wasEncrypted: boolean } | null {
    try {
      const certPem = fs.readFileSync(this.paths.lanTlsCertPath, 'utf8')
      const rawKey = fs.readFileSync(this.paths.lanTlsKeyPath, 'utf8')
      let keyPem: string
      let wasEncrypted = false
      if (rawKey.startsWith(ENCRYPTED_KEY_PREFIX)) {
        if (!this.secretStorage) return null
        const b64 = rawKey.slice(ENCRYPTED_KEY_PREFIX.length).trim()
        keyPem = this.secretStorage.decrypt(Buffer.from(b64, 'base64'))
        wasEncrypted = true
      } else {
        keyPem = rawKey
      }
      const x509 = new crypto.X509Certificate(certPem)
      const privateKey = crypto.createPrivateKey(keyPem)
      if (!x509.checkPrivateKey(privateKey)) return null
      if (!x509.verify(x509.publicKey)) return null
      const expiresAt = x509.validToDate.getTime()
      const currentNow = this.now()
      if (!Number.isFinite(expiresAt) || expiresAt <= currentNow + EXPIRY_RENEW_MARGIN_MS) {
        return null
      }
      return {
        wasEncrypted,
        bundle: {
          certPem,
          keyPem,
          tlsPinSha256: computeSpkiPinSha256(x509),
          expiresAt,
          sanIps: extractSanIps(x509)
        }
      }
    } catch {
      return null
    }
  }
}

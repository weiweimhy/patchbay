import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY, DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import {
  collectDatabaseTableCounts,
  DIAGNOSTIC_MAIN_LOG_MAX_BYTES,
  DiagnosticBundleService,
  formatDiagnosticZipFileName
} from '@core/diagnostics/DiagnosticBundleService'
import {
  assertNotBlacklistedEntryName,
  assertNotBlacklistedSourcePath,
  DIAGNOSTIC_REDACTOR_VERSION,
  DiagnosticLeakAuditError,
  isBlacklistedDiagnosticPath,
  redactDiagnosticText,
  redactDiagnosticTextWithStats,
  redactDiagnosticValue,
  runPostSanitizeAuditGate
} from '@core/diagnostics/DiagnosticRedactor'
import {
  computeCrc32,
  computeCrc32Fallback,
  readZipEntries,
  validateZipEntryName,
  ZeroDepZipWriter
} from '@core/diagnostics/ZeroDepZipWriter'
import { createPatchbayPaths } from '@core/paths'
import { SessionFtsIndexService } from '@core/search/SessionFtsIndexService'
import { ProbeService } from '@core/services/ProbeService'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { SessionSearchService } from '@core/services/SessionSearchService'
import type { ChatMessage, PatchbaySettings } from '@shared/types'

const tempDirs: string[] = []
const openDbs: PatchbayDatabase[] = []
const openFts: SessionFtsIndexService[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openFts.length > 0) {
    try {
      openFts.pop()!.dispose()
    } catch {
      // ignore
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createHealthyProbeService(): ProbeService {
  return new ProbeService(async (cmd) => {
    if (cmd === 'agy') return { stdout: '1.6.0\n', stderr: '', exitCode: 0 }
    if (cmd === 'codex') {
      return {
        stdout: JSON.stringify({ appServerVersion: '0.177.3' }),
        stderr: '',
        exitCode: 0
      }
    }
    if (cmd === 'git') return { stdout: 'git version 2.54.0.windows.1\n', stderr: '', exitCode: 0 }
    return { stdout: '', stderr: 'not found', exitCode: 1 }
  })
}

describe('P11.2 ZeroDepZipWriter — standard ZIP v2.0, CRC32 & security guardrails', () => {
  it('computes IEEE 802.3 CRC32 identically via native zlib.crc32 and pure TS fallback', () => {
    const standardVec = Buffer.from('123456789', 'ascii')
    expect(computeCrc32Fallback(standardVec)).toBe(0xcbf43926)
    expect(computeCrc32(standardVec)).toBe(0xcbf43926)

    const samples = [
      Buffer.alloc(0),
      Buffer.from('Patchbay diagnostic archive payload', 'utf8'),
      Buffer.from('中文 UTF-8 诊断测试 🚀 12345', 'utf8'),
      crypto.randomBytes(4096)
    ]
    for (const buf of samples) {
      expect(computeCrc32(buf)).toBe(computeCrc32Fallback(buf))
    }
  })

  it('writes valid ZIP v2.0 with STORE/DEFLATE auto-selection, UTF-8 flag 0x0800, and Chinese entry paths', () => {
    const writer = new ZeroDepZipWriter()
    const fixedTime = new Date('2026-12-19T08:30:22.000Z')

    const shortPayload = 'tiny-store-payload'
    const compressiblePayload = JSON.stringify({
      message: '重复的诊断信息用于验证 DEFLATE 压缩率 '.repeat(40),
      ok: true
    })
    const chineseName = '日志/中文诊断-测试🚀.txt'
    const chinesePayload = '你好世界：Windows 资源管理器与 PowerShell Expand-Archive UTF-8 验证\n'.repeat(10)

    const r1 = writer.addEntry('short.txt', shortPayload, { mtime: fixedTime })
    const r2 = writer.addEntry('reports/compressible.json', compressiblePayload, { mtime: fixedTime })
    const r3 = writer.addEntry(chineseName, chinesePayload, { mtime: fixedTime })

    expect(r1.method).toBe('store')
    expect(r2.method).toBe('deflate')
    expect(r2.compressedBytes).toBeLessThan(r2.uncompressedBytes)
    expect(r3.method).toBe('deflate')

    const zipBuf = writer.build()
    // Verify PKWARE Local File Header signature at offset 0
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50)

    const parsed = readZipEntries(zipBuf)
    expect(parsed).toHaveLength(3)
    expect(parsed.map((e) => e.name)).toEqual(['short.txt', 'reports/compressible.json', chineseName])

    for (const entry of parsed) {
      expect(entry.flags & 0x0800).toBe(0x0800)
    }
    expect(parsed[0]!.data.toString('utf8')).toBe(shortPayload)
    expect(parsed[1]!.data.toString('utf8')).toBe(compressiblePayload)
    expect(parsed[2]!.data.toString('utf8')).toBe(chinesePayload)

    // Flipping a byte inside the payload must fail CRC32 check
    const tampered = Buffer.from(zipBuf)
    tampered[30 + Buffer.byteLength('short.txt', 'utf8') + 2] ^= 0xff
    expect(() => readZipEntries(tampered)).toThrow(/CRC32 mismatch/i)
  })

  it('enforces path traversal, backslash, control-char, duplicate, count, and size limits', () => {
    const invalidNames = [
      '',
      '/etc/passwd',
      'C:/Windows/win.ini',
      'C:\\Windows\\win.ini',
      'logs\\main.log.txt',
      '../escape.txt',
      'logs/../escape.txt',
      './dot.txt',
      'logs//empty.txt',
      'logs/',
      'bad\x00name.txt',
      'bad\nname.txt'
    ]
    for (const bad of invalidNames) {
      expect(() => validateZipEntryName(bad), `expected "${bad}" to be rejected`).toThrow()
    }

    const dupWriter = new ZeroDepZipWriter()
    dupWriter.addEntry('Manifest.json', '{}')
    expect(() => dupWriter.addEntry('manifest.json', '{}')).toThrow(/Duplicate ZIP entry/i)

    const countWriter = new ZeroDepZipWriter({ maxEntries: 2 })
    countWriter.addEntry('a.txt', 'a')
    countWriter.addEntry('b.txt', 'b')
    expect(() => countWriter.addEntry('c.txt', 'c')).toThrow(/entry limit/i)

    const sizeWriter = new ZeroDepZipWriter({ maxTotalUncompressedBytes: 1024 })
    expect(() => sizeWriter.addEntry('big.txt', 'x'.repeat(2048))).toThrow(/uncompressed size/i)

    const compWriter = new ZeroDepZipWriter({
      maxTotalUncompressedBytes: 16 * 1024,
      maxTotalCompressedBytes: 1024
    })
    expect(() => compWriter.addEntry('rand.bin', crypto.randomBytes(2048))).toThrow(
      /compressed size/i
    )
  })
})

describe('P11.2 DiagnosticRedactor — blacklist, unified redaction & post-audit gate', () => {
  it('blocks blacklisted credential/database/transcript paths while allowing whitelisted files', () => {
    const base = makeTempDir('patchbay-p112-blacklist-')
    const blocked = [
      path.join(base, '.env'),
      path.join(base, '.env.local'),
      path.join(base, 'certs', 'lan-key.pem'),
      path.join(base, 'my-secret-config.json'),
      path.join(base, 'device_token.txt'),
      path.join(base, 'credentials.json'),
      path.join(base, 'oauth_creds.json'),
      path.join(base, 'auth.json'),
      path.join(base, 'cookies.sqlite'),
      path.join(base, 'sessions', 's1', 'messages.json'),
      path.join(base, 'patchbay.db'),
      path.join(base, 'patchbay.db-wal'),
      path.join(base, 'search-index.db'),
      path.join(base, 'logs', 'approval-audit.jsonl'),
      path.join(base, 'paired_devices.json'),
      path.join(base, 'backups', 'manual-1.json.gz')
    ]
    for (const p of blocked) {
      expect(isBlacklistedDiagnosticPath(p, base).blacklisted, `expected blocked: ${p}`).toBe(true)
      expect(() => assertNotBlacklistedSourcePath(p, base)).toThrow()
    }

    const allowed = [
      path.join(base, 'logs', 'main.log'),
      path.join(base, 'logs', 'main.log.1'),
      path.join(base, 'logs', 'remote-audit.jsonl')
    ]
    for (const p of allowed) {
      expect(isBlacklistedDiagnosticPath(p, base).blacklisted, `expected allowed: ${p}`).toBe(false)
      expect(() => assertNotBlacklistedSourcePath(p, base)).not.toThrow()
    }

    expect(() => assertNotBlacklistedEntryName('manifest.json')).not.toThrow()
    expect(() => assertNotBlacklistedEntryName('logs/main.log.txt')).not.toThrow()
    expect(() => assertNotBlacklistedEntryName('logs/remote-audit-summary.jsonl')).not.toThrow()
    expect(() => assertNotBlacklistedEntryName('logs/approval-audit.jsonl')).toThrow()
  })

  it('scrubs PEM keys, Bearer/Basic, tokens, API keys, AWS, JWT, URL creds, Cookie, and user paths', () => {
    const pemKey = [
      ['-----BEGIN', 'EC PRIVATE KEY-----'].join(' '),
      'MHcCAQEEIPatchbaySuperSecretPrivateKeyBytes0123456789ABCDEF',
      ['-----END', 'EC PRIVATE KEY-----'].join(' ')
    ].join('\n')
    const sample = [
      pemKey,
      'Authorization: Bearer abcDEF0123456789._~+/=',
      'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
      'token=pb_dev_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      `openai=${'sk-proj'}-OpenAiSecretKey1234567890abcdef`,
      `github=${'ghp'}_GitHubPersonalToken1234567890abcdef`,
      `google=${'AIza'}SyDummySecretApiKey0123456789abcdef`,
      `slack=${'xoxb'}-123456789012-123456789012-SecretSlackToken`,
      `aws=${'AKIA'}IOSFODNN7EXAMPLE`,
      `jwt=${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyMTIzIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.')}`,
      'url=https://admin:SuperUrlPass99@tunnel.example.com/ws',
      'Cookie: session_id=cookieSecretValue123; theme=dark',
      '{"api_key":"jsonSecretVal999","salt":"randomSalt999"}',
      'win=C:\\Users\\alice\\AppData\\Roaming\\patchbay\\logs\\main.log',
      'winJson=C:\\\\Users\\\\alice\\\\repo\\\\app.ts',
      'mac=/Users/bob/Documents/secret',
      'linux=/home/charlie/.config/patchbay'
    ].join('\n')

    const { text, redactions } = redactDiagnosticTextWithStats(sample, {
      currentUsername: 'specialuser99',
      homeDir: 'D:\\Profiles\\specialuser99'
    })
    expect(redactions).toBeGreaterThanOrEqual(15)

    const forbiddenFragments = [
      'MHcCAQEEIPatchbaySuperSecretPrivateKeyBytes',
      'abcDEF0123456789',
      'dXNlcjpzZWNyZXRwYXNz',
      'pb_dev_ABCD',
      `${'sk-proj'}-OpenAiSecretKey`,
      `${'ghp'}_GitHubPersonalToken`,
      `${'AIza'}SyDummySecretApiKey`,
      'SecretSlackToken',
      `${'AKIA'}IOSFODNN7EXAMPLE`,
      'eyJhbGciOiJIUzI1NiJ9',
      'SuperUrlPass99',
      'cookieSecretValue123',
      'jsonSecretVal999',
      'randomSalt999',
      'C:\\Users\\alice',
      'C:\\\\Users\\\\alice',
      '/Users/bob',
      '/home/charlie'
    ]
    for (const frag of forbiddenFragments) {
      expect(text, `leaked fragment: ${frag}`).not.toContain(frag)
    }

    // Custom homeDir and username path scrubbing (including Windows usernames with spaces & no trailing slash)
    const customPath = redactDiagnosticText(
      'err at D:\\Profiles\\specialuser99\\work and E:\\repos\\specialuser99\\proj',
      { currentUsername: 'specialuser99', homeDir: 'D:\\Profiles\\specialuser99' }
    )
    expect(customPath).not.toContain('specialuser99')

    const spacedHomePath = redactDiagnosticText('home=C:\\Users\\John Doe end', {
      currentUsername: 'John Doe',
      homeDir: 'C:\\Users\\John Doe'
    })
    expect(spacedHomePath).toBe('home=<user-home> end')
    expect(spacedHomePath).not.toContain('John')
    expect(spacedHomePath).not.toContain('Doe')
  })

  it('catches residual leaks in post-sanitize audit gate and aborts when un-erasable', () => {
    // 1. Clean buffer passes with 0 post-audit redactions
    const clean = runPostSanitizeAuditGate('doctor-summary.txt', 'Overall: OK\nAll clear.\n')
    expect(clean.postAuditRedactions).toBe(0)

    // 2. Unredacted high-confidence token triggers secondary erasure & records count
    const leaked = runPostSanitizeAuditGate(
      'logs/main.log.txt',
      'unexpected residual pb_dev_RESIDUAL_TOKEN_1234567890 in stream'
    )
    expect(leaked.postAuditRedactions).toBeGreaterThan(0)
    expect(leaked.content).not.toContain('pb_dev_RESIDUAL_TOKEN')

    // 3. Un-erasable residual pattern must throw DiagnosticLeakAuditError and abort export
    expect(() =>
      runPostSanitizeAuditGate('logs/main.log.txt', 'contains UNERASABLE_CANARY_TOKEN_XYZ', {
        extraAuditRules: [
          {
            name: 'test-unerasable-canary',
            pattern: /UNERASABLE_CANARY_TOKEN_XYZ/g
          }
        ]
      })
    ).toThrow(DiagnosticLeakAuditError)

    // 4. P0-1: Orphan PEM / PGP PRIVATE KEY END markers fail-closed in Layer 4
    try {
      runPostSanitizeAuditGate(
        'logs/main.log.txt',
        'MIIEpAIBAAKCAQEASecretResidualBody\n-----END RSA PRIVATE KEY-----\n'
      )
      expect.unreachable('expected orphan RSA END marker to fail-closed')
    } catch (err) {
      expect(err).toBeInstanceOf(DiagnosticLeakAuditError)
      expect((err as DiagnosticLeakAuditError).matchedRule).toBe('pem-private-key-end')
    }

    try {
      runPostSanitizeAuditGate(
        'logs/main.log.txt',
        'lQOYBGSecretPgpResidualBody\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----\n'
      )
      expect.unreachable('expected orphan PGP END marker to fail-closed')
    } catch (err) {
      expect(err).toBeInstanceOf(DiagnosticLeakAuditError)
      expect((err as DiagnosticLeakAuditError).matchedRule).toBe('pem-private-key-end')
    }

    // 5. P1-2: Layer 4 catches residual Basic auth and URL-embedded credentials
    const basicAudit = runPostSanitizeAuditGate(
      'logs/main.log.txt',
      'header Authorization: Basic dXNlcjpzZWNyZXRwYXNzMTIz'
    )
    expect(basicAudit.postAuditRedactions).toBeGreaterThan(0)
    expect(basicAudit.content).not.toContain('dXNlcjpzZWNyZXRwYXNzMTIz')

    const urlAudit = runPostSanitizeAuditGate(
      'logs/main.log.txt',
      'connect https://admin:SuperSecretUrlPass99@db.example.com:5432/prod'
    )
    expect(urlAudit.postAuditRedactions).toBeGreaterThan(0)
    expect(urlAudit.content).not.toContain('SuperSecretUrlPass99')
    expect(urlAudit.content).toContain('https://[redacted]@db.example.com:5432/prod')
  })

  it('scrubs PGP private keys, orphan PEM tails, nested escaped JSONL secrets, and camelCase sensitive keys without ReDoS', () => {
    // 1. P0-1: Full PGP private key block & orphan PEM/PGP tail blocks
    const pgpKey = [
      '2026-12-19T06:00:00.000Z [ERROR] key dump:',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'Version: GnuPG v2',
      '',
      'lQOYBGPgpSecretPrivateKeyBodyLineOne0123456789ABCDEF',
      'lQOYBGPgpSecretPrivateKeyBodyLineTwo9876543210FEDCBA',
      '=AbCd',
      '-----END PGP PRIVATE KEY BLOCK-----',
      '2026-12-19T06:00:01.000Z [INFO] after-pgp-ok'
    ].join('\n')
    const pgpRes = redactDiagnosticTextWithStats(pgpKey)
    expect(pgpRes.redactions).toBeGreaterThanOrEqual(1)
    expect(pgpRes.text).not.toContain('PgpSecretPrivateKeyBodyLineOne')
    expect(pgpRes.text).not.toContain('END PGP PRIVATE KEY BLOCK')
    expect(pgpRes.text).toContain('after-pgp-ok')

    const orphanTail = [
      '2026-12-19T06:00:00.000Z [INFO] before-orphan-ok',
      'MIIEpAIBAAKCAQEAOrphanSecretLine1ABCDEF0123456789+/==',
      'MIIEpAIBAAKCAQEAOrphanSecretLine2FEDCBA9876543210+/==',
      '-----END RSA PRIVATE KEY-----',
      '2026-12-19T06:00:01.000Z [INFO] after-orphan-ok'
    ].join('\n')
    const orphanRes = redactDiagnosticTextWithStats(orphanTail)
    expect(orphanRes.redactions).toBeGreaterThanOrEqual(1)
    expect(orphanRes.text).not.toContain('OrphanSecretLine1')
    expect(orphanRes.text).not.toContain('OrphanSecretLine2')
    expect(orphanRes.text).not.toContain('END RSA PRIVATE KEY')
    expect(orphanRes.text).toContain('before-orphan-ok')
    expect(orphanRes.text).toContain('after-orphan-ok')

    // 1b. Round 2 P1: Upstream-truncated orphan PEM tail serialized into single-line escaped JSON (\n / \r\n / \\n)
    const singleLineEscapedJson = JSON.stringify({
      ts: 1766123456789,
      level: 'error',
      requestId: 'req-orphan-pem-1',
      detail:
        'MIIEpAIBAAKCAQEAJsonEscapedOrphanLine1ABCDEF0123456789+/==\n' +
        'MIIEpAIBAAKCAQEAJsonEscapedOrphanLine2FEDCBA9876543210+/==\r\n' +
        '-----END RSA PRIVATE KEY-----',
      status: 'preserved-ok'
    })
    const singleLineRes = redactDiagnosticTextWithStats(singleLineEscapedJson)
    expect(singleLineRes.redactions).toBeGreaterThanOrEqual(1)
    expect(singleLineRes.text).not.toContain('JsonEscapedOrphanLine1')
    expect(singleLineRes.text).not.toContain('JsonEscapedOrphanLine2')
    expect(singleLineRes.text).not.toContain('END RSA PRIVATE KEY')
    const parsedSingleLine = JSON.parse(singleLineRes.text) as Record<string, unknown>
    expect(parsedSingleLine.ts).toBe(1766123456789)
    expect(parsedSingleLine.level).toBe('error')
    expect(parsedSingleLine.requestId).toBe('req-orphan-pem-1')
    expect(parsedSingleLine.detail).toBe('[redacted-private-key]')
    expect(parsedSingleLine.status).toBe('preserved-ok')

    const nestedEscapedOrphanJsonl = JSON.stringify({
      ts: 2,
      raw: JSON.stringify({
        source: 'upstream-nested',
        body: 'MIIEpAIBAAKCAQEANestedEscapedOrphanLine1+/==\n-----END EC PRIVATE KEY-----'
      })
    })
    const nestedOrphanRes = redactDiagnosticTextWithStats(nestedEscapedOrphanJsonl)
    expect(nestedOrphanRes.redactions).toBeGreaterThanOrEqual(1)
    expect(nestedOrphanRes.text).not.toContain('NestedEscapedOrphanLine1')
    expect(nestedOrphanRes.text).not.toContain('END EC PRIVATE KEY')
    const parsedNestedOuter = JSON.parse(nestedOrphanRes.text) as { ts: number; raw: string }
    expect(parsedNestedOuter.ts).toBe(2)
    expect(JSON.parse(parsedNestedOuter.raw)).toEqual({
      source: 'upstream-nested',
      body: '[redacted-private-key]'
    })

    // 2. P1-2: Nested escaped JSON inside JSONL
    const escapedJsonl =
      '{"ts":1,"msg":"upstream failed: {\\"password\\":\\"MySuperSecretPass99!\\",\\"api_key\\":\\"plain-secret-api-key\\",\\"deviceToken\\":\\"nestedDevTok888\\"}"}'
    const escapedRes = redactDiagnosticTextWithStats(escapedJsonl)
    expect(escapedRes.redactions).toBeGreaterThanOrEqual(3)
    expect(escapedRes.text).not.toContain('MySuperSecretPass99!')
    expect(escapedRes.text).not.toContain('plain-secret-api-key')
    expect(escapedRes.text).not.toContain('nestedDevTok888')

    // 3. P1-2: camelCase sensitive keys redacted while benign token-count/tokenizer fields preserved
    const objRes = redactDiagnosticValue({
      deviceToken: 'dev-tok-secret-1',
      userPassword: 'user-pass-secret-2',
      webhookSecret: 'wh-sec-secret-3',
      signingSecret: 'sig-sec-secret-4',
      myApiKey: 'api-key-secret-5',
      sshPrivateKey: 'ssh-priv-secret-6',
      sessionCookie: 'cookie-secret-7',
      dbCredential: 'cred-secret-8',
      maxTokens: 128000,
      totalTokens: 4200,
      tokenizer: 'trigram case_sensitive 0'
    })
    const sanitizedObj = objRes.value as Record<string, unknown>
    expect(sanitizedObj.deviceToken).toBe('[redacted]')
    expect(sanitizedObj.userPassword).toBe('[redacted]')
    expect(sanitizedObj.webhookSecret).toBe('[redacted]')
    expect(sanitizedObj.signingSecret).toBe('[redacted]')
    expect(sanitizedObj.myApiKey).toBe('[redacted]')
    expect(sanitizedObj.sshPrivateKey).toBe('[redacted]')
    expect(sanitizedObj.sessionCookie).toBe('[redacted]')
    expect(sanitizedObj.dbCredential).toBe('[redacted]')
    expect(sanitizedObj.maxTokens).toBe(128000)
    expect(sanitizedObj.totalTokens).toBe(4200)
    expect(sanitizedObj.tokenizer).toBe('trigram case_sensitive 0')

    // 4. P1-1: ReDoS regression guard — 100 KB adversarial inputs must finish in milliseconds
    const adversarialInputs = [
      'a'.repeat(100_000),
      'a-'.repeat(50_000),
      `https://${'a'.repeat(100_000)}`,
      'https://a:'.repeat(10_000)
    ]
    for (const payload of adversarialInputs) {
      const started = performance.now()
      redactDiagnosticTextWithStats(payload, { currentUsername: null, homeDir: null })
      runPostSanitizeAuditGate('logs/main.log.txt', payload, {
        currentUsername: null,
        homeDir: null
      })
      const elapsedMs = performance.now() - started
      expect(elapsedMs, `ReDoS regression: ${elapsedMs.toFixed(1)}ms`).toBeLessThan(200)
    }
  })
})

describe('P11.2 ProbeService Doctor FTS5 extension & DiagnosticBundleService zero-leak ZIP export', () => {
  it('extends Doctor report with FTS5 health/degraded checks while preserving backward compatibility', async () => {
    const dataRoot = makeTempDir('patchbay-p112-doctor-fts-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    fs.writeFileSync(paths.settingsPath, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf8')

    const db = new PatchbayDatabase(paths, false)
    openDbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const project = repo.createProject({
      name: 'demo-proj',
      rootPath: path.join(dataRoot, 'demo-proj'),
      vcsType: 'none'
    })
    const session = repo.createSession({ projectId: project.id, engine: 'agy', title: 'FTS5 Doctor Test' })
    const msgStore = new SessionMessageStore(paths)
    const msgs: ChatMessage[] = [
      {
        id: 'm1',
        sessionId: session.id,
        role: 'user',
        content: '诊断测试全文索引内容',
        createdAt: Date.now()
      }
    ]
    msgStore.saveMessages(session.id, msgs)

    const fts = new SessionFtsIndexService(paths, repo)
    openFts.push(fts)
    await fts.rebuildIndexAsync()
    const searchSvc = new SessionSearchService(paths, repo, { ftsIndex: fts })

    const probe = createHealthyProbeService()

    // 1. Omitting checkSearchIndex leaves report.searchIndex undefined (backward compatible)
    const legacyReport = await probe.runDoctorDiagnostics({
      settingsPath: paths.settingsPath,
      dataRoot,
      checkDatabase: () => db.runQuickIntegrityCheck()
    })
    expect(legacyReport.searchIndex).toBeUndefined()

    // 2. Healthy FTS5 check populates report.searchIndex & redactedSummaryText
    const okReport = await probe.runDoctorDiagnostics({
      settingsPath: paths.settingsPath,
      dataRoot,
      checkDatabase: () => db.runQuickIntegrityCheck(),
      checkSearchIndex: () => ({
        status: searchSvc.getIndexStatus(),
        health: searchSvc.checkIndexHealth()
      })
    })
    expect(okReport.overallStatus).toBe('ok')
    expect(okReport.searchIndex).toBeDefined()
    expect(okReport.searchIndex?.severity).toBe('ok')
    expect(okReport.searchIndex?.ok).toBe(true)
    expect(okReport.searchIndex?.fts5Available).toBe(true)
    expect(okReport.searchIndex?.quickCheckOk).toBe(true)
    expect(okReport.searchIndex?.ftsIntegrityOk).toBe(true)
    expect(okReport.searchIndex?.indexedSessions).toBe(1)
    expect(okReport.searchIndex?.indexedMessages).toBe(1)
    expect(okReport.redactedSummaryText).toContain('[SearchIndex]')
    expect(okReport.redactedSummaryText).toContain('FTS5: OK')

    // 3. Degraded FTS5 surfaces as 'warn' and scrubs secrets in degradedReason
    const degradedSecret = `${'sk-proj'}-FtsDegradedSecret1234567890`
    const degradedReport = await probe.runDoctorDiagnostics({
      settingsPath: paths.settingsPath,
      dataRoot,
      checkDatabase: () => db.runQuickIntegrityCheck(),
      checkSearchIndex: () => ({
        status: {
          ...searchSvc.getIndexStatus(),
          state: 'degraded-memory',
          engine: 'memory-fallback',
          corruptRecoveryCount: 2,
          degradedReason: `SQLITE_CORRUPT at C:\\Users\\alice\\search-index.db (${degradedSecret})`
        },
        health: {
          ok: false,
          state: 'degraded-memory',
          sqliteVersion: '3.54.1',
          fts5Available: true,
          quickCheckOk: false,
          ftsIntegrityOk: false,
          details: [`corrupt page ${degradedSecret}`],
          corruptRecoveryCount: 2,
          degradedReason: `SQLITE_CORRUPT at C:\\Users\\alice\\search-index.db (${degradedSecret})`
        }
      })
    })
    expect(degradedReport.overallStatus).toBe('warn')
    expect(degradedReport.searchIndex?.severity).toBe('warn')
    expect(degradedReport.searchIndex?.ok).toBe(false)
    expect(degradedReport.searchIndex?.corruptRecoveryCount).toBe(2)
    expect(degradedReport.redactedSummaryText).toContain('FTS5: WARN')
    expect(JSON.stringify(degradedReport)).not.toContain(degradedSecret)
    expect(JSON.stringify(degradedReport)).not.toContain('C:\\Users\\alice')
  })

  it('exports an atomic, CRC32-verified diagnostic ZIP with strict whitelist and zero secret/transcript leakage', async () => {
    const baseTmp = makeTempDir('patchbay-p112-bundle-中文-')
    const dataRoot = path.join(baseTmp, 'data')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    fs.mkdirSync(paths.certsDir, { recursive: true })

    // Canary secrets planted across every forbidden/monitored location
    const canaries = {
      envApiKey: `${'sk-proj'}-EnvFileSecretKey1234567890abcdef`,
      pemBody: 'MHcCAQEEIPatchbayLanTlsSecretKeyBytes9988776655',
      deviceToken: 'pb_dev_PairedDeviceLiveSecretToken1234567890',
      deviceSalt: 'paired_device_salt_hex_9988776655443322',
      deviceHash: 'paired_device_hash_hex_1122334455667788',
      deviceIp: '192.168.199.42',
      ghToken: `${'ghp'}_MainLogGitHubToken1234567890abcdef`,
      googleKey: `${'AIza'}SyMainLogGoogleSecretKey0123456789abcd`,
      jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'SignatureSecretPart1234567890'].join('.'),
      cookieVal: 'SessionCookieSecretValue_887766',
      alicePath: 'C:\\Users\\alice\\PrivateWorkspace',
      chatTranscript: 'TOP_SECRET_CHAT_TRANSCRIPT_DO_NOT_EXPORT_98765',
      approvalAuditCmd: 'APPROVAL_AUDIT_CANARY_CMD_44332',
      remoteAuditIp: '10.20.30.40',
      remoteAuditDeviceName: 'AlicePrivatePhonePro',
      remoteAuditRawDeviceId: 'raw-device-uuid-secret-9999',
      remoteAuditSessionId: '11111111-2222-3333-4444-555555555555',
      recentProjectPath: 'D:\\SecretClientRepo\\CoreEngine',
      approvalRulePattern: 'deploy-prod --secret-flag',
      promptTemplateBody: 'INTERNAL_PROMPT_TEMPLATE_BODY_77665',
      publicBaseUrl: 'https://my-private-tunnel.example.net',
      lanBindHost: '192.168.50.10',
      svnExePath: 'C:\\Users\\alice\\Tools\\svn.exe',
      ideExePath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\VSCode\\Code.exe',
      worktreeRoot: 'D:\\Users\\alice\\MyWorktrees'
    }

    // 1. Real SQLite patchbay.db with project, session, usage_records & paired_devices row
    const db = new PatchbayDatabase(paths, false)
    openDbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const project = repo.createProject({
      rootPath: canaries.recentProjectPath,
      name: 'SecretClientRepo',
      vcsType: 'git'
    })
    const session = repo.createSession({ projectId: project.id, engine: 'codex', title: 'Private Investigation' })
    db.db
      .prepare(
        `INSERT INTO paired_devices (id, name, device_kind, token_prefix, token_salt, token_hash, scopes_json, created_at, last_seen_at, last_remote_addr, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(
        'dev-db-1',
        canaries.remoteAuditDeviceName,
        'mobile-android',
        'pb_dev_1234',
        canaries.deviceSalt,
        canaries.deviceHash,
        '["read"]',
        Date.now(),
        Date.now(),
        canaries.deviceIp
      )

    // 2. Real session messages.json + FTS5 search-index.db
    const msgStore = new SessionMessageStore(paths)
    msgStore.saveMessages(session.id, [
      {
        id: 'msg-secret-1',
        sessionId: session.id,
        role: 'user',
        content: canaries.chatTranscript,
        createdAt: Date.now()
      }
    ])
    const fts = new SessionFtsIndexService(paths, repo)
    openFts.push(fts)
    await fts.rebuildIndexAsync()
    const searchSvc = new SessionSearchService(paths, repo, { ftsIndex: fts })

    // 3. Plant forbidden files inside dataRoot: .env, certs/lan-key.pem, approval-audit.jsonl
    fs.writeFileSync(path.join(dataRoot, '.env'), `OPENAI_API_KEY=${canaries.envApiKey}\n`, 'utf8')
    fs.writeFileSync(
      paths.lanTlsKeyPath,
      `${['-----BEGIN', 'EC PRIVATE KEY-----'].join(' ')}\n${canaries.pemBody}\n${['-----END', 'EC PRIVATE KEY-----'].join(' ')}\n`,
      'utf8'
    )
    fs.writeFileSync(
      paths.approvalAuditLogPath,
      `${JSON.stringify({ ts: Date.now(), summary: canaries.approvalAuditCmd })}\n`,
      'utf8'
    )

    // 4. Write large main.log.1 + main.log (> 256 KB total) containing injected secrets
    const oldLogPadding = `2026-12-19T00:00:00.000Z [INFO] [old.pad] ${'A'.repeat(200)}\n`.repeat(1400)
    fs.writeFileSync(path.join(paths.logsDir, 'main.log.1'), oldLogPadding, 'utf8')
    const recentLogLines = [
      `2026-12-19T06:00:01.000Z [WARN] [auth] rejected Bearer ${canaries.deviceToken}`,
      `2026-12-19T06:00:02.000Z [ERROR] [cli] gh=${canaries.ghToken} g=${canaries.googleKey}`,
      `2026-12-19T06:00:03.000Z [WARN] [http] jwt=${canaries.jwt} Cookie: sid=${canaries.cookieVal}`,
      `2026-12-19T06:00:04.000Z [INFO] [fs] opened ${canaries.alicePath}\\notes.md`,
      '2026-12-19T06:00:05.000Z [INFO] [health] DIAGNOSTIC_LATEST_LOG_MARKER_OK'
    ].join('\n')
    fs.writeFileSync(path.join(paths.logsDir, 'main.log'), `${recentLogLines}\n`, 'utf8')

    // 5. Write remote-audit.jsonl with IP, deviceName, raw deviceId, sessionId, and token in reason
    fs.writeFileSync(
      paths.remoteAuditLogPath,
      `${JSON.stringify({
        ts: 1766124000000,
        event: 'rpc',
        allowed: false,
        method: 'runDoctorDiagnostics',
        level: 'L3',
        decision: 'deny',
        deviceKind: 'mobile-pwa',
        durationMs: 4,
        deviceId: canaries.remoteAuditRawDeviceId,
        deviceName: canaries.remoteAuditDeviceName,
        remoteAddr: canaries.remoteAuditIp,
        sessionId: canaries.remoteAuditSessionId,
        reason: `blocked ${canaries.deviceToken}`
      })}\n`,
      'utf8'
    )

    // 6. Populate PatchbaySettings with sensitive paths/rules/templates
    const settings: PatchbaySettings = {
      ...DEFAULT_SETTINGS,
      svnPath: canaries.svnExePath,
      worktreeRootDir: canaries.worktreeRoot,
      externalIde: {
        preset: 'vscode',
        executablePath: canaries.ideExePath,
        argsTemplate: ['--goto', '{file}:{line}']
      },
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        enabled: true,
        publicBaseUrl: canaries.publicBaseUrl,
        lanTls: {
          enabled: true,
          port: 39282,
          bindHost: canaries.lanBindHost
        }
      },
      recentProjects: [
        { name: 'SecretClientRepo', rootPath: canaries.recentProjectPath, lastOpenedAt: Date.now() }
      ],
      previousRootPathsByProject: {
        [project.id]: [canaries.recentProjectPath]
      },
      approvalRulesByProject: {
        [project.id]: [
          {
            id: 'rule-1',
            scope: 'project',
            projectId: project.id,
            kind: 'command',
            pattern: canaries.approvalRulePattern,
            matchType: 'prefix',
            createdAt: Date.now()
          }
        ]
      },
      promptTemplates: [
        {
          id: 'tpl-1',
          trigger: 'internal',
          description: 'Internal Template',
          content: canaries.promptTemplateBody,
          updatedAt: Date.now()
        }
      ]
    }
    fs.writeFileSync(paths.settingsPath, JSON.stringify(settings, null, 2), 'utf8')

    const probe = createHealthyProbeService()
    const fixedNow = Date.UTC(2026, 11, 19, 6, 15, 30)
    const bundleService = new DiagnosticBundleService({
      paths,
      getSettings: () => settings,
      runDoctorDiagnostics: () =>
        probe.runDoctorDiagnostics({
          settingsPath: paths.settingsPath,
          dataRoot: paths.dataRoot,
          svnPath: settings.svnPath,
          appVersion: '0.2.0',
          checkDatabase: () => db.runQuickIntegrityCheck(),
          checkSearchIndex: () => ({
            status: searchSvc.getIndexStatus(),
            health: searchSvc.checkIndexHealth()
          })
        }),
      getRuntimeDiagnostics: () => ({
        agy: { liveSessions: 1, activeTurns: 0, liveClients: 1 },
        codex: { liveSessions: 2, activeTurns: 1, liveClients: 1 }
      }),
      getDatabaseTableCounts: () => collectDatabaseTableCounts(db.db),
      getSearchIndexStatus: () => searchSvc.getIndexStatus(),
      getCacheStats: async () => ({
        dataRoot: paths.dataRoot,
        totalBytes: 4096,
        maxDiskBytes: 2 * 1024 * 1024 * 1024,
        sessionCount: 1,
        pinnedOrExemptCount: 0,
        categories: [{ category: 'baselines', bytes: 2048, fileCount: 2 }]
      }),
      appVersion: '0.2.0',
      now: () => fixedNow
    })

    // A. Default export (includeMainLog: true, includeRemoteAudit: false) to Chinese path
    const exportDir = path.join(baseTmp, '导出目录-中文')
    const defaultZipPath = path.join(exportDir, formatDiagnosticZipFileName(fixedNow))
    const defaultResult = await bundleService.exportBundleAsync(defaultZipPath)

    expect(defaultResult.canceled).toBe(false)
    expect(defaultResult.savedPath).toBe(path.resolve(defaultZipPath))
    expect(defaultResult.includedMainLog).toBe(true)
    expect(defaultResult.includedRemoteAudit).toBe(false)
    expect(defaultResult.redactionCount).toBeGreaterThan(0)
    expect(defaultResult.postAuditRedactions).toBe(0)
    expect(fs.existsSync(defaultZipPath)).toBe(true)

    // Verify atomic write left zero .tmp files behind
    const dirFiles = fs.readdirSync(exportDir)
    expect(dirFiles.filter((f) => f.endsWith('.tmp'))).toHaveLength(0)

    const zipBuf = fs.readFileSync(defaultZipPath)
    expect(zipBuf.length).toBe(defaultResult.sizeBytes)

    const extracted = readZipEntries(zipBuf)
    const entryMap = new Map(extracted.map((e) => [e.name, e.data.toString('utf8')]))
    expect([...entryMap.keys()]).toEqual([
      'manifest.json',
      'doctor-report.json',
      'doctor-summary.txt',
      'runtime-stats.json',
      'settings-summary.json',
      'logs/main.log.txt'
    ])
    expect(entryMap.has('logs/remote-audit-summary.jsonl')).toBe(false)

    // Verify manifest integrity & SHA-256 hashes
    const manifest = JSON.parse(entryMap.get('manifest.json')!) as {
      formatVersion: number
      redactorVersion: string
      containsCredentials: boolean
      containsChatTranscripts: boolean
      fts5Available: boolean
      sqliteVersion: string | null
      entries: Array<{ name: string; sizeBytes: number; sha256: string }>
    }
    expect(manifest.formatVersion).toBe(1)
    expect(manifest.redactorVersion).toBe(DIAGNOSTIC_REDACTOR_VERSION)
    expect(manifest.containsCredentials).toBe(false)
    expect(manifest.containsChatTranscripts).toBe(false)
    expect(manifest.fts5Available).toBe(true)
    expect(manifest.sqliteVersion).toBeTruthy()
    for (const item of manifest.entries) {
      const raw = entryMap.get(item.name)!
      const buf = Buffer.from(raw, 'utf8')
      expect(buf.length).toBe(item.sizeBytes)
      expect(crypto.createHash('sha256').update(buf).digest('hex')).toBe(item.sha256)
    }

    // Verify runtime-stats contains counts only (no dataRoot, no dbPath, no paired_devices secrets)
    const runtimeStats = JSON.parse(entryMap.get('runtime-stats.json')!) as {
      database: { projects: number; sessions: number; pairedDevicesTotal: number; pairedDevicesActive: number }
      searchIndex: { state: string; indexedSessions: number; hasDbFile: boolean; dbPath?: unknown }
      cache: { totalBytes: number; dataRoot?: unknown }
    }
    expect(runtimeStats.database.projects).toBe(1)
    expect(runtimeStats.database.sessions).toBe(1)
    expect(runtimeStats.database.pairedDevicesTotal).toBe(1)
    expect(runtimeStats.database.pairedDevicesActive).toBe(1)
    expect(runtimeStats.searchIndex.state).toBe('ready')
    expect(runtimeStats.searchIndex.indexedSessions).toBe(1)
    expect(runtimeStats.searchIndex.hasDbFile).toBe(true)
    expect(runtimeStats.searchIndex.dbPath).toBeUndefined()
    expect(runtimeStats.cache.totalBytes).toBe(4096)
    expect(runtimeStats.cache.dataRoot).toBeUndefined()

    // Verify settings-summary whitelist projection
    const settingsSummary = JSON.parse(entryMap.get('settings-summary.json')!) as Record<string, unknown>
    expect(settingsSummary.svnPath).toBe('[configured]')
    expect(settingsSummary.worktreeRootDir).toBe('[configured]')
    expect((settingsSummary.externalIde as { executablePath: string }).executablePath).toBe('[configured]')
    expect((settingsSummary.remoteGateway as { publicBaseUrl: string; lanTls: { bindHost: string } }).publicBaseUrl).toBe('[configured]')
    expect((settingsSummary.remoteGateway as { lanTls: { bindHost: string } }).lanTls.bindHost).toBe('[configured]')
    expect(settingsSummary.recentProjects).toEqual([])
    expect(settingsSummary.recentProjectsCount).toBe(1)
    expect(settingsSummary.previousRootPathsByProject).toEqual({})
    expect(settingsSummary.previousRootPathProjectCount).toBe(1)
    expect(settingsSummary.approvalRulesByProject).toEqual({})
    expect(settingsSummary.approvalRuleTotalCount).toBe(1)
    expect(settingsSummary.promptTemplates).toEqual([])
    expect(settingsSummary.promptTemplateCount).toBe(1)

    // Verify main.log tail truncation (<= 256 KB) & latest lines kept
    const mainLogEntry = entryMap.get('logs/main.log.txt')!
    expect(Buffer.byteLength(mainLogEntry, 'utf8')).toBeLessThanOrEqual(DIAGNOSTIC_MAIN_LOG_MAX_BYTES)
    expect(mainLogEntry).toContain('DIAGNOSTIC_LATEST_LOG_MARKER_OK')

    // ZERO LEAKAGE check across every single entry in the ZIP
    const fullArchiveText = [...entryMap.values()].join('\n')
    for (const [label, secret] of Object.entries(canaries)) {
      expect(fullArchiveText, `ZIP leaked canary "${label}" (${secret})`).not.toContain(secret)
    }

    // B. Opt-in remote audit export (includeMainLog: false, includeRemoteAudit: true)
    const auditZipPath = path.join(exportDir, 'with-remote-audit.zip')
    const auditResult = await bundleService.exportBundleAsync(auditZipPath, {
      includeMainLog: false,
      includeRemoteAudit: true
    })
    expect(auditResult.includedMainLog).toBe(false)
    expect(auditResult.includedRemoteAudit).toBe(true)

    const auditEntries = new Map(
      readZipEntries(fs.readFileSync(auditZipPath)).map((e) => [e.name, e.data.toString('utf8')])
    )
    expect(auditEntries.has('logs/main.log.txt')).toBe(false)
    expect(auditEntries.has('logs/remote-audit-summary.jsonl')).toBe(true)

    const auditLines = auditEntries
      .get('logs/remote-audit-summary.jsonl')!
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(auditLines).toHaveLength(1)
    expect(auditLines[0]).toMatchObject({
      ts: 1766124000000,
      event: 'rpc',
      allowed: false,
      method: 'runDoctorDiagnostics',
      level: 'L3',
      decision: 'deny',
      deviceKind: 'mobile-pwa',
      durationMs: 4
    })
    expect(typeof auditLines[0]!.deviceIdHash).toBe('string')
    expect((auditLines[0]!.deviceIdHash as string).startsWith('dev_')).toBe(true)
    expect(auditLines[0]!.remoteAddr).toBeUndefined()
    expect(auditLines[0]!.deviceName).toBeUndefined()
    expect(auditLines[0]!.sessionId).toBeUndefined()
    expect(auditLines[0]!.deviceId).toBeUndefined()

    const fullAuditText = [...auditEntries.values()].join('\n')
    for (const [label, secret] of Object.entries(canaries)) {
      expect(fullAuditText, `Remote-audit ZIP leaked canary "${label}"`).not.toContain(secret)
    }

    // C. Post-sanitize audit abort prevents writing any file to disk
    const abortZipPath = path.join(exportDir, 'should-not-exist.zip')
    const abortService = new DiagnosticBundleService({
      paths,
      getSettings: () => settings,
      runDoctorDiagnostics: () =>
        probe.runDoctorDiagnostics({
          settingsPath: paths.settingsPath,
          dataRoot: paths.dataRoot,
          checkDatabase: () => db.runQuickIntegrityCheck()
        }),
      postAuditOptions: {
        extraAuditRules: [
          {
            name: 'simulated-unerasable-leak',
            pattern: /DIAGNOSTIC_LATEST_LOG_MARKER_OK/g
          }
        ]
      }
    })
    await expect(abortService.exportBundleAsync(abortZipPath)).rejects.toThrow(
      DiagnosticLeakAuditError
    )
    expect(fs.existsSync(abortZipPath)).toBe(false)
    expect(fs.readdirSync(exportDir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0)
  })

  it('prevents multi-line PEM/PGP private keys and 256KB tail-truncated PEM blocks in main.log from leaking into exported ZIP', async () => {
    const baseTmp = makeTempDir('patchbay-p112-pem-zip-')
    const dataRoot = path.join(baseTmp, 'data')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    const settings: PatchbaySettings = { ...DEFAULT_SETTINGS }
    fs.writeFileSync(paths.settingsPath, JSON.stringify(settings, null, 2), 'utf8')

    const rsaBody1 = 'MIIEpAIBAAKCAQEAMultiLineRsaSecretBodyLineOne0123456789ABCDEF'
    const rsaBody2 = 'MIIEpAIBAAKCAQEAMultiLineRsaSecretBodyLineTwoFEDCBA9876543210'
    const pgpBody = 'lQOYBGMultiLinePgpSecretPrivateKeyBody99887766554433221100AA'
    const tailCutBody = 'MIIEpAIBAAKCAQEATailTruncatedOrphanPemBodyXYZ1234567890ABCD'

    // Place a PEM block straddling the 256 KB tail boundary so readFileTailUtf8 drops the BEGIN line
    const padLine = `2026-12-19T05:00:00.000Z [INFO] [pad] ${'P'.repeat(160)}\n`
    const tailBudgetFiller = padLine.repeat(1200) // ~240 KB after the truncated PEM block
    const truncatedPemBlock = [
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      'MIIEpAIBAAKCAQEABeforeCutoffLine0000000000000000000000000000',
      'MIIEpAIBAAKCAQEABeforeCutoffLine1111111111111111111111111111',
      // Insert enough bytes before tailCutBody so BEGIN is > 256 KB from EOF while tailCutBody + END are inside the last 256 KB
      ...Array.from({ length: 450 }, (_, idx) => `MIIE${String(idx).padStart(4, '0')}${'B'.repeat(56)}`),
      tailCutBody,
      '-----END RSA PRIVATE KEY-----'
    ].join('\n')

    const recentPemEntries = [
      '2026-12-19T06:10:00.000Z [ERROR] [tls] raw key dump:',
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      rsaBody1,
      rsaBody2,
      '-----END RSA PRIVATE KEY-----',
      '2026-12-19T06:10:01.000Z [ERROR] [gpg] raw pgp dump:',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'Version: GnuPG v2',
      '',
      pgpBody,
      '=XyZw',
      '-----END PGP PRIVATE KEY BLOCK-----',
      '2026-12-19T06:10:02.000Z [INFO] [check] PEM_REGRESSION_TAIL_MARKER_OK'
    ].join('\n')

    fs.writeFileSync(
      path.join(paths.logsDir, 'main.log'),
      `${truncatedPemBlock}\n${tailBudgetFiller}${recentPemEntries}\n`,
      'utf8'
    )

    const probe = createHealthyProbeService()
    const bundleService = new DiagnosticBundleService({
      paths,
      getSettings: () => settings,
      runDoctorDiagnostics: () =>
        probe.runDoctorDiagnostics({
          settingsPath: paths.settingsPath,
          dataRoot: paths.dataRoot
        }),
      appVersion: '0.2.0'
    })

    const zipPath = path.join(baseTmp, 'pem-regression.zip')
    const result = await bundleService.exportBundleAsync(zipPath, {
      includeMainLog: true,
      includeRemoteAudit: false
    })

    expect(result.canceled).toBe(false)
    expect(result.postAuditRedactions).toBe(0)
    expect(result.redactionCount).toBeGreaterThanOrEqual(3)

    const entries = new Map(
      readZipEntries(fs.readFileSync(zipPath)).map((e) => [e.name, e.data.toString('utf8')])
    )
    const mainLog = entries.get('logs/main.log.txt')!
    expect(mainLog).toContain('PEM_REGRESSION_TAIL_MARKER_OK')
    expect(mainLog).toContain('[redacted-private-key]')
    expect(mainLog).not.toContain(rsaBody1)
    expect(mainLog).not.toContain(rsaBody2)
    expect(mainLog).not.toContain(pgpBody)
    expect(mainLog).not.toContain(tailCutBody)
    expect(mainLog).not.toContain('END RSA PRIVATE KEY')
    expect(mainLog).not.toContain('END PGP PRIVATE KEY BLOCK')
  })
})

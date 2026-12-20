import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY, DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import {
  collectDatabaseTableCounts,
  DiagnosticBundleService,
  formatDiagnosticZipFileName
} from '@core/diagnostics/DiagnosticBundleService'
import { readZipEntries, ZeroDepZipWriter } from '@core/diagnostics/ZeroDepZipWriter'
import { createPatchbayPaths } from '@core/paths'
import { SessionFtsIndexService } from '@core/search/SessionFtsIndexService'
import { ProbeService } from '@core/services/ProbeService'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { SessionSearchService } from '@core/services/SessionSearchService'
import { DiagnosticLogger } from '@core/utils/DiagnosticLogger'
import type { ChatMessage, PatchbaySettings } from '@shared/types'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const openDbs: PatchbayDatabase[] = []
const openFts: SessionFtsIndexService[] = []
const openSearch: SessionSearchService[] = []
const openLoggers: DiagnosticLogger[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 15_000,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

function collectFilesRecursively(rootDir: string, currentDir = rootDir): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursively(rootDir, full))
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).split(path.sep).join('/'))
    }
  }
  return out.sort()
}

function extractZipWithOsTool(zipPath: string, extractDir: string): void {
  if (process.platform === 'win32') {
    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'powershell.exe'
    // Remove inherited PS7 PSModulePath so Windows PowerShell 5.1 loads its built-in Archive module
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
    delete cleanEnv.PSModulePath
    delete cleanEnv.PSMODULEPATH
    cleanEnv.PB_ZIP_SRC = zipPath
    cleanEnv.PB_ZIP_DEST = extractDir
    execFileSync(
      psExe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:PB_ZIP_SRC -DestinationPath $env:PB_ZIP_DEST -Force"
      ],
      {
        env: cleanEnv,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 20_000
      }
    )
    return
  }
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', extractDir], {
    stdio: 'pipe',
    timeout: 20_000
  })
}

function createFastProbeService(): ProbeService {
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

afterEach(() => {
  vi.restoreAllMocks()
  while (openSearch.length > 0) {
    try {
      openSearch.pop()!.dispose()
    } catch {
      // ignore
    }
  }
  while (openFts.length > 0) {
    try {
      openFts.pop()!.dispose()
    } catch {
      // ignore
    }
  }
  while (openLoggers.length > 0) {
    try {
      openLoggers.pop()!.dispose()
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
    const dir = tempDirs.pop()!
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        // retry transient Windows handle release
      }
    }
  }
})

describe('P11.4 FTS5 10k-message benchmark, corruption resilience & Windows native ZIP interop', () => {
  it(
    'builds 1,020 sessions / 10,200 messages in Chinese temp path with P95 hot search < 50ms and zero patchbay.db drift',
    async () => {
      const SESSION_COUNT = 1_020
      const MESSAGES_PER_SESSION = 10
      const TOTAL_MESSAGES = SESSION_COUNT * MESSAGES_PER_SESSION

      const baseDir = makeTempDir('pb-p114-规模压测-中文目录-')
      const dataRoot = path.join(baseDir, '私有数据目录')
      const repoDir = path.join(baseDir, '业务仓库目录')
      fs.mkdirSync(repoDir, { recursive: true })

      const paths = createPatchbayPaths(dataRoot)
      paths.ensureBaseDirs()

      const db = new PatchbayDatabase(paths, false)
      openDbs.push(db)
      const repo = new PatchbayRepository(db.db)

      const proj = repo.createProject({
        name: 'ScaleProj',
        rootPath: repoDir,
        vcsType: 'none'
      })

      // Seed 1,020 sessions in a single transaction for fast deterministic fixture setup
      const baseTs = 1_760_000_000_000
      const insertSessionStmt = db.db.prepare(
        `INSERT INTO sessions (
          id, project_id, title, engine, status, mode, created_at, last_active_at, tags_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const sessionIds: string[] = []
      const seedSessionsTx = db.db.transaction(() => {
        for (let s = 0; s < SESSION_COUNT; s++) {
          const sid = `scale-sess-${String(s).padStart(4, '0')}`
          sessionIds.push(sid)
          const ts = baseTs + s * 1_000
          insertSessionStmt.run(
            sid,
            proj.id,
            `压测会话 #${s}`,
            s % 2 === 0 ? 'agy' : 'codex',
            'idle',
            'approve-edits',
            ts,
            ts,
            '[]'
          )
        }
      })
      seedSessionsTx()

      // Write 1,020 sessions × 10 messages = 10,200 realistic bilingual messages
      const domains = [
        'RendererDiffTab',
        'GatewayPolicy',
        'WorktreeManager',
        'SessionWatchdog',
        'TerminalPane',
        'BackupArchive',
        'SqlStorageEngine',
        'PluginRegistry'
      ]
      for (let s = 0; s < SESSION_COUNT; s++) {
        const sid = sessionIds[s]!
        const sessDir = path.join(paths.sessionsDir, sid)
        fs.mkdirSync(sessDir, { recursive: true })
        const domain = domains[s % domains.length]!
        const messages: ChatMessage[] = []
        for (let m = 0; m < MESSAGES_PER_SESSION; m++) {
          let content = `会话 ${s} 第 ${m} 条记录：排查 ${domain} 模块状态流转与 IPC 事件序列化，检查 src/core/${domain}.ts 边界条件。`
          let thinking: string | undefined
          if (s === 42 && m === 7) {
            content =
              '定位到珍稀锚点 量子纠缠诊断标记 quantum_entanglement_needle_042 在 Database.ts 事务回滚路径触发。'
          } else if (s === 512 && m === 3) {
            content =
              '中段里程碑确认：SQLite FTS5 trigram 持久化索引与精确短语 "incremental sync pipeline" 全部通过。'
          } else if (s === 995 && m === 8) {
            content =
              '最近会话补充：处理中文短词 龙凤 校验与跨会话搜索高亮回归，附带 量子纠缠诊断标记 复核记录。'
            thinking = 'Checking short token 龙凤 and trigram fallback path in SessionFtsIndexService.'
          } else if (s % 100 === 0 && m === 5) {
            content = `周期巡检第 ${s} 组：验证 Patchbay 脱敏诊断压缩包与全文检索一致性基准。`
          }
          messages.push({
            id: `s${s}-m${m}`,
            sessionId: sid,
            role: m % 2 === 0 ? 'user' : 'assistant',
            content,
            createdAt: baseTs + s * 1_000 + m * 10,
            ...(thinking ? { thinking } : {})
          })
        }
        fs.writeFileSync(path.join(sessDir, 'messages.json'), JSON.stringify(messages), 'utf8')
      }

      const mainTablesBefore = (
        db.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)

      // 1. First-time full FTS5 index build on 1,020 sessions / 10,200 messages
      const fts = new SessionFtsIndexService(paths, repo, {
        reconcileBatchSize: 50,
        reconcileBatchBudgetMs: 120,
        reconcileYieldMs: 0
      })
      openFts.push(fts)
      const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
      openSearch.push(search)

      const buildStart = performance.now()
      const rebuildRes = await search.rebuildIndexAsync()
      const buildDurationMs = performance.now() - buildStart

      expect(rebuildRes.ok).toBe(true)
      expect(rebuildRes.indexedSessions).toBe(SESSION_COUNT)
      expect(rebuildRes.indexedMessages).toBe(TOTAL_MESSAGES)
      expect(rebuildRes.skippedCorruptSessions).toBe(0)
      expect(buildDurationMs).toBeLessThan(30_000)

      const status = search.getIndexStatus()
      expect(status.state).toBe('ready')
      expect(status.engine).toBe('fts5')
      expect(status.indexedSessions).toBe(SESSION_COUNT)
      expect(status.indexedMessages).toBe(TOTAL_MESSAGES)
      expect(status.dbSizeBytes).toBeGreaterThan(0)
      expect(fs.existsSync(paths.searchIndexDbPath)).toBe(true)

      const health = search.checkIndexHealth()
      expect(health.ok).toBe(true)
      expect(health.quickCheckOk).toBe(true)
      expect(health.ftsIntegrityOk).toBe(true)

      // Verify zero business repo pollution & zero patchbay.db schema modification
      expect(fs.readdirSync(repoDir)).toHaveLength(0)
      const mainTablesAfter = (
        db.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(mainTablesAfter).toEqual(mainTablesBefore)

      // 2. Warmup + measure hot search latency across 25 diverse queries (target P95 < 50ms)
      search.search({ query: 'quantum_entanglement_needle_042' })

      const queryCases = [
        { query: 'quantum_entanglement_needle_042', expectedIds: ['s42-m7'], engine: 'fts5' },
        { query: '量子纠缠诊断标记', expectedIds: ['s995-m8', 's42-m7'], engine: 'fts5' },
        { query: '"incremental sync pipeline"', expectedIds: ['s512-m3'], engine: 'fts5' },
        { query: '脱敏诊断压缩包 全文检索', expectedIds: null, engine: 'fts5' },
        { query: 'RendererDiffTab', expectedIds: null, engine: 'fts5' }
      ] as const

      const latenciesMs: number[] = []
      for (let round = 0; round < 5; round++) {
        for (const tc of queryCases) {
          const t0 = performance.now()
          const res = search.search({ query: tc.query, limit: 30 })
          const elapsed = performance.now() - t0
          latenciesMs.push(elapsed)
          expect(res.searchEngine).toBe(tc.engine)
          expect(res.indexState).toBe('ready')
          if (tc.expectedIds) {
            expect(res.hits.map((h) => h.messageId)).toEqual([...tc.expectedIds])
          } else {
            expect(res.hits.length).toBeGreaterThan(0)
          }
        }
      }

      const p95Ms = percentile(latenciesMs, 95)
      expect(
        p95Ms,
        `Expected FTS5 hot search P95 < 50ms over ${TOTAL_MESSAGES} messages, got ${p95Ms.toFixed(2)}ms (build=${buildDurationMs.toFixed(0)}ms)`
      ).toBeLessThan(50)

      // 3. Verify 1-2 char short Chinese query accuracy on the 10,200-message index
      const shortRes = search.search({ query: '龙凤', limit: 10 })
      expect(shortRes.searchEngine).toBe('fts5-hybrid')
      expect(shortRes.hits.map((h) => h.messageId)).toEqual(['s995-m8'])

      // 4. Cold reopen of persisted search-index.db requires no rebuild and stays instant
      search.dispose()
      const ftsReopened = new SessionFtsIndexService(paths, repo)
      openFts.push(ftsReopened)
      const searchReopened = new SessionSearchService(paths, repo, { ftsIndex: ftsReopened })
      openSearch.push(searchReopened)

      const tReopen = performance.now()
      const reopenedRes = searchReopened.search({ query: '量子纠缠诊断标记' })
      const reopenLatencyMs = performance.now() - tReopen
      expect(reopenedRes.searchEngine).toBe('fts5')
      expect(reopenedRes.hits.map((h) => h.messageId)).toEqual(['s995-m8', 's42-m7'])
      const reopenBudgetMs = process.env.CI ? 500 : 200
      expect(reopenLatencyMs).toBeLessThan(reopenBudgetMs)
      expect(searchReopened.getIndexStatus().indexedMessages).toBe(TOTAL_MESSAGES)
    },
    45_000
  )

  it('recovers cleanly from corrupted search-index.db in a Chinese path without touching patchbay.db or usage_records', async () => {
    const baseDir = makeTempDir('pb-p114-损坏韧性-中文目录-')
    const dataRoot = path.join(baseDir, '数据目录')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    const db = new PatchbayDatabase(paths, false)
    openDbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const store = new SessionMessageStore(paths)
    const logger = new DiagnosticLogger({ logsDir: paths.logsDir })
    openLoggers.push(logger)

    const proj = repo.createProject({
      name: 'ResilienceProj',
      rootPath: path.join(baseDir, 'proj'),
      vcsType: 'none'
    })
    const sess = repo.createSession({ projectId: proj.id, title: '中文韧性会话', engine: 'codex' })
    db.db
      .prepare(
        `INSERT INTO usage_records (id, project_id, session_id, engine, model, input_tokens, output_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('usage-p114-1', proj.id, sess.id, 'codex', 'gpt-5', 1200, 340, 1540, Date.now())

    store.saveMessages(sess.id, [
      {
        id: 'res-msg-1',
        sessionId: sess.id,
        role: 'assistant',
        content: '中文路径损坏恢复锚点 resilience_chinese_path_phoenix_777 验证通过。',
        createdAt: Date.now()
      }
    ])

    // Build healthy index first, then snapshot main DB bytes
    const ftsInitial = new SessionFtsIndexService(paths, repo, {
      diagnostics: logger,
      reconcileYieldMs: 0
    })
    openFts.push(ftsInitial)
    await ftsInitial.rebuildIndexAsync()
    ftsInitial.dispose()

    const usageBefore = db.db.prepare('SELECT * FROM usage_records').all()
    const mainDbBefore = fs.readFileSync(paths.dbPath)

    // Corrupt search-index.db with truncated/random garbage bytes
    fs.writeFileSync(paths.searchIndexDbPath, Buffer.from('CORRUPT_HEADER_SQLITE_BROKEN_0123456789'))

    const ftsRecovered = new SessionFtsIndexService(paths, repo, {
      diagnostics: logger,
      reconcileYieldMs: 0,
      maxCorruptRecoveries: 2
    })
    openFts.push(ftsRecovered)
    const search = new SessionSearchService(paths, repo, { ftsIndex: ftsRecovered })
    openSearch.push(search)

    // Immediate query returns exact hit via zero-error memory-fallback
    const fallbackRes = search.search({ query: 'resilience_chinese_path_phoenix_777' })
    expect(fallbackRes.searchEngine).toBe('memory-fallback')
    expect(fallbackRes.indexState).toBe('degraded-memory')
    expect(fallbackRes.hits.map((h) => h.messageId)).toEqual(['res-msg-1'])

    // Background self-heal rebuild completes and restores healthy FTS5 state
    await waitForCondition(
      () =>
        search.getIndexStatus().state === 'ready' &&
        search.getIndexStatus().indexedSessions === 1 &&
        search.getIndexStatus().indexedMessages === 1
    )

    const postHealRes = search.search({ query: '损坏恢复锚点' })
    expect(postHealRes.searchEngine).toBe('fts5')
    expect(postHealRes.indexState).toBe('ready')
    expect(postHealRes.hits.map((h) => h.messageId)).toEqual(['res-msg-1'])
    expect(search.checkIndexHealth().ok).toBe(true)

    // Main database and usage_records ledger remain 100% untouched
    expect(db.db.prepare('SELECT * FROM usage_records').all()).toEqual(usageBefore)
    expect(Buffer.compare(mainDbBefore, fs.readFileSync(paths.dbPath))).toBe(0)
  })

  it('extracts exported diagnostic ZIP cleanly with Windows native Expand-Archive and verifies byte parity + zero secret leakage', async () => {
    const baseDir = makeTempDir('pb-p114-诊断ZIP互验-中文-')
    const dataRoot = path.join(baseDir, '数据目录')
    const exportDir = path.join(baseDir, '导出结果-中文路径')
    const extractDir = path.join(baseDir, '解压验证-中文路径')
    fs.mkdirSync(exportDir, { recursive: true })
    fs.mkdirSync(extractDir, { recursive: true })

    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    fs.mkdirSync(paths.certsDir, { recursive: true })

    const canaries = {
      envKey: `${'sk-proj'}-P114EnvKeySecret1234567890abcdef`,
      pemSecret: 'MHcCAQEEIP114PrivateKeySecretBytes0011223344',
      deviceToken: 'pb_dev_P114DeviceTokenSecret998877665544',
      ghToken: `${'ghp'}_P114GitHubTokenSecret1234567890abcd`,
      googleKey: `${'AIza'}SyP114GoogleApiKeySecret0123456789ab`,
      jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJwMTE0In0', 'P114JwtSignatureSecret9876543210'].join('.'),
      cookieVal: 'P114CookieSecretToken_778899',
      alicePath: 'C:\\Users\\alice_p114\\PrivateDocs',
      chatTranscript: 'P114_CONFIDENTIAL_CHAT_CONTENT_NEVER_EXPORT',
      approvalCmd: 'P114_APPROVAL_AUDIT_SENSITIVE_COMMAND',
      remoteIp: '172.20.44.88',
      deviceName: 'AliceP114Phone',
      rawDeviceId: 'raw-p114-device-uuid-8877',
      privateRepo: 'D:\\SecretReposP114\\InternalCore',
      promptBody: 'P114_INTERNAL_PROMPT_TEMPLATE_TEXT'
    }

    const db = new PatchbayDatabase(paths, false)
    openDbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const proj = repo.createProject({
      name: 'InteropProj',
      rootPath: canaries.privateRepo,
      vcsType: 'git'
    })
    const sess = repo.createSession({ projectId: proj.id, title: 'Confidential Session', engine: 'agy' })

    db.db
      .prepare(
        `INSERT INTO paired_devices (id, name, device_kind, token_prefix, token_salt, token_hash, scopes_json, created_at, last_seen_at, last_remote_addr, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(
        'dev-p114-1',
        canaries.deviceName,
        'mobile-android',
        'pb_dev_9999',
        'p114_salt_secret_hex',
        'p114_hash_secret_hex',
        '["read"]',
        Date.now(),
        Date.now(),
        canaries.remoteIp
      )

    const store = new SessionMessageStore(paths)
    store.saveMessages(sess.id, [
      {
        id: 'm-secret',
        sessionId: sess.id,
        role: 'user',
        content: canaries.chatTranscript,
        createdAt: Date.now()
      }
    ])

    const fts = new SessionFtsIndexService(paths, repo, { reconcileYieldMs: 0 })
    openFts.push(fts)
    await fts.rebuildIndexAsync()
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    openSearch.push(search)

    // Plant forbidden files and sensitive log entries
    fs.writeFileSync(path.join(dataRoot, '.env'), `API_KEY=${canaries.envKey}\n`, 'utf8')
    fs.writeFileSync(
      paths.lanTlsKeyPath,
      `${['-----BEGIN', 'EC PRIVATE KEY-----'].join(' ')}\n${canaries.pemSecret}\n${['-----END', 'EC PRIVATE KEY-----'].join(' ')}\n`,
      'utf8'
    )
    fs.writeFileSync(
      paths.approvalAuditLogPath,
      `${JSON.stringify({ ts: Date.now(), summary: canaries.approvalCmd })}\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(paths.logsDir, 'main.log'),
      [
        `2026-12-19T06:30:01.000Z [WARN] [auth] Bearer ${canaries.deviceToken}`,
        `2026-12-19T06:30:02.000Z [ERROR] [cli] gh=${canaries.ghToken} g=${canaries.googleKey}`,
        `2026-12-19T06:30:03.000Z [WARN] [net] jwt=${canaries.jwt} Cookie: sid=${canaries.cookieVal}`,
        `2026-12-19T06:30:04.000Z [INFO] [fs] path=${canaries.alicePath}\\readme.md`,
        '2026-12-19T06:30:05.000Z [INFO] [p114] INTEROP_MAIN_LOG_TAIL_OK'
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      paths.remoteAuditLogPath,
      `${JSON.stringify({
        ts: 1766125800000,
        event: 'rpc',
        allowed: false,
        method: 'exportDiagnosticsZip',
        level: 'L3',
        decision: 'deny',
        deviceKind: 'mobile-android',
        durationMs: 2,
        deviceId: canaries.rawDeviceId,
        deviceName: canaries.deviceName,
        remoteAddr: canaries.remoteIp,
        reason: `denied token ${canaries.deviceToken}`
      })}\n`,
      'utf8'
    )

    const settings: PatchbaySettings = {
      ...DEFAULT_SETTINGS,
      svnPath: `${canaries.alicePath}\\svn.exe`,
      worktreeRootDir: `${canaries.alicePath}\\worktrees`,
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        enabled: true,
        publicBaseUrl: 'https://private-p114.example.invalid'
      },
      recentProjects: [
        { name: 'InteropProj', rootPath: canaries.privateRepo, lastOpenedAt: Date.now() }
      ],
      promptTemplates: [
        {
          id: 'tpl-p114',
          trigger: 'p114',
          description: 'desc',
          content: canaries.promptBody,
          updatedAt: Date.now()
        }
      ]
    }
    fs.writeFileSync(paths.settingsPath, JSON.stringify(settings, null, 2), 'utf8')

    const probe = createFastProbeService()
    const fixedNow = Date.UTC(2026, 11, 19, 6, 40, 0)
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
            status: search.getIndexStatus(),
            health: search.checkIndexHealth()
          })
        }),
      getDatabaseTableCounts: () => collectDatabaseTableCounts(db.db),
      getSearchIndexStatus: () => search.getIndexStatus(),
      appVersion: '0.2.0',
      now: () => fixedNow
    })

    const zipPath = path.join(exportDir, formatDiagnosticZipFileName(fixedNow))
    const exportRes = await bundleService.exportBundleAsync(zipPath, {
      includeMainLog: true,
      includeRemoteAudit: true
    })

    expect(exportRes.canceled).toBe(false)
    expect(exportRes.postAuditRedactions).toBe(0)
    expect(exportRes.redactionCount).toBeGreaterThan(0)
    expect(fs.existsSync(zipPath)).toBe(true)

    const inMemoryEntries = readZipEntries(fs.readFileSync(zipPath))
    const inMemoryMap = new Map(inMemoryEntries.map((e) => [e.name, e.data]))

    // Extract with Windows native PowerShell Expand-Archive (cross-platform fallback via unzip)
    extractZipWithOsTool(zipPath, extractDir)

    const extractedFiles = collectFilesRecursively(extractDir)
    expect(extractedFiles).toEqual([...inMemoryMap.keys()].sort())
    expect(extractedFiles).toEqual([
      'doctor-report.json',
      'doctor-summary.txt',
      'logs/main.log.txt',
      'logs/remote-audit-summary.jsonl',
      'manifest.json',
      'runtime-stats.json',
      'settings-summary.json'
    ])

    // Byte-for-byte parity between ZeroDepZipWriter output and OS-extracted files
    const extractedTexts: string[] = []
    for (const relPath of extractedFiles) {
      const diskBuf = fs.readFileSync(path.join(extractDir, relPath))
      const expectedBuf = inMemoryMap.get(relPath)!
      expect(Buffer.compare(diskBuf, expectedBuf), `byte mismatch for ${relPath}`).toBe(0)
      extractedTexts.push(diskBuf.toString('utf8'))
    }

    // Verify manifest SHA-256 digests against OS-extracted files
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extractDir, 'manifest.json'), 'utf8')
    ) as {
      containsCredentials: boolean
      containsChatTranscripts: boolean
      entries: Array<{ name: string; sizeBytes: number; sha256: string }>
    }
    expect(manifest.containsCredentials).toBe(false)
    expect(manifest.containsChatTranscripts).toBe(false)
    for (const item of manifest.entries) {
      const diskBuf = fs.readFileSync(path.join(extractDir, item.name))
      expect(diskBuf.length).toBe(item.sizeBytes)
      expect(crypto.createHash('sha256').update(diskBuf).digest('hex')).toBe(item.sha256)
    }

    // Verify ZERO leakage of every planted canary across every extracted file on disk
    const combinedExtracted = extractedTexts.join('\n')
    expect(combinedExtracted).toContain('INTEROP_MAIN_LOG_TAIL_OK')
    for (const [label, secret] of Object.entries(canaries)) {
      expect(combinedExtracted, `Extracted ZIP leaked canary "${label}"`).not.toContain(secret)
    }
    expect(combinedExtracted).not.toContain('p114_salt_secret_hex')
    expect(combinedExtracted).not.toContain('p114_hash_secret_hex')

    // Also verify UTF-8 Chinese entry names roundtrip via OS archive tool (flag 0x0800)
    const utf8ZipPath = path.join(exportDir, '中文条目互验.zip')
    const utf8ExtractDir = path.join(baseDir, '中文条目解压')
    fs.mkdirSync(utf8ExtractDir, { recursive: true })
    const utf8Writer = new ZeroDepZipWriter()
    const utf8Payload = 'UTF-8 中文条目压缩内容验证：Windows Expand-Archive 无乱码。\n'.repeat(12)
    utf8Writer.addEntry('报告/中文摘要-诊断.txt', utf8Payload)
    fs.writeFileSync(utf8ZipPath, utf8Writer.build())
    extractZipWithOsTool(utf8ZipPath, utf8ExtractDir)
    expect(collectFilesRecursively(utf8ExtractDir)).toEqual(['报告/中文摘要-诊断.txt'])
    expect(fs.readFileSync(path.join(utf8ExtractDir, '报告/中文摘要-诊断.txt'), 'utf8')).toBe(
      utf8Payload
    )
  })

  it('enforces P11 line-count gates and core zero-Electron invariant across P11 modules', () => {
    const lineCountGates: Array<{ relPath: string; maxLines: number; strictLess?: boolean }> = [
      { relPath: 'src/core/services/PatchbayCore.ts', maxLines: 1800, strictLess: true },
      { relPath: 'src/renderer/components/SettingsModal.tsx', maxLines: 550 },
      { relPath: 'src/renderer/components/ChatPane.tsx', maxLines: 1650 },
      { relPath: 'src/renderer/components/RightWorkbench.tsx', maxLines: 1450, strictLess: true },
      { relPath: 'src/renderer/components/VcsPanel.tsx', maxLines: 900 },
      { relPath: 'src/renderer/components/LeftSidebar.tsx', maxLines: 900 }
    ]

    for (const gate of lineCountGates) {
      const content = fs.readFileSync(path.join(REPO_ROOT, gate.relPath), 'utf8')
      const lineCount = content.split(/\r?\n/).length
      if (gate.strictLess) {
        expect(lineCount, `${gate.relPath} has ${lineCount} lines`).toBeLessThan(gate.maxLines)
      } else {
        expect(lineCount, `${gate.relPath} has ${lineCount} lines`).toBeLessThanOrEqual(gate.maxLines)
      }
    }

    const p11CoreFiles = [
      'src/core/search/SessionFtsIndexService.ts',
      'src/core/diagnostics/ZeroDepZipWriter.ts',
      'src/core/diagnostics/DiagnosticRedactor.ts',
      'src/core/diagnostics/DiagnosticBundleService.ts'
    ]
    for (const relPath of p11CoreFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      expect(src, `${relPath} must not import electron`).not.toMatch(/from\s+['"]electron['"]/)
      expect(src, `${relPath} must not require electron`).not.toMatch(/require\(\s*['"]electron['"]\s*\)/)
    }
  })

  it('retries transient Windows EPERM/EBUSY errors in SessionMessageStore.appendMessage without losing data', () => {
    if (process.platform !== 'win32') return
    const dataRoot = makeTempDir('pb-p114-win-rename-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SessionMessageStore(paths)
    const sessionId = 'sess-win-eperm-retry'
    store.saveMessages(sessionId, [
      { id: 'm-init', sessionId, role: 'user', content: 'seed', createdAt: 1000 }
    ])

    const realRenameSync = fs.renameSync.bind(fs)
    let remainingFailures = 2
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (remainingFailures > 0 && String(newPath).endsWith('messages.json')) {
        remainingFailures -= 1
        const err: NodeJS.ErrnoException = new Error(
          `EPERM: operation not permitted, rename '${String(oldPath)}' -> '${String(newPath)}'`
        )
        err.code = remainingFailures === 1 ? 'EPERM' : 'EBUSY'
        throw err
      }
      return realRenameSync(oldPath, newPath)
    })

    const updated = store.appendMessage(sessionId, {
      id: 'm-after-retry',
      sessionId,
      role: 'assistant',
      content: 'persisted after transient Windows lock',
      createdAt: 2000
    })

    expect(spy).toHaveBeenCalledTimes(3)
    expect(updated.map((m) => m.id)).toEqual(['m-init', 'm-after-retry'])
    expect(store.readMessages(sessionId).map((m) => m.id)).toEqual(['m-init', 'm-after-retry'])
    const leftoverTmp = fs
      .readdirSync(paths.sessionDir(sessionId))
      .filter((name) => name.endsWith('.tmp'))
    expect(leftoverTmp).toEqual([])
  })
})

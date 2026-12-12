import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BACKUP_ARCHIVE_EXTENSION,
  BACKUP_ARCHIVE_FORMAT_VERSION,
  canonicalJsonString,
  sanitizeSettingsForBackupArchive,
  type PatchbayBackupArchivePayload
} from '@core/backup/DataBackupService'
import {
  DEFAULT_BACKUP_SETTINGS,
  DEFAULT_REMOTE_GATEWAY,
  DEFAULT_SETTINGS,
  SettingsStore
} from '@core/config/SettingsStore'
import { PatchbayDatabase, PENDING_RESTORE_DB_FILENAME } from '@core/db/Database'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCore(opts?: { dataRoot?: string; now?: () => number }): PatchbayCore {
  const core = new PatchbayCore({
    dataRoot: opts?.dataRoot ?? makeTempDir('patchbay-backup-core-'),
    now: opts?.now
  })
  cores.push(core)
  return core
}

function readArchivePayload(archivePath: string): PatchbayBackupArchivePayload {
  const raw = fs.readFileSync(archivePath)
  const json = zlib.gunzipSync(raw).toString('utf8')
  return JSON.parse(json) as PatchbayBackupArchivePayload
}

function writeArchivePayload(archivePath: string, payload: unknown): void {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'))
  fs.writeFileSync(archivePath, gz)
}

afterEach(async () => {
  for (const core of cores.splice(0)) {
    await core.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P7.6 Local Data Backup, SQLite Integrity Self-Check & Safe Restore', () => {
  it('runs PRAGMA quick_check, supports online backupToFile, and preserves backward-compatible backup settings', async () => {
    const dataRoot = makeTempDir('patchbay-p76-settings-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    expect(fs.existsSync(paths.backupsDir)).toBe(true)

    // Legacy settings.json without backup block upgrades seamlessly
    fs.writeFileSync(paths.settingsPath, JSON.stringify({ defaultEngine: 'codex' }), 'utf8')
    const store = new SettingsStore(paths)
    expect(store.get().backup).toEqual(DEFAULT_BACKUP_SETTINGS)

    // Out-of-range keepCount & intervalHours are clamped safely
    const updated = store.update({
      backup: { autoEnabled: false, keepCount: 999, intervalHours: 0 }
    })
    expect(updated.backup).toEqual({
      autoEnabled: false,
      keepCount: 50,
      intervalHours: 1
    })

    const core = makeCore({ dataRoot })
    const status = await core.getBackupStatus()
    expect(status.integrity.ok).toBe(true)
    expect(status.integrity.details).toEqual(['ok'])
    expect(status.backupsDir).toBe(paths.backupsDir)

    const snapPath = path.join(makeTempDir('patchbay-p76-snap-'), 'hot-backup.db')
    await core.database.backupToFile(snapPath)
    expect(fs.existsSync(snapPath)).toBe(true)
    const probe = new Database(snapPath, { readonly: true })
    try {
      const check = probe.pragma('quick_check') as Array<{ quick_check: string }>
      expect(check).toEqual([{ quick_check: 'ok' }])
    } finally {
      probe.close()
    }
  })

  it('rotates automatic backups in private backups/ by intervalHours and prunes oldest exceeding keepCount without touching project workspace', async () => {
    let clock = 1_796_000_000_000
    const core = makeCore({ now: () => clock })
    const projectDir = makeTempDir('patchbay-p76-workspace-')
    core.createProject({ name: 'DemoRepo', rootPath: projectDir })
    core.updateSettings({
      backup: { autoEnabled: true, keepCount: 3, intervalHours: 12 }
    })

    // First run is due immediately
    const b1 = await core.runAutoBackupIfDue()
    expect(b1).not.toBeNull()
    expect(b1?.kind).toBe('auto')

    // Within intervalHours (6h later): skipped
    clock += 6 * 3600_000
    expect(await core.runAutoBackupIfDue()).toBeNull()

    // Create 4 more rotated backups across 48+ hours
    const createdNames: string[] = [b1!.fileName]
    for (let i = 0; i < 4; i++) {
      clock += 13 * 3600_000
      const next = await core.runAutoBackupIfDue()
      expect(next).not.toBeNull()
      createdNames.push(next!.fileName)
    }

    // Only keepCount=3 newest auto backups remain
    const listed = await core.listBackups()
    expect(listed).toHaveLength(3)
    expect(listed.map((item) => item.fileName)).toEqual([
      createdNames[4],
      createdNames[3],
      createdNames[2]
    ])

    // Turning autoEnabled off skips even when overdue
    core.updateSettings({ backup: { autoEnabled: false, keepCount: 3, intervalHours: 12 } })
    clock += 48 * 3600_000
    expect(await core.runAutoBackupIfDue()).toBeNull()

    // User project workspace must remain completely untouched
    expect(fs.readdirSync(projectDir)).toEqual([])
  })

  it('exports .patchbay-backup.json.gz with valid SHA256 checksums and strips paired_devices/remote_devices & remote credentials while leaving live DB untouched', async () => {
    const core = makeCore()
    const projectDir = makeTempDir('patchbay-p76-export-repo-')
    const project = core.createProject({ name: 'ExportProject', rootPath: projectDir })
    core.createSession({ projectId: project.id, engine: 'codex', title: 'Exported Session' })

    // Pair a real remote device so paired_devices holds hashed token credentials
    const ticket = core.createPairingCode()
    const paired = core.pairing.exchangePairingCode({
      code: ticket.code,
      deviceName: 'SecretPhoneDevice',
      deviceKind: 'mobile-pwa'
    })
    expect(paired.ok).toBe(true)

    // Also create a synthetic remote_devices table in live DB to confirm dual-table sanitization
    core.database.db.exec(`
      CREATE TABLE IF NOT EXISTS remote_devices (id TEXT PRIMARY KEY, secret_token TEXT NOT NULL);
      INSERT INTO remote_devices (id, secret_token) VALUES ('rd-1', 'ultra_secret_remote_token_999');
    `)

    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        enabled: true,
        publicBaseUrl: 'https://private-box.tailnet.ts.net'
      }
    })

    const exportDir = makeTempDir('patchbay-p76-export-out-')
    const exportPath = path.join(exportDir, `my-export${BACKUP_ARCHIVE_EXTENSION}`)
    const exported = await core.exportBackupArchive(exportPath)
    expect(exported.canceled).toBe(false)
    expect(exported.savedPath).toBe(exportPath)
    expect(exported.sizeBytes).toBeGreaterThan(0)

    const payload = readArchivePayload(exportPath)
    expect(payload.formatVersion).toBe(BACKUP_ARCHIVE_FORMAT_VERSION)
    expect(payload.settings.remoteGateway?.enabled).toBe(false)
    expect(payload.settings.remoteGateway?.publicBaseUrl).toBeNull()

    // SHA256 checksums match exact contents
    const dbBuf = Buffer.from(payload.dbBase64, 'base64')
    const actualDbSha = crypto.createHash('sha256').update(dbBuf).digest('hex')
    const actualSettingsSha = crypto
      .createHash('sha256')
      .update(canonicalJsonString(payload.settings))
      .digest('hex')
    expect(payload.dbSha256).toBe(actualDbSha)
    expect(payload.settingsSha256).toBe(actualSettingsSha)

    // VACUUMed SQLite buffer must contain ZERO residue of paired_devices or remote_devices secrets
    const rawLatin1 = dbBuf.toString('latin1')
    expect(rawLatin1).not.toContain('SecretPhoneDevice')
    expect(rawLatin1).not.toContain('ultra_secret_remote_token_999')
    if (paired.ok) {
      expect(rawLatin1).not.toContain(paired.token.slice(0, 10))
    }

    // Open exported DB to confirm tables exist and are empty while projects/sessions are intact
    const verifyPath = path.join(exportDir, 'decoded.db')
    fs.writeFileSync(verifyPath, dbBuf)
    const exportedDb = new Database(verifyPath, { readonly: true })
    try {
      const pairedCount = (exportedDb.prepare('SELECT COUNT(*) AS c FROM paired_devices').get() as { c: number }).c
      const remoteCount = (exportedDb.prepare('SELECT COUNT(*) AS c FROM remote_devices').get() as { c: number }).c
      const projectCount = (exportedDb.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c
      expect(pairedCount).toBe(0)
      expect(remoteCount).toBe(0)
      expect(projectCount).toBe(1)
    } finally {
      exportedDb.close()
    }

    // Live DB must be completely untouched!
    expect(core.listPairedDevices()).toHaveLength(1)
    expect(
      (core.database.db.prepare('SELECT COUNT(*) AS c FROM remote_devices').get() as { c: number }).c
    ).toBe(1)
  })

  it('rejects corrupted, tampered, structurally invalid, or path-traversal backup archives without modifying live data', async () => {
    const core = makeCore()
    const repoDir = makeTempDir('patchbay-p76-tamper-repo-')
    const project = core.createProject({ name: 'ProtectedProject', rootPath: repoDir })

    const validPath = path.join(makeTempDir('patchbay-p76-tamper-files-'), `valid${BACKUP_ARCHIVE_EXTENSION}`)
    await core.exportBackupArchive(validPath)
    const validPayload = readArchivePayload(validPath)
    const outDir = path.dirname(validPath)

    // 1. Corrupt non-gzip file
    const badGzipPath = path.join(outDir, `bad-gzip${BACKUP_ARCHIVE_EXTENSION}`)
    fs.writeFileSync(badGzipPath, Buffer.from('not-a-gzip-stream', 'utf8'))
    await expect(core.restoreBackupArchive({ filePath: badGzipPath })).rejects.toThrow(/gzip/)

    // 2. Tampered settings without updating settingsSha256
    const tamperedSettingsPath = path.join(outDir, `tampered-settings${BACKUP_ARCHIVE_EXTENSION}`)
    writeArchivePayload(tamperedSettingsPath, {
      ...validPayload,
      settings: { ...validPayload.settings, defaultEngine: 'codex' }
    })
    await expect(core.restoreBackupArchive({ filePath: tamperedSettingsPath })).rejects.toThrow(
      /settings SHA256/
    )

    // 3. Tampered dbBase64 without updating dbSha256
    const tamperedDbPath = path.join(outDir, `tampered-db${BACKUP_ARCHIVE_EXTENSION}`)
    const mutatedBuf = Buffer.from(validPayload.dbBase64, 'base64')
    mutatedBuf[mutatedBuf.length - 1] ^= 0xff
    writeArchivePayload(tamperedDbPath, {
      ...validPayload,
      dbBase64: mutatedBuf.toString('base64')
    })
    await expect(core.restoreBackupArchive({ filePath: tamperedDbPath })).rejects.toThrow(
      /数据库 SHA256/
    )

    // 4. Valid SHA256 wrapping non-SQLite garbage
    const fakeSqliteBuf = Buffer.from('NOT_SQLITE_BINARY_PAYLOAD_1234567890', 'utf8')
    const fakeSqlitePath = path.join(outDir, `fake-sqlite${BACKUP_ARCHIVE_EXTENSION}`)
    writeArchivePayload(fakeSqlitePath, {
      ...validPayload,
      dbBase64: fakeSqliteBuf.toString('base64'),
      dbSha256: crypto.createHash('sha256').update(fakeSqliteBuf).digest('hex')
    })
    await expect(core.restoreBackupArchive({ filePath: fakeSqlitePath })).rejects.toThrow(
      /SQLite 3/
    )

    // 5. Valid SHA256 wrapping a valid SQLite file missing core tables
    const emptyDbFile = path.join(outDir, 'empty.db')
    const emptyDb = new Database(emptyDbFile)
    emptyDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);')
    emptyDb.close()
    const emptyDbBuf = fs.readFileSync(emptyDbFile)
    const missingTablesPath = path.join(outDir, `missing-tables${BACKUP_ARCHIVE_EXTENSION}`)
    writeArchivePayload(missingTablesPath, {
      ...validPayload,
      dbBase64: emptyDbBuf.toString('base64'),
      dbSha256: crypto.createHash('sha256').update(emptyDbBuf).digest('hex')
    })
    await expect(core.restoreBackupArchive({ filePath: missingTablesPath })).rejects.toThrow(
      /缺少核心表/
    )

    // 6. Path traversal in fileName
    await expect(
      core.restoreBackupArchive({ fileName: `../evil${BACKUP_ARCHIVE_EXTENSION}` })
    ).rejects.toThrow(/非法/)

    // Live data and backups list remain untouched (no pre-restore backup created on failed validation)
    expect(core.getWorkspace().projects.map((p) => p.id)).toEqual([project.id])
    expect((await core.listBackups()).filter((b) => b.kind === 'pre-restore')).toHaveLength(0)
  })

  it('captures pre-restore emergency snapshot before restoring and achieves full round-trip consistency', async () => {
    let clock = 1_796_500_000_000
    const core = makeCore({ now: () => clock })
    const repoA = makeTempDir('patchbay-p76-repoA-')
    const repoB = makeTempDir('patchbay-p76-repoB-')

    const groupA = core.createProjectGroup({ name: 'GroupAlpha', color: '#4f8cff' })
    const projA = core.createProject({ name: 'ProjectAlpha', rootPath: repoA, groupId: groupA.id })
    const sessA = core.createSession({ projectId: projA.id, engine: 'codex', title: 'Alpha Session' })
    core.repo.insertUsageRecord({
      sessionId: sessA.id,
      projectId: projA.id,
      engine: 'codex',
      model: 'gpt-5',
      turnId: 'turn-alpha',
      inputTokens: 1200,
      outputTokens: 300,
      cachedReadTokens: 400,
      cachedWriteTokens: 0,
      reasoningTokens: 100,
      totalTokens: 1500,
      contextUsed: 2000,
      contextWindow: 128000,
      durationMs: 1234
    })
    core.createGlobalPlugin({
      name: 'AlphaPlugin',
      icon: 'globe',
      entryUrlOrPath: 'https://alpha.example.com'
    })
    core.updateSettings({
      defaultEngine: 'codex',
      defaultMode: 'read-only',
      svnPath: 'C:\\Tools\\svn.exe'
    })

    // Snapshot A
    const archiveA = path.join(makeTempDir('patchbay-p76-rt-'), `snap-a${BACKUP_ARCHIVE_EXTENSION}`)
    await core.exportBackupArchive(archiveA)

    // Mutate to State B
    clock += 60_000
    await core.deleteProject(projA.id)
    core.deleteProjectGroup(groupA.id)
    const projB = core.createProject({ name: 'ProjectBeta', rootPath: repoB })
    core.createSession({ projectId: projB.id, engine: 'agy', title: 'Beta Session' })
    core.updateSettings({ defaultEngine: 'agy', defaultMode: 'approve-edits', svnPath: null })
    expect(core.getWorkspace().projects.map((p) => p.name)).toEqual(['ProjectBeta'])

    // Restore State A from external archive
    clock += 60_000
    const restoreRes = await core.restoreBackupArchive({ filePath: archiveA })
    expect(restoreRes.restored).toBe(true)
    expect(restoreRes.hotReloaded).toBe(true)
    expect(restoreRes.requiresRestart).toBe(false)
    expect(restoreRes.preRestoreBackup).not.toBeNull()
    expect(restoreRes.preRestoreBackup?.kind).toBe('pre-restore')
    expect(restoreRes.preRestoreBackup?.fileName).toMatch(/^pre-restore-/)
    expect(fs.existsSync(restoreRes.preRestoreBackup!.absPath)).toBe(true)

    // Verify State A fully restored
    const wsA = core.getWorkspace()
    expect(wsA.projectGroups.map((g) => g.name)).toEqual(['GroupAlpha'])
    expect(wsA.projects.map((p) => p.name)).toEqual(['ProjectAlpha'])
    expect(wsA.sessions.map((s) => s.title)).toEqual(['Alpha Session'])
    expect(core.listUsageRecords(sessA.id)).toHaveLength(1)
    expect(core.listUsageRecords(sessA.id)[0].totalTokens).toBe(1500)
    expect(core.listGlobalPlugins().map((p) => p.name)).toEqual(['AlphaPlugin'])
    expect(core.getSettings().defaultEngine).toBe('codex')
    expect(core.getSettings().defaultMode).toBe('read-only')
    expect(core.getSettings().svnPath).toBe('C:\\Tools\\svn.exe')
    expect((await core.getBackupStatus()).integrity.ok).toBe(true)

    // Undo restore by restoring from the auto-generated pre-restore snapshot by fileName
    clock += 60_000
    const undoRes = await core.restoreBackupArchive({
      fileName: restoreRes.preRestoreBackup!.fileName
    })
    expect(undoRes.restored).toBe(true)
    expect(undoRes.hotReloaded).toBe(true)
    expect(core.getWorkspace().projects.map((p) => p.name)).toEqual(['ProjectBeta'])
    expect(core.getSettings().defaultEngine).toBe('agy')
  })

  it('applies staged pending-restore.db automatically on startup', async () => {
    const dataRoot = makeTempDir('patchbay-p76-pending-')
    const repoDir = makeTempDir('patchbay-p76-pending-repo-')
    const core1 = new PatchbayCore({ dataRoot })
    core1.createProject({ name: 'StagedProject', rootPath: repoDir })
    const stagedPath = path.join(core1.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
    await core1.database.backupToFile(stagedPath)
    // Mutate DB after staging
    await core1.deleteProject(core1.getWorkspace().projects[0].id)
    expect(core1.getWorkspace().projects).toHaveLength(0)
    await core1.dispose()

    // Reopening PatchbayDatabase swaps pending-restore.db into patchbay.db automatically
    const paths = createPatchbayPaths(dataRoot)
    const reopened = new PatchbayDatabase(paths)
    try {
      const rows = reopened.db.prepare('SELECT name FROM projects').all() as Array<{ name: string }>
      expect(rows.map((r) => r.name)).toEqual(['StagedProject'])
      expect(fs.existsSync(stagedPath)).toBe(false)
    } finally {
      reopened.close()
    }
  })

  it('blocks all backup & restore RPCs in RemotePolicyGuard and wires SettingsModal UI guards', () => {
    const paths = createPatchbayPaths(makeTempDir('patchbay-p76-guard-'))
    const guard = new RemotePolicyGuard(paths)
    const permissiveCfg = {
      ...DEFAULT_REMOTE_GATEWAY,
      enabled: true,
      allowRemoteDiscard: true,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: true,
      forceApprovalForRemote: false
    }

    for (const method of [
      'getBackupStatus',
      'listBackups',
      'createBackupNow',
      'exportBackupArchive',
      'restoreBackupArchive'
    ]) {
      const desktopVerdict = guard.evaluateRpc(method, [], permissiveCfg, 'remote-desktop')
      expect(desktopVerdict.allowed, `${method} must be denied for remote-desktop`).toBe(false)
      expect(desktopVerdict.level).toBe('L3')
      expect(desktopVerdict.code).toBe('REMOTE_POLICY_DENIED')

      const mobileVerdict = guard.evaluateRpc(method, [], permissiveCfg, 'mobile-pwa')
      expect(mobileVerdict.allowed, `${method} must be denied for mobile-pwa`).toBe(false)
      expect(mobileVerdict.code).toBe('REMOTE_POLICY_DENIED')
    }

    const settingsSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/settings/CacheBackupSettingsTab.tsx'),
      'utf8'
    )
    expect(settingsSrc).toContain('数据备份与恢复')
    expect(settingsSrc).toContain('PRAGMA quick_check')
    expect(settingsSrc).toContain('立即备份')
    expect(settingsSrc).toContain('导出备份包')
    expect(settingsSrc).toContain('从文件还原')
    expect(settingsSrc).toContain('一键恢复')
    expect(settingsSrc).toContain('pre-restore')
    expect(settingsSrc).toContain('transport.createBackupNow()')
    expect(settingsSrc).toContain('transport.exportBackupArchive()')
    expect(settingsSrc).toContain('transport.restoreBackupArchive(')
  })

  it('preserves all DEFAULT_SETTINGS keys (promptTemplates, pinned groups, recentProjects, remoteGateway flags) during backup/restore sanitization', () => {
    const richSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        enabled: true,
        publicBaseUrl: 'https://private.example.ts.net',
        keepAwakeWhileRunning: true,
        notifyOnNewDevice: false
      },
      promptTemplates: [
        {
          id: 'tpl-1',
          name: 'Review',
          trigger: 'review',
          description: 'Review template',
          content: 'Review diff',
          updatedAt: 1000
        }
      ],
      pinnedProjectGroupIds: ['pg-1'],
      pinnedSessionGroupIds: ['sg-1'],
      recentProjects: [{ name: 'Demo', rootPath: 'D:\\Demo', lastOpenedAt: 1000 }]
    }

    const sanitized = sanitizeSettingsForBackupArchive(richSettings)
    expect(Object.keys(sanitized).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort())
    expect(Object.keys(sanitized.remoteGateway!).sort()).toEqual(
      Object.keys(DEFAULT_REMOTE_GATEWAY).sort()
    )
    expect(sanitized.remoteGateway).toMatchObject({
      enabled: false,
      host: '127.0.0.1',
      publicBaseUrl: null,
      keepAwakeWhileRunning: true,
      notifyOnNewDevice: false
    })
    expect(sanitized.promptTemplates).toEqual(richSettings.promptTemplates)
    expect(sanitized.pinnedProjectGroupIds).toEqual(['pg-1'])
    expect(sanitized.pinnedSessionGroupIds).toEqual(['sg-1'])
    expect(sanitized.recentProjects).toEqual(richSettings.recentProjects)
  })

  it('surfaces non-ENOENT readdir errors in listBackups instead of falsely reporting empty history', async () => {
    const core = makeCore()
    const origReaddir = fs.promises.readdir.bind(fs.promises)
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
      targetPath: fs.PathLike,
      opts?: unknown
    ) => {
      if (String(targetPath) === core.paths.backupsDir) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      return origReaddir(targetPath, opts as never)
    }) as typeof fs.promises.readdir)
    try {
      await expect(core.listBackups()).rejects.toThrow(/EACCES/)
      await expect(core.runAutoBackupIfDue({ force: true })).rejects.toThrow(/EACCES/)
    } finally {
      readdirSpy.mockRestore()
    }

    fs.rmSync(core.paths.backupsDir, { recursive: true, force: true })
    expect(await core.listBackups()).toEqual([])
  })
})

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { PatchbayPaths } from '../paths'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'

export const PENDING_RESTORE_DB_FILENAME = 'pending-restore.db'
export const REQUIRED_RESTORE_CORE_TABLES = ['projects', 'sessions', 'usage_records'] as const

const RESTORE_TABLE_INSERT_ORDER = [
  'project_groups',
  'projects',
  'session_groups',
  'sessions',
  'usage_records',
  'diff_baselines',
  'global_plugins'
] as const

const RESTORE_TABLE_CLEAR_ORDER = [
  'paired_devices',
  'global_plugins',
  'diff_baselines',
  'usage_records',
  'sessions',
  'session_groups',
  'projects',
  'project_groups'
] as const

export function runQuickCheckOnDatabase(db: Database.Database): { ok: boolean; details: string[] } {
  try {
    const raw = db.pragma('quick_check')
    const rows = Array.isArray(raw) ? raw : [raw]
    const details = rows
      .map((row) => {
        if (typeof row === 'string') return row.trim()
        if (row && typeof row === 'object') {
          const obj = row as Record<string, unknown>
          const val = obj.quick_check ?? Object.values(obj)[0]
          return typeof val === 'string' ? val.trim() : String(val ?? '').trim()
        }
        return String(row ?? '').trim()
      })
      .filter((line) => line.length > 0)
    const ok = details.length === 1 && details[0].toLowerCase() === 'ok'
    return {
      ok,
      details: details.length > 0 ? details : ['PRAGMA quick_check returned empty result']
    }
  } catch (err) {
    return {
      ok: false,
      details: [err instanceof Error ? err.message : String(err)]
    }
  }
}

const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

function removeSqliteSidecars(dbFilePath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try {
      fs.rmSync(`${dbFilePath}${suffix}`, { force: true })
    } catch {
      // Ignore cleanup errors for absent sidecars
    }
  }
}

/**
 * Verifies integrity (`quick_check`, required core tables, `foreign_key_check`) and sanitizes
 * a standalone SQLite restore file in-place by deleting `paired_devices`/`remote_devices` rows
 * and running `VACUUM` so no remote device credentials or freelist residue can be imported.
 */
export function sanitizeAndVerifyRestoreDatabaseFile(
  dbPath: string,
  requiredTables: readonly string[] = REQUIRED_RESTORE_CORE_TABLES
): void {
  let probe: Database.Database | null = null
  try {
    probe = new Database(dbPath)
    const check = runQuickCheckOnDatabase(probe)
    if (!check.ok) {
      throw new Error(`目标数据库 PRAGMA quick_check 未通过：${check.details.join('; ')}`)
    }
    const existingTables = new Set(
      (
        probe
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name)
    )
    for (const reqTable of requiredTables) {
      if (!existingTables.has(reqTable)) {
        throw new Error(`目标数据库缺少核心表「${reqTable}」，已拒绝还原。`)
      }
    }
    const fkViolations = probe.pragma('foreign_key_check') as unknown[]
    if (Array.isArray(fkViolations) && fkViolations.length > 0) {
      throw new Error(`目标数据库外键一致性校验失败（${fkViolations.length} 条冲突），已拒绝还原。`)
    }
    probe.pragma('journal_mode = DELETE')
    let strippedSensitive = false
    for (const sensitiveTable of ['paired_devices', 'remote_devices'] as const) {
      if (existingTables.has(sensitiveTable)) {
        probe.exec(`DELETE FROM "${sensitiveTable}"`)
        strippedSensitive = true
      }
    }
    if (strippedSensitive) {
      probe.exec('VACUUM')
      const postCheck = runQuickCheckOnDatabase(probe)
      if (!postCheck.ok) {
        throw new Error(`目标数据库脱敏后完整性自检失败：${postCheck.details.join('; ')}`)
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('目标数据库')) {
      throw err
    }
    throw new Error(
      `目标数据库无法打开或已损坏：${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    try {
      probe?.close()
    } catch {
      // ignore
    }
    removeSqliteSidecars(dbPath)
  }
}

function cleanupStagedRestoreSettingsFile(stagedDbPath: string): void {
  try {
    fs.rmSync(`${stagedDbPath}.settings.json`, { force: true })
  } catch {
    // ignore cleanup failure
  }
}

function applyStagedPendingRestore(paths: PatchbayPaths, diagnostics?: DiagnosticLogger): boolean {
  const stagedPath = path.join(paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
  if (!fs.existsSync(stagedPath)) return false

  const dbDir = path.dirname(paths.dbPath)
  fs.mkdirSync(dbDir, { recursive: true })
  const tempPath = path.join(dbDir, `.patchbay-restore-${crypto.randomUUID()}.db`)
  const backupOldPath = path.join(dbDir, `.patchbay-prev-${crypto.randomUUID()}.db`)

  // Step 1: Copy staged DB into same directory as live DB before touching live DB or its WAL/SHM.
  try {
    fs.copyFileSync(stagedPath, tempPath)
  } catch (err) {
    diagnostics?.debugThrottled(
      'db.staged-restore.error',
      { step: 'copy', ...formatDiagnosticError(err) },
      'db.staged-restore.error:copy'
    )
    try {
      fs.rmSync(tempPath, { force: true })
    } catch {
      // ignore
    }
    removeSqliteSidecars(tempPath)
    return false
  }

  // Step 2: Verify integrity, foreign keys, and strip any paired_devices/remote_devices rows on temp copy.
  try {
    sanitizeAndVerifyRestoreDatabaseFile(tempPath, REQUIRED_RESTORE_CORE_TABLES)
  } catch (err) {
    diagnostics?.debugThrottled(
      'db.staged-restore.error',
      { step: 'verify', ...formatDiagnosticError(err) },
      'db.staged-restore.error:verify'
    )
    try {
      fs.rmSync(tempPath, { force: true })
    } catch {
      // ignore
    }
    removeSqliteSidecars(tempPath)
    try {
      fs.rmSync(stagedPath, { force: true })
    } catch {
      // ignore
    }
    // Never leave orphaned staged settings behind after rejecting a corrupt/invalid pending DB
    cleanupStagedRestoreSettingsFile(stagedPath)
    return false
  }

  // Step 3: Relocate live WAL/SHM/journal sidecars alongside backupOldPath and perform atomic
  // same-volume swap. If any live sidecar cannot be moved away or remains present after swap,
  // roll back the live DB and sidecars immediately and keep stagedPath for retry on next startup
  // so SQLite can never replay old WAL frames onto the newly restored database.
  const hadLiveDb = fs.existsSync(paths.dbPath)
  let movedLiveToBackup = false
  let movedTempToLive = false
  const movedSidecars: string[] = []
  try {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const liveSidecar = `${paths.dbPath}${suffix}`
      const backupSidecar = `${backupOldPath}${suffix}`
      if (fs.existsSync(liveSidecar)) {
        fs.renameSync(liveSidecar, backupSidecar)
        movedSidecars.push(suffix)
        if (fs.existsSync(liveSidecar)) {
          throw new Error(`SQLite sidecar still present after relocation: ${suffix}`)
        }
      }
    }
    if (hadLiveDb) {
      fs.renameSync(paths.dbPath, backupOldPath)
      movedLiveToBackup = true
    }
    fs.renameSync(tempPath, paths.dbPath)
    movedTempToLive = true

    // Post-swap guard: verify no stale sidecar appeared or remained beside paths.dbPath.
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const liveSidecar = `${paths.dbPath}${suffix}`
      if (fs.existsSync(liveSidecar)) {
        fs.rmSync(liveSidecar, { force: true })
        if (fs.existsSync(liveSidecar)) {
          throw new Error(`SQLite sidecar could not be cleared after swap: ${suffix}`)
        }
      }
    }
  } catch (err) {
    diagnostics?.debugThrottled(
      'db.staged-restore.error',
      { step: 'swap', ...formatDiagnosticError(err) },
      'db.staged-restore.error:swap'
    )
    if (movedTempToLive && fs.existsSync(paths.dbPath)) {
      try {
        fs.renameSync(paths.dbPath, tempPath)
      } catch (revertErr) {
        diagnostics?.debugThrottled(
          'db.staged-restore.rollback-error',
          { step: 'revert-new-db', ...formatDiagnosticError(revertErr) },
          'db.staged-restore.rollback-error:revert-new-db'
        )
        try {
          fs.rmSync(paths.dbPath, { force: true })
        } catch (rmErr) {
          diagnostics?.debugThrottled(
            'db.staged-restore.rollback-error',
            { step: 'remove-new-db', ...formatDiagnosticError(rmErr) },
            'db.staged-restore.rollback-error:remove-new-db'
          )
        }
      }
    }
    if (movedLiveToBackup && !fs.existsSync(paths.dbPath) && fs.existsSync(backupOldPath)) {
      try {
        fs.renameSync(backupOldPath, paths.dbPath)
      } catch (restoreLiveErr) {
        diagnostics?.debugThrottled(
          'db.staged-restore.rollback-error',
          { step: 'restore-live-db', ...formatDiagnosticError(restoreLiveErr) },
          'db.staged-restore.rollback-error:restore-live-db'
        )
      }
    }
    for (let i = movedSidecars.length - 1; i >= 0; i -= 1) {
      const suffix = movedSidecars[i]!
      const liveSidecar = `${paths.dbPath}${suffix}`
      const backupSidecar = `${backupOldPath}${suffix}`
      if (!fs.existsSync(liveSidecar) && fs.existsSync(backupSidecar)) {
        try {
          fs.renameSync(backupSidecar, liveSidecar)
        } catch (sidecarErr) {
          diagnostics?.debugThrottled(
            'db.staged-restore.rollback-error',
            { step: 'restore-sidecar', suffix, ...formatDiagnosticError(sidecarErr) },
            `db.staged-restore.rollback-error:sidecar:${suffix}`
          )
        }
      }
    }
    try {
      fs.rmSync(tempPath, { force: true })
    } catch {
      // ignore
    }
    removeSqliteSidecars(tempPath)
    return false
  }

  // Step 4: Swap and sidecar clearance succeeded; clean up temporary live backup, its sidecars, and staged file.
  if (movedLiveToBackup) {
    try {
      fs.rmSync(backupOldPath, { force: true })
    } catch {
      // ignore
    }
  }
  removeSqliteSidecars(backupOldPath)
  try {
    fs.rmSync(stagedPath, { force: true })
  } catch (rmErr) {
    // Swap already succeeded: quarantine stagedPath so a locked file cannot re-apply over newer data on next launch.
    const quarantinedPath = `${stagedPath}.applied-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.renameSync(stagedPath, quarantinedPath)
      diagnostics?.warn('db.staged-restore.cleanup-quarantined', {
        stagedPath,
        quarantinedPath,
        ...formatDiagnosticError(rmErr)
      })
    } catch (renameErr) {
      diagnostics?.error('db.staged-restore.cleanup-failed', {
        stagedPath,
        ...formatDiagnosticError(rmErr),
        renameError: formatDiagnosticError(renameErr)
      })
    }
  }
  return true
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS project_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#64748b',
  sort_order INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  group_id TEXT NULL,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  vcs_type TEXT NOT NULL DEFAULT 'none',
  sort_order INTEGER NOT NULL DEFAULT 0,
  default_engine TEXT NOT NULL DEFAULT 'agy',
  default_model TEXT NULL,
  default_mode TEXT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (group_id) REFERENCES project_groups(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS session_groups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  group_id TEXT NULL,
  title TEXT NOT NULL,
  engine TEXT NOT NULL,
  external_session_id TEXT NULL,
  model TEXT NULL,
  mode TEXT NOT NULL DEFAULT 'approve-edits',
  status TEXT NOT NULL DEFAULT 'idle',
  unread INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  never_expire INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]',
  last_active_at INTEGER NOT NULL,
  archived_at INTEGER NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (group_id) REFERENCES session_groups(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT NULL,
  turn_id TEXT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_read_tokens INTEGER NOT NULL DEFAULT 0,
  cached_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  context_used INTEGER NULL,
  context_window INTEGER NULL,
  duration_ms INTEGER NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS diff_baselines (
  session_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  baseline_blob_path TEXT NULL,
  status TEXT NOT NULL DEFAULT 'modified',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, rel_path),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS global_plugins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'plug',
  entry_url_or_path TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  pinned INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS paired_devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  device_kind TEXT NOT NULL DEFAULT 'mobile-pwa',
  token_prefix TEXT NOT NULL,
  token_salt TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '["read","chat","approve"]',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NULL,
  last_remote_addr TEXT NULL,
  revoked_at INTEGER NULL
);

CREATE INDEX IF NOT EXISTS idx_paired_devices_active ON paired_devices(revoked_at, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_paired_devices_token_prefix ON paired_devices(token_prefix);
CREATE INDEX IF NOT EXISTS idx_projects_group_sort ON projects(group_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_session_groups_project_sort ON session_groups(project_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sessions_project_sort ON sessions(project_id, group_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sessions_project_sort_created ON sessions(project_id, sort_order ASC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_group_archived ON sessions(group_id, archived_at);
CREATE INDEX IF NOT EXISTS idx_diff_baselines_session_updated ON diff_baselines(session_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_records_session ON usage_records(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_records_project ON usage_records(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_records_created_at ON usage_records(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_records_engine ON usage_records(engine);
`

export class PatchbayDatabase {
  public readonly db: Database.Database
  public readonly inMemory: boolean
  public readonly appliedStagedRestore: boolean
  private readonly diagnostics?: DiagnosticLogger

  constructor(paths: PatchbayPaths, inMemory = false, diagnostics?: DiagnosticLogger) {
    this.inMemory = inMemory
    this.diagnostics = diagnostics
    let appliedStagedRestore = false
    if (!inMemory) {
      paths.ensureBaseDirs()
      appliedStagedRestore = applyStagedPendingRestore(paths, diagnostics)
    }
    this.appliedStagedRestore = appliedStagedRestore
    this.db = new Database(inMemory ? ':memory:' : paths.dbPath)
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('temp_store = MEMORY')
    if (!inMemory) {
      this.db.pragma('journal_mode = WAL')
      this.db.pragma('synchronous = NORMAL')
      this.db.pragma('busy_timeout = 5000')
    }
    this.migrate()
  }

  runQuickIntegrityCheck(): { ok: boolean; details: string[] } {
    return runQuickCheckOnDatabase(this.db)
  }

  async backupToFile(destPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    try {
      fs.rmSync(destPath, { force: true })
    } catch {
      // ignore
    }
    removeSqliteSidecars(destPath)
    await this.db.backup(destPath)
  }

  /**
   * Atomically replaces all user tables from a verified SQLite snapshot inside the live handle.
   * Never imports `paired_devices` so restored backups cannot inject remote device credentials.
   */
  restoreFromFile(srcDbPath: string): void {
    let attached = false
    let inTransaction = false
    this.db.pragma('foreign_keys = OFF')
    try {
      this.db.prepare('ATTACH DATABASE ? AS restore_src').run(srcDbPath)
      attached = true
      this.db.exec('BEGIN IMMEDIATE')
      inTransaction = true

      for (const table of RESTORE_TABLE_CLEAR_ORDER) {
        this.db.exec(`DELETE FROM main."${table}"`)
      }

      const srcTables = new Set(
        (
          this.db
            .prepare("SELECT name FROM restore_src.sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
      )

      for (const table of RESTORE_TABLE_INSERT_ORDER) {
        if (!srcTables.has(table)) continue
        const mainCols = (
          this.db.prepare(`PRAGMA main.table_info("${table}")`).all() as Array<{ name: string }>
        ).map((c) => c.name)
        const srcColSet = new Set(
          (
            this.db.prepare(`PRAGMA restore_src.table_info("${table}")`).all() as Array<{
              name: string
            }>
          ).map((c) => c.name)
        )
        const commonCols = mainCols.filter((col) => srcColSet.has(col))
        if (commonCols.length === 0) continue
        const colList = commonCols.map((c) => `"${c}"`).join(', ')
        this.db.exec(
          `INSERT INTO main."${table}" (${colList}) SELECT ${colList} FROM restore_src."${table}"`
        )
      }

      const fkViolations = this.db.pragma('foreign_key_check') as unknown[]
      if (Array.isArray(fkViolations) && fkViolations.length > 0) {
        throw new Error(`还原数据库外键一致性校验失败（${fkViolations.length} 条冲突）`)
      }

      this.db.exec('COMMIT')
      inTransaction = false
      this.migrateAgyUsageInputTokens()
    } catch (err) {
      if (inTransaction) {
        try {
          this.db.exec('ROLLBACK')
        } catch (rollbackErr) {
          this.diagnostics?.debugThrottled(
            'db.restore.rollback-error',
            formatDiagnosticError(rollbackErr),
            'db.restore.rollback-error'
          )
        }
      }
      throw err
    } finally {
      if (attached) {
        try {
          this.db.exec('DETACH DATABASE restore_src')
        } catch (detachErr) {
          this.diagnostics?.warn(
            'db.restore.detach-error',
            formatDiagnosticError(detachErr)
          )
        }
      }
      this.db.pragma('foreign_keys = ON')
    }

    if (!this.inMemory) {
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)')
      } catch (err) {
        this.diagnostics?.debugThrottled(
          'db.wal-checkpoint.error',
          formatDiagnosticError(err),
          'db.wal-checkpoint.error'
        )
      }
    }
  }

  private migrate(): void {
    this.db.exec(SCHEMA_SQL)
    this.migrateProjectsDefaultColumns()
    this.migrateSessionGroupsArchivedColumn()
    this.migrateSessionsLineageColumns()
    this.migrateSessionsWorktreeColumns()
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_paired_devices_token_prefix ON paired_devices(token_prefix);
      CREATE INDEX IF NOT EXISTS idx_session_groups_project_sort ON session_groups(project_id, sort_order);
      CREATE INDEX IF NOT EXISTS idx_sessions_project_sort_created ON sessions(project_id, sort_order ASC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_sort_created ON sessions(sort_order ASC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_group_archived ON sessions(group_id, archived_at);
      CREATE INDEX IF NOT EXISTS idx_diff_baselines_session_updated ON diff_baselines(session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_records_engine ON usage_records(engine);
      CREATE INDEX IF NOT EXISTS idx_usage_records_engine_created ON usage_records(engine, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_records_model_created ON usage_records(model, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_records_agy_legacy ON usage_records(id)
        WHERE engine = 'agy'
          AND (cached_read_tokens > 0 OR cached_write_tokens > 0)
          AND total_tokens > 0
          AND (input_tokens + cached_read_tokens + cached_write_tokens + output_tokens) = total_tokens;
    `)
    this.migrateAgyUsageInputTokens()
  }

  /**
   * Idempotently normalizes historical `agy` usage rows recorded before `normalizeAgyUsage`,
   * where `input_tokens` stored uncached input only (`input + cached_read + cached_write + output = total`).
   * Once updated, `input_tokens` includes cached tokens so the WHERE clause no longer matches.
   */
  private migrateAgyUsageInputTokens(): void {
    this.db
      .prepare(
        `UPDATE usage_records
         SET input_tokens = input_tokens + cached_read_tokens + cached_write_tokens
         WHERE engine = 'agy'
           AND (cached_read_tokens > 0 OR cached_write_tokens > 0)
           AND total_tokens > 0
           AND (input_tokens + cached_read_tokens + cached_write_tokens + output_tokens) = total_tokens`
      )
      .run()
  }

  private migrateProjectsDefaultColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
    const columnNames = new Set(columns.map((col) => col.name))

    if (!columnNames.has('default_model')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN default_model TEXT NULL')
    }
    if (!columnNames.has('default_mode')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN default_mode TEXT NULL')
    }
  }

  private migrateSessionGroupsArchivedColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(session_groups)').all() as Array<{
      name: string
    }>
    const columnNames = new Set(columns.map((col) => col.name))

    if (!columnNames.has('archived_at')) {
      this.db.exec('ALTER TABLE session_groups ADD COLUMN archived_at INTEGER NULL')
    }
  }

  private migrateSessionsLineageColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    const columnNames = new Set(columns.map((col) => col.name))

    if (!columnNames.has('parent_session_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT NULL')
    }
    if (!columnNames.has('handoff_path')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN handoff_path TEXT NULL')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)')
  }

  private migrateSessionsWorktreeColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    const columnNames = new Set(columns.map((col) => col.name))

    if (!columnNames.has('worktree_path')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT NULL')
    }
    if (!columnNames.has('worktree_branch')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_branch TEXT NULL')
    }
    if (!columnNames.has('worktree_base_ref')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_base_ref TEXT NULL')
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_sessions_worktree_path
         ON sessions(project_id, worktree_path)
         WHERE worktree_path IS NOT NULL`
    )
  }

  close(): void {
    this.db.close()
  }
}

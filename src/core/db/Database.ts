import Database from 'better-sqlite3'
import type { PatchbayPaths } from '../paths'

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
  created_at INTEGER NOT NULL,
  FOREIGN KEY (group_id) REFERENCES project_groups(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS session_groups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS idx_projects_group_sort ON projects(group_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sessions_project_sort ON sessions(project_id, group_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_usage_records_session ON usage_records(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_records_project ON usage_records(project_id, created_at);
`

export class PatchbayDatabase {
  public readonly db: Database.Database

  constructor(paths: PatchbayPaths, inMemory = false) {
    if (!inMemory) {
      paths.ensureBaseDirs()
    }
    this.db = new Database(inMemory ? ':memory:' : paths.dbPath)
    this.db.pragma('foreign_keys = ON')
    if (!inMemory) {
      this.db.pragma('journal_mode = WAL')
    }
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(SCHEMA_SQL)
    this.migrateSessionsLineageColumns()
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

  close(): void {
    this.db.close()
  }
}

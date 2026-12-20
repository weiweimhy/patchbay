import crypto from 'node:crypto'
import path from 'node:path'
import type Database from 'better-sqlite3'
import type { EngineId, UnifiedMode } from '@shared/events'
import { normalizeModelId, normalizeNullableUnifiedMode } from '@shared/sessionDefaults'
import { mapUsageRecord, type UsageRecordRow } from '@shared/runtimeGuards'
import { isPathInsideOrEqual, normalizeWorktreePathKey } from '../vcs/GitWorktreeService'
import type {
  DiffBaselineRecord,
  GlobalPlugin,
  Project,
  ProjectGroup,
  Session,
  SessionBatchAction,
  SessionGroup,
  SessionStatus,
  SessionUsageSummary,
  UsageRecord,
  VcsKind
} from '@shared/types'

function normalizeProjectPathKey(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const resolved = path.resolve(trimmed).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function normalizeNullableWorktreePath(rawPath: string | null | undefined): string | null {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  return trimmed ? path.resolve(trimmed) : null
}

function normalizeNullableWorktreeMeta(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

interface ProjectGroupRow {
  id: string
  name: string
  color: string
  sort_order: number
  collapsed: number
  created_at: number
}

interface ProjectRow {
  id: string
  group_id: string | null
  name: string
  root_path: string
  vcs_type: VcsKind
  sort_order: number
  default_engine: EngineId
  default_model: string | null
  default_mode: string | null
  created_at: number
}

interface SessionGroupRow {
  id: string
  project_id: string
  name: string
  sort_order: number
  collapsed: number
  archived_at: number | null
  created_at: number
}

interface SessionRow {
  id: string
  project_id: string
  group_id: string | null
  title: string
  engine: EngineId
  external_session_id: string | null
  model: string | null
  mode: UnifiedMode
  status: SessionStatus
  unread: number
  pinned: number
  never_expire: number
  sort_order: number
  tags_json: string
  last_active_at: number
  archived_at: number | null
  created_at: number
  parent_session_id: string | null
  handoff_path: string | null
  worktree_path?: string | null
  worktree_branch?: string | null
  worktree_base_ref?: string | null
}

interface DiffBaselineRow {
  session_id: string
  rel_path: string
  baseline_blob_path: string | null
  status: DiffBaselineRecord['status']
  updated_at: number
}

interface GlobalPluginRow {
  id: string
  name: string
  icon: string
  entry_url_or_path: string
  sort_order: number
  enabled: number
  pinned: number
}

function parseTags(raw: string): string[] {
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function mapProjectGroup(row: ProjectGroupRow): ProjectGroup {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    sortOrder: row.sort_order,
    collapsed: Boolean(row.collapsed),
    createdAt: row.created_at
  }
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    groupId: row.group_id,
    name: row.name,
    rootPath: row.root_path,
    vcsType: row.vcs_type,
    sortOrder: row.sort_order,
    defaultEngine: row.default_engine,
    defaultModel: normalizeModelId(row.default_model),
    defaultMode: normalizeNullableUnifiedMode(row.default_mode),
    createdAt: row.created_at
  }
}

function mapSessionGroup(row: SessionGroupRow): SessionGroup {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    sortOrder: row.sort_order,
    collapsed: Boolean(row.collapsed),
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at
  }
}

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    projectId: row.project_id,
    groupId: row.group_id,
    title: row.title,
    engine: row.engine,
    externalSessionId: row.external_session_id,
    model: row.model,
    mode: row.mode,
    status: row.status,
    unread: Boolean(row.unread),
    pinned: Boolean(row.pinned),
    neverExpire: Boolean(row.never_expire),
    sortOrder: row.sort_order,
    tags: parseTags(row.tags_json),
    lastActiveAt: row.last_active_at,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    parentSessionId: row.parent_session_id ?? null,
    handoffPath: row.handoff_path ?? null,
    worktreePath: row.worktree_path ?? null,
    worktreeBranch: row.worktree_branch ?? null,
    worktreeBaseRef: row.worktree_base_ref ?? null
  }
}

function mapDiffBaseline(row: DiffBaselineRow): DiffBaselineRecord {
  return {
    sessionId: row.session_id,
    relPath: row.rel_path,
    baselineBlobPath: row.baseline_blob_path,
    status: row.status,
    updatedAt: row.updated_at
  }
}

function mapGlobalPlugin(row: GlobalPluginRow): GlobalPlugin {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    entryUrlOrPath: row.entry_url_or_path,
    sortOrder: row.sort_order,
    enabled: Boolean(row.enabled),
    pinned: Boolean(row.pinned)
  }
}

export class PatchbayRepository {
  private readonly stmtCache = new Map<string, Database.Statement>()

  constructor(private readonly db: Database.Database) {}

  private stmt(sql: string): Database.Statement {
    let cached = this.stmtCache.get(sql)
    if (!cached) {
      cached = this.db.prepare(sql)
      this.stmtCache.set(sql, cached)
    }
    return cached
  }

  // ---------------- Project Groups (single-layer) ----------------

  listProjectGroups(): ProjectGroup[] {
    const rows = this.db
      .prepare('SELECT * FROM project_groups ORDER BY sort_order ASC, created_at ASC')
      .all() as ProjectGroupRow[]
    return rows.map(mapProjectGroup)
  }

  getProjectGroup(id: string): ProjectGroup | null {
    const row = this.stmt('SELECT * FROM project_groups WHERE id = ?').get(id) as
      | ProjectGroupRow
      | undefined
    return row ? mapProjectGroup(row) : null
  }

  createProjectGroup(input: { name: string; color?: string }): ProjectGroup {
    const id = crypto.randomUUID()
    const now = Date.now()
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT MIN(sort_order) as m FROM project_groups')
        .get() as { m: number | null }
      if (row.m !== null && row.m <= 0) {
        this.stmt('UPDATE project_groups SET sort_order = sort_order + ?').run(1 - row.m)
      }
      this.db
        .prepare(
          `INSERT INTO project_groups (id, name, color, sort_order, collapsed, created_at)
           VALUES (?, ?, ?, 0, 0, ?)`
        )
        .run(id, input.name.trim(), input.color ?? '#3b82f6', now)
    })
    tx()
    return this.getProjectGroup(id)!
  }

  updateProjectGroup(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): ProjectGroup {
    const existing = this.getProjectGroup(id)
    if (!existing) throw new Error(`ProjectGroup not found: ${id}`)
    this.db
      .prepare(
        `UPDATE project_groups
         SET name = ?, color = ?, sort_order = ?, collapsed = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.color ?? existing.color,
        patch.sortOrder ?? existing.sortOrder,
        patch.collapsed !== undefined ? (patch.collapsed ? 1 : 0) : existing.collapsed ? 1 : 0,
        id
      )
    return this.getProjectGroup(id)!
  }

  deleteProjectGroup(id: string): void {
    // ON DELETE SET NULL automatically moves member projects back to ungrouped
    this.stmt('DELETE FROM project_groups WHERE id = ?').run(id)
  }

  reorderProjectGroups(orderedIds: string[]): void {
    const stmt = this.stmt('UPDATE project_groups SET sort_order = ? WHERE id = ?')
    const tx = this.db.transaction((ids: string[]) => {
      ids.forEach((id, idx) => stmt.run(idx, id))
    })
    tx(orderedIds)
  }

  // ---------------- Projects ----------------

  listProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY sort_order ASC, created_at ASC')
      .all() as ProjectRow[]
    return rows.map(mapProject)
  }

  getProject(id: string): Project | null {
    const row = this.stmt('SELECT * FROM projects WHERE id = ?').get(id) as
      | ProjectRow
      | undefined
    return row ? mapProject(row) : null
  }

  getProjectByRootPath(rootPath: string): Project | null {
    const row = this.stmt('SELECT * FROM projects WHERE root_path = ?').get(rootPath) as
      | ProjectRow
      | undefined
    return row ? mapProject(row) : null
  }

  findProjectByNormalizedRootPath(rootPath: string, excludeProjectId?: string): Project | null {
    const normalizedTarget = normalizeProjectPathKey(rootPath)
    if (!normalizedTarget) return null
    for (const project of this.listProjects()) {
      if (excludeProjectId && project.id === excludeProjectId) continue
      if (normalizeProjectPathKey(project.rootPath) === normalizedTarget) {
        return project
      }
    }
    return null
  }

  createProject(input: {
    name: string
    rootPath: string
    vcsType: VcsKind
    groupId?: string | null
    defaultEngine?: EngineId
    defaultModel?: string | null
    defaultMode?: UnifiedMode | null
  }): Project {
    const id = crypto.randomUUID()
    const now = Date.now()
    const tx = this.db.transaction(() => {
      const maxOrder =
        (this.stmt('SELECT COALESCE(MAX(sort_order), -1) as m FROM projects').get() as {
          m: number
        }).m ?? -1
      this.db
        .prepare(
          `INSERT INTO projects (id, group_id, name, root_path, vcs_type, sort_order, default_engine, default_model, default_mode, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.groupId ?? null,
          input.name.trim(),
          input.rootPath,
          input.vcsType,
          maxOrder + 1,
          input.defaultEngine ?? 'agy',
          normalizeModelId(input.defaultModel),
          normalizeNullableUnifiedMode(input.defaultMode),
          now
        )
      return this.getProject(id)!
    })
    return tx()
  }

  updateProject(
    id: string,
    patch: Partial<
      Pick<
        Project,
        'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode' | 'vcsType'
      >
    >
  ): Project {
    const existing = this.getProject(id)
    if (!existing) throw new Error(`Project not found: ${id}`)
    const nextDefaultModel =
      patch.defaultModel !== undefined ? normalizeModelId(patch.defaultModel) : existing.defaultModel
    const nextDefaultMode =
      patch.defaultMode !== undefined
        ? normalizeNullableUnifiedMode(patch.defaultMode)
        : existing.defaultMode
    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, group_id = ?, sort_order = ?, default_engine = ?, default_model = ?, default_mode = ?, vcs_type = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.groupId !== undefined ? patch.groupId : existing.groupId,
        patch.sortOrder ?? existing.sortOrder,
        patch.defaultEngine ?? existing.defaultEngine,
        nextDefaultModel,
        nextDefaultMode,
        patch.vcsType ?? existing.vcsType,
        id
      )
    return this.getProject(id)!
  }

  updateProjectRootPath(
    id: string,
    input: { rootPath: string; vcsType: VcsKind; name?: string }
  ): Project {
    const existing = this.getProject(id)
    if (!existing) throw new Error(`Project not found: ${id}`)
    const nextName = input.name !== undefined && input.name.trim() ? input.name.trim() : existing.name
    this.db
      .prepare(
        `UPDATE projects
         SET root_path = ?, vcs_type = ?, name = ?
         WHERE id = ?`
      )
      .run(input.rootPath, input.vcsType, nextName, id)
    return this.getProject(id)!
  }

  deleteProject(id: string): void {
    this.stmt('DELETE FROM projects WHERE id = ?').run(id)
  }

  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void {
    const stmt = this.stmt('UPDATE projects SET group_id = ?, sort_order = ? WHERE id = ?')
    const tx = this.db.transaction(
      (list: Array<{ id: string; groupId: string | null; sortOrder: number }>) => {
        for (const item of list) {
          stmt.run(item.groupId, item.sortOrder, item.id)
        }
      }
    )
    tx(items)
  }

  // ---------------- Session Groups (single-layer per project) ----------------

  listSessionGroups(projectId?: string): SessionGroup[] {
    const rows = projectId
      ? (this.db
          .prepare(
            'SELECT * FROM session_groups WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC'
          )
          .all(projectId) as SessionGroupRow[])
      : (this.db
          .prepare('SELECT * FROM session_groups ORDER BY sort_order ASC, created_at ASC')
          .all() as SessionGroupRow[])
    return rows.map(mapSessionGroup)
  }

  getSessionGroup(id: string): SessionGroup | null {
    const row = this.stmt('SELECT * FROM session_groups WHERE id = ?').get(id) as
      | SessionGroupRow
      | undefined
    return row ? mapSessionGroup(row) : null
  }

  createSessionGroup(input: { projectId: string; name: string }): SessionGroup {
    const id = crypto.randomUUID()
    const now = Date.now()
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT MIN(sort_order) as m FROM session_groups WHERE project_id = ?')
        .get(input.projectId) as { m: number | null }
      if (row.m !== null && row.m <= 0) {
        this.db
          .prepare('UPDATE session_groups SET sort_order = sort_order + ? WHERE project_id = ?')
          .run(1 - row.m, input.projectId)
      }
      this.db
        .prepare(
          `INSERT INTO session_groups (id, project_id, name, sort_order, collapsed, archived_at, created_at)
           VALUES (?, ?, ?, 0, 0, NULL, ?)`
        )
        .run(id, input.projectId, input.name.trim(), now)
    })
    tx()
    return this.getSessionGroup(id)!
  }

  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): SessionGroup {
    const tx = this.db.transaction(() => {
      const existing = this.getSessionGroup(id)
      if (!existing) throw new Error(`SessionGroup not found: ${id}`)
      const nextArchivedAt =
        patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt
      if (nextArchivedAt !== null) {
        if (typeof nextArchivedAt !== 'number' || !Number.isFinite(nextArchivedAt)) {
          throw new Error('无效的分组归档时间戳')
        }
        const row = this.db
          .prepare('SELECT COUNT(*) as c FROM sessions WHERE group_id = ? AND archived_at IS NULL')
          .get(id) as { c: number }
        if (row.c > 0) {
          throw new Error(
            `无法归档分组：组内仍有 ${row.c} 个未归档会话，请先归档全部会话。`
          )
        }
      }
      this.db
        .prepare(
          `UPDATE session_groups
           SET name = ?, sort_order = ?, collapsed = ?, archived_at = ?
           WHERE id = ?`
        )
        .run(
          patch.name !== undefined ? patch.name.trim() : existing.name,
          patch.sortOrder ?? existing.sortOrder,
          patch.collapsed !== undefined ? (patch.collapsed ? 1 : 0) : existing.collapsed ? 1 : 0,
          nextArchivedAt,
          id
        )
    })
    tx()
    return this.getSessionGroup(id)!
  }

  deleteSessionGroup(id: string): void {
    // ON DELETE SET NULL returns member sessions to ungrouped
    this.stmt('DELETE FROM session_groups WHERE id = ?').run(id)
  }

  reorderSessionGroups(projectId: string, orderedIds: string[]): void {
    const stmt = this.stmt(
      'UPDATE session_groups SET sort_order = ? WHERE id = ? AND project_id = ?'
    )
    const tx = this.db.transaction((ids: string[]) => {
      ids.forEach((id, idx) => stmt.run(idx, id, projectId))
    })
    tx(orderedIds)
  }

  // ---------------- Sessions ----------------

  listSessions(projectId?: string): Session[] {
    const rows = projectId
      ? (this.db
          .prepare(
            'SELECT * FROM sessions WHERE project_id = ? ORDER BY sort_order ASC, created_at DESC'
          )
          .all(projectId) as SessionRow[])
      : (this.db
          .prepare('SELECT * FROM sessions ORDER BY sort_order ASC, created_at DESC')
          .all() as SessionRow[])
    return rows.map(mapSession)
  }

  getSession(id: string): Session | null {
    const row = this.stmt('SELECT * FROM sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined
    return row ? mapSession(row) : null
  }

  listChildSessions(parentSessionId: string): Session[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC')
      .all(parentSessionId) as SessionRow[]
    return rows.map(mapSession)
  }

  listSessionsByWorktreePath(projectId: string, worktreePath: string): Session[] {
    const targetKey = normalizeWorktreePathKey(worktreePath)
    if (!targetKey) return []
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE project_id = ? AND worktree_path IS NOT NULL
         ORDER BY sort_order ASC, created_at DESC`
      )
      .all(projectId) as SessionRow[]
    return rows
      .filter(
        (row) =>
          row.worktree_path !== null &&
          row.worktree_path !== undefined &&
          (normalizeWorktreePathKey(row.worktree_path) === targetKey ||
            isPathInsideOrEqual(worktreePath, row.worktree_path))
      )
      .map(mapSession)
  }

  listAllSessionsByWorktreePath(worktreePath: string): Session[] {
    const targetKey = normalizeWorktreePathKey(worktreePath)
    if (!targetKey) return []
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE worktree_path IS NOT NULL
         ORDER BY sort_order ASC, created_at DESC`
      )
      .all() as SessionRow[]
    return rows
      .filter(
        (row) =>
          row.worktree_path !== null &&
          row.worktree_path !== undefined &&
          (normalizeWorktreePathKey(row.worktree_path) === targetKey ||
            isPathInsideOrEqual(worktreePath, row.worktree_path))
      )
      .map(mapSession)
  }

  clearWorktreeBinding(projectId: string, worktreePath: string): number {
    const targetKey = normalizeWorktreePathKey(worktreePath)
    if (!targetKey) return 0
    const tx = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id, worktree_path FROM sessions
           WHERE project_id = ? AND worktree_path IS NOT NULL`
        )
        .all(projectId) as Array<{ id: string; worktree_path: string | null }>
      const matchingIds = rows
        .filter(
          (row) =>
            row.worktree_path !== null &&
            (normalizeWorktreePathKey(row.worktree_path) === targetKey ||
              isPathInsideOrEqual(worktreePath, row.worktree_path))
        )
        .map((row) => row.id)
      if (matchingIds.length === 0) return 0
      const updateStmt = this.stmt(
        `UPDATE sessions
         SET worktree_path = NULL, worktree_branch = NULL, worktree_base_ref = NULL
         WHERE id = ?`
      )
      for (const id of matchingIds) {
        updateStmt.run(id)
      }
      return matchingIds.length
    })
    return tx()
  }

  clearWorktreeBindingAcrossProjects(worktreePath: string): number {
    const targetKey = normalizeWorktreePathKey(worktreePath)
    if (!targetKey) return 0
    const tx = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id, worktree_path FROM sessions
           WHERE worktree_path IS NOT NULL`
        )
        .all() as Array<{ id: string; worktree_path: string | null }>
      const matchingIds = rows
        .filter(
          (row) =>
            row.worktree_path !== null &&
            (normalizeWorktreePathKey(row.worktree_path) === targetKey ||
              isPathInsideOrEqual(worktreePath, row.worktree_path))
        )
        .map((row) => row.id)
      if (matchingIds.length === 0) return 0
      const updateStmt = this.stmt(
        `UPDATE sessions
         SET worktree_path = NULL, worktree_branch = NULL, worktree_base_ref = NULL
         WHERE id = ?`
      )
      for (const id of matchingIds) {
        updateStmt.run(id)
      }
      return matchingIds.length
    })
    return tx()
  }

  createSession(input: {
    id?: string
    projectId: string
    groupId?: string | null
    title?: string
    engine: EngineId
    model?: string | null
    mode?: UnifiedMode
    parentSessionId?: string | null
    handoffPath?: string | null
    worktreePath?: string | null
    worktreeBranch?: string | null
    worktreeBaseRef?: string | null
  }): Session {
    const id = input.id?.trim() || crypto.randomUUID()
    const now = Date.now()
    const tx = this.db.transaction(() => {
      if (input.groupId) {
        const grp = this.getSessionGroup(input.groupId)
        if (!grp || grp.projectId !== input.projectId) {
          throw new Error('Session group does not belong to the target project')
        }
        if (grp.archivedAt !== null) {
          throw new Error('已归档分组不能直接新建会话，请先恢复该分组。')
        }
      }
      const row = this.db
        .prepare('SELECT MIN(sort_order) as m FROM sessions WHERE project_id = ?')
        .get(input.projectId) as { m: number | null }
      if (row.m !== null && row.m <= 0) {
        this.db
          .prepare('UPDATE sessions SET sort_order = sort_order + ? WHERE project_id = ?')
          .run(1 - row.m, input.projectId)
      }
      this.db
        .prepare(
          `INSERT INTO sessions (
            id, project_id, group_id, title, engine, external_session_id,
            model, mode, status, unread, pinned, never_expire, sort_order,
            tags_json, last_active_at, archived_at, created_at,
            parent_session_id, handoff_path,
            worktree_path, worktree_branch, worktree_base_ref
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'idle', 0, 0, 0, 0, '[]', ?, NULL, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.projectId,
          input.groupId ?? null,
          input.title?.trim() || '新会话',
          input.engine,
          input.model ?? null,
          input.mode ?? 'approve-edits',
          now,
          now,
          input.parentSessionId ?? null,
          input.handoffPath ?? null,
          normalizeNullableWorktreePath(input.worktreePath),
          normalizeNullableWorktreeMeta(input.worktreeBranch),
          normalizeNullableWorktreeMeta(input.worktreeBaseRef)
        )
    })
    tx()
    return this.getSession(id)!
  }

  updateSession(
    id: string,
    patch: Partial<
      Pick<
        Session,
        | 'title'
        | 'groupId'
        | 'externalSessionId'
        | 'model'
        | 'mode'
        | 'status'
        | 'unread'
        | 'pinned'
        | 'neverExpire'
        | 'sortOrder'
        | 'tags'
        | 'lastActiveAt'
        | 'archivedAt'
        | 'worktreePath'
        | 'worktreeBranch'
        | 'worktreeBaseRef'
      >
    > & { engine?: never; parentSessionId?: never; handoffPath?: never }
  ): Session {
    const tx = this.db.transaction(() => {
      const existing = this.getSession(id)
      if (!existing) throw new Error(`Session not found: ${id}`)
      const rawPatch = patch as Record<string, unknown>
      if ('engine' in rawPatch && rawPatch.engine !== undefined) {
        throw new Error(
          `会话引擎已锁定（${existing.engine}），禁止直接改写 engine 字段；请使用「切换引擎继续」创建关联续接会话。`
        )
      }
      const nextGroupId = patch.groupId !== undefined ? patch.groupId : existing.groupId
      if (nextGroupId) {
        const grp = this.getSessionGroup(nextGroupId)
        if (!grp || grp.projectId !== existing.projectId) {
          throw new Error('Session group does not belong to the session project')
        }
      }
      const nextTags =
        patch.tags !== undefined
          ? [...new Set(patch.tags.map((t) => t.trim()).filter(Boolean))]
          : existing.tags
      const nextArchivedAt =
        patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt
      const nextWorktreePath =
        patch.worktreePath !== undefined
          ? normalizeNullableWorktreePath(patch.worktreePath)
          : (existing.worktreePath ?? null)
      const nextWorktreeBranch =
        patch.worktreeBranch !== undefined
          ? normalizeNullableWorktreeMeta(patch.worktreeBranch)
          : (existing.worktreeBranch ?? null)
      const nextWorktreeBaseRef =
        patch.worktreeBaseRef !== undefined
          ? normalizeNullableWorktreeMeta(patch.worktreeBaseRef)
          : (existing.worktreeBaseRef ?? null)
      this.db
        .prepare(
          `UPDATE sessions
           SET title = ?, group_id = ?, external_session_id = ?, model = ?, mode = ?,
               status = ?, unread = ?, pinned = ?, never_expire = ?, sort_order = ?,
               tags_json = ?, last_active_at = ?, archived_at = ?,
               worktree_path = ?, worktree_branch = ?, worktree_base_ref = ?
           WHERE id = ?`
        )
        .run(
          patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
          nextGroupId,
          patch.externalSessionId !== undefined
            ? patch.externalSessionId
            : existing.externalSessionId,
          patch.model !== undefined ? patch.model : existing.model,
          patch.mode ?? existing.mode,
          patch.status ?? existing.status,
          patch.unread !== undefined ? (patch.unread ? 1 : 0) : existing.unread ? 1 : 0,
          patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
          patch.neverExpire !== undefined
            ? patch.neverExpire
              ? 1
              : 0
            : existing.neverExpire
              ? 1
              : 0,
          patch.sortOrder ?? existing.sortOrder,
          JSON.stringify(nextTags),
          patch.lastActiveAt ?? existing.lastActiveAt,
          nextArchivedAt,
          nextWorktreePath,
          nextWorktreeBranch,
          nextWorktreeBaseRef,
          id
        )
      if (nextArchivedAt === null && nextGroupId !== null) {
        this.db
          .prepare(
            'UPDATE session_groups SET archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL'
          )
          .run(nextGroupId)
      }
    })
    tx()
    return this.getSession(id)!
  }

  /**
   * Dedicated engine update for brand-new empty sessions (verified by PatchbayCore to have
   * no messages, no externalSessionId, no diff baselines, and no workflow runs).
   * Keeps `updateSession` strictly locked against arbitrary engine mutation.
   */
  updateEmptySessionEngine(id: string, engine: EngineId, model: string | null): Session {
    const existing = this.getSession(id)
    if (!existing) throw new Error(`Session not found: ${id}`)
    if (existing.externalSessionId !== null) {
      throw new Error(
        `会话引擎已锁定（${existing.engine}），禁止直接改写 engine 字段；请使用「切换引擎继续」创建关联续接会话。`
      )
    }
    this.db
      .prepare(
        `UPDATE sessions
         SET engine = ?, model = ?, last_active_at = ?
         WHERE id = ?`
      )
      .run(engine, normalizeModelId(model), Date.now(), id)
    return this.getSession(id)!
  }

  private loadRowsByIds<Row extends { id: string }, Mapped>(
    table: 'sessions' | 'session_groups',
    ids: Iterable<string>,
    mapper: (row: Row) => Mapped
  ): Map<string, Mapped> {
    const uniqueIds = [...new Set(ids)].filter(Boolean)
    const map = new Map<string, Mapped>()
    const CHUNK_SIZE = 400
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = this.stmt(`SELECT * FROM ${table} WHERE id IN (${placeholders})`)
        .all(...chunk) as Row[]
      for (const row of rows) {
        map.set(row.id, mapper(row))
      }
    }
    return map
  }

  reorderSessions(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void {
    if (items.length === 0) return
    const stmt = this.stmt('UPDATE sessions SET group_id = ?, sort_order = ? WHERE id = ?')
    const tx = this.db.transaction(
      (list: Array<{ id: string; groupId: string | null; sortOrder: number }>) => {
        const neededSessionIds: string[] = []
        const neededGroupIds: string[] = []
        for (const item of list) {
          if (item.groupId) {
            neededSessionIds.push(item.id)
            neededGroupIds.push(item.groupId)
          }
        }
        const sessionsById =
          neededSessionIds.length > 0
            ? this.loadRowsByIds<SessionRow, Session>('sessions', neededSessionIds, mapSession)
            : new Map<string, Session>()
        const groupsById =
          neededGroupIds.length > 0
            ? this.loadRowsByIds<SessionGroupRow, SessionGroup>(
                'session_groups',
                neededGroupIds,
                mapSessionGroup
              )
            : new Map<string, SessionGroup>()

        for (const item of list) {
          if (item.groupId) {
            const session = sessionsById.get(item.id)
            const grp = groupsById.get(item.groupId)
            if (
              !session ||
              !grp ||
              grp.projectId !== session.projectId ||
              (session.archivedAt === null && grp.archivedAt !== null)
            ) {
              continue
            }
          }
          stmt.run(item.groupId, item.sortOrder, item.id)
        }
      }
    )
    tx(items)
  }

  batchSessions(action: SessionBatchAction): void {
    if (action.sessionIds.length === 0) return
    const now = Date.now()
    const tx = this.db.transaction((batch: SessionBatchAction) => {
      const targetIds = [...new Set(batch.sessionIds)].filter(Boolean)
      if (targetIds.length === 0) return

      if (batch.action === 'delete') {
        const CHUNK_SIZE = 400
        for (let i = 0; i < targetIds.length; i += CHUNK_SIZE) {
          const chunk = targetIds.slice(i, i + CHUNK_SIZE)
          const placeholders = chunk.map(() => '?').join(', ')
          this.stmt(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...chunk)
        }
        return
      }

      const sessionsById = this.loadRowsByIds<SessionRow, Session>('sessions', targetIds, mapSession)
      const targetGroup =
        batch.action === 'move-group' && batch.groupId ? this.getSessionGroup(batch.groupId) : null
      if (batch.action === 'move-group' && batch.groupId && !targetGroup) {
        return
      }

      const archiveStmt = this.stmt(
        'UPDATE sessions SET archived_at = ?, pinned = 0 WHERE id = ?'
      )
      const unarchiveStmt = this.stmt('UPDATE sessions SET archived_at = NULL WHERE id = ?')
      const pinStmt = this.stmt('UPDATE sessions SET pinned = ? WHERE id = ?')
      const tagsStmt = this.stmt('UPDATE sessions SET tags_json = ? WHERE id = ?')
      const moveGroupStmt = this.stmt('UPDATE sessions SET group_id = ? WHERE id = ?')
      const trimmedTag = batch.tag?.trim() ?? ''
      const groupsToUnarchive = new Set<string>()

      for (const sessionId of targetIds) {
        const s = sessionsById.get(sessionId)
        if (!s) continue
        switch (batch.action) {
          case 'archive':
            archiveStmt.run(now, sessionId)
            break
          case 'unarchive':
            unarchiveStmt.run(sessionId)
            if (s.groupId !== null) groupsToUnarchive.add(s.groupId)
            break
          case 'pin':
            pinStmt.run(1, sessionId)
            break
          case 'unpin':
            pinStmt.run(0, sessionId)
            break
          case 'add-tag':
            if (trimmedTag) {
              const nextTags = [...new Set([...s.tags, trimmedTag])]
              tagsStmt.run(JSON.stringify(nextTags), sessionId)
            }
            break
          case 'remove-tag':
            if (trimmedTag) {
              const nextTags = s.tags.filter((t) => t !== trimmedTag)
              tagsStmt.run(JSON.stringify(nextTags), sessionId)
            }
            break
          case 'move-group':
            if (batch.groupId === null || batch.groupId === undefined) {
              moveGroupStmt.run(null, sessionId)
            } else if (targetGroup && targetGroup.projectId === s.projectId) {
              moveGroupStmt.run(batch.groupId, sessionId)
              if (s.archivedAt === null && targetGroup.archivedAt !== null) {
                groupsToUnarchive.add(batch.groupId)
              }
            }
            break
        }
      }

      if (groupsToUnarchive.size > 0) {
        const groupIds = [...groupsToUnarchive]
        const CHUNK_SIZE = 400
        for (let i = 0; i < groupIds.length; i += CHUNK_SIZE) {
          const chunk = groupIds.slice(i, i + CHUNK_SIZE)
          const placeholders = chunk.map(() => '?').join(', ')
          this.db
            .prepare(
              `UPDATE session_groups SET archived_at = NULL WHERE id IN (${placeholders}) AND archived_at IS NOT NULL`
            )
            .run(...chunk)
        }
      }
    })
    tx(action)
  }

  deleteSession(id: string): void {
    // Note: usage_records intentionally has NO FK cascade so Token ledger is preserved permanently
    this.stmt('DELETE FROM sessions WHERE id = ?').run(id)
  }

  // ---------------- Usage Records (Permanent Token Ledger) ----------------

  insertUsageRecord(
    input: Omit<UsageRecord, 'id' | 'createdAt'> & { id?: string; createdAt?: number }
  ): UsageRecord {
    const id = input.id && input.id.trim() ? input.id.trim() : crypto.randomUUID()
    const createdAt = input.createdAt ?? Date.now()
    this.db
      .prepare(
        `INSERT INTO usage_records (
          id, session_id, project_id, engine, model, turn_id,
          input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
          reasoning_tokens, total_tokens, context_used, context_window,
          duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING`
      )
      .run(
        id,
        input.sessionId,
        input.projectId,
        input.engine,
        input.model ?? null,
        input.turnId ?? null,
        input.inputTokens ?? 0,
        input.outputTokens ?? 0,
        input.cachedReadTokens ?? 0,
        input.cachedWriteTokens ?? 0,
        input.reasoningTokens ?? 0,
        input.totalTokens ?? 0,
        input.contextUsed ?? null,
        input.contextWindow ?? null,
        input.durationMs ?? null,
        createdAt
      )
    const row = this.stmt('SELECT * FROM usage_records WHERE id = ?').get(id) as UsageRecordRow
    return mapUsageRecord(row)
  }

  listUsageRecords(sessionId?: string): UsageRecord[] {
    const rows = sessionId
      ? (this.db
          .prepare('SELECT * FROM usage_records WHERE session_id = ? ORDER BY created_at ASC')
          .all(sessionId) as UsageRecordRow[])
      : (this.db
          .prepare('SELECT * FROM usage_records ORDER BY created_at DESC LIMIT 500')
          .all() as UsageRecordRow[])
    return rows.map(mapUsageRecord)
  }

  getSessionUsageSummary(sessionId: string): SessionUsageSummary {
    const agg = this.db
      .prepare(
        `SELECT
           COUNT(*) as turn_count,
           COALESCE(SUM(input_tokens), 0) as input_tokens,
           COALESCE(SUM(output_tokens), 0) as output_tokens,
           COALESCE(SUM(cached_read_tokens), 0) as cached_read_tokens,
           COALESCE(SUM(cached_write_tokens), 0) as cached_write_tokens,
           COALESCE(SUM(reasoning_tokens), 0) as reasoning_tokens,
           COALESCE(SUM(total_tokens), 0) as total_tokens
         FROM usage_records
         WHERE session_id = ?`
      )
      .get(sessionId) as {
      turn_count: number
      input_tokens: number
      output_tokens: number
      cached_read_tokens: number
      cached_write_tokens: number
      reasoning_tokens: number
      total_tokens: number
    }

    const latest = this.db
      .prepare(
        `SELECT context_used, context_window
         FROM usage_records
         WHERE session_id = ? AND (context_used IS NOT NULL OR context_window IS NOT NULL)
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(sessionId) as { context_used: number | null; context_window: number | null } | undefined

    const cacheHitRate =
      agg.input_tokens > 0 ? Math.min(1, agg.cached_read_tokens / agg.input_tokens) : 0

    return {
      sessionId,
      turnCount: agg.turn_count,
      inputTokens: agg.input_tokens,
      outputTokens: agg.output_tokens,
      cachedReadTokens: agg.cached_read_tokens,
      cachedWriteTokens: agg.cached_write_tokens,
      reasoningTokens: agg.reasoning_tokens,
      totalTokens: agg.total_tokens,
      latestContextUsed: latest?.context_used ?? null,
      latestContextWindow: latest?.context_window ?? null,
      cacheHitRate
    }
  }

  // ---------------- Diff Baselines ----------------

  listDiffBaselines(sessionId: string): DiffBaselineRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM diff_baselines WHERE session_id = ? ORDER BY updated_at DESC')
      .all(sessionId) as DiffBaselineRow[]
    return rows.map(mapDiffBaseline)
  }

  getDiffBaseline(sessionId: string, relPath: string): DiffBaselineRecord | null {
    const row = this.db
      .prepare('SELECT * FROM diff_baselines WHERE session_id = ? AND rel_path = ?')
      .get(sessionId, relPath) as DiffBaselineRow | undefined
    return row ? mapDiffBaseline(row) : null
  }

  upsertDiffBaseline(record: DiffBaselineRecord): DiffBaselineRecord {
    this.db
      .prepare(
        `INSERT INTO diff_baselines (session_id, rel_path, baseline_blob_path, status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id, rel_path) DO UPDATE SET
           baseline_blob_path = excluded.baseline_blob_path,
           status = excluded.status,
           updated_at = excluded.updated_at`
      )
      .run(
        record.sessionId,
        record.relPath,
        record.baselineBlobPath,
        record.status,
        record.updatedAt
      )
    return this.getDiffBaseline(record.sessionId, record.relPath)!
  }

  deleteDiffBaseline(sessionId: string, relPath: string): void {
    this.db
      .prepare('DELETE FROM diff_baselines WHERE session_id = ? AND rel_path = ?')
      .run(sessionId, relPath)
  }

  deleteDiffBaselines(sessionId: string, relPaths: readonly string[]): void {
    if (relPaths.length === 0) return
    const stmt = this.stmt('DELETE FROM diff_baselines WHERE session_id = ? AND rel_path = ?')
    const tx = this.db.transaction((paths: readonly string[]) => {
      for (const relPath of paths) {
        stmt.run(sessionId, relPath)
      }
    })
    tx(relPaths)
  }

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
  }

  // ---------------- Global Plugins ----------------

  listGlobalPlugins(): GlobalPlugin[] {
    const rows = this.db
      .prepare('SELECT * FROM global_plugins ORDER BY sort_order ASC, rowid ASC')
      .all() as GlobalPluginRow[]
    return rows.map(mapGlobalPlugin)
  }

  getGlobalPlugin(id: string): GlobalPlugin | null {
    const row = this.db
      .prepare('SELECT * FROM global_plugins WHERE id = ?')
      .get(id) as GlobalPluginRow | undefined
    return row ? mapGlobalPlugin(row) : null
  }

  getNextGlobalPluginSortOrder(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) as m FROM global_plugins')
      .get() as { m: number }
    return (row?.m ?? -1) + 1
  }

  upsertGlobalPlugin(plugin: GlobalPlugin): GlobalPlugin {
    this.db
      .prepare(
        `INSERT INTO global_plugins (id, name, icon, entry_url_or_path, sort_order, enabled, pinned)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           icon = excluded.icon,
           entry_url_or_path = excluded.entry_url_or_path,
           sort_order = excluded.sort_order,
           enabled = excluded.enabled,
           pinned = excluded.pinned`
      )
      .run(
        plugin.id,
        plugin.name,
        plugin.icon,
        plugin.entryUrlOrPath,
        plugin.sortOrder,
        plugin.enabled ? 1 : 0,
        plugin.pinned ? 1 : 0
      )
    const row = this.db
      .prepare('SELECT * FROM global_plugins WHERE id = ?')
      .get(plugin.id) as GlobalPluginRow
    return mapGlobalPlugin(row)
  }

  deleteGlobalPlugin(id: string): void {
    this.stmt('DELETE FROM global_plugins WHERE id = ?').run(id)
  }

  reorderGlobalPlugins(orderedIds: string[]): void {
    const existingIds = this.listGlobalPlugins().map((p) => p.id)
    const existingSet = new Set(existingIds)
    const finalOrder: string[] = []
    const seen = new Set<string>()

    for (const id of orderedIds) {
      if (existingSet.has(id) && !seen.has(id)) {
        seen.add(id)
        finalOrder.push(id)
      }
    }
    for (const id of existingIds) {
      if (!seen.has(id)) {
        seen.add(id)
        finalOrder.push(id)
      }
    }

    const stmt = this.stmt('UPDATE global_plugins SET sort_order = ? WHERE id = ?')
    const tx = this.db.transaction((ids: string[]) => {
      ids.forEach((id, idx) => stmt.run(idx, id))
    })
    tx(finalOrder)
  }
}

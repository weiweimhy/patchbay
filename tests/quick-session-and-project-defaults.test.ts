import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { DEFAULT_REMOTE_GATEWAY, DEFAULT_SETTINGS, SettingsStore } from '@core/config/SettingsStore'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import {
  buildSettingsDraftFromSettings,
  isSettingsDraftDirty
} from '@renderer/utils/settingsHelpers'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    const core = coresToDispose.pop()
    if (core) await core.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup errors on Windows
      }
    }
  }
})

describe('Quick session creation, project defaults, and empty-session engine switch', () => {
  it('migrates legacy projects table without default_model / default_mode columns losslessly', () => {
    const dataRoot = makeTempDir('patchbay-legacy-db-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // Simulate legacy schema before default_model & default_mode existed
    const legacy = new Database(paths.dbPath)
    legacy.exec(`
      CREATE TABLE project_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#64748b',
        sort_order INTEGER NOT NULL DEFAULT 0,
        collapsed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        group_id TEXT NULL,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        vcs_type TEXT NOT NULL DEFAULT 'none',
        sort_order INTEGER NOT NULL DEFAULT 0,
        default_engine TEXT NOT NULL DEFAULT 'agy',
        created_at INTEGER NOT NULL
      );
      INSERT INTO projects (id, group_id, name, root_path, vcs_type, sort_order, default_engine, created_at)
      VALUES ('p-legacy', NULL, 'LegacyRepo', 'D:\\LegacyRepo', 'git', 0, 'codex', 1000);
    `)
    legacy.close()

    const migrated = new PatchbayDatabase(paths)
    try {
      const repo = new PatchbayRepository(migrated.db)
      const project = repo.getProject('p-legacy')
      expect(project).not.toBeNull()
      expect(project?.defaultEngine).toBe('codex')
      expect(project?.defaultModel).toBeNull()
      expect(project?.defaultMode).toBeNull()

      const updated = repo.updateProject('p-legacy', {
        defaultModel: '  gpt-5.4  ',
        defaultMode: 'read-only'
      })
      expect(updated.defaultModel).toBe('gpt-5.4')
      expect(updated.defaultMode).toBe('read-only')

      const reset = repo.updateProject('p-legacy', {
        defaultModel: '   ',
        defaultMode: null
      })
      expect(reset.defaultModel).toBeNull()
      expect(reset.defaultMode).toBeNull()
    } finally {
      migrated.close()
    }
  })

  it('resolves project defaults with proper fallback chain and cross-engine model isolation', () => {
    const globalSettings = {
      defaultEngine: 'agy' as const,
      defaultModel: 'gemini-3-pro',
      defaultMode: 'approve-edits' as const
    }

    // 1. Project overrides engine, model, and mode
    expect(
      resolveProjectSessionDefaults(
        { defaultEngine: 'codex', defaultModel: 'gpt-5.4', defaultMode: 'auto' },
        globalSettings
      )
    ).toEqual({
      engine: 'codex',
      model: 'gpt-5.4',
      mode: 'auto',
      modelSource: 'project',
      modeSource: 'project'
    })

    // 2. Remote auto-mode restriction degrades auto -> approve-edits
    expect(
      resolveProjectSessionDefaults(
        { defaultEngine: 'codex', defaultModel: 'gpt-5.4', defaultMode: 'auto' },
        globalSettings,
        { canUseAutoMode: false }
      )
    ).toMatchObject({ engine: 'codex', model: 'gpt-5.4', mode: 'approve-edits' })

    // 3. Project with null model/mode inherits global defaults when engine matches
    expect(
      resolveProjectSessionDefaults(
        { defaultEngine: 'agy', defaultModel: null, defaultMode: null },
        globalSettings
      )
    ).toEqual({
      engine: 'agy',
      model: 'gemini-3-pro',
      mode: 'approve-edits',
      modelSource: 'global',
      modeSource: 'global'
    })

    // 4. Cross-engine target does NOT leak incompatible project/global model IDs
    expect(
      resolveProjectSessionDefaults(
        { defaultEngine: 'agy', defaultModel: 'gemini-3-pro', defaultMode: 'read-only' },
        globalSettings,
        { targetEngine: 'codex' }
      )
    ).toEqual({
      engine: 'codex',
      model: null,
      mode: 'read-only',
      modelSource: 'cli',
      modeSource: 'project'
    })
  })

  it('creates sessions using project defaults with group / ungrouped placement and allows empty-session engine switching', async () => {
    const dataRoot = makeTempDir('patchbay-quick-core-')
    const repoDir = makeTempDir('patchbay-quick-repo-')

    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    coresToDispose.push(core)

    core.updateSettings({
      defaultEngine: 'agy',
      defaultModel: 'gemini-global',
      defaultMode: 'read-only'
    })

    const project = core.createProject({
      name: 'Demo',
      rootPath: repoDir,
      defaultEngine: 'codex',
      defaultModel: 'gpt-5.4',
      defaultMode: 'approve-edits'
    })
    const group = core.createSessionGroup({ projectId: project.id, name: 'SLG反馈修改' })

    // Created from project -> ungrouped, inherits project engine/model/mode
    const projectSession = core.createSession({ projectId: project.id, groupId: null })
    expect(projectSession.groupId).toBeNull()
    expect(projectSession.engine).toBe('codex')
    expect(projectSession.model).toBe('gpt-5.4')
    expect(projectSession.mode).toBe('approve-edits')

    // Created from session group -> placed inside that group with project defaults
    const groupSession = core.createSession({ projectId: project.id, groupId: group.id })
    expect(groupSession.groupId).toBe(group.id)
    expect(groupSession.engine).toBe('codex')
    expect(groupSession.model).toBe('gpt-5.4')
    expect(groupSession.mode).toBe('approve-edits')

    // Empty session can switch engine directly in-place while preserving group & mode
    const switchedToAgy = await core.switchEmptySessionEngine(groupSession.id, 'agy')
    expect(switchedToAgy.id).toBe(groupSession.id)
    expect(switchedToAgy.groupId).toBe(group.id)
    expect(switchedToAgy.engine).toBe('agy')
    expect(switchedToAgy.model).toBe('gemini-global')
    expect(switchedToAgy.mode).toBe('approve-edits')

    // Switching back to project's default engine restores project's default model
    const switchedBack = await core.switchEmptySessionEngine(groupSession.id, 'codex')
    expect(switchedBack.engine).toBe('codex')
    expect(switchedBack.model).toBe('gpt-5.4')

    // updateSession still strictly forbids mutating engine directly
    expect(() =>
      core.updateSession(groupSession.id, { engine: 'agy' } as unknown as Record<string, never>)
    ).toThrow(/引擎已锁定/)

    // Once the session has a persisted message, empty-session engine switch is blocked
    core.messageStore.appendMessage(groupSession.id, {
      id: 'msg-1',
      sessionId: groupSession.id,
      role: 'user',
      content: 'hello',
      createdAt: Date.now()
    })
    await expect(core.switchEmptySessionEngine(groupSession.id, 'agy')).rejects.toThrow(
      /引擎已锁定/
    )
  })

  it('persists global defaultModel in SettingsStore and detects dirty draft changes', () => {
    const dataRoot = makeTempDir('patchbay-settings-model-')
    const store = new SettingsStore(createPatchbayPaths(dataRoot))
    expect(store.get().defaultModel).toBeNull()

    const updated = store.update({ defaultModel: '  gemini-4-neon  ' })
    expect(updated.defaultModel).toBe('gemini-4-neon')

    const reloaded = new SettingsStore(createPatchbayPaths(dataRoot)).get()
    expect(reloaded.defaultModel).toBe('gemini-4-neon')

    const baseline = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    const edited = { ...baseline, defaultModel: 'gpt-5.4' }
    expect(isSettingsDraftDirty(baseline, edited)).toBe(true)
    expect(isSettingsDraftDirty(baseline, { ...baseline, defaultModel: '   ' })).toBe(false)
  })

  it('allows remote empty-session engine switch with valid engine and guards project default auto mode', () => {
    const dataRoot = makeTempDir('patchbay-remote-guard-')
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    coresToDispose.push(core)

    const gw = { ...DEFAULT_REMOTE_GATEWAY, forceApprovalForRemote: true }
    expect(
      core.remotePolicy.evaluateRpc('switchEmptySessionEngine', ['s1', 'codex'], gw, 'mobile-pwa')
        .allowed
    ).toBe(true)
    expect(
      core.remotePolicy.evaluateRpc('switchEmptySessionEngine', ['s1', 'invalid'], gw, 'mobile-pwa')
        .allowed
    ).toBe(false)

    // Omitting engine/mode when creating remotely with project default 'auto' degrades to approve-edits
    const verdict = core.remotePolicy.evaluateRpc(
      'createSession',
      [{ projectId: 'p1', groupId: null }],
      gw,
      'mobile-pwa',
      'auto'
    )
    expect(verdict.allowed).toBe(true)
    expect(verdict.args[0]).toMatchObject({ projectId: 'p1', mode: 'approve-edits' })
  })
})

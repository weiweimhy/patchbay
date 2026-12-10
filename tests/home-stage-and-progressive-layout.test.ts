import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_PLUGIN_DOCK,
  DEFAULT_SETTINGS,
  MAX_RECENT_PROJECTS,
  sanitizeRecentProjects,
  SettingsStore,
  upsertRecentProjectEntry
} from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EnvironmentProbeResult, Project, RecentProjectEntry } from '@shared/types'
import {
  collectKnownModelsForEngine,
  detectQuickAtToken,
  extractDroppedLocalPath,
  formatShortPath,
  resolveInitialQuickLaunchPrefs,
  selectDisplayRecentProjects
} from '@renderer/utils/homeStageHelpers'
import {
  computeEffectivePaneWidths,
  resolveEffectiveRightCollapsed
} from '@renderer/utils/layoutClamp'
import { shouldShowOnboarding } from '@renderer/utils/onboardingHelpers'
import {
  DEFAULT_PLUGIN_DOCK_SETTINGS,
  shouldShowPluginDockRail
} from '@renderer/utils/pluginDockHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeProbe(flags: { agy: boolean; codex: boolean; git?: boolean; svn?: boolean }): EnvironmentProbeResult {
  return {
    checkedAt: Date.now(),
    agy: {
      name: 'agy',
      available: flags.agy,
      version: flags.agy ? '1.5.21' : null,
      executablePath: flags.agy ? 'agy' : null,
      message: flags.agy ? 'AGY 就绪' : '未检测到 agy'
    },
    codex: {
      name: 'codex',
      available: flags.codex,
      version: flags.codex ? '0.172.0' : null,
      executablePath: flags.codex ? 'codex' : null,
      message: flags.codex ? 'Codex 就绪' : '未检测到 codex'
    },
    git: {
      name: 'git',
      available: flags.git ?? true,
      version: '2.47.0',
      executablePath: 'git',
      message: 'Git 就绪'
    },
    svn: {
      name: 'svn',
      available: flags.svn ?? false,
      version: null,
      executablePath: null,
      message: '未配置 svn'
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Homepage P0+P1+P2: Progressive Disclosure, Recent Projects & Quick Launcher', () => {
  it('defaults GlobalPluginDock to collapsed and hides the 46px icon rail when 0 plugins are configured', () => {
    expect(DEFAULT_PLUGIN_DOCK.collapsed).toBe(true)
    expect(DEFAULT_PLUGIN_DOCK_SETTINGS.collapsed).toBe(true)

    expect(shouldShowPluginDockRail(0, false)).toBe(false)
    expect(shouldShowPluginDockRail(0, true)).toBe(true)
    expect(shouldShowPluginDockRail(1, false)).toBe(true)
    expect(shouldShowPluginDockRail(2, true)).toBe(true)

    const withoutRail = computeEffectivePaneWidths({
      viewportWidth: 1280,
      leftWidth: 268,
      rightWidth: 460,
      leftCollapsed: false,
      rightCollapsed: true,
      pluginDockExpanded: false,
      pluginDockWidth: 360,
      pluginRailVisible: false
    })
    expect(withoutRail.railWidth).toBe(0)
    expect(withoutRail.rightWidth).toBe(0)
    expect(withoutRail.pluginDockWidth).toBe(0)
    // Only the 1px left resizer remains in chromeWidth
    expect(withoutRail.chromeWidth).toBe(1)
    expect(withoutRail.centerWidth).toBe(1280 - 268 - 1)
  })

  it('collapses RightWorkbench on 0 projects by default and opens it automatically once a project is added', () => {
    expect(resolveEffectiveRightCollapsed(false, false, false)).toBe(true)
    expect(resolveEffectiveRightCollapsed(false, false, true)).toBe(false)
    expect(resolveEffectiveRightCollapsed(true, false, false)).toBe(false)
    expect(resolveEffectiveRightCollapsed(true, true, true)).toBe(true)
  })

  it('skips the blocking onboarding wizard modal on first launch when at least one Agent CLI is already ready', () => {
    expect(shouldShowOnboarding({ onboardingCompleted: false }, 0, makeProbe({ agy: true, codex: false }))).toBe(false)
    expect(shouldShowOnboarding({ onboardingCompleted: false }, 0, makeProbe({ agy: false, codex: true }))).toBe(false)
    expect(shouldShowOnboarding({ onboardingCompleted: false }, 0, makeProbe({ agy: false, codex: false }))).toBe(true)
    expect(shouldShowOnboarding({ onboardingCompleted: true }, 0, makeProbe({ agy: false, codex: false }))).toBe(false)
  })

  it('sanitizes, deduplicates, caps, and persists recentProjects in SettingsStore and PatchbayCore', async () => {
    expect(DEFAULT_SETTINGS.recentProjects).toEqual([])

    const many: RecentProjectEntry[] = Array.from({ length: MAX_RECENT_PROJECTS + 4 }, (_, i) => ({
      name: `proj-${i}`,
      rootPath: `E:\\apps\\proj-${i}`,
      vcsType: 'git',
      lastOpenedAt: 1000 + i
    }))
    const sanitized = sanitizeRecentProjects([
      ...many,
      { name: 'dup-newer', rootPath: 'e:\\apps\\proj-1\\', vcsType: 'git', lastOpenedAt: 99999 }
    ])
    expect(sanitized).toHaveLength(MAX_RECENT_PROJECTS)
    expect(sanitized[0].name).toBe('dup-newer')

    const upserted = upsertRecentProjectEntry(sanitized, {
      name: 'fresh',
      rootPath: 'E:\\apps\\fresh',
      vcsType: 'none',
      lastOpenedAt: 100000
    })
    expect(upserted[0].name).toBe('fresh')
    expect(upserted).toHaveLength(MAX_RECENT_PROJECTS)

    const dataRoot = makeTempDir('patchbay-recent-data-')
    const repoDir = makeTempDir('patchbay-recent-repo-')
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    try {
      const created = core.createProject({ rootPath: repoDir })
      expect(core.getSettings().recentProjects?.[0]?.rootPath).toBe(created.rootPath)

      core.updateProject(created.id, { name: 'RenamedRepo' })
      expect(core.getSettings().recentProjects?.[0]?.name).toBe('RenamedRepo')

      await core.deleteProject(created.id)
      // Deleting from workspace preserves the entry in Recent Projects for 1-click reopen
      const afterDelete = core.getSettings().recentProjects ?? []
      expect(afterDelete.some((item) => item.rootPath === created.rootPath && item.name === 'RenamedRepo')).toBe(true)

      const reloaded = new SettingsStore(createPatchbayPaths(dataRoot)).get()
      expect(reloaded.recentProjects?.[0]?.name).toBe('RenamedRepo')
    } finally {
      await core.dispose()
    }
  })

  it('filters active projects from recent list, formats short paths, and extracts dropped paths', () => {
    const active: Project[] = [
      {
        id: 'p1',
        groupId: null,
        name: 'patchbay',
        rootPath: 'D:\\repos\\patchbay',
        vcsType: 'git',
        sortOrder: 0,
        defaultEngine: 'agy',
        defaultModel: null,
        defaultMode: null,
        createdAt: 1
      }
    ]
    const recent: RecentProjectEntry[] = [
      { name: 'patchbay', rootPath: 'd:\\repos\\patchbay\\', vcsType: 'git', lastOpenedAt: 500 },
      { name: 'alpha', rootPath: 'D:\\work\\alpha', vcsType: 'git', lastOpenedAt: 400 },
      { name: 'beta', rootPath: 'D:\\work\\beta', vcsType: 'svn', lastOpenedAt: 300 }
    ]
    const display = selectDisplayRecentProjects(recent, active, 5)
    expect(display.map((d) => d.name)).toEqual(['alpha', 'beta'])

    expect(formatShortPath('D:\\repos\\patchbay', 44)).toBe('D:\\repos\\patchbay')
    const shortened = formatShortPath('C:\\Users\\developer\\Documents\\workspaces\\super-long-project-name', 36)
    expect(shortened.length).toBeLessThanOrEqual(36)
    expect(shortened).toContain('…')

    const fakeFile = { name: 'repo' } as File
    expect(extractDroppedLocalPath([fakeFile], () => 'E:\\apps\\repo')).toBe('E:\\apps\\repo')
    expect(extractDroppedLocalPath([], () => '')).toBeNull()
  })

  it('resolves Quick Launcher defaults from async settings/project/probe, aggregates models, and detects @file tokens', () => {
    const codexOnly = makeProbe({ agy: false, codex: true })
    expect(
      resolveInitialQuickLaunchPrefs({
        settings: { defaultEngine: 'agy', defaultMode: 'auto' },
        activeProject: { defaultEngine: 'agy' },
        probe: codexOnly,
        canUseAutoMode: false
      })
    ).toEqual({ engine: 'codex', model: null, mode: 'approve-edits' })

    expect(
      resolveInitialQuickLaunchPrefs({
        settings: { defaultEngine: 'agy', defaultMode: 'read-only' },
        activeProject: { defaultEngine: 'codex' },
        probe: makeProbe({ agy: true, codex: true }),
        canUseAutoMode: true
      })
    ).toEqual({ engine: 'codex', model: null, mode: 'read-only' })

    const models = collectKnownModelsForEngine(
      'codex',
      [
        { id: 's1', engine: 'agy' },
        { id: 's2', engine: 'codex' },
        { id: 's3', engine: 'codex' }
      ],
      {
        s1: [{ id: 'gemini-pro', label: 'Gemini Pro' }],
        s2: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
        s3: [
          { id: 'gpt-5.4', label: 'GPT-5.4' },
          { id: 'o4-mini', label: 'o4-mini' }
        ]
      }
    )
    expect(models.map((m) => m.id)).toEqual(['gpt-5.4', 'o4-mini'])

    expect(detectQuickAtToken('检查 @src/app', 11)).toEqual({ start: 3, end: 11, query: 'src/app' })
    expect(detectQuickAtToken('hello world', 11)).toBeNull()
  })

  it('verifies visual hierarchy & progressive wiring across TitleBar, LeftSidebar, RightWorkbench, GlobalPluginDock & HomeStage', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8')
    const titleBar = read('src/renderer/components/TitleBar.tsx')
    const sidebar = read('src/renderer/components/LeftSidebar.tsx')
    const workbench = read('src/renderer/components/RightWorkbench.tsx')
    const dock = read('src/renderer/components/GlobalPluginDock.tsx')
    const homeStage = read('src/renderer/components/HomeStage.tsx')

    expect(titleBar).toContain('<BrandMark')
    expect(titleBar).toContain('resolveEffectiveRightCollapsed')
    expect(sidebar).not.toContain("projects.length > 0 ? 'primary '")
    expect(sidebar).toContain('sidebar-split-add')
    expect(sidebar).toContain('projects.length >= 2')
    expect(workbench).toContain('workbench-empty-watermark')
    expect(dock).toContain('shouldShowPluginDockRail')
    expect(dock).toContain('is-rail-hidden')
    expect(homeStage).toContain('<BrandMark')
    expect(homeStage).toContain('home-split-cta')
    expect(homeStage).toContain('home-recent-section')
    expect(homeStage).toContain('starter-chips-row')
    expect(homeStage).toContain('className="composer-dock"')
    expect(homeStage).toContain('className="composer-shell"')
    expect(homeStage).toContain('composer-card quick-launcher-card')
    expect(homeStage).not.toContain('active auto')
  })
})

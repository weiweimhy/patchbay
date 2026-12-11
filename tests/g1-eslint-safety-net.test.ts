import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readChatPaneSource } from './helpers/readComponentBundle'
import type { PatchbaySettings } from '@shared/types'
import { DEFAULT_DESKTOP_GUARD, DEFAULT_SETTINGS } from '../src/core/config/SettingsStore'
import {
  TrayAndCloseGuard,
  type PreventableCloseEvent,
  type TrayLike
} from '../src/main/lifecycle/TrayAndCloseGuard'

const REPO_ROOT = path.resolve(__dirname, '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

function createFakeTray(): TrayLike {
  let destroyed = false
  return {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    on: vi.fn(),
    destroy: () => {
      destroyed = true
    },
    isDestroyed: () => destroyed
  }
}

describe('G1.4 lightweight ESLint safety net & regression guards', () => {
  it('registers npm run lint with only the G0-approved minimal ESLint devDependencies', () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as {
      scripts: Record<string, string>
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }

    expect(pkg.scripts.lint).toBe('eslint src tests')
    expect(pkg.devDependencies.eslint).toMatch(/^\^9\./)
    expect(pkg.devDependencies['@eslint/js']).toMatch(/^\^9\./)
    expect(pkg.devDependencies['typescript-eslint']).toMatch(/^\^8\./)
    expect(pkg.devDependencies['eslint-plugin-react-hooks']).toMatch(/^\^5\./)

    // Must not introduce Prettier / stylistic formatter plugins or leak into runtime dependencies
    for (const depName of Object.keys(pkg.devDependencies)) {
      expect(depName).not.toMatch(/prettier|stylistic/)
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      '@lydell/node-pty',
      'better-sqlite3',
      'ws'
    ])
  })

  it('enforces core hooks, floating-promise, no-explicit-any, and generated-dir ignore rules in eslint.config.mjs', () => {
    const configSource = readRepoFile('eslint.config.mjs')

    expect(configSource).toContain("'src/core/adapters/codex/generated/**'")
    expect(configSource).toContain("'out/**'")
    expect(configSource).toContain("'release/**'")
    expect(configSource).toContain("'react-hooks/rules-of-hooks': 'error'")
    expect(configSource).toContain("'react-hooks/exhaustive-deps': 'error'")
    expect(configSource).toContain("'@typescript-eslint/no-floating-promises': 'error'")
    expect(configSource).toContain("'@typescript-eslint/no-explicit-any': 'error'")
    expect(configSource).toContain("'no-console': ['error', { allow: ['warn', 'error'] }]")
  })

  it('handles asynchronous rejections from TrayAndCloseGuard.handleWindowClose cleanly and resets promptInFlight', async () => {
    const mainSource = readRepoFile('src/main/index.ts')
    expect(mainSource).toMatch(
      /mainWindow\.on\('close'[\s\S]{0,200}Promise\.resolve\(trayAndCloseGuard\?\.handleWindowClose\(event\)\)\.catch\(/
    )

    const currentSettings: PatchbaySettings = {
      ...DEFAULT_SETTINGS,
      desktop: {
        ...DEFAULT_DESKTOP_GUARD,
        closeBehavior: 'ask',
        trayEnabled: false
      }
    }

    let rejectUpdate = true
    const showClosePrompt = vi.fn(async () => ({ action: 'tray' as const, remember: true }))
    const updateSettings = vi.fn(async () => {
      if (rejectUpdate) {
        throw new Error('disk full')
      }
      return currentSettings
    })
    const hideMainWindow = vi.fn()

    const guard = new TrayAndCloseGuard({
      getSettings: () => currentSettings,
      updateSettings,
      getActiveTaskSummary: () => ({
        runningCount: 1,
        waitingApprovalCount: 0,
        totalActiveCount: 1
      }),
      hasActiveTasks: () => true,
      showClosePrompt,
      showMainWindow: vi.fn(),
      hideMainWindow,
      quitApp: vi.fn(),
      createTray: createFakeTray,
      buildContextMenu: (template) => template
    })

    const evt1: PreventableCloseEvent = {
      preventDefault: vi.fn()
    }
    const caughtErrors: unknown[] = []
    await Promise.resolve(guard.handleWindowClose(evt1)).catch((err) => {
      caughtErrors.push(err)
    })

    expect(evt1.preventDefault).toHaveBeenCalledTimes(1)
    expect(caughtErrors).toHaveLength(1)
    expect(caughtErrors[0]).toBeInstanceOf(Error)
    expect((caughtErrors[0] as Error).message).toBe('disk full')

    // After rejection settles, promptInFlight must be released so a subsequent close attempt works
    rejectUpdate = false
    const evt2: PreventableCloseEvent = {
      preventDefault: vi.fn()
    }
    await guard.handleWindowClose(evt2)
    expect(showClosePrompt).toHaveBeenCalledTimes(2)
    expect(hideMainWindow).toHaveBeenCalledTimes(1)
  })

  it('guards fixed hook dependency sites against stale closures and unstable fallback references', () => {
    const activitySource = readRepoFile('src/renderer/hooks/useSessionActivity.ts')
    expect(activitySource).toContain('const hasSnapshotRef = useRef(Boolean(snapshot))')
    expect(activitySource).toContain('showLoading: isDetailSurfaceVisible && !hasSnapshotRef.current')
    expect(activitySource).toContain(
      'const snapshotSubagents = useMemo(() => snapshot?.subagents ?? [], [snapshot?.subagents])'
    )

    const chatPaneSource = readChatPaneSource()
    expect(chatPaneSource).toMatch(
      /protectSubmittingAttachments,\s*releaseSubmittingAttachments,\s*restoreAttachments,/
    )

    const diffViewSource = readRepoFile('src/renderer/components/CodeMirrorDiffView.tsx')
    expect(diffViewSource).toContain('}, [shouldSkipEditor, cancelPendingScrollRestore])')
  })
})

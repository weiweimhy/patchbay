import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EngineId, EventEnvelope, UnifiedMode } from '@shared/events'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  deriveSessionTagFromPrompt,
  formatSessionTagTooltip,
  mergeSessionTagSuggestions,
  RECOMMENDED_SESSION_TAGS,
  SIDE_CHAT_INTERNAL_TAG
} from '@shared/sessionTags'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createNoopAdapter(engine: EngineId): IAgentAdapter {
  return {
    engine,
    async ensureSession(params) {
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      const turnId = `turn-${Date.now()}`
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'ok' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        stopReason: 'end_turn'
      })
    },
    async setMode(_sessionId: string, _mode: UnifiedMode) {},
    async respondApproval() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'mock-compact' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Curated session tag presets & local prompt-based auto-tagging', () => {
  it('exposes the 6 curated English presets with Chinese descriptions and merges custom tags cleanly', () => {
    expect(RECOMMENDED_SESSION_TAGS.map((t) => t.id)).toEqual([
      'feat',
      'bug',
      'refactor',
      'review',
      'docs',
      'ops'
    ])
    expect(formatSessionTagTooltip('bug')).toContain('#bug')
    expect(formatSessionTagTooltip('bug')).toContain('缺陷修复')
    expect(formatSessionTagTooltip('custom')).toBe('#custom')

    const merged = mergeSessionTagSuggestions(
      ['bug', SIDE_CHAT_INTERNAL_TAG, 'imported', 'urgent', 'feat', 'urgent'],
      4
    )
    expect(merged.map((m) => m.tag)).toEqual([
      'feat',
      'bug',
      'refactor',
      'review',
      'docs',
      'ops',
      'imported',
      'urgent'
    ])
  })

  it('derives curated English tags accurately across the 6 developer intents', () => {
    expect(deriveSessionTagFromPrompt('帮我修复 Windows 下中文路径 Diff 报错的问题')).toBe('bug')
    expect(deriveSessionTagFromPrompt('Fix TypeError crash when opening empty session')).toBe('bug')
    expect(deriveSessionTagFromPrompt('新增一个快捷键用于快速切换侧边聊天抽屉')).toBe('feat')
    expect(deriveSessionTagFromPrompt('Implement batch tag quick presets in LeftSidebar')).toBe(
      'feat'
    )
    expect(deriveSessionTagFromPrompt('重构 LeftSidebar.tsx，拆分冗余状态逻辑并做减法')).toBe(
      'refactor'
    )
    expect(deriveSessionTagFromPrompt('帮我只读评审一下这个 Diff 方案有没有风险，先别改代码')).toBe(
      'review'
    )
    expect(deriveSessionTagFromPrompt('更新一下 README.md 和施工图文档说明')).toBe('docs')
    expect(deriveSessionTagFromPrompt('调整 electron-builder 打包脚本和依赖升级配置')).toBe('ops')
  })

  it('prefers review on explicit read-only review prompts even when mentioning bugs', () => {
    expect(
      deriveSessionTagFromPrompt('先别改代码，只读复核一下这个 PR 里有没有潜在 bug')
    ).toBe('review')
  })

  it('returns null for greetings, blank text, pure code blocks, or ambiguous prompts', () => {
    expect(deriveSessionTagFromPrompt('')).toBeNull()
    expect(deriveSessionTagFromPrompt('你好')).toBeNull()
    expect(deriveSessionTagFromPrompt('继续吧')).toBeNull()
    expect(deriveSessionTagFromPrompt('好的，收到')).toBeNull()
    expect(deriveSessionTagFromPrompt('```ts\n// fix bug refactor docs\nconst a = 1\n```')).toBeNull()
    expect(deriveSessionTagFromPrompt('@src/bug/refactor.ts')).toBeNull()
  })
})

describe('PatchbayCore first-prompt auto-tagging integration', () => {
  it('auto-tags a fresh session on first user prompt and emits session.meta tags', async () => {
    const dataRoot = makeTempDir('patchbay-autotag-app-')
    const projectDir = makeTempDir('patchbay-autotag-proj-')
    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createNoopAdapter('agy'),
        codex: createNoopAdapter('codex')
      }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'demo', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })

    const events: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => events.push(env))
    try {
      await core.sendPrompt({
        sessionId: session.id,
        text: '修复顶栏菜单在深色主题下错位的问题'
      })
    } finally {
      unsub()
    }

    const updated = core.repo.getSession(session.id)
    expect(updated?.tags).toEqual(['bug'])
    expect(
      events.some(
        (e) =>
          e.event.type === 'session.meta' &&
          Array.isArray(e.event.tags) &&
          e.event.tags.includes('bug')
      )
    ).toBe(true)

    // Manually removing the tag and sending a second turn must NOT re-tag the session
    core.updateSession(session.id, { tags: [] })
    await core.sendPrompt({
      sessionId: session.id,
      text: '新增一个导出按钮'
    })
    expect(core.repo.getSession(session.id)?.tags).toEqual([])
  })

  it('respects existing manual tags, side-chat sessions, and the autoTagNewSessions setting toggle', async () => {
    const dataRoot = makeTempDir('patchbay-autotag-guard-app-')
    const projectDir = makeTempDir('patchbay-autotag-guard-proj-')
    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createNoopAdapter('agy'),
        codex: createNoopAdapter('codex')
      }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'demo', rootPath: projectDir })

    // 1. Pre-tagged session keeps its manual tags untouched
    const manualSession = core.createSession({ projectId: project.id, engine: 'agy' })
    core.updateSession(manualSession.id, { tags: ['custom'] })
    await core.sendPrompt({
      sessionId: manualSession.id,
      text: '修复登录接口超时报错'
    })
    expect(core.repo.getSession(manualSession.id)?.tags).toEqual(['custom'])

    // 2. Side-chat internal sessions are never auto-tagged
    const sideSession = core.createSession({ projectId: project.id, engine: 'agy' })
    core.updateSession(sideSession.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })
    await core.sendPrompt({
      sessionId: sideSession.id,
      text: '修复登录接口超时报错'
    })
    expect(core.repo.getSession(sideSession.id)?.tags).toEqual([SIDE_CHAT_INTERNAL_TAG])

    // 3. Disabling chatBehavior.autoTagNewSessions turns off auto-tagging
    core.updateSettings({
      chatBehavior: {
        sendOnEnter: true,
        defaultExpandThinking: false,
        defaultExpandTools: false,
        autoTagNewSessions: false
      }
    })
    const disabledSession = core.createSession({ projectId: project.id, engine: 'agy' })
    await core.sendPrompt({
      sessionId: disabledSession.id,
      text: '新增一个侧边栏折叠快捷键'
    })
    expect(core.repo.getSession(disabledSession.id)?.tags).toEqual([])
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EngineId, EventEnvelope, ModelOption, UnifiedMode } from '@shared/events'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  deriveSessionTitleFromPrompt,
  isDefaultSessionTitle,
  measureDisplayWidth
} from '@core/utils/sessionTitle'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createTitleTestAdapter(
  engine: EngineId,
  opts: {
    emittedTitle?: string
    emittedModels?: ModelOption[]
  } = {}
): IAgentAdapter {
  return {
    engine,
    async ensureSession(params) {
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      const turnId = `turn-${Date.now()}`
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      if (opts.emittedTitle || opts.emittedModels) {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          title: opts.emittedTitle,
          models: opts.emittedModels
        })
      }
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

describe('Local first-sentence session title derivation', () => {
  it('recognizes default placeholder titles accurately', () => {
    expect(isDefaultSessionTitle('')).toBe(true)
    expect(isDefaultSessionTitle('新会话')).toBe(true)
    expect(isDefaultSessionTitle('新会话 2')).toBe(true)
    expect(isDefaultSessionTitle('修复登录超时')).toBe(false)
  })

  it('extracts concise Chinese titles and strips mild conversational openers safely', () => {
    expect(deriveSessionTitleFromPrompt('你好，帮我修复登录接口偶尔超时的问题')).toBe(
      '修复登录接口偶尔超时的问题'
    )
    expect(deriveSessionTitleFromPrompt('请问项目的聊天命名可以是中文吗？顺便看看有没有配置项')).toBe(
      '项目的聊天命名可以是中文吗？'
    )
    // Short greetings must NOT be stripped down to empty
    expect(deriveSessionTitleFromPrompt('你好')).toBe('你好')
  })

  it('cleans Markdown formatting, @file mentions, bare URLs, and fenced code blocks', () => {
    expect(
      deriveSessionTitleFromPrompt(
        '@src/renderer/components/LeftSidebar.tsx 去掉活跃会话里的模型标签'
      )
    ).toBe('去掉活跃会话里的模型标签')

    expect(
      deriveSessionTitleFromPrompt(
        '```ts\nconst x = 1\n```\n## 1. 修复 Windows 下中文路径 Diff 报错'
      )
    ).toBe('修复 Windows 下中文路径 Diff 报错')

    expect(
      deriveSessionTitleFromPrompt(
        '看下 [设计稿](https://example.com/spec) 和 https://example.com/issue 里的 `LeftSidebar.tsx` 布局'
      )
    ).toBe('看下 设计稿 和 里的 LeftSidebar.tsx 布局')

    // Email addresses should not be misidentified as @file mentions
    expect(deriveSessionTitleFromPrompt('校验 user@example.com 邮箱格式')).toBe(
      '校验 user@example.com 邮箱格式'
    )
  })

  it('preserves dots inside filenames/versions and truncates by visual width cleanly', () => {
    expect(
      deriveSessionTitleFromPrompt('重构 LeftSidebar.tsx 和 v1.2 兼容性检查。顺便补充一下文档说明')
    ).toBe('重构 LeftSidebar.tsx 和 v1.2 兼容性检查')

    const longChineseWithClause =
      '活跃会话不用显示模型，现在又显示了项目名，又显示了模型，导致名字少了很多显示空间'
    expect(deriveSessionTitleFromPrompt(longChineseWithClause)).toBe('活跃会话不用显示模型')

    const longContinuousChinese =
      '实现跨项目活跃会话侧边栏名称自动清洗截断逻辑并在状态栏实时同步刷新展示效果'
    const derived = deriveSessionTitleFromPrompt(longContinuousChinese)
    expect(derived).not.toBeNull()
    expect(derived!.endsWith('…')).toBe(true)
    expect(measureDisplayWidth(derived!)).toBeLessThanOrEqual(40)
    expect(derived).not.toMatch(/[，,、：:;；]…$/)

    const longEnglish =
      'Refactor workspace session title derivation pipeline without breaking concurrent approval guards'
    const derivedEn = deriveSessionTitleFromPrompt(longEnglish)
    expect(derivedEn).not.toBeNull()
    expect(derivedEn!.endsWith('…')).toBe(true)
    expect(measureDisplayWidth(derivedEn!)).toBeLessThanOrEqual(40)
  })

  it('returns null for blank, pure code block, or pure @file prompts so engine title can fall back', () => {
    expect(deriveSessionTitleFromPrompt('   \n\t ')).toBeNull()
    expect(deriveSessionTitleFromPrompt('```js\nconsole.log(1)\n```')).toBeNull()
    expect(deriveSessionTitleFromPrompt('@src/renderer/components/LeftSidebar.tsx')).toBeNull()
    expect(deriveSessionTitleFromPrompt('??? !!!')).toBeNull()
  })
})

describe('PatchbayCore local first-prompt auto-title integration', () => {
  it('sets Chinese title from first prompt immediately and prevents engine English title from overwriting it while preserving models', async () => {
    const dataRoot = makeTempDir('patchbay-title-app-')
    const projectDir = makeTempDir('patchbay-title-proj-')
    const mockModels: ModelOption[] = [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]

    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createTitleTestAdapter('agy', {
          emittedTitle: 'Removing Model Badge From Sidebar',
          emittedModels: mockModels
        }),
        codex: createTitleTestAdapter('codex')
      }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Patchbay', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })
    expect(session.title).toBe('新会话')

    const received: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => {
      if (env.sessionId === session.id) received.push(env)
    })

    await core.sendPrompt({
      sessionId: session.id,
      text: '帮我去掉活跃会话里的模型标签，给标题多留点空间'
    })
    unsub()

    const updated = core.repo.getSession(session.id)
    expect(updated?.title).toBe('去掉活跃会话里的模型标签')

    const metaEvents = received.filter((e) => e.event.type === 'session.meta')
    // First meta event carries the locally derived Chinese title
    expect(metaEvents[0]?.event).toMatchObject({
      type: 'session.meta',
      title: '去掉活跃会话里的模型标签'
    })
    // Subsequent engine meta strips the English title but preserves models
    expect(metaEvents.some((e) => e.event.type === 'session.meta' && e.event.title === 'Removing Model Badge From Sidebar')).toBe(false)
    expect(metaEvents.some((e) => e.event.type === 'session.meta' && e.event.models?.[0]?.id === 'gemini-4-neon-high')).toBe(true)
  })

  it('does not overwrite a user-specified custom title on first prompt', async () => {
    const dataRoot = makeTempDir('patchbay-title-custom-app-')
    const projectDir = makeTempDir('patchbay-title-custom-proj-')

    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createTitleTestAdapter('agy', { emittedTitle: 'Engine Title' }),
        codex: createTitleTestAdapter('codex')
      }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Patchbay', rootPath: projectDir })
    const session = core.createSession({
      projectId: project.id,
      engine: 'agy',
      title: '我的自定义标题'
    })

    await core.sendPrompt({
      sessionId: session.id,
      text: '帮我排查一下这个问题'
    })

    const updated = core.repo.getSession(session.id)
    expect(updated?.title).toBe('我的自定义标题')
  })

  it('falls back to engine native title when first prompt has no extractable text', async () => {
    const dataRoot = makeTempDir('patchbay-title-fallback-app-')
    const projectDir = makeTempDir('patchbay-title-fallback-proj-')

    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createTitleTestAdapter('agy', { emittedTitle: 'Debugging Code Snippet' }),
        codex: createTitleTestAdapter('codex')
      }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Patchbay', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })

    await core.sendPrompt({
      sessionId: session.id,
      text: '```ts\nthrow new Error("boom")\n```'
    })

    const updated = core.repo.getSession(session.id)
    expect(updated?.title).toBe('Debugging Code Snippet')
  })
})

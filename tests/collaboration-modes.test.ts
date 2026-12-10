import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGY_BUILTIN_COMMANDS, CODEX_BUILTIN_COMMANDS } from '@core/services/ComposerCatalogService'
import {
  applyCollaborationModeToPrompt,
  getCollaborationModesForEngine,
  resolveCollaborationMode,
  SINGLE_AGENT_MODE
} from '@renderer/utils/collaborationModes'

describe('Engine-native collaboration modes & workflow removal', () => {
  it('includes /swarm in AGY_BUILTIN_COMMANDS and exposes engine-appropriate modes', () => {
    expect(AGY_BUILTIN_COMMANDS.some((cmd) => cmd.name === 'swarm')).toBe(true)
    expect(CODEX_BUILTIN_COMMANDS.some((cmd) => cmd.name === 'review')).toBe(true)

    const agyModes = getCollaborationModesForEngine('agy')
    expect(agyModes[0]).toEqual(SINGLE_AGENT_MODE)
    expect(agyModes.map((m) => m.id)).toEqual(['single', 'swarm', 'plan', 'goal', 'boost', 'teamwork'])

    const codexModes = getCollaborationModesForEngine('codex')
    expect(codexModes[0]).toEqual(SINGLE_AGENT_MODE)
    expect(codexModes.map((m) => m.id)).toEqual(['single', 'plan', 'review'])
    expect(codexModes.some((m) => m.id === 'swarm')).toBe(false)
  })

  it('falls back to single agent when resolving an unsupported mode after switching engines', () => {
    expect(resolveCollaborationMode('agy', 'swarm').command).toBe('/swarm')
    expect(resolveCollaborationMode('codex', 'swarm')).toEqual(SINGLE_AGENT_MODE)
    expect(resolveCollaborationMode('codex', 'review').command).toBe('/review')
    expect(resolveCollaborationMode('agy', 'review')).toEqual(SINGLE_AGENT_MODE)
    expect(resolveCollaborationMode('agy', null)).toEqual(SINGLE_AGENT_MODE)
    expect(resolveCollaborationMode('agy', undefined)).toEqual(SINGLE_AGENT_MODE)
  })

  it('prefixes prompt cleanly without duplicating or overriding explicit slash commands', () => {
    const swarm = resolveCollaborationMode('agy', 'swarm')
    const review = resolveCollaborationMode('codex', 'review')

    expect(applyCollaborationModeToPrompt('重构权限校验模块', SINGLE_AGENT_MODE)).toBe('重构权限校验模块')
    expect(applyCollaborationModeToPrompt('  重构权限校验模块  ', swarm)).toBe('/swarm 重构权限校验模块')
    expect(applyCollaborationModeToPrompt('/swarm 重构权限校验模块', swarm)).toBe('/swarm 重构权限校验模块')
    expect(applyCollaborationModeToPrompt('/SWARM\n重构权限校验模块', swarm)).toBe('/SWARM\n重构权限校验模块')
    expect(applyCollaborationModeToPrompt('/compact 保留关键上下文', swarm)).toBe('/compact 保留关键上下文')
    expect(applyCollaborationModeToPrompt('', review)).toBe('/review')
  })

  it('removes legacy cross-agent workflow orchestration modules and wires collaboration selector in UI', () => {
    const repoRoot = path.resolve(__dirname, '..')
    expect(fs.existsSync(path.join(repoRoot, 'src/core/workflows'))).toBe(false)
    expect(fs.existsSync(path.join(repoRoot, 'src/core/adapters/codex/CodexExecAdapter.ts'))).toBe(false)
    expect(fs.existsSync(path.join(repoRoot, 'src/renderer/components/WorkflowCanvas.tsx'))).toBe(false)
    expect(fs.existsSync(path.join(repoRoot, 'src/renderer/stores/workflowStore.ts'))).toBe(false)
    expect(fs.existsSync(path.join(repoRoot, 'src/renderer/stores/handoffStore.ts'))).toBe(true)

    const composerSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/PromptComposer.tsx'),
      'utf8'
    )
    const homeSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/HomeStage.tsx'),
      'utf8'
    )
    const chatPaneSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    expect(composerSrc).toContain('composer-skill-trigger')
    expect(composerSrc).toContain('composer-skills-popover')
    expect(composerSrc).not.toContain('composer-collab-trigger')
    expect(composerSrc).not.toContain('className="composer-collab-strip"')
    expect(composerSrc).not.toContain('onToggleWorkflow')
    expect(homeSrc).not.toContain('composer-collab-trigger')
    expect(chatPaneSrc).toContain('useHandoffStore')
    expect(chatPaneSrc).toContain('applyCollaborationModeToPrompt')
    expect(chatPaneSrc).not.toContain('WorkflowCanvas')
  })
})

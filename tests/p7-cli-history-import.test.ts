import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import {
  IMPORTED_SESSION_TAG,
  isCredentialBlacklistedPath,
  matchProjectByCwd,
  sanitizeImportedContent
} from '@core/import/CliHistoryImportService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCore(opts?: {
  dataRoot?: string
  homeDir?: string
  maxFileBytes?: number
  now?: () => number
}): PatchbayCore {
  const core = new PatchbayCore({
    dataRoot: opts?.dataRoot ?? makeTempDir('patchbay-p77-core-'),
    now: opts?.now,
    cliHistoryImportOptions: {
      homeDir: opts?.homeDir ?? makeTempDir('patchbay-p77-home-'),
      maxFileBytes: opts?.maxFileBytes
    }
  })
  cores.push(core)
  return core
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const core of cores.splice(0)) {
    await core.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P7.7 Local CLI History Read-Only Scan & Clean Import', () => {
  it('strips <system-reminder>, <environment_context>, compaction JSON, and tool schema dumps while keeping genuine content', () => {
    const dirty = [
      '<environment_context>',
      '<cwd>D:\\Work\\DemoApp</cwd>',
      '<shell>pwsh</shell>',
      '</environment_context>',
      '',
      '<system-reminder>Internal hidden policy prompt that must never leak.</system-reminder>',
      '',
      '<USER_REQUEST>',
      '请帮我排查登录接口 500 错误，并保留合法示例 JSON：',
      '```json',
      '{ "status": 500, "endpoint": "/api/login" }',
      '```',
      '</USER_REQUEST>',
      '',
      '```json',
      '{"type":"compaction","encrypted_content":"gAAAAABxyz","token_count":128000}',
      '```',
      '',
      '{"name":"read_file","description":"Read file","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}',
      '',
      '<tools><tool name="shell">hidden schema</tool></tools>'
    ].join('\n')

    const { text, stats } = sanitizeImportedContent(dirty)
    expect(text).toContain('请帮我排查登录接口 500 错误')
    expect(text).toContain('"endpoint": "/api/login"')
    expect(text).not.toContain('system-reminder')
    expect(text).not.toContain('Internal hidden policy prompt')
    expect(text).not.toContain('environment_context')
    expect(text).not.toContain('gAAAAABxyz')
    expect(text).not.toContain('hidden schema')
    expect(text).not.toContain('<USER_REQUEST>')
    expect(text).not.toContain('"properties"')

    expect(stats.strippedSystemReminders).toBe(1)
    expect(stats.strippedEnvironmentContexts).toBe(1)
    expect(stats.strippedCompactionBlocks).toBe(1)
    expect(stats.strippedToolSchemaBlocks).toBe(2)
  })

  it('blacklists credential files and sensitive directories without reading them and skips oversized files', async () => {
    expect(isCredentialBlacklistedPath('C:\\Users\\demo\\.codex\\auth.json')).toBe(true)
    expect(isCredentialBlacklistedPath('C:\\Users\\demo\\.gemini\\oauth_creds.json')).toBe(true)
    expect(isCredentialBlacklistedPath('/home/u/cookies.txt')).toBe(true)
    expect(isCredentialBlacklistedPath('D:\\repo\\.env')).toBe(true)
    expect(isCredentialBlacklistedPath('D:\\repo\\.env.production')).toBe(true)
    expect(isCredentialBlacklistedPath('C:\\Users\\demo\\.ssh\\id_rsa')).toBe(true)
    expect(isCredentialBlacklistedPath('D:\\certs\\private.pem')).toBe(true)
    expect(isCredentialBlacklistedPath('C:\\Users\\demo\\.codex\\auth.json::$DATA')).toBe(true)
    expect(isCredentialBlacklistedPath('C:\\Users\\demo\\.config\\gh\\hosts.yml.')).toBe(true)
    expect(isCredentialBlacklistedPath('C:\\Users\\demo\\.codex\\sessions\\2026\\rollout.jsonl')).toBe(
      false
    )

    const scanDir = makeTempDir('patchbay-p77-blacklist-')
    const credFiles = [
      path.join(scanDir, 'auth.json'),
      path.join(scanDir, 'oauth_creds.json'),
      path.join(scanDir, 'cookies.txt'),
      path.join(scanDir, '.env'),
      path.join(scanDir, '.env.local'),
      path.join(scanDir, 'server.key')
    ]
    for (const f of credFiles) {
      fs.writeFileSync(f, 'TOP_SECRET_CREDENTIAL_NEVER_READ', 'utf8')
    }
    const sshDir = path.join(scanDir, '.ssh')
    fs.mkdirSync(sshDir, { recursive: true })
    fs.writeFileSync(path.join(sshDir, 'session.jsonl'), '{"role":"user","content":"ssh"}\n', 'utf8')

    // Oversized file (> maxFileBytes = 2048)
    const hugePath = path.join(scanDir, 'oversized.jsonl')
    fs.writeFileSync(
      hugePath,
      `${JSON.stringify({ role: 'user', content: 'x'.repeat(4000) })}\n`,
      'utf8'
    )

    // One valid small JSONL
    const goodPath = path.join(scanDir, 'clean.jsonl')
    fs.writeFileSync(
      goodPath,
      [
        JSON.stringify({ role: 'user', content: '普通历史问题', timestamp: 1_760_000_000_000 }),
        JSON.stringify({ role: 'assistant', content: '普通历史回答', timestamp: 1_760_000_010_000 })
      ].join('\n'),
      'utf8'
    )

    const core = makeCore({ maxFileBytes: 2048 })
    const readSyncSpy = vi.spyOn(fs, 'readFileSync')
    const readAsyncSpy = vi.spyOn(fs.promises, 'readFile')

    const scanRes = await core.scanCliHistory({ customDir: scanDir })
    expect(scanRes.candidates).toHaveLength(1)
    expect(scanRes.candidates[0].sourcePath).toBe(path.resolve(goodPath))

    const blacklistedSkips = scanRes.skipped.filter((s) => s.reason === 'credential-blacklist')
    expect(blacklistedSkips.length).toBeGreaterThanOrEqual(credFiles.length + 1)
    expect(scanRes.skipped.some((s) => s.reason === 'too-large' && s.path === path.resolve(hugePath))).toBe(
      true
    )

    // Verify neither fs.readFileSync nor fs.promises.readFile was invoked on any credential path or oversized file
    const readTargets = [
      ...readSyncSpy.mock.calls.map((call) => String(call[0])),
      ...readAsyncSpy.mock.calls.map((call) => String(call[0]))
    ]
    for (const f of [...credFiles, path.join(sshDir, 'session.jsonl'), hugePath]) {
      expect(readTargets.some((t) => path.resolve(t) === path.resolve(f))).toBe(false)
    }

    // Even if directly passed via customFile, credential blacklist refuses to read
    const directRes = await core.scanCliHistory({ customFile: credFiles[0] })
    expect(directRes.candidates).toHaveLength(0)
    expect(directRes.skipped[0]?.reason).toBe('credential-blacklist')
  })

  it('parses Codex, Antigravity, and generic JSONL fixtures, matches projects by cwd, deduplicates imports, and leaves sources untouched', async () => {
    const fakeHome = makeTempDir('patchbay-p77-fakehome-')
    const projectAlphaDir = makeTempDir('patchbay-p77-alpha-')
    const projectAlphaSubDir = path.join(projectAlphaDir, 'packages', 'web')
    fs.mkdirSync(projectAlphaSubDir, { recursive: true })
    const projectBetaDir = makeTempDir('patchbay-p77-beta-')

    // 1) Codex session fixture under ~/.codex/sessions/2026/12/07/
    const codexDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '07')
    fs.mkdirSync(codexDir, { recursive: true })
    const codexFile = path.join(codexDir, 'rollout-2026-12-07-abc.jsonl')
    const codexLines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-07T08:00:00.000Z',
        payload: {
          id: 'codex-thread-001',
          cwd: projectAlphaSubDir,
          model: 'gpt-5.3-codex',
          originator: 'codex_cli_rs'
        }
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-07T08:00:01.000Z',
        payload: { cwd: projectAlphaSubDir, model: 'gpt-5.3-codex' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-07T08:00:02.000Z',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'Developer system instructions' }]
        }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-07T08:00:03.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text:
                '<environment_context><cwd>' +
                projectAlphaSubDir +
                '</cwd></environment_context>\n<system-reminder>skip me</system-reminder>\n修复虚拟滚动吸底抖动'
            }
          ]
        }
      }),
      // Duplicate event_msg emitted by Codex CLI — must NOT double-count messages
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-07T08:00:03.500Z',
        payload: { type: 'user_message', message: '修复虚拟滚动吸底抖动' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-07T08:00:05.000Z',
        payload: {
          type: 'compaction',
          encrypted_content: 'SECRET_COMPACTION_BLOB'
        }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-07T08:00:08.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: '已定位到高度缓存失效问题，建议改为两段式追底。\n{"type":"compaction_summary","compaction_summary":"hidden meta"}'
            }
          ]
        }
      }),
      'not-valid-json-trailing-partial-line'
    ].join('\n')
    fs.writeFileSync(codexFile, codexLines, 'utf8')

    // 2) Antigravity transcript fixture under ~/.gemini/antigravity-cli/brain/<conv>/.system_generated/logs/
    const agyLogDir = path.join(
      fakeHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      'conv-agy-001',
      '.system_generated',
      'logs'
    )
    fs.mkdirSync(agyLogDir, { recursive: true })
    const agyFile = path.join(agyLogDir, 'transcript.jsonl')
    const agyFullFile = path.join(agyLogDir, 'transcript_full.jsonl')
    const agyLines = [
      JSON.stringify({
        type: 'session_start',
        conversationId: 'conv-agy-001',
        workspace: projectBetaDir,
        model: 'gemini-4-neon',
        timestamp: 1_765_100_000_000
      }),
      JSON.stringify({
        role: 'user',
        content: '<USER_REQUEST>梳理 P7 架构边界</USER_REQUEST>',
        timestamp: 1_765_100_001_000
      }),
      JSON.stringify({
        role: 'model',
        content: [
          { type: 'thinking', text: '先检查不变量清单' },
          { type: 'text', text: 'P7 严守零新增依赖与零 Schema 变更。' }
        ],
        timestamp: 1_765_100_005_000
      })
    ].join('\n')
    fs.writeFileSync(agyFile, agyLines, 'utf8')
    fs.writeFileSync(agyFullFile, agyLines, 'utf8') // should be skipped because transcript.jsonl exists

    let clock = 1_796_200_000_000
    const core = makeCore({ homeDir: fakeHome, now: () => clock })
    const projectAlpha = core.createProject({ name: 'Alpha', rootPath: projectAlphaDir })
    const projectBeta = core.createProject({ name: 'Beta', rootPath: projectBetaDir })

    // Verify matchProjectByCwd handles nested path
    expect(matchProjectByCwd(projectAlphaSubDir, [projectAlpha, projectBeta])?.id).toBe(
      projectAlpha.id
    )

    // Auto-scan default roots (missing roots like ~/.antigravity/sessions are silently skipped)
    const scan1 = await core.scanCliHistory()
    expect(scan1.candidates).toHaveLength(2)

    const codexCand = scan1.candidates.find((c) => c.engine === 'codex')!
    const agyCand = scan1.candidates.find((c) => c.engine === 'agy')!
    expect(codexCand).toBeTruthy()
    expect(agyCand).toBeTruthy()

    expect(codexCand.sourceFormat).toBe('codex-session')
    expect(codexCand.externalSessionId).toBe('codex-thread-001')
    expect(codexCand.model).toBe('gpt-5.3-codex')
    expect(codexCand.matchedProjectId).toBe(projectAlpha.id)
    expect(codexCand.messageCount).toBe(2) // user + assistant, no developer, no duplicate event_msg
    expect(codexCand.cleanupStats.strippedSystemReminders).toBe(1)
    expect(codexCand.cleanupStats.strippedEnvironmentContexts).toBe(1)
    expect(codexCand.cleanupStats.strippedCompactionBlocks).toBe(2)
    expect(codexCand.alreadyImported).toBe(false)

    expect(agyCand.sourceFormat).toBe('agy-transcript')
    expect(agyCand.matchedProjectId).toBe(projectBeta.id)
    expect(agyCand.messageCount).toBe(2)
    expect(agyCand.title).toContain('梳理 P7 架构边界')

    // Import both sessions (one archived, one unarchived)
    const importRes = await core.importCliHistory({
      items: [
        {
          sourcePath: codexCand.sourcePath,
          projectId: projectAlpha.id,
          archiveOnImport: true
        },
        {
          sourcePath: agyCand.sourcePath,
          projectId: projectBeta.id,
          archiveOnImport: false,
          tags: ['p7-ref']
        }
      ]
    })

    expect(importRes.importedCount).toBe(2)
    expect(importRes.duplicateSkippedCount).toBe(0)
    expect(importRes.errorCount).toBe(0)

    const codexSessionId = importRes.results[0].sessionId!
    const agySessionId = importRes.results[1].sessionId!

    const codexSession = core.repo.getSession(codexSessionId)!
    expect(codexSession.engine).toBe('codex')
    expect(codexSession.mode).toBe('read-only')
    expect(codexSession.externalSessionId).toBeNull()
    expect(codexSession.tags).toContain(IMPORTED_SESSION_TAG)
    expect(codexSession.archivedAt).toBe(clock)

    const agySession = core.repo.getSession(agySessionId)!
    expect(agySession.engine).toBe('agy')
    expect(agySession.mode).toBe('read-only')
    expect(agySession.tags).toEqual(expect.arrayContaining([IMPORTED_SESSION_TAG, 'p7-ref']))
    expect(agySession.archivedAt).toBeNull()

    // Read persisted messages via PatchbayCore and verify zero dirty markers leaked
    const codexMsgs = core.getSessionMessages(codexSessionId)
    expect(codexMsgs).toHaveLength(2)
    expect(codexMsgs[0].role).toBe('user')
    expect(codexMsgs[0].content).toBe('修复虚拟滚动吸底抖动')
    expect(codexMsgs[1].role).toBe('assistant')
    expect(codexMsgs[1].content).toBe('已定位到高度缓存失效问题，建议改为两段式追底。')

    const agyMsgs = core.getSessionMessages(agySessionId)
    expect(agyMsgs).toHaveLength(2)
    expect(agyMsgs[0].content).toBe('梳理 P7 架构边界')
    expect(agyMsgs[1].thinking).toBe('先检查不变量清单')
    expect(agyMsgs[1].content).toBe('P7 严守零新增依赖与零 Schema 变更。')

    // Updating session metadata (e.g. pinning/renaming) must preserve importSourceHash in meta.json
    core.updateSession(codexSessionId, { title: '重命名后的导入会话', pinned: true })
    expect(core.messageStore.readMeta(codexSessionId)?.importSourceHash).toBe(
      codexCand.importSourceHash
    )

    // Re-scan must mark both as alreadyImported
    const scan2 = await core.scanCliHistory()
    expect(scan2.candidates.every((c) => c.alreadyImported)).toBe(true)
    expect(
      scan2.candidates.find((c) => c.importSourceHash === codexCand.importSourceHash)
        ?.importedSessionId
    ).toBe(codexSessionId)

    // Re-importing same files must deduplicate cleanly
    const dupRes = await core.importCliHistory({
      items: [
        { sourcePath: codexCand.sourcePath, projectId: projectAlpha.id },
        { sourcePath: agyCand.sourcePath, projectId: projectBeta.id }
      ]
    })
    expect(dupRes.importedCount).toBe(0)
    expect(dupRes.duplicateSkippedCount).toBe(2)
    expect(dupRes.results.every((r) => r.status === 'skipped-duplicate')).toBe(true)

    // Deleting the imported session allows re-importing cleanly
    await core.deleteSession(codexSessionId)
    const reimportRes = await core.importCliHistory({
      items: [{ sourcePath: codexCand.sourcePath, projectId: projectAlpha.id }]
    })
    expect(reimportRes.importedCount).toBe(1)

    // Verify source CLI files and user workspaces were NEVER mutated
    expect(fs.readFileSync(codexFile, 'utf8')).toBe(codexLines)
    expect(fs.readFileSync(agyFile, 'utf8')).toBe(agyLines)
    expect(fs.readdirSync(projectAlphaDir)).toEqual(['packages'])
    expect(fs.readdirSync(projectBetaDir)).toEqual([])
  })

  it('supports generic custom .jsonl import with manual target project mapping', async () => {
    const customDir = makeTempDir('patchbay-p77-generic-')
    const genericPath = path.join(customDir, 'notes-chat.jsonl')
    fs.writeFileSync(
      genericPath,
      [
        JSON.stringify({ role: 'system', content: 'You are a helpful assistant.' }),
        JSON.stringify({ role: 'human', content: '写一个防抖函数', ts: 1_760_000_100 }),
        JSON.stringify({ role: 'ai', content: '可以使用 setTimeout 封装 debounce。', ts: 1_760_000_120 })
      ].join('\n'),
      'utf8'
    )

    const core = makeCore()
    const projDir = makeTempDir('patchbay-p77-target-')
    const targetProject = core.createProject({ name: 'TargetRepo', rootPath: projDir })

    const scanRes = await core.scanCliHistory({ customFile: genericPath })
    expect(scanRes.candidates).toHaveLength(1)
    expect(scanRes.candidates[0].matchedProjectId).toBeNull()
    expect(scanRes.candidates[0].sourceFormat).toBe('generic-jsonl')
    expect(scanRes.candidates[0].cleanupStats.droppedNoiseRecords).toBe(1)

    const imp = await core.importCliHistory({
      items: [
        {
          sourcePath: genericPath,
          projectId: targetProject.id,
          engine: 'agy',
          title: '自定义导入防抖讨论'
        }
      ]
    })
    expect(imp.importedCount).toBe(1)
    const session = core.repo.getSession(imp.results[0].sessionId!)!
    expect(session.projectId).toBe(targetProject.id)
    expect(session.engine).toBe('agy')
    expect(session.title).toBe('自定义导入防抖讨论')
    expect(core.getSessionMessages(session.id).map((m) => m.content)).toEqual([
      '写一个防抖函数',
      '可以使用 setTimeout 封装 debounce。'
    ])
  })

  it('parses real Antigravity step-log transcripts (USER_INPUT / PLANNER_RESPONSE), skips chunks/, and extracts UUID from brain path', async () => {
    const fakeHome = makeTempDir('patchbay-p77-agy-steplog-')
    const convUuidA = '091f6e5e-3b4a-4a3d-a3ec-24a106470e28'
    const convUuidB = '1037f671-c37a-407e-84b9-ebcf9eda3f2c'

    // Session A: standard USER_INPUT + intermediate tool-call PLANNER_RESPONSE + GENERIC + final PLANNER_RESPONSE content
    const logsDirA = path.join(
      fakeHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      convUuidA,
      '.system_generated',
      'logs'
    )
    const chunksDirA = path.join(logsDirA, 'chunks', 'transcript')
    fs.mkdirSync(chunksDirA, { recursive: true })

    const transcriptA = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-05T08:13:11Z',
        content: '<USER_REQUEST>\n分析实时行情解码层的兼容问题\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-05T08:13:12Z',
        model: 'gemini-4-neon-high',
        thinking: '先读取 reader.go 确认解码路径',
        tool_calls: [{ name: 'read_file', args: { Path: '"internal/realtime/reader.go"' } }]
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-05T08:13:15Z',
        content: 'Created At: 2026-12-05T16:13:15+08:00\nCompleted At: 2026-12-05T16:13:15+08:00'
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T08:13:16Z',
        error: 'transient warning'
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-05T08:13:20Z',
        model: 'gemini-4-neon-high',
        thinking: '已定位到字段映射缺失',
        content: '已完成排查：遗留东财字段在合并时被覆盖，建议按优先级去重。'
      })
    ].join('\n')

    const transcriptAPath = path.join(logsDirA, 'transcript.jsonl')
    fs.writeFileSync(transcriptAPath, transcriptA, 'utf8')
    fs.writeFileSync(path.join(logsDirA, 'transcript_full.jsonl'), transcriptA, 'utf8')
    fs.writeFileSync(path.join(chunksDirA, 'chunk_0001.jsonl'), transcriptA, 'utf8')

    // Session B: worker session ending with finish tool_call summary (no plain PLANNER_RESPONSE.content)
    const logsDirB = path.join(
      fakeHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      convUuidB,
      '.system_generated',
      'logs'
    )
    fs.mkdirSync(logsDirB, { recursive: true })
    const transcriptB = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-06T09:00:00Z',
        content: '<USER_REQUEST>执行 M6-1.1 阶段迁移</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-06T09:10:00Z',
        model: 'gemini-4-neon-high',
        thinking: '所有验证通过，调用 finish 收尾',
        tool_calls: [
          {
            name: 'finish',
            args: {
              stage_id: '"M6-1.1"',
              summary: '"已完成多源实时读取迁移并通过全部单测。"'
            }
          }
        ]
      })
    ].join('\n')
    fs.writeFileSync(path.join(logsDirB, 'transcript.jsonl'), transcriptB, 'utf8')

    const core = makeCore({ homeDir: fakeHome })
    const proj = core.createProject({ name: 'Repo', rootPath: makeTempDir('patchbay-p77-agy-repo-') })

    const scanRes = await core.scanCliHistory()
    // Exactly 2 sessions; transcript_full.jsonl and chunks/ must be skipped cleanly
    expect(scanRes.candidates).toHaveLength(2)
    expect(scanRes.skipped).toHaveLength(0)

    const candA = scanRes.candidates.find((c) => c.externalSessionId === convUuidA)!
    const candB = scanRes.candidates.find((c) => c.externalSessionId === convUuidB)!
    expect(candA).toBeTruthy()
    expect(candB).toBeTruthy()

    expect(candA.engine).toBe('agy')
    expect(candA.sourceFormat).toBe('agy-transcript')
    expect(candA.model).toBe('gemini-4-neon-high')
    expect(candA.messageCount).toBe(2)
    expect(candA.title).toContain('分析实时行情解码层的兼容问题')
    expect(candA.cleanupStats.droppedNoiseRecords).toBeGreaterThanOrEqual(3)

    expect(candB.engine).toBe('agy')
    expect(candB.messageCount).toBe(2)

    const imp = await core.importCliHistory({
      items: [
        { sourcePath: candA.sourcePath, projectId: proj.id },
        { sourcePath: candB.sourcePath, projectId: proj.id }
      ]
    })
    expect(imp.importedCount).toBe(2)
    const msgsA = core.getSessionMessages(imp.results[0].sessionId!)
    expect(msgsA.map((m) => [m.role, m.content])).toEqual([
      ['user', '分析实时行情解码层的兼容问题'],
      ['assistant', '已完成排查：遗留东财字段在合并时被覆盖，建议按优先级去重。']
    ])
    expect(msgsA[1].thinking).toBe('已定位到字段映射缺失')

    const msgsB = core.getSessionMessages(imp.results[1].sessionId!)
    expect(msgsB.map((m) => [m.role, m.content])).toEqual([
      ['user', '执行 M6-1.1 阶段迁移'],
      ['assistant', '已完成多源实时读取迁移并通过全部单测。']
    ])

    // Appending a new turn to Session A keeps the same UUID-based importSourceHash (dedup remains stable)
    fs.appendFileSync(
      transcriptAPath,
      `\n${JSON.stringify({
        step_index: 5,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-05T08:15:00Z',
        content: '继续补充压测'
      })}`,
      'utf8'
    )
    const rescan = await core.scanCliHistory()
    const candAAfter = rescan.candidates.find((c) => c.externalSessionId === convUuidA)!
    expect(candAAfter.importSourceHash).toBe(candA.importSourceHash)
    expect(candAAfter.alreadyImported).toBe(true)
  })

  it('denies all CLI history import RPCs remotely in RemotePolicyGuard (L3 host-only) and verifies UI wiring', () => {
    const paths = createPatchbayPaths(makeTempDir('patchbay-p77-policy-'))
    paths.ensureBaseDirs()
    const guard = new RemotePolicyGuard(paths)
    const permissiveCfg = {
      ...DEFAULT_REMOTE_GATEWAY,
      allowRemoteDiscard: true,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: true,
      forceApprovalForRemote: false
    }

    for (const method of ['scanCliHistory', 'importCliHistory', 'pickCliHistoryFile']) {
      for (const kind of ['mobile-pwa', 'remote-desktop'] as const) {
        const verdict = guard.evaluateRpc(method, [], permissiveCfg, kind)
        expect(verdict.allowed, `${method} for ${kind} must be denied`).toBe(false)
        expect(verdict.level).toBe('L3')
        expect(verdict.code).toBe('REMOTE_POLICY_DENIED')
      }
    }

    const modalSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/CliHistoryImportModal.tsx'),
      'utf8'
    )
    const sidebarSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/LeftSidebar.tsx'),
      'utf8'
    )
    const sidebarFilterBarSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/sidebar/SidebarFilterBar.tsx'),
      'utf8'
    )
    const settingsDraftSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/settings/SettingsDraftContext.tsx'),
      'utf8'
    )
    const workbenchTabSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/settings/WorkbenchSettingsTab.tsx'),
      'utf8'
    )
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')

    expect(modalSrc).toContain('<ModalShell')
    expect(modalSrc).toContain('transport.scanCliHistory(')
    expect(modalSrc).toContain('transport.importCliHistory(')
    expect(modalSrc).toContain('transport.pickDirectory(')
    expect(modalSrc).toContain('transport.pickCliHistoryFile(')
    expect(modalSrc).toContain('isRemoteRestricted')
    expect(sidebarSrc).toContain('setCliHistoryImportOpen(true)')
    expect(sidebarFilterBarSrc).toContain('导入 CLI 历史')
    expect(settingsDraftSrc).toContain('setCliHistoryImportOpen(true)')
    expect(workbenchTabSrc).toContain('导入 CLI 历史')
    expect(appSrc).toContain('<CliHistoryImportModal />')
  })
})

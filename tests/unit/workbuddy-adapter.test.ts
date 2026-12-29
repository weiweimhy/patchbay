import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { evaluateApproval } from '@shared/approvalRules'
import type { UnifiedEvent } from '@shared/events'
import type { ApprovalRule, DoctorDiagnosticsReport, EnvironmentProbeResult } from '@shared/types'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { SharedIdleRuntimePool } from '@core/adapters/IdleRuntimeReaper'
import {
  classifyWorkBuddyRpcError,
  normalizeWorkBuddyUsage,
  parseWorkBuddyAvailableModels,
  WorkBuddyAcpAdapter
} from '@core/adapters/workbuddy/WorkBuddyAcpAdapter'
import {
  buildWorkBuddyAcpArgs,
  mapModeToWorkBuddyAcp,
  resolveWorkBuddyCli,
  type WorkBuddyLaunchSpec
} from '@core/adapters/workbuddy/workbuddyCliLocator'
import { DEFAULT_REMOTE_GATEWAY, DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import {
  DiagnosticBundleService,
  projectRedactedSettingsSummary
} from '@core/diagnostics/DiagnosticBundleService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { buildSuggestedSwitchTitle } from '@core/handoff/HandoffPackService'
import { createPatchbayPaths } from '@core/paths'
import { ModelDiscoveryService } from '@core/services/ModelDiscoveryService'
import { fetchEngineQuotasFromCore } from '@core/services/patchbayCoreHelpers'
import { inspectSettingsFileForDoctor, ProbeService } from '@core/services/ProbeService'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { SessionReferenceService } from '@core/services/SessionReferenceService'
import { SessionSearchService } from '@core/services/SessionSearchService'
import { SubagentInspectorService } from '@core/services/SubagentInspectorService'

class FakeAcpChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 42424
  exitCode: number | null = null
  killed = false
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly sentMessages: Array<Record<string, unknown>> = []

  constructor(private readonly onRpc: (msg: Record<string, unknown>, child: FakeAcpChild) => void) {
    super()
    let buf = ''
    this.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        this.sentMessages.push(msg)
        this.onRpc(msg, this)
      }
    })
  }

  sendJson(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  sendRawStdout(line: string): void {
    this.stdout.write(`${line}\n`)
  }

  crash(code = 1): void {
    if (this.exitCode === null) {
      this.exitCode = code
      this.stdout.end()
      this.stderr.end()
      this.emit('exit', code, null)
    }
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.stdout.end()
      this.stderr.end()
      this.emit('exit', 0, null)
    }
    return true
  }
}

const STANDALONE_SPEC: WorkBuddyLaunchSpec = {
  command: 'codebuddy',
  argsPrefix: [],
  acpArgs: ['--acp', '--acp-transport', 'stdio'],
  versionArgs: ['--version'],
  env: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' },
  displayPath: 'C:\\bin\\codebuddy.exe',
  variant: 'standalone',
  source: 'path'
}

describe('workbuddyCliLocator', () => {
  it('prefers standalone PATH CLI over WorkBuddy Desktop bundled CLI', () => {
    const spec = resolveWorkBuddyCli({
      platform: 'win32',
      homeDir: 'C:\\Users\\demo',
      env: {},
      existsSync: (p) => p.includes('WorkBuddyAI'),
      statSync: () => null,
      readdirSync: () => ['5.12.5'],
      resolveExecutable: (cmd) => {
        if (cmd === 'codebuddy') {
          return {
            command: 'C:\\tools\\codebuddy.exe',
            argsPrefix: [],
            resolvedPath: 'C:\\tools\\codebuddy.exe'
          }
        }
        throw new Error('not found')
      }
    })

    expect(spec).not.toBeNull()
    expect(spec?.variant).toBe('standalone')
    expect(spec?.source).toBe('path')
    expect(spec?.acpArgs).toEqual(['--acp', '--acp-transport', 'stdio'])
  })

  it('falls back to WorkBuddy Desktop bundled lite-wb CLI with --serve --acp and omits --auth none', () => {
    const desktopRoot = 'C:\\Users\\demo\\AppData\\Local\\Programs\\WorkBuddyAI'
    const bundledEntry =
      `${desktopRoot}\\versions\\5.12.5\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`
    const liteWbFile =
      `${desktopRoot}\\versions\\5.12.5\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`
    const existing = new Set([
      desktopRoot,
      `${desktopRoot}\\versions`,
      bundledEntry,
      liteWbFile
    ])

    const spec = resolveWorkBuddyCli({
      platform: 'win32',
      homeDir: 'C:\\Users\\demo',
      env: {},
      existsSync: (p) => existing.has(p),
      statSync: (p) => {
        if (p === bundledEntry) return { isFile: () => true, isDirectory: () => false }
        if (existing.has(p)) return { isFile: () => false, isDirectory: () => true }
        return null
      },
      readdirSync: (d) =>
        d.endsWith('versions') ? ['5.10.0', '5.12.5', '.5.12.5.stub'] : [],
      resolveExecutable: (cmd) => {
        if (cmd === 'node') {
          return {
            command: 'C:\\Program Files\\nodejs\\node.exe',
            argsPrefix: [],
            resolvedPath: 'C:\\Program Files\\nodejs\\node.exe'
          }
        }
        throw new Error('not found')
      }
    })

    expect(spec).not.toBeNull()
    expect(spec?.variant).toBe('desktop-lite-wb')
    expect(spec?.source).toBe('desktop-bundled')
    expect(spec?.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE).toBe('1')
    expect(spec?.acpArgs).toEqual(['--serve', '--acp', '--acp-transport', 'stdio', '--port', '0'])
    expect(spec?.acpArgs).not.toContain('--auth')
    expect(spec?.argsPrefix).toEqual([bundledEntry])
  })

  it('verifies POSIX PATH existence, executes native/shell POSIX binaries directly, and wraps Node shebang entries with ELECTRON_RUN_AS_NODE fallback', () => {
    const cbcPath = '/opt/custom/bin/cbc'
    const existingFiles = new Set([cbcPath])

    const spec = resolveWorkBuddyCli({
      platform: 'darwin',
      homeDir: '/Users/demo',
      env: { PATH: '/usr/bin:/opt/custom/bin' },
      existsSync: (p) => existingFiles.has(p),
      statSync: (p) =>
        existingFiles.has(p) ? { isFile: () => true, isDirectory: () => false } : null,
      readdirSync: () => [],
      execPath: '/Applications/Patchbay.app/Contents/MacOS/Patchbay'
    })

    expect(spec).not.toBeNull()
    expect(spec?.source).toBe('path')
    expect(spec?.command).toBe(cbcPath)
    expect(spec?.displayPath).toBe(cbcPath)

    // Native ELF binary (no shebang) on Linux MUST execute directly, NOT via node
    const nativeElfPath = '/usr/local/bin/codebuddy'
    const nativeSpec = resolveWorkBuddyCli({
      platform: 'linux',
      homeDir: '/home/demo',
      customPath: nativeElfPath,
      env: { PATH: '/usr/bin' },
      existsSync: (p) => p === nativeElfPath,
      statSync: (p) =>
        p === nativeElfPath ? { isFile: () => true, isDirectory: () => false } : null,
      readFileHead: () => Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]),
      readdirSync: () => [],
      execPath: '/opt/patchbay/patchbay'
    })
    expect(nativeSpec?.command).toBe(nativeElfPath)
    expect(nativeSpec?.argsPrefix).toEqual([])
    expect(nativeSpec?.env.ELECTRON_RUN_AS_NODE).toBeUndefined()

    // Shell wrapper (#!/bin/sh) on macOS MUST execute directly, NOT via node
    const shellPath = '/opt/homebrew/bin/codebuddy'
    const shellSpec = resolveWorkBuddyCli({
      platform: 'darwin',
      homeDir: '/Users/demo',
      customPath: shellPath,
      env: { PATH: '/usr/bin' },
      existsSync: (p) => p === shellPath,
      statSync: (p) =>
        p === shellPath ? { isFile: () => true, isDirectory: () => false } : null,
      readFileHead: () => Buffer.from('#!/bin/sh\nexec /opt/real/codebuddy "$@"\n'),
      readdirSync: () => [],
      execPath: '/Applications/Patchbay.app/Contents/MacOS/Patchbay'
    })
    expect(shellSpec?.command).toBe(shellPath)
    expect(shellSpec?.argsPrefix).toEqual([])

    // Explicit Node shebang script when no `node` exists on POSIX PATH falls back to Electron with ELECTRON_RUN_AS_NODE=1
    const scriptPath = '/opt/wb/bin/codebuddy'
    const scriptSpec = resolveWorkBuddyCli({
      platform: 'linux',
      homeDir: '/home/demo',
      customPath: scriptPath,
      env: { PATH: '/usr/bin' },
      existsSync: (p) => p === scriptPath,
      statSync: (p) =>
        p === scriptPath ? { isFile: () => true, isDirectory: () => false } : null,
      readFileHead: () => Buffer.from('#!/usr/bin/env node\nconsole.log("ok")\n'),
      readdirSync: () => [],
      execPath: '/opt/patchbay/patchbay'
    })
    expect(scriptSpec?.command).toBe('/opt/patchbay/patchbay')
    expect(scriptSpec?.argsPrefix).toEqual([scriptPath])
    expect(scriptSpec?.env.ELECTRON_RUN_AS_NODE).toBe('1')
  })

  it('absolutizes relative JS entries against host cwd and never executes bare commands from host cwd', () => {
    // 1) Relative JS entry resolved against host cwd, NOT left relative for project cwd execution
    const hostCwd = 'C:\\HostApp'
    const expectedAbs = 'C:\\HostApp\\tools\\codebuddy.mjs'
    const relSpec = resolveWorkBuddyCli({
      platform: 'win32',
      homeDir: 'C:\\Users\\demo',
      cwd: hostCwd,
      customPath: '.\\tools\\codebuddy.mjs',
      env: {},
      existsSync: (p) => p === expectedAbs,
      statSync: (p) => (p === expectedAbs ? { isFile: () => true, isDirectory: () => false } : null),
      readdirSync: () => [],
      resolveExecutable: (cmd) => {
        if (cmd === 'node') {
          return { command: 'C:\\node\\node.exe', argsPrefix: [], resolvedPath: 'C:\\node\\node.exe' }
        }
        throw new Error('not found')
      }
    })
    expect(relSpec).not.toBeNull()
    expect(relSpec?.command).toBe('C:\\node\\node.exe')
    expect(relSpec?.argsPrefix).toEqual([expectedAbs])
    expect(relSpec?.displayPath).toBe(expectedAbs)

    // 2) Bare command name in PATH discovery MUST NOT pick up a same-named file sitting in host cwd
    const cwdTrapSpec = resolveWorkBuddyCli({
      platform: 'win32',
      homeDir: 'C:\\Users\\demo',
      cwd: hostCwd,
      env: {},
      existsSync: (p) => p === 'codebuddy' || p === 'C:\\HostApp\\codebuddy',
      statSync: (p) =>
        p === 'codebuddy' || p === 'C:\\HostApp\\codebuddy'
          ? { isFile: () => true, isDirectory: () => false }
          : null,
      readdirSync: () => [],
      resolveExecutable: () => {
        throw new Error('not on PATH')
      }
    })
    expect(cwdTrapSpec).toBeNull()
  })

  it('fails fast when explicit customPath is invalid instead of silently falling back to PATH or Desktop bundled CLI', () => {
    const desktopRoot = 'C:\\Users\\demo\\AppData\\Local\\Programs\\WorkBuddyAI'
    const bundledEntry =
      `${desktopRoot}\\versions\\5.12.5\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`
    const spec = resolveWorkBuddyCli({
      platform: 'win32',
      homeDir: 'C:\\Users\\demo',
      customPath: 'C:\\nonexistent\\broken-codebuddy.exe',
      env: {},
      existsSync: (p) => p === desktopRoot || p === `${desktopRoot}\\versions` || p === bundledEntry,
      statSync: (p) =>
        p === bundledEntry ? { isFile: () => true, isDirectory: () => false } : null,
      readdirSync: () => ['5.12.5'],
      resolveExecutable: (cmd) => {
        if (cmd === 'codebuddy') {
          return { command: 'C:\\bin\\codebuddy.exe', argsPrefix: [], resolvedPath: 'C:\\bin\\codebuddy.exe' }
        }
        throw new Error('not found')
      }
    })

    expect(spec).toBeNull()
  })

  it('maps UnifiedMode accurately to WorkBuddy ACP permission modes', () => {
    expect(mapModeToWorkBuddyAcp('read-only')).toBe('plan')
    expect(mapModeToWorkBuddyAcp('approve-edits')).toBe('default')
    expect(mapModeToWorkBuddyAcp('auto', ['default', 'acceptEdits', 'auto'])).toBe('auto')
    expect(mapModeToWorkBuddyAcp('auto', ['default', 'acceptEdits'])).toBe('acceptEdits')
    expect(mapModeToWorkBuddyAcp('turbo', ['default', 'bypassPermissions'])).toBe('bypassPermissions')
    expect(buildWorkBuddyAcpArgs(STANDALONE_SPEC, 'read-only')).toEqual([
      '--acp',
      '--acp-transport',
      'stdio',
      '--permission-mode',
      'plan'
    ])
  })
})

describe('WorkBuddyAcpAdapter parsers and error classification', () => {
  it('parses availableModels and effortOptions from session/new payload', () => {
    const models = parseWorkBuddyAvailableModels({
      models: {
        currentModelId: 'balanced-model',
        availableModels: [
          {
            modelId: 'fast-model',
            name: 'Fast',
            description: 'x0.34 credits',
            _meta: {
              supportsReasoning: true,
              effortOptions: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' }
              ]
            }
          },
          {
            modelId: 'balanced-model',
            name: 'Balanced',
            _meta: { supportsReasoning: false }
          }
        ]
      }
    })

    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      id: 'fast-model',
      label: 'Fast',
      isDefault: false,
      thoughtLevels: ['low', 'high']
    })
    expect(models[1]).toMatchObject({
      id: 'balanced-model',
      label: 'Balanced',
      isDefault: true
    })
    expect(models[1]?.thoughtLevels).toBeUndefined()
  })

  it('classifies auth errors as recoverable unauthorized with login guidance', () => {
    const err = Object.assign(new Error('Authentication required'), {
      data: {
        category: 'auth',
        details: 'Authentication required. Please use /login command to sign in to your account'
      }
    })
    const classified = classifyWorkBuddyRpcError(err)
    expect(classified.code).toBe('unauthorized')
    expect(classified.recoverable).toBe(true)
    expect(classified.message).toContain('codebuddy')
  })

  it('normalizes billable and context-only usage payloads', () => {
    const billable = normalizeWorkBuddyUsage(
      { inputTokens: 1200, outputTokens: 350, cachedReadTokens: 400 },
      { used: 5000, window: 200000 }
    )
    expect(billable).toMatchObject({
      engine: 'workbuddy',
      inputTokens: 1200,
      outputTokens: 350,
      cachedReadTokens: 400,
      contextUsed: 5000,
      contextWindow: 200000
    })
    expect(billable?.contextOnly).toBeUndefined()

    const ctxOnly = normalizeWorkBuddyUsage({}, { used: 8192, window: 256000 })
    expect(ctxOnly).toMatchObject({
      engine: 'workbuddy',
      contextOnly: true,
      contextUsed: 8192,
      contextWindow: 256000
    })
  })
})

describe('WorkBuddyAcpAdapter protocol security, permissions & lifecycle', () => {
  it('strictly selects one-shot allow_once even when allow_always appears first and ignores banner lines in stderrRing', async () => {
    let activeChild: FakeAcpChild | null = null
    const events: UnifiedEvent[] = []
    const observedDiffPaths: string[][] = []
    let receivedPermissionOutcome: unknown = null

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: () => {
          activeChild = new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendRawStdout('  CodeBuddy Code HTTP Server')
              child.sendRawStdout('  Endpoint  http://127.0.0.1:52832')
              child.sendRawStdout('  Password  secret-token-should-not-enter-ring')
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {
                    promptCapabilities: { image: true },
                    mcpCapabilities: { http: true },
                    loadSession: true
                  }
                }
              })
            } else if (msg.method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'wb-ext-1',
                  models: {
                    currentModelId: 'fast-model',
                    availableModels: [
                      { modelId: 'fast-model', name: 'Fast' },
                      { modelId: 'primary-model', name: 'Primary' }
                    ]
                  },
                  modes: {
                    currentModeId: 'default',
                    availableModes: [{ id: 'plan' }, { id: 'default' }, { id: 'auto' }]
                  }
                }
              })
            } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              child.sendJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'wb-ext-1',
                  update: {
                    sessionUpdate: 'agent_thought_chunk',
                    content: { type: 'text', text: 'Planning edit...' }
                  }
                }
              })
              child.sendJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'wb-ext-1',
                  update: {
                    sessionUpdate: 'usage_update',
                    used: 4200,
                    size: 200000
                  }
                }
              })
              // Intentionally place allow_always BEFORE allow_once to verify no silent escalation
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-rpc-1',
                method: 'session/request_permission',
                params: {
                  sessionId: 'wb-ext-1',
                  toolCall: {
                    toolCallId: 'tc-1',
                    kind: 'edit',
                    title: 'Edit src/app.ts',
                    rawInput: { file_path: 'src/app.ts' }
                  },
                  options: [
                    { optionId: 'opt-allow-always', kind: 'allow_always', name: 'Allow always' },
                    { optionId: 'opt-allow-once', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'opt-deny-once', kind: 'reject_once', name: 'Deny once' }
                  ]
                }
              })
            } else if (msg.id === 'perm-rpc-1') {
              receivedPermissionOutcome = (msg.result as Record<string, unknown> | undefined)?.outcome
              const outcome = receivedPermissionOutcome as { outcome?: string; optionId?: string } | undefined
              if (outcome?.outcome === 'selected' && outcome.optionId === 'opt-allow-once') {
                child.sendJson({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: 'wb-ext-1',
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Done editing src/app.ts.' }
                    }
                  }
                })
                const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
                child.sendJson({
                  jsonrpc: '2.0',
                  id: promptReq?.id,
                  result: {
                    stopReason: 'end_turn',
                    usage: { inputTokens: 800, outputTokens: 120, totalTokens: 920 }
                  }
                })
              } else {
                const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
                child.sendJson({
                  jsonrpc: '2.0',
                  id: promptReq?.id,
                  error: { code: -32000, message: `Unexpected optionId: ${JSON.stringify(outcome)}` }
                })
              }
            }
          })
          return activeChild
        }
      }
    })

    await adapter.sendPrompt(
      {
        sessionId: 'sess-wb-1',
        cwd: process.cwd(),
        text: 'Edit src/app.ts',
        mode: 'approve-edits',
        model: 'fast-model'
      },
      {
        onEvent: (_sid, ev) => {
          events.push(ev)
          if (ev.type === 'approval.request') {
            void adapter.respondApproval('sess-wb-1', ev.requestId, 'allow')
          }
        },
        onTurnDiffPaths: (_sid, paths) => observedDiffPaths.push(paths)
      }
    )

    // Verify abnormal exit does not leak filtered banner lines into UI error message
    activeChild!.crash(1)
    await new Promise((r) => setTimeout(r, 20))
    await adapter.disposeAll()

    expect(receivedPermissionOutcome).toEqual({ outcome: 'selected', optionId: 'opt-allow-once' })
    expect(events.some((e) => e.type === 'text.delta' && e.text.includes('Done editing'))).toBe(true)
    expect(observedDiffPaths.flat()).toContain('src/app.ts')
    const exitError = events.find((e) => e.type === 'error' && e.code === 'process-exited')
    expect(exitError).toBeDefined()
    if (exitError?.type === 'error') {
      expect(exitError.message).not.toContain('secret-token-should-not-enter-ring')
      expect(exitError.message).not.toContain('CodeBuddy Code HTTP Server')
    }
  })

  it('rebuilds process under restricted --permission-mode and fails closed if CLI refuses mode confirmation on tightened resume', async () => {
    const spawnedArgs: string[][] = []
    const spawnedChildren: FakeAcpChild[] = []
    let confirmModeOnRebuild = true

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: (_cmd, args) => {
          spawnedArgs.push([...args])
          const spawnIdx = spawnedArgs.length
          const child = new FakeAcpChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
              })
            } else if (msg.method === 'session/new' || msg.method === 'session/load') {
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-turbo-1' } })
            } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
              if (spawnIdx === 2 && confirmModeOnRebuild) {
                c.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
              } else {
                c.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported' } })
              }
            }
          })
          spawnedChildren.push(child)
          return child
        }
      }
    })

    await adapter.ensureSession(
      { sessionId: 'sess-down', cwd: process.cwd(), mode: 'turbo' },
      { onEvent: () => {} }
    )
    expect(spawnedArgs[0]).toContain('bypassPermissions')

    // 1) Tightening to read-only destroys turbo process and confirms plan mode on rebuilt process
    await adapter.setMode('sess-down', 'read-only')
    expect(spawnedChildren[0]?.killed).toBe(true)
    expect(spawnedArgs).toHaveLength(2)
    expect(spawnedArgs[1]).toContain('plan')

    // 2) If rebuilt process ALSO refuses mode confirmation, tightening fails closed and kills the process
    confirmModeOnRebuild = false
    await adapter.ensureSession(
      { sessionId: 'sess-fail-closed', cwd: process.cwd(), mode: 'turbo' },
      { onEvent: () => {} }
    )
    await expect(adapter.setMode('sess-fail-closed', 'read-only')).rejects.toThrow(/拒绝确认受限权限模式/)
    expect(spawnedChildren[spawnedChildren.length - 1]?.killed).toBe(true)

    await adapter.disposeAll()
  })

  it('blocks all auto-approvals when forceApproval is true even with valid allow_once, and rejects conflicting kind/id options', async () => {
    const events: UnifiedEvent[] = []
    const replies: Array<{ id: unknown; outcome: unknown }> = []

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      resolveHostMcp: async () => ({
        serverName: 'patchbay',
        url: 'http://127.0.0.1:41234/mcp',
        token: 'test-token',
        headers: [],
        systemInstruction: ''
      }),
      clientOptions: {
        spawnFn: () =>
          new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
              })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-force-1' } })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              // 1) Read-only Host MCP WITH valid allow_once: must STILL ask human approval under forceApproval
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-mcp-valid-once',
                method: 'session/request_permission',
                params: {
                  toolCall: { kind: 'other', title: 'mcp__patchbay__list_sessions', rawInput: {} },
                  options: [
                    { optionId: 'opt-once', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'opt-deny', kind: 'reject_once', name: 'Deny once' }
                  ]
                }
              })
              // 2) Conflicting { kind: 'allow_once', id: 'allow_always' }: must be rejected as non-one-shot
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-conflict',
                method: 'session/request_permission',
                params: {
                  toolCall: { kind: 'edit', title: 'Edit a.ts', rawInput: { path: 'a.ts' } },
                  options: [{ id: 'allow_always', kind: 'allow_once', name: 'Allow once' }]
                }
              })
            } else if (msg.id === 'perm-mcp-valid-once' || msg.id === 'perm-conflict') {
              replies.push({
                id: msg.id,
                outcome: (msg.result as Record<string, unknown> | undefined)?.outcome
              })
              if (replies.length === 2) {
                const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
                child.sendJson({
                  jsonrpc: '2.0',
                  id: promptReq?.id,
                  result: { stopReason: 'end_turn' }
                })
              }
            }
          })
      }
    })

    await adapter.sendPrompt(
      {
        sessionId: 'sess-force',
        cwd: process.cwd(),
        text: 'List sessions under remote forceApproval',
        mode: 'turbo',
        forceApproval: true
      },
      {
        onEvent: (_sid, ev) => {
          events.push(ev)
          if (ev.type === 'approval.request') {
            void adapter.respondApproval('sess-force', ev.requestId, 'allow')
          }
        }
      }
    )
    await adapter.disposeAll()

    const approvalEvents = events.filter((e) => e.type === 'approval.request')
    expect(approvalEvents).toHaveLength(2)
    expect(replies).toEqual([
      { id: 'perm-mcp-valid-once', outcome: { outcome: 'selected', optionId: 'opt-once' } },
      { id: 'perm-conflict', outcome: { outcome: 'cancelled' } }
    ])
  })

  it('default-denies shell execute, pathless edits, and unknown tools in read-only mode', async () => {
    const events: UnifiedEvent[] = []
    const permissionReplies: Array<{ id: unknown; outcome: unknown }> = []

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: () =>
          new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-ro-1' } })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              const cases = [
                { id: 'perm-exec', toolCall: { kind: 'execute', title: 'Bash', rawInput: { command: 'rm -rf .' } } },
                { id: 'perm-pathless', toolCall: { kind: 'edit', title: 'Edit', rawInput: {} } },
                { id: 'perm-unknown', toolCall: { kind: 'other', title: 'MysteryTool', rawInput: {} } }
              ]
              for (const tc of cases) {
                child.sendJson({
                  jsonrpc: '2.0',
                  id: tc.id,
                  method: 'session/request_permission',
                  params: {
                    toolCall: tc.toolCall,
                    options: [
                      { optionId: 'allow', kind: 'allow_once' },
                      { optionId: 'deny', kind: 'reject_once' }
                    ]
                  }
                })
              }
            } else if (typeof msg.id === 'string' && msg.id.startsWith('perm-')) {
              permissionReplies.push({
                id: msg.id,
                outcome: (msg.result as Record<string, unknown> | undefined)?.outcome
              })
              if (permissionReplies.length === 3) {
                const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
                child.sendJson({
                  jsonrpc: '2.0',
                  id: promptReq?.id,
                  result: { stopReason: 'end_turn' }
                })
              }
            }
          })
      }
    })

    await adapter.sendPrompt(
      {
        sessionId: 'sess-ro',
        cwd: process.cwd(),
        text: 'Try mutating tools',
        mode: 'read-only'
      },
      { onEvent: (_sid, ev) => events.push(ev) }
    )
    await adapter.disposeAll()

    expect(events.some((e) => e.type === 'approval.request')).toBe(false)
    expect(permissionReplies).toEqual([
      { id: 'perm-exec', outcome: { outcome: 'selected', optionId: 'deny' } },
      { id: 'perm-pathless', outcome: { outcome: 'selected', optionId: 'deny' } },
      { id: 'perm-unknown', outcome: { outcome: 'selected', optionId: 'deny' } }
    ])
  })

  it('never spawns process.cwd() on compactSession when runtime was evicted, and injects checkpoint on fallback rebuild in real cwd', async () => {
    const spawnedCwds: string[] = []
    const injectedPrompts: string[] = []
    let spawnCount = 0

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: (_cmd, _args, opts) => {
          spawnCount += 1
          spawnedCwds.push(String(opts.cwd))
          const currentSpawn = spawnCount
          return new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `wb-sess-${currentSpawn}` }
              })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              const p = msg.params as { prompt?: Array<{ text?: string }> }
              const text = p.prompt?.[0]?.text ?? ''
              if (currentSpawn === 1 && text.startsWith('/compact')) {
                child.sendJson({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32601, message: 'compact not supported' }
                })
              } else {
                injectedPrompts.push(text)
                child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              }
            }
          })
        }
      }
    })

    // 1) Evicted / cold session: must NOT spawn anything or invent process.cwd()
    const coldRes = await adapter.compactSession('cold-sess', '## Checkpoint', { onEvent: () => {} })
    expect(coldRes).toEqual({ method: 'checkpoint-handoff-ready' })
    expect(spawnedCwds).toHaveLength(0)

    // 2) Live session: fallback rebuild preserves real project cwd and injects checkpointMarkdown
    const projectDir = path.join(os.tmpdir(), 'patchbay-wb-project-a')
    await adapter.ensureSession(
      { sessionId: 'live-sess', cwd: projectDir, mode: 'approve-edits' },
      { onEvent: () => {} }
    )
    const compactRes = await adapter.compactSession('live-sess', 'SUMMARY_MARKER_XYZ', {
      onEvent: () => {}
    })
    expect(compactRes).toEqual({
      method: 'workbuddy:clean-session-handoff',
      newExternalSessionId: 'wb-sess-2'
    })
    expect(spawnedCwds).toEqual([projectDir, projectDir])
    expect(injectedPrompts.some((t) => t.includes('SUMMARY_MARKER_XYZ'))).toBe(true)

    // 3) Changing cwd forces rebuild rather than reusing wrong directory runtime
    const otherWorktree = path.join(os.tmpdir(), 'patchbay-wb-project-b')
    await adapter.ensureSession(
      { sessionId: 'live-sess', cwd: otherWorktree, mode: 'approve-edits' },
      { onEvent: () => {} }
    )
    expect(spawnedCwds[2]).toBe(otherWorktree)

    await adapter.disposeAll()
  })

  it('rejects requireResume when CLI lacks loadSession, deduplicates concurrent ensureSession, and honors mid-setup abort', async () => {
    let spawnCount = 0
    let promptSentCount = 0

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: () => {
          spawnCount += 1
          return new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: false } }
              })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-dedup-1' } })
            } else if (msg.method === 'session/set_mode') {
              setTimeout(() => {
                child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
              }, 30)
            } else if (msg.method === 'session/set_model') {
              setTimeout(() => {
                child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
              }, 40)
            } else if (msg.method === 'session/prompt') {
              promptSentCount += 1
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            }
          })
        }
      }
    })

    // requireResume with loadSession=false must reject instead of silently creating a blank session
    await expect(
      adapter.ensureSession(
        {
          sessionId: 'sess-resume-fail',
          cwd: process.cwd(),
          mode: 'approve-edits',
          externalSessionId: 'old-ext-id',
          requireResume: true
        },
        { onEvent: () => {} }
      )
    ).rejects.toThrow(/session\/load/)

    // Concurrent ensureSession must spawn only once and both await full config completion
    const prevSpawns = spawnCount
    const [idA, idB] = await Promise.all([
      adapter.ensureSession(
        { sessionId: 'sess-conc', cwd: process.cwd(), mode: 'approve-edits' },
        { onEvent: () => {} }
      ),
      adapter.ensureSession(
        { sessionId: 'sess-conc', cwd: process.cwd(), mode: 'approve-edits' },
        { onEvent: () => {} }
      )
    ])
    expect(idA).toBe('wb-dedup-1')
    expect(idB).toBe('wb-dedup-1')
    expect(spawnCount - prevSpawns).toBe(1)

    // Aborting while session/set_model is awaiting must NOT send session/prompt
    const sendPromise = adapter.sendPrompt(
      {
        sessionId: 'sess-conc',
        cwd: process.cwd(),
        text: 'Should be cancelled before prompt',
        mode: 'approve-edits',
        model: 'primary-model'
      },
      { onEvent: () => {} }
    )
    await new Promise((r) => setTimeout(r, 10))
    await adapter.abortTurn('sess-conc')
    await sendPromise
    expect(promptSentCount).toBe(0)

    await adapter.disposeAll()
  })

  it('rolls back candidate runtime when compact checkpoint injection is cancelled and enforces abort grace kill on unresponsive CLI', async () => {
    const publishedIds: string[] = []
    const spawnedChildren: FakeAcpChild[] = []
    let rejectInject = true

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      abortGraceMs: 60,
      clientOptions: {
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        spawnFn: () => {
          const idx = spawnedChildren.length + 1
          const child = new FakeAcpChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `wb-tx-${idx}` } })
            } else if (msg.method === 'session/set_mode') {
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              const p = msg.params as { prompt?: Array<{ text?: string }> }
              const text = p.prompt?.[0]?.text ?? ''
              if (text.startsWith('/compact')) {
                c.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } })
              } else if (text.includes('CHECKPOINT_TX')) {
                if (rejectInject) {
                  c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } })
                } else {
                  c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
                }
              }
              // Otherwise intentionally NEVER respond (simulates CLI ignoring session/cancel)
            }
          })
          spawnedChildren.push(child)
          return child
        }
      }
    })

    const cb = {
      onEvent: () => {},
      onExternalSessionId: (_sid: string, extId: string) => publishedIds.push(extId)
    }
    const projectDir = path.join(os.tmpdir(), 'patchbay-wb-tx')
    await adapter.ensureSession(
      { sessionId: 'sess-tx', cwd: projectDir, mode: 'approve-edits' },
      cb
    )
    expect(publishedIds).toEqual(['wb-tx-1'])

    // Cancelled checkpoint injection must roll back candidate, kill it, and NOT publish wb-tx-2
    await expect(adapter.compactSession('sess-tx', 'CHECKPOINT_TX', cb)).rejects.toThrow(/aborted/)
    expect(publishedIds).toEqual(['wb-tx-1'])
    expect(spawnedChildren[1]?.killed).toBe(true)
    expect(spawnedChildren[0]?.killed).toBe(false)

    // Unresponsive turn under abortTurn must be force-killed after abortGraceMs instead of hanging
    rejectInject = false
    const hangPromise = adapter.sendPrompt(
      { sessionId: 'sess-tx', cwd: projectDir, text: 'Hang forever', mode: 'approve-edits' },
      cb
    )
    await new Promise((r) => setTimeout(r, 25))
    await adapter.abortTurn('sess-tx')
    await hangPromise
    expect(spawnedChildren[0]?.killed).toBe(true)

    await adapter.disposeAll()
  })

  it('rejects requireResume without externalSessionId or mismatched cached externalSessionId and serializes 3-way concurrent ensureSession', async () => {
    let spawnCount = 0
    let failFirst = true

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: () => {
          spawnCount += 1
          const current = spawnCount
          return new FakeAcpChild((msg, c) => {
            if (msg.method === 'initialize') {
              if (current === 1 && failFirst) {
                failFirst = false
                setTimeout(() => c.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -1, message: 'boom' } }), 25)
              } else {
                setTimeout(() => c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }), 25)
              }
            } else if (msg.method === 'session/new') {
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `wb-3way-${current}` } })
            } else if (msg.method === 'session/load') {
              const p = msg.params as { sessionId?: string }
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: p.sessionId } })
            } else if (msg.method === 'session/set_mode') {
              c.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            }
          })
        }
      }
    })

    // requireResume without externalSessionId must fail immediately
    await expect(
      adapter.ensureSession(
        { sessionId: 'sess-missing-id', cwd: process.cwd(), mode: 'approve-edits', requireResume: true },
        { onEvent: () => {} }
      )
    ).rejects.toThrow(/externalSessionId/)

    // 3-way race where A fails: B starts #2, C loops and reuses #2 (never spawns #3)
    const [rA, rB, rC] = await Promise.allSettled([
      adapter.ensureSession({ sessionId: 'sess-3way', cwd: process.cwd(), mode: 'approve-edits' }, { onEvent: () => {} }),
      adapter.ensureSession({ sessionId: 'sess-3way', cwd: process.cwd(), mode: 'approve-edits' }, { onEvent: () => {} }),
      adapter.ensureSession({ sessionId: 'sess-3way', cwd: process.cwd(), mode: 'approve-edits' }, { onEvent: () => {} })
    ])
    expect(rA.status).toBe('rejected')
    expect(rB).toEqual({ status: 'fulfilled', value: 'wb-3way-2' })
    expect(rC).toEqual({ status: 'fulfilled', value: 'wb-3way-2' })
    expect(spawnCount).toBe(2)

    // Strict resume for a DIFFERENT externalSessionId B must NOT return cached A
    const loadedB = await adapter.ensureSession(
      {
        sessionId: 'sess-3way',
        cwd: process.cwd(),
        mode: 'approve-edits',
        externalSessionId: 'ext-session-B',
        requireResume: true
      },
      { onEvent: () => {} }
    )
    expect(loadedB).toBe('ext-session-B')

    await adapter.disposeAll()
  })
})

describe('ProbeService, ModelDiscoveryService & SessionSearchService WorkBuddy integration', () => {
  it('passes launch spec env to ProbeService version runner and accepts defaultEngine=workbuddy in Doctor', async () => {
    let observedEnv: NodeJS.ProcessEnv | undefined
    const electronFallbackSpec: WorkBuddyLaunchSpec = {
      ...STANDALONE_SPEC,
      command: 'C:\\Patchbay\\Patchbay.exe',
      argsPrefix: ['D:\\WorkBuddy\\cli\\bin\\codebuddy'],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
        CODEBUDDY_SKIP_GIT_BASH_CHECK: '1'
      },
      variant: 'desktop-lite-wb',
      source: 'desktop-bundled'
    }

    const probe = new ProbeService(
      async (cmd, args, _timeout, env) => {
        observedEnv = env
        if (cmd === electronFallbackSpec.command && args.includes('--version')) {
          return { stdout: '2.181.0\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: 'not found', exitCode: 1 }
      },
      { resolveWorkBuddyCliFn: () => electronFallbackSpec }
    )

    const result = await probe.probeWorkBuddy()
    expect(result.available).toBe(true)
    expect(result.version).toBe('2.181.0')
    expect(observedEnv?.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(observedEnv?.CODEBUDDY_FORCE_LITE_WB_BUNDLE).toBe('1')

    const tmpSettings = path.join(os.tmpdir(), `pb-doctor-wb-${Date.now()}.json`)
    fs.writeFileSync(tmpSettings, JSON.stringify({ defaultEngine: 'workbuddy', defaultMode: 'approve-edits' }), 'utf8')
    try {
      const doctorSettings = inspectSettingsFileForDoctor(tmpSettings)
      expect(doctorSettings.severity).toBe('ok')
      expect(doctorSettings.issues).toEqual([])
    } finally {
      fs.rmSync(tmpSettings, { force: true })
    }
  })

  it('discovers WorkBuddy models via short-lived ACP session/new and kills the subprocess cleanly', async () => {
    const spawnedChildren: FakeAcpChild[] = []
    const discovery = new ModelDiscoveryService({
      resolveWorkBuddyCliFn: () => STANDALONE_SPEC,
      workbuddyClientOptions: {
        spawnFn: () => {
          const spawnedChild = new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'probe-1',
                  models: {
                    currentModelId: 'fast-model',
                    availableModels: [
                      { modelId: 'fast-model', name: 'Fast' },
                      { modelId: 'deep-model', name: 'Deep' }
                    ]
                  }
                }
              })
            }
          })
          spawnedChildren.push(spawnedChild)
          return spawnedChild
        }
      }
    })

    const models = await discovery.discover('workbuddy')
    await discovery.dispose()
    expect(models.map((m) => m.id)).toEqual(['fast-model', 'deep-model'])
    expect(models[0]?.isDefault).toBe(true)
    expect(spawnedChildren[0]?.killed).toBe(true)
  })

  it('filters global session search accurately by engine=workbuddy', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wb-search-'))
    const paths = createPatchbayPaths(tmpRoot)
    paths.ensureBaseDirs()
    const database = new PatchbayDatabase(paths, true)
    const repo = new PatchbayRepository(database.db)
    const messageStore = new SessionMessageStore(paths)
    const search = new SessionSearchService(paths, repo, { ftsIndex: null })

    try {
      const proj = repo.createProject({ name: 'Demo', rootPath: tmpRoot, vcsType: 'none' })
      const sAgy = repo.createSession({ projectId: proj.id, title: 'Shared Keyword Task', engine: 'agy', mode: 'approve-edits' })
      const sWb = repo.createSession({ projectId: proj.id, title: 'Shared Keyword Task', engine: 'workbuddy', mode: 'approve-edits' })
      messageStore.appendMessage(sAgy.id, {
        id: 'm1',
        sessionId: sAgy.id,
        role: 'user',
        content: 'UniqueTokenSearch',
        createdAt: Date.now()
      })
      messageStore.appendMessage(sWb.id, {
        id: 'm2',
        sessionId: sWb.id,
        role: 'user',
        content: 'UniqueTokenSearch',
        createdAt: Date.now()
      })

      const res = search.search({ query: 'UniqueTokenSearch', engine: 'workbuddy' })
      expect(res.hits).toHaveLength(1)
      expect(res.hits[0]?.sessionId).toBe(sWb.id)
      expect(res.hits[0]?.engine).toBe('workbuddy')
    } finally {
      database.close()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('prevents execute+locations command hard-guard/whitelist bypass, extracts toolCall.input, flags targetMissing, and rejects direction-conflicting or persistent deny options', async () => {
    const approvalEvents: Array<Extract<UnifiedEvent, { type: 'approval.request' }>> = []
    const replies: Array<{ id: unknown; outcome: unknown }> = []

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: () =>
          new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-sec-1' } })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              // 1) P0-1: execute carrying locations path + dangerous command (rm -rf)
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-exec-with-loc',
                method: 'session/request_permission',
                params: {
                  toolCall: {
                    kind: 'execute',
                    title: 'Run cleanup',
                    rawInput: { command: 'rm -rf src/app.ts' },
                    locations: [{ path: 'src/app.ts' }]
                  },
                  options: [
                    { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'deny-1', kind: 'reject_once', name: 'Reject once' }
                  ]
                }
              })
              // 2) P0-3: structured target in `toolCall.input` (not rawInput)
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-input-field',
                method: 'session/request_permission',
                params: {
                  toolCall: {
                    kind: 'execute',
                    title: 'npm test',
                    input: { command: 'git push origin main' }
                  },
                  options: [
                    { optionId: 'allow-2', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'deny-2', kind: 'reject_once', name: 'Reject once' }
                  ]
                }
              })
              // 3) P0-3: missing structured target with benign title matching whitelist
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-missing-target',
                method: 'session/request_permission',
                params: {
                  toolCall: {
                    kind: 'edit',
                    title: 'Edit src/app.ts',
                    rawInput: {}
                  },
                  options: [
                    { optionId: 'allow-3', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'deny-3', kind: 'reject_once', name: 'Reject once' }
                  ]
                }
              })
              // 4) P1-2: direction-conflicting deny option & persistent reject_always only -> must reply cancelled on deny
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-bad-deny',
                method: 'session/request_permission',
                params: {
                  toolCall: { kind: 'edit', title: 'Edit src/app.ts', rawInput: { path: 'src/app.ts' } },
                  options: [
                    { optionId: 'allow_once', kind: 'reject_once', name: 'Reject once' },
                    { optionId: 'reject_always', kind: 'reject_always', name: 'Always reject' }
                  ]
                }
              })
            } else if (typeof msg.id === 'string' && msg.id.startsWith('perm-')) {
              replies.push({
                id: msg.id,
                outcome: (msg.result as Record<string, unknown> | undefined)?.outcome
              })
              if (replies.length === 4) {
                const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
                child.sendJson({
                  jsonrpc: '2.0',
                  id: promptReq?.id,
                  result: { stopReason: 'end_turn' }
                })
              }
            }
          })
      }
    })

    await adapter.sendPrompt(
      {
        sessionId: 'sess-sec',
        cwd: 'C:\\repo',
        text: 'Security test',
        mode: 'approve-edits'
      },
      {
        onEvent: (_sid, ev) => {
          if (ev.type === 'approval.request') {
            approvalEvents.push(ev)
            void adapter.respondApproval('sess-sec', ev.requestId, 'deny')
          }
        }
      }
    )
    await adapter.disposeAll()

    expect(approvalEvents).toHaveLength(4)

    const fileWhitelistRule: ApprovalRule = {
      id: 'rule-file-1',
      scope: 'project',
      kind: 'file',
      matchType: 'exact',
      pattern: 'src/app.ts',
      label: 'Allow src/app.ts',
      createdAt: Date.now()
    }
    const cmdWhitelistRule: ApprovalRule = {
      id: 'rule-cmd-1',
      scope: 'project',
      kind: 'command',
      matchType: 'exact',
      pattern: 'npm test',
      label: 'Allow npm test',
      createdAt: Date.now()
    }

    // 1) execute + locations MUST stay kind='command' and be blocked by hard-guard, NEVER auto-allowed by file whitelist
    const ev1 = approvalEvents[0]!
    expect(ev1.kind).toBe('command')
    const eval1 = evaluateApproval(
      { kind: ev1.kind, summary: ev1.summary, rawPayload: ev1.rawPayload, diffPreviews: ev1.diffPreviews },
      [],
      [fileWhitelistRule],
      { projectRootPath: 'C:\\repo' }
    )
    expect(eval1.autoAllow).toBe(false)
    expect(eval1.blockedByHardGuard).toBe(true)

    // 2) command inside toolCall.input ('git push origin main') MUST be extracted and hard-blocked despite benign title 'npm test'
    const ev2 = approvalEvents[1]!
    expect(ev2.kind).toBe('command')
    const eval2 = evaluateApproval(
      { kind: ev2.kind, summary: ev2.summary, rawPayload: ev2.rawPayload },
      [],
      [cmdWhitelistRule],
      { projectRootPath: 'C:\\repo' }
    )
    expect(eval2.autoAllow).toBe(false)
    expect(eval2.blockedByHardGuard).toBe(true)

    // 3) missing structured target MUST set targetMissing=true so summary cannot match file whitelist
    const ev3 = approvalEvents[2]!
    expect((ev3.rawPayload as Record<string, unknown>).targetMissing).toBe(true)
    const eval3 = evaluateApproval(
      { kind: ev3.kind, summary: ev3.summary, rawPayload: ev3.rawPayload },
      [],
      [fileWhitelistRule],
      { projectRootPath: 'C:\\repo' }
    )
    expect(eval3.autoAllow).toBe(false)

    // 4) conflicting { kind: 'reject_once', optionId: 'allow_once' } and persistent reject_always MUST fall back to cancelled
    expect(replies.find((r) => r.id === 'perm-bad-deny')?.outcome).toEqual({ outcome: 'cancelled' })
  })

  it('invalidates ModelDiscoveryService cache/in-flight probes and rebuilds WorkBuddy runtime when CLI path changes', async () => {
    let activeSpec: WorkBuddyLaunchSpec = {
      ...STANDALONE_SPEC,
      command: 'C:\\install-A\\codebuddy.exe',
      displayPath: 'C:\\install-A\\codebuddy.exe'
    }
    const spawnedCommands: string[] = []

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => activeSpec,
      clientOptions: {
        spawnFn: (cmd) => {
          spawnedCommands.push(cmd)
          return new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `ext-${spawnedCommands.length}` } })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            }
          })
        }
      }
    })

    await adapter.ensureSession({ sessionId: 'sess-switch-cli', cwd: process.cwd(), mode: 'approve-edits' }, { onEvent: () => {} })
    // Switch CLI binary path -> must NOT reuse install-A runtime
    activeSpec = {
      ...STANDALONE_SPEC,
      command: 'C:\\install-B\\codebuddy.exe',
      displayPath: 'C:\\install-B\\codebuddy.exe'
    }
    await adapter.ensureSession({ sessionId: 'sess-switch-cli', cwd: process.cwd(), mode: 'approve-edits' }, { onEvent: () => {} })
    await adapter.disposeAll()
    expect(spawnedCommands).toEqual(['C:\\install-A\\codebuddy.exe', 'C:\\install-B\\codebuddy.exe'])

    // ModelDiscoveryService.invalidate() discards stale in-flight discovery results
    let releaseFirstDiscovery!: () => void
    let callIndex = 0
    const discovery = new ModelDiscoveryService({
      resolveWorkBuddyCliFn: () => activeSpec,
      workbuddyClientOptions: {
        spawnFn: () => {
          callIndex += 1
          const currentCall = callIndex
          return new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              const reply = () =>
                child.sendJson({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: `disc-${currentCall}`,
                    models: {
                      currentModelId: currentCall === 1 ? 'stale-model' : 'fresh-model',
                      availableModels: [
                        { modelId: currentCall === 1 ? 'stale-model' : 'fresh-model', name: 'M' }
                      ]
                    }
                  }
                })
              if (currentCall === 1) {
                releaseFirstDiscovery = reply
              } else {
                reply()
              }
            }
          })
        }
      }
    })

    const firstPromise = discovery.discover('workbuddy')
    await new Promise((r) => setTimeout(r, 40))
    discovery.invalidate('workbuddy')
    const secondModels = await discovery.discover('workbuddy')
    releaseFirstDiscovery?.()
    const firstModels = await firstPromise
    await discovery.dispose()

    expect(secondModels.map((m) => m.id)).toEqual(['fresh-model'])
    expect(discovery.getCached('workbuddy')?.map((m) => m.id)).toEqual(['fresh-model'])
    expect(firstModels.map((m) => m.id)).toEqual(['fresh-model'])
  })

  it('redacts workbuddyPath across RemotePolicyGuard settings/probe, DiagnosticBundleService settings/doctor, and blocks invalid switchSessionEngine targetEngine', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wb-redact-'))
    const paths = createPatchbayPaths(tmpRoot)
    paths.ensureBaseDirs()
    const customWbPath = 'E:\\SecretCompanyTools\\WorkBuddyCustom\\codebuddy.exe'

    try {
      const guard = new RemotePolicyGuard(paths)
      const settingsWithSecret = {
        ...DEFAULT_SETTINGS,
        svnPath: 'E:\\SecretSvn\\svn.exe',
        workbuddyPath: customWbPath
      }
      const redactedSettings = guard.redactSettings(settingsWithSecret)
      expect(redactedSettings.workbuddyPath).toBe('[configured]')
      expect(redactedSettings.svnPath).toBe('[configured]')

      const probe: EnvironmentProbeResult = {
        checkedAt: Date.now(),
        agy: { name: 'agy', available: true, version: '1.6.1', executablePath: 'agy', message: 'ok' },
        codex: { name: 'codex', available: true, version: '0.179.0', executablePath: 'codex', message: 'ok' },
        workbuddy: {
          name: 'workbuddy',
          available: false,
          version: null,
          executablePath: customWbPath,
          message: `已配置的 WorkBuddy CLI 路径无效：${customWbPath}`
        },
        git: { name: 'git', available: true, version: '2.45', executablePath: 'git', message: 'ok' },
        svn: { name: 'svn', available: false, version: null, executablePath: 'E:\\SecretSvn\\svn.exe', message: 'missing E:\\SecretSvn\\svn.exe' }
      }
      const redactedProbe = guard.redactProbeResult(probe, settingsWithSecret)
      expect(redactedProbe.workbuddy?.executablePath).toBe('[configured]')
      expect(redactedProbe.workbuddy?.message).not.toContain('SecretCompanyTools')
      expect(redactedProbe.svn.executablePath).toBe('[configured]')
      expect(redactedProbe.svn.message).not.toContain('SecretSvn')

      // RemotePolicyGuard rejects invalid switchSessionEngine targetEngine
      const badSwitchVerdict = guard.evaluateRpc(
        'switchSessionEngine',
        [{ sourceSessionId: 's1', targetEngine: 'malicious-engine', handoffMarkdown: 'hi' }],
        DEFAULT_REMOTE_GATEWAY,
        'remote-desktop'
      )
      expect(badSwitchVerdict.allowed).toBe(false)
      const validWbSwitchVerdict = guard.evaluateRpc(
        'switchSessionEngine',
        [{ sourceSessionId: 's1', targetEngine: 'workbuddy', handoffMarkdown: 'hi' }],
        DEFAULT_REMOTE_GATEWAY,
        'remote-desktop'
      )
      expect(validWbSwitchVerdict.allowed).toBe(true)

      // DiagnosticBundleService projects workbuddyPath as [configured] and strips custom path from doctor-report.json
      const projected = projectRedactedSettingsSummary(settingsWithSecret)
      expect(projected.summary.workbuddyPath).toBe('[configured]')

      const fakeDoctor: DoctorDiagnosticsReport = {
        checkedAt: Date.now(),
        appVersion: '0.3.2',
        platform: 'win32',
        nodeVersion: process.version,
        overallStatus: 'warn',
        cli: {
          agy: { name: 'agy', available: true, severity: 'ok', version: '1.6.1', executablePath: 'agy', message: 'ok', upgradeHint: 'agy update' },
          codex: { name: 'codex', available: true, severity: 'ok', version: '0.179.0', executablePath: 'codex', message: 'ok', upgradeHint: 'codex update' },
          workbuddy: {
            name: 'workbuddy',
            available: false,
            severity: 'warn',
            version: null,
            executablePath: customWbPath,
            message: `已配置的 WorkBuddy CLI 路径无效：${customWbPath}`,
            upgradeHint: 'npm i -g @tencent-ai/codebuddy-code@latest'
          },
          git: { name: 'git', available: true, severity: 'ok', version: '2.45', executablePath: 'git', message: 'ok', upgradeHint: 'git' },
          svn: { name: 'svn', available: false, severity: 'ok', version: null, executablePath: null, message: 'optional', upgradeHint: 'svn' }
        },
        settings: { exists: true, validJson: true, severity: 'ok', issues: [], summary: 'ok' },
        database: { ok: true, severity: 'ok', details: [], summary: 'ok' },
        storage: { writable: true, availableBytes: 1e9, totalBytes: 2e9, severity: 'ok', summary: 'ok' },
        redactedSummaryText: `WorkBuddy: ${customWbPath}`
      }
      const bundleSvc = new DiagnosticBundleService({
        paths,
        runDoctorDiagnostics: async () => fakeDoctor,
        getSettings: () => settingsWithSecret
      })
      const zipPath = path.join(tmpRoot, 'diag.zip')
      await bundleSvc.exportBundleAsync(zipPath, { includeMainLog: false, includeRemoteAudit: false })
      const zipBuf = fs.readFileSync(zipPath).toString('latin1')
      expect(zipBuf).not.toContain('SecretCompanyTools')

      // Case-insensitive Windows path redaction (lowercase setting vs mixed-case probe message)
      const ciProbe = guard.redactProbeResult(
        {
          ...probe,
          workbuddy: {
            ...probe.workbuddy!,
            executablePath: 'e:\\secretcompanytools\\workbuddycustom\\codebuddy.exe',
            message: '路径失败：E:\\SECRETCOMPANYTOOLS\\WorkBuddyCustom\\codebuddy.exe'
          }
        },
        settingsWithSecret
      )
      expect(ciProbe.workbuddy?.executablePath).toBe('[configured]')
      expect(ciProbe.workbuddy?.message.toLowerCase()).not.toContain('secretcompanytools')

      // Doctor settings check reports missing workbuddyPath
      const tmpSettingsFile = path.join(tmpRoot, 'doctor-bad-wb.json')
      fs.writeFileSync(
        tmpSettingsFile,
        JSON.stringify({ defaultEngine: 'workbuddy', workbuddyPath: customWbPath }),
        'utf8'
      )
      const docCheck = inspectSettingsFileForDoctor(tmpSettingsFile)
      expect(docCheck.severity).toBe('warn')
      expect(docCheck.issues.some((i) => i.includes('workbuddyPath'))).toBe(true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('extracts tool outputPreview, normalizes toolCall.input for diff tracking/previews, and recognizes mcp__patchbay__* calls accurately', async () => {
    const events: UnifiedEvent[] = []
    const observedDiffPaths: string[][] = []
    const spawnedArgsList: string[][] = []
    const replies: Array<{ id: unknown; outcome: unknown }> = []

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      resolveHostMcp: async () => ({
        serverName: 'patchbay',
        url: 'http://127.0.0.1:41234/mcp',
        token: 'tok',
        headers: [],
        systemInstruction: ''
      }),
      clientOptions: {
        spawnFn: (_cmd, args) => {
          spawnedArgsList.push([...args])
          return new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
              })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-p0-batch2' } })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              // 1) tool_call_update with content array + `input` (not rawInput) -> must emit outputPreview & onTurnDiffPaths
              child.sendJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'tc-write-1',
                    name: 'write',
                    title: 'Write src/hello.ts',
                    status: 'completed',
                    input: { file_path: 'src/hello.ts' },
                    content: [{ type: 'text', text: 'Wrote 42 bytes to src/hello.ts' }]
                  }
                }
              })
              // 2) Host MCP tool_call using CodeBuddy naming `mcp__patchbay__list_sessions` -> must format Chinese summary
              child.sendJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc-mcp-1',
                    name: 'mcp__patchbay__list_sessions',
                    title: 'mcp__patchbay__list_sessions',
                    status: 'completed',
                    input: {}
                  }
                }
              })
              // 3) Read-only Host MCP permission request (no forceApproval) -> MUST auto-allow without prompting UI
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-mcp-auto',
                method: 'session/request_permission',
                params: {
                  toolCall: {
                    kind: 'other',
                    name: 'mcp__patchbay__list_sessions',
                    title: 'mcp__patchbay__list_sessions',
                    input: {}
                  },
                  options: [
                    { optionId: 'allow-mcp', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'deny-mcp', kind: 'reject_once', name: 'Deny once' }
                  ]
                }
              })
            } else if (msg.id === 'perm-mcp-auto') {
              replies.push({
                id: msg.id,
                outcome: (msg.result as Record<string, unknown> | undefined)?.outcome
              })
              const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
              child.sendJson({
                jsonrpc: '2.0',
                id: promptReq?.id,
                result: { stopReason: 'end_turn' }
              })
            }
          })
        }
      }
    })

    // First turn without forceApproval: mcp__patchbay__list_sessions MUST auto-approve
    await adapter.sendPrompt(
      {
        sessionId: 'sess-b2-p0',
        cwd: 'C:\\repo',
        text: 'Write file and query host MCP',
        mode: 'approve-edits'
      },
      {
        onEvent: (_sid, ev) => events.push(ev),
        onTurnDiffPaths: (_sid, paths) => observedDiffPaths.push(paths)
      }
    )

    const writeToolEv = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool.call' }> =>
        e.type === 'tool.call' && e.callId === 'tc-write-1'
    )
    expect(writeToolEv?.outputPreview).toBe('Wrote 42 bytes to src/hello.ts')
    expect(observedDiffPaths.flat()).toContain('src/hello.ts')

    const mcpToolEv = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool.call' }> =>
        e.type === 'tool.call' && e.callId === 'tc-mcp-1'
    )
    expect(mcpToolEv?.name).not.toBe('mcp__patchbay__list_sessions')
    expect(events.some((e) => e.type === 'approval.request')).toBe(false)
    expect(replies).toEqual([
      { id: 'perm-mcp-auto', outcome: { outcome: 'selected', optionId: 'allow-mcp' } }
    ])

    // Second session with mode='turbo' + forceApproval=true MUST clamp launch flag away from bypassPermissions
    await adapter.sendPrompt(
      {
        sessionId: 'sess-b2-force-clamp',
        cwd: 'C:\\repo',
        text: 'Force approval clamp check',
        mode: 'turbo',
        forceApproval: true
      },
      {
        onEvent: (_sid, ev) => {
          if (ev.type === 'approval.request') {
            void adapter.respondApproval('sess-b2-force-clamp', ev.requestId, 'allow')
          }
        }
      }
    )
    await adapter.disposeAll()

    const forceSpawnArgs = spawnedArgsList[1] ?? []
    expect(forceSpawnArgs).not.toContain('bypassPermissions')
    expect(forceSpawnArgs).toContain('default')
  })

  it('cancels tool permissions during compactSession, never spawns bypassPermissions on turbo compact, prevents post-close resurrection, and surfaces stopReason=error as failure', async () => {
    const spawnedArgsList: string[][] = []
    const compactPermReplies: unknown[] = []
    const events: UnifiedEvent[] = []
    let candidateSpawnCount = 0

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: (_cmd, args) => {
          spawnedArgsList.push([...args])
          const isCandidate = spawnedArgsList.length >= 2
          if (isCandidate) candidateSpawnCount += 1
          return new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `wb-cmp-${spawnedArgsList.length}` }
              })
            } else if (msg.method === 'session/set_mode') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session/prompt') {
              if (!isCandidate) {
                // Return business stopReason='error' on normal turn
                child.sendJson({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'error', message: 'Upstream tool failure' }
                })
                return
              }
              // Candidate checkpoint injection attempts a tool permission request -> must be cancelled immediately
              child.sendJson({
                jsonrpc: '2.0',
                id: 'perm-during-compact',
                method: 'session/request_permission',
                params: {
                  toolCall: { kind: 'edit', title: 'Edit sneaky.ts', rawInput: { path: 'sneaky.ts' } },
                  options: [{ optionId: 'allow-1', kind: 'allow_once' }]
                }
              })
            } else if (msg.id === 'perm-during-compact') {
              compactPermReplies.push((msg.result as Record<string, unknown> | undefined)?.outcome)
              const promptReq = child.sentMessages.find((m) => m.method === 'session/prompt')
              child.sendJson({
                jsonrpc: '2.0',
                id: promptReq?.id,
                result: { stopReason: 'end_turn' }
              })
            }
          })
        }
      }
    })

    // 1) stopReason='error' must emit error event rather than turn.completed
    await adapter.sendPrompt(
      { sessionId: 'sess-cmp-err', cwd: 'C:\\repo', text: 'Trigger business error', mode: 'turbo' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )
    expect(events.some((e) => e.type === 'error' && e.message.includes('Upstream tool failure'))).toBe(true)
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false)

    // 2) compactSession from a turbo runtime MUST skip native /compact on turbo and launch candidate in read-only ('plan')
    const compactRes = await adapter.compactSession('sess-cmp-err', '# Checkpoint', {
      onEvent: (_sid, ev) => events.push(ev)
    })
    expect(compactRes.method).toBe('workbuddy:clean-session-handoff')
    expect(candidateSpawnCount).toBe(1)
    expect(spawnedArgsList[1]).toContain('plan')
    expect(spawnedArgsList[1]).not.toContain('bypassPermissions')
    expect(compactPermReplies).toEqual([{ outcome: 'cancelled' }])
    expect(events.some((e) => e.type === 'approval.request')).toBe(false)

    await adapter.disposeAll()

    // 3) session/new without sessionId MUST fail explicitly instead of forging a random UUID
    const badIdAdapter = new WorkBuddyAcpAdapter({
      resolveCli: () => STANDALONE_SPEC,
      clientOptions: {
        spawnFn: () =>
          new FakeAcpChild((msg, child) => {
            if (msg.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              child.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
            }
          })
      }
    })
    await expect(
      badIdAdapter.ensureSession(
        { sessionId: 'sess-no-id', cwd: 'C:\\repo', mode: 'approve-edits' },
        { onEvent: () => {} }
      )
    ).rejects.toThrow(/sessionId/)
    await badIdAdapter.disposeAll()
  })

  it('closes tri-engine gaps across SessionReferenceService, SubagentInspectorService, HandoffPackService, quota fetch, and POSIX PATH Node shebang', async () => {
    // 1) Handoff switch title strips WorkBuddy suffix cleanly
    expect(buildSuggestedSwitchTitle('修复任务 · WorkBuddy 续接', 'agy')).toBe('修复任务 · AGY 续接')
    expect(buildSuggestedSwitchTitle('修复任务 · AGY 续接', 'workbuddy')).toBe('修复任务 · WorkBuddy 续接')

    // 2) SubagentInspectorService handles workbuddy without falling into Codex parser
    const inspector = new SubagentInspectorService()
    const subSnap = await inspector.inspectSessionSubagents({
      sessionId: 'wb-sub-1',
      engine: 'workbuddy',
      externalSessionId: 'ext-1',
      isSessionRunning: false,
      sessionToolCalls: []
    })
    expect(subSnap.engine).toBe('workbuddy')
    expect(subSnap.subagents).toEqual([])

    // 3) SessionReferenceService labels untitled workbuddy session as WorkBuddy (not Codex)
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wb-ref-'))
    const paths = createPatchbayPaths(tmpRoot)
    paths.ensureBaseDirs()
    const database = new PatchbayDatabase(paths, true)
    const repo = new PatchbayRepository(database.db)
    const messageStore = new SessionMessageStore(paths)
    try {
      const proj = repo.createProject({ name: 'RefProj', rootPath: tmpRoot, vcsType: 'none' })
      const wbSession = repo.createSession({
        projectId: proj.id,
        title: '',
        engine: 'workbuddy',
        mode: 'approve-edits'
      })
      // Clear title directly in SQLite to exercise SessionReferenceService's empty-title engine label fallback
      database.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('', wbSession.id)
      const refSvc = new SessionReferenceService({
        repo,
        messageStore,
        diff: { listSessionDiffsAsync: async () => [] } as never,
        hasActiveTurn: () => false
      })
      const resolved = await refSvc.resolvePromptWithReferences({
        currentSessionId: 'caller-1',
        referencedSessionIds: [wbSession.id],
        promptText: 'Continue'
      })
      expect(resolved.references[0]?.title).toBe('WorkBuddy 会话')
    } finally {
      database.close()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }

    // 4) fetchEngineQuotasFromCore with explicit engines=['workbuddy'] does not probe agy/codex
    let agyProbed = false
    let codexProbed = false
    const wbOnlyQuotas = await fetchEngineQuotasFromCore({
      options: { engines: ['workbuddy'], forceRefresh: true },
      agyQuota: {
        fetchQuotaWithMeta: async () => {
          agyProbed = true
          return null
        }
      } as never,
      codexQuota: {
        fetchQuotaWithMeta: async () => {
          codexProbed = true
          return null
        }
      } as never,
      engineQuotas: new Map([
        ['agy', { engine: 'agy', rateLimit: null, updatedAt: null, sourceSessionId: null }],
        ['codex', { engine: 'codex', rateLimit: null, updatedAt: null, sourceSessionId: null }],
        ['workbuddy', { engine: 'workbuddy', rateLimit: null, updatedAt: null, sourceSessionId: null }]
      ]),
      recordEngineQuota: () => {}
    })
    expect(agyProbed).toBe(false)
    expect(codexProbed).toBe(false)
    expect(wbOnlyQuotas.map((q) => q.engine)).toEqual(['workbuddy'])

    // 5) POSIX PATH-discovered Node shebang wraps with ELECTRON_RUN_AS_NODE=1 when `node` is missing
    const posixPathCli = '/opt/cli/bin/codebuddy'
    const posixSpec = resolveWorkBuddyCli({
      platform: 'darwin',
      homeDir: '/Users/demo',
      env: { PATH: '/opt/cli/bin' },
      existsSync: (p) => p === posixPathCli,
      statSync: (p) => (p === posixPathCli ? { isFile: () => true, isDirectory: () => false } : null),
      readFileHead: () => Buffer.from('#!/usr/bin/env node\nconsole.log(1)\n'),
      readdirSync: () => [],
      execPath: '/Applications/Patchbay.app/Contents/MacOS/Patchbay'
    })
    expect(posixSpec?.command).toBe('/Applications/Patchbay.app/Contents/MacOS/Patchbay')
    expect(posixSpec?.argsPrefix).toEqual([posixPathCli])
    expect(posixSpec?.env.ELECTRON_RUN_AS_NODE).toBe('1')
  })

  it('protects sendPrompt preparation window from SharedIdleRuntimePool eviction and cancels cold-start on abortTurn', async () => {
    const sharedPool = new SharedIdleRuntimePool({ maxGlobalIdleSessions: 1 })
    let holdSetModelReply: (() => void) | null = null
    let holdColdInit = false
    let coldInitSeen = false
    let spawnedCount = 0

    const fakeSpec: WorkBuddyLaunchSpec = {
      command: 'node',
      argsPrefix: ['fake-workbuddy.js'],
      acpArgs: ['--acp'],
      versionArgs: ['--version'],
      env: {},
      displayPath: 'fake-workbuddy.js',
      variant: 'standalone',
      source: 'settings'
    }

    const adapter = new WorkBuddyAcpAdapter({
      resolveCli: () => fakeSpec,
      sharedIdlePool: sharedPool,
      clientOptions: {
        spawnFn: () => {
          spawnedCount += 1
          const idx = spawnedCount
          return new FakeAcpChild((msg, child) => {
            const id = msg.id
            const method = msg.method
            if (method === 'initialize') {
              if (holdColdInit) {
                coldInitSeen = true
                return
              }
              child.sendJson({
                jsonrpc: '2.0',
                id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
              })
            } else if (method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id,
                result: {
                  sessionId: `wb-ext-${idx}`,
                  models: { currentModelId: 'model-a', availableModels: [{ modelId: 'model-a' }, { modelId: 'model-b' }] }
                }
              })
            } else if (method === 'session/set_model') {
              holdSetModelReply = () => {
                child.sendJson({ jsonrpc: '2.0', id, result: {} })
              }
            } else if (method === 'session/prompt') {
              child.sendJson({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
            } else if (id !== undefined) {
              child.sendJson({ jsonrpc: '2.0', id, result: {} })
            }
          })
        }
      }
    })

    try {
      // 1. Warm up s1, then start sendPrompt with a model switch that pauses in preparation window
      await adapter.ensureSession({ sessionId: 's1', cwd: os.tmpdir(), mode: 'auto' }, { onEvent: () => {} })
      const events: UnifiedEvent[] = []
      const promptP = adapter.sendPrompt(
        { sessionId: 's1', cwd: os.tmpdir(), text: 'hello', mode: 'auto', model: 'model-b' },
        { onEvent: (_sid, ev) => events.push(ev) }
      )
      await vi.waitFor(() => expect(holdSetModelReply).not.toBeNull())

      // Trigger global idle sweep via another session while s1 is inside set_model prep window
      await adapter.ensureSession({ sessionId: 's2', cwd: os.tmpdir(), mode: 'auto' }, { onEvent: () => {} })
      sharedPool.sweepGlobal()

      // s1 MUST NOT have been evicted; releasing set_model completes turn cleanly
      holdSetModelReply!()
      await promptP
      expect(events.some((e) => e.type === 'turn.completed')).toBe(true)

      // 2. Cold-start abort kills starting client & clears ensuringSessions so immediate retry spawns fresh child
      holdColdInit = true
      const coldP = adapter.sendPrompt(
        { sessionId: 's3', cwd: os.tmpdir(), text: 'cold', mode: 'auto' },
        { onEvent: () => {} }
      )
      await vi.waitFor(() => expect(coldInitSeen).toBe(true))
      await adapter.abortTurn('s3')
      holdColdInit = false
      const retryEvents: UnifiedEvent[] = []
      await adapter.sendPrompt(
        { sessionId: 's3', cwd: os.tmpdir(), text: 'retry', mode: 'auto' },
        { onEvent: (_sid, ev) => retryEvents.push(ev) }
      )
      await coldP
      expect(retryEvents.some((e) => e.type === 'turn.completed')).toBe(true)
    } finally {
      await adapter.disposeAll()
    }
  })

  it.runIf(process.env.PATCHBAY_LIVE_CLI_SMOKE === '1')(
    'live smoke: detects local WorkBuddy CLI and discovers real ACP models',
    async () => {
      const spec = resolveWorkBuddyCli()
      expect(spec).not.toBeNull()
      const probe = new ProbeService()
      const wbProbe = await probe.probeWorkBuddy()
      expect(wbProbe.available).toBe(true)
      expect(wbProbe.version).toBeTruthy()
      const discovery = new ModelDiscoveryService()
      const models = await discovery.discover('workbuddy', { refresh: true })
      await discovery.dispose()
      probe.dispose()
      expect(models.length).toBeGreaterThan(0)
    },
    25_000
  )
})

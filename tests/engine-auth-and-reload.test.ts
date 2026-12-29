import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineId } from '@shared/events'
import type { RemoteGatewayConfig } from '@shared/gateway'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { IAgentAdapter } from '@core/adapters/types'
import type { WorkBuddyLaunchSpec } from '@core/adapters/workbuddy/workbuddyCliLocator'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { AgyQuotaService } from '@core/services/AgyQuotaService'
import { CodexQuotaService } from '@core/services/CodexQuotaService'
import {
  EngineAuthService,
  extractAuthUrlFromStream,
  extractFirstAuthUrl,
  normalizeWorkBuddyEndpoint,
  parseAgyLoginStatusOutput,
  parseCodexAccountResponse,
  parseWorkBuddyAccountResponse
} from '@core/services/EngineAuthService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { searchSettingsCatalog } from '@renderer/utils/settingsHelpers'

class FakeJsonRpcChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 51515
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly sentMessages: Array<Record<string, unknown>> = []
  killed = false

  constructor(
    private readonly onMessage: (msg: Record<string, unknown>, child: FakeJsonRpcChild) => void
  ) {
    super()
    let buffer = ''
    this.stdin.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString('utf8')
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          this.sentMessages.push(parsed)
          this.onMessage(parsed, this)
        }
        idx = buffer.indexOf('\n')
      }
    })
  }

  sendStdout(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, null)
    }
    return true
  }
}

class FakeCliLoginChild extends EventEmitter {
  readonly pid = 62626
  exitCode: number | null = null
  killed = false
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly receivedStdin: string[] = []

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer | string) => {
      this.receivedStdin.push(chunk.toString('utf8'))
    })
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 1
      this.emit('exit', 1, null)
    }
    return true
  }

  finish(code: number): void {
    if (this.exitCode !== null) return
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeAdapter(engine: EngineId, trackedIds: string[]): IAgentAdapter & {
  closedSessions: string[]
  getTrackedSessionIds: () => string[]
} {
  const tracked = new Set(trackedIds)
  const closedSessions: string[] = []
  return {
    engine,
    closedSessions,
    getTrackedSessionIds: () => [...tracked],
    ensureSession: async () => `ext-${engine}`,
    sendPrompt: async () => {},
    setMode: async () => {},
    respondApproval: async () => {},
    abortTurn: async () => {},
    compactSession: async () => ({ method: 'noop' }),
    closeSession: async (sessionId: string) => {
      closedSessions.push(sessionId)
      tracked.delete(sessionId)
    },
    disposeAll: async () => {
      tracked.clear()
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('EngineAuthService parsers & official protocol flows', () => {
  it('parses agy login --status output for signed-in, signed-out, and missing CLI states', () => {
    const ok = parseAgyLoginStatusOutput(
      { stdout: 'Signed in as alice@example.com (Bearer sk-secret-should-redact)', stderr: '', exitCode: 0 },
      1000
    )
    expect(ok.state).toBe('authenticated')
    expect(ok.available).toBe(true)
    expect(ok.accountLabel).toBe('alice@example.com')
    expect(ok.message).not.toContain('sk-secret-should-redact')

    const signedOut = parseAgyLoginStatusOutput(
      { stdout: '', stderr: 'Not signed in. Run `agy login`.', exitCode: 1 },
      1001
    )
    expect(signedOut.state).toBe('unauthenticated')
    expect(signedOut.available).toBe(true)

    const missing = parseAgyLoginStatusOutput(
      { stdout: '', stderr: 'spawn agy ENOENT', exitCode: 127 },
      1002
    )
    expect(missing.state).toBe('unavailable')
    expect(missing.available).toBe(false)
    expect(missing.supportsOfficialLogin).toBe(false)
  })

  it('parses Codex account/read responses across ChatGPT, API key, and signed-out states', () => {
    const chatgpt = parseCodexAccountResponse(
      {
        account: {
          type: 'chatgpt',
          email: 'dev@example.com',
          planType: 'plus',
          workspaceName: 'Personal'
        },
        userId: 'u_1',
        requiresOpenaiAuth: true
      },
      2000
    )
    expect(chatgpt.state).toBe('authenticated')
    expect(chatgpt.accountLabel).toBe('dev@example.com')
    expect(chatgpt.planType).toBe('plus')
    expect(chatgpt.workspaceName).toBe('Personal')

    const apiKey = parseCodexAccountResponse(
      { account: { type: 'apiKey' }, userId: null, requiresOpenaiAuth: true },
      2001
    )
    expect(apiKey.state).toBe('authenticated')
    expect(apiKey.authMethod).toBe('api-key')

    const signedOut = parseCodexAccountResponse(
      { account: null, userId: null, requiresOpenaiAuth: true },
      2002
    )
    expect(signedOut.state).toBe('unauthenticated')
  })

  it('extracts official auth URL cleanly without trailing punctuation', () => {
    expect(
      extractFirstAuthUrl('Open https://accounts.google.com/o/oauth2/auth?client=1, then paste code.')
    ).toBe('https://accounts.google.com/o/oauth2/auth?client=1')
    expect(extractFirstAuthUrl('no links here')).toBeNull()
  })

  it('reads Codex account with experimentalApi=false and completes browser OAuth via official notification', async () => {
    const initCapabilities: Array<Record<string, unknown>> = []
    let activeLoginChild: FakeJsonRpcChild | null = null
    const authChanged: EngineId[] = []

    const svc = new EngineAuthService({
      codexClientOptions: {
        spawnFn: () => {
          const child = new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') {
              const params = (msg.params ?? {}) as { capabilities?: Record<string, unknown> }
              initCapabilities.push(params.capabilities ?? {})
              c.sendStdout({ id: msg.id, result: { userAgent: 'codex-test' } })
            } else if (msg.method === 'account/read') {
              c.sendStdout({
                id: msg.id,
                result: {
                  account: {
                    type: 'chatgpt',
                    email: 'codex@example.com',
                    planType: 'pro',
                    workspaceName: 'Team'
                  },
                  userId: 'u_codex',
                  requiresOpenaiAuth: true
                }
              })
            } else if (msg.method === 'account/login/start') {
              activeLoginChild = c
              c.sendStdout({
                id: msg.id,
                result: {
                  type: 'chatgpt',
                  loginId: 'login-123',
                  authUrl: 'https://auth.openai.com/authorize?state=abc'
                }
              })
            }
          })
          return child
        }
      },
      onAuthChanged: (eng) => authChanged.push(eng)
    })

    try {
      const [codexStatus] = await svc.getStatus({ engines: ['codex'] })
      expect(codexStatus.state).toBe('authenticated')
      expect(codexStatus.accountLabel).toBe('codex@example.com')
      expect(initCapabilities[0]?.experimentalApi).toBe(false)

      const attempt = await svc.startLogin({ engine: 'codex', method: 'browser' })
      expect(attempt.status).toBe('pending')
      expect(attempt.authUrl).toBe('https://auth.openai.com/authorize?state=abc')

      activeLoginChild!.sendStdout({
        method: 'account/login/completed',
        params: { loginId: 'login-123', success: true, error: null, onboardingEntrypoint: null }
      })

      await vi.waitFor(() => {
        expect(svc.getAttempt(attempt.attemptId)?.status).toBe('completed')
      })
      expect(authChanged).toContain('codex')
    } finally {
      await svc.dispose()
    }
  })

  it('supports Codex device-code login cancellation and official account/logout', async () => {
    const rpcMethods: string[] = []
    const svc = new EngineAuthService({
      codexClientOptions: {
        spawnFn: () =>
          new FakeJsonRpcChild((msg, c) => {
            if (typeof msg.method === 'string') rpcMethods.push(msg.method)
            if (msg.method === 'initialize') {
              c.sendStdout({ id: msg.id, result: {} })
            } else if (msg.method === 'account/login/start') {
              c.sendStdout({
                id: msg.id,
                result: {
                  type: 'chatgptDeviceCode',
                  loginId: 'dev-42',
                  verificationUrl: 'https://auth.openai.com/codex/device',
                  userCode: 'ABCD-1234'
                }
              })
            } else if (msg.method === 'account/login/cancel') {
              c.sendStdout({ id: msg.id, result: {} })
            } else if (msg.method === 'account/logout') {
              c.sendStdout({ id: msg.id, result: {} })
            }
          })
      }
    })

    try {
      const attempt = await svc.startLogin({ engine: 'codex', method: 'device-code' })
      expect(attempt.status).toBe('pending')
      expect(attempt.verificationUrl).toBe('https://auth.openai.com/codex/device')
      expect(attempt.userCode).toBe('ABCD-1234')

      const cancelled = await svc.cancelLogin(attempt.attemptId)
      expect(cancelled?.status).toBe('cancelled')
      expect(rpcMethods).toContain('account/login/cancel')

      const out = await svc.logout('codex')
      expect(out.ok).toBe(true)
      expect(rpcMethods).toContain('account/logout')
    } finally {
      await svc.dispose()
    }
  })

  it('supports agy login --no-browser URL capture, code submission, and logout', async () => {
    let spawnedChild: FakeCliLoginChild | null = null
    const authChanged: EngineId[] = []
    const svc = new EngineAuthService({
      runner: async (_cmd, args) => {
        if (args[0] === 'logout') return { stdout: 'Signed out', stderr: '', exitCode: 0 }
        return { stdout: 'Signed in as agy@example.com', stderr: '', exitCode: 0 }
      },
      spawnFn: () => {
        const child = new FakeCliLoginChild()
        spawnedChild = child
        setTimeout(() => {
          child.stdout.write(
            'Visit https://accounts.google.com/o/oauth2/v2/auth?scope=openid to authorize:\n'
          )
        }, 20)
        return child as unknown as ChildProcess
      },
      onAuthChanged: (eng) => authChanged.push(eng)
    })

    try {
      const attempt = await svc.startLogin({ engine: 'agy', method: 'no-browser' })
      expect(attempt.status).toBe('pending')
      expect(attempt.awaitingCodeInput).toBe(true)
      expect(attempt.authUrl).toBe('https://accounts.google.com/o/oauth2/v2/auth?scope=openid')

      await expect(svc.submitLoginCode(attempt.attemptId, 'bad\ncode')).rejects.toThrow(/换行符/)

      const submitted = await svc.submitLoginCode(attempt.attemptId, '4/auth-code-ok')
      expect(submitted.awaitingCodeInput).toBe(false)
      expect(spawnedChild!.receivedStdin.join('')).toBe('4/auth-code-ok\n')

      spawnedChild!.finish(0)
      await vi.waitFor(() => {
        expect(svc.getAttempt(attempt.attemptId)?.status).toBe('completed')
      })
      expect(authChanged).toContain('agy')

      const logoutRes = await svc.logout('agy')
      expect(logoutRes.ok).toBe(true)
    } finally {
      await svc.dispose()
    }
  })

  it('does not truncate agy --no-browser OAuth URL when split across stdout chunks (P1-1)', async () => {
    expect(
      extractAuthUrlFromStream('Open https://accounts.google.com/o/oauth2/auth?part=1')
    ).toEqual({
      url: 'https://accounts.google.com/o/oauth2/auth?part=1',
      complete: false
    })
    expect(
      extractAuthUrlFromStream('Open https://accounts.google.com/o/oauth2/auth?part=1&part=2\n')
    ).toEqual({
      url: 'https://accounts.google.com/o/oauth2/auth?part=1&part=2',
      complete: true
    })

    const svc = new EngineAuthService({
      spawnFn: () => {
        const child = new FakeCliLoginChild()
        setTimeout(() => {
          child.stdout.write('Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=abc')
        }, 15)
        setTimeout(() => {
          child.stdout.write('&scope=openid&code_challenge=xyz123\nPaste code: ')
        }, 55)
        return child as unknown as ChildProcess
      }
    })

    try {
      const attempt = await svc.startLogin({ engine: 'agy', method: 'no-browser' })
      expect(attempt.authUrl).toBe(
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid&code_challenge=xyz123'
      )
    } finally {
      await svc.dispose()
    }
  })

  it('fails immediately with stderr summary if codex app-server crashes during pending login (P1-2)', async () => {
    let loginChild: FakeJsonRpcChild | null = null
    const svc = new EngineAuthService({
      codexClientOptions: {
        spawnFn: () =>
          new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') {
              c.sendStdout({ id: msg.id, result: {} })
            } else if (msg.method === 'account/login/start') {
              loginChild = c
              c.sendStdout({
                id: msg.id,
                result: {
                  type: 'chatgpt',
                  loginId: 'crash-1',
                  authUrl: 'https://auth.openai.com/authorize?state=crash'
                }
              })
            }
          })
      }
    })

    try {
      const attempt = await svc.startLogin({ engine: 'codex', method: 'browser' })
      expect(attempt.status).toBe('pending')

      loginChild!.stderr.write('bind 127.0.0.1:1455 failed: os error 10013\n')
      loginChild!.exitCode = 1
      loginChild!.emit('exit', 1, null)

      await vi.waitFor(() => {
        expect(svc.getAttempt(attempt.attemptId)?.status).toBe('failed')
      })
      expect(svc.getAttempt(attempt.attemptId)?.error).toContain('1455')
    } finally {
      await svc.dispose()
    }
  })

  it('attaches pendingAttempt only when includePendingAttempt is explicitly requested (P1-3)', async () => {
    const svc = new EngineAuthService({
      codexClientOptions: {
        spawnFn: () =>
          new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') c.sendStdout({ id: msg.id, result: {} })
            else if (msg.method === 'account/read') {
              c.sendStdout({
                id: msg.id,
                result: { account: null, userId: null, requiresOpenaiAuth: true }
              })
            } else if (msg.method === 'account/login/start') {
              c.sendStdout({
                id: msg.id,
                result: {
                  type: 'chatgptDeviceCode',
                  loginId: 'dev-resume',
                  verificationUrl: 'https://auth.openai.com/codex/device',
                  userCode: 'WXYZ-9999'
                }
              })
            }
          })
      }
    })

    try {
      const started = await svc.startLogin({ engine: 'codex', method: 'device-code' })
      const [remoteSafeStatus] = await svc.getStatus({ engines: ['codex'] })
      expect(remoteSafeStatus.pendingAttempt).toBeUndefined()

      const [localStatus] = await svc.getStatus({
        engines: ['codex'],
        includePendingAttempt: true
      })
      expect(localStatus.pendingAttempt?.attemptId).toBe(started.attemptId)
      expect(localStatus.pendingAttempt?.userCode).toBe('WXYZ-9999')
    } finally {
      await svc.dispose()
    }
  })

  it('supersedes stale overlapping startLogin calls for the same engine (P1-4)', async () => {
    let spawnCount = 0
    const spawned: FakeJsonRpcChild[] = []
    const svc = new EngineAuthService({
      codexClientOptions: {
        spawnFn: () => {
          spawnCount += 1
          const idx = spawnCount
          const child = new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') {
              const delay = idx === 1 ? 80 : 5
              setTimeout(() => {
                if (!c.killed) c.sendStdout({ id: msg.id, result: {} })
              }, delay)
            } else if (msg.method === 'account/login/start') {
              c.sendStdout({
                id: msg.id,
                result: {
                  type: 'chatgpt',
                  loginId: `login-${idx}`,
                  authUrl: `https://auth.openai.com/authorize?n=${idx}`
                }
              })
            }
          })
          spawned.push(child)
          return child
        }
      }
    })

    try {
      const p1 = svc.startLogin({ engine: 'codex', method: 'browser' })
      await new Promise((r) => setTimeout(r, 15))
      const p2 = svc.startLogin({ engine: 'codex', method: 'browser' })
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.status).toBe('cancelled')
      expect(r2.status).toBe('pending')
      expect(r2.authUrl).toBe('https://auth.openai.com/authorize?n=2')
      expect(spawned[0]?.killed).toBe(true)
    } finally {
      await svc.dispose()
    }
  })

  it('validates engine ids, code length limits, and redacts literal apiKey in errors (P2-7)', async () => {
    const svc = new EngineAuthService({
      runner: async () => ({ stdout: 'Signed in as ok@example.com', stderr: '', exitCode: 0 }),
      spawnFn: () => new FakeCliLoginChild() as unknown as ChildProcess,
      codexClientOptions: {
        spawnFn: () =>
          new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') c.sendStdout({ id: msg.id, result: {} })
            else if (msg.method === 'account/read') {
              c.sendStdout({ id: msg.id, result: { account: null, userId: null, requiresOpenaiAuth: true } })
            } else if (msg.method === 'account/login/start') {
              const p = (msg.params ?? {}) as { apiKey?: string }
              c.sendStdout({
                id: msg.id,
                error: { code: -32000, message: `Invalid key provided: ${p.apiKey ?? ''}` }
              })
            }
          })
      },
      resolveWorkBuddyCliFn: () => null
    })

    try {
      // Invalid engine values are ignored rather than silently probing workbuddy only
      const statuses = await svc.getStatus({ engines: ['bogus' as EngineId] })
      expect(statuses.map((s) => s.engine)).toEqual(['agy', 'codex', 'workbuddy'])

      const agyAttempt = await svc.startLogin({ engine: 'agy', method: 'no-browser' })
      await expect(svc.submitLoginCode(agyAttempt.attemptId, 'a'.repeat(5000))).rejects.toThrow(
        /超出合理范围/
      )

      const keyAttempt = await svc.startLogin({
        engine: 'codex',
        method: 'api-key',
        apiKey: 'raw-custom-key-987654321'
      })
      expect(keyAttempt.status).toBe('failed')
      expect(keyAttempt.error).not.toContain('raw-custom-key-987654321')
      expect(keyAttempt.error).toContain('[REDACTED]')
    } finally {
      await svc.dispose()
    }
  })

  it('parses WorkBuddy stream-json account payload for CN/Global/unauthenticated without exposing tokens', () => {
    const cn = parseWorkBuddyAccountResponse(
      {
        account: {
          uid: 'u_cn_1',
          userNickname: '张三',
          type: 'internal',
          enterpriseName: '演示研发组',
          token: 'wb-secret-token-must-never-leak'
        }
      },
      3000
    )
    expect(cn.state).toBe('authenticated')
    expect(cn.accountLabel).toBe('张三')
    expect(cn.authEnvironment).toBe('internal')
    expect(cn.workspaceName).toBe('演示研发组')
    expect(cn.supportsOfficialLogin).toBe(true)
    expect(cn.supportsLogout).toBe(true)
    expect(cn.message).toContain('国内版')
    expect(JSON.stringify(cn)).not.toContain('wb-secret-token-must-never-leak')

    const intl = parseWorkBuddyAccountResponse(
      {
        account: {
          uid: 'u_ext_1',
          nickname: 'alice',
          type: 'external',
          accessToken: 'wb-intl-secret-999'
        }
      },
      3001
    )
    expect(intl.state).toBe('authenticated')
    expect(intl.authEnvironment).toBe('external')
    expect(intl.message).toContain('海外版')
    expect(JSON.stringify(intl)).not.toContain('wb-intl-secret-999')

    const unauth = parseWorkBuddyAccountResponse({ account: null }, 3002)
    expect(unauth.state).toBe('unauthenticated')
    expect(unauth.supportsOfficialLogin).toBe(true)
    expect(unauth.supportsLogout).toBe(true)

    expect(normalizeWorkBuddyEndpoint('https://cb.corp.example/')).toBe('https://cb.corp.example')
    expect(normalizeWorkBuddyEndpoint('javascript:alert(1)')).toBeNull()
    expect(normalizeWorkBuddyEndpoint('https://user:pass@cb.corp.example')).toBeNull()
    expect(normalizeWorkBuddyEndpoint('https://cb.corp.example\nfoo')).toBeNull()
  })

  it('supports WorkBuddy official stream-json status probe, CN/Global/selfhosted login, cancel, and logout', async () => {
    const fakeSpec: WorkBuddyLaunchSpec = {
      command: 'node',
      argsPrefix: ['fake-codebuddy.js'],
      acpArgs: ['--acp', '--acp-transport', 'stdio'],
      versionArgs: ['--version'],
      env: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' },
      displayPath: 'fake-codebuddy.js',
      variant: 'standalone',
      source: 'path'
    }
    const receivedControls: Array<Record<string, unknown>> = []
    let activeLoginChild: FakeJsonRpcChild | null = null
    let signedInAccount: Record<string, unknown> | null = null
    const authChanged: EngineId[] = []

    const svc = new EngineAuthService({
      resolveWorkBuddyCliFn: () => fakeSpec,
      spawnFn: () => {
        const child = new FakeJsonRpcChild((msg, c) => {
          receivedControls.push(msg)
          if (msg.type === 'control_request') {
            const req = (msg.request ?? {}) as Record<string, unknown>
            const reqId = String(msg.request_id)
            if (req.subtype === 'initialize') {
              c.sendStdout({
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: reqId,
                  response: { account: signedInAccount, models: [] }
                }
              })
            } else if (req.subtype === 'authenticate') {
              activeLoginChild = c
              const targetUrl =
                req.environment === 'internal'
                  ? 'https://copilot.tencent.com/login?state=cn123'
                  : req.endpoint
                    ? `${String(req.endpoint)}/login?state=ent123`
                    : 'https://codebuddy.ai/login?state=intl123'
              c.sendStdout({
                type: 'control_request',
                request_id: 'auth_url_1',
                request: {
                  subtype: 'auth_url_callback',
                  authState: { state: 's1', authUrl: targetUrl }
                }
              })
            } else if (req.subtype === 'logout') {
              signedInAccount = null
              c.sendStdout({
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: reqId,
                  response: { success: true }
                }
              })
            }
          }
        })
        return child as unknown as ChildProcess
      },
      onAuthChanged: (eng) => authChanged.push(eng)
    })

    try {
      // 1) Initial unauthenticated status probe
      const [initial] = await svc.getStatus({ engines: ['workbuddy'] })
      expect(initial.state).toBe('unauthenticated')
      expect(initial.supportsOfficialLogin).toBe(true)

      // 2) CN (internal) login -> URL callback -> auth_result_callback
      const cnAttempt = await svc.startLogin({
        engine: 'workbuddy',
        method: 'browser',
        workbuddyEnvironment: 'internal'
      })
      expect(cnAttempt.status).toBe('pending')
      expect(cnAttempt.authUrl).toBe('https://copilot.tencent.com/login?state=cn123')

      signedInAccount = {
        uid: 'u_cn',
        userNickname: '测试账号',
        type: 'internal',
        token: 'secret-never-shown'
      }
      activeLoginChild!.sendStdout({
        type: 'control_request',
        request_id: 'auth_result_1',
        request: {
          subtype: 'auth_result_callback',
          success: true,
          userinfo: signedInAccount
        }
      })

      await vi.waitFor(() => {
        expect(svc.getAttempt(cnAttempt.attemptId)?.status).toBe('completed')
      })
      expect(svc.getAttempt(cnAttempt.attemptId)?.message).toContain('国内版')
      expect(svc.getAttempt(cnAttempt.attemptId)?.message).not.toContain('secret-never-shown')
      expect(authChanged).toContain('workbuddy')

      // 3) Re-probe sees authenticated CN account
      const [authed] = await svc.getStatus({ engines: ['workbuddy'], forceRefresh: true })
      expect(authed.state).toBe('authenticated')
      expect(authed.accountLabel).toBe('测试账号')
      expect(authed.authEnvironment).toBe('internal')

      // 4) Global (external) login & cancellation sends control_cancel_request
      const intlAttempt = await svc.startLogin({
        engine: 'workbuddy',
        method: 'browser',
        workbuddyEnvironment: 'external'
      })
      expect(intlAttempt.status).toBe('pending')
      expect(intlAttempt.authUrl).toBe('https://codebuddy.ai/login?state=intl123')
      const cancelled = await svc.cancelLogin(intlAttempt.attemptId)
      expect(cancelled?.status).toBe('cancelled')
      expect(
        receivedControls.some(
          (m) => m.type === 'control_cancel_request' && m.request_id === 'auth_1'
        )
      ).toBe(true)

      // 5) Enterprise selfhosted validates endpoint and passes endpoint without environment
      await expect(
        svc.startLogin({
          engine: 'workbuddy',
          method: 'browser',
          workbuddyEnvironment: 'selfhosted',
          workbuddyEndpoint: 'not-a-url'
        })
      ).rejects.toThrow(/企业专有域/)

      const entAttempt = await svc.startLogin({
        engine: 'workbuddy',
        method: 'browser',
        workbuddyEnvironment: 'selfhosted',
        workbuddyEndpoint: 'https://cb.corp.example/'
      })
      expect(entAttempt.authUrl).toBe('https://cb.corp.example/login?state=ent123')
      const entAuthReq = receivedControls.find(
        (m) =>
          m.type === 'control_request' &&
          (m.request as Record<string, unknown>)?.endpoint === 'https://cb.corp.example'
      )
      expect(entAuthReq).toBeDefined()
      expect((entAuthReq?.request as Record<string, unknown>)?.environment).toBeUndefined()
      await svc.cancelLogin(entAttempt.attemptId)

      // 6) Official logout clears session
      const out = await svc.logout('workbuddy')
      expect(out.ok).toBe(true)
      const [afterLogout] = await svc.getStatus({ engines: ['workbuddy'], forceRefresh: true })
      expect(afterLogout.state).toBe('unauthenticated')
    } finally {
      await svc.dispose()
    }
  })
})

describe('PatchbayCore reloadEngineRuntime, RemotePolicyGuard & settings catalog', () => {
  it('closes only idle tracked sessions, preserves running sessions, and refreshes auth + quotas', async () => {
    const dataRoot = makeTempDir('patchbay-reload-core-')
    const projectDir = makeTempDir('patchbay-reload-proj-')
    let quotaCalls = 0

    const agyQuota = new AgyQuotaService({
      runner: async () => {
        quotaCalls += 1
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    id: 'gemini',
                    name: 'Gemini Models',
                    buckets: [
                      {
                        window: '5h',
                        remaining_fraction: quotaCalls === 1 ? 0.2 : 0.9,
                        reset_time: '2026-12-29T18:00:00Z'
                      }
                    ]
                  }
                ]
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
    })
    const codexQuota = new CodexQuotaService({
      clientOptions: {
        spawnFn: () =>
          new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') c.sendStdout({ id: msg.id, result: {} })
            else if (msg.method === 'account/rateLimits/read') {
              c.sendStdout({
                id: msg.id,
                result: {
                  rateLimits: {
                    limitId: 'codex',
                    planType: 'plus',
                    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1900000000 }
                  }
                }
              })
            }
          })
      }
    })
    const authService = new EngineAuthService({
      runner: async () => ({ stdout: 'Signed in as fresh@example.com', stderr: '', exitCode: 0 }),
      codexClientOptions: {
        spawnFn: () =>
          new FakeJsonRpcChild((msg, c) => {
            if (msg.method === 'initialize') c.sendStdout({ id: msg.id, result: {} })
            else if (msg.method === 'account/read') {
              c.sendStdout({
                id: msg.id,
                result: {
                  account: { type: 'chatgpt', email: 'new@example.com', planType: 'plus', workspaceName: null },
                  userId: 'u2',
                  requiresOpenaiAuth: true
                }
              })
            }
          })
      },
      resolveWorkBuddyCliFn: () => null
    })

    const agyAdapter = createFakeAdapter('agy', [])
    const codexAdapter = createFakeAdapter('codex', [])
    const workbuddyAdapter = createFakeAdapter('workbuddy', [])

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      agyQuotaService: agyQuota,
      codexQuotaService: codexQuota,
      engineAuthService: authService,
      adapters: {
        agy: agyAdapter,
        codex: codexAdapter,
        workbuddy: workbuddyAdapter
      }
    })

    try {
      const project = core.createProject({ name: 'Demo', rootPath: projectDir })
      const idleSession = core.createSession({ projectId: project.id, engine: 'agy', title: 'Idle' })
      const busySession = core.createSession({ projectId: project.id, engine: 'agy', title: 'Busy' })
      core.repo.updateSession(busySession.id, { status: 'running' })

      // Populate tracked sessions on the fake adapter
      agyAdapter.getTrackedSessionIds = () => [idleSession.id, busySession.id]

      // Seed initial quota cache (remaining 20% -> used 80%)
      const beforeQuotas = await core.getEngineQuotas({ engines: ['agy'] })
      expect(beforeQuotas.find((q) => q.engine === 'agy')?.rateLimit?.primary?.usedPercent).toBe(80)

      const reload = await core.reloadEngineRuntime({ engines: ['agy'], refreshAuth: true, refreshQuotas: true })
      const agyItem = reload.items.find((i) => i.engine === 'agy')
      expect(agyItem?.closedIdleSessionCount).toBe(1)
      expect(agyItem?.skippedActiveSessionIds).toEqual([busySession.id])
      expect(agyItem?.quotaRefreshed).toBe(true)
      expect(agyItem?.authStatus?.accountLabel).toBe('fresh@example.com')
      expect(agyAdapter.closedSessions).toEqual([idleSession.id])
      expect(agyAdapter.closedSessions).not.toContain(busySession.id)
      expect(reload.summary).toContain('保留未打断')

      // Cached quota was invalidated and replaced with the refreshed 10% used snapshot
      const afterQuotas = await core.getEngineQuotas({ engines: ['agy'] })
      expect(afterQuotas.find((q) => q.engine === 'agy')?.rateLimit?.primary?.usedPercent).toBe(10)

      // P2-6: Reloading workbuddy with refreshQuotas=false must not claim quotas were refreshed
      const wbReload = await core.reloadEngineRuntime({
        engines: ['workbuddy'],
        refreshAuth: true,
        refreshQuotas: false
      })
      expect(wbReload.summary).toContain('已刷新登录态')
      expect(wbReload.summary).not.toContain('配额')
    } finally {
      await core.dispose()
    }
  })

  it('enforces RemotePolicyGuard boundaries for engine auth & hot-reload RPCs', () => {
    const dataRoot = makeTempDir('patchbay-remote-auth-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const fullRemoteConfig: RemoteGatewayConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      publicBaseUrl: null,
      allowRemoteDiscard: true,
      forceApprovalForRemote: false,
      allowRemoteTurbo: true,
      allowRemoteTerminal: true,
      allowRemoteMobileTerminal: true,
      allowRemoteQuickEdit: true,
      allowRemoteWorktree: true,
      allowRemoteExternalIde: true,
      maxActiveConnections: 5
    }

    // Read-only status check is allowed at L0, with args stripped to enforce host TTL cache
    const statusDecision = guard.evaluateRpc(
      'getEngineAuthStatus',
      [{ engines: ['codex'], forceRefresh: true }],
      fullRemoteConfig,
      'remote-desktop'
    )
    expect(statusDecision.allowed).toBe(true)
    expect(statusDecision.args).toEqual([])

    // All host auth mutations and runtime reloads remain strictly host-only even at L3
    for (const method of [
      'startEngineLogin',
      'getEngineLoginAttempt',
      'submitEngineLoginCode',
      'cancelEngineLogin',
      'logoutEngine',
      'reloadEngineRuntime'
    ]) {
      const verdict = guard.evaluateRpc(method, [], fullRemoteConfig, 'remote-desktop')
      expect(verdict.allowed, `${method} must be denied remotely`).toBe(false)
    }
  })

  it('indexes section-engine-auth in settings search catalog', () => {
    const hits = searchSettingsCatalog('热重载')
    expect(hits.some((entry) => entry.sectionId === 'section-engine-auth' && entry.tab === 'workbench')).toBe(
      true
    )
  })

  it('skips sessions currently executing compactSession during reloadEngineRuntime', async () => {
    const dataRoot = makeTempDir('patchbay-reload-compact-')
    const repoDir = makeTempDir('patchbay-reload-compact-repo-')
    let releaseCompact: (() => void) | undefined
    const closeSpy = vi.fn(async () => {})

    const fakeAgy: IAgentAdapter & { getTrackedSessionIds: () => string[] } = {
      engine: 'agy',
      getTrackedSessionIds: () => [session.id],
      ensureSession: async () => 'ext-compact',
      sendPrompt: async () => {},
      respondApproval: async () => {},
      setMode: async () => {},
      abortTurn: async () => {},
      compactSession: async () => {
        await new Promise<void>((resolve) => {
          releaseCompact = resolve
        })
        return { method: 'agy:/compact' }
      },
      closeSession: closeSpy,
      disposeAll: async () => {}
    }

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: fakeAgy, codex: fakeAgy, workbuddy: fakeAgy }
    })
    const project = core.createProject({ name: 'CompactProj', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Compacting' })
    try {
      const compactPromise = core.triggerCompact(session.id)
      // Wait deterministically until compactSession enters in-flight state
      await vi.waitFor(() => expect(releaseCompact).toBeDefined())
      const reloadRes = await core.reloadEngineRuntime({
        engines: ['agy'],
        refreshAuth: false,
        refreshQuotas: false,
        refreshModels: false
      })
      expect(closeSpy).not.toHaveBeenCalled()
      expect(reloadRes.items[0]?.skippedActiveSessionIds).toContain(session.id)
      releaseCompact?.()
      await compactPromise
    } finally {
      releaseCompact?.()
      await core.dispose()
    }
  })
})

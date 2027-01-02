#!/usr/bin/env node
/**
 * Deterministic gateway protocol contract & golden fixture exporter.
 * Zero external dependencies (Node built-ins only).
 *
 * Output:
 *   protocol/v1/manifest.json
 *   protocol/v1/fixtures/*.json
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const GENERATOR_VERSION = '1.2.0'

const cliArgs = process.argv.slice(2)
const checkOnly = cliArgs.includes('--check')
const unknownArgs = cliArgs.filter((arg) => arg !== '--check')
if (unknownArgs.length > 0) {
  console.error(`Unknown argument(s): ${unknownArgs.join(', ')}. Usage: node scripts/export-gateway-contract.mjs [--check]`)
  process.exit(1)
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')
const outDir = process.env.PATCHBAY_CONTRACT_OUT_DIR
  ? path.resolve(process.env.PATCHBAY_CONTRACT_OUT_DIR)
  : path.join(repoRoot, 'protocol', 'v1')
const fixturesDir = path.join(outDir, 'fixtures')

const SOURCE_FILES = [
  'src/shared/gateway.ts',
  'src/shared/gatewayUrl.ts',
  'src/shared/pairing.ts',
  'src/shared/events.ts',
  'src/shared/transport.ts'
]

const REF_NOW = 1765978800000 // 2025-12-17T13:40:00.000Z (fixed for deterministic fixtures)
const REF_EXPIRES = REF_NOW + 120_000
const HOST_EPOCH_ID = 'epoch-2025-12-17T13-40-00Z-0001'
const PREVIOUS_EPOCH_ID = 'epoch-2025-12-16T08-00-00Z-0000'
const SAMPLE_TOKEN = 'pb_dev_0123456789abcdef0123456789abcdef0123456789a'
const SAMPLE_PIN = 'sha256/0123456789abcdef0123456789abcdef0123456789a='
const SAMPLE_PROJECT_ID = 'proj-0001'
const SAMPLE_SESSION_ID = '11111111-2222-4333-8444-555555555555'

const sampleGatewayBaseline = "export type RemoteDeviceKind = 'mobile-pwa' | 'remote-desktop'\n"
const sampleGatewayDisk = "export type RemoteDeviceKind = 'mobile-pwa' | 'mobile-android' | 'remote-desktop'\n"

const sampleGatewayBaselineBytes = Buffer.byteLength(sampleGatewayBaseline, 'utf8')
const sampleGatewayDiskBytes = Buffer.byteLength(sampleGatewayDisk, 'utf8')

const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

const androidPolicy = {
  allowRemoteDiscard: false,
  forceApprovalForRemote: true,
  allowRemoteTurbo: false,
  allowRemoteTerminal: false,
  allowRemoteMobileTerminal: false,
  allowRemoteQuickEdit: false,
  allowRemoteWorktree: false,
  allowRemoteExternalIde: false,
  allowRemoteVoiceTranscribe: false,
  deviceKind: 'mobile-android'
}

const pwaPolicy = {
  allowRemoteDiscard: false,
  forceApprovalForRemote: true,
  allowRemoteTurbo: false,
  allowRemoteTerminal: false,
  allowRemoteMobileTerminal: false,
  allowRemoteQuickEdit: false,
  allowRemoteWorktree: false,
  allowRemoteExternalIde: false,
  allowRemoteVoiceTranscribe: false,
  deviceKind: 'mobile-pwa'
}

const desktopPolicy = {
  allowRemoteDiscard: true,
  forceApprovalForRemote: false,
  allowRemoteTurbo: false,
  allowRemoteTerminal: true,
  allowRemoteMobileTerminal: false,
  allowRemoteQuickEdit: false,
  allowRemoteWorktree: false,
  allowRemoteExternalIde: false,
  allowRemoteVoiceTranscribe: false,
  deviceKind: 'remote-desktop'
}

const sampleUsage = {
  engine: 'agy',
  inputTokens: 1200,
  outputTokens: 340,
  cachedReadTokens: 800,
  cachedWriteTokens: 0,
  reasoningTokens: 150,
  totalTokens: 1690,
  contextUsed: 4200,
  contextWindow: 200000,
  turnId: 'turn-001',
  completeness: 'exact',
  scope: 'turn'
}

const sampleSession = {
  id: SAMPLE_SESSION_ID,
  projectId: SAMPLE_PROJECT_ID,
  groupId: null,
  title: 'Implement Android gateway handshake',
  engine: 'agy',
  externalSessionId: 'ext-conv-001',
  model: 'gemini-2.5-pro',
  mode: 'approve-edits',
  status: 'idle',
  unread: false,
  pinned: false,
  neverExpire: false,
  sortOrder: 0,
  tags: ['android', 'gateway'],
  lastActiveAt: REF_NOW,
  archivedAt: null,
  createdAt: REF_NOW - 600_000,
  parentSessionId: null,
  handoffPath: null,
  snoozedUntil: null,
  pinnedSkill: null
}

const sampleApprovalRequestEvent = {
  type: 'approval.request',
  requestId: 'apr-001',
  kind: 'command',
  summary: 'Run unit test suite: npm run test:run',
  rawPayload: { command: 'npm run test:run', cwd: 'C:\\workspace\\patchbay' },
  escalationReason: 'Remote client forced approval',
  diffPreviews: [
    {
      path: 'src/shared/gateway.ts',
      diff: '@@ -1,3 +1,3 @@\n-export type RemoteDeviceKind = ...\n+export type RemoteDeviceKind = ...'
    }
  ]
}

const fixtures = {
  'http-health.json': {
    $description: 'GET /api/health response payload',
    method: 'GET',
    path: '/api/health',
    status: 200,
    response: {
      ok: true,
      service: 'patchbay-gateway',
      version: pkg.version,
      protocolVersion: 1,
      hostEpochId: HOST_EPOCH_ID
    }
  },

  'http-pair-exchange.json': {
    $description: 'POST /api/pair/exchange request, response and HTTP error payloads',
    method: 'POST',
    path: '/api/pair/exchange',
    cases: {
      mobileAndroid: {
        request: {
          code: 'ABCD-2345',
          deviceName: 'Pixel 9 Pro',
          deviceKind: 'mobile-android'
        },
        status: 200,
        response: {
          deviceId: 'dev-android-0001',
          token: SAMPLE_TOKEN,
          hostEpochId: HOST_EPOCH_ID,
          policy: androidPolicy
        }
      },
      mobilePwaDefault: {
        request: {
          code: 'WXYZ6789',
          deviceName: 'Safari on iPhone'
        },
        status: 200,
        response: {
          deviceId: 'dev-pwa-0001',
          token: SAMPLE_TOKEN,
          hostEpochId: HOST_EPOCH_ID,
          policy: pwaPolicy
        }
      },
      remoteDesktop: {
        request: {
          code: 'KLMN3456',
          deviceName: 'ThinkPad X1',
          deviceKind: 'remote-desktop'
        },
        status: 200,
        response: {
          deviceId: 'dev-desktop-0001',
          token: SAMPLE_TOKEN,
          hostEpochId: HOST_EPOCH_ID,
          policy: desktopPolicy
        }
      }
    },
    errors: [
      { status: 400, reason: 'malformed JSON or non-object body', response: { error: 'Bad Request' } },
      { status: 401, reason: 'invalid/expired code, empty name, or unknown deviceKind', response: { error: 'Unauthorized' } },
      { status: 403, reason: 'deviceKind exceeds ticket allowedKind (e.g. mobile ticket used for remote-desktop)', response: { error: 'Forbidden' } },
      { status: 413, reason: 'body exceeds 64 KiB', response: { error: 'Payload Too Large' } },
      { status: 429, reason: 'pairing rate-limited (5 failed attempts / 60s)', headers: { 'Retry-After': '60' }, response: { error: 'Too Many Requests' } }
    ]
  },

  'ws-auth.json': {
    $description: 'WebSocket /ws first-frame authentication handshake frames',
    notes: [
      'Server authenticates token from DB and uses stored paired_devices.device_kind (ignores client-claimed clientKind for policy).',
      'Token auth rate-limiting (8 failures / 60s per IP or 32 global) maps to code CONNECTION_LIMIT with WS close code 4008.'
    ],
    hello: {
      mobileAndroid: {
        type: 'auth.hello',
        token: SAMPLE_TOKEN,
        clientVersion: '0.1.0-android',
        clientKind: 'mobile-android'
      },
      mobilePwa: {
        type: 'auth.hello',
        token: SAMPLE_TOKEN,
        clientKind: 'mobile-pwa'
      },
      remoteDesktop: {
        type: 'auth.hello',
        token: SAMPLE_TOKEN,
        clientVersion: '0.1.0',
        clientKind: 'remote-desktop'
      }
    },
    ok: {
      mobileAndroid: {
        type: 'auth.ok',
        deviceId: 'dev-android-0001',
        deviceName: 'Pixel 9 Pro',
        hostEpochId: HOST_EPOCH_ID,
        protocolVersion: 1,
        policy: androidPolicy
      },
      remoteDesktop: {
        type: 'auth.ok',
        deviceId: 'dev-desktop-0001',
        deviceName: 'ThinkPad X1',
        hostEpochId: HOST_EPOCH_ID,
        protocolVersion: 1,
        policy: desktopPolicy
      }
    },
    errors: [
      {
        closeCode: 4001,
        frame: { type: 'auth.err', code: 'INVALID_TOKEN', message: 'INVALID_TOKEN' }
      },
      {
        closeCode: 4003,
        frame: { type: 'auth.err', code: 'REVOKED', message: 'REVOKED' }
      },
      {
        closeCode: 4008,
        frame: { type: 'auth.err', code: 'CONNECTION_LIMIT', message: 'CONNECTION_LIMIT' }
      },
      {
        closeCode: 4001,
        frame: { type: 'auth.err', code: 'AUTH_TIMEOUT', message: 'AUTH_TIMEOUT' }
      }
    ]
  },

  'ws-rpc.json': {
    $description: 'WebSocket rpc.req / rpc.res success and error frames for MVP methods',
    notes: [
      'Void RPC methods serialize data as explicit null (`data: data ?? null`).',
      'Denied `sub.terminal` sends an rpc.res frame with synthetic id "sub.terminal".'
    ],
    success: [
      {
        method: 'getWorkspace',
        request: { type: 'rpc.req', id: 'rpc-1', method: 'getWorkspace', args: [] },
        response: {
          type: 'rpc.res',
          id: 'rpc-1',
          ok: true,
          data: {
            projectGroups: [
              {
                id: 'pg-0001',
                name: 'Work',
                color: '#3b82f6',
                sortOrder: 0,
                collapsed: false,
                createdAt: REF_NOW - 86_400_000
              }
            ],
            projects: [
              {
                id: SAMPLE_PROJECT_ID,
                groupId: 'pg-0001',
                name: 'patchbay',
                rootPath: 'C:\\workspace\\patchbay',
                vcsType: 'git',
                sortOrder: 0,
                defaultEngine: 'agy',
                defaultModel: null,
                defaultMode: 'approve-edits',
                createdAt: REF_NOW - 86_400_000
              }
            ],
            sessionGroups: [],
            sessions: [sampleSession],
            interruptedSessions: []
          }
        }
      },
      {
        method: 'getSessionMessages',
        request: { type: 'rpc.req', id: 'rpc-2', method: 'getSessionMessages', args: [SAMPLE_SESSION_ID] },
        response: {
          type: 'rpc.res',
          id: 'rpc-2',
          ok: true,
          data: [
            {
              id: 'msg-1',
              sessionId: SAMPLE_SESSION_ID,
              role: 'user',
              content: 'Check the gateway handshake contract.',
              createdAt: REF_NOW - 120_000
            },
            {
              id: 'msg-2',
              sessionId: SAMPLE_SESSION_ID,
              role: 'assistant',
              content: 'Verified `auth.hello` and `auth.ok` payloads.',
              thinking: 'Inspecting src/shared/gateway.ts',
              steps: [{ title: 'Inspect gateway.ts', status: 'done' }],
              toolCalls: [
                {
                  callId: 'call-1',
                  name: 'read_file',
                  argsPreview: 'src/shared/gateway.ts',
                  status: 'done',
                  outputPreview: '268 lines read'
                }
              ],
              usage: sampleUsage,
              durationMs: 2400,
              feedback: 'up',
              turnId: 'turn-001',
              createdAt: REF_NOW - 110_000
            }
          ]
        }
      },
      {
        method: 'getSessionMessages',
        variant: 'empty',
        request: { type: 'rpc.req', id: 'rpc-2b', method: 'getSessionMessages', args: [SAMPLE_SESSION_ID] },
        response: { type: 'rpc.res', id: 'rpc-2b', ok: true, data: [] }
      },
      {
        method: 'getSessionRuntime',
        request: { type: 'rpc.req', id: 'rpc-3', method: 'getSessionRuntime', args: [SAMPLE_SESSION_ID] },
        response: {
          type: 'rpc.res',
          id: 'rpc-3',
          ok: true,
          data: {
            sessionId: SAMPLE_SESSION_ID,
            models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', isDefault: true }],
            pendingApprovals: [
              {
                sessionId: SAMPLE_SESSION_ID,
                requestId: 'apr-001',
                kind: 'command',
                summary: 'Run unit test suite: npm run test:run',
                rawPayload: { command: 'npm run test:run' },
                createdAt: REF_NOW - 5000
              }
            ],
            recoverableError: null,
            historyCorruption: null,
            stalledSince: null,
            lastActivityLabel: 'Waiting for approval',
            activeToolCount: 1,
            supportsSteer: true,
            latestSeq: 42,
            hasActiveTurn: true
          }
        }
      },
      {
        method: 'createSession',
        request: {
          type: 'rpc.req',
          id: 'rpc-4',
          method: 'createSession',
          args: [{ projectId: SAMPLE_PROJECT_ID, title: 'New mobile task', engine: 'agy', mode: 'approve-edits' }]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-4',
          ok: true,
          data: sampleSession
        }
      },
      {
        method: 'sendPrompt',
        request: {
          type: 'rpc.req',
          id: 'rpc-5',
          method: 'sendPrompt',
          args: [{ sessionId: SAMPLE_SESSION_ID, text: 'Run tests please', mode: 'approve-edits', model: null, attachments: [] }]
        },
        response: { type: 'rpc.res', id: 'rpc-5', ok: true, data: null }
      },
      {
        method: 'abortTurn',
        request: { type: 'rpc.req', id: 'rpc-6', method: 'abortTurn', args: [SAMPLE_SESSION_ID] },
        response: { type: 'rpc.res', id: 'rpc-6', ok: true, data: null }
      },
      {
        method: 'respondApproval',
        request: {
          type: 'rpc.req',
          id: 'rpc-7',
          method: 'respondApproval',
          args: [{ sessionId: SAMPLE_SESSION_ID, requestId: 'apr-001', decision: 'allow' }]
        },
        response: { type: 'rpc.res', id: 'rpc-7', ok: true, data: null }
      },
      {
        method: 'respondUserInput',
        request: {
          type: 'rpc.req',
          id: 'rpc-8',
          method: 'respondUserInput',
          args: [{ sessionId: SAMPLE_SESSION_ID, requestId: 'qreq-001', answers: { 'q-1': ['Yes'] } }]
        },
        response: { type: 'rpc.res', id: 'rpc-8', ok: true, data: null }
      },
      {
        method: 'listSessionDiffs',
        request: { type: 'rpc.req', id: 'rpc-9', method: 'listSessionDiffs', args: [SAMPLE_SESSION_ID] },
        response: {
          type: 'rpc.res',
          id: 'rpc-9',
          ok: true,
          data: [
            {
              relPath: 'src/shared/gateway.ts',
              status: 'modified',
              hasBaseline: true,
              externalConflict: false,
              hunkCount: 1,
              addedLineCount: 2,
              removedLineCount: 1,
              diskBytes: 7420,
              updatedAt: REF_NOW - 10_000
            }
          ]
        }
      },
      {
        method: 'getFileDiff',
        request: {
          type: 'rpc.req',
          id: 'rpc-10',
          method: 'getFileDiff',
          args: [
            SAMPLE_PROJECT_ID,
            'src/shared/gateway.ts',
            { sessionId: SAMPLE_SESSION_ID, source: 'session', maxFullBytes: 262144 }
          ]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-10',
          ok: true,
          data: {
            relPath: 'src/shared/gateway.ts',
            baselineSource: 'session',
            baselineState: 'snapshot',
            baselineContent: sampleGatewayBaseline,
            diskContent: sampleGatewayDisk,
            baselineExists: true,
            diskExists: true,
            baselineBytes: sampleGatewayBaselineBytes,
            diskBytes: sampleGatewayDiskBytes,
            isBinary: false,
            canMutate: true,
            canRevert: true,
            diskSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            baselineSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            lineEnding: 'LF',
            encoding: 'utf-8',
            hunks: [
              {
                id: 'hunk-0',
                index: 0,
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                removedLines: ["export type RemoteDeviceKind = 'mobile-pwa' | 'remote-desktop'"],
                addedLines: ["export type RemoteDeviceKind = 'mobile-pwa' | 'mobile-android' | 'remote-desktop'"]
              }
            ],
            externalConflict: false,
            canUndo: false,
            latestUndoId: null,
            diskMtimeMs: REF_NOW - 10_000
          }
        }
      },
      {
        method: 'updateSession',
        request: {
          type: 'rpc.req',
          id: 'rpc-11',
          method: 'updateSession',
          args: [SAMPLE_SESSION_ID, { unread: false }]
        },
        response: { type: 'rpc.res', id: 'rpc-11', ok: true, data: sampleSession }
      },
      {
        method: 'setSessionMode',
        request: {
          type: 'rpc.req',
          id: 'rpc-12',
          method: 'setSessionMode',
          args: [SAMPLE_SESSION_ID, 'approve-edits']
        },
        response: { type: 'rpc.res', id: 'rpc-12', ok: true, data: sampleSession }
      },
      {
        method: 'getVcsStatus',
        request: {
          type: 'rpc.req',
          id: 'rpc-13',
          method: 'getVcsStatus',
          args: [SAMPLE_PROJECT_ID]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-13',
          ok: true,
          data: [
            {
              relPath: 'src/shared/gateway.ts',
              status: 'modified',
              staged: false
            },
            {
              relPath: 'src/core/gateway/LanTlsCertService.ts',
              status: 'untracked'
            },
            {
              relPath: 'src/shared/gatewayUrl.ts',
              status: 'renamed',
              staged: true,
              origPath: 'src/shared/url.ts'
            }
          ]
        }
      },
      {
        method: 'acceptDiffHunk',
        request: {
          type: 'rpc.req',
          id: 'rpc-14',
          method: 'acceptDiffHunk',
          args: [
            SAMPLE_SESSION_ID,
            'src/shared/gateway.ts',
            0,
            {
              expectedProjectId: SAMPLE_PROJECT_ID,
              expectedDiskSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              expectedBaselineSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              expectedHunkId: 'hunk-0'
            }
          ]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-14',
          ok: true,
          data: {
            view: {
              relPath: 'src/shared/gateway.ts',
              baselineSource: 'session',
              baselineState: 'snapshot',
              baselineContent: sampleGatewayDisk,
              diskContent: sampleGatewayDisk,
              baselineExists: true,
              diskExists: true,
              baselineBytes: sampleGatewayDiskBytes,
              diskBytes: sampleGatewayDiskBytes,
              isBinary: false,
              canMutate: true,
              canRevert: true,
              diskSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              baselineSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              lineEnding: 'LF',
              encoding: 'utf-8',
              hunks: [],
              externalConflict: false,
              canUndo: true,
              latestUndoId: 'undo-0001',
              diskMtimeMs: REF_NOW - 10_000
            },
            undoId: 'undo-0001'
          }
        }
      },
      {
        method: 'acceptAllDiff',
        request: {
          type: 'rpc.req',
          id: 'rpc-15',
          method: 'acceptAllDiff',
          args: [
            SAMPLE_SESSION_ID,
            'src/shared/gateway.ts',
            {
              expectedProjectId: SAMPLE_PROJECT_ID,
              expectedDiskSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
            }
          ]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-15',
          ok: true,
          data: {
            view: {
              relPath: 'src/shared/gateway.ts',
              baselineSource: 'session',
              baselineState: 'snapshot',
              baselineContent: sampleGatewayDisk,
              diskContent: sampleGatewayDisk,
              baselineExists: true,
              diskExists: true,
              baselineBytes: sampleGatewayDiskBytes,
              diskBytes: sampleGatewayDiskBytes,
              isBinary: false,
              canMutate: true,
              canRevert: true,
              diskSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              baselineSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              lineEnding: 'LF',
              encoding: 'utf-8',
              hunks: [],
              externalConflict: false,
              canUndo: true,
              latestUndoId: 'undo-0002',
              diskMtimeMs: REF_NOW - 10_000
            },
            undoId: 'undo-0002'
          }
        }
      },
      {
        method: 'transcribeAudio',
        request: {
          type: 'rpc.req',
          id: 'rpc-16',
          method: 'transcribeAudio',
          args: [
            {
              audioBase64: 'UklGRjgAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YRQAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
              mimeType: 'audio/wav',
              language: 'zh-CN'
            }
          ]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-16',
          ok: true,
          data: {
            text: '查看当前改动',
            provider: 'openai-compatible',
            model: 'whisper-1'
          }
        }
      }
    ],
    errors: [
      {
        description: 'L2/L3 policy denial (e.g. mobile-android calling createTerminal)',
        request: { type: 'rpc.req', id: 'rpc-err-1', method: 'createTerminal', args: [SAMPLE_PROJECT_ID] },
        response: {
          type: 'rpc.res',
          id: 'rpc-err-1',
          ok: false,
          code: 'REMOTE_POLICY_DENIED',
          error: '主机策略不允许此远端操作'
        }
      },
      {
        description: 'Denied sub.terminal frame responds with synthetic id "sub.terminal"',
        request: { type: 'sub.terminal', subscribe: true },
        response: {
          type: 'rpc.res',
          id: 'sub.terminal',
          ok: false,
          code: 'REMOTE_POLICY_DENIED',
          error: '终端订阅未授权'
        }
      },
      {
        description: 'L3 host-only LAN TLS method denied remotely',
        request: { type: 'rpc.req', id: 'rpc-err-2', method: 'rotateLanTlsCert', args: [] },
        response: {
          type: 'rpc.res',
          id: 'rpc-err-2',
          ok: false,
          code: 'REMOTE_POLICY_DENIED',
          error: '主机策略不允许此远端操作'
        }
      },
      {
        description: 'respondApproval race (already resolved by another client)',
        request: {
          type: 'rpc.req',
          id: 'rpc-err-3',
          method: 'respondApproval',
          args: [{ sessionId: SAMPLE_SESSION_ID, requestId: 'apr-001', decision: 'allow' }]
        },
        response: {
          type: 'rpc.res',
          id: 'rpc-err-3',
          ok: false,
          code: 'RPC_FAILED',
          error: '该审批已由其他端处理'
        }
      },
      {
        description: 'In-flight RPC concurrency limit (max 16 per connection)',
        request: { type: 'rpc.req', id: 'rpc-err-4', method: 'getWorkspace', args: [] },
        response: {
          type: 'rpc.res',
          id: 'rpc-err-4',
          ok: false,
          code: 'RPC_FAILED',
          error: '并发请求过多，请稍后重试'
        }
      },
      {
        description: 'Generic RPC execution failure',
        request: { type: 'rpc.req', id: 'rpc-err-5', method: 'getSessionMessages', args: ['missing'] },
        response: {
          type: 'rpc.res',
          id: 'rpc-err-5',
          ok: false,
          code: 'RPC_FAILED',
          error: '主机执行此操作失败'
        }
      }
    ]
  },

  'ws-replay.json': {
    $description: 'WebSocket replay.req / replay.res (normal + all 3 snapshotRequired reasons) and subscription frames',
    subscriptions: {
      subscribeSessions: { type: 'sub.sessions', subscribe: true },
      unsubscribeSessions: { type: 'sub.sessions', subscribe: false },
      subscribeTerminal: { type: 'sub.terminal', subscribe: true },
      unsubscribeTerminal: { type: 'sub.terminal', subscribe: false }
    },
    normal: {
      request: {
        type: 'replay.req',
        id: 'rep-1',
        sessionId: SAMPLE_SESSION_ID,
        afterSeq: 10,
        hostEpochId: HOST_EPOCH_ID
      },
      response: {
        type: 'replay.res',
        id: 'rep-1',
        sessionId: SAMPLE_SESSION_ID,
        hostEpochId: HOST_EPOCH_ID,
        oldestSeq: 1,
        latestSeq: 12,
        snapshotRequired: false,
        events: [
          {
            sessionId: SAMPLE_SESSION_ID,
            seq: 11,
            timestamp: REF_NOW - 2000,
            event: { type: 'text.delta', text: 'Hello ' }
          },
          {
            sessionId: SAMPLE_SESSION_ID,
            seq: 12,
            timestamp: REF_NOW - 1000,
            event: { type: 'text.delta', text: 'world.' }
          }
        ]
      }
    },
    emptyUpToDate: {
      request: {
        type: 'replay.req',
        id: 'rep-2',
        sessionId: SAMPLE_SESSION_ID,
        afterSeq: 12,
        hostEpochId: HOST_EPOCH_ID
      },
      response: {
        type: 'replay.res',
        id: 'rep-2',
        sessionId: SAMPLE_SESSION_ID,
        hostEpochId: HOST_EPOCH_ID,
        oldestSeq: 1,
        latestSeq: 12,
        snapshotRequired: false,
        events: []
      }
    },
    snapshotRequired: {
      epochMismatch: {
        request: {
          type: 'replay.req',
          id: 'rep-3',
          sessionId: SAMPLE_SESSION_ID,
          afterSeq: 12,
          hostEpochId: PREVIOUS_EPOCH_ID
        },
        response: {
          type: 'replay.res',
          id: 'rep-3',
          sessionId: SAMPLE_SESSION_ID,
          hostEpochId: HOST_EPOCH_ID,
          oldestSeq: 1,
          latestSeq: 5,
          snapshotRequired: true,
          reason: 'epoch-mismatch',
          events: []
        }
      },
      windowEvicted: {
        request: {
          type: 'replay.req',
          id: 'rep-4',
          sessionId: SAMPLE_SESSION_ID,
          afterSeq: 2,
          hostEpochId: HOST_EPOCH_ID
        },
        response: {
          type: 'replay.res',
          id: 'rep-4',
          sessionId: SAMPLE_SESSION_ID,
          hostEpochId: HOST_EPOCH_ID,
          oldestSeq: 50,
          latestSeq: 120,
          snapshotRequired: true,
          reason: 'window-evicted',
          events: []
        }
      },
      seqAhead: {
        request: {
          type: 'replay.req',
          id: 'rep-5',
          sessionId: SAMPLE_SESSION_ID,
          afterSeq: 999,
          hostEpochId: HOST_EPOCH_ID
        },
        response: {
          type: 'replay.res',
          id: 'rep-5',
          sessionId: SAMPLE_SESSION_ID,
          hostEpochId: HOST_EPOCH_ID,
          oldestSeq: 1,
          latestSeq: 120,
          snapshotRequired: true,
          reason: 'seq-ahead',
          events: []
        }
      }
    }
  },

  'ws-events.json': {
    $description: 'WebSocket event.session frames covering all UnifiedEvent variants plus control frames',
    sessionEvents: [
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 1,
          timestamp: REF_NOW,
          event: {
            type: 'session.meta',
            title: 'Implement Android gateway handshake',
            tags: ['android'],
            models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', isDefault: true }],
            activeModel: 'gemini-2.5-pro',
            commands: [{ name: '/plan', description: 'Create implementation plan' }],
            rateLimit: {
              limitId: 'primary',
              planType: 'pro',
              primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: REF_NOW + 3_600_000 }
            },
            messagesRewound: false,
            snoozedUntil: null,
            pinnedSkill: null
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 2,
          timestamp: REF_NOW + 100,
          event: { type: 'turn.started', turnId: 'turn-002' }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 3,
          timestamp: REF_NOW + 200,
          event: {
            type: 'turn.steered',
            messageId: 'msg-steer-1',
            text: 'Also cover v2 QR payloads.',
            turnId: 'turn-002',
            createdAt: REF_NOW + 200
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 4,
          timestamp: REF_NOW + 300,
          event: { type: 'text.delta', text: 'Working on it...' }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 5,
          timestamp: REF_NOW + 400,
          event: { type: 'thinking.delta', text: 'Checking pairing.ts contract' }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 6,
          timestamp: REF_NOW + 500,
          event: {
            type: 'steps.updated',
            explanation: 'Updated progress after reading files',
            steps: [
              { title: 'Read contracts', status: 'done' },
              { title: 'Export fixtures', status: 'in_progress' }
            ]
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 7,
          timestamp: REF_NOW + 600,
          event: { type: 'focus.updated', focus: 'Exporting golden fixtures' }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 8,
          timestamp: REF_NOW + 700,
          event: {
            type: 'questions.updated',
            requestId: 'qreq-001',
            questions: [
              {
                id: 'q-1',
                header: 'Confirm',
                question: 'Include v2 LAN TLS fixtures?',
                options: ['Yes', 'No'],
                isMultiSelect: false,
                isSecret: false
              }
            ]
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 9,
          timestamp: REF_NOW + 800,
          event: {
            type: 'tool.call',
            callId: 'call-2',
            name: 'run_command',
            argsPreview: 'npm run test:run',
            status: 'running',
            mutation: { kind: 'paths', paths: ['protocol/v1/manifest.json'] },
            mayMutateFiles: true,
            autoReview: { decision: 'escalated', reason: 'Remote forced approval' }
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 10,
          timestamp: REF_NOW + 900,
          event: sampleApprovalRequestEvent
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 11,
          timestamp: REF_NOW + 1000,
          event: {
            type: 'approval.resolved',
            requestId: 'apr-001',
            decision: 'allow',
            resolvedBy: 'remote',
            deviceId: 'dev-android-0001',
            resolvedAt: REF_NOW + 1000
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 12,
          timestamp: REF_NOW + 1100,
          event: { type: 'usage.updated', usage: sampleUsage }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 13,
          timestamp: REF_NOW + 1200,
          event: { type: 'warning', message: 'Deprecated config key ignored by CLI.' }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 14,
          timestamp: REF_NOW + 1300,
          event: {
            type: 'turn.stalled',
            stalledSince: REF_NOW - 90_000,
            silentMs: 91_300,
            lastActivityLabel: 'run_command',
            activeToolCount: 1
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 15,
          timestamp: REF_NOW + 1400,
          event: {
            type: 'checkpoint.created',
            checkpointId: 'ckpt-001',
            filePath: 'checkpoints/ckpt-001.md',
            summaryMarkdown: 'Compacted earlier turns.',
            triggerReason: 'auto-threshold',
            createdAt: REF_NOW + 1400
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 16,
          timestamp: REF_NOW + 1500,
          event: {
            type: 'turn.completed',
            turnId: 'turn-002',
            usage: sampleUsage,
            stopReason: 'end_turn',
            model: 'gemini-2.5-pro'
          }
        }
      },
      {
        type: 'event.session',
        envelope: {
          sessionId: SAMPLE_SESSION_ID,
          seq: 17,
          timestamp: REF_NOW + 1600,
          event: {
            type: 'error',
            message: 'Rate limit exceeded, please retry later.',
            fatal: false,
            recoverable: true,
            code: 'rate-limit'
          }
        }
      }
    ],
    controlFrames: {
      sessionRevoked: {
        type: 'session.revoked',
        reason: '设备已被主机吊销'
      },
      projectRelocated: {
        type: 'event.project_relocated',
        projectId: SAMPLE_PROJECT_ID,
        previousRootPath: 'D:\\Old\\patchbay',
        nextRootPath: 'C:\\workspace\\patchbay'
      },
      ping: {
        type: 'ping',
        ts: REF_NOW
      },
      pong: {
        type: 'pong',
        ts: REF_NOW,
        serverTs: REF_NOW + 12
      }
    }
  },

  'pairing-qr.json': {
    $description: 'Pairing QR payload (v1, v2 with LAN TLS, pure entry URL) and pairing code boundary vectors',
    notes: [
      'Patchbay uses a 31-character alphabet (2-9, A-H, J-K, M-N, P-Z): excludes 0, 1, I, L, O and INCLUDES U (differs from standard 32-char Crockford Base32 which includes 0/1 and excludes U).'
    ],
    referenceNow: REF_NOW,
    qrPayloads: {
      valid: [
        {
          name: 'v1-https-tailscale',
          raw: JSON.stringify({
            v: 1,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES
          }),
          expected: {
            v: 1,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES
          }
        },
        {
          name: 'v1-loopback-hyphenated-lowercase-code',
          raw: JSON.stringify({
            v: 1,
            baseUrl: 'http://127.0.0.1:39281/',
            code: 'abcd-2345',
            expiresAt: REF_EXPIRES
          }),
          expected: {
            v: 1,
            baseUrl: 'http://127.0.0.1:39281',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES
          }
        },
        {
          name: 'v1-strips-query-and-hash',
          raw: JSON.stringify({
            v: 1,
            baseUrl: 'https://my-pc.tailnet.ts.net/?foo=1#bar',
            code: 'WXYZ 6789',
            expiresAt: 0
          }),
          expected: {
            v: 1,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'WXYZ6789',
            expiresAt: 0
          }
        },
        {
          name: 'v2-lan-tls-single-url',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://192.168.1.100:39282'],
            tlsPinSha256: SAMPLE_PIN
          }),
          expected: {
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://192.168.1.100:39282'],
            tlsPinSha256: SAMPLE_PIN
          }
        },
        {
          name: 'v2-lan-tls-multi-url-with-loopback-base',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'http://127.0.0.1:39281',
            code: 'TUVWXYZ2',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://10.0.0.15:39282/', 'https://192.168.1.100:39282'],
            tlsPinSha256: SAMPLE_PIN
          }),
          expected: {
            v: 2,
            baseUrl: 'http://127.0.0.1:39281',
            code: 'TUVWXYZ2',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://10.0.0.15:39282', 'https://192.168.1.100:39282'],
            tlsPinSha256: SAMPLE_PIN
          }
        }
      ],
      invalid: [
        { name: 'empty', raw: '' },
        { name: 'invalid-json', raw: '{not-json' },
        { name: 'array-root', raw: '[]' },
        {
          name: 'pure-entry-url-not-json',
          raw: 'https://my-pc.tailnet.ts.net'
        },
        {
          name: 'unsupported-version',
          raw: JSON.stringify({ v: 3, baseUrl: 'https://my-pc.tailnet.ts.net', code: 'ABCD2345', expiresAt: REF_EXPIRES })
        },
        {
          name: 'missing-code',
          raw: JSON.stringify({ v: 1, baseUrl: 'https://my-pc.tailnet.ts.net', expiresAt: REF_EXPIRES })
        },
        {
          name: 'missing-baseUrl',
          raw: JSON.stringify({ v: 1, code: 'ABCD2345', expiresAt: REF_EXPIRES })
        },
        {
          name: 'expired',
          raw: JSON.stringify({ v: 1, baseUrl: 'https://my-pc.tailnet.ts.net', code: 'ABCD2345', expiresAt: REF_NOW - 1 })
        },
        {
          name: 'plain-http-non-loopback',
          raw: JSON.stringify({ v: 1, baseUrl: 'http://192.168.1.100:39281', code: 'ABCD2345', expiresAt: REF_EXPIRES })
        },
        {
          name: 'ambiguous-char-in-code',
          raw: JSON.stringify({ v: 1, baseUrl: 'https://my-pc.tailnet.ts.net', code: 'ABCD234O', expiresAt: REF_EXPIRES })
        },
        {
          name: 'v2-empty-lanUrls',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: [],
            tlsPinSha256: SAMPLE_PIN
          })
        },
        {
          name: 'v2-http-lanUrl-rejected',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['http://192.168.1.100:39282'],
            tlsPinSha256: SAMPLE_PIN
          })
        },
        {
          name: 'v2-subpath-lanUrl-rejected',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://192.168.1.100:39282/subpath'],
            tlsPinSha256: SAMPLE_PIN
          })
        },
        {
          name: 'v2-public-ip-lanUrl-rejected',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://8.8.8.8:39282'],
            tlsPinSha256: SAMPLE_PIN
          })
        },
        {
          name: 'v2-domain-lanUrl-rejected',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://evil.example:39282'],
            tlsPinSha256: SAMPLE_PIN
          })
        },
        {
          name: 'v2-loopback-lanUrl-rejected',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://127.0.0.1:39282'],
            tlsPinSha256: SAMPLE_PIN
          })
        },
        {
          name: 'v2-missing-pin',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://192.168.1.100:39282']
          })
        },
        {
          name: 'v2-invalid-pin-format',
          raw: JSON.stringify({
            v: 2,
            baseUrl: 'https://my-pc.tailnet.ts.net',
            code: 'ABCD2345',
            expiresAt: REF_EXPIRES,
            lanUrls: ['https://192.168.1.100:39282'],
            tlsPinSha256: 'sha256/too-short'
          })
        }
      ]
    },
    entryUrls: {
      valid: [
        { raw: '', expectedNormalized: null },
        { raw: 'https://my-pc.tailnet.ts.net', expectedNormalized: 'https://my-pc.tailnet.ts.net' },
        { raw: 'https://my-pc.tailnet.ts.net/', expectedNormalized: 'https://my-pc.tailnet.ts.net' },
        { raw: 'http://127.0.0.1:39281', expectedNormalized: 'http://127.0.0.1:39281' },
        { raw: 'http://localhost:39281', expectedNormalized: 'http://localhost:39281' },
        { raw: 'http://[::1]:39281', expectedNormalized: 'http://[::1]:39281' }
      ],
      invalid: [
        'http://192.168.1.10:39281',
        'https://user:pass@my-pc.tailnet.ts.net',
        'https://my-pc.tailnet.ts.net?token=abc',
        'https://my-pc.tailnet.ts.net#frag',
        'https://my-pc.tailnet.ts.net/subpath',
        'ftp://my-pc.tailnet.ts.net',
        'not-a-url'
      ],
      wsUrls: [
        { baseUrl: 'https://my-pc.tailnet.ts.net', expectedWsUrl: 'wss://my-pc.tailnet.ts.net/ws' },
        { baseUrl: 'https://my-pc.tailnet.ts.net/ws', expectedWsUrl: 'wss://my-pc.tailnet.ts.net/ws' },
        { baseUrl: 'https://192.168.1.100:39282', expectedWsUrl: 'wss://192.168.1.100:39282/ws' },
        { baseUrl: 'http://127.0.0.1:39281', expectedWsUrl: 'ws://127.0.0.1:39281/ws' }
      ],
      invalidWsUrls: ['http://192.168.1.10:39281', 'ftp://my-pc.tailnet.ts.net']
    },
    pairingCodes: {
      alphabet: '23456789ABCDEFGHJKMNPQRSTUVWXYZ',
      ambiguousChars: ['0', '1', 'I', 'L', 'O'],
      valid: [
        { raw: 'ABCD2345', expectedNormalized: 'ABCD2345', expectedDisplay: 'ABCD-2345' },
        { raw: 'abcd-2345', expectedNormalized: 'ABCD2345', expectedDisplay: 'ABCD-2345' },
        { raw: '  WXYZ 6789  ', expectedNormalized: 'WXYZ6789', expectedDisplay: 'WXYZ-6789' },
        { raw: '23456789', expectedNormalized: '23456789', expectedDisplay: '2345-6789' },
        { raw: 'ABCDEFGH', expectedNormalized: 'ABCDEFGH', expectedDisplay: 'ABCD-EFGH' },
        { raw: 'JKMNPQRS', expectedNormalized: 'JKMNPQRS', expectedDisplay: 'JKMN-PQRS' },
        { raw: 'TUVWXYZ2', expectedNormalized: 'TUVWXYZ2', expectedDisplay: 'TUVW-XYZ2' }
      ],
      invalid: [
        '',
        'ABCD234',
        'ABCD23456',
        'ABCD2340',
        'ABCD2341',
        'ABCD234I',
        'abcd234i',
        'ABCD234L',
        'abcd234l',
        'ABCD234O',
        'abcd234o',
        'ABCD_234'
      ]
    }
  }
}

const fixtureNames = Object.keys(fixtures).sort()
const serializedFixtures = new Map()
const contractHasher = crypto.createHash('sha256')
for (const name of fixtureNames) {
  const serialized = JSON.stringify(fixtures[name], null, 2) + '\n'
  serializedFixtures.set(name, serialized)
  contractHasher.update(`fixtures/${name}\n`)
  contractHasher.update(serialized, 'utf8')
}

function readGitMetadata() {
  try {
    const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim()
    return { gitCommit: gitCommit || 'unknown', dirty: status.length > 0 }
  } catch {
    return { gitCommit: 'unknown', dirty: true }
  }
}

const sourceFiles = {}
for (const rel of SOURCE_FILES) {
  const abs = path.join(repoRoot, rel)
  const buf = fs.readFileSync(abs)
  sourceFiles[rel] = {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length
  }
}

const expectedContract = {
  protocolVersion: 1,
  generatorVersion: GENERATOR_VERSION,
  packageName: pkg.name,
  version: pkg.version,
  contractHash: {
    algorithm: 'sha256',
    sha256: contractHasher.digest('hex')
  },
  sourceFiles,
  fixtures: fixtureNames.map((name) => `fixtures/${name}`)
}

const manifestPath = path.join(outDir, 'manifest.json')

if (checkOnly) {
  const drifts = []
  for (const [name, expectedText] of serializedFixtures.entries()) {
    const target = path.join(fixturesDir, name)
    if (!fs.existsSync(target)) {
      drifts.push(`Missing fixture: fixtures/${name}`)
      continue
    }
    const actualText = fs.readFileSync(target, 'utf8')
    if (actualText !== expectedText) {
      drifts.push(`Fixture drift: fixtures/${name}`)
    }
  }
  if (fs.existsSync(fixturesDir)) {
    for (const entry of fs.readdirSync(fixturesDir)) {
      if (!serializedFixtures.has(entry)) {
        drifts.push(`Unexpected extra fixture: fixtures/${entry}`)
      }
    }
  }
  if (!fs.existsSync(manifestPath)) {
    drifts.push('Missing manifest: protocol/v1/manifest.json')
  } else {
    try {
      const actualManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      if (!actualManifest || typeof actualManifest !== 'object' || Array.isArray(actualManifest)) {
        drifts.push('Manifest must be a JSON object')
      } else {
        // Ignore gitCommit / dirty values so routine commits or local edits do not cause false drift alarms,
        // while still rejecting any unknown top-level keys.
        const allowedKeys = new Set([...Object.keys(expectedContract), 'gitCommit', 'dirty'])
        for (const key of Object.keys(actualManifest)) {
          if (!allowedKeys.has(key)) {
            drifts.push(`Unexpected top-level manifest key "${key}"`)
          }
        }
        for (const key of Object.keys(expectedContract)) {
          if (JSON.stringify(actualManifest[key]) !== JSON.stringify(expectedContract[key])) {
            drifts.push(`Manifest mismatch on "${key}"`)
          }
        }
      }
    } catch (err) {
      drifts.push(`Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (drifts.length > 0) {
    console.error('Gateway contract v1 is out of date:')
    for (const line of drifts) console.error(`  - ${line}`)
    console.error('Run "npm run export:gateway-contract" to regenerate.')
    process.exit(1)
  }
  console.log(`Gateway contract v1 check passed (${fixtureNames.length} fixtures, sha256=${expectedContract.contractHash.sha256.slice(0, 12)}...).`)
  process.exit(0)
}

fs.mkdirSync(fixturesDir, { recursive: true })
for (const [name, serialized] of serializedFixtures.entries()) {
  fs.writeFileSync(path.join(fixturesDir, name), serialized, 'utf8')
}
for (const entry of fs.readdirSync(fixturesDir)) {
  if (!serializedFixtures.has(entry)) {
    fs.rmSync(path.join(fixturesDir, entry), { recursive: true, force: true })
  }
}

const { gitCommit, dirty } = readGitMetadata()
const manifest = {
  protocolVersion: expectedContract.protocolVersion,
  generatorVersion: expectedContract.generatorVersion,
  packageName: expectedContract.packageName,
  version: expectedContract.version,
  gitCommit,
  dirty,
  contractHash: expectedContract.contractHash,
  sourceFiles: expectedContract.sourceFiles,
  fixtures: expectedContract.fixtures
}

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log(`Exported Patchbay gateway contract v1 (${fixtureNames.length} fixtures) to ${path.relative(repoRoot, outDir)}`)

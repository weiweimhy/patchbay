import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import {
  HostVoiceTranscriptionError,
  HostVoiceTranscriptionService,
  isHostVoiceTranscribeReady,
  sanitizeRemoteVoiceTranscribeConfig,
  validateHostVoiceTranscribeBaseUrl
} from '@core/gateway/HostVoiceTranscriptionService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import {
  isGatewayVoiceTranscribeReady,
  validateGatewayVoiceTranscribeInput
} from '../src/renderer/utils/settingsHelpers'
import { createPatchbayPaths } from '@core/paths'

function makeSampleWavBase64(): string {
  const buf = Buffer.alloc(64, 0)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(56, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(20, 40)
  return buf.toString('base64')
}

describe('HostVoiceTranscriptionService & RemotePolicyGuard', () => {
  it('validates URLs and allows loopback http for openai-compatible only', () => {
    expect(validateHostVoiceTranscribeBaseUrl('http://127.0.0.1:8000', 'openai-compatible').valid).toBe(true)
    expect(validateHostVoiceTranscribeBaseUrl('http://192.168.1.5:8000', 'openai-compatible').valid).toBe(false)
    expect(validateHostVoiceTranscribeBaseUrl('https://api.openai.com', 'openai-compatible').valid).toBe(true)
    expect(validateHostVoiceTranscribeBaseUrl('http://127.0.0.1:8000', 'gemini').valid).toBe(false)
    expect(validateHostVoiceTranscribeBaseUrl('https://generativelanguage.googleapis.com', 'gemini').valid).toBe(true)
  })

  it('requires apiKey for remote HTTPS but allows keyless local 127.0.0.1 openai-compatible server', () => {
    expect(
      isHostVoiceTranscribeReady({
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8000',
        model: 'whisper-1',
        apiKey: ''
      })
    ).toBe(true)

    expect(
      isHostVoiceTranscribeReady({
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'https://api.openai.com',
        model: 'whisper-1',
        apiKey: ''
      })
    ).toBe(false)

    expect(
      isHostVoiceTranscribeReady({
        enabled: true,
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-flash',
        apiKey: 'AIza-test-key'
      })
    ).toBe(true)
  })

  it('transcribes WAV audio via openai-compatible provider and returns text', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ text: '  跑一下单测  ' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    const service = new HostVoiceTranscriptionService({ fetchImpl: fetchMock })
    const result = await service.transcribe(
      {
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8000',
        model: 'whisper-1',
        apiKey: ''
      },
      {
        audioBase64: makeSampleWavBase64(),
        mimeType: 'audio/wav',
        language: 'zh-CN'
      }
    )
    expect(result).toEqual({
      text: '跑一下单测',
      provider: 'openai-compatible',
      model: 'whisper-1'
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://127.0.0.1:8000/v1/audio/transcriptions')
  })

  it('transcribes WAV audio via gemini provider with x-goog-api-key header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '检查 Diff 改动' }] } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const service = new HostVoiceTranscriptionService({ fetchImpl: fetchMock })
    const result = await service.transcribe(
      {
        enabled: true,
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-flash',
        apiKey: 'AIza-secret'
      },
      {
        audioBase64: makeSampleWavBase64(),
        mimeType: 'audio/wav'
      }
    )
    expect(result.text).toBe('检查 Diff 改动')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
    )
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIza-secret')
  })

  it('rejects non-WAV payloads with HostVoiceTranscriptionError', async () => {
    const service = new HostVoiceTranscriptionService()
    await expect(
      service.transcribe(
        {
          enabled: true,
          provider: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:8000',
          model: 'whisper-1',
          apiKey: ''
        },
        {
          audioBase64: Buffer.from('not a wav payload at all, definitely invalid header bytes here').toString('base64'),
          mimeType: 'audio/wav'
        }
      )
    ).rejects.toBeInstanceOf(HostVoiceTranscriptionError)
  })

  it('gates transcribeAudio in RemotePolicyGuard and redacts apiKey from getSettings', () => {
    const guard = new RemotePolicyGuard(createPatchbayPaths(path.join(os.tmpdir(), 'pb-voice-test')))
    const disabledCfg = {
      ...DEFAULT_REMOTE_GATEWAY,
      voiceTranscribe: sanitizeRemoteVoiceTranscribeConfig({ enabled: false })
    }
    expect(guard.effectivePolicy(disabledCfg, 'mobile-android').allowRemoteVoiceTranscribe).toBe(false)
    expect(
      guard.evaluateRpc(
        'transcribeAudio',
        [{ audioBase64: makeSampleWavBase64(), mimeType: 'audio/wav' }],
        disabledCfg,
        'mobile-android'
      ).allowed
    ).toBe(false)

    const enabledCfg = {
      ...DEFAULT_REMOTE_GATEWAY,
      voiceTranscribe: sanitizeRemoteVoiceTranscribeConfig({
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'https://api.openai.com',
        model: 'whisper-1',
        apiKey: 'sk-secret-key'
      })
    }
    expect(guard.effectivePolicy(enabledCfg, 'mobile-android').allowRemoteVoiceTranscribe).toBe(true)
    expect(
      guard.evaluateRpc(
        'transcribeAudio',
        [{ audioBase64: makeSampleWavBase64(), mimeType: 'audio/wav' }],
        enabledCfg,
        'mobile-android'
      ).allowed
    ).toBe(true)

    const redacted = guard.redactSettings({
      svnPath: null,
      defaultEngine: 'agy',
      defaultMode: 'approve-edits',
      autoCompact: { enabled: false, maxTokens: null, contextRatio: null, overrides: {} },
      ttl: {
        tmpAndTrashDays: 7,
        acceptedBaselinesDays: 7,
        pendingBaselinesDays: 14,
        checkpointsAndHandoffDays: 30,
        maxDiskBytes: 1024 * 1024 * 1024
      },
      pluginDock: { collapsed: true, width: 360, activePluginId: null, autoHibernateMinutes: null },
      externalIde: { preset: 'vscode', executablePath: null, argsTemplate: [] },
      remoteGateway: enabledCfg
    })
    expect(redacted.remoteGateway?.voiceTranscribe?.apiKey).toBe('[configured]')
  })

  it('accepts zh-Hans-CN language tag, normalizes Gemini base64, and guards mimeType/null language', async () => {
    const capturedForms: FormData[] = []
    const openAiFetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      capturedForms.push(init?.body as FormData)
      return new Response(JSON.stringify({ text: '中文识别成功' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })
    const openAiService = new HostVoiceTranscriptionService({ fetchImpl: openAiFetch })
    await openAiService.transcribe(
      {
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8000',
        model: 'whisper-1',
        apiKey: ''
      },
      {
        audioBase64: makeSampleWavBase64(),
        mimeType: 'audio/wav',
        language: 'zh-Hans-CN'
      }
    )
    expect(capturedForms[0]?.get('language')).toBe('zh')

    const geminiBodies: string[] = []
    const geminiFetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      geminiBodies.push(String(init?.body ?? ''))
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
    const geminiService = new HostVoiceTranscriptionService({ fetchImpl: geminiFetch })
    const rawBase64 = makeSampleWavBase64()
    const wrappedBase64 = `${rawBase64.slice(0, 16)}\n${rawBase64.slice(16)}`
    await geminiService.transcribe(
      {
        enabled: true,
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-flash',
        apiKey: 'AIza-secret'
      },
      {
        audioBase64: wrappedBase64,
        mimeType: 'audio/wav'
      }
    )
    const parsedBody = JSON.parse(geminiBodies[0]!)
    expect(parsedBody.contents[0].parts[1].inlineData.data).toBe(rawBase64)

    const guard = new RemotePolicyGuard(createPatchbayPaths(path.join(os.tmpdir(), 'pb-voice-guard')))
    const readyCfg = {
      ...DEFAULT_REMOTE_GATEWAY,
      voiceTranscribe: sanitizeRemoteVoiceTranscribeConfig({
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8000',
        model: 'whisper-1',
        apiKey: ''
      })
    }
    expect(
      guard.evaluateRpc('transcribeAudio', [{ audioBase64: rawBase64 }], readyCfg, 'mobile-android').allowed
    ).toBe(false)
    const nullLangVerdict = guard.evaluateRpc(
      'transcribeAudio',
      [{ audioBase64: rawBase64, mimeType: 'audio/wav', language: null }],
      readyCfg,
      'mobile-android'
    )
    expect(nullLangVerdict.allowed).toBe(true)
    expect(nullLangVerdict.args[0]).toEqual({ audioBase64: rawBase64, mimeType: 'audio/wav' })
  })

  it('validates desktop voice transcribe form drafts and readiness state', () => {
    expect(
      validateGatewayVoiceTranscribeInput({
        voiceTranscribeEnabled: true,
        voiceTranscribeProvider: 'openai-compatible',
        voiceTranscribeBaseUrlInput: 'https://api.openai.com',
        voiceTranscribeModelInput: 'whisper-1',
        voiceTranscribeApiKeyInput: ''
      }).apiKeyError
    ).toBeTruthy()

    expect(
      validateGatewayVoiceTranscribeInput({
        voiceTranscribeEnabled: true,
        voiceTranscribeProvider: 'openai-compatible',
        voiceTranscribeBaseUrlInput: 'http://192.168.1.5:8000',
        voiceTranscribeModelInput: 'whisper-1',
        voiceTranscribeApiKeyInput: 'sk-test'
      }).baseUrlError
    ).toBeTruthy()

    expect(
      validateGatewayVoiceTranscribeInput({
        voiceTranscribeEnabled: true,
        voiceTranscribeProvider: 'openai-compatible',
        voiceTranscribeBaseUrlInput: 'http://127.0.0.1:8000',
        voiceTranscribeModelInput: 'whisper-1',
        voiceTranscribeApiKeyInput: ''
      }).valid
    ).toBe(true)

    expect(
      isGatewayVoiceTranscribeReady({
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'https://api.openai.com',
        model: 'whisper-1',
        apiKey: ''
      })
    ).toBe(false)
  })
})

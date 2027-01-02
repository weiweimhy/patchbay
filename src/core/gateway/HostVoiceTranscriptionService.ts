import type {
  RemoteVoiceTranscribeConfig,
  RemoteVoiceTranscribeProvider,
  TranscribeAudioInput,
  TranscribeAudioResult
} from '@shared/gateway'

export const MAX_REMOTE_VOICE_AUDIO_BYTES = 4 * 1024 * 1024
export const MAX_REMOTE_VOICE_BASE64_CHARS = 6 * 1024 * 1024
export const DEFAULT_OPENAI_VOICE_BASE_URL = 'https://api.openai.com'
export const DEFAULT_OPENAI_VOICE_MODEL = 'whisper-1'
export const DEFAULT_GEMINI_VOICE_BASE_URL = 'https://generativelanguage.googleapis.com'
export const DEFAULT_GEMINI_VOICE_MODEL = 'gemini-2.5-flash'
const REQUEST_TIMEOUT_MS = 45_000
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_REQUESTS = 20

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/
const SAFE_LANGUAGE_RE = /^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const STATIC_TECH_TERMS = [
  'Patchbay',
  'Kotlin',
  'Jetpack Compose',
  'Gradle',
  'Android',
  'OkHttp',
  'WebSocket',
  'TypeScript',
  'JavaScript',
  'React',
  'Electron',
  'Node.js',
  'Python',
  'Git',
  'Diff',
  'Hunk',
  'API',
  'RPC',
  'HTTPS',
  'TLS',
  'Codex',
  'Gemini',
  'OpenAI',
  'Whisper'
]

const OPENAI_STATIC_PROMPT = STATIC_TECH_TERMS.join(', ')
const GEMINI_STATIC_INSTRUCTION =
  'Transcribe the spoken audio verbatim in its original language (including mixed Chinese and English). ' +
  `Preserve technical terms accurately when spoken: ${OPENAI_STATIC_PROMPT}. ` +
  'Output only the transcribed plain text without explanations, translation, or markdown.'

export const DEFAULT_REMOTE_VOICE_TRANSCRIBE: RemoteVoiceTranscribeConfig = {
  enabled: false,
  provider: 'openai-compatible',
  baseUrl: DEFAULT_OPENAI_VOICE_BASE_URL,
  model: DEFAULT_OPENAI_VOICE_MODEL,
  apiKey: ''
}

export class HostVoiceTranscriptionError extends Error {
  readonly safeRemoteMessage: string

  constructor(safeRemoteMessage: string, cause?: unknown) {
    super(safeRemoteMessage, cause !== undefined ? { cause } : undefined)
    this.name = 'HostVoiceTranscriptionError'
    this.safeRemoteMessage = safeRemoteMessage
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

export function validateHostVoiceTranscribeBaseUrl(
  rawUrl: string,
  provider: RemoteVoiceTranscribeProvider
): { valid: boolean; normalized: string | null; isLoopback: boolean; error: string | null } {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { valid: false, normalized: null, isLoopback: false, error: '请输入语音转写服务地址' }
  }
  if (trimmed.length > 512 || /\s/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    return { valid: false, normalized: null, isLoopback: false, error: '语音转写服务地址格式无效' }
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return {
      valid: false,
      normalized: null,
      isLoopback: false,
      error: '语音转写服务地址不能包含查询参数或片段标识'
    }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { valid: false, normalized: null, isLoopback: false, error: '语音转写服务地址格式无效' }
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: null,
      isLoopback: false,
      error: '语音转写服务地址不能内嵌账号密码'
    }
  }
  const loopback = isLoopbackHostname(parsed.hostname)
  if (provider === 'gemini') {
    if (parsed.protocol !== 'https:') {
      return {
        valid: false,
        normalized: null,
        isLoopback: loopback,
        error: 'Gemini 服务地址必须使用 https://'
      }
    }
  } else {
    const allowedProtocol = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback)
    if (!allowedProtocol) {
      return {
        valid: false,
        normalized: null,
        isLoopback: loopback,
        error: '非本机地址必须使用 https://（仅本机 127.0.0.1 / localhost 允许 http://）'
      }
    }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  const normalized = `${parsed.origin}${cleanPath}`
  return { valid: true, normalized, isLoopback: loopback, error: null }
}

export function normalizeHostVoiceModel(
  rawModel: string,
  provider: RemoteVoiceTranscribeProvider
): string | null {
  const trimmed = rawModel.trim()
  if (!trimmed || trimmed.length > 128) return null
  const candidate =
    provider === 'gemini' && trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed
  if (!candidate || candidate.includes('..') || !SAFE_MODEL_RE.test(candidate)) return null
  return candidate
}

export function sanitizeRemoteVoiceTranscribeConfig(
  raw?: Partial<RemoteVoiceTranscribeConfig> | null
): RemoteVoiceTranscribeConfig {
  const provider: RemoteVoiceTranscribeProvider =
    raw?.provider === 'gemini' ? 'gemini' : 'openai-compatible'
  const fallbackBaseUrl =
    provider === 'gemini' ? DEFAULT_GEMINI_VOICE_BASE_URL : DEFAULT_OPENAI_VOICE_BASE_URL
  const fallbackModel =
    provider === 'gemini' ? DEFAULT_GEMINI_VOICE_MODEL : DEFAULT_OPENAI_VOICE_MODEL

  const rawBaseUrl = typeof raw?.baseUrl === 'string' ? raw.baseUrl.trim() : ''
  const urlCheck = rawBaseUrl
    ? validateHostVoiceTranscribeBaseUrl(rawBaseUrl, provider)
    : { valid: false, normalized: null, isLoopback: false, error: null }
  const baseUrl = urlCheck.valid && urlCheck.normalized ? urlCheck.normalized : fallbackBaseUrl

  const rawModel = typeof raw?.model === 'string' ? raw.model.trim() : ''
  const normalizedModel = rawModel ? normalizeHostVoiceModel(rawModel, provider) : null
  const model = normalizedModel ?? fallbackModel

  const rawApiKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
  const apiKey = rawApiKey && !CONTROL_CHAR_RE.test(rawApiKey) ? rawApiKey : ''

  return {
    enabled: raw?.enabled === true,
    provider,
    baseUrl,
    model,
    apiKey
  }
}

export function isHostVoiceTranscribeReady(config?: RemoteVoiceTranscribeConfig | null): boolean {
  if (!config || config.enabled !== true) return false
  const provider: RemoteVoiceTranscribeProvider =
    config.provider === 'gemini' ? 'gemini' : 'openai-compatible'
  const urlCheck = validateHostVoiceTranscribeBaseUrl(config.baseUrl ?? '', provider)
  if (!urlCheck.valid) return false
  const model = normalizeHostVoiceModel(config.model ?? '', provider)
  if (!model) return false
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : ''
  if (CONTROL_CHAR_RE.test(apiKey)) return false
  // Local loopback OpenAI-compatible servers (e.g. whisper.cpp / faster-whisper-server) may not require an API key.
  if (provider === 'openai-compatible' && urlCheck.isLoopback) {
    return true
  }
  return apiKey.length > 0
}

export function resolveOpenAiTranscriptionUrl(normalizedBaseUrl: string): string {
  if (normalizedBaseUrl.endsWith('/audio/transcriptions')) return normalizedBaseUrl
  if (normalizedBaseUrl.endsWith('/v1')) return `${normalizedBaseUrl}/audio/transcriptions`
  return `${normalizedBaseUrl}/v1/audio/transcriptions`
}

export function resolveGeminiGenerateContentUrl(
  normalizedBaseUrl: string,
  normalizedModel: string
): string {
  if (normalizedBaseUrl.endsWith('/v1beta') || normalizedBaseUrl.endsWith('/v1')) {
    return `${normalizedBaseUrl}/models/${normalizedModel}:generateContent`
  }
  return `${normalizedBaseUrl}/v1beta/models/${normalizedModel}:generateContent`
}

function isLikelyWavBuffer(buf: Buffer): boolean {
  if (buf.length <= 44) return false
  return (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE'
  )
}

export interface HostVoiceTranscriptionServiceOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
}

export class HostVoiceTranscriptionService {
  private readonly requestTimestamps: number[] = []
  private readonly fetchImpl: typeof fetch
  private readonly nowFn: () => number
  private readonly timeoutMs: number

  constructor(options: HostVoiceTranscriptionServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.nowFn = options.now ?? (() => Date.now())
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  }

  private checkRateLimit(): boolean {
    const now = this.nowFn()
    while (
      this.requestTimestamps.length > 0 &&
      now - this.requestTimestamps[0]! >= RATE_LIMIT_WINDOW_MS
    ) {
      this.requestTimestamps.shift()
    }
    if (this.requestTimestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
      return false
    }
    this.requestTimestamps.push(now)
    return true
  }

  async transcribe(
    config: RemoteVoiceTranscribeConfig | null | undefined,
    input: TranscribeAudioInput
  ): Promise<TranscribeAudioResult> {
    if (!isHostVoiceTranscribeReady(config)) {
      throw new HostVoiceTranscriptionError('宿主尚未启用或配置完成语音转写服务，请在桌面端设置中配置')
    }
    if (!this.checkRateLimit()) {
      throw new HostVoiceTranscriptionError('语音转写请求过于频繁，请稍后重试')
    }
    if (input.mimeType !== 'audio/wav') {
      throw new HostVoiceTranscriptionError('暂仅支持 WAV 格式语音转写')
    }
    const rawBase64 = typeof input.audioBase64 === 'string' ? input.audioBase64.trim() : ''
    if (!rawBase64 || rawBase64.length > MAX_REMOTE_VOICE_BASE64_CHARS) {
      throw new HostVoiceTranscriptionError('录音数据无效或超出大小限制')
    }
    const language =
      typeof input.language === 'string' && SAFE_LANGUAGE_RE.test(input.language.trim())
        ? input.language.trim().split(/[-_]/)[0]!.toLowerCase()
        : undefined

    const wavBuffer = Buffer.from(rawBase64, 'base64')
    try {
      if (wavBuffer.length <= 44 || wavBuffer.length > MAX_REMOTE_VOICE_AUDIO_BYTES) {
        throw new HostVoiceTranscriptionError('录音数据过短或超过 4 MB 上限')
      }
      if (!isLikelyWavBuffer(wavBuffer)) {
        throw new HostVoiceTranscriptionError('无效的 WAV 音频头')
      }

      const provider = config!.provider
      const urlCheck = validateHostVoiceTranscribeBaseUrl(config!.baseUrl, provider)
      const normalizedModel = normalizeHostVoiceModel(config!.model, provider)
      if (!urlCheck.valid || !urlCheck.normalized || !normalizedModel) {
        throw new HostVoiceTranscriptionError('宿主语音转写服务地址或模型配置无效')
      }
      const apiKey = (config!.apiKey ?? '').trim()

      const text =
        provider === 'gemini'
          ? await this.transcribeWithGemini(
              urlCheck.normalized,
              normalizedModel,
              apiKey,
              wavBuffer.toString('base64')
            )
          : await this.transcribeWithOpenAi(
              urlCheck.normalized,
              normalizedModel,
              apiKey,
              wavBuffer,
              language
            )

      const cleaned = text.trim()
      if (!cleaned) {
        throw new HostVoiceTranscriptionError('未识别到清晰语音，请重试')
      }
      return {
        text: cleaned,
        provider,
        model: normalizedModel
      }
    } finally {
      wavBuffer.fill(0)
    }
  }

  private async transcribeWithOpenAi(
    normalizedBaseUrl: string,
    model: string,
    apiKey: string,
    wavBuffer: Buffer,
    language?: string
  ): Promise<string> {
    const endpoint = resolveOpenAiTranscriptionUrl(normalizedBaseUrl)
    const form = new FormData()
    const bytesCopy = new Uint8Array(wavBuffer.byteLength)
    bytesCopy.set(wavBuffer)
    form.append('file', new Blob([bytesCopy], { type: 'audio/wav' }), 'voice.wav')
    form.append('model', model)
    form.append('prompt', OPENAI_STATIC_PROMPT)
    if (language) {
      form.append('language', language)
    }

    const headers: Record<string, string> = {}
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const response = await this.fetchWithTimeout(endpoint, {
      method: 'POST',
      headers,
      body: form
    })

    if (!response.ok) {
      throw this.mapHttpFailure(response.status)
    }

    const rawText = await response.text()
    const trimmed = rawText.trim()
    if (!trimmed) return ''
    try {
      const parsed = JSON.parse(trimmed) as { text?: unknown }
      if (typeof parsed?.text === 'string') return parsed.text
    } catch {
      // Some OpenAI-compatible servers return plain text when response_format is text.
      return trimmed
    }
    return ''
  }

  private async transcribeWithGemini(
    normalizedBaseUrl: string,
    model: string,
    apiKey: string,
    audioBase64: string
  ): Promise<string> {
    const endpoint = resolveGeminiGenerateContentUrl(normalizedBaseUrl, model)
    const body = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: GEMINI_STATIC_INSTRUCTION },
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: audioBase64
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0
      }
    })

    const response = await this.fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body
    })

    if (!response.ok) {
      throw this.mapHttpFailure(response.status)
    }

    const payload = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: unknown }> }
      }>
    }
    const parts = payload.candidates?.[0]?.content?.parts ?? []
    return parts
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim()
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      return await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: controller.signal
      })
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new HostVoiceTranscriptionError('宿主语音转写请求超时，请重试', err)
      }
      throw new HostVoiceTranscriptionError('宿主无法连接到语音转写服务，请检查桌面端配置与网络', err)
    } finally {
      clearTimeout(timer)
    }
  }

  private mapHttpFailure(status: number): HostVoiceTranscriptionError {
    if (status === 401 || status === 403) {
      return new HostVoiceTranscriptionError('宿主语音转写服务鉴权失败，请检查桌面端 API Key')
    }
    if (status === 429) {
      return new HostVoiceTranscriptionError('宿主语音转写服务触发限流，请稍后重试')
    }
    if (status >= 500) {
      return new HostVoiceTranscriptionError(`宿主语音转写上游服务异常（HTTP ${status}）`)
    }
    return new HostVoiceTranscriptionError(`宿主语音转写请求失败（HTTP ${status}）`)
  }
}

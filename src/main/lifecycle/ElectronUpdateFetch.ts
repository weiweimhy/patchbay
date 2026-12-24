import type {
  UpdateDownloadFetchFn,
  UpdateDownloadResponseLike
} from '@core/services/AppUpdateInstallerService'

export interface ElectronClientRequestLike {
  setHeader(name: string, value: string): void
  on(
    event: 'redirect',
    listener: (
      statusCode: number,
      method: string,
      redirectUrl: string,
      responseHeaders: Record<string, string[]>
    ) => void
  ): unknown
  on(event: 'response', listener: (response: ElectronIncomingMessageLike) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'abort', listener: () => void): unknown
  abort(): void
  end(): void
}

export interface ElectronIncomingMessageLike {
  statusCode: number
  headers: Record<string, string | string[]>
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'aborted', listener: () => void): unknown
}

export type ElectronNetRequestFactory = (options: {
  url: string
  method: string
  redirect: 'manual'
}) => ElectronClientRequestLike

function createAbortError(message = 'The operation was aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function buildHeadersAdapter(
  rawHeaders: Record<string, string | string[]>,
  overrideLocation?: string
): { get(name: string): string | null } {
  const map = new Map<string, string>()
  for (const [key, value] of Object.entries(rawHeaders)) {
    const normalized = Array.isArray(value) ? value.join(', ') : String(value)
    map.set(key.toLowerCase(), normalized)
  }
  if (overrideLocation) {
    map.set('location', overrideLocation)
  }
  return {
    get(name: string): string | null {
      return map.get(name.toLowerCase()) ?? null
    }
  }
}

function applyRequestHeaders(req: ElectronClientRequestLike, headers?: RequestInit['headers']): void {
  if (!headers) return
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      req.setHeader(key, value)
    })
    return
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      req.setHeader(key, value)
    }
    return
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      req.setHeader(key, String(value))
    }
  }
}

async function readStreamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

/**
 * Electron 45's `net.fetch(..., { redirect: 'manual' })` rejects with
 * `Error: Redirect was cancelled` on HTTP 3xx responses instead of exposing
 * the redirect status and `Location` header.
 *
 * This adapter wraps `electron.net.request({ redirect: 'manual' })` so
 * Patchbay preserves Chromium's proxy/certificate stack while returning raw
 * 3xx responses to `AppUpdateInstallerService`'s allowlist redirect loop and
 * propagating `AbortSignal` across the entire response body streaming phase.
 */
export function createElectronUpdateDownloadFetch(
  requestFactory: ElectronNetRequestFactory
): UpdateDownloadFetchFn {
  const createRequest = requestFactory

  return (input: string, init?: RequestInit): Promise<UpdateDownloadResponseLike> => {
    const signal = init?.signal ?? undefined
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }

    return new Promise<UpdateDownloadResponseLike>((resolve, reject) => {
      const req = createRequest({
        url: input,
        method: init?.method ?? 'GET',
        redirect: 'manual'
      })

      let settled = false
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
      let streamClosed = false

      const detachAbort = () => {
        signal?.removeEventListener('abort', onAbort)
      }

      const failStream = (err: Error) => {
        if (streamClosed) return
        streamClosed = true
        detachAbort()
        try {
          streamController?.error(err)
        } catch {
          // stream already closed or errored
        }
      }

      const closeStream = () => {
        if (streamClosed) return
        streamClosed = true
        detachAbort()
        try {
          streamController?.close()
        } catch {
          // stream already closed or errored
        }
      }

      const onAbort = () => {
        const abortErr = createAbortError()
        try {
          req.abort()
        } catch {
          // ignore abort failure
        }
        if (!settled) {
          settled = true
          detachAbort()
          reject(abortErr)
          return
        }
        failStream(abortErr)
      }

      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        applyRequestHeaders(req, init?.headers)
      } catch (err) {
        settled = true
        detachAbort()
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
        if (settled) return
        settled = true
        detachAbort()
        // Do not call followRedirect(); abort so Chromium stops this hop cleanly
        try {
          req.abort()
        } catch {
          // ignore
        }
        resolve({
          ok: false,
          status: statusCode,
          headers: buildHeadersAdapter(responseHeaders ?? {}, redirectUrl),
          body: null,
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0)
        })
      })

      req.on('response', (response) => {
        if (settled) return
        settled = true

        const status = response.statusCode
        const headers = buildHeadersAdapter(response.headers ?? {})

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller
            if (signal?.aborted) {
              failStream(createAbortError())
              try {
                req.abort()
              } catch {
                // ignore
              }
              return
            }
            // Per Electron IncomingMessage docs, 'end' must be attached before 'data'
            response.on('end', () => {
              closeStream()
            })
            response.on('error', (err) => {
              failStream(err instanceof Error ? err : new Error(String(err)))
            })
            response.on('aborted', () => {
              failStream(createAbortError('下载连接被中止'))
            })
            response.on('data', (chunk) => {
              if (streamClosed) return
              try {
                controller.enqueue(
                  new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                )
              } catch {
                // ignore if cancelled
              }
            })
          },
          cancel() {
            streamClosed = true
            detachAbort()
            try {
              req.abort()
            } catch {
              // ignore
            }
          }
        })

        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers,
          body,
          text: async () => (await readStreamToBuffer(body)).toString('utf8'),
          arrayBuffer: async () => {
            const buf = await readStreamToBuffer(body)
            const out = new ArrayBuffer(buf.byteLength)
            new Uint8Array(out).set(buf)
            return out
          }
        })
      })

      req.on('error', (err) => {
        const error = err instanceof Error ? err : new Error(String(err))
        if (!settled) {
          settled = true
          detachAbort()
          reject(error)
          return
        }
        failStream(error)
      })

      req.on('abort', () => {
        const abortErr = createAbortError()
        if (!settled) {
          settled = true
          detachAbort()
          reject(abortErr)
          return
        }
        failStream(abortErr)
      })

      try {
        req.end()
      } catch (err) {
        if (!settled) {
          settled = true
          detachAbort()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }
}

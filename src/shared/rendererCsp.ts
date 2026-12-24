/**
 * Single source of truth for Patchbay's production renderer Content-Security-Policy.
 * Shared between Electron main (`onHeadersReceived`) and Vite production HTML build
 * (`<meta http-equiv="Content-Security-Policy">`) so packaged `file://` documents
 * enforce CSP directly even when HTTP response header hooks do not apply.
 */
export const PRODUCTION_RENDERER_CSP_DIRECTIVES: readonly string[] = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "frame-src 'self' blob:",
  "connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
]

export const PRODUCTION_RENDERER_CSP = PRODUCTION_RENDERER_CSP_DIRECTIVES.join('; ')

/**
 * Strips directives unsupported inside `<meta http-equiv="Content-Security-Policy">`
 * (notably `frame-ancestors`, which browsers ignore with a console warning in `<meta>`).
 */
export function buildProductionMetaCsp(csp: string = PRODUCTION_RENDERER_CSP): string {
  return csp
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^frame-ancestors(?:\s|$)/i.test(part))
    .join('; ')
}

export const PRODUCTION_RENDERER_META_CSP = buildProductionMetaCsp(PRODUCTION_RENDERER_CSP)

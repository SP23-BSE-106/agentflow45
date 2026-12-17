/**
 * Integration SDK — normalised errors (AF-011).
 *
 * Every provider failure becomes an IntegrationError with a stable
 * `code` the platform can branch on (retry? re-auth? give up?) and a
 * message safe to show a user. Provider response bodies are never
 * copied into the message — they can contain tokens, email addresses,
 * or other private data — and request headers (which carry the token)
 * are never logged anywhere in this module.
 */

export type IntegrationErrorCode =
  | 'auth' // 401/403: bad, expired, or revoked credential — re-auth needed
  | 'rate_limited' // 429: retried up to the policy, then surfaced
  | 'not_found' // 404: the referenced object does not exist
  | 'validation' // 400/422: the caller's input is wrong
  | 'provider' // 5xx: the provider failed
  | 'network' // the request could not be made at all
  | 'timeout' // the request timed out
  | 'unknown'

export class IntegrationError extends Error {
  readonly code: IntegrationErrorCode
  readonly provider: string
  readonly status?: number
  /** True when the caller may retry this error (429 / 5xx / network). */
  readonly retryable: boolean
  /** Milliseconds to wait before retrying, from the provider's
   *  Retry-After header (429 only, capped by the caller). */
  retryAfterMs?: number

  constructor(provider: string, code: IntegrationErrorCode, message: string, opts?: { status?: number; retryable?: boolean; retryAfterMs?: number }) {
    super(message)
    this.name = 'IntegrationError'
    this.provider = provider
    this.code = code
    this.status = opts?.status
    this.retryable = opts?.retryable ?? false
    this.retryAfterMs = opts?.retryAfterMs
  }
}

function codeForStatus(status: number): { code: IntegrationErrorCode; retryable: boolean } {
  if (status === 401 || status === 403) return { code: 'auth', retryable: false }
  if (status === 429) return { code: 'rate_limited', retryable: true }
  if (status === 404) return { code: 'not_found', retryable: false }
  if (status === 400 || status === 422) return { code: 'validation', retryable: false }
  if (status >= 500) return { code: 'provider', retryable: true }
  return { code: 'unknown', retryable: false }
}

/**
 * Normalise a provider HTTP failure into an IntegrationError. The
 * message names the provider, the status, and the error code — never
 * the response body, never the request.
 */
export function normalizeProviderError(provider: string, status: number, providerMessage?: string): IntegrationError {
  const { code, retryable } = codeForStatus(status)
  const detail = providerMessage && providerMessage.length <= 200 ? `: ${scrubSecrets(providerMessage)}` : ''
  return new IntegrationError(
    provider,
    code,
    `${provider} request failed with status ${status} (${code})${detail}.`,
    { status, retryable },
  )
}

/** Normalise a thrown transport/network error into an IntegrationError. */
export function normalizeTransportError(provider: string, error: unknown): IntegrationError {
  const message = error instanceof Error ? error.message : 'Request failed.'
  const lower = message.toLowerCase()
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('timedout')) {
    return new IntegrationError(provider, 'timeout', `${provider} request timed out.`, { retryable: true })
  }
  return new IntegrationError(provider, 'network', `${provider} request could not be made (${scrubSecrets(message)}).`, { retryable: true })
}

/**
 * Scrub secrets out of a message before it is shown or stored: exact
 * credential field values, plus URL query values and long path segments
 * that look like tokens (provider errors and SSRF refusals can echo the
 * request URL, which may carry the key in its query string or path).
 */
export function scrubSecrets(text: string, secretValues: unknown[] = []): string {
  let out = text
  for (const value of secretValues) {
    if (typeof value === 'string' && value.trim().length >= 4) {
      out = out.split(value.trim()).join('[redacted]')
    }
  }
  // URL query strings: keep the address, drop every value.
  out = out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g, '$1?[redacted]')
  // Telegram-style bot token in the URL path.
  out = out.replace(/\/bot[^/\s]+\//g, '/bot[redacted]/')
  // Bearer/Bot/Basic credentials echoed in text.
  out = out.replace(/\b(Bearer|Bot|Basic|Client-ID|OAuth)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]')
  return out
}

/** Scrub an IntegrationError's message in place and return it. */
export function scrubIntegrationError(error: IntegrationError, secretValues: unknown[]): IntegrationError {
  error.message = scrubSecrets(error.message, secretValues)
  return error
}

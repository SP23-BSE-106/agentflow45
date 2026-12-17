/**
 * Integration SDK — transport, retry, pagination (AF-011).
 *
 * The transport is the one seam between an adapter and the network:
 * production uses the SSRF-guarded fetch transport (`fetchPinnedUrl`,
 * same guard as the HTTP node — private/loopback addresses refused,
 * body capped, time-boxed); tests inject a stub transport that answers
 * from canned routes and records every call, so no test ever touches
 * a real provider.
 *
 * Retry policy: 429 and 5xx (and network errors) are retried with
 * exponential backoff, honouring Retry-After when the provider sends
 * one (capped at 30 s) — but ONLY for idempotent calls. A non-idempotent
 * POST/PATCH is never retried: the first attempt may have succeeded on
 * the provider side, and a retry would duplicate the side effect (a
 * second message, a second charge). 401/403/404/400 are never retried.
 */

import { fetchPinnedUrl } from '@/lib/ssrf'
import { IntegrationError, normalizeProviderError, normalizeTransportError } from './errors'
import type { IntegrationTransport, TransportRequest, TransportResponse } from './types'
import { sleep } from '@/lib/sleep'

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_RETRY_AFTER_MS = 30_000

/** Production transport: every request goes through the SSRF guard. */
export function createFetchTransport(opts?: { timeoutMs?: number }): IntegrationTransport {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return async (req: TransportRequest): Promise<TransportResponse> => {
    const result = await fetchPinnedUrl(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      timeoutMs,
    })
    return { status: result.status, headers: result.headers, text: result.text }
  }
}

/** A stub route: method + URL match (substring or regex) + responder. */
export type StubRoute = {
  method: string
  pattern: string | RegExp
  respond: (req: TransportRequest) => TransportResponse | { status: number; json: unknown; headers?: Record<string, string> }
}

export type StubTransport = IntegrationTransport & {
  /** Every request the stub received, in order (for assertions). */
  calls: TransportRequest[]
}

function toResponse(res: TransportResponse | { status: number; json: unknown; headers?: Record<string, string> }): TransportResponse {
  if ('text' in res && typeof res.text === 'string') return res
  const asJson = res as { status: number; json: unknown; headers?: Record<string, string> }
  return { status: asJson.status, headers: asJson.headers ?? { 'content-type': 'application/json' }, text: JSON.stringify(asJson.json) }
}

/**
 * Test-only stub transport. First matching route wins; a request with
 * no matching route gets a 404 stub response, so an adapter calling an
 * un-stubbed endpoint fails honestly instead of silently passing.
 */
export function createStubTransport(routes: StubRoute[]): StubTransport {
  const calls: TransportRequest[] = []
  const transport = (async (req: TransportRequest): Promise<TransportResponse> => {
    calls.push(req)
    for (const route of routes) {
      if (route.method.toUpperCase() !== req.method.toUpperCase()) continue
      const matched =
        typeof route.pattern === 'string' ? req.url.includes(route.pattern) : route.pattern.test(req.url)
      if (!matched) continue
      return toResponse(route.respond(req))
    }
    return { status: 404, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ error: 'stub: no route matched' }) }
  }) as StubTransport
  transport.calls = calls
  return transport
}

/**
 * Retry a call that throws IntegrationError while the error is
 * retryable and attempts remain. Backoff is baseMs * 2^attempt, or the
 * provider's Retry-After when it sent one (capped at 30 s). Tests pass
 * baseMs 0 so retries cost no wall-clock time.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts?: { maxRetries?: number; baseMs?: number; idempotent?: boolean },
): Promise<T> {
  const maxRetries = opts?.maxRetries ?? 3
  const baseMs = opts?.baseMs ?? 200
  let attempt = 0
  for (;;) {
    try {
      return await fn()
    } catch (error) {
      // Non-idempotent calls retry ONLY an explicit rate-limit
      // rejection (the provider did not process the request); a 5xx or
      // network failure may have succeeded provider-side, so retrying
      // could duplicate the side effect.
      const retryable =
        error instanceof IntegrationError &&
        error.retryable &&
        (opts?.idempotent !== false || error.code === 'rate_limited')
      if (!retryable || attempt >= maxRetries) throw error
      const afterMs =
        error instanceof IntegrationError && typeof error.retryAfterMs === 'number'
          ? Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS)
          : baseMs * 2 ** attempt
      attempt += 1
      if (afterMs > 0) await sleep(afterMs)
    }
  }
}

function retryAfterMsFromHeaders(headers: Record<string, string>): number | undefined {
  const raw = headers['retry-after'] ?? headers['Retry-After']
  if (!raw) return undefined
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  return seconds * 1000
}

/** Read a short provider error message from a JSON body, if it has one.
 *  Only the `error.message` / `error` / `message` string fields, capped
 *  at 200 chars — never the whole body. */
function providerMessageFromBody(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      const err = record.error
      if (typeof err === 'string' && err) return err.slice(0, 200)
      if (err && typeof err === 'object' && typeof (err as Record<string, unknown>).message === 'string') {
        return ((err as Record<string, unknown>).message as string).slice(0, 200)
      }
      if (typeof record.message === 'string' && record.message) return record.message.slice(0, 200)
    }
  } catch {
    // Not JSON — no message to extract.
  }
  return undefined
}

/**
 * One provider call through a transport: parse the JSON body on
 * success, throw a normalised IntegrationError otherwise. The
 * Retry-After header is attached to 429 errors for withRetry.
 */
export async function callJson(
  provider: string,
  transport: IntegrationTransport,
  req: TransportRequest,
): Promise<{ status: number; headers: Record<string, string>; json: unknown }> {
  let res: TransportResponse
  try {
    res = await transport(req)
  } catch (error) {
    throw normalizeTransportError(provider, error)
  }
  if (res.status < 200 || res.status >= 300) {
    const err = normalizeProviderError(provider, res.status, providerMessageFromBody(res.text))
    const after = retryAfterMsFromHeaders(res.headers)
    if (after !== undefined) err.retryAfterMs = after
    throw err
  }
  let json: unknown = null
  const text = (res.text ?? '').trim()
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      throw new IntegrationError(provider, 'provider', `${provider} returned a response that is not JSON.`, { status: res.status })
    }
  }
  return { status: res.status, headers: res.headers, json }
}

/** One page of a paginated list, as an adapter returns it. */
export type PageResult<T> = { items: T[]; nextPageToken?: string }

/**
 * Follow page tokens until there are none or `maxPages` is reached.
 * The page function receives the current token (undefined for the
 * first page) and returns one page. A provider that loops its token
 * forever is stopped by the maxPages guard.
 */
export async function collectPages<T>(
  fetchPage: (pageToken?: string) => Promise<PageResult<T>>,
  opts?: { maxPages?: number },
): Promise<T[]> {
  const maxPages = opts?.maxPages ?? 10
  const out: T[] = []
  let token: string | undefined
  for (let page = 0; page < maxPages; page += 1) {
    const result = await fetchPage(token)
    out.push(...result.items)
    if (!result.nextPageToken) break
    token = result.nextPageToken
  }
  return out
}

/**
 * Default-transport seam. Adapters use `getDefaultTransport()` when no
 * transport is passed in the call context; production resolves it to
 * the SSRF-guarded fetch transport. Tests may install a stub with
 * `__setDefaultTransportForTests` and must restore it afterwards —
 * production code never calls the setter.
 */
let defaultTransportOverride: IntegrationTransport | null = null

export function getDefaultTransport(): IntegrationTransport {
  return defaultTransportOverride ?? createFetchTransport()
}

export function __setDefaultTransportForTests(transport: IntegrationTransport | null): void {
  defaultTransportOverride = transport
}

/** HTTP methods that are safe to retry without duplicating a side effect. */
export function isIdempotentMethod(method: string): boolean {
  return ['GET', 'PUT', 'DELETE', 'HEAD'].includes(method.toUpperCase())
}

/**
 * HTTP-200 error payloads: some APIs answer 200 with the failure inside
 * the body. GraphQL returns `{ errors: [{ message }] }`; Vonage's SMS
 * API returns per-message `status` codes where "0" is the only success.
 * Returns a plain message when the payload is a failure, else null.
 */
export function errorPayloadMessage(kind: 'graphql' | 'vonageMessages', json: unknown): string | null {
  if (!json || typeof json !== 'object') return null
  const record = json as Record<string, unknown>
  if (kind === 'graphql') {
    const errors = record.errors
    if (Array.isArray(errors) && errors.length > 0) {
      const first = errors[0] as Record<string, unknown> | string
      const message =
        typeof first === 'string'
          ? first
          : typeof first?.message === 'string'
            ? first.message
            : 'the provider reported an error'
      return message.slice(0, 200)
    }
    return null
  }
  const messages = record.messages
  if (Array.isArray(messages)) {
    for (const entry of messages) {
      if (!entry || typeof entry !== 'object') continue
      const message = entry as Record<string, unknown>
      const status = String(message.status ?? '0')
      if (status !== '0') {
        const text =
          typeof message['error-text'] === 'string' ? message['error-text'] : `status ${status}`
        return text.slice(0, 200)
      }
    }
  }
  return null
}

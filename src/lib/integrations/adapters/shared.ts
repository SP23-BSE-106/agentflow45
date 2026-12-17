/**
 * Integration SDK — shared adapter helpers (AF-011).
 *
 * One authenticated, retried, normalised JSON call. Every adapter uses
 * this, so auth handling, retry policy, and error normalisation cannot
 * drift between integrations. The token is read from the decrypted
 * credential fields passed in for this run and never leaves this call
 * except inside the Authorization header.
 */

import { IntegrationError, scrubIntegrationError } from '../errors'
import { callJson, getDefaultTransport, isIdempotentMethod, withRetry } from '../transport'
import type { IntegrationTransport } from '../types'

export function requireCredentialField(
  provider: string,
  credentials: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const value = credentials[field]
  if (typeof value !== 'string' || !value.trim()) {
    throw new IntegrationError(
      provider,
      'auth',
      `${provider} credential has no ${label}. Save a credential for this integration first.`,
    )
  }
  return value.trim()
}

export function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | undefined>): string {
  // Join without dropping a base path: `new URL(path, base)` discards
  // everything after the host, so a base like https://slack.com/api
  // plus '/chat.postMessage' came out as https://slack.com/chat.postMessage
  // (a 404 in production) instead of https://slack.com/api/chat.postMessage.
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`)
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
    }
  }
  return url.toString()
}

/**
 * Authenticated JSON call with the adapter's retry policy. Returns the
 * parsed body (or null for an empty body). Throws IntegrationError.
 */
export async function authorizedJson(
  provider: string,
  opts: {
    method: string
    url: string
    token: string
    body?: unknown
    /** Raw string body (used for multipart uploads); overrides `body`. */
    rawBody?: string
    /** Content-Type for a raw body; ignored for JSON bodies. */
    contentType?: string
    /** Extra headers merged over the Authorization header (e.g. a
     *  provider version header). Never overrides Authorization. */
    extraHeaders?: Record<string, string>
    transport?: IntegrationTransport
    maxRetries?: number
    retryBaseMs?: number
    /** Authorization scheme prefix (default 'Bearer'; Discord: 'Bot'). */
    authPrefix?: string
    /** Safe to retry (default: derived from the HTTP method). */
    idempotent?: boolean
  },
): Promise<unknown> {
  const transport = opts.transport ?? getDefaultTransport()
  const prefix = opts.authPrefix ?? 'Bearer'
  const headers: Record<string, string> = {
    ...(opts.extraHeaders ?? {}),
    Authorization: prefix ? `${prefix} ${opts.token}` : opts.token,
  }
  let body: string | undefined
  if (opts.rawBody !== undefined) {
    headers['Content-Type'] = opts.contentType ?? 'application/octet-stream'
    body = opts.rawBody
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  try {
    const result = await withRetry(
      () => callJson(provider, transport, { method: opts.method, url: opts.url, headers, body }),
      {
        maxRetries: opts.maxRetries ?? 3,
        baseMs: opts.retryBaseMs ?? 200,
        idempotent: opts.idempotent ?? isIdempotentMethod(opts.method),
      },
    )
    return result.json
  } catch (error) {
    if (error instanceof IntegrationError) throw scrubIntegrationError(error, [opts.token])
    throw error
  }
}

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke'

/**
 * Shared Google OAuth2 refresh: exchange a refresh token for a fresh
 * access token. Gmail, Sheets, and Drive all use it — one copy, so a
 * fix to refresh lands everywhere. Throws an honest auth error when
 * the credential has nothing to refresh with.
 */
export async function googleRefreshCredentials(
  provider: string,
  fields: Record<string, unknown>,
  ctx: { transport?: IntegrationTransport; retryBaseMs?: number },
): Promise<Record<string, unknown>> {
  const refreshToken = typeof fields.refreshToken === 'string' ? fields.refreshToken : ''
  const clientId = typeof fields.clientId === 'string' ? fields.clientId : ''
  const clientSecret = typeof fields.clientSecret === 'string' ? fields.clientSecret : ''
  if (!refreshToken || !clientId || !clientSecret) {
    throw new IntegrationError(
      provider,
      'auth',
      `${provider} cannot refresh: the credential has no refresh token, client ID, or client secret. Reconnect the account.`,
    )
  }
  const transport = ctx.transport ?? getDefaultTransport()
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  }).toString()
  const result = await callJson(provider, transport, {
    method: 'POST',
    url: GOOGLE_TOKEN_URL,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  const parsed = result.json as { access_token?: unknown }
  if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new IntegrationError(provider, 'provider', `${provider} refresh did not return an access token.`)
  }
  return { ...fields, accessToken: parsed.access_token }
}

/**
 * Shared Google OAuth2 revoke (best-effort): tell Google the token is
 * dead. A failed revoke call returns { revoked: false } instead of
 * throwing — the caller still deletes the local credential row, so a
 * provider outage can never block disconnect.
 */
export async function googleRevokeCredentials(
  provider: string,
  fields: Record<string, unknown>,
  ctx: { transport?: IntegrationTransport; retryBaseMs?: number },
): Promise<{ revoked: boolean }> {
  const token = typeof fields.accessToken === 'string' ? fields.accessToken : ''
  if (!token) return { revoked: false }
  const transport = ctx.transport ?? getDefaultTransport()
  try {
    await callJson(provider, transport, {
      method: 'POST',
      url: GOOGLE_REVOKE_URL,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
    })
    return { revoked: true }
  } catch {
    return { revoked: false }
  }
}

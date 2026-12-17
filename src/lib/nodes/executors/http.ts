/**
 * HTTP Request node — fetches a URL for real, with the SSRF guard.
 *
 * Config:
 *   url: string (may contain `{{ }}` templates, resolved per item)
 *   method: string (default GET)
 *   headers: Record<string, string>
 *   body: string | object (sent as-is for string, JSON for object)
 *   credentials: { [credentialTypeName]: credentialId } — resolved by the
 *     item executor into `ctx.credentials` before this runs. httpBasicAuth
 *     adds a Basic Authorization header, httpHeaderAuth adds its named
 *     header, oAuth2Api adds `Bearer <accessToken>`.
 * One request runs per input item; each response becomes one item
 * `{ json: { status, headers, body } }` (body parsed as JSON when it
 * parses, else kept as text under `bodyText`). Non-2xx responses fail the
 * node honestly — they are not silently treated as data.
 *
 * SSRF: every hop (initial URL + up to 3 redirects) is fetched through
 * `fetchPinnedUrl` from `src/lib/ssrf.ts` — the hostname is resolved once
 * and the request connects to the resolved IP, private, loopback,
 * link-local and reserved addresses are refused, and the body streams
 * with an incremental 1 MiB cap and a 10 s timeout. Only GET, POST, PUT,
 * PATCH, DELETE, and HEAD are allowed.
 *
 * Credentials: auth comes only from `ctx.credentials` (decrypted
 * credential-store rows, resolved per run by the caller) via
 * `config.credentials` ({ typeName: credentialId }). A plaintext
 * `Authorization` header typed into `config.headers` is refused — secrets
 * belong in the encrypted store, never in node config. Credential values
 * never appear in errors, traces, or run results.
 */

import { fetchPinnedUrl } from '@/lib/ssrf'
import { credentialMeta } from '@/lib/credentials/store'
import { scrubSecrets } from '@/lib/integrations/errors'
import { itemFromJson } from '@/lib/nodes/items'
import { renderTemplateValue } from '@/lib/expression/engine'
import { buildItemScope } from './context'
import type { NodeExecutor } from './context'

/** The only HTTP methods a workflow may issue. Anything else (TRACE,
 *  CONNECT, custom verbs) is refused — a workflow is not a raw socket. */
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])

async function fetchGuarded(
  rawUrl: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  sensitiveHeaders: string[] = [],
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  // One shared guard for every fetch: DNS is resolved once per hop and the
  // request connects to the resolved IP, the body streams with the same
  // incremental 1 MiB cap as fetchPublicUrl, and the request is time-boxed.
  // sensitiveHeaders names the headers built from stored credentials, so
  // the guard can strip them on a cross-origin redirect (S1-F1).
  return fetchPinnedUrl(rawUrl, { method, headers, body, sensitiveHeaders })
}

/**
 * Build the auth headers for the credential refs in `config.credentials`
 * ({ credentialTypeName: credentialId }) from the run's resolved
 * `ctx.credentials` map. A referenced credential that was not resolved
 * (missing, another user's, undecryptable) fails the node honestly —
 * the request is never sent unauthenticated. An unknown credential type
 * fails too: silently sending no auth would look like a working node.
 * Credential VALUES never appear in any error message here — only the
 * credential id and type name, which are not secrets.
 */
export function buildCredentialHeaders(
  config: Record<string, unknown>,
  ctxCredentials: Map<string, Record<string, unknown>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  const refs =
    config.credentials && typeof config.credentials === 'object'
      ? (config.credentials as Record<string, string>)
      : {}
  for (const [typeName, credentialId] of Object.entries(refs)) {
    const fields = ctxCredentials?.get(credentialId)
    if (!fields) throw new Error(`HTTP node: credential "${credentialId}" (${typeName}) was not resolved.`)
    // The stored row's real type must match what the node asked for: a
    // mismatched row would otherwise send empty/garbage auth silently.
    const meta = credentialMeta(fields)
    if (meta && meta.credentialType !== typeName) {
      throw new Error(
        `HTTP node: credential "${credentialId}" is a ${meta.credentialType} credential, not ${typeName}. Pick a ${typeName} sign-in instead.`,
      )
    }
    if (meta?.detached) {
      throw new Error(`HTTP node: credential "${credentialId}" (${typeName}) is disconnected. Reconnect it before running.`)
    }
    const requireField = (field: string): string => {
      const value = typeof fields[field] === 'string' ? (fields[field] as string).trim() : ''
      if (!value) {
        throw new Error(`HTTP node: credential "${credentialId}" (${typeName}) has no ${field}. Re-enter the sign-in.`)
      }
      return value
    }
    if (typeName === 'httpBasicAuth') {
      const username = requireField('username')
      const password = requireField('password')
      out.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
    } else if (typeName === 'httpHeaderAuth') {
      const name = requireField('name')
      const value = requireField('value')
      out[name] = value
    } else if (typeName === 'oAuth2Api') {
      const token = String(fields.accessToken ?? '')
      // No token, no request: sending it unauthenticated would look like
      // a working node while the server sees an anonymous call (S1 note
      // N1). Fail honestly instead.
      if (!token) throw new Error(`HTTP node: credential "${credentialId}" (oAuth2Api) has no access token.`)
      out.Authorization = `Bearer ${token}`
    } else {
      throw new Error(`HTTP node: credential type "${typeName}" is not supported.`)
    }
  }
  return out
}

/**
 * A plaintext `Authorization` header typed into node config is not a
 * credential: secrets must live in the encrypted credential store and
 * be picked by id. Refuse it with a message that says what to do
 * instead, rather than sending the secret (and storing it in the
 * workflow doc) silently.
 */
function rejectPlaintextAuthorization(headers: Record<string, unknown>): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization') {
      throw new Error(
        'HTTP node: use a saved credential instead of a plaintext Authorization header in the node config.',
      )
    }
  }
}

export const executeHttpNode: NodeExecutor = async ({ config, items, ctx }) => {
  const method = (typeof config.method === 'string' ? config.method : 'GET').toUpperCase()
  if (!ALLOWED_METHODS.has(method)) {
    throw new Error(`HTTP node method "${method}" is not allowed. Use GET, POST, PUT, PATCH, DELETE, or HEAD.`)
  }
  const headerConfig =
    config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers)
      ? (config.headers as Record<string, string>)
      : {}
  rejectPlaintextAuthorization(headerConfig)
  const out = []
  for (const item of items) {
    const scope = buildItemScope(item, items, ctx)
    const resolveString = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      const rendered = value.includes('{{') ? renderTemplateValue(value, scope) : value
      return typeof rendered === 'string' ? rendered : String(rendered ?? '')
    }
    const url = resolveString(config.url)
    if (!url) throw new Error('HTTP node needs config.url.')
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(headerConfig)) {
      const rendered = resolveString(value)
      if (rendered !== undefined) headers[key] = rendered
    }
    const credentialHeaders = buildCredentialHeaders(config, ctx.credentials)
    Object.assign(headers, credentialHeaders)
    let body: string | undefined
    if (config.body !== undefined) {
      if (typeof config.body === 'string') {
        body = resolveString(config.body)
      } else {
        body = JSON.stringify(config.body)
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json'
        }
      }
    }
    let response: { status: number; headers: Record<string, string>; text: string }
    try {
      response = await fetchGuarded(url, method, headers, body, Object.keys(credentialHeaders))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'HTTP node failed.'
      throw new Error(`HTTP node failed: ${scrubSecrets(message)}`)
    }
    if (response.status < 200 || response.status >= 300) {
      // No URL in the message: a URL can carry a token in its query
      // string, and run traces/results are not a place for secrets.
      throw new Error(`HTTP node got status ${response.status}.`)
    }
    let parsed: unknown = null
    let parsedOk = false
    try {
      parsed = JSON.parse(response.text)
      parsedOk = true
    } catch {
      parsedOk = false
    }
    const json: Record<string, unknown> = {
      status: response.status,
      headers: response.headers,
      body: parsedOk ? parsed : response.text,
    }
    if (!parsedOk) json.bodyText = response.text
    out.push(itemFromJson(json, item.pairedItem ?? 0))
  }
  return { items: out }
}

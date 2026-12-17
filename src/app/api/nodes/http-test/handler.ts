import { NextRequest, NextResponse } from 'next/server'

import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { fetchPinnedUrl, SsrfError } from '@/lib/ssrf'
import { getCredential } from '@/lib/credentials/store'
import { buildCredentialHeaders } from '@/lib/nodes/executors/http'
import { errorResponse, isDbError, isServerConfigError } from '@/lib/api/errors'
import { readJsonObject } from '@/lib/api/body'
import { isCrossOriginRequest } from '@/lib/originCheck'


/**
 * POST /api/nodes/http-test — "Test this call" for the API-wiring guide.
 *
 * Why this route exists: nothing in the app tests a single HTTP call. The
 * Testing Sandbox runs a whole workflow through /api/execute; a user
 * following the wiring guide needs to try one address on its own first.
 *
 * The request is sent through fetchPinnedUrl — the same SSRF-guarded fetch
 * the HTTP Request node uses (DNS resolved once, private/loopback/link-local
 * addresses refused, 1 MiB cap, 10 s timeout, credential headers stripped
 * on cross-origin redirects). Auth comes only from a saved credential picked
 * by id (owner-scoped, decrypted server-side); a plaintext Authorization
 * header is never accepted here.
 *
 * The response NEVER echoes a secret:
 *   - the request URL, request headers and credential values are never
 *     returned and never logged (a URL can carry a token in its query);
 *   - the answer body is scrubbed of every credential value (and of the
 *     Basic base64 built from it) before it is returned, so even an echo
 *     service answering with the headers it received cannot leak the secret;
 *   - response headers are not returned at all.
 * Only the status, a plain-words reading of it, and the scrubbed answer
 * (at most 4000 characters) reach the caller.
 */

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
const MAX_URL_CHARS = 2048
const MAX_BODY_CHARS = 8192
const MAX_ANSWER_CHARS = 4000

/** Plain-words reading of an HTTP status for a non-technical reader. */
function statusInPlainWords(status: number): string {
  if (status >= 200 && status < 300) return 'It worked — the other app answered.'
  if (status === 400) return 'The other app did not understand the request. Check the address and what you sent.'
  if (status === 401 || status === 403)
    return 'The other app refused the request — the login or password it needs is missing or wrong.'
  if (status === 404) return 'Nothing lives at that address. Check the address for a typo.'
  if (status === 429) return 'The other app asked us to slow down. Wait a minute and try again.'
  if (status >= 500) return 'The other app had a problem on its side. Try again in a little while.'
  return `The other app answered with status ${status}.`
}

/** Remove every secret value from text, so an echoing server cannot leak one. */
function scrubSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue
    out = out.split(secret).join('[hidden]')
  }
  return out
}

export async function POST(request: NextRequest) {
  try {
    if (isCrossOriginRequest(request)) {
      return NextResponse.json({ error: 'Cross-origin requests are not allowed here.' }, { status: 403 })
    }
    const ip = getClientIp(request)
    const rl = await rateLimit(`nodes:http-test:${ip}`, { windowMs: 60_000, max: 10 })
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Too many requests. Wait a minute and try again.', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }

    const token = await getSessionTokenFromCookies()
    if (!token) {
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    let userId: string
    try {
      userId = String((await verifyJwtSession(token)).sub)
    } catch (error) {
      // Database/config failure is a 503, not "log in again".
      if (isDbError(error) || isServerConfigError(error)) return errorResponse(error)
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }

    // Strict body (400 malformed / 413 oversized): the url caps at 2048
    // chars and the payload at 8192, so 32 KiB covers the whole object.
    const parsedBody = await readJsonObject(request, 32 * 1024)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body
    // Wrong types are refused, never silently dropped: a numeric
    // credentialId used to run the test WITHOUT the saved login the
    // user picked, and a numeric body used to send nothing — both
    // reported as if the test the user asked for had run.
    for (const field of ['method', 'url', 'body', 'credentialId', 'credentialType'] as const) {
      if (body[field] !== undefined && typeof body[field] !== 'string') {
        return NextResponse.json({ error: `${field} must be text.` }, { status: 400 })
      }
    }

    const method = typeof body.method === 'string' ? body.method.trim().toUpperCase() : 'GET'
    if (!ALLOWED_METHODS.has(method)) {
      return NextResponse.json({ error: 'Pick GET, POST, PUT, PATCH, DELETE or HEAD.' }, { status: 400 })
    }
    const url = typeof body.url === 'string' ? body.url.trim() : ''
    if (!url || url.length > MAX_URL_CHARS) {
      return NextResponse.json({ error: 'Enter the full web address to test (starting with https://).' }, { status: 400 })
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return NextResponse.json({ error: 'That address does not look like a web address. Check it and try again.' }, { status: 400 })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return NextResponse.json({ error: 'Only addresses starting with http:// or https:// can be tested.' }, { status: 400 })
    }
    const requestBody = typeof body.body === 'string' ? body.body : ''
    if (requestBody.length > MAX_BODY_CHARS) {
      return NextResponse.json({ error: 'The information to send is too long. Keep it under 8000 characters.' }, { status: 400 })
    }
    if (requestBody && (method === 'GET' || method === 'HEAD')) {
      return NextResponse.json({ error: `${method} only fetches — it sends nothing. Use POST to send information.` }, { status: 400 })
    }

    // Auth comes only from a saved credential, picked by id. The id is
    // owner-scoped at load time: another user's credential simply is not found.
    let headers: Record<string, string> = {}
    const secrets: string[] = []
    const credentialId = typeof body.credentialId === 'string' ? body.credentialId.trim() : ''
    const credentialType = typeof body.credentialType === 'string' ? body.credentialType.trim() : ''
    if (credentialId) {
      if (!credentialType) {
        return NextResponse.json({ error: 'Pick which kind of saved login to use with this call.' }, { status: 400 })
      }
      const credential = await getCredential(userId, credentialId)
      if (!credential || credential.type !== credentialType) {
        return NextResponse.json({ error: 'That saved login could not be found.' }, { status: 404 })
      }
      const fields = credential.fields
      headers = buildCredentialHeaders(
        { credentials: { [credentialType]: credentialId } },
        new Map([[credentialId, fields]]),
      )
      // Every string field value is a secret for scrubbing purposes, plus
      // the Basic base64 built from username + password.
      for (const value of Object.values(fields)) {
        if (typeof value === 'string' && value) secrets.push(value)
      }
      if (credentialType === 'httpBasicAuth') {
        secrets.push(
          Buffer.from(`${String(fields.username ?? '')}:${String(fields.password ?? '')}`).toString('base64'),
        )
      }
    }
    if (requestBody && !headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json'
    }

    let response: { status: number; text: string }
    try {
      response = await fetchPinnedUrl(url, {
        method,
        headers,
        body: requestBody || undefined,
        sensitiveHeaders: Object.keys(headers),
      })
    } catch (error) {
      if (error instanceof SsrfError) {
        // SsrfError messages can carry the URL (which can carry a token),
        // so they are never repeated to the caller or the log.
        return NextResponse.json(
          {
            ok: false,
            error:
              'That address could not be reached, or it is not a public address. Check the address and try again.',
          },
          { status: 400 },
        )
      }
      console.error('[http-test] request failed')
      return NextResponse.json({ error: 'The call could not be made. Please try again.' }, { status: 502 })
    }

    const ok = response.status >= 200 && response.status < 300
    let fullAnswer = response.text
    try {
      const parsedAnswer: unknown = JSON.parse(response.text)
      fullAnswer = JSON.stringify(parsedAnswer, null, 2)
    } catch {
      // Not JSON — keep the plain text.
    }
    // Scrub BEFORE slicing: slicing first could leave the first half of
    // a secret that straddles the 4000-char boundary in the answer.
    // `truncated` compares against the string actually shown (the
    // pretty-printed JSON can be longer than the raw body, so the old
    // raw-length check could claim "not truncated" over a cut answer).
    const scrubbed = scrubSecrets(fullAnswer, secrets)
    const answer = scrubbed.slice(0, MAX_ANSWER_CHARS)

    return NextResponse.json({
      ok,
      status: response.status,
      statusText: statusInPlainWords(response.status),
      answer,
      truncated: scrubbed.length > MAX_ANSWER_CHARS,
    })
  } catch {
    console.error('[http-test] failed')
    return NextResponse.json({ error: 'The call could not be made. Please try again.' }, { status: 500 })
  }
}

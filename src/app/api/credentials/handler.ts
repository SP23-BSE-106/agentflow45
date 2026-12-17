/**
 * Credentials API (Lane SDA-B, M6/D6a — full credential manager).
 *
 *   GET  /api/credentials — list the caller's credentials (id/type/name
 *                            only — secret fields are never returned).
 *   POST /api/credentials — create one credential. With `providerId`
 *                            the row belongs to that app (replace-in-place
 *                            for that app only); without one it replaces
 *                            only a provider-less row of the same name and
 *                            never overwrites an app's row. Guided-test
 *                            types (GitHub/Slack/Telegram/Trello) run the
 *                            same provider test as Connect an app first:
 *                            a key the provider rejects is not saved.
 *
 * Auth: signed-in only (the same JWT session as /api/keys). Ownership is
 * enforced by the store (`userId` on every query), so one user can never
 * list, use, or delete another user's credential. All inputs are
 * validated at the boundary (type allowlist, name/field lengths, field
 * names allowlisted per type, URL fields public https only); error bodies
 * are generic and internals go to the server log only. Credential
 * VALUES are never returned, logged, or echoed in any response.
 */
import { NextRequest, NextResponse } from 'next/server'

import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { rethrowIfServerFault, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { errorResponse, logError } from '@/lib/api/errors'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { isPublicHttpsUrl } from '@/lib/byok'
import { CREDENTIAL_TYPES } from '@/lib/credentials/types'
import { listCredentials, saveCredential, validateCredentialUrls } from '@/lib/credentials/store'
import { PROVIDER_CREDENTIAL_TYPE, providersForType, uniqueProviderForType } from '@/lib/credentials/providerMap'
import '@/lib/integrations'
import { getIntegration } from '@/lib/integrations/registry'
import { testIntegrationCredentials, verifyOperationFor } from '@/lib/integrations/verify'

const MAX_NAME_LENGTH = 100
const MAX_FIELD_LENGTH = 4096

/** Signed-in user id, or null when the caller is not authenticated. */
async function requireUserId(): Promise<string | null> {
  const token = await getSessionTokenFromCookies()
  if (!token) return null
  try {
    const payload = await verifyJwtSession(token)
    return payload.sub
  } catch (error) {
    // DB/config fault rethrows to the dispatcher's plain 503; only a
    // genuinely invalid session reads as signed-out (merge round).
    rethrowIfServerFault(error)
    return null
  }
}

function unauthorized() {
  return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
}

/** Lane D: public https only — private/local hosts really blocked. */
function isHttpUrl(value: string): boolean {
  return isPublicHttpsUrl(value)
}

export async function GET(request: NextRequest) {
  const rl = await rateLimit(`credentials:list:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  try {
    const userId = await requireUserId()
    if (!userId) return unauthorized()
    const credentials = await listCredentials(userId)
    // id/type/name only — listCredentials never returns secret fields.
    return NextResponse.json({ credentials })
  } catch (error) {
    logError('credentials list', error)
    return NextResponse.json({ error: 'Failed to list credentials' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
  // Per-IP rate limit (merge round): Saving a credential is a write/spend surface
  // and had no bucket. 60/min matches the auth routes' IP convention.
  const rl = await rateLimit(`credentials:create:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
    const userId = await requireUserId()
    if (!userId) return unauthorized()

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }
    const type = typeof body.type === 'string' ? body.type.trim() : ''
    const definition = CREDENTIAL_TYPES[type]
    if (!type || !definition) {
      return NextResponse.json({ error: 'Unknown credential type' }, { status: 400 })
    }
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > MAX_NAME_LENGTH) {
      return NextResponse.json({ error: 'A credential name of 1-100 characters is required' }, { status: 400 })
    }
    const fields = body.fields
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      return NextResponse.json({ error: 'fields is required' }, { status: 400 })
    }
    // Field names are allowlisted per type; values must be strings
    // within the length cap. Anything else is rejected at the boundary.
    const allowed = new Set(definition.properties.map((field) => field.name))
    for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
      if (!allowed.has(key)) {
        return NextResponse.json({ error: 'Unknown field for this credential type' }, { status: 400 })
      }
      if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) {
        return NextResponse.json({ error: 'Credential fields must be text of at most 4096 characters' }, { status: 400 })
      }
      if ((key === 'baseUrl' || key === 'tokenUrl') && value.trim() && !isHttpUrl(value.trim())) {
        return NextResponse.json({ error: 'URL fields must be valid public https addresses — plain http would send the key in clear text, and private or local hosts are blocked.' }, { status: 400 })
      }
    }

    // Provider scoping: an explicit providerId must own this type.
    if (body.providerId !== undefined && typeof body.providerId !== 'string') {
      return NextResponse.json({ error: 'providerId must be text.' }, { status: 400 })
    }
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : ''
    if (providerId && PROVIDER_CREDENTIAL_TYPE[providerId] !== type) {
      return NextResponse.json(
        { error: `That app does not use a ${type} credential.` },
        { status: 400 },
      )
    }
    const cleaned: Record<string, string> = {}
    for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) cleaned[key] = value.trim()
    }
    const urlError = validateCredentialUrls(cleaned)
    if (urlError) return NextResponse.json({ error: urlError }, { status: 400 })

    // Guided-test gate: types with a provider test run it here too, so
    // this route cannot bypass the Connect an app check. The provider is
    // the explicit one, else the type's only provider; a shared type
    // with a guided provider but no providerId is refused plainly.
    const guidedProvider = providerId || uniqueProviderForType(type) || ''
    const guidedAdapter = guidedProvider ? getIntegration(guidedProvider) : undefined
    let tested = false
    let testNote: string | undefined
    if (guidedAdapter && verifyOperationFor(guidedAdapter.id)) {
      const result = await testIntegrationCredentials(guidedAdapter, cleaned)
      if (!result.ok && result.code === 'auth') {
        return NextResponse.json({ error: result.message }, { status: 400 })
      }
      tested = result.ok
      testNote = result.ok
        ? `${guidedAdapter.displayName} answered the test, so this connection is marked tested.`
        : `Saved, but not tested: ${result.message}`
    } else if (providersForType(type).some((id) => verifyOperationFor(id))) {
      return NextResponse.json(
        {
          error:
            'This key needs its app named so it can be tested before saving. Connect it on the Connect an app page instead.',
        },
        { status: 400 },
      )
    }

    let id: string
    try {
      id = await saveCredential(userId, type, name, cleaned, providerId || undefined, { tested })
    } catch (error) {
      // Only the known validation failures are a 400 with their plain
      // message (missing field names / URL rules — names, never
      // values). Anything else (database down, missing encryption
      // key, …) is a server fault: errorResponse answers a plain
      // 503/500 instead of dressing raw internals up as a 400
      // (merge round).
      const message = error instanceof Error ? error.message : ''
      if (
        message.startsWith('Missing required field(s) for ') ||
        message.startsWith('Credential URLs must use https') ||
        message.includes('must be a valid https address')
      ) {
        return NextResponse.json({ error: message }, { status: 400 })
      }
      logError('credentials save', error)
      return errorResponse(error, 'Could not save the credential. Try again.')
    }
    // Never echo the submitted fields back.
    return NextResponse.json({ id, type, name, ...(providerId ? { providerId } : {}), tested, ...(testNote ? { note: testNote } : {}) }, { status: 201 })
  } catch (error) {
    logError('credentials create', error)
    return NextResponse.json({ error: 'Failed to save credential' }, { status: 500 })
  }
}

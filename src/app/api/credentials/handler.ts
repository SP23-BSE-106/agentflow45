/**
 * Credentials API (Lane SDA-B, M6/D6a — full credential manager).
 *
 *   GET  /api/credentials — list the caller's credentials (id/type/name
 *                            only — secret fields are never returned).
 *   POST /api/credentials — create (or replace-by-name) one credential.
 *
 * Auth: signed-in only (the same JWT session as /api/keys). Ownership is
 * enforced by the store (`userId` on every query), so one user can never
 * list, use, or delete another user's credential. All inputs are
 * validated at the boundary (type allowlist, name/field lengths, field
 * names allowlisted per type, URL fields http/https only); error bodies
 * are generic and internals go to the server log only. Credential
 * VALUES are never returned, logged, or echoed in any response.
 */
import { NextRequest, NextResponse } from 'next/server'

import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { CREDENTIAL_TYPES } from '@/lib/credentials/types'
import { listCredentials, saveCredential } from '@/lib/credentials/store'

const MAX_NAME_LENGTH = 100
const MAX_FIELD_LENGTH = 4096

/** Signed-in user id, or null when the caller is not authenticated. */
async function requireUserId(): Promise<string | null> {
  const token = await getSessionTokenFromCookies()
  if (!token) return null
  try {
    const payload = await verifyJwtSession(token)
    return payload.sub
  } catch {
    return null
  }
}

function unauthorized() {
  return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
}

/** A URL field value must be a valid http/https URL, or empty. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export async function GET() {
  try {
    const userId = await requireUserId()
    if (!userId) return unauthorized()
    const credentials = await listCredentials(userId)
    // id/type/name only — listCredentials never returns secret fields.
    return NextResponse.json({ credentials })
  } catch (error) {
    console.error('[credentials] list failed:', error)
    return NextResponse.json({ error: 'Failed to list credentials' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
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
        return NextResponse.json({ error: 'URL fields must be valid http or https addresses' }, { status: 400 })
      }
    }

    let id: string
    try {
      id = await saveCredential(userId, type, name, fields as Record<string, unknown>)
    } catch (error) {
      // Missing required fields for the type — the message names fields,
      // never values.
      const message = error instanceof Error ? error.message : 'Could not save the credential'
      return NextResponse.json({ error: message }, { status: 400 })
    }
    // Never echo the submitted fields back.
    return NextResponse.json({ id, type, name }, { status: 201 })
  } catch (error) {
    console.error('[credentials] create failed:', error)
    return NextResponse.json({ error: 'Failed to save credential' }, { status: 500 })
  }
}

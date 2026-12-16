import { NextRequest, NextResponse } from 'next/server'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { encrypt } from '@/lib/crypto'
import { last4OfKey } from '@/lib/connections'
import { GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getProviderPreset, normalizeModelId } from '@/lib/llmProviders'

export async function GET() {
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch {
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    const db = await getDb()
    const rows = await db
      .collection('api_keys')
      .find(
        { userId },
        { projection: { provider: 1, model: 1, baseUrl: 1, keyPrefix: 1, lastTestedAt: 1, lastTestStatus: 1, lastTestError: 1, _id: 0 } },
      )
      .toArray()

    // Provider ids only — never key material, prefixes, or timestamps.
    // The stored model and base URL come back too: they are config, not
    // secrets, and the settings/welcome pages need them to prefill the
    // picker — otherwise re-saving a key would silently wipe its model.
    // The last-four prefix (stored at save time, never decrypted at read
    // time) and the persisted last-test record come back too, so Settings
    // can show a masked value and a real status per provider.
    const providers = rows
      .map((row) => (typeof row.provider === 'string' ? row.provider : ''))
      .filter((provider) => provider.length > 0)
    const models: Record<string, string> = {}
    const baseUrls: Record<string, string> = {}
    const prefixes: Record<string, string> = {}
    const lastTestedAt: Record<string, string> = {}
    const lastTestStatus: Record<string, string> = {}
    const lastTestError: Record<string, string> = {}
    for (const row of rows) {
      if (typeof row.provider !== 'string') continue
      if (typeof row.model === 'string' && row.model) {
        const preset = getProviderPreset(row.provider)
        models[row.provider] = normalizeModelId(row.model, preset?.id)
      }
      if (typeof row.baseUrl === 'string' && row.baseUrl) baseUrls[row.provider] = row.baseUrl
      if (typeof row.keyPrefix === 'string' && row.keyPrefix) prefixes[row.provider] = row.keyPrefix
      if (row.lastTestedAt instanceof Date && !Number.isNaN(row.lastTestedAt.getTime())) {
        lastTestedAt[row.provider] = row.lastTestedAt.toISOString()
      }
      if (row.lastTestStatus === 'ok' || row.lastTestStatus === 'failed') {
        lastTestStatus[row.provider] = row.lastTestStatus
      }
      if (typeof row.lastTestError === 'string' && row.lastTestError) {
        lastTestError[row.provider] = row.lastTestError
      }
    }
    return NextResponse.json({ providers, models, baseUrls, prefixes, lastTestedAt, lastTestStatus, lastTestError })
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch {
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    const provider = request.nextUrl.searchParams.get('provider')?.trim() ?? ''
    if (!provider || provider.length > 64) {
      return NextResponse.json({ error: 'provider is required' }, { status: 400 })
    }

    const db = await getDb()
    // Idempotent: success even when nothing was stored for this provider.
    await db.collection('api_keys').deleteOne({ userId, provider })

    return NextResponse.json({ success: true })
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch {
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    const key = typeof body.key === 'string' ? body.key.trim() : ''
    if (!provider || provider.length > 64) {
      return NextResponse.json({ error: 'provider is required' }, { status: 400 })
    }
    if (!key || key.length > 4096) {
      return NextResponse.json({ error: 'key is required' }, { status: 400 })
    }

    const db = await getDb()

    // The model and base URL are part of the saved key: a picked model
    // must survive a re-save, and a Custom key is unusable without its
    // base URL. Same limits as parseAgentKey (src/lib/byok.ts).
    const rawModel = typeof body.model === 'string' ? body.model.trim() : ''
    const preset = getProviderPreset(provider)
    const model = rawModel ? normalizeModelId(rawModel, preset?.id) : ''
    if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 256)) {
      return NextResponse.json({ error: 'model is too long' }, { status: 400 })
    }
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
    if (body.baseUrl !== undefined && (typeof body.baseUrl !== 'string' || body.baseUrl.length > 256 || (baseUrl && !baseUrl.startsWith('https://')))) {
      return NextResponse.json({ error: 'baseUrl must be an https:// address' }, { status: 400 })
    }
    // The last four characters are stored alongside the encrypted key so
    // the UI can show a masked value (`…abcd`) without ever decrypting
    // the key at read time. A re-save stores the new key's last four and
    // clears the previous test record — the new key has not been tested.
    const setFields: Record<string, unknown> = {
      encryptedKey: encrypt(key),
      keyPrefix: last4OfKey(key),
      createdAt: new Date(),
    }
    const unsetFields: Record<string, string> = { lastTestError: '', lastTestStatus: '', lastTestedAt: '' }
    if (model) setFields.model = model
    else unsetFields.model = ''
    if (baseUrl) setFields.baseUrl = baseUrl
    else unsetFields.baseUrl = ''
    const update: Record<string, unknown> = { $set: setFields }
    if (Object.keys(unsetFields).length > 0) update.$unset = unsetFields

    // The key is encrypted with AES-256-GCM before it is stored. The field
    // is named encryptedKey and the value really is encrypted.
    await db.collection('api_keys').updateOne(
      { userId, provider },
      update,
      { upsert: true },
    )

    return NextResponse.json({ success: true })
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

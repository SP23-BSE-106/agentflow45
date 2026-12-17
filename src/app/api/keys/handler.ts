import { NextRequest, NextResponse } from 'next/server'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { errorResponse, logError } from '@/lib/api/errors'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { encrypt } from '@/lib/crypto'
import { last4OfKey } from '@/lib/connections'
import { getProviderPreset, normalizeModelId } from '@/lib/llmProviders'
import { isPublicHttpsUrl } from '@/lib/byok'

export async function GET() {
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    const db = await getDb()
    const rows = await db
      .collection('api_keys')
      .find(
        { userId },
        { projection: { provider: 1, model: 1, baseUrl: 1, keyPrefix: 1, lastTestedAt: 1, lastTestStatus: 1, lastTestError: 1, createdAt: 1, _id: 0 } },
      )
      // Most recently saved first: the settings/welcome pickers restore
      // providers[0], so reopening shows the service the user last saved
      // instead of a hardcoded default (the Dec-12 wrong-provider bug).
      .sort({ createdAt: -1 })
      .toArray()

    // Provider ids only — never key material, prefixes, or timestamps.
    // The stored model and base URL come back too: they are config, not
    // secrets, and the settings/welcome pages need them to prefill the
    // picker — otherwise re-saving a key would silently wipe its model.
    // The last-four prefix (stored at save time, never decrypted at read
    // time) and the persisted last-test record come back too, so Settings
    // can show a masked value and a real status per provider.
    // Normalise to preset ids (a legacy row saved as an alias/case
    // variant, e.g. 'Gemini', is the 'google' key) and de-duplicate.
    const providers = [
      ...new Set(
        rows
          .map((row) =>
            typeof row.provider === 'string'
              ? (getProviderPreset(row.provider)?.id ?? row.provider)
              : '',
          )
          .filter((provider) => provider.length > 0),
      ),
    ]
    const models: Record<string, string> = {}
    const baseUrls: Record<string, string> = {}
    const prefixes: Record<string, string> = {}
    const lastTestedAt: Record<string, string> = {}
    const lastTestStatus: Record<string, string> = {}
    const lastTestError: Record<string, string> = {}
    for (const row of rows) {
      if (typeof row.provider !== 'string') continue
      const preset = getProviderPreset(row.provider)
      const providerId = preset?.id ?? row.provider
      if (typeof row.model === 'string' && row.model) {
        models[providerId] = normalizeModelId(row.model, preset?.id)
      }
      if (typeof row.baseUrl === 'string' && row.baseUrl) baseUrls[providerId] = row.baseUrl
      if (typeof row.keyPrefix === 'string' && row.keyPrefix) prefixes[providerId] = row.keyPrefix
      if (row.lastTestedAt instanceof Date && !Number.isNaN(row.lastTestedAt.getTime())) {
        lastTestedAt[providerId] = row.lastTestedAt.toISOString()
      }
      if (row.lastTestStatus === 'ok' || row.lastTestStatus === 'failed') {
        lastTestStatus[providerId] = row.lastTestStatus
      }
      if (typeof row.lastTestError === 'string' && row.lastTestError) {
        lastTestError[providerId] = row.lastTestError
      }
    }
    return NextResponse.json({ providers, models, baseUrls, prefixes, lastTestedAt, lastTestStatus, lastTestError })
  } catch (e: unknown) {
    // Never echo the raw error (merge round): it can name server
    // config / database internals. errorResponse maps db/config
    // faults to a plain 503 and everything else to a generic 500.
    logError('keys', e)
    return errorResponse(e, 'Something went wrong with your keys. Try again.')
  }
}

export async function DELETE(request: NextRequest) {
  try {
  // Per-IP rate limit (merge round): Deleting a key is a write/spend surface
  // and had no bucket. 60/min matches the auth routes' IP convention.
  const rl = await rateLimit(`keys:delete:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    const provider = request.nextUrl.searchParams.get('provider')?.trim() ?? ''
    if (!provider || provider.length > 64) {
      return NextResponse.json({ error: 'provider is required' }, { status: 400 })
    }

    const db = await getDb()
    // Idempotent: success even when nothing was stored for this provider.
    // Delete the preset id and the raw spelling, so a legacy alias row
    // ('Gemini') is really gone when the user removes 'google'.
    const presetId = getProviderPreset(provider)?.id
    // Every stored spelling that normalises to this preset ('Gemini',
    // 'gemini', 'google') goes, not just the spelling in the request.
    const existing = await db
      .collection('api_keys')
      .find({ userId }, { projection: { provider: 1, _id: 0 } })
      .toArray()
    const spellings = [
      ...new Set([
        provider,
        ...(presetId ? [presetId] : []),
        ...existing
          .map((row) => (typeof row.provider === 'string' ? row.provider : ''))
          .filter((stored) => stored && presetId && getProviderPreset(stored)?.id === presetId),
      ]),
    ]
    await db.collection('api_keys').deleteMany({ userId, provider: { $in: spellings } })

    return NextResponse.json({ success: true })
  } catch (e: unknown) {
    // Never echo the raw error (merge round): it can name server
    // config / database internals. errorResponse maps db/config
    // faults to a plain 503 and everything else to a generic 500.
    logError('keys', e)
    return errorResponse(e, 'Something went wrong with your keys. Try again.')
  }
}

export async function POST(request: NextRequest) {
  try {
  // Per-IP rate limit (merge round): Saving a key is a write/spend surface
  // and had no bucket. 60/min matches the auth routes' IP convention.
  const rl = await rateLimit(`keys:create:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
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
    // Store under the preset id, never the raw spelling: every reader
    // (stored-key loader, test endpoint, connections overview) looks up
    // the preset id, so a key saved as 'Gemini' or 'OpenAI' used to
    // report success and then never be found or used. An unknown
    // provider is refused plainly instead of saved into the void.
    if (!preset) {
      return NextResponse.json({ error: 'Unknown AI service. Pick one from the list.' }, { status: 400 })
    }
    const model = rawModel ? normalizeModelId(rawModel, preset?.id) : ''
    if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 256)) {
      return NextResponse.json({ error: 'model is too long' }, { status: 400 })
    }
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
    if (body.baseUrl !== undefined && (typeof body.baseUrl !== 'string' || body.baseUrl.length > 256 || (baseUrl && !isPublicHttpsUrl(baseUrl)))) {
      return NextResponse.json({ error: 'baseUrl must be a public https:// address (private or local-network addresses are blocked)' }, { status: 400 })
    }
    // A Custom key with no base URL has nowhere to send requests and is
    // skipped by every reader — saving it would be a fake success.
    if (preset.id === 'custom' && !baseUrl) {
      return NextResponse.json(
        { error: 'A custom service needs its https:// address (base URL) before the key can be saved.' },
        { status: 400 },
      )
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
      { userId, provider: preset.id },
      update,
      { upsert: true },
    )

    return NextResponse.json({ success: true })
  } catch (e: unknown) {
    // Never echo the raw error (merge round): it can name server
    // config / database internals. errorResponse maps db/config
    // faults to a plain 503 and everything else to a generic 500.
    logError('keys', e)
    return errorResponse(e, 'Something went wrong with your keys. Try again.')
  }
}

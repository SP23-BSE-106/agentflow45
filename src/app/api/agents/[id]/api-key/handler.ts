import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { rateLimit } from '@/lib/rateLimit'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { rethrowIfServerFault, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { errorResponse, logError } from '@/lib/api/errors'

/**
 * POST / GET /api/agents/[id]/api-key — the per-agent app password (D3).
 *
 * On first publish the Deployment page calls POST here: the agent gets its
 * own app password, issued automatically, so nobody has to make one by hand
 * in Settings first. The storage is exactly the manual path's storage
 * (src/app/api/settings/api-keys/handler.ts): a row in `personal_api_keys`
 * holding only a SHA-256 hash of the key plus its prefix — the raw key is
 * never stored, never logged, and is returned only in the POST response
 * that creates it. That is also the only storage /api/execute accepts
 * (it authenticates by hashing the presented key and looking the hash up),
 * so a key stored anywhere else would be a dead key.
 *
 * Idempotent: a second POST for the same agent returns the existing key
 * record with `issued: false` and `key: null` — no new key is minted and
 * the raw key is never shown again. If the key was revoked (deleted in
 * Settings), the next POST issues a fresh one; that is the lost-key
 * recovery path.
 *
 * One key per agent: the insert is preceded by a lookup; after insert
 * the OLDEST row for the agent wins and every other row is deleted.
 * Lane D: the old "keep mine, delete the rest" let two racing POSTs
 * delete each other's row, returning two raw keys that were both dead.
 * Keep-oldest means the loser honestly answers issued:false/key:null.
 *
 * The manual BR-20 cap (5 keys per user) does NOT apply here: one key per
 * agent is bounded by the user's agent count, and a user with 5 manual
 * keys must still be able to publish an agent. The manual POST keeps its
 * cap unchanged. The workspace `canManageKeys` permission IS respected,
 * same as the manual POST.
 *
 * Scope honesty: /api/execute scopes a key to its owner's agents
 * (user-level), not to one agent — the same as a manual key today. This
 * key is issued per agent and named for it, but true single-agent
 * enforcement would need a change in /api/execute, which is outside
 * this lane. Nothing here claims otherwise.
 */

type KeyRecord = {
  id: string
  name: string
  prefix: string
  createdAt: Date
  lastUsedAt: Date | null
}

function toKeyRecord(row: {
  _id: ObjectId
  name?: string
  prefix?: string
  createdAt?: Date
  lastUsedAt?: Date | null
}): KeyRecord {
  return {
    id: row._id.toString(),
    name: typeof row.name === 'string' && row.name ? row.name : 'Untitled Key',
    prefix: typeof row.prefix === 'string' && row.prefix ? row.prefix : 'sk-...',
    createdAt: row.createdAt ?? new Date(),
    lastUsedAt: row.lastUsedAt ?? null,
  }
}

async function getAuthenticatedUserId(): Promise<string | null> {
  const token = await getSessionTokenFromCookies()
  if (!token) return null
  try {
    return String((await verifyJwtSession(token)).sub)
  } catch (error) {
    // DB/config fault rethrows to the dispatcher's plain 503; only a
    // genuinely invalid session reads as signed-out (merge round).
    rethrowIfServerFault(error)
    return null
  }
}

async function loadOwnedAgent(db: Awaited<ReturnType<typeof getDb>>, userId: string, id: string) {
  return db.collection('agents').findOne({ _id: new ObjectId(id), userId })
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getAuthenticatedUserId()
    if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    const rl = await rateLimit(`agents:api-key:read:${userId}`, { windowMs: 60_000, max: 60 })
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Too many requests. Wait a minute and try again.', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }
    void request

    const { id } = await params
    if (!ObjectId.isValid(id)) {
      return NextResponse.json({ error: 'That agent could not be found.' }, { status: 400 })
    }

    const db = await getDb()
    const agent = await loadOwnedAgent(db, userId, id)
    if (!agent) return NextResponse.json({ error: 'That agent could not be found.' }, { status: 404 })

    const existing = await db
      .collection('personal_api_keys')
      .findOne({ userId: new ObjectId(userId), agentId: new ObjectId(id) })
    if (!existing) return NextResponse.json({ exists: false, keyRecord: null })
    return NextResponse.json({ exists: true, keyRecord: toKeyRecord(existing) })
  } catch (e: unknown) {
    logError('[agents/api-key] Error:', e)
    return errorResponse(e)
  }
}

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getAuthenticatedUserId()
    if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    const { id } = await params
    if (!ObjectId.isValid(id)) {
      return NextResponse.json({ error: 'That agent could not be found.' }, { status: 400 })
    }

    const rl = await rateLimit(`agents:api-key:${userId}`, { windowMs: 60_000, max: 10 })
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Too many requests. Wait a minute and try again.', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }

    const db = await getDb()
    const workspaceSettings = await db.collection('workspace_settings').findOne({ userId })
    if (workspaceSettings?.permissions?.canManageKeys === false) {
      return NextResponse.json(
        { error: 'App passwords are turned off for this workspace.' },
        { status: 403 },
      )
    }

    const agent = await loadOwnedAgent(db, userId, id)
    if (!agent) return NextResponse.json({ error: 'That agent could not be found.' }, { status: 404 })

    const keysCollection = db.collection('personal_api_keys')

    // Already issued: hand back the record, never the key again.
    const existing = await keysCollection.findOne({
      userId: new ObjectId(userId),
      agentId: new ObjectId(id),
    })
    if (existing) {
      return NextResponse.json({
        success: true,
        issued: false,
        key: null,
        keyRecord: toKeyRecord(existing),
      })
    }

    // Generate the key. The raw value leaves this function in exactly one
    // place: the response below. It is never stored and never logged.
    const rawKey = `sk_live_${crypto.randomBytes(32).toString('hex')}`
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
    const agentName = typeof agent.name === 'string' && agent.name.trim() ? agent.name.trim() : 'agent'
    const now = new Date()

    const result = await keysCollection.insertOne({
      userId: new ObjectId(userId),
      agentId: new ObjectId(id),
      name: `Agent key for ${agentName}`,
      keyHash,
      prefix: rawKey.substring(0, 12) + '...',
      createdAt: now,
      lastUsedAt: null,
    })

    // Keep-oldest race resolution (see header): list every row for this
    // agent oldest-first; the first survives, the rest are deleted. If
    // a racing publish inserted first, THIS key is the loser — delete
    // it and answer issued:false instead of handing out a dead key.
    const rows = await keysCollection
      .find({ userId: new ObjectId(userId), agentId: new ObjectId(id) })
      .sort({ createdAt: 1, _id: 1 })
      .toArray()
    const winner = rows[0]
    if (winner && String(winner._id) !== String(result.insertedId)) {
      await keysCollection.deleteMany({
        userId: new ObjectId(userId),
        agentId: new ObjectId(id),
        _id: { $ne: winner._id },
      })
      return NextResponse.json({
        success: true,
        issued: false,
        key: null,
        keyRecord: toKeyRecord(winner),
      })
    }
    await keysCollection.deleteMany({
      userId: new ObjectId(userId),
      agentId: new ObjectId(id),
      _id: { $ne: result.insertedId },
    })

    return NextResponse.json({
      success: true,
      issued: true,
      key: rawKey, // Show only once
      keyRecord: {
        id: result.insertedId.toString(),
        name: `Agent key for ${agentName}`,
        prefix: rawKey.substring(0, 12) + '...',
        createdAt: now,
        lastUsedAt: null,
      },
    })
  } catch (e: unknown) {
    logError('[agents/api-key] Error:', e)
    return errorResponse(e)
  }
}

/**
 * Scoped agent memory API (AF-016) — handler module.
 *
 * Served by the single catch-all `src/app/api/memory/[[...path]]/route.ts`
 * (one route file, per the Vercel function-budget folding pattern).
 * Path segments after /api/memory:
 *
 *   GET    /                        list an agent's memory ?agentId=&teamId=&limit=
 *   POST   /                        add an entry {agentId, teamId?, kind?, text, retentionDays?}
 *   GET    /:id                     one entry (expired reads as missing)
 *   DELETE /:id                     delete one entry
 *   DELETE /?agentId=&teamId=       delete all memory for an agent (and team, when given)
 *   POST   /sweep                   delete the caller's expired entries
 *
 * All endpoints require sign-in. Every lookup is userId-scoped in the
 * store, so another user's entries answer 404 exactly as if they did
 * not exist. The agent named by an add must exist and belong to the
 * caller. Team scoping is by the teamId string the caller supplies
 * (team runs carry it; there is no teams collection to look up).
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { errorResponse, isDbError, isServerConfigError, logError } from '@/lib/api/errors'
import { readJsonObject } from '@/lib/api/body'
import { isCrossOriginRequest } from '@/lib/originCheck'
import { GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import {
  addMemory,
  listMemory,
  getMemory,
  deleteMemory,
  deleteAgentMemory,
  sweepExpiredMemory,
  MemoryError,
} from '@/lib/memory/store'

async function requireUser(): Promise<{ userId: string } | Response> {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  try {
    const payload = await verifyJwtSession(token)
    return { userId: String(payload.sub) }
  } catch (error) {
    // A database outage or missing server secret is not a sign-in
    // problem: answering 401 sends the user to log in again for a fault
    // logging in cannot fix, and hides the real outage.
    if (isDbError(error) || isServerConfigError(error)) return errorResponse(error)
    return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }
}

function memoryErrorResponse(err: unknown): Response | null {
  if (err instanceof MemoryError) {
    return NextResponse.json({ error: err.message }, { status: err.status })
  }
  return null
}

function segments(req: NextRequest): string[] {
  const pathname = new URL(req.url).pathname
  const rest = pathname.replace(/^\/api\/memory\/?/, '')
  return rest ? rest.split('/').filter(Boolean) : []
}

async function checkLimit(req: NextRequest, scope: string, windowMs: number, max: number): Promise<Response | null> {
  const rl = await rateLimit(`memory:${scope}:${getClientIp(req)}`, { windowMs, max })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  return null
}

function publicEntry(entry: {
  _id: unknown
  agentId: string
  teamId?: string
  scope: string
  kind: string
  text: string
  retentionDays: number
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}) {
  return {
    id: String(entry._id),
    agentId: entry.agentId,
    ...(entry.teamId ? { teamId: entry.teamId } : {}),
    scope: entry.scope,
    kind: entry.kind,
    text: entry.text,
    retentionDays: entry.retentionDays,
    expiresAt: entry.expiresAt,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

export async function GET(req: NextRequest) {
  const limited = await checkLimit(req, 'read', 60_000, 60)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const { searchParams } = new URL(req.url)

    if (parts.length === 0) {
      const agentId = searchParams.get('agentId') ?? ''
      if (!agentId) return NextResponse.json({ error: 'An agentId is required.' }, { status: 400 })
      const limitParam = searchParams.get('limit')
      if (
        limitParam !== null &&
        (!/^\d+$/.test(limitParam) || Number(limitParam) < 1 || Number(limitParam) > 100)
      ) {
        return NextResponse.json(
          { error: 'limit must be a whole number between 1 and 100.' },
          { status: 400 },
        )
      }
      const entries = await listMemory(userId, {
        agentId,
        ...(searchParams.get('teamId') ? { teamId: searchParams.get('teamId') as string } : {}),
        ...(limitParam ? { limit: Number(limitParam) } : {}),
      })
      return NextResponse.json({ entries: entries.map(publicEntry) })
    }

    if (parts.length === 1) {
      const entry = await getMemory(userId, parts[0])
      if (!entry) return NextResponse.json({ error: 'Memory entry not found.' }, { status: 404 })
      return NextResponse.json({ entry: publicEntry(entry) })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    logError('memory read failed', error)
    return memoryErrorResponse(error) ?? errorResponse(error)
  }
}

export async function POST(req: NextRequest) {
  if (isCrossOriginRequest(req)) {
    return NextResponse.json({ error: 'Cross-origin requests are not allowed here.' }, { status: 403 })
  }
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)

    if (parts.length === 1 && parts[0] === 'sweep') {
      const deleted = await sweepExpiredMemory(userId)
      return NextResponse.json({ success: true, deletedExpired: deleted })
    }

    if (parts.length === 0) {
      // Strict body: malformed JSON is a 400 saying so (not a silent {}
      // that then complains agentId is missing), a JSON null/array is a
      // 400 (not a 500 crash on body.agentId), and an oversized payload
      // is a 413 before parsing. Memory text caps at 4000 chars, so
      // 16 KiB is generous headroom for the whole object.
      const parsed = await readJsonObject(req, 16 * 1024)
      if (!parsed.ok) return parsed.response
      const body = parsed.body
      // Wrong types are refused, never silently coerced: a numeric
      // teamId used to drop team scoping entirely and write
      // agent-scoped memory instead. (An unknown `kind` string keeps
      // the store's documented fallback to 'note' — the response
      // shows kind:'note', so the stored value is never mislabelled,
      // and tests/phase3/cases/memory.cjs pins that contract.)
      if (body.kind !== undefined && typeof body.kind !== 'string') {
        return NextResponse.json({ error: 'kind must be text.' }, { status: 400 })
      }
      if (body.teamId !== undefined && typeof body.teamId !== 'string') {
        return NextResponse.json({ error: 'teamId must be text.' }, { status: 400 })
      }
      if (body.agentId !== undefined && typeof body.agentId !== 'string') {
        return NextResponse.json({ error: 'agentId must be text.' }, { status: 400 })
      }
      if (body.text !== undefined && typeof body.text !== 'string') {
        return NextResponse.json({ error: 'Memory text must be text.' }, { status: 400 })
      }
      const entry = await addMemory(userId, {
        agentId: body.agentId,
        teamId: body.teamId,
        kind: body.kind,
        text: body.text,
        retentionDays: body.retentionDays,
      })
      return NextResponse.json({ entry: publicEntry(entry) }, { status: 201 })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    logError('memory write failed', error)
    return memoryErrorResponse(error) ?? errorResponse(error)
  }
}

export async function DELETE(req: NextRequest) {
  if (isCrossOriginRequest(req)) {
    return NextResponse.json({ error: 'Cross-origin requests are not allowed here.' }, { status: 403 })
  }
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const { searchParams } = new URL(req.url)

    // Delete-all for an agent: DELETE /api/memory?agentId=... (&teamId=...)
    if (parts.length === 0) {
      const agentId = searchParams.get('agentId') ?? ''
      if (!agentId) return NextResponse.json({ error: 'An agentId is required.' }, { status: 400 })
      const deleted = await deleteAgentMemory(userId, {
        agentId,
        ...(searchParams.get('teamId') ? { teamId: searchParams.get('teamId') as string } : {}),
      })
      return NextResponse.json({ success: true, deleted })
    }

    if (parts.length === 1) {
      const deleted = await deleteMemory(userId, parts[0])
      if (!deleted) return NextResponse.json({ error: 'Memory entry not found.' }, { status: 404 })
      return NextResponse.json({ success: true, deleted: true })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    logError('memory delete failed', error)
    return memoryErrorResponse(error) ?? errorResponse(error)
  }
}

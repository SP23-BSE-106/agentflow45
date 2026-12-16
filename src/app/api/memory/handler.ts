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
import { errorResponse } from '@/lib/api/errors'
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
  } catch {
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
      const entries = await listMemory(userId, {
        agentId,
        ...(searchParams.get('teamId') ? { teamId: searchParams.get('teamId') as string } : {}),
        ...(searchParams.get('limit') ? { limit: Number(searchParams.get('limit')) } : {}),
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
    return memoryErrorResponse(error) ?? errorResponse(error)
  }
}

export async function POST(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const body = await req.json().catch(() => ({} as Record<string, unknown>))

    if (parts.length === 1 && parts[0] === 'sweep') {
      const deleted = await sweepExpiredMemory(userId)
      return NextResponse.json({ success: true, deletedExpired: deleted })
    }

    if (parts.length === 0) {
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
    return memoryErrorResponse(error) ?? errorResponse(error)
  }
}

export async function DELETE(req: NextRequest) {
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
    return memoryErrorResponse(error) ?? errorResponse(error)
  }
}

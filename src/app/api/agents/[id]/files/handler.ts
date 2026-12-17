import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { errorResponse } from '@/lib/api/errors'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { loadAgentFiles, resolveAgentFileScope } from '@/lib/rag/agentFileScope'

/**
 * GET /api/agents/[id]/files — the files THIS agent can read, and only
 * those (2026-12-16). The Testing Sandbox shows this list/count, never
 * the whole library: a sandbox for one agent must not display, count,
 * or imply access to another agent's files. Deleted documents never
 * appear (loadAgentFiles drops ids that no longer resolve).
 *
 * POST /api/agents/[id]/files { documentId } — attach an existing
 * Your Files document to this agent (sandbox upload flow): adds the id
 * to agent.documentIds and to every rag step's documentIds, so
 * retrieval and suggested questions include exactly it. Attaching is
 * not deleting or moving anything; the file stays in Your Files.
 */

async function authedUserId(): Promise<string | NextResponse> {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  try {
    return String((await verifyJwtSession(token)).sub)
  } catch (error) {
    return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }
}

async function loadOwnedAgent(id: string, userId: string) {
  if (!ObjectId.isValid(id)) return null
  const db = await getDb()
  const agent = await db.collection('agents').findOne({ _id: new ObjectId(id), userId })
  return agent ? { db, agent } : null
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const rl = await rateLimit(`agents:files:get:${getClientIp(request)}`, { windowMs: 60_000, max: 120 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  try {
    const userId = await authedUserId()
    if (userId instanceof NextResponse) return userId
    const { id } = await params
    const loaded = await loadOwnedAgent(id, userId)
    if (!loaded) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
    const { db, agent } = loaded
    // Sandbox tests the draft, so the draft graph + draft selection is
    // the truth here (same rule as test runs).
    const graph = Array.isArray(agent.workflow?.nodes) ? agent.workflow : null
    const scope = await resolveAgentFileScope(db, userId, agent as never, graph)
    const files = await loadAgentFiles(db, userId, scope)
    return NextResponse.json({
      scope: scope.kind,
      files,
      documents: files.length,
      chunks: files.reduce((sum, file) => sum + file.chunks, 0),
    })
  } catch (error) {
    return errorResponse(error)
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const rl = await rateLimit(`agents:files:attach:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  try {
    const userId = await authedUserId()
    if (userId instanceof NextResponse) return userId
    const { id } = await params
    const loaded = await loadOwnedAgent(id, userId)
    if (!loaded) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
    const { db, agent } = loaded
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 })
    }
    const documentId = typeof body.documentId === 'string' ? body.documentId.trim() : ''
    if (!ObjectId.isValid(documentId)) {
      return NextResponse.json({ error: 'Valid documentId is required' }, { status: 400 })
    }
    const doc = await db
      .collection('rag_documents')
      .findOne({ _id: new ObjectId(documentId), userId }, { projection: { name: 1 } })
    if (!doc) return NextResponse.json({ error: 'Document not found' }, { status: 404 })

    const selected = new Set<string>(
      Array.isArray(agent.documentIds)
        ? agent.documentIds.filter((v: unknown): v is string => typeof v === 'string')
        : [],
    )
    selected.add(documentId)
    const workflow = agent.workflow && Array.isArray(agent.workflow.nodes) ? agent.workflow : null
    const update: Record<string, unknown> = { documentIds: [...selected], updatedAt: new Date() }
    if (workflow) {
      update.workflow = {
        ...workflow,
        nodes: workflow.nodes.map((node: Record<string, unknown>) => {
          if (node?.type !== 'rag') return node
          const config = { ...((node.config ?? {}) as Record<string, unknown>) }
          const ids = new Set<string>(
            Array.isArray(config.documentIds)
              ? config.documentIds.filter((v: unknown): v is string => typeof v === 'string')
              : [],
          )
          ids.add(documentId)
          config.documentIds = [...ids]
          // An explicit selection replaces the whole-library sentinel,
          // so this agent reads its selected files only.
          if (typeof config.documentId === 'string' && ['all', 'default'].includes(config.documentId.toLowerCase())) {
            delete config.documentId
          }
          if (typeof config.ragIndex === 'string' && ['all', 'default'].includes(config.ragIndex.toLowerCase())) {
            delete config.ragIndex
          }
          return { ...node, config }
        }),
      }
    }
    const updated = await db
      .collection('agents')
      .updateOne({ _id: new ObjectId(id), userId }, { $set: update })
    // Lane D: a concurrent delete must not read as a successful attach.
    if (updated.matchedCount === 0) {
      return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
    }
    return NextResponse.json({
      success: true,
      documentId,
      name: typeof doc.name === 'string' && doc.name ? doc.name : 'Untitled document',
      documentIds: [...selected],
    })
  } catch (error) {
    return errorResponse(error)
  }
}

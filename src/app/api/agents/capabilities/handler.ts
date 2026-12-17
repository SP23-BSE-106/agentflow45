import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'
import crypto from 'node:crypto'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { rethrowIfServerFault, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

/**
 * POST   /api/agents/:id/capabilities   — add a capability to an agent
 * DELETE /api/agents/:id/capabilities/:capabilityId — remove a capability
 *
 * Mirrors the existing agents `[id]` handler: reads are scoped to the
 * caller's own workspace (`userId`), and the encrypted API key is never
 * returned.
 */

async function getAuthenticatedUserId(): Promise<string | null> {
  const token = await getSessionTokenFromCookies()
  if (!token) return null
  try {
    return (await verifyJwtSession(token)).sub
  } catch (error) {
    // DB/config fault rethrows to the dispatcher's plain 503; only a
    // genuinely invalid session reads as signed-out (merge round).
    rethrowIfServerFault(error)
    return null
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  // Rate limit (Lane A3, D1 remainder): writes 30/min per client IP.
  const capRl = await rateLimit(`agents:capabilities:write:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!capRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: capRl.retryAfterMs }, { status: 429 })
  }
  const userId = await getAuthenticatedUserId()
  if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

  const { id } = await params
  if (!ObjectId.isValid(id)) {
    return NextResponse.json({ error: 'Invalid agent ID' }, { status: 400 })
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const { name, description, inputSchema, outputSchema } = body
  if (typeof name !== 'string' || !name.trim()) {
    return NextResponse.json({ error: 'capability name is required' }, { status: 400 })
  }
  if (typeof description !== 'string' || !description.trim()) {
    return NextResponse.json({ error: 'capability description is required' }, { status: 400 })
  }
  if (name.trim().length > 120 || description.trim().length > 2_000) {
    return NextResponse.json({ error: 'capability name/description is too long.' }, { status: 400 })
  }
  for (const [field, schema] of [['inputSchema', inputSchema], ['outputSchema', outputSchema]] as const) {
    if (
      schema !== undefined &&
      (typeof schema !== 'object' || schema === null || Array.isArray(schema) ||
        JSON.stringify(schema).length > 20_000)
    ) {
      return NextResponse.json({ error: `${field} must be a JSON schema object.` }, { status: 400 })
    }
  }

  const db = await getDb()
  const agent = await db.collection('agents').findOne({ _id: new ObjectId(id), userId })
  if (!agent) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  }

  const capability = {
    id: crypto.randomBytes(8).toString('hex'),
    name: name.trim(),
    description: description.trim(),
    ...(inputSchema ? { inputSchema } : {}),
    ...(outputSchema ? { outputSchema } : {}),
  }

  const capabilities = Array.isArray(agent.capabilities) ? agent.capabilities : []
  if (capabilities.length >= 50) {
    return NextResponse.json({ error: 'This agent already has 50 capabilities.' }, { status: 409 })
  }
  if (
    capabilities.some(
      (cap: { name?: unknown }) =>
        typeof cap?.name === 'string' && cap.name.trim().toLowerCase() === capability.name.toLowerCase(),
    )
  ) {
    return NextResponse.json(
      { error: `This agent already has a capability named "${capability.name}".` },
      { status: 409 },
    )
  }
  capabilities.push(capability)

  const result = await db
    .collection('agents')
    .findOneAndUpdate(
      { _id: new ObjectId(id), userId },
      { $set: { capabilities, updatedAt: new Date() } },
      { returnDocument: 'after', projection: { userApiKey: 0, webhookSecret: 0 } },
    )

  if (!result) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  return NextResponse.json(result, { status: 201 })
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; capabilityId: string }> },
) {
  // Rate limit (Lane A3, D1 remainder): writes 30/min per client IP.
  const capRl = await rateLimit(`agents:capabilities:write:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!capRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: capRl.retryAfterMs }, { status: 429 })
  }
  const userId = await getAuthenticatedUserId()
  if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

  const { id, capabilityId } = await params
  if (!ObjectId.isValid(id)) {
    return NextResponse.json({ error: 'Invalid agent ID' }, { status: 400 })
  }

  const db = await getDb()
  const agent = await db.collection('agents').findOne({ _id: new ObjectId(id), userId })
  if (!agent) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  }

  const capabilities = Array.isArray(agent.capabilities) ? agent.capabilities : []
  const filtered = capabilities.filter((cap) => cap.id !== capabilityId)
  if (filtered.length === capabilities.length) {
    return NextResponse.json({ error: 'Capability not found' }, { status: 404 })
  }

  const result = await db
    .collection('agents')
    .findOneAndUpdate(
      { _id: new ObjectId(id), userId },
      { $set: { capabilities: filtered, updatedAt: new Date() } },
      { returnDocument: 'after', projection: { userApiKey: 0, webhookSecret: 0 } },
    )

  if (!result) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  return NextResponse.json(result)
}

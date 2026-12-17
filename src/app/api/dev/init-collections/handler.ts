import crypto from 'crypto'

import { NextRequest, NextResponse } from 'next/server'

import { getDb } from '@/lib/mongo/mongo'
import { isProduction } from '@/lib/env'

const COLLECTIONS = [
  'workflow_runs',
  'agent_versions',
  'workflow_templates',
  'rag_documents',
  'rag_chunks',
  'audit_events',
  'user_settings',
  // Multi-agent upgrade collections (implementation plan Phase 2–4, 14).
  'agent_tasks',
  'agent_messages',
  'shared_contexts',
  'execution_events',
  'agent_evaluations',
  'approval_requests',
] as const

/**
 * Dev-only endpoint to force MongoDB collections to appear in the UI/Compass.
 *
 * Lane D: POST only (GET must not mutate), and it creates the
 * collection itself — no dummy/sample documents are inserted.
 *
 * Fail-closed by design:
 * - There is no default secret. `DEV_INIT_COLLECTIONS_SECRET` must be set,
 *   or every call is refused.
 * - The endpoint refuses to run in production unless the explicit allow
 *   flag `DEV_INIT_COLLECTIONS_ALLOW_PRODUCTION=true` is also set.
 */
function checkAccess(request: NextRequest): NextResponse | null {
  if (
    isProduction() &&
    process.env.DEV_INIT_COLLECTIONS_ALLOW_PRODUCTION !== 'true'
  ) {
    // 404, not 403: a dev endpoint must not confirm its own existence
    // to an unauthenticated caller on a production deployment.
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const expected = process.env.DEV_INIT_COLLECTIONS_SECRET
  if (!expected) {
    // Plain words: the env var name is server config, not caller info.
    return NextResponse.json(
      { error: 'This endpoint is not set up on this server.' },
      { status: 503 },
    )
  }

  const secret = request.headers.get('x-dev-secret') ?? ''
  // Constant-time compare (lengths checked first — timingSafeEqual
  // throws on unequal buffers); a plain !== leaks the secret prefix
  // through response timing.
  const presented = Buffer.from(secret)
  const wanted = Buffer.from(expected)
  if (presented.length !== wanted.length || !crypto.timingSafeEqual(presented, wanted)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  return null
}

async function initCollections() {
  const db = await getDb()

  const results: Record<string, { created: boolean }> = {}

  for (const name of COLLECTIONS) {
    const existing = await db.collection(name).findOne({})
    if (existing) {
      results[name] = { created: false }
      continue
    }
    try {
      await db.createCollection(name)
      results[name] = { created: true }
    } catch {
      // Already exists (empty) — that is the desired end state.
      results[name] = { created: false }
    }
  }

  return results
}

export async function POST(request: NextRequest) {
  const denied = checkAccess(request)
  if (denied) return denied

  const results = await initCollections()
  return NextResponse.json({ success: true, results })
}

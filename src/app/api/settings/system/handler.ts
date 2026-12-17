import { NextRequest, NextResponse } from 'next/server'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from '@/lib/rag/embeddings'
import { getIndexStatus, VECTOR_INDEX_NAME, type VectorIndexStatus } from '@/lib/rag/vectorStore'
import { errorResponse, logError } from '@/lib/api/errors'

/**
 * GET /api/settings/system
 *
 * Read-only runtime report for the System card on the settings page: which
 * environment this deployment is serving, whether the database answers, and
 * whether the Atlas vector index behind the knowledge base is queryable.
 *
 * Deliberately side-effect free — `getIndexStatus` only reads the index
 * definition, unlike `ensureVectorIndex`, which will create one.
 *
 * Deliberately minimal on errors: an earlier version echoed the raw
 * database error (which names server config) to the caller. The page now
 * gets only the status. (region / runtime / appUrl are kept: the settings
 * page renders them, and they are not secrets.)
 */

function getAppOrigin(request: NextRequest) {
  const forwardedProto = request.headers.get('x-forwarded-proto')
  const forwardedHost = request.headers.get('x-forwarded-host')
  if (forwardedProto && forwardedHost) {
    return `${forwardedProto.split(',')[0].trim()}://${forwardedHost.split(',')[0].trim()}`
  }
  return new URL(request.url).origin
}

export async function GET(request: NextRequest) {
  const rl = await rateLimit(`settings:system:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    try {
      await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }

    // Database reachability.
    let database: { status: 'connected' } | { status: 'error' }
    try {
      const db = await getDb()
      await db.command({ ping: 1 })
      database = { status: 'connected' }
    } catch (e) {
      // No error text: the raw message names server config.
      logError('[settings/system] Database ping failed:', e)
      database = { status: 'error' }
    }

    // Vector index health (only meaningful if the database answered).
    let vectorIndex: { name: string; state: VectorIndexStatus; queryable: boolean } | null = null
    if (database.status === 'connected') {
      try {
        const state = await getIndexStatus({ refresh: true })
        vectorIndex = { name: VECTOR_INDEX_NAME, state, queryable: state === 'READY' }
      } catch {
        vectorIndex = null
      }
    }

    return NextResponse.json({
      system: {
        environment:
          process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
        region: process.env.VERCEL_REGION || null,
        runtime: process.version,
        appUrl: getAppOrigin(request),
        serverTime: new Date().toISOString(),
        database,
        vectorIndex,
        embedding: { model: EMBEDDING_MODEL, dimension: EMBEDDING_DIMENSION },
      },
    })
  } catch (e: unknown) {
    logError('[settings/system] Error:', e)
    return errorResponse(e)
  }
}

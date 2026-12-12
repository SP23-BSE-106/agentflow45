import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'

import { dispatch, type DispatchContext } from '@/lib/api/routeDispatch'
import { rateLimit, getClientIp } from '@/lib/rateLimit'

import * as initCollections from './init-collections/handler'

const routes = {
  'init-collections': initCollections,
}

function handle(method: string) {
  return async (request: NextRequest, ctx: DispatchContext) => {
    // Dev-only admin endpoint (creates collections/indexes) — throttled
    // (30/min) rather than left open to hammering. No origin check: it is
    // also called server-side / by curl, which send no Origin.
    const rl = await rateLimit(`dev:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
    if (!rl.ok) {
      return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
    }
    return dispatch(routes, method, request, ctx)
  }
}

/**
 * Vercel function-budget fold: this is the old `[[...path]]/route.ts`
 * dispatch table, moved verbatim — the single `/api/[[...path]]`
 * dispatcher calls it with the path segments after `/api/<area>`.
 * No URL, method, auth or response behaviour changed.
 */
export function handleDev(method: string, request: NextRequest, path: string[]) {
  return handle(method)(request, { params: Promise.resolve({ path }) })
}

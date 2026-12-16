import type { NextRequest } from 'next/server'

import { dispatch, type DispatchContext } from '@/lib/api/routeDispatch'

import * as checkout from './checkout/handler'
import * as verifySession from './verify-session/handler'
import * as webhook from './webhook/handler'

/** `webhook` is hit by Stripe, so its path and raw-body handling stay as-is. */
const routes = {
  checkout,
  'verify-session': verifySession,
  webhook,
}

function handle(method: string) {
  return (request: NextRequest, ctx: DispatchContext) =>
    dispatch(routes, method, request, ctx)
}

/**
 * Vercel function-budget fold: this is the old `[[...path]]/route.ts`
 * dispatch table, moved verbatim — the single `/api/[[...path]]`
 * dispatcher calls it with the path segments after `/api/<area>`.
 * No URL, method, auth or response behaviour changed.
 */
export function handlePayments(method: string, request: NextRequest, path: string[]) {
  return handle(method)(request, { params: Promise.resolve({ path }) })
}

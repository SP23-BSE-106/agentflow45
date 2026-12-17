import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { errorResponse, logError } from '@/lib/api/errors'

/**
 * Context handed to a catch-all route by Next. `path` is the matched segment
 * list, so `/api/auth/login` dispatches on `['login']`.
 */
export interface DispatchContext {
  params: Promise<{ path?: string[] }>
}

export function notFound(): Response {
  return NextResponse.json({ error: 'Not found' }, { status: 404 })
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

/** Method names a handler module/table entry actually implements. */
export function allowedMethods(handlers: object): string[] {
  const record = handlers as Record<string, unknown>
  return HTTP_METHODS.filter((method) => typeof record[method] === 'function')
}

export function methodNotAllowed(allow?: string[]): Response {
  return NextResponse.json(
    { error: 'Method not allowed' },
    {
      status: 405,
      // A 405 must say what IS allowed (RFC 9110 §15.5.6); without the
      // header a client cannot tell a wrong method from a dead route.
      ...(allow && allow.length > 0 ? { headers: { Allow: allow.join(', ') } } : {}),
    },
  )
}

type Handler = (request: NextRequest, ctx?: unknown) => Promise<Response> | Response

/**
 * Route one catch-all segment to the handler module registered for it.
 *
 * Why this exists: Vercel's Hobby plan caps a deployment at 12 Serverless
 * Functions and every `route.ts` compiles to its own function. Routing the
 * related handlers through a single `[[...path]]` entry collapses the count
 * while leaving each public URL byte-identical, so no client code changes.
 *
 * Method resolution matches plain Next routes: an unregistered path is a 404,
 * a registered path without that method is a 405.
 */
export async function dispatch(
  table: object,
  method: string,
  request: NextRequest,
  ctx: DispatchContext,
): Promise<Response> {
  const { path = [] } = await ctx.params

  const routes = table as Record<string, Record<string, unknown>>
  const handlers = routes[path.join('/')]
  if (!handlers) return notFound()

  const handler = handlers[method] as Handler | undefined
  if (typeof handler !== 'function') return methodNotAllowed(allowedMethods(handlers))

  // A throw anywhere in the handler used to escape as an empty HTTP 500.
  // Map it to an honest JSON error instead (503 when the database is down).
  try {
    return await handler(request, { params: Promise.resolve({ path }) })
  } catch (error) {
    logError('routeDispatch unhandled handler error', error)
    return errorResponse(error)
  }
}

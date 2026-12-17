/**
 * Single API entrypoint — Vercel function-budget fold (25 route files → 1).
 *
 * Vercel's Hobby plan caps a deployment at 12 serverless functions and
 * every `route.ts` compiles to its own function; the app had grown to 25.
 * This one optional catch-all now serves every `/api/*` URL, delegating to
 * the same handler modules the old route files called — each area's code
 * moved verbatim into a `handler.ts` / `dispatch.ts` beside it, so every
 * public URL, method, auth check and response is byte-identical:
 *
 *   /api/agents/*      -> agents/dispatch.ts (incl. [id]/test-execute,
 *                          [id]/webhook-url, which Next used to prefer
 *                          over the agents catch-all)
 *   /api/runs/*        -> runs/[[...path]]/handler.handle
 *   /api/orchestrate/* -> orchestrate/handler.handleOrchestrate
 *   /api/auth/*        -> auth/dispatch.ts
 *   /api/dev/*         -> dev/dispatch.ts
 *   /api/payments/*    -> payments/dispatch.ts
 *   /api/rag/*         -> rag/dispatch.ts
 *   /api/settings/*    -> settings/dispatch.ts
 *   /api/knowledge/*  -> knowledge/handler (parses request.url)
 *   /api/memory/*     -> memory/handler (parses request.url)
 *   /api/templates/*  -> templates/handler (parses request.url)
 *   /api/analytics    -> analytics/handler
 *   /api/billing      -> billing/handler
 *   /api/contact      -> contact/handler
 *   /api/execute      -> execute/handler
 *   /api/execute/stream -> execute/handler.stream (G6a, SSE — POST only)
 *   /api/keys         -> keys/handler
 *   /api/credentials[/:id] -> credentials/handler, credentials/[id]/handler
 *   /api/integrations[/:provider] -> integrations/handler,
 *                          integrations/[provider]/handler
 *   /api/nodes/http-test -> nodes/http-test/handler
 *
 * An unregistered path is a JSON 404 and a registered path without that
 * method is a 405 — the same answers the old route files gave (Next's own
 * 405 for a route that exported only some methods). The one deliberate
 * difference: bare `/api` used to be Next's default HTML 404 and is now
 * the same JSON 404 as every other unknown API path — it is not a
 * documented route.
 *
 * Each area keeps its own error semantics: table dispatchers wrap throws
 * in errorResponse via routeDispatch.dispatch, agents/runs wrap
 * theirs, and the single-function handlers catch internally. This file
 * still adds a blanket catch as the last line (cross-cutting lane):
 * several single-function handlers only catch around part of their body
 * (auth/DB calls sit outside their try), and orchestrate's permission /
 * ownership / DB calls sit outside its try too — those throws used to
 * escape as Next's empty HTTP 500 with no JSON body at all. Now every
 * /api/* failure answers the same honest JSON (503 when the database or
 * server setup is the problem, generic 500 otherwise, scrubbed log).
 */

import type { NextRequest } from 'next/server'

import {
  allowedMethods,
  methodNotAllowed,
  notFound,
  type DispatchContext,
} from '@/lib/api/routeDispatch'
import { errorResponse, logError } from '@/lib/api/errors'

import { handleAgents } from '../agents/dispatch'
import * as runs from '../runs/[[...path]]/handler'
import { handleOrchestrate } from '../orchestrate/handler'
import { handleAuth } from '../auth/dispatch'
import { handleDev } from '../dev/dispatch'
import { handlePayments } from '../payments/dispatch'
import { handleRag } from '../rag/dispatch'
import { handleSettings } from '../settings/dispatch'
import * as knowledge from '../knowledge/handler'
import * as memory from '../memory/handler'
import * as templates from '../templates/handler'
import * as analytics from '../analytics/handler'
import * as billing from '../billing/handler'
import * as contact from '../contact/handler'
import * as execute from '../execute/handler'
import * as supportChat from '../support-chat/handler'
import * as keys from '../keys/handler'
import * as credentials from '../credentials/handler'
import * as credentialById from '../credentials/[id]/handler'
import * as integrations from '../integrations/handler'
import * as integrationByProvider from '../integrations/[provider]/handler'
import * as httpTest from '../nodes/http-test/handler'

export const runtime = 'nodejs'

// Every folded route that needed a long budget declared 60 s (the RAG
// cold start, orchestrate, team runs); the one 30 s route (nodes/http-test)
// simply gets the same longer budget — a longer timeout, never shorter.
export const maxDuration = 60

type Handler = (request: NextRequest, ctx?: unknown) => Promise<Response> | Response

/**
 * Call a handler module's method export, or 405 when it has no such
 * method — the same answer Next gave for a route file that exported only
 * a subset of methods.
 */
function call(
  mod: object,
  method: string,
  request: NextRequest,
  ctx?: unknown,
): Response | Promise<Response> {
  const handler = (mod as Record<string, unknown>)[method] as Handler | undefined
  if (typeof handler !== 'function') return methodNotAllowed(allowedMethods(mod))
  return handler(request, ctx)
}

async function run(method: string, request: NextRequest, ctx: DispatchContext): Promise<Response> {
  try {
    return await dispatchArea(method, request, ctx)
  } catch (error) {
    logError('api unhandled handler error', error)
    return errorResponse(error)
  }
}

async function dispatchArea(
  method: string,
  request: NextRequest,
  ctx: DispatchContext,
): Promise<Response> {
  const { path = [] } = await ctx.params
  const [area, ...rest] = path

  switch (area) {
    case undefined:
      return notFound()
    case 'agents':
      return handleAgents(method, request, rest)
    case 'runs':
      return runs.handle(request, method, rest)
    case 'orchestrate':
      return handleOrchestrate(method, request, rest)
    case 'auth':
      return handleAuth(method, request, rest)
    case 'dev':
      return handleDev(method, request, rest)
    case 'payments':
      return handlePayments(method, request, rest)
    case 'rag':
      return handleRag(method, request, rest)
    case 'settings':
      return handleSettings(method, request, rest)
    case 'knowledge':
      return call(knowledge, method, request)
    case 'memory':
      return call(memory, method, request)
    case 'templates':
      return call(templates, method, request)
    case 'analytics':
      // No subpaths exist under /api/analytics: /api/analytics/anything is a
      // 404, not the same handler answering a wrong URL with success.
      if (rest.length === 0) return call(analytics, method, request)
      return notFound()
    case 'billing':
      // No subpaths exist under /api/billing: /api/billing/anything is a
      // 404, not the same handler answering a wrong URL with success.
      if (rest.length === 0) return call(billing, method, request)
      return notFound()
    case 'contact':
      // No subpaths exist under /api/contact: /api/contact/anything is a
      // 404, not the same handler answering a wrong URL with success.
      if (rest.length === 0) return call(contact, method, request)
      return notFound()
    case 'execute':
      // G6a: the live per-step stream is POST-only — any other method
      // on a registered path is a 405, as for every other route.
      if (rest.length === 1 && rest[0] === 'stream') {
        return method === 'POST' ? execute.stream(request) : methodNotAllowed(['POST'])
      }
      if (rest.length === 0) return call(execute, method, request)
      return notFound()
    case 'support-chat':
      if (rest.length === 0) return call(supportChat, method, request)
      return notFound()
    case 'keys':
      // No subpaths exist under /api/keys: /api/keys/anything is a
      // 404, not the same handler answering a wrong URL with success.
      if (rest.length === 0) return call(keys, method, request)
      return notFound()
    case 'credentials':
      if (rest.length === 0) return call(credentials, method, request)
      if (rest.length === 1) {
        return call(credentialById, method, request, {
          params: Promise.resolve({ id: rest[0] }),
        })
      }
      return notFound()
    case 'integrations':
      if (rest.length === 0) return call(integrations, method, request)
      if (rest.length === 1) {
        return call(integrationByProvider, method, request, {
          params: Promise.resolve({ provider: rest[0] }),
        })
      }
      return notFound()
    case 'nodes':
      if (rest.length === 1 && rest[0] === 'http-test') return call(httpTest, method, request)
      return notFound()
    default:
      return notFound()
  }
}

export function GET(request: NextRequest, ctx: DispatchContext) {
  return run('GET', request, ctx)
}

export function POST(request: NextRequest, ctx: DispatchContext) {
  return run('POST', request, ctx)
}

export function PUT(request: NextRequest, ctx: DispatchContext) {
  return run('PUT', request, ctx)
}

export function PATCH(request: NextRequest, ctx: DispatchContext) {
  return run('PATCH', request, ctx)
}

export function DELETE(request: NextRequest, ctx: DispatchContext) {
  return run('DELETE', request, ctx)
}

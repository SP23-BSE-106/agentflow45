import type { NextRequest } from 'next/server'

import { allowedMethods, methodNotAllowed, notFound, type DispatchContext } from '@/lib/api/routeDispatch'
import { errorResponse, logError } from '@/lib/api/errors'

import * as generate from './generate/handler'
import * as root from './handler'
import * as runs from './runs/handler'
import * as byId from './[id]/handler'
import * as capabilities from './capabilities/handler'
import * as versions from './versions/handler'
import * as testExecute from './[id]/test-execute/handler'
import * as webhookUrl from './[id]/webhook-url/handler'
import * as agentApiKey from './[id]/api-key/handler'
import * as agentFiles from './[id]/files/handler'

// Workflow generation calls a model end to end. Without an explicit budget
// Vercel applies its default, which is shorter than the request below — the
// function would be killed and the caller would see a 504 instead of the
// fallback the handler already knows how to produce.
type Handler = (request: NextRequest, ctx?: unknown) => Promise<Response> | Response

/**
 * Four shapes live under one prefix, resolved here in Next's own precedence
 * order (static segments beat dynamic ones):
 *
 *   /api/agents            -> root        (GET, POST)
 *   /api/agents/generate   -> generate    (POST)
 *   /api/agents/runs       -> runs        (GET, POST)
 *   /api/agents/{id}/runs  -> runs        (GET, per-agent history)
 *   /api/agents/{id}/versions -> versions (GET)
 *   /api/agents/{id}/versions/{version}/restore -> versions (POST, H22)
 *   /api/agents/{id}       -> byId        (GET, DELETE, PATCH)
 *
 * `runs` is matched before `{id}` so it can never be mistaken for one — agent
 * ids are 24 hex characters, so nothing legitimate collides either way.
 * `byId` is the only handler in the app that reads `params`, so its context is
 * rebuilt as `{ id }` rather than the catch-all's `{ path }`.
 */
async function run(
  method: string,
  request: NextRequest,
  ctx: DispatchContext,
): Promise<Response> {
  const { path = [] } = await ctx.params

  let mod: object
  let handlerCtx: unknown = { params: Promise.resolve({ path }) }

  if (path.length === 0) {
    mod = root
  } else if (path.length === 1 && path[0] === 'generate') {
    mod = generate
  } else if (path.length === 1 && path[0] === 'runs') {
    mod = runs
  } else if (path.length === 2 && path[1] === 'runs') {
    // GET /api/agents/:id/runs — per-agent run history (all-working,
    // Lane C): the same workspace history filtered to one agent. The
    // runs handler reads the id from this context; without it the feed
    // is workspace-wide, exactly as today.
    mod = runs
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 2 && path[1] === 'versions') {
    mod = versions
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 4 && path[1] === 'versions' && path[3] === 'restore') {
    // H22: POST /api/agents/:id/versions/:version/restore
    mod = versions
    handlerCtx = { params: Promise.resolve({ id: path[0], version: path[2] }) }
  } else if (path.length === 1) {
    mod = byId
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 2 && path[1] === 'capabilities') {
    mod = capabilities
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 3 && path[1] === 'capabilities') {
    mod = capabilities
    handlerCtx = { params: Promise.resolve({ id: path[0], capabilityId: path[2] }) }
  } else if (path.length === 2 && path[1] === 'test-execute') {
    // POST /api/agents/:id/test-execute — was its own route file; Next
    // preferred it over this catch-all, so it must be matched here now.
    mod = testExecute
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 2 && path[1] === 'webhook-url') {
    // GET /api/agents/:id/webhook-url — same fold as test-execute above.
    mod = webhookUrl
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 2 && path[1] === 'files') {
    // GET/POST /api/agents/:id/files — this agent's selected files only
    // (sandbox list/count + attach), never the whole library.
    mod = agentFiles
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else if (path.length === 2 && path[1] === 'api-key') {
    // POST/GET /api/agents/:id/api-key — the per-agent app password (D3,
    // Lane B). Same fold as test-execute above: the handler module is new,
    // the route is registered here so the single /api/[[...path]]
    // dispatcher serves it with no extra serverless function.
    mod = agentApiKey
    handlerCtx = { params: Promise.resolve({ id: path[0] }) }
  } else {
    return notFound()
  }

  const handler = (mod as Record<string, unknown>)[method] as Handler | undefined
  if (typeof handler !== 'function') return methodNotAllowed(allowedMethods(mod))

  // A throw anywhere in the handler used to escape as an empty HTTP 500.
  // Map it to an honest JSON error instead (503 when the database is down,
  // 503 with a plain-words message when an API key cannot be encrypted).
  try {
    return await handler(request, handlerCtx)
  } catch (error) {
    logError('[api/agents] Unhandled handler error:', error)
    return errorResponse(error)
  }
}

/**
 * Vercel function-budget fold: the old `agents/[[...path]]/route.ts`
 * dispatcher, moved verbatim (plus the two former `[id]` sub-routes,
 * test-execute and webhook-url, which Next used to prefer over the
 * catch-all). Called by the single `/api/[[...path]]` dispatcher
 * with the path segments after `/api/agents`.
 */
export function handleAgents(method: string, request: NextRequest, path: string[]) {
  return run(method, request, { params: Promise.resolve({ path }) })
}

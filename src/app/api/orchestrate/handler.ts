import type { NextRequest } from 'next/server'
import { methodNotAllowed, type DispatchContext } from '@/lib/api/routeDispatch'
import { webhookPost } from '@/lib/triggers/webhookRoute'
import { registerTestWebhookPost, unregisterTestWebhookDelete } from '@/lib/triggers/registerRoute'
import { triggersCheckPost } from '@/lib/triggers/checkRoute'
import { formsGet, formsPost } from '@/lib/triggers/formsRoute'

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function run(
  method: string,
  request: NextRequest,
  ctx: DispatchContext,
): Promise<Response> {
  const { path = [] } = await ctx.params
  // Trigger/form entry points. Their public URLs
  // (/api/webhooks/:workflowId/:mode, /api/triggers/check,
  // /api/forms/:workflowId) are preserved by rewrites in next.config.ts,
  // which land here so the Vercel Hobby 12-function budget holds.
  if (method === 'GET' && path.length === 2 && path[0] === 'forms') {
    return formsGet(path[1])
  }
  // Vercel Cron invokes its path with GET. Without this, the daily
  // cron hit the POST-only guard below and 405'd — schedules and
  // time-based Wait resumes never fired in production.
  if (method === 'GET' && path.length === 2 && path[0] === 'triggers' && path[1] === 'check') {
    return triggersCheckPost(request)
  }
  // Test-webhook unregistration (Lane A5): DELETE is handled before the
  // POST-only guard below, so stopping a listener works.
  if (
    method === 'DELETE' &&
    path.length === 4 &&
    path[0] === 'webhooks' &&
    path[2] === 'test' &&
    path[3] === 'register'
  ) {
    return unregisterTestWebhookDelete(request, path[1])
  }
  // Lane D: an unknown path is a 404 whatever the method; a known
  // POST-only path with another method is a 405 naming Allow.
  const knownPostPath =
    (path.length === 4 && path[0] === 'webhooks' && path[2] === 'test' && path[3] === 'register') ||
    (path.length === 3 && path[0] === 'webhooks') ||
    (path.length === 2 && path[0] === 'triggers' && path[1] === 'check') ||
    (path.length === 2 && path[0] === 'forms')
  if (!knownPostPath) return json({ error: 'Not found' }, 404)
  if (method !== 'POST') {
    return methodNotAllowed(
      path.length === 2 && path[0] === 'forms'
        ? ['GET', 'POST']
        : path.length === 2 && path[0] === 'triggers'
          ? ['GET', 'POST']
          : path.length === 4
            ? ['POST', 'DELETE']
            : ['POST'],
    )
  }
  // Test-webhook registration (Lane A5): POST .../test/register starts
  // listening and returns the test URL with its ?token=. Lives in this
  // catch-all so no new route file (and no new function) is needed.
  if (
    path.length === 4 &&
    path[0] === 'webhooks' &&
    path[2] === 'test' &&
    path[3] === 'register'
  ) {
    return registerTestWebhookPost(request, path[1])
  }
  if (path.length === 3 && path[0] === 'webhooks') {
    return webhookPost(request, path[1], path[2])
  }
  if (path.length === 2 && path[0] === 'triggers' && path[1] === 'check') {
    return triggersCheckPost(request)
  }
  if (path.length === 2 && path[0] === 'forms') {
    return formsPost(request, path[1])
  }
  return json({ error: 'Not found' }, 404)
}

/**
 * Internal dispatch target for the trigger/form/webhook entry points
 * (public URLs preserved by rewrites in next.config.ts), called by the
 * single `/api/[[...path]]` dispatcher with the path segments after
 * `/api/orchestrate`. The old run-together POST and plan endpoints are
 * removed: unknown paths 404.
 */
export function handleOrchestrate(method: string, request: NextRequest, path: string[]) {
  return run(method, request, { params: Promise.resolve({ path }) })
}

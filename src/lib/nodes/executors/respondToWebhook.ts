/**
 * Respond To Webhook node — shapes the HTTP response of a webhook-started run.
 *
 * Config (the panel writes these — see `src/lib/nodes/descriptions/flow.ts`):
 *   statusCode: number (default 200)
 *   body: unknown — a `{{ }}` template string, or any JSON value
 *   headers: Record<string, string>
 * Back-compat (saved workflows, pre-fix panel shape): the old panel wrote
 *   responseCode / responseBody / responseHeaders — those keys are still
 *   honoured when the new ones are absent, so a workflow saved before the
 *   fix keeps answering the same way. New panels never write them. The old
 *   `respondWith` choice had no effect on the response and is ignored.
 * Items pass through unchanged. The resolved response is attached to each
 * output item as `metadata.webhookResponse`, where the webhook route
 * (Lane G) reads it when the run was started by a webhook; on any other
 * run it is simply carried along and ignored.
 */

import { renderTemplateValue } from '@/lib/expression/engine'
import { buildItemScope } from './context'
import type { NodeExecutor } from './context'

export const executeRespondToWebhookNode: NodeExecutor = async ({ config, items, ctx }) => {
  const statusCode = Number(config.statusCode ?? config.responseCode)
  const resolvedStatus = Number.isFinite(statusCode) && statusCode >= 100 && statusCode < 600 ? statusCode : 200
  const headersSource =
    config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers)
      ? config.headers
      : config.responseHeaders && typeof config.responseHeaders === 'object' && !Array.isArray(config.responseHeaders)
        ? config.responseHeaders
        : undefined
  const headers = headersSource ? (headersSource as Record<string, string>) : {}
  const bodySource = config.body !== undefined ? config.body : config.responseBody
  const out = items.map((item) => {
    let body: unknown = bodySource
    if (typeof body === 'string' && body.includes('{{')) {
      const scope = buildItemScope(item, items, ctx)
      body = renderTemplateValue(body, scope)
    }
    return {
      ...item,
      metadata: {
        ...(item.metadata ?? {}),
        webhookResponse: { statusCode: resolvedStatus, body: body ?? null, headers },
      },
    }
  })
  return { items: out }
}

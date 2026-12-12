/**
 * Node adapter for integrations (AF-011/AF-012).
 *
 * One generic executor factory for every integration node: the node
 * config names the provider (fixed per executor file), the operation,
 * and its parameters. The factory resolves the saved credential from
 * `ctx.credentials` (decrypted by the run, same shape as the HTTP
 * node), validates the operation against the adapter's declared
 * schemas, runs it through the SDK, and returns one output item per
 * input item carrying the whole provider result as `json` (including
 * `nextPageToken` when the operation paginates, so the next node can
 * pass it back in).
 *
 * Adding an integration needs no change here and no change to the
 * core engine: one thin executor file (`executors/<provider>.ts`)
 * calling `makeIntegrationExecutor('<provider>')`, one description
 * file entry, and one executor-map entry at merge time.
 *
 * Importing this module registers the four shipped adapters (via the
 * integrations barrel) so the executors always find them.
 */

import '@/lib/integrations'
import { renderTemplateValue } from '@/lib/expression/engine'
import { itemFromJson } from '@/lib/nodes/items'
import { getIntegration } from '@/lib/integrations/registry'
import { IntegrationError } from '@/lib/integrations/errors'
import { getDefaultTransport } from '@/lib/integrations/transport'
import { buildItemScope } from '../executors/context'
import type { NodeExecutor } from '../executors/context'

function resolveTemplateStrings(value: unknown, resolveString: (value: string) => string): unknown {
  if (typeof value === 'string') return resolveString(value)
  if (Array.isArray(value)) return value.map((entry) => resolveTemplateStrings(entry, resolveString))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = resolveTemplateStrings(entry, resolveString)
    }
    return out
  }
  return value
}

export function makeIntegrationExecutor(providerId: string): NodeExecutor {
  return async ({ config, items, ctx }) => {
    const adapter = getIntegration(providerId)
    if (!adapter) {
      throw new IntegrationError(providerId, 'unknown', `Integration "${providerId}" is not registered.`)
    }
    const operation = typeof config.operation === 'string' ? config.operation.trim() : ''
    if (!operation) {
      throw new IntegrationError(providerId, 'validation', `${adapter.displayName} node needs config.operation (one of: ${adapter.operations.map((op) => op.name).join(', ')}).`)
    }
    const refs =
      config.credentials && typeof config.credentials === 'object'
        ? (config.credentials as Record<string, string>)
        : {}
    const credentialId = refs[adapter.credentialType]
    if (!credentialId) {
      throw new IntegrationError(
        providerId,
        'auth',
        `${adapter.displayName} node needs a saved ${adapter.credentialType} credential (config.credentials.${adapter.credentialType}).`,
      )
    }
    const fields = ctx.credentials?.get(credentialId)
    if (!fields) {
      throw new IntegrationError(providerId, 'auth', `${adapter.displayName} node: credential "${credentialId}" was not resolved (missing, another user's, or undecryptable).`)
    }
    const rawParameters =
      config.parameters && typeof config.parameters === 'object' && !Array.isArray(config.parameters)
        ? (config.parameters as Record<string, unknown>)
        : {}
    const out = []
    for (const item of items) {
      const scope = buildItemScope(item, items, ctx)
      const resolveString = (value: string): string => {
        if (!value.includes('{{')) return value
        const rendered = renderTemplateValue(value, scope)
        return typeof rendered === 'string' ? rendered : String(rendered ?? '')
      }
      const parameters = resolveTemplateStrings(rawParameters, resolveString) as Record<string, unknown>
      const result = await adapter.execute(operation, parameters, {
        credentials: fields,
        transport: getDefaultTransport(),
      })
      const json: Record<string, unknown> =
        result.data && typeof result.data === 'object' && !Array.isArray(result.data)
          ? { ...(result.data as Record<string, unknown>) }
          : { data: result.data }
      if (result.nextPageToken) json.nextPageToken = result.nextPageToken
      out.push(itemFromJson(json, item.pairedItem ?? 0))
    }
    return { items: out }
  }
}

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
import { credentialMeta } from '@/lib/credentials/store'
import { SHARED_GOOGLE_TYPE, providerDisplayName, uniqueProviderForType } from '@/lib/credentials/providerMap'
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
    let fields: Record<string, unknown> | undefined
    if (credentialId) {
      fields = ctx.credentials?.get(credentialId)
      if (!fields) {
        throw new IntegrationError(providerId, 'auth', `${adapter.displayName} node: credential "${credentialId}" was not resolved (missing, another user's, or undecryptable).`)
      }
    } else {
      // Runtime auto-resolve: no credential picked on the node, but the
      // loader supplied this app's connected row (provider metadata
      // attached). Exactly one such row may serve; ambiguity fails.
      const candidates = [...(ctx.credentials?.values() ?? [])].filter((entry) => {
        const meta = credentialMeta(entry)
        if (!meta || meta.detached || meta.credentialType !== adapter.credentialType) return false
        if (adapter.credentialType === SHARED_GOOGLE_TYPE) return true
        if (meta.providerId === providerId) return true
        // Unique-type legacy row: it can only belong to this app.
        return !meta.providerId && uniqueProviderForType(adapter.credentialType) === providerId
      })
      if (candidates.length === 1) fields = candidates[0]
      if (!fields) {
        throw new IntegrationError(
          providerId,
          'auth',
          `${adapter.displayName} node needs a saved ${adapter.credentialType} credential (config.credentials.${adapter.credentialType}), or connect ${adapter.displayName} on the Connect an app page so its saved connection is used automatically.`,
        )
      }
    }
    // Refuse a credential that belongs to a different app BEFORE any
    // request: app A's token must never be sent to app B. A provider-less
    // legacy row explicitly picked on this node is the user's own link
    // and is allowed; a detached (disconnected) row never runs.
    const meta = credentialMeta(fields)
    if (meta) {
      if (meta.credentialType !== adapter.credentialType) {
        throw new IntegrationError(
          providerId,
          'auth',
          `${adapter.displayName} node: the picked credential is a ${meta.credentialType} credential, not a ${adapter.credentialType} credential. Pick the ${adapter.displayName} sign-in instead.`,
        )
      }
      if (meta.detached) {
        throw new IntegrationError(
          providerId,
          'auth',
          `${adapter.displayName} is disconnected, so this step cannot run. Reconnect it on the Connect an app page.`,
        )
      }
      if (
        meta.providerId &&
        meta.providerId !== providerId &&
        adapter.credentialType !== SHARED_GOOGLE_TYPE
      ) {
        throw new IntegrationError(
          providerId,
          'auth',
          `${adapter.displayName} node: the picked credential belongs to ${providerDisplayName(meta.providerId)}, not ${adapter.displayName}. It was not sent. Pick the ${adapter.displayName} sign-in instead.`,
        )
      }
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

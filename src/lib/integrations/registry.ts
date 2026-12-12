/**
 * Integration SDK — adapter registry (AF-011).
 *
 * The registry is the one place adapters are known: `registerIntegration`
 * once per adapter (done by `src/lib/integrations/index.ts`), and
 * everything else — node executors, API routes, the connections list —
 * looks adapters up by id. Adding an integration means writing one
 * adapter file and one registration line; the core execution engine,
 * the node executor map, and the routes never change.
 */

import type { IntegrationAdapter } from './types'

const adapters = new Map<string, IntegrationAdapter>()

export function registerIntegration(adapter: IntegrationAdapter): void {
  if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
    throw new Error('registerIntegration: adapter needs a non-empty id')
  }
  if (adapters.has(adapter.id)) {
    throw new Error(`registerIntegration: adapter '${adapter.id}' is already registered`)
  }
  if (!Array.isArray(adapter.operations) || adapter.operations.length === 0) {
    throw new Error(`registerIntegration: adapter '${adapter.id}' needs at least one operation`)
  }
  const names = new Set<string>()
  for (const op of adapter.operations) {
    if (!op.name || names.has(op.name)) {
      throw new Error(`registerIntegration: adapter '${adapter.id}' has a duplicate or empty operation name`)
    }
    names.add(op.name)
  }
  adapters.set(adapter.id, adapter)
}

export function getIntegration(id: string): IntegrationAdapter | undefined {
  return adapters.get(id)
}

export function listIntegrations(): IntegrationAdapter[] {
  return [...adapters.values()].sort((a, b) => a.displayName.localeCompare(b.displayName))
}

export function integrationOperation(adapter: IntegrationAdapter, name: string) {
  return adapter.operations.find((op) => op.name === name)
}

/**
 * Generate the client-safe integration node metadata module
 * (`src/lib/integrations/catalog-meta.ts`) from the live adapter
 * registry (AF-021).
 *
 * Why this exists: the workflow-builder page is client-bundled, so
 * `src/lib/nodes/descriptions/integrations.ts` cannot import the SDK
 * barrel (`@/lib/integrations`) — the barrel pulls `transport.ts` →
 * `ssrf.ts` (`node:dns/promises`, server-only) into the client bundle
 * and `next build` fails. The descriptions module reads the generated
 * static metadata instead: id, displayName, category, credentialType,
 * and operation names — the only fields the client side needs.
 *
 * The module is pure data (no imports), so it is safe to bundle.
 * Re-run after any adapter is added, removed, renamed, or gains/loses
 * an operation:
 *
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node -r ./tests/phase3/hooks.cjs scripts/generate-integration-node-meta.cjs
 *
 * (The compile step must come first: the hook resolves `@/...` to the
 * compiled files under `tests/phase3/out/src/`.)
 *
 * The catalog test (`tests/phase3/cases/integrations-catalog.cjs`)
 * asserts the generated metadata matches the live registry exactly,
 * so drift fails loudly instead of shipping a stale palette.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

require('@/lib/integrations') // registers the whole catalog
const { listIntegrations } = require('@/lib/integrations/registry')

const HAND_WRITTEN = new Set(['gmail', 'googleSheets', 'googleDrive', 'slack'])

const entries = listIntegrations()
  .filter((adapter) => !HAND_WRITTEN.has(adapter.id))
  .sort((a, b) => a.id.localeCompare(b.id))
  .map((adapter) => ({
    id: adapter.id,
    displayName: adapter.displayName,
    category: adapter.category,
    credentialType: adapter.credentialType,
    operations: adapter.operations.map((op) => ({ name: op.displayName, value: op.name })),
  }))

function quote(value) {
  return JSON.stringify(value)
}

const lines = [
  '/**',
  ' * Integration node metadata for the client-bundled workflow builder (AF-021).',
  ' *',
  ' * GENERATED — DO NOT EDIT BY HAND. Re-run',
  ' * `scripts/generate-integration-node-meta.cjs` (see its header comment)',
  ' * after any adapter is added, removed, renamed, or gains/loses an',
  ' * operation. The catalog test asserts this file matches the live',
  ' * registry exactly.',
  ' *',
  ' * Client-safe: pure data, no imports. The node descriptions module',
  ' * reads this instead of the SDK barrel, so the server-only transport',
  ' * (`node:dns/promises` via `ssrf.ts`) never enters the client bundle.',
  ' */',
  '',
  'export type IntegrationNodeMetaOperation = {',
  '  /** Operation label shown in the palette. */',
  '  name: string',
  '  /** Operation id passed to the executor. */',
  '  value: string',
  '}',
  '',
  'export type IntegrationNodeMeta = {',
  '  id: string',
  '  displayName: string',
  '  category: string',
  '  credentialType: string',
  '  operations: IntegrationNodeMetaOperation[]',
  '}',
  '',
  `export const INTEGRATION_NODE_META: IntegrationNodeMeta[] = [`,
]
for (const entry of entries) {
  lines.push(
    `  { id: ${quote(entry.id)}, displayName: ${quote(entry.displayName)}, category: ${quote(entry.category)}, credentialType: ${quote(entry.credentialType)}, operations: [${entry.operations
      .map((op) => `{ name: ${quote(op.name)}, value: ${quote(op.value)} }`)
      .join(', ')}] },`,
  )
}
lines.push(']', '')

const outPath = path.resolve(__dirname, '..', 'src', 'lib', 'integrations', 'catalog-meta.ts')
fs.writeFileSync(outPath, `${lines.join('\n')}`)
console.log(`wrote ${outPath} (${entries.length} adapters)`)

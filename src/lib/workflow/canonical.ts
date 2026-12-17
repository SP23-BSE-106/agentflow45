/**
 * Canonical workflow schema v1 (AF-006).
 *
 * ONE contract for every workflow, however it was made: an AI-generated
 * workflow and a manually built one compile to exactly the same
 * `WorkflowDefinition` shape, and the executor routes on it. That is
 * what stops the product having two automation systems.
 *
 * - `version: 1` — the format version. A future v2 adds a migration
 *   here; nothing may silently read a v2 graph as v1.
 * - Node types are the registry names (plus the six legacy-only types
 *   below, which execute through the string dispatcher). Old spellings
 *   resolve through `resolveNodeType` (registry aliases: manual →
 *   manualTrigger, http → httpRequest).
 * - `migrateLegacyNode` is OPT-IN and off by default: it rewrites a
 *   legacy node to its registry equivalent (condition → if, api →
 *   httpRequest). It is NOT applied at run time, because a condition
 *   node rerouted to `if` would move a support graph from the string
 *   executor (which receives conversation history) to the item executor
 *   (which does not) — the migration is a builder "Upgrade" action for
 *   AF-008/AF-009, not a silent runtime rewrite. Runtime
 *   canonicalization applies only behaviour-identical aliases.
 * - `validateWorkflow` is the gate: cycles, unknown types, bad config,
 *   bad edge labels, unreachable nodes, triggers with incoming edges.
 * - `stableWorkflowHash` hashes the executable content only (nodes,
 *   edges, settings, pin data) — renaming a workflow or re-saving it
 *   does not change the hash.
 */

import { createHash } from 'node:crypto'
import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '@/lib/mongo/workflow'
import { getNodeType, resolveNodeAlias } from '@/lib/nodes/registry'
// Side effect: registers the 21 descriptions (17 core + 4
// integrations), so getNodeType below sees the full registry even
// when this module is the first nodes import in the process.
import '@/lib/nodes/index'
import { validateNodeConfig } from '@/lib/nodes/schemas'

export const CANONICAL_WORKFLOW_VERSION = 1 as const

export type WorkflowExecutionMode = 'sequential' | 'parallel'

export type WorkflowSettings = {
  timeoutMs: number
  maxRetries: number
  executionMode: WorkflowExecutionMode
}

export const DEFAULT_WORKFLOW_SETTINGS: WorkflowSettings = {
  timeoutMs: 60_000,
  maxRetries: 1,
  executionMode: 'sequential',
}

export type WorkflowDefinition = {
  id: string
  version: typeof CANONICAL_WORKFLOW_VERSION
  name: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  settings: WorkflowSettings
  /** Pinned output per node id (the item executor uses it instead of executing). */
  pinData?: Record<string, import('@/lib/nodes/items').WorkflowItem[]>
  /** Workflow-scoped variables, resolved into `$vars` and `{{ }}` templates. */
  variables?: Record<string, unknown>
  /** Agent id of the workflow to run when a node error is unhandled. */
  errorWorkflowId?: string
  createdAt: string
  updatedAt: string
}

/**
 * Legacy-only node types: valid canonical types with NO registry
 * description. They execute through the string dispatcher (the item
 * executor delegates them to `runWorkflowNode`), and the registry
 * deliberately does not describe them — registering `llm`/`rag` would
 * flip `runWorkflow` routing for every graph containing one and drop
 * conversation history for support chats. `llm` and `rag` are the two
 * kinds the palette offers as explicitly-marked classic steps.
 */
export const LEGACY_ONLY_TYPES: readonly string[] = [
  'trigger',
  'llm',
  'rag',
  'api',
  'condition',
  'output',
]

/**
 * Legacy → registry type migration map (OPT-IN, see module doc).
 * Canvas display spellings first (what old saves and the assistant
 * catalogue call them), then persisted spellings. Only entries whose
 * config translates exactly are listed: `condition` migrates only for
 * the structured {field, operator, value} form with field 'state'
 * (see migrateLegacyNode); anything else is refused per-node.
 */
export const LEGACY_NODE_ALIASES: Record<string, string> = {
  Input: 'trigger',
  'LLM Node': 'llm',
  'RAG Node': 'rag',
  'API Node': 'httpRequest',
  Condition: 'if',
  Output: 'output',
  condition: 'if',
  api: 'httpRequest',
}

/** Resolve a saved node name to its canonical registry name (aliases only — no type changes). */
export function resolveNodeType(type: string): string {
  return resolveNodeAlias(type)
}

/** True when the type is a registry type (after alias resolution). */
export function isRegistryNodeType(type: string): boolean {
  return getNodeType(resolveNodeType(type)) !== undefined
}

/** True when the type is one of the six legacy-only types. */
export function isLegacyOnlyType(type: string): boolean {
  return LEGACY_ONLY_TYPES.includes(resolveNodeType(type))
}

/** True when the type is a known canonical type (registry or legacy-only). */
export function isKnownNodeType(type: string): boolean {
  return isRegistryNodeType(type) || isLegacyOnlyType(type)
}

/**
 * True when the type has an executor on some run path, so a graph
 * containing it can actually run (R5(b), eval-fix Lane 4).
 *
 * - Legacy-only types run through the string dispatcher
 *   (`runWorkflowNode` in nodeRunner.ts).
 * - Registry types run natively in the item executor
 *   (`NEW_EXECUTORS` in itemExecutor.ts, plus the Tier-2 factory loop
 *   for integration adapters) — every registered description has an
 *   executor there, verified by reading both tables.
 *
 * Ghost types with no executor anywhere — `tool` / `memory` (removed
 * from the NodeType union, Lane E M19/D4a) and any unknown spelling —
 * return false. The builder's Run check refuses those up front with a
 * plain-words message naming the step, instead of letting the run fail
 * mid-way with "not supported". This is the same rule the item
 * executor's dispatch and the string dispatcher's default case enforce
 * at run time; it is stated here so the check and the engines cannot
 * drift apart.
 */
export function isExecutableNodeType(type: string): boolean {
  return isKnownNodeType(type)
}

/** True when the type starts a run (registry trigger group, or the legacy generic trigger). */
export function isEntryNodeType(type: string): boolean {
  const resolved = resolveNodeType(type)
  if (resolved === 'trigger') return true
  const desc = getNodeType(resolved)
  return desc !== undefined && desc.group.includes('trigger')
}

/**
 * The single routing rule (AF-005, M4): a graph runs on the item
 * executor when ANY node is a registry type — the item executor runs
 * those natively and delegates legacy nodes to the same single
 * dispatcher, while the string executor fails registry types honestly.
 * Legacy-only graphs stay on the string executor, which is the path
 * that receives conversation history.
 */
export function graphUsesItemExecutor(graph: Pick<WorkflowGraph, 'nodes'>): boolean {
  return (graph.nodes ?? []).some((node) => isRegistryNodeType(node.type))
}

export type LegacyMigration = {
  nodeId: string
  from: string
  to: string
  /** Human-readable note, e.g. what the config translation did. */
  note: string
}

/**
 * Migrate ONE legacy node to its registry equivalent. Returns the node
 * unchanged (with a refusal note) when the migration cannot be exact:
 * - `condition` migrates only for the structured {field, operator,
 *   value} form with field 'state' — the running text lives at
 *   $json.input on the item path, so field 'state' becomes 'input'.
 *   An expression-string condition ('state == "yes"') is refused: the
 *   `if` expression language rejects a bare `state`, and guessing a
 *   translation would change what the branch tests.
 * - `api` migrates verbatim: url/method/headers/body are the same keys
 *   `httpRequest` reads (method defaults to GET).
 * - Canvas spellings (Input, LLM Node, ...) map to their persisted
 *   types; those are identity migrations, noted, not rewritten twice.
 */
export function migrateLegacyNode(node: WorkflowNode): {
  node: WorkflowNode
  migration: LegacyMigration | null
  refused: string | null
} {
  const target = LEGACY_NODE_ALIASES[node.type]
  if (!target) return { node, migration: null, refused: null }
  if (target === node.type) return { node, migration: null, refused: null }

  // The canvas spellings ('Condition', 'API Node') are NOT members of
  // the persisted NodeType union, so compare through a string-typed
  // local — a direct `node.type === 'Condition'` is a TS2367 error
  // (no overlap) even though an untyped caller can pass that spelling.
  const rawType: string = node.type
  if (rawType === 'condition' || rawType === 'Condition') {
    const config = (node.config ?? {}) as Record<string, unknown>
    const structured =
      config.condition !== null &&
      typeof config.condition === 'object' &&
      !Array.isArray(config.condition)
        ? (config.condition as Record<string, unknown>)
        : config
    const field = typeof structured.field === 'string' ? structured.field : ''
    if (typeof config.expression === 'string' && config.expression.trim()) {
      return {
        node,
        migration: null,
        refused:
          `condition node "${node.name || node.id}" uses an expression string, which the if node cannot evaluate as written — kept as condition.`,
      }
    }
    if (field !== 'state') {
      return {
        node,
        migration: null,
        refused:
          `condition node "${node.name || node.id}" tests field "${field || '(none)'}" — only field "state" migrates exactly to if ($json.input) — kept as condition.`,
      }
    }
    const migratedConfig = { ...config, field: 'input' }
    delete (migratedConfig as Record<string, unknown>).condition
    return {
      node: { ...node, type: 'if' as WorkflowNode['type'], config: migratedConfig },
      migration: {
        nodeId: node.id,
        from: node.type,
        to: 'if',
        note: `condition {field: "state"} → if {field: "input"} (the running text lives at $json.input on the item path).`,
      },
      refused: null,
    }
  }

  if (rawType === 'api' || rawType === 'API Node') {
    const config = { method: 'GET', ...(node.config ?? {}) } as Record<string, unknown>
    return {
      node: { ...node, type: 'httpRequest' as WorkflowNode['type'], config },
      migration: {
        nodeId: node.id,
        from: node.type,
        to: 'httpRequest',
        note: 'api → httpRequest (url/method/headers/body carry over verbatim).',
      },
      refused: null,
    }
  }

  // Canvas spellings of types that persist unchanged (Input → trigger,
  // LLM Node → llm, RAG Node → rag, Output → output).
  return {
    node: { ...node, type: target as WorkflowNode['type'] },
    migration: { nodeId: node.id, from: node.type, to: target, note: `canvas spelling "${node.type}" → persisted "${target}".` },
    refused: null,
  }
}

export type CanonicalizeOptions = {
  /** Apply the opt-in legacy → registry type migration (default false). */
  migrateLegacyTypes?: boolean
  id?: string
  name?: string
}

/**
 * Compile any saved graph (legacy, registry, or mixed) into a v1
 * definition. Behaviour-identical aliases (manual → manualTrigger,
 * http → httpRequest) always apply; type-changing legacy migrations
 * apply only with `migrateLegacyTypes: true`. Refusals are reported,
 * never silently dropped: the node keeps its old type and the caller
 * sees why.
 */
export function canonicalizeWorkflow(
  graph: WorkflowGraph & { id?: string; name?: string },
  opts: CanonicalizeOptions = {},
): { definition: WorkflowDefinition; migrations: LegacyMigration[]; refusals: string[] } {
  const migrations: LegacyMigration[] = []
  const refusals: string[] = []
  const nodes = (graph.nodes ?? []).map((node) => {
    const resolved = { ...node, type: resolveNodeType(node.type) as WorkflowNode['type'] }
    if (!opts.migrateLegacyTypes) return resolved
    const { node: migrated, migration, refused } = migrateLegacyNode(resolved)
    if (migration) migrations.push(migration)
    if (refused) refusals.push(refused)
    return migrated
  })
  const now = new Date().toISOString()
  return {
    definition: {
      id: opts.id ?? graph.id ?? `wf_${Date.now()}`,
      version: CANONICAL_WORKFLOW_VERSION,
      name: opts.name ?? graph.name ?? 'Workflow',
      nodes,
      edges: graph.edges ?? [],
      settings: { ...DEFAULT_WORKFLOW_SETTINGS },
      ...(graph.pinData ? { pinData: graph.pinData } : {}),
      ...(graph.variables ? { variables: graph.variables } : {}),
      ...(graph.errorWorkflowId ? { errorWorkflowId: graph.errorWorkflowId } : {}),
      createdAt: now,
      updatedAt: now,
    },
    migrations,
    refusals,
  }
}

/** Edge labels the canonical form accepts. */
const BRANCH_LABELS = new Set(['true', 'false'])
const EDGE_LABEL_PATTERN = /^(main|error|default|output\d+)$/

function edgeLabelAllowed(
  sourceNode: WorkflowNode,
  label: string | undefined,
): string | null {
  if (label === undefined || label.trim() === '') return null
  const resolved = resolveNodeType(sourceNode.type)
  const trimmed = label.trim()
  if (resolved === 'if' || resolved === 'condition') {
    // The executor compares branch labels case-insensitively
    // (branching.ts), so validation must accept the same spellings.
    return BRANCH_LABELS.has(trimmed.toLowerCase())
      ? null
      : `edge label "${label}" from an if/condition node must be "true" or "false".`
  }
  if (resolved === 'switch') {
    // A switch rule may name its own output (config rules[].output);
    // the executor routes on that name, so it is a legal label here.
    const config = (sourceNode.config ?? {}) as Record<string, unknown>
    const named = new Set<string>()
    for (const key of ['rules', 'expressionRules']) {
      const rules = config[key]
      if (!Array.isArray(rules)) continue
      for (const rule of rules) {
        const output =
          rule && typeof rule === 'object'
            ? (rule as Record<string, unknown>).output
            : undefined
        if (typeof output === 'string' && output) named.add(output)
      }
    }
    return trimmed === 'default' ||
      trimmed === 'error' ||
      /^output\d+$/.test(trimmed) ||
      named.has(trimmed)
      ? null
      : `edge label "${label}" from a switch node must be "default", "outputN", or an output named by one of its rules.`
  }
  return EDGE_LABEL_PATTERN.test(trimmed.toLowerCase())
    ? null
    : `edge label "${label}" is not a known output (expected "main", "error", "default", or "outputN").`
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

/**
 * Stable SHA-256 hash of the executable content: node ids/types/
 * versions/configs, edges, settings, pin data, variables, error
 * workflow. Node/edge order does not matter; id, name and timestamps
 * do not matter (renaming or re-saving a workflow keeps its hash).
 */
export function stableWorkflowHash(definition: WorkflowDefinition): string {
  const content = {
    nodes: [...definition.nodes]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((n) => ({
        id: n.id,
        type: resolveNodeType(n.type),
        ...(typeof n.version === 'number' ? { version: n.version } : {}),
        config: n.config ?? {},
      })),
    edges: [...definition.edges]
      .sort((a, b) =>
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target) ||
        String(a.label ?? '').localeCompare(String(b.label ?? '')),
      )
      .map((e) => ({ source: e.source, target: e.target, ...(e.label ? { label: e.label } : {}) })),
    settings: definition.settings,
    ...(definition.pinData ? { pinData: definition.pinData } : {}),
    ...(definition.variables ? { variables: definition.variables } : {}),
    ...(definition.errorWorkflowId ? { errorWorkflowId: definition.errorWorkflowId } : {}),
  }
  return createHash('sha256').update(JSON.stringify(sortKeysDeep(content))).digest('hex')
}

export type WorkflowValidation = { ok: true; errors: [] } | { ok: false; errors: string[] }

/**
 * The v1 gate. Returns every problem found (not just the first), so a
 * builder can show them all at once. Structural checks first, then
 * per-node config (registry types via their derived Zod schemas),
 * then graph shape (cycles, reachability, trigger rules).
 */
export function validateWorkflow(definition: unknown): WorkflowValidation {
  const errors: string[] = []
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    return { ok: false, errors: ['Workflow must be an object.'] }
  }
  const def = definition as Partial<WorkflowDefinition>
  if (def.version !== CANONICAL_WORKFLOW_VERSION) {
    errors.push(
      `Workflow version must be ${CANONICAL_WORKFLOW_VERSION} (got ${String((def as { version?: unknown }).version ?? 'missing')}).`,
    )
  }
  if (typeof def.id !== 'string' || !def.id.trim()) errors.push('Workflow id must be a non-empty string.')
  if (typeof def.name !== 'string' || !def.name.trim()) errors.push('Workflow name must be a non-empty string.')
  if (!Array.isArray(def.nodes)) {
    errors.push('Workflow nodes must be an array.')
    return { ok: false, errors }
  }
  if (!Array.isArray(def.edges)) {
    errors.push('Workflow edges must be an array.')
    return { ok: false, errors }
  }

  const settings = def.settings
  if (!settings || typeof settings !== 'object') {
    errors.push('Workflow settings must be an object.')
  } else {
    if (!Number.isInteger(settings.timeoutMs) || settings.timeoutMs <= 0) {
      errors.push('settings.timeoutMs must be a positive integer (milliseconds).')
    }
    if (!Number.isInteger(settings.maxRetries) || settings.maxRetries < 0) {
      errors.push('settings.maxRetries must be an integer >= 0.')
    }
    if (settings.executionMode !== 'sequential' && settings.executionMode !== 'parallel') {
      errors.push('settings.executionMode must be "sequential" or "parallel".')
    }
  }

  const seenIds = new Set<string>()
  const byId = new Map<string, WorkflowNode>()
  for (const node of def.nodes as WorkflowNode[]) {
    if (!node || typeof node !== 'object') {
      errors.push('Every workflow node must be an object.')
      continue
    }
    if (typeof node.id !== 'string' || !node.id.trim()) {
      errors.push('Every workflow node needs a non-empty id.')
      continue
    }
    if (seenIds.has(node.id)) errors.push(`Duplicate node id "${node.id}".`)
    seenIds.add(node.id)
    byId.set(node.id, node)
    if (typeof node.name !== 'string' || !node.name.trim()) {
      errors.push(`Node "${node.id}" needs a non-empty name.`)
    }
    if (typeof node.type !== 'string' || !node.type.trim()) {
      errors.push(`Node "${node.id}" needs a node type.`)
      continue
    }
    const resolved = resolveNodeType(node.type)
    if (!isKnownNodeType(node.type)) {
      errors.push(
        `Node "${node.id}" has unknown type "${node.type}" — it is not a registry type, a legacy type, or a known alias.`,
      )
      continue
    }
    if (node.config !== undefined && (typeof node.config !== 'object' || node.config === null || Array.isArray(node.config))) {
      errors.push(`Node "${node.id}" (${resolved}): config must be an object.`)
      continue
    }
    if (isRegistryNodeType(node.type)) {
      const checked = validateNodeConfig(resolved, node.config ?? {})
      if (!checked.ok) errors.push(...checked.errors.map((e) => `Node "${node.id}": ${e}`))
    }
  }

  const seenEdgeIds = new Set<string>()
  const seenEdgeShapes = new Set<string>()
  const outgoing = new Map<string, string[]>()
  const incoming = new Map<string, number>()
  for (const edge of def.edges as WorkflowEdge[]) {
    if (!edge || typeof edge !== 'object') {
      errors.push('Every workflow edge must be an object.')
      continue
    }
    if (typeof edge.id === 'string' && edge.id) {
      if (seenEdgeIds.has(edge.id)) errors.push(`Duplicate edge id "${edge.id}".`)
      seenEdgeIds.add(edge.id)
    }
    if (typeof edge.source !== 'string' || !byId.has(edge.source)) {
      errors.push(`Edge "${String(edge.id ?? '')}" points at missing source node "${String(edge.source ?? '')}".`)
      continue
    }
    if (typeof edge.target !== 'string' || !byId.has(edge.target)) {
      errors.push(`Edge "${String(edge.id ?? '')}" points at missing target node "${String(edge.target ?? '')}".`)
      continue
    }
    const shapeKey = `${edge.source}\u0000${edge.target}\u0000${String(edge.label ?? '').trim().toLowerCase()}`
    if (seenEdgeShapes.has(shapeKey)) {
      errors.push(
        `Duplicate edge from "${edge.source}" to "${edge.target}"${edge.label ? ` labelled "${edge.label}"` : ''}.`,
      )
    }
    seenEdgeShapes.add(shapeKey)
    if (edge.source === edge.target) {
      errors.push(`Edge "${String(edge.id ?? '')}" connects node "${edge.source}" to itself.`)
      continue
    }
    const labelError = edgeLabelAllowed(byId.get(edge.source)!, edge.label)
    if (labelError) errors.push(`Edge "${String(edge.id ?? '')}": ${labelError}`)
    const list = outgoing.get(edge.source) ?? []
    list.push(edge.target)
    outgoing.set(edge.source, list)
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1)
  }

  // Cycle detection (iterative DFS, white/grey/black).
  const WHITE = 0
  const GREY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  const hasCycleFrom = (start: string): boolean => {
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }]
    color.set(start, GREY)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const targets = outgoing.get(top.id) ?? []
      if (top.next >= targets.length) {
        color.set(top.id, BLACK)
        stack.pop()
        continue
      }
      const target = targets[top.next]
      top.next += 1
      const targetColor = color.get(target) ?? WHITE
      if (targetColor === GREY) return true
      if (targetColor === WHITE) {
        color.set(target, GREY)
        stack.push({ id: target, next: 0 })
      }
    }
    return false
  }
  for (const node of def.nodes as WorkflowNode[]) {
    if ((color.get(node.id) ?? WHITE) === WHITE && hasCycleFrom(node.id)) {
      errors.push(`Workflow has a cycle reachable from node "${node.id}" — workflows must be acyclic.`)
      break
    }
  }

  // Entry + reachability: entries are trigger nodes or parentless nodes
  // (the executors seed both). Every other node must be reachable.
  const entries = (def.nodes as WorkflowNode[]).filter(
    (n) => isEntryNodeType(n.type) || (incoming.get(n.id) ?? 0) === 0,
  )
  if (entries.length === 0 && def.nodes.length > 0) {
    errors.push('Workflow has no entry point — add a trigger (or a node with no incoming connections).')
  }
  const reachable = new Set<string>()
  const queue = entries.map((n) => n.id)
  while (queue.length > 0) {
    const id = queue.shift()!
    if (reachable.has(id)) continue
    reachable.add(id)
    queue.push(...(outgoing.get(id) ?? []))
  }
  for (const node of def.nodes as WorkflowNode[]) {
    if (!reachable.has(node.id)) {
      errors.push(`Node "${node.id}" (${node.name || node.type}) cannot be reached from any entry point.`)
    }
  }

  // Triggers take no incoming connections — an edge into one would feed
  // a second start into the run.
  for (const node of def.nodes as WorkflowNode[]) {
    if (isEntryNodeType(node.type) && (incoming.get(node.id) ?? 0) > 0) {
      errors.push(`Trigger node "${node.id}" (${node.name || node.type}) has incoming connections — a trigger starts a run, it cannot also receive one.`)
    }
  }

  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors }
}

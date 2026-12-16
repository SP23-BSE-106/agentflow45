/**
 * Builder Run-check helpers (Lane D, agent-identity job).
 *
 * The workflow-builder Run check refuses to run when a node has no edge
 * (`'X' is not connected to anything`). That is correct for runnable nodes
 * — an unlinked LLM / RAG / API step can never receive items — but it is a
 * false positive for a node that only *defines* something and is
 * intentionally unconnected by design. This module is the single place
 * that knows which node types those are, so the Run check
 * (`src/app/workflow-builder/page.tsx`, handleRun) and the node badge
 * (CustomNodeComponent) agree instead of each hard-coding the rule.
 *
 * Definition-only by design — exactly one type:
 *
 * - `formTrigger` (canvas display name "Form Trigger"): the node only
 *   defines the hosted form at `/form/[workflowId]` — its fields live in
 *   its config and `getFormDefinition` (`src/lib/triggers/forms.ts`)
 *   reads them from the graph regardless of edges. The flow a form
 *   submission actually runs must use the legacy trigger node as its
 *   entry, with the formTrigger node sitting alongside it, unconnected
 *   (`src/lib/triggers/forms.ts` header; `src/lib/workflow/itemExecutor.ts`
 *   H2 comment — an unconnected trigger is itself terminal and trigger
 *   nodes never contribute terminal output). So an unconnected
 *   formTrigger is the designed shape, not a broken graph.
 *
 * Everything else is NOT exempt, including the other triggers, because
 * each of them is an entry or exit point that only does anything when
 * wired into the flow:
 *
 * - `schedule` / `webhook` / `manual` / `manualTrigger` /
 *   `executeWorkflowTrigger` / `errorTrigger`: entry triggers. They start
 *   a run and pass the seed items downstream — with no outgoing edge the
 *   run starts and goes nowhere, so an unlinked one is genuinely broken.
 *   (Their executors are pass-throughs just like formTrigger's, so the
 *   executor shape alone cannot tell them apart; the difference is the
 *   design intent documented in forms.ts, which applies to formTrigger
 *   only.)
 * - `respondToWebhook`: a terminal response node — it shapes the HTTP
 *   response from the items it receives, so with no incoming edge it
 *   never runs and no response is ever produced.
 * - Every processing node (`llm`, `rag`, `api`, `condition`, `output`,
 *   `set`, `code`, `if`, `switch`, `merge`, `wait`, `http`,
 *   `executeWorkflow`, `splitInBatches`, …): items only reach them
 *   through edges, so an unlinked one is dead by construction.
 *
 * Pure functions only — no React, no store, no I/O — so the phase-3
 * cases can test them directly.
 */

export type BuilderCheckNode = {
  id: string
  /** Persisted/internal type spelling, e.g. 'formTrigger'. */
  type?: string
  /** React Flow node data; the builder stores the canvas type here. */
  data?: { type?: string; label?: string }
  label?: string
  name?: string
}

export type BuilderCheckEdge = {
  source: string
  target: string
}

/**
 * Normalised key for a node type: lower-cased with separators stripped,
 * so the persisted spelling ('formTrigger') and the canvas display name
 * ('Form Trigger') collapse to the same key.
 */
function typeKey(type: unknown): string {
  if (typeof type !== 'string') return ''
  return type.trim().toLowerCase().replace(/[\s_-]+/g, '')
}

/** Normalised keys of the definition-only node types. Exactly one. */
const DEFINITION_ONLY_KEYS = new Set(['formtrigger'])

/**
 * True when the node type is definition-only by design and therefore
 * needs no edge. Accepts either spelling ('formTrigger' or
 * 'Form Trigger'); anything else — including the other trigger types —
 * is false.
 */
export function isDefinitionOnlyNode(type: unknown): boolean {
  return DEFINITION_ONLY_KEYS.has(typeKey(type))
}

/** The type spelling a node carries, canvas first, persisted as fallback. */
export function builderNodeType(node: BuilderCheckNode): string {
  return String(node?.data?.type ?? node?.type ?? '').trim()
}

/**
 * Exactly the Run check's unlinked-node rule, minus definition-only
 * nodes: when the graph has more than one node, every node that appears
 * in no edge (as source or target) is returned, except definition-only
 * nodes. A one-node graph never flags anything — the same as the check.
 * Returns the node objects, in canvas order.
 */
export function findUnlinkedNodes<T extends BuilderCheckNode>(
  nodes: T[],
  edges: BuilderCheckEdge[],
): T[] {
  if (!Array.isArray(nodes) || nodes.length <= 1) return []
  const linked = new Set<string>()
  for (const edge of edges ?? []) {
    if (typeof edge?.source === 'string') linked.add(edge.source)
    if (typeof edge?.target === 'string') linked.add(edge.target)
  }
  return nodes.filter(
    (node) => !linked.has(node.id) && !isDefinitionOnlyNode(builderNodeType(node)),
  )
}

/** Plain-words badge label for the node card. */
export const DEFINITION_ONLY_NODE_LABEL = 'Form definition'

/**
 * The status word the node badge shows. A definition-only node never
 * reads "Unlinked" — it defines a form whether or not it is wired in —
 * so it reads "Form definition". Runnable nodes keep
 * "Connected" / "Unlinked".
 */
export function nodeConnectionLabel(type: unknown, connected: boolean): string {
  if (isDefinitionOnlyNode(type)) return DEFINITION_ONLY_NODE_LABEL
  return connected ? 'Connected' : 'Unlinked'
}

/**
 * Save-time fidelity comparison (FP1 / R5.2).
 *
 * Generate-time fidelity is enforced when the Helper builds a workflow,
 * but a builder save could still introduce unrequested steps afterwards.
 * This is the second comparison, at save time — pure, no I/O, no LLM.
 *
 * The distinction between a Helper save (fidelity applies) and a deliberate
 * manual edit (fidelity must NOT apply) is an explicit per-save
 * `fidelityContext` carried in the PATCH body, present ONLY on saves that
 * follow a Helper generate/merge. A save with no context is a manual edit:
 * it saves silently, no check, no warning. The context is NEVER persisted
 * on the agent doc — a stored context would go stale and warn every later
 * manual edit against an old request. The agent's stored `prompt` field
 * remains the durable record of what was asked.
 *
 * Warn, don't block (FP1.4): on mismatch the save still succeeds and the
 * response carries the warning. Blocking needs proof + coordinator
 * re-approval and is NOT implemented here.
 */

import type { WorkflowGraph } from '@/lib/mongo/workflow'
import { fidelityCheck, fidelityGapText } from './generate'
import { hashValue } from './graphHash'
import { isRecord } from '@/lib/guards'

/**
 * Frozen fidelityContext fields (FP1.3, D3). Minimum frozen set:
 * - `prompt`: the change-request prompt that produced the merged graph.
 * - `preMergeNodes`: the pre-merge node identity set — id + type + name of
 *   every step that was on the canvas before the merge. The server checks
 *   each one is still present and unchanged in the incoming graph.
 * - `configHash` (O3, Lane G, optional per node): the canonical hash of
 *   the node's config at capture time. When present, the server also
 *   warns when a kept node's settings were rewritten by the merge — the
 *   merge is supposed to keep existing steps untouched, so a changed
 *   config on a kept step is a fidelity failure of the same kind as a
 *   rename. Nodes captured without a hash (older clients) skip only
 *   this third check; the identity checks still apply.
 */
export interface FidelityContextNode {
  id: string
  type: string
  name: string
  configHash?: string
}

export interface FidelityContext {
  prompt: string
  preMergeNodes: FidelityContextNode[]
}

/**
 * Shape guard for a `fidelityContext` value from a PATCH body. A present
 * but malformed context is a bad caller (400 at the handler), never a
 * silent skip — otherwise a typo'd field would silently disable the check.
 */
export function isFidelityContext(value: unknown): value is FidelityContext {
  if (!isRecord(value)) return false
  if (typeof value.prompt !== 'string' || !value.prompt.trim()) return false
  if (!Array.isArray(value.preMergeNodes)) return false
  return value.preMergeNodes.every(
    (node) =>
      isRecord(node) &&
      typeof node.id === 'string' &&
      node.id.trim() !== '' &&
      typeof node.type === 'string' &&
      typeof node.name === 'string' &&
      (node.configHash === undefined || typeof node.configHash === 'string'),
  )
}

/**
 * Compare the incoming workflow graph against a fidelity context and
 * return the warning text, or null when there is nothing to warn about.
 *
 * Two checks, both derived from the existing generate-time machinery —
 * nothing is re-implemented here:
 * 1. Request fidelity: `fidelityCheck`/`fidelityGapText` on the context
 *    prompt vs the incoming graph — every step the change request names
 *    must be present, no unrequested step may appear.
 * 2. Pre-merge preservation: every pre-merge node (id+type+name) must
 *    still be present and unchanged. A missing node is named; a node
 *    present under the same id but with a different type or name is named
 *    as changed (a rename/retype is still a change to a step the user
 *    did not ask the Helper to touch).
 * 3. (O3) Kept-node config fidelity: when a pre-merge node carries a
 *    `configHash`, the incoming node under the same id must hash the
 *    same — a merge that rewrites a kept step's settings is named. The
 *    check is hash-only (no config is echoed into the warning), and a
 *    node captured without a hash skips this check.
 */
export function checkSaveFidelity(
  workflow: WorkflowGraph,
  context: FidelityContext,
): string | null {
  const parts: string[] = []

  const gap = fidelityGapText(fidelityCheck(context.prompt, workflow))
  if (gap) parts.push(gap)

  const incoming = new Map<string, { type: string; name: string; configHash: string }>()
  for (const node of workflow.nodes ?? []) {
    if (typeof node.id === 'string') {
      incoming.set(node.id, {
        type: typeof node.type === 'string' ? node.type : '',
        name: typeof node.name === 'string' ? node.name : '',
        configHash: hashValue((node.config ?? {}) as Record<string, unknown>),
      })
    }
  }
  const removed: string[] = []
  const changed: string[] = []
  const configChanged: string[] = []
  for (const before of context.preMergeNodes) {
    const after = incoming.get(before.id)
    if (!after) {
      removed.push(`"${before.name}" (${before.type})`)
    } else if (after.type !== before.type || after.name !== before.name) {
      changed.push(`"${before.name}" (${before.type})`)
    } else if (
      typeof before.configHash === 'string' &&
      before.configHash !== '' &&
      before.configHash !== after.configHash
    ) {
      configChanged.push(`"${before.name}" (${before.type})`)
    }
  }
  if (removed.length > 0) {
    parts.push(`Removed pre-existing steps: ${removed.join(', ')}.`)
  }
  if (changed.length > 0) {
    parts.push(`Changed pre-existing steps: ${changed.join(', ')}.`)
  }
  if (configChanged.length > 0) {
    parts.push(`Changed settings on pre-existing steps: ${configChanged.join(', ')}.`)
  }

  const warning = parts.join(' ')
  return warning ? warning : null
}

/**
 * Ask-a-teammate executor (AF-005, M4 / 005-i).
 *
 * The 'ask' node is the only registry node that used to execute outside
 * `src/lib/nodes/executors/` — the item executor delegated it to the
 * string dispatcher (`runWorkflowNode`) via LEGACY_TYPES. This module is
 * its native executor: it calls the same `runWorkflowNode` with exactly
 * the same arguments the delegation passed (node, run key chain, run
 * id), so the behaviour is identical — the teammate, the recorded
 * question + reply, the key failover — but the dispatch table now
 * resolves 'ask' to a real executor in this directory like every other
 * registry node, and the delegation seam is gone.
 *
 * The ask behaviour itself (teammate resolution, conversation
 * recording, reply handling) stays in `runAskNode`
 * (`src/lib/workflow/nodeRunner.ts`); this executor only adapts its
 * string-state result to items, the same conversion the legacy
 * delegation performed (a JSON-object state becomes one JSON item,
 * anything else becomes one text item).
 */

import { runWorkflowNode } from '@/lib/workflow/nodeRunner'
import { itemFromJson, itemFromText, itemsToText } from '@/lib/nodes/items'
import type { NodeExecutor } from './context'

export const executeAskNode: NodeExecutor = async ({ node, items, ctx }) => {
  const state = itemsToText(items)
  const result = await runWorkflowNode({
    node,
    userId: ctx.userId,
    input: state,
    originalInput: state,
    agent: ctx.agent ?? null,
    agentKey: ctx.agentKey,
    agentKeys: ctx.agentKeys,
    deadKeys: ctx.deadKeys,
    workflowId: ctx.workflowId,
    // An ask node records its question + reply under the run id; without
    // it runAskNode fails honestly, so the id rides in from the item
    // executor's run context (it is the same executionId the legacy
    // delegation passed as workflowRunId).
    workflowRunId: ctx.executionId,
  })
  if (!result.ok) {
    throw new Error(result.error ?? result.summary ?? 'Ask node failed.')
  }
  const trimmed = result.state.trim()
  let outItems
  if (trimmed.startsWith('{')) {
    try {
      outItems = [itemFromJson(JSON.parse(trimmed) as Record<string, unknown>, 0)]
    } catch {
      outItems = [itemFromText(result.state)]
    }
  } else {
    outItems = [itemFromText(result.state)]
  }
  return {
    items: outItems,
    ...(result.summary ? { summary: result.summary } : {}),
  }
}

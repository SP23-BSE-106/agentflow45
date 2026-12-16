/**
 * Autopilot workflow generator (AF-008).
 *
 * Turns a `WorkflowPlan` (planner.ts) into a canonical v1
 * `WorkflowDefinition` — the same contract a manually built workflow
 * compiles to. Every generated graph passes through the v1 gate
 * (`validateWorkflow`) before it is returned; a graph that fails the
 * gate is rejected with a plain-words explanation and never returned
 * as a definition. Nothing here calls a model and nothing is saved —
 * the caller decides what to do with the definition.
 */

import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '@/lib/mongo/workflow'
import {
  canonicalizeWorkflow,
  stableWorkflowHash,
  validateWorkflow,
  type WorkflowDefinition,
} from '@/lib/workflow/canonical'
import { planWorkflow, type WorkflowPlan } from './planner'

export type GeneratedWorkflow =
  | { ok: true; definition: WorkflowDefinition; hash: string; plan: WorkflowPlan }
  | { ok: false; error: string; plan: WorkflowPlan }

/**
 * Build the node/edge graph for a plan. Parallel steps (the plan
 * marks them with `parallel: true` in future; today the planner
 * emits them as a consecutive pair the editor parallelises) are
 * laid out as a chain — the generator never invents branch wiring
 * the plan did not ask for.
 *
 * Node ids are short and stable (`t`, `n1`, `n2`, …, `o`); the
 * trigger is the plan's trigger type, the finisher is always an
 * `output` node so the graph has a real end.
 */
export function buildGraphFromPlan(plan: WorkflowPlan): WorkflowGraph {
  const nodes: WorkflowNode[] = []
  const edges: WorkflowEdge[] = []

  const triggerId = 't'
  nodes.push({
    id: triggerId,
    name: 'Start',
    type: plan.trigger as WorkflowNode['type'],
    description: plan.triggerReason,
    config: {},
  })

  let previousId = triggerId
  plan.steps.forEach((step, index) => {
    const id = `n${index + 1}`
    nodes.push({
      id,
      name: step.name,
      type: step.type as WorkflowNode['type'],
      description: step.why,
      config: { ...step.config },
    })
    edges.push({ id: `e${index + 1}`, source: previousId, target: id })
    previousId = id
  })

  nodes.push({
    id: 'o',
    name: 'Return Answer',
    type: 'output',
    description: 'Returns the final answer.',
    config: {},
  })
  edges.push({ id: `e${plan.steps.length + 1}`, source: previousId, target: 'o' })

  return { nodes, edges } as WorkflowGraph
}

/**
 * Plan → canonical definition, gated. On success the definition is
 * valid v1 and its stable hash is returned alongside it; on failure
 * the error names the first validation problems in plain words.
 */
export function generateWorkflowFromPlan(
  plan: WorkflowPlan,
  opts: { id?: string; name?: string } = {},
): GeneratedWorkflow {
  const graph = buildGraphFromPlan(plan)
  const { definition, refusals } = canonicalizeWorkflow(graph, {
    id: opts.id,
    name: opts.name ?? (plan.prompt.slice(0, 60).trim() || 'Generated Workflow'),
  })
  const checked = validateWorkflow(definition)
  if (!checked.ok) {
    return {
      ok: false,
      error:
        `The planned workflow is not valid, so it was not built: ${checked.errors.join(' ')}` +
        (refusals.length > 0 ? ` (Also skipped: ${refusals.join(' ')})` : ''),
      plan,
    }
  }
  return { ok: true, definition, hash: stableWorkflowHash(definition), plan }
}

/** Prompt → plan → gated canonical definition, in one call. */
export function generateWorkflowFromPrompt(
  prompt: string,
  opts: { id?: string; name?: string } = {},
): GeneratedWorkflow {
  return generateWorkflowFromPlan(planWorkflow(prompt), opts)
}

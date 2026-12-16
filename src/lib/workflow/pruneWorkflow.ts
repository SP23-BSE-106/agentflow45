/**
 * Sensible-workflow pruning (agent-identity A7).
 *
 * Pure and deterministic: no LLM call, no I/O. `pruneWorkflow` takes the
 * final generated workflow (after the fidelity retry, after
 * `scopeRagToDocument` / `ensureRagDefaults` / `stripPlaceholderApiUrls`)
 * and drops the steps that do not fit the agent, re-wiring the edges so
 * every remaining node is connected and trigger → … → output reads end
 * to end. The input graph is never mutated — the result is a deep copy.
 *
 * Drop rules (each is a judgement about the step, not a validation
 * failure — a dropped step is deliberate, and the caller names it in
 * the response warning via `pruneWarningText`):
 *
 * - `rag` with no documents: dropped unless the agent has documents
 *   (`documentIds` non-empty, or a rag node already scoped to a
 *   `documentId`), the agent's role is a knowledge role
 *   (KNOWLEDGE_ROLES below), or the prompt is a document question
 *   (`isDocumentQuestion`). A brand-new greeter or shop helper has no
 *   documents and no knowledge role, so its RAG step is spare parts —
 *   and at runtime that step is the one that failed the whole run
 *   (R4). A knowledge agent keeps its rag step even before documents
 *   arrive: documents can be added later and the step then works.
 *   D6: a support prompt (`isSupportPrompt`) or a graph carrying
 *   support role markers keeps rag too — the support role answers
 *   from the knowledge base by definition.
 * - `api` / `httpRequest` with no usable URL: dropped when the URL is
 *   missing, empty, or a placeholder (`isPlaceholderApiUrl`). The old
 *   F1 shape left such a node in place with `url: ''`, which fails at
 *   runtime ("No API URL configured"); A7 drops the step instead and
 *   re-wires around it. A node `stripPlaceholderApiUrls` already
 *   emptied is caught by the same empty-URL rule.
 * - `api` / `httpRequest` with an invented URL (N4): a URL the user
 *   never supplied — not in the prompt (`extractUrlsFromText`) and
 *   not in `userSuppliedUrls` — is dropped even when it looks real
 *   (`https://api.agentflow.com/v1/support` passed the placeholder
 *   filter in R6 because the host is plausible; the host does not
 *   exist). A realistic-looking invented URL is the dangerous one:
 *   the step would call a dead endpoint at runtime. The placeholder
 *   strip stays as the second line of defence — a placeholder URL
 *   named in the prompt is still dropped as a placeholder, never
 *   kept as "supplied".
 * - `code` with no code: dropped when `config.code` is missing or
 *   blank — a code step with nothing to run is a stub the model
 *   emitted, not a step the user asked for.
 * - `executeWorkflow` with no resolvable agent (Job 3 / A7, I6):
 *   dropped when `config.workflowId` is empty — the name could not be
 *   resolved to one of the caller's own agents at generate time
 *   (`resolveAskAgentSteps` leaves it empty), or, when
 *   `knownAgentIds` is supplied, when the id is not one of the
 *   caller's agents. A resolved executeWorkflow step is NEVER dropped
 *   by type, for any role (support and researcher included): a step
 *   the user asked for stays. When `knownAgentIds` is not supplied, a
 *   non-empty workflowId is kept unverified — the run path owns that
 *   check and fails honestly there. The drop reason names the agent
 *   that could not be found (from `config.workflowName`), never
 *   silently.
 * - Unreachable nodes: any node no trigger can reach is dropped — it
 *   can never run. (The reverse is NOT pruned: a branch that ends
 *   without reaching the output, e.g. a condition's send-branch, is a
 *   legitimate shape and is kept.)
 *
 * Never dropped: `trigger` and `output` nodes, and the last `llm`
 * node — a conversational agent always keeps a reply step. If pruning
 * (or the input graph) leaves no `llm` node at all, a minimal one is
 * inserted between the first trigger and the first output
 * (`addedLlm: true`); a trigger → output-only graph is never shipped
 * for a conversational agent. An `executeWorkflow` node counts as a
 * reply step for this rule — its result IS another agent's answer, so
 * a pure ask-agent graph (trigger → executeWorkflow → output) gets no
 * llm inserted and no fork: inserting one would leave two paths to
 * the output (the llm and the ask step) racing for the final state.
 *
 * Re-wiring: each dropped node is bypassed — every predecessor is
 * connected to every successor, in original edge order, with duplicate
 * pairs and self-loops suppressed. Edges touching dropped nodes are
 * removed. Afterwards the first trigger is given an outgoing edge and
 * the first output an incoming edge when either is missing, so the
 * anchors are connected too.
 */

import { configString } from '@/lib/nodes/executors/context'
import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '@/lib/mongo/workflow'
import { extractUrlsFromText, isDocumentQuestion, isPlaceholderApiUrl, isSupportPrompt, normalizeApiUrl, SUPPORT_ROLES } from './generate'
import { isRecord } from '@/lib/guards'

/**
 * Roles whose job is to answer from, check against, or analyse source
 * material — the only roles that justify a `rag` step before any
 * document exists:
 *
 * - `researcher`: searches / finds answers in documents and knowledge.
 * - `fact_checker`: verifies claims against sources.
 * - `analyst`: analyses and compares source material.
 *
 * Deliberately NOT in the set: `reviewer` / `critic` (they judge
 * material handed to them in the conversation, they do not retrieve
 * from a knowledge base — and a prompt like "review the policy
 * document" is already a document question, which keeps RAG on its
 * own), `writer` / `planner` / `supervisor` / `custom` (conversational
 * or task roles; their documents, if any, arrive as a document
 * question or as attached `documentIds`).
 */
export const KNOWLEDGE_ROLES: ReadonlySet<string> = new Set([
  'researcher',
  'fact_checker',
  'analyst',
])

export interface PrunedStep {
  id: string
  name: string
  type: string
  /** Plain-words reason, reused verbatim in the response warning. */
  reason: string
}

export interface PruneOptions {
  /** The user's generate prompt — decides the document-question rule. */
  prompt: string
  /** The agent's derived role (Lane B persona); unknown roles keep nothing. */
  role?: string
  /** Verified document ids for this agent (docScope.scoped). */
  documentIds?: Iterable<string>
  /**
   * URLs the user supplied outside the prompt — e.g. from a
   * credential, or a node-config URL the user typed on the canvas.
   * The generate path MUST NOT pass model-produced node-config URLs
   * here: in generate the node config comes from the model, so any
   * URL not in the prompt is invented (N4) and its node is dropped.
   */
  userSuppliedUrls?: Iterable<string>
  /**
   * Agent ids the caller owns (Job 3 / A7). When supplied, an
   * executeWorkflow node whose `config.workflowId` is not in this set
   * is dropped — the step points at an agent that does not exist for
   * this user. When omitted, a non-empty workflowId is kept
   * unverified (the run path checks it and fails honestly there).
   */
  knownAgentIds?: Iterable<string>
}

export interface PruneResult {
  workflow: WorkflowGraph
  pruned: PrunedStep[]
  /** True when a minimal llm node was inserted (no llm survived). */
  addedLlm: boolean
}

function nodeConfig(node: WorkflowNode): Record<string, unknown> {
  return isRecord(node.config) ? node.config : {}
}

/**
 * Plain-words warning sentence naming what was deliberately removed
 * (and whether a reply step was added), following the same pattern as
 * the stripped-URL warning: the dropped steps are named, never hidden.
 * Empty string when nothing was pruned and no llm was added.
 */
export function pruneWarningText(pruned: PrunedStep[], addedLlm: boolean): string {
  const parts: string[] = []
  if (pruned.length > 0) {
    const named = pruned.map((step) => `"${step.name}" (${step.type}) — ${step.reason}`).join('; ')
    parts.push(
      `Removed ${pruned.length === 1 ? 'a step that did not fit this agent' : 'steps that did not fit this agent'}: ${named}.`,
    )
  }
  if (addedLlm) {
    parts.push('Added a reply step so the agent can answer.')
  }
  return parts.join(' ')
}

export function pruneWorkflow(workflow: WorkflowGraph, options: PruneOptions): PruneResult {
  const graph: WorkflowGraph = JSON.parse(JSON.stringify(workflow)) as WorkflowGraph
  const pruned: PrunedStep[] = []
  const drop = new Map<string, PrunedStep>()

  const scopedIds = new Set(options.documentIds ?? [])
  const ragHasDocumentId = graph.nodes.some(
    (node) => node.type === 'rag' && configString(node.config ?? {}, 'documentId') !== undefined,
  )
  const hasDocuments = scopedIds.size > 0 || ragHasDocumentId
  // D6 (support shape): a support workflow keeps its rag step — the
  // prompt asks for RAG-first answers, and the support role is a
  // knowledge role. Two independent signals: the prompt itself is a
  // support prompt, or the graph already carries support role markers
  // (a model-emitted shape keeps its rag even when the derived role
  // is 'custom', e.g. "Build a customer support agent" with no
  // document words). Greet/suggest/classify/condition/clarify nodes
  // are never dropped by type at all — only rag/api/httpRequest/code
  // and unreachable nodes are — so the shape survives prune whole.
  const hasSupportMarkers = graph.nodes.some(
    (node) =>
      node.type === 'llm' &&
      typeof nodeConfig(node).role === 'string' &&
      SUPPORT_ROLES.has(nodeConfig(node).role as string),
  )
  const keepRag =
    hasDocuments ||
    (options.role !== undefined && KNOWLEDGE_ROLES.has(options.role)) ||
    isDocumentQuestion(options.prompt) ||
    isSupportPrompt(options.prompt) ||
    hasSupportMarkers

  // N4 — URLs the user supplied: the ones named in the prompt, plus
  // any passed in explicitly (credential / user-typed canvas config).
  // A node URL matching neither set is model-invented and its node is
  // dropped below, however real the host looks.
  const suppliedUrls = new Set<string>(extractUrlsFromText(options.prompt))
  for (const supplied of options.userSuppliedUrls ?? []) {
    const normalized = normalizeApiUrl(supplied)
    if (normalized) suppliedUrls.add(normalized)
  }

  // ── 1. Type-based drops ──────────────────────────────────────────
  for (const node of graph.nodes) {
    if (node.type === 'rag' && !keepRag) {
      drop.set(node.id, {
        id: node.id,
        name: node.name || node.id,
        type: node.type,
        reason: 'no documents attached and this agent does not answer from documents',
      })
    } else if (node.type === 'api' || node.type === 'httpRequest') {
      const url = nodeConfig(node).url
      if (typeof url !== 'string' || url.trim() === '') {
        drop.set(node.id, {
          id: node.id,
          name: node.name || node.id,
          type: node.type,
          reason: 'no URL configured',
        })
      } else if (isPlaceholderApiUrl(url)) {
        drop.set(node.id, {
          id: node.id,
          name: node.name || node.id,
          type: node.type,
          reason: `placeholder URL "${url}"`,
        })
      } else if (!suppliedUrls.has(normalizeApiUrl(url) ?? '')) {
        // N4: a plausible-looking URL the user never supplied is
        // invented — the model made it up, and the step would call a
        // dead endpoint. Drop the step (re-wired below) and name it
        // in the warning via the prune reason, never silently.
        drop.set(node.id, {
          id: node.id,
          name: node.name || node.id,
          type: node.type,
          reason: `no web address was supplied for it — the URL "${url}" was not in your instructions`,
        })
      }
    } else if (node.type === 'code' && configString(node.config ?? {}, 'code') === undefined) {
      drop.set(node.id, {
        id: node.id,
        name: node.name || node.id,
        type: node.type,
        reason: 'no code configured',
      })
    } else if (node.type === 'executeWorkflow') {
      // A7 / I6: a resolved ask step is never dropped by type — for any
      // role. Only an unresolvable one goes: empty workflowId (the name
      // matched no agent of the caller's at generate time), or — when
      // the caller passed its agent ids — an id outside that set.
      const workflowId = configString(node.config ?? {}, 'workflowId')
      const workflowName = configString(node.config ?? {}, 'workflowName')
      const knownIds =
        options.knownAgentIds === undefined ? undefined : new Set(options.knownAgentIds)
      if (workflowId === undefined) {
        drop.set(node.id, {
          id: node.id,
          name: node.name || node.id,
          type: node.type,
          reason:
            workflowName !== undefined
              ? `could not find an agent named "${workflowName}"`
              : 'no agent chosen for the ask step',
        })
      } else if (knownIds !== undefined && !knownIds.has(workflowId)) {
        drop.set(node.id, {
          id: node.id,
          name: node.name || node.id,
          type: node.type,
          reason: `the agent it points to ("${workflowId}") is not one of your agents`,
        })
      }
    }
  }

  // Bypass each dropped node: predecessors → successors, in original
  // edge order, duplicates and self-loops suppressed. Chains of
  // consecutive dropped nodes are collapsed transitively (a kept
  // predecessor connects to the first kept successor past the whole
  // dropped run). Edges touching a dropped node are removed; all other
  // edges are kept verbatim.
  const keptEdges: WorkflowEdge[] = []
  const bypassEdges: WorkflowEdge[] = []
  let bypassCount = 0
  const pairSeen = new Set<string>()
  for (const edge of graph.edges) {
    if (!drop.has(edge.source) && !drop.has(edge.target)) {
      pairSeen.add(`${edge.source}→${edge.target}`)
      keptEdges.push(edge)
    }
  }
  const outgoing = new Map<string, string[]>()
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.source) ?? []
    list.push(edge.target)
    outgoing.set(edge.source, list)
  }
  // First kept successors past `start` (which is itself dropped),
  // following edges through any further dropped nodes, in edge order.
  const successorsThroughDrop = (start: string): string[] => {
    const found: string[] = []
    const queue = [...(outgoing.get(start) ?? [])]
    const visited = new Set<string>([start])
    while (queue.length > 0) {
      const id = queue.shift()!
      if (visited.has(id)) continue
      visited.add(id)
      if (drop.has(id)) {
        queue.push(...(outgoing.get(id) ?? []))
      } else if (!found.includes(id)) {
        found.push(id)
      }
    }
    return found
  }
  for (const edge of graph.edges) {
    if (drop.has(edge.source) || !drop.has(edge.target)) continue
    for (const target of successorsThroughDrop(edge.target)) {
      if (edge.source === target) continue
      if (pairSeen.has(`${edge.source}→${target}`)) continue
      pairSeen.add(`${edge.source}→${target}`)
      bypassCount += 1
      bypassEdges.push({ id: `e-pruned-${bypassCount}`, source: edge.source, target })
    }
  }

  graph.nodes = graph.nodes.filter((node) => !drop.has(node.id))
  graph.edges = [...keptEdges, ...bypassEdges]
  pruned.push(...drop.values())

  // ── 2. Unreachable nodes ─────────────────────────────────────────
  // A node no trigger can reach can never run. Dropped without
  // re-wiring (there is nothing to bypass to — its predecessors are
  // unreachable too, or it has none). Trigger and output nodes are
  // never dropped here either.
  const triggers = graph.nodes.filter((node) => node.type === 'trigger')
  if (triggers.length > 0) {
    const outgoing = new Map<string, string[]>()
    for (const edge of graph.edges) {
      const list = outgoing.get(edge.source) ?? []
      list.push(edge.target)
      outgoing.set(edge.source, list)
    }
    const reachable = new Set<string>()
    const queue = triggers.map((node) => node.id)
    while (queue.length > 0) {
      const id = queue.shift()!
      if (reachable.has(id)) continue
      reachable.add(id)
      queue.push(...(outgoing.get(id) ?? []))
    }
    const unreachable = graph.nodes.filter(
      (node) => !reachable.has(node.id) && node.type !== 'trigger' && node.type !== 'output',
    )
    if (unreachable.length > 0) {
      const unreachableIds = new Set(unreachable.map((node) => node.id))
      for (const node of unreachable) {
        pruned.push({
          id: node.id,
          name: node.name || node.id,
          type: node.type,
          reason: 'not connected to the rest of the workflow',
        })
      }
      graph.nodes = graph.nodes.filter((node) => !unreachableIds.has(node.id))
      graph.edges = graph.edges.filter(
        (edge) => !unreachableIds.has(edge.source) && !unreachableIds.has(edge.target),
      )
    }
  }

  // ── 3. LLM guarantee ─────────────────────────────────────────────
  // Never ship a trigger → output-only graph for a conversational
  // agent: if no llm node survived, insert a minimal one (no invented
  // task phrase — the agent-level persona supplies the identity at run
  // time) between the first trigger and the first output. An
  // executeWorkflow node counts as the reply step here — its result
  // is another agent's answer — so a pure ask-agent graph gets no llm
  // inserted (and no fork: the insert only removes a direct
  // trigger → output edge, so an ask step would keep its own path to
  // the output alongside the new llm).
  let addedLlm = false
  const outputs = graph.nodes.filter((node) => node.type === 'output')
  const hasReplyStep = graph.nodes.some((node) => node.type === 'llm' || node.type === 'executeWorkflow')
  if (!hasReplyStep && triggers.length > 0 && outputs.length > 0) {
    const usedIds = new Set(graph.nodes.map((node) => node.id))
    let llmId = 'llm'
    for (let n = 2; usedIds.has(llmId); n++) llmId = `llm_${n}`
    const firstTrigger = triggers[0]
    const firstOutput = outputs[0]
    graph.nodes.push({
      id: llmId,
      name: 'Answer',
      type: 'llm',
      description: 'Answers as the agent.',
      config: {},
    })
    // A direct trigger → output edge would bypass the reply step.
    graph.edges = graph.edges.filter(
      (edge) => !(edge.source === firstTrigger.id && edge.target === firstOutput.id),
    )
    const edgeCount = graph.edges.length
    graph.edges.push(
      { id: `e-pruned-${edgeCount + 1}`, source: firstTrigger.id, target: llmId },
      { id: `e-pruned-${edgeCount + 2}`, source: llmId, target: firstOutput.id },
    )
    addedLlm = true
  }

  // ── 4. Anchor repair ─────────────────────────────────────────────
  // The first trigger needs an outgoing edge and the first output an
  // incoming one, or the workflow does not read end to end. The anchor
  // is the first reply step — an llm node, or an executeWorkflow node
  // when the graph has no llm (a pure ask-agent graph).
  const replyNodes = graph.nodes.filter((node) => node.type === 'llm' || node.type === 'executeWorkflow')
  if (triggers.length > 0 && outputs.length > 0 && replyNodes.length > 0) {
    const firstTrigger = triggers[0]
    const firstOutput = outputs[0]
    const anchorLlm = replyNodes[0]
    let edgeCount = graph.edges.length
    if (!graph.edges.some((edge) => edge.source === firstTrigger.id)) {
      edgeCount += 1
      graph.edges.push({ id: `e-pruned-${edgeCount}`, source: firstTrigger.id, target: anchorLlm.id })
    }
    if (!graph.edges.some((edge) => edge.target === firstOutput.id)) {
      edgeCount += 1
      graph.edges.push({ id: `e-pruned-${edgeCount}`, source: anchorLlm.id, target: firstOutput.id })
    }
  }

  // ── 5. Edge order ──────────────────────────────────────────────────
  // Read the workflow end to end: breadth-first from the triggers, so
  // the edges list starts at the trigger and follows the run. Each
  // node's outgoing edges keep their original order (a condition's
  // branches stay true-first, false-last). Edges unreachable from any
  // trigger keep their original relative order at the end.
  if (triggers.length > 0) {
    const bySource = new Map<string, WorkflowEdge[]>()
    for (const edge of graph.edges) {
      const list = bySource.get(edge.source) ?? []
      list.push(edge)
      bySource.set(edge.source, list)
    }
    const ordered: WorkflowEdge[] = []
    const seenEdge = new Set<string>()
    const visited = new Set<string>()
    const queue = triggers.map((node) => node.id)
    while (queue.length > 0) {
      const id = queue.shift()!
      if (visited.has(id)) continue
      visited.add(id)
      for (const edge of bySource.get(id) ?? []) {
        if (!seenEdge.has(edge.id)) {
          seenEdge.add(edge.id)
          ordered.push(edge)
        }
        queue.push(edge.target)
      }
    }
    for (const edge of graph.edges) {
      if (!seenEdge.has(edge.id)) ordered.push(edge)
    }
    graph.edges = ordered
  }

  return { workflow: graph, pruned, addedLlm }
}

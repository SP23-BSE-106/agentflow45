/**
 * Autopilot workflow editor (AF-009).
 *
 * Natural-language edits become STRUCTURED PATCHES — a list of small
 * ops applied to the canonical graph — never a whole-workflow
 * rewrite. Every patch is validated with the v1 gate before it is
 * returned, and `untouchedHash` lets a caller prove the nodes and
 * connections the edit did not touch are byte-identical afterwards.
 *
 * Risk: a patch is `risky` when it deletes a step, changes the
 * trigger, or adds an external send (httpRequest). Risky patches are
 * proposals until the caller applies them with explicit confirmation —
 * the confirmation gate lives in the handler / debugger, not in this
 * pure module.
 *
 * The intent parser is deterministic (keyword rules, no model): it
 * understands the edit families the roadmap names — run two steps in
 * parallel, replace the model, send failures to Slack — plus add/remove
 * a named step. Anything else gets a plain-words error naming what it
 * does understand. Human approvals no longer exist, so asking for one
 * is refused in plain words instead of adding a wait node.
 */

import type { WorkflowEdge, WorkflowNode } from '@/lib/mongo/workflow'
import { stableWorkflowHash, validateWorkflow, type WorkflowDefinition } from '@/lib/workflow/canonical'
import { extractUrl } from './planner'
import { replaceModelPatch } from './model-router'

export type WorkflowPatchOp =
  | { op: 'addNode'; node: WorkflowNode; after?: string; before?: string }
  | { op: 'removeNode'; nodeId: string }
  | { op: 'updateNode'; nodeId: string; config?: Record<string, unknown>; name?: string }
  | { op: 'replaceNode'; nodeId: string; node: WorkflowNode }
  | { op: 'addEdge'; edge: WorkflowEdge }
  | { op: 'removeEdge'; edgeId: string }
  | { op: 'setExecutionMode'; mode: 'sequential' | 'parallel' }
  | { op: 'setTimeout'; timeoutMs: number }

export type WorkflowPatch = {
  ops: WorkflowPatchOp[]
  /** Plain-words summary for the copilot UI. */
  summary: string
  /** True when the patch deletes a step, changes the trigger, or adds an external send. */
  risky: boolean
  riskReasons: string[]
}

export type ApplyPatchResult =
  | { ok: true; definition: WorkflowDefinition; hash: string }
  | { ok: false; error: string }

function cloneDefinition(definition: WorkflowDefinition): WorkflowDefinition {
  return JSON.parse(JSON.stringify(definition)) as WorkflowDefinition
}

function nextFreeId(definition: WorkflowDefinition, prefix: string): string {
  const taken = new Set([
    ...definition.nodes.map((n) => n.id),
    ...definition.edges.map((e) => e.id),
  ])
  let i = 1
  while (taken.has(`${prefix}${i}`)) i += 1
  return `${prefix}${i}`
}

function findNode(definition: WorkflowDefinition, nodeId: string): WorkflowNode | undefined {
  return definition.nodes.find((n) => n.id === nodeId)
}

/**
 * Sequential id allocator for one patch: `nextFreeId` alone would
 * hand the same free id to every op in a patch (it reads the
 * original definition each time), so builders that add several
 * edges/nodes in one patch must allocate through this instead —
 * otherwise the patch carries duplicate edge ids and the v1 gate
 * rejects it.
 */
function makeIdAllocator(definition: WorkflowDefinition): (prefix: string) => string {
  const taken = new Set([
    ...definition.nodes.map((n) => n.id),
    ...definition.edges.map((e) => e.id),
  ])
  return (prefix: string) => {
    let i = 1
    while (taken.has(`${prefix}${i}`)) i += 1
    const id = `${prefix}${i}`
    taken.add(id)
    return id
  }
}

/**
 * Hash of the part of the graph OUTSIDE `excludedNodeIds` — the
 * nodes not excluded, and the edges between them. Two graphs have
 * the same untouched hash exactly when the untouched part is
 * byte-identical (same ids, types, configs, edges).
 *
 * `excludedEdgeIds` names connections the change itself split (an
 * insertion rewires one edge through the new node): a split edge
 * connects two untouched nodes before the change and touches the
 * new node after it, so it must be excluded on both sides for the
 * comparison to be meaningful — it is part of the change, not part
 * of the untouched graph.
 */
export function untouchedHash(
  definition: WorkflowDefinition,
  excludedNodeIds: ReadonlySet<string>,
  excludedEdgeIds: ReadonlySet<string> = new Set(),
): string {
  const sub: WorkflowDefinition = {
    ...definition,
    nodes: definition.nodes.filter((n) => !excludedNodeIds.has(n.id)),
    edges: definition.edges.filter(
      (e) =>
        !excludedNodeIds.has(e.source) &&
        !excludedNodeIds.has(e.target) &&
        !excludedEdgeIds.has(e.id),
    ),
  }
  return stableWorkflowHash(sub)
}

/** True when an op is risky by itself (delete, trigger change, external send). */
export function patchIsRisky(definition: WorkflowDefinition, patch: WorkflowPatch): { risky: boolean; reasons: string[] } {
  const reasons: string[] = []
  for (const op of patch.ops) {
    if (op.op === 'removeNode') {
      const node = findNode(definition, op.nodeId)
      reasons.push(`Removes the "${node?.name || op.nodeId}" step.`)
    }
    if (op.op === 'replaceNode' && op.node.type !== findNode(definition, op.nodeId)?.type) {
      reasons.push(`Changes the "${op.node.name || op.nodeId}" step to a different kind of step.`)
    }
    if (op.op === 'addNode' && op.node.type === 'httpRequest') {
      reasons.push(`Adds a step that sends data to ${String((op.node.config as Record<string, unknown>).url ?? 'a web address')}.`)
    }
    if (op.op === 'addNode' && (op.node.type === 'webhook' || op.node.type === 'schedule' || op.node.type === 'formTrigger')) {
      reasons.push(`Adds a new way to start the flow (${op.node.type}).`)
    }
  }
  return { risky: reasons.length > 0, reasons }
}

/**
 * Apply a patch to a canonical definition. The input is never
 * mutated; on any failure the original is returned untouched with a
 * plain-words error. A patch whose result fails the v1 gate is
 * rejected whole — never half-applied.
 */
export function applyPatch(definition: WorkflowDefinition, patch: WorkflowPatch): ApplyPatchResult {
  const next = cloneDefinition(definition)
  const now = new Date().toISOString()

  for (const op of patch.ops) {
    if (op.op === 'addNode') {
      if (findNode(next, op.node.id)) {
        return { ok: false, error: `Cannot add a step with id "${op.node.id}" — a step with that id already exists.` }
      }
      next.nodes.push({ ...op.node, config: { ...(op.node.config ?? {}) } })
      if (op.after) {
        const edge = next.edges.find((e) => e.source === op.after && !e.label)
        if (!edge) {
          return { ok: false, error: `Cannot add the step after "${op.after}" — that step has no plain connection onwards.` }
        }
        const target = edge.target
        edge.target = op.node.id
        next.edges.push({ id: nextFreeId(next, 'e'), source: op.node.id, target })
      } else if (op.before) {
        const edge = next.edges.find((e) => e.target === op.before && !e.label)
        if (!edge) {
          return { ok: false, error: `Cannot add the step before "${op.before}" — nothing plainly connects into that step.` }
        }
        const source = edge.source
        edge.source = op.node.id
        next.edges.push({ id: nextFreeId(next, 'e'), source, target: op.node.id })
      }
    } else if (op.op === 'removeNode') {
      const node = findNode(next, op.nodeId)
      if (!node) return { ok: false, error: `Cannot remove step "${op.nodeId}" — no such step exists.` }
      const incoming = next.edges.filter((e) => e.target === op.nodeId)
      const outgoing = next.edges.filter((e) => e.source === op.nodeId)
      if (incoming.length > 1 || outgoing.length > 1) {
        return {
          ok: false,
          error: `Cannot remove the "${node.name || op.nodeId}" step — it has ${incoming.length} step${incoming.length === 1 ? '' : 's'} feeding into it and ${outgoing.length} leading out, so removing it would leave the flow ambiguous. Remove its connections first.`,
        }
      }
      // Rewire the single chain through the removed node.
      if (incoming.length === 1 && outgoing.length === 1 && !incoming[0].label && !outgoing[0].label) {
        next.edges.push({ id: nextFreeId(next, 'e'), source: incoming[0].source, target: outgoing[0].target })
      }
      next.edges = next.edges.filter((e) => e.source !== op.nodeId && e.target !== op.nodeId)
      next.nodes = next.nodes.filter((n) => n.id !== op.nodeId)
    } else if (op.op === 'updateNode') {
      const node = findNode(next, op.nodeId)
      if (!node) return { ok: false, error: `Cannot change step "${op.nodeId}" — no such step exists.` }
      if (op.config) node.config = { ...(node.config ?? {}), ...op.config }
      if (op.name !== undefined) node.name = op.name
    } else if (op.op === 'replaceNode') {
      const index = next.nodes.findIndex((n) => n.id === op.nodeId)
      if (index < 0) return { ok: false, error: `Cannot replace step "${op.nodeId}" — no such step exists.` }
      next.nodes[index] = { ...op.node, id: op.nodeId, config: { ...(op.node.config ?? {}) } }
    } else if (op.op === 'addEdge') {
      if (!findNode(next, op.edge.source) || !findNode(next, op.edge.target)) {
        return { ok: false, error: `Cannot connect "${op.edge.source}" to "${op.edge.target}" — one of those steps does not exist.` }
      }
      next.edges.push({ ...op.edge })
    } else if (op.op === 'removeEdge') {
      if (!next.edges.some((e) => e.id === op.edgeId)) {
        return { ok: false, error: `Cannot remove connection "${op.edgeId}" — no such connection exists.` }
      }
      next.edges = next.edges.filter((e) => e.id !== op.edgeId)
    } else if (op.op === 'setExecutionMode') {
      next.settings = { ...next.settings, executionMode: op.mode }
    } else if (op.op === 'setTimeout') {
      next.settings = { ...next.settings, timeoutMs: op.timeoutMs }
    }
  }

  next.updatedAt = now
  const checked = validateWorkflow(next)
  if (!checked.ok) {
    return { ok: false, error: `That change would leave the workflow invalid, so it was not applied: ${checked.errors.join(' ')}` }
  }
  return { ok: true, definition: next, hash: stableWorkflowHash(next) }
}

// ─── Intent parsing ──────────────────────────────────────────────────

export type ParseEditResult = { patch: WorkflowPatch } | { error: string; missing?: string[] }

/** Nodes the instruction names, by node name / task words. */
function mentionedNodes(instruction: string, definition: WorkflowDefinition): WorkflowNode[] {
  const lower = instruction.toLowerCase()
  return definition.nodes.filter((node) => {
    const nameWords = node.name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)
    if (nameWords.some((w) => lower.includes(w))) return true
    // "fact-checking" in the instruction names the "Fact Check" step.
    const squashed = node.name.toLowerCase().replace(/[^a-z0-9]+/g, '')
    return squashed.length > 3 && lower.replace(/[^a-z0-9]+/g, '').includes(squashed)
  })
}

function singleIncomingUnlabeled(definition: WorkflowDefinition, nodeId: string): WorkflowEdge | null {
  const incoming = definition.edges.filter((e) => e.target === nodeId)
  if (incoming.length !== 1 || incoming[0].label) return null
  return incoming[0]
}

/** Human approvals no longer exist: asking for one is refused in plain
 * words instead of adding a wait node — the agent does the work himself
 * and the run completes on its own. */
function approvalPatch(): ParseEditResult {
  return {
    error:
      'Human approvals no longer exist — the agent does the work himself and completes the run on its own, so there is no approval step to add. Nothing was changed.',
  }
}

/** Run two named steps in parallel: branch from their shared predecessor, join with a merge. */
function parallelPatch(instruction: string, definition: WorkflowDefinition): ParseEditResult {
  const mentioned = mentionedNodes(instruction, definition).filter((n) => n.type === 'llm')
  if (mentioned.length < 2) {
    const named = mentioned.map((n) => `"${n.name}"`).join(', ') || 'none'
    return {
      error: `I could only find ${named} in this workflow — name both steps to run in parallel, for example "run research and fact-checking in parallel".`,
    }
  }
  const [a, b] = mentioned
  // They must be a direct chain a → b with one predecessor and one successor.
  const edgeAB = definition.edges.find((e) => e.source === a.id && e.target === b.id && !e.label)
  if (!edgeAB) {
    return { error: `"${a.name}" and "${b.name}" are not one-after-the-other steps, so I cannot split them into parallel branches as they stand.` }
  }
  const incomingA = singleIncomingUnlabeled(definition, a.id)
  const outgoingB = definition.edges.find((e) => e.source === b.id && !e.label)
  if (!incomingA || !outgoingB) {
    return { error: `"${a.name}" and "${b.name}" sit on a branching path, so I cannot split them into parallel branches without changing the branches.` }
  }
  const predecessor = incomingA.source
  const successor = outgoingB.target
  const alloc = makeIdAllocator(definition)
  const mergeId = alloc('n')
  const mergeNode: WorkflowNode = {
    id: mergeId,
    name: 'Merge Results',
    type: 'merge',
    description: 'Joins the two parallel branches.',
    config: { mode: 'append' },
  }
  const patch: WorkflowPatch = {
    ops: [
      { op: 'removeEdge', edgeId: edgeAB.id },
      { op: 'removeEdge', edgeId: outgoingB.id },
      { op: 'addNode', node: mergeNode },
      { op: 'addEdge', edge: { id: alloc('e'), source: predecessor, target: b.id } },
      { op: 'addEdge', edge: { id: alloc('e'), source: a.id, target: mergeId } },
      { op: 'addEdge', edge: { id: alloc('e'), source: b.id, target: mergeId } },
      { op: 'addEdge', edge: { id: alloc('e'), source: mergeId, target: successor } },
    ],
    summary: `Run "${a.name}" and "${b.name}" in parallel — both start from "${findNode(definition, predecessor)?.name ?? predecessor}" and their results join at "Merge Results" before "${findNode(definition, successor)?.name ?? successor}".`,
    risky: false,
    riskReasons: [],
  }
  return { patch }
}

/** Send failures to Slack: adds a Slack notify step on the error path. */
function slackFailuresPatch(instruction: string, definition: WorkflowDefinition): ParseEditResult {
  const url = extractUrl(instruction)
  if (!url) {
    return {
      error: 'To send failures to Slack I need your Slack webhook URL — paste it in the instruction, for example "send failures to Slack at https://hooks.slack.com/services/…".',
      missing: ['Slack webhook URL — paste it in the instruction; nothing was invented.'],
    }
  }
  const alloc = makeIdAllocator(definition)
  const notifyId = alloc('n')
  const notifyNode: WorkflowNode = {
    id: notifyId,
    name: 'Notify Slack on Failure',
    type: 'httpRequest',
    description: 'Sends a message to Slack when a step fails.',
    config: { method: 'POST', url, body: '{"text": "A workflow step failed — check the run for details."}' },
  }
  const ops: WorkflowPatchOp[] = [{ op: 'addNode', node: notifyNode }]
  const sources = definition.nodes.filter((n) => n.type !== 'webhook' && n.type !== 'schedule' && n.type !== 'manualTrigger' && n.type !== 'formTrigger' && n.type !== 'errorTrigger' && n.type !== 'executeWorkflowTrigger' && n.type !== 'trigger')
  for (const source of sources) {
    ops.push({ op: 'addEdge', edge: { id: alloc('e'), source: source.id, target: notifyId, label: 'error' } })
  }
  const patch: WorkflowPatch = {
    ops,
    summary: `Send failures to Slack — a notify step posts to ${url} whenever any working step fails.`,
    risky: true,
    riskReasons: [`Adds a step that sends data to ${url}.`],
  }
  return { patch }
}

function addStepPatch(instruction: string, definition: WorkflowDefinition): ParseEditResult {
  const match = instruction.match(/add\s+(?:an?\s+)?(.+?)\s+step\b/i)
  const words = (match?.[1] ?? '').trim()
  if (!words) {
    return { error: 'Say which step to add, for example "add a fact-check step".' }
  }
  const output = definition.nodes.find((n) => n.type === 'output')
  if (!output) {
    return { error: 'This workflow has no output step to add the new step before, so nothing was changed.' }
  }
  const incoming = singleIncomingUnlabeled(definition, output.id)
  if (!incoming) {
    return { error: `The step before the output branches, so I cannot tell where to add the new step — pick the path first and ask again.` }
  }
  const title = words
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
    .slice(0, 40)
  const nodeId = nextFreeId(definition, 'n')
  const node: WorkflowNode = {
    id: nodeId,
    name: title,
    type: 'llm',
    description: `Added step: ${words}.`,
    config: { systemPrompt: `${title} — do this step in plain words.` },
  }
  return {
    patch: {
      ops: [{ op: 'addNode', node, before: output.id }],
      summary: `Add a "${title}" step before the output.`,
      risky: false,
      riskReasons: [],
    },
  }
}

function removeStepPatch(instruction: string, definition: WorkflowDefinition): ParseEditResult {
  const match = instruction.match(/remove\s+(?:the\s+)?(.+?)\s+step\b/i)
  const words = (match?.[1] ?? '').trim()
  if (!words) {
    return { error: 'Say which step to remove, for example "remove the draft step".' }
  }
  const target = mentionedNodes(instruction, definition)[0]
  if (!target) {
    return { error: `I could not find a step called "${words}" in this workflow, so nothing was removed.` }
  }
  const patch: WorkflowPatch = {
    ops: [{ op: 'removeNode', nodeId: target.id }],
    summary: `Remove the "${target.name}" step.`,
    risky: true,
    riskReasons: [`Removes the "${target.name}" step.`],
  }
  return { patch }
}

const UNDERSTOOD_EDITS =
  'I understand these edits: run two steps in parallel ("run research and fact-checking in parallel"); replace the model with Gemini (or another provider); send failures to Slack (with its webhook URL); add a named step; remove a named step.'

/**
 * Parse a plain-words edit instruction into a structured patch.
 * Never rewrites the whole workflow; never invents a URL, a
 * credential, or a step the user did not name. Unrecognised
 * instructions get a plain-words error naming what is understood.
 */
export function parseEditIntent(instruction: string, definition: WorkflowDefinition): ParseEditResult {
  const text = (instruction ?? '').trim()
  if (!text) return { error: `Say what to change. ${UNDERSTOOD_EDITS}` }
  const lower = text.toLowerCase()

  const modelMatch = text.match(/replace\s+(?:the\s+)?model\s+with\s+([A-Za-z][A-Za-z0-9 _-]*)/i) ??
    text.match(/use\s+([A-Za-z][A-Za-z0-9 _-]*?)\s+(?:instead|for\s+the\s+model)/i)
  if (modelMatch) {
    const provider = modelMatch[1].trim()
    const replaced = replaceModelPatch(definition, provider)
    if ('error' in replaced) return { error: replaced.error }
    return { patch: replaced.patch }
  }

  if (lower.includes('approv') || lower.includes('ask me before') || lower.includes('before sending') || lower.includes('review before')) {
    return approvalPatch()
  }

  if (lower.includes('parallel') || lower.includes('simultaneously') || lower.includes('at the same time')) {
    return parallelPatch(text, definition)
  }

  if (lower.includes('slack') && (lower.includes('fail') || lower.includes('error'))) {
    return slackFailuresPatch(text, definition)
  }

  if (/^\s*add\b/i.test(text)) {
    return addStepPatch(text, definition)
  }

  if (/^\s*remove\b/i.test(text)) {
    return removeStepPatch(text, definition)
  }

  return { error: `I could not tell what to change from that. ${UNDERSTOOD_EDITS}` }
}

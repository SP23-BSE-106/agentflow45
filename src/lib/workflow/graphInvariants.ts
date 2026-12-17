/**
 * Graph invariants every generated agent must satisfy, whatever its
 * shape (support, research, email, combined-agent, plain chat):
 *
 * 1. An ask-another-agent step's answer is consumed by a downstream
 *    combine/answer step — never straight to output, never dead.
 * 2. Every step is reachable from an entry step (no orphan steps
 *    that can never run, no dead-end joins waiting on nothing).
 * 3. Every working step can reach an output step.
 *
 * Generation repairs violations (repairGeneratedWorkflow); save-time
 * checks use this same list so the rule cannot drift between paths.
 */
import type { WorkflowGraph } from '@/lib/mongo/workflow'

const ENTRY_TYPES = new Set([
  'trigger', 'manualTrigger', 'webhook', 'schedule', 'formTrigger',
  'executeWorkflowTrigger', 'errorTrigger', 'manual',
])
const OUTPUT_TYPES = new Set(['output', 'respondToWebhook'])

export function checkGraphInvariants(graph: WorkflowGraph): string[] {
  const issues: string[] = []
  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  if (nodes.length === 0) return issues
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const outgoing = new Map<string, string[]>()
  const incoming = new Map<string, string[]>()
  for (const e of edges) {
    if (!byId.has(e.source) || !byId.has(e.target)) {
      issues.push(`a connection points at a step that does not exist`)
      continue
    }
    outgoing.set(e.source, [...(outgoing.get(e.source) ?? []), e.target])
    incoming.set(e.target, [...(incoming.get(e.target) ?? []), e.source])
  }
  const walk = (starts: string[], next: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>()
    const queue = [...starts]
    while (queue.length) {
      const id = queue.shift()!
      if (seen.has(id)) continue
      seen.add(id)
      queue.push(...(next.get(id) ?? []))
    }
    return seen
  }
  const entries = nodes.filter((n) => ENTRY_TYPES.has(n.type)).map((n) => n.id)
  if (entries.length > 0) {
    const reachable = walk(entries, outgoing)
    for (const node of nodes) {
      if (!reachable.has(node.id)) {
        issues.push(`the "${node.name}" step can never run — nothing leads into it`)
      }
    }
  }
  const outputs = nodes.filter((n) => OUTPUT_TYPES.has(n.type)).map((n) => n.id)
  if (outputs.length > 0) {
    const canReachOutput = walk(outputs, incoming)
    for (const node of nodes) {
      if (!OUTPUT_TYPES.has(node.type) && !canReachOutput.has(node.id)) {
        issues.push(`the "${node.name}" step is a dead end — its result never reaches the answer`)
      }
    }
  }
  for (const node of nodes) {
    if (node.type !== 'executeWorkflow' && (node.type as string) !== 'ask') continue
    const downstream = (outgoing.get(node.id) ?? []).map((id) => byId.get(id)).filter(Boolean)
    const consumed = downstream.some((n) => {
      if (!n || n.type !== 'llm') return false
      const role = (n.config as Record<string, unknown> | undefined)?.role
      return role === undefined || role === 'answer'
    })
    if (!consumed) {
      issues.push(
        `the "${node.name}" step asks another agent but no combine/answer step uses its answer`,
      )
    }
  }
  return [...new Set(issues)]
}

/**
 * Save-time repair for invariant 1 only: insert a combine/answer
 * step after any ask-another-agent step whose answer nothing
 * consumes. Other builder states (a step not yet wired while the
 * user is still building) are left exactly as saved.
 */
export function repairAskWiring(graph: WorkflowGraph): { workflow: WorkflowGraph; repaired: boolean } {
  const issues = checkGraphInvariants(graph).filter((i) => i.includes('no combine/answer step'))
  if (issues.length === 0) return { workflow: graph, repaired: false }
  const copy: WorkflowGraph = JSON.parse(JSON.stringify(graph)) as WorkflowGraph
  const used = new Set(copy.nodes.map((n) => n.id))
  let seq = copy.edges.length
  for (const ask of copy.nodes.filter(
    (n) => n.type === 'executeWorkflow' || (n.type as string) === 'ask',
  )) {
    const downstream = copy.edges
      .filter((e) => e.source === ask.id)
      .map((e) => copy.nodes.find((n) => n.id === e.target))
      .filter(Boolean)
    const consumed = downstream.some((n) => {
      if (!n || n.type !== 'llm') return false
      const role = (n.config as Record<string, unknown> | undefined)?.role
      return role === undefined || role === 'answer'
    })
    if (consumed) continue
    let id = 'combine'
    let n = 2
    while (used.has(id)) id = `combine-${n++}`
    used.add(id)
    copy.nodes.push({
      id,
      name: 'Combine Answers',
      type: 'llm',
      description: 'Merges the connected agent answer into one complete final answer.',
      config: {
        role: 'answer',
        systemPrompt:
          'Write one complete final answer using the connected agent answer and your own documents.',
      },
    } as WorkflowGraph['nodes'][number])
    const outgoing = copy.edges.filter((e) => e.source === ask.id)
    if (outgoing.length > 0) {
      for (const edge of outgoing) edge.source = id
    } else {
      const out = copy.nodes.find((node) => OUTPUT_TYPES.has(node.type))
      if (out) copy.edges.push({ id: `repair-e${++seq}`, source: id, target: out.id })
    }
    copy.edges.push({ id: `repair-e${++seq}`, source: ask.id, target: id })
  }
  return { workflow: copy, repaired: true }
}

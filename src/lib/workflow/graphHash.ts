/**
 * Lane G (step-data-access optionals O1/O3): deterministic, dependency-free
 * hashing for workflow graphs and node configs.
 *
 * Pure functions only — no I/O, no `node:` imports, no `Buffer` — so the
 * same code runs in the browser (builder banner, pre-merge capture) and on
 * the server (save-time fidelity). The hash is FNV-1a over a canonical
 * JSON string with sorted object keys, so key order and whitespace never
 * change it; it is a change detector, not a cryptographic digest, and the
 * 32-bit output is plenty for "did this config change".
 *
 * `runnableGraphFingerprint` deliberately compares only what the live
 * endpoint runs: node id/type/name/version/config and edge
 * id/source/target/label, plus the graph-level fields the executor reads
 * (pinData/variables/errorWorkflowId). Canvas positions and the
 * name/description of the graph itself are excluded — dragging a node or
 * renaming the agent must not claim the draft differs from live.
 */

export function stableStringify(value: unknown): string {
  const seen = new Set<object>()
  const write = (v: unknown): string => {
    if (v === null) return 'null'
    if (v === undefined) return ''
    const t = typeof v
    if (t === 'string') return JSON.stringify(v)
    if (t === 'number' || t === 'boolean') return Number.isFinite(v as number) || t === 'boolean' ? String(v) : 'null'
    if (t !== 'object') return ''
    const obj = v as Record<string, unknown>
    if (seen.has(obj)) return '"[circular]"'
    seen.add(obj)
    try {
      if (Array.isArray(obj)) return `[${obj.map((entry) => write(entry)).join(',')}]`
      const keys = Object.keys(obj).sort()
      const parts: string[] = []
      for (const key of keys) {
        const written = write(obj[key])
        if (written !== '') parts.push(`${JSON.stringify(key)}:${written}`)
      }
      return `{${parts.join(',')}}`
    } finally {
      seen.delete(obj)
    }
  }
  return write(value)
}

/** FNV-1a 32-bit hash of a value's canonical form, as 8 hex chars. */
export function hashValue(value: unknown): string {
  const text = stableStringify(value)
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

type GraphLike = {
  nodes?: Array<Record<string, unknown>>
  edges?: Array<Record<string, unknown>>
  pinData?: unknown
  variables?: unknown
  errorWorkflowId?: unknown
}

/**
 * Fingerprint of the runnable part of a workflow graph (see module doc).
 * Null/undefined graphs fingerprint as the empty graph, so a missing draft
 * and a missing deployed snapshot compare equal.
 */
export function runnableGraphFingerprint(graph: GraphLike | null | undefined): string {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph?.edges) ? graph.edges : []
  return hashValue({
    nodes: nodes.map((n) => ({
      id: n.id ?? '',
      type: n.type ?? '',
      name: n.name ?? '',
      ...(typeof n.version === 'number' ? { version: n.version } : {}),
      config: (n.config ?? {}) as Record<string, unknown>,
    })),
    edges: edges.map((e) => ({
      id: e.id ?? '',
      source: e.source ?? '',
      target: e.target ?? '',
      ...(typeof e.label === 'string' ? { label: e.label } : {}),
    })),
    ...(graph?.pinData !== undefined ? { pinData: graph.pinData } : {}),
    ...(graph?.variables !== undefined ? { variables: graph.variables } : {}),
    ...(graph?.errorWorkflowId !== undefined ? { errorWorkflowId: graph.errorWorkflowId } : {}),
  })
}

export type DeployComparison = 'in-sync' | 'diverged' | 'never-deployed'

/**
 * O1: compare a draft graph against the deployed snapshot. `deployed`
 * null/undefined means the agent was never deployed, so any draft is
 * "never-deployed" rather than "diverged" — the banner says so instead
 * of claiming the live version differs.
 */
export function compareDraftToDeployed(
  draft: GraphLike | null | undefined,
  deployed: GraphLike | null | undefined,
): DeployComparison {
  if (!deployed) return 'never-deployed'
  return runnableGraphFingerprint(draft) === runnableGraphFingerprint(deployed) ? 'in-sync' : 'diverged'
}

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

// ── Canvas <-> persisted graph round-trip ────────────────────────────────
//
// The builder page used to inline both directions of this mapping, which
// made the round-trip untestable and let three silent losses hide in it:
// graph-level fields (pinData / variables / errorWorkflowId) were never
// stashed on load, so the first autosave after opening an agent wiped
// them; a node whose persisted type this build does not recognise was
// re-saved under the literal type "Unknown", destroying the original
// type; and a non-registry node's version was dropped. The mapping now
// lives here as pure functions (registry/catalogue lookups injected, so
// this module stays dependency-free for the canvas chunk) and the page
// is a thin wrapper. tests/phase3/cases/builder-honesty.cjs pins the
// round-trip for every core node type.

export type GraphLevelFields = {
  pinData?: Record<string, unknown>
  variables?: Record<string, unknown>
  errorWorkflowId?: string
}

export type CanvasNodeLike = {
  id: string
  type?: string
  position: { x: number; y: number }
  selected?: boolean
  data: Record<string, unknown>
}

export type CanvasEdgeLike = {
  id: string
  source: string
  target: string
  label?: unknown
  selected?: boolean
}

type RegistryDescLike = { displayName: string; name: string; version: number }

export type CanvasMappingDeps = {
  /** Registry description for a persisted type, or null/undefined. */
  getRegistry: (persistedType: string) => RegistryDescLike | null | undefined
  /** Canvas catalogue entry for a persisted legacy type. */
  canvasEntry: (persistedType: string) => { type: string }
  /** Canvas type (+ registry machine name) -> persisted type. */
  toPersisted: (canvasType: string | undefined, nodeType?: string) => string
}

/** Graph-level fields of a loaded workflow, exactly as present. */
export function graphLevelFieldsOf(workflow: unknown): GraphLevelFields {
  const graph = (workflow ?? {}) as Record<string, unknown>
  const out: GraphLevelFields = {}
  if (graph.pinData !== undefined) out.pinData = graph.pinData as Record<string, unknown>
  if (graph.variables !== undefined) out.variables = graph.variables as Record<string, unknown>
  if (graph.errorWorkflowId !== undefined) {
    out.errorWorkflowId = graph.errorWorkflowId as string
  }
  return out
}

/**
 * Persisted workflow -> canvas nodes/edges + graph-level fields.
 * Config, position, edge labels and registry version ride through
 * untouched; an unrecognised type keeps its original persisted spelling
 * on `data.persistedType` so saving cannot rewrite it to "Unknown".
 */
export function canvasFromWorkflow(
  workflow: unknown,
  deps: CanvasMappingDeps,
): { nodes: CanvasNodeLike[]; edges: CanvasEdgeLike[]; graphLevel: GraphLevelFields } {
  const graph = (workflow ?? {}) as {
    nodes?: Array<Record<string, unknown>>
    edges?: Array<Record<string, unknown>>
  }
  const nodes: CanvasNodeLike[] = (Array.isArray(graph.nodes) ? graph.nodes : []).map(
    (n, i) => {
      const persistedType = typeof n.type === 'string' ? n.type : ''
      const registryDesc = persistedType ? deps.getRegistry(persistedType) : null
      const entry = registryDesc ? null : deps.canvasEntry(persistedType)
      const position = n.position as { x?: unknown; y?: unknown } | undefined
      return {
        id: String(n.id ?? ''),
        type: 'customNode',
        position:
          typeof position?.x === 'number' && typeof position?.y === 'number'
            ? { x: position.x, y: position.y }
            : { x: 260 + (i % 2) * 300, y: 80 + Math.floor(i / 2) * 180 },
        data: {
          label: typeof n.name === 'string' ? n.name : '',
          type: registryDesc ? registryDesc.displayName : entry!.type,
          description: typeof n.description === 'string' ? n.description : '',
          config: (n.config ?? {}) as Record<string, unknown>,
          ...(registryDesc
            ? {
                nodeType: registryDesc.name,
                registryVersion:
                  typeof n.version === 'number' ? n.version : registryDesc.version,
              }
            : {
                // Preserve what this build cannot render: the original
                // type spelling and version, so a save round-trips them
                // instead of silently rewriting/dropping them.
                ...(entry!.type === 'Unknown' && persistedType
                  ? { persistedType }
                  : {}),
                ...(typeof n.version === 'number'
                  ? { persistedVersion: n.version }
                  : {}),
              }),
        },
      }
    },
  )
  const edges: CanvasEdgeLike[] = (Array.isArray(graph.edges) ? graph.edges : []).map(
    (e) => ({
      id: String(e.id ?? ''),
      source: String(e.source ?? ''),
      target: String(e.target ?? ''),
      label: typeof e.label === 'string' ? e.label : undefined,
    }),
  )
  return { nodes, edges, graphLevel: graphLevelFieldsOf(workflow) }
}

/**
 * Canvas -> the persisted workflow payload every save path sends.
 * Graph-level fields are re-emitted exactly as loaded (absent stays
 * absent); run-state keys on node data never serialise because nodes
 * are mapped field by field.
 */
export function workflowPayloadFromCanvas(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  name: string,
  graphLevel: GraphLevelFields,
  deps: Pick<CanvasMappingDeps, 'toPersisted'>,
): Record<string, unknown> {
  return {
    name,
    description: 'Workflow saved from the visual builder.',
    ...(graphLevel.pinData !== undefined ? { pinData: graphLevel.pinData } : {}),
    ...(graphLevel.variables !== undefined ? { variables: graphLevel.variables } : {}),
    ...(graphLevel.errorWorkflowId !== undefined
      ? { errorWorkflowId: graphLevel.errorWorkflowId }
      : {}),
    nodes: nodes.map((node) => {
      const data = node.data ?? {}
      const label = typeof data.label === 'string' ? data.label : ''
      const canvasType = typeof data.type === 'string' ? data.type : undefined
      const preserved =
        canvasType === 'Unknown' && typeof data.persistedType === 'string'
          ? data.persistedType
          : null
      const version =
        typeof data.registryVersion === 'number'
          ? data.registryVersion
          : typeof data.persistedVersion === 'number'
            ? data.persistedVersion
            : undefined
      return {
        id: node.id,
        name: label.trim() ? label : 'Untitled',
        type:
          preserved ??
          deps.toPersisted(
            canvasType,
            typeof data.nodeType === 'string' ? data.nodeType : undefined,
          ),
        ...(version !== undefined ? { version } : {}),
        description: typeof data.description === 'string' ? data.description : '',
        config: (data.config ?? {}) as Record<string, unknown>,
        position: { x: node.position.x, y: node.position.y },
      }
    }),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: typeof edge.label === 'string' ? edge.label : undefined,
    })),
  }
}

// ── Wiring rules ─────────────────────────────────────────────────────────

/** Canvas display names + machine names of entry triggers. */
const TRIGGER_TYPE_KEYS = new Set([
  'input',
  'trigger',
  'webhook',
  'scheduletrigger',
  'schedule',
  'manualtrigger',
  'manual',
  'formtrigger',
  'errortrigger',
  'executeworkflowtrigger',
])

/** True when the type starts a flow and therefore takes no incoming edge. */
export function isTriggerNodeType(type: unknown): boolean {
  return TRIGGER_TYPE_KEYS.has(typeKey(type))
}

function canvasNodeLabel(node: CanvasNodeLike): string {
  const label = node.data?.label
  return typeof label === 'string' && label.trim() ? label : node.id
}

function canvasNodeKind(node: CanvasNodeLike): string {
  const machine = node.data?.nodeType
  if (typeof machine === 'string' && machine) return machine
  const type = node.data?.type
  return typeof type === 'string' ? type : ''
}

/**
 * Why a proposed connection must be refused, in plain words, or null
 * when it may be drawn. The canvas consults this before adding an
 * edge, so a self-loop, a duplicate, or a wire into a starting step
 * is refused at draw time instead of failing (or silently misrouting)
 * at run time.
 */
export function connectionRefusal(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  sourceId: string | null | undefined,
  targetId: string | null | undefined,
): string | null {
  if (!sourceId || !targetId) return 'That connection is incomplete.'
  const source = nodes.find((n) => n.id === sourceId)
  const target = nodes.find((n) => n.id === targetId)
  if (!source || !target) return 'That connection points at a step that no longer exists.'
  if (sourceId === targetId) {
    return `'${canvasNodeLabel(source)}' cannot connect to itself.`
  }
  if (isTriggerNodeType(canvasNodeKind(target))) {
    return `'${canvasNodeLabel(target)}' starts the flow — nothing can connect into it.`
  }
  if (canvasNodeKind(source) === 'Output' || canvasNodeKind(source) === 'output') {
    return `'${canvasNodeLabel(source)}' is the final step — nothing comes after it.`
  }
  const duplicate = edges.some(
    (e) =>
      e.source === sourceId &&
      e.target === targetId &&
      !(typeof e.label === 'string' && e.label.trim()),
  )
  if (duplicate) {
    return `'${canvasNodeLabel(source)}' is already connected to '${canvasNodeLabel(target)}'.`
  }
  return null
}

/** Output names a Switch node's rules can emit, from its config. */
function switchOutputNames(node: CanvasNodeLike): Set<string> {
  const names = new Set<string>(['default'])
  const config = (node.data?.config ?? {}) as Record<string, unknown>
  for (const key of ['rules', 'expressionRules']) {
    const rules = config[key]
    if (!Array.isArray(rules)) continue
    rules.forEach((rule, index) => {
      const output =
        rule && typeof rule === 'object'
          ? (rule as Record<string, unknown>).output
          : undefined
      names.add(typeof output === 'string' && output ? output : `output${index}`)
    })
  }
  return names
}

/**
 * Graph-shape problems the Run check reports, in plain words: duplicate
 * ids/edges, self-loops, wires into starting steps, unlinked steps
 * (definition-only form triggers exempt — the same rule the badge
 * shows), and branch labels that do not match what the executor
 * follows. Pure, so the check and the tests share one statement.
 */
export function builderGraphIssues(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
): string[] {
  const issues: string[] = []
  const byId = new Map<string, CanvasNodeLike>()
  for (const node of nodes) {
    if (byId.has(node.id)) issues.push(`two steps share the id '${node.id}'`)
    byId.set(node.id, node)
  }

  const seenEdges = new Set<string>()
  for (const edge of edges) {
    const label = typeof edge.label === 'string' ? edge.label.trim().toLowerCase() : ''
    const key = `${edge.source} ${edge.target} ${label}`
    if (seenEdges.has(key)) {
      const from = byId.get(edge.source)
      const to = byId.get(edge.target)
      issues.push(
        `duplicate connection from '${from ? canvasNodeLabel(from) : edge.source}' to '${to ? canvasNodeLabel(to) : edge.target}'${label ? ` (labelled ${label})` : ''}`,
      )
    }
    seenEdges.add(key)
    if (!byId.has(edge.source) || !byId.has(edge.target)) {
      issues.push('a connection points at a step that no longer exists')
      continue
    }
    if (edge.source === edge.target) {
      issues.push(`'${canvasNodeLabel(byId.get(edge.source)!)}' connects to itself`)
    }
    const target = byId.get(edge.target)!
    if (isTriggerNodeType(canvasNodeKind(target))) {
      issues.push(
        `'${canvasNodeLabel(target)}' starts the flow but has a connection into it`,
      )
    }
  }

  for (const node of findUnlinkedNodes(nodes, edges)) {
    issues.push(`'${canvasNodeLabel(node)}' is not connected to anything`)
  }

  for (const node of nodes) {
    const kind = typeKey(canvasNodeKind(node))
    const outgoing = edges.filter((e) => e.source === node.id && byId.has(e.target))
    const config = (node.data?.config ?? {}) as Record<string, unknown>
    const errorPathArmed = config.onError === 'continueErrorOutput'
    const labelOf = (e: CanvasEdgeLike) =>
      typeof e.label === 'string' ? e.label.trim() : ''

    if (kind === 'condition' || kind === 'if') {
      const branchEdges = outgoing
      if (branchEdges.length > 1) {
        const seen = new Set<string>()
        for (const edge of branchEdges) {
          const label = labelOf(edge).toLowerCase()
          if (label !== 'true' && label !== 'false') {
            issues.push(
              `'${canvasNodeLabel(node)}' (Choice) has a connection out labelled '${labelOf(edge) || 'nothing'}' — pick Yes or No for each way out`,
            )
          } else if (seen.has(label)) {
            issues.push(
              `'${canvasNodeLabel(node)}' (Choice) has two connections out labelled ${label === 'true' ? 'Yes' : 'No'} — only the first would ever run`,
            )
          }
          seen.add(label)
        }
      } else if (branchEdges.length === 1) {
        const label = labelOf(branchEdges[0]).toLowerCase()
        if (label && label !== 'true' && label !== 'false') {
          issues.push(
            `'${canvasNodeLabel(node)}' (Choice) has a connection out labelled '${labelOf(branchEdges[0])}' — pick Yes, No, or no label`,
          )
        }
      }
      continue
    }

    if (kind === 'switch') {
      const outputs = switchOutputNames(node)
      for (const edge of outgoing) {
        const label = labelOf(edge)
        if (!label) {
          issues.push(
            `'${canvasNodeLabel(node)}' (Choice) has a connection out with no label — label it with the rule output it should follow (for example output0 or default)`,
          )
        } else if (label.toLowerCase() === 'error') {
          if (!errorPathArmed) {
            issues.push(
              `'${canvasNodeLabel(node)}' has an error connection, but its On error setting is not "Carry on down the error path" — that connection would never run`,
            )
          }
        } else if (!outputs.has(label) && !outputs.has(label.toLowerCase())) {
          issues.push(
            `'${canvasNodeLabel(node)}' (Choice) has a connection out labelled '${label}', which none of its rules produce (${[...outputs].join(', ')}) — it would never run`,
          )
        }
      }
      continue
    }

    for (const edge of outgoing) {
      const label = labelOf(edge)
      if (!label || label.toLowerCase() === 'main') continue
      if (label.toLowerCase() === 'error') {
        if (!errorPathArmed) {
          issues.push(
            `'${canvasNodeLabel(node)}' has an error connection, but its On error setting is not "Carry on down the error path" — that connection would never run`,
          )
        }
        continue
      }
      issues.push(
        `'${canvasNodeLabel(node)}' has a connection out labelled '${label}' — labels only steer Choice steps and error paths, so that connection would never run`,
      )
    }
  }

  return issues
}

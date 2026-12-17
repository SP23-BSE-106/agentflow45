/**
 * ONE rule for every agent-scoped surface (2026-12-16, Zohaib's report):
 * only the specific files selected for the specific agent exist in that
 * agent's context — visible, searchable, suggestable, answerable.
 * Nothing else. Your Files is the only whole-library surface.
 *
 * The scope is derived server-side from the agent record + the graph
 * being run, never trusted from the client:
 * - ids in agent.documentIds (stamped at creation / save), plus
 * - ids in any rag node's config.documentIds, plus a single
 *   config.documentId / config.ragIndex that is a real document id, plus
 * - documents resolved from a rag node's knowledge-base pick.
 * Whole-library access exists ONLY when a rag step explicitly says
 * 'all' / 'default' (the builder's "All your files" choice). No
 * selection at all means NO files — never the whole library.
 *
 * Deleted documents: ids that no longer resolve to a live rag_documents
 * row owned by the user are dropped by loadAgentFiles, so a deleted
 * file can never be listed, counted, suggested from, or answered from.
 */
import { ObjectId, type Db } from 'mongodb'
import { resolveKbDocumentIds } from '@/lib/knowledge/store'
import { normalizeVersionSelector } from '@/lib/knowledge/types'

export type AgentFileScope =
  | { kind: 'selected'; documentIds: string[] }
  | { kind: 'all' }

type NodeLike = { type?: unknown; config?: Record<string, unknown> | null }
type AgentLike = {
  documentIds?: unknown
  workflow?: { nodes?: unknown } | null
  status?: unknown
  deployedWorkflow?: { nodes?: unknown } | null
  deployedDocumentIds?: unknown
} | null | undefined

function stringIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim())
    : []
}

function graphNodes(agent: AgentLike, graph?: { nodes?: unknown } | null): NodeLike[] {
  const nodes = graph?.nodes ?? agent?.workflow?.nodes
  return Array.isArray(nodes) ? (nodes as NodeLike[]) : []
}

/** Synchronous part of the scope (everything except KB resolution). */
export function agentFileScopeParts(
  agent: AgentLike,
  graph?: { nodes?: unknown } | null,
): { documentIds: string[]; explicitAll: boolean; kbScopes: Array<{ knowledgeBaseId: string; version: ReturnType<typeof normalizeVersionSelector> }> } {
  const nodes = graphNodes(agent, graph)
  // When the graph's rag steps carry a NON-EMPTY selection, the graph
  // is authoritative: a file removed in the builder must not stay
  // readable through a stale agent-level list. An EMPTY list is not a
  // selection — generation stamps documentIds: [] on rag steps nobody
  // picked files for, and treating that as authoritative shadowed a
  // real selection stored only on the agent record / deployed
  // snapshot, so the agent retrieved nothing. Empty graph list falls
  // back to the agent-level list; clearing a selection in the builder
  // also clears the agent-level list at save time (agents PATCH sync),
  // so a deliberate clear cannot resurrect through this fallback.
  const graphSelection = new Set<string>()
  for (const node of nodes) {
    if (node?.type !== 'rag') continue
    for (const id of stringIds((node.config ?? {}).documentIds)) graphSelection.add(id)
  }
  const ids = new Set<string>(
    graphSelection.size > 0 ? graphSelection : stringIds(agent?.documentIds),
  )
  let explicitAll = false
  const kbScopes: Array<{ knowledgeBaseId: string; version: ReturnType<typeof normalizeVersionSelector> }> = []
  for (const node of nodes) {
    if (node?.type !== 'rag') continue
    const config = (node.config ?? {}) as Record<string, unknown>
    for (const id of stringIds(config.documentIds)) ids.add(id)
    const single =
      typeof config.documentId === 'string' && config.documentId.trim()
        ? config.documentId.trim()
        : typeof config.ragIndex === 'string' && config.ragIndex.trim()
          ? config.ragIndex.trim()
          : ''
    if (single) {
      if (['all', 'default'].includes(single.toLowerCase())) explicitAll = true
      else ids.add(single)
    }
    const knowledgeBaseId =
      typeof config.knowledgeBaseId === 'string' && config.knowledgeBaseId.trim()
        ? config.knowledgeBaseId.trim()
        : ''
    if (knowledgeBaseId) {
      kbScopes.push({ knowledgeBaseId, version: normalizeVersionSelector(config.kbVersion) })
    }
  }
  return { documentIds: [...ids], explicitAll, kbScopes }
}

/**
 * Full scope for an agent run. `graph` is the graph actually being run
 * (draft in the sandbox, deployed snapshot live) — its rag steps are
 * the truth, not a stale draft on the agent record.
 */
export async function resolveAgentFileScope(
  db: Db,
  userId: string,
  agent: AgentLike,
  graph?: { nodes?: unknown } | null,
): Promise<AgentFileScope> {
  const parts = agentFileScopeParts(agent, graph)
  if (parts.explicitAll) return { kind: 'all' }
  const ids = new Set(parts.documentIds)
  for (const kb of parts.kbScopes) {
    const resolved = await resolveKbDocumentIds(userId, kb.knowledgeBaseId, kb.version)
    for (const id of resolved.documentIds) ids.add(id)
  }
  return { kind: 'selected', documentIds: [...ids] }
}

/**
 * The agent+graph a LIVE run of this agent serves: the deployed
 * snapshot (graph + deployedDocumentIds) for a published agent, the
 * draft otherwise — the same rule loadRunnableAgent applies. Helper
 * turns and orchestrated nodes used to resolve scope from the draft
 * record alone, so a helper whose selection lived only in its
 * deployed snapshot retrieved nothing when asked by another agent.
 */
export function effectiveAgentForScope(agent: AgentLike): {
  agent: AgentLike
  graph: { nodes?: unknown } | null
} {
  const deployedNodes = agent?.deployedWorkflow?.nodes
  if (agent?.status === 'active' && Array.isArray(deployedNodes) && deployedNodes.length > 0) {
    return {
      agent: {
        documentIds:
          agent && 'deployedDocumentIds' in agent
            ? agent.deployedDocumentIds
            : agent?.documentIds,
        workflow: agent?.deployedWorkflow,
      },
      graph: agent?.deployedWorkflow ?? null,
    }
  }
  return { agent, graph: agent?.workflow ?? null }
}

/** Scope for a live/helper run of this agent (deployed snapshot wins). */
export async function resolveEffectiveAgentFileScope(
  db: Db,
  userId: string,
  agent: AgentLike,
): Promise<AgentFileScope> {
  const effective = effectiveAgentForScope(agent)
  return resolveAgentFileScope(db, userId, effective.agent, effective.graph)
}

export type AgentFile = {
  id: string
  name: string
  chunks: number
  createdAt: unknown
}

/**
 * The agent's files that actually exist right now. Selected scope:
 * only selected ids that still resolve to a live document owned by
 * the user (deleted ids silently drop — they are gone, and showing
 * them would be a wrong claim). 'all' scope: the whole library,
 * because the user explicitly chose that for this agent.
 */
export async function loadAgentFiles(
  db: Db,
  userId: string,
  scope: AgentFileScope,
): Promise<AgentFile[]> {
  const filter: Record<string, unknown> = { userId }
  if (scope.kind === 'selected') {
    const objectIds = scope.documentIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id))
    if (objectIds.length === 0) return []
    filter._id = { $in: objectIds }
  }
  const docs = await db.collection('rag_documents').find(filter).sort({ createdAt: -1 }).limit(100).toArray()
  const files: AgentFile[] = []
  for (const doc of docs) {
    const id = String(doc._id)
    const chunks = await db.collection('rag_chunks').countDocuments({ userId, documentId: id })
    files.push({
      id,
      name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Untitled document',
      chunks,
      createdAt: doc.createdAt,
    })
  }
  return files
}

export { purgeDocumentsFromAgents } from './purgeDocuments'

/** Keep only ids that are live documents owned by the user. */
export async function verifyOwnedDocumentIds(
  db: Db,
  userId: string,
  documentIds: unknown,
): Promise<string[]> {
  const wanted = stringIds(documentIds)
  if (wanted.length === 0) return []
  const objectIds = wanted.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id))
  if (objectIds.length === 0) return []
  const rows = await db
    .collection('rag_documents')
    .find({ _id: { $in: objectIds }, userId }, { projection: { _id: 1 } })
    .toArray()
  const live = new Set(rows.map((row) => String(row._id)))
  return wanted.filter((id) => live.has(id))
}

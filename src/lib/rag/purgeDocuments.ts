/** Purge deleted document ids from every agent selection. Separate
 * module so knowledge/store can use it without an import cycle. */
import type { Db } from 'mongodb'

/**
 * Deleting a document purges it from every agent's selection
 * (agent.documentIds, deployedDocumentIds, and rag-step documentIds
 * in draft + deployed graphs), so no agent keeps pointing at a file
 * that no longer exists and no surface can list it as available.
 */
export async function purgeDocumentsFromAgents(
  db: Db,
  userId: string,
  documentIds: string[],
): Promise<number> {
  const dead = new Set(documentIds.filter((id) => typeof id === 'string' && id))
  if (dead.size === 0) return 0
  const agents = await db.collection('agents').find({ userId }).toArray()
  let changed = 0
  const cleanIds = (value: unknown): string[] | undefined =>
    Array.isArray(value)
      ? value.filter((id): id is string => typeof id === 'string' && !dead.has(id))
      : undefined
  const cleanGraph = (graph: unknown): unknown => {
    if (!graph || typeof graph !== 'object') return graph
    const g = graph as { nodes?: unknown }
    if (!Array.isArray(g.nodes)) return graph
    return {
      ...(graph as Record<string, unknown>),
      nodes: g.nodes.map((node) => {
        if (!node || typeof node !== 'object') return node
        const n = node as Record<string, unknown>
        if (n.type !== 'rag') return node
        const config = { ...((n.config ?? {}) as Record<string, unknown>) }
        const ids = cleanIds(config.documentIds)
        if (ids !== undefined) config.documentIds = ids
        if (typeof config.documentId === 'string' && dead.has(config.documentId)) delete config.documentId
        if (typeof config.ragIndex === 'string' && dead.has(config.ragIndex)) delete config.ragIndex
        return { ...n, config }
      }),
    }
  }
  for (const agent of agents) {
    const update: Record<string, unknown> = {}
    const documentIds = cleanIds(agent.documentIds)
    if (documentIds !== undefined && documentIds.length !== (agent.documentIds as unknown[]).length) {
      update.documentIds = documentIds
    }
    const deployedDocumentIds = cleanIds(agent.deployedDocumentIds)
    if (
      deployedDocumentIds !== undefined &&
      deployedDocumentIds.length !== (agent.deployedDocumentIds as unknown[]).length
    ) {
      update.deployedDocumentIds = deployedDocumentIds
    }
    const workflow = cleanGraph(agent.workflow)
    if (JSON.stringify(workflow) !== JSON.stringify(agent.workflow)) update.workflow = workflow
    const deployedWorkflow = cleanGraph(agent.deployedWorkflow)
    if (JSON.stringify(deployedWorkflow) !== JSON.stringify(agent.deployedWorkflow)) {
      update.deployedWorkflow = deployedWorkflow
    }
    if (Object.keys(update).length > 0) {
      update.updatedAt = new Date()
      await db.collection('agents').updateOne({ _id: agent._id, userId }, { $set: update })
      changed += 1
    }
  }
  return changed
}

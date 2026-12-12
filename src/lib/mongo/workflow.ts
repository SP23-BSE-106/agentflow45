// TypeScript types for the workflow graph stored inside an Agent document.

export type NodeType =
  | 'trigger'
  | 'llm'
  | 'rag'
  | 'api'
  | 'condition'
  | 'output'
  // Lane E (M19 / D4a): ghost types `tool` / `memory` removed — they were
  // in this union and in the create-wizard labels but had no palette,
  // panel, executor, or generator. The create-wizard labels in
  // src/app/dashboard/agents/create/page.tsx still list them (NODE_META
  // lines 118-119, NODE_TYPE_LABELS lines 176-177) and need the matching
  // removal at merge — that file is outside this lane's frozen set.
  // Multi-agent team node (Lane B): ask a teammate a question mid-run.
  // The behaviour lives in nodeRunner.ts (runAskNode); the registry
  // description is src/lib/nodes/descriptions/team.ts.
  | 'ask'
  // Registry core node types (item executor; see src/lib/workflow/itemExecutor.ts).
  // Descriptions for these live in the versioned node registry (Lane E);
  // the item executor dispatches on the type string and records the version
  // the node was created with.
  | 'set'
  | 'code'
  | 'if'
  | 'switch'
  | 'merge'
  | 'splitInBatches'
  | 'wait'
  | 'executeWorkflow'
  | 'errorTrigger'
  | 'formTrigger'
  | 'respondToWebhook'
  // Canonical HTTP node name (registry/builder: descriptions/core.ts).
  | 'httpRequest'
  // Alias of 'httpRequest', kept for workflows saved under the old name
  // (the union used to list only 'http'; the item executor and the string
  // dispatcher both run it). Never emit 'http' for new nodes.
  | 'http'
  | 'webhook'
  | 'schedule'
  | 'manual'
  // AF-005 (M1): the registry spellings of the manual entry trigger.
  // 'manualTrigger' is canonical (registry description + dedicated
  // executor); 'manual' stays in the union for workflows saved under
  // that name and resolves to it via the registry alias
  // (registerNodeAlias('manual', 'manualTrigger')). Never emit
  // 'manual' for new nodes.
  | 'manualTrigger'
  // AF-005 (M1): the entry point of a helper flow started by another
  // flow's Execute Workflow step. Registry description + the manual
  // pass-through executor (executeManualNode, Lane E M11 contract);
  // previously missing from this union even though it executed.
  | 'executeWorkflowTrigger'
  // AF-019: integration node types (AF-011/012). Registered in the
  // node registry with executors and descriptions, but never added to
  // this union — any typed graph containing one failed to compile.
  | 'gmail'
  | 'googleSheets'
  | 'googleDrive'
  | 'slack'

export type WorkflowNode = {
  id: string
  name: string
  type: NodeType
  description: string
  /** Optional extra config (e.g. system prompt, API URL, condition expression) */
  config?: Record<string, unknown>
  /** Canvas position, so a saved workflow reopens where the user left it. */
  position?: { x: number; y: number }
  /**
   * Registry version the node was created with (from `defaultVersion`).
   * The item executor resolves executors by (type, version); absent means 1.
   */
  version?: number
}

export type WorkflowEdge = {
  id: string
  source: string // node id
  target: string // node id
  label?: string
}

export type WorkflowGraph = {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  /**
   * Pinned output per node id. When a node has pin data the item executor
   * uses it instead of executing the node.
   */
  pinData?: Record<string, import('@/lib/nodes/items').WorkflowItem[]>
  /** Workflow-scoped variables, resolved into `$vars` and `{{ }}` templates. */
  variables?: Record<string, unknown>
  /** Agent id of the workflow to run when a node error is unhandled. */
  errorWorkflowId?: string
}

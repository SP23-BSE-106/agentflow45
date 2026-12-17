/**
 * Shared types for the multi-agent orchestration engine (implementation plan
 * Phase 5 + Phase 6).
 *
 * These describe the request/result contract and the per-node execution
 * context passed to every agent during a workflow run.
 */

import type { Agent } from '@/lib/mongo/agent'
import type { AgentMessage } from '@/lib/mongo/agentMessages'
import type { SharedContext } from '@/lib/mongo/sharedContexts'
import type { WorkflowNode } from '@/lib/mongo/workflow'
import type { AskedAgent } from '@/lib/workflow/agentCall'

export type OrchestrationMode = 'sequential' | 'parallel'

export type OrchestrationRequest = {
  /** Agent that owns the workflow graph to execute. */
  agentId: string
  /** Original user request. */
  input: string
  userId: string
  mode: OrchestrationMode
  /**
   * Resume an existing run instead of creating a new one. The caller must
   * have already checked the run belongs to the user and is resumable;
   * `orchestrate` re-executes from the checkpoint, skipping tasks that
   * already completed in that run.
   */
  existingRunId?: string
  /**
   * Retrieval breadth for RAG nodes (H18). Explicit request value wins;
   * when absent the saved workspace default applies, else 3. One source
   * of truth — parseTopK clamps it to 1..50, the same rule rag/query,
   * /api/execute and the RAG node all use.
   */
  topK?: number
}

export type OrchestrationResult = {
  runId: string
  status: 'completed' | 'failed' | 'paused' | 'cancelled'
  output?: unknown
  tasksCompleted: number
  tasksFailed: number
  messagesCreated: number
  durationMs: number
  /** Surfaced notes: key failover, critic verdicts, budget clamps. */
  warnings?: string[]
}

export type AgentExecutionContext = {
  workflowRunId: string
  /** The original user request that started the run. */
  originalInput: string
  /** Outputs keyed by the node id that produced them. */
  previousResults: Record<string, unknown>
  /** Shared run-level context readable/writable by every agent. */
  sharedContext: SharedContext
  /** Messages emitted so far in this run, newest last. */
  relevantMessages: AgentMessage[]
  /** Agent responsible for the current node. */
  agent: Agent | null
  /** Workflow node being executed. */
  node: WorkflowNode
}

export type NodeExecutionResult = {
  nodeId: string
  ok: boolean
  output?: unknown
  error?: string
  durationMs: number
  provider?: string | null
  model?: string | null
  /** True when the node was skipped by a condition branch (not a failure). */
  skipped?: boolean
  /** Messages emitted during this node's execution. */
  messages?: Array<Omit<AgentMessage, '_id' | 'userId' | 'workflowId' | 'workflowRunId' | 'createdAt'>>
  /** Real count of bus messages this execution created (when the
   * message objects themselves are not carried). */
  messagesCreated?: number
  /** Surfaced notes: key failover, no-key fallback, critic verdicts. */
  warnings?: string[]
  /** Connected agents: the agent an ask step asked, with the question. */
  askedAgent?: AskedAgent
  /** The dispatcher's step summary (names the asked agent + question). */
  summary?: string
}

export type ResolvedNode = {
  node: WorkflowNode
  agent: Agent | null
}

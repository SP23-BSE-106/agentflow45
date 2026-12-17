/**
 * Resume a run paused at a Wait node — the shared core behind both
 * resume entry points:
 *   - POST /api/executions/[id]/resume (owner-initiated, via the runs
 *     catch-all)
 *   - the triggers/check sweep, for time-based waits whose resume time
 *     has passed.
 *
 * The waiting row is deleted FIRST, so a resume runs once even if the
 * continuation fails. The continuation reuses the paused run's execution
 * id, so workflow_runs keeps one row for the whole run.
 *
 * Exception (Job 8): when the agent is paused, resumeWaitingExecution
 * throws PausedResumeError BEFORE deleting the row, so the held run
 * survives until the agent is started again.
 */

import { executeWorkflowItems, type ItemRunResult } from '@/lib/workflow/itemExecutor'
import { deleteWaitingExecution, type WaitingExecution } from '@/lib/execution/waitStore'
import { loadCredentialsForNodes } from '@/lib/credentials/store'
import { getDb } from '@/lib/mongo/mongo'
import { loadRunnableAgent } from '@/lib/workflow/runWorkflow'
import { resolveRunAgentKeys } from '@/lib/workflow/runKey'
import { PAUSED_MESSAGE } from '@/lib/agents/paused'
import type { AgentKey } from '@/lib/llm'
import type { Agent } from '@/lib/mongo/agent'
import type { WorkflowItem } from '@/lib/nodes/items'

/**
 * Thrown by resumeWaitingExecution when the waiting run's agent is
 * paused (Job 8 — pause holds waiting runs too). Carries the frozen
 * plain-words refusal and its 403 status, so callers can answer
 * honestly (sweep: skipped; manual resume: 403) instead of treating
 * the hold as a failure. Thrown BEFORE the waiting row is deleted,
 * so the held run survives for the next sweep after the agent is
 * started again.
 */
export class PausedResumeError extends Error {
  status = 403
  constructor() {
    super(PAUSED_MESSAGE)
    this.name = 'PausedResumeError'
  }
}

export async function resumeWaitingExecution(
  waiting: WaitingExecution,
  resumeItems?: WorkflowItem[],
): Promise<ItemRunResult> {
  // FFU A-M1: a resumed run is a second run entry point — it re-loads
  // the agent fresh from the DB by waiting.workflowId (the agent id) +
  // waiting.userId and resolves the run key with the same shared helper
  // the fresh-run path uses (no caller key exists at resume time), so
  // the post-resume LLM nodes see the agent-level model fallback and
  // the run's key instead of falling back to env-only. The agent is
  // loaded fresh, never read from the waiting row: it may have been
  // edited between pause and resume, and a decrypted key must never be
  // persisted in waiting_executions.
  //
  // Fail soft: an empty or invalid workflowId, or an agent that is
  // gone, resumes exactly as today (no agent/key) rather than failing
  // the resume. This lookup runs BEFORE the waiting row is deleted, so
  // a key-resolution failure (an undecryptable agent-saved key fails
  // with the same 502 a fresh run gives) leaves the row in place for a
  // retry instead of losing the paused run.
  //
  // Pause holds waiting runs too (Job 8, R1/R2): when loadRunnableAgent
  // refuses the agent as paused ({ error: PAUSED_MESSAGE, status: 403 })
  // the resume STOPS here with a PausedResumeError — before the row is
  // deleted, so the held run is not lost. Any other load failure keeps
  // the fail-soft behaviour above.
  let agent: Agent | null = null
  let agentKey: AgentKey | undefined
  let agentKeys: AgentKey[] = []
  // Fresh dead-key set per resumed run (FFU B-M6/D-F9): the set does
  // not survive a pause, by design — a resumed run fails over from a
  // clean slate, and a BYOK-only run resumes on stored/agent/env keys
  // or fails honestly (BYOK is not recovered at resume time).
  const deadKeys = new Set<string>()
  if (typeof waiting.workflowId === 'string' && waiting.workflowId.trim()) {
    const db = await getDb()
    const loaded = await loadRunnableAgent(db, waiting.userId, waiting.workflowId)
    if ('error' in loaded) {
      if (loaded.error === PAUSED_MESSAGE && loaded.status === 403) {
        throw new PausedResumeError()
      }
    } else {
      agent = loaded.agent as unknown as Agent
      agentKeys = await resolveRunAgentKeys(db, waiting.userId, agent)
      agentKey = agentKeys[0]
    }
  }
  // Atomic claim: the delete is the lock. A concurrent resume (sweep +
  // manual) that loses it must not execute the continuation twice.
  const claimed = await deleteWaitingExecution(waiting.executionId)
  if (!claimed) {
    throw Object.assign(
      new Error('That waiting run was already resumed.'),
      { status: 409 },
    )
  }
  return executeWorkflowItems(waiting.state.graph, waiting.state.items, {
    userId: waiting.userId,
    workflowId: waiting.workflowId || undefined,
    vars: waiting.state.vars,
    // The loaded agent + resolved key list ride along, so the item
    // executor's legacy LLM nodes see the agent-level `model` fallback
    // and the run keys (the O4(a) repair's contract, now honoured on
    // the resume path too, with failover across the list). When the
    // agent could not be loaded, these stay absent and the resume
    // behaves exactly as before.
    ...(agent ? { agent, agentKey, agentKeys, deadKeys } : {}),
    // Lane SDA-B (M6): a resumed run is a second run entry point — its
    // HTTP/API nodes get the same resolved credentials as a fresh run,
    // looked up for the waiting run's owner. Without this every
    // credential ref in a resumed run would fail as "not resolved".
    credentials: await loadCredentialsForNodes(waiting.userId, waiting.state.graph.nodes),
    resume: {
      executionId: waiting.executionId,
      nodeId: waiting.nodeId,
      items: waiting.state.items,
      nodeResults: waiting.state.nodeResults,
      resumeItems,
    },
  })
}

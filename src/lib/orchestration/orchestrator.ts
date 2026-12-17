/**
 * Multi-agent orchestrator engine (implementation plan Phase 5 + Phase 6).
 *
 * Responsible for executing a workflow graph as a set of cooperating agents.
 * Supports two modes:
 *   - sequential: nodes execute one after another in topological order.
 *   - parallel: independent branches run concurrently with bounded
 *     concurrency; aggregator nodes wait for all their dependencies.
 * Connected agents are a step inside one agent's graph (Ask another
 * agent), executed by the node runner — not a run mode here.
 *
 * Modules it composes:
 *   - taskManager         — task lifecycle (pending → running → completed/failed)
 *   - messageBus          — structured agent-to-agent messages
 *   - contextManager      — shared run context (intermediate results, decisions)
 *   - dependencyResolver  — topological order + cycle detection
 *   - scheduler           — bounded-concurrency parallel execution
 */

import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'
import { getExecutionBudget } from '@/lib/permissions'

import { completeTask, createTask, failTask, updateTaskStatus } from './taskManager'
import { createMessage } from './messageBus'
import { getSharedContext, updateSharedContext } from './contextManager'
import { topologicalSort } from './dependencyResolver'
import { scheduleParallel, type SchedulerConfig } from './scheduler'
import {
  decideRecovery,
  DEFAULT_RETRY_POLICY,
  evaluateAndReviseOutput,
  findCriticAgent,
} from './evaluator'
import { chooseBranchEdge } from '@/lib/workflow/branching'
import {
  collectDownstreamIds,
  evaluateCondition,
} from '@/lib/workflow/condition'
import { resolveNodeAgents, referencedAgentIds } from './resolveNodes'
import { resolveRunAgentKey, resolveRunAgentKeys } from './resolveTeammate'
import type { AgentKey } from '@/lib/llm'
import { isAgentPaused } from '@/lib/agents/paused'
import { runWorkflowNode, type RunContext } from '@/lib/workflow/nodeRunner'
import { NO_DOCUMENTS_MESSAGE, NO_RELEVANT_DOCUMENTS_MESSAGE } from '@/lib/rag/grounding'
import { noKeyFallbackForFailedStep } from '@/lib/workflow/agentCall'
import { recordCheckpoint } from '@/lib/execution/checkpoints'
import { toStoredSteps, type StepLike, type StoredStep } from '@/lib/mongo/workflowRun'
import { parseTopK, resolveTopK } from '@/lib/rag/grounding'
import { resolveEffectiveAgentFileScope, type AgentFileScope } from '@/lib/rag/agentFileScope'
// Renamed on import: this file also has a local `skippedNodeIds` Set (the
// sequential loop's prune list). The function computes the same set from
// recorded Condition outcomes; the parallel branch uses it.
import { skippedNodeIds as skippedBranchNodeIds } from '@/lib/workflow/branching'
import type {
  AgentExecutionContext,
  NodeExecutionResult,
  OrchestrationRequest,
  OrchestrationResult,
  ResolvedNode,
} from './types'
import type { Agent } from '@/lib/mongo/agent'
import type { AgentTask } from '@/lib/mongo/agentTasks'
import type { WorkflowGraph, WorkflowNode } from '@/lib/mongo/workflow'

/** Route-safe run budget: runs execute inside a 60s route limit. */
const ROUTE_SAFE_BUDGET_MS = 50_000

/**
 * Default scheduler configuration for parallel runs.
 */
const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  maxConcurrentTasks: 5,
  maxRunDurationMs: ROUTE_SAFE_BUDGET_MS, // clamped under the 60s route cap
  maxMessagesPerRun: 500,
}

/**
 * Run-step-summary (Lane C): turn orchestrator execution data into
 * StoredStep-shaped rows (Lane A's shape/bounds/scrubbing in
 * src/lib/mongo/workflowRun.ts). The orchestrator never executes nodes
 * itself — every mode already produces per-node results — so these
 * helpers only MAP data that exists; they never invent a step. Recording
 * is best-effort throughout: a steps write must never stop a run.
 */

/** Trimmed text form of a node output for a step summary. */
function stepSummaryText(output: unknown): string {
  if (typeof output === 'string') return output
  if (output === null || output === undefined) return ''
  try {
    return JSON.stringify(output) ?? String(output)
  } catch {
    return String(output)
  }
}

/** Duration of a stored agent task row, from its timing fields (0 when unknown). */
function taskRowDurationMs(task: unknown): number {
  const t = (task ?? {}) as {
    startedAt?: unknown
    completedAt?: unknown
    createdAt?: unknown
    updatedAt?: unknown
  }
  const span = (a: unknown, b: unknown): number | null => {
    if (a instanceof Date && b instanceof Date) return Math.max(0, b.getTime() - a.getTime())
    return null
  }
  return span(t.startedAt, t.completedAt) ?? span(t.createdAt, t.updatedAt) ?? 0
}

/**
 * Map one node execution result to a step. A branch-skipped or
 * dependency-blocked result is 'skipped', never 'failed'; a failed step
 * carries its error as both summary and error so the run record says why.
 */
function nodeResultToStep(
  node: { id: string; name: string; type: string },
  result: NodeExecutionResult,
): StepLike {
  const skipped =
    result.skipped === true ||
    result.error === 'skipped' ||
    result.error === 'dependency_failed' ||
    result.error === 'cancelled'
  const step: StepLike = {
    nodeId: node.id,
    name: node.name,
    type: node.type,
    status: skipped ? 'skipped' : result.ok ? 'ok' : 'failed',
    ...(result.askedAgent ? { askedAgent: result.askedAgent } : {}),
    summary: result.summary && result.ok && result.askedAgent
      ? result.summary
      : skipped
      ? result.error === 'dependency_failed'
        ? 'Skipped: a dependency failed or was skipped.'
        : 'Skipped: the condition branch was not taken.'
      : result.ok
        ? stepSummaryText(result.output)
        : stepSummaryText(result.output) || (result.error ?? ''),
    durationMs: result.durationMs ?? 0,
  }
  if (!skipped && !result.ok && result.error) step.error = result.error
  return step
}

/**
 * Refresh the stored step for one re-executed node (task retry): the
 * existing stored steps are kept, the retried node's step is replaced
 * (or appended when the run predates step storage). Best-effort.
 */
async function refreshRetriedNodeStep(args: {
  db: Awaited<ReturnType<typeof getDb>>
  userId: string
  runId: string
  node: { id: string; name: string; type: string }
  result: NodeExecutionResult
  /** Run keys, for exact-secret scrubbing (SEC1-F1): without them a retried
   * node's provider-echoed key would only meet the generic key-shape
   * regexes. Never stored. */
  secrets?: ReadonlyArray<string | undefined>
}): Promise<void> {
  try {
    const run = (await args.db.collection('workflow_runs').findOne({
      _id: new ObjectId(args.runId),
      userId: args.userId,
    })) as unknown as { steps?: unknown } | null
    const existing: StepLike[] = Array.isArray(run?.steps) ? (run.steps as StepLike[]) : []
    const next = nodeResultToStep(args.node, args.result)
    const idx = existing.findIndex(
      (s) => s !== null && typeof s === 'object' && (s as StepLike).nodeId === args.node.id,
    )
    const merged =
      idx >= 0
        ? [...existing.slice(0, idx), next, ...existing.slice(idx + 1)]
        : [...existing, next]
    await args.db.collection('workflow_runs').updateOne(
      { _id: new ObjectId(args.runId), userId: args.userId },
      { $set: { steps: toStoredSteps(merged, args.secrets) } },
    )
  } catch {
    // Recording must never stop a run.
  }
}

/**
 * Execute one workflow run.
 *
 * Steps:
 *   1. Load the agent and its workflow graph (validate ownership).
 *   2. Create a workflow run record.
 *   3. Resolve each node to its agent, topologically sort (cycle check).
 *   4. Sequential mode: execute nodes one at a time in topological order.
 *   5. Parallel mode: create all tasks up front, then run them through the
 *      bounded-concurrency scheduler.
 *   6. Return the orchestration result.
 */
export async function orchestrate(request: OrchestrationRequest): Promise<OrchestrationResult> {
  const { agentId, input, userId, mode, existingRunId } = request
  const startedAt = Date.now()

  const db = await getDb()

  // ── 1. Load agent and workflow ───────────────────────────────────────
  const agent = (await db.collection('agents').findOne({
    _id: new ObjectId(agentId),
    userId,
  })) as unknown as Agent
  if (!agent) {
    throw Object.assign(new Error('Agent not found'), { status: 404 })
  }
  if (isAgentPaused(agent)) {
    throw Object.assign(
      new Error(`${agent.name} is paused and cannot run.`),
      { status: 403 },
    )
  }

  // A resumed run keeps its own stored graph; a fresh run uses the agent's.
  let existingRun: Record<string, unknown> | null = null
  if (existingRunId) {
    existingRun = (await db.collection('workflow_runs').findOne({
      _id: new ObjectId(existingRunId),
      userId,
    })) as unknown as Record<string, unknown> | null
    if (!existingRun) throw Object.assign(new Error('Run not found'), { status: 404 })
  }

  // Deployed snapshot wins for a published agent — the same rule
  // runWorkflow applies — never the unpublished draft. A resumed run
  // keeps its own stored graph.
  const deployedGraph =
    agent.status === 'active' &&
    Array.isArray(agent.deployedWorkflow?.nodes) &&
    agent.deployedWorkflow.nodes.length > 0
      ? (agent.deployedWorkflow as WorkflowGraph)
      : null
  const graph: WorkflowGraph | null =
    (existingRun?.workflow as WorkflowGraph | null) ?? deployedGraph ?? agent.workflow ?? null
  if (!graph || !graph.nodes || graph.nodes.length === 0) {
    throw Object.assign(new Error('Agent has no executable workflow graph'), {
      status: 400,
    })
  }
  const rawBudget = await getExecutionBudget(userId)
  // Synchronous route cap is 60s: clamp the effective budget to 50s so
  // the run ends honestly instead of being killed mid-flight.
  const budget = {
    ...rawBudget,
    maxRunDurationMs: Math.min(rawBudget.maxRunDurationMs, ROUTE_SAFE_BUDGET_MS),
  }
  const runWarnings: string[] = []
  if (rawBudget.maxRunDurationMs > ROUTE_SAFE_BUDGET_MS) {
    runWarnings.push(
      `Time budget clamped to ${ROUTE_SAFE_BUDGET_MS / 1000}s: runs execute inside a 60s route limit, so a longer budget cannot be honoured.`,
    )
  }
  if (graph.nodes.length > budget.maxTasksPerRun) {
    throw Object.assign(
      new Error(
        `Workflow exceeds the maximum of ${budget.maxTasksPerRun} tasks per run`,
      ),
      { status: 400 },
    )
  }

  // H18: one topK source of truth. Explicit request value wins, else the
  // saved workspace default, else 3 — parseTopK clamps to 1..50, the same
  // rule rag/query, /api/execute and the RAG node all use. The old
  // hardcoded topK: 3 in runNodeExecution ignored the saved setting, so
  // orchestrated runs retrieved 3 while Execute retrieved up to 50.
  // Resumed runs re-enter through orchestrate(), so they resolve the same way.
  const workspaceSettings = await db.collection('workspace_settings').findOne({ userId })
  const effectiveTopK = resolveTopK(request.topK, workspaceSettings?.defaults?.topK)

  // ── Find a critic / fact-checker agent for quality evaluation (Phase 9) ──
  // Query by role instead of loading the whole collection: the critic is the
  // first agent whose stored role is 'critic' or 'fact_checker'. A critic
  // agent can only be found because POST/PATCH now actually write `role`
  // (P1-1). When there is none, evaluation still runs — on the built-in
  // default critic (the evaluator's own system prompt, no agent row
  // needed). A run with no critic agent must never look as if it passed
  // criticism by skipping evaluation silently.
  const critic = await findCriticAgent(userId, agentId)

  // B-M1/B-M5: ONE candidate list + ONE dead-key set for the whole
  // orchestrated run, shared across every step (sequential
  // plan + turns, critic, retries, node executions). The orchestrator
  // has no caller/BYOK key (known gap — /api/orchestrate accepts none),
  // so the list starts from the run's first stored/agent key. A
  // resolution failure here is not fatal: the per-node paths resolve
  // their own list and the env chain still runs.
  // Every helper resolves its own chain at its turn (its agent's key
  // first, then the owner's other saved keys — Round 10 failover).
  // Only the dead-key set is shared across the run.
  const runDeadKeys = new Set<string>()
  const runKeys = { deadKeys: runDeadKeys }

  // ── 2. Create the workflow run (or reuse the resumed one) ────────────
  const now = new Date()
  let runResult: { insertedId: ObjectId }
  if (existingRun) {
    runResult = { insertedId: existingRun._id as ObjectId }
    await db.collection('workflow_runs').updateOne(
      { _id: new ObjectId(existingRunId!), userId },
      { $set: { status: 'running', updatedAt: now }, $unset: { finishedAt: '' } },
    )
  } else {
    runResult = await db.collection('workflow_runs').insertOne({
      userId,
      agentId,
      workflow: graph,
      input: { text: input },
      status: 'running' as const,
      mode,
      startedAt: now,
      createdAt: now,
      metadata: { mode },
      // Run-step-summary (Lane C): no step has executed yet; the
      // finalise block overwrites this with the executed steps.
      steps: [],
    })
  }
  const runId = String(runResult.insertedId)

  // Run-step-summary (Lane C): per-step results accumulated as nodes
  // execute, stored on the run row at finalise (and at pause/fail
  // exits). Same StoredStep shape/bounds/scrubbing as Lane A.
  const runSteps: StepLike[] = []
  const runSecrets: string[] = []

  // ── 3. Resolve nodes to agents and validate graph ────────────────────
  // resolveNodes loads every agent a node config names and checks ownership;
  // a reference to an agent that does not exist or is not yours fails the
  // run honestly instead of silently running it as the owner agent.
  const failRunRow = async (error: unknown): Promise<void> => {
    const message = error instanceof Error ? error.message : String(error)
    await db
      .collection('workflow_runs')
      .updateOne(
        // A cancel that landed first stands — never overwrite it.
        { _id: runResult.insertedId, userId, status: { $ne: 'cancelled' } },
        {
          $set: {
            status: 'failed',
            steps: runSteps.length ? toStoredSteps(runSteps, runSecrets) : [],
            output: { error: message },
            error: message,
            finishedAt: new Date(),
            durationMs: Date.now() - startedAt,
          },
        },
      )
      .catch(() => undefined)
  }
  let resolved: ResolvedNode[]
  try {
    resolved = await resolveNodes(db, userId, graph.nodes, agent)
    // Paused helpers refuse by name in every mode — not only the lead.
    for (const { node, agent: nodeAgent } of resolved) {
      if (
        nodeAgent &&
        isAgentPaused(nodeAgent) &&
        ['llm', 'ask', 'executeWorkflow', 'rag'].includes(node.type)
      ) {
        throw Object.assign(
          new Error(
            `${nodeAgent.name} is paused and cannot run the "${node.name}" step. Start it again before running this agent.`,
          ),
          { status: 403 },
        )
      }
    }
  } catch (error) {
    await failRunRow(error)
    throw error
  }
  let orderedIds: string[]
  try {
    orderedIds = topologicalSort(graph.nodes, graph.edges || [])
  } catch (error) {
    await failRunRow(error)
    throw Object.assign(
      error instanceof Error ? error : new Error(String(error)),
      { status: 400 },
    )
  }

  // ── 4. Shared context for this run ──────────────────────────────────
  const sharedContext = await getSharedContext(userId, runId)
  await updateSharedContext(userId, runId, { originalInput: input })
  const isCancelled = async () =>
    Boolean(
      await db.collection('workflow_runs').findOne({
        _id: runResult.insertedId,
        userId,
        status: 'cancelled',
      }),
    )

  // ── 5. Execute nodes ────────────────────────────────────────────────
  const previousResults: Record<string, unknown> = {}
  // Outcomes of Condition nodes so far ('true'/'false'); downstream nodes
  // on the unchosen branch are skipped, in every mode.
  const conditionOutcomes = new Map<string, 'true' | 'false'>()
  let tasksCompleted = 0
  let tasksFailed = 0
  let tasksSkipped = 0
  let messagesCreated = 0
  let finalOutput: unknown = null
  // Nodes pruned by a Condition branch that was not taken. They are never
  // executed and never counted as failures.
  const skippedNodeIds = new Set<string>()
  // Expected completions: the graph size; skipped branch nodes do not
  // count at all.
  let expectedCompletions = orderedIds.length

  try {
  if (mode === 'parallel') {
    const result = await executeParallel(
      userId,
      runId,
      resolved,
      orderedIds,
      graph.edges || [],
      input,
      previousResults,
      sharedContext,
      budget,
      () =>
        db.collection('agent_messages').countDocuments({ userId, workflowRunId: runId }),
      isCancelled,
      conditionOutcomes,
      effectiveTopK,
      runKeys,
      // AF-013/014: a resumed parallel run reuses the task rows the
      // first entry created instead of creating duplicates.
      existingRun != null,
      // R1 (A9): the critic found above, so parallel branches are
      // evaluated like sequential nodes (null = built-in default).
      critic,
    )
    tasksCompleted = result.completed
    tasksFailed = result.failed
    messagesCreated = result.messagesCreated
    finalOutput = result.finalOutput
    runSteps.push(...result.steps)
    if (result.warnings?.length) runWarnings.push(...result.warnings)
    expectedCompletions = orderedIds.length - skippedBranchNodeIds(graph.nodes, graph.edges || [], conditionOutcomes).size
  } else {
    // Sequential mode (Phase 6) with evaluation + recovery (Phase 9 + 10).
    const sequentialRunContext: RunContext = {}
    for (const nodeId of orderedIds) {
      if (await isCancelled()) {
        finalOutput = { error: 'Run cancelled. Steps that already finished keep their results; no further steps ran.' }
        break
      }
      if (Date.now() - startedAt >= budget.maxRunDurationMs) {
        finalOutput = {
          error:
            `This run took too long and was stopped at the ${Math.round(budget.maxRunDurationMs / 1000)}-second limit for one run, before every step finished. ` +
            'Split the agent into smaller agents, or reduce the number of steps, then run it again. The work from the finished steps is saved on this run.',
        }
        break
      }
      const currentMessageCount = await db.collection('agent_messages').countDocuments({
        userId,
        workflowRunId: runId,
      })
      if (currentMessageCount >= budget.maxMessagesPerRun) {
        finalOutput = {
          error:
            `This run was stopped after ${budget.maxMessagesPerRun} messages between its agents, before every step finished. ` +
            'Split the agent into smaller agents, or reduce the number of steps, then run it again. The work from the finished steps is saved on this run.',
        }
        break
      }
      const resolvedNode = resolved.find((r) => r.node.id === nodeId)
      if (!resolvedNode) continue

      // Pruned by an earlier Condition branch — never executed.
      // (The parallel branch uses skippedBranchNodeIds() instead; same
      // outcome, computed from conditionOutcomes.)
      if (skippedNodeIds.has(nodeId)) {
        tasksSkipped += 1
        continue
      }

      // ── Skip already-completed tasks (resume after a pause) ──
      // Resume keys on nodeId (stored on new task rows); title is only
      // a fallback for rows created before nodeId existed, and only
      // when exactly one node carries that title.
      const existingTask = await (async () => {
        const byNode = await db
          .collection('agent_tasks')
          .find({ userId, workflowRunId: runId, nodeId })
          .sort({ createdAt: -1 })
          .limit(1)
          .toArray()
          .then((rows) => rows[0])
        if (byNode) return byNode
        const sameTitle = graph.nodes.filter((n) => n.name === resolvedNode.node.name)
        if (sameTitle.length !== 1) return undefined
        return db
          .collection('agent_tasks')
          .find({ userId, workflowRunId: runId, title: resolvedNode.node.name })
          .sort({ createdAt: -1 })
          .limit(1)
          .toArray()
          .then((rows) => rows[0])
      })()

      if (existingTask && existingTask.status === 'completed') {
        previousResults[nodeId] = existingTask.output
        finalOutput = existingTask.output
        tasksCompleted += 1
        // Run-step-summary (Lane C): a resumed run re-records the reused
        // task as a step (duration from the original task row) so the
        // resumed run's record holds ALL its steps, not just the new ones.
        runSteps.push({
          nodeId,
          name: resolvedNode.node.name,
          type: resolvedNode.node.type,
          status: 'ok',
          summary: stepSummaryText(existingTask.output),
          durationMs: taskRowDurationMs(existingTask),
        })
        // AF-013/014: the reused step's after-state, so the checkpoint
        // log shows the output was reused, not re-executed.
        await recordCheckpoint({
          runId,
          userId,
          nodeId,
          nodeName: resolvedNode.node.name,
          phase: 'after',
          status: 'ok',
          reused: true,
          output: existingTask.output,
        })
        continue
      }

      // ── Condition branch: real branching, same comparator as /api/execute ──
      // The state is the last output so far (or the original input for the
      // first node). The branch taken follows the edge labelled "true" or
      // "false"; nodes reachable only from the other edges are skipped.
      if (resolvedNode.node.type === 'condition') {
        const stepStartedAt = Date.now()
        // AF-013/014: the condition step's before-state (the after-state
        // is recorded below, on both the ok and the failed paths).
        await recordCheckpoint({
          runId,
          userId,
          nodeId,
          nodeName: resolvedNode.node.name,
          phase: 'before',
          status: 'started',
        })
        const stateText =
          finalOutput == null
            ? input
            : typeof finalOutput === 'string'
              ? finalOutput
              : (JSON.stringify(finalOutput) ?? input)
        let branch: boolean
        try {
          branch = evaluateCondition(resolvedNode.node.config, stateText)
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'Invalid condition.'
          runSteps.push({
            nodeId,
            name: resolvedNode.node.name,
            type: 'condition',
            status: 'failed',
            summary: reason,
            durationMs: Date.now() - stepStartedAt,
            error: reason,
          })
          tasksFailed += 1
          finalOutput = {
            error: reason,
            failedNode: nodeId,
          }
          // AF-013/014: the failed condition's after-state.
          await recordCheckpoint({
            runId,
            userId,
            nodeId,
            nodeName: resolvedNode.node.name,
            phase: 'after',
            status: 'failed',
            error: reason,
          })
          break
        }
        const branchText = branch ? 'true' : 'false'
        const conditionTask = await createTask({
          userId,
          workflowRunId: runId,
          agentId: resolvedNode.agent?._id ?? 'system',
          nodeId,
          title: resolvedNode.node.name,
          description: resolvedNode.node.description || '',
          input: previousResults,
          dependsOnTaskIds: [],
          maxRetries: 0,
        })
        await completeTask(String(conditionTask._id), userId, runId, branchText)
        await createMessage({
          userId,
          workflowId: runId,
          workflowRunId: runId,
          fromAgentId: resolvedNode.agent?._id ?? 'system',
          toAgentId: undefined,
          taskId: String(conditionTask._id),
          type: 'result',
          text: `Condition evaluated to ${branch}.`,
          payload: { nodeId, branch: branchText },
          priority: 'normal',
        })
        previousResults[nodeId] = branchText
        finalOutput = branchText
        // Record the outcome where it is decided: the post-execution block
        // below never sees a Condition node (they `continue` here), so it
        // cannot populate this map — and TypeScript rightly rejects the
        // comparison there as unreachable.
        conditionOutcomes.set(nodeId, branchText)
        tasksCompleted += 1
        messagesCreated += 1
        runSteps.push({
          nodeId,
          name: resolvedNode.node.name,
          type: 'condition',
          status: 'ok',
          summary: `Condition evaluated to ${branch}.`,
          durationMs: Date.now() - stepStartedAt,
        })
        // AF-013/014: the condition step's after-state.
        await recordCheckpoint({
          runId,
          userId,
          nodeId,
          nodeName: resolvedNode.node.name,
          phase: 'after',
          status: 'ok',
          output: branchText,
        })
        await updateSharedContext(userId, runId, {
          intermediateResults: { [nodeId]: branchText },
        })
        const outgoing = (graph.edges || []).filter((edge) => edge.source === nodeId)
        if (outgoing.length > 1) {
          const chosen = chooseBranchEdge(outgoing, branch)
          const kept = chosen
            ? collectDownstreamIds(graph.edges || [], [chosen.target])
            : new Set<string>()
          for (const edge of outgoing) {
            if (chosen && edge.target === chosen.target) continue
            for (const id of collectDownstreamIds(graph.edges || [], [edge.target])) {
              if (!kept.has(id)) skippedNodeIds.add(id)
            }
          }
        }
        continue
      }

      // ── Execute the node (returns taskId for retry/recovery) ─────────
      // AF-013/014: persist the step's before-state, then its
      // after-state once it returns, so a worker that dies mid-step
      // leaves a started-but-unfinished checkpoint behind.
      await recordCheckpoint({
        runId,
        userId,
        nodeId,
        nodeName: resolvedNode.node.name,
        phase: 'before',
        status: 'started',
      })
      const { taskId, result: nodeResult } = await executeTaskBodyWithId(
        userId,
        runId,
        resolvedNode,
        input,
        previousResults,
        sharedContext,
        effectiveTopK,
        runKeys,
        {
          runContext: sequentialRunContext,
          downstreamAsksAgent: (() => {
            const seen = new Set<string>()
            const walk = (graph.edges || [])
              .filter((e) => e.source === nodeId)
              .map((e) => e.target)
            while (walk.length > 0) {
              const id = walk.shift()!
              if (seen.has(id)) continue
              seen.add(id)
              const target = graph.nodes.find((n) => n.id === id)
              if (!target) continue
              if (target.type === 'executeWorkflow' || target.type === 'ask') return true
              for (const e of graph.edges || []) if (e.source === id) walk.push(e.target)
            }
            return false
          })(),
        },
      )
      await recordCheckpoint({
        runId,
        userId,
        nodeId,
        nodeName: resolvedNode.node.name,
        phase: 'after',
        status: nodeResult.ok ? 'ok' : 'failed',
        ...(nodeResult.error ? { error: nodeResult.error } : {}),
        output: nodeResult.output,
      })

      previousResults[nodeId] = nodeResult.output
      messagesCreated += nodeResult.messagesCreated ?? nodeResult.messages?.length ?? 0

      // Run-step-summary (Lane C): one step per executed node. The object
      // is mutated below when a critic revision or a recovery retry
      // replaces the node's output, so the stored step says what the node
      // finally produced.
      const runStep: StepLike = nodeResultToStep(resolvedNode.node, nodeResult)
      runSteps.push(runStep)
      if (nodeResult.warnings?.length) runWarnings.push(...nodeResult.warnings)

      if (nodeResult.ok) {
        // ── Critic evaluation (Phase 9, R1) ─────────────────────────
        // Every generated output is evaluated — with the stored critic
        // agent when one exists, else the built-in default critic (no
        // opt-in, no agent row needed). Only content-producing nodes
        // are judged (llm / ask / executeWorkflow): trigger, condition
        // and output nodes pass data through and have nothing to
        // criticise. A skipped node passes data through too — its
        // output is the input echo, not generated content, so it is
        // never evaluated. The skip rides on NodeExecutionResult.skipped
        // (carried from the dispatcher's status by runNodeExecution).
        // The loop (evaluate → revise → re-evaluate, up to
        // MAX_REVIEW_CYCLES) lives in evaluateAndReviseOutput; an
        // inconclusive evaluation (the critic produced no verdict)
        // accepts the output instead of failing it.
        const isContentNode =
          resolvedNode.node.type === 'llm' ||
          resolvedNode.node.type === 'ask' ||
          resolvedNode.node.type === 'executeWorkflow'
        const outputText =
          nodeResult.output === undefined || nodeResult.output === null
            ? ''
            : String(nodeResult.output)
        if (isContentNode && nodeResult.skipped !== true && outputText.trim() !== '') {
          // Groundedness is judged against real retrieved text: the
          // outputs of already-executed RAG nodes in this run (their
          // state IS the retrieved chunk text). No document names are
          // known on this path, so the deterministic citation check
          // does not apply here — the prompt-level score does.
          const retrievedSources = resolved
            .filter((r) => r.node.type === 'rag')
            .map((r) => previousResults[r.node.id])
            .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
            .map((text) => ({ text, similarity: 0, documentName: null as string | null }))
          const review = await evaluateAndReviseOutput({
            userId,
            workflowRunId: runId,
            taskId,
            critic,
            output: nodeResult.output,
            originalInput: input,
            ...(retrievedSources.length > 0 ? { sources: retrievedSources } : {}),
            agent: resolvedNode.agent,
            previousResults,
            keyOptions: { deadKeys: runDeadKeys },
            onEvaluated: () => {
              messagesCreated += 1
            },
            onRevised: async (revisedOutput) => {
              previousResults[nodeId] = revisedOutput
              messagesCreated += 1
              await updateSharedContext(userId, runId, {
                intermediateResults: { [nodeId]: revisedOutput },
              })
            },
          })

          if (review.warnings?.length) runWarnings.push(...review.warnings)
          if (!review.accepted) {
            // A revision attempt itself failed: count it and report
            // its error (the exhausted-cycles case below overwrites
            // only when nothing has been counted yet, as before).
            if (review.error !== 'Review cycles exhausted') {
              tasksFailed += 1
              finalOutput = {
                error: review.error,
                failedNode: nodeId,
                evaluation: { passed: false, scores: review.evaluation?.scores },
              }
            }
            if (tasksFailed === 0) {
              tasksFailed += 1
              finalOutput = {
                error: 'Review cycles exhausted',
                failedNode: nodeId,
                evaluation: review.evaluation
                  ? { passed: false, scores: review.evaluation.scores }
                  : undefined,
              }
            }
            // The node failed review: the stored step says so, with the
            // reason, instead of keeping the pre-review 'ok'.
            runStep.status = 'failed'
            runStep.error =
              typeof finalOutput === 'object' && finalOutput !== null
                ? String((finalOutput as Record<string, unknown>).error ?? 'Review cycles exhausted')
                : 'Review cycles exhausted'
            runStep.summary = runStep.error
            break
          }

          finalOutput = review.output
          runStep.summary = stepSummaryText(review.output)
          tasksCompleted += 1
          await updateSharedContext(userId, runId, {
            intermediateResults: { [nodeId]: review.output },
          })
          continue
        }

        tasksCompleted += 1
        await updateSharedContext(userId, runId, {
          intermediateResults: { [nodeId]: nodeResult.output },
        })
        finalOutput = nodeResult.output
      } else {
        // ── Failure recovery (Phase 10, R2) ─────────────────────────
        // The retry is a LOOP up to the single policy cap
        // (DEFAULT_RETRY_POLICY.maxRetries = 2), not one attempt: each
        // iteration re-reads the stored retryCount
        // (retryTaskWithFeedback increments it) and re-asks
        // decideRecovery, so a transient error retries until it
        // succeeds or the cap stops it, and a non-retryable error
        // stops at once. A retried output is re-evaluated by the
        // critic before the node counts as complete (R1: retried
        // outputs skip re-evaluation no more).
        const fallbackAgentId =
          resolvedNode.agent?.fallbackAgentId ??
          (typeof resolvedNode.node.config?.fallbackAgentId === 'string'
            ? resolvedNode.node.config.fallbackAgentId
            : undefined)
        const retryPolicy = fallbackAgentId
          ? { ...DEFAULT_RETRY_POLICY, fallbackAgentId }
          : DEFAULT_RETRY_POLICY
        let lastError = nodeResult.error ?? 'Unknown error'
        let lastReason: string | undefined
        let recoveredOutput: unknown = null
        let recovered = false

        for (let attempt = 0; attempt < retryPolicy.maxRetries && !recovered; attempt++) {
          // retryCount is read from the stored task row — not rebuilt
          // as 0 — so the maxRetries stop can actually fire.
          const taskRowNow = await db
            .collection('agent_tasks')
            .findOne({ _id: new ObjectId(taskId), userId, workflowRunId: runId })
          const storedRetryCountNow =
            typeof taskRowNow?.retryCount === 'number' ? taskRowNow.retryCount : 0

          const taskForRecovery: AgentTask = {
            _id: taskId,
            userId,
            workflowRunId: runId,
            agentId: resolvedNode.agent?._id ?? 'system',
            title: resolvedNode.node.name,
            description: resolvedNode.node.description || '',
            input: previousResults,
            status: 'failed',
            dependsOnTaskIds: [],
            retryCount: storedRetryCountNow,
            // The single reconciled cap (R2): the policy's maxRetries
            // (2), not the agent's maxRetryCount (3). decideRecovery
            // enforces this same number.
            maxRetries: DEFAULT_RETRY_POLICY.maxRetries,
            createdAt: new Date(),
            updatedAt: new Date(),
            error: lastError,
          }

          const recovery = decideRecovery(taskForRecovery, lastError, retryPolicy)

          if (recovery.action !== 'retry' && recovery.action !== 'fallback') {
            lastReason = recovery.reason
            break
          }

          // Retry the same task (or fallback agent/model).
          let fallbackAgent = resolvedNode.agent
          if (recovery.action === 'fallback' && recovery.fallbackAgentId) {
            try {
              const found = await db.collection('agents').findOne(
                { _id: new ObjectId(recovery.fallbackAgentId), userId },
              )
              if (found) fallbackAgent = found as unknown as Agent
            } catch {
              // An unresolvable fallback id falls back to the same agent.
            }
          }

          const retryResult = await reexecuteNodeForRecovery({
            taskId,
            userId,
            runId,
            resolvedNode: { node: resolvedNode.node, agent: fallbackAgent },
            originalInput: input,
            previousResults,
            sharedContext,
            topK: effectiveTopK,
            runKeys,
            backoffMs: retryPolicy.backoffMs,
            feedback: lastError,
          })
          if (retryResult.warnings?.length) runWarnings.push(...retryResult.warnings)

          if (!retryResult.ok) {
            lastError = retryResult.error ?? 'Unknown error'
            continue
          }

          // The retry saved the node — but the retried output is
          // re-evaluated before it counts (R1): a content node's
          // retried output goes through the same critic loop as a
          // first-attempt output. Non-content nodes have nothing to
          // criticise and stand as retried.
          const isContentNode =
            resolvedNode.node.type === 'llm' ||
            resolvedNode.node.type === 'ask' ||
            resolvedNode.node.type === 'executeWorkflow'
          const retriedText =
            retryResult.output === undefined || retryResult.output === null
              ? ''
              : String(retryResult.output)
          if (isContentNode && retriedText.trim() !== '') {
            const review = await evaluateAndReviseOutput({
              userId,
              workflowRunId: runId,
              taskId,
              critic,
              output: retryResult.output,
              originalInput: input,
              agent: resolvedNode.agent,
              previousResults,
              keyOptions: { deadKeys: runDeadKeys },
              onEvaluated: () => {
                messagesCreated += 1
              },
              onRevised: async (revisedOutput) => {
                previousResults[nodeId] = revisedOutput
                messagesCreated += 1
                await updateSharedContext(userId, runId, {
                  intermediateResults: { [nodeId]: revisedOutput },
                })
              },
            })
            if (!review.accepted) {
              lastError = review.error
              lastReason = undefined
              break
            }
            recoveredOutput = review.output
          } else {
            recoveredOutput = retryResult.output
          }
          recovered = true
        }

        if (recovered) {
          previousResults[nodeId] = recoveredOutput
          messagesCreated += 1
          await updateSharedContext(userId, runId, {
            intermediateResults: { [nodeId]: recoveredOutput },
          })
          finalOutput = recoveredOutput
          tasksCompleted += 1
          // AF-013/014: the retry's after-state (a later attempt than
          // the first — recordCheckpoint numbers attempts per node).
          await recordCheckpoint({
            runId,
            userId,
            nodeId,
            nodeName: resolvedNode.node.name,
            phase: 'after',
            status: 'ok',
            output: recoveredOutput,
          })
          // The retry saved the node: the stored step says ok with the
          // retry's output, not the original failure.
          runStep.status = 'ok'
          runStep.summary = stepSummaryText(recoveredOutput)
          delete runStep.error
          continue
        } else {
          tasksFailed += 1
          finalOutput = {
            error: lastReason ?? lastError,
            failedNode: nodeId,
          }
          runStep.status = 'failed'
          runStep.error = lastReason ?? lastError
          runStep.summary = runStep.error
          // A failed node stops the sequential chain (per Phase 6 acceptance).
          break
        }
      }
    }
    // Sequential mode: pruned branch nodes never run, so they do not count
    // against the expected completions (mirrors the parallel branch's
    // adjustment above, which uses skippedBranchNodeIds()).
    expectedCompletions = orderedIds.length - tasksSkipped
    // Final output is the OUTPUT node's result when one ran — not
    // whatever the last node in order happened to produce.
    const outputNode = [...resolved].reverse().find((r) => r.node.type === 'output')
    if (
      outputNode &&
      tasksFailed === 0 &&
      previousResults[outputNode.node.id] !== undefined
    ) {
      finalOutput = previousResults[outputNode.node.id]
    }
    // Trigger -> output echo is not an answer: a graph with no
    // content-producing step cannot complete by echoing the input.
    const hasContentStep = resolved.some((r) =>
      ['llm', 'ask', 'executeWorkflow', 'rag', 'api', 'http', 'httpRequest', 'code', 'set'].includes(
        r.node.type,
      ),
    )
    if (!hasContentStep && tasksFailed === 0) {
      tasksFailed += 1
      finalOutput = {
        error:
          'This workflow has no helper step that produces an answer (only trigger/output), so there is nothing to run together.',
      }
      runWarnings.push(
        'No content-producing step ran; the input was not echoed back as an answer.',
      )
    }
  }
  } catch (error) {
    // A throw after the run row exists must finalise it failed with
    // the plain cause — never leave it 'running' forever.
    await failRunRow(error)
    throw error
  }

  // ── 6. Finalise the run ─────────────────────────────────────────────
  // Nodes skipped by a condition branch do not count as completions.
  //
  // Run-step-summary (Lane C): pruned branch nodes never executed, so
  // they have no execution result — but sequential mode knows exactly
  // which they are (skippedNodeIds), so they are recorded as 'skipped'
  // steps in graph order. Parallel already records its
  // skipped steps inside its own collector, so this is sequential-only.
  if (mode === 'sequential') {
    for (const nodeId of orderedIds) {
      if (!skippedNodeIds.has(nodeId)) continue
      if (runSteps.some((s) => s.nodeId === nodeId)) continue
      const node = graph.nodes.find((n) => n.id === nodeId)
      if (!node) continue
      runSteps.push({
        nodeId,
        name: node.name,
        type: node.type,
        status: 'skipped',
        summary: 'Skipped: the condition branch was not taken.',
        durationMs: 0,
      })
    }
  }
  const status =
    (await isCancelled())
      ? 'cancelled'
      : tasksFailed > 0
        ? 'failed'
        : tasksCompleted === expectedCompletions
          ? 'completed'
          : 'failed'
  const durationMs = Date.now() - startedAt

  // Recording must never stop a run: the mapper is total, but a defensive
  // catch keeps a step-shape surprise from breaking the finalise write.
  let storedSteps: StoredStep[] = []
  try {
    storedSteps = toStoredSteps(runSteps, runSecrets)
  } catch {
    storedSteps = []
  }

  const finalWrite = await db
    .collection('workflow_runs')
    .updateOne(
      // Conditional: a cancel landing between the isCancelled check
      // above and this write must not be overwritten by 'completed'.
      status === 'cancelled'
        ? { _id: runResult.insertedId, userId }
        : { _id: runResult.insertedId, userId, status: { $ne: 'cancelled' } },
      {
        $set: {
          status,
          output: finalOutput,
          finishedAt: new Date(),
          durationMs,
          steps: storedSteps,
          ...(runWarnings.length ? { warnings: runWarnings } : {}),
        },
      },
    )
  const cancelWonRace = status !== 'cancelled' && finalWrite.modifiedCount === 0
  const finalStatus = cancelWonRace ? 'cancelled' : status

  await db.collection('execution_events').insertOne({
    userId,
    workflowRunId: runId,
    type: finalStatus === 'completed' ? 'run.completed' : 'run.failed',
    payload: { tasksCompleted, tasksFailed, messagesCreated, durationMs, mode },
    createdAt: new Date(),
  })

  return {
    runId,
    status: finalStatus,
    output: finalOutput,
    tasksCompleted,
    tasksFailed,
    messagesCreated,
    durationMs,
    ...(runWarnings.length ? { warnings: runWarnings } : {}),
  }
}

/**
 * Resume a paused or failed sequential or parallel run from its checkpoint.
 *
 * Loads the stored run, checks it belongs to the caller and can be resumed,
 * then re-executes it through `orchestrate` with the existing run id:
 * tasks that already completed in that run are skipped and their outputs
 * reused, remaining tasks run again. Sequential resume reuses task rows by
 * title; parallel resume (AF-013/014) reuses the task rows `executeParallel`
 * created up front, so a resumed parallel run creates no duplicate tasks
 * and re-fires no completed step. Runs from removed modes have no
 * per-node checkpoint to resume from, so they refuse with a clear
 * message instead of re-running.
 */
export async function resumeRun(request: {
  runId: string
  userId: string
}): Promise<OrchestrationResult> {
  const { runId, userId } = request
  const db = await getDb()
  const run = await db.collection('workflow_runs').findOne({
    _id: new ObjectId(runId),
    userId,
  })
  if (!run) throw Object.assign(new Error('Run not found'), { status: 404 })
  if (run.status === 'running') {
    throw Object.assign(
      new Error('Cannot resume a run that is still running. Wait for it to finish or cancel it first.'),
      { status: 409 },
    )
  }
  if (run.status === 'completed' || run.status === 'cancelled') {
    throw Object.assign(new Error(`Cannot resume a run in '${run.status}' state`), {
      status: 409,
    })
  }

  const mode = run.mode || 'sequential'
  if (mode !== 'sequential' && mode !== 'parallel') {
    // AF-003: kept as an explicit refusal, not a silent re-run — a
    // historical run from a removed mode has no per-node checkpoint to
    // resume from, and re-entering it would duplicate tasks and re-fire
    // side effects. It must be started fresh instead.
    throw new Error(
      'Cannot resume: only sequential and parallel runs can be resumed from a checkpoint. ' +
        'Start a new run instead — runs from removed modes cannot resume mid-run.',
    )
  }
  const input =
    typeof run.input === 'object' && run.input !== null
      ? String((run.input as Record<string, unknown>).text ?? '')
      : String(run.input ?? '')
  return orchestrate({
    agentId: String(run.agentId),
    input,
    userId,
    mode: mode as 'sequential' | 'parallel',
    existingRunId: runId,
  })
}

/**
 * Re-execute one failed task for real (H21).
 *
 * Before this fix, the task-retry endpoint only flipped the task row to
 * `retrying` and nothing ever consumed that status — the row sat
 * `retrying` forever and a resume created a *new* failed task row instead.
 * This helper actually runs the failed node's work again, through the same
 * `runNodeExecution` the orchestrator itself uses (same dispatcher, same
 * input derivation), on the task row itself — no new row, no orphan.
 *
 * The node is found by title: sequential/parallel task rows are created
 * with `title: node.name`, and that is the only node reference a task row
 * carries. The node's input is the optional caller-supplied replacement
 * text, else the last upstream value captured on the task, else the run's
 * original input.
 *
 * After a successful re-execution the run is reconciled: a sequential run
 * with downstream nodes still unrun is resumed from its checkpoint (the
 * retried node is skipped there — it is already completed — and the
 * remaining nodes run); a run whose every task is now completed is marked
 * completed with the retried output. A node that fails again leaves the
 * task `failed` (terminal) and the run `failed`.
 */
export async function reexecuteFailedTask(args: {
  userId: string
  runId: string
  taskId: string
  /** Optional replacement input text for the node (retry with corrected input). */
  input?: string
}): Promise<{
  task: AgentTask | null
  ok: boolean
  error?: string
  resumed?: OrchestrationResult | null
}> {
  const { userId, runId, taskId } = args
  const db = await getDb()
  // Run-step-summary (SEC1-F1): the retried node's stored step is scrubbed
  // against the run's keys, exactly as orchestrate() does for fresh runs.
  // Best-effort — a resolution failure must not stop the retry.
  const retrySecrets = (await resolveRunAgentKeys(undefined, userId).catch(() => []))
    .map((k) => k.key)
  const run = await db.collection('workflow_runs').findOne({
    _id: new ObjectId(runId),
    userId,
  })
  if (!run) throw new Error('Run not found')
  const task = (await db.collection('agent_tasks').findOne({
    _id: new ObjectId(taskId),
    userId,
    workflowRunId: runId,
  })) as unknown as AgentTask | null
  if (!task) throw new Error('Task not found')
  if (task.status !== 'failed' && task.status !== 'retrying') {
    throw new Error(`Cannot retry a task in '${task.status}' state`)
  }

  const graph = run.workflow as WorkflowGraph | null
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const taskNodeId = (task as { nodeId?: unknown }).nodeId
  const titleMatches = nodes.filter((n) => n.name === task.title)
  const node =
    typeof taskNodeId === 'string'
      ? nodes.find((n) => n.id === taskNodeId)
      : titleMatches.length === 1
        ? titleMatches[0]
        : undefined
  if (!node && typeof taskNodeId !== 'string' && titleMatches.length > 1) {
    const message = `Cannot re-execute: ${titleMatches.length} nodes are named "${task.title}" and this task does not record which one it was. Start a new run instead.`
    await failTask(taskId, userId, runId, message)
    const reloaded = (await db.collection('agent_tasks').findOne({
      _id: new ObjectId(taskId),
      userId,
      workflowRunId: runId,
    })) as unknown as AgentTask | null
    return { task: reloaded, ok: false, error: message }
  }
  if (!node) {
    const message = `The workflow no longer contains a node named "${task.title}"`
    await failTask(taskId, userId, runId, message)
    const reloaded = (await db.collection('agent_tasks').findOne({
      _id: new ObjectId(taskId),
      userId,
      workflowRunId: runId,
    })) as unknown as AgentTask | null
    return { task: reloaded, ok: false, error: message }
  }

  // The agent that ran the task (task.agentId), else the node's
  // configured agent, else the run's lead agent — never silently the
  // lead when the task belonged to a helper.
  let agent: Agent | null = null
  const agentCandidates = [
    typeof task.agentId === 'string' ? task.agentId : '',
    typeof node.config?.agentId === 'string' ? node.config.agentId : '',
    run.agentId ? String(run.agentId) : '',
  ].filter((id) => id && id !== 'system' && ObjectId.isValid(id))
  for (const candidateId of agentCandidates) {
    agent = (await db.collection('agents').findOne(
      { _id: new ObjectId(candidateId), userId },
    )) as unknown as Agent | null
    if (agent) break
  }
  if (agent && isAgentPaused(agent)) {
    const message = `${agent.name} is paused and cannot re-run this task.`
    await failTask(taskId, userId, runId, message)
    const reloaded = (await db.collection('agent_tasks').findOne({
      _id: new ObjectId(taskId),
      userId,
      workflowRunId: runId,
    })) as unknown as AgentTask | null
    return { task: reloaded, ok: false, error: message }
  }

  const previousResults: Record<string, unknown> =
    task.input && typeof task.input === 'object' && !Array.isArray(task.input)
      ? (task.input as Record<string, unknown>)
      : {}
  const originalInput =
    typeof run.input === 'object' && run.input !== null
      ? String((run.input as Record<string, unknown>).text ?? '')
      : String(run.input ?? '')
  const priorValues = Object.values(previousResults).filter(
    (v) => v !== undefined && v !== null,
  )
  // An explicit replacement input must reach the node as its actual input,
  // not just as the run's original text: runNodeExecution derives a code /
  // api / output node's input from the LAST upstream value
  // (latestResult()), so with the captured upstream values still present
  // the override would be ignored and the node would fail exactly as
  // before. Overriding therefore also clears the captured upstream values
  // — the node then falls back to the replacement text as its input.
  const overriding = typeof args.input === 'string'
  const inputText = overriding
    ? (args.input as string)
    : priorValues.length > 0
      ? String(priorValues[priorValues.length - 1])
      : originalInput

  const sharedContext = await getSharedContext(userId, runId)
  // MERGE FIX (I+E): lane I added a required `topK` parameter to
  // runNodeExecution (H18 — one topK source of truth); this retry call
  // site is lane E's and still passed 7 args. Resolve exactly as
  // orchestrate() does, minus the request value (the retry route carries
  // no topK): saved workspace default, else 3. parseTopK clamps 1..50.
  const workspaceSettings = await db.collection('workspace_settings').findOne({ userId })
  const effectiveTopK = parseTopK(workspaceSettings?.defaults?.topK, 3)
  const result = await runNodeExecution(
    taskId,
    userId,
    runId,
    { node, agent },
    inputText,
    overriding ? {} : previousResults,
    sharedContext,
    effectiveTopK,
  )
  const reloaded = (await db.collection('agent_tasks').findOne({
    _id: new ObjectId(taskId),
    userId,
    workflowRunId: runId,
  })) as unknown as AgentTask | null

  if (!result.ok) {
    await db.collection('workflow_runs').updateOne(
      { _id: new ObjectId(runId), userId, status: { $ne: 'cancelled' } },
      { $set: { status: 'failed', finishedAt: new Date(), updatedAt: new Date() } },
    )
    // Run-step-summary (Lane C): the retried node's stored step now says
    // failed with the retry's reason.
    await refreshRetriedNodeStep({ db, userId, runId, node, result, secrets: retrySecrets })
    await db.collection('execution_events').insertOne({
      userId,
      workflowRunId: runId,
      taskId,
      type: 'task.retry.failed',
      payload: { error: result.error },
      createdAt: new Date(),
    })
    return { task: reloaded, ok: false, error: result.error }
  }

  await db.collection('execution_events').insertOne({
    userId,
    workflowRunId: runId,
    taskId,
    type: 'task.retry.succeeded',
    payload: { output: result.output },
    createdAt: new Date(),
  })

  const allTasks = (await db
    .collection('agent_tasks')
    .find({ userId, workflowRunId: runId })
    .toArray()) as unknown as AgentTask[]
  const expectedTaskCount = nodes.length
  if (
    allTasks.length > 0 &&
    allTasks.length >= expectedTaskCount &&
    allTasks.every((t) => t.status === 'completed')
  ) {
    await db.collection('workflow_runs').updateOne(
      { _id: new ObjectId(runId), userId, status: { $ne: 'cancelled' } },
      {
        $set: {
          status: 'completed',
          output: result.output,
          finishedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    )
    // Run-step-summary (Lane C): the retried node's stored step now says
    // ok with the retry's output.
    await refreshRetriedNodeStep({ db, userId, runId, node, result, secrets: retrySecrets })
    return { task: reloaded, ok: true, resumed: null }
  }

  // The retried node succeeded but the run is not fully complete — in a
  // sequential run that means downstream nodes never ran (the chain stops
  // at the first failure). Resume from the checkpoint: the retried node is
  // skipped as already completed and the remaining nodes run for real.
  if ((run.mode || 'sequential') === 'sequential') {
    const resumed = await resumeRun({ runId, userId })
    return { task: reloaded, ok: true, resumed }
  }
  return { task: reloaded, ok: true, resumed: null }
}

/**
 * Execute all nodes in parallel with bounded concurrency.
 *
 * All tasks are created up front with their `dependsOnTaskIds` derived from
 * the workflow edges. The scheduler then runs eligible tasks concurrently,
 * respecting the concurrency limit and run-level timeout.
 */
async function executeParallel(
  userId: string,
  workflowRunId: string,
  resolved: ResolvedNode[],
  orderedIds: string[],
  edges: Array<{ source: string; target: string; label?: string }>,
  originalInput: string,
  previousResults: Record<string, unknown>,
  sharedContext: AgentExecutionContext['sharedContext'],
  budget: {
    maxRunDurationMs: number
    maxMessagesPerRun: number
  },
  getMessageCount: () => Promise<number>,
  isCancelled: () => Promise<boolean>,
  conditionOutcomes: Map<string, 'true' | 'false'>,
  topK: number,
  /** ONE candidate list + dead-key set for the run (B-M1/B-M5). */
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> },
  /**
   * AF-013/014: true when this entry resumes an existing run. The
   * up-front task creation then reuses the first entry's task rows
   * instead of creating duplicates, and completed tasks are reused,
   * never re-executed (see §5a/§5c).
   */
  resuming?: boolean,
  /**
   * R1 (A9): the critic / fact-checker agent resolved in
   * orchestrate(), or null for the built-in default critic. Threaded
   * in so parallel branches are evaluated like sequential nodes; a
   * lookup failure degrades to null (the default critic) upstream,
   * never fails the run.
   */
  critic?: Agent | null,
): Promise<{
  completed: number
  failed: number
  messagesCreated: number
  finalOutput: unknown
  /** One stored step per node, in graph order (Lane C). */
  steps: StepLike[]
  warnings?: string[]
}> {
  const parallelWarnings: string[] = []
  // ── 5a. Create all tasks up front (in topological order so dependencies
  //      already exist when we wire dependsOnTaskIds) ──────────────────
  const taskIdByNodeId = new Map<string, string>()
  // AF-013/014: on a resumed entry, the first entry's rows are the
  // checkpoint — keyed by node id, latest row per node title (the same
  // title convention the sequential skip uses). A completed row is
  // reused in §5c; a failed/pending/running row re-executes on the
  // same row, so no duplicate task rows are ever created for a node.
  const reusedTasks = new Map<string, AgentTask>()
  if (resuming) {
    const resumeDb = await getDb()
    const priorRows = (await resumeDb
      .collection('agent_tasks')
      .find({ userId, workflowRunId })
      .sort({ createdAt: -1 })
      .toArray()) as unknown as AgentTask[]
    for (const row of priorRows) {
      const rowNodeId = (row as { nodeId?: unknown }).nodeId
      const node =
        typeof rowNodeId === 'string'
          ? resolved.find((r) => r.node.id === rowNodeId)
          : resolved.filter((r) => r.node.name === row.title).length === 1
            ? resolved.find((r) => r.node.name === row.title)
            : undefined
      if (!node) continue
      if (!reusedTasks.has(node.node.id)) reusedTasks.set(node.node.id, row)
    }
  }

  for (const nodeId of orderedIds) {
    const resolvedNode = resolved.find((r) => r.node.id === nodeId)
    if (!resolvedNode) continue

    const { node, agent } = resolvedNode

    // Gather the task IDs of this node's dependencies (incoming edges).
    const dependsOnTaskIds: string[] = []
    for (const edge of edges) {
      if (edge.target === node.id) {
        const depTaskId = taskIdByNodeId.get(edge.source)
        if (depTaskId) dependsOnTaskIds.push(depTaskId)
      }
    }

    // AF-013/014: a resumed node keeps its first-entry task row — its
    // id is what the dependency wiring above and the scheduler below
    // use, so the graph shape is identical to the first entry.
    const reused = reusedTasks.get(node.id)
    if (reused) {
      taskIdByNodeId.set(node.id, String(reused._id))
      await recordCheckpoint({
        runId: workflowRunId,
        userId,
        nodeId: node.id,
        nodeName: node.name,
        phase: 'before',
        status: 'started',
        reused: reused.status === 'completed',
      })
      continue
    }

    const task = await createTask({
      userId,
      workflowRunId,
      agentId: agent?._id ?? 'system',
      nodeId: node.id,
      title: node.name,
      description: node.description || '',
      input: {},
      dependsOnTaskIds,
      maxRetries: agent?.maxRetryCount ?? 3,
    })

    taskIdByNodeId.set(node.id, String(task._id))
    await recordCheckpoint({
      runId: workflowRunId,
      userId,
      nodeId: node.id,
      nodeName: node.name,
      phase: 'before',
      status: 'started',
    })
  }

  // R1 (A9): messages the critic loop creates inside the parallel
  // branches (one per evaluation, one per revision, one per recovery
  // retry — the same accounting the sequential loop does inline).
  // The execute closures below increment it; §5e adds it to the
  // returned messagesCreated.
  let criticMessagesCreated = 0

  // ── 5c. Build schedulable tasks ────────────────────────────────────
  const schedulableTasks = resolved.map(({ node, agent }) => {
    const taskId = taskIdByNodeId.get(node.id)!
    // Collect the task IDs this node depends on (from incoming edges).
    const dependsOnTaskIds: string[] = []
    for (const edge of edges) {
      if (edge.target === node.id) {
        const depTaskId = taskIdByNodeId.get(edge.source)
        if (depTaskId) dependsOnTaskIds.push(depTaskId)
      }
    }

    return {
      id: taskId,
      dependsOnTaskIds,
      execute: async () => {
        // Branch check: if an incoming edge comes from a Condition node,
        // this node runs only when that edge is the one the shared
        // branch-selection rule picks for the recorded outcome
        // (`chooseBranchEdge` in branching.ts — the same rule execute and
        // orchestrate-sequential use). Unlabeled edges are decided by the
        // rule too (first edge true / last edge false), so a FALSE outcome
        // never runs both branches. Otherwise this node is skipped — not
        // failed. The scheduler counts it as cancelled, and its own
        // dependents are then cancelled too.
        for (const edge of edges) {
          if (edge.target !== node.id) continue
          const outcome = conditionOutcomes.get(edge.source)
          if (!outcome) continue
          const outgoing = edges.filter((e) => e.source === edge.source)
          const chosen = chooseBranchEdge(outgoing, outcome === 'true')
          if (!chosen || chosen.target !== edge.target) {
            return {
              nodeId: node.id,
              ok: false,
              skipped: true,
              error: 'skipped',
              durationMs: 0,
            }
          }
        }
        // AF-013/014 (parallel resume): a task already 'completed' in
        // this run is reused, never re-executed — its stored output
        // becomes this node's result, exactly as the sequential loop's
        // completed-task skip does. A failed / pending / running row
        // falls through and re-executes on the same row. The branch
        // check above still runs first, so a completed task on the
        // unchosen branch stays skipped, not reused.
        const reusedTask = reusedTasks.get(node.id)
        if (reusedTask && reusedTask.status === 'completed') {
          const output = reusedTask.output
          previousResults[node.id] = output
          if (node.type === 'condition') {
            conditionOutcomes.set(node.id, output === 'true' ? 'true' : 'false')
          }
          return {
            nodeId: node.id,
            ok: true,
            output,
            durationMs: 0,
          }
        }
        // Re-read shared context at execution time: upstream tasks have
        // written their outputs there, so a dependent task sees real results
        // instead of the empty snapshot from before the run started.
        const freshShared = await getSharedContext(userId, workflowRunId)
        const upstream: Record<string, unknown> = {
          ...previousResults,
          ...(freshShared.intermediateResults ?? {}),
        }
        const result = await runNodeExecution(
          taskId,
          userId,
          workflowRunId,
          { node, agent },
          originalInput,
          upstream,
          sharedContext,
          topK,
            runKeys,
        )
        if (result.ok) {
          previousResults[node.id] = result.output
          if (node.type === 'condition') {
            conditionOutcomes.set(node.id, result.output === 'true' ? 'true' : 'false')
          }
        }

        // ── R1 (A9): critic evaluation + failure retry ───────────
        // Mirrors the sequential loop, hooked here — after
        // runNodeExecution returns — so the §5e collector below sees
        // the final result (revised output, or the retry's output)
        // with no scheduler change. Branch-skipped and
        // dependency-blocked nodes never reach runNodeExecution (the
        // branch check above returns early; the scheduler cancels
        // dependents), and a reused completed task on resume returns
        // before it too — so none of those is ever evaluated here.
        // The only skip that can reach this point is a dispatcher
        // skip (e.g. a greet-role node whose state is the input
        // echo, not generated content), guarded by result.skipped
        // below, exactly as in the sequential loop.
        let finalResult = result
        const isContentNode =
          node.type === 'llm' || node.type === 'ask' || node.type === 'executeWorkflow'
        const keyOptions = { deadKeys: runKeys?.deadKeys }
        if (result.warnings?.length) parallelWarnings.push(...result.warnings)
        // The shared evaluate → revise → re-evaluate loop, with the
        // same callbacks as the sequential loop (previous results /
        // shared context carry revisions; each evaluation and each
        // revision counts one message).
        const reviewOutput = async (output: unknown) => {
          // Groundedness is judged against real retrieved text: the
          // outputs of already-executed RAG nodes in this run (their
          // state IS the retrieved chunk text), same rule as the
          // sequential loop — read live, so a RAG branch that finished
          // while this node ran is included. No document names are
          // known on this path, so the deterministic citation check
          // does not apply — the prompt-level score does.
          const retrievedSources = resolved
            .filter((r) => r.node.type === 'rag')
            .map((r) => previousResults[r.node.id])
            .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
            .map((text) => ({ text, similarity: 0, documentName: null as string | null }))
          return evaluateAndReviseOutput({
            userId,
            workflowRunId,
            taskId,
            critic: critic ?? null,
            output,
            originalInput,
            ...(retrievedSources.length > 0 ? { sources: retrievedSources } : {}),
            agent,
            previousResults,
            keyOptions,
            onEvaluated: () => {
              criticMessagesCreated += 1
            },
            onRevised: async (revisedOutput) => {
              previousResults[node.id] = revisedOutput
              criticMessagesCreated += 1
              await updateSharedContext(userId, workflowRunId, {
                intermediateResults: { [node.id]: revisedOutput },
              })
            },
          })
        }

        if (!finalResult.ok) {
          // ── Failure recovery (Phase 10, R2) ───────────────────
          // The retry is a LOOP up to the single policy cap
          // (DEFAULT_RETRY_POLICY.maxRetries = 2), not one attempt:
          // each iteration re-reads the stored retryCount
          // (retryTaskWithFeedback increments it) and re-asks
          // decideRecovery, so a transient error retries until it
          // succeeds or the cap stops it, and a non-retryable error
          // stops at once. A retried output is re-evaluated by the
          // critic before the node counts as complete (R1: retried
          // outputs skip re-evaluation no more). Fallback agent /
          // model honoured when configured, as in the sequential loop.
          const fallbackAgentId =
            agent?.fallbackAgentId ??
            (typeof node.config?.fallbackAgentId === 'string'
              ? node.config.fallbackAgentId
              : undefined)
          const retryPolicy = fallbackAgentId
            ? { ...DEFAULT_RETRY_POLICY, fallbackAgentId }
            : DEFAULT_RETRY_POLICY
          let lastError = finalResult.error ?? 'Unknown error'
          let lastReason: string | undefined
          let recoveredOutput: unknown = null
          let recovered = false

          for (let attempt = 0; attempt < retryPolicy.maxRetries && !recovered; attempt++) {
            const db = await getDb()
            const taskRowNow = await db
              .collection('agent_tasks')
              .findOne({ _id: new ObjectId(taskId), userId, workflowRunId })
            const storedRetryCountNow =
              typeof taskRowNow?.retryCount === 'number' ? taskRowNow.retryCount : 0

            const taskForRecovery: AgentTask = {
              _id: taskId,
              userId,
              workflowRunId,
              agentId: agent?._id ?? 'system',
              title: node.name,
              description: node.description || '',
              input: previousResults,
              status: 'failed',
              dependsOnTaskIds: [],
              retryCount: storedRetryCountNow,
              // The single reconciled cap (R2): the policy's
              // maxRetries (2), not the agent's maxRetryCount (3).
              // decideRecovery enforces this same number.
              maxRetries: DEFAULT_RETRY_POLICY.maxRetries,
              createdAt: new Date(),
              updatedAt: new Date(),
              error: lastError,
            }

            const recovery = decideRecovery(taskForRecovery, lastError, retryPolicy)

            if (recovery.action !== 'retry' && recovery.action !== 'fallback') {
              lastReason = recovery.reason
              break
            }

            let fallbackAgent = agent
            if (recovery.action === 'fallback' && recovery.fallbackAgentId) {
              try {
                const found = await db.collection('agents').findOne(
                  { _id: new ObjectId(recovery.fallbackAgentId), userId },
                )
                if (found) fallbackAgent = found as unknown as Agent
              } catch {
                // An unresolvable fallback id falls back to the same agent.
              }
            }

            const retryResult = await reexecuteNodeForRecovery({
              taskId,
              userId,
              runId: workflowRunId,
              resolvedNode: { node, agent: fallbackAgent },
              originalInput,
              previousResults,
              sharedContext,
              topK,
              runKeys,
              backoffMs: retryPolicy.backoffMs,
              feedback: lastError,
            })
            if (retryResult.warnings?.length) parallelWarnings.push(...retryResult.warnings)

            if (!retryResult.ok) {
              lastError = retryResult.error ?? 'Unknown error'
              continue
            }

            const retriedText =
              retryResult.output === undefined || retryResult.output === null
                ? ''
                : String(retryResult.output)
            if (isContentNode && retriedText.trim() !== '') {
              const review = await reviewOutput(retryResult.output)
              if (review.warnings?.length) parallelWarnings.push(...review.warnings)
              if (!review.accepted) {
                lastError = review.error
                lastReason = undefined
                break
              }
              recoveredOutput = review.output
            } else {
              recoveredOutput = retryResult.output
            }
            recovered = true
          }

          if (recovered) {
            previousResults[node.id] = recoveredOutput
            criticMessagesCreated += 1
            await updateSharedContext(userId, workflowRunId, {
              intermediateResults: { [node.id]: recoveredOutput },
            })
            finalResult = {
              nodeId: node.id,
              ok: true,
              output: recoveredOutput,
              durationMs: finalResult.durationMs,
              provider: finalResult.provider ?? null,
              model: finalResult.model ?? null,
              messages: finalResult.messages,
            }
          } else {
            finalResult = { ...finalResult, error: lastReason ?? lastError }
          }
        } else if (isContentNode && finalResult.skipped !== true) {
          // ── Critic evaluation (Phase 9, R1) ───────────────────
          // Every generated output is evaluated — with the stored
          // critic agent when one exists, else the built-in default
          // critic (no opt-in, no agent row needed). An inconclusive
          // evaluation (the critic produced no verdict) accepts the
          // output instead of failing it. A rejected output fails
          // the node, as in the sequential loop: the run must not
          // report a success it rejected.
          const outputText =
            finalResult.output === undefined || finalResult.output === null
              ? ''
              : String(finalResult.output)
          if (outputText.trim() !== '') {
            const review = await reviewOutput(finalResult.output)
            if (review.warnings?.length) parallelWarnings.push(...review.warnings)
            if (!review.accepted) {
              finalResult = {
                nodeId: node.id,
                ok: false,
                error: review.error,
                durationMs: finalResult.durationMs,
                provider: finalResult.provider ?? null,
                model: finalResult.model ?? null,
                messages: finalResult.messages,
              }
            } else {
              previousResults[node.id] = review.output
              await updateSharedContext(userId, workflowRunId, {
                intermediateResults: { [node.id]: review.output },
              })
              finalResult = { ...finalResult, output: review.output }
            }
          }
        }
        return finalResult
      },
    }
  })

  // ── 5d. Run through bounded-concurrency scheduler ──────────────────
  const schedule = await scheduleParallel(schedulableTasks, {
    ...DEFAULT_SCHEDULER_CONFIG,
    maxRunDurationMs: budget.maxRunDurationMs,
    maxMessagesPerRun: budget.maxMessagesPerRun,
    getMessageCount,
    isCancelled,
  })

  // ── 5e. Collect results into previousResults ───────────────────────
  let messagesCreated = 0
  let finalOutput: unknown = null

  // Tasks the scheduler cancelled never ran: branch-skipped nodes and
  // their dependency-blocked downstream nodes (C3 — the unchosen branch
  // of a Condition), plus timeout / user-cancel leftovers. They are not
  // failures and must not clobber the run output: without this, the
  // last node in resolved order (e.g. the unchosen branch's output
  // node) overwrites finalOutput with its `dependency_failed` error
  // whenever the FIRST branch is taken, so parallel disagrees with
  // execute / orchestrate-sequential on the very same graph.
  const cancelledTaskIds = new Set(schedule.cancelled)

  for (const { node } of resolved) {
    const taskId = taskIdByNodeId.get(node.id)!
    const result = schedule.results.get(taskId)
    if (!result) continue

    messagesCreated += result.messagesCreated ?? result.messages?.length ?? 0
    previousResults[node.id] = result.output

    if (result.ok) {
      finalOutput = result.output
    } else if (!cancelledTaskIds.has(taskId)) {
      finalOutput = { error: result.error, failedNode: node.id }
    }

    // AF-013/014: persist the step's after-state. A branch-skipped or
    // dependency-blocked result is 'skipped', never 'failed' (same rule
    // as nodeResultToStep below); a reused completed task is marked so
    // the checkpoint log shows the output was reused, not re-executed.
    const skipped =
      result.skipped === true ||
      result.error === 'skipped' ||
      result.error === 'dependency_failed' ||
      cancelledTaskIds.has(taskId)
    await recordCheckpoint({
      runId: workflowRunId,
      userId,
      nodeId: node.id,
      nodeName: node.name,
      phase: 'after',
      status: result.ok ? 'ok' : skipped ? 'skipped' : 'failed',
      reused: reusedTasks.get(node.id)?.status === 'completed',
      ...(result.error ? { error: result.error } : {}),
      output: result.output,
    })
  }

  // R1 (A9): the critic loop's messages (evaluations, revisions,
  // recovery retries) are counted in the execute closures above, not
  // in result.messages — add them here, as the sequential loop does.
  messagesCreated += criticMessagesCreated

  const outputNode = [...resolved].reverse().find((r) => r.node.type === 'output')
  if (outputNode) {
    const outTaskId = taskIdByNodeId.get(outputNode.node.id)!
    const outResult = schedule.results.get(outTaskId)
    if (outResult?.ok && outResult.output !== undefined) {
      finalOutput = outResult.output
    }
  }

  return {
    completed: schedule.completed,
    // Cancelled tasks did not run, so they are not failures: the caller
    // already excludes branch-skipped nodes from the expected-completion
    // count, and the run status must agree (a branched parallel run
    // with no genuine failure is 'completed'). Genuine failures land
    // in schedule.failed. Timeout / user-cancel still degrade the
    // status via the completions check and isCancelled() in the caller.
    failed: schedule.failed,
    messagesCreated,
    finalOutput,
    // Run-step-summary (Lane C): one step per node, in graph order
    // (parallel completion order is nondeterministic; graph order reads
    // deterministically). Branch-skipped and dependency-blocked nodes
    // are 'skipped', never 'failed'; a task with no result at all was
    // cancelled before it started (timeout / user-cancel).
    steps: resolved.flatMap(({ node }) => {
      const taskId = taskIdByNodeId.get(node.id)!
      const result = schedule.results.get(taskId)
      if (result) return [nodeResultToStep(node, result)]
      if (cancelledTaskIds.has(taskId)) {
        return [
          {
            nodeId: node.id,
            name: node.name,
            type: node.type,
            status: 'skipped' as const,
            summary: 'Skipped: the run ended before this step started.',
            durationMs: 0,
          },
        ]
      }
      return []
    }),
    ...(parallelWarnings.length ? { warnings: parallelWarnings } : {}),
  }
}

/**
 * Failure recovery re-executes the NODE itself (bounded by the retry
 * policy at the call site) — it never invents output with a generic
 * LLM call and marks it as the helper's. Side-effecting nodes
 * (integration/http/api/code/ask/executeWorkflow) are never blindly
 * re-run: their failure stands honestly.
 */
async function reexecuteNodeForRecovery(args: {
  taskId: string
  userId: string
  runId: string
  resolvedNode: ResolvedNode
  originalInput: string
  previousResults: Record<string, unknown>
  sharedContext: AgentExecutionContext['sharedContext']
  topK: number
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> }
  backoffMs: number
  feedback: string
}): Promise<{ ok: boolean; output?: unknown; error?: string; warnings?: string[] }> {
  const { node, agent } = args.resolvedNode
  if (!['llm', 'rag'].includes(node.type)) {
    return {
      ok: false,
      error: `The "${node.name}" step (${node.type}) was not retried automatically: re-running it could repeat side effects. Original failure: ${args.feedback}`,
    }
  }
  if (args.backoffMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, args.backoffMs))
  }
  const db = await getDb()
  await db
    .collection('agent_tasks')
    .updateOne(
      { _id: new ObjectId(args.taskId), userId: args.userId, workflowRunId: args.runId },
      { $inc: { retryCount: 1 }, $set: { status: 'retrying', updatedAt: new Date() } },
    )
    .catch(() => undefined)
  // A transient failure (503/429) marks the key dead for the run; the
  // bounded retry must get to try that key again or it can never save
  // the node. Clearing is safe: retries are capped by the caller.
  args.runKeys?.deadKeys?.clear()
  const result = await runNodeExecution(
    args.taskId,
    args.userId,
    args.runId,
    args.resolvedNode,
    args.originalInput,
    args.previousResults,
    args.sharedContext,
    args.topK,
    args.runKeys,
  )
  void agent
  return result.ok
    ? { ok: true, output: result.output, warnings: result.warnings }
    : { ok: false, error: result.error ?? 'Retry failed', warnings: result.warnings }
}

/**
 * Create a task record for a node and execute it as an agent turn.
 *
 * Used by sequential mode. Creates the task, then delegates to
 * `runNodeExecution` for the actual agent turn.
 */
/**
 * Create a task record for a node and execute it as an agent turn.
 *
 * Returns both the task id (for retry/recovery) and the execution result.
 * Used by sequential mode.
 */
async function executeTaskBodyWithId(
  userId: string,
  workflowRunId: string,
  { node, agent }: ResolvedNode,
  originalInput: string,
  previousResults: Record<string, unknown>,
  sharedContext: AgentExecutionContext['sharedContext'],
  topK: number,
  /** ONE candidate list + dead-key set for the run (B-M1/B-M5). */
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> },
  extra?: { runContext?: RunContext; downstreamAsksAgent?: boolean },
): Promise<{ taskId: string; result: NodeExecutionResult }> {
  const task = await createTask({
    userId,
    workflowRunId,
    agentId: agent?._id ?? 'system',
    nodeId: node.id,
    title: node.name,
    description: node.description || '',
    input: previousResults,
    dependsOnTaskIds: [],
    maxRetries: agent?.maxRetryCount ?? 3,
  })

  const taskId = String(task._id)
  const result = await runNodeExecution(
    taskId,
    userId,
    workflowRunId,
    { node, agent },
    originalInput,
    previousResults,
    sharedContext,
    topK,
    runKeys,
    extra,
  )

  return { taskId, result }
}

/**
 * Run a single node's agent turn against an already-created task.
 *
 * Sets task to running → runs the node through the ONE shared dispatcher
 * (src/lib/workflow/nodeRunner.ts — the same code the single-agent executor
 * calls, so node types behave identically in both paths) → writes shared
 * context → emits result message → completes/fails task.
 *
 * What text the node works on depends on its type: an LLM node gets the full
 * prompt (original request + upstream results + shared context); a RAG node
 * gets the original request as its query; API/Condition/Output nodes get the
 * latest upstream result (or the original request when there is none); a
 * Trigger node gets the original request.
 */
async function runNodeExecution(
  taskId: string,
  userId: string,
  workflowRunId: string,
  { node, agent }: ResolvedNode,
  originalInput: string,
  previousResults: Record<string, unknown>,
  sharedContext: AgentExecutionContext['sharedContext'],
  topK: number,
  /** ONE candidate list + dead-key set for the run (B-M1/B-M5). When
   * absent (resume/retry entries) the list is resolved here per node
   * and the dead set is fresh per node. */
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> },
  extra?: { runContext?: RunContext; downstreamAsksAgent?: boolean },
): Promise<NodeExecutionResult> {
  await updateTaskStatus(taskId, userId, workflowRunId, {
    status: 'running',
    startedAt: true,
  })

  const start = Date.now()

  // A Condition node branches on the shared comparator — it never calls an
  // LLM. Its output is the literal text "true" or "false". (Branch pruning
  // happens in sequential mode; parallel mode evaluates the condition and
  // records the branch, but tasks on both branches were already created.)
  if (node.type === 'condition') {
    const priorValues = Object.values(previousResults)
    const last = priorValues.length ? priorValues[priorValues.length - 1] : undefined
    const stateText =
      last == null ? originalInput : typeof last === 'string' ? last : (JSON.stringify(last) ?? originalInput)
    try {
      const branch = evaluateCondition(node.config, stateText)
      const branchText = branch ? 'true' : 'false'
      await completeTask(taskId, userId, workflowRunId, branchText)
      await createMessage({
        userId,
        workflowId: workflowRunId,
        workflowRunId,
        fromAgentId: agent?._id ?? 'system',
        toAgentId: undefined,
        taskId,
        type: 'result',
        text: `Condition evaluated to ${branch}.`,
        payload: { nodeId: node.id, branch: branchText },
      })
      return {
        nodeId: node.id,
        ok: true,
        output: branchText,
        durationMs: Date.now() - start,
        provider: null,
        model: null,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid condition.'
      await failTask(taskId, userId, workflowRunId, message)
      return {
        nodeId: node.id,
        ok: false,
        error: message,
        durationMs: Date.now() - start,
        provider: null,
        model: null,
      }
    }
  }

  try {
    const latestResult = (): string => {
      const values = Object.values(previousResults).filter((v) => v !== undefined && v !== null)
      return values.length > 0 ? String(values[values.length - 1]) : originalInput
    }
    const input =
      node.type === 'llm'
        ? buildUserPrompt({ originalInput, previousResults, sharedContext, node })
        : node.type === 'rag'
          ? originalInput
          : node.type === 'trigger'
            ? originalInput
            : latestResult()

    // H18: the run's resolved topK (request value, else saved workspace
    // default, else 3) — never a hardcoded 3. A rag node's own config
    // topK still wins inside runRagNode, exactly as on /api/execute.
    // M15: the node's agent key rides along — without it an orchestrated
    // run is env-only and fails on a stored-key-only setup while the same
    // graph answers on /api/execute.
    // B-M1/B-M5: the node's own key stays first; the run's candidate
    // list follows behind it, de-duplicated, and the run's dead-key set
    // is shared — a key that 401'd on an earlier node is skipped here.
    if (agent && isAgentPaused(agent) && ['llm', 'ask', 'executeWorkflow', 'rag'].includes(node.type)) {
      const error = `${agent.name} is paused and cannot run the "${node.name}" step.`
      await failTask(taskId, userId, workflowRunId, error)
      return {
        nodeId: node.id,
        ok: false,
        error,
        durationMs: Date.now() - start,
        provider: null,
        model: null,
        messagesCreated: 0,
      }
    }
    // This node's agent keys first, then the owner's other saved
    // Settings keys (Round 10 failover, named in warnings).
    const agentKeys = await resolveRunAgentKeys(agent, userId).catch(() => [])
    const agentKey = agentKeys[0]
    // Per-helper file scope (Lane C): an orchestrated rag/suggest node
    // reads ONLY the files selected for the agent that node is
    // assigned to. Without this the node config alone decided, so a
    // step assigned to helper B whose config named helper A's file
    // (stale copy, hostile graph) read A's file, and an 'all' config
    // read the whole library. The dispatcher intersects node scope
    // with this run scope; a node with no agent gets no files.
    // Resolved fresh per node, so a file deleted mid-run drops out.
    let documentScope: AgentFileScope = { kind: 'selected', documentIds: [] }
    if (agent && (node.type === 'rag' || node.type === 'llm')) {
      try {
        const db = await getDb()
        // Reload fresh: the resolved-node agent snapshot can predate
        // a file being removed/deleted mid-run.
        const fresh =
          (await db
            .collection('agents')
            .findOne({ _id: agent._id as never, userId })
            .catch(() => null)) ?? agent
        documentScope = await resolveEffectiveAgentFileScope(db, userId, fresh as never)
      } catch {
        documentScope = { kind: 'selected', documentIds: [] }
      }
    }
    // Connected agents: one shared run context across the sequential
    // walk (retrieval outcome + asked-agent answer), with this node's
    // own file scope refreshed per node. The ask step's child run
    // links back to this run.
    const runContext: RunContext = extra?.runContext ?? {}
    runContext.documentScope = documentScope
    const rawNodeResult = await runWorkflowNode({
      node,
      agent,
      userId,
      input,
      originalInput,
      topK,
      agentKey,
      agentKeys,
      deadKeys: runKeys?.deadKeys ?? new Set<string>(),
      workflowRunId,
      runContext,
      agentCall: { depth: 0, parentRunId: workflowRunId },
      fromAgentId: agent?._id ? String(agent._id) : undefined,
    })
    // A file search that found nothing in this agent's documents
    // passes the question through when an ask-another-agent step is
    // downstream — that step exists for exactly this case.
    const nodeResult =
      !rawNodeResult.ok &&
      node.type === 'rag' &&
      extra?.downstreamAsksAgent &&
      (rawNodeResult.error === NO_RELEVANT_DOCUMENTS_MESSAGE ||
        rawNodeResult.error === NO_DOCUMENTS_MESSAGE)
        ? {
            ...rawNodeResult,
            ok: true,
            status: 'skipped' as const,
            state: originalInput,
            summary:
              'Own documents did not cover this question — asking the connected agent.',
            error: undefined,
          }
        : rawNodeResult

    // Lane 5 (five-gaps Item 5): an ask-agent node whose callee has no
    // provider key returns the honest no-key text as this node's output
    // instead of failing the run. The conversion happens HERE, before
    // the failure branch below, so the run never reaches the Phase 10
    // retry (whose direct-LLM revision call would fail the same way and
    // overwrite the error with a bare provider message). Any other
    // failure — missing callee, dead provider with a key, depth/self
    // refusal — still takes the failure branch unchanged. The fallback
    // text flows through the shared success handling below: shared
    // context, result message, completed task, ok:true with the text as
    // the output — so the caller run continues with it as the step
    // output and the stored step records it.
    const noKeyFallback =
      node.type === 'executeWorkflow' && !nodeResult.ok
        ? noKeyFallbackForFailedStep({
            error: nodeResult.error,
            summary: nodeResult.summary,
            askedAgent: nodeResult.askedAgent,
            calleeId:
              typeof node.config?.workflowId === 'string'
                ? node.config.workflowId
                : undefined,
          })
        : null

    if (!nodeResult.ok && noKeyFallback === null) {
      const error = nodeResult.error ?? nodeResult.summary
      await failTask(taskId, userId, workflowRunId, error)
      await createMessage({
        userId,
        workflowId: workflowRunId,
        workflowRunId,
        fromAgentId: agent?._id ?? 'system',
        toAgentId: undefined,
        taskId,
        type: 'error',
        text: error,
        priority: 'high',
      })
      return {
        nodeId: node.id,
        ok: false,
        error,
        durationMs: Date.now() - start,
        provider: null,
        model: null,
        messagesCreated: 1,
        ...(nodeResult.warnings?.length ? { warnings: nodeResult.warnings } : {}),
      }
    }

    const output = noKeyFallback ?? nodeResult.state
    const warnings = [
      ...(nodeResult.warnings ?? []),
      ...(noKeyFallback ? [noKeyFallback] : []),
    ]
    // Empty content output is a failed step naming the helper.
    if (
      ['llm', 'ask', 'executeWorkflow'].includes(node.type) &&
      nodeResult.status !== 'skipped' &&
      !String(output ?? '').trim()
    ) {
      const error = `${agent?.name ?? 'The helper'} returned an empty answer for the "${node.name}" step.`
      await failTask(taskId, userId, workflowRunId, error)
      return {
        nodeId: node.id,
        ok: false,
        error,
        durationMs: Date.now() - start,
        provider: nodeResult.provider,
        model: nodeResult.model,
        messagesCreated: 0,
        ...(warnings.length ? { warnings } : {}),
      }
    }

    // Write result into shared context and emit a result message.
    await updateSharedContext(userId, workflowRunId, {
      intermediateResults: { [node.id]: output },
    })

    await createMessage({
      userId,
      workflowId: workflowRunId,
      workflowRunId,
      fromAgentId: agent?._id ?? 'system',
      toAgentId: undefined,
      taskId,
      type: 'result',
      text: output,
      payload: { nodeId: node.id, provider: nodeResult.provider, model: nodeResult.model },
    })

    await completeTask(taskId, userId, workflowRunId, output)

    return {
      nodeId: node.id,
      ok: true,
      output,
      durationMs: Date.now() - start,
      provider: nodeResult.provider,
      model: nodeResult.model,
      messagesCreated: 1,
      ...(warnings.length ? { warnings } : {}),
      // R1: carry the skip through — the sequential loop's critic guard
      // needs it (a skipped node's state is the input echo, not
      // generated content, so it is never evaluated).
      skipped: nodeResult.status === 'skipped',
      ...(nodeResult.askedAgent ? { askedAgent: nodeResult.askedAgent } : {}),
      ...(nodeResult.summary ? { summary: nodeResult.summary } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await failTask(taskId, userId, workflowRunId, message)
    return {
      nodeId: node.id,
      ok: false,
      error: message,
      durationMs: Date.now() - start,
      provider: null,
      model: null,
    }
  }
}

/**
 * Map each workflow node to its agent (via config.agentId or the owner agent).
 *
 * Loads every agent a node config names and checks it belongs to the caller.
 * A reference to an agent that does not exist or is not yours throws an
 * honest error — it never silently falls back to the owner agent.
 */
async function resolveNodes(
  db: Awaited<ReturnType<typeof getDb>>,
  userId: string,
  nodes: WorkflowNode[],
  ownerAgent: Agent,
): Promise<ResolvedNode[]> {
  const ids = referencedAgentIds(nodes)
  const agentsById = new Map<string, Agent>()
  if (ids.length > 0) {
    const validIds = ids.filter((id) => ObjectId.isValid(id))
    if (validIds.length > 0) {
      const found = (await db
        .collection('agents')
        .find(
          // No userApiKey projection here: a node runs on its agent's own
          // saved key (M15), resolved in runNodeExecution.
          { _id: { $in: validIds.map((id) => new ObjectId(id)) }, userId },
        )
        .toArray()) as unknown as Agent[]
      for (const agent of found) agentsById.set(String(agent._id), agent)
    }
  }
  return resolveNodeAgents(nodes, ownerAgent, agentsById)
}

/** Build the user prompt from the execution context (Phase 6 input shape). */
function buildUserPrompt(ctx: {
  originalInput: string
  previousResults: Record<string, unknown>
  sharedContext: AgentExecutionContext['sharedContext']
  node: WorkflowNode
}): string {
  const parts: string[] = []

  parts.push(`Original request: ${ctx.originalInput}`)

  if (ctx.sharedContext.variables && Object.keys(ctx.sharedContext.variables).length > 0) {
    parts.push(`\nContext variables:\n${JSON.stringify(ctx.sharedContext.variables, null, 2)}`)
  }

  const prior = Object.entries(ctx.previousResults)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([nodeId, output]) => `Result from "${nodeId}":\n${String(output)}`)
  if (prior.length > 0) {
    parts.push(`\nPrevious results:\n${prior.join('\n\n---\n\n')}`)
  }

  if (ctx.sharedContext.intermediateResults && Object.keys(ctx.sharedContext.intermediateResults).length > 0) {
    parts.push(`\nIntermediate results:\n${JSON.stringify(ctx.sharedContext.intermediateResults, null, 2)}`)
  }

  parts.push(`\nCurrent node: "${ctx.node.name}" (${ctx.node.type})`)
  parts.push(`Description: ${ctx.node.description || '(none)'}`)

  return parts.join('\n')
}

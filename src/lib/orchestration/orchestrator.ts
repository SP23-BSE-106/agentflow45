/**
 * Multi-agent orchestrator engine (implementation plan Phase 5 + Phase 6).
 *
 * Responsible for executing a workflow graph as a set of cooperating agents.
 * Supports three modes:
 *   - sequential: nodes execute one after another in topological order.
 *   - parallel: independent branches run concurrently with bounded
 *     concurrency; aggregator nodes wait for all their dependencies.
 *   - supervisor: a supervisor agent generates a structured execution plan
 *     from a natural-language request, then executes it.
 *   - team: the agents named by the workflow's nodes work the job
 *     together, talking to each other in a turn-taking conversation loop
 *     (see teamLoop.ts).
 *
 * Modules it composes:
 *   - taskManager         — task lifecycle (pending → running → completed/failed)
 *   - messageBus          — structured agent-to-agent messages
 *   - contextManager      — shared run context (intermediate results, decisions)
 *   - dependencyResolver  — topological order + cycle detection
 *   - scheduler           — bounded-concurrency parallel execution
 *   - supervisor          — plan generation, validation, execution
 */

import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'
import { getExecutionBudget } from '@/lib/permissions'

import { completeTask, createTask, failTask, updateTaskStatus } from './taskManager'
import { createMessage } from './messageBus'
import { getSharedContext, getTeamTurnContext, updateSharedContext } from './contextManager'
import { topologicalSort } from './dependencyResolver'
import { scheduleParallel, type SchedulerConfig } from './scheduler'
import {
  executeSupervisorPlan,
  generateSupervisorPlan,
  listAvailableAgents,
  validateSupervisorPlan,
} from './supervisor'
import {
  decideRecovery,
  DEFAULT_RETRY_POLICY,
  evaluateAndReviseOutput,
  findCriticAgent,
  retryTaskWithFeedback,
} from './evaluator'
import { chooseBranchEdge } from '@/lib/workflow/branching'
import {
  collectDownstreamIds,
  evaluateCondition,
} from '@/lib/workflow/condition'
import { resolveNodeAgents, referencedAgentIds } from './resolveNodes'
import { resolveRunAgentKey, resolveRunAgentKeys } from './resolveTeammate'
import type { AgentKey } from '@/lib/llm'
import { runTeamConversation } from './teamLoop'
import { runAgentChat } from './agentChat'
import type { TeamAgent } from './teamTypes'
import { runWorkflowNode } from '@/lib/workflow/nodeRunner'
import { noKeyFallbackForFailedStep } from '@/lib/workflow/agentCall'
import { recordCheckpoint } from '@/lib/execution/checkpoints'
import { toStoredSteps, type StepLike, type StoredStep } from '@/lib/mongo/workflowRun'
import { parseTopK } from '@/lib/rag/grounding'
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

/**
 * Default scheduler configuration for parallel runs.
 */
const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  maxConcurrentTasks: 5,
  maxRunDurationMs: 300_000, // 5 minutes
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
    result.skipped === true || result.error === 'skipped' || result.error === 'dependency_failed'
  const step: StepLike = {
    nodeId: node.id,
    name: node.name,
    type: node.type,
    status: skipped ? 'skipped' : result.ok ? 'ok' : 'failed',
    summary: skipped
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
 * Chat mode (Job 3, Phase 2 — Lane E, additive branch): a live chat
 * between two whole agents, with no workflow graph. The orchestrator
 * owns no graph, nodes, or tasks here — `runAgentChat` owns the run
 * row, the loop, and the steps; this branch only maps its result onto
 * the orchestration result shape (same mapping as the team branch:
 * completed → 1 task completed, anything else → 1 task failed, and the
 * precise chat status rides inside `output`). The execution event is
 * best-effort: the run row is already finalised by `runAgentChat`, so
 * a failed event write must never turn a finished chat into a 500.
 */
async function executeAgentChat(args: {
  db: Awaited<ReturnType<typeof getDb>>
  userId: string
  agentId: string
  secondAgentId?: string
  input: string
  topK?: number
  maxExchanges?: number
  timeBudgetMs?: number
}): Promise<OrchestrationResult> {
  if (!args.secondAgentId || args.secondAgentId === args.agentId) {
    throw new Error('A chat needs exactly two different agents.')
  }
  const result = await runAgentChat({
    userId: args.userId,
    agentIds: [args.agentId, args.secondAgentId],
    task: args.input,
    ...(args.maxExchanges !== undefined ? { maxExchanges: args.maxExchanges } : {}),
    ...(args.timeBudgetMs !== undefined ? { timeBudgetMs: args.timeBudgetMs } : {}),
    ...(args.topK !== undefined ? { topK: args.topK } : {}),
  })
  const status =
    result.status === 'completed'
      ? 'completed'
      : result.status === 'cancelled'
        ? 'cancelled'
        : 'failed'
  const tasksCompleted = status === 'completed' ? 1 : 0
  const tasksFailed = status === 'completed' ? 0 : 1
  await args.db
    .collection('execution_events')
    .insertOne({
      userId: args.userId,
      workflowRunId: result.runId,
      type: status === 'completed' ? 'run.completed' : 'run.failed',
      payload: {
        tasksCompleted,
        tasksFailed,
        messagesCreated: result.messagesCreated,
        durationMs: result.durationMs,
        mode: 'chat',
      },
      createdAt: new Date(),
    })
    .catch(() => undefined)
  return {
    runId: result.runId,
    status,
    output: {
      text: result.finalText,
      transcript: result.transcript,
      ...(result.status === 'completed'
        ? {}
        : { error: result.note ?? 'Chat did not complete.', status: result.status }),
    },
    tasksCompleted,
    tasksFailed,
    messagesCreated: result.messagesCreated,
    durationMs: result.durationMs,
    // Merge R5: surface the engine's real LLM-call count so the UI
    // counter (C7) shows a measured number, not the "at least N" floor.
    llmCalls: result.llmCalls,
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
  const { agentId, input, userId, mode, existingRunId, conversational } = request
  const startedAt = Date.now()

  const db = await getDb()

  // ── Chat mode (Job 3, Phase 2): no workflow graph exists for a chat —
  // the two agents ARE the work — so this branch runs before the graph
  // load below and returns early. Everything else in `orchestrate`
  // (sequential / parallel / supervisor / team) is untouched.
  if (mode === 'chat') {
    return executeAgentChat({
      db,
      userId,
      agentId,
      secondAgentId: request.secondAgentId,
      input,
      topK: request.topK,
      maxExchanges: request.maxExchanges,
      timeBudgetMs: request.timeBudgetMs,
    })
  }

  // ── 1. Load agent and workflow ───────────────────────────────────────
  const agent = (await db.collection('agents').findOne({
    _id: new ObjectId(agentId),
    userId,
  })) as unknown as Agent
  if (!agent) {
    throw new Error('Agent not found')
  }

  // A resumed run keeps its own stored graph; a fresh run uses the agent's.
  let existingRun: Record<string, unknown> | null = null
  if (existingRunId) {
    existingRun = (await db.collection('workflow_runs').findOne({
      _id: new ObjectId(existingRunId),
      userId,
    })) as unknown as Record<string, unknown> | null
    if (!existingRun) throw new Error('Run not found')
  }

  const graph: WorkflowGraph | null =
    (existingRun?.workflow as WorkflowGraph | null) ?? agent.workflow ?? null
  if (!graph || !graph.nodes || graph.nodes.length === 0) {
    throw new Error('Agent has no executable workflow graph')
  }
  const budget = await getExecutionBudget(userId)
  if (graph.nodes.length > budget.maxTasksPerRun) {
    throw new Error(
      `Workflow exceeds the maximum of ${budget.maxTasksPerRun} tasks per run`,
    )
  }

  // H18: one topK source of truth. Explicit request value wins, else the
  // saved workspace default, else 3 — parseTopK clamps to 1..50, the same
  // rule rag/query, /api/execute and the RAG node all use. The old
  // hardcoded topK: 3 in runNodeExecution ignored the saved setting, so
  // "Run helpers together" retrieved 3 while Execute retrieved up to 50.
  // Resumed runs re-enter through orchestrate(), so they resolve the same way.
  const workspaceSettings = await db.collection('workspace_settings').findOne({ userId })
  const effectiveTopK = parseTopK(request.topK ?? workspaceSettings?.defaults?.topK, 3)

  // ── Find a critic / fact-checker agent for quality evaluation (Phase 9) ──
  // Query by role instead of loading the whole collection: the critic is the
  // first agent whose stored role is 'critic' or 'fact_checker'. A critic
  // agent can only be found because POST/PATCH now actually write `role`
  // (P1-1). When there is none, evaluation still runs — on the built-in
  // default critic (the evaluator's own system prompt, no agent row
  // needed). A run with no critic agent must never look as if it passed
  // criticism by skipping evaluation silently.
  const critic = await findCriticAgent(userId)

  // B-M1/B-M5: ONE candidate list + ONE dead-key set for the whole
  // orchestrated run, shared across every turn (team loop, supervisor
  // plan + turns, critic, retries, node executions). The orchestrator
  // has no caller/BYOK key (known gap — /api/orchestrate accepts none),
  // so the list starts from the run's first stored/agent key. A
  // resolution failure here is not fatal: the per-node paths resolve
  // their own list and the env chain still runs.
  const runAgentKeys = await resolveRunAgentKeys(undefined, userId).catch(() => [])
  const runDeadKeys = new Set<string>()
  const runKeys = { agentKeys: runAgentKeys, deadKeys: runDeadKeys }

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
  const runSecrets = runAgentKeys.map((k) => k.key)

  // ── 3. Resolve nodes to agents and validate graph ────────────────────
  // resolveNodes loads every agent a node config names and checks ownership;
  // a reference to an agent that does not exist or is not yours fails the
  // run honestly instead of silently running it as the owner agent.
  let resolved: ResolvedNode[]
  try {
    resolved = await resolveNodes(db, userId, graph.nodes, agent)
  } catch (error) {
    await db
      .collection('workflow_runs')
      .updateOne({ _id: runResult.insertedId, userId }, { $set: { status: 'failed', steps: [] } })
    throw error
  }
  let orderedIds: string[]
  try {
    orderedIds = topologicalSort(graph.nodes, graph.edges || [])
  } catch (error) {
    await db
      .collection('workflow_runs')
      .updateOne({ _id: runResult.insertedId, userId }, { $set: { status: 'failed', steps: [] } })
    throw error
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
  // Expected completions: the graph size, except supervisor mode counts plan
  // tasks (not graph nodes) and skipped branch nodes do not count at all.
  let expectedCompletions = orderedIds.length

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
    expectedCompletions = orderedIds.length - skippedBranchNodeIds(graph.nodes, graph.edges || [], conditionOutcomes).size
  } else if (mode === 'supervisor') {
    const supervisorResult = await executeSupervisorMode(
      userId,
      runId,
      agent,
      input,
      () =>
        db.collection('agent_messages').countDocuments({ userId, workflowRunId: runId }),
      isCancelled,
      conversational,
      runKeys,
    )
    tasksCompleted = supervisorResult.completed
    tasksFailed = supervisorResult.failed
    messagesCreated = supervisorResult.messagesCreated
    finalOutput = supervisorResult.finalOutput
    runSteps.push(...supervisorResult.steps)
    expectedCompletions = supervisorResult.total
  } else if (mode === 'team') {
    // Team mode (multi-agent conversation loop, Lane A): the agents named
    // by the workflow's nodes work the job together, talking to each
    // other. The owner agent leads; every other distinct node agent joins.
    // (Merge note: Lane A's hunk compared `(mode as string) === 'team'`
    // because 'team' was not yet in the types; the merge added 'team' to
    // OrchestrationMode + the zod enum, so the direct comparison applies.)
    const team: TeamAgent[] = []
    const seenTeamIds = new Set<string>()
    const addToTeam = (candidate: Agent | null) => {
      if (!candidate) return
      const id = String(candidate._id)
      if (seenTeamIds.has(id)) return
      seenTeamIds.add(id)
      team.push({
        id,
        name: candidate.name,
        role: candidate.role,
        systemPrompt: candidate.systemPrompt,
        model: candidate.model,
        maxTokenBudget: candidate.maxTokenBudget,
      })
    }
    addToTeam(agent)
    for (const resolvedNode of resolved) addToTeam(resolvedNode.agent)
    const teamResult = await runTeamConversation(
      {
        userId,
        workflowId: runId,
        workflowRunId: runId,
        task: input,
        team,
        timeBudgetMs: budget.maxRunDurationMs,
        agentKeys: runAgentKeys,
        deadKeys: runDeadKeys,
      },
      { isCancelled },
    )
    tasksCompleted = teamResult.status === 'completed' ? 1 : 0
    tasksFailed = teamResult.status === 'completed' ? 0 : 1
    messagesCreated = teamResult.messagesCreated
    // Run-step-summary (Lane C): one step per agent turn, in transcript
    // order. A turn has no per-turn timing, so durationMs is 0 (the
    // mapper's "unknown" value) rather than an invented number.
    runSteps.push(
      ...teamResult.transcript.map((entry, i) => ({
        nodeId: entry.messageId ?? `team-turn-${i + 1}`,
        name: entry.fromName,
        type: 'team',
        status: 'ok' as const,
        summary: entry.text,
        durationMs: 0,
      })),
    )
    finalOutput =
      teamResult.status === 'completed'
        ? { text: teamResult.finalText, transcript: teamResult.transcript }
        : {
            error: teamResult.note ?? 'Team run did not complete.',
            status: teamResult.status,
            text: teamResult.finalText,
            transcript: teamResult.transcript,
          }
    expectedCompletions = 1
  } else {
    // Sequential mode (Phase 6) with evaluation + recovery (Phase 9 + 10).
    for (const nodeId of orderedIds) {
      if (await isCancelled()) {
        finalOutput = { error: 'Workflow cancelled' }
        break
      }
      if (Date.now() - startedAt >= budget.maxRunDurationMs) {
        finalOutput = { error: 'Execution duration budget exceeded' }
        break
      }
      const currentMessageCount = await db.collection('agent_messages').countDocuments({
        userId,
        workflowRunId: runId,
      })
      if (currentMessageCount >= budget.maxMessagesPerRun) {
        finalOutput = { error: 'Execution message budget exceeded' }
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
      const existingTask = await db
        .collection('agent_tasks')
        .find({ userId, workflowRunId: runId, title: resolvedNode.node.name })
        .sort({ createdAt: -1 })
        .limit(1)
        .toArray()
        .then((rows) => rows[0])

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
        resolved.map((r) => String(r.agent?._id ?? '')),
        runKeys,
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
      messagesCreated += nodeResult.messages?.length ?? 0

      // Run-step-summary (Lane C): one step per executed node. The object
      // is mutated below when a critic revision or a recovery retry
      // replaces the node's output, so the stored step says what the node
      // finally produced.
      const runStep: StepLike = nodeResultToStep(resolvedNode.node, nodeResult)
      runSteps.push(runStep)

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
            keyOptions: { agentKeys: runAgentKeys, deadKeys: runDeadKeys },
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

          const retryResult = await retryTaskWithFeedback(
            taskId,
            userId,
            runId,
            fallbackAgent,
            [lastError],
            input,
            previousResults,
            retryPolicy.backoffMs,
            { agentKeys: runAgentKeys, deadKeys: runDeadKeys },
          )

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
              keyOptions: { agentKeys: runAgentKeys, deadKeys: runDeadKeys },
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
  }

  // ── 6. Finalise the run ─────────────────────────────────────────────
  // The expected count depends on the mode: supervisor runs count plan
  // tasks, not graph nodes (comparing plan completions against graph nodes
  // reported a fully successful supervisor plan as failed), and nodes
  // skipped by a condition branch do not count in any mode.
  //
  // Run-step-summary (Lane C): pruned branch nodes never executed, so
  // they have no execution result — but sequential mode knows exactly
  // which they are (skippedNodeIds), so they are recorded as 'skipped'
  // steps in graph order. Parallel/supervisor already record their
  // skipped steps inside their own collectors, so this is sequential-only.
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

  await db
    .collection('workflow_runs')
    .updateOne(
      { _id: runResult.insertedId, userId },
      {
        $set: {
          status,
          output: finalOutput,
          finishedAt: new Date(),
          durationMs,
          steps: storedSteps,
        },
      },
    )

  await db.collection('execution_events').insertOne({
    userId,
    workflowRunId: runId,
    type: status === 'completed' ? 'run.completed' : 'run.failed',
    payload: { tasksCompleted, tasksFailed, messagesCreated, durationMs, mode },
    createdAt: new Date(),
  })

  return {
    runId,
    status,
    output: finalOutput,
    tasksCompleted,
    tasksFailed,
    messagesCreated,
    durationMs,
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
 * and re-fires no completed step. Supervisor and team runs have no
 * per-node checkpoint to resume from, so they still refuse with a clear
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
  if (!run) throw new Error('Run not found')
  if (run.status === 'completed' || run.status === 'cancelled') {
    throw new Error(`Cannot resume a run in '${run.status}' state`)
  }

  const mode = run.mode || 'sequential'
  if (mode !== 'sequential' && mode !== 'parallel') {
    // AF-003: kept as an explicit refusal, not a silent re-run — a
    // supervisor/team run has no per-node checkpoint to resume from,
    // and re-entering it would duplicate tasks and re-fire side
    // effects. Parallel resume was added by AF-013/014 (executeParallel
    // reuses its up-front task rows); supervisor and team stay blocked,
    // A failed one must be started fresh instead.
    throw new Error(
      'Cannot resume: only sequential and parallel runs can be resumed from a checkpoint. ' +
        'Start a new run instead — supervisor and team runs cannot resume mid-run.',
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
  const node = nodes.find((n) => n.name === task.title)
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

  let agent: Agent | null = null
  if (run.agentId && ObjectId.isValid(String(run.agentId))) {
    // No userApiKey projection here: re-executing a failed task must run
    // it on the same key the first attempt used (M15).
    agent = (await db.collection('agents').findOne(
      { _id: new ObjectId(String(run.agentId)), userId },
    )) as unknown as Agent | null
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
      { _id: new ObjectId(runId), userId },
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
  if (allTasks.length > 0 && allTasks.every((t) => t.status === 'completed')) {
    await db.collection('workflow_runs').updateOne(
      { _id: new ObjectId(runId), userId },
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
}> {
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
      const node = resolved.find((r) => r.node.name === row.title)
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
          resolved.map((r) => String(r.agent?._id ?? '')),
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
        const keyOptions = { agentKeys: runKeys?.agentKeys, deadKeys: runKeys?.deadKeys }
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

            const retryResult = await retryTaskWithFeedback(
              taskId,
              userId,
              workflowRunId,
              fallbackAgent,
              [lastError],
              originalInput,
              previousResults,
              retryPolicy.backoffMs,
              keyOptions,
            )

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

    messagesCreated += result.messages?.length ?? 0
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
  }
}

/**
 * Supervisor mode: generate a plan from the natural-language request,
 * validate it, then execute the tasks via the bounded-concurrency scheduler.
 */
async function executeSupervisorMode(
  userId: string,
  workflowRunId: string,
  agent: Agent,
  input: string,
  getMessageCount: () => Promise<number>,
  isCancelled: () => Promise<boolean>,
  conversational?: boolean,
  /** ONE candidate list + dead-key set for the run (B-M1/B-M5). */
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> },
): Promise<{
  completed: number
  failed: number
  messagesCreated: number
  finalOutput: unknown
  /** Plan task count — the expected-completion denominator for this mode. */
  total: number
  /** Plan step + one step per plan task, in plan order (Lane C). */
  steps: StepLike[]
}> {
  // ── List available agents for plan selection ───────────────────────
  const agentSummaries = await listAvailableAgents(userId)

  // ── Generate the plan ──────────────────────────────────────────────
  const planStartedAt = Date.now()
  const plan = await generateSupervisorPlan(userId, input, agentSummaries, {
    conversational,
    agentKeys: runKeys?.agentKeys,
    deadKeys: runKeys?.deadKeys,
  })

  // ── Validate the plan ──────────────────────────────────────────────
  const validation = validateSupervisorPlan(plan, agentSummaries)
  if (!validation.valid) {
    throw new Error(`Supervisor plan invalid: ${validation.errors.join('; ')}`)
  }

  // ── Load full agent documents (needed for execution) ───────────────
  const db = await getDb()
  const agents = await db
    .collection('agents')
    .find({ userId })
    .toArray() as unknown as Agent[]

  // ── Execute the plan ───────────────────────────────────────────────
  const result = await executeSupervisorPlan(
    userId,
    workflowRunId,
    plan,
    agents,
    { originalInput: input, getMessageCount, isCancelled, conversational, agentKeys: runKeys?.agentKeys, deadKeys: runKeys?.deadKeys },
  )

  // ── Persist the plan and objective to shared context ───────────────
  await updateSharedContext(userId, workflowRunId, {
    variables: {
      supervisorObjective: plan.objective,
      supervisorCompletionCriteria: plan.completionCriteria,
    },
  })

  // Run-step-summary (Lane C): the plan tasks run inside
  // executeSupervisorPlan (supervisor.ts — outside this lane's file
  // set), which returns counts only, so the per-task step data is read
  // back from the agent_tasks rows it created (title = description
  // slice, status/output/error/timing). A plan step records the plan
  // generation itself. A task row that never completed (scheduler
  // cancel) is 'skipped', never 'failed'.
  const steps: StepLike[] = [
    {
      nodeId: 'supervisor-plan',
      name: 'Supervisor plan',
      type: 'supervisor',
      status: 'ok',
      summary: plan.objective,
      durationMs: Date.now() - planStartedAt,
    },
  ]
  const taskRows = (await db
    .collection('agent_tasks')
    .find({ userId, workflowRunId })
    .sort({ createdAt: 1 })
    .toArray()) as unknown as Array<Record<string, unknown>>
  const usedRows = new Set<number>()
  for (const planTask of plan.tasks) {
    const title = planTask.description.slice(0, 120)
    const rowIdx = taskRows.findIndex((row, i) => !usedRows.has(i) && row.title === title)
    const row = rowIdx >= 0 ? taskRows[rowIdx] : null
    if (rowIdx >= 0) usedRows.add(rowIdx)
    const taskStatus = typeof row?.status === 'string' ? row.status : ''
    const status: StoredStep['status'] =
      taskStatus === 'completed' ? 'ok' : taskStatus === 'failed' ? 'failed' : 'skipped'
    const errorText = typeof row?.error === 'string' ? row.error : ''
    steps.push({
      nodeId: planTask.temporaryId,
      name: planTask.description,
      type: 'supervisor_task',
      status,
      summary:
        status === 'failed'
          ? stepSummaryText(errorText)
          : stepSummaryText(row?.output ?? ''),
      durationMs: row ? taskRowDurationMs(row) : 0,
      ...(status === 'failed' && errorText ? { error: errorText } : {}),
    })
  }

  return { ...result, total: plan.tasks.length, steps }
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
  teamAgentIds: Array<string | undefined | null> = [],
  /** ONE candidate list + dead-key set for the run (B-M1/B-M5). */
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> },
): Promise<{ taskId: string; result: NodeExecutionResult }> {
  const task = await createTask({
    userId,
    workflowRunId,
    agentId: agent?._id ?? 'system',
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
    teamAgentIds,
    runKeys,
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
  teamAgentIds: Array<string | undefined | null> = [],
  /** ONE candidate list + dead-key set for the run (B-M1/B-M5). When
   * absent (resume/retry entries) the list is resolved here per node
   * and the dead set is fresh per node. */
  runKeys?: { agentKeys?: AgentKey[]; deadKeys?: Set<string> },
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
    // Team runs only: fetch the blackboard (whole conversation + shared
    // context) for this agent's turn. Single-agent runs are a no-op
    // inside getTeamTurnContext (no DB read, empty text), so their
    // prompts stay byte-identical.
    const teamContext = await getTeamTurnContext(userId, workflowRunId, teamAgentIds)
    const latestResult = (): string => {
      const values = Object.values(previousResults).filter((v) => v !== undefined && v !== null)
      return values.length > 0 ? String(values[values.length - 1]) : originalInput
    }
    const input =
      node.type === 'llm'
        ? buildUserPrompt({ originalInput, previousResults, sharedContext, node, blackboardText: teamContext.blackboardText })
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
    const agentKey = await resolveRunAgentKey(agent, userId)
    const runList =
      runKeys?.agentKeys ??
      (await resolveRunAgentKeys(agent, userId).catch(() => []))
    const keyId = (key: AgentKey): string =>
      `${key.provider.trim().toLowerCase()}:${key.key.slice(-4)}`
    const agentKeys = agentKey
      ? [agentKey, ...runList.filter((key) => keyId(key) !== keyId(agentKey))]
      : runList
    const nodeResult = await runWorkflowNode({
      node,
      agent,
      userId,
      input,
      originalInput,
      topK,
      agentKey,
      agentKeys,
      deadKeys: runKeys?.deadKeys ?? new Set<string>(),
      // The orchestrator owns this run id — pass it so an 'ask' node can
      // record its question + reply instead of failing honestly.
      workflowRunId,
    })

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
      }
    }

    const output = noKeyFallback ?? nodeResult.state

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
      messages: [],
      // R1: carry the skip through — the sequential loop's critic guard
      // needs it (a skipped node's state is the input echo, not
      // generated content, so it is never evaluated).
      skipped: nodeResult.status === 'skipped',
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
  /** Rendered team blackboard; absent/empty for single-agent runs. */
  blackboardText?: string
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

  // Team runs only: the shared blackboard (whole conversation + shared
  // context), rendered by getTeamTurnContext. Empty for single-agent runs,
  // so their prompts are byte-identical to before.
  if (ctx.blackboardText) {
    parts.push(`\n${ctx.blackboardText}`)
  }

  parts.push(`\nCurrent node: "${ctx.node.name}" (${ctx.node.type})`)
  parts.push(`Description: ${ctx.node.description || '(none)'}`)

  return parts.join('\n')
}

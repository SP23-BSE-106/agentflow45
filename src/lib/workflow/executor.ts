import type { WorkflowGraph } from '@/lib/mongo/workflow'
import type { AgentKey, InferenceFailure } from '@/lib/llm'
import type { Agent } from '@/lib/mongo/agent'
import type { AgentCallContext, AskedAgent } from '@/lib/workflow/agentCall'
import type { StepEvent, StepEventHandler } from '@/lib/workflow/executeStream'
import { stepStartedMessage } from '@/lib/workflow/executeStream'
import { runWorkflowNode, type RunContext, type SupportClassification } from '@/lib/workflow/nodeRunner'
import { chooseBranchEdge } from '@/lib/workflow/branching'
import { parseTopK } from '@/lib/rag/grounding'
import type { AgentFileScope } from '@/lib/rag/agentFileScope'
import { validateWorkflowGraph } from '@/lib/workflow/condition'
import { scrubPlainAnswer } from '@/lib/workflow/plainAnswer'
import {
  DEFAULT_RETRY_POLICY,
  evaluateTaskOutput,
  findCriticAgent,
  isRetryableError,
  waitForBackoff,
  type RetryPolicy,
} from '@/lib/orchestration/evaluator'

export type TraceStepStatus = 'ok' | 'failed' | 'skipped'

export type TraceStep = {
  nodeId: string
  name: string
  type: string
  ok: boolean
  durationMs: number
  summary: string
  /** The failing step's own detail (e.g. the provider's rejection), when it has one — the summary stays short for the log, the detail is what a caller shows. */
  error?: string
  /**
   * Honest outcome for the stored step (agent-identity A4(c)): 'skipped'
   * when a node did nothing on purpose (RAG with no documents in the
   * base). Absent means the status derives from `ok` as before.
   */
  status?: TraceStepStatus
  /** Per-attempt records (B-M4): provider + model + source + last-4 +
   * status for every key the step tried. Last-4 only, never key material. */
  failures?: InferenceFailure[]
  /**
   * Support workflow (S3): the classifier step's structured
   * classification, so the run record shows what was classified.
   */
  classification?: SupportClassification
  /**
   * Critic evaluation (R1): the critic's verdict on this step's
   * output, when the step was evaluated (content nodes on runs that
   * carry a workflow run id). Advisory on this path — a failed
   * evaluation never fails the step; the durable record is the
   * `evaluation.created` event, this is the trace's copy of it.
   */
  evaluation?: { passed: boolean; overallScore: number; feedback: string[] }
  /**
   * Post-answer grounding verification (R4): set on answer-role LLM
   * steps whose run retrieved grounded sources — false exactly when
   * the answer cited a document that was not retrieved, with
   * `citationCheck.invented` naming it. Absent when nothing was
   * verified. The run's top-level `grounded` derives from these.
   */
  grounded?: boolean
  citationCheck?: { cited: string[]; invented: string[] }
  /** Support workflow (S3): the route a condition step tested ('A'–'D'). */
  route?: 'A' | 'B' | 'C' | 'D'
  /** Support workflow (S2): the suggest step's generated questions. */
  suggestions?: string[]
  /**
   * Job 2 (S7, Lane E repair E1): the node's config.role ('greet' |
   * 'suggest' | 'classify' | 'answer' | undefined) — carried so the
   * partial-success rule can tell an answering LLM step from a
   * classifier/greet/suggest one. Extend, don't replace.
   */
  role?: string
  /**
   * Job 3, Phase 1 (coordinator interface I3): the agent this step
   * asked, with B's name and the child run id. Extend-only.
   */
  askedAgent?: AskedAgent
}

/**
 * The step-outcome view shared by both executors and runWorkflow:
 * anything with a name, a type, an ok flag, and optional detail. Trace
 * steps and item-executor node results both fit it.
 */
export type StepOutcomeView = {
  name: string
  type: string
  ok: boolean
  error?: string
  summary?: string
  status?: string
  /** Job 2 (S7, E1): the node's config.role, when the step carries it. */
  role?: string
  /** Job 3, Phase 1 (I3): the agent this step asked, when it asked one. */
  askedAgent?: AskedAgent
}

/** Plain-words name for one failed step: "The 'Retrieve Context' step failed: …" */
export function describeStepFailure(step: StepOutcomeView): string {
  const detail = (step.error ?? step.summary ?? 'it failed').trim() || 'it failed'
  return `The '${step.name}' step failed: ${detail}`
}

/** Plain-words name for one skipped step: "The 'Retrieve Context' step was skipped: …" */
export function describeStepSkipped(step: StepOutcomeView): string {
  const detail = (step.summary ?? step.error ?? 'it was skipped').trim() || 'it was skipped'
  return `The '${step.name}' step was skipped: ${detail}`
}

/**
 * Live per-step stream (G6a): build the SSE events for one trace step.
 * `stepStartedEvent` fires before the node runs; `stepFinishedEvent`
 * fires after, carrying the exact TraceStep the trace holds — the
 * builder (wave-2 G6b) paints from `step`, and the message is the
 * plain-words text it shows. A failed step's message is the same
 * `describeStepFailure` text the builder already shows on a failed card.
 */
export function stepStartedEvent(node: { nodeId: string; name: string; type: string }): StepEvent {
  return {
    type: 'step-started',
    nodeId: node.nodeId,
    name: node.name,
    nodeType: node.type,
    message: stepStartedMessage(node.name),
  }
}

export function stepFinishedEvent(step: TraceStep): StepEvent {
  const message = step.ok ? `The '${step.name}' step finished.` : describeStepFailure(step)
  return step.ok
    ? {
        type: 'step-done',
        nodeId: step.nodeId,
        name: step.name,
        nodeType: step.type,
        durationMs: step.durationMs,
        message,
        step,
      }
    : {
        type: 'step-failed',
        nodeId: step.nodeId,
        name: step.name,
        nodeType: step.type,
        durationMs: step.durationMs,
        message,
        step,
      }
}

/**
 * Partial-success semantics (agent-identity A4(b), DECIDED — the same
 * rule on both execution paths):
 *
 * - No failed steps → not partial success; warnings name only skipped
 *   steps (a skipped RAG step still deserves a plain-words note).
 * - Failed steps, but the LLM node answered (an ok LLM step exists and
 *   the run output is non-empty) AND the output node succeeded → partial
 *   success: the run is ok:true and `warnings` names every failed and
 *   skipped step. The stored steps still record the failure honestly.
 * - Failed steps without both of those → not partial success: the run
 *   fails and the caller reports the failed steps by name.
 *
 * Job 2 (S7, Lane E repair E1) — what counts as "the LLM answered":
 * only an ANSWERING LLM step. The classifier's three lines are control
 * flow, not an answer, and a skipped greet/suggest never answered
 * anything; the old rule counted ANY ok LLM step (including the
 * classifier and skipped greet/suggest nodes), so when the
 * answer/clarify LLM failed under provider quota the run returned 200
 * with the classifier output — or the raw input — served as the answer
 * (live proof run 2, P4/P5). A role-less LLM step still counts: legacy
 * answer nodes carry no role, and the clarify node carries none either.
 *
 * `outputText` is the run's final output text (the answer, when one
 * exists). A run whose LLM answered but whose output node never ran
 * (e.g. a graph with no output node, or a failure that stopped the run
 * before it) is NOT partial success under this rule.
 */
export function collectStepWarnings(
  steps: readonly StepOutcomeView[],
  outputText: string,
): { warnings: string[]; partialSuccess: boolean } {
  const failed = steps.filter((step) => !step.ok)
  const skipped = steps.filter((step) => step.ok && step.status === 'skipped')
  const warnings = [
    ...failed.map(describeStepFailure),
    ...skipped.map(describeStepSkipped),
  ]
  if (failed.length === 0) return { warnings, partialSuccess: false }
  const llmAnswered =
    steps.some(
      (step) =>
        step.type === 'llm' &&
        step.ok &&
        step.status !== 'skipped' &&
        // E1: only an answering LLM step counts — never the classifier
        // (its three lines are control flow, not an answer), never a
        // greet/suggest step. Role-less LLM steps still count: legacy
        // answer nodes and the clarify node carry no config.role.
        step.role !== 'greet' &&
        step.role !== 'suggest' &&
        step.role !== 'classify',
    ) && outputText.trim().length > 0
  const outputOk = steps.some((step) => step.type === 'output' && step.ok)
  return { warnings, partialSuccess: llmAnswered && outputOk }
}

export type ExecutionResult = {
  output: string
  trace: TraceStep[]
  sources: Array<{ text: string; similarity: number; documentId?: string; documentName?: string | null }>
  provider: string | null
  model: string | null
  /** Support workflow (S2): suggested questions from the opening run. */
  suggestions?: string[]
}

/**
 * Single-agent graph run. Node behaviour lives in exactly one place —
 * src/lib/workflow/nodeRunner.ts — which the multi-agent orchestrator also
 * calls, so the same graph cannot mean two different things depending on
 * which endpoint ran it.
 *
 * Traversal is breadth-first from the trigger node. A Condition node follows
 * only the outgoing edge the one shared branch-selection rule picks
 * (`chooseBranchEdge` in `src/lib/workflow/branching.ts` — label match
 * wins; unlabeled → first edge true / last edge false), the same rule the
 * orchestrator uses, so the same graph + input branches identically on
 * every execution path.
 */
export async function executeWorkflow(graph: WorkflowGraph, input: string, userId: string, options?: { topK?: number; agentKey?: AgentKey; agent?: Agent | null; agentKeys?: AgentKey[]; deadKeys?: Set<string>; greet?: boolean; history?: Array<{ role: 'user' | 'assistant'; text: string }>; opening?: boolean; agentCall?: AgentCallContext; /**
   * Live per-step stream (G6a): invoked once per step — `step-started`
   * before the node runs, `step-done` / `step-failed` after — with the
   * exact TraceStep the trace holds. Absent = no streaming, as today.
   */
  onStep?: StepEventHandler; /**
   * The workflow run this walk belongs to (R1): when present, every
   * content node's output is evaluated by the critic and the
   * evaluation is recorded against this run. Absent (direct
   * executeWorkflow callers with no run row, e.g. the opening
   * subgraph) = no evaluation — an evaluation event belongs to a
   * run, and there is none to attach it to. runWorkflow passes its
   * pre-generated run id here.
   */
  workflowRunId?: string; /**
   * Retry policy for node execution (R2): transient provider
   * failures retry up to this policy's cap, with backoff. Defaults
   * to DEFAULT_RETRY_POLICY (maxRetries 2) — the single reconciled
   * cap. Tests pass backoffMs 0 here to avoid sleeping.
   */
  retryPolicy?: RetryPolicy; /** Agent file scope for this run — suggest node reads only these files. */ documentScope?: AgentFileScope }): Promise<ExecutionResult> {
  const nodes = graph?.nodes || []
  const edges = graph?.edges || []
  const trace: TraceStep[] = []
  const sources: Array<{ text: string; similarity: number; documentId?: string; documentName?: string | null }> = []
  let provider: string | null = null
  let model: string | null = null

  // A workflow with an unsafe Condition node is refused before anything runs.
  const graphError = validateWorkflowGraph(graph)
  if (graphError) {
    trace.push({ nodeId: '', name: 'workflow', type: 'validation', ok: false, durationMs: 0, summary: graphError })
    return { output: input, trace, sources, provider, model }
  }

  if (!nodes.length) {
    return { output: input, trace, sources, provider, model }
  }

  const byId = new Map(nodes.map((node) => [node.id, node]))
  const outgoing = new Map<string, typeof edges>()
  for (const edge of edges) {
    const list = outgoing.get(edge.source) || []
    list.push(edge)
    outgoing.set(edge.source, list)
  }

  const trigger = nodes.find((node) => node.type === 'trigger') || nodes[0]
  const queue: string[] = [trigger.id]
  const visited = new Set<string>()
  let state = input
  const topK = parseTopK(options?.topK, 3)
  // Agent-identity A3 (interface 9): the greeting instruction goes to
  // the FIRST LLM node with role 'answer' (or no role) only — never to
  // greet/suggest/classify nodes. Consumed here (not in the dispatcher)
  // so a graph with several LLM nodes introduces the agent once, at the
  // first answering node. A greet-role node that already said hello on
  // the opening call does not consume it either: runWorkflow clears
  // `greet` for those runs before the walk starts.
  let greetRemaining = options?.greet ?? false
  // Support workflow (interface 6): one run-scoped context for the
  // whole walk — the classifier writes `classification`, RAG writes
  // `retrieval`, the suggest node writes `suggestions`. Fresh per run;
  // never marker text in state.
  const runContext: RunContext = { ...(options?.documentScope ? { documentScope: options.documentScope } : {}) }
  // A Condition node's verdict is control flow, not data: it decides which
  // edge is followed, but the data state passing downstream is unchanged.
  // (The old code replaced the state with 'true'/'false', so everything
  // after a condition only ever saw the verdict and the payload was lost.)
  const verdicts = new Map<string, 'true' | 'false'>()

  // Critic (R1): resolved once for the run, not per node — the stored
  // critic agent when one exists, else the built-in default critic
  // (no opt-in, no agent row needed). Only used when this walk belongs
  // to a run (options.workflowRunId); see the option's doc. A lookup
  // failure degrades to the default critic, never fails the run.
  let critic: Awaited<ReturnType<typeof findCriticAgent>> = null
  if (options?.workflowRunId) {
    try {
      critic = await findCriticAgent(userId)
    } catch {
      critic = null
    }
  }
  const retryPolicy = options?.retryPolicy ?? DEFAULT_RETRY_POLICY

  while (queue.length) {
    const id = queue.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    const node = byId.get(id)
    if (!node) continue

    const start = Date.now()
    // Live per-step stream (G6a): the step starts now — the matching
    // step-done / step-failed event fires after the node returns below.
    // A throwing stream consumer (client disconnected) must never kill
    // the run or leave it unrecorded.
    try { options?.onStep?.(stepStartedEvent({ nodeId: node.id, name: node.name, type: node.type })) } catch { /* stream gone */ }
    // O4(a) repair (Lane R): the agent is threaded through, so legacy LLM
    // nodes see the agent-level `model` fallback in runWorkflowNode. Keys
    // still resolve through `agentKey` only — the agent object carries
    // the model, never a key.
    const nodeRole = typeof node.config?.role === 'string' && node.config.role.trim() ? node.config.role.trim() : undefined
    const isAnswerNode = node.type === 'llm' && (nodeRole === undefined || nodeRole === 'answer')
    const useGreet = isAnswerNode && greetRemaining
    if (isAnswerNode) greetRemaining = false
    // Job 3, Phase 1 (I4): the nested-call context threads into
    // runWorkflowNode for the executeWorkflow node ONLY — every other
    // node type ignores it, and the depth counter is only meaningful
    // on an agent-calling step.
    // Retries (R2): a node whose provider chain failed transiently
    // retries up to the single policy cap, with backoff between
    // attempts. Only provider failures retry — a result carrying
    // per-attempt provider records (`failures`) whose error is
    // transient under the policy. A non-retryable error (dead key,
    // bad model, 400) stops at once, and a non-LLM node never
    // retries (its failures are not provider failures). When a
    // fallback model is configured, retry attempts run on it.
    const runNodeOnce = (attempt: number) => {
      const nodeForAttempt =
        attempt > 0 && retryPolicy.fallbackModel && node.type === 'llm'
          ? { ...node, config: { ...(node.config ?? {}), model: retryPolicy.fallbackModel } }
          : node
      return runWorkflowNode({ node: nodeForAttempt, userId, input: state, originalInput: input, topK, agent: options?.agent, agentKey: options?.agentKey, agentKeys: options?.agentKeys, deadKeys: options?.deadKeys, greet: attempt === 0 && useGreet, history: options?.history, opening: options?.opening, runContext, workflowRunId: options?.workflowRunId, ...((node.type === 'executeWorkflow' || node.type === 'ask') && options?.agentCall ? { agentCall: options.agentCall } : {}) })
    }
    let result = await runNodeOnce(0)
    let attempts = 0
    const attemptFailures: InferenceFailure[] = [...(result.failures ?? [])]
    while (
      !result.ok &&
      attempts < retryPolicy.maxRetries &&
      Array.isArray(result.failures) &&
      result.failures.length > 0 &&
      isRetryableError(result.error ?? result.summary ?? '', retryPolicy)
    ) {
      attempts += 1
      await waitForBackoff(retryPolicy.backoffMs)
      result = await runNodeOnce(attempts)
      attemptFailures.push(...(result.failures ?? []))
    }
    // Critic (R1): every generated output on a run is evaluated —
    // llm / ask / executeWorkflow nodes only (trigger, condition and
    // output nodes pass data through). A skipped node passes data
    // through too — its state is the input echo, not generated
    // content — so it is never evaluated. Advisory: the evaluation is
    // recorded, but a failed evaluation never fails the step. The
    // retrieved sources in runContext give groundedness real evidence.
    let evaluation: TraceStep['evaluation']
    if (
      options?.workflowRunId &&
      result.ok &&
      result.status !== 'skipped' &&
      (node.type === 'llm' || node.type === 'ask' || node.type === 'executeWorkflow') &&
      typeof result.state === 'string' &&
      result.state.trim() !== ''
    ) {
      try {
        const evaluated = await evaluateTaskOutput(
          userId,
          options.workflowRunId,
          `node:${node.id}`,
          critic,
          result.state,
          input,
          0,
          {
            agentKey: options?.agentKey,
            agentKeys: options?.agentKeys,
            deadKeys: options?.deadKeys,
            ...(runContext.sources && runContext.sources.length > 0
              ? { sources: runContext.sources }
              : {}),
          },
        )
        evaluation = {
          passed: evaluated.passed,
          overallScore: evaluated.overallScore,
          feedback: evaluated.feedback,
        }
      } catch {
        // Evaluation is advisory; a failed critic call never fails the step.
      }
    }
    // Live per-step stream (G6a): the event carries the exact step the
    // trace holds — built once, pushed, then emitted. A retried node's
    // failures accumulate across attempts, so the trace names every
    // provider attempt, not just the last one's.
    const failuresForStep = attempts > 0 ? attemptFailures : result.failures
    const traceStep: TraceStep = { nodeId: node.id, name: node.name, type: node.type, ok: result.ok, durationMs: Date.now() - start, summary: result.summary, error: result.error, ...(nodeRole ? { role: nodeRole } : {}), ...(result.status ? { status: result.status } : {}), ...(failuresForStep && failuresForStep.length > 0 ? { failures: failuresForStep } : {}), ...(result.classification ? { classification: result.classification } : {}), ...(result.route ? { route: result.route } : {}), ...(result.suggestions ? { suggestions: result.suggestions } : {}), ...(result.askedAgent ? { askedAgent: result.askedAgent } : {}), ...(evaluation ? { evaluation } : {}), ...(result.grounded !== undefined ? { grounded: result.grounded } : {}), ...(result.citationCheck ? { citationCheck: result.citationCheck } : {}) }
    trace.push(traceStep)
    try { options?.onStep?.(stepFinishedEvent(traceStep)) } catch { /* stream gone */ }
    if (result.provider) provider = result.provider
    if (result.model) model = result.model
    if (result.sources) sources.push(...result.sources)
    if (node.type === 'condition' && result.ok) {
      verdicts.set(node.id, result.state === 'true' ? 'true' : 'false')
    } else {
      state = result.state
    }

    const nextEdges = outgoing.get(id) || []
    if (node.type === 'condition' && !result.ok) {
      // A condition that failed to evaluate has no verdict: taking the
      // false branch would silently run the wrong side of the graph.
      // Neither branch runs; the failed step is already in the trace.
    } else if (node.type === 'condition' && nextEdges.length > 1) {
      const chosen = chooseBranchEdge(nextEdges, verdicts.get(id) === 'true')
      if (chosen) queue.push(chosen.target)
    } else {
      for (const edge of nextEdges) queue.push(edge.target)
    }
  }

  // Plain-words answers (Job 5, W2/W4): the run's final output text —
  // the answer the caller receives — is scrubbed HERE, once, at the
  // end of the walk. Never per node and never inside the LLM call, so
  // the state the condition chain tests and every trace summary keep
  // their raw text (the classifier's CATEGORY lines are control flow,
  // not an answer, and are never scrubbed). The two early returns
  // above echo the caller's input on a validation/empty-graph failure,
  // not an answer, so they are left untouched. runWorkflow stores this
  // same `output` on the run record, so stored and returned agree.
  return {
    output: scrubPlainAnswer(state),
    trace,
    sources,
    provider,
    model,
    ...(runContext.suggestions ? { suggestions: runContext.suggestions } : {}),
  }
}

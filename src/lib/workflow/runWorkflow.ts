/**
 * THE single run entry point (addendum 5).
 *
 * Production `POST /api/execute` and the builder's Run path both run through
 * `runWorkflow` — one function loads the graph, runs it through the one
 * shared engine, and records the run. There is no second execution path to
 * drift from this one.
 *
 * Which graph runs (addendum 4): an agent that has been deployed runs its
 * deployed snapshot (`deployedWorkflow`, taken when it was last deployed),
 * never the draft. An agent that has never been deployed runs its saved
 * workflow (the sandbox/draft path). The result says which one it was.
 *
 * Test mode (one-click deployment, Lane A, D4): `test: true` runs the
 * DRAFT on screen — even for a published agent, whose live snapshot is
 * untouched — and the run row is labelled `test: true` in run history.
 * A paused agent still refuses in test mode: paused means held.
 *
 * Grounding (P1-4): a grounded question with no documents, or with documents
 * that do not contain an answer, is refused in plain language — the LLM is
 * never asked to answer from general knowledge.
 */

import { ObjectId, type Db } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { chatCompletion, type AgentKey } from '@/lib/llm'
import {
  DEFAULT_RETRY_POLICY,
  evaluateTaskOutput,
  findCriticAgent,
  isRetryableError,
  waitForBackoff,
} from '@/lib/orchestration/evaluator'
import { resolveRunAgentKeys } from '@/lib/workflow/runKey'
import { getProviderPreset } from '@/lib/llmProviders'
import { generateEmbedding } from '@/lib/rag/embeddings'
import { searchChunks } from '@/lib/rag/vectorStore'
import { resolveAgentFileScope, type AgentFileScope } from '@/lib/rag/agentFileScope'
import { executeWorkflow, type ExecutionResult, type TraceStep } from '@/lib/workflow/executor'
import { collectStepWarnings, describeStepFailure, stepFinishedEvent, stepStartedEvent } from '@/lib/workflow/executor'
import type { StepEventHandler } from '@/lib/workflow/executeStream'
import { isFirstMessage } from '@/lib/workflow/identity'
import { getAgentGreeting } from '@/lib/agents/greeting'
import { PAUSED_MESSAGE, isAgentPaused } from '@/lib/agents/paused'
import type { HistoryTurn } from '@/lib/workflow/nodeRunner'
import { executeWorkflowItems, type NodeItemResult } from '@/lib/workflow/itemExecutor'
import { toStoredSteps } from '@/lib/mongo/workflowRun'
import { scrubPlainAnswer } from '@/lib/workflow/plainAnswer'
import { loadCredentialsForNodes } from '@/lib/credentials/store'
import { itemFromJson, itemFromText, itemsToText } from '@/lib/nodes/items'
import { graphUsesItemExecutor } from '@/lib/workflow/canonical'
// Side effect: registers the 21 node descriptions (17 core + 4
// integrations), so the canonical contract's registry lookups see
// every type.
import '@/lib/nodes/index'
import { enrichSources } from '@/lib/rag/sources'
import { verifyAnswerGrounding, type AnswerGroundingCheck } from '@/lib/workflow/citationPrompt'
import { recordCompletionCall } from '@/lib/analytics/recordCall'
import {
  filterGroundedHits,
  NO_DOCUMENTS_MESSAGE,
  NO_RELEVANT_DOCUMENTS_MESSAGE,
  hasUsableTopK,
  parseTopK,
  resolveTopK,
} from '@/lib/rag/grounding'
import type { WorkflowGraph } from '@/lib/mongo/workflow'
import type { Agent } from '@/lib/mongo/agent'
import type { AgentCallContext } from '@/lib/workflow/agentCall'

export type RunWorkflowInput = {
  db: Db
  userId: string
  agentId: string
  input: string
  topK?: number
  /**
   * Agent-to-agent (Phase 1, I2): the nesting context when this run was
   * itself asked by another agent's step. `depth` counts the nested
   * calls already in progress; `parentRunId` arrives as the asking run's
   * id and is overwritten by runWorkflow with this run's own row id
   * before the graph runs, so a nested call made from this graph links
   * its child row back here. Absent = top-level run, as today. Only the
   * context is threaded — never keys (A3: B answers on its own key
   * chain; the parent run's keys are never handed to B).
   */
  agentCall?: AgentCallContext
  /**
   * A caller-supplied provider key for this run (M5): the browser BYOK key
   * the builder's Run sends, validated by the route via parseAgentKey. It
   * is the key the user chose for this run, so it wins over the key saved
   * on the agent and the stored keys — the same caller-first order the
   * generate and guest paths already use.
   */
  agentKey?: AgentKey
  /**
   * Support workflow (D3): prior conversation turns, oldest first.
   * The route validates the shape and caps it at the last 10; here it
   * threads into the graph run (classifier + answer prompts, and the
   * RAG query via the classifier's QUERY). Absent = stateless, as today.
   */
  history?: HistoryTurn[]
  /**
   * Support workflow (D4, interface 1): true only on the opening call
   * (`POST /api/execute {opening: true}`). Runs trigger → greet →
   * suggest ONLY, records the run, returns the greeting + suggestions.
   */
  opening?: boolean
  /**
   * Live per-step stream (G6a): invoked once per step — `step-started`
   * before the node runs, `step-done` / `step-failed` after — with the
   * exact TraceStep the trace holds. Absent = no streaming, as today.
   * Threaded to the string executor directly and to the item executor
   * through its `onNodeStart` / `onNodeDone` hooks.
   */
  onStep?: StepEventHandler
  /**
   * One-click deployment (Lane A, D4): a draft test run. The draft
   * graph runs even for a published agent (the live snapshot is
   * untouched), and the run row is labelled `test: true` in run
   * history. Absent/false = a live run, as today. A paused agent
   * still refuses — test or not.
   */
  test?: boolean
  /** Sandbox detach: this test run reads NO files (suggestions and
   * retrieval scoped to empty). Only honoured on test runs. */
  filesDetached?: boolean
}

/** History turns kept per execute call (D3): the last 10, the rest dropped. */
export const MAX_HISTORY_TURNS = 10
/** Per-turn text cap applied when history is validated (safety bound). */
export const MAX_HISTORY_TURN_CHARS = 4000

/**
 * Validate the caller's `history` value (route-level 400s live here so
 * the route and any other caller agree): an array of {role, text} with
 * role 'user' | 'assistant', capped at the last MAX_HISTORY_TURNS.
 * Absent history is valid and means stateless, as today.
 */
export function validateExecuteHistory(
  value: unknown,
): { ok: true; history: HistoryTurn[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, history: [] }
  if (!Array.isArray(value)) {
    return { ok: false, error: 'history must be an array of {role, text} turns.' }
  }
  const turns: HistoryTurn[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'history must be an array of {role, text} turns.' }
    }
    const { role, text } = item as Record<string, unknown>
    if (role !== 'user' && role !== 'assistant') {
      return { ok: false, error: "history turns must have role 'user' or 'assistant'." }
    }
    if (typeof text !== 'string') {
      return { ok: false, error: 'history turns must have a text string.' }
    }
    turns.push({ role, text: text.slice(0, MAX_HISTORY_TURN_CHARS) })
  }
  return { ok: true, history: turns.slice(-MAX_HISTORY_TURNS) }
}

/**
 * Live per-step stream (G6a): the item executor's node result as the
 * trace step the string executor would have produced for the same node
 * — the same mapping the item branch builds the returned trace from
 * below, factored out so the streaming hook and the trace cannot drift
 * apart. A success-after-failover still names its failed attempts; a
 * failure still carries its own summary or error.
 */
function nodeItemResultToTraceStep(step: NodeItemResult): TraceStep {
  return {
    nodeId: step.nodeId,
    name: step.name,
    type: step.type,
    ok: step.ok,
    durationMs: step.durationMs,
    summary: step.summary ?? step.error ?? itemsToText(step.items).slice(0, 500),
    ...(step.status ? { status: step.status } : {}),
    ...(step.failures ? { failures: step.failures } : {}),
    ...(step.askedAgent ? { askedAgent: step.askedAgent } : {}),
    ...(step.grounded !== undefined ? { grounded: step.grounded } : {}),
    ...(step.citationCheck ? { citationCheck: step.citationCheck } : {}),
    ...(step.evaluation ? { evaluation: step.evaluation } : {}),
  }
}

/**
 * R4: a graph run's top-level `grounded` comes from the answer steps'
 * verification, not from the mere existence of sources. A step that
 * verified an invented citation forces false; a verified answer
 * forces true; when no step was verified, sources are the only
 * evidence left (e.g. the output is retrieved text itself).
 */
function groundedFromTrace(trace: TraceStep[], sources: Array<{ text: string }>): boolean {
  if (trace.some((step) => step.grounded === false)) return false
  if (trace.some((step) => step.grounded === true)) return true
  return sources.length > 0
}

export type RunWorkflowResult = {
  ok: boolean
  agentId: string
  agentName: string
  output: string
  model: string | null
  provider: string | null
  sources: Array<{ text: string; similarity: number; documentId?: string; documentName?: string | null }>
  trace?: ExecutionResult['trace']
  /** True when the deployed snapshot ran (false = draft/saved workflow). */
  deployed: boolean
  /** True when the answer was grounded in retrieved documents. */
  grounded: boolean
  /**
   * Post-answer grounding verification (R4, no-graph path only): the
   * citation check run on the generated answer. Present only when the
   * answer was verified against the retrieved sources; `invented`
   * names any citation the answer made up (empty when grounded).
   */
  citationCheck?: { cited: string[]; invented: string[] }
  error?: string
  /**
   * Plain-words notes for failed/skipped steps on an otherwise
   * successful run (agent-identity A4(b) partial success). Present only
   * when non-empty; the run record is 'success' and the stored steps
   * still record the failure honestly.
   */
  warnings?: string[]
  failures?: Array<{ provider: string; status?: number; message: string }>
  /** True on an opening call (interface 1): output is the greeting. */
  opening?: boolean
  /** Suggested questions from the opening call (interface 1). */
  suggestions?: string[]
  /**
   * Agent-to-agent (Phase 1, I5): the inserted `workflow_runs` row id
   * for this run, as a hex string. Lane A reads it as the trace
   * `askedAgent.runId` for the step that asked this agent. Unset on the
   * item-executor branch in this lane — that row is inserted inside
   * executeWorkflowItems, which does not return its id (see lane notes;
   * needs ItemRunResult to carry it).
   */
  runId?: string
}

/** Load the agent and pick the graph /api/execute must serve. */
export async function loadRunnableAgent(
  db: Db,
  userId: string,
  agentId: string,
  opts?: { test?: boolean },
): Promise<{
  agent: { _id: unknown; name: string; status?: string; prompt?: string; workflow?: WorkflowGraph; deployedWorkflow?: WorkflowGraph }
  graph: WorkflowGraph | null
  deployed: boolean
} | { error: string; status: number }> {
  if (!ObjectId.isValid(agentId)) {
    return { error: 'agentId must be a valid agent id', status: 400 }
  }
  const agent = await db.collection('agents').findOne({ _id: new ObjectId(agentId), userId })
  if (!agent) return { error: 'Agent not found', status: 404 }

  // Agent controls (Job 6, S3/S5): a paused agent does not run. This is
  // the one engine-level check — every execution path funnels through
  // loadRunnableAgent (POST /api/execute and the sandbox behind it, the
  // ask-agent step on both executors, and the orchestrate chat turns),
  // so refusing here, before any graph runs and before any LLM call,
  // covers them all. Draft / active / status-less rows are untouched.
  if (isAgentPaused(agent)) return { error: PAUSED_MESSAGE, status: 403 }

  // One-click deployment (Lane A, D4): a test run serves the DRAFT,
  // never the deployed snapshot — even for a published agent — so the
  // builder can try the draft on screen without touching what is live.
  const deployed =
    opts?.test !== true &&
    agent.status === 'active' &&
    Array.isArray(agent.deployedWorkflow?.nodes) &&
    agent.deployedWorkflow.nodes.length > 0
  const graph = deployed
    ? (agent.deployedWorkflow as WorkflowGraph)
    : (Array.isArray(agent.workflow?.nodes) && agent.workflow.nodes.length > 0
      ? (agent.workflow as WorkflowGraph)
      : null)
  // Live runs serve the published snapshot of prompt/model/greeting/
  // file selection too (when the publish stored them), so draft edits
  // to those fields do not leak into the live agent before republish.
  const effectiveAgent = deployed
    ? {
        ...agent,
        ...('deployedPrompt' in agent ? { prompt: agent.deployedPrompt } : {}),
        ...('deployedModel' in agent ? { model: agent.deployedModel } : {}),
        ...('deployedGreeting' in agent ? { greeting: agent.deployedGreeting } : {}),
        ...('deployedDocumentIds' in agent ? { documentIds: agent.deployedDocumentIds } : {}),
      }
    : agent
  return { agent: effectiveAgent as never, graph, deployed }
}

export async function runWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult> {
  const { db, userId, agentId } = input
  // Retrieval breadth: explicit caller topK > saved workspace default
  // > 3. Trigger/form/webhook/helper/test runs carry no topK, so the
  // old parseTopK(input.topK, 3) pinned them to 3 and ignored the
  // Settings choice; a rag step's own explicit topK still wins over
  // this run value in runRagNode.
  const workspaceSettings = hasUsableTopK(input.topK)
    ? null
    : await db.collection('workspace_settings').findOne({ userId }).catch(() => null)
  const effectiveTopK = resolveTopK(input.topK, workspaceSettings?.defaults?.topK)
  const question = input.input.trim()

  const loaded = await loadRunnableAgent(db, userId, agentId, { test: input.test === true })
  if ('error' in loaded) {
    throw Object.assign(new Error(loaded.error), { status: loaded.status })
  }
  const { agent, graph, deployed } = loaded

  // One-click deployment (Lane A, D4): a test run's row is labelled
  // `test: true` in run history, on every path below that writes a row.
  const isTest = input.test === true
  const testFlag = isTest ? { test: true } : {}

  // Agent-to-agent (Phase 1, I2/I5): this run's row id, generated up
  // front. The string-executor, opening, and no-graph paths below write
  // their `workflow_runs` row at the END of the run, so the id is used
  // as `_id` at insert — the row id is therefore known before the graph
  // runs, which is what makes the parent linkage below possible. The
  // item-executor branch is the exception: its row is inserted inside
  // executeWorkflowItems (which mints its own id and does not return
  // it), so for that branch `runId` stays unset and the parent link on
  // the row itself is a merge item for Lane A — see lane notes.
  const runObjectId = new ObjectId()
  const runId = runObjectId.toHexString()
  // The parent link for THIS run's row: the id of the run that asked
  // this agent, as passed in by the caller (set by the parent's
  // runWorkflow). A top-level run carries no parent, so the field is
  // omitted from the row rather than stored empty.
  const parentLink =
    typeof input.agentCall?.parentRunId === 'string' && input.agentCall.parentRunId.trim()
      ? { parentRunId: input.agentCall.parentRunId.trim().slice(0, 120) }
      : {}
  // The context threaded into the graph: the incoming context (when this
  // run was itself asked) with `parentRunId` overwritten to THIS run's
  // row id, so every nested call made from this graph links its child
  // row back here. A fresh object — the caller's context is never
  // mutated. Top-level runs thread nothing, as today.
  // Connected agents: ALWAYS thread a context, even top-level
  // (depth 0), so a child run an ask-another-agent step starts links
  // back to THIS run as its parent — the owner trace chain B → A.
  const effectiveAgentCall: AgentCallContext = {
    depth: input.agentCall?.depth ?? 0,
    parentRunId: runId,
  }

  // Key resolution order (M4/M5/M16, FFU A-M1): an explicit caller key
  // for this run first, then a key saved on the agent, then the key the
  // user stored for the agent's provider — or, when the agent names no
  // provider, the first stored key in preset order — then the remaining
  // stored keys in preset order, then the shared env keys inside
  // chatCompletion. The ordered list is resolved once per run and
  // walked by chatCompletion with failover (FFU B-M1): a key that fails
  // a node with 401/403/402 is skipped at later nodes in the same run
  // via the run-scoped dead-key set below (D-F4). The chain lives in
  // src/lib/workflow/runKey.ts (resolveRunAgentKeys) and is shared with
  // the resume path, so the two run entry points cannot drift apart. A
  // key saved on the agent is decrypted there, at the moment it is used;
  // the plaintext key lives only in that call and is never stored or
  // logged. The singular `agentKey` is list[0] — the single-key
  // back-compat path for callers that take one key.
  // Round 10 (live connected-agent bug): a nested/helper turn resolves the
  // SAME candidate list as a standalone run — agent's own key first,
  // then the owner's other saved Settings keys. Strict helper keys
  // made the combined two-agent test die on a dead OpenRouter key
  // while the same agent answered standalone via Google. Failover is
  // surfaced in warnings (llm.ts), never silent, and env keys never
  // substitute for configured user keys.
  const agentKeys: AgentKey[] = await resolveRunAgentKeys(
    db,
    userId,
    agent,
    input.agentKey,
  )
  const agentKey = agentKeys[0]
  const deadKeys = new Set<string>()

  // Agent-identity A3 (mechanism (a)): the agent introduces itself by
  // name and role on the first user message. Read-only detection, no new
  // storage — zero prior workflow_runs for (userId, agentId) means a
  // first conversation, and a greeting-like opener counts as a first
  // message even when runs exist (see isFirstMessage). Computed once
  // here, before either executor runs (the item executor records its
  // own run row, so counting later would never see zero). A failed
  // lookup degrades to "first conversation" rather than failing the run.
  let priorRunCount = 0
  try {
    priorRunCount = await db.collection('workflow_runs').countDocuments({ userId, agentId })
  } catch {
    priorRunCount = 0
  }
  // Agent-identity A3 (mechanism (a)) + support-workflow interface 9:
  // the agent introduces itself by name and role on the first user
  // message — EXCEPT when the graph carries a greet-role node AND an
  // opening run has already been recorded (priorRunCount > 0 is the
  // proxy: opening runs are recorded in workflow_runs like any run), in
  // which case the greeting was already shown at open and first real
  // messages get no intro instruction. API callers with no opening call
  // keep the A3 fallback (the answer node introduces itself).
  const hasGreetNode = (graph?.nodes ?? []).some(
    (node) => node.type === 'llm' && node.config?.role === 'greet',
  )
  const greet =
    isFirstMessage({ input: question, priorRunCount }) && !(hasGreetNode && priorRunCount > 0)
  // Agent file scope (2026-12-16): only the files selected for THIS
  // agent, derived from the graph actually being run (draft in the
  // sandbox, deployed snapshot live). Threaded to the suggest node so
  // suggested questions can never come from other agents' files.
  const documentScope: AgentFileScope =
    input.test === true && input.filesDetached === true
      ? { kind: 'selected', documentIds: [] }
      : await resolveAgentFileScope(db, userId, agent as never, graph)

  // ── Opening call (support workflow, interface 1) ───────────────────
  // `POST /api/execute {agentId, input: "", opening: true}` runs the
  // trigger → greet → suggest subgraph ONLY (legacy string executor —
  // the subgraph carries no registry nodes, so it never takes the item
  // path), records the run with those steps, and returns the greeting
  // plus the generated suggestions. The greet node emits the stored
  // greeting deterministically (no LLM call); the suggest node generates
  // from the KB. A non-support agent (no greet/suggest nodes) gets the
  // greeting from its agent record and no suggestions — still recorded.
  if (input.opening) {
    const openingStartedAt = Date.now()
    const greetingFallback = getAgentGreeting(agent as unknown as Agent)
    const openingRoleNodes = (graph?.nodes ?? []).filter(
      (node) =>
        node.type === 'llm' && (node.config?.role === 'greet' || node.config?.role === 'suggest'),
    )
    if (graph && openingRoleNodes.length > 0) {
      const triggerNode = graph.nodes.find((node) => node.type === 'trigger')
      const subNodes = [...(triggerNode ? [triggerNode] : []), ...openingRoleNodes]
      const subEdges = subNodes.slice(1).map((node, i) => ({
        id: `open-e${i}`,
        source: subNodes[i].id,
        target: node.id,
      }))
      let openingResult
      try {
        openingResult = await executeWorkflow(
          { nodes: subNodes, edges: subEdges },
          '',
          userId,
          {
            topK: effectiveTopK, agentKey, agentKeys, deadKeys, agent: agent as unknown as Agent, greet: false, opening: true, documentScope,
            agentCall: effectiveAgentCall,
            // Live per-step stream (G6a): the opening subgraph's steps
            // stream like any other run's.
            onStep: input.onStep,
          },
        )
      } catch (error) {
        await db
          .collection('workflow_runs')
          .insertOne({
            _id: runObjectId,
            ...parentLink,
            userId,
            kind: 'exec',
            agentId,
            agentName: agent.name,
            status: 'failed',
            input: '',
            output: '',
            sourceCount: 0,
            durationMs: Date.now() - openingStartedAt,
            provider: null,
            model: null,
            deployed,
            error: error instanceof Error ? error.message : 'Execution failed',
            steps: [],
            opening: true,
            ...testFlag,
            createdAt: new Date(),
          })
          .catch(() => undefined)
        throw error
      }
      // The suggest node leaves the state unchanged, so the subgraph
      // output is the greeting the greet node emitted; the fallback
      // covers a subgraph with a suggest node but no greet node.
      const greeting =
        openingResult.output && openingResult.output.trim()
          ? openingResult.output
          : scrubPlainAnswer(greetingFallback)
      const openingSuggestions = openingResult.suggestions ?? []
      const { warnings: openingWarnings } = collectStepWarnings(openingResult.trace, greeting)
      await db
        .collection('workflow_runs')
        .insertOne({
          _id: runObjectId,
          ...parentLink,
          userId,
          kind: 'exec',
          agentId,
          agentName: agent.name,
          status: 'success',
          input: '',
          output: greeting.slice(0, 4000),
          sourceCount: 0,
          durationMs: Date.now() - openingStartedAt,
          provider: openingResult.provider,
          model: openingResult.model,
          deployed,
          error: null,
          steps: toStoredSteps(openingResult.trace, agentKeys.map((k) => k.key)),
          opening: true,
          ...testFlag,
          createdAt: new Date(),
        })
        .catch(() => undefined)
      return {
        ok: true,
        agentId,
        agentName: agent.name,
        output: greeting,
        model: openingResult.model,
        provider: openingResult.provider,
        sources: [],
        trace: openingResult.trace,
        deployed,
        grounded: false,
        opening: true,
        suggestions: openingSuggestions,
        warnings: openingWarnings.length > 0 ? openingWarnings : undefined,
        runId,
      }
    }
    // Plain-words answers (Job 5, W2): the stored greeting is the
    // run's final output here, so it is scrubbed like every other
    // final output. (The subgraph path above is already scrubbed
    // inside executeWorkflow.) Suggestions are NOT scrubbed: they are
    // the suggest node's own list output, not the final answer text
    // (W4 — suggest node format untouched).
    const openingGreeting = scrubPlainAnswer(greetingFallback)
    await db
      .collection('workflow_runs')
      .insertOne({
        _id: runObjectId,
        ...parentLink,
        userId,
        kind: 'exec',
        agentId,
        agentName: agent.name,
        status: 'success',
        input: '',
        output: openingGreeting.slice(0, 4000),
        sourceCount: 0,
        durationMs: Date.now() - openingStartedAt,
        provider: null,
        model: null,
        deployed,
        error: null,
        steps: [],
        opening: true,
        ...testFlag,
        createdAt: new Date(),
      })
      .catch(() => undefined)
    return {
      ok: true,
      agentId,
      agentName: agent.name,
      output: openingGreeting,
      model: null,
      provider: null,
      sources: [],
      deployed,
      grounded: false,
      opening: true,
      suggestions: [],
      runId,
    }
  }

  // ── The agent carries a saved workflow graph: run that graph ────────
  if (graph) {
    // A graph with any registry node runs through the item executor,
    // which executes those types natively and delegates legacy nodes to the
    // same single dispatcher — the string executor fails honestly on
    // registry types, so routing here is what makes them run at all. The
    // routing decision is the canonical contract's
    // `graphUsesItemExecutor` (AF-006): one rule, consulted here and
    // nowhere else — a saved alias spelling ('manual', 'http') routes
    // exactly like its canonical name. The item executor records the
    // run in workflow_runs itself, so this branch records no second
    // row (analytics would double-count it).
    if (graphUsesItemExecutor(graph)) {
      // Seed items: a JSON-object input (a webhook POST body, a form
      // submission) becomes the item's json, so $json.score reads the
      // body's fields. Anything else stays plain text under $json.input.
      // Arrays are not split into items — they stay one text item.
      let seedItems = [itemFromText(question)]
      try {
        const parsed: unknown = JSON.parse(question)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          seedItems = [itemFromJson(parsed as Record<string, unknown>)]
        }
      } catch {
        // Not JSON: the text item above stands.
      }
      const itemStartedAt = Date.now()
      let itemResult
      try {
        itemResult = await executeWorkflowItems(graph, seedItems, {
        userId,
        agentId,
        workflowId: agentId,
        // O4(a) repair (Lane R): the loaded agent rides along, so the
        // item executor's legacy LLM nodes see the agent-level `model`
        // fallback. Before this the live /api/execute route never
        // supplied an agent, so `agent?.model` in runLlmNode was always
        // undefined and the stored model was silently ignored.
        agent: agent as unknown as Agent,
        agentKey,
        agentKeys,
        deadKeys,
        topK: effectiveTopK,
        greet,
        // R5(a) (D3 fix, eval-fix Lane 4): conversation history rides
        // into the item executor the same way the string path receives
        // it below — a graph with registry nodes no longer silently
        // drops history. The item executor threads it into its legacy
        // LLM nodes (classifier + answer prompts); no other node on
        // that path consumes it.
        history: input.history,
        documentScope,
        // Agent-to-agent (Phase 1, I2/G1): the INCOMING nesting context
        // rides in (depth + the asking run's id, for this row's own
        // parent link); this run's pre-generated id rides as
        // executionId, so executeWorkflowItems inserts the row under
        // this id and the runner threads it as the child calls' parent.
        agentCall: effectiveAgentCall,
        executionId: runId,
        // Live per-step stream (G6a): the item executor's hooks feed
        // the same step events the string executor emits directly.
        ...(input.onStep
          ? {
              onNodeStart: (node: { nodeId: string; name: string; type: string }) =>
                input.onStep?.(stepStartedEvent(node)),
              onNodeDone: (r: NodeItemResult) =>
                input.onStep?.(stepFinishedEvent(nodeItemResultToTraceStep(r))),
            }
          : {}),
        // Lane SDA-B (M6): resolve the graph's HTTP/API credential refs
        // once per run — decrypted fields ride in ctx.credentials only
        // for this run and are never logged or stored. The string path
        // below resolves its own nodes' refs inside nodeRunner instead.
          credentials: await loadCredentialsForNodes(userId, graph.nodes),
        })
      } catch (error) {
        // The item executor records its own row; if it threw before
        // finalising (or credential loading threw), the run still
        // happened — record it failed instead of leaving history
        // silent or a row stuck 'running'.
        const message = error instanceof Error ? error.message : 'Execution failed'
        const existingRow = await db.collection('workflow_runs')
          .findOne({ _id: runObjectId }).catch(() => null)
        if (!existingRow) {
          await db.collection('workflow_runs').insertOne({
            _id: runObjectId, ...parentLink, userId, kind: 'exec', agentId,
            agentName: agent.name, status: 'failed',
            input: question.slice(0, 2000), output: '', sourceCount: 0,
            durationMs: Date.now() - itemStartedAt, provider: null, model: null,
            deployed, error: message, steps: [], ...testFlag, createdAt: new Date(),
          }).catch(() => undefined)
        } else if (existingRow.status === 'running' || existingRow.status === 'new') {
          await db.collection('workflow_runs').updateOne(
            { _id: runObjectId },
            { $set: { status: 'failed', error: message, finishedAt: new Date(), durationMs: Date.now() - itemStartedAt } },
          ).catch(() => undefined)
        }
        throw error
      }
      // One-click deployment (Lane A, D4): the item executor records
      // its own run row (inserted inside executeWorkflowItems, which
      // this lane does not own), so a test run labels that row here,
      // after it returns. Best-effort — recording must never stop a run.
      if (isTest) {
        await db
          .collection('workflow_runs')
          .updateOne({ _id: runObjectId }, { $set: { test: true } })
          .catch(() => undefined)
      }
      // Agent-to-agent (Phase 1, I3): the asked-agent link rides the
      // trace the same way summary/status/failures do, so the stored
      // steps (via toStoredSteps) and the returned trace both carry it.
      // The mapping lives in nodeItemResultToTraceStep (shared with the
      // streaming hook below); FFU B-M4: the trace carries the node's
      // own summary (which names a success-after-failover) and the
      // per-attempt failure records (provider + model + source + last-4
      // only), so a failover is visible, never silent.
      const trace: ExecutionResult['trace'] = itemResult.nodeResults.map(nodeItemResultToTraceStep)
      const ok = itemResult.status === 'success'
      // Agent-identity A4(a): the error names the failing node(s) in
      // plain words — never the bare 'one or more nodes failed' and never
      // just the node's own message with no node attached. The item
      // executor already applies the A4(b) partial-success rule, so a
      // run that answered is ok:true here with warnings (below).
      const failedItemSteps = itemResult.nodeResults.filter((step) => !step.ok)
      const namedItemError = failedItemSteps.map(describeStepFailure).join('; ')
      // The run result carries the per-attempt failures when any step
      // failed (the trace above carries them in all cases, including a
      // success-after-failover). The route passes `failures` through
      // on a 502, so a both-keys-dead run names every attempt.
      const runFailures = trace.flatMap((step) => step.failures ?? [])
      // Agent-to-agent (Phase 1, I5/G1): the row id is this run's
      // pre-generated id (passed as executionId above), so the result
      // carries it like every other path.
      return {
        ok,
        agentId,
        agentName: agent.name,
        runId,
        output: itemsToText(itemResult.output),
        // An item run has no single model: each LLM node may use its own.
        model: null,
        provider: null,
        sources: itemResult.sources,
        trace,
        deployed,
        grounded: groundedFromTrace(trace, itemResult.sources),
        error: ok
          ? undefined
          : itemResult.status === 'waiting'
            ? 'Workflow paused at a Wait node — resume it from the executions list.'
            : (namedItemError || 'Workflow run failed'),
        warnings: itemResult.warnings?.length ? itemResult.warnings : undefined,
        failures: !ok && runFailures.length > 0 ? runFailures : undefined,
      }
    }
    const startedAt = Date.now()
    // H17: the server owns the run record. If the engine throws, the run
    // still happened (and failed) — record it once here instead of leaving
    // the executions list silent, and let the error propagate.
    let result
    try {
      // D3: history threads into the string-executor walk (classifier +
      // answer prompts; the RAG query via the classifier's QUERY). The
      // item-executor branch above now receives history too (R5(a) fix)
      // — a graph with registry nodes keeps its conversation context,
      // the same way a legacy-only graph does.
      result = await executeWorkflow(graph, question, userId, {
        topK: effectiveTopK, agentKey, agentKeys, deadKeys, agent: agent as unknown as Agent, greet, history: input.history, documentScope,
        agentCall: effectiveAgentCall,
        // R1: this run's pre-generated id, so the executor's critic
        // evaluations are recorded against this run's events.
        workflowRunId: runId,
        // Live per-step stream (G6a).
        onStep: input.onStep,
      })
    } catch (error) {
      await db
        .collection('workflow_runs')
        .insertOne({
          _id: runObjectId,
          ...parentLink,
          userId,
          kind: 'exec',
          agentId,
          agentName: agent.name,
          status: 'failed',
          input: question.slice(0, 2000),
          output: '',
          sourceCount: 0,
          durationMs: Date.now() - startedAt,
          provider: null,
          model: null,
          deployed,
          error: error instanceof Error ? error.message : 'Execution failed',
          // Run-step-summary (Lane A, S1): the engine threw before it
          // could return a trace, so no step data exists for this run —
          // an explicit empty list, not a missing field.
          steps: [],
          ...testFlag,
          createdAt: new Date(),
        })
        .catch(() => undefined)
      throw error
    }
    const durationMs = Date.now() - startedAt
    // Agent-identity A4(a)(b): the run error names the failing node(s)
    // in plain words, never the bare 'one or more nodes failed'. And
    // partial success (DECIDED semantics, see collectStepWarnings): the
    // LLM answered and the output node succeeded → ok:true with warnings
    // naming the failed/skipped steps, the run record 'success', and the
    // stored steps still recording the failure honestly. Otherwise the
    // run fails with the named error.
    const failedSteps = result.trace.filter((step) => !step.ok)
    const { warnings: stepWarnings, partialSuccess } = collectStepWarnings(result.trace, result.output)
    const warnings = [
      ...stepWarnings,
      ...result.trace
        .filter(
          (step) =>
            step.ok &&
            (step.summary.startsWith('Warning:') ||
              step.summary.includes('key failed')),
        )
        .map((step) => step.summary),
    ]
    const allOk = failedSteps.length === 0
    const ok = allOk || partialSuccess
    const namedError = failedSteps.map(describeStepFailure).join('; ') || 'Workflow run failed'

    await db.collection('workflow_runs').insertOne({
      _id: runObjectId,
      ...parentLink,
      userId,
      kind: 'exec',
      agentId,
      agentName: agent.name,
      status: ok ? 'success' : 'failed',
      input: question.slice(0, 2000),
      output: result.output.slice(0, 4000),
      sourceCount: result.sources.length,
      durationMs,
      provider: result.provider,
      model: result.model,
      deployed,
      error: ok ? null : namedError,
      // Run-step-summary (Lane A, S1+S4): one stored step per executed
      // node, in order — trimmed to 500 chars each, scrubbed against
      // the run's keys, capped at 200 steps. The trace itself is
      // unchanged; only its stored copy is bounded/scrubbed.
      steps: toStoredSteps(
        result.trace,
        agentKeys.map((k) => k.key),
      ),
      ...testFlag,
      createdAt: new Date(),
    }).catch(() => undefined)

    return {
      ok,
      agentId,
      agentName: agent.name,
      output: result.output,
      model: result.model,
      provider: result.provider,
      sources: result.sources,
      trace: result.trace,
      deployed,
      grounded: groundedFromTrace(result.trace, result.sources),
      error: ok ? undefined : namedError,
      warnings: warnings.length > 0 ? warnings : undefined,
      // FFU B-M4: same rule as the item path — the per-attempt
      // failures ride along when any step failed.
      failures: !ok && result.trace.some((step) => step.failures && step.failures.length > 0)
        ? result.trace.flatMap((step) => step.failures ?? [])
        : undefined,
      runId,
    }
  }

  // ── No graph: single-turn grounded answer ────────────────────────────
  // Note (Lane A): history is NOT threaded here — this path answers one
  // grounded question with no workflow nodes, so there is no classifier
  // or answer node to receive it. History applies to graph runs only.
  // H17: the server owns the run record. This path previously recorded
  // nothing — the only row came from the client's recordRun POST, which
  // the builder/sandbox also sent after graph runs (double-counting
  // those). Every outcome below goes through `record`, so exactly one
  // row is written per execution, whatever the outcome.
  const noGraphStartedAt = Date.now()
  const record = async (result: RunWorkflowResult): Promise<RunWorkflowResult> => {
    // Plain-words answers (Job 5, W2): the no-graph path answers with
    // one direct LLM call, so its final output is scrubbed HERE — the
    // funnel every no-graph outcome passes through — before it is
    // stored on the run record and returned to the caller. The
    // plain-words refusal/empty-base messages are already plain, so
    // the scrub is a no-op on them.
    const output = scrubPlainAnswer(result.output ?? '')
    await db
      .collection('workflow_runs')
      .insertOne({
        _id: runObjectId,
        ...parentLink,
        userId,
        kind: 'exec',
        agentId,
        agentName: agent.name,
        status: result.ok ? 'success' : 'failed',
        input: question.slice(0, 2000),
        output: output.slice(0, 4000),
        sourceCount: result.sources.length,
        durationMs: Date.now() - noGraphStartedAt,
        provider: result.provider,
        model: result.model,
        deployed,
        error: result.ok ? null : (result.error ?? 'Execution failed'),
        // Post-answer grounding verification (R4): the row records
        // whether the answer was verified grounded, and — when the
        // answer invented a citation — which citation(s) it invented,
        // so the run record says so in plain data, not just in the
        // returned result. Absent on refusals (nothing was verified).
        grounded: result.grounded,
        ...(result.citationCheck ? { citationCheck: result.citationCheck } : {}),
        // Run-step-summary (Lane A, S1): the no-graph path runs no
        // workflow nodes, so there are no steps to store — an explicit
        // empty list, not a missing field.
        steps: [],
        ...testFlag,
        createdAt: new Date(),
      })
      .catch(() => undefined)
    // Agent-to-agent (Phase 1, I5): the caller learns this run's row id.
    return { ...result, output, runId }
  }

  // File scoping (2026-12-16): even without a graph, an agent reads
  // only the files selected for it (its rag steps' documentIds /
  // documentId). No selection = no files, never the whole library;
  // whole-library only on an explicit 'all'/'default' choice.
  const agentDocScope: string[] | undefined =
    documentScope.kind === 'all' ? undefined : documentScope.documentIds
  // No documents selected for this agent = answer WITHOUT files (plain
  // LLM turn, no retrieval, no file-grounding claim) — never an ok
  // refusal. Selected documents keep the scoped retrieval below, and
  // unselected documents are never read.
  const noDocsSelected = Array.isArray(agentDocScope) && agentDocScope.length === 0
  const chunkCount = noDocsSelected
    ? 0
    : await db
        .collection('rag_chunks')
        .countDocuments(agentDocScope ? { userId, documentId: { $in: agentDocScope } } : { userId })
  if (chunkCount === 0 && !noDocsSelected) {
    return record({
      ok: true,
      agentId,
      agentName: agent.name,
      output: NO_DOCUMENTS_MESSAGE,
      model: null,
      provider: null,
      sources: [],
      deployed,
      grounded: false,
    })
  }

  const sources: Array<{ text: string; similarity: number; documentId?: string }> = []
  let context = ''
  if (noDocsSelected) {
    context = ''
  } else try {
    const queryVector = await generateEmbedding(question)
    const { hits } = await searchChunks({ userId, queryVector, topK: effectiveTopK, ...(agentDocScope ? { documentIds: agentDocScope } : {}) })
    const grounded = filterGroundedHits(hits)
    if (grounded.length === 0) {
      return record({
        ok: true,
        agentId,
        agentName: agent.name,
        output: NO_RELEVANT_DOCUMENTS_MESSAGE,
        model: null,
        provider: null,
        sources: [],
        deployed,
        grounded: false,
      })
    }
    for (const hit of grounded) {
      sources.push({ text: hit.text.slice(0, 300), similarity: hit.similarity, documentId: hit.documentId })
    }
    context = grounded.map((hit, index) => `[Chunk ${index + 1}]\n${hit.text}`).join('\n\n')
  } catch {
    return record({
      ok: false,
      agentId,
      agentName: agent.name,
      output: '',
      model: null,
      provider: null,
      sources: [],
      deployed,
      grounded: false,
      error: 'Retrieval failed. The knowledge base could not be searched.',
    })
  }

  const instruction = typeof agent.prompt === 'string' ? agent.prompt.trim() : ''
  const system = [
    instruction || `You are "${agent.name}", an AI agent configured in the agentflow workspace.`,
    'Write answers in a natural, human-friendly, conversational tone. Avoid robotic phrasing.',
    ...(context
      ? [
          `Answer using ONLY this retrieved context where it is relevant; if it does not cover the question, say so.\n\n--- CONTEXT ---\n${context}\n--- END CONTEXT ---`,
        ]
      : []),
  ].join('\n\n')

  // O4(a): the agent-level `model` pins the grounded answer too. The
  // node path (runLlmNode) falls back to it; this no-graph path had no
  // model at all, so an agent-level model was ignored here even when the
  // agent-saved key carried it. Same pin semantics as a node pin: an
  // unset model changes nothing, a set one is honoured or fails honestly.
  const agentModelRaw = (agent as { model?: unknown }).model
  const agentModel = typeof agentModelRaw === 'string' && agentModelRaw.trim() ? agentModelRaw.trim() : undefined
  // Retries (R2): the grounded answer retries a transient provider
  // failure up to the single policy cap, with backoff between
  // attempts. chatCompletion already retries once per candidate
  // internally; this loop is the run-level retry for when the whole
  // chain fails transiently. A non-retryable failure (dead key, bad
  // model, 400) stops at once. Failures accumulate across attempts,
  // so the recorded failure names every attempt tried.
  const completionArgs = {
    system,
    prompt: question,
    ...(agentModel ? { model: agentModel } : {}),
    agentKey,
    agentKeys,
    deadKeys,
  }
  // Fallback model (R1 A12): when the agent-pinned model fails across
  // all keys with a retryable error, retry attempts run on the platform
  // default — the Google preset's default model, resolved from
  // llmProviders (gemini-3.5-flash-lite) — unless the agent model
  // already IS the fallback, in which case the retry runs on the same
  // model as today. When no agent model is pinned there is no pinned
  // model to fall back from, so the retry keeps the candidate keys'
  // own model, as today. The fallback attempt uses the same candidate
  // key list; a key that cannot serve the fallback model fails the
  // attempt honestly and the recorded failure names the pin.
  // Non-retryable failures never reach this loop, so they never
  // switch models. The retry cap, backoff, critic call and grounding
  // verification on this path are unchanged — model selection only.
  const fallbackModel = getProviderPreset('google')?.defaultModel || undefined
  const retryModel =
    agentModel && fallbackModel && agentModel !== fallbackModel ? fallbackModel : agentModel
  let completion = await chatCompletion(completionArgs)
  let attempts = 0
  const allFailures = [...(completion.failures ?? [])]
  while (
    !completion.ok &&
    attempts < DEFAULT_RETRY_POLICY.maxRetries &&
    isRetryableError(allFailures.map((f) => `${f.provider}${f.status ? ` (${f.status})` : ''}: ${f.message}`).join('; '))
  ) {
    attempts += 1
    await waitForBackoff(DEFAULT_RETRY_POLICY.backoffMs)
    completion = await chatCompletion({
      ...completionArgs,
      ...(retryModel ? { model: retryModel } : {}),
    })
    allFailures.push(...(completion.failures ?? []))
  }

  const runWarnings: string[] = [...(completion.warnings ?? [])]
  if (completion.ok && !completion.text.trim()) {
    return record({
      ok: false,
      agentId,
      agentName: agent.name,
      output: '',
      model: completion.model,
      provider: completion.provider,
      sources,
      deployed,
      grounded: false,
      error: `${agent.name} returned an empty answer.`,
      failures: allFailures,
    })
  }
  if (completion.ok) {
    try {
      const critic = await findCriticAgent(userId, agentId)
      const evaluation = await evaluateTaskOutput(
        userId,
        runId,
        'answer',
        critic,
        completion.text,
        question,
        0,
        {
          // Only the explicit caller key rides to the critic; otherwise
          // the critic resolves its own chain.
          ...(input.agentKey ? { agentKey: input.agentKey } : {}),
          deadKeys,
          sources: sources.map((source) => ({ ...source, documentName: null as string | null })),
        },
      )
      if (evaluation.inconclusive) {
        runWarnings.push('The critic could not judge this answer (no verdict); it was accepted unchecked.')
      } else if (!evaluation.passed) {
        runWarnings.push(
          `The critic asked for a revision (score ${evaluation.overallScore.toFixed(2)}): ${evaluation.feedback.join('; ')}`,
        )
      }
    } catch {
      runWarnings.push('The critic check failed, so this answer was accepted unchecked.')
    }
  }

  if (!completion.ok) {
    return record({
      ok: false,
      agentId,
      agentName: agent.name,
      output: '',
      model: null,
      provider: null,
      sources,
      deployed,
      // Nothing was generated, so nothing was verified grounded — a
      // failed answer is not grounded (R1 merge fix: this read true).
      grounded: false,
      error: 'No inference provider accepted the request.',
      failures: allFailures,
    })
  }

  // R6(b): record the completed call's token counts for analytics cost
  // (ok completions only). Telemetry only — a recording failure
  // (including a down database) never fails the run.
  try {
    const db = await getDb()
    await recordCompletionCall(db, {
      userId,
      runId,
      agentId,
      provider: completion.provider,
      model: completion.model,
      usage: completion.usage ?? null,
    })
  } catch {
    // Recording is telemetry, never load-bearing.
  }

  // Post-answer grounding verification (R4): `grounded: true` used to
  // be set here because chunks were retrieved, never because the answer
  // used them. The answer is now verified AFTER generation: its
  // `Source: <name>` citations are cross-checked against the documents
  // actually retrieved (`verifyAnswerGrounding` wraps the previously
  // dead `citedNamesAreReal`). The retrieved hits carry document ids
  // but no names, so they are enriched first — the same join the node
  // path uses — and the enriched names ride on the returned sources.
  // An invented citation leaves the answer itself untouched but makes
  // `grounded` false and records which citation was invented, on the
  // returned result and (via `record`) on the run row. An answer with
  // no citations passes; the honest-refusal returns above are
  // untouched — nothing was generated, so nothing is verified.
  const enrichedSources = await enrichSources(sources, userId)
  const citationCheck: AnswerGroundingCheck = verifyAnswerGrounding(completion.text, enrichedSources)

  return record({
    ok: true,
    agentId,
    agentName: agent.name,
    output: completion.text,
    model: completion.model,
    provider: completion.provider,
    sources: enrichedSources.map((source) => ({
      text: source.text,
      similarity: source.similarity,
      documentId: source.documentId,
      documentName: source.documentName,
    })),
    deployed,
    grounded: context ? citationCheck.grounded : false,
    citationCheck: { cited: citationCheck.cited, invented: citationCheck.invented },
    ...(runWarnings.length ? { warnings: runWarnings } : {}),
  })
}

/** Convenience for callers that already have a user id and no Db handle. */
export async function runWorkflowForUser(
  userId: string,
  agentId: string,
  input: string,
  topK?: number,
  opts?: { history?: HistoryTurn[]; opening?: boolean; test?: boolean },
): Promise<RunWorkflowResult> {
  const db = await getDb()
  return runWorkflow({ db, userId, agentId, input, topK, ...(opts ?? {}) })
}

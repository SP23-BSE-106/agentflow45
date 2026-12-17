/**
 * THE single node dispatcher (addendum 1 + 2).
 *
 * Both execution paths — the single-agent graph run in `executor.ts` and the
 * multi-agent modes in `orchestrator.ts` — run every node through
 * `runWorkflowNode`. One node type, one behaviour, wherever the graph runs.
 *
 * Node config drives the run (addendum 2):
 *   - llm:       the system prompt is built FROM THE AGENT
 *                (src/lib/workflow/identity.ts — agent.systemPrompt, else
 *                agent.prompt + agent.name), with node.config.systemPrompt
 *                appended as task detail only, never replacing the
 *                identity; node.config.model (else the agent-level `model`,
 *                O4(a) — a set agent model is a real pin, not a dead
 *                field), node.config.maxTokens (else the agent's
 *                maxTokenBudget), node.config.temperature (else 0.4,
 *                O4(b)), node.config.llmProvider (a provider reference
 *                only — the key resolves from the user's stored keys at run
 *                time, M2)
 *   - rag:       node.config.topK, node.config.documentId / node.config.ragIndex
 *                (scope retrieval to one document; 'all' or absent = whole base),
 *                node.config.knowledgeBaseId / node.config.kbVersion (AF-016:
 *                scope retrieval to one KB and one version; 'latest' or
 *                absent = newest version of each document)
 *   - api:       node.config.url, method, headers, body, credentials
 *                (Lane SDA-B: full web-call fields, SSRF-guarded;
 *                empty url fails honestly with "No API URL configured")
 *   - condition: node.config.expression (safe allowlisted evaluator, never
 *                dynamic code execution — see src/lib/workflow/condition.ts)
 *   - trigger / output: pass the state through, no LLM call
 *   - code: the sandboxed vm executor from the item executor
 *     (src/lib/nodes/executors/code.ts) — the string state becomes one
 *     item, the snippet runs, the output items become the state again
 *   - set: the item executor's set handler (src/lib/nodes/executors/set.ts)
 *     — same bridge as code: the string state becomes one item, the
 *     assignments run, the merged item becomes the state again. This is
 *     what lets the orchestrator run Set nodes: it calls this dispatcher
 *     for every non-condition node, and before this case existed a Set
 *     node failed there as "not supported" while /api/execute ran it fine.
 *   - http / httpRequest: the item executor's HTTP handler
 *     (src/lib/nodes/executors/http.ts) — same bridge. Canonical name is
 *     'httpRequest' (registry/builder); 'http' is its alias for saved
 *     workflows (see src/lib/mongo/workflow.ts). Both spellings run here.
 *   - tool / memory / unknown: fail honestly — never a silent success
 *
 * RAG grounding (P1-4): only hits at or above SIMILARITY_THRESHOLD count.
 * Zero grounded hits with documents present fails the node with a plain
 * message instead of letting a downstream LLM answer from general
 * knowledge. Zero grounded hits with NO documents in the base skips the
 * node honestly (ok:true, status 'skipped') so a brand-new agent can
 * still answer from its persona — agent-identity A4(c).
 */

import { configNumber, configString } from '@/lib/nodes/executors/context'
import { chatCompletion, type AgentKey, type InferenceFailure } from '@/lib/llm'
import { LLM_PROVIDERS } from '@/lib/llmProviders'
import { loadStoredAgentKey } from '@/lib/storedProviderKey'
import { generateEmbedding } from '@/lib/rag/embeddings'
import { searchChunks } from '@/lib/rag/vectorStore'
// AF-016: a RAG node may select a knowledge base + version
// (node.config.knowledgeBaseId / node.config.kbVersion). The scope is
// resolved to concrete document-version ids before retrieval, so a run
// only ever sees the selected version's chunks.
import { resolveKbDocumentIds } from '@/lib/knowledge/store'
import { normalizeVersionSelector, type KbVersionSelector } from '@/lib/knowledge/types'
import {
  filterGroundedHits,
  NO_DOCUMENTS_MESSAGE,
  NO_RELEVANT_DOCUMENTS_MESSAGE,
  parseTopK,
  SIMILARITY_THRESHOLD,
} from '@/lib/rag/grounding'
import { evaluateCondition } from './condition'
import { buildLlmSystem } from './identity'
import { getAgentGreeting } from '@/lib/agents/greeting'
import type { RetrievalOutcome } from './citationPrompt'
import { citationInstructions, deriveRetrievalOutcome, verifyAnswerGrounding, type AnswerGroundingCheck } from './citationPrompt'
import { enrichSources, type EnrichedSource } from '@/lib/rag/sources'
import { resolveEffectiveAgentFileScope, type AgentFileScope } from '@/lib/rag/agentFileScope'
import { decryptChunkText } from '@/lib/rag/chunkCrypto'
import { makeScope, resolveConfigTemplates } from '@/lib/expression/engine'

// Re-exported so the item executor (Lane H) can resolve templates with a
// fuller item-based scope using the same helper this runner uses.
export { resolveConfigTemplates } from '@/lib/expression/engine'
import { fetchPinnedUrl, SsrfError } from '@/lib/ssrf'
// Lane SDA-B: the legacy api node honours method/headers/body/auth, and
// resolves its credential refs from the encrypted store (never from
// plaintext in node config). The string-path bridge resolves them here
// per node because the string executor carries no ctx.credentials; the
// item path supplies them once per run instead (runWorkflow/resume).
import { loadCredentialsForNodes } from '@/lib/credentials/store'
import { buildCredentialHeaders } from '@/lib/nodes/executors/http'
// Lane OC (FIX-EVERYTHING follow-up): the orchestrator (/api/orchestrate)
// runs every node through this dispatcher, but the switch below only knew
// the legacy string types — so a Code step failed honestly with
// `Node type "code" is not supported`, while the builder Run path
// (/api/execute, item executor) ran it fine via this same executor. Wire
// the existing sandboxed executor in here; no new executor, no new sandbox.
import { executeCodeNode } from '@/lib/nodes/executors/code'
import { executeSetNode } from '@/lib/nodes/executors/set'
import { executeHttpNode } from '@/lib/nodes/executors/http'
import { runWorkflow } from '@/lib/workflow/runWorkflow'
import { answerDropsFacts, buildNeitherHasItText, checkAgentCallAllowed, isHandledChildWarning, isNoInformationAnswer, isPurePolicyQuestion, missingSourceSentences, noKeyFallbackForFailedStep, resolveAgentCallQuestion, shouldSkipAgentCall, type AgentCallContext, type AskedAgent } from '@/lib/workflow/agentCall'
import { itemFromJson, itemFromText, itemsToText, type WorkflowItem } from '@/lib/nodes/items'
import type { Agent } from '@/lib/mongo/agent'
import type { WorkflowNode } from '@/lib/mongo/workflow'
import { getDb } from '@/lib/mongo/mongo'
import { recordCompletionCall } from '@/lib/analytics/recordCall'

export type NodeRunResult = {
  /** The state carried to the next node. */
  state: string
  ok: boolean
  summary: string
  /** Plain-language failure reason when ok is false. */
  error?: string
  provider?: string | null
  model?: string | null
  /** Per-attempt records (B-M4): provider + model + source + last-4 +
   * status for every key tried, so the trace names what failed and what
   * answered. Last-4 only — never key material. */
  failures?: InferenceFailure[]
  /** Surfaced notes: key failover, no-key fallback, empty-answer. */
  warnings?: string[]
  /** Grounded sources, for RAG nodes. `documentId`/`documentName` are
   * filled by the inline rag_documents join in runRagNode (support
   * workflow, Lane A — see lane-a-notes.md; Lane B's
   * src/lib/rag/sources.ts `enrichSources` replaces that inline block
   * at merge). Missing document → documentName null, never invented. */
  sources?: Array<{ text: string; similarity: number; documentId?: string; documentName?: string | null }>
  /**
   * Step outcome for the trace (agent-identity A4(c)): 'skipped' when a
   * node honestly did nothing — a RAG step with no documents in the base
   * — so the stored step records 'skipped', not a failure. Absent means
   * the status derives from `ok` as before.
   */
  status?: 'ok' | 'failed' | 'skipped'
  /**
   * Structured classification, for classifier-role LLM nodes (support
   * workflow S3): carried onto the trace step and the stored step so
   * the classification is visible in the run record.
   */
  classification?: SupportClassification
  /**
   * Route taken by a condition node (support workflow S3, coordinator
   * interface 5): 'A' | 'B' | 'C' | 'D', from the node's config.route.
   */
  route?: 'A' | 'B' | 'C' | 'D'
  /**
   * Suggested questions, for suggest-role LLM nodes (support workflow
   * S2): collected by the executor into ExecutionResult.suggestions.
   */
  suggestions?: string[]
  /**
   * Agent-to-agent (Job 3, Phase 1 — coordinator interface I3): the
   * agent this step asked, with B's name and the child run id. Present
   * only when the step ran agent B (and the child run id is known).
   */
  askedAgent?: AskedAgent
  /**
   * Post-answer grounding verification (R4): set on answer-role LLM
   * nodes whose run retrieved grounded sources. `grounded` is false
   * exactly when the answer cited a document that was not retrieved,
   * and `citationCheck.invented` names the invented citation(s) — the
   * step summary carries the same names in plain words. Absent when
   * the node is not a grounded answer (nothing was verified).
   */
  grounded?: boolean
  citationCheck?: { cited: string[]; invented: string[] }
}

/**
 * Support-workflow classification (coordinator interface 4): the
 * classifier LLM node outputs exactly three lines
 * (`CATEGORY: <label>`, `KB_NEEDED: yes|no`, `QUERY: <search query>`),
 * parsed strictly, and the state carries those lines so condition
 * nodes can test `state contains 'CATEGORY: <label>'`.
 */
export type SupportClassification = {
  /** One of the nine intent labels in SUPPORT_CATEGORIES. */
  category: string
  /** Whether knowledge-base retrieval is needed for this intent. */
  kbNeeded: boolean
  /** Search query for the RAG node (history-aware when history exists). */
  searchQuery: string
}

/** The nine intent categories (his §1 Node 5), in prompt order. */
export const SUPPORT_CATEGORIES: readonly string[] = [
  'billing',
  'refunds',
  'free trials',
  'pricing/subscription plans',
  'company policies',
  'account/subscription issues',
  'general product questions',
  'technical support',
  'other/unknown',
]

/** Route map (coordinator interface 5): 9 intents → 4 routes. */
export const SUPPORT_ROUTE_FOR_CATEGORY: Readonly<Record<string, 'A' | 'B' | 'C' | 'D'>> = {
  billing: 'A',
  refunds: 'A',
  'free trials': 'A',
  'pricing/subscription plans': 'A',
  'company policies': 'A',
  'account/subscription issues': 'A',
  'general product questions': 'B',
  'technical support': 'C',
  'other/unknown': 'D',
}

/** Plain-words label for each route, used in condition step summaries. */
export const SUPPORT_ROUTE_LABELS: Readonly<Record<'A' | 'B' | 'C' | 'D', string>> = {
  A: 'policy',
  B: 'general product',
  C: 'technical support',
  D: 'unknown',
}

/** What a true verdict on each route means, in condition summaries. */
export const SUPPORT_ROUTE_ACTIONS: Readonly<Record<'A' | 'B' | 'C' | 'D', string>> = {
  A: 'RAG mandatory',
  B: 'RAG when available',
  C: 'RAG troubleshooting',
  D: 'asking the user to clarify',
}

/**
 * Run-scoped context (coordinator interface 6): shared by the nodes of
 * one run, threaded by the string executor — never marker text in state.
 * The classifier writes `classification`, RAG writes `retrieval`, the
 * answer-role LLM reads `retrieval`, the suggest node writes
 * `suggestions`. Fresh per run; nothing survives it.
 */
export type RunContext = {
  retrieval?: RetrievalOutcome
  /** Enriched RAG sources for the run (set by runRagNode when grounded). */
  sources?: EnrichedSource[]
  classification?: SupportClassification
  suggestions?: string[]
  /**
   * The agent's file scope for this run (2026-12-16): only the files
   * selected for THIS agent. Threaded by runWorkflow from the graph
   * actually being run; the suggest node must never read beyond it.
   */
  documentScope?: AgentFileScope
  /**
   * Connected agents (2026-12-17): the answer an ask-another-agent
   * step received in this run, with the exact question forwarded.
   * The next answer step merges it into ONE complete final answer
   * instead of refusing from its own retrieval outcome alone.
   */
  agentAnswer?: {
    agentId: string
    agentName: string
    question: string
    answer: string
    /** True when the asked agent also had no information. */
    noInformation: boolean
    /** This agent's own draft/answer before asking, when it had one
     *  worth merging (never a refusal or retrieved passages). */
    ownDraft?: string
    /** Documents the consulted agent retrieved — legitimate caller sources. */
    sources?: EnrichedSource[]
  }
}

/** One prior conversation turn, as sent by the caller on /api/execute. */
export type HistoryTurn = { role: 'user' | 'assistant'; text: string }

export type NodeRunInput = {
  node: WorkflowNode
  /** Agent running the node (owner or per-node agent); null for plain graph runs. */
  agent?: Agent | null
  userId: string
  /** Text this node works on (the running state). */
  input: string
  /** The original user request, for prompts that need it. */
  originalInput?: string
  topK?: number
  /** A caller-decrypted key saved on the agent, tried before shared keys. */
  agentKey?: AgentKey
  /**
   * Ordered candidate keys for this run (B-M1, resolved once per run by
   * the run-key helper): caller BYOK > agent-saved > stored-for-provider
   * > other stored in preset order. Wins over `agentKey` when non-empty.
   */
  agentKeys?: AgentKey[]
  /** Run-scoped dead-key set (B-M5, D-F4): 401/402 candidates are added
   * during the walk and skipped at later nodes. In-memory only. */
  deadKeys?: Set<string>
  /**
   * Ask-node run context (Lane B only — every field optional, so the
   * other node kinds are unaffected). The orchestrator / item executor
   * passes these in; without a workflowRunId an 'ask' node fails
   * honestly, because there is nowhere to record the conversation.
   */
  workflowId?: string
  workflowRunId?: string
  /** Id of the agent asking, when no agent document is passed. */
  fromAgentId?: string
  /** Conversation so far, oldest first ({ from, text }). */
  conversation?: Array<{ from: string; text: string }>
  /** Shared run context (variables, intermediate results). */
  sharedContext?: unknown
  /**
   * Agent-identity A3: true only for the FIRST LLM node call of a
   * first-message run — the caller consumes it after the first LLM node
   * so later nodes never repeat the introduction. Read by runLlmNode
   * only; every other node type ignores it.
   */
  greet?: boolean
  /**
   * Support workflow (Lane A): prior conversation turns, oldest first,
   * capped at the last 10 by the route. Threaded into the prompt of
   * classifier + answer LLM nodes only. Absent = stateless, as today.
   */
  history?: HistoryTurn[]
  /**
   * Support workflow (Lane A): true only on the opening call
   * (`POST /api/execute {opening: true}`). Greet/suggest-role nodes
   * run only when this is true; on normal runs they return skipped.
   */
  opening?: boolean
  /** Support workflow (Lane A): run-scoped context, threaded by the
   * string executor (coordinator interface 6). */
  runContext?: RunContext
  /**
   * Agent-to-agent (Job 3, Phase 1 — coordinator interface I4): the
   * nested-call context this run arrived with. Absent = a top-level run
   * (depth 0). Read by the executeWorkflow handler only; every other
   * node type ignores it.
   */
  agentCall?: AgentCallContext
}

/**
 * Legacy api node (Lane SDA-B, M7/M17): method/headers/body/auth are all
 * honoured — it is no longer GET-only. Auth comes only from saved
 * credentials (`config.credentials` { typeName: credentialId }, resolved
 * from the encrypted store); a plaintext `Authorization` header in
 * `config.headers` is refused. The fetch goes through `fetchPinnedUrl`,
 * so the SSRF guard (scheme http/https only, every DNS record checked,
 * private/loopback/link-local/reserved refused, every redirect hop
 * re-checked) applies to this node exactly as it does to HTTP Request.
 * An empty URL fails honestly (M17/D3a): ok:false, "No API URL
 * configured" — never a silent ok:true pass-through. Error messages
 * never include the URL or any credential value.
 */
async function runApiNode(node: WorkflowNode, state: string, userId: string): Promise<NodeRunResult> {
  const fail = (message: string): NodeRunResult => ({ state, ok: false, summary: message, error: message })
  const url = configString(node.config ?? {}, 'url')
  if (!url) {
    return fail('No API URL configured')
  }
  const method = (configString(node.config ?? {}, 'method') ?? 'GET').toUpperCase()
  const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
  if (!allowedMethods.has(method)) {
    return fail(`API node method "${method}" is not allowed. Use GET, POST, PUT, PATCH, DELETE, or HEAD.`)
  }
  const config = (node.config ?? {}) as Record<string, unknown>
  const headers: Record<string, string> = {}
  const headerConfig =
    config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers)
      ? (config.headers as Record<string, unknown>)
      : {}
  for (const [key, value] of Object.entries(headerConfig)) {
    if (typeof value !== 'string') continue
    if (key.toLowerCase() === 'authorization') {
      return fail('API node: use a saved credential instead of a plaintext Authorization header in the node config.')
    }
    headers[key] = value
  }
  let body: string | undefined
  if (config.body !== undefined) {
    if (typeof config.body === 'string') {
      body = config.body
    } else {
      body = JSON.stringify(config.body)
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json'
      }
    }
  }
  // The names built from stored credentials, so the guard can strip
  // them on a cross-origin redirect (S1-F1).
  let sensitiveHeaders: string[] = []
  try {
    const credentials = await loadCredentialsForNodes(userId, [node])
    const credentialHeaders = buildCredentialHeaders(config, credentials)
    Object.assign(headers, credentialHeaders)
    sensitiveHeaders = Object.keys(credentialHeaders)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'API node credential could not be resolved.'
    return fail(message)
  }
  try {
    const result = await fetchPinnedUrl(url, { method, headers, body, sensitiveHeaders })
    if (result.status < 200 || result.status >= 300) {
      return fail(`API node got status ${result.status}.`)
    }
    return { state: result.text.slice(0, 4000), ok: true, summary: 'API node called.' }
  } catch (error) {
    const message = error instanceof SsrfError
      ? error.message
      : error instanceof Error ? error.message : 'API node failed.'
    return fail(message)
  }
}

/**
 * String state → one item, the same mapping the item executor's legacy
 * delegation uses in reverse: a JSON-object state becomes one JSON item,
 * anything else becomes `{ input: state }`.
 */
function stateToItems(state: string): WorkflowItem[] {
  const trimmed = state.trim()
  if (trimmed.startsWith('{')) {
    try {
      return [itemFromJson(JSON.parse(trimmed) as Record<string, unknown>, 0)]
    } catch {
      return [itemFromText(state)]
    }
  }
  return [itemFromText(state)]
}

async function runSetNode(originalNode: WorkflowNode, state: string, userId: string): Promise<NodeRunResult> {
  // Raw (unresolved) node: assignment values may be `{{ }}` templates over
  // the item's own `$json` — the item executor resolves them per item, so
  // this bridge must not pre-resolve them against the string scope first
  // (same reason runCodeNode below uses the raw node).
  const config = (originalNode.config ?? {}) as Record<string, unknown>
  try {
    const result = await executeSetNode({
      node: originalNode,
      config,
      items: stateToItems(state),
      ctx: { userId, vars: {}, nodeOutputs: {} },
    })
    const json = result.items[0]?.json ?? {}
    // Values must survive the string boundary: itemsToText returns
    // `json.input` first, which would mask every value the Set node just
    // wrote (the run output would look like a no-op). When the merged item
    // carries anything beyond the input text, the state is the merged JSON
    // itself — downstream nodes that parse JSON (Code, the item executor's
    // legacy delegation) see the full item, and the run output shows it.
    const hasExtra = Object.keys(json).some((key) => key !== 'input')
    return {
      state: hasExtra ? JSON.stringify(json) : itemsToText(result.items),
      ok: true,
      summary: 'Set node ran.',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Set node failed.'
    return { state, ok: false, summary: message, error: message }
  }
}

async function runHttpNode(originalNode: WorkflowNode, state: string, userId: string): Promise<NodeRunResult> {
  // Raw (unresolved) node: the URL may be a `{{ }}` template over the
  // item's `$json` — resolved per item by the HTTP executor, not here.
  const config = (originalNode.config ?? {}) as Record<string, unknown>
  try {
    // Lane SDA-B: the string path carries no ctx.credentials, so resolve
    // this node's credential refs here (no DB call when none are
    // referenced). The item path supplies ctx.credentials once per run
    // instead, and never reaches this bridge for http nodes.
    const credentials = await loadCredentialsForNodes(userId, [originalNode])
    const result = await executeHttpNode({
      node: originalNode,
      config,
      items: stateToItems(state),
      ctx: { userId, vars: {}, nodeOutputs: {}, credentials },
    })
    // HTTP items carry { status, headers, body } and no `input` field, so
    // itemsToText renders the whole item as JSON — the fetched body flows
    // downstream as the state.
    return { state: itemsToText(result.items), ok: true, summary: 'HTTP node called.' }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'HTTP node failed.'
    return { state, ok: false, summary: message, error: message }
  }
}

async function runCodeNode(originalNode: WorkflowNode, state: string, userId: string): Promise<NodeRunResult> {
  // The snippet is JavaScript, not a template: use the node's RAW config,
  // not the template-resolved copy the switch works with — the item executor
  // never resolves `{{ }}` inside Code either, so both paths see the same
  // snippet (the caller passes input.node, the unresolved original).
  const config = (originalNode.config ?? {}) as Record<string, unknown>
  // Mirror the item executor's legacy delegation in reverse: a JSON-object
  // state becomes one JSON item, anything else becomes `{ input: state }`.
  const trimmed = state.trim()
  let items: WorkflowItem[]
  if (trimmed.startsWith('{')) {
    try {
      items = [itemFromJson(JSON.parse(trimmed) as Record<string, unknown>, 0)]
    } catch {
      items = [itemFromText(state)]
    }
  } else {
    items = [itemFromText(state)]
  }
  try {
    const result = await executeCodeNode({
      node: originalNode,
      config,
      items,
      ctx: { userId, vars: {}, nodeOutputs: {} },
    })
    return { state: itemsToText(result.items), ok: true, summary: 'Code node ran.' }
  } catch (error) {
    // The dispatcher never throws for a bad node — it returns ok:false.
    const message = error instanceof Error ? error.message : 'Code node failed.'
    return { state, ok: false, summary: message, error: message }
  }
}

/**
 * M8 (step-data-access): resolve the document scope for a RAG node.
 * The builder panel's "All your files" option used to be stored as
 * `ragIndex: 'default'`, and the runner treated any non-'all' value as a
 * literal document id — so a hand-built RAG node searched for a document
 * called 'default', matched zero chunks, and always failed. 'default' is
 * a whole-base sentinel like 'all', never a real document id (uploads get
 * ObjectIds), so both mean "search everything". A real id in either key
 * still scopes retrieval to that one document.
 */
export function resolveRagDocumentScope(node: WorkflowNode): string | undefined {
  const documentId = configString(node.config ?? {}, 'documentId', 'ragIndex')
  if (!documentId) return undefined
  const lower = documentId.toLowerCase()
  if (lower === 'all' || lower === 'default') return undefined
  return documentId
}

/**
 * AF-016: resolve the knowledge-base scope for a RAG node.
 * A node config may name `knowledgeBaseId` (a KB id) and `kbVersion` (a
 * version number, or 'latest' / absent for the newest version of each
 * document). Without a knowledgeBaseId the node keeps the legacy
 * behaviour (whole base, or one document via resolveRagDocumentScope).
 * The caller resolves the selector to concrete document-version ids
 * with `resolveKbDocumentIds` before calling searchChunks.
 */
export function resolveRagKbScope(node: WorkflowNode):
  | { knowledgeBaseId: string; version: KbVersionSelector }
  | undefined {
  const knowledgeBaseId = configString(node.config ?? {}, 'knowledgeBaseId')
  if (!knowledgeBaseId) return undefined
  return { knowledgeBaseId, version: normalizeVersionSelector(node.config?.kbVersion) }
}

/**
 * Support-workflow helpers (Lane A).
 *
 * Routing/state design (proven by tests/phase3/cases/support-runtime.cjs
 * on the legacy string executor — see lane-a-notes.md §1):
 * - The classifier LLM node outputs exactly three lines; the state
 *   carries them, and condition nodes test `state contains
 *   'CATEGORY: <label>'`. Condition verdicts are control flow only —
 *   the executor never replaces the state with 'true'/'false' — so the
 *   classifier text survives the whole condition chain and reaches the
 *   RAG node, which extracts the QUERY: line.
 * - Route A needs a multi-label OR (6 labels); the structured
 *   {field, operator, value} form is a single comparison only, so the
 *   chain MUST use expression strings with `||` compounds (the grammar
 *   supports them). Lane D emits the chain that way.
 */

/** The node's config.role marker ('greet' | 'suggest' | 'classify' | 'answer'), when set. */
export function nodeRole(node: WorkflowNode): string | undefined {
  const role = node.config?.role
  return typeof role === 'string' && role.trim() ? role.trim() : undefined
}

/** Classifier system prompt: the EXACT 3-line output (interface 4). */
export const CLASSIFIER_SYSTEM = [
  'You classify customer support messages. Reply with EXACTLY these three lines and nothing else:',
  'CATEGORY: <one of: billing, refunds, free trials, pricing/subscription plans, company policies, account/subscription issues, general product questions, technical support, other/unknown>',
  'KB_NEEDED: yes|no',
  "QUERY: <short search query for the knowledge base, or the user's question rephrased for search>",
  'Rules: choose the single best category; KB_NEEDED is "no" only for other/unknown; QUERY must be a search query, never an answer. Do not add any other text.',
].join('\n')

/** His §2 honest refusal, in character (interface 7 / contract S5). */
export const SUPPORT_REFUSAL_TEXT =
  "I'm sorry, but I couldn't find sufficient information about this in the available AgentFlow documentation. I don't want to provide you with incorrect information."

/** Aliases the classifier may emit, normalised to the canonical label. */
const CATEGORY_ALIASES: Readonly<Record<string, string>> = {
  'free trial': 'free trials',
  pricing: 'pricing/subscription plans',
  'pricing plans': 'pricing/subscription plans',
  'subscription plans': 'pricing/subscription plans',
  other: 'other/unknown',
  unknown: 'other/unknown',
}

function normaliseCategory(raw: string): string | null {
  const label = raw.trim().toLowerCase()
  if ((SUPPORT_CATEGORIES as readonly string[]).includes(label)) return label
  return CATEGORY_ALIASES[label] ?? null
}

/**
 * Parse classifier output. Strict regex first (all three lines, valid
 * category); on failure, keyword-scan the raw output for a label, else
 * 'other/unknown' with the query = originalInput (interface 4).
 * Never throws; never invents a category.
 */
export function parseClassifierOutput(raw: string, originalInput: string): SupportClassification {
  const text = typeof raw === 'string' ? raw : ''
  const categoryMatch = /^CATEGORY:\s*(.+?)\s*$/m.exec(text)
  const kbMatch = /^KB_NEEDED:\s*(yes|no)\s*$/im.exec(text)
  const queryMatch = /^QUERY:\s*(.+?)\s*$/m.exec(text)
  if (categoryMatch) {
    const category = normaliseCategory(categoryMatch[1])
    if (category) {
      const query = queryMatch?.[1]?.trim()
      return {
        category,
        kbNeeded: kbMatch ? kbMatch[1].toLowerCase() === 'yes' : SUPPORT_ROUTE_FOR_CATEGORY[category] !== 'D',
        searchQuery: query ? query : originalInput,
      }
    }
  }
  // Fallback: keyword-scan the raw output for a label (longest first,
  // so 'pricing/subscription plans' wins over a bare 'pricing').
  const lower = text.toLowerCase()
  const byLength = [...SUPPORT_CATEGORIES].sort((a, b) => b.length - a.length)
  for (const label of byLength) {
    if (lower.includes(label)) {
      return {
        category: label,
        kbNeeded: SUPPORT_ROUTE_FOR_CATEGORY[label] !== 'D',
        searchQuery: originalInput,
      }
    }
  }
  for (const [alias, label] of Object.entries(CATEGORY_ALIASES)) {
    if (lower.includes(alias)) {
      return {
        category: label,
        kbNeeded: SUPPORT_ROUTE_FOR_CATEGORY[label] !== 'D',
        searchQuery: originalInput,
      }
    }
  }
  return { category: 'other/unknown', kbNeeded: false, searchQuery: originalInput }
}

/** The three classifier lines, exactly as the state carries them. */
export function classifierStateText(classification: SupportClassification): string {
  return (
    `CATEGORY: ${classification.category}\n` +
    `KB_NEEDED: ${classification.kbNeeded ? 'yes' : 'no'}\n` +
    `QUERY: ${classification.searchQuery}`
  )
}

/**
 * RAG query (interface 10): extract the `QUERY:` line from the state
 * when present (classifier output), else use the state as-is.
 */
export function extractRagQuery(state: string): string {
  const match = /^QUERY:\s*(.+?)\s*$/m.exec(typeof state === 'string' ? state : '')
  const query = match?.[1]?.trim()
  return query ? query : state
}

/** "Previous conversation:" block for classifier + answer prompts (D3). */
export function formatHistoryBlock(history: HistoryTurn[] | undefined): string {
  const turns = (history ?? []).slice(-10)
  if (turns.length === 0) return ''
  const lines = turns.map(
    (turn) => `${turn.role === 'assistant' ? 'Assistant' : 'User'}: ${turn.text}`,
  )
  return `Previous conversation:\n${lines.join('\n')}`
}

/**
 * Answer-node retrieval instructions (merged: Lane A call site +
 * Lane B's citation module).
 *
 * Grounded, no-relevant-chunks, and failed all use Lane B's
 * `citationInstructions` (src/lib/workflow/citationPrompt.ts) — the
 * tested single source for citation + §2-refusal wording. The
 * no-documents branch keeps Lane A's A4(c) wording verbatim: a
 * brand-new agent with no documents answers from its persona (never
 * inventing policy facts), so a greeting-only agent still greets
 * instead of refusing. Lane B's module would refuse verbatim here;
 * that wording is wrong for no-documents, and the case file asserts
 * Lane A's sentence. The §2 refusal text itself is identical in both
 * modules (`SUPPORT_REFUSAL_TEXT` == `HONEST_REFUSAL`).
 */
export function buildAnswerRetrievalInstructions(
  retrieval: RetrievalOutcome | undefined,
  sources: ReadonlyArray<EnrichedSource> = [],
): string {
  if (!retrieval) return ''
  if (retrieval.status === 'no-documents') {
    // no-documents: A4(c) — no documents exist yet, so the step was
    // skipped and the answer comes from the persona. Never invent
    // policy facts or citations; if the question needs company facts
    // you do not have, say so plainly.
    return (
      'No knowledge-base documents exist yet, so nothing was retrieved. Do not invent policies, ' +
      'prices, refund conditions, trial durations, or citations. Answer only from your own ' +
      'instructions; if the question needs company facts you do not have, say so plainly ' +
      'instead of guessing.'
    )
  }
  return citationInstructions(sources, retrieval)
}

/**
 * One LLM call with the run's key/failover behaviour (extracted from
 * runLlmNode — same provider pinning, same step-provider key-fronting,
 * same failure records). The caller supplies the system prompt and the
 * user prompt; `maxTokens`/`temperature` default from the node/agent
 * exactly as runLlmNode did. On failure the state is the prompt given
 * (callers that must not leak their prompt into state override it).
 */
async function invokeLlm(args: {
  node: WorkflowNode
  agent: Agent | null | undefined
  system: string
  prompt: string
  maxTokens?: number
  temperature?: number
  agentKey?: AgentKey
  userId?: string
  agentKeys?: AgentKey[]
  deadKeys?: Set<string>
  /** The run's pre-generated row id — when present the completed call's token counts are recorded for analytics cost (R6(b)). */
  workflowRunId?: string
  /** The agent answering, for the recorded call's cost attribution. */
  agentId?: string | null
}): Promise<NodeRunResult> {
  const { node, agent } = args
  // Default cap 1200 (not 2048): node answers fit comfortably, and a 2048
  // cap pushes the request over the remaining credit on a nearly-empty
  // provider key (OpenRouter 402s it). A node or agent can still raise it.
  const maxTokens =
    args.maxTokens ??
    configNumber(node.config ?? {}, 'maxTokens') ??
    configNumber(node.config ?? {}, 'maxTokenBudget') ??
    agent?.maxTokenBudget ??
    1200
  // O4(a): the agent-level model is a fallback only when it belongs to
  // the provider selected for this step. Carrying an OpenAI model into a
  // Gemini step makes the Gemini key ineligible and silently falls back
  // to OpenAI.
  const stepModel = configString(node.config ?? {}, 'model')
  const agentModel = typeof agent?.model === 'string' ? agent.model.trim() : ''
  const configuredProvider = configString(node.config ?? {}, 'llmProvider')?.trim().toLowerCase()
  const agentModelProvider = agentModel ? providerForModelId(agentModel) : undefined
  const agentProvider =
    typeof agent?.llmProvider === 'string' ? agent.llmProvider.trim().toLowerCase() : ''
  const agentModelMatchesStep =
    !configuredProvider ||
    (agentModelProvider
      ? agentModelProvider === configuredProvider
      : agentProvider === configuredProvider)
  const model = stepModel ?? (agentModelMatchesStep && agentModel ? agentModel : undefined)
  // O4(b): temperature is a real panel field now (0–2, default 0.4).
  // Clamped, so a hand-written out-of-range value cannot reach a
  // provider that rejects it.
  const temperature = Math.min(
    2,
    Math.max(0, args.temperature ?? configNumber(node.config ?? {}, 'temperature') ?? 0.4),
  )
  // Per-step provider (M2, D5(a)) — generalised for failover (B-M1):
  // the step stores a provider reference only — `config.llmProvider`,
  // or the provider that owns a pinned model — never key material. When
  // the step names a provider with a saved Settings key, that key moves
  // to the FRONT of this node's candidate list (the rest of the run
  // order follows behind it, so a dead step key still fails over). An
  // explicitly supplied caller key for the same provider remains first.
  // When no stored key exists for the step's provider, the run list
  // stands. Guests have no stored keys.
  const keyId = (key: AgentKey): string =>
    `${key.provider.trim().toLowerCase()}:${key.key.slice(-4)}`
  let nodeKeys: AgentKey[] =
    args.agentKeys && args.agentKeys.length > 0
      ? [...args.agentKeys]
      : args.agentKey
        ? [args.agentKey]
        : []
  const stepProvider =
    configString(node.config ?? {}, 'llmProvider') ??
    (model ? providerForModelId(model) : undefined) ??
    (typeof agent?.llmProvider === 'string' ? agent.llmProvider : undefined)
  if (stepProvider && args.userId && args.userId !== 'guest') {
    const normalizedStepProvider = stepProvider.trim().toLowerCase()
    const firstKey = nodeKeys[0]
    const firstProvider = firstKey?.provider?.trim().toLowerCase()
    const callerOwnsStepProvider =
      firstProvider === normalizedStepProvider && firstKey?.source === 'caller'
    if (!callerOwnsStepProvider) {
      const stepKey =
        nodeKeys.find(
          (key) =>
            key.provider.trim().toLowerCase() === normalizedStepProvider && key.source === 'stored',
        ) ?? (await loadStoredAgentKey(args.userId, normalizedStepProvider).catch(() => null))
      if (stepKey) {
        const storedStepKey: AgentKey = { ...stepKey, source: 'stored' }
        nodeKeys = [storedStepKey, ...nodeKeys.filter((key) => keyId(key) !== keyId(storedStepKey))]
      }
    }
  }
  const completion = await chatCompletion({
    system: args.system,
    prompt: args.prompt,
    maxTokens,
    model,
    temperature,
    agentKey: args.agentKey,
    agentKeys: nodeKeys.length > 0 ? nodeKeys : undefined,
    deadKeys: args.deadKeys,
    onlyAgentKeys: nodeKeys.length > 0,
  })
  if (completion.ok && !completion.text.trim()) {
    const message = `${agent?.name ?? 'The helper'} returned an empty answer.`
    return {
      state: args.prompt,
      ok: false,
      summary: message,
      error: message,
      provider: completion.provider,
      model: completion.model,
      failures: completion.failures,
    }
  }
  if (!completion.ok) {
    // Exhaustion lists every attempt tried (B-M4): provider + status +
    // the provider's own message, in walk order.
    const attempts = (completion.failures ?? [])
      .map((f) => `${f.provider}${f.status ? ` (${f.status})` : ''}: ${f.message}`)
      .join('; ')
    return {
      state: args.prompt,
      ok: false,
      summary: 'No inference provider answered.',
      error: `No inference provider answered: ${attempts || 'unknown'}`,
      provider: null,
      model: null,
      failures: completion.failures,
    }
  }
  // R6(b): record the completed call's token counts for analytics cost
  // (ok completions only). Telemetry only — a recording failure
  // (including a down database) never fails the node.
  if (args.workflowRunId && args.userId && args.userId !== 'guest') {
    try {
      const db = await getDb()
      await recordCompletionCall(db, {
        userId: args.userId,
        runId: args.workflowRunId,
        agentId: args.agentId ?? null,
        provider: completion.provider,
        model: completion.model,
        usage: completion.usage ?? null,
      })
    } catch {
      // Recording is telemetry, never load-bearing.
    }
  }
  // Success after failover must be NAMED, not silent (B-M4): the trace
  // says which key answered and which key failed before it.
  const priorFailures = completion.failures ?? []
  const firstRealFailure =
    priorFailures.find((f) => f.status !== undefined) ?? priorFailures[0]
  return {
    state: completion.text,
    ok: true,
    summary: firstRealFailure
      ? `LLM answered via ${completion.provider || 'provider'} after ${firstRealFailure.provider} key failed${firstRealFailure.status ? ` (${firstRealFailure.status})` : ''}.`
      : `LLM answered via ${completion.provider || 'provider'}.`,
    provider: completion.provider,
    model: completion.model,
    ...(priorFailures.length > 0 ? { failures: priorFailures } : {}),
    ...(completion.warnings?.length ? { warnings: completion.warnings } : {}),
  }
}

/**
 * Greet-role LLM node (support workflow S1, interface 1): the opening
 * call emits the stored agent greeting deterministically — no LLM call.
 * On a normal run the greeting was already shown (or never will be, for
 * a non-support agent), so the node returns skipped, state unchanged.
 */
function runGreetNode(
  agent: Agent | null | undefined,
  state: string,
  opening: boolean,
): NodeRunResult {
  if (!opening) {
    return {
      state,
      ok: true,
      status: 'skipped',
      summary: 'Greeting already shown — skipped this step.',
    }
  }
  return { state: getAgentGreeting(agent), ok: true, summary: 'Greeted the user.' }
}

/**
 * Suggest-role LLM node (support workflow S2, D2): opening calls only.
 * Generates 4–6 questions grounded on the KB document list (titles +
 * a sample of chunks — never invented) and returns them via
 * runContext.suggestions AND the NodeRunResult (the executor collects
 * them into ExecutionResult.suggestions). The state is unchanged, so
 * the opening run's output stays the greeting. Normal calls: skipped.
 * No documents → skipped with the plain-words no-documents note (A4(c)
 * behaviour).
 */
async function runSuggestNode(
  node: WorkflowNode,
  agent: Agent | null | undefined,
  state: string,
  userId: string,
  opening: boolean,
  runContext: RunContext | undefined,
  agentKey?: AgentKey,
  agentKeys?: AgentKey[],
  deadKeys?: Set<string>,
  workflowRunId?: string,
): Promise<NodeRunResult> {
  if (!opening) {
    return {
      state,
      ok: true,
      status: 'skipped',
      summary: 'Suggested questions are only generated on opening — skipped this step.',
    }
  }
  let documents: Array<Record<string, unknown>> = []
  let sampleChunks: Array<Record<string, unknown>> = []
  try {
    const db = await getDb()
    // File scope (2026-12-16, Zohaib's alkarm report): suggestions come
    // ONLY from the files selected for THIS agent. The old query read
    // every document the owner had, so one agent suggested questions
    // from all the others' files. No selection = no suggestions.
    // Whole library only on an explicit 'all' rag step. Deleted ids
    // resolve to nothing — a deleted file suggests nothing.
    const scope =
      runContext?.documentScope ??
      (await resolveEffectiveAgentFileScope(db, userId, agent as never))
    if (scope.kind === 'selected' && scope.documentIds.length === 0) {
      return {
        state,
        ok: true,
        status: 'skipped',
        summary: 'No files selected for this agent — no suggested questions.',
      }
    }
    const { ObjectId } = await import('mongodb')
    const docFilter: Record<string, unknown> = { userId }
    if (scope.kind === 'selected') {
      docFilter._id = {
        $in: scope.documentIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)),
      }
    }
    documents = await db
      .collection('rag_documents')
      .find(docFilter)
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray()
    const liveIds = documents.map((doc) => String(doc._id))
    sampleChunks = liveIds.length
      ? await db
          .collection('rag_chunks')
          .find({ userId, documentId: { $in: liveIds } })
          .limit(12)
          .toArray()
      : []
  } catch {
    documents = []
    sampleChunks = []
  }
  if (documents.length === 0) {
    return {
      state,
      ok: true,
      status: 'skipped',
      summary: 'No files selected for this agent — no suggested questions.',
    }
  }
  const docList = documents
    .map((doc) => `- ${typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Untitled document'}`)
    .join('\n')
  const samples = sampleChunks
    .map((chunk) => {
      // Chunk text is encrypted at rest — the old code fed ciphertext
      // into the prompt and called it sample content (wrong claim).
      try {
        return decryptChunkText(typeof chunk.text === 'string' ? chunk.text : '').slice(0, 300)
      } catch {
        return ''
      }
    })
    .filter((text) => text.trim())
    .map((text) => `- ${text}`)
    .join('\n')
  const system =
    'You generate clickable suggested questions for a customer support chat. ' +
    'Use ONLY the knowledge-base documents listed below — never invent company policies, prices, ' +
    'refund conditions, or trial durations. Output 4–6 questions, one per line, no numbering, ' +
    'no extra text. Each question must be short, clear, and answerable from the listed documents.'
  const prompt =
    `Knowledge base documents:\n${docList}\n\n` +
    (samples ? `Sample content:\n${samples}\n\n` : '') +
    'Generate 4–6 short, clear suggested questions from these documents, one per line.'
  const result = await invokeLlm({
    node,
    agent,
    system,
    prompt,
    maxTokens: 600,
    agentKey,
    userId,
    agentKeys,
    deadKeys,
    workflowRunId,
    agentId: agent?._id ? String(agent._id) : null,
  })
  if (!result.ok) {
    // The prompt carries the document list — never leak it into state.
    return { ...result, state }
  }
  const seen = new Set<string>()
  const suggestions: string[] = []
  for (const line of result.state.split('\n')) {
    const cleaned = line
      .trim()
      .replace(/^\d+[.)]\s*/, '')
      .replace(/^[-*•]\s*/, '')
      .replace(/^["“”']+|["“”']+$/g, '')
      .trim()
    if (cleaned.length < 8 || cleaned.length > 200) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    suggestions.push(cleaned)
    if (suggestions.length >= 6) break
  }
  if (suggestions.length === 0) {
    return {
      state,
      ok: true,
      summary: 'Could not generate suggested questions from the available documents.',
    }
  }
  if (runContext) runContext.suggestions = suggestions
  return {
    state,
    ok: true,
    summary: `Generated ${suggestions.length} suggested question(s).`,
    suggestions,
  }
}

/**
 * Classify-role LLM node (support workflow S3, interface 4): the system
 * prompt instructs the EXACT 3-line output; strict-regex parse with a
 * keyword-scan fallback, else 'other/unknown' + query = originalInput.
 * The state carries the three lines so condition nodes can route on
 * them; the structured classification rides on the result (and the run
 * context) so the stored steps show it.
 */
async function runClassifyNode(
  node: WorkflowNode,
  agent: Agent | null | undefined,
  originalInput: string,
  history: HistoryTurn[] | undefined,
  runContext: RunContext | undefined,
  agentKey?: AgentKey,
  userId?: string,
  agentKeys?: AgentKey[],
  deadKeys?: Set<string>,
  workflowRunId?: string,
): Promise<NodeRunResult> {
  const historyBlock = formatHistoryBlock(history)
  const prompt = historyBlock ? `${originalInput}\n\n${historyBlock}` : originalInput
  const result = await invokeLlm({
    node,
    agent,
    system: CLASSIFIER_SYSTEM,
    prompt,
    maxTokens: 256,
    temperature: 0,
    agentKey,
    userId,
    agentKeys,
    deadKeys,
    workflowRunId,
    agentId: agent?._id ? String(agent._id) : null,
  })
  if (!result.ok) {
    // Live connected-agent bug: the classifier's provider call failed, the
    // state stayed the raw question, the Route condition tested it
    // for "CATEGORY: …", got false, and the graph SKIPPED the file
    // search entirely — the agent then refused ("I do not know the
    // fabric and price") even though its document had the answer.
    // A failed classifier must never skip retrieval: fall back to a
    // keyword classification of the question itself, and when even
    // that is unknown, search the documents (KB needed) rather than
    // answer blind. The step summary says plainly what happened.
    const fallback = parseClassifierOutput(originalInput, originalInput)
    const classification: SupportClassification =
      fallback.category === 'other/unknown'
        ? { ...fallback, kbNeeded: true }
        : fallback
    if (runContext) runContext.classification = classification
    return {
      state: classifierStateText(classification),
      ok: true,
      summary:
        `The classifier could not reach an AI provider, so the question was ` +
        `classified by keywords as "${classification.category}" and the ` +
        `documents will still be searched.`,
      provider: result.provider,
      model: result.model,
      ...(result.failures ? { failures: result.failures } : {}),
      classification,
    }
  }
  const classification = parseClassifierOutput(result.state, originalInput)
  if (runContext) runContext.classification = classification
  return {
    state: classifierStateText(classification),
    ok: true,
    summary:
      `Classified as "${classification.category}" ` +
      `(KB ${classification.kbNeeded ? 'needed' : 'not needed'}); ` +
      `search query: "${classification.searchQuery}".`,
    provider: result.provider,
    model: result.model,
    ...(result.failures ? { failures: result.failures } : {}),
    classification,
  }
}

async function runRagNode(node: WorkflowNode, userId: string, query: string, topK: number, runContext?: RunContext): Promise<NodeRunResult> {
  const effectiveTopK = parseTopK(configNumber(node.config ?? {}, 'topK') ?? topK)
  const scope = resolveRagDocumentScope(node)
  // AF-016: a KB + version scope narrows retrieval to the resolved
  // document-version ids. A KB that does not exist (or has no documents
  // at the pinned version) resolves to an empty list, so the node takes
  // the honest empty-base path below instead of searching everything.
  const kbScope = resolveRagKbScope(node)
  let kbDocumentIds: string[] | undefined
  if (kbScope) {
    const resolved = await resolveKbDocumentIds(userId, kbScope.knowledgeBaseId, kbScope.version)
    kbDocumentIds = resolved.documentIds
  }
  // A NON-EMPTY list on the rag step is that step's explicit selection
  // and takes precedence over the broader legacy/KB scopes. An empty
  // list is generation's "nothing picked here" stamp, not a selection:
  // treating it as one retrieved nothing even when the agent's real
  // selection lived on the agent record / deployed snapshot (the run
  // scope below). Empty falls through to KB/single/all/run-scope.
  const configuredList = Array.isArray(node.config?.documentIds)
    ? node.config.documentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined
  const configuredDocumentIds =
    configuredList && configuredList.length > 0 ? configuredList : undefined
  // File scoping (2026-12-16): no explicit selection means NO files,
  // never the owner's whole library. Whole-library search happens only
  // when the user explicitly chose it (documentId/ragIndex 'all' or
  // 'default' sentinel in the builder) or picked a knowledge base.
  const rawScope = configString(node.config ?? {}, 'documentId', 'ragIndex')
  const explicitAll =
    typeof rawScope === 'string' && ['all', 'default'].includes(rawScope.trim().toLowerCase())
  // The node's OWN scope, or undefined when the step itself picked
  // nothing (empty/absent list, no KB, no single file) — undefined is
  // not "whole library", it defers to the run scope below.
  const nodeDocumentIds =
    configuredDocumentIds ??
    kbDocumentIds ??
    (scope ? [scope] : undefined)
  // Run-level agent file scope (2026-12-16): retrieval may never read
  // beyond the files selected for THIS agent. Intersect the node's own
  // scope with the run scope; a step with no own scope reads exactly
  // the run scope (selection on the agent record / deployed snapshot);
  // a detached test run (empty scope) reads nothing; an explicit-all
  // node is narrowed to the agent's files when the run scope is a
  // selection. No own scope, no run scope, no explicit-all = NO files,
  // never the whole library.
  const runScope = runContext?.documentScope
  const documentIds =
    runScope?.kind === 'selected'
      ? (nodeDocumentIds ?? runScope.documentIds).filter((id) => runScope.documentIds.includes(id))
      : runScope?.kind === 'all'
        ? nodeDocumentIds
        : nodeDocumentIds ?? (explicitAll ? undefined : [])
  // Support workflow (interface 10): when the state carries classifier
  // output, retrieve on its QUERY: line — not on the three lines as a
  // whole. Otherwise the state is used as-is, exactly as before.
  const effectiveQuery = extractRagQuery(query)
  // R5.3 (helper-file-unified): the embedding model can fail to load
  // (download 503, cold cache, empty query) and the vector store can be
  // unreachable — either must fail THIS node with ok:false, never throw
  // out of the dispatcher and fail the whole run. runWorkflowNode promises
  // it never throws for a failed node; before this, a rag embedding
  // failure broke that promise.
  let hits: Awaited<ReturnType<typeof searchChunks>>['hits']
  try {
    const queryVector = await generateEmbedding(effectiveQuery)
    const found = await searchChunks({
      userId,
      queryVector,
      topK: effectiveTopK,
      documentId: scope,
      ...(documentIds !== undefined ? { documentIds } : {}),
    })
    hits = found.hits
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not search your documents.'
    if (runContext) runContext.retrieval = deriveRetrievalOutcome([], false, error)
    return {
      state: query,
      ok: false,
      summary: 'Could not search your documents.',
      error: message,
    }
  }
  const grounded = filterGroundedHits(hits)
  if (grounded.length === 0) {
    let emptyBase = false
    try {
      const db = await getDb()
      // AF-016: with a KB scope, "empty" means the selected KB/version
      // holds no chunks — not the whole base. An explicitly scoped agent
      // also counts only its selected documents.
      emptyBase =
        documentIds !== undefined
          ? (await db.collection('rag_chunks').countDocuments({ userId, documentId: { $in: documentIds } })) === 0
          : (await db.collection('rag_chunks').countDocuments({ userId })) === 0
    } catch {
      emptyBase = false
    }
    // Agent-identity A4(c): zero grounded chunks AND zero documents in
    // the base is the normal state of a brand-new agent — the step is
    // skipped honestly instead of failing the run. ok:true with status
    // 'skipped' (the trace/stored step carry 'skipped'), a plain-words
    // summary, and state = the query so the LLM can answer from persona.
    // Zero grounded chunks WITH documents present keeps ok:false — the
    // honest refusal path is unchanged. Guests never skip: a guest has
    // no knowledge base at all and can never add documents, so a guest
    // file-search step still fails honestly (the guest contract).
    if (emptyBase && userId !== 'guest') {
      if (runContext) runContext.retrieval = deriveRetrievalOutcome([], false)
      return {
        state: query,
        ok: true,
        status: 'skipped',
        summary: 'No documents added yet — skipped this step.',
      }
    }
    const message = emptyBase ? NO_DOCUMENTS_MESSAGE : NO_RELEVANT_DOCUMENTS_MESSAGE
    if (runContext) runContext.retrieval = deriveRetrievalOutcome([], !emptyBase)
    return {
      state: query,
      ok: false,
      summary: `Retrieved 0 grounded chunk(s) (similarity threshold ${SIMILARITY_THRESHOLD}).`,
      error: message,
    }
  }
  // Sources carry document identity (interface 10): Lane B's
  // enrichSources joins each hit's documentId to rag_documents
  // (owner-scoped); a missing document yields documentName null, never
  // invented. The retrieval outcome rides on the run context so the
  // answer node can cite / refuse honestly; the enriched sources ride
  // there too, so the answer instruction names only returned documents.
  const sources = await enrichSources(grounded, userId)
  if (runContext) {
    runContext.retrieval = deriveRetrievalOutcome(sources, true)
    runContext.sources = sources
  }
  const context = grounded.map((hit, i) => `[Chunk ${i + 1}]\n${hit.text}`).join('\n\n')
  return {
    state: context,
    ok: true,
    summary: `Retrieved ${grounded.length} grounded chunk(s).`,
    sources,
  }
}

/** The preset id that owns a model id in the registry, or undefined when no preset lists it. */
function providerForModelId(model: string): string | undefined {
  const id = model.trim()
  if (!id) return undefined
  for (const preset of LLM_PROVIDERS) {
    if (preset.defaultModel === id || preset.models.includes(id)) return preset.id
  }
  return undefined
}

async function runLlmNode(node: WorkflowNode, agent: Agent | null | undefined, input: string, originalInput: string, agentKey?: AgentKey, userId?: string, agentKeys?: AgentKey[], deadKeys?: Set<string>, greet?: boolean, runContext?: RunContext, history?: HistoryTurn[], workflowRunId?: string): Promise<NodeRunResult> {
  // Agent-identity A1: the system prompt is built FROM THE AGENT
  // (src/lib/workflow/identity.ts) — agent.systemPrompt when set, else a
  // fallback from agent.prompt + agent.name — with the node's own
  // systemPrompt appended as task detail only, never replacing the
  // identity. The old `You are the "X" node…` fallback is gone: it never
  // reaches a user-facing answer. `greet` adds the one-sentence
  // self-introduction instruction, first LLM node call only (the caller
  // consumes it after that call).
  const role = nodeRole(node)
  // Support workflow: the answer node (role 'answer', or a no-role LLM
  // node — the answerer in older graphs) reads the run's retrieval
  // outcome and is told to cite only retrieved documents, or to refuse
  // honestly when nothing relevant was retrieved. Greet/suggest/
  // classify roles never reach this function (dispatched above).
  const isAnswer = role === undefined || role === 'answer'
  let system = buildLlmSystem({ agent, nodeTask: configString(node.config ?? {}, 'systemPrompt'), greet })
  // Connected agents (2026-12-17): when an ask-another-agent step in
  // this run received an answer, THIS step writes the one complete
  // final answer from it. The own-documents refusal instructions must
  // not override a real answer from the connected agent — that was
  // the "I don't have this information" bug even though the other
  // agent had it. When the connected agent also had nothing, the
  // final answer says so honestly for both, with no fabrication.
  const agentAnswer = isAnswer ? runContext?.agentAnswer : undefined
  if (agentAnswer && !agentAnswer.noInformation) {
    // Retrieval/grounding instructions FIRST, merge instruction LAST
    // (round 12): appending own-documents grounding after the merge
    // instruction let "cite only your retrieved documents / refuse if
    // not in them" override the consulted agent's facts live.
    if (runContext?.retrieval?.status === 'grounded') {
      const instructions = buildAnswerRetrievalInstructions(runContext.retrieval, runContext.sources ?? [])
      if (instructions) system = `${system}\n\n${instructions}`
    }
    system = `${system}\n\nYou asked the connected agent ${agentAnswer.agentName}, and ${agentAnswer.agentName} answered from its own documents. That answer below is authoritative and available to you — your own documents not covering part of the question does NOT make it unavailable, and you must not say you do not have access to it. Write ONE complete final answer to the user's original question, in your own voice, using that answer${agentAnswer.ownDraft ? ' together with your own draft below (keep every fact from both)' : ''}. Do not present the connected agent's answer as a separate quoted block or a fragment — merge it into a single complete answer. Do not invent anything beyond what the connected agent provided${agentAnswer.ownDraft ? ' and your own draft' : ''}.`
  } else if (agentAnswer && agentAnswer.noInformation && agentAnswer.ownDraft) {
    // Always-ask enrichment where the connected agent had nothing: the
    // own draft stands as the complete answer — never claim neither
    // agent has it when this agent's own documents covered it.
    system = `${system}\n\nYou also asked the connected agent ${agentAnswer.agentName}, but it does not have information about this. Write ONE complete final answer from your own draft below, in your own voice. Do not say you do not have this information, and do not invent anything beyond your own draft.`
  } else if (agentAnswer && agentAnswer.noInformation) {
    system = `${system}\n\nYou asked the connected agent ${agentAnswer.agentName} because your own documents did not cover this question, and ${agentAnswer.agentName} does not have this information either. Write ONE complete, honest final answer saying plainly that neither you nor the connected agent has information about this, and invite the user to share more detail or add a document that covers it. Do not invent an answer, and do not add a second refusal after it.`
  } else if (isAnswer && runContext?.retrieval) {
    const instructions = buildAnswerRetrievalInstructions(runContext.retrieval, runContext.sources ?? [])
    if (instructions) system = `${system}\n\n${instructions}`
  }
  // Classifier-shaped input (the clarify branch, or any node reached
  // without a RAG step) is labelled as a classification, not as
  // retrieved context — the three lines are routing data, not evidence.
  let prompt =
    agentAnswer
      ? [
          `Original question: ${originalInput}`,
          ...(agentAnswer.ownDraft ? [`Your own draft answer (authoritative facts from your documents — keep them):\n${agentAnswer.ownDraft}`] : []),
          `Authoritative answer from ${agentAnswer.agentName} (the connected agent you asked: "${agentAnswer.question}") — these facts ARE available to you, use them:\n${agentAnswer.answer}`,
        ].join('\n\n')
      : input && input !== originalInput
        ? /^CATEGORY:/m.test(input)
          ? `Original question: ${originalInput}\n\nClassification:\n${input}`
          : `Original question: ${originalInput}\n\nRetrieved context:\n${input}`
        : originalInput
  // D3: history threads into classifier + answer prompts. The classifier
  // builds its own prompt in runClassifyNode; here the answer node (or a
  // no-role LLM node) gets the block.
  if (isAnswer) {
    const historyBlock = formatHistoryBlock(history)
    if (historyBlock) prompt = `${prompt}\n\n${historyBlock}`
  }
  let result = await invokeLlm({
    node,
    agent,
    system,
    prompt,
    agentKey,
    userId,
    agentKeys,
    deadKeys,
    workflowRunId,
    agentId: agent?._id ? String(agent._id) : null,
  })
  // A failed call keeps the input as the state, exactly as before —
  // invokeLlm's prompt-shaped state never leaks out of this node.
  if (!result.ok) return { ...result, state: input }
  // Combine guard (live connected-agent bugs, rounds 11–12): the consulted
  // agent answered with real facts, but this step still wrote a
  // refusal ("I do not know…", then "I do not have access to that
  // information") from its own documents. Refusal phrasing alone is
  // brittle, so the guard is structural too: a final answer that is
  // refusal-like OR drops the consulted facts is replaced with the
  // complete answer built from the consulted facts plus a genuine
  // own draft. Mirror rule: when the consulted agent had nothing, a
  // final answer that drops the own-documents draft facts (live
  // policy run lost "returns within 15 days") falls back to the draft.
  if (agentAnswer && !agentAnswer.noInformation) {
    const dropsConsult = answerDropsFacts(result.state, agentAnswer.answer)
    const dropsOwn = agentAnswer.ownDraft
      ? answerDropsFacts(result.state, agentAnswer.ownDraft)
      : false
    if (isNoInformationAnswer(result.state) || dropsConsult || dropsOwn) {
      const parts: string[] = []
      if (agentAnswer.ownDraft && !isNoInformationAnswer(agentAnswer.ownDraft)) {
        parts.push(agentAnswer.ownDraft.trim())
      }
      if (!parts.some((part) => !answerDropsFacts(part, agentAnswer.answer))) {
        parts.push(agentAnswer.answer.trim())
      }
      return {
        ...result,
        state: parts.join('\n\n'),
        summary:
          `The final step dropped facts despite ${agentAnswer.agentName} answering, ` +
          `so the complete answer was built from the connected agent's answer` +
          `${agentAnswer.ownDraft ? ' and the own-documents draft' : ''}.`,
      }
    }
  }
  if (
    agentAnswer &&
    agentAnswer.noInformation &&
    agentAnswer.ownDraft &&
    (isNoInformationAnswer(result.state) ||
      answerDropsFacts(result.state, agentAnswer.ownDraft))
  ) {
    return {
      ...result,
      state: agentAnswer.ownDraft.trim(),
      summary:
        `The connected agent had no information and the final step dropped ` +
        `the own-documents facts, so the own-documents answer was used complete.`,
    }
  }
  // Multi-part completeness (round 13, universal): the draft/combine
  // summarised away a whole sub-answer that retrieval DID return
  // (live: returns window dropped, refund kept). Restore missing
  // retrieved fact sentences that answer part of the question.
  const multiPart = /\band\b|,|\?[^?]*\?/i.test(originalInput) || Boolean(agentAnswer)
  if (isAnswer && multiPart && runContext?.retrieval?.status === 'grounded' && (runContext.sources ?? []).length > 0) {
    const missing = missingSourceSentences(
      result.state,
      (runContext.sources ?? []).map((src) => src.text),
      originalInput,
    )
    if (missing.length > 0 && !isNoInformationAnswer(result.state)) {
      result = { ...result, state: `${result.state.trim()}\n\n${missing.join(' ')}` }
    }
  }
  // Post-answer grounding verification (R4): a grounded answer is
  // verified AFTER generation, not assumed from retrieval. When the
  // run retrieved grounded sources, every `Source: <name>` in the
  // answer is cross-checked against the sources actually returned
  // (`verifyAnswerGrounding` wraps the previously dead
  // `citedNamesAreReal`). An invented citation does not fail the step
  // — the answer exists — but the step is recorded plainly (summary
  // names the invented citation) and `grounded` reads false, so the
  // answer is never presented as grounded. An answer with no citations
  // passes, and a non-grounded retrieval (refusal path) is not checked.
  if (isAnswer && runContext?.retrieval?.status === 'grounded' && (runContext.sources ?? []).length > 0) {
    const check: AnswerGroundingCheck = verifyAnswerGrounding(result.state, runContext.sources ?? [])
    if (!check.grounded) {
      return {
        ...result,
        grounded: false,
        citationCheck: { cited: check.cited, invented: check.invented },
        summary: check.message ?? 'The answer cited a document that was not retrieved.',
      }
    }
    return { ...result, grounded: true, citationCheck: { cited: check.cited, invented: [] } }
  }
  return result
}

/**
 * Ask-another-agent step (connected agents, Zohaib spec 2026-12-17).
 * One step type in the builder — "Ask another agent" — stored as
 * `executeWorkflow` with config { workflowId, question?, alwaysAsk? }.
 * The older `ask` spelling (config { to, text }) in saved graphs runs
 * through this same handler: `to` resolves to one of the owner's own
 * agents by id, name, or role, and that agent runs as a whole agent.
 * There is no second team mechanism behind it.
 *
 * Behaviour: this agent tries its own documents first — when its file
 * search already covered the question (grounded retrieval) the step
 * is skipped honestly and its own answer stands, unless the step is
 * set to always ask. Otherwise the connected agent is asked the
 * user's real question (never this agent's refusal, passages, or
 * classifier lines), runs its WHOLE graph on its own key chain and
 * its own selected files only, and its answer becomes the state for
 * the next step to merge into ONE complete final answer. When the
 * connected agent also has no information and this agent's documents
 * did not cover the question, the state is the honest
 * neither-agent-has-it answer — never a refusal with a fragment
 * appended, never fabricated.
 */
async function runAskAnotherAgentNode(
  node: WorkflowNode,
  agent: Agent | null | undefined,
  userId: string,
  state: string,
  input: NodeRunInput,
): Promise<NodeRunResult> {
  const isLegacyAsk = (node.type as string) === 'ask'
  const configuredId = configString(node.config ?? {}, 'workflowId')
  const legacyRef = isLegacyAsk
    ? configString(node.config ?? {}, 'to', 'toAgent', 'teammate')
    : undefined
  if (!configuredId && !legacyRef) {
    const message = isLegacyAsk
      ? 'Ask step needs an agent to ask (config "to": agent id, role, or name).'
      : 'Ask another agent step needs an agent to ask — pick one of your agents in its settings (config "workflowId" is empty).'
    return { state, ok: false, summary: message, error: message }
  }
  const alwaysAsk = node.config?.alwaysAsk === true
  const retrievalStatus = input.runContext?.retrieval?.status
  // Own documents already covered it: answer ourselves, do not call.
  // The state (own passages or own drafted answer) passes through
  // unchanged so the next step completes the answer from it.
  const purePolicy =
    retrievalStatus === 'grounded' &&
    isPurePolicyQuestion(input.originalInput ?? state)
  if (purePolicy || shouldSkipAgentCall({ retrievalStatus, alwaysAsk })) {
    return {
      state,
      ok: true,
      status: 'skipped',
      summary: purePolicy
        ? 'This is a policy question your own documents cover, so the connected agent was not asked.'
        : 'Own documents covered this question, so the connected agent was not asked.',
    }
  }
  let db
  try {
    db = await getDb()
  } catch {
    const message = 'Could not ask the connected agent: the database could not be reached.'
    return { state, ok: false, summary: message, error: message }
  }
  // Resolve the callee among the OWNER'S agents only. The picker
  // already excludes the current agent; a hand-built graph naming
  // another user's agent resolves to nothing and fails honestly.
  let workflowId = configuredId ?? ''
  if (!workflowId && legacyRef) {
    const owned = await db
      .collection('agents')
      .find({ userId })
      .toArray()
      .catch(() => [])
    const ref = legacyRef.trim().toLowerCase()
    const match = (owned as Array<Record<string, unknown>>).find(
      (row) =>
        String(row._id) === legacyRef.trim() ||
        (typeof row.name === 'string' && row.name.trim().toLowerCase() === ref) ||
        (typeof row.role === 'string' && row.role.trim().toLowerCase() === ref),
    )
    if (!match) {
      const message = `Could not ask "${legacyRef}": no agent with that name or role belongs to you.`
      return { state, ok: false, summary: message, error: message }
    }
    workflowId = String(match._id)
  }
  const callerAgentId = agent?._id ? String(agent._id) : (input.fromAgentId ?? '')
  const depth = input.agentCall?.depth ?? 0
  const allowed = checkAgentCallAllowed(callerAgentId, workflowId, depth)
  if (!allowed.ok) {
    return { state, ok: false, summary: allowed.error, error: allowed.error }
  }
  const question = resolveAgentCallQuestion({
    configuredQuestion: configString(node.config ?? {}, 'question', 'text'),
    state,
    originalInput: input.originalInput ?? state,
    retrievalStatus,
  })
  if (!question.trim()) {
    const message = 'Ask another agent step has no question to ask.'
    return { state, ok: false, summary: message, error: message }
  }
  // This agent's own draft worth merging (always-ask enrichment):
  // a real drafted answer, never a refusal, passages, or the question.
  const ownDraft =
    state.trim() &&
    state.trim() !== question.trim() &&
    !isNoInformationAnswer(state) &&
    !/^\s*\[Chunk \d+\]/m.test(state) &&
    !/^CATEGORY:/m.test(state)
      ? state
      : undefined
  let result
  try {
    result = await runWorkflow({
      db,
      userId,
      agentId: workflowId,
      input: question,
      // The child's parentRunId comes from the incoming agentCall —
      // runWorkflow sets it to its own run row id before threading
      // onward. No asker run key is passed: the asked agent resolves
      // its own chain and reads only its own selected files. The one
      // exception is an explicit caller BYOK key for this run
      // (source 'caller'), which the user supplied for the whole run.
      ...(input.agentKey?.source === 'caller' ? { agentKey: input.agentKey } : {}),
      agentCall: { depth: depth + 1, parentRunId: input.agentCall?.parentRunId },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The agent could not be reached.'
    const named = `Could not ask agent ${workflowId}: ${message}`
    return { state, ok: false, summary: named, error: named }
  }
  const runId = result.runId ?? ''
  const askedAgent: AskedAgent | undefined = runId
    ? { agentId: workflowId, agentName: result.agentName, runId, question }
    : undefined
  const callerName = agent?.name?.trim() ? agent.name.trim() : undefined
  const askedLabel = callerName
    ? `${callerName} asked ${result.agentName}`
    : `Asked ${result.agentName}`
  if (!result.ok) {
    const reason = result.error ?? 'The connected agent run failed.'
    const named = `${result.agentName} could not answer: ${reason}`
    // A callee with no provider key returns the honest no-key text as
    // this step's output instead of failing the caller run.
    const fallback = noKeyFallbackForFailedStep({ error: named, askedAgent, calleeId: workflowId })
    if (fallback) {
      return {
        state: fallback,
        ok: true,
        summary: `Warning: ${fallback}`,
        warnings: [fallback],
        provider: result.provider,
        model: result.model,
        ...(askedAgent ? { askedAgent } : {}),
      }
    }
    return {
      state,
      ok: false,
      summary: named,
      error: named,
      provider: result.provider,
      model: result.model,
      ...(askedAgent ? { askedAgent } : {}),
    }
  }
  if (!result.output.trim()) {
    const message = `${result.agentName} returned an empty answer.`
    return {
      state,
      ok: false,
      summary: message,
      error: message,
      provider: result.provider,
      model: result.model,
      ...(askedAgent ? { askedAgent } : {}),
    }
  }
  const noInformation = isNoInformationAnswer(result.output)
  const childSources = (result.sources ?? []) as EnrichedSource[]
  if (input.runContext) {
    input.runContext.agentAnswer = {
      agentId: workflowId,
      agentName: result.agentName,
      question,
      answer: result.output,
      noInformation,
      ...(ownDraft ? { ownDraft } : {}),
      ...(childSources.length ? { sources: childSources } : {}),
    }
    // Consulted agent's retrieved documents ARE legitimate sources
    // for the caller: merge into run sources so citation verification,
    // the critic, and the sandbox Sources line include them.
    if (childSources.length && !noInformation) {
      const existing = input.runContext.sources ?? []
      const seen = new Set(existing.map((src) => `${src.documentId ?? ''}:${src.text}`))
      input.runContext.sources = [
        ...existing,
        ...childSources.filter((src) => !seen.has(`${src.documentId ?? ''}:${src.text}`)),
      ]
      if (input.runContext.retrieval?.status !== 'grounded') {
        input.runContext.retrieval = deriveRetrievalOutcome(input.runContext.sources, true)
      }
    }
  }
  // Neither agent has it: one honest complete answer as the state.
  // A downstream answer step rewrites it in the agent's voice from
  // the merge instructions; with no downstream step this text IS the
  // final answer. Only when this agent actually searched its own
  // documents first — a direct ask with no own search keeps the
  // asked agent's own honest wording.
  const neitherHasIt =
    noInformation && retrievalStatus !== undefined && retrievalStatus !== 'grounded'
  const snippet = result.output.trim().slice(0, 160)
  // Child-internal step failures (e.g. its catalog search returning
  // nothing on a policy question) are the child's trace detail, not
  // caller warnings, when the outcome is handled here — the caller
  // either has its own draft or the honest neither answer. Dead-key
  // warnings still propagate: the owner must see those.
  const childWarnings = (result.warnings ?? []).filter(
    (warning) =>
      !(noInformation && (ownDraft || neitherHasIt)) ||
      /key/i.test(warning),
  )
  return {
    state: neitherHasIt
      ? buildNeitherHasItText()
      : noInformation && ownDraft
        ? ownDraft
        : result.output,
    ok: true,
    summary: `${askedLabel}: "${question.slice(0, 160)}" — ${snippet}`,
    provider: result.provider,
    model: result.model,
    ...(childWarnings.length ? { warnings: childWarnings } : {}),
    ...(askedAgent ? { askedAgent } : {}),
    ...(childSources.length ? { sources: childSources } : {}),
  }
}


/**
 * Run one node. Never throws for a bad node type or a failed provider — it
 * returns ok:false with a plain error so the caller can record the failure.
 */
export async function runWorkflowNode(input: NodeRunInput): Promise<NodeRunResult> {
  const { agent = null, userId } = input
  const state = input.input
  const originalInput = input.originalInput ?? state
  const topK = input.topK ?? 3

  // Resolve `{{ }}` templates in node config string values before the node
  // uses them (Lane F). The scope for the legacy string path
  // carries the running state as $json.input / $input; the item executor
  // (Lane H) builds a fuller scope from real items. A bad template fails
  // the node honestly instead of running with an unresolved value.
  let node = input.node
  if (node.config) {
    try {
      const scope = makeScope({
        json: { input: state },
        input: { all: [state], first: state, last: state },
      })
      node = { ...node, config: resolveConfigTemplates(node.config, scope) }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Node config templates could not be resolved.'
      return { state, ok: false, summary: 'Node config templates could not be resolved.', error: message }
    }
  }

  // 'ask' is dispatched before the switch (it is in the NodeType union —
  // src/lib/mongo/workflow.ts — but this pre-switch dispatch keeps the ask
  // node runnable wherever runWorkflowNode is called with a workflowRunId).
  if ((node.type as string) === 'ask') {
    return runAskAnotherAgentNode(node, agent, userId, state, input)
  }

  // 'executeWorkflow' is dispatched before the switch like 'ask' (Job 3,
  // Phase 1): it is the other agent-calling node, and its handler needs
  // the full run input (agentCall, fromAgentId) plus an async db-backed
  // sub-run — the switch's terse inline style does not fit it. The
  // switch and its default-case "not supported" text are untouched, so
  // no other node type's error changes.
  if ((node.type as string) === 'executeWorkflow') {
    return runAskAnotherAgentNode(node, agent, userId, state, input)
  }

  switch (node.type) {
    case 'trigger':
      return { state, ok: true, summary: `Received input (${state.length} chars).` }
    case 'output':
      return { state, ok: true, summary: `Output ready (${state.length} chars).` }
    case 'llm': {
      // Support workflow (D1/D2, interface 3): LLM nodes carry a
      // config.role marker. Greet/suggest/classify dispatch to their
      // own handlers; 'answer' (or no role) is the plain answer node.
      // Note the resolved `node` is used here: config templates are
      // resolved above, and a role marker is a plain string.
      const role = nodeRole(node)
      if (role === 'greet') {
        return runGreetNode(agent, state, input.opening === true)
      }
      if (role === 'suggest') {
        return runSuggestNode(
          node,
          agent,
          state,
          userId,
          input.opening === true,
          input.runContext,
          input.agentKey,
          input.agentKeys,
          input.deadKeys,
          input.workflowRunId,
        )
      }
      if (role === 'classify') {
        return runClassifyNode(
          node,
          agent,
          originalInput,
          input.history,
          input.runContext,
          input.agentKey,
          userId,
          input.agentKeys,
          input.deadKeys,
          input.workflowRunId,
        )
      }
      return runLlmNode(node, agent, state, originalInput, input.agentKey, userId, input.agentKeys, input.deadKeys, input.greet, input.runContext, input.history, input.workflowRunId)
    }
    case 'rag':
      return runRagNode(node, userId, state, topK, input.runContext)
    case 'api':
      return runApiNode(node, state, userId)
    case 'code':
      // Raw (unresolved) node: the snippet is JavaScript, not a template.
      return runCodeNode(input.node, state, userId)
    case 'set':
      // Raw (unresolved) node: assignment values may be {{ }} templates.
      return runSetNode(input.node, state, userId)
    case 'http':
    case 'httpRequest':
      // Raw (unresolved) node: the URL may be a {{ }} template.
      return runHttpNode(input.node, state, userId)
    case 'condition': {
      // Support workflow (interface 5, S3): a condition node may carry
      // config.route ('A'|'B'|'C'|'D'); the step summary names the route
      // taken, so classification + route are visible in the stored steps.
      const routeRaw = node.config?.route
      const route =
        routeRaw === 'A' || routeRaw === 'B' || routeRaw === 'C' || routeRaw === 'D'
          ? routeRaw
          : undefined
      const routeSummary = (value: boolean): string | undefined => {
        if (!route) return undefined
        const label = SUPPORT_ROUTE_LABELS[route]
        return value
          ? `Route ${route} (${label}): condition true — ${SUPPORT_ROUTE_ACTIONS[route]}.`
          : `Route ${route} (${label}): condition false — trying the next route.`
      }
      const expression = configString(node.config ?? {}, 'expression')
      if (expression !== undefined) {
        const result = evaluateCondition(expression, state)
        if (!result.ok) {
          return { state, ok: false, summary: 'Condition could not be evaluated.', error: result.error }
        }
        return {
          state: result.value ? 'true' : 'false',
          ok: true,
          summary: routeSummary(result.value ?? false) ?? `Condition evaluated to ${result.value}.`,
          ...(route ? { route } : {}),
        }
      }
      // No expression string: the structured config form
      // ({ field, operator, value } or a fixed-grammar condition string)
      // that save-time validation accepts. It throws on anything outside
      // the grammar, so a bad node fails honestly instead of guessing.
      try {
        const value = evaluateCondition(node.config as Record<string, unknown> | undefined, state)
        return {
          state: value ? 'true' : 'false',
          ok: true,
          summary: routeSummary(value) ?? `Condition evaluated to ${value}.`,
          ...(route ? { route } : {}),
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid condition.'
        return { state, ok: false, summary: 'Condition could not be evaluated.', error: message }
      }
    }
    default:
      return {
        state,
        ok: false,
        summary: `Node type "${node.type}" is not supported by the execution engine. Configure the node as trigger, llm, rag, api, code, set, http, httpRequest, condition, or output.`,
        error: `Node type "${node.type}" is not supported by the execution engine. Configure the node as trigger, llm, rag, api, code, set, http, httpRequest, condition, or output.`,
      }
  }
}

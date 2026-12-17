import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '@/lib/mongo/workflow'
import { validateWorkflowGraph } from './condition'
import { isEntryNodeType } from './canonical'
import {
  canonicalizeWorkflow,
  stableWorkflowHash,
  validateWorkflow,
  type WorkflowDefinition,
} from './canonical'
import { AGENT_ROLES } from '../agents/validation'
import { MAKER_SKILL_PROMPT, type MakerDesign } from './makerSkill'
import { repairDesignField, type DesignField } from './designValidation'
import { derivePersona, extractExplicitName, isGenericAgentName, promptWords, stripSecretsFromText, type AgentPersona } from './persona'
import { IRRELEVANT_QUESTION_RULE, PLAIN_WORDS_RULE } from './plainAnswer'
import { isRecord } from '@/lib/guards'

/**
 * AI-generate token budget (H11 / GAP-3, raised by Job 4 / I5).
 *
 * The old generate call asked for `maxTokens: 1200`. On the shared
 * OpenRouter key the affordable budget decayed across the QA sweep
 * (1042 → 375 → 28 tokens); a 1200-token request 402-retries to
 * ~325 tokens and the workflow JSON truncates mid-string, so every
 * generate fell back to the template. The compact schema below
 * (short ids, a 2-4 word step name per node, edges as [source, target]
 * pairs, llm systemPrompt capped at 20 words) puts a 4-node workflow
 * at roughly 90–140 output tokens, so a 256-token budget fits a whole
 * workflow inside the ~300 tokens that were affordable at sweep end.
 *
 * Job 4 (Lane A, U1 — binding I5 decision, single call): the one
 * generate call now returns a FULL agent design (name + role +
 * greeting + tone + systemPrompt + assumptions + workflow), not just a
 * workflow. Measured on Gemini: simple designs 176–224 completion
 * tokens, support designs 429–680; a full 15-node support chain scales
 * to ~880. 1024 covers the observed max with 344 tokens headroom and
 * the scaled support shape with ~140. 256 covered only simple designs
 * and was marginal even there (P1 at 212–224 is 83–88% of budget).
 * 2048 was rejected: no observed design needs it, a larger N raises
 * the 402 affordable-token exposure on near-empty keys, and it invites
 * longer, rambling designs. The 402-retry in llm.ts still applies (one
 * retry at affordable − 50, floored at 64); below ~150 affordable
 * tokens even the compact design cannot fit and the honest template
 * fallback is the correct answer.
 *
 * Job 10 (K4 — measured 2026-11-28, Lane B): 1024 is KEPT. The
 * provider is not the cap — Google documents gemini-3.5-flash-lite
 * (the generate default) at 65,536 max output tokens, so a raise
 * would be honoured — but no observed design needs more than ~880
 * tokens, and a raise buys nothing while raising the 402 exposure
 * above. A design that still overruns 1024 is handled by the compact
 * retry (handler.ts: a truncated reply arms COMPACT_RETRY_SUFFIX on
 * the error retry) instead of a bigger budget. No live-call
 * measurement was possible in this lane (the prior jobs' Gemini-key
 * wrapper script is not present in the workspace); the number rests
 * on the documented provider cap plus the in-repo observed counts.
 */
export const GENERATE_MAX_TOKENS = 1024

/**
 * Compact generate system prompt. Two deliberate shrinkages vs the old
 * prompt: (1) the worked example is one short inline shape instead of a
 * verbose multi-line JSON block, so the request itself costs fewer input
 * tokens; (2) nodes carry only a short step name (no description) and
 * edges are [source, target] pairs.
 *
 * The DOCUMENT RULE is the GAP-3 fix: a document question MUST get a
 * `rag` node. It is enforced twice — here in the prompt, and in
 * `validateGeneratedWorkflow` below, so a workflow without a rag node
 * for a document question never ships as source 'ai'.
 */
export const GENERATE_SYSTEM_PROMPT = `You are an AI workflow generator. Output ONLY raw JSON, no markdown, no explanation.
Shape: {"workflow":{"nodes":[{"id":"t","name":"Receive Question","type":"trigger"},{"id":"r","name":"Search My Files","type":"rag","config":{}},{"id":"l","name":"Answer From Files","type":"llm","config":{"systemPrompt":"Answer only from the retrieved file context, citing sources."}},{"id":"o","name":"Return Answer","type":"output"}],"edges":[["t","r"],["r","l"],["l","o"]]}}
Node types: trigger, llm, rag, api, condition, output, webhook, schedule, manualTrigger, errorTrigger, formTrigger, executeWorkflowTrigger, code, set, httpRequest, if, switch, merge, splitInBatches, wait, respondToWebhook, executeWorkflow. Node ids are short (t, l, r, o, c1). Give every node a short "name" (2-4 words) naming THIS step's job in THIS agent (for example "Summarise Email", "Check Refund Policy", "Draft Report") — never the bare node type, never the same name twice. Omit description. Each llm systemPrompt is that step's own instruction, specific to this request, at most 20 words — never generic filler like "Answer the user." A condition node MUST have config.condition {"field":"state","operator":"contains","value":"..."} or config.expression 'state == "yes"'; compare only the state text or its length, no parentheses, no function calls. An api node MUST have a real config.url that the user gave in their instructions — never invent a URL; if the user gave no URL, leave the api node out. An httpRequest node MUST have a real config.url (one the user gave in their instructions — never invent one) and config.method ("GET" or "POST"); use it — not api — when the call needs a method, headers, or a body (config.headers {"Name":"value"}, config.body as a JSON string for POST). If the user gave no URL, leave the httpRequest node out too. An if node MUST have config.expression '$json.input == "yes"' or config.condition {"field":"input","operator":"==","value":"yes"}; the input text lives at $json.input — a bare 'state' is NOT allowed in if expressions (the if expression language only allows $json, $node, $input, $binary, $workflow, $now, $today, $vars, $jmespath, Math and the String/Number/Boolean/parseInt/parseFloat helpers). Its branches are the outgoing edges, first for true, last for false. A code node MUST have config.code with JavaScript that returns a new items array or mutates 'items' in place; each item is {json:{...}} and the input text is items[0].json.input — never items[0].text; no fetch, no process, no require. An executeWorkflow node asks another agent a question and uses that agent's answer as this step's result: it MUST have config.workflowName set to that agent's name exactly as the user wrote it (for example "billing agent") — never invent an id, never put an id in config.workflowId; the id is filled in from the user's own agents after generation, and the step is dropped if no such agent exists. Only emit an executeWorkflow node when the user asks to consult another agent (ASK-AGENT RULE below) — never add one unasked. REGISTRY STEPS (use only when the user asks for that behaviour): a switch node MUST have config.rules as a list of {"field","operator","value","output":"output0"|"output1"|"default"} (first match wins, no match goes to default); a merge node MUST have config.mode "append" or "combine"; a splitInBatches node MUST have config.batchSize (a number, e.g. 10); a wait node MUST have config.resumeKind "time" (with config.amount + config.unit "seconds"|"minutes"|"hours"|"days", or config.resumeAt as a date-time) or "webhook" or "form"; a set node MUST have config.values as a JSON object of fields to set (values may use {{ $json.field }}); a respondToWebhook node MUST have config.statusCode (e.g. 200) and config.body; a schedule node starts the flow on a repeating schedule and needs no config; webhook, manualTrigger, errorTrigger, formTrigger and executeWorkflowTrigger start the flow and need no config (a webhook/form start is only the entry — the flow still needs its working steps after it). Size the workflow by the DESIGN LOGIC rule below.
NO-APPROVAL RULE: human approvals no longer exist — the agent does the work himself and completes the run on its own. When the user asks for approval, or to be asked before sending ("ask me before sending", "approve before sending"), do NOT insert a wait node, do NOT pause the run, and do NOT add any approval step: build the send step as asked and let the run complete on its own.
ASK-AGENT RULE: when the user asks to consult another agent ("ask the billing agent about refunds", "ask the support agent whether…", "check with the refunds agent"), emit exactly one executeWorkflow node for each agent named, with config.workflowName set to that agent's name exactly as the user wrote it. Placement: this agent tries its own documents first, so when the agent has a rag step, order the steps trigger → rag → answer llm → executeWorkflow → final llm → output — the ask step only calls the other agent when this agent's own documents do not cover the question, and the final llm merges the other agent's answer into ONE complete final answer. When the agent has no documents of its own, order trigger → executeWorkflow → llm → output. The ask step forwards the user's real question itself; never add an llm node to re-ask it and never an api node to "call" the other agent.
DESIGN LOGIC — you are the designer, not a template filler. First work out from the request: the goal, what comes in, what must go out, which distinct jobs happen in between, where a real decision changes the path, and whether files/knowledge or a named outside service are truly involved. Then select nodes for THAT logic: one llm step per distinct job (understand/classify, retrieve, draft, check, format are different jobs — never crush a multi-job request into one generic llm step); a condition/if/switch only where the request has a real decision with different paths; a rag node only when the agent must answer from the user's files or knowledge; api/httpRequest steps only for a service or URL the user actually named; code/set/merge/splitInBatches steps only when data must be transformed, combined, or processed in batches. Size follows complexity: a simple one-job request is trigger → llm → output (3-4 nodes); a multi-job request gets one step per job (typically 5-9 nodes); never pad with steps that do no real work, and never reuse a fixed shape for different requests — different requests must produce visibly different agents. Order steps so each step's output feeds the next. If the user named specific steps, include every one of them in their order; steps they did not name are added only when this logic needs them, and a step the logic does not need is left out even if a similar agent would have it.
DOCUMENT RULE: if the user asks about documents, files, uploads, knowledge, FAQs, manuals or policies — answering from their own documents — you MUST include exactly one rag node between trigger and llm. A workflow without it is rejected.
SUPPORT RULE: when the user asks for a customer-support agent that answers questions from a knowledge base (greeting, suggested questions, intent classification, routing, RAG answers with citations), emit the support shape: trigger → greet llm (config.role "greet") → suggest llm (config.role "suggest") → classify llm (config.role "classify", systemPrompt "Classify the support request. Reply with exactly these three lines and nothing else: CATEGORY: <one of: billing, refunds, free trials, pricing/subscription plans, company policies, account/subscription issues, general product questions, technical support, other/unknown> KB_NEEDED: yes|no QUERY: <search query>") → a chain of condition nodes, one per label, each config.condition {"field":"state","operator":"contains","value":"CATEGORY: <label>"} with config.route "A" for the six policy labels, "B" for general product questions, "C" for technical support, each true edge to the rag node and each false edge to the next condition, the last false edge to a clarify llm node → rag → answer llm (config.role "answer", cite "Source: <document name>", refuse honestly when nothing was retrieved) → output; the clarify llm node also connects to output. Legacy node types only, unless the user also asks to consult another agent (ASK-AGENT RULE above) — then add exactly one executeWorkflow node to the shape, with config.workflowName set to that agent's name as written. Include all four role markers for a support agent. For any other request, do NOT use the support shape: choose only the steps that request needs, so different requests produce different agents.`

/**
 * The system text the generate call actually sends (Job 4, M2 — Lane B
 * decision, measured 2026-11-27 on Gemini via the real `chatCompletion`
 * path, 4 calls, temperature 0.7, maxTokens 1024; full numbers in
 * `lane-b-notes.md`): the maker skill PLUS the full
 * `GENERATE_SYSTEM_PROMPT` appended.
 *
 * Why appended, not skill-alone: on the P1 one-liner both shapes are
 * equal (valid design, all fields present, sensible assumptions, same
 * 4-node workflow, 202 vs 208 output tokens). On the P3 support prompt
 * they differ: skill-alone condenses to 8 nodes with no clarify step
 * and fails `validateSupportShape` (the third consecutive skill-alone
 * sample to do so, after Lane A's 2/2), so the support agent falls
 * back to the template; skill+full emits 10 nodes including the
 * clarify step and passes validation, so the support agent ships as
 * source 'ai'. The feared conflict — two output-shape instructions —
 * did not materialise in any sample: both shapes returned the strict
 * I1 design object, never a bare workflow JSON. Cost: the system text
 * grows from 5,818 to 10,940 chars (~+88% input tokens); output
 * tokens are within noise (P3 621 vs 730 cl100k) and under the 1024
 * budget either way. Neither text names a provider or a model (M2).
 *
 * Caveat: one sample per cell at temperature 0.7 — the skill+full P3
 * pass is 1/1. The downside is bounded: when the LLM design fails
 * validation the template fallback still yields the full support shape
 * (P8's outcome), so a weaker-than-measured skill+full degrades to
 * the skill-alone outcome, never below it.
 */
export const GENERATE_MAKER_SYSTEM_PROMPT = `${MAKER_SKILL_PROMPT}\n\n${GENERATE_SYSTEM_PROMPT}`

/** Keywords that mark a prompt as a document question (same vocabulary the
 *  template fallback scores on, in src/lib/workflow/templates.ts). */
const DOCUMENT_QUESTION_KEYWORDS = [
  'document',
  'documents',
  'uploaded',
  'upload',
  'pdf',
  'file',
  'files',
  'knowledge',
  'faq',
  'manual',
  'policy',
  'policies',
]

export function isDocumentQuestion(prompt: string): boolean {
  const lower = prompt.toLowerCase()
  return DOCUMENT_QUESTION_KEYWORDS.some((keyword) => lower.includes(keyword))
}

// ─── Support shape (Job 2 / D6) ───────────────────────────────────────────
// `isSupportPrompt` marks a prompt as asking for the full customer-support
// Q&A workflow (Zohaib's p1 prompt, or a short support prompt like
// "Create a customer support agent that reads uploaded documents").
// It is deliberately TWO-legged — a support word AND a Q&A/knowledge
// signal — so the "send it to support" prompts stay out: "Build an AI
// Customer Support Agent that classifies support requests and sends
// them to the support API", "Classify support requests and notify the
// team", "When a support ticket arrives, send a notification …" and
// the R0A inbox-watcher prompt ("watches our support inbox, reads the
// attached help files … then sends it") all name support but ask for a
// notification/send flow, not a knowledge-base Q&A workflow — and the
// agent-naming N4 tests pin those prompts to the trigger → llm → api
// shape. A bare 'support' word (or 'document' alone) is therefore NOT
// enough; the second leg must name the Q&A side (knowledge base, RAG,
// suggested questions, greeting, refund/billing/pricing, citations,
// documents). A prompt with no support word (e.g. "Answer questions
// from my uploaded documents about our refund policy") is not a
// support prompt either — it keeps the plain document shape.

/** Q&A/knowledge signals: the second leg of the support test. */
const SUPPORT_QA_KEYWORDS = [
  'knowledge base',
  'suggested question',
  'greet',
  'refund',
  'billing',
  'pricing',
  'free trial',
  'citation',
  'company polic',
  'subscription',
  'document',
  'faq',
  'manual',
  'knowledge',
  'uploaded',
  'welcome',
]

export function isSupportPrompt(prompt: string): boolean {
  // A2: "ask the support agent whether…" names support, but it asks to
  // CONSULT the support agent — it does not ask to BUILD a support
  // agent. The ask-agent phrases are stripped before testing for the
  // support word, so a consultation is never mistaken for a
  // support-build prompt (which would demand the four role markers and
  // the support shape, and reject the ask workflow). "Build a customer
  // support agent … and asks the billing agent …" keeps its support
  // word outside the stripped phrase, so it still counts.
  const withoutAsk = (prompt ?? '')
    .replace(new RegExp(ASK_AGENT_PATTERN.source, 'gi'), ' ')
    .replace(new RegExp(ASK_AGENT_CONTINUATION_PATTERN.source, 'gi'), ' ')
  const stripped = withoutAsk.toLowerCase()
  const hasSupportWord =
    /\bsupport\b/.test(stripped) ||
    stripped.includes('help desk') ||
    stripped.includes('helpdesk') ||
    stripped.includes('customer service')
  if (!hasSupportWord) return false
  if (/\brag\b/.test(stripped)) return true
  return SUPPORT_QA_KEYWORDS.some((keyword) => stripped.includes(keyword))
}

/** The nine classifier labels (interface 4), in the prompt's §1 order. */
export const SUPPORT_CLASSIFIER_LABELS: readonly string[] = [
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

/** The classifier's task phrase — it carries the EXACT 3-line output
 * format from interface 4, with the nine labels verbatim. */
export const SUPPORT_CLASSIFIER_TASK =
  'Classify the support request. Reply with exactly these three lines and nothing else:\n' +
  'CATEGORY: <one of: billing, refunds, free trials, pricing/subscription plans, company policies, account/subscription issues, general product questions, technical support, other/unknown>\n' +
  'KB_NEEDED: yes|no\n' +
  'QUERY: <search query>'

/** Answer task phrase — citations (§1 Node 8) + the §2 refusal + the
 * plain-words rule (Job 5, W1) + the irrelevant-question rule (Job 9,
 * I4): the answering LLM is told to answer in plain words, and the
 * deterministic scrub (plainAnswer.ts) is the safety net when it does
 * not. The irrelevant rule sits alongside the §2 refusal, not instead
 * of it: a mis-classified irrelevant question reaching this node still
 * gets the direct irrelevant answer, while an on-topic question with
 * nothing retrieved still gets the honest §2 refusal (I7). */
export const SUPPORT_ANSWER_TASK =
  'Answer from retrieved context only. Cite each policy statement as "Source: <document name>". ' +
  'If the retrieved documents do not contain enough information, say: "I\'m sorry, but I couldn\'t find sufficient information about this in the available AgentFlow documentation. I don\'t want to provide you with incorrect information." ' +
  PLAIN_WORDS_RULE +
  ' ' +
  IRRELEVANT_QUESTION_RULE

export const SUPPORT_GREET_TASK =
  'Greet the user warmly with the agent greeting, once at the start of the conversation.'

export const SUPPORT_SUGGEST_TASK =
  'Generate 4 to 6 short suggested questions from the knowledge base documents. Do not invent questions.'

/** Clarify task phrase (Job 9, I3, D2 approved): REPLACED — Route D
 * no longer asks the user to clarify. The classifier has already
 * routed the question here as "other/unknown", so this node gives the
 * direct irrelevant answer: the one canonical rule, verbatim, so the
 * clarify node and every other answering prompt cannot drift apart. */
export const SUPPORT_CLARIFY_TASK = IRRELEVANT_QUESTION_RULE

/** LLM role markers (interface 3). The clarify node carries no role —
 * the frozen role set has no 'clarify' — it is the role-less llm node
 * downstream of the last condition's false edge. */
export const SUPPORT_ROLES: ReadonlySet<string> = new Set(['greet', 'suggest', 'classify', 'answer'])

/**
 * The condition chain (interface 5): one binary legacy condition per
 * label — the grammar tests a single `contains` per node, so the six
 * policy labels cannot share one node. Order is the frozen route order:
 * policy (route A) → product (route B) → technical (route C) → else
 * clarify (route D). Each node's true edge goes to rag (routes A–C)
 * and its false edge to the next condition; the last false edge goes
 * to the clarify node.
 */
export const SUPPORT_CONDITIONS: ReadonlyArray<{ value: string; route: 'A' | 'B' | 'C' }> = [
  { value: 'CATEGORY: billing', route: 'A' },
  { value: 'CATEGORY: refunds', route: 'A' },
  { value: 'CATEGORY: free trials', route: 'A' },
  { value: 'CATEGORY: pricing/subscription plans', route: 'A' },
  { value: 'CATEGORY: company policies', route: 'A' },
  { value: 'CATEGORY: account/subscription issues', route: 'A' },
  { value: 'CATEGORY: general product questions', route: 'B' },
  { value: 'CATEGORY: technical support', route: 'C' },
]

/**
 * The 10-node support shape (D6) — 15 nodes in fact: the prompt's
 * "10 nodes" is the shape family (trigger, greet, suggest, classify,
 * conditions, rag, answer, clarify, output), and the condition chain
 * needs eight binary nodes because each condition tests one label.
 * Legacy node types ONLY (trigger/llm/rag/condition/output) — any
 * registry node type would route the run through the item executor.
 * Every node is in at least one edge; trigger reaches output on every
 * branch (rag → answer → output, clarify → output).
 */
export function buildSupportWorkflow(): WorkflowGraph {
  const nodes: WorkflowNode[] = [
    { id: 't', name: 'Start', type: 'trigger', description: 'Receives the support request.', config: {} },
    { id: 'greet', name: 'Greet', type: 'llm', description: 'Greets the user once at the start of the conversation.', config: { role: 'greet', systemPrompt: SUPPORT_GREET_TASK } },
    { id: 'suggest', name: 'Suggest Questions', type: 'llm', description: 'Generates suggested questions from the knowledge base.', config: { role: 'suggest', systemPrompt: SUPPORT_SUGGEST_TASK } },
    { id: 'classify', name: 'Classify Intent', type: 'llm', description: 'Classifies the support request.', config: { role: 'classify', systemPrompt: SUPPORT_CLASSIFIER_TASK } },
  ]
  SUPPORT_CONDITIONS.forEach((condition, i) => {
    nodes.push({
      id: `c${i + 1}`,
      name: `Route: ${condition.value.replace('CATEGORY: ', '')}`,
      type: 'condition',
      description: `Routes route ${condition.route} questions to retrieval.`,
      config: {
        condition: { field: 'state', operator: 'contains', value: condition.value },
        route: condition.route,
      },
    })
  })
  nodes.push(
    { id: 'rag', name: 'Retrieve Context', type: 'rag', description: 'Finds relevant document chunks.', config: {} },
    { id: 'answer', name: 'Answer', type: 'llm', description: 'Writes a grounded answer with citations.', config: { role: 'answer', systemPrompt: SUPPORT_ANSWER_TASK } },
    { id: 'clarify', name: 'Clarify Request', type: 'llm', description: 'Gives the direct irrelevant answer (route D).', config: { route: 'D', systemPrompt: SUPPORT_CLARIFY_TASK } },
    { id: 'out', name: 'Return Answer', type: 'output', description: 'Returns the final answer.', config: {} },
  )
  const edges: WorkflowEdge[] = [
    { id: 'e1', source: 't', target: 'greet' },
    { id: 'e2', source: 'greet', target: 'suggest' },
    { id: 'e3', source: 'suggest', target: 'classify' },
    { id: 'e4', source: 'classify', target: 'c1' },
  ]
  let edgeCount = 4
  SUPPORT_CONDITIONS.forEach((_, i) => {
    const id = `c${i + 1}`
    const next = i + 1 < SUPPORT_CONDITIONS.length ? `c${i + 2}` : 'clarify'
    edgeCount += 1
    edges.push({ id: `e${edgeCount}`, source: id, target: 'rag', label: 'true' })
    edgeCount += 1
    edges.push({ id: `e${edgeCount}`, source: id, target: next, label: 'false' })
  })
  edgeCount += 1
  edges.push({ id: `e${edgeCount}`, source: 'rag', target: 'answer' })
  edgeCount += 1
  edges.push({ id: `e${edgeCount}`, source: 'answer', target: 'out' })
  edgeCount += 1
  edges.push({ id: `e${edgeCount}`, source: 'clarify', target: 'out' })
  return { name: 'Support Agent', description: '', nodes, edges } as WorkflowGraph
}

/**
 * Support-shape floor for AI output (D6 / interface 4): a support
 * prompt must never ship a marker-less graph as source 'ai'. The
 * four role markers, a rag node, at least one `CATEGORY:` condition,
 * the classifier's exact 3-line format in its task phrase, and a
 * role-less llm node (the clarify branch) are all required; anything
 * less falls back to the template shape, which carries them all.
 */
export function validateSupportShape(workflow: WorkflowGraph): string | null {
  const llms = workflow.nodes.filter((node) => node.type === 'llm')
  for (const role of ['greet', 'suggest', 'classify', 'answer']) {
    if (!llms.some((node) => (node.config as Record<string, unknown> | undefined)?.role === role)) {
      return `AI workflow has no "${role}" step for a support question`
    }
  }
  if (!workflow.nodes.some((node) => node.type === 'rag')) {
    return 'AI workflow has no rag node for a support question'
  }
  const conditions = workflow.nodes.filter((node) => node.type === 'condition')
  const categoryCondition = conditions.some((node) => {
    const value = (node.config as Record<string, unknown> | undefined)?.condition
    const inner = typeof value === 'object' && value !== null ? (value as Record<string, unknown>).value : undefined
    return typeof inner === 'string' && inner.startsWith('CATEGORY: ')
  })
  if (!categoryCondition) {
    return 'AI workflow has no CATEGORY condition for a support question'
  }
  const classifier = llms.find((node) => (node.config as Record<string, unknown> | undefined)?.role === 'classify')
  const task = (classifier?.config as Record<string, unknown> | undefined)?.systemPrompt
  if (
    typeof task !== 'string' ||
    !task.includes('CATEGORY:') ||
    !task.includes('KB_NEEDED:') ||
    !task.includes('QUERY:')
  ) {
    return 'AI workflow classifier step is missing the CATEGORY / KB_NEEDED / QUERY format'
  }
  if (!llms.some((node) => (node.config as Record<string, unknown> | undefined)?.role === undefined)) {
    return 'AI workflow has no clarify step for a support question'
  }
  return null
}

/**
 * Repair-first for AI workflows (2026-12-16, Zohaib live bug): a model
 * workflow that is a working graph but misses a support-shape step
 * (greet/suggest/classify/answer/clarify/rag/CATEGORY condition) or
 * carries a hallucinated document id must be REPAIRED deterministically,
 * never discarded for the practice/template version. The gate exists to
 * catch broken graphs (cycles, dangling edges, unknown types — still
 * enforced by validateWorkflowGraph), not to enforce template shape.
 * Missing steps are inserted in series at their shape position with the
 * same task phrases the support template uses; a missing answer role is
 * tagged onto the llm step that already feeds the output; unknown
 * document ids are stripped (the handler then scopes rag nodes to the
 * files the user actually selected). Returns the repaired workflow
 * (a copy — the input is not mutated) plus plain-words repair notes for
 * the response warning. Anything still imperfect after repair ships as
 * the AI agent with the note named, not as a practice version.
 */
export function repairGeneratedWorkflow(
  workflow: WorkflowGraph,
  prompt: string,
  knownDocumentIds?: Iterable<string>,
): { workflow: WorkflowGraph; repairs: string[] } {
  const graph: WorkflowGraph = JSON.parse(JSON.stringify(workflow)) as WorkflowGraph
  const repairs: string[] = []
  const usedIds = new Set(graph.nodes.map((node) => node.id))
  const freshId = (base: string): string => {
    let id = base
    let n = 2
    while (usedIds.has(id)) id = `${base}-${n++}`
    usedIds.add(id)
    return id
  }
  let edgeSeq = graph.edges.length
  const freshEdgeId = (): string => `repair-e${++edgeSeq}`
  const nodeById = (id: string) => graph.nodes.find((node) => node.id === id)
  const roleOf = (node: WorkflowNode): string | undefined => {
    const role = (node.config as Record<string, unknown> | undefined)?.role
    return typeof role === 'string' && role.trim() ? role.trim() : undefined
  }
  const llmWithRole = (role: string) =>
    graph.nodes.find((node) => node.type === 'llm' && roleOf(node) === role)
  const entryNode = () => graph.nodes.find((node) => isEntryNodeType(node.type))
  const outputNode = () =>
    graph.nodes.find((node) => node.type === 'output' || node.type === 'respondToWebhook')

  /** Insert `node` in series right after `afterId`: afterId → node → (old targets). */
  const insertAfter = (afterId: string, node: WorkflowNode): void => {
    const outgoing = graph.edges.filter((edge) => edge.source === afterId)
    graph.nodes.push(node)
    if (outgoing.length === 0) {
      graph.edges.push({ id: freshEdgeId(), source: afterId, target: node.id })
      return
    }
    for (const edge of outgoing) edge.source = node.id
    graph.edges.push({ id: freshEdgeId(), source: afterId, target: node.id })
  }
  /** Insert `node` in series right before `beforeId`: (old sources) → node → beforeId. */
  const insertBefore = (beforeId: string, node: WorkflowNode): void => {
    const incoming = graph.edges.filter((edge) => edge.target === beforeId)
    graph.nodes.push(node)
    if (incoming.length === 0) {
      graph.edges.push({ id: freshEdgeId(), source: node.id, target: beforeId })
      return
    }
    for (const edge of incoming) edge.target = node.id
    graph.edges.push({ id: freshEdgeId(), source: node.id, target: beforeId })
  }

  // Hallucinated document references: strip, never discard the agent.
  if (knownDocumentIds !== undefined) {
    const known = new Set(knownDocumentIds)
    for (const node of graph.nodes) {
      if (node.type !== 'rag') continue
      const config = { ...(node.config ?? {}) }
      if (typeof config.documentId === 'string' && config.documentId && !known.has(config.documentId)) {
        delete config.documentId
        repairs.push('removed a document reference that is not one of your files')
      }
      if (Array.isArray(config.documentIds)) {
        const kept = config.documentIds.filter((id) => typeof id === 'string' && known.has(id))
        if (kept.length !== config.documentIds.length) {
          config.documentIds = kept
          repairs.push('removed a document reference that is not one of your files')
        }
      }
      node.config = config
    }
  }

  const support = isSupportPrompt(prompt)
  const needsRag = support || isDocumentQuestion(prompt)

  if (support) {
    // greet, then suggest, in series after the entry step.
    let anchor = entryNode()
    if (anchor && !llmWithRole('greet')) {
      const greet: WorkflowNode = {
        id: freshId('greet'),
        name: 'Greet',
        type: 'llm',
        description: 'Greets the user once at the start of the conversation.',
        config: { role: 'greet', systemPrompt: SUPPORT_GREET_TASK },
      }
      insertAfter(anchor.id, greet)
      repairs.push('added the missing greet step')
      anchor = greet
    } else if (llmWithRole('greet')) {
      anchor = llmWithRole('greet')
    }
    if (anchor && !llmWithRole('suggest')) {
      const suggest: WorkflowNode = {
        id: freshId('suggest'),
        name: 'Suggest Questions',
        type: 'llm',
        description: 'Generates suggested questions from the knowledge base.',
        config: { role: 'suggest', systemPrompt: SUPPORT_SUGGEST_TASK },
      }
      insertAfter(anchor.id, suggest)
      repairs.push('added the missing suggested-questions step')
      anchor = suggest
    } else if (llmWithRole('suggest')) {
      anchor = llmWithRole('suggest')
    }
    // classify: insert after suggest/greet/entry when absent; when
    // present but its task lacks the 3-line format, append the format.
    let classify = llmWithRole('classify')
    if (!classify && anchor) {
      classify = {
        id: freshId('classify'),
        name: 'Classify Intent',
        type: 'llm',
        description: 'Classifies the support request.',
        config: { role: 'classify', systemPrompt: SUPPORT_CLASSIFIER_TASK },
      }
      insertAfter(anchor.id, classify)
      repairs.push('added the missing classify step')
    } else if (classify) {
      const task = (classify.config as Record<string, unknown> | undefined)?.systemPrompt
      if (
        typeof task !== 'string' ||
        !task.includes('CATEGORY:') ||
        !task.includes('KB_NEEDED:') ||
        !task.includes('QUERY:')
      ) {
        classify.config = {
          ...(classify.config ?? {}),
          role: 'classify',
          systemPrompt: SUPPORT_CLASSIFIER_TASK,
        }
        repairs.push('fixed the classify step format')
      }
    }
    // CATEGORY routing: one condition in series after classify, true →
    // the step classify already fed, false → clarify → output.
    const hasCategoryCondition = graph.nodes.some((node) => {
      if (node.type !== 'condition') return false
      const value = (node.config as Record<string, unknown> | undefined)?.condition
      const inner =
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>).value
          : undefined
      return typeof inner === 'string' && inner.startsWith('CATEGORY: ')
    })
    if (classify && !hasCategoryCondition) {
      const out = outputNode()
      let clarify = graph.nodes.find((node) => node.type === 'llm' && roleOf(node) === undefined)
      if (!clarify) {
        clarify = {
          id: freshId('clarify'),
          name: 'Clarify Request',
          type: 'llm',
          description: 'Gives the direct irrelevant answer (route D).',
          config: { route: 'D', systemPrompt: SUPPORT_CLARIFY_TASK },
        }
        graph.nodes.push(clarify)
        if (out) graph.edges.push({ id: freshEdgeId(), source: clarify.id, target: out.id })
        repairs.push('added the missing clarify step')
      }
      const condition: WorkflowNode = {
        id: freshId('route'),
        name: 'Route: known category',
        type: 'condition',
        description: 'Routes known-category questions to retrieval.',
        config: {
          condition: { field: 'state', operator: 'contains', value: 'CATEGORY: ' },
          route: 'A',
        },
      }
      const outgoing = graph.edges.filter((edge) => edge.source === classify!.id)
      graph.nodes.push(condition)
      for (const edge of outgoing) {
        edge.source = condition.id
        edge.label = 'true'
      }
      graph.edges.push({ id: freshEdgeId(), source: classify.id, target: condition.id })
      graph.edges.push({ id: freshEdgeId(), source: condition.id, target: clarify.id, label: 'false' })
      repairs.push('added the missing category routing step')
    }
  }

  // rag: insert before the answer step (or the output) when the prompt
  // asks document/support questions and the model left it out.
  if (needsRag && !graph.nodes.some((node) => node.type === 'rag')) {
    const answer = llmWithRole('answer')
    const target = answer ?? outputNode()
    if (target) {
      insertBefore(target.id, {
        id: freshId('rag'),
        name: 'Retrieve Context',
        type: 'rag',
        description: 'Finds relevant document chunks.',
        config: { documentIds: [] },
      })
      repairs.push('added the missing your-files step')
    }
  }

  if (support && !llmWithRole('answer')) {
    // Tag the llm step that already feeds the output (else the last
    // role-less llm) as the answer step; only insert when there is no
    // candidate at all.
    const out = outputNode()
    const feedingIds = out
      ? graph.edges.filter((edge) => edge.target === out.id).map((edge) => edge.source)
      : []
    const candidate =
      feedingIds
        .map((id) => nodeById(id))
        .find((node) => node?.type === 'llm' && roleOf(node) === undefined) ??
      [...graph.nodes].reverse().find((node) => node.type === 'llm' && roleOf(node) === undefined)
    if (candidate) {
      candidate.config = { ...(candidate.config ?? {}), role: 'answer' }
      repairs.push('marked the reply step as the answer step')
    } else if (out) {
      insertBefore(out.id, {
        id: freshId('answer'),
        name: 'Answer',
        type: 'llm',
        description: 'Writes a grounded answer with citations.',
        config: { role: 'answer', systemPrompt: SUPPORT_ANSWER_TASK },
      })
      repairs.push('added the missing answer step')
    }
  }

  // Ask-another-agent wiring: the consulted agent's answer must feed
  // a downstream answer step that merges it into ONE complete final
  // answer — never straight to output, never a dead end. Insert a
  // combine step in series after any ask step that lacks one.
  for (const ask of graph.nodes.filter(
    (node) => node.type === 'executeWorkflow' || (node.type as string) === 'ask',
  )) {
    const downstream = graph.edges
      .filter((edge) => edge.source === ask.id)
      .map((edge) => nodeById(edge.target))
      .filter(Boolean) as WorkflowNode[]
    const hasAnswerDownstream = downstream.some(
      (node) => node.type === 'llm' && (roleOf(node) === undefined || roleOf(node) === 'answer'),
    )
    if (hasAnswerDownstream) continue
    const combine: WorkflowNode = {
      id: freshId('combine'),
      name: 'Combine Answers',
      type: 'llm',
      description: 'Merges the connected agent answer into one complete final answer.',
      config: {
        role: 'answer',
        systemPrompt:
          'Write one complete final answer using the connected agent answer and your own documents.',
      },
    }
    if (downstream.length > 0) {
      insertAfter(ask.id, combine)
    } else {
      graph.nodes.push(combine)
      graph.edges.push({ id: freshEdgeId(), source: ask.id, target: combine.id })
      const out = outputNode()
      if (out) graph.edges.push({ id: freshEdgeId(), source: combine.id, target: out.id })
    }
    repairs.push('wired the connected agent answer into a combine step')
  }

  // No orphan steps: a generated step nothing leads into can never
  // run (and a join waiting on it would stick). Prune unreachable
  // steps so every generated agent satisfies the graph invariants.
  const entry = entryNode()
  if (entry) {
    const reachable = new Set<string>()
    const queue = [entry.id]
    while (queue.length) {
      const id = queue.shift()!
      if (reachable.has(id)) continue
      reachable.add(id)
      for (const edge of graph.edges) if (edge.source === id) queue.push(edge.target)
    }
    // Dead ends too: a step whose result can never reach the output
    // does no work the user can see.
    const out = outputNode()
    const canReachOutput = new Set<string>()
    if (out) {
      const reverse = [out.id]
      while (reverse.length) {
        const id = reverse.shift()!
        if (canReachOutput.has(id)) continue
        canReachOutput.add(id)
        for (const edge of graph.edges) if (edge.target === id) reverse.push(edge.source)
      }
    }
    const keep = (node: WorkflowNode): boolean =>
      reachable.has(node.id) && (!out || canReachOutput.has(node.id))
    const orphans = graph.nodes.filter((node) => !keep(node))
    if (orphans.length > 0 && orphans.length < graph.nodes.length) {
      graph.nodes = graph.nodes.filter(keep)
      graph.edges = graph.edges.filter(
        (edge) => graph.nodes.some((n) => n.id === edge.source) && graph.nodes.some((n) => n.id === edge.target),
      )
      repairs.push(
        `removed ${orphans.length} step${orphans.length === 1 ? '' : 's'} that could never run or never reached the answer`,
      )
    }
  }

  return { workflow: graph, repairs: [...new Set(repairs)] }
}

// ─── Ask another agent (Job 3 / A2, A7, I6) ───────────────────────────────
// A plain-words prompt asking to consult another agent ("ask the billing
// agent about refunds") generates an executeWorkflow step. The model
// only sees prompt text, so it can never know an agent id: it emits
// the agent's NAME in `config.workflowName`, and the name is resolved
// to an id at GENERATE/SAVE time (`resolveAskAgentSteps` below — pure,
// the generate handler loads the caller's own agents and calls it),
// never at run time. A name that matches no agent the caller owns
// leaves `config.workflowId` empty, and `pruneWorkflow` drops the step
// with a plain-words warning — never an invented or guessed id
// (invented-URL guard analogy). At RUN time `config.workflowId` must
// be a valid agent id owned by the caller (Lanes A/B enforce it); the
// generator never produces a step pointing at an agent the user does
// not own, and never silently substitutes another agent.
//
// Deliberately NOT a validation failure: an unresolvable name drops
// the STEP (via prune), not the whole workflow (via the template
// fallback) — `validateGeneratedWorkflow` accepts executeWorkflow
// nodes in any pre-resolution state.

/** An agent reference as the generate handler loads it: id + name. */
export interface AgentReference {
  id: string
  name: string
}

/** Words that are articles, not agent names ("ask the agent …" names nobody). */
const ASK_AGENT_ARTICLES: ReadonlySet<string> = new Set(['a', 'an', 'the', 'my', 'our', 'that', 'this'])

/**
 * The ask-agent phrase: ask / consult / check-with, an optional "the",
 * a name, then the word "agent". The name is captured lazily so
 * "ask the customer billing agent" captures "customer billing".
 * "Ask the user to clarify" does not match — there is no "agent" word
 * after the name — and neither does "ask an agent" (no name at all).
 */
const ASK_AGENT_PATTERN = /\b(?:asks?|consults?|checks? with)\s+(?:the\s+)?([A-Za-z][A-Za-z0-9 _-]*?)\s+agent\b/gi

/**
 * A second agent named after the first ("ask the billing agent and
 * the refunds agent …") — a continuation, not a fresh request. It
 * only counts when a verb-led phrase exists in the same prompt: "the
 * billing agent and the refunds agent work together" names agents but
 * asks to consult nobody.
 */
const ASK_AGENT_CONTINUATION_PATTERN = /(?:and|,)\s+(?:the\s+)?([A-Za-z][A-Za-z0-9 _-]*?)\s+agent\b/gi

/**
 * Character spans of every ask-agent phrase in the prompt (verb-led
 * first, then continuations), in document order. Empty when the
 * prompt asks to consult nobody.
 */
function askAgentPhraseSpans(prompt: string): Array<{ start: number; end: number; name: string }> {
  if (typeof prompt !== 'string' || !prompt) return []
  const spans: Array<{ start: number; end: number; name: string }> = []
  for (const match of prompt.matchAll(new RegExp(ASK_AGENT_PATTERN.source, 'gi'))) {
    if (match.index === undefined) continue
    spans.push({ start: match.index, end: match.index + match[0].length, name: (match[1] ?? '').trim() })
  }
  if (spans.length === 0) return []
  for (const match of prompt.matchAll(new RegExp(ASK_AGENT_CONTINUATION_PATTERN.source, 'gi'))) {
    if (match.index === undefined) continue
    spans.push({ start: match.index, end: match.index + match[0].length, name: (match[1] ?? '').trim() })
  }
  spans.sort((a, b) => a.start - b.start)
  return spans
}

/**
 * Agent names the prompt asks to consult, in first-mention order,
 * deduplicated case-insensitively. Empty when the prompt asks to
 * consult nobody by name.
 */
export function extractAskAgentNames(prompt: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const span of askAgentPhraseSpans(prompt)) {
    const name = span.name.replace(/\s+/g, ' ')
    if (!name) continue
    const lower = name.toLowerCase()
    if (ASK_AGENT_ARTICLES.has(lower)) continue
    if (!seen.has(lower)) {
      seen.add(lower)
      found.push(name)
    }
  }
  return found
}

/** True when the prompt names an agent to consult ("ask the billing agent …"). */
export function isAskAgentPrompt(prompt: string): boolean {
  return extractAskAgentNames(prompt).length > 0
}

function normalizeAgentName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ')
}

function stripAgentSuffix(name: string): string {
  return normalizeAgentName(name).replace(/\s+agent$/, '')
}

/**
 * Match a written name against the caller's agents: exact name, then
 * case-insensitive name, then the name with a trailing " agent"
 * stripped ("billing agent" → the agent named "Billing"; "Billing
 * Agent" → the agent named "billing"). No fuzzy matching — a name
 * that matches nothing matches nobody, and the step is dropped.
 */
export function matchAgentByName(
  name: string,
  agents: ReadonlyArray<AgentReference>,
): AgentReference | null {
  const written = (name ?? '').trim()
  if (!written) return null
  const exact = agents.find((agent) => agent.name === written)
  if (exact) return exact
  const lower = normalizeAgentName(written)
  const ci = agents.find((agent) => normalizeAgentName(agent.name) === lower)
  if (ci) return ci
  // Either side may carry the trailing " agent": "billing agent" →
  // the agent named "Billing", and "support" → the agent named
  // "Support Agent". Exact and case-insensitive matches above win
  // first, so this never steals a closer match.
  const stripped = stripAgentSuffix(written)
  const strippedMatch = agents.find((agent) => stripAgentSuffix(agent.name) === stripped)
  if (strippedMatch) return strippedMatch
  return null
}

export interface ResolvedAskAgentStep {
  nodeId: string
  agentId: string
  agentName: string
}

export interface UnresolvedAskAgentStep {
  nodeId: string
  /** The name as written (workflowName, a workflowId-as-name, or the prompt), or '' when unnamed. */
  name: string
}

export interface ResolveAskAgentStepsResult {
  workflow: WorkflowGraph
  resolved: ResolvedAskAgentStep[]
  unresolved: UnresolvedAskAgentStep[]
}

/**
 * Resolve every executeWorkflow node's agent name to the caller's own
 * agent id (mutates the workflow in place, like
 * `stripPlaceholderApiUrls`). `agents` is the caller's own agent list
 * (id + name) — the caller supplies it; this helper never fetches and
 * never invents. Per node, in order:
 *
 * 1. A `config.workflowId` that already IS an owned id is kept as-is.
 * 2. Otherwise the name is tried, from `config.workflowId` (the model
 *    sometimes writes the name into the id field), then
 *    `config.workflowName`, then — when the node carries no name at all
 *    and the prompt names exactly one agent — that prompt name.
 * 3. A match writes `config.workflowId` (and drops `workflowName` — the
 *    id is authoritative from here on) and is reported in `resolved`.
 * 4. No match leaves `config.workflowId` empty and KEEPS
 *    `config.workflowName`, so `pruneWorkflow` can drop the step with a
 *    warning naming the agent that could not be found — and is reported
 *    in `unresolved`.
 *
 * A node with no name and a prompt naming two agents cannot be
 * resolved to either — it is unresolved, never guessed.
 */
export function resolveAskAgentSteps(
  workflow: WorkflowGraph,
  agents: ReadonlyArray<AgentReference>,
  prompt = '',
): ResolveAskAgentStepsResult {
  const resolved: ResolvedAskAgentStep[] = []
  const unresolved: UnresolvedAskAgentStep[] = []
  const agentIds = new Set(agents.map((agent) => agent.id))
  const promptNames = extractAskAgentNames(prompt)
  for (const node of workflow.nodes) {
    if (node.type !== 'executeWorkflow') continue
    const config = isRecord(node.config) ? node.config : {}
    const workflowId = typeof config.workflowId === 'string' ? config.workflowId.trim() : ''
    if (workflowId && agentIds.has(workflowId)) {
      const agent = agents.find((candidate) => candidate.id === workflowId)!
      resolved.push({ nodeId: node.id, agentId: agent.id, agentName: agent.name })
      continue
    }
    const candidates: string[] = []
    if (workflowId) candidates.push(workflowId)
    if (typeof config.workflowName === 'string' && config.workflowName.trim()) {
      candidates.push(config.workflowName.trim())
    }
    if (candidates.length === 0 && promptNames.length === 1) candidates.push(promptNames[0])
    let matched: AgentReference | null = null
    for (const candidate of candidates) {
      matched = matchAgentByName(candidate, agents)
      if (matched) break
    }
    if (matched) {
      node.config = { ...config, workflowId: matched.id }
      delete (node.config as Record<string, unknown>).workflowName
      resolved.push({ nodeId: node.id, agentId: matched.id, agentName: matched.name })
    } else {
      node.config = { ...config, workflowId: '' }
      unresolved.push({ nodeId: node.id, name: candidates[0] ?? '' })
    }
  }
  return { workflow, resolved, unresolved }
}

/**
 * Plain-words warning for the resolve step (I6): names each agent that
 * could not be found, so the caller can say the step was left out
 * instead of silently shipping a workflow without it. Empty string
 * when every ask step resolved.
 */
export function askAgentWarningText(unresolved: ReadonlyArray<UnresolvedAskAgentStep>): string {
  if (unresolved.length === 0) return ''
  const named = unresolved.map((step) =>
    step.name
      ? `could not find an agent named "${step.name}"`
      : 'an ask step named no agent',
  )
  return `Left out ${unresolved.length === 1 ? 'an ask step' : 'ask steps'}: ${named.join('; ')}.`
}

/**
 * Plain-words warning for the paths that never produce an executeWorkflow
 * node (template / mock fallback): the prompt asked to consult another
 * agent, but the final workflow has no ask step at all. Empty string
 * when the prompt asks nobody, or the workflow already has the step.
 * The AI path does not need this — prune names the dropped step there.
 */
export function askAgentGapText(prompt: string, workflow: WorkflowGraph): string {
  if (!isAskAgentPrompt(prompt)) return ''
  if (workflow.nodes.some((node) => node.type === 'executeWorkflow')) return ''
  const names = extractAskAgentNames(prompt)
  const named = names.length > 0 ? ` ("${names.join('", "')}")` : ''
  return `You asked to consult another agent${named}, but the generated workflow has no ask step, so that question was not added.`
}

// O2 (step-data-access): the Helper may also emit the registry web-call,
// branch, and code steps the user asks for by name — httpRequest (a web
// call with a method/headers/body), if (a branch over $json — NOT the
// legacy condition's bare-`state` shape, which the sandboxed if
// expression language rejects; Lane R repair), and code (a JavaScript
// step over items shaped {json:{...}} — the input text is
// items[0].json.input, never items[0].text; Lane R repair). They land on
// through the registry mapping in mapWorkflowToCanvas and run through the
// item executor; validateWorkflowGraph only constrains legacy condition
// nodes, and fidelity ignores types outside its step order, so an emitted
// registry node can neither fail validation nor trip a false mismatch.
// AF-005 (M5): the allow-list now covers the FULL registry (all 17
// types) plus the 6 legacy types — a model that emits switch, merge,
// splitInBatches, wait, respondToWebhook, ask or a registry trigger is
// no longer pruned away. The entry/finisher checks below accept any
// registry trigger as the entry and output/respondToWebhook as the
// finisher, so a workflow that starts on a schedule or answers a
// webhook is not rejected for lacking a generic trigger/output.
const GENERATE_NODE_TYPES = [
  'trigger',
  'llm',
  'rag',
  'api',
  'condition',
  'output',
  // Registry (AF-005): every description in src/lib/nodes/registry.
  'webhook',
  'schedule',
  'manualTrigger',
  'errorTrigger',
  'formTrigger',
  'executeWorkflowTrigger',
  // Integration nodes (AF-023): the maker must be able to emit a
  // Gmail / Sheets / Drive / Slack step, or it can never name the
  // connection that step needs — missingCredentials would stay empty
  // for every generated workflow. Their config validates against the
  // registered descriptions (operation + parameters), like any other
  // registry type; prune drops none of them by type.
  'gmail',
  'googleSheets',
  'googleDrive',
  'slack',
  'code',
  'set',
  'httpRequest',
  'if',
  'switch',
  'merge',
  'splitInBatches',
  'wait',
  'respondToWebhook',
  'executeWorkflow',
  'ask',
] as const

/** Registry display names, so a model-emitted registry step reads the same in prune warnings as the step the builder palette adds. */
const GENERATE_NODE_DISPLAY_NAMES: Record<string, string> = {
  executeWorkflow: 'Ask another agent',
  executeWorkflowTrigger: 'Asked by another agent',
  manualTrigger: 'Manual Trigger',
  errorTrigger: 'Error Trigger',
  formTrigger: 'Form Trigger',
  httpRequest: 'HTTP Request',
  splitInBatches: 'Split In Batches',
  respondToWebhook: 'Respond To Webhook',
}

function nodeDisplayName(type: string): string {
  return (
    GENERATE_NODE_DISPLAY_NAMES[type] ??
    type.charAt(0).toUpperCase() + type.slice(1)
  )
}

/**
 * Expand the compact workflow JSON the model returns into the full
 * WorkflowGraph shape the rest of the app expects (named nodes, edge
 * objects with ids). The pre-compact shape is accepted too — nodes with
 * name/description and edges as {id, source, target} pass through —
 * so a model that answers in the old verbose format still works.
 * Returns { error } instead of throwing; the generate handler turns any
 * error into the honest template fallback with the reason as warning.
 */
export function expandCompactWorkflow(
  parsed: unknown,
): { workflow: WorkflowGraph } | { error: string } {
  const root = isRecord(parsed) ? (isRecord(parsed.workflow) ? parsed.workflow : parsed) : null
  if (!root) return { error: 'invalid workflow payload' }
  if (!Array.isArray(root.nodes) || root.nodes.length === 0) {
    return { error: 'AI workflow has no nodes' }
  }
  if (!Array.isArray(root.edges)) return { error: 'AI workflow has no edges' }

  const nodes: WorkflowNode[] = []
  const ids = new Set<string>()
  for (const raw of root.nodes as unknown[]) {
    if (!isRecord(raw)) return { error: 'AI workflow node must be an object' }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
    if (!id) return { error: 'AI workflow node is missing an id' }
    if (ids.has(id)) return { error: `AI workflow has a duplicate node id "${id}"` }
    ids.add(id)
    const type = typeof raw.type === 'string' ? raw.type.trim() : ''
    if (!(GENERATE_NODE_TYPES as readonly string[]).includes(type)) {
      return { error: `AI workflow node "${id}" has unknown type "${type}"` }
    }
    const config = raw.config === undefined ? {} : raw.config
    if (!isRecord(config)) return { error: `AI workflow node "${id}" has a config that is not an object` }
    nodes.push({
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : nodeDisplayName(type),
      type: type as WorkflowNode['type'],
      description: typeof raw.description === 'string' ? raw.description : '',
      config,
    })
  }

  const edges: WorkflowEdge[] = []
  for (let i = 0; i < (root.edges as unknown[]).length; i++) {
    const raw = (root.edges as unknown[])[i]
    let source = ''
    let target = ''
    let label: string | undefined
    let edgeId: string | undefined
    if (Array.isArray(raw) && raw.length === 2) {
      source = String(raw[0] ?? '')
      target = String(raw[1] ?? '')
    } else if (isRecord(raw)) {
      source = typeof raw.source === 'string' ? raw.source : ''
      target = typeof raw.target === 'string' ? raw.target : ''
      label = typeof raw.label === 'string' ? raw.label : undefined
      edgeId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined
    } else {
      return { error: 'AI workflow edge must be a [source, target] pair or an object' }
    }
    if (!ids.has(source) || !ids.has(target)) {
      return { error: `AI workflow edge "${source}" → "${target}" points at a missing node` }
    }
    edges.push({ id: edgeId ?? `e${i + 1}`, source, target, ...(label ? { label } : {}) })
  }

  // AF-005 (M5): any registry trigger counts as the entry (a workflow
  // that starts on a schedule or a webhook is not rejected for lacking
  // a generic trigger), and respondToWebhook counts as a finisher
  // alongside output (a workflow that answers a webhook caller).
  if (!nodes.some((node) => isEntryNodeType(node.type))) {
    return { error: 'AI workflow has no trigger node' }
  }
  if (!nodes.some((node) => node.type === 'output' || node.type === 'respondToWebhook')) {
    return { error: 'AI workflow has no output node' }
  }
  return {
    workflow: {
      name: typeof root.name === 'string' ? root.name : 'Generated Agent',
      description: typeof root.description === 'string' ? root.description : '',
      nodes,
      edges,
    } as WorkflowGraph,
  }
}

/**
 * Connectivity safety net (A7): every node must appear in at least one
 * edge, and at least one trigger must reach at least one output. A
 * graph that fails here is rejected (the generate handler falls back
 * to the template) — never shipped silently as a broken graph. This
 * runs on the model's workflow before pruning; pruning itself
 * guarantees the same properties by construction (see pruneWorkflow),
 * so a pruned workflow always passes this check.
 */
export function validateWorkflowConnectivity(workflow: WorkflowGraph): string | null {
  const degree = new Map<string, number>()
  for (const node of workflow.nodes) degree.set(node.id, 0)
  const outgoing = new Map<string, string[]>()
  for (const edge of workflow.edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
    const list = outgoing.get(edge.source) ?? []
    list.push(edge.target)
    outgoing.set(edge.source, list)
  }
  for (const node of workflow.nodes) {
    if ((degree.get(node.id) ?? 0) === 0) {
      return `Workflow node "${node.name || node.id}" is not connected to any other step`
    }
  }
  // AF-005 (M5): reachability is measured from any entry node
  // (registry trigger or legacy trigger), to any finisher (output or
  // respondToWebhook) — the same entry/finisher rule as expansion.
  const triggers = workflow.nodes.filter((node) => isEntryNodeType(node.type)).map((node) => node.id)
  const outputs = new Set(
    workflow.nodes
      .filter((node) => node.type === 'output' || node.type === 'respondToWebhook')
      .map((node) => node.id),
  )
  const reachable = new Set<string>()
  const queue = [...triggers]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (reachable.has(id)) continue
    reachable.add(id)
    queue.push(...(outgoing.get(id) ?? []))
  }
  if (![...reachable].some((id) => outputs.has(id))) {
    return 'Workflow has no path from the trigger to the output'
  }
  return null
}

/**
 * Generate-time validation: the shared condition check, plus the GAP-3
 * rag requirement. A document question whose AI workflow has no `rag`
 * node is rejected, so it falls back to the template (which does carry
 * a rag node) instead of shipping as source 'ai' without one.
 *
 * When `knownDocumentIds` is supplied, a rag node scoped to a
 * `documentId` outside that set is rejected the same way a bad condition
 * config is (R5.2, generate-time enforcement). The generate handler
 * always passes the ids it verified for the requesting user, so a model
 * that hallucinates a document reference never ships a dangling one.
 * Callers that do not pass the set skip the rag-document check.
 */
export function validateGeneratedWorkflow(
  workflow: WorkflowGraph,
  prompt: string,
  knownDocumentIds?: Iterable<string>,
): string | null {
  const graphError = validateWorkflowGraph(workflow)
  if (graphError) return graphError
  const connectivityError = validateWorkflowConnectivity(workflow)
  if (connectivityError) return connectivityError
  // Repair-first (2026-12-16): a missing rag/support step no longer
  // rejects the AI workflow — repairGeneratedWorkflow inserts it before
  // this check runs in the handler, and anything still imperfect ships
  // as the AI agent with the repair named. Only broken graphs (above)
  // and hallucinated document ids (below, after stripping) reject.
  void prompt
  if (knownDocumentIds !== undefined) {
    const ragError = validateRagDocumentIds(workflow, knownDocumentIds)
    if (ragError) return ragError
  }
  return null
}

// ─── Canonical gate (AF-008) ────────────────────────────────────────────
// Compile a generated workflow to its canonical v1 definition and run
// the v1 gate over it. The generate handler calls this on every AI
// workflow before it is returned: a graph that fails the gate falls
// back to the template with a plain-words reason instead of reaching
// the user as source 'ai'. The definition itself is the same shape a
// manually built workflow compiles to — one contract, however the
// workflow was made.
export function toCanonicalDefinition(
  workflow: WorkflowGraph,
  opts: { id?: string; name?: string } = {},
): { definition: WorkflowDefinition; hash: string } | { error: string } {
  const { definition, refusals } = canonicalizeWorkflow(workflow, opts)
  const checked = validateWorkflow(definition)
  if (!checked.ok) {
    return {
      error:
        `Generated workflow is not valid: ${checked.errors.join(' ')}` +
        (refusals.length > 0 ? ` (${refusals.join(' ')})` : ''),
    }
  }
  return { definition, hash: stableWorkflowHash(definition) }
}

// ─── Fidelity (R3.2 / R3.3) ─────────────────────────────────────────────────
// Deterministic, no LLM judgement: `requested` is extracted from the
// prompt by a fixed step-keyword map, `present`/`extra` come from the
// produced workflow's node types. The trigger/output anchors are always
// requested (every workflow starts and ends with them) and are ignored
// when deciding whether a fidelity failure happened.

export type FidelityStep = 'trigger' | 'rag' | 'llm' | 'api' | 'condition' | 'output' | 'executeWorkflow'

export interface FidelityReport {
  requested: FidelityStep[]
  present: FidelityStep[]
  missing: FidelityStep[]
  extra: FidelityStep[]
}

const FIDELITY_ANCHORS: ReadonlySet<FidelityStep> = new Set(['trigger', 'output'])

/** Canonical step order, used only to break ties deterministically. */
const FIDELITY_STEP_ORDER: FidelityStep[] = ['trigger', 'rag', 'llm', 'api', 'condition', 'executeWorkflow', 'output']

/**
 * Step-keyword map. A keyword matches when a word in the prompt starts
 * with it (so "sends", "uploaded", "files" all match), except 'if',
 * which must be a whole word — a substring match would fire on
 * "notify". The rag list is the DOCUMENT_QUESTION_KEYWORDS vocabulary,
 * so the fidelity map and the DOCUMENT RULE agree on what counts as a
 * document question.
 */
const FIDELITY_KEYWORDS: Array<{ step: FidelityStep; keywords: string[]; wholeWord?: string[] }> = [
  { step: 'rag', keywords: DOCUMENT_QUESTION_KEYWORDS },
  {
    step: 'llm',
    keywords: ['answer', 'reply', 'replies', 'draft', 'write', 'writes', 'summar', 'classif', 'explain', 'respond', 'chat'],
  },
  {
    step: 'api',
    keywords: ['send', 'notify', 'notification', 'email', 'mail', 'webhook', 'sms'],
  },
  {
    step: 'condition',
    keywords: ['branch', 'check', 'approve', 'approval', 'whether', 'decide', 'review', 'verify', 'validat'],
    wholeWord: ['if'],
  },
  {
    step: 'trigger',
    keywords: ['watch', 'monitor', 'inbox', 'receiv', 'incoming', 'trigger', 'when', 'every'],
  },
]

/** Words of the prompt with their character offsets — same tokenisation as `promptWords`. */
function wordsWithOffsets(text: string): Array<{ word: string; start: number; end: number }> {
  const out: Array<{ word: string; start: number; end: number }> = []
  for (const match of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const start = match.index ?? 0
    out.push({ word: match[0], start, end: start + match[0].length })
  }
  return out
}

/**
 * Word indices the fidelity keyword map must ignore for the ask-agent
 * phrase, plus the position of the ask verb (for requesting the
 * executeWorkflow step). The phrase itself ("ask the billing agent" —
 * "check" inside "check with the billing agent" is not a branch
 * request) and the word right after "agent" when it opens the question
 * to the other agent ("whether" / "if" — "ask the billing agent
 * whether refunds are available" asks B a question, it does not branch
 * on it). A genuine branch later in the prompt ("…and if the answer is
 * yes, send an email") still matches — only the phrase and its question
 * opener are ignored, never the rest of the prompt.
 */
function askAgentIgnoreWordIndices(prompt: string): { ignore: Set<number>; askPosition: number } {
  const ignore = new Set<number>()
  let askPosition = -1
  if (typeof prompt !== 'string' || !prompt) return { ignore, askPosition }
  const words = wordsWithOffsets(prompt)
  for (const span of askAgentPhraseSpans(prompt)) {
    let phraseEndWord = -1
    for (let i = 0; i < words.length; i++) {
      const word = words[i]
      if (word.start >= span.start && word.end <= span.end) {
        ignore.add(i)
        phraseEndWord = i
        if (askPosition < 0) askPosition = i
      }
    }
    const next = phraseEndWord + 1
    if (phraseEndWord >= 0 && next < words.length && (words[next].word === 'whether' || words[next].word === 'if')) {
      ignore.add(next)
    }
  }
  return { ignore, askPosition }
}

/** Earliest word position at which `step` is named, or -1 when unnamed. */
function stepPosition(
  words: string[],
  entry: (typeof FIDELITY_KEYWORDS)[number],
  ignore?: ReadonlySet<number>,
): number {
  for (let i = 0; i < words.length; i++) {
    if (ignore?.has(i)) continue
    const word = words[i]
    if (entry.keywords.some((keyword) => word.startsWith(keyword))) return i
    if (entry.wholeWord?.includes(word)) return i
  }
  return -1
}

/**
 * Steps the prompt asks for, in the order the user asked for them:
 * the trigger anchor first, the output anchor last, the rest by first
 * mention. A prompt naming no step at all still returns the anchors.
 */
export function extractRequestedSteps(prompt: string): FidelityStep[] {
  const words = promptWords(prompt)
  const { ignore: askIgnore, askPosition } = askAgentIgnoreWordIndices(prompt)
  const found = FIDELITY_KEYWORDS.filter((entry) => entry.step !== 'trigger')
    .map((entry) => ({
      step: entry.step,
      // The ask-agent phrase must not trip the branch keywords: "check
      // with the billing agent" is not a check step, and "whether" right
      // after it is the question to B, not a branch.
      position: stepPosition(words, entry, entry.step === 'condition' ? askIgnore : undefined),
    }))
    .filter((entry) => entry.position >= 0)
  // A2: asking to consult another agent requests the ask step, at the
  // ask verb's position — so a workflow without it trips the fidelity
  // retry with the step named, and one with it counts as matching.
  if (isAskAgentPrompt(prompt) && askPosition >= 0) {
    found.push({ step: 'executeWorkflow', position: askPosition })
  }
  let named = found
    .sort(
      (a, b) =>
        a.position - b.position ||
        FIDELITY_STEP_ORDER.indexOf(a.step) - FIDELITY_STEP_ORDER.indexOf(b.step),
    )
    .map((entry) => entry.step)
  if (isSupportPrompt(prompt)) {
    // D6: the classifier/condition/suggest/greet nodes ARE the steps a
    // support prompt asks for — they count as requested, never as
    // "added steps not requested". They sit in shape order (llm first,
    // then the condition chain, then rag) ahead of any other named
    // step. And 'send' inside a support prompt means routing the
    // user's message through the workflow ("send it through the normal
    // workflow"), not an api step — the support shape has no api node
    // by design, so 'api' is not a requested step here.
    named = named.filter((step) => step !== 'api')
    const supportSteps: FidelityStep[] = ['llm', 'condition', 'rag']
    const rest = named.filter((step) => !supportSteps.includes(step))
    named = [...supportSteps, ...rest]
  }
  const requested: FidelityStep[] = ['trigger', ...named]
  if (!requested.includes('output')) requested.push('output')
  return requested
}

export function fidelityCheck(prompt: string, workflow: WorkflowGraph): FidelityReport {
  const requested = extractRequestedSteps(prompt)
  const present: FidelityStep[] = []
  for (const node of workflow.nodes) {
    const type = node.type as FidelityStep
    if ((FIDELITY_STEP_ORDER as readonly string[]).includes(type) && !present.includes(type)) {
      present.push(type)
    }
  }
  const missing = requested.filter((step) => !present.includes(step))
  const extra = present.filter((step) => !requested.includes(step))
  return { requested, present, missing, extra }
}

/** True when a non-anchor step is missing or an unrequested non-anchor step is present. */
export function fidelityHasMismatch(fidelity: FidelityReport): boolean {
  return (
    fidelity.missing.some((step) => !FIDELITY_ANCHORS.has(step)) ||
    fidelity.extra.some((step) => !FIDELITY_ANCHORS.has(step))
  )
}

/** Non-anchor violation count, for picking the better of two attempts. */
export function fidelityViolationCount(fidelity: FidelityReport): number {
  return (
    fidelity.missing.filter((step) => !FIDELITY_ANCHORS.has(step)).length +
    fidelity.extra.filter((step) => !FIDELITY_ANCHORS.has(step)).length
  )
}

/**
 * Plain-words gap description for warnings (R3.4): names which requested
 * steps were dropped and which template steps were added, derived from
 * the fidelity report — never hand-written. Empty string when the only
 * gaps are the trigger/output anchors (which every workflow has).
 */
export function fidelityGapText(fidelity: FidelityReport): string {
  const missing = fidelity.missing.filter((step) => !FIDELITY_ANCHORS.has(step))
  const extra = fidelity.extra.filter((step) => !FIDELITY_ANCHORS.has(step))
  const parts: string[] = []
  if (missing.length > 0) parts.push(`Dropped requested steps: ${missing.join(', ')}.`)
  if (extra.length > 0) parts.push(`Added steps not requested: ${extra.join(', ')}.`)
  return parts.join(' ')
}

/** Follow-up prompt for the one retry (R3.3): the missing steps named explicitly. */
export function buildRetryPrompt(
  prompt: string,
  missing: FidelityStep[],
  designFields?: ReadonlyArray<string>,
): string {
  const base =
    `${prompt}\n\nYour previous workflow was missing these requested steps: ${missing.join(', ')}. ` +
    'Rebuild the workflow including those steps as well, designed for this request: one step per distinct job, ' +
    'each step named for its job, in the order the work happens. Do not drop a step the user asked for, ' +
    'and do not pad the workflow with steps that do no real work.'
  // Job 4 (M3/D5): the fidelity retry also names the design fields the
  // previous attempt left missing or invalid, so the model gets a
  // second chance at the identity half too — not just the workflow.
  if (!designFields || designFields.length === 0) return base
  return (
    `${base} Your previous design was also missing or invalid in these fields: ${designFields.join(', ')}. ` +
    'Provide a complete value for each of them in the design.'
  )
}

// ─── Design quality (2026-12-16, Zohaib: "AI will make the agents,
// select the nodes and everything with proper logic") ────────────────────
// Fidelity checks that requested step TYPES are present. Quality checks
// that the design actually fits the request: a multi-job prompt crushed
// into one generic llm step, or step instructions that are filler, are
// weak designs even when every type is present. A weak design earns ONE
// bounded critique retry inside the existing attempt budget
// (generateWithFidelityRetry); the better design wins. Support prompts
// are exempt — their shape is fixed by the SUPPORT RULE and repaired
// deterministically, so a quality retry there would only burn budget.

export interface DesignQuality {
  weak: boolean
  /** Plain-words critique lines, named in the retry prompt. */
  reasons: string[]
  /** Working (non-anchor) step count — tiebreak when comparing attempts. */
  workingSteps: number
}

const GENERIC_STEP_PROMPTS: ReadonlySet<string> = new Set([
  'answer the user',
  'answer the question',
  'help the user',
  'respond to the user',
  'process the input',
  'do the task',
  'answer',
  'help',
])

function isGenericStepPrompt(text: unknown): boolean {
  if (typeof text !== 'string') return true
  const cleaned = text.trim().toLowerCase().replace(/[.!]+$/, '')
  if (!cleaned) return true
  if (GENERIC_STEP_PROMPTS.has(cleaned)) return true
  // 1-2 word instructions carry no job detail; a short but specific
  // instruction ("Draft a reply.") is a real step instruction.
  return cleaned.split(/\s+/).length < 3
}

/** True when the prompt plainly asks for more than one distinct job. */
function promptAsksMultipleJobs(prompt: string): boolean {
  const requested = extractRequestedSteps(prompt).filter((step) => !FIDELITY_ANCHORS.has(step))
  if (requested.length >= 2) return true
  const words = promptWords(prompt)
  if (words.length < 12) return false
  const lower = ` ${prompt.toLowerCase()} `
  const sequencers = [' and then ', ' then ', ' after that ', ' finally ', ' also ', ' and also ']
  if (sequencers.some((marker) => lower.includes(marker))) return true
  // Two or more action clauses joined by "and" ("summarise X, sort Y,
  // and draft Z") — commas plus an "and" in a longer prompt.
  return words.length >= 16 && prompt.includes(',') && /\band\b/i.test(prompt)
}

export function assessDesignQuality(prompt: string, workflow: WorkflowGraph): DesignQuality {
  const working = workflow.nodes.filter(
    (node) => !isEntryNodeType(node.type) && node.type !== 'output' && node.type !== 'respondToWebhook',
  )
  const reasons: string[] = []
  if (isSupportPrompt(prompt)) {
    return { weak: false, reasons, workingSteps: working.length }
  }
  const llms = working.filter((node) => node.type === 'llm')
  if (promptAsksMultipleJobs(prompt) && working.length <= 1) {
    reasons.push(
      'the request has more than one distinct job but the workflow has only one working step — ' +
        'give each job its own step, in the order the work happens',
    )
  }
  if (
    llms.length > 0 &&
    llms.every((node) => isGenericStepPrompt((node.config as Record<string, unknown> | undefined)?.systemPrompt)) &&
    promptWords(prompt).length >= 8
  ) {
    reasons.push(
      'every llm step instruction is generic filler — write each step\'s own instruction, specific to this request',
    )
  }
  return { weak: reasons.length > 0, reasons, workingSteps: working.length }
}

/** Critique retry prompt: the quality gaps named, redesign demanded. */
export function buildQualityRetryPrompt(
  prompt: string,
  quality: DesignQuality,
  missing: FidelityStep[],
  designFields?: ReadonlyArray<string>,
): string {
  const critiques = [...quality.reasons]
  if (missing.length > 0) {
    critiques.push(`these requested steps were missing: ${missing.join(', ')}`)
  }
  let text =
    `${prompt}\n\nYour previous design for this request was too weak: ${critiques.join('; ')}. ` +
    'Design the agent again properly for THIS request: work out the goal, the input, the output and each distinct job; ' +
    'select the nodes that logic needs (one llm step per job, a branch only for a real decision, a rag step only for ' +
    'the user\'s files, an outside-service step only for a service the user named); name every step for its job; ' +
    'write each step\'s instruction specifically for this request. Do not reuse a fixed shape and do not pad with ' +
    'steps that do no real work.'
  if (designFields && designFields.length > 0) {
    text += ` Your previous design was also missing or invalid in these fields: ${designFields.join(', ')}. Provide a complete value for each of them in the design.`
  }
  return text
}

// ─── Placeholder api URLs (FP2 / F1) ──────────────────────────────────────
// The model is told "if no real URL is known, leave the api node out",
// but it disobeys: on the contract prompt the AI path shipped
// `https://api.example.com/send-email` (and `https://api.example.com/send`)
// as the send step's URL — fabricated and not callable. The template
// fallback is more honest (its api node has `config.url: ''`), so the
// sanitizer below strips placeholder-looking api URLs to that same
// honest shape instead of rejecting the workflow: the step stays
// present (fidelity counts it as present); only the invented URL goes.

/** Host labels that mark a URL as a placeholder, not a real endpoint. */
const PLACEHOLDER_HOST_LABELS: ReadonlySet<string> = new Set([
  'example',
  'test',
  'testing',
  'dummy',
  'fake',
  'mock',
  'sample',
  'placeholder',
  'yourdomain',
  'your-domain',
  'yourapi',
  'your-api',
])

/**
 * Host part of a URL, tolerant of a missing scheme (`example.com/send`)
 * and of userinfo/port. Returns null when no host can be read.
 */
function extractUrlHost(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return null
  const withoutScheme = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').replace(/^\/\//, '')
  const hostPort = withoutScheme.split(/[\/?#]/, 1)[0] ?? ''
  const host = hostPort.split('@').pop() ?? ''
  const bare = host.split(':')[0] ?? ''
  return bare.toLowerCase() || null
}

/**
 * True when an api-node URL looks invented rather than real. Frozen
 * pattern set (FP2.1): `example.com` / `example.org` / `example.net` /
 * `example.edu` (any subdomain/path) — the minimum the contract
 * requires — plus the reserved TLDs (`.test`, `.invalid`, `.example`,
 * `.localhost`), `localhost` / `.local` hosts, loopback IPs, and any host
 * carrying a placeholder label (`test`, `dummy`, `fake`, `mock`,
 * `sample`, `placeholder`, `yourdomain`, `your-api`, …). A real-looking
 * invented domain (e.g. `api.email.com`) is deliberately NOT stripped:
 * the sanitizer cannot tell it from a genuine URL the user named in
 * their prompt, and stripping a real endpoint would be worse than
 * leaving a plausible one.
 */
export function isPlaceholderApiUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  const host = extractUrlHost(url)
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host.endsWith('.local') || host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.example')) {
    return true
  }
  if (
    host === 'example.com' ||
    host === 'example.org' ||
    host === 'example.net' ||
    host === 'example.edu' ||
    host.endsWith('.example.com') ||
    host.endsWith('.example.org') ||
    host.endsWith('.example.net') ||
    host.endsWith('.example.edu')
  ) {
    return true
  }
  if (host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)) {
    return true
  }
  return host.split('.').some((label) => PLACEHOLDER_HOST_LABELS.has(label))
}

/**
 * Normalised identity of an api-node URL, for "did the user supply
 * this URL?" matching (N4): scheme stripped, host + path lowercased,
 * trailing punctuation (a URL at the end of a sentence) and trailing
 * slashes stripped, query string and fragment dropped (they usually
 * carry tokens, and the endpoint is the host + path). Returns null
 * when no host can be read. Two spellings of the same endpoint —
 * `https://hooks.acme.com/notify` in the prompt and the same string
 * in the node config, or the same endpoint with a trailing period —
 * normalise to the same value.
 */
export function normalizeApiUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim().replace(/[.,;:!?)\]}'"]+$/, '')
  if (!trimmed) return null
  const withoutScheme = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').replace(/^\/\//, '')
  const hostAndPath = (withoutScheme.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '').toLowerCase()
  return hostAndPath || null
}

/**
 * URLs the user supplied in free text (N4): every http(s) URL in the
 * text, normalised via `normalizeApiUrl`, deduplicated, in first-seen
 * order. A URL the model produced that appears nowhere here is
 * invented — `pruneWorkflow` drops its node. Empty array when the
 * text names no URL at all.
 */
export function extractUrlsFromText(text: string): string[] {
  if (typeof text !== 'string') return []
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>`]+/gi)) {
    const normalized = normalizeApiUrl(match[0])
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      found.push(normalized)
    }
  }
  return found
}

/**
 * Strip placeholder-looking `api` AND `httpRequest` node URLs to
 * `config.url: ''` — the same honest shape the template fallback uses.
 * The httpRequest case is the O2 twin of the api one: a generated web-call
 * step must not ship an invented endpoint either. Returns the workflow
 * (mutated in place, like `ensureRagDefaults`) and the stripped URLs
 * so the caller can name them in the response warning. Never rejects:
 * a placeholder URL does not fail validation and does not turn an AI
 * success into a template fallback.
 */
export function stripPlaceholderApiUrls(workflow: WorkflowGraph): {
  workflow: WorkflowGraph
  stripped: string[]
} {
  const stripped: string[] = []
  for (const node of workflow.nodes) {
    if (node.type !== 'api' && node.type !== 'httpRequest') continue
    const url = (node.config as Record<string, unknown> | undefined)?.url
    if (typeof url === 'string' && url.trim() !== '' && isPlaceholderApiUrl(url)) {
      stripped.push(url)
      node.config = { ...(node.config ?? {}), url: '' }
    }
  }
  return { workflow, stripped }
}

export type GenerateAttempt =
  | {
      workflow: WorkflowGraph
      /** The validated maker design this workflow came from (Job 4, M3). Absent for pre-skill callers. */
      design?: MakerDesign
      /** The design's persona after per-field repair (Job 4, M3/M4). Absent for pre-skill callers. */
      persona?: AgentPersona
      /** Identity fields that were missing/invalid and repaired on this attempt. */
      repairedFields?: DesignField[]
      /** Deterministic workflow repairs applied on this attempt (repair-first gate). */
      repairs?: string[]
    }
  | { error: string }

export interface GenerateWithRetryResult {
  workflow: WorkflowGraph
  fidelity: FidelityReport
  attempts: number
  /** The validated maker design of the winning attempt (Job 4, M3). */
  design?: MakerDesign
  /** The winning attempt's persona after per-field repair (Job 4, M3/M4). */
  persona?: AgentPersona
  /** Identity fields repaired on the winning attempt. */
  repairedFields?: DesignField[]
  /** Deterministic workflow repairs on the winning attempt. */
  repairs?: string[]
}

// ─── Maker design → persona + assumptions (Job 4, M3/M4) ─────────────────

/** Identity fields of a maker design — the five `designPersona` repairs. */
export const DESIGN_IDENTITY_FIELDS: ReadonlyArray<DesignField> = [
  'name',
  'role',
  'greeting',
  'tone',
  'systemPrompt',
]

export interface DesignPersonaResult {
  persona: AgentPersona
  /** Identity fields that were missing/invalid and repaired. */
  repairedFields: DesignField[]
}

/**
 * Build the response persona from a VALIDATED maker design (Job 4,
 * M3/M4). The persona is the LLM design's own — never `derivePersona`
 * wholesale — with per-field repair only where the design is bad:
 *
 * - A field is bad when it is missing, not a string, or empty; `role`
 *   is additionally bad when it is not one of AGENT_ROLES. (This
 *   emptiness/enum check is the repair trigger only — field validation
 *   itself is Lane C's `validateMakerDesign`; this helper never
 *   re-implements it.)
 * - A bad field is repaired via `repairDesignField` (Lane C's seam).
 *   When that throws — the coordinator stub in Lane B, or a Lane C
 *   failure — the `derivePersona` value for THAT FIELD is used
 *   instead, so one bad field never discards the whole design and the
 *   agent is never left identity-less.
 * - A repaired `role` that still is not in AGENT_ROLES falls back to
 *   the derived role the same way.
 *
 * The design's `systemPrompt` needs no length cut here: the 1024-token
 * output budget bounds the whole design JSON to ~4k characters, far
 * below SYSTEM_PROMPT_MAX_LENGTH (41,000), so the save guard cannot
 * trip on an LLM-designed systemPrompt.
 */
export function designPersona(design: MakerDesign, prompt: string): DesignPersonaResult {
  const fallback = derivePersona(prompt)
  const repairedFields: DesignField[] = []
  const values = {} as Record<DesignField, string>
  for (const field of DESIGN_IDENTITY_FIELDS) {
    const raw = (design as unknown as Record<string, unknown>)[field]
    let value = typeof raw === 'string' ? raw.trim() : ''
    let bad = value === ''
    if (!bad && field === 'role') {
      bad = !(AGENT_ROLES as readonly string[]).includes(value)
    }
    if (bad) {
      repairedFields.push(field)
      try {
        const repaired = repairDesignField(field, prompt)
        value = typeof repaired === 'string' ? repaired.trim() : ''
      } catch {
        // repairDesignField threw (coordinator stub in Lane B): fall
        // through to the derivePersona value for this field below.
        value = ''
      }
      if (!value || (field === 'role' && !(AGENT_ROLES as readonly string[]).includes(value))) {
        value = fallback[field]
      }
    }
    values[field] = value
  }
  // Job 4 (Lane E, P8): an explicit name in the prompt wins over the
  // LLM's design name — the same precedence the save path enforces
  // (user-typed > explicit-in-prompt > derived) and the agent-naming
  // guarantee. The LLM systematically composes a near-miss from the
  // prompt body instead of the title-line name ("AgentFlow Customer
  // Support Agent" for a prompt titled "AI Customer Support Agent",
  // 0/3 samples exact), so the deterministic explicit name is the only
  // way the P8 exactness bar holds on the AI path. When the design's
  // greeting names the design's name, the name inside it is swapped
  // too, so the agent never introduces itself by a different name
  // than the one it is saved under. No explicit name in the prompt →
  // the design's name stands untouched.
  // Round 10 (live bug): the AI named an agent "By This Workflow
  // Agent" and it was saved as-is. A workflow-derived/generic design
  // name is rejected and replaced with the proper name derived from
  // the prompt; the greeting's copy of the bad name is swapped too.
  if (isGenericAgentName(values.name)) {
    const badName = values.name
    values.name = fallback.name
    if (!repairedFields.includes('name')) repairedFields.push('name')
    if (badName && values.greeting.includes(badName)) {
      values.greeting = values.greeting.replace(badName, values.name)
    }
  }
  const explicitName = extractExplicitName(prompt)
  if (explicitName && !isGenericAgentName(explicitName) && values.name !== explicitName) {
    const designName = values.name
    values.name = explicitName
    if (designName && values.greeting.includes(designName)) {
      values.greeting = values.greeting.replace(designName, explicitName)
    }
  }
  return {
    persona: {
      name: values.name,
      role: values.role as AgentPersona['role'],
      greeting: values.greeting,
      tone: values.tone,
      systemPrompt: values.systemPrompt,
    },
    repairedFields,
  }
}

/**
 * Scrub + cap the design's `assumptions[]` for the response (Job 4,
 * I3/D7): at most 10 entries, each at most 200 characters, secrets
 * stripped, empties and non-strings dropped. A longer list is
 * truncated with the rest dropped — never an error. Returns
 * `undefined` when nothing survives, so the handler omits the field
 * entirely (absent assumptions → no field, never a fabricated one).
 * The mock/template paths never call this — they carry no assumptions.
 */
export function capAssumptions(assumptions: unknown): string[] | undefined {
  if (!Array.isArray(assumptions)) return undefined
  const cleaned: string[] = []
  for (const entry of assumptions) {
    if (typeof entry !== 'string') continue
    const scrubbed = stripSecretsFromText(entry).trim()
    if (!scrubbed) continue
    cleaned.push(scrubbed.length > 200 ? scrubbed.slice(0, 200) : scrubbed)
    if (cleaned.length >= 10) break
  }
  return cleaned.length > 0 ? cleaned : undefined
}

/** Total generate attempts, hard bound (FP3.3): one error retry plus one
 * fidelity retry at most. */
export const GENERATE_MAX_ATTEMPTS = 3

/**
 * One-retry hook (R3.3, D3) plus one parse-error retry (FP3 / F2, D1:
 * option (a) — retry on parse error — frozen as the primary fix).
 *
 * Runs `attempt` once with the original prompt; an attempt that errors
 * (bad inference, unparseable output, failed expansion, failed
 * validation) gets exactly ONE more attempt with the same prompt before
 * the error is returned, so a transient 503 or a malformed JSON sample
 * does not fall back to the honest template immediately. When the
 * produced workflow fails fidelity (missing or extra non-anchor steps),
 * runs it exactly once more with the missing steps named explicitly,
 * and returns the better of the two workflows (fewer non-anchor
 * violations; a tie keeps the retry). Total attempts never exceed
 * GENERATE_MAX_ATTEMPTS (3): the error retry and the fidelity retry
 * share one budget, and the fidelity retry is skipped when the error
 * retry already spent it. A failed retry still returns the error (or
 * the best workflow so far), so the caller falls back to the labelled
 * template with the reason — never a silent success.
 *
 * Job 4 (M3): an attempt that carries a maker design carries its
 * persona and repaired fields with it, and the winning attempt's
 * design wins with its workflow — the fidelity comparison never mixes
 * a workflow from one attempt with a persona from another. The
 * fidelity retry prompt also names the first attempt's repaired design
 * fields, so the model gets a second chance at the identity half too.
 */
export async function generateWithFidelityRetry(
  prompt: string,
  attempt: (prompt: string) => Promise<GenerateAttempt>,
): Promise<GenerateWithRetryResult | { error: string }> {
  let attempts = 0
  let errorRetryUsed = false
  // One attempt, plus the single error retry when it errors and budget
  // remains. The retry repeats the SAME prompt: an error carries no
  // workflow to correct, so there is nothing to name in a new prompt.
  const run = async (attemptPrompt: string): Promise<GenerateAttempt> => {
    attempts += 1
    const result = await attempt(attemptPrompt)
    if ('error' in result && !errorRetryUsed && attempts < GENERATE_MAX_ATTEMPTS) {
      errorRetryUsed = true
      attempts += 1
      return attempt(attemptPrompt)
    }
    return result
  }
  const first = await run(prompt)
  if ('error' in first) return { error: first.error }
  // The design (Job 4, M3) travels with its workflow: whichever attempt
  // wins the fidelity comparison, its design/persona wins with it — a
  // workflow and a persona from different attempts must never mix.
  const toResult = (
    attempt: Extract<GenerateAttempt, { workflow: WorkflowGraph }>,
    fidelity: FidelityReport,
  ): GenerateWithRetryResult => ({
    workflow: attempt.workflow,
    fidelity,
    attempts,
    design: attempt.design,
    persona: attempt.persona,
    repairedFields: attempt.repairedFields,
    repairs: attempt.repairs,
  })
  const firstFidelity = fidelityCheck(prompt, first.workflow)
  const firstQuality = assessDesignQuality(prompt, first.workflow)
  if (!fidelityHasMismatch(firstFidelity) && !firstQuality.weak) {
    return toResult(first, firstFidelity)
  }
  if (attempts >= GENERATE_MAX_ATTEMPTS) {
    return toResult(first, firstFidelity)
  }
  const missing = firstFidelity.missing.filter((step) => !FIDELITY_ANCHORS.has(step))
  // One bounded retry, critiqued: fidelity gaps and/or quality gaps
  // (multi-job request crushed into one generic step) are named so the
  // model redesigns for this request instead of repeating the shape.
  const retryPrompt = firstQuality.weak
    ? buildQualityRetryPrompt(prompt, firstQuality, missing, first.repairedFields)
    : buildRetryPrompt(prompt, missing, first.repairedFields)
  const second = await run(retryPrompt)
  if ('error' in second) {
    return toResult(first, firstFidelity)
  }
  const secondFidelity = fidelityCheck(prompt, second.workflow)
  const secondQuality = assessDesignQuality(prompt, second.workflow)
  // Better = fewer fidelity violations, then not weak, then more real
  // working steps. A tie keeps the retry (the most recent answer to the
  // corrected prompt); a worse retry keeps the first workflow.
  const rank = (fidelity: FidelityReport, quality: DesignQuality): [number, number, number] => [
    fidelityViolationCount(fidelity),
    quality.weak ? 1 : 0,
    -Math.min(quality.workingSteps, 9),
  ]
  const firstRank = rank(firstFidelity, firstQuality)
  const secondRank = rank(secondFidelity, secondQuality)
  for (let i = 0; i < firstRank.length; i++) {
    if (secondRank[i] < firstRank[i]) return toResult(second, secondFidelity)
    if (secondRank[i] > firstRank[i]) return toResult(first, firstFidelity)
  }
  return toResult(second, secondFidelity)
}

// ─── File scoping (R2.2 / R5.1) ────────────────────────────────────────────

/**
 * Scopes the workflow's (first) rag node to one verified document id.
 * No rag node, or no id, leaves the workflow untouched. The id is
 * written to `config.documentId`; the caller must have verified it
 * exists for the requesting user first — this helper never invents one.
 */
export function scopeRagToDocument(workflow: WorkflowGraph, documentId?: string): WorkflowGraph {
  if (!documentId) return workflow
  const rag = workflow.nodes.find((node) => node.type === 'rag')
  if (!rag) return workflow
  rag.config = { ...(rag.config ?? {}), documentId }
  return workflow
}

/**
 * One rag shape across every path that produces a rag node (generate,
 * template fallback, builder live-edit): type `rag` with NO stamped
 * topK unless the user/prompt explicitly set one. A stamped topK of 3
 * used to shadow the saved workspace default forever — the step
 * looked configured when nobody had chosen anything. Absent topK
 * inherits at runtime: explicit node value > workspace setting > 3
 * (runRagNode + runWorkflow). A junk (non-numeric) topK is dropped so
 * it inherits instead of silently pinning a value; an explicit
 * numeric topK is kept exactly. Existing saved agents that already
 * carry topK 3 keep it as an explicit value — generation cannot
 * prove it was stamped rather than chosen, so it is not rewritten.
 */
export function ensureRagDefaults(workflow: WorkflowGraph): WorkflowGraph {
  for (const node of workflow.nodes) {
    if (node.type !== 'rag') continue
    const config = { ...(node.config ?? {}) }
    if ('topK' in config && !(typeof config.topK === 'number' && Number.isFinite(config.topK))) {
      delete config.topK
    }
    node.config = config
  }
  return workflow
}

/**
 * R5.2, generate-time enforcement: a rag node whose `config.documentId`
 * is not in the verified set fails validation the same way a bad
 * condition config does. A rag node with no `documentId` (unscoped,
 * whole-base search) always passes.
 */
export function validateRagDocumentIds(
  workflow: WorkflowGraph,
  knownDocumentIds: Iterable<string>,
): string | null {
  const known = new Set(knownDocumentIds)
  for (const node of workflow.nodes) {
    if (node.type !== 'rag') continue
    const documentId = (node.config as Record<string, unknown> | undefined)?.documentId
    if (typeof documentId === 'string' && documentId.length > 0 && !known.has(documentId)) {
      return `Rag node "${node.name || node.id}": unknown document "${documentId}"`
    }
  }
  return null
}

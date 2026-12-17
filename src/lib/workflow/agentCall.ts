/**
 * Agent-to-agent calls (Job 3, Phase 1 — coordinator interface I1).
 *
 * One whole agent asks another whole agent by running the callee's full
 * graph through the existing `executeWorkflow` node. This file owns the
 * only guard on that call: a depth cap and a self-call refusal, both
 * enforced server-side (the builder pickers exclude the current agent
 * too, but a hand-built graph must not recurse).
 *
 * Depth counts nested agent calls already in progress: 0 at a top-level
 * run. A→B runs at depth 1, B→C at depth 2, and C may not call a fourth
 * agent (MAX_AGENT_CALL_DEPTH = 2, decision D3).
 *
 * No caller key is ever passed to the callee (decision D2): B resolves
 * its own key chain inside runWorkflow, exactly as the registry
 * `executeWorkflow` node already does.
 */

/** Nested agent calls stop at depth 2 (A→B→C allowed; C may not call a fourth agent). */
export const MAX_AGENT_CALL_DEPTH = 2

/**
 * Threaded through a run (coordinator interface I1/I4): `depth` is the
 * nested agent calls already in progress; `parentRunId` is the id of the
 * run that started this chain (set by runWorkflow, Lane B — Lane A only
 * threads the incoming value through, never invents it).
 */
export type AgentCallContext = { depth: number; parentRunId?: string }

/**
 * The agent a step asked, carried on the trace / node result
 * (coordinator interface I3). `question` is the exact question the
 * caller forwarded, so the owner/sandbox trace shows who was asked,
 * what they were asked, and (via the step summary) what they answered.
 * Deployment payloads strip the whole field (sourceVisibility).
 */
export type AskedAgent = { agentId: string; agentName: string; runId: string; question?: string }

/**
 * Is this agent call allowed? Allowed iff caller !== callee AND
 * depth < MAX_AGENT_CALL_DEPTH. Errors are plain words and name the
 * callee where known. An empty caller id means the caller is unknown
 * (a direct graph run with no agent document) — the self-call check
 * cannot apply there, so only the depth rule is enforced; runWorkflow
 * always supplies the agent, so server runs are fully guarded.
 */
export function checkAgentCallAllowed(
  callerAgentId: string,
  calleeAgentId: string,
  depth: number,
): { ok: true } | { ok: false; error: string } {
  if (callerAgentId && callerAgentId === calleeAgentId) {
    return { ok: false, error: 'An agent cannot ask itself.' }
  }
  if (depth >= MAX_AGENT_CALL_DEPTH) {
    return {
      ok: false,
      error:
        `Cannot ask agent ${calleeAgentId}: that would be a third nested agent call, ` +
        `past the limit of ${MAX_AGENT_CALL_DEPTH} nested agent calls.`,
    }
  }
  return { ok: true }
}

// ── Graceful fallback (five-gaps Item 5, Lane 5) ────────────────────────
// When the callee agent has no usable provider key, the agent-call step
// returns an honest result instead of failing the caller run: the step
// output names the callee and says plainly it has no provider key set,
// and the caller's run continues with that result as the step output.
// Depth cap (2) and self-call refusal above are unchanged — the fallback
// only applies AFTER the guard allowed the call and the callee's run
// failed for lack of a key.

/**
 * The exact message `src/lib/llm.ts` pushes for an endpoint with no key
 * (read-only reference, llm.ts:435) — and the message the phase-3 fake
 * LLM mirrors for a keyless attempt. It is the one signal that says
 * "no key", as opposed to any other provider failure.
 */
export const NO_KEY_FAILURE_MESSAGE = 'API key is not configured.'

/** Marker the LLM node puts in front of its per-attempt list. */
export const NO_KEY_ATTEMPTS_MARKER = 'No inference provider answered: '

/**
 * True when every failure in a completion's `failures` list is the
 * no-key failure. A mixed list (one provider keyless, another failing
 * some other way) is NOT a no-key failure — the callee had a key and
 * something else went wrong, so the run still fails honestly.
 */
export function isNoKeyFailure(
  failures: ReadonlyArray<{ message?: string } | null | undefined> | undefined | null,
): boolean {
  if (!failures || failures.length === 0) return false
  return failures.every(
    (failure) =>
      typeof failure?.message === 'string' &&
      failure.message.includes(NO_KEY_FAILURE_MESSAGE),
  )
}

/**
 * True when a composed error string says the run failed ONLY because no
 * provider key was configured. The string is the composed chain
 * (`<callee> could not answer: The '<step>' step failed: No inference
 * provider answered: <provider>: API key is not configured.`) — so the
 * check reads the attempt list after the LAST marker and requires
 * EVERY `; `-separated attempt to be the no-key failure. A trailing
 * non-no-key attempt, or a later failed step, makes it false (fail
 * honestly, as today). When the marker is absent the text is not a
 * composed LLM failure, so only a bare literal match counts.
 */
export function isNoKeyFailureText(text: string | undefined | null): boolean {
  if (!text) return false
  const markerAt = text.lastIndexOf(NO_KEY_ATTEMPTS_MARKER)
  if (markerAt === -1) return text.includes(NO_KEY_FAILURE_MESSAGE)
  const tail = text.slice(markerAt + NO_KEY_ATTEMPTS_MARKER.length).trim()
  const attempts = tail
    .split('; ')
    .map((attempt) => attempt.trim())
    .filter((attempt) => attempt.length > 0)
  return (
    attempts.length > 0 &&
    attempts.every((attempt) => attempt.includes(NO_KEY_FAILURE_MESSAGE))
  )
}

/**
 * The honest no-key result text: names the callee and says plainly it
 * has no provider key set, so it cannot run. No markdown, no invented
 * answer — this text IS the step output the caller continues with.
 */
export function buildNoKeyFallbackText(agentName: string, agentId?: string): string {
  const name = agentName?.trim()
    ? agentName.trim()
    : agentId?.trim()
      ? `agent ${agentId.trim()}`
      : 'The agent'
  return (
    `${name} could not answer: no provider key is set for ${name}, ` +
    `so it cannot run. Set a provider key for ${name} and ask again.`
  )
}

/**
 * The fallback for one failed agent-call step, or null when the failure
 * is not a no-key failure. `askedAgent` (when the child run id is known)
 * names the callee; otherwise the callee id from the node config does.
 * The caller checks the node type itself — this helper only decides
 * "no-key, and who to name".
 */
export function noKeyFallbackForFailedStep(args: {
  error?: string
  summary?: string
  askedAgent?: AskedAgent
  calleeId?: string
}): string | null {
  if (!isNoKeyFailureText(args.error ?? args.summary)) return null
  return buildNoKeyFallbackText(
    args.askedAgent?.agentName ?? '',
    args.askedAgent?.agentId ?? args.calleeId,
  )
}

// ── Connected-agent answer semantics (Zohaib spec, 2026-12-17) ────────
// Agent B tries its own documents first. The ask-another-agent step
// calls agent A only when B's own retrieval did not cover the question
// (or the step is explicitly set to always ask, or the graph asks
// before any file search — trigger → ask → answer). The question
// forwarded to A is the user's real question, never B's refusal text,
// retrieved passages, or classifier lines. A's answer is then merged
// by B into ONE complete final answer; if A also has no information,
// the final answer says so honestly for both, with no fabrication.

const REFUSAL_PATTERNS: RegExp[] = [
  /couldn'?t find sufficient information/i,
  /could not find (sufficient |any |relevant )?information/i,
  /(don'?t|do not|doesn'?t|does not) have (that |this |the |any )?(information|detail|details|data)/i,
  // Live connected-agent runs: "I do not know the fabric and price…" (round 11)
  // and "I do not have access to that information." (round 12) — both
  // refusals earlier patterns missed, so empty answers were merged as
  // if they were facts / overrode real consulted facts.
  /\b(do not|don'?t|does not|doesn'?t) know\b/i,
  /\b(do not|don'?t|does not|doesn'?t) have access\b/i,
  /\bno access to (that|this|the|any)\b/i,
  /\b(can ?not|can'?t|unable to) (answer|find|provide|access|help with)\b/i,
  /\bnot aware of\b/i,
  /\bnot available to me\b/i,
  /\b(information|detail|details) (is|are) not available\b/i,
  /no information (about|on) (that|this|it)\b/i,
  /not (found )?in (the |my |our )?(available )?(documentation|documents|files|knowledge base|knowledge)/i,
  /isn'?t in (the |my |our )?(documentation|documents|files|knowledge)/i,
  /\bnot in my knowledge\b/i,
  /\bbeyond (my|the available) knowledge\b/i,
  /don'?t want to provide you with incorrect information/i,
  /\bnot provided in (the|my|our) (documents|documentation|files|knowledge)/i,
]

function isRefusalSentence(sentence: string): boolean {
  const s = sentence.trim()
  if (!s) return true
  if (/^source:/i.test(s)) return true
  if (/^(if you can share|please (share|provide|contact)|contact (the|our|us))/i.test(s)) return true
  return REFUSAL_PATTERNS.some((pattern) => pattern.test(s))
}

/**
 * True when a text is an honest "I don't have that information" answer
 * AND carries no substantive facts. A substantive answer that merely
 * notes one missing fact ("fabric is cotton lawn, while the price is
 * not provided in the catalog") is NOT a refusal — classifying it as
 * one would discard real consulted facts.
 */
export function isNoInformationAnswer(text: string | undefined | null): boolean {
  if (!text) return false
  const t = text.trim()
  if (!t) return false
  if (!REFUSAL_PATTERNS.some((pattern) => pattern.test(t))) return false
  const sentences = t.split(/(?<=[.!?])\s+/).filter((s) => s.trim())
  // Every sentence is refusal / source / invite → pure refusal.
  return sentences.every((sentence) => {
    if (isRefusalSentence(sentence)) return true
    // A short non-refusal fragment (greeting, apology) is not facts.
    return contentTokens(sentence).size < 4
  })
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'you', 'your', 'our', 'can', 'will',
  'source', 'listed', 'available', 'information', 'document', 'documents',
])

/** Content words (length ≥ 4 or numbers) used for fact-overlap checks. */
export function contentTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw) continue
    if (/^\d+$/.test(raw) || (raw.length >= 4 && !STOPWORDS.has(raw))) {
      // Light stemming: return/returns, refund/refunds match.
      tokens.add(raw.length > 4 && raw.endsWith('s') ? raw.slice(0, -1) : raw)
    }
  }
  return tokens
}

/**
 * Structural guard (round 12): true when `finalText` drops the facts in
 * `sourceText` — it shares almost no content words with a substantive
 * source. Refusal phrasing alone is brittle; a final answer that
 * contains none of the consulted/own-doc facts is wrong whatever words
 * it uses.
 */
export function answerDropsFacts(finalText: string, sourceText: string): boolean {
  if (isNoInformationAnswer(sourceText)) return false
  const source = contentTokens(sourceText)
  if (source.size < 3) return false
  const final = contentTokens(finalText)
  // A dropped number (days, price, warranty years) is a dropped fact
  // even when the rest overlaps — live policy answer kept "refunds to
  // original payment method" but lost "within 15 days".
  for (const token of source) {
    if (/^\d+$/.test(token) && !final.has(token)) return true
  }
  let shared = 0
  for (const token of source) if (final.has(token)) shared += 1
  return shared / source.size < 0.35
}

/** True when the running state is retrieved passages, not a question. */
export function looksLikeRetrievedPassages(text: string): boolean {
  return /^\s*\[Chunk \d+\]/m.test(text)
}

/** True when the running state is support-classifier control lines. */
export function looksLikeClassifierLines(text: string): boolean {
  return /^CATEGORY:/m.test(text)
}

/**
 * The question an ask-another-agent step forwards to the callee.
 * Priority: an explicit question configured on the step; then the
 * user's original question whenever the running state is not itself a
 * question worth forwarding (B's refusal, B's retrieved passages,
 * classifier lines, or B's own draft answer after a file search that
 * did not cover the question); otherwise the running state (a graph
 * that deliberately rewrote the question before asking, or
 * trigger → ask where the state IS the user's question).
 */
export function resolveAgentCallQuestion(args: {
  configuredQuestion?: string
  state: string
  originalInput?: string
  /** B's own retrieval outcome status, when a file search already ran. */
  retrievalStatus?: string
}): string {
  const configured = args.configuredQuestion?.trim()
  if (configured) return configured
  const state = args.state?.trim() ?? ''
  const original = args.originalInput?.trim() ?? ''
  if (!state) return original
  if (!original || state === original) return state
  if (
    isNoInformationAnswer(state) ||
    looksLikeRetrievedPassages(state) ||
    looksLikeClassifierLines(state)
  ) {
    return original
  }
  // B already searched its own documents: whatever B drafted from that
  // (a refusal on a miss, or its own answer on a grounded always-ask)
  // is not the question — forward the user's real question so A
  // searches ITS documents for the right thing. A deliberate
  // question-rewrite step sets the step's configured question, or runs
  // before any file search, so its rewritten state still forwards.
  if (args.retrievalStatus) {
    return original
  }
  return state
}

/**
 * Should the ask step skip calling the other agent? Yes when B's own
 * documents already covered the question (grounded retrieval) and the
 * step is not set to always ask — B answers itself, and A's answer
 * never overwrites or fragments a complete own-documents answer.
 */
export function shouldSkipAgentCall(args: {
  retrievalStatus?: string
  alwaysAsk?: boolean
}): boolean {
  return args.alwaysAsk !== true && args.retrievalStatus === 'grounded'
}

/**
 * The honest complete answer when B's documents did not cover the
 * question and A also has no information: neither agent has it, said
 * plainly in one answer, nothing invented, no source/document names
 * (deployment-clean; the owner trace names A separately).
 */
export function buildNeitherHasItText(): string {
  return (
    "I don't have information about that in my documents, and the " +
    "connected agent I asked doesn't have it either. If you can share " +
    'more detail, or add a document that covers it, I can answer from that.'
  )
}

/**
 * Round 13 universal invariants (any agent pair/shape):
 * - A consulted agent's retrieved documents are legitimate sources
 *   for the caller (merged into the caller's run sources).
 * - A multi-part question's answer must keep every retrieved fact
 *   sentence that answers a part of it, even when the draft dropped it.
 * - Handled child-internal failures never leak as caller warnings.
 * - A pure own-domain (policy/store) question is not degraded by a
 *   consult that can only apologise.
 */
const POLICY_TERMS = /\b(return|returns|exchange|refund|refunds|shipping|delivery|payment|cod|cash on delivery|order status|cancel|cancellation|store hours|opening hours)\b/i
const PRODUCT_TERMS = /\b(fabric|price|cost|size|sizes|colour|color|material|collection|product|item|dress|shirt|shoes|bag|watch|phone|laptop|available in|stock|variant|model|spec|specification|dimensions|weight|ingredients|features)\b/i

/** Pure own-domain/policy question: policy terms, no product terms. */
export function isPurePolicyQuestion(question: string | undefined | null): boolean {
  const q = question?.trim() ?? ''
  if (!q || !POLICY_TERMS.test(q) || PRODUCT_TERMS.test(q)) return false
  // A named entity (capitalised words beyond sentence start) suggests
  // a product aspect only the consulted agent may cover.
  const entity = q.split(/\s+/).slice(1).some((w) => /^[A-Z][a-z]{2,}/.test(w))
  return !entity
}

/** Child-internal warning the caller handled: no-results searches etc. */
export function isHandledChildWarning(warning: string): boolean {
  if (/key/i.test(warning)) return false
  return /search did not return|retrieved 0|no relevant|no grounded|failed step:.*(retrieve|search|rag)|could not search|no documents/i.test(warning)
}

/**
 * Sentences from retrieved source texts that answer part of the
 * question but are missing from the final answer. A sentence counts
 * when it carries a number/date absent from the final answer, or
 * shares question content words while sharing almost none with the
 * final answer. Used to restore completeness, never to invent.
 */
export function missingSourceSentences(
  finalText: string,
  sourceTexts: readonly string[],
  question: string,
): string[] {
  const finalTokens = contentTokens(finalText)
  const questionTokens = contentTokens(question)
  // Only clauses of the question the final answer does not cover at
  // all can pull a sentence back — a complete single-part answer
  // never gains extra retrieved sentences.
  const clauses = question.split(/\band\b|,|;/i).map((c) => contentTokens(c))
  const uncovered = clauses.filter(
    (c) => c.size > 0 && ![...c].some((t) => finalTokens.has(t)),
  )
  if (clauses.length <= 1 || uncovered.length === 0) return []
  const uncoveredTokens = new Set(uncovered.flatMap((c) => [...c]))
  const missing: string[] = []
  for (const text of sourceTexts) {
    for (const raw of text.split(/(?<=[.!?])\s+/)) {
      const sentence = raw.replace(/^\[Chunk \d+\]\s*/, '').trim()
      if (sentence.length < 12) continue
      const tokens = contentTokens(sentence)
      if (tokens.size < 3) continue
      const droppedNumber = [...tokens].some(
        (t) => /^\d+$/.test(t) && !finalTokens.has(t),
      )
      const questionMatches = [...tokens].filter((t) => (uncoveredTokens.size ? uncoveredTokens : questionTokens).has(t)).length
      const sharedWithFinal = [...tokens].filter((t) => finalTokens.has(t)).length
      const bareYearOnly = [...tokens].every(
        (t) => !/^\d+$/.test(t) || finalTokens.has(t) || /^(19|20)\d{2}$/.test(t),
      )
      if (droppedNumber && !bareYearOnly && questionMatches >= 1 && sharedWithFinal / tokens.size < 0.5) {
        if (!missing.includes(sentence)) missing.push(sentence)
      }
    }
  }
  return missing.slice(0, 2)
}

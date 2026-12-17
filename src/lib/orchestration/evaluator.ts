/**
 * Critic / fact-checker evaluation (implementation plan Phase 9 + Phase 10).
 *
 * Provides output quality evaluation (accuracy, relevance, completeness,
 * groundedness) and failure recovery with retry/fallback policies.
 *
 * Modules it composes:
 *   - taskManager      — task lifecycle + retry counting
 *   - messageBus       — structured agent-to-agent feedback messages
 *   - contextManager   — shared run context (decisions, intermediate results)
 *   - messageBus / evaluation — persistence via the runs API
 */

import { chatCompletion, type AgentKey } from '@/lib/llm'
import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'
import { resolveRunAgentKey, resolveRunAgentKeys } from './resolveTeammate'
import { citedNamesAreReal } from '@/lib/workflow/citationPrompt'
import { isAgentPaused } from '@/lib/agents/paused'
import type { EnrichedSource } from '@/lib/rag/sources'

import { failTask } from './taskManager'
import { createMessage } from './messageBus'
import { addDecision } from './contextManager'
import type { AgentTask } from '@/lib/mongo/agentTasks'
import type { Agent } from '@/lib/mongo/agent'

/* ───────────────────────── types ───────────────────────── */

/** Scores produced by a critic evaluation. */
export type EvaluationScores = {
  accuracy: number
  relevance: number
  completeness: number
  groundedness: number
}

/** Result of evaluating one task's output. */
export type EvaluationResult = {
  taskId: string
  passed: boolean
  overallScore: number
  scores: EvaluationScores
  feedback: string[]
  /** Number of review cycles already applied to this task. */
  reviewCycle: number
  /**
   * True when the critic produced NO verdict at all — the provider
   * call failed, or the critic's output was unparsable. An
   * inconclusive evaluation must never fail the node it judged: the
   * caller accepts the output as-is (the event still records the
   * failure honestly). False for a real verdict, including a
   * deterministic invented-citation fail (that IS a verdict).
   */
  inconclusive: boolean
}

/** Retry policy for a task. */
export type RetryPolicy = {
  /** THE single retry cap for the whole product (R2): every run path
   * loops up to this number of retries — no second cap anywhere.
   * Reconciled 2026-12-02 (eval-fix Lane 1): the policy said 2 and the
   * agent/task default said 3 (`agent.maxRetryCount ?? 3`), and neither
   * was actually looped to. The single cap is 2. */
  maxRetries: number
  backoffMs: number
  /** Transient-error substrings (lowercased match): only these may be
   * retried. The old list carried the wrapper phrases 'No inference
   * provider answered' / 'Provider rejected the request' — every
   * provider failure matched those, so even a dead key or a bad model
   * was "retryable". The wrappers are NOT retryable signals; the
   * detail after the wrapper decides (a 503 / timeout retries, a
   * 400 / 401 / invalid key does not). */
  retryableErrors: string[]
  fallbackAgentId?: string
  fallbackModel?: string
}

/** Default retry policy. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  backoffMs: 1_000,
  retryableErrors: [
    'timeout',
    'timed out',
    '503',
    '502',
    '504',
    '429',
    'rate limit',
    'overloaded',
    'service unavailable',
    'bad gateway',
    'gateway timeout',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ECONNRESET',
    'fetch failed',
    'socket hang up',
    'temporarily unavailable',
    'try again',
  ],
  fallbackModel: undefined,
  fallbackAgentId: undefined,
}

/**
 * Is this error worth another attempt under the policy (R2)?
 *
 * A transient signal ANYWHERE in the text makes the error retryable.
 * The text the loops see is the provider chain's aggregate — it
 * lists every candidate's failure, joined with '; '. When the first
 * candidate 503s and the chain then walks the env candidates, the
 * aggregate also carries 'API key is not configured' for every
 * absent env key — terminal noise about setup, not about the
 * request. It must not veto the retry: on the re-walk the dead and
 * unconfigured candidates are skipped (dead keys) or fail without a
 * fetch (unconfigured), and the 503'd candidate gets its second
 * chance. The same holds for a 401 that precedes a 503: the dead
 * key is skipped on retry, the overloaded one is retried.
 *
 * Conversely an error with no transient signal is NOT retryable —
 * a pure 401 / 400 / 'invalid model' / 'not configured' aggregate
 * has nothing a retry could cure. Bare status codes are matched
 * with word boundaries so '400' never matches a token count like
 * '4000'. An error with no retryable detail — including the bare
 * 'No inference provider answered' wrapper with nothing after it —
 * is NOT retryable.
 */
export function isRetryableError(error: string, policy: RetryPolicy = DEFAULT_RETRY_POLICY): boolean {
  const text = (error ?? '').toLowerCase()
  // Word-boundary matching for every pattern: substring matching made
  // '503' fire on a token count like 5030 and 'timeout' fire inside
  // unrelated words, retrying failures a retry cannot cure.
  const bounded = (pattern: string): boolean => {
    const escaped = pattern.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text)
  }
  if ((policy.retryableErrors ?? []).some(bounded)) return true
  if (/\b(429|502|503|504)\b/.test(text)) return true
  return false
}

/** Hard cap on review cycles to prevent infinite debates (Phase 9). */
const MAX_REVIEW_CYCLES = 3

/** Threshold below which an evaluation fails and triggers revision. */
const EVALUATION_PASS_THRESHOLD = 0.7

/* ───────────────────────── evaluation ───────────────────────── */

/**
 * Evaluate a task's output using a critic/fact-checker agent.
 *
 * Scores accuracy, relevance, completeness, and groundedness on a 0-1 scale.
 * If overallScore >= EVALUATION_PASS_THRESHOLD the output passes.
 */
export async function evaluateTaskOutput(
  userId: string,
  workflowRunId: string,
  targetTaskId: string,
  evaluatorAgent: Agent | null,
  output: unknown,
  originalInput: string,
  reviewCycle: number,
  /**
   * The run's key (e.g. the caller's BYOK key): wins over the critic's
   * own key resolution (M15, same caller-first order as runWorkflow).
   * When absent the critic resolves its agent key itself.
   * `agentKeys`/`deadKeys` (B-M1/B-M5) share the run's candidate list +
   * dead-key set when the caller passes them; otherwise the list is
   * resolved here for this call.
   * `sources`: the retrieved sources the output was grounded in. The
   * evaluation prompt carries them, so `groundedness` is a real check
   * against retrieved text — not a guess — and any `Source: <name>`
   * citation naming a document that was not retrieved fails the
   * evaluation deterministically (see the citation check below).
   * When absent, groundedness is scored from the prompt alone.
   */
  options?: {
    agentKey?: AgentKey
    agentKeys?: AgentKey[]
    deadKeys?: Set<string>
    sources?: ReadonlyArray<EnrichedSource>
    /** Lead model fallback when the critic agent has no model of its own. */
    model?: string
  },
): Promise<EvaluationResult> {
  const db = await getDb()

  const sources = options?.sources ?? []
  const system = buildEvaluationSystemPrompt(evaluatorAgent)
  const prompt = buildEvaluationPrompt(originalInput, output, sources)

  // M15: the critic call runs on the run's key, not env-only — an
  // explicit caller key wins, else the critic's own key (agent → stored
  // for its provider → first stored). The critic row the orchestrator
  // passes may be projected (no userApiKey); the stored-key legs still
  // resolve from the critic's provider in that case.
  const agentKey =
    options?.agentKey ?? (await resolveRunAgentKey(evaluatorAgent, userId))
  const agentKeys =
    options?.agentKeys?.length
      ? options.agentKeys
      : await resolveRunAgentKeys(evaluatorAgent, userId, options?.agentKey)
  const completion = await chatCompletion({
    agentKey,
    agentKeys,
    deadKeys: options?.deadKeys,
    // Critic's own configured model wins; otherwise the lead model
    // the supervisor runs on — never a silent provider default when
    // either is configured (Lane B).
    ...((evaluatorAgent?.model ?? options?.model)
      ? { model: evaluatorAgent?.model ?? options?.model }
      : {}),
    system,
    prompt,
    maxTokens: 1024,
    temperature: 0.2,
    timeoutMs: 30_000,
  })

  if (!completion.ok) {
    const error = `No inference provider answered: ${completion.failures?.map((f) => f.message).join('; ') || 'unknown'}`
    // Record a failed evaluation event so the run trace shows what happened.
    await db.collection('execution_events').insertOne({
      userId,
      workflowRunId,
      agentId: evaluatorAgent ? String(evaluatorAgent._id) : 'system',
      taskId: targetTaskId,
      type: 'evaluation.created',
      payload: { error, overallScore: 0, passed: false },
      createdAt: new Date(),
    })
    return {
      taskId: targetTaskId,
      passed: false,
      overallScore: 0,
      scores: { accuracy: 0, relevance: 0, completeness: 0, groundedness: 0 },
      feedback: [error],
      reviewCycle,
      // No verdict: the critic never answered, so this must not fail
      // the node it was judging (see EvaluationResult.inconclusive).
      inconclusive: true,
    }
  }

  const parsed = parseEvaluation(completion.text)
  // Deterministic citation check (R1/R4): when at least one retrieved
  // source has a real document name, a `Source: <name>` citation
  // naming anything else is an invented citation — a real verdict,
  // not the LLM's opinion. Groundedness is capped and the evaluation
  // fails outright, even if the critic's own scores were high. When
  // no source carries a name (e.g. the orchestrator path, which only
  // has chunk text), names cannot be verified this way and the check
  // is skipped — the prompt-level groundedness score still applies.
  const namedSources = sources.filter(
    (source) => typeof source.documentName === 'string' && source.documentName.trim() !== '',
  )
  let inventedCitations: string[] = []
  if (namedSources.length > 0) {
    const outputText = typeof output === 'string' ? output : JSON.stringify(output ?? '')
    const check = citedNamesAreReal(outputText, sources)
    inventedCitations = check.invented
    if (!check.ok) {
      parsed.groundedness = Math.min(parsed.groundedness, 0.2)
      parsed.feedback.push(
        `The output cites ${inventedCitations.map((name) => `"${name}"`).join(', ')}, which ${inventedCitations.length === 1 ? 'was' : 'were'} not among the retrieved sources (${namedSources.map((source) => source.documentName).join(', ')}). Remove or correct the citation.`,
      )
    }
  }
  const overallScore =
    (parsed.accuracy + parsed.relevance + parsed.completeness + parsed.groundedness) /
    4
  // An invented citation fails the evaluation outright (above). An
  // unparseable critic output is inconclusive, not a fail — unless the
  // deterministic check just produced a real verdict.
  // Per-criterion floor: a high average must not pass an output the
  // critic scored accuracy 0 — wrong-but-relevant is still wrong.
  const passed =
    inventedCitations.length > 0
      ? false
      : overallScore >= EVALUATION_PASS_THRESHOLD && parsed.accuracy >= 0.5
  const inconclusive = parsed.unparseable && inventedCitations.length === 0

  const evaluation = {
    userId,
    workflowRunId,
    targetTaskId,
    evaluatorAgentId: evaluatorAgent ? String(evaluatorAgent._id) : 'system',
    scores: parsed,
    overallScore,
    passed,
    inconclusive,
    feedback: parsed.feedback,
    reviewCycle,
    createdAt: new Date(),
  }

  const result = await db.collection('agent_evaluations').insertOne(evaluation)

  await db.collection('execution_events').insertOne({
    userId,
    workflowRunId,
    agentId: evaluatorAgent ? String(evaluatorAgent._id) : 'system',
    taskId: targetTaskId,
    messageId: String(result.insertedId),
    type: 'evaluation.created',
    payload: { overallScore, passed, inconclusive, feedback: parsed.feedback },
    createdAt: new Date(),
  })

  // Record the critic's decision in shared context. An inconclusive
  // evaluation is neither an approval nor a revision request — the
  // output was not judged — so it gets its own decision value instead
  // of borrowing one of the two verdicts.
  await addDecision(
    userId,
    workflowRunId,
    evaluatorAgent?._id ?? 'system',
    inconclusive ? 'output_not_judged' : passed ? 'output_approved' : 'output_needs_revision',
    parsed.feedback.join('; '),
  )

  return {
    taskId: targetTaskId,
    passed,
    overallScore,
    scores: parsed,
    feedback: parsed.feedback,
    reviewCycle,
    inconclusive,
  }
}

/** Build the critic system prompt. */
function buildEvaluationSystemPrompt(evaluatorAgent: Agent | null): string {
  const base =
    'You are a critic / fact-checker agent in the AgentFlow multi-agent platform.\n' +
    'Your job is to evaluate another agent\u2019s output and score it on four criteria,\n' +
    'each from 0 to 1:\n' +
    '  - accuracy:    Is the information factually correct?\n' +
    '  - relevance:   Does it answer the user\u2019s actual request?\n' +
    '  - completeness: Does it cover all parts of the request?\n' +
    '  - groundedness: Are claims supported by provided context / sources?\n\n' +
    'Return ONLY valid JSON matching this schema:\n' +
    '{\n' +
    '  "accuracy": number (0-1),\n' +
    '  "relevance": number (0-1),\n' +
    '  "completeness": number (0-1),\n' +
    '  "groundedness": number (0-1),\n' +
    '  "feedback": ["string", ...]  // specific, actionable issues to fix\n' +
    '}\n' +
    'No markdown fences, no extra text.'

  if (evaluatorAgent?.systemPrompt && evaluatorAgent.systemPrompt.trim()) {
    return `${evaluatorAgent.systemPrompt.trim()}\n\n${base}`
  }
  return base
}

/** Build the evaluation user prompt. When retrieved sources are
 * supplied, they ride along so `groundedness` is judged against real
 * retrieved text — a claim (or a `Source: <name>` citation) with no
 * support in the sources below must score groundedness low. */
function buildEvaluationPrompt(
  originalInput: string,
  output: unknown,
  sources: ReadonlyArray<EnrichedSource> = [],
): string {
  const sourcesBlock =
    sources.length === 0
      ? ''
      : `\n\nRetrieved sources (the ONLY sources the output may rely on or cite):\n${sources
          .map(
            (source, index) =>
              `[Source ${index + 1}]${typeof source.documentName === 'string' && source.documentName.trim() ? ` ${source.documentName.trim()}` : ''}\n${source.text}`,
          )
          .join('\n\n')}\n\nScore groundedness against these sources only: a statement or citation with no support in them scores groundedness 0. Cite only the document names listed above; naming any other document fails groundedness.`
  return `Original request:\n${originalInput}\n\nOutput to evaluate:\n${JSON.stringify(output, null, 2)}${sourcesBlock}\n\nScore the output and list specific feedback.`
}

/** Derive actionable feedback from scores when the critic gave none. */
function feedbackFromScores(scores: EvaluationScores): string[] {
  const weak = (['accuracy', 'relevance', 'completeness', 'groundedness'] as const).filter(
    (key) => scores[key] < EVALUATION_PASS_THRESHOLD,
  )
  if (weak.length === 0) return ['No issues raised by the critic.']
  return [
    `Critic scored ${weak.map((key) => `${key} ${scores[key].toFixed(2)}`).join(', ')} — below the ${EVALUATION_PASS_THRESHOLD} pass threshold; revise the output to fix the weakest criteria first.`,
  ]
}

/**
 * Parse evaluation JSON from LLM output, with safe defaults.
 * Never returns an empty feedback string: when the critic's JSON
 * carries no usable feedback, the feedback is derived from the
 * scores (which criteria fell below the pass threshold), so a
 * revision loop always has something concrete to address.
 */
export function parseEvaluation(text: string): EvaluationScores & { feedback: string[]; unparseable: boolean } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    const match = text.match(/\{[\s\S]*\}/)
    if (!match) {
      return {
        accuracy: 0,
        relevance: 0,
        completeness: 0,
        groundedness: 0,
        feedback: ['Could not parse evaluation output.'],
        unparseable: true,
      }
    }
    try {
      raw = JSON.parse(match[0])
    } catch {
      return {
        accuracy: 0,
        relevance: 0,
        completeness: 0,
        groundedness: 0,
        feedback: ['Could not parse evaluation output.'],
        unparseable: true,
      }
    }
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      accuracy: 0,
      relevance: 0,
      completeness: 0,
      groundedness: 0,
      feedback: ['Could not parse evaluation output.'],
      unparseable: true,
    }
  }
  const obj = raw as Record<string, unknown>
  const clamp = (value: unknown): number => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0
  }

  const scores: EvaluationScores = {
    accuracy: clamp(obj.accuracy),
    relevance: clamp(obj.relevance),
    completeness: clamp(obj.completeness),
    groundedness: clamp(obj.groundedness),
  }
  // Feedback is never an empty string: a missing/empty/non-string
  // feedback field falls back to score-derived guidance, and empty
  // entries inside an array are dropped.
  let feedback: string[]
  if (Array.isArray(obj.feedback)) {
    feedback = obj.feedback.map((f) => String(f).trim()).filter((f) => f.length > 0).slice(0, 10)
  } else if (typeof obj.feedback === 'string' && obj.feedback.trim()) {
    feedback = [obj.feedback.trim()]
  } else {
    feedback = []
  }
  if (feedback.length === 0) feedback = feedbackFromScores(scores)

  return { ...scores, feedback, unparseable: false }
}

/* ───────────────────────── recovery ───────────────────────── */

/**
 * Determine whether a task should be retried, reassigned to a fallback,
 * or stopped, based on its error and retry policy.
 *
 * Returns:
 *   - { action: 'retry', policy } — retry the same task
 *   - { action: 'fallback', policy, fallbackAgentId } — retry with fallback agent/model
 *   - { action: 'stop', reason } — do not retry; surface the failure
 */
export function decideRecovery(
  task: AgentTask,
  error: string,
  policy: RetryPolicy,
): {
  action: 'retry' | 'fallback' | 'stop'
  policy: RetryPolicy
  fallbackAgentId?: string
  fallbackModel?: string
  reason?: string
} {
  const alreadyRetried = task.retryCount || 0

  // Hard limit: never retry past the single policy cap (R2). The
  // task/agent `maxRetries` field is NOT consulted here any more —
  // it disagreed with the policy (3 vs 2) and neither was looped to.
  if (alreadyRetried >= policy.maxRetries) {
    return {
      action: 'stop',
      policy,
      reason: `Maximum retry count (${policy.maxRetries}) exceeded.`,
    }
  }

  // Is this error retryable? Only transient/provider errors retry —
  // a dead key, a bad model, or a 400 stops at once (isRetryableError
  // checks the non-retryable signals first).
  const isRetryable = isRetryableError(error, policy)

  if (!isRetryable) {
    return {
      action: 'stop',
      policy,
      reason: `Non-retryable error: ${error}`,
    }
  }

  // If a fallback agent/model is configured, prefer reassignment.
  if (policy.fallbackAgentId || policy.fallbackModel) {
    return {
      action: 'fallback',
      policy,
      fallbackAgentId: policy.fallbackAgentId,
      fallbackModel: policy.fallbackModel,
    }
  }

  return { action: 'retry', policy }
}

/**
 * Apply a backoff delay before a retry.
 */
export async function waitForBackoff(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Check whether a task has exhausted its review cycles and should stop
 * being revised (Phase 9: hard maximum of 2-3 review cycles).
 */
export function isReviewExhausted(reviewCycle: number): boolean {
  return reviewCycle >= MAX_REVIEW_CYCLES
}

/**
 * Find the user's critic / fact-checker agent, if one exists (Phase 9
 * lookup, shared by the orchestrator and the supervisor). Returns null
 * when there is none — the caller then uses the built-in default
 * critic (the system prompt in this module, no agent row needed),
 * never skips evaluation.
 */
export async function findCriticAgent(
  userId: string,
  excludeAgentId?: string | null,
): Promise<Agent | null> {
  const db = await getDb()
  const rows = (await db
    .collection('agents')
    .find({ userId, role: { $in: ['critic', 'fact_checker'] } })
    .sort({ createdAt: 1 })
    .toArray()) as unknown as Agent[]
  // Never the agent judging itself, never a paused critic. When every
  // stored critic is excluded/paused the built-in default critic runs.
  return (
    rows.find(
      (row) =>
        !isAgentPaused(row) &&
        (!excludeAgentId || String(row._id) !== String(excludeAgentId)),
    ) ?? null
  )
}

/** Outcome of the shared evaluate → revise → re-evaluate loop. */
export type CriticReviewResult =
  | {
      accepted: true
      output: unknown
      evaluation: EvaluationResult
      /** Revision attempts actually made (0 when the first evaluation passed). */
      revisions: number
      /** Surfaced verdict notes (inconclusive / revise) — never silent. */
      warnings?: string[]
    }
  | {
      accepted: false
      output: unknown
      evaluation: EvaluationResult | null
      error: string
      revisions: number
      warnings?: string[]
    }

/**
 * The one critic loop every run path shares (R1): evaluate the output,
 * revise it on the critic's feedback and re-evaluate, up to
 * MAX_REVIEW_CYCLES revisions. An inconclusive evaluation (the critic
 * never produced a verdict) ACCEPTS the output — a critic that cannot
 * judge must not fail the node it was judging. A real fail revises;
 * review cycles exhausted, or a revision that itself fails, rejects.
 *
 * The caller owns persistence of revisions through `onRevised` (update
 * previous results / shared context) and counting through
 * `onEvaluated`/`onRevised`. The loop itself only decides.
 */
export async function evaluateAndReviseOutput(args: {
  userId: string
  workflowRunId: string
  taskId: string
  /** The critic agent, or null for the built-in default critic. */
  critic: Agent | null
  output: unknown
  originalInput: string
  sources?: ReadonlyArray<EnrichedSource>
  /** The agent whose output is being revised (null = system). */
  agent: Agent | null
  previousResults: Record<string, unknown>
  keyOptions?: { agentKey?: AgentKey; agentKeys?: AgentKey[]; deadKeys?: Set<string> }
  onEvaluated?: (evaluation: EvaluationResult) => void
  onRevised?: (output: unknown) => Promise<void> | void
}): Promise<CriticReviewResult> {
  const { userId, workflowRunId, taskId, originalInput, agent, previousResults } = args
  // An agent never criticises itself: fall back to the built-in critic.
  const critic =
    args.critic && agent && String(args.critic._id) === String(agent._id)
      ? null
      : args.critic && isAgentPaused(args.critic)
        ? null
        : args.critic
  const warnings: string[] = []
  let acceptedOutput: unknown = args.output
  let reviewCycle = 0
  let revisions = 0

  while (true) {
    const evaluation = await evaluateTaskOutput(
      userId,
      workflowRunId,
      taskId,
      critic,
      acceptedOutput,
      originalInput,
      reviewCycle,
      {
        ...(args.keyOptions ?? {}),
        ...(args.sources ? { sources: args.sources } : {}),
      },
    )
    args.onEvaluated?.(evaluation)

    if (evaluation.inconclusive) {
      warnings.push(
        'The critic could not judge this output (no verdict), so it was accepted unchecked — not approved.',
      )
    } else if (!evaluation.passed) {
      warnings.push(
        `The critic asked for a revision (score ${evaluation.overallScore.toFixed(2)}): ${evaluation.feedback.join('; ')}`,
      )
    }
    // Pass, or no verdict at all: the output stands.
    if (evaluation.passed || evaluation.inconclusive) {
      return {
        accepted: true,
        output: acceptedOutput,
        evaluation,
        revisions,
        ...(warnings.length ? { warnings } : {}),
      }
    }

    if (isReviewExhausted(reviewCycle)) {
      return {
        accepted: false,
        output: acceptedOutput,
        evaluation,
        error: 'Review cycles exhausted',
        revisions,
        ...(warnings.length ? { warnings } : {}),
      }
    }

    // Revise based on critic feedback, then re-evaluate the revision.
    const revision = await retryTaskWithFeedback(
      taskId,
      userId,
      workflowRunId,
      agent,
      evaluation.feedback,
      originalInput,
      previousResults,
      DEFAULT_RETRY_POLICY.backoffMs,
      { ...(args.keyOptions ?? {}), draft: acceptedOutput },
    )
    reviewCycle += 1
    revisions += 1

    if (!revision.ok) {
      return {
        accepted: false,
        output: acceptedOutput,
        evaluation,
        error: revision.error ?? 'Revision failed',
        revisions,
        ...(warnings.length ? { warnings } : {}),
      }
    }

    acceptedOutput = revision.output
    await args.onRevised?.(acceptedOutput)
  }
}

/* ───────────────────────── retry with revision ───────────────────────── */

/**
 * Retry a failed task: increment retry count, emit a feedback message, and
 * re-execute the task with the critic's feedback included in the prompt.
 *
 * Returns the new task execution result.
 */
export async function retryTaskWithFeedback(
  taskId: string,
  userId: string,
  workflowRunId: string,
  agent: Agent | null,
  feedback: string[],
  originalInput: string,
  previousResults: Record<string, unknown>,
  backoffMs: number = DEFAULT_RETRY_POLICY.backoffMs,
  /**
   * The run's key (e.g. the caller's BYOK key): wins over the agent's own
   * key resolution (M15, same caller-first order as runWorkflow). When
   * absent the agent resolves its key itself. `agentKeys`/`deadKeys`
   * (B-M1/B-M5) share the run's candidate list + dead-key set when the
   * caller passes them; otherwise the list is resolved here.
   */
  options?: {
    agentKey?: AgentKey
    agentKeys?: AgentKey[]
    deadKeys?: Set<string>
    /** The draft under review — the revision prompt must include it. */
    draft?: unknown
  },
): Promise<{
  ok: boolean
  output?: unknown
  error?: string
  durationMs: number
}> {
  const db = await getDb()
  const start = Date.now()

  // The backoff is waited here, on every retry path, so a retry never fires
  // immediately after the failure that caused it.
  if (backoffMs > 0) await waitForBackoff(backoffMs)

  // Increment retry count on the task.
  const updated = await db
    .collection('agent_tasks')
    .findOneAndUpdate(
      { _id: new ObjectId(taskId), userId, workflowRunId },
      {
        $inc: { retryCount: 1 },
        $set: { status: 'retrying', updatedAt: new Date() },
      },
      { returnDocument: 'after' },
    )

  const retryCount = (updated as unknown as { retryCount?: number })?.retryCount ?? 0

  // Emit a feedback message so the trace shows why we're retrying.
  await createMessage({
    userId,
    workflowId: workflowRunId,
    workflowRunId,
    fromAgentId: agent?._id ?? 'system',
    toAgentId: agent?._id ?? undefined,
    taskId,
    type: 'feedback',
    text: feedback.join('; '),
    payload: { retryCount, feedback },
    priority: 'high',
  })

  // Build a revision prompt that includes the critic feedback.
  const system = buildRevisionSystemPrompt(agent, feedback)
  const prompt = buildRevisionPrompt(originalInput, previousResults, options?.draft)

  // M15: the retry call runs on the run's key, not env-only — an explicit
  // caller key wins, else this agent's own key (agent → stored for its
  // provider → first stored).
  const agentKey =
    options?.agentKey ?? (await resolveRunAgentKey(agent, userId))
  const agentKeys = options?.agentKeys?.length
    ? options.agentKeys
    : await resolveRunAgentKeys(agent, userId, options?.agentKey)
  const completion = await chatCompletion({
    agentKey,
    agentKeys,
    deadKeys: options?.deadKeys,
    ...(agent?.model ? { model: agent.model } : {}),
    system,
    prompt,
    maxTokens: agent?.maxTokenBudget ?? 2048,
    temperature: 0.4,
    timeoutMs: 30_000,
  })

  if (!completion.ok || !completion.text.trim()) {
    const error = completion.ok
      ? `Revision by ${agent?.name ?? 'the agent'} came back empty.`
      : `No inference provider answered: ${completion.failures?.map((f) => f.message).join('; ') || 'unknown'}`
    await failTask(taskId, userId, workflowRunId, error)
    return { ok: false, error, durationMs: Date.now() - start }
  }

  const output = completion.text

  await db
    .collection('agent_tasks')
    .updateOne(
      { _id: new ObjectId(taskId), userId, workflowRunId },
      {
        $set: {
          status: 'completed',
          output,
          completedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    )

  await createMessage({
    userId,
    workflowId: workflowRunId,
    workflowRunId,
    fromAgentId: agent?._id ?? 'system',
    toAgentId: undefined,
    taskId,
    type: 'result',
    text: output,
    payload: { nodeId: taskId, provider: completion.provider, model: completion.model, retried: true },
  })

  await addDecision(
    userId,
    workflowRunId,
    agent?._id ?? 'system',
    'output_revised',
    `Revised after retry #${retryCount}.`,
  )

  return {
    ok: true,
    output,
    durationMs: Date.now() - start,
  }
}

/** System prompt for a revision attempt. */
function buildRevisionSystemPrompt(agent: Agent | null, feedback: string[]): string {
  const base =
    'You are revising your previous output based on critic feedback.\n' +
    'Address every point in the feedback and produce an improved result.\n' +
    'Return only the revised output, no explanations.\n'

  const agentPrompt = agent?.systemPrompt && agent.systemPrompt.trim()
    ? `Agent instructions: ${agent.systemPrompt.trim()}\n\n`
    : ''

  const feedbackList = feedback.map((f) => `- ${f}`).join('\n')

  return `${agentPrompt}${base}Critic feedback to address:\n${feedbackList}`
}

/** User prompt for a revision attempt. */
function buildRevisionPrompt(
  originalInput: string,
  previousResults: Record<string, unknown>,
  draft?: unknown,
): string {
  const fmt = (value: unknown): string =>
    typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value))
  const prior = Object.entries(previousResults)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([nodeId, output]) => `Result from "${nodeId}":\n${fmt(output)}`)
    .join('\n\n---\n\n')
  const draftBlock =
    draft !== undefined && draft !== null && String(draft).trim() !== ''
      ? `\n\nDraft under review (revise THIS text, do not invent a replacement from scratch):\n${fmt(draft)}`
      : ''

  return `Original request:\n${originalInput}\n\nPrevious results:\n${prior || '(none)'}${draftBlock}\n\nProduce the revised output addressing the feedback above.`
}

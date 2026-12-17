import { asDurationMs } from '@/lib/format'
import type { WorkflowGraph } from './workflow'

/**
 * Stored per-step run results (run-step-summary, Lane A, S1 + S4).
 *
 * Every executed workflow step writes one StoredStep into its run record
 * (`steps` on the `workflow_runs` row), in execution order, so the run
 * history and the RAG Ask surface can say what each step did instead of
 * answering "no information". Additive only: rows written before this
 * change carry no `steps` field and must still load and display — readers
 * treat a missing field as "no step data", never as an error.
 *
 * Bounds (chosen here, single source of truth for every writer):
 * - summary / error / failure message: 500 chars each (matches the
 *   in-memory trace's existing 500-char slice in runWorkflow.ts).
 * - steps per run: 200 (a 200-step run stores at most ~100 KB of step
 *   text; anything past the cap is dropped, never stored unbounded).
 * - failures per step: 20 per-attempt records.
 *
 * S4: no key material is ever stored. `toStoredSteps` /
 * `normalizeStoredSteps` scrub every text field twice: first against
 * the run's known secret values (the exact split/join pattern of
 * `scrubKeyFromMessage` in src/lib/llm.ts — that function stays private
 * to llm.ts because the phase-3 LLM fake does not export it, so the
 * pattern is applied here rather than imported), then against generic
 * key-shaped tokens (sk-…, sk-ant-…, gsk_…, xox…-, AIza…, hf_…,
 * nvapi-…). Per-attempt `failures` are stored whitelist-only
 * (provider/status/message/model/source/keyLast4) — last-4 only, never
 * key material — and their messages are scrubbed and capped the same way.
 */
export const MAX_STEP_SUMMARY_CHARS = 500
export const MAX_STEP_ERROR_CHARS = 500
export const MAX_STEP_FAILURE_MESSAGE_CHARS = 500
export const MAX_STEPS_PER_RUN = 200
export const MAX_FAILURES_PER_STEP = 20

export type StoredStepStatus = 'ok' | 'failed' | 'skipped'

export type StoredStepFailure = {
  provider: string
  status?: number
  message: string
  model?: string
  source?: string
  /** Last 4 of the key that was tried, when known — never key material. */
  keyLast4?: string
}

export type StoredStep = {
  nodeId: string
  name: string
  type: string
  status: StoredStepStatus
  /** Trimmed per-step output/summary, scrubbed, at most MAX_STEP_SUMMARY_CHARS. */
  summary: string
  durationMs: number
  /** Failure reason, present when the step failed; scrubbed, capped. */
  error?: string
  /** Per-attempt records (failover attempts), last-4 only. */
  failures?: StoredStepFailure[]
  /**
   * Support workflow (S3): the classifier step's structured
   * classification, so the run record shows what was classified.
   */
  classification?: {
    category: string
    kbNeeded: boolean
    searchQuery: string
  }
  /** Support workflow (S3): the route a condition step tested ('A'–'D'). */
  route?: string
  /** Support workflow (S2): the suggest step's generated questions. */
  suggestions?: string[]
  /**
   * Agent-to-agent (Phase 1, A4/I3, extend-only): the agent this step
   * asked, and the child run that answered. Rows written before this
   * change carry no field and must still load and display — readers
   * treat a missing field as "no asked agent", never as an error.
   */
  askedAgent?: {
    agentId: string
    agentName: string
    runId: string
    /** Exact question forwarded to the asked agent (owner trace only). */
    question?: string
  }
}

/** Loose input shape accepted by the step writers (trace steps, node results, client JSON). */
export type StepLike = {
  nodeId?: unknown
  name?: unknown
  type?: unknown
  ok?: unknown
  status?: unknown
  durationMs?: unknown
  summary?: unknown
  /** Client-supplied alias for the trimmed output. */
  output?: unknown
  error?: unknown
  failures?: unknown
  classification?: unknown
  route?: unknown
  suggestions?: unknown
  /** Agent-to-agent (Phase 1, A4/I3): { agentId, agentName, runId }. */
  askedAgent?: unknown
}

const KEY_SHAPES: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /gsk_[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /hf_[A-Za-z0-9]{20,}/g,
  /nvapi-[A-Za-z0-9_-]{10,}/g,
]

/**
 * Scrub key material out of one text field (S4). Exact secrets first
 * (the `scrubKeyFromMessage` pattern: split on the secret, join with
 * `[redacted]` — secrets shorter than 8 chars are skipped so a short
 * substring can never mangle ordinary text), then generic key-shaped
 * tokens the caller does not know. Never throws; non-strings become ''.
 */
export function scrubStepText(value: unknown, secrets?: ReadonlyArray<string | undefined>): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  let text = value
  for (const secret of secrets ?? []) {
    if (typeof secret === 'string' && secret.length >= 8) {
      text = text.split(secret).join('[redacted]')
    }
  }
  for (const shape of KEY_SHAPES) {
    shape.lastIndex = 0
    text = text.replace(shape, '[redacted]')
  }
  return text
}

function clipText(value: unknown, max: number, secrets?: ReadonlyArray<string | undefined>): string {
  return scrubStepText(value, secrets).slice(0, max)
}

function clipPlain(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function asStepStatus(step: StepLike): StoredStepStatus {
  if (step.status === 'ok' || step.status === 'failed' || step.status === 'skipped') return step.status
  return step.ok === false ? 'failed' : 'ok'
}

function asStoredFailure(raw: unknown, secrets?: ReadonlyArray<string | undefined>): StoredStepFailure | null {
  if (!raw || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  const message = clipText(f.message, MAX_STEP_FAILURE_MESSAGE_CHARS, secrets)
  const failure: StoredStepFailure = {
    provider: clipPlain(f.provider, 60) || 'unknown',
    message,
  }
  const status = Number(f.status)
  if (Number.isFinite(status)) failure.status = Math.round(status)
  const model = clipPlain(f.model, 120)
  if (model) failure.model = model
  const source = clipPlain(f.source, 60)
  if (source) failure.source = source
  const keyLast4 = clipPlain(f.keyLast4, 12)
  if (keyLast4) failure.keyLast4 = keyLast4
  return failure
}

/**
 * Map trace-like steps to the stored shape: trimmed, scrubbed, bounded.
 * Total (never throws): malformed entries are coerced, a non-array input
 * becomes [], and the run is capped at MAX_STEPS_PER_RUN. Recording must
 * never stop a run, so writers call this inside their existing
 * `.catch(() => undefined)` / try-catch record blocks.
 */
export function toStoredSteps(
  steps: readonly StepLike[] | undefined | null,
  secrets?: ReadonlyArray<string | undefined>,
): StoredStep[] {
  if (!Array.isArray(steps)) return []
  return steps.slice(0, MAX_STEPS_PER_RUN).map((raw) => {
    const step: StepLike = raw && typeof raw === 'object' ? raw : {}
    const status = asStepStatus(step)
    const stored: StoredStep = {
      nodeId: clipPlain(step.nodeId, 120),
      name: clipPlain(step.name, 120),
      type: clipPlain(step.type, 120),
      status,
      summary: clipText(step.summary ?? step.output, MAX_STEP_SUMMARY_CHARS, secrets),
      durationMs: asDurationMs(step.durationMs) ?? 0,
    }
    const error = clipText(step.error, MAX_STEP_ERROR_CHARS, secrets)
    if (error) stored.error = error
    if (Array.isArray(step.failures)) {
      const failures = step.failures
        .slice(0, MAX_FAILURES_PER_STEP)
        .map((f) => asStoredFailure(f, secrets))
        .filter((f): f is StoredStepFailure => f !== null)
      if (failures.length > 0) stored.failures = failures
    }
    // Support workflow (S3/S2, extend-only): the classifier's structured
    // classification, a condition step's route, and a suggest step's
    // questions ride on the stored step, scrubbed and capped like the
    // summary. A missing/invalid value is dropped, never stored.
    if (step.classification && typeof step.classification === 'object') {
      const c = step.classification as Record<string, unknown>
      const category = clipPlain(c.category, 120)
      const searchQuery = clipText(c.searchQuery, MAX_STEP_SUMMARY_CHARS, secrets)
      if (category) {
        stored.classification = {
          category,
          kbNeeded: c.kbNeeded === true || c.kbNeeded === 'yes',
          searchQuery,
        }
      }
    }
    if (typeof step.route === 'string' && step.route.trim()) {
      stored.route = clipPlain(step.route, 4)
    }
    if (Array.isArray(step.suggestions)) {
      const suggestions = step.suggestions
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .slice(0, 10)
        .map((s) => clipText(s, MAX_STEP_SUMMARY_CHARS, secrets))
      if (suggestions.length > 0) stored.suggestions = suggestions
    }
    // Agent-to-agent (Phase 1, A4/I3, extend-only): the agent this step
    // asked, and the child run that answered. Ids are clipped like other
    // fields; the run id is stored verbatim (never truncated); all three
    // values are scrubbed like the summary, so no key material is ever
    // stored. A missing/invalid value is dropped, never stored — all
    // three parts must be present non-empty strings, or the field is
    // omitted and the step reads exactly as before this change.
    if (step.askedAgent && typeof step.askedAgent === 'object') {
      const a = step.askedAgent as Record<string, unknown>
      const agentId = scrubStepText(a.agentId, secrets).slice(0, 120).trim()
      const agentName = scrubStepText(a.agentName, secrets).slice(0, 120).trim()
      const runId = scrubStepText(a.runId, secrets).trim()
      if (agentId && agentName && runId) {
        const question = scrubStepText(a.question, secrets).slice(0, 500).trim()
        stored.askedAgent = { agentId, agentName, runId, ...(question ? { question } : {}) }
      }
    }
    return stored
  })
}

/**
 * Validate + normalise a client-supplied `steps` array (POST
 * /api/agents/runs): the same bounds and scrubbing as `toStoredSteps`,
 * with no known run secrets — only the generic key-shape scrub applies.
 * Non-array input becomes [] (the caller omits the field then).
 */
export function normalizeStoredSteps(input: unknown): StoredStep[] {
  return toStoredSteps(Array.isArray(input) ? (input as StepLike[]) : undefined)
}

export type WorkflowRun = {
  _id?: string
  userId: string
  agentId?: string

  /** Workflow graph at execution time (snapshot) */
  workflow?: WorkflowGraph

  /** Optional original input payload */
  input?: Record<string, unknown>

  /** Optional output payload (or summary) */
  output?: Record<string, unknown>

  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | 'paused'
  error?: {
    name?: string
    message?: string
    stack?: string
    [key: string]: unknown
  }

  startedAt?: Date
  finishedAt?: Date

  /** Arbitrary metadata for debugging/analytics */
  metadata?: Record<string, unknown>

  /**
   * Per-step results for this run, in execution order (run-step-summary,
   * Lane A). Additive: rows written before this change have no field.
   */
  steps?: StoredStep[]

  /**
   * Agent-to-agent (Phase 1, A4/I3): the parent run's id, when this run
   * was itself asked by another agent's step. Top-level runs carry no
   * field. Set by runWorkflow from the incoming agent-call context.
   */
  parentRunId?: string

  createdAt: Date
}

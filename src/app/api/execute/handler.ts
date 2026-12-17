import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { ObjectId, type Db, type Document, type WithId } from 'mongodb'

import { rateLimit } from '@/lib/rateLimit'
import { getClientIp } from '@/lib/rateLimit'
import { isCrossOriginRequest } from '@/lib/originCheck'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { getOptionalAuth, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { isDbError, isServerConfigError, logError } from '@/lib/api/errors'
import { parseAgentKey, type ByokKey } from '@/lib/byok'
import { MAX_INPUT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { getDb } from '@/lib/mongo/mongo'
import { PAUSED_MESSAGE, isAgentPaused } from '@/lib/agents/paused'
import { DRAFT_NOT_LIVE_MESSAGE, isAgentLive } from '@/lib/agents/status'
import { runWorkflow, validateExecuteHistory, type RunWorkflowResult } from '@/lib/workflow/runWorkflow'
import { enqueueRun } from '@/lib/engine/queue'
import { planForUser } from '@/lib/billing/plans'
import { checkEntitlement } from '@/lib/billing/entitlements'
import { getMonthlyUsage, recordUsage } from '@/lib/billing/metering'
import type { SubscriptionLike } from '@/lib/payments'
import { executeWorkflow } from '@/lib/workflow/executor'
import { validateGuestWorkflow } from '@/lib/workflow/guestValidation'
import { hasUsableTopK, parseTopK } from '@/lib/rag/grounding'
import type { HistoryTurn } from '@/lib/workflow/nodeRunner'
import { createEventStreamResponse } from '@/lib/workflow/executeStream'
import {
  deploymentAnswerText,
  sanitizeTraceForDeployment,
  sanitizeTraceStepForDeployment,
  stripSourceMarkers,
} from '@/lib/workflow/sourceVisibility'

// The model call below can take most of half a minute on a cold provider; the
// route has to declare the budget or Vercel cuts the function off first.

type AuthContext = {
  db: Db
  userId: string
  /** Set when the caller authenticated with an API key rather than a cookie. */
  keyId: ObjectId | null
  /** Coordinator amendment A2 (Lane A): the agent a per-agent key was
   * made for, or null for a manual key / a session cookie. A per-agent
   * key authorizes only its own agent. */
  keyAgentId: string | null
}

/**
 * Accepts either an `Authorization: Bearer sk_live_…` key (the point of a
 * public API) or the dashboard's session cookie. Keys are stored hashed, so a
 * leaked database does not yield working credentials.
 */
async function authenticate(request: NextRequest): Promise<AuthContext | { error: string; status: number }> {
  const header = request.headers.get('authorization')

  if (header) {
    if (!header.startsWith('Bearer ')) {
      return { error: 'Authorization header must use the Bearer scheme.', status: 400 }
    }

    const rawKey = header.slice(7).trim()
    if (!rawKey) return { error: 'Empty bearer token.', status: 400 }
    if (rawKey.length > 512) return { error: 'Invalid API key.', status: 401 }

    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
    const db = await getDb()
    const key = await db.collection('personal_api_keys').findOne({ keyHash })

    if (!key) return { error: 'Invalid API key.', status: 401 }
    // Coordinator amendment A2 (Lane A): Lane B issues per-agent keys
    // as personal_api_keys rows carrying an agentId; a manual key has
    // none. Lane B stores that agentId as an ObjectId, while test seeds
    // may store the hex string — both forms mean the same agent, so
    // normalize either to the hex string. The row's agentId rides the
    // auth context so prepareExecute can scope the key to its own agent.
    const keyAgentId =
      key.agentId instanceof ObjectId
        ? key.agentId.toHexString()
        : typeof key.agentId === 'string' && key.agentId
          ? key.agentId
          : null
    return { db, userId: String(key.userId), keyId: key._id, keyAgentId }
  }

  const token = await getSessionTokenFromCookies()
  if (!token) {
    return { error: GUEST_LOGIN_REQUIRED, status: 401 }
  }

  try {
    const payload = await verifyJwtSession(token)
    return { db: await getDb(), userId: String(payload.sub), keyId: null, keyAgentId: null }
  } catch (error) {
    // DB/config fault is a plain 503, not "log in again" (merge round).
    if (isDbError(error) || isServerConfigError(error)) {
      return {
        error: 'The database is not available right now. Try again in a moment.',
        status: 503,
      }
    }
    return { error: GUEST_LOGIN_REQUIRED, status: 401 }
  }
}

/**
 * Stateless guest run: a client-supplied workflow, validated, run through
 * the sandboxed string engine with no user id that owns anything ('guest'),
 * and nothing written anywhere — no run record, no session, no workspace
 * settings. The response shape mirrors the signed-in run (including the
 * step-by-step trace on failure, so the pages can show the record even
 * when a step failed), plus `guest: true` and `agentId: null`.
 */
async function runGuest(body: Record<string, unknown>): Promise<NextResponse> {
  // An expired session must be told to log in again, never silently
  // downgraded to a guest run.
  const optional = await getOptionalAuth()
  // Database/config fault during verification: plain 503, never 401/guest.
  if (optional instanceof NextResponse) return optional
  if (optional === 'invalid') {
    return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }

  // Support workflow (interface 1): opening is not supported for guests
  // — there is no agentId, so there is no stored greeting to show.
  if (body.opening === true) {
    return NextResponse.json({ error: 'Opening is not supported for guest runs.' }, { status: 400 })
  }

  const { input, topK } = body as { input?: unknown; topK?: unknown }
  if (!input || typeof input !== 'string' || !input.trim()) {
    return NextResponse.json({ error: 'input is required' }, { status: 400 })
  }
  if (isTooLong(input, MAX_INPUT_CHARS)) {
    const err = lengthError('input', MAX_INPUT_CHARS)
    return NextResponse.json({ error: err.error }, { status: err.status })
  }
  // H18: one topK source of truth — parseTopK (1..50) everywhere. The old
  // 10-cap here disagreed with rag/query and the RAG node (both 50), so the
  // same question + topK=50 retrieved 10 sources here and 22 there.
  const effectiveTopK = parseTopK(topK, 3)

  // A guest may bring their own provider key, as a separate body field —
  // never part of the workflow, so guest validation is untouched. An
  // invalid shape is a 400, not a silent fall back to shared providers.
  const callerKey = body.agentKey === undefined ? undefined : (parseAgentKey(body.agentKey) ?? undefined)
  if (body.agentKey !== undefined && !callerKey) {
    return NextResponse.json(
      { error: 'That key does not look right. Check the provider and key and try again.' },
      { status: 400 },
    )
  }

  const validated = validateGuestWorkflow(body.workflow)
  if ('error' in validated) {
    return NextResponse.json({ error: validated.error }, { status: 400 })
  }
  const { graph } = validated
  const workflowName =
    typeof (body.workflow as Record<string, unknown>)?.name === 'string' &&
    ((body.workflow as Record<string, unknown>).name as string).trim()
      ? ((body.workflow as Record<string, unknown>).name as string).trim()
      : 'Guest agent'

  let result
  try {
    result = await executeWorkflow(graph, input.trim(), 'guest', {
      topK: effectiveTopK,
      ...(callerKey ? { agentKey: callerKey } : {}),
    })
  } catch (error) {
    // Generic client-facing message on purpose: the real error can carry
    // provider / database internals (hostnames, paths). It is logged
    // server-side instead. The run's own step errors still reach the
    // caller through the result trace below — those are the owner's own
    // workflow diagnostics, not infra internals.
    logError('[execute] guest run failed:', error)
    return NextResponse.json({ error: 'Execution failed. Please try again.' }, { status: 500 })
  }

  const allOk = result.trace.every((step) => step.ok)
  const payload = {
    executed: allOk,
    agentId: null,
    agentName: workflowName,
    output: result.output,
    model: result.model,
    provider: result.provider,
    // Sources by mode: a guest run is the Testing Sandbox with the
    // visitor's own browser-held workflow (no files, no account) —
    // sandbox rules apply and sources/trace ride along.
    sources: result.sources,
    trace: result.trace,
    deployed: false,
    grounded: result.sources.length > 0,
    guest: true,
    executedAt: new Date().toISOString(),
  }
  if (!allOk) {
    const firstFailure = result.trace.find((step) => !step.ok)
    return NextResponse.json(
      { ...payload, error: firstFailure?.error ?? firstFailure?.summary ?? 'Execution failed' },
      { status: 502 },
    )
  }
  return NextResponse.json(payload)
}

/**
 * The context a signed-in execute call carries after the shared
 * preamble (prepareExecute): everything the inline run and the stream
 * need, with every refusal already answered. `body` rides along for
 * the caller's `async` / `idempotencyKey` flags, which only the POST
 * path reads.
 */
type SignedInExecuteContext = {
  db: Db
  userId: string
  agentId: string
  /** The input, trimmed (the preamble already refused a missing one). */
  input: string
  effectiveTopK: number
  history: HistoryTurn[]
  opening: boolean
  callerKey: ByokKey | undefined
  /** The agent row the preamble loaded (null when it does not exist). */
  agentDoc: WithId<Document> | null
  body: Record<string, unknown>
  /**
   * One-click deployment (Lane A, D4): true when the builder asked
   * for a draft test run (`test: true`) — the run serves the draft,
   * never the live snapshot, and its row is labelled Test.
   */
  test: boolean
  /** Sandbox detach (test runs only): read no files this run. */
  filesDetached: boolean
}

/** Meter one started run (best-effort — a metering failure never fails the run). */
const METERING_WARNING =
  'This run happened, but recording it against your monthly usage failed. Your usage count may be lower than the runs you actually made.'

async function meterRunStart(db: Db, userId: string): Promise<boolean> {
  try {
    await recordUsage(db, { userId, kind: 'run' })
    return true
  } catch (error) {
    // Visible, not swallowed (merge round): scrubbed log here, and
    // the caller adds METERING_WARNING to the response. The run
    // itself still stands — metering never fails a started run.
    logError('execute usage metering', error)
    return false
  }
}

/**
 * The shared preamble for POST /api/execute and POST
 * /api/execute/stream (G6a): CORS, body parse, rate limit, auth,
 * test flag, history, workspace permissions, topK, input/agentId
 * validation, caller key, paused check, public gate (D5: API-key calls
 * only reach a live agent), entitlement — in the exact order and with
 * the exact messages and statuses the single POST has always used, so
 * extracting it changes no answer. A guest body returns here (the
 * caller routes it to runGuest); the stream refuses guests itself.
 */
async function prepareExecute(
  request: NextRequest,
): Promise<
  | { error: NextResponse }
  | { guest: true; body: Record<string, unknown> }
  | { guest: false; ctx: SignedInExecuteContext }
> {
  if (isCrossOriginRequest(request)) {
    return { error: NextResponse.json({ error: 'Cross-origin requests are not allowed here.' }, { status: 403 }) }
  }
  const ip = getClientIp(request)
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: NextResponse.json({ error: 'Invalid request body' }, { status: 400 }) }
  }
  // Lane D: wrong-typed flags were silently treated as false/absent —
  // a dropped idempotencyKey can duplicate a run, a dropped test flag
  // runs the live agent instead of the draft. Refuse them plainly.
  for (const flag of ['test', 'opening', 'async', 'filesDetached'] as const) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
      return { error: NextResponse.json({ error: `${flag} must be true or false.` }, { status: 400 }) }
    }
  }
  if (
    body.idempotencyKey !== undefined &&
    (typeof body.idempotencyKey !== 'string' || body.idempotencyKey.length > 128)
  ) {
    return { error: NextResponse.json({ error: 'idempotencyKey must be a short string.' }, { status: 400 }) }
  }

  // A guest run carries a client-supplied workflow and no agentId. When
  // both are present the agentId wins and the workflow is ignored.
  const isGuestRun = body.workflow !== undefined && body.agentId === undefined
  const rl = await rateLimit(isGuestRun ? `execute-guest:${ip}` : `execute:${ip}`, {
    windowMs: 60_000,
    max: isGuestRun ? 10 : 20,
  })
  if (!rl.ok) {
    return { error: NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    ) }
  }
  if (isGuestRun) {
    // Guest runs spend shared provider quota and were capped only
    // per minute (10/min = 14,400/day). A daily bucket is the real
    // cap (merge round): 200 guest runs a day per IP bucket.
    const daily = await rateLimit(`execute-guest-day:${ip}`, {
      windowMs: 24 * 60 * 60 * 1000,
      max: 200,
    })
    if (!daily.ok) {
      return { error: NextResponse.json(
        {
          error: 'Guest runs have reached today\'s limit from this address. Log in to keep running your agents.',
          retryAfterMs: daily.retryAfterMs,
        },
        { status: 429 },
      ) }
    }
  }

  if (isGuestRun) {
    // Coordinator amendment A2 (Lane A): a per-agent key only
    // authorizes its own agent, and a guest-style body names no agent —
    // so a request that presents such a key here cannot be authorized
    // for anything, not even a guest run (where the key would otherwise
    // be silently ignored). A missing or manual key leaves the guest
    // path exactly as today.
    const header = request.headers.get('authorization')
    if (header?.startsWith('Bearer ')) {
      const rawKey = header.slice(7).trim()
      if (rawKey) {
        const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
        const guestDb = await getDb()
        const keyRow = await guestDb.collection('personal_api_keys').findOne({ keyHash })
        // Same normalization as authenticate(): Lane B stores agentId as
        // an ObjectId, test seeds may store the hex string.
        const scopedAgentId =
          keyRow?.agentId instanceof ObjectId
            ? keyRow.agentId.toHexString()
            : typeof keyRow?.agentId === 'string' && keyRow.agentId
              ? keyRow.agentId
              : null
        if (scopedAgentId) {
          return {
            error: NextResponse.json(
              { error: 'This key only works for one agent. Include that agent in the request.' },
              { status: 401 },
            ),
          }
        }
      }
    }
    return { guest: true, body }
  }

  const auth = await authenticate(request)
  if ('error' in auth) return { error: NextResponse.json({ error: auth.error }, { status: auth.status }) }
  const { db, userId, keyId, keyAgentId } = auth

  // One-click deployment (Lane A, D4/D5): a draft test run is the
  // builder's own path — signed-in session only. An outside caller on
  // an API key cannot ask for one (it would bypass the public gate
  // below); the builder never sends a key with a test run.
  const isTestRun = body.test === true
  if (keyId && isTestRun) {
    return {
      error: NextResponse.json(
        { error: 'Test runs are only available from the builder while you are signed in.' },
        { status: 400 },
      ),
    }
  }

  const { agentId, input, topK } = body

  // Support workflow (D3): optional prior conversation turns — an
  // array of {role, text}, capped at the last 10 by the validator.
  // An invalid shape is a 400, never a silently dropped history.
  const historyChecked = validateExecuteHistory(body.history)
  if (!historyChecked.ok) {
    return { error: NextResponse.json({ error: historyChecked.error }, { status: 400 }) }
  }

  // Support workflow (interface 1): the opening call carries an empty
  // input — accepted ONLY when opening === true.
  const opening = body.opening === true

  const workspaceSettings = await db.collection('workspace_settings').findOne({ userId })
  const permissions = workspaceSettings?.permissions || {}
  if (permissions.canExecute === false) {
    return { error: NextResponse.json({ error: 'Execution permission is disabled for this workspace.' }, { status: 403 }) }
  }

  // H18: one topK source of truth — parseTopK (1..50) everywhere. The old
  // 10-cap here disagreed with rag/query and the RAG node (both 50), so the
  // same question + topK=50 retrieved 10 sources here and 22 there.
  const requestedTopK = hasUsableTopK(topK) ? parseTopK(topK) : null
  let effectiveTopK = requestedTopK
  if (effectiveTopK === null) {
    effectiveTopK = parseTopK(workspaceSettings?.defaults?.topK, 3)
  }

  if ((!input || typeof input !== 'string' || !input.trim()) && !opening) {
    return { error: NextResponse.json({ error: 'input is required' }, { status: 400 }) }
  }
  if (isTooLong(input, MAX_INPUT_CHARS)) {
    const err = lengthError('input', MAX_INPUT_CHARS)
    return { error: NextResponse.json({ error: err.error }, { status: err.status }) }
  }
  if (typeof agentId !== 'string' || !ObjectId.isValid(agentId)) {
    return { error: NextResponse.json({ error: 'agentId must be a valid agent id' }, { status: 400 }) }
  }

  // Coordinator amendment A2 (Lane A): a per-agent key authorizes only
  // its own agent — a mismatch is an honest 401, before any run or
  // last-used stamp. Manual keys (keyAgentId null) and session cookies
  // keep working exactly as today: any of the owner's agents.
  if (keyAgentId && keyAgentId !== agentId) {
    return {
      error: NextResponse.json(
        { error: 'This key only works for the agent it was made for.' },
        { status: 401 },
      ),
    }
  }

  if (keyId) {
    db.collection('personal_api_keys')
      .updateOne({ _id: keyId }, { $set: { lastUsedAt: new Date() } })
      .catch(() => undefined)
  }

  // A signed-in caller may bring their own provider key, exactly as a
  // guest does (M5): the builder's Run sends the browser BYOK key here.
  // An invalid shape is a 400, not a silent fall back to shared keys.
  const callerKey = body.agentKey === undefined ? undefined : (parseAgentKey(body.agentKey) ?? undefined)
  if (body.agentKey !== undefined && !callerKey) {
    return { error: NextResponse.json(
      { error: 'That key does not look right. Check the provider and key and try again.' },
      { status: 400 },
    ) }
  }

  // Agent controls (Job 6, S3/S5): a paused agent refuses here, before
  // any LLM call — 403, plain words, no run started. runWorkflow
  // re-checks at load, which is the engine guarantee for the
  // ask-agent / chat paths that never pass through this route; this
  // check is the route's own early refusal. Draft / active /
  // status-less agents pass through untouched.
  const agentDoc = await db.collection('agents').findOne({ _id: new ObjectId(agentId), userId })
  if (isAgentPaused(agentDoc)) {
    return { error: NextResponse.json({ error: PAUSED_MESSAGE }, { status: 403 }) }
  }

  // One-click deployment (Lane A, D5): the public gate. An outside
  // call — authenticated with an API key — only reaches a LIVE agent.
  // A draft (never published) or a live agent whose snapshot went
  // missing answers 404 — the answer for an inactive workflow — in
  // plain words. A missing agent is left for the run below, which
  // answers 'Agent not found'. Signed-in callers keep today's behaviour
  // (the sandbox and the form run the draft); the builder's own Run/Test
  // path sends test: true and runs the draft through the test path,
  // never through this gate.
  if (keyId && agentDoc && !isAgentLive(agentDoc)) {
    return { error: NextResponse.json({ error: DRAFT_NOT_LIVE_MESSAGE }, { status: 404 }) }
  }

  // AF-020 (merge-3): run entitlement — the monthly run limit is judged
  // here, once, for both the inline and the queued path, before any
  // work starts. A user with no subscription row is read as Free
  // (planForUser only grants Pro on a live paid term). The run itself
  // is metered only once it has actually started (after enqueue /
  // after runWorkflow returns) — a refused or never-started run is
  // never counted. Metering is best-effort: a metering failure must
  // not turn a started run into an error response.
  {
    const userRow = await db.collection('users').findOne({ _id: new ObjectId(userId) })
    const plan = planForUser((userRow ?? {}) as SubscriptionLike)
    const usage = await getMonthlyUsage(db, { userId })
    const decision = checkEntitlement(plan, 'run', usage.runs)
    if (!decision.allowed) {
      return { error: NextResponse.json({ error: decision.reason }, { status: 403 }) }
    }
  }

  return {
    guest: false,
    ctx: {
      db,
      userId,
      agentId: agentId as string,
      input: typeof input === 'string' ? input.trim() : '',
      effectiveTopK,
      history: historyChecked.history,
      opening,
      callerKey,
      agentDoc,
      body,
      test: isTestRun,
      filesDetached: isTestRun && body.filesDetached === true,
    },
  }
}

/**
 * The single-POST result payload (G6a): the 502 body for a failed run
 * and the 200 body for a successful one. A test (sandbox) payload is
 * what POST has always returned; a deployment payload is shaped by
 * the sources-by-mode rule below. The stream endpoint sends this same payload as
 * the `run-done` event's `result`, so the two paths cannot drift apart.
 */
function buildExecutePayload(
  result: RunWorkflowResult,
  test = false,
): { status: number; body: Record<string, unknown> } {
  // Sources by mode: a test run is the Testing Sandbox / builder draft
  // test — sources, citations and the full trace ride along for the
  // owner. Every other call is deployment mode (published agent chat,
  // API key, widget): the payload carries NO source fields at all and
  // the answer text is scrubbed of Source: markers, document names
  // and chunk refs server-side. The owner's run record keeps it all.
  const deployment = !test
  const output = deployment ? deploymentAnswerText(result.output, result.sources) : result.output
  const trace = deployment
    ? sanitizeTraceForDeployment(result.trace as Array<Record<string, unknown>> | undefined, result.sources)
    : result.trace
  const sourceFields = deployment
    ? {}
    : { sources: result.sources, grounded: result.grounded }
  if (!result.ok) {
    // A failed node or a dead provider is a failure, not a 200 with a
    // partial answer.
    return {
      status: 502,
      body: {
        executed: false,
        agentId: result.agentId,
        agentName: result.agentName,
        output,
        model: result.model,
        provider: result.provider,
        ...sourceFields,
        trace,
        deployed: result.deployed,
        error: result.error ?? 'Execution failed',
        failures: result.failures,
        executedAt: new Date().toISOString(),
        // One-click deployment (Lane A, D4): a failed test run is
        // still a test run — the label rides the failure too.
        ...(test ? { test: true } : {}),
      },
    }
  }
  return {
    status: 200,
    body: {
      executed: true,
      agentId: result.agentId,
      agentName: result.agentName,
      output,
      model: result.model,
      provider: result.provider,
      ...sourceFields,
      trace,
      deployed: result.deployed,
      // Support workflow (interface 1): the opening call returns its
      // greeting with `opening: true` and the suggested questions.
      ...(result.opening ? { opening: true } : {}),
      ...(result.suggestions !== undefined ? { suggestions: result.suggestions } : {}),
      // Agent-identity A4(b): partial-success warnings ride along on a
      // 200 so the caller can show which steps failed or were skipped
      // while the answer still stands. Deployment warnings are
      // marker-scrubbed like the answer.
      ...(result.warnings?.length
        ? { warnings: deployment ? result.warnings.map((w) => stripSourceMarkers(w, result.sources)) : result.warnings }
        : {}),
      executedAt: new Date().toISOString(),
      // One-click deployment (Lane A, D4): the run was a draft test —
      // the live snapshot was untouched.
      ...(test ? { test: true } : {}),
    },
  }
}

/**
 * POST /api/execute
 *
 * Runs one turn of an agent. The work itself lives in
 * src/lib/workflow/runWorkflow.ts — this route only authenticates, rate
 * limits, and maps the result to HTTP. The builder's Run path calls this
 * same route, so production and builder runs cannot drift apart.
 *
 * Guest runs (no account, no agentId): a visitor may POST a workflow they
 * hold in their browser (`{ workflow, input }`) and it runs statelessly
 * through the same sandboxed string engine (`executeWorkflow`) — the six
 * legacy node types only, validated exactly as server workflows are (see
 * src/lib/workflow/guestValidation.ts). Nothing is persisted, no server
 * session is created, and no user data is touched: RAG has no files for a
 * guest, keys, uploads and payments stay login-only. Guests get
 * their own tighter rate limit (10/min per IP vs 20 for signed-in runs).
 * An expired session cookie is still a 401, never a silent guest run.
 */
export async function POST(request: NextRequest) {
  try {
    const prepared = await prepareExecute(request)
    if ('error' in prepared) return prepared.error
    if (prepared.guest) return runGuest(prepared.body)

    const { db, userId, agentId, input, effectiveTopK, history, opening, callerKey, body, test, filesDetached } = prepared.ctx

    // AF-013/014: durable execution. `async: true` enqueues the run
    // instead of executing it inline: the request ends with a 202 and
    // the queue owns the run from here, so a serverless timeout or a
    // worker restart cannot lose it — the worker executes it through
    // runWorkflow and links the run id back to the job. Inline stays
    // the path for the sandbox and the builder's Run (and for guests,
    // who never reach this branch). A caller-supplied key cannot be
    // queued — keys are never persisted in a job row — so a BYOK caller
    // gets a 400 telling them to run inline or save the key first.
    if (body.async === true) {
      if (callerKey) {
        return NextResponse.json(
          { error: 'A key you paste for one run cannot be queued. Run it now, or save the key first.' },
          { status: 400 },
        )
      }
      // One-click deployment (Lane A, D4): a test run runs now, on
      // the draft — it cannot be queued, because the queue serves the
      // live copy.
      if (test) {
        return NextResponse.json(
          { error: 'A test run runs now. It cannot be queued.' },
          { status: 400 },
        )
      }
      let job
      try {
        job = await enqueueRun(
          {
            userId,
            agentId,
            engine: 'runWorkflow',
            input: typeof input === 'string' ? input.trim() : '',
            topK: effectiveTopK,
            history,
            opening,
            ...(typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
              ? { idempotencyKey: body.idempotencyKey.trim() }
              : {}),
          },
          db,
        )
      } catch (error) {
        const status = (error as { status?: number }).status
        if (status === 409) {
          return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Idempotency key conflict.' },
            { status: 409 },
          )
        }
        throw error
      }
      // An idempotent re-send returns the existing job: meter only a
      // genuinely new run, and report the job's REAL status — a done
      // or dead job must not be reported as freshly queued.
      const metered = job.deduplicated ? true : await meterRunStart(db, userId)
      const jobStatus = job.status
      return NextResponse.json(
        {
          queued: jobStatus === 'queued' || jobStatus === 'leased',
          jobId: String(job._id),
          runId: job.result?.runId ?? job.runId ?? null,
          status: jobStatus,
          ...(job.deduplicated ? { deduplicated: true } : {}),
          ...(!metered ? { meteringWarning: METERING_WARNING } : {}),
        },
        { status: jobStatus === 'queued' || jobStatus === 'leased' ? 202 : 200 },
      )
    }

    let result
    let metered = true
    try {
      result = await runWorkflow({
        db,
        userId,
        agentId,
        input: typeof input === 'string' ? input.trim() : '',
        topK: effectiveTopK,
        history,
        opening,
        ...(callerKey ? { agentKey: callerKey } : {}),
        ...(test ? { test: true } : {}),
        ...(filesDetached ? { filesDetached: true } : {}),
      })
      // The run started (it may still have failed at a step — that is a
      // started run, and it counts).
      metered = await meterRunStart(db, userId)
    } catch (error) {
      // Only a deliberate 4xx refusal echoes its plain message (e.g.
      // agent not found). Anything else — 5xx infra detail, or a
      // thrown status outside 400-499 such as 200 — is a generic 500,
      // never a 200-with-error (merge round; orchestrate pattern).
      const status = (error as { status?: unknown }).status
      if (typeof status === 'number' && status >= 400 && status < 500) {
        const message = error instanceof Error ? error.message : 'Execution failed'
        return NextResponse.json({ error: message }, { status })
      }
      logError('[execute] run failed:', error)
      return NextResponse.json({ error: 'Execution failed. Please try again.' }, { status: 500 })
    }

    // The status and payload live in buildExecutePayload (shared with
    // the stream endpoint) — a failed node or a dead provider is a
    // failure, not a 200 with a partial answer.
    const payload = buildExecutePayload(result, test)
    return NextResponse.json(
      { ...payload.body, ...(!metered ? { meteringWarning: METERING_WARNING } : {}) },
      { status: payload.status },
    )
  } catch (error) {
    logError('[execute] failed:', error)
    return NextResponse.json({ error: 'Execution failed' }, { status: 500 })
  }
}

/**
 * POST /api/execute/stream (G6a) — the same run as POST /api/execute,
 * streamed as Server-Sent Events so a run's steps resolve live instead
 * of all at once on return.
 *
 * Events: `step-started` / `step-done` / `step-failed` (each with the
 * step's nodeId and a plain-words message; done/failed carry the full
 * trace step), then `run-done` with `status` (200 or 502 — the same
 * outcome the single POST returns) and the exact single-POST payload
 * in `result` (plus `runId` as an additive field).
 *
 * The stream's HTTP status is 200 by necessity: SSE headers must be
 * sent before the run's outcome is known, so a 502 cannot be the
 * transport status. The 502-on-failed-steps behaviour is preserved at
 * the event level in `run-done` — the builder (wave-2 G6b) reads it
 * there. The run itself is the same `runWorkflow` call the single POST
 * makes: same steps, same order, same run record, same metering point.
 *
 * Signed-in agent runs only: a guest body is refused with a plain-words
 * 400 (guests keep the single POST), and `async: true` is refused
 * because a queued run has no live steps to stream. A missing agent is
 * refused 404 BEFORE the stream opens — runWorkflow would throw a 404
 * mid-stream, and a 404 cannot be sent honestly once SSE headers are out.
 */
export async function stream(request: NextRequest): Promise<Response> {
  try {
    const prepared = await prepareExecute(request)
    if ('error' in prepared) return prepared.error
    if (prepared.guest) {
      return NextResponse.json(
        { error: 'Live streaming is available for signed-in agent runs. Send the agent with a single POST instead.' },
        { status: 400 },
      )
    }
    const { db, userId, agentId, input, effectiveTopK, history, opening, callerKey, agentDoc, body, test, filesDetached } = prepared.ctx

    if (!agentDoc) {
      return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
    }

    if (body.async === true) {
      return NextResponse.json(
        { error: 'A queued run cannot be streamed live. Run it now, or wait for the queued run.' },
        { status: 400 },
      )
    }

    return createEventStreamResponse(async (send) => {
      let result
      let metered = true
      try {
        result = await runWorkflow({
          db,
          userId,
          agentId,
          input,
          topK: effectiveTopK,
          history,
          opening,
          ...(callerKey ? { agentKey: callerKey } : {}),
          ...(test ? { test: true } : {}),
          ...(filesDetached ? { filesDetached: true } : {}),
          // Live per-step stream: each step emits step-started, then
          // step-done / step-failed, as it runs. Deployment mode
          // sanitizes each step the same way the final payload is
          // shaped — no citation check or retrieval detail streams
          // to an end user; a sandbox test stream keeps it all.
          onStep: test
            ? send
            : (event) =>
                send(
                  event.type === 'step-done' || event.type === 'step-failed'
                    ? { ...event, step: sanitizeTraceStepForDeployment(event.step as unknown as Record<string, unknown>) as typeof event.step }
                    : event,
                ),
        })
        // The run started (it may still have failed at a step — that is
        // a started run, and it counts) — same metering point as POST.
        metered = await meterRunStart(db, userId)
      } catch (error) {
        // Same mapping as POST: only a deliberate 4xx refusal echoes
        // its plain message; anything else (incl. a thrown 200) is a
        // generic 500 outcome. The outcome rides the run-done event,
        // not the transport status.
        const status = (error as { status?: unknown }).status
        if (typeof status === 'number' && status >= 400 && status < 500) {
          const message = error instanceof Error ? error.message : 'Execution failed'
          return { status, result: { executed: false, error: message } }
        }
        logError('[execute] run failed:', error)
        return { status: 500, result: { executed: false, error: 'Execution failed. Please try again.' } }
      }
      const payload = buildExecutePayload(result, test)
      return {
        status: payload.status,
        runId: result.runId,
        result: { ...payload.body, ...(!metered ? { meteringWarning: METERING_WARNING } : {}) },
      }
    })
  } catch (error) {
    logError('[execute-stream] failed:', error)
    return NextResponse.json({ error: 'Execution failed' }, { status: 500 })
  }
}

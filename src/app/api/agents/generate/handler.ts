import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'

import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse } from '@/lib/auth/session'
import { humanizeLlmTestError, parseAgentKey } from '@/lib/byok'
import { chatCompletion, hasInferenceProvider, PER_PROVIDER_TIMEOUT_MS, type AgentKey } from '@/lib/llm'
import { LLM_PROVIDERS } from '@/lib/llmProviders'
import { loadStoredAgentKeys } from '@/lib/storedProviderKey'
import { getDb } from '@/lib/mongo/mongo'
import { devFlagEnabled } from '@/lib/env'
import type { WorkflowGraph } from '@/lib/mongo/workflow'
import { validateWorkflowGraph } from '@/lib/workflow/condition'
import { listCredentials } from '@/lib/credentials/store'
import { missingCredentialEntries, requiredCredentialNeedsFor } from '@/lib/templates/store'
import {
  validateGeneratedWorkflow,
  repairGeneratedWorkflow,
  expandCompactWorkflow,
  GENERATE_MAX_TOKENS,
  GENERATE_MAKER_SYSTEM_PROMPT,
  designPersona,
  capAssumptions,
  fidelityCheck,
  fidelityGapText,
  fidelityHasMismatch,
  generateWithFidelityRetry,
  scopeRagToDocument,
  ensureRagDefaults,
  stripPlaceholderApiUrls,
  toCanonicalDefinition,
  isSupportPrompt,
  resolveAskAgentSteps,
  askAgentWarningText,
  askAgentGapText,
  type AgentReference,
  type GenerateAttempt,
} from '@/lib/workflow/generate'
import type { MakerDesign } from '@/lib/workflow/makerSkill'
import { validateMakerDesign, scrubDesign } from '@/lib/workflow/designValidation'
import { extractJsonObject, type ExtractJsonResult } from '@/lib/workflow/extractJson'
import { MAX_PROMPT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { rateLimit, getClientIp } from '@/lib/rateLimit'
import { WORKFLOW_TEMPLATES } from '@/lib/workflow/templates'
import { derivePersona, deriveRole, type AgentPersona } from '@/lib/workflow/persona'
import { pruneWorkflow, pruneWarningText } from '@/lib/workflow/pruneWorkflow'
// AF-008/AF-009 (Autopilot): pure planner / generator / editor /
// debugger / optimizer. No I/O, no model calls, nothing persisted.
import { validateWorkflow, type WorkflowDefinition } from '@/lib/workflow/canonical'
import {
  analyseFailure,
  applyDebuggerFix,
  applyPatch,
  generateWorkflowFromPrompt,
  optimizeWorkflow,
  parseEditIntent,
  type DebuggerAnalysis,
  type ExecutionTraceStep,
} from '@/lib/ai'

// Job 10 (K3): the repair call's system text — a syntax fix only,
// never a fresh design. The user prompt carries the broken JSON.
const REPAIR_SYSTEM_PROMPT =
  'You are a JSON repair tool. Output ONLY raw JSON, no markdown, no explanation. Fix syntax errors only; never change values, add fields, or remove fields.'

// Job 10 (K4): appended to the retry prompt when the previous attempt
// was cut off mid-JSON, so the retry asks for the same agent with a
// smaller workflow instead of the same size again.
const COMPACT_RETRY_SUFFIX = `

IMPORTANT: the previous attempt was cut off because the design was too long. Reply with a COMPACT design for the same agent: keep the same name, role, greeting, tone and systemPrompt, but use the smallest workflow that still covers the requested steps — at most 4 nodes (trigger → llm → output, plus one rag node only if the request is about documents).`

// Guests (no account) may generate, with a tighter limit than signed-in
// users: 10 generations per hour per IP, enforced with the shared
// Mongo-backed limiter (same helper the auth and contact routes use).
const GUEST_GENERATE_WINDOW_MS = 60 * 60 * 1000
const GUEST_GENERATE_MAX = 10

// ─── Dev-mode mock ───────────────────────────────────────────────────────────
// Used automatically when NEXT_PUBLIC_MOCK_LLM=true OR when the inference
// server is unreachable in development (NODE_ENV !== 'production').

function selectTemplate(prompt: string) {
  // D6: a support prompt always gets the support shape. Keyword
  // scoring alone would pick faq-knowledge for the full support
  // prompt (it names knowledge/policy/faq/search far more often than
  // it names 'support'), and the faq shape has no greeting, no
  // classification, and no routing.
  if (isSupportPrompt(prompt)) {
    return WORKFLOW_TEMPLATES.find((template) => template.id === 'support-email') ?? WORKFLOW_TEMPLATES[0]
  }
  const lower = prompt.toLowerCase()
  const scored = WORKFLOW_TEMPLATES.map((template) => ({
    template,
    score: template.keywords.reduce((total, keyword) => total + (lower.includes(keyword) ? 2 : 0), 0),
  })).sort((a, b) => b.score - a.score)

  // No keyword match: a small generic sample, never the support shape.
  if (!scored[0] || scored[0].score === 0) {
    return WORKFLOW_TEMPLATES.find((template) => template.id === 'chat-assistant') ?? WORKFLOW_TEMPLATES[0]
  }
  return scored[0].template
}

function buildMockWorkflow(prompt: string): WorkflowGraph {
  const selected = selectTemplate(prompt)

  const agentName = prompt
    .replace(/[^a-zA-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ') + ' Agent'

  // Copy the template graph so the caller receives a fresh object and the
  // shared template stays immutable.
  const graph = JSON.parse(JSON.stringify(selected.graph)) as WorkflowGraph
  void agentName
  return {
    // @ts-expect-error — name/description are extra convenience fields
    name: `Sample: ${selected.name}`,
    description: `Sample template "${selected.name}" — not built from your request. Shown because the AI agent could not be generated this time.`,
    nodes: graph.nodes,
    edges: graph.edges,
  }
}

interface DocumentScope {
  scoped: string[]
  missing: string[]
}

function scopeWorkflowToDocuments(
  workflow: WorkflowGraph,
  documentIds?: string[],
): WorkflowGraph {
  // File scoping (2026-12-16): an agent may only read the files
  // explicitly selected for it. Absent selection means NO files
  // (documentIds: []), never the owner's whole library. Every rag node
  // is stamped with the exact selected list; a stale/model-emitted
  // documentId outside the selection is removed.
  const selected = documentIds ?? []
  for (const node of workflow.nodes) {
    if (node.type !== 'rag') continue
    const config: Record<string, unknown> = { ...(node.config ?? {}), documentIds: [...selected] }
    if (selected.length > 0) config.documentId = selected[0]
    else delete config.documentId
    delete config.ragIndex
    node.config = config
  }
  return workflow
}

/**
 * Verify the requested document ids exist for the requesting user
 * (R5.1). Signed-in: DB lookup on `rag_documents` by _id + userId.
 * Guest: nothing can be verified (no knowledge base), so every id is
 * missing. A database failure also leaves every id missing rather than
 * emitting a dangling reference — the rag node stays unscoped and the
 * ids are named in the response instead. Ids are returned in request
 * order, deduplicated.
 */
async function verifyDocumentIds(documentIds: string[], userId?: string): Promise<DocumentScope> {
  if (documentIds.length === 0) return { scoped: [], missing: [] }
  if (!userId) return { scoped: [], missing: [...new Set(documentIds)] }
  try {
    const db = await getDb()
    const rows = await db
      .collection('rag_documents')
      .find({ _id: { $in: documentIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) }, userId: String(userId) })
      .toArray()
    const found = new Set(rows.map((row) => String(row._id)))
    const scoped: string[] = []
    const missing: string[] = []
    for (const id of documentIds) {
      if (found.has(id)) {
        if (!scoped.includes(id)) scoped.push(id)
      } else if (!missing.includes(id)) {
        missing.push(id)
      }
    }
    return { scoped, missing }
  } catch (e) {
    logError('[generate] Could not verify document ids — leaving rag unscoped.', e)
    return { scoped: [], missing: [...new Set(documentIds)] }
  }
}

/**
 * Persona for a template-backed response (A2/A5): derived from the
 * template's own name/description plus the user's prompt, so a template
 * agent gets a real identity even though its graph carries only task
 * detail in the llm node. Deterministic — no LLM call, so it exists on
 * every fallback path including the mock path below.
 */
function templatePersona(prompt: string): AgentPersona {
  const template = selectTemplate(prompt)
  // User words first, template words second: the name and task follow
  // what the user asked, with the template pattern as context. The role
  // comes from the user's prompt alone — template words must not re-role
  // the agent (e.g. "questions" in the faq description re-roling a
  // greeter as a researcher).
  return derivePersona(`${prompt} ${template.name}. ${template.description}`, {
    role: deriveRole(prompt),
  })
}

async function fallbackWorkflowResponse(
  prompt: string,
  reason: string,
  scopedDocumentId?: string,
  missingDocumentIds: string[] = [],
  documentsField?: DocumentScope,
  userId?: string,
) {
  const workflow = scopeWorkflowToDocuments(buildMockWorkflow(prompt), documentsField?.scoped ?? (scopedDocumentId ? [scopedDocumentId] : []))
  ensureRagDefaults(workflow)
  const { stripped } = stripPlaceholderApiUrls(workflow)
  const persona = templatePersona(prompt)
  // A7: prune AFTER the fidelity retry / strip step, on the final
  // workflow. The fidelity report below is computed on the pre-prune
  // workflow (what the template produced vs what was requested); the
  // pruning note names what was deliberately removed and why, so the
  // warning as a whole stays honest about both.
  const scopedIds = documentsField ? documentsField.scoped : scopedDocumentId ? [scopedDocumentId] : []
  const pruned = pruneWorkflow(workflow, { prompt, role: persona.role, documentIds: scopedIds })
  const prunedWorkflow = pruned.workflow
  const fidelity = fidelityCheck(prompt, workflow)
  // The template warning names which requested steps were dropped and
  // which template steps were added, derived from the same fidelity
  // function — never hand-written text (R3.4).
  const parts = [reason]
  const gap = fidelityGapText(fidelity)
  if (gap) parts.push(gap)
  if (stripped.length > 0) {
    parts.push(`Placeholder URL removed from the send step: ${stripped.join(', ')}.`)
  }
  const pruneNote = pruneWarningText(pruned.pruned, pruned.addedLlm)
  if (pruneNote) parts.push(pruneNote)
  // Agent-to-agent (Job 3, Phase 1): the template never emits an ask
  // step, so an ask is named here instead of silently lost.
  const askGap = askAgentGapText(prompt, pruned.workflow)
  if (askGap) parts.push(askGap)
  if (missingDocumentIds.length > 0) {
    parts.push(`Document ids not found for this account and left unlinked: ${missingDocumentIds.join(', ')}.`)
  }
  // AF-023: the fallback workflow needs its connections named too —
  // a template with a Gmail step is not runnable without a Google
  // account, even though nothing was generated by AI.
  const missingCredentials = await missingCredentialsFor(userId, prunedWorkflow)
  return NextResponse.json({
    workflow: prunedWorkflow,
    _mock: true,
    source: 'template' as const,
    warning: parts.join(' '),
    fidelity,
    persona,
    missingCredentials,
    ...(documentsField ? { documents: documentsField } : {}),
  })
}

// ─── Missing credentials (AF-023) ────────────────────────────────────────
// Credential types the workflow's nodes need that the caller has not
// connected yet. Node type → required credential type comes from the
// node registry via requiredIntegrationsFor (never hand-declared);
// ownership comes from the vault's list. Guests own nothing, so every
// required type is missing for them — the UI answers that with a
// sign-in prompt, never with another user's data. A failure to read
// the vault answers with the required types as missing (fail closed:
// the prompt asks, it never claims a connection exists).
async function missingCredentialsFor(
  userId: string | undefined,
  workflow: Pick<WorkflowGraph, 'nodes'> | null | undefined,
): Promise<string[]> {
  // Per-provider check: another app's row of the same shared type does
  // not cover this app. Entries are `type` or `type@providerId`.
  const definition = { nodes: workflow?.nodes ?? [] }
  const required = requiredCredentialNeedsFor(definition).map((need) => need.entry)
  if (required.length === 0) return []
  if (!userId) return required
  try {
    const owned = await listCredentials(userId)
    return missingCredentialEntries(owned, definition)
  } catch (e) {
    logError('[generate] Could not list credentials — reporting all required types as missing.', e)
    return required
  }
}

// ─── Autopilot actions (AF-008/AF-009) ────────────────────────────────────
// plan / edit / debug / optimize are pure, local operations on a
// caller-supplied definition: no model call, no database, nothing
// persisted, so they need no key (but they DO get a rate limit and
// input caps — Lane D: pure CPU on unbounded input is still abuse).
// They branch in
// POST before the generate flow (which needs a prompt, a key and a
// rate limit). Every branch answers `{ ok: true, … }` or
// `{ ok: false, error }` in plain words — never a stack trace, never
// an invented value.
const AUTOPILOT_ACTIONS: ReadonlySet<string> = new Set(['plan', 'edit', 'debug', 'optimize'])

function isDefinition(value: unknown): value is WorkflowDefinition {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { nodes?: unknown }).nodes) &&
    Array.isArray((value as { edges?: unknown }).edges)
  )
}

/** 400 when the caller-supplied definition is absent or fails the v1 gate; null when it is usable. */
function invalidDefinitionResponse(value: unknown): Response | null {
  if (!isDefinition(value)) {
    return NextResponse.json(
      { ok: false, error: 'Give me the agent to change — a definition with nodes and edges.' },
      { status: 400 },
    )
  }
  const checked = validateWorkflow(value)
  if (!checked.ok) {
    return NextResponse.json(
      { ok: false, error: `That agent is not valid, so it cannot be changed: ${checked.errors.join(' ')}` },
      { status: 400 },
    )
  }
  return null
}

async function handleAutopilotAction(body: Record<string, unknown>, userId?: string): Promise<Response> {
  const action = body.action as string
  // Lane D caps: definition/trace/prompt/instruction were unbounded.
  if (
    (typeof body.prompt === 'string' && body.prompt.length > MAX_PROMPT_CHARS) ||
    (typeof body.instruction === 'string' && body.instruction.length > MAX_PROMPT_CHARS) ||
    (body.definition !== undefined && JSON.stringify(body.definition)?.length > 1_000_000) ||
    (Array.isArray(body.trace) && body.trace.length > 500)
  ) {
    return NextResponse.json({ ok: false, error: 'That input is too large.' }, { status: 413 })
  }

  if (action === 'plan') {
    const prompt = typeof body.prompt === 'string' ? body.prompt : ''
    if (!prompt.trim()) {
      return NextResponse.json({ ok: false, error: 'prompt is required' }, { status: 400 })
    }
    const result = generateWorkflowFromPrompt(prompt)
    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error, plan: result.plan }, { status: 422 })
    }
    return NextResponse.json({
      ok: true,
      definition: result.definition,
      hash: result.hash,
      plan: result.plan,
      missingCredentials: await missingCredentialsFor(userId, result.definition),
    })
  }

  if (action === 'edit') {
    const bad = invalidDefinitionResponse(body.definition)
    if (bad) return bad
    const definition = body.definition as WorkflowDefinition
    const instruction = typeof body.instruction === 'string' ? body.instruction : ''
    const parsed = parseEditIntent(instruction, definition)
    if ('error' in parsed) {
      return NextResponse.json(
        {
          ok: false,
          error: parsed.error,
          ...(parsed.missing ? { missing: parsed.missing } : {}),
        },
        { status: 422 },
      )
    }
    const patch = parsed.patch
    // Ask-first by default: a proposal is returned, nothing is
    // applied. `apply: true` applies a safe patch; a risky patch
    // additionally needs `approved: true` from the user.
    if (body.apply !== true) {
      return NextResponse.json({ ok: true, patch, applied: false, requiresApproval: patch.risky })
    }
    if (patch.risky && body.approved !== true) {
      return NextResponse.json({
        ok: true,
        patch,
        applied: false,
        requiresApproval: true,
        error: 'This change needs your approval first — send it again with approved: true to apply it.',
      })
    }
    const applied = applyPatch(definition, patch)
    if (!applied.ok) {
      return NextResponse.json({ ok: false, error: applied.error, patch }, { status: 422 })
    }
    return NextResponse.json({
      ok: true,
      patch,
      applied: true,
      requiresApproval: false,
      definition: applied.definition,
      hash: applied.hash,
      missingCredentials: await missingCredentialsFor(userId, applied.definition),
    })
  }

  if (action === 'debug') {
    const trace = Array.isArray(body.trace) ? (body.trace as ExecutionTraceStep[]) : null
    if (!trace) {
      return NextResponse.json(
        { ok: false, error: 'Give me the run trace — the steps the failed run took.' },
        { status: 400 },
      )
    }
    const definition = isDefinition(body.definition) ? (body.definition as WorkflowDefinition) : undefined
    const analysis: DebuggerAnalysis = analyseFailure(trace, definition)
    if (!analysis.ok) {
      return NextResponse.json({ ok: false, error: analysis.error }, { status: 422 })
    }
    if (body.applyFix !== true) {
      return NextResponse.json({ ok: true, analysis, applied: false })
    }
    if (!definition) {
      return NextResponse.json(
        { ok: false, error: 'To apply the fix, give me the agent it belongs to.' },
        { status: 400 },
      )
    }
    const applied = applyDebuggerFix(definition, analysis, { approved: body.approved === true })
    if (!applied.ok) {
      return NextResponse.json({ ok: true, analysis, applied: false, error: applied.error })
    }
    return NextResponse.json({
      ok: true,
      analysis,
      applied: true,
      definition: applied.definition,
      hash: applied.hash,
      missingCredentials: await missingCredentialsFor(userId, applied.definition),
    })
  }

  // optimize
  const bad = invalidDefinitionResponse(body.definition)
  if (bad) return bad
  const definition = body.definition as WorkflowDefinition
  return NextResponse.json({ ok: true, report: optimizeWorkflow(definition) })
}

// ─── Route handler ───────────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  // ── Auth (optional) ─────────────────────────────────────────────────────
  // Guests may generate without an account. A valid session token marks the
  // caller as signed in (no guest limit). No token at all means guest — but
  // a token that is PRESENT and does not verify (expired, tampered, or
  // revoked by a password change) is a 401, never a silent downgrade to
  // guest: a revoked session must not keep generating as a guest.
  let signedIn = false
  let userId: string | undefined
  const token = await getSessionTokenFromCookies()
  if (token) {
    try {
      userId = (await verifyJwtSession(token)).sub
      signedIn = true
    } catch (error) {
      // DB/config fault is a plain 503, not "log in again" (merge round).
      return authErrorResponse(error) ?? NextResponse.json(
        { error: 'Session expired or revoked — log in again.' },
        { status: 401 },
      )
    }
  }

  // ── Parse body ───────────────────────────────────────────────────────────
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 })
  }
  if (body.prompt !== undefined && typeof body.prompt !== 'string') {
    return NextResponse.json({ error: 'prompt must be text.' }, { status: 400 })
  }
  const prompt: string = body.prompt ?? ''

  // Autopilot actions (AF-008/AF-009) branch before the generate flow.
  if (typeof body.action === 'string' && AUTOPILOT_ACTIONS.has(body.action)) {
    const rl = await rateLimit(`generate:autopilot:${getClientIp(request)}`, {
      windowMs: 60_000,
      max: 60,
    })
    if (!rl.ok) {
      return NextResponse.json(
        { ok: false, error: 'Too many requests', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }
    return handleAutopilotAction(body, userId)
  }

  if (!prompt.trim()) {
    return NextResponse.json(
      { error: 'prompt is required' },
      { status: 400 },
    )
  }
  if (isTooLong(prompt, MAX_PROMPT_CHARS)) {
    const err = lengthError('prompt', MAX_PROMPT_CHARS)
    return NextResponse.json({ error: err.error }, { status: err.status })
  }

  // A caller may bring their own provider key. It is validated here and
  // passed straight to the shared chain as the caller's key only.
  const callerKey = body?.agentKey === undefined ? undefined : (parseAgentKey(body.agentKey) ?? undefined)
  if (body?.agentKey !== undefined && !callerKey) {
    return NextResponse.json(
      { error: 'That key does not look right. Check the provider and key and try again.' },
      { status: 400 },
    )
  }

  // Key order for generation: the key typed/pasted on the create page
  // first, then the user's stored provider keys (Settings) in preset
  // order. A dead or wrong-provider page key must not shadow working
  // saved keys — that combination used to land every generate on the
  // practice version while the saved keys were never tried. Exhausting
  // the user's own keys must still not silently switch to the server's
  // environment keys: when the user has any key of their own, only
  // those are tried. With no user key at all, the env chain runs as
  // before (a deployment may configure server keys).
  const storedKeys = signedIn && userId ? await loadStoredAgentKeys(userId) : []
  const candidateKeys: AgentKey[] = []
  const seenKeys = new Set<string>()
  for (const candidate of [
    ...(callerKey ? [{ ...callerKey, source: 'caller' as const }] : []),
    ...storedKeys.map((key) => ({ ...key, source: 'stored' as const })),
  ]) {
    const identity = `${candidate.provider.trim().toLowerCase()}:${candidate.key}`
    if (seenKeys.has(identity)) continue
    seenKeys.add(identity)
    candidateKeys.push(candidate)
  }
  const onlyCandidateKeys = candidateKeys.length > 0
  // Set when a key failed but a later key answered, so the success
  // response can say plainly which key did not work instead of
  // silently using a different one.
  let keyFailoverNotice: string | null = null

  // ── Guest rate limit ────────────────────────────────────────────────────
  // Same prompt limits as signed-in users above; guests additionally get
  // 10 generations per hour per IP so one address cannot burn the LLM budget.
  if (!signedIn) {
    // x-forwarded-for is client-controlled, so it is never trusted on its
    // own — getClientIp returns the shared 'direct' bucket unless a trusted
    // proxy count is configured (see rateLimit.ts). A spoofed header must
    // not rotate this LLM-spending endpoint into a fresh bucket.
    const ip = getClientIp(request)
    const rl = await rateLimit(`guest:generate:${ip}`, { windowMs: GUEST_GENERATE_WINDOW_MS, max: GUEST_GENERATE_MAX })
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Too many generations from this address. Please try again later.', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }
  }

  // Lane D: signed-in generation had NO limit (env-key spend). 30/min
  // per user is far above human use and bounds a runaway client.
  if (signedIn && userId) {
    const rl = await rateLimit(`generate:user:${userId}`, { windowMs: 60_000, max: 30 })
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Too many generations. Please try again in a minute.', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }
  }

  // ── Document scoping (R2.2 / R5.1) ─────────────────────────────────────
  // Optional `documentIds` in the body: verified against the requesting
  // user's knowledge base before anything is generated, so a rag node is
  // only ever scoped to a document that exists for this user.
  if (
    body.documentIds !== undefined &&
    (!Array.isArray(body.documentIds) ||
      body.documentIds.length > 100 ||
      body.documentIds.some(
        (id: unknown) => typeof id !== 'string' || !id.trim() || id.length > 128,
      ))
  ) {
    return NextResponse.json({ error: 'documentIds must be a list of document ids.' }, { status: 400 })
  }
  const documentIds: string[] = Array.isArray(body.documentIds)
    ? [...new Set(body.documentIds as string[])]
    : []
  const docScope = await verifyDocumentIds(documentIds, signedIn ? userId : undefined)
  const scopedDocumentId = docScope.scoped[0]
  // Always present: no selection is an explicit empty scope, so the
  // response (and the saved agent) can never imply whole-library access.
  const documentsField: DocumentScope = { scoped: docScope.scoped, missing: docScope.missing }
  const documentWarning =
    docScope.missing.length > 0
      ? `Document ids not found for this account and left unlinked: ${docScope.missing.join(', ')}.`
      : ''

  // Production guard (merge round): mock generation is a dev/test
  // bypass — in a production build the flags are ignored, so real
  // users never get a canned template workflow.
  const useMock =
    devFlagEnabled('NEXT_PUBLIC_MOCK_LLM', 'true') ||
    devFlagEnabled('MOCK_LLM', 'true')

  // ── Dev mock path ────────────────────────────────────────────────────────
  if (useMock) {
    // Simulate model thinking time
    await new Promise((r) => setTimeout(r, 2500))
    const workflow = scopeWorkflowToDocuments(buildMockWorkflow(prompt), documentsField.scoped)
    ensureRagDefaults(workflow)
    const { stripped } = stripPlaceholderApiUrls(workflow)
    const persona = templatePersona(prompt)
    // A7: the mock path is a generate path too — a greeter via the mock
    // must not get a RAG node either. Fidelity is computed on the
    // pre-prune workflow (what the template produced); the pruning note
    // names what was deliberately removed.
    const fidelity = fidelityCheck(prompt, workflow)
    const pruned = pruneWorkflow(workflow, { prompt, role: persona.role, documentIds: docScope.scoped })
    const warningParts: string[] = []
    if (stripped.length > 0) {
      warningParts.push(`Placeholder URL removed from the send step: ${stripped.join(', ')}.`)
    }
    const pruneNote = pruneWarningText(pruned.pruned, pruned.addedLlm)
    if (pruneNote) warningParts.push(pruneNote)
    // Agent-to-agent (Job 3, Phase 1): the template never emits an ask
    // step, so an ask is named here instead of silently lost.
    const askGap = askAgentGapText(prompt, pruned.workflow)
    if (askGap) warningParts.push(askGap)
    if (documentWarning) warningParts.push(documentWarning)
    return NextResponse.json({
      workflow: pruned.workflow,
      _mock: true,
      source: 'template' as const,
      fidelity,
      persona,
      missingCredentials: await missingCredentialsFor(userId, pruned.workflow),
      ...(documentsField ? { documents: documentsField } : {}),
      ...(warningParts.length > 0 ? { warning: warningParts.join(' ') } : {}),
    })
  }

  // ── Inference via the single shared chain (src/lib/llm.ts) ─────────────
  // The provider list used to live inline here with different model strings
  // from the shared chain and different timeouts; it has drifted once
  // already, so it is deleted. One chain, one place to change a model. The
  // chain's own deadline keeps this inside the route's 60s budget.
  // The system prompt and token budget live in src/lib/workflow/generate.ts
  // (H11 / Job 4 I5): the maker skill (MAKER_SKILL_PROMPT) plus the full
  // GENERATE_SYSTEM_PROMPT appended — Lane B measured skill+full beats
  // skill-alone on the support prompt (10 nodes incl. clarify, passes
  // validation, vs 8 nodes, no clarify, template fallback) with equal
  // P1 quality — and GENERATE_MAX_TOKENS = 1024, so the one call returns
  // the whole agent design (name + role + greeting + tone + systemPrompt
  // + assumptions + workflow) in a single strict JSON object. Neither
  // text names a provider or a model (M2).
  const systemPrompt = GENERATE_MAKER_SYSTEM_PROMPT

  // One generate attempt: inference → design parse/validate → expand →
  // validate. Returns the workflow (with its design + repaired persona)
  // or an error string; the caller decides fallback vs retry.
  // Validation runs against the ORIGINAL prompt (the retry prompt wraps
  // it) and against the verified document ids, so a rag node scoped to
  // an unknown document fails here the way a bad condition config does.
  //
  // Job 10 (K4): `truncatedSeen` is armed when an attempt's reply is
  // cut off (unclosed braces). The fidelity error-retry re-enters
  // attemptGenerate with the same prompt; when armed, that re-entry
  // asks for a COMPACT design instead of retrying the same size. The
  // flag lives in this closure, so generateWithFidelityRetry's shape
  // (3 attempts max, same prompts) is unchanged.
  let truncatedSeen = false

  // Job 10 (K3): one repair call for a JSON-like reply that will not
  // parse — the broken JSON goes back to the model with an instruction
  // to fix the syntax and change nothing else. Same key, same chain,
  // jsonMode on, temperature 0 (a fix, not a fresh design), and the
  // same GENERATE_MAX_TOKENS budget — the repaired output IS the same
  // design, so it needs the same budget; "small" here means one call
  // on the broken text, not a fresh design. Returns the re-extraction
  // of the repair reply, or null when the repair call itself fails;
  // the caller treats a failed repair exactly like the original parse
  // failure. The repair lives inside attemptGenerate, so the fidelity
  // budget's shape is unchanged: generateWithFidelityRetry still sees
  // the same number of attempts.
  async function repairDesignJson(brokenJson: string): Promise<ExtractJsonResult | null> {
    const repair = await chatCompletion({
      system: REPAIR_SYSTEM_PROMPT,
      prompt: `Fix ONLY the JSON syntax of the following broken JSON so it parses. Do not change any values, do not add or remove fields, do not add explanation. Return ONLY the corrected raw JSON, no markdown fences.\n\n${brokenJson}`,
      maxTokens: GENERATE_MAX_TOKENS,
      temperature: 0,
      agentKeys: candidateKeys.length > 0 ? candidateKeys : undefined,
      onlyAgentKey: false,
      onlyAgentKeys: onlyCandidateKeys,
      jsonMode: true,
    })
    if (!repair.ok) return null
    return extractJsonObject(repair.text || '')
  }

  async function attemptGenerate(attemptPrompt: string): Promise<GenerateAttempt> {
    // K4: a retry after truncation asks for the compact design.
    const modelPrompt = truncatedSeen ? attemptPrompt + COMPACT_RETRY_SUFFIX : attemptPrompt
    const completion = await chatCompletion({
      system: systemPrompt,
      prompt: modelPrompt,
      maxTokens: GENERATE_MAX_TOKENS,
      temperature: 0.7,
      agentKeys: candidateKeys.length > 0 ? candidateKeys : undefined,
      onlyAgentKey: false,
      onlyAgentKeys: onlyCandidateKeys,
      jsonMode: true,
    })

    if (completion.ok && completion.failures && completion.failures.length > 0 && !keyFailoverNotice) {
      // A key failed but a later one answered. Name the dead key in the
      // success warning — using a different key silently is how a wrong
      // page key stayed invisible while every generate looked broken.
      const first = completion.failures[0]
      keyFailoverNotice =
        `One of your keys did not work (${first.provider}: ${first.message}) ` +
        `so your next saved key was used instead. Check that key's provider and value in Settings, ` +
        `or remove the key typed on this page if it is the wrong one.`
    }

    if (!completion.ok) {
      if (candidateKeys.length === 0 && !hasInferenceProvider()) {
        // No key anywhere: not a provider failure, a missing setup step.
        // Say exactly that instead of listing every provider as
        // "not configured".
        return {
          error:
            'No AI key is set up yet, so no AI service could be called. ' +
            'Add your provider key in Settings (or paste it on this page), then generate again. ' +
            'Until then you only get this practice version.',
        }
      }
      // The notice on the create page shows this reason, so a timeout must
      // read as words ("NVIDIA took too long to answer (over 30 seconds)…"),
      // not as the raw abort message. Identical retries (same provider, same
      // message) collapse to one line instead of repeating the sentence.
      const seen = new Set<string>()
      const reason =
        completion.failures
          ?.filter((f) => {
            const key = `${f.provider}|${f.message}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          .map((f) => {
            const preset = LLM_PROVIDERS.find((p) => f.provider.startsWith(p.label))
            const seconds = Math.round(((preset?.timeoutMs ?? PER_PROVIDER_TIMEOUT_MS) as number) / 1000)
            return humanizeLlmTestError(`${f.provider}: ${f.message}`, f.provider, seconds)
          })
          .join('; ') || 'All endpoints unavailable'
      logError('[generate] All inference endpoints failed — using fallback workflow.', reason)
      return { error: reason }
    }

    // Job 10 (K2/K3/K4): lenient extraction replaces the naive
    // fence-strip + JSON.parse — a reply that IS valid JSON must never
    // fail the parse again. 'invalid' gets ONE repair call (fix the
    // syntax, change nothing else) inside this attempt; 'truncated'
    // arms the compact retry (the fidelity error-retry re-enters
    // attemptGenerate with the compact suffix appended); 'no-json'
    // spends no repair call. A parse failure is still an attempt
    // error (the error retry / template fallback applies) — never a
    // silent partial design. The model returns ONE strict design
    // object { name, role, greeting, tone, systemPrompt,
    // assumptions[], workflow } — not a bare workflow — which is then
    // validated (validateMakerDesign), scrubbed, and per-field
    // repaired below.
    const content = completion.text || ''
    let extraction = extractJsonObject(content)
    if (!extraction.ok && extraction.reason === 'invalid') {
      const repaired = await repairDesignJson(extraction.raw)
      if (repaired) extraction = repaired
    }
    if (!extraction.ok) {
      if (extraction.reason === 'truncated') truncatedSeen = true
      logError('[generate] Design JSON did not parse — using fallback workflow.', extraction.reason)
      return { error: 'invalid response payload' }
    }
    const parsed: unknown = extraction.value

    // validateMakerDesign is Lane C's seam (coordinator stub in Lane B
    // — it throws). A throw means "invalid design", exactly like an
    // ok:false: the attempt errors with the reason named.
    let validated: ReturnType<typeof validateMakerDesign>
    try {
      validated = validateMakerDesign(parsed)
    } catch (e) {
      logError('[generate] Design validation threw — using fallback workflow.', e)
      return { error: `invalid agent design: ${e instanceof Error && e.message ? e.message : 'design validation failed'}` }
    }
    if (!validated.ok) {
      logError('[generate] Agent design failed validation — using fallback workflow.', validated.errors.join('; '))
      return { error: `invalid agent design: ${validated.errors.join('; ') || 'design validation failed'}` }
    }
    let design: MakerDesign
    try {
      design = scrubDesign(validated.design)
    } catch (e) {
      logError('[generate] Design scrub threw — using fallback workflow.', e)
      return { error: `invalid agent design: ${e instanceof Error && e.message ? e.message : 'design validation failed'}` }
    }
    // Per-field repair (M4): a bad/missing identity field is repaired
    // from the prompt (repairDesignField, else derivePersona for that
    // field) — the design's own persona survives, field by field.
    const { persona, repairedFields } = designPersona(design, prompt)

    const expanded = expandCompactWorkflow(design.workflow)
    if ('error' in expanded) {
      logError('[generate] AI workflow failed expansion — using fallback workflow.', expanded.error)
      return { error: expanded.error }
    }
    const workflow = expanded.workflow

    if (!workflow || typeof workflow !== 'object') {
      console.warn('Inference server returned an invalid workflow payload — using fallback workflow.')
      return { error: 'invalid workflow payload' }
    }

    // The model is only told the node shape — it can still return a workflow
    // that cannot run (e.g. a condition node with no condition). The same
    // check the save path enforces runs here, plus the GAP-3 rag rule: a
    // document question whose AI workflow has no `rag` node is rejected.
    // Either way a broken AI workflow never reaches the user as source 'ai':
    // it falls back to the template with the reason, exactly like a failed
    // inference does.
    // Repair-first (2026-12-16): missing support/document steps and
    // hallucinated document ids are fixed deterministically instead of
    // discarding the AI agent for a practice version. Only a genuinely
    // broken graph still errors here.
    const repaired = repairGeneratedWorkflow(workflow, prompt, docScope.scoped)
    const graphError = validateGeneratedWorkflow(repaired.workflow, prompt, docScope.scoped)
    if (graphError) {
      logError('[generate] AI workflow failed validation — using fallback workflow.', graphError)
      return { error: graphError }
    }

    return { workflow: repaired.workflow, design, persona, repairedFields, repairs: repaired.repairs }
  }

  // Agent-to-agent (Job 3, Phase 1): the caller's own agents (id + name)
  // for ask-step resolution — same shape as GET /api/agents. Guests get
  // [], so a guest ask step is unresolved and dropped with a warning.
  let ownAgents: AgentReference[] = []
  if (signedIn && userId) {
    try {
      const db = await getDb()
      const rows = await db.collection('agents').find({ userId: String(userId) }).project({ name: 1 }).toArray()
      ownAgents = rows.map((row) => ({ id: String(row._id), name: typeof row.name === 'string' ? row.name : String(row._id) }))
    } catch (e) {
      logError('[generate] Could not load own agents — ask steps will be left out.', e)
    }
  }

  // Fidelity retry (R3.3 / D3): one retry with the missing steps named,
  // then the best workflow with an honest warning — never silently.
  const result = await generateWithFidelityRetry(prompt, attemptGenerate)

  if ('error' in result) {
    return fallbackWorkflowResponse(prompt, result.error, scopedDocumentId, docScope.missing, documentsField, userId)
  }

  const workflow = scopeWorkflowToDocuments(result.workflow, documentsField.scoped)
  ensureRagDefaults(workflow)
  // F1: a placeholder api URL is stripped to the honest '' shape and
  // named in the warning string (appended, not replacing the fidelity
  // gap). Under A7 the step itself is then dropped by pruning below —
  // it does not stay behind with an empty URL.
  const { stripped } = stripPlaceholderApiUrls(workflow)
  // A7: prune AFTER the fidelity retry, on the final workflow — so
  // dropping a step the fidelity check counts as "missing" cannot
  // trigger a pointless retry loop. The fidelity report below is the
  // pre-prune one (what the model produced vs what was requested); a
  // pruned step is a deliberate drop, named in the warning by the same
  // pattern as a stripped URL. Pruning also drops the node a stripped
  // URL left behind with url '' — A7 drops it, it does not stay empty.
  // Job 4 (M3/M4): the persona is the LLM design's own persona (field-
  // repaired in designPersona), NOT derivePersona — the deterministic
  // persona survives only as the per-field fallback inside
  // designPersona, and as the whole-design fallback on the template
  // path. The ?? is defensive only: every maker attempt pairs its
  // workflow with a persona, so it fires for pre-skill attempt shapes.
  const persona = result.persona ?? derivePersona(prompt)
  // Agent-to-agent (Job 3, Phase 1): resolve ask-agent steps to the
  // caller's own agents BEFORE pruning, so a named agent becomes its
  // id and an unknown name is dropped with a warning — never an
  // invented id.
  const askResolved = resolveAskAgentSteps(workflow, ownAgents, prompt)
  const pruned = pruneWorkflow(askResolved.workflow, { prompt, role: persona.role, documentIds: docScope.scoped, knownAgentIds: ownAgents.map((a) => a.id) })
  const prunedWorkflow = pruned.workflow
  const fidelity = result.fidelity
  // AF-008 canonical gate: the AI workflow must compile to a valid v1
  // definition before it is returned as source 'ai'. A graph that
  // fails the gate falls back to the template with the reason named —
  // never shipped silently as a broken graph.
  const canonical = toCanonicalDefinition(prunedWorkflow)
  if ('error' in canonical) {
    return fallbackWorkflowResponse(prompt, canonical.error, scopedDocumentId, docScope.missing, documentsField, userId)
  }
  // Main HEAD (2e8436d) re-application (PORT-CONTRACT §4): the same
  // check the save path enforces — a broken AI workflow never reaches
  // the user as source 'ai': it falls back to the template with the
  // reason, exactly like a failed inference does. validateGeneratedWorkflow
  // inside attemptGenerate already runs this check pre-prune; this covers
  // the final pruned workflow actually returned.
  const graphError = validateWorkflowGraph(prunedWorkflow)
  if (graphError) {
    logError('[generate] AI workflow failed validation — using fallback workflow.', graphError)
    return fallbackWorkflowResponse(prompt, graphError, scopedDocumentId, docScope.missing, documentsField, userId)
  }
  const warningParts: string[] = []
  if (keyFailoverNotice) warningParts.push(keyFailoverNotice)
  if (result.repairs && result.repairs.length > 0) {
    warningParts.push(`Your AI agent was kept and fixed up: ${result.repairs.join('; ')}.`)
  }
  if (fidelityHasMismatch(fidelity)) {
    warningParts.push(
      `The generated agent does not match every requested step. ${fidelityGapText(fidelity)}`,
    )
  }
  if (stripped.length > 0) {
    warningParts.push(`Placeholder URL removed from the send step: ${stripped.join(', ')}.`)
  }
  const pruneNote = pruneWarningText(pruned.pruned, pruned.addedLlm)
  if (pruneNote) warningParts.push(pruneNote)
  const askWarning = askAgentWarningText(askResolved.unresolved)
  if (askWarning) warningParts.push(askWarning)
  if (documentWarning) warningParts.push(documentWarning)
  // Job 4 (I3/D7): the design's assumptions, scrubbed and capped (at
  // most 10 entries, each at most 200 chars). Absent when the design
  // carried none — never fabricated. The mock/template paths carry no
  // assumptions field at all.
  const assumptions = capAssumptions(result.design?.assumptions)
  return NextResponse.json({
    workflow: prunedWorkflow,
    source: 'ai' as const,
    canonical: { version: 1, hash: canonical.hash },
    fidelity,
    // The design's persona travels with the workflow, so the create
    // page can show it for review/edit before save. It comes from the
    // LLM's own design (field-repaired), never from the model's
    // workflow JSON, whose llm systemPrompt stays a ≤20-word task
    // phrase (generate.ts).
    persona,
    missingCredentials: await missingCredentialsFor(userId, prunedWorkflow),
    ...(documentsField ? { documents: documentsField } : {}),
    ...(assumptions ? { assumptions } : {}),
    ...(warningParts.length > 0 ? { warning: warningParts.join(' ') } : {}),
  })
}

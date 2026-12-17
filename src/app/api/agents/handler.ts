import { NextRequest, NextResponse } from 'next/server'
import crypto from 'node:crypto'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS, MAX_PROMPT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED, getOptionalAuth, loginRequiredResponse } from '@/lib/auth/session'
import { encrypt } from '@/lib/crypto'
import {
  agentNameFromPrompt,
  cleanAgentName,
  isGenericAgentName,
  isDuplicateAgentName,
  isPlaceholderAgentName,
  isUsableAgentName,
  nextAvailableAgentName,
  normalizeAgentName,
} from '@/lib/agentName'
import {
  ensureAgentNameIndex,
  isDuplicateKeyError,
  listTakenNames,
  repairLegacyDuplicateNames,
} from '@/lib/agentNameStore'
import { checkPermission } from '@/lib/permissions'
import { hasActiveAccess, type SubscriptionLike } from '@/lib/payments'
import { planForUser } from '@/lib/billing/plans'
import { checkEntitlement } from '@/lib/billing/entitlements'
import { countAgents } from '@/lib/billing/metering'
import { claimCapSlot, releaseCapSlot } from '@/lib/billing/capClaims'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { auditAgentLifecycle } from '@/lib/audit'
import { saveAgentVersion } from '@/lib/agentVersionStore'
import { validateWorkflowGraph } from '@/lib/workflow/condition'
import { repairAskWiring } from '@/lib/workflow/graphInvariants'
import { validateAgentFields } from '@/lib/agents/validation'
import { getAgentGreeting } from '@/lib/agents/greeting'
import { validateScheduleInput } from '@/lib/agents/scheduleInput'
import { verifyOwnedDocumentIds } from '@/lib/rag/agentFileScope'

export async function GET(request: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): list is a read, 60/min per client IP.
  const listRl = await rateLimit(`agents:list:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!listRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: listRl.retryAfterMs }, { status: 429 })
  }
  const auth = await getOptionalAuth()
  // Database/config fault during verification: plain 503, never 401/guest.
  if (auth instanceof NextResponse) return auth
  if (auth === 'invalid') return loginRequiredResponse()
  // Guest mode: a guest has no saved agents — empty list, never another
  // user's agents and never a shared/demo account.
  if (auth === 'guest') return NextResponse.json([])

  const userId = auth.userId
  const db = await getDb()

  const agents = await db
    .collection('agents')
    .find({ userId }, { projection: { userApiKey: 0, webhookSecret: 0 } }) // never expose the encrypted key or the webhook token
    .sort({ createdAt: -1 })
    .limit(500)
    .toArray()

  // Support workflow (D4): backfill the greeting on read for agents
  // saved before the field existed — derived, never written back here.
  return NextResponse.json(
    agents.map((agent) =>
      typeof agent.greeting === 'string' && agent.greeting.trim()
        ? agent
        : { ...agent, greeting: getAgentGreeting(agent) },
    ),
  )
}

export async function POST(request: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): creating an agent is a write,
  // 30/min per client IP — placed before auth so unauthenticated hammering
  // is throttled too.
  const createRl = await rateLimit(`agents:create:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!createRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: createRl.retryAfterMs }, { status: 429 })
  }
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

  let payload
  try {
    payload = await verifyJwtSession(token)
  } catch (error) {
    // DB/config fault is a plain 503, not \"log in again\" (merge round).
    return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }

  const userId = payload.sub
  const permission = await checkPermission(userId, 'canCreateAgents')
  if (!permission.allowed) {
    return NextResponse.json({ error: permission.reason }, { status: permission.status ?? 403 })
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  // Lane D: wrong-typed fields crashed on .trim() (500) or were stored
  // raw (arbitrary status/tags/provider). Refuse them plainly.
  for (const field of ['name', 'description', 'prompt', 'llmProvider', 'userApiKey'] as const) {
    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
      return NextResponse.json({ error: `${field} must be text.` }, { status: 400 })
    }
  }
  if (body.status !== undefined && !['draft', 'active', 'paused'].includes(body.status)) {
    return NextResponse.json({ error: 'status must be one of: draft, active, paused.' }, { status: 400 })
  }
  if (
    body.tags !== undefined &&
    (!Array.isArray(body.tags) || body.tags.length > 20 ||
      body.tags.some((tag: unknown) => typeof tag !== 'string' || tag.length > 40))
  ) {
    return NextResponse.json({ error: 'tags must be a list of at most 20 short words.' }, { status: 400 })
  }
  if (body.autoName !== undefined && typeof body.autoName !== 'boolean') {
    return NextResponse.json({ error: 'autoName must be true or false.' }, { status: 400 })
  }

  // A workflow with an unsafe Condition node is refused at save time, not
  // discovered when it runs.
  if (body.workflow !== undefined && body.workflow !== null) {
    const workflowError = validateWorkflowGraph(body.workflow)
    if (workflowError) {
      return NextResponse.json({ error: workflowError }, { status: 400 })
    }
    // Save-time invariant: an ask-another-agent step's answer must be
    // consumed by a combine/answer step in every saved agent.
    body.workflow = repairAskWiring(body.workflow).workflow
  }

  // Over-long text fields are refused before they reach the database.
  for (const [field, max] of [['prompt', MAX_PROMPT_CHARS], ['description', MAX_DESCRIPTION_CHARS], ['name', MAX_NAME_CHARS]] as const) {
    if (isTooLong(body[field], max)) {
      const err = lengthError(field, max)
      return NextResponse.json({ error: err.error }, { status: err.status })
    }
  }

  const {
    name,
    description,
    prompt,
    workflow,
    llmProvider,
    userApiKey, // plain-text key supplied by the user — we encrypt before storing
    status = 'draft',
    tags = [],
    // Set by callers that never showed the user a name field (the builder's
    // autosave). Those accept a numbered variant instead of failing the save.
    autoName = false,
  } = body

  // N5 (agent-naming): a caller-supplied "Untitled Draft" is the
  // builder's placeholder, not a name — it never wins over the prompt.
  // Precedence is user-typed name > explicit name in the prompt >
  // derived name, so a made agent never stays "Untitled Draft (N)"
  // when a prompt exists. With no name and no prompt, autosave still
  // saves under the neutral "New Agent" base; a non-autosave caller
  // gets the 400 below instead of a placeholder agent.
  const typedName = cleanAgentName(name)
  const promptText = typeof prompt === 'string' ? prompt.trim() : ''
  const descriptionText = typeof description === 'string' ? description.trim() : ''
  const sourceText = promptText || descriptionText
  // Round 10: a workflow-derived/generic supplied name ("By This
  // Workflow Agent", the AI design name riding the save) never wins
  // when a prompt exists to derive a proper name from.
  const usableTypedName =
    typedName &&
    !isPlaceholderAgentName(typedName) &&
    !(sourceText && isGenericAgentName(typedName))
      ? typedName
      : ''
  let requested = usableTypedName
  if (!requested && sourceText) {
    requested = agentNameFromPrompt(sourceText, 'New Agent')
  }
  if (!requested && autoName) {
    requested = 'New Agent'
  }

  if (!requested) {
    return NextResponse.json(
      { error: 'name is required' },
      { status: 400 },
    )
  }

  if (!isUsableAgentName(requested)) {
    return NextResponse.json(
      { error: 'Agent names must contain letters or numbers.' },
      { status: 400 },
    )
  }

  // H23: a schedule may be set at creation — same validation as PATCH.
  // An invalid cron is a 400, never a silently dropped field.
  let createSchedule: { cron: string; timezone?: string } | null = null
  if ('schedule' in body && body.schedule !== undefined) {
    const checked = validateScheduleInput(body.schedule)
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 })
    }
    createSchedule = checked.schedule
  }

  // Agent knobs the orchestrator reads (role, system prompt, budgets,
  // fallback). Validated with sane bounds; a bad value is a 400,
  // not a silently dropped field.
  const agentFields = validateAgentFields(body)
  if (!agentFields.ok) {
    return NextResponse.json(
      { error: agentFields.errors.join(' ') },
      { status: 400 },
    )
  }

  // Encrypt the API key only if one was provided
  const encryptedKey = userApiKey?.trim() ? encrypt(userApiKey.trim()) : undefined

  const db = await getDb()

  // C1: a lapsed subscription is not Pro. Agent creation needs a live trial
  // or a live paid term; an expired trial or an expired Pro term is refused
  // with 403 instead of letting the API bypass the upgrade modal (the
  // trial-expiry half of this check is the same rule, applied to creation
  // only — listing and other reads are untouched). The session check above
  // guarantees the user row exists in production (verifyJwtSession throws
  // without it), so a missing row — only reachable against a stand-in DB —
  // is not treated as expired.
  const owner = await db
    .collection('users')
    .findOne<SubscriptionLike>({ _id: new ObjectId(userId) })
  if (owner && !hasActiveAccess(owner)) {
    return NextResponse.json(
      { error: 'Your subscription has ended. Upgrade to Pro to create agents.' },
      { status: 403 },
    )
  }

  // AF-020 (Apple fix M10): agent-count entitlement — the Free plan caps
  // agents at 10 and the billing page says so, so creation enforces it
  // here, once, before any insert. A user with no row — only reachable
  // against a stand-in DB — is read as Free (planForUser only grants Pro
  // on a live paid term). A refused creation is never counted: the count
  // is read before the insert, and nothing is written on refusal.
  const plan = planForUser((owner ?? {}) as SubscriptionLike)
  const agentDecision = checkEntitlement(plan, 'agent', await countAgents(db, userId))
  if (!agentDecision.allowed) {
    return NextResponse.json({ error: agentDecision.reason }, { status: 403 })
  }

  const settings = await db.collection('workspace_settings').findOne({ userId })
  if (settings?.permissions?.canEditWorkflows === false) {
    return NextResponse.json({ error: 'Agent editing permission is disabled for this workspace.' }, { status: 403 })
  }
  await ensureAgentNameIndex(db)
  // Agents saved before uniqueness was enforced can still share a name; clean
  // those up first so the list we are about to compare against is truthful.
  await repairLegacyDuplicateNames(db, userId)

  const taken = await listTakenNames(db, userId)
  const clash = taken.find((existing) => isDuplicateAgentName(existing, requested))

  let agentName = requested
  if (clash) {
    if (!autoName) {
      return NextResponse.json(
        {
          error: `You already have an agent named "${clash}". Choose a different name.`,
          existingName: clash,
        },
        { status: 409 },
      )
    }
    agentName = nextAvailableAgentName(requested, taken)
  }

  const now = new Date()

  // Support workflow (D4): derive + store the greeting when the caller
  // did not send one but a systemPrompt is present — the persona line
  // carries it (else the default intro from the name).
  const derivedGreeting =
    agentFields.fields.greeting === undefined && agentFields.fields.systemPrompt
      ? getAgentGreeting({ name: agentName, systemPrompt: agentFields.fields.systemPrompt })
      : undefined

  // Claim the agent slot atomically right before the insert (Lane B):
  // the gate above ran before name repair, and count-then-insert let
  // parallel creates each pass and together overshoot the cap. The
  // claim is a conditional counter increment — exactly one racer gets
  // the last slot. Released again if the insert fails.
  const claim = await claimCapSlot(db, {
    userId,
    kind: 'agent',
    plan,
    currentCount: await countAgents(db, userId),
  })
  if (!claim.claimed) {
    return NextResponse.json({ error: claim.reason }, { status: 403 })
  }

  let result
  try {
    result = await db.collection('agents').insertOne({
      userId,
      name: agentName,
      nameNormalized: normalizeAgentName(agentName),
      description: description?.trim() ?? '',
      prompt: prompt?.trim() ?? '',
      workflow: workflow ?? null,
      llmProvider: llmProvider ?? null,
      userApiKey: encryptedKey ?? null,
      // C-6: per-workflow webhook secret, minted at creation. The
      // production webhook URL must carry it as ?token= (checked in
      // constant time in webhookRoute.ts). It is returned once, in the
      // create response below — list/get responses exclude it, so the
      // token is only ever seen by the owner at creation time.
      webhookSecret: crypto.randomBytes(32).toString('hex'),
      status,
      tags: Array.isArray(tags) ? tags : [],
      // Files selected for this agent only (2026-12-16). Empty/absent =
      // the agent reads no files, never the whole library.
      // Verified live + owned: a dead or foreign id is never stored
      // as this agent's file selection.
      documentIds: await verifyOwnedDocumentIds(db, userId, body.documentIds),
      workflowVersion: 1,
      ...(createSchedule ? { schedule: createSchedule } : {}),
      // P1-1: the orchestrator's critic lookup, budgets and
      // fallback all read these — they are stored, not just typed.
      ...(agentFields.fields.role !== undefined ? { role: agentFields.fields.role } : {}),
      ...(agentFields.fields.systemPrompt !== undefined ? { systemPrompt: agentFields.fields.systemPrompt } : {}),
      ...(agentFields.fields.greeting !== undefined
        ? { greeting: agentFields.fields.greeting }
        : derivedGreeting
          ? { greeting: derivedGreeting }
          : {}),
      ...(agentFields.fields.model !== undefined ? { model: agentFields.fields.model } : {}),
      ...(agentFields.fields.maxTokenBudget !== undefined ? { maxTokenBudget: agentFields.fields.maxTokenBudget } : {}),
      ...(agentFields.fields.maxRetryCount !== undefined ? { maxRetryCount: agentFields.fields.maxRetryCount } : {}),
      ...(agentFields.fields.fallbackAgentId !== undefined ? { fallbackAgentId: agentFields.fields.fallbackAgentId } : {}),
      createdAt: now,
      updatedAt: now,
    })
  } catch (error) {
    // The insert did not happen: hand the claimed slot back.
    await releaseCapSlot(db, { userId, kind: 'agent' })
    if (isDuplicateKeyError(error)) {
      return NextResponse.json(
        { error: `You already have an agent named "${agentName}". Choose a different name.` },
        { status: 409 },
      )
    }
    throw error
  }

  const inserted = await db.collection('agents').findOne(
    { _id: result.insertedId },
    { projection: { userApiKey: 0 } }, // don't return the encrypted key; webhookSecret IS returned once here (C-6)
  )

  await auditAgentLifecycle({
    userId,
    action: 'agent.create',
    agentId: String(result.insertedId),
  })
  await saveAgentVersion(db, {
    userId,
    agentId: String(result.insertedId),
    version: 1,
    prompt: prompt?.trim() ?? '',
    workflow: workflow ?? undefined,
    llmProvider: llmProvider ?? undefined,
    notes: 'Initial agent version',
  })

  return NextResponse.json(inserted, { status: 201 })
}

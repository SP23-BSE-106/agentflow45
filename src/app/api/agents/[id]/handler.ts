import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { releaseCapSlot } from '@/lib/billing/capClaims'
import { MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS, MAX_PROMPT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { rethrowIfServerFault, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import {
  cleanAgentName,
  isDuplicateAgentName,
  isUsableAgentName,
  normalizeAgentName,
} from '@/lib/agentName'
import { listTakenNames, ensureAgentNameIndex, repairLegacyDuplicateNames } from '@/lib/agentNameStore'
import { checkPermission } from '@/lib/permissions'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { auditAgentLifecycle } from '@/lib/audit'
import { saveAgentVersion } from '@/lib/agentVersionStore'
import { encrypt } from '@/lib/crypto'
import { validateWorkflowGraph } from '@/lib/workflow/condition'
import { repairAskWiring } from '@/lib/workflow/graphInvariants'
import { checkSaveFidelity, isFidelityContext } from '@/lib/workflow/saveFidelity'
import { validateAgentFields } from '@/lib/agents/validation'
import { getAgentGreeting } from '@/lib/agents/greeting'
import { validateScheduleInput } from '@/lib/agents/scheduleInput'
import { agentFileScopeParts } from '@/lib/rag/agentFileScope'

async function getAuthenticatedUserId() {
  const token = await getSessionTokenFromCookies()
  if (!token) return null
  try {
    const payload = await verifyJwtSession(token)
    return payload.sub
  } catch (error) {
    // DB/config fault rethrows to the dispatcher's plain 503; only a
    // genuinely invalid session reads as signed-out (merge round).
    rethrowIfServerFault(error)
    return null
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  // Rate limit (Lane A3, D1 remainder): reads 60/min per client IP.
  const byIdRl = await rateLimit(`agents:byid:read:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!byIdRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: byIdRl.retryAfterMs }, { status: 429 })
  }
  const userId = await getAuthenticatedUserId()
  if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

  const { id } = await params
  if (!ObjectId.isValid(id)) {
    return NextResponse.json({ error: 'Invalid agent ID' }, { status: 400 })
  }

  const db = await getDb()
  const agent = await db
    .collection('agents')
    .findOne(
      { _id: new ObjectId(id), userId },
      { projection: { userApiKey: 0, webhookSecret: 0 } },
    )

  if (!agent) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  // Support workflow (D4): backfill the greeting on read for agents
  // saved before the field existed — derived, never written back here.
  if (typeof agent.greeting !== 'string' || !agent.greeting.trim()) {
    return NextResponse.json({ ...agent, greeting: getAgentGreeting(agent) })
  }
  return NextResponse.json(agent)
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  // Rate limit (Lane A3, D1 remainder): writes 30/min per client IP.
  const delRl = await rateLimit(`agents:byid:write:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!delRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: delRl.retryAfterMs }, { status: 429 })
  }
  const userId = await getAuthenticatedUserId()
  if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

  const { id } = await params
  if (!ObjectId.isValid(id)) {
    return NextResponse.json({ error: 'Invalid agent ID' }, { status: 400 })
  }

  const db = await getDb()
  const permission = await checkPermission(userId, 'canEditWorkflows')
  if (!permission.allowed) {
    return NextResponse.json({ error: permission.reason }, { status: permission.status ?? 403 })
  }


  const result = await db
    .collection('agents')
    .deleteOne({ _id: new ObjectId(id), userId })

  if (result.deletedCount === 0) {
    return NextResponse.json({ error: 'Not found or not authorised to delete' }, { status: 404 })
  }
  // The deleted agent's plan slot frees up (Lane B cap claims).
  await releaseCapSlot(db, { userId, kind: 'agent' })
  // Deleting the agent revokes its per-agent key and test webhook and
  // drops any waiting run — none of them may fire for a deleted agent.
  await db.collection('personal_api_keys')
    .deleteMany({ userId: new ObjectId(userId), agentId: new ObjectId(id) })
    .catch(() => undefined)
  await db.collection('webhook_registrations')
    .deleteMany({ workflowId: id, userId })
    .catch(() => undefined)
  await db.collection('waiting_executions')
    .deleteMany({ workflowId: id, userId })
    .catch(() => undefined)

  await auditAgentLifecycle({ userId, action: 'agent.delete', agentId: id })
  return NextResponse.json({ success: true })
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  // Rate limit (Lane A3, D1 remainder): writes 30/min per client IP.
  const patchRl = await rateLimit(`agents:byid:write:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!patchRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: patchRl.retryAfterMs }, { status: 429 })
  }
  const userId = await getAuthenticatedUserId()
  if (!userId) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

  const { id } = await params
  if (!ObjectId.isValid(id)) {
    return NextResponse.json({ error: 'Invalid agent ID' }, { status: 400 })
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }
  // Lane D: an empty PATCH used to bump workflowVersion, write a version
  // row and report success for changing nothing.
  if (Object.keys(body).length === 0) {
    return NextResponse.json({ error: 'Nothing to update — send at least one field to change.' }, { status: 400 })
  }
  for (const field of ['name', 'description', 'prompt', 'llmProvider', 'greeting'] as const) {
    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
      return NextResponse.json({ error: `${field} must be text.` }, { status: 400 })
    }
  }
  // A non-string userApiKey used to silently CLEAR the stored key.
  if (body.userApiKey !== undefined && body.userApiKey !== null && typeof body.userApiKey !== 'string') {
    return NextResponse.json(
      { error: 'userApiKey must be text, or null/empty to remove the stored key.' },
      { status: 400 },
    )
  }

  // Fields this endpoint never writes are refused with a 400 that names
  // them, instead of being silently dropped (or, when one of them tripped
  // a later step, surfacing as an empty 500). The UI only ever sends the
  // allowlisted fields below, so a rejection here is always a bad caller.
  const writable = new Set([
    'name', 'description', 'status', 'tags', 'llmProvider', 'prompt',
    'workflow', 'userApiKey', 'role', 'systemPrompt', 'maxTokenBudget',
    'maxRetryCount', 'fallbackAgentId', 'schedule',
    // Support workflow (D4): the agent's opening greeting is writable.
    'greeting',
    // O4(a) repair (Lane R): 'model' was in the PATCH `allowed` list
    // below but NOT here, so every model PATCH 400'd at this gate
    // before validation ever ran. The agent-level model is writable.
    'model',
    // FP1 (R5.2): check-only input for the save-time fidelity comparison.
    // Accepted here, used below, NEVER persisted to the agent doc.
    'fidelityContext',
    // One-click deployment (Lane A, D1): check-only input for publish.
    // Accepted here, used below, NEVER persisted to the agent doc —
    // the publish writes deployedWorkflow / deployedAt / liveVersion /
    // status instead, exactly like fidelityContext never persists.
    'publish',
  ])
  const rejected = Object.keys(body).filter((key) => !writable.has(key))
  if (rejected.length > 0) {
    return NextResponse.json(
      { error: `These fields cannot be changed here: ${rejected.join(', ')}.` },
      { status: 400 },
    )
  }
  if ('tags' in body && body.tags !== undefined && body.tags !== null) {
    if (
      !Array.isArray(body.tags) || body.tags.length > 20 ||
      body.tags.some((tag: unknown) => typeof tag !== 'string' || tag.length > 40)
    ) {
      return NextResponse.json({ error: 'tags must be a list of at most 20 short words.' }, { status: 400 })
    }
  }
  if ('status' in body && body.status !== undefined && body.status !== null) {
    if (!['draft', 'active', 'paused'].includes(body.status)) {
      return NextResponse.json(
        { error: 'status must be one of: draft, active, paused.' },
        { status: 400 },
      )
    }
  }
  if ('publish' in body && body.publish !== undefined && body.publish !== null) {
    if (typeof body.publish !== 'boolean') {
      return NextResponse.json({ error: 'publish must be true or false.' }, { status: 400 })
    }
  }

  // H23: a schedule is settable here — the cron the trigger checker reads.
  // `null` clears it; anything else must be a valid cron expression.
  let validatedSchedule: { cron: string; timezone?: string } | null | undefined
  if ('schedule' in body) {
    const checked = validateScheduleInput(body.schedule)
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 })
    }
    validatedSchedule = checked.schedule
  }

  if (body.workflow !== undefined && body.workflow !== null) {
    const workflowError = validateWorkflowGraph(body.workflow)
    if (workflowError) {
      return NextResponse.json({ error: workflowError }, { status: 400 })
    }
    // Save-time invariant: an ask-another-agent step's answer must be
    // consumed by a combine/answer step in every saved agent.
    body.workflow = repairAskWiring(body.workflow).workflow
  }

  // FP1 (R5.2): save-time fidelity. A save that carries a `fidelityContext`
  // follows a Helper generate/merge, so the incoming graph is compared
  // against it (requested steps present, pre-merge steps preserved) and a
  // mismatch is warned about — the save still succeeds. A save with no
  // context is a manual edit: it saves silently, no check, no warning.
  // The context is NOT in the `allowed` list below, so it can never be
  // persisted to the agent doc. A present-but-malformed context is a bad
  // caller (400), never a silent skip of the check.
  let fidelityWarning: string | null = null
  if (
    'fidelityContext' in body &&
    body.fidelityContext !== undefined &&
    body.fidelityContext !== null
  ) {
    if (!isFidelityContext(body.fidelityContext)) {
      return NextResponse.json(
        { error: 'fidelityContext must have a prompt and a preMergeNodes list.' },
        { status: 400 },
      )
    }
    if (body.workflow !== undefined && body.workflow !== null) {
      fidelityWarning = checkSaveFidelity(body.workflow, body.fidelityContext)
    }
  }

  // Over-long text fields are refused before they reach the database.
  for (const [field, max] of [['prompt', MAX_PROMPT_CHARS], ['description', MAX_DESCRIPTION_CHARS], ['name', MAX_NAME_CHARS]] as const) {
    if (isTooLong(body[field], max)) {
      const err = lengthError(field, max)
      return NextResponse.json({ error: err.error }, { status: err.status })
    }
  }

  // Only allow updating safe fields (P1-1 adds the orchestrator knobs).
  // O4(a): 'model' is allowed — the agent-level model is writable, so the
  // readers in runLlmNode/runWorkflow are live, not dead code.
  // Support workflow (D4): 'greeting' is allowed — the opening greeting.
  const allowed = ['name', 'description', 'status', 'tags', 'llmProvider', 'prompt', 'workflow', 'userApiKey', 'role', 'systemPrompt', 'model', 'maxTokenBudget', 'maxRetryCount', 'fallbackAgentId', 'schedule', 'greeting']
  const update: Record<string, unknown> = { updatedAt: new Date() }
  for (const key of allowed) {
    if (key in body) update[key] = body[key]
  }
  // The schedule stored is the validated one (cron + optional timezone),
  // never the raw body value — `null` clears it.
  if (validatedSchedule !== undefined) update.schedule = validatedSchedule

  // A replacement API key is encrypted exactly as on create. Storing the raw
  // body value would leave a live key in plaintext in the database.
  if (typeof update.userApiKey === 'string' && update.userApiKey.trim()) {
    update.userApiKey = encrypt(update.userApiKey.trim())
  } else if ('userApiKey' in update) {
    update.userApiKey = null
  }

  const agentFields = validateAgentFields(body)
  if (!agentFields.ok) {
    return NextResponse.json({ error: agentFields.errors.join(' ') }, { status: 400 })
  }
  Object.assign(update, agentFields.fields)

  const db = await getDb()
  const permission = await checkPermission(userId, 'canEditWorkflows')
  if (!permission.allowed) {
    return NextResponse.json({ error: permission.reason }, { status: permission.status ?? 403 })
  }

  // Support workflow (D4): derive + store the greeting when the caller
  // did not send one (an empty string counts as absent) but a
  // systemPrompt is present — this request's, else the stored one.
  if (update.greeting === undefined || update.greeting === '') {
    const systemPrompt =
      typeof update.systemPrompt === 'string' && update.systemPrompt
        ? update.systemPrompt
        : undefined
    let existingForGreeting: unknown = null
    if (!systemPrompt) {
      existingForGreeting = await db
        .collection('agents')
        .findOne({ _id: new ObjectId(id), userId })
    }
    const existingRec = (existingForGreeting ?? {}) as {
      name?: unknown
      systemPrompt?: unknown
    }
    const promptForGreeting =
      systemPrompt ??
      (typeof existingRec.systemPrompt === 'string' ? existingRec.systemPrompt : undefined)
    if (promptForGreeting) {
      const nameForGreeting =
        typeof update.name === 'string'
          ? update.name
          : typeof existingRec.name === 'string'
            ? existingRec.name
            : undefined
      update.greeting = getAgentGreeting({
        name: nameForGreeting,
        systemPrompt: promptForGreeting,
      })
    } else if (update.greeting === '') {
      delete update.greeting
    }
  }

  // One-click deployment (Lane A, D1/D3, amendment A-L1): a draft
  // save never un-publishes. The builder's saves carry the agent's
  // state along (the S2 paused-preservation ternary sends 'draft' for
  // any agent that is not paused), so a save of a live agent arrives
  // as { workflow, status: 'draft' } — storing that 'draft' used to
  // stop the live version being served the moment its draft was edited
  // (the live version keeps running while the draft is edited). A save that carries a workflow is a draft edit: it never
  // changes the live state. Only a status-only PATCH (the toggle) or a
  // publish changes it. So a 'draft' status riding a workflow save is
  // dropped and the stored status stands; a 'paused' status still rides
  // (it preserves a hold), and a status-only 'draft' still un-publishes.
  if ('workflow' in update && update.status === 'draft') {
    delete update.status
  }

  // File-selection consistency: a draft save carrying rag steps with
  // selection lists syncs the agent-level list to the same union, so
  // draft graph, agent record and (at publish) deployed snapshot can
  // never disagree — including a deliberate clear (every list empty
  // syncs to []), which must not resurrect through the empty-list
  // fallback in agentFileScopeParts. A graph whose rag steps carry no
  // list at all leaves the agent-level selection untouched.
  if ('workflow' in update) {
    const nodes = (update.workflow as { nodes?: unknown } | null)?.nodes
    if (Array.isArray(nodes)) {
      const ragNodes = nodes.filter(
        (node) => node && typeof node === 'object' && (node as { type?: unknown }).type === 'rag',
      ) as Array<{ config?: Record<string, unknown> }>
      if (ragNodes.some((node) => Array.isArray(node.config?.documentIds))) {
        const selected = new Set<string>()
        for (const node of ragNodes) {
          const list = node.config?.documentIds
          if (!Array.isArray(list)) continue
          for (const id of list) {
            if (typeof id === 'string' && id.trim()) selected.add(id.trim())
          }
        }
        update.documentIds = [...selected]
      }
    }
  }

  // One-click deployment (Lane A, D1): publish is one action, the
  // toggle is another — they must not share a snapshot.
  //
  // Publish ({ publish: true }): snapshots the draft as the new live
  // version AND activates it. The draft must
  // carry a graph with steps, or there is nothing to go live. The live
  // version is the version row this PATCH mints below, so liveVersion
  // is the stored workflowVersion + 1.
  //
  // Toggle (status only): flipping paused -> active switches the live
  // copy back on WITHOUT re-snapshotting, so the live version keeps
  // running while the draft is edited. The one exception
  // is the first activation: an agent that has never been published has
  // no live copy yet, so flipping it active snapshots the draft as its
  // first live version instead of leaving an active agent with nothing
  // to serve.
  const wantsPublish = body.publish === true
  let publishNotes: string | null = null
  if (wantsPublish || update.status === 'active') {
    const existing = await db.collection('agents').findOne({ _id: new ObjectId(id), userId })
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const existingLiveNodes = (
      existing as { deployedWorkflow?: { nodes?: unknown } }
    ).deployedWorkflow?.nodes
    const hasLiveCopy = Array.isArray(existingLiveNodes) && existingLiveNodes.length > 0
    if (wantsPublish || !hasLiveCopy) {
      const deployGraph = (update.workflow ?? existing.workflow ?? null) as {
        nodes?: unknown
      } | null
      const deployNodes = Array.isArray(deployGraph?.nodes) ? deployGraph.nodes : []
      if (deployNodes.length === 0) {
        return NextResponse.json(
          { error: 'Add a step to the draft first, then publish it.' },
          { status: 409 },
        )
      }
      update.deployedWorkflow = deployGraph
      // Snapshot isolation covers more than the graph: the live run
      // also reads prompt/model/greeting/file selection off the agent
      // row, so editing those in the draft used to change live
      // behaviour without a publish. Snapshot them too; loadRunnableAgent
      // overlays them for live runs.
      update.deployedPrompt = update.prompt ?? existing.prompt ?? null
      update.deployedModel = update.model ?? existing.model ?? null
      update.deployedGreeting = update.greeting ?? existing.greeting ?? null
      // Published file selection comes from the graph being published
      // (its rag steps), not a stale agent-level list: a file removed
      // in the builder must not stay readable by the live agent.
      const publishedScope = agentFileScopeParts(
        {
          documentIds: Array.isArray(update.documentIds)
            ? update.documentIds
            : Array.isArray(existing.documentIds)
              ? existing.documentIds
              : [],
        },
        deployGraph as never,
      )
      update.deployedDocumentIds = publishedScope.explicitAll ? null : publishedScope.documentIds
      update.deployedAt = new Date()
      update.status = 'active'
      update.liveVersion =
        (typeof existing.workflowVersion === 'number' ? existing.workflowVersion : 0) + 1
      publishNotes = 'Published'
    }
  }

  // A rename goes through the same rules as a create — otherwise renaming one
  // agent onto another would quietly break the "no two agents share a name"
  // guarantee that POST enforces.
  if ('name' in update) {
    const requested = cleanAgentName(update.name)

    if (!requested) {
      return NextResponse.json({ error: 'name is required' }, { status: 400 })
    }
    if (!isUsableAgentName(requested)) {
      return NextResponse.json(
        { error: 'Agent names must contain letters or numbers.' },
        { status: 400 },
      )
    }

    // Repaired names must be visible before we compare, otherwise a rename
    // could be judged against a list that is about to change.
    await ensureAgentNameIndex(db)
    await repairLegacyDuplicateNames(db, userId)
    const taken = await listTakenNames(db, userId, id)

    const clash = taken.find((existing) => isDuplicateAgentName(existing, requested))
    if (clash) {
      return NextResponse.json(
        {
          error: `You already have an agent named "${clash}". Choose a different name.`,
          existingName: clash,
        },
        { status: 409 },
      )
    }

    update.name = requested
    update.nameNormalized = normalizeAgentName(requested)
  }

  const result = await db
    .collection('agents')
      .findOneAndUpdate(
        { _id: new ObjectId(id), userId },
        { $set: update, $inc: { workflowVersion: 1 } },
        { returnDocument: 'after', projection: { userApiKey: 0, webhookSecret: 0 } },
      )

    if (!result) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const version = result.workflowVersion ?? 1
    await saveAgentVersion(db, {
      userId,
      agentId: id,
      version,
      prompt: typeof result.prompt === 'string' ? result.prompt : undefined,
      workflow: result.workflow,
      llmProvider: typeof result.llmProvider === 'string' ? result.llmProvider : undefined,
      // One-click deployment (Lane A, D1/D6): a publish mints a
      // version row marked Published (and published: true), so the
      // versions list can tell a publish from an ordinary save.
      notes: publishNotes ?? 'Agent updated',
      ...(publishNotes ? { published: true } : {}),
    })
    await auditAgentLifecycle({ userId, action: 'agent.update', agentId: id })
    return NextResponse.json({
      ...result,
      workflowVersion: version,
      // FP1: only present when a Helper save actually mismatched — a manual
      // edit (no context) or a clean Helper save leaves the response shape
      // exactly as it was before this change.
      ...(fidelityWarning ? { fidelityWarning } : {}),
    })
}

/**
 * Template library store (AF-019).
 *
 * Official seeds live in code (src/lib/templates/seeds.ts); community
 * templates live in `workflow_templates`. Every function takes `userId`
 * first where ownership matters, and every lookup a user did not
 * publish answers 404 exactly as if it did not exist — the same
 * ownership rule the knowledge-base store enforces.
 *
 * Install creates a real agent row owned by the caller (the same shape
 * the agents create route writes: webhook secret minted, status
 * 'draft', workflowVersion 1). The template's graph is copied in, so
 * the installed agent is fully runnable and later edits to the
 * template never touch it. Nodes are never dropped at install: when
 * the caller has no credential for a type the graph needs, the
 * install still goes ahead as a draft and the response says so in
 * plain words.
 */

import { randomBytes } from 'crypto'
import { getDb } from '@/lib/mongo/mongo'
import {
  canonicalizeWorkflow,
  resolveNodeType,
  validateWorkflow,
  type WorkflowDefinition,
} from '@/lib/workflow/canonical'
// Side effect: registers all node descriptions, so getNodeType sees
// the integration types too (same pattern as src/lib/nodes/schemas).
import '@/lib/nodes/index'
import { getNodeType } from '@/lib/nodes/registry'
import { cleanAgentName, nextAvailableAgentName, normalizeAgentName } from '@/lib/agentName'
import { listCredentials, type CredentialListEntry } from '@/lib/credentials/store'
import {
  SHARED_GOOGLE_TYPE,
  missingEntryFor,
  parseMissingEntry,
  providerDisplayName,
  uniqueProviderForType,
} from '@/lib/credentials/providerMap'
import { planForUser } from '@/lib/billing/plans'
import { checkEntitlement } from '@/lib/billing/entitlements'
import { countAgents } from '@/lib/billing/metering'
import { claimCapSlot, releaseCapSlot } from '@/lib/billing/capClaims'
import { type SubscriptionLike } from '@/lib/payments'
import { TEMPLATE_SEEDS, findSeedTemplate } from './seeds'
import {
  MAX_TEMPLATE_CATEGORY_CHARS,
  MAX_TEMPLATE_DESCRIPTION_CHARS,
  MAX_TEMPLATE_NAME_CHARS,
  MAX_TEMPLATE_TAGS,
  TEMPLATE_INSTALL_COUNTS_COLLECTION,
  WORKFLOW_TEMPLATES_COLLECTION,
  TemplateError,
  type TemplateRecord,
} from './types'

export {
  WORKFLOW_TEMPLATES_COLLECTION,
  TEMPLATE_INSTALL_COUNTS_COLLECTION,
} from './types'
import { toObjectId } from '@/lib/mongo/objectId'

/** Credential types the graph needs, from the registry (never hand-declared). */
export function requiredIntegrationsFor(definition: Pick<WorkflowDefinition, 'nodes'>): string[] {
  const found: string[] = []
  for (const node of definition.nodes ?? []) {
    const desc = getNodeType(resolveNodeType(node.type))
    for (const cred of desc?.credentials ?? []) {
      if (cred.required !== false && !found.includes(cred.name)) found.push(cred.name)
    }
  }
  return found
}

export type CredentialNeed = { type: string; providerId: string; entry: string }

/**
 * Per-app credential needs: node type is the provider id for integration
 * nodes, so two apps sharing a credential type produce two needs. The
 * `entry` is the missing-list string (`type`, or `type@providerId` for
 * shared types) the credential prompt understands.
 */
export function requiredCredentialNeedsFor(
  definition: Pick<WorkflowDefinition, 'nodes'>,
): CredentialNeed[] {
  const needs: CredentialNeed[] = []
  for (const node of definition.nodes ?? []) {
    const providerId = resolveNodeType(node.type)
    const desc = getNodeType(providerId)
    for (const cred of desc?.credentials ?? []) {
      if (cred.required === false) continue
      const entry = missingEntryFor(cred.name, providerId)
      if (!needs.some((need) => need.entry === entry)) {
        needs.push({ type: cred.name, providerId, entry })
      }
    }
  }
  return needs
}

/**
 * Missing entries for a graph, checked PER PROVIDER: an app is covered
 * only by its own row (or the shared Google row, or a legacy row of a
 * type unique to it, or a credential explicitly picked on its node).
 * Another app's row of the same shared type never covers it.
 */
export function missingCredentialEntries(
  owned: CredentialListEntry[],
  definition: Pick<WorkflowDefinition, 'nodes'>,
): string[] {
  const needs = requiredCredentialNeedsFor(definition)
  const missing: string[] = []
  for (const need of needs) {
    const typed = owned.filter((row) => row.type === need.type && !row.detached)
    let covered =
      typed.some((row) => row.providerId === need.providerId) ||
      (need.type === SHARED_GOOGLE_TYPE && typed.length > 0) ||
      (uniqueProviderForType(need.type) === need.providerId &&
        typed.some((row) => !row.providerId))
    if (!covered) {
      // A credential explicitly picked on the node counts when it is
      // owned, of the right type, not detached, and not another app's.
      for (const node of definition.nodes ?? []) {
        if (resolveNodeType(node.type) !== need.providerId) continue
        const refs = (node as { config?: Record<string, unknown> }).config?.credentials
        if (!refs || typeof refs !== 'object') continue
        const picked = (refs as Record<string, unknown>)[need.type]
        if (typeof picked !== 'string') continue
        const row = owned.find((entry) => entry.id === picked)
        if (
          row &&
          row.type === need.type &&
          !row.detached &&
          (!row.providerId || row.providerId === need.providerId || need.type === SHARED_GOOGLE_TYPE)
        ) {
          covered = true
          break
        }
      }
    }
    if (!covered) missing.push(need.entry)
  }
  return missing
}

/** Plain-words label for a credential type, for install warnings. */
function credentialLabel(entry: string): string {
  const { type, providerId } = parseMissingEntry(entry)
  if (type === 'googleOAuth2') return 'a Google account'
  if (type === 'slackBotToken') return 'a Slack bot token'
  if (providerId) return `a ${providerDisplayName(providerId)} connection`
  return `a ${type} credential`
}

function cleanText(value: unknown, field: string, max: number, required: boolean): string {
  if (typeof value !== 'string' || !value.trim()) {
    if (required) throw new TemplateError(400, `A ${field} is required.`)
    return ''
  }
  const trimmed = value.trim()
  if (trimmed.length > max) {
    throw new TemplateError(400, `The ${field} is too long (maximum ${max} characters).`)
  }
  return trimmed
}

function cleanTags(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TemplateError(400, 'Tags must be a list of words.')
  if (value.length > MAX_TEMPLATE_TAGS) {
    throw new TemplateError(400, `At most ${MAX_TEMPLATE_TAGS} tags.`)
  }
  const tags: string[] = []
  for (const tag of value) {
    if (typeof tag !== 'string' || !tag.trim()) continue
    tags.push(tag.trim().toLowerCase().slice(0, 30))
  }
  return [...new Set(tags)]
}

type PublishedRow = {
  _id: unknown
  userId: string
  name: string
  description: string
  category: string
  tags: string[]
  definition: WorkflowDefinition
  installs: number
  createdAt: Date
  updatedAt: Date
}

function rowToRecord(row: PublishedRow): TemplateRecord {
  return {
    id: String(row._id),
    name: row.name,
    description: row.description,
    category: row.category,
    tags: [...(row.tags ?? [])],
    definition: row.definition,
    requiredIntegrations: requiredIntegrationsFor(row.definition),
    source: 'community',
    userId: row.userId,
    installs: typeof row.installs === 'number' ? row.installs : 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function installCounts(): Promise<Map<string, number>> {
  const db = await getDb()
  const rows = await db.collection(TEMPLATE_INSTALL_COUNTS_COLLECTION).find({}).toArray()
  const map = new Map<string, number>()
  for (const row of rows as Array<{ templateId?: unknown; installs?: unknown }>) {
    if (typeof row.templateId === 'string' && typeof row.installs === 'number') {
      map.set(row.templateId, row.installs)
    }
  }
  return map
}

async function listPublished(): Promise<TemplateRecord[]> {
  const db = await getDb()
  const rows = await db
    .collection(WORKFLOW_TEMPLATES_COLLECTION)
    .find({})
    .sort({ createdAt: -1 })
    .toArray()
  return (rows as unknown as PublishedRow[]).map(rowToRecord)
}

/**
 * Templates-offline fix: the official seeds live in code and need no
 * database, but the browse path used to touch MongoDB first — with the
 * database down the driver hung on server selection (~30 s) and the
 * page showed an error with zero templates. The overlay (install counts
 * + community templates) is now best-effort behind a short bounded
 * wait, and database-required paths fail fast with a plain-words 503
 * instead of hanging.
 */

/** How long the best-effort browse overlay waits for MongoDB. */
const DB_OVERLAY_TIMEOUT_MS = 2000
/** How long a database-required path waits for its first touch. */
const DB_FAIL_FAST_TIMEOUT_MS = 5000
/** Plain-words error for every database-required path when MongoDB is down. */
const DB_UNREACHABLE_MESSAGE =
  'The database is not reachable right now. Check that MongoDB is running and try again.'
/** Rejection message of the timeout race below (matched, never shown). */
const DB_TIMEOUT_MESSAGE = 'Database timed out.'

/** True when the error is the timeout race firing (not a real failure). */
function isDbTimeout(err: unknown): boolean {
  return err instanceof Error && err.message === DB_TIMEOUT_MESSAGE
}

/** Race a promise against a timer; the timer is cleared on settle. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(DB_TIMEOUT_MESSAGE)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/** Run a database read behind the fail-fast wait; a timeout becomes the plain-words 503. */
async function withDbTimeout<T>(promise: Promise<T>): Promise<T> {
  try {
    return await withTimeout(promise, DB_FAIL_FAST_TIMEOUT_MS)
  } catch (err) {
    if (isDbTimeout(err)) throw new TemplateError(503, DB_UNREACHABLE_MESSAGE)
    throw err
  }
}

/**
 * Install counts + published community templates, best-effort. On
 * timeout or any database error returns empty data — the seeds are
 * returned with installs 0 and no community rows. Never throws.
 */
async function bestEffortOverlay(): Promise<{ counts: Map<string, number>; published: TemplateRecord[] }> {
  try {
    const [counts, published] = await withTimeout(
      Promise.all([installCounts(), listPublished()]),
      DB_OVERLAY_TIMEOUT_MS,
    )
    return { counts, published }
  } catch {
    return { counts: new Map(), published: [] }
  }
}

/**
 * First database touch for a database-required path. Throws a
 * plain-words 503 instead of hanging on server selection when MongoDB
 * is unreachable.
 */
async function requireDb(): Promise<Awaited<ReturnType<typeof getDb>>> {
  try {
    return await withTimeout(getDb(), DB_FAIL_FAST_TIMEOUT_MS)
  } catch {
    throw new TemplateError(503, DB_UNREACHABLE_MESSAGE)
  }
}

function matchesFilter(
  template: TemplateRecord,
  filter: { category?: string; search?: string },
): boolean {
  if (filter.category && template.category !== filter.category) return false
  const q = (filter.search ?? '').trim().toLowerCase()
  if (!q) return true
  const haystack = [template.name, template.description, template.category, ...template.tags]
    .join(' ')
    .toLowerCase()
  return q.split(/\s+/).every((word) => haystack.includes(word))
}

/**
 * Seed records enriched once per process (M5 perf fix). The seeds are
 * static code constants, so their registry-derived `requiredIntegrations`
 * never change at runtime — recomputing them on every list request is
 * needless work. Only the live install count is overlaid per request
 * (see `listTemplates`), so the counts a request returns are always
 * read fresh from MongoDB; nothing here can go stale.
 */
let seedRecords: TemplateRecord[] | null = null

function getSeedRecords(): TemplateRecord[] {
  if (!seedRecords) {
    seedRecords = TEMPLATE_SEEDS.map((seed) => ({
      ...seed,
      requiredIntegrations: requiredIntegrationsFor(seed.definition),
      installs: 0,
    }))
  }
  return seedRecords
}

export async function listTemplates(filter: { category?: string; search?: string } = {}): Promise<TemplateRecord[]> {
  // The two live reads run concurrently (M5 perf fix). They were
  // sequential, so under CPU contention each Mongo round-trip's scheduling
  // delay added up — the list paid three sequential round-trips (the
  // rate-limit write in the handler, then these two). Same data, same
  // freshness, one fewer sequential hop.
  // Offline fix: the overlay is best-effort — with the database down the
  // seeds are still returned (installs 0, no community rows) instead of
  // the request hanging on server selection.
  const { counts, published } = await bestEffortOverlay()
  const seeds = getSeedRecords().map((seed) => ({
    ...seed,
    installs: counts.get(seed.id) ?? 0,
  }))
  return [...seeds, ...published].filter((t) => matchesFilter(t, filter))
}

export async function getTemplate(id: string): Promise<TemplateRecord | null> {
  const seed = findSeedTemplate(id)
  if (seed) {
    // Offline fix: a seed needs no database — only its install count
    // does, and that read is bounded. With the database down the seed
    // is returned with installs 0.
    let installs = 0
    try {
      const counts = await withTimeout(installCounts(), DB_OVERLAY_TIMEOUT_MS)
      installs = counts.get(seed.id) ?? 0
    } catch {
      installs = 0
    }
    return {
      ...seed,
      requiredIntegrations: requiredIntegrationsFor(seed.definition),
      installs,
    }
  }
  const objectId = toObjectId(id)
  if (!objectId) return null
  const db = await requireDb()
  // Cached-client outage: the find itself can hang on server selection.
  const row = await withDbTimeout(
    db.collection(WORKFLOW_TEMPLATES_COLLECTION).findOne({ _id: objectId }),
  )
  return row ? rowToRecord(row as unknown as PublishedRow) : null
}

export async function listOwnTemplates(userId: string): Promise<TemplateRecord[]> {
  const db = await requireDb()
  // A pure read: a timeout is a plain-words 503, never a hang.
  const rows = await withDbTimeout(
    db
      .collection(WORKFLOW_TEMPLATES_COLLECTION)
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray(),
  )
  return (rows as unknown as PublishedRow[]).map(rowToRecord)
}

/**
 * Publish the caller's own agent as a template. The definition is a
 * snapshot: canonicalized + validated at publish time, then stored.
 * Later edits to the agent never change the published copy.
 */
export async function publishTemplate(
  userId: string,
  input: { agentId: unknown; name?: unknown; description?: unknown; category?: unknown; tags?: unknown },
): Promise<TemplateRecord> {
  const agentId = typeof input.agentId === 'string' ? input.agentId : ''
  const objectId = toObjectId(agentId)
  if (!objectId) throw new TemplateError(404, 'Agent not found.')
  const db = await requireDb()
  // Read before any write: a timeout is the plain-words 503, never a hang.
  const agent = await withDbTimeout(
    db.collection('agents').findOne({ _id: objectId, userId }),
  )
  if (!agent) throw new TemplateError(404, 'Agent not found.')
  const workflow = (agent as { workflow?: { nodes?: unknown[]; edges?: unknown[] } }).workflow
  if (!workflow || !Array.isArray(workflow.nodes) || workflow.nodes.length === 0) {
    throw new TemplateError(400, 'That agent has no workflow to publish.')
  }
  const name = cleanText(
    input.name ?? (agent as { name?: unknown }).name,
    'name',
    MAX_TEMPLATE_NAME_CHARS,
    true,
  )
  const description = cleanText(
    input.description ?? (agent as { description?: unknown }).description ?? '',
    'description',
    MAX_TEMPLATE_DESCRIPTION_CHARS,
    false,
  )
  const category = cleanText(input.category ?? 'Community', 'category', MAX_TEMPLATE_CATEGORY_CHARS, true)
  const tags = cleanTags(input.tags ?? (agent as { tags?: unknown }).tags ?? [])

  const { definition, refusals } = canonicalizeWorkflow(
    workflow as Parameters<typeof canonicalizeWorkflow>[0],
    { name },
  )
  if (refusals.length > 0) {
    throw new TemplateError(400, `This workflow cannot be published: ${refusals.join(' ')}`)
  }
  const checked = validateWorkflow(definition)
  if (!checked.ok) {
    throw new TemplateError(400, `This workflow cannot be published: ${checked.errors.join(' ')}`)
  }

  const now = new Date()
  const { insertedId } = await db.collection(WORKFLOW_TEMPLATES_COLLECTION).insertOne({
    userId,
    name,
    description,
    category,
    tags,
    definition,
    installs: 0,
    createdAt: now,
    updatedAt: now,
  })
  const row = await db.collection(WORKFLOW_TEMPLATES_COLLECTION).findOne({ _id: insertedId })
  if (!row) throw new TemplateError(500, 'The template could not be saved.')
  return rowToRecord(row as unknown as PublishedRow)
}

/** Unpublish (delete) one of the caller's own community templates. Seeds can never be removed. */
export async function deleteTemplate(userId: string, id: string): Promise<boolean> {
  if (findSeedTemplate(id)) return false
  const objectId = toObjectId(id)
  if (!objectId) return false
  const db = await requireDb()
  const result = await db
    .collection(WORKFLOW_TEMPLATES_COLLECTION)
    .deleteOne({ _id: objectId, userId })
  return result.deletedCount === 1
}

async function missingCredentialTypes(
  userId: string,
  definition: Pick<WorkflowDefinition, 'nodes'>,
): Promise<string[]> {
  if (requiredCredentialNeedsFor(definition).length === 0) return []
  const owned = await listCredentials(userId)
  return missingCredentialEntries(owned, definition)
}

async function recordInstall(template: TemplateRecord): Promise<void> {
  const db = await requireDb()
  if (template.source === 'official') {
    await db
      .collection(TEMPLATE_INSTALL_COUNTS_COLLECTION)
      .updateOne({ templateId: template.id }, { $inc: { installs: 1 } }, { upsert: true })
  } else {
    const objectId = toObjectId(template.id)
    if (objectId) {
      await db
        .collection(WORKFLOW_TEMPLATES_COLLECTION)
        .updateOne({ _id: objectId }, { $inc: { installs: 1 } })
    }
  }
}

export type InstallResult = {
  agentId: string
  agentName: string
  templateId: string
  templateName: string
  /** Credential types the graph needs that the caller has not connected. */
  missingCredentials: string[]
  /** Plain-words warning when something is missing; absent when nothing is. */
  warning?: string
  /**
   * G4 (gap-close): the exact graph copied into the new agent, so the
   * template browser can hand it to the builder through
   * sessionStorage["pendingWorkflow"] when the user opens the installed
   * agent. Byte-identical to the agent's stored workflow (same nodes /
   * edges the insert above writes) — never a second copy that could
   * drift from it.
   */
  workflow: Pick<WorkflowDefinition, 'nodes' | 'edges'>
}

/**
 * Install a template as the caller's own agent. The graph is copied
 * in whole — no node is ever dropped. When the caller has no
 * credential for a type the graph needs, the install still succeeds
 * as a draft and the warning names exactly what to connect.
 */
export async function installTemplate(
  userId: string,
  templateId: string,
  opts: { name?: unknown } = {},
): Promise<InstallResult> {
  // Offline fix: the database gate runs FIRST. Install writes an agent
  // row, so with the database down it must refuse fast (503) instead of
  // hanging — including inside getTemplate (community ids) and
  // missingCredentialTypes (listCredentials), which both touch the DB.
  // A refused install writes nothing: this check runs before any insert.
  const db = await requireDb()

  // Cached-client outage: requireDb returns instantly when a client is
  // already cached, so the reads below can still hang on server selection
  // when MongoDB dies mid-run. The whole pre-insert phase runs behind a
  // bounded wait — it performs no write, so a timeout refuses the install
  // (503) with nothing written. A 404/403 from inside passes through
  // unchanged; only the timeout becomes the 503.
  let template: TemplateRecord
  let missing: string[]
  let agentName: string
  try {
    ;({ template, missing, agentName } = await withTimeout(
      (async () => {
        const found = await getTemplate(templateId)
        if (!found) throw new TemplateError(404, 'Template not found.')
        const needed = await missingCredentialTypes(userId, found.definition)

        // Merge-6 (Apple fix M10): installing a template creates an agent, so
        // it goes through the same agent-count entitlement as POST /api/agents.
        // A Free user at 10 agents cannot install an 11th via a template. A
        // missing user row — only reachable against a stand-in DB — is read as
        // Free (planForUser only grants Pro on a live paid term). A refused
        // install writes nothing: the check runs before any insert, and
        // recordInstall only runs after a real insert.
        const ownerId = toObjectId(userId)
        const owner = ownerId
          ? await db.collection('users').findOne<SubscriptionLike>({ _id: ownerId })
          : null
        const plan = planForUser((owner ?? {}) as SubscriptionLike)
        const agentDecision = checkEntitlement(plan, 'agent', await countAgents(db, userId))
        if (!agentDecision.allowed) {
          // reason is always set when allowed is false (checkEntitlement);
          // the fallback only satisfies the type, it never fires in practice.
          throw new TemplateError(
            403,
            agentDecision.reason ?? 'You have reached the agent limit for your plan.',
          )
        }

        const existing = await db
          .collection('agents')
          .find({ userId }, { projection: { name: 1 } })
          .toArray()
        const taken = (existing as Array<{ name?: unknown }>).map((row) =>
          typeof row.name === 'string' ? row.name : '',
        )
        const base = cleanAgentName(opts.name ?? found.name) || found.name
        return { template: found, missing: needed, agentName: nextAvailableAgentName(base, taken) }
      })(),
      DB_FAIL_FAST_TIMEOUT_MS,
    ))
  } catch (err) {
    if (isDbTimeout(err)) throw new TemplateError(503, DB_UNREACHABLE_MESSAGE)
    throw err
  }

  // Claim the agent slot atomically right before the insert (Lane B):
  // parallel installs could each pass the gate above and together
  // overshoot; the conditional counter claim admits exactly one.
  {
    const ownerId = toObjectId(userId)
    const owner = ownerId
      ? await db.collection('users').findOne<SubscriptionLike>({ _id: ownerId })
      : null
    const plan = planForUser((owner ?? {}) as SubscriptionLike)
    const claim = await claimCapSlot(db, {
      userId,
      kind: 'agent',
      plan,
      currentCount: await countAgents(db, userId),
    })
    if (!claim.claimed) {
      throw new TemplateError(403, claim.reason)
    }
  }

  const now = new Date()
  let insertedId
  try {
    ;({ insertedId } = await db.collection('agents').insertOne({
    userId,
    name: agentName,
    nameNormalized: normalizeAgentName(agentName),
    description: template.description,
    prompt: '',
    workflow: {
      nodes: template.definition.nodes,
      edges: template.definition.edges,
    },
    llmProvider: null,
    userApiKey: null,
    webhookSecret: randomBytes(32).toString('hex'),
    status: 'draft',
    tags: [...template.tags],
    workflowVersion: 1,
    createdAt: now,
    updatedAt: now,
    }))
  } catch (err) {
    await releaseCapSlot(db, { userId, kind: 'agent' })
    throw err
  }

  // The count only moves on a real install (this line runs after the
  // agent row exists — a failed install never counts). The count is
  // cosmetic: if MongoDB dies between the insert and this write, only a
  // timeout is swallowed — any other failure still surfaces.
  try {
    await withTimeout(recordInstall(template), DB_FAIL_FAST_TIMEOUT_MS)
  } catch (err) {
    if (!isDbTimeout(err)) throw err
  }

  const warning =
    missing.length > 0
      ? `Installed as a draft. This template needs ${missing.map(credentialLabel).join(' and ')} — connect it in Settings → Connections before running, or those steps will fail.`
      : undefined
  return {
    agentId: String(insertedId),
    agentName,
    templateId: template.id,
    templateName: template.name,
    missingCredentials: missing,
    ...(warning ? { warning } : {}),
    // G4: the graph just copied into the agent, so the browser can hand
    // it to the builder via pendingWorkflow (see InstallResult).
    workflow: {
      nodes: template.definition.nodes,
      edges: template.definition.edges,
    },
  }
}

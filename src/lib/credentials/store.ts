/**
 * Credential store.
 *
 * Credentials live in the Mongo `credentials` collection. The whole fields
 * object is encrypted with the existing AES-256-GCM helper
 * (`src/lib/crypto.ts` `encrypt()`/`decrypt()`) before it is stored — a
 * credential is never written in plaintext, and `listCredentials` never
 * returns secret fields (id/type/name/provider/tested state only).
 *
 * Ownership semantics (connections honesty):
 * - A row may carry `providerId` (the app it belongs to). Apps sharing a
 *   credential type keep separate rows; a provider-less (legacy) row of a
 *   shared type belongs to NO app until explicitly linked/adopted.
 * - `googleOAuth2` never carries a providerId and exactly one such row
 *   exists per user: saving updates it in place, preserving its id.
 * - Disconnect DETACHES, never deletes: `detached: true` keeps the row in
 *   Credentials (labelled with its former app) while status, runtime
 *   auto-resolve, and explicit node references all refuse it. Reconnecting
 *   the same app updates the same row and clears the flag.
 * - `testedAt` is set only when a real provider test passed for the
 *   currently stored fields; saving new fields clears it.
 */

import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { decrypt, encrypt } from '@/lib/crypto'
import { validateCredentialFields } from './types'
import { isPublicHttpsUrl } from '@/lib/byok'
import {
  PROVIDER_CREDENTIAL_TYPE,
  SHARED_GOOGLE_TYPE,
  isSharedNonGoogleType,
  uniqueProviderForType,
} from './providerMap'

export type CredentialRecord = {
  _id: unknown
  userId: string
  type: string
  name: string
  /** AES-256-GCM encrypted JSON of the fields object. Never plaintext. */
  data: string
  /** Provider that owns this row (adapter id, e.g. 'dropbox'). Absent on
   *  legacy rows and always absent on the shared googleOAuth2 row. */
  providerId?: string
  /** True after Disconnect: the row remains saved but serves no app. */
  detached?: boolean
  /** When a real provider test last passed for the stored fields. */
  testedAt?: Date
  createdAt: Date
  updatedAt: Date
}

export const SHARED_CREDENTIAL_TYPE = SHARED_GOOGLE_TYPE

export type CredentialListEntry = {
  id: string
  type: string
  name: string
  providerId?: string
  detached?: boolean
  testedAt?: string
}

/** Trim string field values on save; drop fields left empty. */
function cleanFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) out[key] = trimmed
    } else if (value !== undefined && value !== null) {
      out[key] = value
    }
  }
  return out
}

/** Credential base/token URLs must be public https addresses. Plain http
 *  would send the token in clear text, and private/LAN hosts are refused
 *  by the SSRF guard at call time — say so at save time instead. */
export function validateCredentialUrls(fields: Record<string, unknown>): string | null {
  for (const key of ['baseUrl', 'tokenUrl']) {
    const value = fields[key]
    if (typeof value !== 'string' || !value.trim()) continue
    let url: URL
    try {
      url = new URL(value.trim())
    } catch {
      return `The ${key === 'baseUrl' ? 'base URL' : 'token URL'} must be a valid https address.`
    }
    // Lane D: the message below always claimed private/local hosts are
    // blocked, but only the protocol was checked — enforce it for real.
    if (!isPublicHttpsUrl(value.trim())) {
      return 'Credential URLs must use https — a plain http address would send the key in clear text. Only public https hosts are supported (private or local-network addresses are blocked).'
    }
  }
  return null
}

type Row = Record<string, unknown> & { _id: unknown }

async function findRows(userId: string, type: string): Promise<Row[]> {
  const db = await getDb()
  return (await db
    .collection('credentials')
    .find({ userId, type })
    .sort({ createdAt: -1 })
    .toArray()) as Row[]
}

function sameName(row: Row, name: string): boolean {
  return typeof row.name === 'string' && row.name.trim().toLowerCase() === name.trim().toLowerCase()
}

/**
 * Save a credential; returns its id.
 *
 * Replace rules (never overwrite another app's row, never orphan nodes):
 * - With a providerId: update that provider's existing row of the type
 *   in place (same id, whatever name it had), else adopt a provider-less
 *   row with the same name (case-insensitive), else insert.
 * - googleOAuth2: update the one shared row in place, else insert.
 * - Without a providerId (generic route): replace only a provider-less
 *   row with the same name; a provider-owned row is never touched.
 */
export async function saveCredential(
  userId: string,
  type: string,
  name: string,
  fields: Record<string, unknown>,
  providerId?: string,
  opts?: { tested?: boolean },
): Promise<string> {
  if (!userId) throw new Error('saveCredential needs a userId.')
  if (!type) throw new Error('saveCredential needs a credential type.')
  if (!name.trim()) throw new Error('saveCredential needs a credential name.')
  const cleaned = cleanFields(fields)
  const validation = validateCredentialFields(type, cleaned)
  if (!validation.ok) {
    throw new Error(`Missing required field(s) for ${type}: ${validation.missing.join(', ')}.`)
  }
  const urlError = validateCredentialUrls(cleaned)
  if (urlError) throw new Error(urlError)
  const effectiveProviderId =
    type === SHARED_CREDENTIAL_TYPE ? undefined : providerId?.trim() || undefined
  const db = await getDb()
  const now = new Date()
  const trimmedName = name.trim()
  const rows = await findRows(userId, type)
  let existing: Row | undefined
  if (type === SHARED_CREDENTIAL_TYPE) {
    existing = rows[0]
  } else if (effectiveProviderId) {
    existing =
      rows.find((row) => row.providerId === effectiveProviderId) ??
      rows.find((row) => !row.providerId && !row.detached && sameName(row, trimmedName))
  } else {
    existing = rows.find((row) => !row.providerId && sameName(row, trimmedName))
  }
  if (existing) {
    const set: Record<string, unknown> = {
      data: encrypt(JSON.stringify(cleaned)),
      name: trimmedName,
      updatedAt: now,
    }
    if (effectiveProviderId) set.providerId = effectiveProviderId
    const unset: Record<string, unknown> = { detached: '' }
    if (opts?.tested) set.testedAt = now
    else unset.testedAt = ''
    await db
      .collection('credentials')
      .updateOne({ _id: existing._id as ObjectId }, { $set: set, $unset: unset })
    return String(existing._id)
  }
  const doc: Record<string, unknown> = {
    userId,
    type,
    name: trimmedName,
    data: encrypt(JSON.stringify(cleaned)),
    createdAt: now,
    updatedAt: now,
  }
  if (effectiveProviderId) doc.providerId = effectiveProviderId
  if (opts?.tested) doc.testedAt = now
  const result = await db
    .collection('credentials')
    .insertOne(doc as unknown as Omit<CredentialRecord, '_id'>)
  return String(result.insertedId)
}

/** Load one credential with its fields decrypted, or null. */
export async function getCredential(
  userId: string,
  id: string,
): Promise<{
  type: string
  name: string
  fields: Record<string, unknown>
  providerId?: string
  detached?: boolean
  testedAt?: string
} | null> {
  if (!ObjectId.isValid(id)) return null
  const db = await getDb()
  const record = await db
    .collection('credentials')
    .findOne({ _id: new ObjectId(id), userId })
  if (!record) return null
  let fields: Record<string, unknown>
  try {
    fields = JSON.parse(decrypt(String(record.data)))
  } catch {
    throw new Error('The credential could not be decrypted. Re-enter it.')
  }
  const providerId = typeof record.providerId === 'string' ? record.providerId : undefined
  return {
    type: String(record.type),
    name: String(record.name),
    fields,
    ...(providerId ? { providerId } : {}),
    ...(record.detached ? { detached: true } : {}),
    ...(record.testedAt ? { testedAt: new Date(record.testedAt as Date).toISOString() } : {}),
  }
}

/**
 * Claim a provider-less (legacy) or detached row for one provider — the
 * link path's "adopt" step. Returns false when the row does not exist,
 * belongs to another user, or already belongs to a different provider.
 * A googleOAuth2 row is never claimed by one app; linking it only clears
 * a previous detach so every Google app sees it again.
 */
export async function adoptCredentialProvider(
  userId: string,
  id: string,
  providerId: string,
  opts?: { tested?: boolean },
): Promise<boolean> {
  if (!ObjectId.isValid(id) || !providerId.trim()) return false
  const db = await getDb()
  const record = await db
    .collection('credentials')
    .findOne({ _id: new ObjectId(id), userId })
  if (!record) return false
  const set: Record<string, unknown> = { updatedAt: new Date() }
  if (String(record.type) !== SHARED_CREDENTIAL_TYPE) {
    if (typeof record.providerId === 'string' && record.providerId !== providerId) return false
    set.providerId = providerId.trim()
  }
  if (opts?.tested) set.testedAt = new Date()
  const result = await db
    .collection('credentials')
    .updateOne({ _id: new ObjectId(id), userId }, { $set: set, $unset: { detached: '' } })
  return result.matchedCount > 0
}

/** Record that a real provider test just passed for this row. */
export async function markCredentialTested(userId: string, id: string): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false
  const db = await getDb()
  const result = await db
    .collection('credentials')
    .updateOne(
      { _id: new ObjectId(id), userId },
      { $set: { testedAt: new Date(), updatedAt: new Date() } },
    )
  return result.matchedCount > 0
}

/**
 * Disconnect: detach the row from its app without deleting it. The row
 * stays in Credentials; status/auto-resolve/explicit references refuse
 * it until the app is reconnected (which reuses this same row).
 */
export async function detachCredential(userId: string, id: string): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false
  const db = await getDb()
  const result = await db
    .collection('credentials')
    .updateOne(
      { _id: new ObjectId(id), userId },
      { $set: { detached: true, updatedAt: new Date() } },
    )
  return result.matchedCount > 0
}

/** List the user's credentials — never secret fields. */
export async function listCredentials(userId: string): Promise<CredentialListEntry[]> {
  const db = await getDb()
  const records = await db
    .collection('credentials')
    .find({ userId })
    .sort({ createdAt: -1 })
    .toArray()
  return records.map((record) => ({
    id: String(record._id),
    type: String(record.type),
    name: String(record.name),
    ...(typeof record.providerId === 'string' && record.providerId
      ? { providerId: record.providerId }
      : {}),
    ...(record.detached ? { detached: true } : {}),
    ...(record.testedAt
      ? { testedAt: new Date(record.testedAt as Date).toISOString() }
      : {}),
  }))
}

export async function deleteCredential(userId: string, id: string): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false
  const db = await getDb()
  const result = await db
    .collection('credentials')
    .deleteOne({ _id: new ObjectId(id), userId })
  return result.deletedCount > 0
}

/** Credential ids a graph's nodes reference via `config.credentials`. */
export function collectCredentialIds(
  nodes: Array<{ config?: Record<string, unknown> | null }>,
): string[] {
  const ids = new Set<string>()
  for (const node of nodes) {
    const refs = node.config?.credentials
    if (!refs || typeof refs !== 'object' || Array.isArray(refs)) continue
    for (const id of Object.values(refs as Record<string, unknown>)) {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim())
    }
  }
  return [...ids]
}

/** Metadata the loader attaches (non-enumerable, so it never serialises
 *  into a provider body or a stored row) so executors can refuse a
 *  credential that belongs to a different app. */
export type CredentialMeta = {
  credentialType: string
  providerId?: string
  detached?: boolean
}

export function credentialMeta(fields: Record<string, unknown>): CredentialMeta | null {
  const meta = (fields as Record<string, unknown>).__credentialMeta
  if (!meta || typeof meta !== 'object') return null
  const record = meta as Record<string, unknown>
  if (typeof record.credentialType !== 'string') return null
  return {
    credentialType: record.credentialType,
    ...(typeof record.providerId === 'string' ? { providerId: record.providerId } : {}),
    ...(record.detached ? { detached: true } : {}),
  }
}

function withMeta(fields: Record<string, unknown>, meta: CredentialMeta): Record<string, unknown> {
  Object.defineProperty(fields, '__credentialMeta', {
    value: meta,
    enumerable: false,
    configurable: true,
  })
  return fields
}

/**
 * Load + decrypt every credential a graph's nodes reference, plus
 * runtime auto-resolve: an integration node with NO credential picked
 * gets its app's connected row when exactly one provider-owned (or, for
 * Google, the shared; for a unique type, one legacy) row exists. The
 * auto-resolved row is keyed by its real id and carries provider
 * metadata, so the executor finds it by provider and still refuses
 * mismatches. Ambiguous (several rows) or detached rows never
 * auto-resolve — the node fails honestly instead of guessing.
 */
export async function loadCredentialsForNodes(
  userId: string,
  nodes: Array<{ type?: string; config?: Record<string, unknown> | null }>,
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>()
  if (!userId) return out
  const ids = collectCredentialIds(nodes).filter((id) => ObjectId.isValid(id))

  // Which integration nodes still need a credential auto-resolved?
  const autoProviders = new Map<string, string>() // providerId -> credentialType
  for (const node of nodes) {
    const providerId = typeof node.type === 'string' ? node.type : ''
    const credentialType = PROVIDER_CREDENTIAL_TYPE[providerId]
    if (!credentialType) continue
    const refs =
      node.config?.credentials && typeof node.config.credentials === 'object'
        ? (node.config.credentials as Record<string, unknown>)
        : {}
    const picked = refs[credentialType]
    if (typeof picked === 'string' && picked.trim()) continue
    autoProviders.set(providerId, credentialType)
  }
  if (ids.length === 0 && autoProviders.size === 0) return out

  const db = await getDb()
  const records: Row[] = []
  if (ids.length > 0) {
    records.push(
      ...((await db
        .collection('credentials')
        .find({ _id: { $in: ids.map((id) => new ObjectId(id)) }, userId })
        .toArray()) as Row[]),
    )
  }
  if (autoProviders.size > 0) {
    const types = [...new Set(autoProviders.values())]
    const candidates = (await db
      .collection('credentials')
      .find({ userId, type: { $in: types } })
      .sort({ createdAt: -1 })
      .toArray()) as Row[]
    for (const [providerId, credentialType] of autoProviders) {
      const typed = candidates.filter((row) => row.type === credentialType && !row.detached)
      let matches: Row[]
      if (credentialType === SHARED_CREDENTIAL_TYPE) {
        matches = typed
      } else if (isSharedNonGoogleType(credentialType)) {
        matches = typed.filter((row) => row.providerId === providerId)
      } else {
        // Unique type: the provider's own row, or one legacy row.
        matches = typed.filter(
          (row) => row.providerId === providerId || !row.providerId,
        )
        const own = matches.filter((row) => row.providerId === providerId)
        if (own.length > 0) matches = own
      }
      if (matches.length === 1 && !records.some((row) => String(row._id) === String(matches[0]._id))) {
        records.push(matches[0])
      }
    }
  }
  for (const record of records) {
    try {
      const fields = JSON.parse(decrypt(String(record.data))) as Record<string, unknown>
      out.set(
        String(record._id),
        withMeta(fields, {
          credentialType: String(record.type),
          ...(typeof record.providerId === 'string' && record.providerId
            ? { providerId: record.providerId }
            : {}),
          ...(record.detached ? { detached: true } : {}),
        }),
      )
    } catch {
      // Corrupt row: leave it unresolved so the node fails honestly.
    }
  }
  return out
}

/** The provider a legacy row of this type may serve, if it is unique. */
export function legacyProviderForType(type: string): string | null {
  return uniqueProviderForType(type)
}

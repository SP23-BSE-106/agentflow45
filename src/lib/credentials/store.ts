/**
 * Credential store.
 *
 * Credentials live in the Mongo `credentials` collection. The whole fields
 * object is encrypted with the existing AES-256-GCM helper
 * (`src/lib/crypto.ts` `encrypt()`/`decrypt()`) before it is stored — a
 * credential is never written in plaintext, and `listCredentials` never
 * returns secret fields (it returns id/type/name only).
 *
 * `testCredential` validates the required fields for the type and, when
 * the fields carry a base URL (`baseUrl`), performs a real GET to that URL
 * and reports the status it got. It never reports a fake pass.
 */

import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { decrypt, encrypt } from '@/lib/crypto'
import { fetchPublicUrl, SsrfError } from '@/lib/ssrf'
import { validateCredentialFields } from './types'

export type CredentialRecord = {
  _id: unknown
  userId: string
  type: string
  name: string
  /** AES-256-GCM encrypted JSON of the fields object. Never plaintext. */
  data: string
  /**
   * Optional provider that owns this row (an integration adapter id,
   * e.g. 'dropbox'). Providers sharing a credential type keep separate
   * rows keyed by this field (L1) — connecting a second provider no
   * longer re-points the first one's status, and disconnecting one no
   * longer deletes the other's row. Rows written before this field
   * existed carry no providerId (legacy rows) and are adopted on
   * first use or served as a fallback. `googleOAuth2` never carries
   * one: one Google account authorises Gmail, Sheets, Drive, …
   * together, by design, so that type stays shared.
   */
  providerId?: string
  createdAt: Date
  updatedAt: Date
}

/**
 * The one credential type whose rows are shared across providers by
 * design. Every other shared type is scoped per provider (see
 * CredentialRecord.providerId).
 */
export const SHARED_CREDENTIAL_TYPE = 'googleOAuth2'

/** Save (insert or replace-by-name) a credential; returns its id. */
export async function saveCredential(
  userId: string,
  type: string,
  name: string,
  fields: Record<string, unknown>,
  providerId?: string,
): Promise<string> {
  if (!userId) throw new Error('saveCredential needs a userId.')
  if (!type) throw new Error('saveCredential needs a credential type.')
  if (!name.trim()) throw new Error('saveCredential needs a credential name.')
  const validation = validateCredentialFields(type, fields)
  if (!validation.ok) {
    throw new Error(`Missing required field(s) for ${type}: ${validation.missing.join(', ')}.`)
  }
  // A shared-type row never records an owner: the Google adapters all
  // resolve to the same row (see findProviderCredential).
  const effectiveProviderId =
    type === SHARED_CREDENTIAL_TYPE ? undefined : providerId?.trim() || undefined
  const db = await getDb()
  const now = new Date()
  const trimmedName = name.trim()
  let existing = null
  if (effectiveProviderId) {
    // Prefer this provider's own row, then adopt a provider-less
    // (legacy) row of the same type+name; a row owned by another
    // provider with the same name is left alone and a new row is
    // inserted instead.
    existing = await db
      .collection('credentials')
      .findOne({ userId, type, name: trimmedName, providerId: effectiveProviderId })
    if (!existing) {
      existing = await db
        .collection('credentials')
        .findOne({ userId, type, name: trimmedName, providerId: { $exists: false } })
    }
  } else {
    // No owner given (generic credentials route, Google adapters):
    // today's replace-by-name behaviour, unchanged.
    existing = await db.collection('credentials').findOne({ userId, type, name: trimmedName })
  }
  if (existing) {
    const set: Record<string, unknown> = { data: encrypt(JSON.stringify(fields)), updatedAt: now }
    if (effectiveProviderId) set.providerId = effectiveProviderId
    await db.collection('credentials').updateOne({ _id: existing._id }, { $set: set })
    return String(existing._id)
  }
  const doc: Record<string, unknown> = {
    userId,
    type,
    name: trimmedName,
    data: encrypt(JSON.stringify(fields)),
    createdAt: now,
    updatedAt: now,
  }
  if (effectiveProviderId) doc.providerId = effectiveProviderId
  const result = await db
    .collection('credentials')
    .insertOne(doc as unknown as Omit<CredentialRecord, '_id'>)
  return String(result.insertedId)
}

/** Load one credential with its fields decrypted, or null. */
export async function getCredential(
  userId: string,
  id: string,
): Promise<{ type: string; name: string; fields: Record<string, unknown>; providerId?: string } | null> {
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
  }
}

/**
 * Claim a provider-less (legacy) row for one provider — the link path's
 * "adopt" step. Returns false when the row does not exist, belongs to
 * another user, or already belongs to a different provider. A row of
 * the shared Google type is never claimed: it stays owner-less so
 * every Google adapter keeps resolving to it.
 */
export async function adoptCredentialProvider(
  userId: string,
  id: string,
  providerId: string,
): Promise<boolean> {
  if (!ObjectId.isValid(id) || !providerId.trim()) return false
  const db = await getDb()
  const record = await db
    .collection('credentials')
    .findOne({ _id: new ObjectId(id), userId })
  if (!record) return false
  if (String(record.type) === SHARED_CREDENTIAL_TYPE) return false
  if (typeof record.providerId === 'string' && record.providerId !== providerId) return false
  const result = await db
    .collection('credentials')
    .updateOne(
      { _id: new ObjectId(id), userId },
      { $set: { providerId: providerId.trim(), updatedAt: new Date() } },
    )
  // matchedCount, not modifiedCount: adopting a row that already
  // carries this providerId is still a successful adoption.
  return result.matchedCount > 0
}

/**
 * List the user's credentials. Returns id/type/name only — secret fields
 * are never included.
 */
export async function listCredentials(
  userId: string,
): Promise<Array<{ id: string; type: string; name: string; providerId?: string }>> {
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

/**
 * Credential ids a graph's HTTP/API nodes reference, from their
 * `config.credentials` maps ({ credentialTypeName: credentialId }).
 * Ids are returned de-duplicated; anything that is not a plausible id
 * string is dropped here, and ownership is enforced at load time.
 */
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

/**
 * Load + decrypt every credential a graph's nodes reference, for one
 * user. Returns a Map keyed by credential id, carrying the decrypted
 * fields — the shape `ctx.credentials` carries into the executors.
 * A referenced id that does not exist, belongs to another user, or
 * cannot be decrypted is left OUT of the map: the executor then fails
 * that node honestly ("was not resolved") instead of silently sending
 * the request unauthenticated. No DB call is made when nothing is
 * referenced. Decrypted fields live only in the returned Map for the
 * duration of the run and are never logged or stored.
 */
export async function loadCredentialsForNodes(
  userId: string,
  nodes: Array<{ config?: Record<string, unknown> | null }>,
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>()
  const ids = collectCredentialIds(nodes).filter((id) => ObjectId.isValid(id))
  if (ids.length === 0 || !userId) return out
  const db = await getDb()
  const records = await db
    .collection('credentials')
    .find({ _id: { $in: ids.map((id) => new ObjectId(id)) }, userId })
    .toArray()
  for (const record of records) {
    try {
      out.set(String(record._id), JSON.parse(decrypt(String(record.data))) as Record<string, unknown>)
    } catch {
      // Corrupt row: leave it unresolved so the node fails honestly.
    }
  }
  return out
}

/**
 * Test a credential for real: required fields must be present, and for
 * HTTP-based types with a `baseUrl` a real request is made to that URL
 * and the status is reported. No fake "test passed".
 */
export async function testCredential(
  type: string,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; message: string }> {
  const validation = validateCredentialFields(type, fields)
  if (!validation.ok) {
    return {
      ok: false,
      message: `Missing required field(s) for ${type}: ${validation.missing.join(', ')}.`,
    }
  }
  const baseUrl = typeof fields.baseUrl === 'string' ? fields.baseUrl.trim() : ''
  if (baseUrl) {
    try {
      await fetchPublicUrl(baseUrl)
      return { ok: true, message: `Reached ${baseUrl} successfully.` }
    } catch (error) {
      const message =
        error instanceof SsrfError
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Request failed.'
      return { ok: false, message: `Could not reach ${baseUrl}: ${message}` }
    }
  }
  return { ok: true, message: `Required fields for ${type} are present (no base URL to check).` }
}

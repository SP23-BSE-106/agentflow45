/**
 * Stored provider keys (BYOK).
 *
 * A user may store one encrypted API key per provider in the `api_keys`
 * collection (written by POST /api/keys). These helpers load a stored key
 * back as an AgentKey so a workflow run can use it when no caller key and
 * no agent-saved key exist. Precedence: caller key > agent's saved key >
 * user's stored provider key > env keys — this file only supplies the
 * third layer; the chain already falls back to env keys on its own.
 *
 * Key material is never logged and never re-thrown: a corrupt stored row
 * behaves as if no key were stored.
 */

import { getDb } from '@/lib/mongo/mongo'
import { ensureApiKeysIndex } from '@/lib/mongo/indices'
import { decrypt } from '@/lib/crypto'
import { PRESET_ORDER } from '@/lib/llmProviders'
import type { AgentKey } from '@/lib/llm'

/** Load the user's stored key for one provider, or null when absent. */
export async function loadStoredAgentKey(userId: string, provider: string): Promise<AgentKey | null> {  try {
    const db = await getDb()
    // G4: the { userId, provider } lookup had no index (107 ms logged).
    await ensureApiKeysIndex(db)
    const row = await db.collection('api_keys').findOne({ userId, provider })
    if (!row || typeof row.encryptedKey !== 'string') return null
    // The stored model and base URL ride along: a picked model must be
    // the one the run actually uses, and a Custom key needs its base URL.
    return {
      provider,
      key: decrypt(row.encryptedKey),
      ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
      ...(typeof row.baseUrl === 'string' && row.baseUrl ? { baseUrl: row.baseUrl } : {}),
    }
  } catch {
    // A corrupt row, a decrypt failure, or a DB error all behave as
    // "no stored key" — the caller falls through to the env keys.
    return null
  }
}

/** Load the first stored key in preset order, or null when none is stored. */
export async function loadFirstStoredAgentKey(userId: string): Promise<AgentKey | null> {
  for (const provider of PRESET_ORDER) {
    const key = await loadStoredAgentKey(userId, provider)
    if (!key) continue
    // A Custom key without a base URL has nowhere to send the request
    // (endpointForAgentKey returns null) — it can never run, so it is not
    // a usable first key; keep looking. A Custom key WITH its baseUrl and
    // model saved is a real key (M16) and is tried like any other.
    if (provider === 'custom' && !key.baseUrl?.trim()) continue
    return key
  }
  return null
}

/** Load every usable stored provider key in preset order for bounded failover. */
export async function loadStoredAgentKeys(userId: string): Promise<AgentKey[]> {
  try {
    const db = await getDb()
    await ensureApiKeysIndex(db)
    const rows = await db.collection('api_keys').find({ userId }).toArray()
    const rowsByProvider = new Map(rows.map((row) => [row.provider, row]))
    const keys: AgentKey[] = []

    for (const provider of PRESET_ORDER) {
      const row = rowsByProvider.get(provider)
      if (!row || typeof row.encryptedKey !== 'string') continue
      const baseUrl = typeof row.baseUrl === 'string' && row.baseUrl ? row.baseUrl : undefined
      if (provider === 'custom' && !baseUrl?.trim()) continue

      try {
        keys.push({
          provider,
          key: decrypt(row.encryptedKey),
          ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        })
      } catch {
        console.warn(`[storedProviderKey] Could not decrypt the stored ${provider} key; skipping it.`)
      }
    }

    return keys
  } catch (error) {
    console.warn('[storedProviderKey] Could not load stored provider keys; continuing without them.', error)
    return []
  }
}

/**
 * A stored-key row as the connections overview reads it: config + the
 * last-test record, never key material. `keyPrefix` is the last four
 * characters stored at save time (see POST /api/keys).
 */
export type StoredKeyRecord = {
  provider: string
  keyPrefix?: string | null
  model?: string | null
  baseUrl?: string | null
  lastTestedAt?: Date | null
  lastTestStatus?: 'ok' | 'failed' | string | null
  lastTestError?: string | null
}

/** Load all of the user's stored provider-key rows for the overview. */
export async function loadStoredKeyRows(userId: string): Promise<StoredKeyRecord[]> {
  const db = await getDb()
  const rows = await db
    .collection('api_keys')
    .find(
      { userId },
      {
        projection: {
          provider: 1,
          keyPrefix: 1,
          model: 1,
          baseUrl: 1,
          lastTestedAt: 1,
          lastTestStatus: 1,
          lastTestError: 1,
          _id: 0,
        },
      },
    )
    .toArray()
  return rows
    .filter((row) => typeof row.provider === 'string' && row.provider.length > 0)
    .map((row) => ({
      provider: row.provider,
      keyPrefix: typeof row.keyPrefix === 'string' ? row.keyPrefix : null,
      model: typeof row.model === 'string' ? row.model : null,
      baseUrl: typeof row.baseUrl === 'string' ? row.baseUrl : null,
      lastTestedAt: row.lastTestedAt instanceof Date ? row.lastTestedAt : null,
      lastTestStatus:
        row.lastTestStatus === 'ok' || row.lastTestStatus === 'failed' ? row.lastTestStatus : null,
      lastTestError: typeof row.lastTestError === 'string' ? row.lastTestError : null,
    }))
}

/**
 * Persist one test outcome on the stored row (a test — pass or fail — is
 * data, not an error to hide). A pass clears the stored error; a failure
 * stores the humanised reason (never key material). Returns false when no
 * stored row exists for the provider, so the caller can answer 404.
 */
export async function recordStoredKeyTest(
  userId: string,
  provider: string,
  outcome: { ok: boolean; error?: string },
): Promise<boolean> {
  const db = await getDb()
  const now = new Date()
  const update: Record<string, unknown> = {
    $set: { lastTestedAt: now, lastTestStatus: outcome.ok ? 'ok' : 'failed' },
  }
  if (outcome.ok) {
    update.$unset = { lastTestError: '' }
  } else {
    ;(update.$set as Record<string, unknown>).lastTestError = (outcome.error ?? 'The provider did not answer.').slice(0, 300)
  }
  const result = await db.collection('api_keys').updateOne({ userId, provider }, update)
  return result.matchedCount === 1
}

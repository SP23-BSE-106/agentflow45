/**
 * Connections overview — one row per provider preset, derived from the
 * registry + server env + the signed-in user's stored keys + persisted
 * last-test results.
 *
 * This module is PURE (no imports from the LLM chain, no DB, no fetch):
 * - env presence is read straight from `process.env` via the preset's
 *   `envVars` (first set wins, same rule as `firstEnv` in src/lib/llm.ts),
 *   so the derivation is unit-testable and does not depend on which
 *   providers the chain happens to list (Moonshot is skipped keyless
 *   there; here its env presence is still reported honestly).
 * - stored rows are passed in by the caller (the handler loads them).
 *
 * Masking rule (hard): a row never carries a full secret. A stored key is
 * shown only as its last four characters (`…abcd`), taken from the
 * `keyPrefix` stored at save time — never by decrypting at read time.
 * An env key is shown only as "set in server config", never a value.
 *
 * Status rule (contract R1.2): never claim "Connected" from "Saved" alone.
 * "Connected" means a test succeeded. A configured key that has never been
 * tested shows "Not tested yet". A key that failed its last test shows the
 * failure kind (Invalid / Expired / Requires Attention) with the humanised
 * reason and the timestamp of that test.
 */

import { LLM_PROVIDERS, getProviderPreset, normalizeModelId } from './llmProviders'

/** The six display states a connection row can carry. */
export type ConnectionStatus =
  | 'Connected'
  | 'Disconnected'
  | 'Expired'
  | 'Invalid'
  | 'Requires Attention'
  | 'Not tested yet'

/** Which side a key came from. The guest browser key is client-side only,
 *  so the server row carries server env + stored; the Settings page adds
 *  the guest row itself. */
export type ConnectionSource = 'env' | 'stored'

/** One stored-key row, as the handler loads it (no key material). */
export type StoredKeyRow = {
  provider: string
  /** Last four characters of the key, stored at save time. */
  keyPrefix?: string | null
  model?: string | null
  baseUrl?: string | null
  lastTestedAt?: Date | string | null
  lastTestStatus?: 'ok' | 'failed' | string | null
  lastTestError?: string | null
}

/** One overview row, as returned by GET /api/settings/connections. */
export type ConnectionRow = {
  provider: string
  label: string
  sources: ConnectionSource[]
  /** `…abcd` for a stored key, null when no stored key (env keys never
   *  expose a value — the UI renders "set in server config" instead). */
  maskedValue: string | null
  /** Stored model, else the preset's default model, else null (custom
   *  with no stored model has no model to show). */
  model: string | null
  baseUrl: string | null
  status: ConnectionStatus
  /** Plain-words reason for the status, always present. */
  reason: string
  /** ISO timestamp of the last test, or null when never tested. */
  lastTestedAt: string | null
  lastTestStatus: 'ok' | 'failed' | null
  lastTestError: string | null
}

/** Last four characters of a key, for storage at save time. */
export function last4OfKey(key: string): string {
  return key.slice(-4)
}

/** The masked display for a stored prefix: `…abcd`, never the full key. */
export function maskPrefix(prefix: string): string {
  return `…${prefix}`
}

function firstEnvValue(names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim()
    if (value) return value
  }
  return undefined
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

/**
 * Classify a failed test into the status the row shows. The failure is
 * shaped by the provider's HTTP status when the chain recorded one, and
 * by the humanised message otherwise:
 * - expiry named anywhere in the message → Expired (the provider is
 *   reporting expiry, whatever the status was).
 * - auth-shaped 4xx (400/401/403/404), or a message naming an invalid /
 *   wrong / unauthenticated key → Invalid.
 * - 402 (out of credits), 429, 5xx, timeouts, or no status at all →
 *   Requires Attention: the key may be fine, the service or the budget
 *   is the problem, and guessing "Invalid" would mislead.
 *
 * The message is checked first on purpose: the stored test record keeps
 * only the humanised message, so the overview re-derives the status from
 * that message alone. Real provider auth rejections always name the key
 * problem in the message ("API key not valid", "Incorrect API key
 * provided"), so the two derivations agree; the status is only a
 * fallback for a generic message behind an auth-shaped status.
 */
export function classifyTestFailure(
  status: number | undefined,
  message: string,
): { status: 'Expired' | 'Invalid' | 'Requires Attention'; reason: string } {
  const text = (message || 'The provider did not answer.').slice(0, 300)
  const lower = text.toLowerCase()
  if (lower.includes('expir')) {
    return { status: 'Expired', reason: text }
  }
  if (
    lower.includes('invalid') ||
    lower.includes('incorrect api key') ||
    lower.includes('unauthorized') ||
    lower.includes('unauthenticated') ||
    lower.includes('authentication') ||
    lower.includes('not a valid') ||
    lower.includes('api key not valid')
  ) {
    return { status: 'Invalid', reason: text }
  }
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return { status: 'Invalid', reason: text }
  }
  return { status: 'Requires Attention', reason: text }
}

/**
 * Derive one row's status + reason from what is configured and what the
 * last test said. `stored` is the user's stored row for this provider (or
 * null); `envSet` is whether a server env key exists for the preset.
 */
export function deriveConnectionStatus(input: {
  providerKnown: boolean
  envSet: boolean
  stored: StoredKeyRow | null
}): { status: ConnectionStatus; reason: string } {
  const { providerKnown, envSet, stored } = input
  const hasStored = stored !== null
  if (!envSet && !hasStored) {
    return { status: 'Disconnected', reason: 'No key configured from any source.' }
  }
  if (hasStored && !providerKnown) {
    return {
      status: 'Requires Attention',
      reason: 'A key is saved for this provider, but it is no longer in the provider list.',
    }
  }
  if (stored?.lastTestStatus === 'ok') {
    const testedAt = toIso(stored.lastTestedAt)
    return {
      status: 'Connected',
      reason: testedAt ? `Last test passed on ${testedAt}.` : 'Last test passed.',
    }
  }
  if (stored?.lastTestStatus === 'failed') {
    // The failure kind was classified at test time from the provider's
    // status + message; re-derive it here from the stored error so the
    // row stays consistent even if the classifier changes.
    const classified = classifyTestFailure(undefined, stored.lastTestError ?? '')
    return { status: classified.status, reason: classified.reason }
  }
  if (hasStored && envSet) {
    return {
      status: 'Not tested yet',
      reason: 'A saved key and a server key are both set, but neither has been tested yet.',
    }
  }
  if (hasStored) {
    return { status: 'Not tested yet', reason: 'Saved but never tested — press Test to check it.' }
  }
  return { status: 'Not tested yet', reason: 'Set in server config but never tested — press Test to check it.' }
}

/**
 * Build the overview rows: one per registry preset, in registry order,
 * plus one row per stored provider id the registry does not know (a
 * stale/renamed provider still shows, as Requires Attention, instead of
 * vanishing with its key).
 *
 * `storedRows` are the signed-in user's `api_keys` rows (no key material);
 * pass `[]` for a guest, whose stored state is always empty.
 */
export function buildConnectionRows(storedRows: StoredKeyRow[]): ConnectionRow[] {
  const byProvider = new Map<string, StoredKeyRow>()
  for (const row of storedRows) {
    if (typeof row.provider !== 'string' || !row.provider) continue
    // One row per provider id; a duplicate keeps the first.
    if (!byProvider.has(row.provider)) byProvider.set(row.provider, row)
  }

  const rows: ConnectionRow[] = []
  for (const preset of LLM_PROVIDERS) {
    const stored = byProvider.get(preset.id) ?? null
    const envSet = preset.envVars.length > 0 && firstEnvValue(preset.envVars) !== undefined
    const sources: ConnectionSource[] = []
    if (envSet) sources.push('env')
    if (stored) sources.push('stored')
    const { status, reason } = deriveConnectionStatus({
      providerKnown: true,
      envSet,
      stored,
    })
    rows.push({
      provider: preset.id,
      label: preset.label,
      sources,
      maskedValue: stored?.keyPrefix ? maskPrefix(stored.keyPrefix) : null,
      model: normalizeModelId(stored?.model || preset.defaultModel, preset.id) || null,
      baseUrl: stored?.baseUrl ?? null,
      status,
      reason,
      lastTestedAt: toIso(stored?.lastTestedAt),
      lastTestStatus:
        stored?.lastTestStatus === 'ok' || stored?.lastTestStatus === 'failed'
          ? stored.lastTestStatus
          : null,
      lastTestError: stored?.lastTestError ?? null,
    })
  }

  // Stored rows for provider ids the registry does not know: still shown.
  for (const [provider, stored] of byProvider) {
    if (getProviderPreset(provider)) continue
    const { status, reason } = deriveConnectionStatus({
      providerKnown: false,
      envSet: false,
      stored,
    })
    rows.push({
      provider,
      label: provider,
      sources: ['stored'],
      maskedValue: stored.keyPrefix ? maskPrefix(stored.keyPrefix) : null,
      model: stored.model ?? null,
      baseUrl: stored.baseUrl ?? null,
      status,
      reason,
      lastTestedAt: toIso(stored.lastTestedAt),
      lastTestStatus:
        stored.lastTestStatus === 'ok' || stored.lastTestStatus === 'failed'
          ? stored.lastTestStatus
          : null,
      lastTestError: stored.lastTestError ?? null,
    })
  }

  return rows
}

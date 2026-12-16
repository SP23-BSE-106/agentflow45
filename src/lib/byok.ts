/**
 * Bring-your-own-key (BYOK): one caller-supplied provider key, kept in the
 * browser only, sent with a request when the caller wants their own key
 * used instead of the shared providers.
 *
 * The key lives in `sessionStorage`, never `localStorage`: it is kept only
 * for this tab and is cleared when the tab closes, so no copy sits in the
 * browser indefinitely. A key saved by an older build under the legacy
 * `localStorage` key is moved to `sessionStorage` once on first load and
 * the `localStorage` entry is deleted, so no plaintext copy is left behind.
 *
 * Residual risk, stated honestly (and shown to the user wherever the key
 * is saved): while the tab is open, any script on this site could read
 * the key. sessionStorage does not fix that — only not saving the key at
 * all would. There is no encryption here on purpose: a guest has no
 * account and no server secret to encrypt with, and the key must sit
 * decrypted in memory while in use anyway.
 *
 * The validator in this file is pure and importable server-side, so it must
 * never touch `window` or storage at the top level — every browser
 * access is guarded by a `typeof window === 'undefined'` check.
 *
 * The full key is never logged, never echoed back, and never leaves the
 * browser except as the `agentKey` field of the request that needs it.
 */

import { getProviderPreset } from './llmProviders'
import { isRecord } from '@/lib/guards'

export type ByokKey = {
  provider: string
  key: string
  model?: string
  baseUrl?: string
}

/** sessionStorage key: kept only for this tab, cleared when the tab closes. */
const STORAGE_KEY = 'agentflow.byok.session.v1'
/** Legacy localStorage key, written by older builds. Migrated once, then deleted. */
const LEGACY_STORAGE_KEY = 'agentflow.byok.v1'

/** The most a key value may hold: long enough for any real API key. */
const MAX_KEY_CHARS = 4096
/** Provider names and model ids stay short; anything longer is a typo. */
const MAX_PROVIDER_CHARS = 64
const MAX_MODEL_CHARS = 256
const MAX_BASE_URL_CHARS = 256

function cleanString(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null
}

/**
 * Validate an unknown value as a caller key. Returns the cleaned key, or
 * null when the shape is wrong:
 * - provider: a string, 1–64 characters
 * - key: a string, 1–4096 characters
 * - model / baseUrl, when present: strings of at most 256 characters
 * - baseUrl, when present: must start with 'https://'
 *
 * Extra fields are ignored. An empty model or baseUrl is dropped.
 */
export function parseAgentKey(value: unknown): ByokKey | null {
  if (!isRecord(value)) return null

  const provider = cleanString(value.provider)
  if (!provider || provider.length > MAX_PROVIDER_CHARS) return null

  const key = cleanString(value.key)
  if (!key || key.length > MAX_KEY_CHARS) return null

  const parsed: ByokKey = { provider, key }

  if (value.model !== undefined) {
    if (typeof value.model !== 'string' || value.model.length > MAX_MODEL_CHARS) return null
    const model = value.model.trim()
    if (model) parsed.model = model
  }

  if (value.baseUrl !== undefined) {
    if (typeof value.baseUrl !== 'string' || value.baseUrl.length > MAX_BASE_URL_CHARS) return null
    const baseUrl = value.baseUrl.trim()
    if (baseUrl) {
      if (!baseUrl.startsWith('https://')) return null
      parsed.baseUrl = baseUrl
    }
  }

  return parsed
}

/**
 * One-time migration from the legacy localStorage key: if a key was saved
 * by an older build and nothing is in sessionStorage yet, move it over;
 * either way the localStorage entry is deleted, so no plaintext copy is
 * left behind. A corrupt legacy entry cannot be used, so it is deleted
 * too. Runs on first load; a later load finds nothing to migrate.
 */
function migrateLegacyKey(): void {
  if (typeof window === 'undefined') return
  try {
    const legacyRaw = window.localStorage.getItem(LEGACY_STORAGE_KEY)
    if (!legacyRaw) return
    try {
      const parsed = parseAgentKey(JSON.parse(legacyRaw))
      if (parsed && !window.sessionStorage.getItem(STORAGE_KEY)) {
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(parsed))
      }
    } catch {
      // Corrupt legacy entry: unusable, deleted below with the rest.
    }
    window.localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // Storage blocked: nothing to migrate, and nothing left behind here.
  }
}

/** Read the saved key from this tab, or null when none is saved. */
export function loadByokKey(): ByokKey | null {
  if (typeof window === 'undefined') return null
  migrateLegacyKey()
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    return parseAgentKey(JSON.parse(raw))
  } catch {
    return null
  }
}

/** Save one key in this tab, replacing any key saved before it. */
export function saveByokKey(key: ByokKey): void {
  if (typeof window === 'undefined') return
  const parsed = parseAgentKey(key)
  if (!parsed) return
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(parsed))
    // A save without a prior load must not leave a legacy copy behind.
    window.localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // Storage full or blocked: the key simply is not saved.
  }
}

/** Forget the saved key, from this tab and from any legacy store. */
export function clearByokKey(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(STORAGE_KEY)
    window.localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // Nothing saved, or storage blocked — either way it is gone.
  }
}

/**
 * The safe way to show which key is saved: one plain-words line with the
 * provider name and the last four characters of the key, never the full
 * key. The UI renders this string directly as the saved-state line.
 */
export function maskedByokKey(): string | null {
  const saved = loadByokKey()
  if (!saved) return null
  const label = getProviderPreset(saved.provider)?.label ?? saved.provider
  return `${label} key saved in this browser · …${saved.key.slice(-4)}`
}

/**
 * Turn a raw key-test failure into words a user can act on. A provider
 * that never answers inside its attempt timeout aborts with an engine
 * message ("The operation was aborted due to timeout") — true, but it
 * reads like the key is broken, when the key may be fine and the service
 * is just slow or unreachable from this server (NVIDIA's Kimi model hangs
 * here past its 30s attempt timeout even with a valid key). Non-timeout
 * failures pass through unchanged.
 */
export function humanizeLlmTestError(message: string, providerLabel: string, timeoutSeconds: number): string {
  const lower = message.toLowerCase()
  if (
    lower.includes('timed out') ||
    lower.includes('aborted due to timeout') ||
    lower.includes('timeouterror')
  ) {
    return `${providerLabel} took too long to answer (over ${timeoutSeconds} seconds) — the request timed out. Your key may still be fine; the service may be slow or unreachable from this server right now. Try the Google lite model, or try again in a moment.`
  }
  return message
}

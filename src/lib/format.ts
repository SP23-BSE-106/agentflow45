/**
 * Shared plain-words formatting (dedup lane M-2 / MERGE-8, from C3
 * F4 + F5 + F18).
 */

/** Plain-words time: "about 1 second", never raw milliseconds.
 *  `null` / `undefined` / 0 or less renders as "—". */
export function formatDuration(ms?: number | null): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return 'less than a second'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return seconds === 1 ? 'about 1 second' : `about ${seconds} seconds`
  const minutes = Math.round(seconds / 60)
  return minutes === 1 ? 'about 1 minute' : `about ${minutes} minutes`
}

/** Capitalise the first letter ("paused" → "Paused"). */
export function statusWord(status: string): string {
  return status.charAt(0).toUpperCase() + status.slice(1)
}

/**
 * A duration in milliseconds, or `undefined` when the value is not a
 * finite number of at least 0. One fallback for the whole tree:
 * `undefined` (the `lib/ai/debugger-trace.ts` reading — the caller
 * omits the field when there is no duration). Callers that need a
 * number always, such as the stored run rows in
 * `lib/mongo/workflowRun.ts`, write `asDurationMs(value) ?? 0` at their
 * own call site instead of the helper silently inventing a 0.
 */
export function asDurationMs(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined
}

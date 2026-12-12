/**
 * Shared analytics date helpers (dedup lane M-2 / MERGE-8, from C3 F6).
 */

/** The UTC calendar date (`YYYY-MM-DD`) of an ISO timestamp, or null
 *  when there is none or it does not parse. */
export function utcDate(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString().slice(0, 10)
}

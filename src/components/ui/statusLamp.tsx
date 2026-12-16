/**
 * Shared status lamp (dedup lane M-2 / MERGE-8, from C3 F20).
 *
 * One helper for the whole tree; each page passes its own lookup
 * table, because the tables differ (approval statuses, run statuses,
 * connection statuses). The fallback lamp class defaults to
 * "lamp-soon" (queued/unknown); the settings page passes "lamp-paused"
 * because an unrecognised connection reads as awaiting action there.
 */
export type StatusLampMapping = Record<string, string>

export function statusLampFor(
  status: string,
  mapping: StatusLampMapping,
  fallback = 'lamp-soon',
): string {
  return mapping[status] ?? fallback
}

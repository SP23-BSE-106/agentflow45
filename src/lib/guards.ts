/**
 * Shared type guards (dedup lane M-2 / MERGE-8, from C3 F1).
 *
 * One `isRecord` for the whole tree: the same one-line guard
 * (`typeof value === 'object' && value !== null && !Array.isArray(value)`)
 * used to live, copied, in ten files. Callers import it from here.
 *
 * NOT merged: `lib/expression/engine.ts` keeps its own local copy on
 * purpose — it also excludes `Date` (`!(value instanceof Date)`), which
 * is behaviour the expression evaluator relies on. Do not "fix" that
 * copy into this one.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

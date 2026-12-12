/**
 * Shared `sleep` (dedup lane M-2 / MERGE-8, from C3 F2).
 *
 * One promise-based delay for the whole tree; the identical one-liner
 * used to live, copied, in `lib/engine/worker.ts`,
 * `lib/integrations/transport.ts`, `lib/rag/vectorStore.ts` and
 * `lib/workflow/itemExecutor.ts`.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

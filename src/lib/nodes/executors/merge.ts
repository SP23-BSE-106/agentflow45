/**
 * Merge node — combines the items arriving from several upstream branches.
 *
 * Config:
 *   mode: 'append' (default) — concatenate every branch's items, in
 *         upstream-node order; or 'combine' — merge the items at the same
 *         position across branches into one item (shorter branches stop
 *         contributing when they run out).
 * The item executor hands this node its inputs grouped by source node id
 * (see `ExecutorContext` — groups arrive on `ctx.inputGroups`); called
 * directly, it merges the single `items` array it is given.
 */

import { itemFromJson } from '@/lib/nodes/items'
import type { NodeExecutor, ExecutorContext } from './context'

/** Structural equality for combine-collision dedupe (JSON values). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

export type MergeExecutorContext = ExecutorContext & {
  inputGroups?: Map<string, import('@/lib/nodes/items').WorkflowItem[]>
}

export const executeMergeNode: NodeExecutor = async ({ config, items, ctx }) => {
  const mode = typeof config.mode === 'string' ? config.mode : 'append'
  const groups = (ctx as MergeExecutorContext).inputGroups
  if (!groups || groups.size === 0) return { items }
  const ordered = [...groups.values()]
  if (mode === 'combine') {
    const max = Math.max(...ordered.map((group) => group.length))
    const out = []
    for (let i = 0; i < max; i++) {
      const json: Record<string, unknown> = {}
      // Keys already widened to a list by a collision, so a third
      // branch appends instead of nesting.
      const widened = new Set<string>()
      for (const group of ordered) {
        const item = group[i]
        if (!item) continue
        for (const [key, value] of Object.entries(item.json)) {
          if (!(key in json)) {
            json[key] = value
            continue
          }
          // Same key from two branches (e.g. two helpers' `text`
          // answers): Object.assign silently kept only the last,
          // so the combined result lost one helper's answer with
          // no trace. Keep both, in branch order; identical values
          // stay single (no false duplication).
          if (widened.has(key)) {
            const list = json[key] as unknown[]
            if (!list.some((entry) => sameValue(entry, value))) list.push(value)
          } else if (!sameValue(json[key], value)) {
            json[key] = [json[key], value]
            widened.add(key)
          }
        }
      }
      out.push(itemFromJson(json, i))
    }
    return { items: out }
  }
  if (mode !== 'append') {
    throw new Error(`Merge node: unsupported mode "${mode}" (use "append" or "combine").`)
  }
  const out = ordered.flat()
  return { items: out }
}

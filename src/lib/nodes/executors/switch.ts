/**
 * Switch node — routes each item to the first matching rule's output.
 *
 * Config (the panel writes these — see `src/lib/nodes/descriptions/flow.ts`):
 *   rules: [{ field?: string, operator?: string, value?: unknown, output?: string }]
 *     `field` is a `$json` path (leading `json.` optional); `operator` is
 *     one of ==, !=, >, >=, <, <=, contains, not_contains, starts_with,
 *     ends_with (default ==). `output` names the output edge; when absent
 *     the output is `output<index>` (output0, output1, ...). A rule may
 *     instead carry `match: { <field>: <value>, ... }` — every listed field
 *     must equal its value.
 *   expressionRules: [{ expression: string, output?: string }]
 *     same routing, but each rule is a `{{ }}` / expression string
 *     evaluated by the sandboxed engine in `src/lib/expression/engine.ts`.
 *     Checked after the field rules, in order.
 * Items with no matching rule go to the `default` output. Output names
 * are matched to edge labels by the item executor.
 *
 * Back-compat (saved workflows, pre-fix panel shape): the old panel wrote
 *   rules: { "<outputIndex>": { <field>: <value>, ... } }  (an OBJECT keyed
 *   by output index) and a single `expression` string whose value selected
 *   the output (0 = first output, 1 = second, ...). Both are still honoured:
 *   an object `rules` is translated to `match` rules (one per output index),
 *   and a lone `expression` is evaluated per item and its numeric result
 *   picks `output<n>`. New panels never write either shape.
 */

import { evaluateExpression } from '@/lib/expression/engine'
import { buildItemScope, fieldValue } from './context'
import type { NodeExecutor } from './context'
import type { WorkflowItem } from '@/lib/nodes/items'

function compare(actual: unknown, operator: string, expected: unknown): boolean {
  switch (operator) {
    case '==':
    case '===':
      return actual === expected
    case '!=':
    case '!==':
      return actual !== expected
    case '>':
      return (actual as number) > (expected as number)
    case '>=':
      return (actual as number) >= (expected as number)
    case '<':
      return (actual as number) < (expected as number)
    case '<=':
      return (actual as number) <= (expected as number)
    case 'contains':
      return typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected)
    case 'not_contains':
      return typeof actual === 'string' && typeof expected === 'string' && !actual.includes(expected)
    case 'starts_with':
      return typeof actual === 'string' && typeof expected === 'string' && actual.startsWith(expected)
    case 'ends_with':
      return typeof actual === 'string' && typeof expected === 'string' && actual.endsWith(expected)
    default:
      throw new Error(`Switch node: unsupported operator "${operator}".`)
  }
}

type FieldRule = {
  field?: string
  operator?: string
  value?: unknown
  match?: Record<string, unknown>
  output?: string
}

/** Does one field rule match this item? A `match` rule needs every listed field to equal its value. */
function ruleMatches(rule: FieldRule, item: WorkflowItem): boolean {
  if (rule.match !== null && typeof rule.match === 'object' && !Array.isArray(rule.match)) {
    return Object.entries(rule.match).every(([field, value]) => fieldValue(item, field) === value)
  }
  const field = typeof rule.field === 'string' ? rule.field : ''
  const operator = typeof rule.operator === 'string' ? rule.operator : '=='
  return compare(fieldValue(item, field), operator, rule.value)
}

/**
 * Translate the old panel shape `rules: { "<index>": { <field>: <value> } }`
 * (or `{ "<index>": { field, operator, value } }`) into `match` rules, one
 * per output index, in index order. Returns null when `rules` is not such
 * an object.
 */
function legacyObjectRules(config: Record<string, unknown>): FieldRule[] | null {
  const rules = config.rules
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return null
  const entries = Object.entries(rules as Record<string, unknown>)
    .map(([key, value]) => ({ key: Number(key), value }))
    .filter((entry) => Number.isFinite(entry.key))
    .sort((a, b) => a.key - b.key)
  if (entries.length === 0) return null
  const out: FieldRule[] = []
  for (const { key, value } of entries) {
    const output = `output${key}`
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      if (typeof record.field === 'string') {
        out.push({
          field: record.field,
          operator: typeof record.operator === 'string' ? record.operator : '==',
          value: record.value,
          output,
        })
      } else {
        out.push({ match: record, output })
      }
    } else {
      // A bare value under an index is not a rule — ignore it rather than
      // inventing a field for it.
      continue
    }
  }
  return out.length > 0 ? out : null
}

export const executeSwitchNode: NodeExecutor = async ({ config, items, ctx }) => {
  const outputs: Record<string, WorkflowItem[]> = { default: [] }
  const rules = (
    Array.isArray(config.rules)
      ? (config.rules as Array<Record<string, unknown>>)
      : (legacyObjectRules(config) ?? [])
  ) as FieldRule[]
  const expressionRules = Array.isArray(config.expressionRules)
    ? (config.expressionRules as Array<Record<string, unknown>>)
    : []
  // Back-compat: a lone `expression` string (old panel shape) selects the
  // output by its numeric value — 0 for the first output, 1 for the second.
  const legacyExpression =
    rules.length === 0 && expressionRules.length === 0 && typeof config.expression === 'string' && config.expression.trim()
      ? config.expression
      : undefined
  if (rules.length === 0 && expressionRules.length === 0 && !legacyExpression) {
    throw new Error('Switch node needs config.rules or config.expressionRules.')
  }
  for (const item of items) {
    let target: string | null = null
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]
      if (ruleMatches(rule, item)) {
        target = typeof rule.output === 'string' && rule.output ? rule.output : `output${i}`
        break
      }
    }
    if (target === null) {
      for (let i = 0; i < expressionRules.length; i++) {
        const rule = expressionRules[i]
        const expression = typeof rule.expression === 'string' ? rule.expression : ''
        const stripped = expression.replace(/\{\{\s*([\s\S]*?)\s*\}\}/g, (_m, inner: string) => `(${inner})`)
        const scope = buildItemScope(item, items, ctx)
        const result = evaluateExpression(stripped, scope)
        if (!result.ok) throw new Error(`Switch node expression failed: ${result.error}`)
        if (result.value) {
          target = typeof rule.output === 'string' && rule.output ? rule.output : `output${i}`
          break
        }
      }
    }
    if (target === null && legacyExpression !== undefined) {
      const stripped = legacyExpression.replace(/\{\{\s*([\s\S]*?)\s*\}\}/g, (_m, inner: string) => `(${inner})`)
      const scope = buildItemScope(item, items, ctx)
      const result = evaluateExpression(stripped, scope)
      if (!result.ok) throw new Error(`Switch node expression failed: ${result.error}`)
      const value = result.value
      if (typeof value === 'number' && Number.isFinite(value)) {
        target = `output${Math.floor(value)}`
      } else if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value)
        target = Number.isFinite(n) && value.trim() !== '' ? `output${Math.floor(n)}` : value.trim()
      }
    }
    const key = target ?? 'default'
    if (!outputs[key]) outputs[key] = []
    outputs[key].push(item)
  }
  return { items: outputs.default, outputs }
}

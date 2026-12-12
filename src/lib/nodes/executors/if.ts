/**
 * If node — routes each item to the `true` or `false` output.
 *
 * Config (the panel writes these — see `src/lib/nodes/descriptions/flow.ts`):
 *   expression: string   — e.g. `{{ $json.score }} >= 10`, `$json.active`,
 *                          or `{{ $json.status }} == "ready"`. `{{ }}` wrappers
 *                          are stripped before evaluation; the expression is
 *                          evaluated by the sandboxed engine in
 *                          `src/lib/expression/engine.ts` (no code execution).
 *                          When set, it decides the branch.
 *   condition: string    — alias for `expression`.
 *   field/operator/value — structured form: `{ field: 'score', operator: '>=', value: 10 }`
 *                          where `field` is a `$json` path (leading `json.` optional).
 *                          Used only when no expression is set. `condition`
 *                          may also be the structured object itself
 *                          (`{ condition: { field, operator, value } }`).
 * Back-compat (saved workflows, pre-fix panel shape): the old panel wrote
 *   conditions: { <field>: <value> | { <operatorName>: <value> } } plus
 *   combine: 'and' | 'or'  — e.g. `{ "amount": { "greaterThan": 100 } }`.
 *   Those keys are still honoured (translated to the structured form above)
 *   so a workflow saved before the fix keeps branching the same way. New
 *   panels never write them.
 * The panel's `value` is a plain string, so a structured comparison coerces
 * it to the field's kind: a numeric field compares against a number, a
 * true/false field against a boolean.
 * Items keep their `pairedItem` lineage on whichever branch they take.
 */

import { evaluateExpression } from '@/lib/expression/engine'
import { buildItemScope, fieldValue } from './context'
import type { NodeExecutor, ExecutorContext } from './context'
import type { WorkflowItem } from '@/lib/nodes/items'

function stripTemplates(expression: string): string {
  return expression.replace(/\{\{\s*([\s\S]*?)\s*\}\}/g, (_m, inner: string) => `(${inner})`)
}

function evaluateStructured(
  config: Record<string, unknown>,
  item: WorkflowItem,
  ctx: ExecutorContext,
): boolean {
  const field = typeof config.field === 'string' ? config.field : ''
  const operator = typeof config.operator === 'string' ? config.operator : '=='
  const expected = coerceExpected(config.value, fieldValue(item, field))
  const actual: unknown = fieldValue(item, field)
  void ctx
  return compareValues(actual, operator, expected)
}

/**
 * The panel stores the structured `value` as a plain string. Compare it in
 * the field's kind: a numeric field against a number, a true/false field
 * against a boolean; anything else stays a string. Values that already
 * arrive typed (JSON rules, hand-written config) pass through unchanged.
 */
function coerceExpected(expected: unknown, actual: unknown): unknown {
  if (typeof expected !== 'string') return expected
  if (typeof actual === 'number') {
    const n = Number(expected)
    return Number.isFinite(n) && expected.trim() !== '' ? n : expected
  }
  if (typeof actual === 'boolean') {
    if (expected === 'true') return true
    if (expected === 'false') return false
  }
  return expected
}

function compareValues(actual: unknown, operator: string, expected: unknown): boolean {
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
      throw new Error(`If node: unsupported operator "${operator}".`)
  }
}

/** Operator names the old `conditions` object form used, mapped to the structured form. */
const LEGACY_OPERATORS: Record<string, string> = {
  equals: '==',
  equal: '==',
  notEquals: '!=',
  notEqual: '!=',
  greaterThan: '>',
  greaterThanOrEqual: '>=',
  lessThan: '<',
  lessThanOrEqual: '<=',
  contains: 'contains',
  notContains: 'not_contains',
  startsWith: 'starts_with',
  endsWith: 'ends_with',
}

type LegacySpec = { field: string; operator: string; value: unknown }

/**
 * Translate the old panel shape `conditions: { <field>: <value> | { <op>: <value> } }`
 * into structured specs. A bare value means `==`; an object maps each
 * operator name to its value. Returns null when the shape is not a
 * conditions object at all.
 */
function legacyConditions(config: Record<string, unknown>): LegacySpec[] | null {
  const conditions = config.conditions
  if (!conditions || typeof conditions !== 'object' || Array.isArray(conditions)) return null
  const specs: LegacySpec[] = []
  for (const [field, rule] of Object.entries(conditions as Record<string, unknown>)) {
    if (rule !== null && typeof rule === 'object' && !Array.isArray(rule)) {
      for (const [opName, value] of Object.entries(rule as Record<string, unknown>)) {
        const operator = LEGACY_OPERATORS[opName]
        if (!operator) throw new Error(`If node: unsupported operator "${opName}" in legacy conditions.`)
        specs.push({ field, operator, value })
      }
    } else {
      specs.push({ field, operator: '==', value: rule })
    }
  }
  return specs.length > 0 ? specs : null
}

export const executeIfNode: NodeExecutor = async ({ config, items, ctx }) => {
  const expressionRaw =
    config.expression !== undefined
      ? config.expression
      : config.condition !== undefined
        ? config.condition
        : undefined
  const expression =
    typeof expressionRaw === 'string' && expressionRaw.trim() ? expressionRaw : undefined
  const expressionBoolean = typeof expressionRaw === 'boolean' ? expressionRaw : undefined
  // Structured form: flat keys, or nested under `condition`.
  const structured =
    typeof config.field === 'string' && config.field
      ? config
      : config.condition !== null &&
          typeof config.condition === 'object' &&
          !Array.isArray(config.condition) &&
          typeof (config.condition as Record<string, unknown>).field === 'string'
        ? (config.condition as Record<string, unknown>)
        : undefined
  const legacy = !expression && expressionBoolean === undefined && !structured ? legacyConditions(config) : null
  const trueItems: WorkflowItem[] = []
  const falseItems: WorkflowItem[] = []
  for (const item of items) {
    let verdict: boolean
    if (expressionBoolean !== undefined) {
      verdict = expressionBoolean
    } else if (expression !== undefined) {
      const scope = buildItemScope(item, items, ctx)
      const result = evaluateExpression(stripTemplates(expression), scope)
      if (!result.ok) throw new Error(`If node expression failed: ${result.error}`)
      verdict = Boolean(result.value)
    } else if (structured) {
      verdict = evaluateStructured(structured, item, ctx)
    } else if (legacy) {
      const combine = config.combine === 'or' ? 'or' : 'and'
      const results = legacy.map((spec) =>
        compareValues(fieldValue(item, spec.field), spec.operator, coerceExpected(spec.value, fieldValue(item, spec.field))),
      )
      verdict = combine === 'or' ? results.some(Boolean) : results.every(Boolean)
    } else {
      throw new Error('If node needs config.expression (or config.field/operator/value).')
    }
    ;(verdict ? trueItems : falseItems).push(item)
  }
  return { items: trueItems, outputs: { true: trueItems, false: falseItems } }
}

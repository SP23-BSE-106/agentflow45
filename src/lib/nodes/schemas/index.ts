/**
 * Per-node Zod config schemas (AF-005/AF-006, 005-j).
 *
 * The registry descriptions are the single source of truth for node
 * config: every description carries a `properties` array (name, type,
 * options, default, required). These schemas are DERIVED from those
 * arrays — not a second hand-written copy — so a property added to a
 * description is validated the same day, and a property removed from
 * one stops being accepted.
 *
 * Notes on shape:
 * - A missing key is filled with the property's declared default
 *   before validation (the builder does the same at creation), so a
 *   node the palette just placed validates as placed.
 * - `required` string properties must be non-empty (an HTTP node with
 *   no URL, an Execute Workflow node with no workflow, an Ask node
 *   with no teammate cannot run, and the executor fails them honestly
 *   — validation says so up front instead).
 * - Unknown keys pass through untouched (`.looseObject`): engine keys
 *   the item executor reads (`onError`, `maxTries`,
 *   `waitBetweenTries`) and legacy back-compat keys (`resume`,
 *   `responseCode`, `conditions`) are not description properties and
 *   must never be stripped by validation.
 * - `json`-typed properties are free-form by design; the schema only
 *   pins the container shape the default implies (array vs object).
 */

import { z } from 'zod'
// Side effect: registers the 21 descriptions (17 core + 4
// integrations), so getNodeType / listNodeTypes below see the full
// registry even when this module is the first nodes import in the
// process.
import '../index'
import { getNodeType, listNodeTypes, type NodeProperty } from '../registry'

function propertyToZod(prop: NodeProperty): z.ZodTypeAny {
  switch (prop.type) {
    case 'string':
      return z.string()
    case 'number':
      return z.number()
    case 'boolean':
      return z.boolean()
    case 'options': {
      const values = (prop.options ?? []).map((o) => o.value)
      if (values.length === 0) return z.string()
      return z.enum(values as [string, ...string[]])
    }
    case 'stringArray':
      return z.array(z.string())
    case 'collection':
      return z.record(z.string(), z.unknown())
    case 'credentials':
      // Credential references resolve against the credential store at
      // run time, never against a config shape — accept anything.
      return z.unknown()
    case 'json':
    default: {
      // Free-form JSON, with the container shape the declared default
      // implies: an array default means an array, an object default
      // means an object, anything else stays untyped.
      if (Array.isArray(prop.default)) return z.array(z.unknown())
      if (prop.default !== null && typeof prop.default === 'object') {
        return z.record(z.string(), z.unknown())
      }
      return z.unknown()
    }
  }
}

function configDefaults(desc: { properties: NodeProperty[] }): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const prop of desc.properties) out[prop.name] = prop.default
  return out
}

/**
 * The Zod schema for one node's config, derived from its registered
 * description. Returns undefined when the name is not a registry type
 * (legacy-only types have no description; see canonical.ts).
 */
export function nodeConfigSchema(name: string): z.ZodType<Record<string, unknown>> | undefined {
  const desc = getNodeType(name)
  if (!desc) return undefined
  const shape: Record<string, z.ZodTypeAny> = {}
  for (const prop of desc.properties) {
    let schema = propertyToZod(prop)
    if (prop.required && prop.type === 'string') {
      schema = (schema as z.ZodString).min(
        1,
        `${desc.name}: "${prop.name}" is required — set it before the step can run.`,
      )
    }
    if (!prop.required) schema = schema.optional()
    shape[prop.name] = schema
  }
  return z.looseObject(shape)
}

export type NodeConfigValidation =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; errors: string[] }

/**
 * Validate one node's config against its derived schema, with declared
 * defaults filled for absent keys. Unknown node names fail explicitly
 * (never a silent pass); unknown keys pass through.
 */
export function validateNodeConfig(
  name: string,
  config: unknown,
): NodeConfigValidation {
  const desc = getNodeType(name)
  if (!desc) {
    return {
      ok: false,
      errors: [
        `Unknown node type "${name}" — no registry description and no alias resolves it. ` +
          `Known registry types: ${listNodeTypes().map((d) => d.name).join(', ')}.`,
      ],
    }
  }
  if (config === undefined || config === null) config = {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: [`${desc.name}: config must be an object.`] }
  }
  const schema = nodeConfigSchema(name)
  if (!schema) return { ok: true, config: config as Record<string, unknown> }
  const merged = { ...configDefaults(desc), ...(config as Record<string, unknown>) }
  const parsed = schema.safeParse(merged)
  if (parsed.success) return { ok: true, config: parsed.data as Record<string, unknown> }
  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(config)'
      return `${desc.name}: ${path} — ${issue.message}`
    }),
  }
}

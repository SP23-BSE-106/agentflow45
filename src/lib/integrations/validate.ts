/**
 * Integration SDK — operation input validation (AF-011).
 *
 * Every adapter operation declares a zod input schema. Node config is
 * validated against it BEFORE any network call, so a misconfigured
 * node fails fast with the field names that are wrong — not with a
 * provider 400 after the token has been sent. Output validation is
 * best-effort: a provider reply that fails its declared output schema
 * still fails the call honestly, because downstream nodes must not
 * run on a shape nobody promised.
 */

import { z } from 'zod'
import type { IntegrationOperation } from './types'

export type OperationValidation = { ok: true; data: Record<string, unknown> } | { ok: false; issues: string[] }

function issueMessages(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(input)'
    return `${path}: ${issue.message}`
  })
}

/** Validate raw node config against an operation's input schema. */
export function validateOperationInput(
  operation: IntegrationOperation,
  input: unknown,
): OperationValidation {
  const result = operation.inputSchema.safeParse(input ?? {})
  if (result.success) return { ok: true, data: result.data as Record<string, unknown> }
  return { ok: false, issues: issueMessages(result.error) }
}

/** Validate a provider reply against an operation's output schema, when
 *  one is declared. Returns the parsed data, or null when the reply
 *  does not match (the caller then fails the call honestly). */
export function validateOperationOutput(
  operation: IntegrationOperation,
  output: unknown,
): { ok: boolean; issues: string[] } {
  if (!operation.outputSchema) return { ok: true, issues: [] }
  const result = operation.outputSchema.safeParse(output)
  if (result.success) return { ok: true, issues: [] }
  return { ok: false, issues: issueMessages(result.error) }
}

/** Shared input fragments, so adapters do not re-declare the same
 *  pagination fields with different spellings. */
export const paginationInput = {
  pageSize: z.number().int().min(1).max(500).optional().describe('How many results per page (1-500).'),
  pageToken: z.string().optional().describe('Page token from a previous call; omit for the first page.'),
}

export const queryInput = {
  query: z.string().optional().describe('Search text; omit to list everything.'),
}

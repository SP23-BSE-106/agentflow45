/**
 * Validation for the agent fields the API writes (P1-1).
 *
 * The Agent type promises these knobs, and the orchestrator reads them, so
 * the API has to accept and store them — validated, with sane bounds — or the
 * critic can never exist.
 */

import type { AgentRole } from '@/lib/mongo/agent'
import { isRecord } from '@/lib/guards'

/** Every role an agent may be created with. 'critic' is a real role: the
 *  orchestrator picks its evaluator by it. */
export const AGENT_ROLES: AgentRole[] = [
  'supervisor',
  'planner',
  'researcher',
  'writer',
  'reviewer',
  'critic',
  'fact_checker',
  'analyst',
  'custom',
]

/** Largest completion a single agent turn may request. */
export const MAX_TOKEN_BUDGET_MIN = 128
export const MAX_TOKEN_BUDGET_MAX = 8192
/** Largest retry count an agent may carry. */
export const MAX_RETRY_COUNT_MIN = 0
export const MAX_RETRY_COUNT_MAX = 5
/** Longest model id accepted (mirrors the BYOK key store's bound). */
export const MODEL_MAX_LENGTH = 256
/** Longest system prompt accepted. */
export const SYSTEM_PROMPT_MAX_LENGTH = 41000 // 40,000-char prompt + 1,000 headroom for the persona's fixed lines (validation.ts): a full 40,000-char instruction prompt must fit whole in the derived persona too, not just in the stored prompt. Raised from 16000 on Zohaib's order 2026-11-27.
/** Longest greeting accepted (support workflow, D4). */
export const GREETING_MAX_LENGTH = 500

export type AgentFieldValues = {
  role?: AgentRole | null
  systemPrompt?: string
  /** Support workflow (D4): the agent's opening greeting. */
  greeting?: string
  /** O4(a): the agent-level model. Writable so the field is real: without
   * a setter it could never be set through the API, and the readers in
   * runLlmNode/runWorkflow would be dead code. Free-form (Custom
   * providers need arbitrary ids); length-bounded only. */
  model?: string
  maxTokenBudget?: number
  maxRetryCount?: number
  fallbackAgentId?: string
}

export type AgentFieldValidation = {
  ok: boolean
  errors: string[]
  /** Only the fields that were present and valid. */
  fields: AgentFieldValues
}

/**
 * Validate the agent fields in a POST/PATCH body. Fields that are absent are
 * left out of `fields` (so PATCH only touches what the caller sent); fields
 * that are present but invalid produce an error and are left out.
 */
export function validateAgentFields(body: unknown): AgentFieldValidation {
  const errors: string[] = []
  const fields: AgentFieldValues = {}
  if (!isRecord(body)) return { ok: false, errors: ['Request body must be an object.'], fields }

  if ('role' in body && body.role !== undefined) {
    if (body.role === null || body.role === '') {
      // Explicit clear: "No set job yet" must actually remove the job.
      fields.role = null
    } else if (typeof body.role !== 'string' || !(AGENT_ROLES as string[]).includes(body.role)) {
      errors.push(`role must be one of: ${AGENT_ROLES.join(', ')}.`)
    } else {
      fields.role = body.role as AgentRole
    }
  }

  if ('systemPrompt' in body && body.systemPrompt !== undefined && body.systemPrompt !== null) {
    if (typeof body.systemPrompt !== 'string') {
      errors.push('systemPrompt must be a string.')
    } else if (body.systemPrompt.length > SYSTEM_PROMPT_MAX_LENGTH) {
      errors.push(`systemPrompt must be at most ${SYSTEM_PROMPT_MAX_LENGTH} characters.`)
    } else {
      fields.systemPrompt = body.systemPrompt
    }
  }

  if ('greeting' in body && body.greeting !== undefined && body.greeting !== null) {
    if (typeof body.greeting !== 'string') {
      errors.push('greeting must be a string.')
    } else if (body.greeting.trim().length === 0) {
      // An empty greeting is "absent" — the server derives it instead.
    } else if (body.greeting.length > GREETING_MAX_LENGTH) {
      errors.push(`greeting must be at most ${GREETING_MAX_LENGTH} characters.`)
    } else {
      fields.greeting = body.greeting.trim()
    }
  }

  if ('model' in body && body.model !== undefined && body.model !== null) {
    if (typeof body.model !== 'string') {
      errors.push('model must be a string.')
    } else if (body.model.trim().length === 0) {
      errors.push('model must be a non-empty model id string.')
    } else if (body.model.length > MODEL_MAX_LENGTH) {
      errors.push(`model must be at most ${MODEL_MAX_LENGTH} characters.`)
    } else {
      fields.model = body.model.trim()
    }
  }

  if ('maxTokenBudget' in body && body.maxTokenBudget !== undefined && body.maxTokenBudget !== null) {
    const n = Number(body.maxTokenBudget)
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      errors.push('maxTokenBudget must be a whole number.')
    } else if (n < MAX_TOKEN_BUDGET_MIN || n > MAX_TOKEN_BUDGET_MAX) {
      errors.push(`maxTokenBudget must be between ${MAX_TOKEN_BUDGET_MIN} and ${MAX_TOKEN_BUDGET_MAX}.`)
    } else {
      fields.maxTokenBudget = n
    }
  }

  if ('maxRetryCount' in body && body.maxRetryCount !== undefined && body.maxRetryCount !== null) {
    const n = Number(body.maxRetryCount)
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      errors.push('maxRetryCount must be a whole number.')
    } else if (n < MAX_RETRY_COUNT_MIN || n > MAX_RETRY_COUNT_MAX) {
      errors.push(`maxRetryCount must be between ${MAX_RETRY_COUNT_MIN} and ${MAX_RETRY_COUNT_MAX}.`)
    } else {
      fields.maxRetryCount = n
    }
  }

  if ('fallbackAgentId' in body && body.fallbackAgentId !== undefined && body.fallbackAgentId !== null) {
    if (typeof body.fallbackAgentId !== 'string' || !body.fallbackAgentId.trim()) {
      errors.push('fallbackAgentId must be a non-empty agent id string.')
    } else {
      fields.fallbackAgentId = body.fallbackAgentId.trim()
    }
  }

  return { ok: errors.length === 0, errors, fields }
}

/**
 * Zod validation schemas for orchestration requests (Milestone 7).
 *
 * Provides runtime validation for API request bodies, complementing
 * TypeScript's compile-time type checking.
 */

import { z } from 'zod'

export const orchestrationRequestSchema = z.object({
  agentId: z.string().min(1, 'agentId is required').max(64),
  input: z.string().min(1, 'input is required').max(8000, 'input must be at most 8000 characters'),
  mode: z.enum(['sequential', 'parallel', 'supervisor', 'team', 'chat']).optional(),
  conversational: z.boolean().optional(),
  // Chat mode only (Job 3, Phase 2): the second agent in the chat.
  // The route owns the chat requirements (secondAgentId present and
  // different from agentId) with plain-words 400s; the schema only
  // bounds the shape, as for every other field here.
  secondAgentId: z.string().min(1, 'secondAgentId is required').max(64).optional(),
  // Chat mode only: turn cap (default 10, same rails as team runs) and
  // per-chat time budget in ms (default 300_000, 5 minutes).
  maxExchanges: z.number().int().min(1).max(10).optional(),
  timeBudgetMs: z.number().int().min(1000).max(300000).optional(),
  // H18: retrieval breadth for RAG nodes — same 1..50 rule as parseTopK
  // on every other path. Explicit value wins; absent means the saved
  // workspace default (resolved in orchestrate()).
  topK: z.number().int().min(1).max(50).optional(),
})

export type OrchestrationRequestInput = z.infer<
  typeof orchestrationRequestSchema
>

/** Schema for validating a supervisor-generated execution plan. */
export const supervisorPlanSchema = z.object({
  objective: z.string().min(1, 'objective is required').max(8000, 'objective must be at most 8000 characters'),
  tasks: z
    .array(
      z.object({
        temporaryId: z.string().min(1),
        agentId: z.string().min(1),
        description: z.string().min(1),
        dependsOn: z.array(z.string()).default([]),
        expectedOutput: z.string().min(1),
      }),
    )
    .min(1, 'at least one task is required')
    .max(10, 'maximum 10 tasks allowed'),
  completionCriteria: z.array(z.string()).default([]),
})

export type SupervisorPlanInput = z.infer<typeof supervisorPlanSchema>

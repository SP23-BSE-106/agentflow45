/**
 * Autopilot model router (AF-008).
 *
 * Picks which provider + model an llm step should run on, from the
 * ONE provider registry (`LLM_PROVIDERS`) — never a second list. The
 * router is pure: the caller says which providers have a usable key
 * (`availableProviderIds`, preset ids) and what the task needs, and
 * the router answers with a grounded model id plus the reason.
 *
 * Cost tiers are the router's own judgement over the registry's
 * proven models (free-tier lite models are cheap; the reasoning
 * models the chain documents as slow/expensive are expensive). The
 * tiers are labels for the UI and the optimizer — never a price
 * quote, and never a reason to silently switch a user's pinned
 * model: `replaceModelPatch` only ever runs on an explicit edit.
 */

import { getProviderPreset, LLM_PROVIDERS, type LlmProviderPreset } from '@/lib/llmProviders'
import type { WorkflowDefinition } from '@/lib/workflow/canonical'
import type { WorkflowPatch } from './workflow-editor'

export type TaskKind = 'draft' | 'classify' | 'research' | 'reasoning' | 'long'

export type CostTier = 'low' | 'medium' | 'high'

/** Cost tier per model id, grounded in the registry's proven models. */
export const MODEL_COST_TIER: Record<string, CostTier> = {
  'gemini-3.5-flash-lite': 'low',
  'gemini-3.1-flash-lite': 'low',
  'gemini-flash-lite-latest': 'low',
  'gpt-4o-mini': 'low',
  'llama-3.3-70b-versatile': 'low',
  'openai/gpt-oss-120b': 'high',
  'grok-4.7': 'high',
  'gemini-3.8-flash': 'medium',
  'moonshot-v1-8k': 'medium',
  'command-a-03-2025': 'medium',
  'openai/gpt-4o': 'medium',
  'moonshotai/kimi-k3.1-pro': 'high',
  'moonshotai/Kimi-K3:together': 'high',
  'moonshotai/Kimi-K3': 'high',
  'claude-sonnet-4-5': 'high',
}

export function costTierOf(model: string): CostTier {
  return MODEL_COST_TIER[model] ?? 'medium'
}

/** The cheap default for a task kind: drafting and classifying are lite work. */
const TASK_DEFAULT_MODEL: Record<TaskKind, { providerId: string; model: string }> = {
  draft: { providerId: 'google', model: 'gemini-3.5-flash-lite' },
  classify: { providerId: 'google', model: 'gemini-3.5-flash-lite' },
  research: { providerId: 'google', model: 'gemini-3.8-flash' },
  reasoning: { providerId: 'nvidia', model: 'moonshotai/kimi-k3.1-pro' },
  long: { providerId: 'nvidia', model: 'moonshotai/kimi-k3.1-pro' },
}

export type ModelRoute =
  | {
      ok: true
      providerId: string
      providerLabel: string
      model: string
      costTier: CostTier
      reason: string
    }
  | { ok: false; error: string }

/**
 * Route a task to a provider + model.
 *
 * - `preferredProviderId` (a preset id, or an alias like 'gemini')
 *   wins when it is available and has a default model; otherwise the
 *   task default is used when available.
 * - When neither the preference nor the task default is available,
 *   the first available provider with a default model is used, and
 *   the reason says so — the caller never gets a model it cannot run.
 * - No available provider at all is an honest error, not a guess.
 */
export function routeModel(
  task: TaskKind,
  opts: { availableProviderIds?: string[]; preferredProviderId?: string } = {},
): ModelRoute {
  const available = (opts.availableProviderIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean)
  const availablePresets = available
    .map((id) => getProviderPreset(id))
    .filter((p): p is LlmProviderPreset => p !== null && p.defaultModel !== '')
  if (availablePresets.length === 0) {
    return {
      ok: false,
      error:
        'No provider with a usable key was given, so no model can be picked — add a key for Google, NVIDIA, OpenRouter or another provider first.',
    }
  }
  const pick = (preset: LlmProviderPreset, reason: string): ModelRoute => ({
    ok: true,
    providerId: preset.id,
    providerLabel: preset.label,
    model: preset.defaultModel,
    costTier: costTierOf(preset.defaultModel),
    reason,
  })

  if (opts.preferredProviderId) {
    const preferred = getProviderPreset(opts.preferredProviderId)
    if (!preferred) {
      return { ok: false, error: `There is no provider called "${opts.preferredProviderId}" — pick one of: ${LLM_PROVIDERS.map((p) => p.id).join(', ')}.` }
    }
    if (preferred.defaultModel === '') {
      return { ok: false, error: `The ${preferred.label} provider needs a model typed in first — it has no default model.` }
    }
    const usable = availablePresets.find((p) => p.id === preferred.id)
    if (usable) {
      return pick(usable, `You asked for ${preferred.label}, and it has a usable key.`)
    }
    const fallback = availablePresets[0]
    return pick(
      fallback,
      `You asked for ${preferred.label}, but it has no usable key here, so the task falls back to ${fallback.label} — add a ${preferred.label} key to use it.`,
    )
  }

  const taskDefault = TASK_DEFAULT_MODEL[task]
  const taskPreset = availablePresets.find((p) => p.id === taskDefault.providerId)
  if (taskPreset) {
    return pick(taskPreset, `${task} work runs on ${taskPreset.label} ${taskPreset.defaultModel}.`)
  }
  const fallback = availablePresets[0]
  return pick(
    fallback,
    `${task} work would use ${taskDefault.providerId}, but it has no usable key here, so it falls back to ${fallback.label}.`,
  )
}

/**
 * Build the patch for "replace the model with <provider>": every llm
 * node in the definition gets `config.model` + `config.llmProvider`
 * set to the preset's default model — the exact keys the runner
 * reads (`nodeRunner.ts`: `configString(node, 'model')`, then
 * `configString(node, 'llmProvider')`). Returns an error (no patch)
 * when the provider is unknown, has no default model, or the
 * definition has no llm node to change.
 */
export function replaceModelPatch(
  definition: WorkflowDefinition,
  providerIdOrName: string,
): { patch: WorkflowPatch } | { error: string } {
  const preset = getProviderPreset(providerIdOrName)
  if (!preset) {
    return { error: `There is no provider called "${providerIdOrName}" — pick one of: ${LLM_PROVIDERS.map((p) => p.id).join(', ')}.` }
  }
  if (preset.defaultModel === '') {
    return { error: `The ${preset.label} provider needs a model typed in first — it has no default model to switch to.` }
  }
  const llmNodes = definition.nodes.filter((node) => node.type === 'llm')
  if (llmNodes.length === 0) {
    return { error: 'This workflow has no answer step, so there is no model to replace.' }
  }
  return {
    patch: {
      summary: `Replace the model on ${llmNodes.length} answer step${llmNodes.length === 1 ? '' : 's'} with ${preset.label} ${preset.defaultModel}.`,
      risky: false,
      riskReasons: [],
      ops: llmNodes.map((node) => ({
        op: 'updateNode' as const,
        nodeId: node.id,
        config: { model: preset.defaultModel, llmProvider: preset.id },
      })),
    },
  }
}

/**
 * Autopilot workflow debugger (AF-008).
 *
 * Given a failed execution trace — the steps a run took, which one
 * failed, and the error it failed with — the debugger names the
 * failing step, classifies the failure from its error text, and
 * recommends a correction as a VALIDATED patch. It never applies
 * anything itself.
 *
 * Approval rule (ask-first by default): a recommended patch that
 * only changes safe config (a longer timeout, one more retry) may be
 * applied with the user's prior opt-in; anything structural (adding
 * a wait step, changing a step) needs explicit approval for that
 * fix. `applyDebuggerFix` enforces it: without `approved: true` a
 * patch that requires approval is refused with a plain-words error
 * instead of being applied.
 *
 * AF-010: the classification gains 'provider' (the provider itself
 * was briefly down — 500/502/503), and a 'config' failure now gets
 * a real fix proposal when the node's own config is provably wrong
 * (a bad option value, a mistyped field name, a number given as
 * text) — derived from the registry description, never guessed.
 * Every proposed patch is validated against the canonical v1 gate
 * (by applying it to a throwaway copy) BEFORE it is shown, so a fix
 * that cannot apply — e.g. a wait step before a trigger, which has
 * nothing feeding into it — is never offered. `applySafeFix` applies
 * a config-only fix and then re-validates the result, so one click
 * proves the workflow is still valid after the fix.
 */

import type { WorkflowDefinition } from '@/lib/workflow/canonical'
import { validateWorkflow } from '@/lib/workflow/canonical'
import { applyPatch, type ApplyPatchResult, type WorkflowPatch } from './workflow-editor'
import { nodeConfigSchema } from '@/lib/nodes/schemas'
import { getNodeType } from '@/lib/nodes/registry'
import { validateNodeConfig } from '@/lib/nodes/schemas'

export type TraceStepStatus = 'success' | 'failed' | 'skipped' | 'waiting'

export type ExecutionTraceStep = {
  nodeId: string
  nodeName?: string
  nodeType?: string
  status: TraceStepStatus
  /** The error the step failed with, as the run recorded it. */
  error?: string
  durationMs?: number
  config?: Record<string, unknown>
  /** The step's recorded input / output summary, when the run kept one. */
  input?: string
}

export type FailureClassification =
  | 'timeout'
  | 'credentials'
  | 'rate-limit'
  | 'config'
  | 'quota'
  | 'provider'
  | 'unknown'

export type DebuggerAnalysis =
  | { ok: false; error: string }
  | {
      ok: true
      failingStep: ExecutionTraceStep
      /** The step that ran immediately before the failing one, if any — the input it handed over is often the cause. */
      previousStep: ExecutionTraceStep | null
      classification: FailureClassification
      /** Plain-words explanation of what went wrong. */
      explanation: string
      /** The validated patch that fixes it, or null when no safe patch exists (the fix needs a value only the user can give). */
      recommendedPatch: WorkflowPatch | null
      /** What the user must do when there is no patch (check a key, fix a URL). */
      nextStep: string
      /** True when the patch needs explicit approval before it may be applied. */
      requiresApproval: boolean
    }

const TIMEOUT_RE = /timed?\s?out|etimedout|took too long|deadline/i
const CREDENTIALS_RE = /401|unauthori[sz]ed|invalid (api )?key|authentication|bad credentials|forbidden/i
const RATE_LIMIT_RE = /429|rate.?limit|too many requests/i
const QUOTA_RE = /402|quota|payment required|out of credits|insufficient.*(fund|balance|credit)/i
const PROVIDER_RE = /50[0234]|bad gateway|service unavailable|gateway timeout|model (is )?overloaded|temporarily unavailable|internal server error/i
const CONFIG_RE = /url is required|config.*required|missing.*(url|config|field)|not found|404/i

function classifyError(error: string): FailureClassification {
  if (TIMEOUT_RE.test(error)) return 'timeout'
  if (CREDENTIALS_RE.test(error)) return 'credentials'
  if (RATE_LIMIT_RE.test(error)) return 'rate-limit'
  if (QUOTA_RE.test(error)) return 'quota'
  if (PROVIDER_RE.test(error)) return 'provider'
  if (CONFIG_RE.test(error)) return 'config'
  return 'unknown'
}

/** Levenshtein distance, for spotting a mistyped field name. */
function editDistance(a: string, b: string): number {
  const rows: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i])
  for (let j = 1; j <= b.length; j += 1) rows[0]![j] = j
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      rows[i]![j] = Math.min(
        rows[i - 1]![j]! + 1,
        rows[i]![j - 1]! + 1,
        rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
  }
  return rows[a.length]![b.length]!
}

/**
 * Validate a proposed patch against the canonical v1 gate BEFORE it
 * is shown: apply it to a throwaway copy (applyPatch never mutates
 * its input) and keep it only when the result validates. A patch
 * that cannot apply is dropped, never offered.
 */
function validateProposedPatch(
  definition: WorkflowDefinition | undefined,
  patch: WorkflowPatch,
): WorkflowPatch | null {
  if (!definition) return patch
  return applyPatch(definition, patch).ok ? patch : null
}

/**
 * Derive a config-only fix from the failing node's own config, using
 * the registry description as the truth — never a guess:
 * - an option value that is not on the list but matches one
 *   case-insensitively (or by a unique prefix) is corrected to it;
 * - a number/boolean given as text ("5", "true") is coerced;
 * - a field name one or two keystrokes from a declared property is
 *   renamed to it (via replaceNode, which rewrites the whole config
 *   — updateNode merges and cannot drop the mistyped key).
 * A missing required value is never invented: that returns null and
 * the caller falls back to guidance naming the field.
 */
export function proposeConfigFix(
  step: ExecutionTraceStep,
  definition: WorkflowDefinition,
): WorkflowPatch | null {
  const node =
    definition.nodes.find((n) => n.id === step.nodeId) ??
    (step.nodeName ? definition.nodes.find((n) => n.name === step.nodeName) : undefined)
  if (!node) return null
  const desc = getNodeType(node.type as string)
  if (!desc) return null
  const config = (node.config ?? {}) as Record<string, unknown>
  const declared = desc.properties.map((p) => p.name)

  // 1. Bad option value / mistyped value, from the derived Zod schema.
  const schema = nodeConfigSchema(node.type as string)
  if (schema) {
    const merged: Record<string, unknown> = { ...config }
    for (const prop of desc.properties) {
      if (!(prop.name in merged)) merged[prop.name] = prop.default
    }
    const parsed = schema.safeParse(merged)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '')
        const prop = desc.properties.find((p) => p.name === key)
        if (!prop || !key) continue
        // Zod v4: an enum failure is `invalid_value` with `values`
        // (no received field — the raw value comes from the config).
        if (issue.code === 'invalid_value') {
          const received = String(config[key] ?? '')
          const options = (issue.values as unknown[]).map((v) => String(v))
          const match =
            options.find((o) => o.toLowerCase() === received.toLowerCase()) ??
            (received.length >= 2
              ? options.filter((o) => o.toLowerCase().startsWith(received.toLowerCase()))[0] ??
                options.filter((o) => received.toLowerCase().startsWith(o.toLowerCase()))[0]
              : undefined)
          if (match && options.length === new Set(options.map((o) => o.toLowerCase())).size) {
            return {
              ops: [{ op: 'updateNode', nodeId: node.id, config: { [key]: match } }],
              summary: `Fix the "${node.name}" step's ${prop.displayName} — "${received}" is not a valid option, so set it to "${match}".`,
              risky: false,
              riskReasons: [],
            }
          }
          // No safe correction for this value — keep scanning the
          // other issues; a later one may still be fixable.
          continue
        }
        // Zod v4: `invalid_type` carries the expected type but no raw
        // value — the raw value comes from the config.
        if (issue.code === 'invalid_type') {
          const raw = config[key]
          if (prop.type === 'number' && typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
            return {
              ops: [{ op: 'updateNode', nodeId: node.id, config: { [key]: Number(raw) } }],
              summary: `Fix the "${node.name}" step's ${prop.displayName} — it needs a number, not the text "${raw}".`,
              risky: false,
              riskReasons: [],
            }
          }
          if (prop.type === 'boolean' && (raw === 'true' || raw === 'false')) {
            return {
              ops: [{ op: 'updateNode', nodeId: node.id, config: { [key]: raw === 'true' } }],
              summary: `Fix the "${node.name}" step's ${prop.displayName} — it needs yes/no, not the text "${raw}".`,
              risky: false,
              riskReasons: [],
            }
          }
          continue
        }
      }
    }
  }

  // 2. Mistyped field name: a config key close to a declared property
  // that is not already set under its right name.
  for (const key of Object.keys(config)) {
    if (declared.includes(key)) continue
    let best: { name: string; distance: number } | null = null
    for (const name of declared) {
      const distance = editDistance(key.toLowerCase(), name.toLowerCase())
      if (!best || distance < best.distance) best = { name, distance }
    }
    if (best && best.distance <= 2 && key.length >= 3 && !(best.name in config)) {
      const nextConfig = { ...config } as Record<string, unknown>
      nextConfig[best.name] = nextConfig[key]
      delete nextConfig[key]
      return {
        ops: [{ op: 'replaceNode', nodeId: node.id, node: { ...node, config: nextConfig } }],
        summary: `Fix the "${node.name}" step's settings — the field "${key}" looks like a mistyped "${best.name}", so rename it.`,
        risky: false,
        riskReasons: [],
      }
    }
  }

  return null
}

/**
 * Analyse a failed run. Returns an error (not an analysis) when the
 * trace shows no failed step at all — there is nothing to debug.
 * Every proposed patch is validated against the v1 gate before it
 * is returned (see validateProposedPatch): a fix that cannot apply
 * is dropped and the analysis falls back to guidance instead.
 */
export function analyseFailure(
  trace: ExecutionTraceStep[],
  definition?: WorkflowDefinition,
): DebuggerAnalysis {
  if (!Array.isArray(trace) || trace.length === 0) {
    return { ok: false, error: 'There is no run trace to debug — give me the steps the failed run took.' }
  }
  const failingIndex = trace.findIndex((step) => step.status === 'failed' && (step.error ?? '').trim())
  const rawFailingStep =
    (failingIndex >= 0 ? trace[failingIndex] : undefined) ?? trace.find((step) => step.status === 'failed')
  if (!rawFailingStep) {
    return { ok: false, error: 'The trace shows no failed step, so there is nothing to fix — every step finished or is still waiting.' }
  }
  // The failing step carries its node's config (and type) when the
  // caller gave the definition — a raw trace rarely carries config,
  // and the analysis is where the user reads it. The trace itself is
  // never mutated: the enriched step is a copy.
  const enrich = (step: ExecutionTraceStep): ExecutionTraceStep => {
    if (!definition) return step
    const node =
      definition.nodes.find((n) => n.id === step.nodeId) ??
      (step.nodeName ? definition.nodes.find((n) => n.name === step.nodeName) : undefined)
    if (!node) return step
    return {
      ...step,
      nodeType: step.nodeType ?? (node.type as string | undefined),
      config: step.config ?? (node.config as Record<string, unknown> | undefined),
    }
  }
  const failingStep = enrich(rawFailingStep)
  const rawPrevious = failingIndex > 0 ? trace[failingIndex - 1] : undefined
  const previousStep: ExecutionTraceStep | null = rawPrevious ? enrich(rawPrevious) : null
  const errorText = (failingStep.error ?? '').trim()
  const stepName = failingStep.nodeName || failingStep.nodeId
  const classification = errorText ? classifyError(errorText) : 'unknown'
  // The step before the failing one, named in the explanation when
  // there is one — its output is what the failing step was handed.
  const previousHint = previousStep
    ? ` The step before it, "${previousStep.nodeName || previousStep.nodeId}", finished ${previousStep.status}.`
    : ''

  if (classification === 'timeout') {
    const currentTimeout = definition?.settings.timeoutMs ?? 60_000
    const nextTimeout = Math.min(currentTimeout * 2, 300_000)
    const patch: WorkflowPatch = {
      ops: [{ op: 'setTimeout', timeoutMs: nextTimeout }],
      summary: `Give the workflow ${Math.round(nextTimeout / 1000)} seconds instead of ${Math.round(currentTimeout / 1000)} before it times out.`,
      risky: false,
      riskReasons: [],
    }
    return {
      ok: true,
      failingStep,
      previousStep,
      classification,
      explanation: `The "${stepName}" step timed out — it took longer than the ${Math.round(currentTimeout / 1000)} seconds the workflow allows.${previousHint}`,
      recommendedPatch: validateProposedPatch(definition, patch),
      nextStep: 'Apply the longer timeout and run it again.',
      requiresApproval: false,
    }
  }

  if (classification === 'credentials') {
    return {
      ok: true,
      failingStep,
      previousStep,
      classification,
      explanation: `The "${stepName}" step was refused — its key was rejected (401 / unauthorised). The step itself is fine; the key is not.${previousHint}`,
      recommendedPatch: null,
      nextStep: 'Check the saved key for that step in Settings and try again — nothing was changed here, because a new key is something only you can give.',
      requiresApproval: false,
    }
  }

  if (classification === 'rate-limit') {
    const waitId = `dbg-wait-${failingStep.nodeId}`
    const patch: WorkflowPatch = {
      ops: [
        {
          op: 'addNode',
          node: {
            id: waitId,
            name: 'Wait Before Retry',
            type: 'wait',
            description: 'Pauses one minute before the rate-limited step.',
            config: { resumeKind: 'time', amount: 1, unit: 'minutes' },
          },
          before: failingStep.nodeId,
        },
      ],
      summary: `Add a one-minute pause before "${stepName}" so it stops hitting the rate limit.`,
      risky: false,
      riskReasons: [],
    }
    const validated = validateProposedPatch(definition, patch)
    return {
      ok: true,
      failingStep,
      previousStep,
      classification,
      explanation: `The "${stepName}" step was rate-limited (429) — it asked too often, too fast.${previousHint}`,
      recommendedPatch: validated,
      nextStep: validated
        ? 'Approve the pause and run it again.'
        : 'The pause cannot be added where this step sits, so check the step’s settings instead — nothing was changed.',
      requiresApproval: true,
    }
  }

  if (classification === 'provider') {
    const waitId = `dbg-wait-${failingStep.nodeId}`
    const patch: WorkflowPatch = {
      ops: [
        {
          op: 'addNode',
          node: {
            id: waitId,
            name: 'Wait Before Retry',
            type: 'wait',
            description: 'Pauses one minute before the step the provider refused.',
            config: { resumeKind: 'time', amount: 1, unit: 'minutes' },
          },
          before: failingStep.nodeId,
        },
      ],
      summary: `Add a one-minute pause before "${stepName}" so the provider has time to recover before the retry.`,
      risky: false,
      riskReasons: [],
    }
    const validated = validateProposedPatch(definition, patch)
    return {
      ok: true,
      failingStep,
      previousStep,
      classification,
      explanation: `The "${stepName}" step was refused by the provider itself (${errorText || 'the provider was briefly down'}) — the step’s settings look fine, the service did not.${previousHint}`,
      recommendedPatch: validated,
      nextStep: validated
        ? 'Approve the pause and run it again — if the provider is still down, the retry will fail the same way and say so.'
        : 'The pause cannot be added where this step sits — wait a minute and run it again as it stands.',
      requiresApproval: true,
    }
  }

  if (classification === 'config') {
    const proposed = definition ? proposeConfigFix(failingStep, definition) : null
    const validated = proposed ? validateProposedPatch(definition, proposed) : null
    if (validated) {
      return {
        ok: true,
        failingStep,
        previousStep,
        classification,
        explanation: `The "${stepName}" step failed on its own settings — ${errorText || 'a setting is missing or wrong'}.${previousHint}`,
        recommendedPatch: validated,
        nextStep: 'Apply the fix — it only changes this step’s settings — and run it again.',
        requiresApproval: false,
      }
    }
    return {
      ok: true,
      failingStep,
      previousStep,
      classification,
      explanation: `The "${stepName}" step failed on its own settings — ${errorText || 'a setting is missing or wrong'}.${previousHint}`,
      recommendedPatch: null,
      nextStep: `Open the "${stepName}" step and check its settings (for a web step, the URL) — a corrected value has to come from you, so nothing was changed.`,
      requiresApproval: false,
    }
  }

  if (classification === 'quota') {
    return {
      ok: true,
      failingStep,
      previousStep,
      classification,
      explanation: `The "${stepName}" step stopped on quota — the provider says there is no credit left or payment is needed.${previousHint}`,
      recommendedPatch: null,
      nextStep: 'Top up the provider account or switch the step to a provider with credit left — nothing was changed here.',
      requiresApproval: false,
    }
  }

  return {
    ok: true,
    failingStep,
    previousStep,
    classification: 'unknown',
    explanation: `The "${stepName}" step failed, but its error does not say why in a way I can act on: ${errorText || '(no error recorded)'}.${previousHint}`,
    recommendedPatch: null,
    nextStep: 'Read the step’s error above and check its settings — I will not guess a fix from an error I cannot classify.',
    requiresApproval: false,
  }
}

/**
 * Apply a debugger recommendation. The gate: a patch that requires
 * approval is refused unless the caller passes `approved: true`
 * (the copilot sends that only after the user taps "Approve and
 * apply"). A patch with no approval requirement applies directly.
 * A recommendation with no patch is refused with a plain-words
 * reason — there is nothing to apply.
 */
export function applyDebuggerFix(
  definition: WorkflowDefinition,
  analysis: DebuggerAnalysis,
  opts: { approved?: boolean } = {},
): ApplyPatchResult {
  if (!analysis.ok) {
    return { ok: false, error: analysis.error }
  }
  if (!analysis.recommendedPatch) {
    return { ok: false, error: `There is no fix to apply for the "${analysis.failingStep.nodeName || analysis.failingStep.nodeId}" step — ${analysis.nextStep}` }
  }
  if (analysis.requiresApproval && !opts.approved) {
    return {
      ok: false,
      error: `This fix needs your approval first: ${analysis.recommendedPatch.summary} Ask for it again with approval to apply it.`,
    }
  }
  return applyPatch(definition, analysis.recommendedPatch)
}

export type ApplySafeFixResult =
  | { ok: true; definition: WorkflowDefinition; hash: string; revalidated: true }
  | { ok: false; error: string }

/**
 * One-click "apply safe fix" (AF-010, req 3): for config-only fixes
 * — the patch is shown to the user first (it arrives in the
 * analysis), this call only applies it. Risky fixes are refused
 * here unless explicitly approved, exactly as applyDebuggerFix
 * refuses them. After applying, the result is RE-VALIDATED: the
 * whole workflow must still pass the v1 gate AND the fixed node's
 * own config must validate — otherwise the fix is reported as
 * failed instead of silently leaving a broken workflow behind.
 * (applyPatch already validates on apply; this is the second,
 * explicit check the one-click path promises.)
 */
export function applySafeFix(
  definition: WorkflowDefinition,
  analysis: DebuggerAnalysis,
  opts: { approved?: boolean } = {},
): ApplySafeFixResult {
  const applied = applyDebuggerFix(definition, analysis, opts)
  if (!applied.ok) return applied
  const checked = validateWorkflow(applied.definition)
  if (!checked.ok) {
    return {
      ok: false,
      error: `The fix applied, but the workflow no longer validates, so it was not kept: ${checked.errors.join(' ')}`,
    }
  }
  if (analysis.ok) {
    const node =
      applied.definition.nodes.find((n) => n.id === analysis.failingStep.nodeId) ??
      (analysis.failingStep.nodeName
        ? applied.definition.nodes.find((n) => n.name === analysis.failingStep.nodeName)
        : undefined)
    if (node) {
      const nodeChecked = validateNodeConfig(node.type as string, node.config)
      if (!nodeChecked.ok) {
        return {
          ok: false,
          error: `The fix applied, but the "${node.name}" step's settings still do not validate, so it was not kept: ${nodeChecked.errors.join(' ')}`,
        }
      }
    }
  }
  return { ok: true, definition: applied.definition, hash: applied.hash, revalidated: true }
}

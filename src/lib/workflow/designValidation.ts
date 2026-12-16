/**
 * Design validation + field fallback + secret scrubbing (Job 4, Lane C).
 *
 * Frozen I4 API (coordinator-notes.md) — the exported signatures are
 * frozen; Lane B codes against them. Bodies implemented here:
 *
 * - validateMakerDesign: the §6 checks the contract says are missing
 *   (name/greeting/tone/role presence + quality, role↔task, name
 *   quality, design↔workflow consistency, secret-scrub is scrubDesign's
 *   job, not this one). The workflow half is delegated to the EXISTING
 *   expandCompactWorkflow — never reimplemented here. The support shape
 *   is deliberately NOT checked here: validateGeneratedWorkflow owns
 *   it, and Gemini's condensed 8-node support designs fail there and
 *   fall back to the template (the intended behaviour — see lane-c-notes).
 * - repairDesignField: per-field deterministic fallback from the prompt
 *   via the derivePersona pieces (persona.ts). Each field is
 *   independently recoverable; never throws for a normal prompt.
 * - scrubDesign: stripSecretsFromText on EVERY text field (name,
 *   greeting, tone, systemPrompt, each assumptions[] entry, and every
 *   string value in each workflow node's config, walked shallowly —
 *   EXCEPT the `url` key, which is a legitimate workflow URL judged
 *   by stripPlaceholderApiUrls + the N4 prune, Lane G).
 *   Returns a new object; the input is never mutated.
 */
import type { MakerDesign } from './makerSkill'
import { expandCompactWorkflow, isSupportPrompt } from './generate'
import { AGENT_ROLES, GREETING_MAX_LENGTH, SYSTEM_PROMPT_MAX_LENGTH } from '../agents/validation'
import { MAX_NAME_CHARS } from '../inputLimits'
import {
  deriveGreeting,
  deriveName,
  derivePersona,
  deriveRole,
  deriveTone,
  extractExplicitName,
  stripSecretsFromText,
} from './persona'
import { isRecord } from '@/lib/guards'

export type DesignField = 'name' | 'role' | 'greeting' | 'tone' | 'systemPrompt'

// ─── Name quality (§6d) ────────────────────────────────────────────────────
// Denylist: exact names (case-insensitive, trimmed) that are generic
// rather than task-shaped. From the task + the skill text's own ban
// list ("Agent", "Helper Agent", "AI Assistant", "New Agent") plus the
// save path's "Untitled Draft" (never a real name) and the bare words
// "assistant"/"helper"/"bot" (a name that is only the kind of thing).
const GENERIC_NAMES: ReadonlySet<string> = new Set([
  'agent',
  'my agent',
  'new agent',
  'helper agent',
  'ai assistant',
  'assistant',
  'helper',
  'bot',
  'ai agent',
  'general assistant',
  'the agent',
  'untitled draft',
])

/** Words that end a name on their own ("Writer Agent" → core "writer"). */
const NAME_SUFFIX_WORDS: ReadonlySet<string> = new Set(['agent', 'helper', 'assistant', 'bot'])

/** A bare role word (or its plain-words label) — a name that is only that. */
const BARE_ROLE_WORDS: ReadonlySet<string> = new Set([
  'supervisor',
  'planner',
  'researcher',
  'writer',
  'reviewer',
  'critic',
  'fact_checker',
  'fact checker',
  'analyst',
  'custom',
  'research helper',
  'writing helper',
])

/**
 * Function words that never belong in an agent NAME. A name carrying
 * one ("Answers Customer Questions From Our Refund Policy Agent") is
 * the task phrase copied back, not a name. Real names from the skill
 * ("Refund Policy Assistant", "Customer Support Agent") carry none.
 */
const TASK_PHRASE_WORDS: ReadonlySet<string> = new Set([
  'that', 'from', 'with', 'to', 'of', 'when', 'if', 'is', 'are', 'our',
  'your', 'the', 'a', 'an', 'and', 'for', 'it', 'this', 'will', 'can',
  'should', 'need', 'needs', 'in', 'on', 'by', 'as', 'at',
])

/** Longest a real name runs: the skill asks for 2–5 words; 6 allows a
 *  little slack, 7+ is a sentence, not a name. */
const MAX_NAME_WORDS = 6

function nameQualityError(name: string): string | null {
  const trimmed = name.trim()
  const lower = trimmed.toLowerCase()
  if (GENERIC_NAMES.has(lower)) {
    return `name "${trimmed}" is too generic — give the agent a task-shaped name, not just "${trimmed}".`
  }
  // Bare role word: strip one trailing agent-word, then a single word
  // that is only a role (or its label) is not a name.
  const words = lower.split(/\s+/).filter(Boolean)
  const coreWords = words.length > 1 && NAME_SUFFIX_WORDS.has(words[words.length - 1])
    ? words.slice(0, -1)
    : words
  if (coreWords.length === 1 && BARE_ROLE_WORDS.has(coreWords[0])) {
    return `name "${trimmed}" is just a role word — give the agent a task-shaped name.`
  }
  if (coreWords.join(' ').length > 0 && BARE_ROLE_WORDS.has(coreWords.join(' '))) {
    return `name "${trimmed}" is just a role word — give the agent a task-shaped name.`
  }
  // Task phrase copied back: too many words, or a function word inside.
  if (words.length > MAX_NAME_WORDS) {
    return `name "${trimmed}" looks like the task phrase copied back — keep the name to ${MAX_NAME_WORDS} words or fewer.`
  }
  const functionWord = words.find((word) => TASK_PHRASE_WORDS.has(word))
  if (functionWord) {
    return `name "${trimmed}" looks like the task phrase copied back — a name should not contain "${functionWord}".`
  }
  return null
}

// ─── Role ↔ task (§6c, LIGHT rule only) ────────────────────────────────────
// The frozen I4 signature passes only the design, no prompt — so the
// task signal is read from the design's own text (its systemPrompt +
// greeting + name + assumptions, i.e. the task as the LLM itself
// described it) via the existing isSupportPrompt. Only the roles that
// are clearly wrong for a support task are rejected; anything
// arguable (reviewer classifies, fact_checker checks, supervisor /
// planner could oversee) is allowed, so this never invents a strict
// role→task table.
const SUPPORT_WRONG_ROLES: Readonly<Record<string, string>> = {
  writer: 'drafting and writing, not answering customer questions in a conversation',
  analyst: 'comparing and scoring data, not answering customer questions',
  critic: 'judging and evaluating, not answering customer questions',
}

// ─── Design ↔ workflow (§6e) ──────────────────────────────────────────────
// Phrases in the design's systemPrompt or greeting that promise
// answers from the agent's documents. If one appears and the workflow
// has NO rag node, the design contradicts its own steps. The reverse
// (a rag node with no such promise) is FINE and is not an error.
const DOCUMENT_PROMISE_PHRASES: readonly string[] = [
  'from your documents',
  'from our documents',
  'from the documents',
  'based on your documents',
  'based on the documents',
  'according to the policy',
  'according to company policy',
  'according to the documents',
  'from the policy',
  'from the knowledge base',
  'from our knowledge base',
  'based on the knowledge base',
  'from retrieved context',
  'answer from retrieved context',
  'answer only from retrieved context',
]

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function validateMakerDesign(
  raw: unknown,
): { ok: true; design: MakerDesign } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) {
    return { ok: false, errors: ['design must be an object with name, role, greeting, tone, systemPrompt, assumptions and workflow.'] }
  }

  // — name (§6d): present, non-empty, within the save cap, not generic.
  // MAX_NAME_CHARS resolves contract U3: 120 (src/lib/inputLimits.ts:16),
  // the same cap the save path enforces.
  let name = ''
  if (typeof raw.name !== 'string') {
    errors.push('name must be a string.')
  } else if (raw.name.trim().length === 0) {
    errors.push('name must not be empty.')
  } else {
    name = raw.name.trim()
    if (name.length < 2) {
      errors.push(`name "${name}" is too short — give the agent a task-shaped name.`)
    } else if (name.length > MAX_NAME_CHARS) {
      errors.push(`name must be at most ${MAX_NAME_CHARS} characters.`)
    } else if (!/[A-Za-z]/.test(name)) {
      errors.push('name must contain letters.')
    } else {
      const qualityError = nameQualityError(name)
      if (qualityError) errors.push(qualityError)
    }
  }

  // — role (§6a + D8): present and one of AGENT_ROLES.
  let role = ''
  if (typeof raw.role !== 'string') {
    errors.push('role must be a string.')
  } else if (!(AGENT_ROLES as string[]).includes(raw.role)) {
    errors.push(`role "${raw.role}" is not one of: ${AGENT_ROLES.join(', ')}.`)
  } else {
    role = raw.role
  }

  // — greeting (§6b): present and non-empty; save cap applies (500).
  let greeting = ''
  if (typeof raw.greeting !== 'string') {
    errors.push('greeting must be a string.')
  } else if (raw.greeting.trim().length === 0) {
    errors.push('greeting must not be empty.')
  } else {
    greeting = raw.greeting.trim()
    if (greeting.length > GREETING_MAX_LENGTH) {
      errors.push(`greeting must be at most ${GREETING_MAX_LENGTH} characters.`)
    }
  }

  // — tone (§6a): present and non-empty.
  let tone = ''
  if (typeof raw.tone !== 'string') {
    errors.push('tone must be a string.')
  } else if (raw.tone.trim().length === 0) {
    errors.push('tone must not be empty.')
  } else {
    tone = raw.tone.trim()
  }

  // — systemPrompt (§6a): present, non-empty, within the save cap.
  let systemPrompt = ''
  if (typeof raw.systemPrompt !== 'string') {
    errors.push('systemPrompt must be a string.')
  } else if (raw.systemPrompt.trim().length === 0) {
    errors.push('systemPrompt must not be empty.')
  } else {
    systemPrompt = raw.systemPrompt.trim()
    if (systemPrompt.length > SYSTEM_PROMPT_MAX_LENGTH) {
      errors.push(`systemPrompt must be at most ${SYSTEM_PROMPT_MAX_LENGTH} characters.`)
    }
  }

  // — assumptions: missing → default []; non-array → error; entries
  // must be strings.
  let assumptions: string[] = []
  if (raw.assumptions === undefined) {
    assumptions = []
  } else if (!Array.isArray(raw.assumptions)) {
    errors.push('assumptions must be a list of strings.')
  } else {
    const bad = raw.assumptions.findIndex((entry) => typeof entry !== 'string')
    if (bad !== -1) {
      errors.push(`assumptions must be a list of strings — entry ${bad + 1} is not a string.`)
    } else {
      assumptions = raw.assumptions as string[]
    }
  }

  // — workflow: present and structurally expandable. Delegated to the
  // EXISTING expandCompactWorkflow — no workflow validation is
  // reimplemented here, and no support-shape check is added (that is
  // validateGeneratedWorkflow's job).
  let workflow: MakerDesign['workflow'] | null = null
  let hasRagNode = false
  if (raw.workflow === undefined || raw.workflow === null) {
    errors.push('workflow must be an object with nodes and edges.')
  } else if (!isRecord(raw.workflow) && !Array.isArray(raw.workflow)) {
    errors.push('workflow must be an object with nodes and edges.')
  } else {
    const expanded = expandCompactWorkflow(raw.workflow)
    if ('error' in expanded) {
      errors.push(`workflow is not usable: ${expanded.error}`)
    } else {
      workflow = raw.workflow as MakerDesign['workflow']
      hasRagNode = expanded.workflow.nodes.some((node) => node.type === 'rag')
    }
  }

  // — role ↔ task (§6c, light): the task signal comes from the design's
  // own text (no prompt reaches this frozen signature). Only a support
  // task with a clearly-wrong role fails; the handler repairs the role
  // via deriveRole.
  if (role && (nonEmptyString(raw.systemPrompt) || nonEmptyString(raw.greeting))) {
    const taskText = [name, greeting, systemPrompt, ...assumptions].join('\n')
    if (isSupportPrompt(taskText) && Object.prototype.hasOwnProperty.call(SUPPORT_WRONG_ROLES, role)) {
      errors.push(
        `role "${role}" does not fit a customer-support agent — that role is for ${SUPPORT_WRONG_ROLES[role]}.`,
      )
    }
  }

  // — design ↔ workflow (§6e): a document promise with no rag node.
  // The reverse (rag present, no promise) is fine.
  if (workflow && !hasRagNode) {
    const lowerSystem = systemPrompt.toLowerCase()
    const lowerGreeting = greeting.toLowerCase()
    const phraseInSystem = DOCUMENT_PROMISE_PHRASES.find((phrase) => lowerSystem.includes(phrase))
    const phraseInGreeting =
      phraseInSystem === undefined
        ? DOCUMENT_PROMISE_PHRASES.find((phrase) => lowerGreeting.includes(phrase))
        : undefined
    if (phraseInSystem !== undefined) {
      errors.push(
        `systemPrompt promises answers "${phraseInSystem}", but the workflow has no rag step to read documents from.`,
      )
    } else if (phraseInGreeting !== undefined) {
      errors.push(
        `greeting promises answers "${phraseInGreeting}", but the workflow has no rag step to read documents from.`,
      )
    }
  }

  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    design: {
      name,
      role,
      greeting,
      tone,
      systemPrompt,
      assumptions,
      workflow: workflow as MakerDesign['workflow'],
    },
  }
}

// ─── Per-field deterministic fallback (M4) ────────────────────────────────
// Each field is recovered independently from the prompt via the
// derivePersona pieces — the same derivation the template fallback
// already trusts. systemPrompt is assembled exactly as derivePersona
// does (fixed lines + the user's whole prompt). Never throws for a
// normal prompt: derivePersona handles empty and one-word prompts.
export function repairDesignField(field: DesignField, prompt: string): string {
  const safePrompt = typeof prompt === 'string' ? prompt : ''
  switch (field) {
    case 'name':
      return extractExplicitName(safePrompt) ?? deriveName(safePrompt)
    case 'role':
      return deriveRole(safePrompt)
    case 'greeting': {
      const name = extractExplicitName(safePrompt) ?? deriveName(safePrompt)
      return deriveGreeting(name, deriveRole(safePrompt), safePrompt)
    }
    case 'tone':
      return deriveTone(safePrompt)
    case 'systemPrompt':
      return derivePersona(safePrompt).systemPrompt
    default:
      return derivePersona(safePrompt).systemPrompt
  }
}

// ─── Secret scrubbing (§6f / M8) ─────────────────────────────────────────
// stripSecretsFromText on EVERY text field. Configs are walked
// shallowly: only top-level string values are scrubbed (nested objects
// are left untouched — a config is data, not prose). The `url` key is
// SKIPPED (Lane G): config.url is a legitimate workflow URL, not a
// secret — placeholder/invented-URL handling is owned by
// stripPlaceholderApiUrls + the N4 prune, which need the URL intact to
// judge it (user-supplied vs placeholder vs invented) and to name it in
// the warning. Returns a new object; the input design is never mutated.
function scrubConfig(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    out[key] =
      key === 'url' || typeof value !== 'string' ? value : stripSecretsFromText(value)
  }
  return out
}

export function scrubDesign(design: MakerDesign): MakerDesign {
  return {
    ...design,
    name: stripSecretsFromText(design.name),
    greeting: stripSecretsFromText(design.greeting),
    tone: stripSecretsFromText(design.tone),
    systemPrompt: stripSecretsFromText(design.systemPrompt),
    assumptions: design.assumptions.map((entry) =>
      typeof entry === 'string' ? stripSecretsFromText(entry) : entry,
    ),
    workflow: {
      ...design.workflow,
      nodes: design.workflow.nodes.map((node) => ({
        ...node,
        config:
          node.config && typeof node.config === 'object'
            ? scrubConfig(node.config as Record<string, unknown>)
            : node.config,
      })),
      edges: [...design.workflow.edges],
    },
  }
}

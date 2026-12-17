/**
 * Deterministic agent persona derivation (agent-identity A2).
 *
 * `derivePersona` turns even a 3-word user prompt into a complete agent
 * persona — name, role, greeting, tone, systemPrompt — with NO LLM call
 * and no network. A second LLM call here would add 402/503 failure modes
 * to generate, and the persona must exist on the template-fallback path
 * too, where no model answered at all.
 *
 * Rules:
 * - Only transforms the user's own words. Nothing is invented: no
 *   credentials, no URLs, no key material, no capabilities the user did
 *   not name. Words that look like a key/token or a URL are stripped
 *   before any of them is reused.
 * - `role` is always one of AGENT_ROLES (src/lib/agents/validation.ts).
 * - `systemPrompt` is the full persona text (name, role, greeting, tone,
 *   instructions) and is capped at SYSTEM_PROMPT_MAX_LENGTH. The 12-word
 *   cap in src/lib/workflow/generate.ts applies ONLY to an llm node's
 *   task-detail systemPrompt — never to this agent-level persona.
 * - Pure and deterministic: same input, same persona.
 */

import { AGENT_ROLES, SYSTEM_PROMPT_MAX_LENGTH } from '../agents/validation'
import type { AgentRole } from '@/lib/mongo/agent'

export interface AgentPersona {
  /** Display name, e.g. "Greet Visitor Agent". */
  name: string
  /** One of AGENT_ROLES. */
  role: AgentRole
  /** One short in-character introduction using name + role. */
  greeting: string
  /** Plain-words tone, e.g. "friendly and polite". */
  tone: string
  /** Full persona text: name, role, greeting, tone, instructions. */
  systemPrompt: string
}

/** Plain-words label for each role, used in greetings and the persona. */
export const ROLE_LABELS: Record<AgentRole, string> = {
  supervisor: 'supervisor',
  planner: 'planner',
  researcher: 'research helper',
  writer: 'writing helper',
  reviewer: 'reviewer',
  critic: 'critic',
  fact_checker: 'fact checker',
  analyst: 'analyst',
  custom: 'helper',
}

// ─── Scrubbing ────────────────────────────────────────────────────────────
// Personas are user text, but a pasted key or URL must never be copied
// into a name, greeting, or system prompt. A token is key-like when it
// is long and random-looking (letters + digits mixed, 20+ chars), starts
// with a known key prefix (sk-, pk-, rk-, ghp_, gsk_, xoxb-, xoxp-), or
// carries a key-ish label (api_key=, token=, Bearer ...). URLs are
// stripped outright — a persona never needs one, invented or pasted.

const KEY_PREFIXES = ['sk-', 'pk-', 'rk-', 'ghp_', 'gsk_', 'xoxb-', 'xoxp-', 'hf_']

function looksLikeKeyToken(token: string): boolean {
  if (token.length < 20) return false
  if (KEY_PREFIXES.some((prefix) => token.toLowerCase().startsWith(prefix))) return true
  // Long run of letters+digits with both cases or digits mixed in —
  // ordinary English words are short or all one case.
  if (/[a-z]/.test(token) && /[A-Z]/.test(token) && /[0-9]/.test(token)) return true
  if (/[a-zA-Z]/.test(token) && /[0-9]/.test(token) && token.length >= 32) return true
  if (/^[0-9a-f]{32,}$/i.test(token)) return true
  return false
}

/** Remove URLs and key-like tokens from free text. Never logs, never echoes. */
export function stripSecretsFromText(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/[A-Za-z0-9_\-./:=+]{8,}/g, (token) => {
      if (/^(api[_-]?key|token|bearer|secret|password)\s*[:=]/i.test(token)) return '[removed]'
      if (looksLikeKeyToken(token)) return '[removed]'
      return token
    })
    .replace(/\s+/g, ' ')
    .trim()
}

// ─── Word handling ────────────────────────────────────────────────────────

const STOPWORDS: ReadonlySet<string> = new Set([
  'make', 'create', 'build', 'please', 'an', 'a', 'the', 'agent', 'that',
  'this', 'it', 'is', 'are', 'will', 'can', 'should', 'would', 'to', 'for',
  'with', 'and', 'or', 'of', 'on', 'in', 'from', 'by', 'as', 'at', 'you',
  'your', 'our', 'us', 'me', 'my', 'i', 'we', 'do', 'does', 'be', 'have',
  'has', 'get', 'gets', 'new', 'just', 'like', 'want', 'wants', 'need',
  'needs', 'able', 'when', 'whenever', 'if', 'then', 'so', 'up', 'out',
  'hi', 'hello', 'hey',
  // Identity/credential words carry no identity of their own: "Introduce
  // itself as AgentFlow Support" must not name the agent "Introduce
  // Itself", and a pasted key must not name it "Key Removed".
  'introduce', 'itself', 'yourself', 'himself', 'herself', 'themselves',
  'myself', 'called', 'named', 'name', 'key', 'removed',
  // Round 10: an agent is named for what it does, never "workflow" /
  // "automation" (Zohaib's standing rule) — those words carry no
  // identity and produced "By This Workflow Agent" live.
  'workflow', 'workflows', 'automation', 'automations',
])

/** Words that end a derived name on their own — no " Agent" appended. */
const NAME_ENDINGS: ReadonlySet<string> = new Set(['agent', 'helper', 'assistant', 'bot'])

export function promptWords(prompt: string): string[] {
  return stripSecretsFromText(prompt)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** Content words: the user's words minus filler, in original order. */
function contentWords(prompt: string): string[] {
  return promptWords(prompt).filter((word) => !STOPWORDS.has(word))
}

/** Singularise a trailing "s" plural ("visitors" → "visitor"). */
function singular(word: string): string {
  if (word.length > 3 && word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) {
    return word.slice(0, -1)
  }
  return word
}

/** Words that stay all-caps in a name: "ai" is "AI", never "Ai". */
const ACRONYMS: ReadonlySet<string> = new Set([
  'ai', 'faq', 'rag', 'api', 'llm', 'crm', 'seo', 'url', 'ui', 'ux', 'sms',
  'pdf', 'hr', 'it', 'sql', 'csv', 'gta',
])

function titleCase(word: string): string {
  if (ACRONYMS.has(word.toLowerCase())) return word.toUpperCase()
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/** Title-case that keeps acronyms and camelCase names ("AI", "AgentFlow"). */
function titleCasePreserve(word: string): string {
  if (/^[A-Z]{2,}$/.test(word)) return word
  if (ACRONYMS.has(word.toLowerCase())) return word.toUpperCase()
  if (/[A-Z]/.test(word.slice(1))) return word
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
}

function titleCasePhrase(phrase: string): string {
  return phrase
    .split(/\s+/)
    .filter(Boolean)
    .map(titleCasePreserve)
    .join(' ')
}

// ─── Role ─────────────────────────────────────────────────────────────────
// First matching rule wins. Order matters: a support agent that answers
// from files is a researcher; a bare "support agent" with no task words
// falls through to custom (the conversational catch-all).

const ROLE_RULES: Array<{ role: AgentRole; keywords: string[] }> = [
  { role: 'fact_checker', keywords: ['fact check', 'fact-check', 'verify claim', 'check fact'] },
  { role: 'critic', keywords: ['critic', 'critique', 'evaluate', 'judge'] },
  {
    role: 'researcher',
    keywords: ['research', 'search', 'look up', 'lookup', 'find in', 'document', 'knowledge', 'faq', 'manual', 'policy', 'policies', 'upload', 'file', 'question'],
  },
  { role: 'reviewer', keywords: ['review', 'approve', 'approval', 'verify', 'validat', 'classif'] },
  {
    role: 'writer',
    keywords: ['write', 'draft', 'reply', 'replies', 'respond', 'message', 'summar', 'explain', 'email'],
  },
  { role: 'analyst', keywords: ['analys', 'compare', 'score', 'rank', 'lead', 'insight'] },
  { role: 'planner', keywords: ['plan', 'schedule', 'organis', 'organize', 'coordinat', 'manage'] },
  { role: 'supervisor', keywords: ['supervis', 'delegate', 'orchestrat', 'team'] },
  {
    role: 'custom',
    keywords: ['support', 'help', 'greet', 'welcome', 'shop', 'customer', 'chat', 'assist', 'visitor'],
  },
]

export function deriveRole(prompt: string): AgentRole {
  const lower = stripSecretsFromText(prompt).toLowerCase()
  const words = promptWords(prompt)
  for (const rule of ROLE_RULES) {
    for (const keyword of rule.keywords) {
      if (keyword.includes(' ')) {
        if (lower.includes(keyword)) return rule.role
      } else if (words.some((word) => word.startsWith(keyword))) {
        return rule.role
      }
    }
  }
  return 'custom'
}

// ─── Name ─────────────────────────────────────────────────────────────────

/**
 * True when a candidate agent name is workflow-derived or generic
 * rather than a proper name (Round 10, live bug: the AI named an
 * agent "By This Workflow Agent (5)"). Rejected shapes: any name
 * containing workflow/automation, a name opening with a function
 * word ("By This …", "For The …"), and a name made only of generic
 * words ("Generated Agent", "Helper Agent", "New Agent"). Callers
 * derive a proper name from the prompt instead.
 */
export function isGenericAgentName(raw: unknown): boolean {
  const name = String(raw ?? '')
    .replace(/\s*\(\d+\)\s*$/, '')
    .trim()
    .toLowerCase()
  if (!name) return true
  const words = name.split(/[^a-z0-9]+/).filter(Boolean)
  if (words.length === 0) return true
  if (words.some((w) => w === 'workflow' || w === 'workflows' || w === 'automation' || w === 'automations')) {
    return true
  }
  if (['by', 'this', 'that', 'the', 'a', 'an', 'for', 'with', 'from', 'to', 'of'].includes(words[0])) {
    return true
  }
  const GENERIC = new Set([
    'agent', 'helper', 'assistant', 'bot', 'new', 'generated', 'untitled',
    'draft', 'my', 'your', 'the', 'a', 'an', 'this', 'that', 'by', 'for',
    'ai', 'smart', 'custom', 'general',
  ])
  return words.every((w) => GENERIC.has(w))
}

export function deriveName(prompt: string): string {
  const words = contentWords(prompt)
    .filter((word) => /^[a-z]{2,20}$/.test(word))
    .slice(0, 2)
    .map(singular)
  if (words.length === 0) return 'Helper Agent'
  const titled = words.map(titleCase)
  if (NAME_ENDINGS.has(words[words.length - 1])) return titled.join(' ')
  return `${titled.join(' ')} Agent`
}

// ─── Explicit name (agent-naming N1) ─────────────────────────────────────
// Ordered: (1) markdown title line, (2) build sentence, (3) called /
// named / quoted names. (4) The identity line ("introduce itself as X",
// "I'm your X") is deliberately NOT a name source — it is the fallback
// IDENTITY (see extractIdentity, used for the greeting), not the agent
// name. (5) Fallback is the existing deriveName word-bag. Every candidate
// passes through stripSecretsFromText first, so a pasted key or URL can
// never become (part of) a name.

/** Clean one candidate fragment into a usable name, or null. */
function cleanNameFragment(raw: string, maxWords: number): string | null {
  const text = stripSecretsFromText(raw)
    .replace(/[*_`#]/g, '')
    .replace(/\[removed\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(the|a|an)\s+/i, '')
    .replace(/[.,;:!?\s]+$/, '')
    .trim()
  if (!text || /[?]/.test(text)) return null
  let words = text.split(/\s+/).filter(Boolean)
  // A name ends where the sentence continues: "River Helper for the
  // shop" is the name "River Helper" plus trailing prose. Cut at the
  // first function word — any lowercase one, or a capitalised one once
  // two name words already stand (so "Shop For Dogs" survives, but
  // "River Helper For The Shop" does not run on).
  const FUNCTION_WORDS: ReadonlySet<string> = new Set([
    'for', 'the', 'a', 'an', 'and', 'to', 'of', 'with', 'in', 'on', 'that',
    'who', 'which', 'is', 'are', 'but', 'so', 'then', 'when', 'if', 'as',
    'at', 'by', 'from',
  ])
  const cut = words.findIndex((word, i) => {
    if (i === 0 || !FUNCTION_WORDS.has(word.toLowerCase())) return false
    if (word === word.toLowerCase()) return true
    return i >= 2
  })
  if (cut !== -1) words = words.slice(0, cut)
  if (words.length === 0 || words.length > maxWords) return null
  if (words.some((word) => word.length > 30)) return null
  const joined = words.join(' ')
  if (!/[A-Za-z]/.test(joined)) return null
  if (/^(how|what|why|when|where|which)\b/i.test(joined)) return null
  return titleCasePhrase(joined)
}

/** Append " Agent" unless the name already ends with an agent word. */
function withAgentSuffix(name: string): string {
  const words = name.split(/\s+/)
  if (NAME_ENDINGS.has(words[words.length - 1].toLowerCase())) return name
  return `${name} Agent`
}

/** (1) First non-empty `# …` line, text before a `–` / `—` / `:` / ` - ` separator. */
function titleLineName(prompt: string): string | null {
  for (const line of prompt.split('\n')) {
    const match = line.match(/^#{1,6}\s*(.+?)\s*$/)
    if (!match) continue
    const fragment = match[1].split(/\s*[–—]\s*|\s+-\s+|:\s*/)[0]
    const cleaned = cleanNameFragment(fragment, 7)
    return cleaned ? withAgentSuffix(cleaned) : null
  }
  return null
}

/** Words allowed as filler between "a" and the name in a build sentence. */
const BUILD_ADJECTIVES =
  '(?:fully\\s+functional|complete|comprehensive|functional|powerful|smart|simple|custom|new|advanced|robust|helpful|full|friendly|personal)'

/** (2) `Build/Create/Make a(n) (fully functional|complete|…) <X> Agent` → X + " Agent". */
function buildSentenceName(prompt: string): string | null {
  const clean = stripSecretsFromText(prompt)
  const match = clean.match(
    new RegExp(
      `\\b(?:build|create|make)\\s+(?:a\\s+|an\\s+|the\\s+)?(?:${BUILD_ADJECTIVES}\\s+)*([A-Za-z][\\w-]*(?:\\s+[A-Za-z][\\w-]*){0,4}?)\\s+agent\\b`,
      'i',
    ),
  )
  if (!match) return null
  const words = match[1].split(/\s+/)
  if (
    words.some((word) =>
      ['that', 'this', 'with', 'for', 'and', 'to', 'an', 'the', 'a', 'agent'].includes(
        word.toLowerCase(),
      ),
    )
  ) {
    return null
  }
  const cleaned = cleanNameFragment(match[1], 5)
  return cleaned ? withAgentSuffix(cleaned) : null
}

/**
 * (2b) Role line: "You are the Acme Shopping Customer Care Agent."
 * The prompt's own identity sentence IS the proper name — it wins over
 * any later "called …" phrase (live bug: "…which is called by this
 * workflow" extracted as the name "By This Workflow Agent").
 */
function youAreName(prompt: string): string | null {
  const clean = stripSecretsFromText(prompt)
  const match = clean.match(
    /\b[Yy]ou are\s+(?:the\s+|a\s+|an\s+)?([A-Z][\w-]*(?:\s+[A-Z][\w-]*){0,5}?\s+(?:Agent|Assistant|Helper|Bot))\b/,
  )
  if (!match) return null
  const cleaned = cleanNameFragment(match[1], 7)
  if (!cleaned || isGenericAgentName(cleaned)) return null
  return cleaned
}

/** (3) `called` / `named` / quoted names. */
function calledOrQuotedName(prompt: string): string | null {
  const clean = stripSecretsFromText(prompt)
  const called = clean.match(
    /\b(?:called|named)\s+(?:as\s+)?["'“]?([A-Za-z][\w-]*(?:\s+[A-Za-z][\w-]*){0,4})["'”]?/i,
  )
  if (called) {
    const cleaned = cleanNameFragment(called[1], 5)
    // "called by this workflow" is prose, not a name: a candidate
    // opening with a function word, or generic/workflow-derived,
    // is rejected outright.
    if (
      cleaned &&
      !/^(agent|bot|assistant|helper)$/i.test(cleaned) &&
      !isGenericAgentName(withAgentSuffix(cleaned))
    ) {
      return withAgentSuffix(cleaned)
    }
  }
  for (const match of clean.matchAll(/["“]([^"”\n]{2,60})["”]/g)) {
    const candidate = match[1].trim()
    if (/[!?,:;]/.test(candidate)) continue
    const words = candidate.split(/\s+/).filter(Boolean)
    if (words.length === 0 || words.length > 6) continue
    if (words.some((word) => /^(the|a|an|to|of|for|and|your|you|my)$/i.test(word))) continue
    // A quoted name is Title Case throughout; quoted sentences, task
    // phrases and greetings are not.
    if (!words.every((word) => /^[A-Z0-9]/.test(word))) continue
    if (/^(hello|hi|hey|welcome|good)\b/i.test(candidate)) continue
    const cleaned = cleanNameFragment(candidate, 6)
    if (cleaned) return withAgentSuffix(cleaned)
  }
  return null
}

/**
 * The explicit name the prompt itself gives the agent, in N1 order.
 * Returns null when the prompt names no agent — the caller falls back
 * to deriveName. The identity line is intentionally not consulted here.
 */
export function extractExplicitName(prompt: string): string | null {
  const text = prompt ?? ''
  const candidate =
    titleLineName(text) ?? youAreName(text) ?? buildSentenceName(text) ?? calledOrQuotedName(text)
  // Final guard: no extraction path may return a workflow-derived or
  // generic name ("By This Workflow Agent", "Workflow Agent", …).
  if (!candidate || isGenericAgentName(candidate)) return null
  return candidate
}

/**
 * (4) Fallback identity: what the agent introduces itself as
 * ("Introduce itself as AgentFlow Support", "I'm your X"). Used for the
 * greeting, never as the agent name.
 */
export function extractIdentity(prompt: string): string | null {
  const clean = stripSecretsFromText(prompt ?? '')
  const patterns = [
    /introduce\s+(?:itself|yourself|himself|herself|themselves|the\s+agent)\s+as\s+["'“]?([^"”'\n,;:.]{2,60})/i,
    /\bI'?m\s+your\s+["'“]?([^"”'\n,;:.]{2,60})/i,
    /\bI\s+am\s+your\s+["'“]?([^"”'\n,;:.]{2,60})/i,
  ]
  for (const pattern of patterns) {
    const match = clean.match(pattern)
    if (!match) continue
    const cleaned = cleanNameFragment(match[1], 6)
    if (!cleaned) continue
    const lower = cleaned.toLowerCase()
    if (
      ['ai assistant', 'general assistant', 'assistant', 'helper', 'agent', 'bot', 'your assistant', 'an assistant'].includes(lower)
    ) {
      continue
    }
    return cleaned
  }
  return null
}

/**
 * A greeting quoted verbatim in the prompt ("Hello! Welcome to
 * AgentFlow Support…"), when the prompt supplies one. Only a quote
 * that opens like a greeting counts — quoted names and quoted task
 * phrases are not greetings.
 */
export function extractQuotedGreeting(prompt: string): string | null {
  const clean = stripSecretsFromText(prompt ?? '')
  const greetingStart = /^(hello|hi|hey|welcome|good\s+(morning|afternoon|evening))\b/i
  for (const match of clean.matchAll(/["“]([^"”\n]{10,200})["”]/g)) {
    const candidate = match[1].trim()
    if (greetingStart.test(candidate)) return candidate
  }
  const line = clean.match(
    /(?:greeting|first message|opening line)\s*[:\-–—]\s*["“]?((?:hello|hi|hey|welcome|good\s+(?:morning|afternoon|evening))[^"\n]{9,199})/i,
  )
  if (line) return line[1].trim().replace(/["”]$/, '').trim()
  return null
}

// ─── Tone ─────────────────────────────────────────────────────────────────

export function deriveTone(prompt: string): string {
  const lower = stripSecretsFromText(prompt).toLowerCase()
  if (/formal|professional|business/.test(lower)) return 'professional and polite'
  if (/friendly|casual|warm|cheerful|fun/.test(lower)) return 'warm and friendly'
  if (/short|brief|concise|terse/.test(lower)) return 'brief and to the point'
  return 'friendly and polite'
}

// ─── Greeting ─────────────────────────────────────────────────────────────

/** Verbs whose task phrase can follow "I am here to …". */
const TASK_VERBS: ReadonlySet<string> = new Set([
  'greet', 'answer', 'help', 'support', 'write', 'draft', 'reply', 'respond',
  'search', 'find', 'look', 'read', 'check', 'review', 'classify', 'send',
  'notify', 'summarise', 'summarize', 'explain', 'plan', 'analyse', 'analyze',
  'track', 'monitor', 'watch', 'organise', 'organize', 'create', 'build',
  'assist', 'welcome', 'handle', 'manage',
])

/**
 * The user's task as "I am here to …", from the words after a leading
 * "make/create/build an agent that/to" request. Returns null when the
 * prompt does not start with a usable verb phrase (e.g. "shop helper"),
 * so the greeting stays a plain introduction instead of bad grammar.
 */
function taskClause(prompt: string): string | null {
  const clean = stripSecretsFromText(prompt)
    .replace(/^(please\s+)?(make|create|build|set\s+up)\s+(an?\s+)?(agent|helper|assistant|bot)\s+(that|to|who)\s+/i, '')
    .replace(/^(please\s+)?(make|create|build)\s+(an?\s+)?/i, '')
    .trim()
  if (!clean) return null
  const words = clean.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  if (words.length === 0 || words.length > 14) return null
  const first = singular(words[0])
  if (!TASK_VERBS.has(first)) return null
  const phrase = [first, ...words.slice(1)].join(' ')
  return `I am here to ${phrase}.`
}

export function deriveGreeting(name: string, role: AgentRole, prompt: string): string {
  // N3: a greeting quoted in the prompt is used verbatim — it is the
  // user's own wording for how the agent opens. Next, the identity the
  // prompt gives ("Introduce itself as AgentFlow Support") shapes the
  // greeting. Only then the generic introduction.
  const quoted = extractQuotedGreeting(prompt)
  if (quoted) return quoted
  const identity = extractIdentity(prompt)
  if (identity) return `Hello! Welcome to ${identity}. How can I help you today?`
  const label = ROLE_LABELS[role]
  const clause = taskClause(prompt)
  const intro = `Hello! I'm ${name}, your ${label}.`
  return clause ? `${intro} ${clause}` : intro
}

// ─── Persona ──────────────────────────────────────────────────────────────

/**
 * Derive a complete persona from the user's words. Deterministic, no
 * network, no LLM. Every field comes from the prompt or from fixed
 * plain-words text — nothing invented.
 *
 * `overrides.role` lets a caller pin the role from a different text
 * than the one the name/task came from (the generate handler does this
 * for template fallbacks: the template description feeds the name and
 * task, but the role comes from the user's prompt alone, so template
 * words like "questions" cannot re-role a greeter as a researcher).
 */
export function derivePersona(
  userPrompt: string,
  overrides?: { role?: AgentRole },
): AgentPersona {
  const prompt = stripSecretsFromText(userPrompt ?? '').trim()
  const role: AgentRole = overrides?.role ?? deriveRole(prompt)
  // N1: an explicit name in the prompt wins over the word-bag; the
  // identity line never supplies the name.
  const name = extractExplicitName(prompt) ?? deriveName(prompt)
  const tone = deriveTone(prompt)
  const greeting = deriveGreeting(name, role, prompt)
  const label = ROLE_LABELS[role]

  // N3: a long instruction text IS the job — the systemPrompt carries
  // the whole instructions (name, role, greeting, tone, "never say you
  // are a general assistant"), not just the first 500 characters. The
  // only cut is the SYSTEM_PROMPT_MAX_LENGTH budget itself.
  const fixedLines = [
    `You are ${name}, a ${label} (role: ${role}).`,
    `When you first speak in a conversation, introduce yourself with this greeting: "${greeting}"`,
    `Tone: ${tone}. Use plain words.`,
    `Answer only as ${name}. Never say you are a general AI assistant, and never list abilities you were not given.`,
    'Only use the information the user gave you. If you do not know something, say so plainly instead of guessing.',
  ]
  const taskBudget = Math.max(
    0,
    SYSTEM_PROMPT_MAX_LENGTH - fixedLines.join('\n').length - '\nWhat you do: '.length - 1,
  )
  const task =
    prompt.length > taskBudget
      ? `${prompt.slice(0, Math.max(0, taskBudget - 1))}…`
      : prompt

  const systemPrompt = [
    fixedLines[0],
    task ? `What you do: ${task}` : 'What you do: help the user with what they ask.',
    ...fixedLines.slice(1),
  ].join('\n')

  const capped =
    systemPrompt.length > SYSTEM_PROMPT_MAX_LENGTH
      ? systemPrompt.slice(0, SYSTEM_PROMPT_MAX_LENGTH)
      : systemPrompt

  return { name, role, greeting, tone, systemPrompt: capped }
}

/** True when a value looks like a persona the handler returned. */
export function isAgentPersona(value: unknown): value is AgentPersona {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Record<string, unknown>
  return (
    typeof p.name === 'string' &&
    typeof p.role === 'string' &&
    (AGENT_ROLES as string[]).includes(p.role) &&
    typeof p.greeting === 'string' &&
    typeof p.tone === 'string' &&
    typeof p.systemPrompt === 'string'
  )
}

/**
 * Agent identity composition (agent-identity, Lane A).
 *
 * Pure functions — no DB, no keys, no logging — so they are unit-testable
 * in isolation. The single rule: every graph run builds the LLM system
 * prompt FROM THE AGENT, with the node's own systemPrompt demoted to task
 * detail. The old fallback (`You are the "X" node in an AgentFlow
 * workflow…`) must never reach a user-facing answer.
 *
 * Identity order:
 *   1. agent.systemPrompt when set — the curated persona (Lane B derives
 *      it from the user's words at generate/create time).
 *   2. Otherwise a fallback derived from agent.prompt + agent.name (+
 *      agent.description when set). Existing saved agents have
 *      systemPrompt "" — they must still work, and their prompt is the
 *      user's own words, so it is honoured here in the graph path (the
 *      no-graph path already read agent.prompt; the graph path never did).
 *   3. The node's config.systemPrompt is appended as task detail only
 *      ("Task for this step: …"), never replacing the identity.
 *
 * Greeting (A3, mechanism (a)): on the first user message the agent
 * introduces itself by name and role. One short instruction is composed
 * into the system prompt — only on the FIRST LLM node call of the run
 * (the caller threads `greet` through and consumes it after the first
 * LLM node). The instruction names no key material and logs nothing:
 * personas are user text and must never be logged.
 *
 * Secrets: this module never sees key material. It only reads the
 * agent's name / prompt / systemPrompt / description — user text.
 */

import type { Agent } from '@/lib/mongo/agent'
import { IRRELEVANT_QUESTION_RULE, PLAIN_WORDS_RULE } from './plainAnswer'

/** The one-sentence self-introduction instruction (A3). */
export const GREET_INSTRUCTION =
  'Begin by introducing yourself by name and role in one sentence, in character, then answer.'

export type AgentIdentityInput = {
  agent?: Agent | null
  /** The node's own systemPrompt — task detail, never the identity. */
  nodeTask?: string
  /** True only for the first LLM node call of a first-message run. */
  greet?: boolean
}

/**
 * Build the LLM system prompt for one LLM node call, from the agent.
 * Never emits the `You are the "X" node…` fallback.
 */
export function buildLlmSystem(input: AgentIdentityInput): string {
  const agent = input.agent ?? null
  const name = typeof agent?.name === 'string' && agent.name.trim() ? agent.name.trim() : 'Agent'
  const systemPrompt = typeof agent?.systemPrompt === 'string' ? agent.systemPrompt.trim() : ''
  const prompt = typeof agent?.prompt === 'string' ? agent.prompt.trim() : ''
  const description = typeof agent?.description === 'string' ? agent.description.trim() : ''

  let identity: string
  if (systemPrompt) {
    identity = systemPrompt
  } else if (prompt) {
    identity = `You are "${name}", an AI agent.${description ? ` ${description}` : ''}\n\n${prompt}`
  } else if (description) {
    identity = `You are "${name}", an AI agent. ${description}`
  } else {
    identity = `You are "${name}", an AI agent. Answer helpfully, in character as ${name}.`
  }

  const parts = [identity]
  const nodeTask = typeof input.nodeTask === 'string' ? input.nodeTask.trim() : ''
  if (nodeTask) parts.push(`Task for this step: ${nodeTask}`)
  if (input.greet) parts.push(GREET_INSTRUCTION)
  // Plain-words answers (Job 5, W1): every LLM node runs under this
  // rule, so every answering node — not just the support answer node —
  // is told to answer in plain words. It does not touch the classifier's
  // machine format: the classifier's task (its own three lines) is the
  // more specific instruction, and the scrub never applies to
  // classifier output anyway (see plainAnswer.ts).
  parts.push(PLAIN_WORDS_RULE)
  // Irrelevant questions (Job 9, I2): same treatment as the
  // plain-words rule — every LLM node runs under it, so every agent,
  // support or not, refuses off-topic questions the same direct way.
  // The two guards, same as above: (a) the classifier's structured
  // output is untouched — its task ("Reply with exactly these three
  // lines and nothing else") is the more specific instruction, and
  // classifying a question is not answering it, so this rule does not
  // compete with the machine format; (b) greetings and "who are you?"
  // are not questions about the agent's job, so the rule does not
  // cover them — the greet instruction above still wins for openers.
  parts.push(IRRELEVANT_QUESTION_RULE)
  return parts.join('\n\n')
}

/** Openers that count as a first-message greeting trigger. */
const GREETING_OPENERS = [
  'hi',
  'hello',
  'hey',
  'hiya',
  'yo',
  'howdy',
  'salam',
  'salaam',
  'assalamu alaikum',
  'aoa',
  'good morning',
  'good afternoon',
  'good evening',
]

/** Phrases where the user is asking the agent who it is. */
const WHO_ARE_YOU_PHRASES = [
  'who are you',
  'who r u',
  'what is your name',
  "what's your name",
  'whats your name',
  'introduce yourself',
  'tell me about yourself',
  'tell me who you are',
]

function normaliseOpener(input: string): string {
  return input.trim().toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '').replace(/[?!.,\s]+$/u, '')
}

/**
 * True when the user's message opens like a greeting ("hello", "hi",
 * "hey", "salam", "who are you?" and similar) — the agent should
 * introduce itself even mid-conversation, because the user is plainly
 * opening a conversation with it.
 */
export function isGreetingOpener(input: string): boolean {
  const text = normaliseOpener(input)
  if (!text) return false
  if (GREETING_OPENERS.some((opener) => text === opener || text.startsWith(`${opener} `) || text.startsWith(`${opener},`))) {
    return true
  }
  return WHO_ARE_YOU_PHRASES.some((phrase) => text.includes(phrase))
}

/**
 * First-message detection (A3, mechanism (a) — read-only, no new
 * storage): zero prior workflow_runs for (userId, agentId) means a first
 * conversation, and a greeting-like opener counts as a first message
 * even when runs exist. The caller supplies the prior-run count from a
 * read-only countDocuments lookup.
 */
export function isFirstMessage(input: { input: string; priorRunCount: number }): boolean {
  return input.priorRunCount <= 0 || isGreetingOpener(input.input)
}

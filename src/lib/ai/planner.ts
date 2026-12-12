/**
 * Autopilot planner (AF-008).
 *
 * Turns a plain-words prompt into a deterministic `WorkflowPlan` — the
 * requirements the prompt names, the trigger that starts the flow, and
 * the ordered node steps that cover them. Deterministic on purpose:
 * the same prompt always plans the same graph, and anything the plan
 * cannot know (a URL, a credential, an agent the user did not name)
 * is reported in `missing` instead of invented — the generator leaves
 * that step out and says so in plain words.
 *
 * The planner never calls a model. The LLM path (maker skill +
 * generate handler) stays the primary generator; this planner is the
 * structured, testable layer the copilot, the debugger and the
 * optimizer build on, and the deterministic generator the handler can
 * use when it needs a graph without a model call.
 *
 * Node types used here are registry types plus the six legacy-only
 * types the canonical form allows. Configs are filled exactly — a
 * node whose config cannot be filled exactly is not emitted.
 */

import { extractAskAgentNames } from '@/lib/workflow/generate'

export type PlannedRequirement = {
  /** Stable key, e.g. 'rag', 'send-slack'. */
  key: string
  /** Plain-words label for the UI. */
  label: string
  /** Extra plain-words detail, e.g. the agent name to ask. */
  detail?: string
}

export type PlannedStep = {
  type: string
  name: string
  config: Record<string, unknown>
  /** Plain-words reason this step exists, shown in the copilot. */
  why: string
}

export type TriggerKind = 'webhook' | 'schedule' | 'manualTrigger' | 'formTrigger'

export type WorkflowPlan = {
  prompt: string
  trigger: TriggerKind
  triggerReason: string
  requirements: PlannedRequirement[]
  /** Plain-words explanations of what was left out and why (missing URL, credential, agent). */
  missing: string[]
  steps: PlannedStep[]
}

function has(text: string, ...words: string[]): boolean {
  const lower = text.toLowerCase()
  return words.some((word) => lower.includes(word))
}

/** First http(s) URL written in the text, or null when the user gave none. */
export function extractUrl(text: string): string | null {
  const match = (text ?? '').match(/https?:\/\/[^\s"'<>]+/i)
  if (!match) return null
  // A trailing full stop / comma / bracket is sentence punctuation, not part of the URL.
  return match[0].replace(/[.,;:!?)]+$/, '')
}

const EMAIL_LIKE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i

/** First email address written in the text, or null when the user gave none. */
export function extractEmail(text: string): string | null {
  const match = (text ?? '').match(EMAIL_LIKE)
  return match ? match[0] : null
}

/**
 * Plan a workflow from a plain-words prompt. Pure and total: it never
 * throws for any string input, and it never invents a URL, a
 * credential, an agent name, or a document reference.
 */
export function planWorkflow(prompt: string): WorkflowPlan {
  const text = (prompt ?? '').trim()
  const requirements: PlannedRequirement[] = []
  const missing: string[] = []
  const steps: PlannedStep[] = []

  // ── Trigger ──────────────────────────────────────────────────────
  let trigger: TriggerKind = 'manualTrigger'
  let triggerReason = 'No trigger was named, so the flow starts when you press Run.'
  if (has(text, 'form', 'fill in', 'submit a form')) {
    trigger = 'formTrigger'
    triggerReason = 'The flow starts when someone fills in its form.'
  } else if (has(text, 'every day', 'every morning', 'every hour', 'every week', 'every monday', 'schedule', 'daily', 'hourly')) {
    trigger = 'schedule'
    triggerReason = 'The flow starts on a repeating schedule.'
  } else if (has(text, 'email', 'inbox', 'receiv', 'arrives', 'incoming', 'webhook', 'when a ', 'whenever')) {
    trigger = 'webhook'
    triggerReason = 'The flow starts when something arrives (an email or a message to its link).'
  }
  requirements.push({ key: 'trigger', label: `Starts on ${trigger}` })

  // ── What the flow must do, in the order the user asked ───────────
  const wantsParallel = has(text, 'simultaneously', 'in parallel', 'at the same time', 'both at once')
  const wantsClassify = has(text, 'categor', 'classif', 'sort ', 'sorts ', 'sorting', 'route ')
  const wantsRag = has(text, 'knowledge base', 'knowledge', 'document', 'faq', 'manual', 'polic', 'uploaded', 'from our files', 'from my files')
  const wantsDraft = has(text, 'draft', 'write a reply', 'write replies', 'reply', 'replies', 'respond', 'answer')
  const wantsSendEmail = has(text, 'send an email', 'send email', 'send the reply', 'email the', 'mail the')
  const wantsSlack = has(text, 'slack')
  const wantsResearch = has(text, 'research')
  const wantsFactCheck = has(text, 'fact-check', 'fact check', 'verify')
  const askAgents = extractAskAgentNames(text)
  const url = extractUrl(text)
  const email = extractEmail(text)

  if (wantsClassify) {
    requirements.push({ key: 'classify', label: 'Categorises each incoming message' })
    steps.push({
      type: 'llm',
      name: 'Categorise',
      config: { systemPrompt: 'Categorise the incoming message in one short phrase.' },
      why: 'Works out what kind of message this is before doing anything else.',
    })
  }

  if (wantsRag) {
    requirements.push({ key: 'rag', label: 'Checks the knowledge base' })
    steps.push({
      type: 'rag',
      name: 'Check Knowledge Base',
      config: { topK: 3 },
      why: 'Finds the documents that answer this message.',
    })
  }

  // Research and fact-checking are the two steps the parallel edit
  // acts on; when the user asks for both at once they become branches
  // joined by a merge, otherwise they are plain sequential steps.
  if (wantsParallel && wantsResearch && wantsFactCheck) {
    requirements.push({ key: 'parallel', label: 'Runs research and fact-checking at the same time' })
    steps.push(
      {
        type: 'llm',
        name: 'Research',
        config: { systemPrompt: 'Research the question and gather the facts.' },
        why: 'Researches the question.',
      },
      {
        type: 'llm',
        name: 'Fact Check',
        config: { systemPrompt: 'Check the research against the knowledge base and flag anything unsupported.' },
        why: 'Fact-checks the research.',
      },
    )
  } else {
    if (wantsResearch) {
      requirements.push({ key: 'research', label: 'Researches the question' })
      steps.push({
        type: 'llm',
        name: 'Research',
        config: { systemPrompt: 'Research the question and gather the facts.' },
        why: 'Researches the question.',
      })
    }
    if (wantsFactCheck) {
      requirements.push({ key: 'fact-check', label: 'Fact-checks the answer' })
      steps.push({
        type: 'llm',
        name: 'Fact Check',
        config: { systemPrompt: 'Check the answer against the knowledge base and flag anything unsupported.' },
        why: 'Fact-checks the answer before it goes out.',
      })
    }
  }

  for (const agentName of askAgents) {
    requirements.push({ key: 'ask-agent', label: `Asks the ${agentName} agent`, detail: agentName })
    steps.push({
      type: 'executeWorkflow',
      name: `Ask ${agentName}`,
      config: { workflowName: agentName },
      why: `Asks the ${agentName} agent — its answer becomes this step's result.`,
    })
  }

  if (wantsDraft) {
    requirements.push({ key: 'draft', label: 'Drafts a reply' })
    steps.push({
      type: 'llm',
      name: 'Draft Reply',
      config: { systemPrompt: 'Draft a short plain-words reply, using only the retrieved context.' },
      why: 'Drafts the reply from what the knowledge base says.',
    })
  }

  // No human approvals: an "ask me before sending" ask is NOT a wait
  // node — the agent does the work himself and the run completes on its
  // own. Nothing is added here for it, deliberately.
  if (wantsSendEmail) {
    if (url) {
      requirements.push({ key: 'send-email', label: 'Sends the reply', detail: url })
      steps.push({
        type: 'httpRequest',
        name: 'Send Email',
        config: { method: 'POST', url, body: '{"text": "{{ $json.draft }}"}' },
        why: `Sends the reply through ${url}.`,
      })
    } else if (email) {
      // An address alone is not a sending step — there is no email
      // node, and a web-call step cannot post to a bare address.
      // Report it as missing instead of inventing a send mechanism.
      missing.push(
        `An email address (${email}) was given but no sending address — add a webhook URL for your mail service and the send step can be added.`,
      )
    } else {
      missing.push(
        'No email address or sending address was given, so the send step was left out — add an email address or a webhook URL to send the reply.',
      )
    }
  }

  if (wantsSlack) {
    if (url) {
      requirements.push({ key: 'send-slack', label: 'Sends a message to Slack', detail: url })
      steps.push({
        type: 'httpRequest',
        name: 'Send to Slack',
        config: { method: 'POST', url, body: '{"text": "{{ $json.draft }}"}' },
        why: `Sends the message to Slack through ${url}.`,
      })
    } else {
      missing.push(
        'No Slack webhook URL was given, so the Slack step was left out — paste your Slack webhook URL and the step can be added.',
      )
    }
  }

  // A prompt naming no working step at all still gets a runnable flow:
  // trigger → llm → output is the default shape the maker uses.
  if (steps.length === 0) {
    requirements.push({ key: 'answer', label: 'Answers with the model' })
    steps.push({
      type: 'llm',
      name: 'Answer',
      config: { systemPrompt: 'Answer the question in plain words.' },
      why: 'Answers the question.',
    })
  }

  return { prompt: text, trigger, triggerReason, requirements, missing, steps }
}

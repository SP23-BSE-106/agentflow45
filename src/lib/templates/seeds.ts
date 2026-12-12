/**
 * Official template seeds (AF-019).
 *
 * Every seed is a full canonical WorkflowDefinition v1. Nothing here
 * is hand-waved: `tests/phase3/cases/templates.cjs` asserts every seed
 * passes `validateWorkflow` from src/lib/workflow/canonical.ts, so a
 * seed that stops validating fails the suite instead of shipping.
 *
 * Node choice is deliberate:
 * - `trigger` / `llm` / `rag` / `output` are legacy-only types — they
 *   execute through the existing string dispatcher and carry no
 *   registry config schema to satisfy.
 * - `set` is a registry type with one required `values` property
 *   (JSON object) — its executor is native to the item executor.
 * - `gmail` / `googleSheets` / `slack` are registry integration types
 *   with `operation` (enum) + `parameters` (JSON object) configs.
 *   Their credential is NOT in the template: the installer connects
 *   their own account, and install warns in plain words when they
 *   have not (see src/lib/templates/store.ts).
 */

import {
  CANONICAL_WORKFLOW_VERSION,
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowDefinition,
} from '@/lib/workflow/canonical'
import type { WorkflowEdge, WorkflowNode } from '@/lib/mongo/workflow'
import type { TemplateRecord } from './types'

const SEED_TIMESTAMP = '2026-11-28T00:00:00.000Z'

function definition(
  id: string,
  name: string,
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
): WorkflowDefinition {
  return {
    id,
    version: CANONICAL_WORKFLOW_VERSION,
    name,
    nodes,
    edges,
    settings: { ...DEFAULT_WORKFLOW_SETTINGS },
    createdAt: SEED_TIMESTAMP,
    updatedAt: SEED_TIMESTAMP,
  }
}

function node(
  id: string,
  name: string,
  type: WorkflowNode['type'],
  description: string,
  config: Record<string, unknown> = {},
): WorkflowNode {
  return { id, name, type, description, config }
}

function edge(id: string, source: string, target: string): WorkflowEdge {
  return { id, source, target }
}

function chain(ids: string[]): WorkflowEdge[] {
  return ids.slice(1).map((target, i) => edge(`e${i + 1}`, ids[i], target))
}

function seed(
  id: string,
  name: string,
  description: string,
  category: string,
  tags: string[],
  def: WorkflowDefinition,
): TemplateRecord {
  return {
    id,
    name,
    description,
    category,
    tags,
    definition: def,
    // Filled in by the store from the node registry (single source of
    // truth — never hand-declared here).
    requiredIntegrations: [],
    source: 'official',
    installs: 0,
    createdAt: new Date(SEED_TIMESTAMP),
    updatedAt: new Date(SEED_TIMESTAMP),
  }
}

export const TEMPLATE_SEEDS: TemplateRecord[] = [
  seed(
    'support-triage',
    'Support Triage',
    'Reads a customer message, searches your support documents for the answer, and drafts a grounded reply.',
    'Customer Service',
    ['support', 'triage', 'knowledge'],
    definition('support-triage', 'Support Triage', [
      node('trigger_1', 'Customer Message', 'trigger', 'Receives the customer message.'),
      node('rag_1', 'Search Support Docs', 'rag', 'Finds relevant passages in your support documents.', { topK: 3 }),
      node('llm_1', 'Draft Reply', 'llm', 'Writes a reply grounded in the retrieved passages.', {
        systemPrompt: 'Answer only from the retrieved context. If the context does not cover the question, say so plainly and hand it to a person.',
      }),
      node('output_1', 'Return Reply', 'output', 'Returns the drafted reply.'),
    ], chain(['trigger_1', 'rag_1', 'llm_1', 'output_1'])),
  ),
  seed(
    'lead-capture',
    'Lead Capture to Sheet',
    'Takes a new lead, tidies the details, and appends a row to your leads spreadsheet.',
    'Marketing',
    ['leads', 'sheets', 'crm'],
    definition('lead-capture', 'Lead Capture to Sheet', [
      node('trigger_1', 'New Lead', 'trigger', 'Receives the new lead.'),
      node('set_1', 'Tidy Lead', 'set', 'Keeps the lead fields the sheet needs.', {
        values: { name: '{{ $json.name }}', email: '{{ $json.email }}', source: 'web form' },
      }),
      node('sheets_1', 'Add Lead Row', 'googleSheets', 'Appends the lead as a row in your spreadsheet.', {
        operation: 'appendValues',
        parameters: { range: 'Leads!A1:C1', values: [['{{ $json.name }}', '{{ $json.email }}', '{{ $json.source }}']] },
      }),
      node('output_1', 'Done', 'output', 'Returns the stored lead.'),
    ], chain(['trigger_1', 'set_1', 'sheets_1', 'output_1'])),
  ),
  seed(
    'content-summary',
    'Content Summary',
    'Takes a long piece of writing and returns a short, plain summary.',
    'Productivity',
    ['summary', 'writing'],
    definition('content-summary', 'Content Summary', [
      node('trigger_1', 'Text In', 'trigger', 'Receives the text to summarise.'),
      node('llm_1', 'Summarise', 'llm', 'Writes the short summary.', {
        systemPrompt: 'Summarise the input in under 150 words, in plain language. Keep every fact from the original; add nothing.',
      }),
      node('output_1', 'Return Summary', 'output', 'Returns the summary.'),
    ], chain(['trigger_1', 'llm_1', 'output_1'])),
  ),
  seed(
    'email-digest',
    'Email Digest',
    'Reads your recent inbox messages and writes a short digest of what needs your attention.',
    'Productivity',
    ['email', 'digest', 'gmail'],
    definition('email-digest', 'Email Digest', [
      node('trigger_1', 'Start Digest', 'trigger', 'Starts the digest run.'),
      node('gmail_1', 'Recent Messages', 'gmail', 'Lists recent inbox messages.', {
        operation: 'listMessages',
        parameters: { pageSize: 5 },
      }),
      node('llm_1', 'Write Digest', 'llm', 'Turns the messages into a short digest.', {
        systemPrompt: 'Summarise the inbox messages as a short digest: what needs a reply, what is FYI, and what can wait. Do not invent messages.',
      }),
      node('output_1', 'Return Digest', 'output', 'Returns the digest.'),
    ], chain(['trigger_1', 'gmail_1', 'llm_1', 'output_1'])),
  ),
  seed(
    'data-sync',
    'Sheet Data Sync',
    'Reads rows from a spreadsheet, tidies them, and passes the clean rows on.',
    'Automation',
    ['sheets', 'sync', 'data'],
    definition('data-sync', 'Sheet Data Sync', [
      node('trigger_1', 'Start Sync', 'trigger', 'Starts the sync run.'),
      node('sheets_1', 'Read Rows', 'googleSheets', 'Reads the rows to sync.', {
        operation: 'readRange',
        parameters: { range: 'Data!A1:Z100' },
      }),
      node('set_1', 'Tidy Rows', 'set', 'Keeps the fields the next step needs.', {
        values: { rows: '{{ $json.values }}', source: 'sheet sync' },
      }),
      node('output_1', 'Return Rows', 'output', 'Returns the tidied rows.'),
    ], chain(['trigger_1', 'sheets_1', 'set_1', 'output_1'])),
  ),
  seed(
    'approval-flow',
    'Approval Flow',
    'Takes a request, works out what it is asking for, and drafts it ready for a person to approve.',
    'Automation',
    ['approval', 'requests'],
    definition('approval-flow', 'Approval Flow', [
      node('trigger_1', 'New Request', 'trigger', 'Receives the request.'),
      node('set_1', 'Stamp Request', 'set', 'Records the request text for the approver.', {
        values: { request: '{{ $json.input }}' },
      }),
      node('llm_1', 'Draft Decision', 'llm', 'Drafts a recommendation for the approver.', {
        systemPrompt: 'Summarise the request, list the facts that matter for approval, and recommend approve or reject with one reason. Never approve it yourself.',
      }),
      node('output_1', 'Return Draft', 'output', 'Returns the draft for a person to approve.'),
    ], chain(['trigger_1', 'set_1', 'llm_1', 'output_1'])),
  ),
  seed(
    'research-brief',
    'Research Brief',
    'Searches your documents for a topic and writes a short brief with what it found.',
    'Business Intelligence',
    ['research', 'brief', 'knowledge'],
    definition('research-brief', 'Research Brief', [
      node('trigger_1', 'Topic', 'trigger', 'Receives the research topic.'),
      node('rag_1', 'Search Documents', 'rag', 'Finds relevant passages in your documents.', { topK: 5 }),
      node('llm_1', 'Write Brief', 'llm', 'Writes the brief from the retrieved passages.', {
        systemPrompt: 'Write a short brief from the retrieved context only. Say plainly when the documents do not cover a point.',
      }),
      node('output_1', 'Return Brief', 'output', 'Returns the brief.'),
    ], chain(['trigger_1', 'rag_1', 'llm_1', 'output_1'])),
  ),
  seed(
    'social-digest',
    'Channel Digest',
    'Reads recent messages from a Slack channel and writes a short digest of what happened.',
    'Growth',
    ['slack', 'digest', 'team'],
    definition('social-digest', 'Channel Digest', [
      node('trigger_1', 'Start Digest', 'trigger', 'Starts the digest run.'),
      node('slack_1', 'Recent Messages', 'slack', 'Lists recent channel messages.', {
        operation: 'listMessages',
        parameters: { channel: 'general' },
      }),
      node('llm_1', 'Write Digest', 'llm', 'Turns the messages into a short digest.', {
        systemPrompt: 'Summarise the channel messages as a short digest: decisions made, questions still open, and anything urgent. Do not invent messages.',
      }),
      node('output_1', 'Return Digest', 'output', 'Returns the digest.'),
    ], chain(['trigger_1', 'slack_1', 'llm_1', 'output_1'])),
  ),
  seed(
    'code-review',
    'Code Review',
    'Reads a code change, reviews it for problems, and writes the findings as a short summary.',
    'Developer Tools',
    ['code', 'review'],
    definition('code-review', 'Code Review', [
      node('trigger_1', 'Code Change', 'trigger', 'Receives the code change to review.'),
      node('llm_1', 'Review Code', 'llm', 'Reviews the change for bugs and security problems.', {
        systemPrompt: 'Review the code change. List real bugs and security problems with the exact lines. Say nothing you cannot point at.',
      }),
      node('llm_2', 'Summarise Findings', 'llm', 'Turns the review into a short summary.', {
        systemPrompt: 'Summarise the review in under 150 words: the worst problem first, then the rest. Keep every fact; add nothing.',
      }),
      node('output_1', 'Return Summary', 'output', 'Returns the review summary.'),
    ], chain(['trigger_1', 'llm_1', 'llm_2', 'output_1'])),
  ),
  seed(
    'text-shaper',
    'Text Shaper',
    'Takes incoming text, shapes it into a clean field, and passes it on. The smallest runnable template — used by the install-and-run test.',
    'Productivity',
    ['text', 'transform'],
    definition('text-shaper', 'Text Shaper', [
      node('trigger_1', 'Text In', 'trigger', 'Receives the text.'),
      node('set_1', 'Shape Text', 'set', 'Copies the text into a clean field.', {
        values: { shaped: '{{ $json.input }}' },
      }),
      node('output_1', 'Return Text', 'output', 'Returns the shaped text.'),
    ], chain(['trigger_1', 'set_1', 'output_1'])),
  ),
]

export function findSeedTemplate(id: string): TemplateRecord | undefined {
  return TEMPLATE_SEEDS.find((t) => t.id === id)
}

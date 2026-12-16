import type { WorkflowGraph } from '@/lib/mongo/workflow'
import { buildSupportWorkflow } from './generate'

/**
 * Curated starting shapes for generated agents. Keeping these as concrete
 * graphs (instead of only asking the LLM for JSON) gives the generator a
 * template to adapt and makes the result deterministic enough to validate.
 */
export const WORKFLOW_TEMPLATES: Array<{
  id: string
  name: string
  description: string
  keywords: string[]
  graph: WorkflowGraph
}> = [
  {
    id: 'faq-knowledge',
    name: 'Knowledge Assistant',
    description: 'Answers questions from uploaded documents.',
    keywords: ['pdf', 'doc', 'knowledge', 'faq', 'search', 'policy', 'manual'],
    graph: {
      nodes: [
        { id: 'trigger_1', name: 'User Question', type: 'trigger', description: 'Receives the user question.', config: {} },
        { id: 'rag_1', name: 'Retrieve Context', type: 'rag', description: 'Finds relevant document chunks.', config: { topK: 3 } },
        { id: 'llm_1', name: 'Answer Writer', type: 'llm', description: 'Writes a grounded answer.', config: { systemPrompt: 'Answer only from retrieved context.' } },
        { id: 'output_1', name: 'Return Answer', type: 'output', description: 'Returns the final answer.', config: {} },
      ],
      edges: [
        { id: 'e1', source: 'trigger_1', target: 'rag_1' },
        { id: 'e2', source: 'rag_1', target: 'llm_1' },
        { id: 'e3', source: 'llm_1', target: 'output_1' },
      ],
    },
  },
  // Support workflow (D6, Job 2): the full 10-node support shape —
  // greet → suggest → classify → condition chain → rag → answer, with
  // a clarify branch for route D. The old graph had no RAG and no
  // routing at all (trigger → classify-llm → output). It still ships
  // no api node (A5): a notification step comes back only when the
  // user gives a real URL. The agent's persona comes from
  // derivePersona(template description + user prompt) in the generate
  // handler, not from this graph.
  {
    id: 'support-email',
    name: 'Support Notifier',
    description: 'Greets, classifies and answers support questions from your documents.',
    keywords: ['support', 'ticket', 'customer', 'helpdesk'],
    graph: buildSupportWorkflow(),
  },
  // Sample shapes (2026-12-16): the practice fallback must differ per
  // request — one canned workflow for every prompt reads as broken.
  {
    id: 'email-summary',
    name: 'Email Summariser',
    description: 'Summarises an email and drafts a reply.',
    keywords: ['email', 'inbox', 'mail', 'summarise', 'summarize', 'reply'],
    graph: {
      nodes: [
        { id: 'trigger_1', name: 'Email Received', type: 'trigger', description: 'Receives the email text.', config: {} },
        { id: 'llm_1', name: 'Summarise Email', type: 'llm', description: 'Summarises the email in plain words.', config: { systemPrompt: 'Summarise the email: sender, request, deadline.' } },
        { id: 'llm_2', name: 'Draft Reply', type: 'llm', description: 'Drafts a polite reply.', config: { systemPrompt: 'Draft a short polite reply to the email.' } },
        { id: 'output_1', name: 'Return Summary', type: 'output', description: 'Returns the summary and draft.', config: {} },
      ],
      edges: [
        { id: 'e1', source: 'trigger_1', target: 'llm_1' },
        { id: 'e2', source: 'llm_1', target: 'llm_2' },
        { id: 'e3', source: 'llm_2', target: 'output_1' },
      ],
    },
  },
  {
    id: 'research-writer',
    name: 'Research Writer',
    description: 'Plans, researches from notes and writes a piece.',
    keywords: ['research', 'write', 'article', 'blog', 'essay', 'report', 'content'],
    graph: {
      nodes: [
        { id: 'trigger_1', name: 'Topic Given', type: 'trigger', description: 'Receives the topic.', config: {} },
        { id: 'llm_1', name: 'Plan Outline', type: 'llm', description: 'Plans the outline.', config: { systemPrompt: 'Plan a short outline for the topic.' } },
        { id: 'llm_2', name: 'Write Draft', type: 'llm', description: 'Writes the draft.', config: { systemPrompt: 'Write the draft following the outline.' } },
        { id: 'llm_3', name: 'Polish Draft', type: 'llm', description: 'Polishes the draft.', config: { systemPrompt: 'Polish the draft for clarity.' } },
        { id: 'output_1', name: 'Return Draft', type: 'output', description: 'Returns the finished draft.', config: {} },
      ],
      edges: [
        { id: 'e1', source: 'trigger_1', target: 'llm_1' },
        { id: 'e2', source: 'llm_1', target: 'llm_2' },
        { id: 'e3', source: 'llm_2', target: 'llm_3' },
        { id: 'e4', source: 'llm_3', target: 'output_1' },
      ],
    },
  },
  {
    id: 'chat-assistant',
    name: 'Chat Assistant',
    description: 'A simple conversational helper.',
    keywords: ['chat', 'talk', 'greet', 'assistant', 'helper'],
    graph: {
      nodes: [
        { id: 'trigger_1', name: 'Message Received', type: 'trigger', description: 'Receives the message.', config: {} },
        { id: 'llm_1', name: 'Reply', type: 'llm', description: 'Writes the reply.', config: { systemPrompt: 'Reply helpfully in plain words.' } },
        { id: 'output_1', name: 'Return Reply', type: 'output', description: 'Returns the reply.', config: {} },
      ],
      edges: [
        { id: 'e1', source: 'trigger_1', target: 'llm_1' },
        { id: 'e2', source: 'llm_1', target: 'output_1' },
      ],
    },
  },
]

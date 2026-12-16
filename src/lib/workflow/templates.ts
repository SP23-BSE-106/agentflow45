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
    keywords: ['email', 'notify', 'send', 'support', 'ticket', 'help'],
    graph: buildSupportWorkflow(),
  },
]

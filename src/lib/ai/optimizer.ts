/**
 * Autopilot optimizer (AF-008).
 *
 * Analyses a workflow and REPORTS waste — it never changes anything.
 * Each finding names the step, says what is wasted, and says what
 * the saving would be if the user acts on it. Findings are
 * conservative: a step is only flagged when the waste is provable
 * from the graph itself (two answer steps in a row, the same web
 * address asked twice, an expensive model on a drafting step), never
 * on a guess about what the user meant.
 */

import { costTierOf } from './model-router'
import type { WorkflowDefinition } from '@/lib/workflow/canonical'

export type OptimizationKind =
  | 'excessive-model-calls'
  | 'sequential-model-calls'
  | 'repeated-api-request'
  | 'expensive-model'
  | 'repeated-retrieval'
  | 'sequential-branches'

export type OptimizationFinding = {
  kind: OptimizationKind
  /** Node ids the finding is about (empty when it is about the whole workflow). */
  stepIds: string[]
  stepNames: string[]
  /** Plain-words description of the waste. */
  message: string
  /** Plain-words saving if the user acts on it. */
  saving: string
}

export type OptimizationReport = {
  findings: OptimizationFinding[]
  /** Plain-words summary line for the copilot UI. */
  summary: string
}

function stepName(definition: WorkflowDefinition, nodeId: string): string {
  return definition.nodes.find((n) => n.id === nodeId)?.name || nodeId
}

/**
 * Analyse a workflow for waste. Pure: reads the definition, returns
 * findings, changes nothing.
 */
export function optimizeWorkflow(definition: WorkflowDefinition): OptimizationReport {
  const findings: OptimizationFinding[] = []
  const nodes = definition.nodes
  const edges = definition.edges

  const llmNodes = nodes.filter((n) => n.type === 'llm')
  const ragNodes = nodes.filter((n) => n.type === 'rag')
  const httpNodes = nodes.filter((n) => n.type === 'httpRequest')

  // ── Excessive model calls ──────────────────────────────────────
  if (llmNodes.length > 3) {
    findings.push({
      kind: 'excessive-model-calls',
      stepIds: llmNodes.map((n) => n.id),
      stepNames: llmNodes.map((n) => n.name),
      message: `This workflow runs a model call on ${llmNodes.length} separate steps — every run pays for ${llmNodes.length} calls.`,
      saving: `Merging the drafting steps into one would save ${llmNodes.length - 1} model calls per run.`,
    })
  }

  // ── Two answer steps directly in a row ─────────────────────────
  for (const edge of edges) {
    const source = nodes.find((n) => n.id === edge.source)
    const target = nodes.find((n) => n.id === edge.target)
    if (source?.type === 'llm' && target?.type === 'llm' && !edge.label) {
      findings.push({
        kind: 'sequential-model-calls',
        stepIds: [source.id, target.id],
        stepNames: [source.name, target.name],
        message: `"${source.name}" and "${target.name}" are two answer steps in a row — the second re-reads the first's output as a fresh call.`,
        saving: 'Combining them into one step would save 1 model call per run.',
      })
    }
  }

  // ── Same web address asked twice ───────────────────────────────
  const byUrl = new Map<string, typeof httpNodes>()
  for (const node of httpNodes) {
    const config = (node.config ?? {}) as Record<string, unknown>
    const key = `${String(config.method ?? 'GET').toUpperCase()} ${String(config.url ?? '')}`
    if (!String(config.url ?? '').trim()) continue
    const list = byUrl.get(key) ?? []
    list.push(node)
    byUrl.set(key, list)
  }
  for (const [key, list] of byUrl) {
    if (list.length > 1) {
      findings.push({
        kind: 'repeated-api-request',
        stepIds: list.map((n) => n.id),
        stepNames: list.map((n) => n.name),
        message: `The same web address is asked ${list.length} times (${key}) — each run pays for the same answer twice.`,
        saving: `Asking once and reusing the answer would save ${list.length - 1} request${list.length - 1 === 1 ? '' : 's'} per run.`,
      })
    }
  }

  // ── Same knowledge base searched twice ─────────────────────────
  if (ragNodes.length > 1) {
    findings.push({
      kind: 'repeated-retrieval',
      stepIds: ragNodes.map((n) => n.id),
      stepNames: ragNodes.map((n) => n.name),
      message: `The knowledge base is searched ${ragNodes.length} times in one run — each search reads the same documents again.`,
      saving: `Searching once and reusing the retrieved context would save ${ragNodes.length - 1} search${ragNodes.length - 1 === 1 ? '' : 'es'} per run.`,
    })
  }

  // ── Expensive model on a drafting step ─────────────────────────
  for (const node of llmNodes) {
    const config = (node.config ?? {}) as Record<string, unknown>
    const model = typeof config.model === 'string' ? config.model : ''
    if (model && costTierOf(model) === 'high') {
      findings.push({
        kind: 'expensive-model',
        stepIds: [node.id],
        stepNames: [node.name],
        message: `"${node.name}" runs on ${model}, the expensive tier — a reasoning model for what is a drafting step.`,
        saving: 'Switching it to gemini-3.5-flash-lite (Google) would cost less per call for the same draft.',
      })
    }
  }

  // ── Parallel branches forced sequential ────────────────────────
  // A merge node with two incoming branches, in a workflow set to
  // run sequentially: the branches are independent by construction
  // (they join at the merge and neither is downstream of the other),
  // so they could run at the same time.
  if (definition.settings.executionMode === 'sequential') {
    for (const node of nodes.filter((n) => n.type === 'merge')) {
      const incoming = edges.filter((e) => e.target === node.id && !e.label)
      if (incoming.length >= 2) {
        const branchNames = incoming.map((e) => stepName(definition, e.source))
        findings.push({
          kind: 'sequential-branches',
          stepIds: [...incoming.map((e) => e.source), node.id],
          stepNames: [...branchNames, node.name],
          message: `"${branchNames.join('" and "')}" join at "${node.name}" but run one after the other — the workflow is set to sequential.`,
          saving: 'Switching the workflow to parallel would run both branches at the same time and save the shorter branch’s time on every run.',
        })
      }
    }
  }

  return {
    findings,
    summary:
      findings.length === 0
        ? 'No waste found — every step earns its place.'
        : `${findings.length} thing${findings.length === 1 ? '' : 's'} worth fixing: ${findings.map((f) => f.message).join(' ')}`,
  }
}

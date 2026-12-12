/**
 * Shared types for the app node executors used by the item executor.
 * Each executor is a small pure-ish function: config + input items in,
 * output items (optionally on named outputs) out. No executor touches
 * MongoDB or the network directly except `http` (SSRF-guarded fetch) and
 * `executeWorkflow` (via the runner seam on the context).
 */

import type { WorkflowItem } from '@/lib/nodes/items'
import type { WorkflowNode } from '@/lib/mongo/workflow'
import type { Agent } from '@/lib/mongo/agent'
import type { AgentKey } from '@/lib/llm'
import { makeScope, type ExpressionScope } from '@/lib/expression/engine'

export type ExecutorContext = {
  userId: string
  workflowId?: string
  workflowName?: string
  vars: Record<string, unknown>
  /** Decrypted credential fields, by credential id. */
  credentials?: Map<string, Record<string, unknown>>
  /** First-item json of every node that has already run, by node name. */
  nodeOutputs: Record<string, { json: Record<string, unknown> }>
  /**
   * Sub-workflow runner seam. The default (wired by the item executor)
   * runs the named workflow's deployed graph for real via `runWorkflow`;
   * tests may supply their own.
   */
  runSubWorkflow?: (workflowId: string, inputItems: WorkflowItem[]) => Promise<WorkflowItem[]>
  /**
   * AF-005 (M4): run-key context, threaded by the item executor from
   * its own run context. Only the 'ask' executor reads these (it
   * delegates to runWorkflowNode, which needs the run's key chain and
   * the run id to record the question + reply); every other executor
   * ignores them. All optional — a hand-built context without them
   * behaves exactly as before.
   */
  /** The agent running this graph (for ask: the asking agent). */
  agent?: Agent | null
  /** A caller-decrypted key saved on the agent, tried before shared keys. */
  agentKey?: AgentKey
  /** Ordered candidate keys for this run (caller BYOK > agent-saved > stored). */
  agentKeys?: AgentKey[]
  /** Run-scoped dead-key set (401/402 candidates are skipped at later nodes). */
  deadKeys?: Set<string>
  /** The workflow run id (executionId) — an ask node records under it. */
  executionId?: string
}

export type ExecutorWait = {
  resumeAt: Date
  resumeKind: 'time' | 'webhook' | 'form'
}

export type ExecutorResult = {
  /** Items on the default ('main') output. */
  items: WorkflowItem[]
  /** Named outputs (e.g. If true/false, Switch cases). Overrides `items` for those names. */
  outputs?: Record<string, WorkflowItem[]>
  /** Split In Batches remainder: the executor re-runs this node with these. */
  loopItems?: WorkflowItem[]
  /** Wait node: pause the run until this resume point. */
  wait?: ExecutorWait
  /**
   * AF-005 (M4): the dispatcher's one-line summary for this node (e.g.
   * an ask node naming the teammate that replied). The item executor
   * carries it into the stored step, the same way it carries the
   * legacy delegation's summary; executors that have nothing to say
   * leave it absent.
   */
  summary?: string
}

export type NodeExecutor = (args: {
  node: WorkflowNode
  config: Record<string, unknown>
  items: WorkflowItem[]
  ctx: ExecutorContext
}) => Promise<ExecutorResult>

function configString(config: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = config[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

export function configNumber(config: Record<string, unknown>, key: string, fallback: number): number
export function configNumber(config: Record<string, unknown>, key: string): number | undefined
export function configNumber(
  config: Record<string, unknown>,
  key: string,
  fallback?: number,
): number | undefined {
  const n = Number(config[key])
  return Number.isFinite(n) ? n : fallback
}

/**
 * The field's value at a `$json` path (leading `json.` optional).
 * One home for the if/switch copies (dedup M-2, C3 F16): the field is
 * normalised here, so callers pass the config value as written.
 */
export function fieldValue(item: WorkflowItem, field: string): unknown {
  const parts = field.replace(/^json\./, '').split('.').filter(Boolean)
  let current: unknown = item.json
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

export { configString }

/**
 * Build the {{ }} expression scope for one item, from the executor
 * context. One function, so every executor sees the same $json / $node /
 * $input / $binary / $workflow / $vars / $now / $today. $today is the start
 * of the day; $binary carries only mimeType/fileName, never bytes. The
 * engine itself lives in src/lib/expression/engine.ts (Lane F).
 */
export function buildItemScope(item: WorkflowItem, items: WorkflowItem[], ctx: ExecutorContext): ExpressionScope {
  const binary: Record<string, unknown> = {}
  if (item.binary) {
    for (const [key, entry] of Object.entries(item.binary)) {
      binary[key] = { mimeType: entry.mimeType, fileName: entry.fileName }
    }
  }
  return makeScope({
    json: item.json,
    node: ctx.nodeOutputs,
    input: { all: items.map((i) => i.json), first: items[0]?.json, last: items[items.length - 1]?.json },
    binary,
    workflow: { id: ctx.workflowId ?? '', name: ctx.workflowName ?? '' },
    vars: ctx.vars,
  })
}

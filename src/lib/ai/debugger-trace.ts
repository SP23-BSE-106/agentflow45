/**
 * Debugger trace building (AF-010).
 *
 * The AF-008 debugger analyses a caller-supplied trace. This module
 * builds that trace from the records a real run leaves behind — the
 * AF-014 checkpoints (`run_checkpoints`), the run's stored steps
 * (`workflow_runs.steps`), or the run's task rows (`agent_tasks`,
 * which is what GET /api/runs/:id returns) — plus the timeline the
 * Debug tab renders and the regression check that says whether a
 * fix actually fixed the run.
 *
 * Pure module: no I/O, no model calls, no database. The caller loads
 * the records (however it can) and hands them in; the store types
 * below are imported as types only, so nothing here touches Mongo.
 * Checkpoints win when present (they carry before/after pairs with
 * timestamps and the step's recorded input); steps next; tasks last.
 */

import { asDurationMs } from '@/lib/format'
import type { RunCheckpoint } from '@/lib/execution/checkpoints'
import type { StoredStep } from '@/lib/mongo/workflowRun'
import type { AgentTask } from '@/lib/mongo/agentTasks'
import type { WorkflowDefinition } from '@/lib/workflow/canonical'
import { analyseFailure, type DebuggerAnalysis, type ExecutionTraceStep } from './debugger'

export type TraceSource = 'checkpoints' | 'steps' | 'tasks'

export type TimelineEntry = {
  index: number
  nodeId: string
  nodeName?: string
  nodeType?: string
  status: ExecutionTraceStep['status']
  durationMs?: number
  error?: string
  /** True for the first failed step — the one the debugger blames. */
  isFailing: boolean
}

export type RunTimeline = {
  steps: TimelineEntry[]
  totalDurationMs: number
  failedStepId: string | null
  succeeded: number
  failed: number
  waiting: number
}

export type DebugRunResult =
  | { ok: false; error: string }
  | {
      ok: true
      source: TraceSource
      trace: ExecutionTraceStep[]
      timeline: RunTimeline
      analysis: DebuggerAnalysis
    }

export type RegressionCheck = {
  fixed: boolean
  /** The failing step's status in the new trace: success / failed / waiting / not-run. */
  status: 'success' | 'failed' | 'waiting' | 'not-run'
  explanation: string
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

function shortText(value: unknown, max = 200): string | undefined {
  if (typeof value === 'string') {
    const text = value.trim()
    return text ? text.slice(0, max) : undefined
  }
  if (value !== undefined && value !== null && typeof value === 'object') {
    try {
      const text = JSON.stringify(value)
      return text ? text.slice(0, max) : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function definitionNode(definition: WorkflowDefinition | undefined, nodeId: string, nodeName?: string) {
  if (!definition) return undefined
  return (
    definition.nodes.find((n) => n.id === nodeId) ??
    (nodeName ? definition.nodes.find((n) => n.name === nodeName) : undefined)
  )
}

function withConfig(
  step: ExecutionTraceStep,
  definition: WorkflowDefinition | undefined,
): ExecutionTraceStep {
  const node = definitionNode(definition, step.nodeId, step.nodeName)
  if (!node) return step
  return {
    ...step,
    nodeType: step.nodeType ?? (node.type as string | undefined),
    config: step.config ?? (node.config as Record<string, unknown> | undefined),
  }
}

/**
 * Build a trace from AF-014 checkpoints. One trace step per node, in
 * first-seen order; the LATEST attempt's before/after pair decides
 * the status and the duration (after.createdAt − before.createdAt).
 * A node with a before row and no after row is still waiting — the
 * worker died mid-step. The after row's summary is the step's input
 * for the debugger to show.
 */
export function buildTraceFromCheckpoints(
  checkpoints: ReadonlyArray<RunCheckpoint>,
  definition?: WorkflowDefinition,
): ExecutionTraceStep[] {
  const order: string[] = []
  const byNode = new Map<string, RunCheckpoint[]>()
  for (const row of checkpoints ?? []) {
    if (!row || typeof row.nodeId !== 'string') continue
    if (!byNode.has(row.nodeId)) {
      byNode.set(row.nodeId, [])
      order.push(row.nodeId)
    }
    byNode.get(row.nodeId)!.push(row)
  }
  return order.map((nodeId) => {
    const rows = byNode.get(nodeId)!
    const befores = rows.filter((r) => r.phase === 'before')
    const afters = rows.filter((r) => r.phase === 'after')
    const before = befores[befores.length - 1]
    const after = afters[afters.length - 1]
    const beforeAt = before ? asDate(before.createdAt) : null
    const afterAt = after ? asDate(after.createdAt) : null
    const status: ExecutionTraceStep['status'] = after
      ? after.status === 'ok'
        ? 'success'
        : after.status === 'failed'
          ? 'failed'
          : 'skipped'
      : 'waiting'
    const step: ExecutionTraceStep = {
      nodeId,
      nodeName: (after ?? before)?.nodeName,
      status,
      ...(after?.error ? { error: after.error } : {}),
      ...(beforeAt && afterAt ? { durationMs: Math.max(0, afterAt.getTime() - beforeAt.getTime()) } : {}),
      ...(after?.summary ? { input: after.summary } : {}),
    }
    return withConfig(step, definition)
  })
}

/** Build a trace from the run's stored steps (`workflow_runs.steps`). */
export function buildTraceFromSteps(
  steps: ReadonlyArray<StoredStep>,
  definition?: WorkflowDefinition,
): ExecutionTraceStep[] {
  return (steps ?? [])
    .filter((s) => s && typeof s.nodeId === 'string')
    .map((s) => {
      const step: ExecutionTraceStep = {
        nodeId: s.nodeId,
        nodeName: s.name,
        nodeType: s.type,
        status: s.status === 'ok' ? 'success' : s.status === 'failed' ? 'failed' : 'skipped',
        ...(s.error ? { error: s.error } : {}),
        ...(asDurationMs(s.durationMs) !== undefined ? { durationMs: asDurationMs(s.durationMs) } : {}),
        ...(s.summary ? { input: s.summary.slice(0, 200) } : {}),
      }
      return withConfig(step, definition)
    })
}

/**
 * Build a trace from the run's task rows — the shape GET
 * /api/runs/:id returns. Tasks carry no node id, so the definition
 * node is matched by title (task rows are created with
 * `title: node.name`); unmatched tasks keep their task id as the
 * node id. A running / pending / retrying task is still waiting —
 * it has not finished either way.
 */
export function buildTraceFromTasks(
  tasks: ReadonlyArray<AgentTask>,
  definition?: WorkflowDefinition,
): ExecutionTraceStep[] {
  return (tasks ?? [])
    .filter((t) => t && typeof t.title === 'string')
    .map((t) => {
      const node = definition?.nodes.find((n) => n.name === t.title)
      const startedAt = asDate(t.startedAt)
      const completedAt = asDate(t.completedAt)
      const status: ExecutionTraceStep['status'] =
        t.status === 'completed'
          ? 'success'
          : t.status === 'failed'
            ? 'failed'
            : t.status === 'cancelled'
              ? 'skipped'
              : 'waiting'
      const step: ExecutionTraceStep = {
        nodeId: node?.id ?? String(t._id ?? t.title),
        nodeName: t.title,
        nodeType: node?.type as string | undefined,
        status,
        ...(t.error ? { error: t.error } : {}),
        ...(startedAt && completedAt
          ? { durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()) }
          : {}),
        ...(shortText(t.input) ? { input: shortText(t.input) } : {}),
        ...(node ? { config: node.config as Record<string, unknown> | undefined } : {}),
      }
      return step
    })
}

/** The timeline the Debug tab renders: steps in order, durations, status per step. */
export function buildRunTimeline(trace: ReadonlyArray<ExecutionTraceStep>): RunTimeline {
  const failing = trace.find((s) => s.status === 'failed')
  const steps: TimelineEntry[] = trace.map((s, index) => ({
    index,
    nodeId: s.nodeId,
    nodeName: s.nodeName,
    nodeType: s.nodeType,
    status: s.status,
    ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
    ...(s.error ? { error: s.error } : {}),
    isFailing: failing !== undefined && s.nodeId === failing.nodeId && s.status === 'failed',
  }))
  return {
    steps,
    totalDurationMs: trace.reduce((total, s) => total + (s.durationMs ?? 0), 0),
    failedStepId: failing?.nodeId ?? null,
    succeeded: trace.filter((s) => s.status === 'success').length,
    failed: trace.filter((s) => s.status === 'failed').length,
    waiting: trace.filter((s) => s.status === 'waiting').length,
  }
}

/**
 * Debug a whole run from its records. Checkpoints win when present,
 * then stored steps, then task rows. Returns the trace, the timeline
 * and the analysis — or a plain-words error when there is nothing to
 * debug (no records at all, or no failed step).
 */
export function debugRun(input: {
  checkpoints?: ReadonlyArray<RunCheckpoint>
  steps?: ReadonlyArray<StoredStep>
  tasks?: ReadonlyArray<AgentTask>
  definition?: WorkflowDefinition
}): DebugRunResult {
  const { checkpoints, steps, tasks, definition } = input
  let trace: ExecutionTraceStep[] = []
  let source: TraceSource | null = null
  if (checkpoints && checkpoints.length > 0) {
    trace = buildTraceFromCheckpoints(checkpoints, definition)
    source = 'checkpoints'
  } else if (steps && steps.length > 0) {
    trace = buildTraceFromSteps(steps, definition)
    source = 'steps'
  } else if (tasks && tasks.length > 0) {
    trace = buildTraceFromTasks(tasks, definition)
    source = 'tasks'
  }
  if (!source || trace.length === 0) {
    return {
      ok: false,
      error: 'There is no run record to debug — give me the run’s checkpoints, steps or tasks.',
    }
  }
  const analysis = analyseFailure(trace, definition)
  if (!analysis.ok) {
    return { ok: false, error: analysis.error }
  }
  return { ok: true, source, trace, timeline: buildRunTimeline(trace), analysis }
}

/**
 * Regression check: after a fix is applied and the run is re-run
 * from its checkpoint, did the step that used to fail pass now?
 * Compares the new trace against the old failing step — it never
 * claims a fix worked from the old trace alone.
 */
export function checkRegression(
  beforeTrace: ReadonlyArray<ExecutionTraceStep>,
  afterTrace: ReadonlyArray<ExecutionTraceStep>,
  failingNodeId: string,
): RegressionCheck {
  const before = beforeTrace.find((s) => s.nodeId === failingNodeId)
  const name = before?.nodeName || failingNodeId
  const after = afterTrace.find((s) => s.nodeId === failingNodeId)
  if (!after) {
    return {
      fixed: false,
      status: 'not-run',
      explanation: `The "${name}" step has not run again yet — re-run the run from its checkpoint and check again.`,
    }
  }
  if (after.status === 'success') {
    return {
      fixed: true,
      status: 'success',
      explanation: `Fixed — the "${name}" step passes now${after.durationMs !== undefined ? ` (${Math.round(after.durationMs / 100) / 10} s)` : ''}.`,
    }
  }
  if (after.status === 'failed') {
    return {
      fixed: false,
      status: 'failed',
      explanation: `Still failing — the "${name}" step failed again${after.error ? `: ${after.error}` : '.'}`,
    }
  }
  return {
    fixed: false,
    status: 'waiting',
    explanation: `The "${name}" step has not finished yet — it is still ${after.status}.`,
  }
}

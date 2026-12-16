/**
 * AF-010 debugger — trace building from real run records.
 *
 * Fixed behaviour under test:
 * - A trace is built from AF-014 checkpoints (before/after pairs give
 *   durations; a before-only node is still waiting; the after row's
 *   summary is the step's input), from stored steps, or from task rows
 *   (what GET /api/runs/:id returns — matched to the definition by
 *   title, since tasks carry no node id). Checkpoints win when present.
 * - debugRun analyses the built trace: it names the failing step, its
 *   config, its input, its error and the step before it.
 * - The timeline lists the steps in order with durations and status,
 *   and flags the failing step. The regression check says whether the
 *   step that used to fail passes now — never from the old trace alone.
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const {
  buildTraceFromCheckpoints,
  buildTraceFromSteps,
  buildTraceFromTasks,
  buildRunTimeline,
  debugRun,
  checkRegression,
} = require('@/lib/ai/debugger-trace')

function definition() {
  return {
    id: 'wf_dbg',
    version: 1,
    name: 'Debug Fixture',
    nodes: [
      { id: 't', name: 'Start', type: 'webhook', description: '', config: {} },
      { id: 'h1', name: 'Call API', type: 'httpRequest', description: '', config: { method: 'POST', url: 'https://example.com/hook' } },
      { id: 'w1', name: 'Wait a While', type: 'wait', description: '', config: { resumeKind: 'time', amount: 1, unit: 'minutes' } },
      { id: 'o', name: 'Return Answer', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'h1' },
      { id: 'e2', source: 'h1', target: 'w1' },
      { id: 'e3', source: 'w1', target: 'o' },
    ],
    settings: { timeoutMs: 60000, maxRetries: 1, executionMode: 'sequential' },
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  }
}

function checkpoints() {
  const at = (seconds) => new Date(Date.UTC(2026, 10, 28, 8, 0, seconds))
  return [
    { runId: 'r1', userId: 'u1', nodeId: 't', nodeName: 'Start', phase: 'before', status: 'started', attempt: 1, idempotencyKey: 'k-t', createdAt: at(0) },
    { runId: 'r1', userId: 'u1', nodeId: 't', nodeName: 'Start', phase: 'after', status: 'ok', attempt: 1, idempotencyKey: 'k-t', summary: 'webhook received', createdAt: at(2) },
    { runId: 'r1', userId: 'u1', nodeId: 'h1', nodeName: 'Call API', phase: 'before', status: 'started', attempt: 1, idempotencyKey: 'k-h1', createdAt: at(2) },
    { runId: 'r1', userId: 'u1', nodeId: 'h1', nodeName: 'Call API', phase: 'after', status: 'failed', attempt: 1, idempotencyKey: 'k-h1', error: 'Request timed out after 30 seconds', summary: 'POST https://example.com/hook', createdAt: at(32) },
    { runId: 'r1', userId: 'u1', nodeId: 'w1', nodeName: 'Wait a While', phase: 'before', status: 'started', attempt: 1, idempotencyKey: 'k-w1', createdAt: at(32) },
  ]
}

test('debugger trace: checkpoints become a trace with durations, error, input and config', () => {
  const trace = buildTraceFromCheckpoints(checkpoints(), definition())
  assert.strictEqual(trace.length, 3, 'one trace step per node seen')
  assert.strictEqual(trace[0].nodeId, 't')
  assert.strictEqual(trace[0].status, 'success')
  assert.strictEqual(trace[0].durationMs, 2000, 'before/after pair gives the duration')
  assert.strictEqual(trace[1].nodeId, 'h1')
  assert.strictEqual(trace[1].status, 'failed')
  assert.strictEqual(trace[1].error, 'Request timed out after 30 seconds')
  assert.strictEqual(trace[1].durationMs, 30000)
  assert.strictEqual(trace[1].input, 'POST https://example.com/hook', 'the after row’s summary is the step’s input')
  assert.strictEqual(trace[1].config.method, 'POST', 'the definition’s config rides on the step')
  assert.strictEqual(trace[1].config.url, 'https://example.com/hook')
  assert.strictEqual(trace[2].status, 'waiting', 'a before-only node is still waiting — the worker died mid-step')
  assert.strictEqual(trace[2].durationMs, undefined, 'no after row means no duration')
})

test('debugger trace: stored steps and task rows map to the same trace shape', () => {
  const fromSteps = buildTraceFromSteps(
    [
      { nodeId: 't', name: 'Start', type: 'webhook', status: 'ok', summary: 'go', durationMs: 120 },
      { nodeId: 'h1', name: 'Call API', type: 'httpRequest', status: 'failed', summary: 'POST …', durationMs: 5000, error: '401 Unauthorized — invalid API key' },
    ],
    definition(),
  )
  assert.strictEqual(fromSteps.length, 2)
  assert.strictEqual(fromSteps[0].status, 'success')
  assert.strictEqual(fromSteps[1].status, 'failed')
  assert.strictEqual(fromSteps[1].durationMs, 5000)
  assert.strictEqual(fromSteps[1].config.url, 'https://example.com/hook')

  // Task rows (GET /api/runs/:id) carry no node id — the definition
  // node is matched by title, and durations come from started/completed.
  const fromTasks = buildTraceFromTasks(
    [
      { _id: 'task-1', userId: 'u1', workflowRunId: 'r1', agentId: 'a1', title: 'Start', description: '', status: 'completed', dependsOnTaskIds: [], retryCount: 0, maxRetries: 1, startedAt: new Date(Date.UTC(2026, 10, 28, 8, 0, 0)), completedAt: new Date(Date.UTC(2026, 10, 28, 8, 0, 1)), createdAt: new Date() },
      { _id: 'task-2', userId: 'u1', workflowRunId: 'r1', agentId: 'a1', title: 'Call API', description: '', status: 'failed', dependsOnTaskIds: [], retryCount: 0, maxRetries: 1, error: '429 Too Many Requests', startedAt: new Date(Date.UTC(2026, 10, 28, 8, 0, 1)), completedAt: new Date(Date.UTC(2026, 10, 28, 8, 0, 4)), createdAt: new Date() },
      { _id: 'task-3', userId: 'u1', workflowRunId: 'r1', agentId: 'a1', title: 'Wait a While', description: '', status: 'running', dependsOnTaskIds: [], retryCount: 0, maxRetries: 1, createdAt: new Date() },
    ],
    definition(),
  )
  assert.strictEqual(fromTasks.length, 3)
  assert.strictEqual(fromTasks[0].nodeId, 't', 'matched to the definition node by title')
  assert.strictEqual(fromTasks[0].durationMs, 1000)
  assert.strictEqual(fromTasks[1].nodeId, 'h1')
  assert.strictEqual(fromTasks[1].status, 'failed')
  assert.strictEqual(fromTasks[1].error, '429 Too Many Requests')
  assert.strictEqual(fromTasks[2].status, 'waiting', 'a running task has not finished either way')
})

test('debugger trace: debugRun prefers checkpoints, names the failing step and the step before it', () => {
  const steps = [
    { nodeId: 't', name: 'Start', type: 'webhook', status: 'ok', summary: 'go', durationMs: 100 },
    { nodeId: 'h1', name: 'Call API', type: 'httpRequest', status: 'failed', summary: 'POST …', durationMs: 30000, error: 'Request timed out after 30 seconds' },
  ]
  const result = debugRun({ checkpoints: checkpoints(), steps, definition: definition() })
  assert.strictEqual(result.ok, true, result.ok ? '' : result.error)
  assert.strictEqual(result.source, 'checkpoints', 'checkpoints win when present')
  assert.strictEqual(result.analysis.ok, true)
  assert.strictEqual(result.analysis.classification, 'timeout')
  assert.strictEqual(result.analysis.failingStep.nodeId, 'h1')
  assert.strictEqual(result.analysis.failingStep.config.url, 'https://example.com/hook', 'the failing node’s config is on the analysis')
  assert.strictEqual(result.analysis.failingStep.input, 'POST https://example.com/hook', 'the failing node’s input is on the analysis')
  assert.strictEqual(result.analysis.previousStep.nodeId, 't', 'the step before the failing one is named')
  assert.strictEqual(result.timeline.failedStepId, 'h1')

  const fromStepsOnly = debugRun({ steps, definition: definition() })
  assert.strictEqual(fromStepsOnly.ok, true)
  assert.strictEqual(fromStepsOnly.source, 'steps')
  assert.strictEqual(fromStepsOnly.analysis.previousStep.nodeId, 't')

  const empty = debugRun({})
  assert.strictEqual(empty.ok, false)
  assert.match(empty.error, /no run record/i)

  const noFailure = debugRun({
    steps: [{ nodeId: 't', name: 'Start', type: 'webhook', status: 'ok', summary: 'go', durationMs: 10 }],
    definition: definition(),
  })
  assert.strictEqual(noFailure.ok, false)
  assert.match(noFailure.error, /no failed step/i)
})

test('debugger trace: the timeline lists steps in order with durations and flags the failing step', () => {
  const trace = buildTraceFromCheckpoints(checkpoints(), definition())
  const timeline = buildRunTimeline(trace)
  assert.strictEqual(timeline.steps.length, 3)
  assert.deepStrictEqual(timeline.steps.map((s) => s.nodeId), ['t', 'h1', 'w1'])
  assert.strictEqual(timeline.steps[1].isFailing, true)
  assert.strictEqual(timeline.steps[0].isFailing, false)
  assert.strictEqual(timeline.steps[2].isFailing, false)
  assert.strictEqual(timeline.totalDurationMs, 32000)
  assert.strictEqual(timeline.succeeded, 1)
  assert.strictEqual(timeline.failed, 1)
  assert.strictEqual(timeline.waiting, 1)
  assert.strictEqual(timeline.failedStepId, 'h1')
})

test('debugger trace: the regression check only claims a fix from the new trace', () => {
  const before = buildTraceFromCheckpoints(checkpoints(), definition())
  const fixed = [
    { nodeId: 't', nodeName: 'Start', status: 'success', durationMs: 1000 },
    { nodeId: 'h1', nodeName: 'Call API', status: 'success', durationMs: 4000 },
    { nodeId: 'w1', nodeName: 'Wait a While', status: 'success', durationMs: 1000 },
    { nodeId: 'o', nodeName: 'Return Answer', status: 'success', durationMs: 100 },
  ]
  const checkFixed = checkRegression(before, fixed, 'h1')
  assert.strictEqual(checkFixed.fixed, true)
  assert.strictEqual(checkFixed.status, 'success')
  assert.match(checkFixed.explanation, /passes now/)

  const stillFailing = [
    { nodeId: 't', nodeName: 'Start', status: 'success', durationMs: 1000 },
    { nodeId: 'h1', nodeName: 'Call API', status: 'failed', durationMs: 30000, error: 'Request timed out after 30 seconds' },
  ]
  const checkStill = checkRegression(before, stillFailing, 'h1')
  assert.strictEqual(checkStill.fixed, false)
  assert.strictEqual(checkStill.status, 'failed')
  assert.match(checkStill.explanation, /Still failing/)
  assert.match(checkStill.explanation, /timed out/)

  const notRun = [{ nodeId: 't', nodeName: 'Start', status: 'success', durationMs: 1000 }]
  const checkNotRun = checkRegression(before, notRun, 'h1')
  assert.strictEqual(checkNotRun.fixed, false)
  assert.strictEqual(checkNotRun.status, 'not-run')
  assert.match(checkNotRun.explanation, /has not run again yet/)

  const waiting = [
    { nodeId: 't', nodeName: 'Start', status: 'success', durationMs: 1000 },
    { nodeId: 'h1', nodeName: 'Call API', status: 'waiting' },
  ]
  const checkWaiting = checkRegression(before, waiting, 'h1')
  assert.strictEqual(checkWaiting.fixed, false)
  assert.strictEqual(checkWaiting.status, 'waiting')
})

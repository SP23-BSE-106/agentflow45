/**
 * Agent-to-agent recording tests (Lane B, Phase 1 A4/I2/I3/I5/I7).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - (a) toStoredSteps maps `askedAgent` ({agentId, agentName, runId}):
 *   ids clipped like other fields, runId verbatim, all three values
 *   scrubbed against the run's secrets (no key material ever stored).
 * - (b) toStoredSteps drops a malformed `askedAgent` — missing/empty
 *   part, non-string part, non-object value — never stored, never
 *   throwing; the rest of the step is unaffected.
 * - (c) normalizeStoredSteps (the client-POST path) preserves a valid
 *   `askedAgent`, and old steps without it normalise with no field —
 *   rows written before this change still load and display.
 * - (d) runWorkflow result carries `runId` on the string-executor,
 *   opening, and no-graph paths, equal to the inserted row's `_id`.
 * - (e) Parent linkage: a nested runWorkflow call (the shape Lane A's
 *   executeWorkflow handler passes — `agentCall: { depth, parentRunId }`)
 *   writes `parentRunId` on its row; a two-level chain composes
 *   (C's row names B's run id); the caller's context object is never
 *   mutated; a blank parentRunId stores no field; a top-level run
 *   stores no `parentRunId`.
 * - (f) The item-executor branch still records its run row (written
 *   inside executeWorkflowItems).
 *
 * What is NOT covered here, honestly:
 * - In-graph threading: that a nested call made FROM INSIDE a graph
 *   (an executeWorkflow node) receives the parent run's id as its
 *   `agentCall.parentRunId`. That needs Lane A's runtime (the string
 *   executor has no executeWorkflow handler in this tree, and the item
 *   executor's node does not read `agentCall` yet) — Lane A's
 *   agent-to-agent-runtime case + the merge-time live proof P1 cover
 *   it. What this file pins is the row/result contract both sides
 *   rely on: the child row carries the parent id it was given, and the
 *   result carries the row id it was given.
 * - Item-branch `runId`: the item-executor row is inserted inside
 *   executeWorkflowItems, which mints its own id and does not return
 *   it, so runWorkflow cannot return `runId` for that branch yet —
 *   the result leaves it unset (see lane-b-notes.md, "Known gap G1").
 *   No assertion here bakes that gap in; the merge item is for Lane A
 *   (ItemRunResult carries the execution id) + the coordinator.
 * - The analytics page rendering (a React component — no DOM in this
 *   harness) and the runs-API read normaliser, which strips
 *   `askedAgent` until the merge carries it through (handler.ts is
 *   outside every lane's file set — see lane-b-notes.md, "Known gap
 *   G2"). The page code handles the field only when present.
 * - Live provider answers (the merge-time live proof P1–P4 runs those).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const {
  toStoredSteps,
  normalizeStoredSteps,
} = require('@/lib/mongo/workflowRun')

/** Placeholder test fixtures only — no real key ever appears here. */
const FAKE_SECRET = 'sk-test-fake-secret-0123456789abcdef'
const FAKE_KEY_SHAPED = 'sk-ant-test-fake-token-0123456789'

/** trigger → llm → output (legacy only, so runWorkflow takes the string path). */
function legacyGraph() {
  return {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
      { id: 'l', name: 'AI step', type: 'llm', description: '', config: { systemPrompt: 'Answer briefly.' }, position: { x: 100, y: 0 } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'l' },
      { id: 'e2', source: 'l', target: 'o' },
    ],
  }
}

/** trigger → code → llm → output (the code node forces the item-executor path). */
function itemGraph() {
  return {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
      { id: 'c', name: 'Pass', type: 'code', description: '', config: { code: 'return items;' }, position: { x: 50, y: 0 } },
      { id: 'l', name: 'AI step', type: 'llm', description: '', config: { systemPrompt: 'Answer briefly.' }, position: { x: 100, y: 0 } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'c' },
      { id: 'e2', source: 'c', target: 'l' },
      { id: 'e3', source: 'l', target: 'o' },
    ],
  }
}

async function seedAgent(workflow) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'A2A recording agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    ...(workflow ? { workflow } : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function findRunByAgent(agentId) {
  const rows = await dbFake.__db.collection('workflow_runs').find({}).toArray()
  return rows.find((row) => String(row.agentId) === String(agentId))
}

function baseStep(overrides) {
  return {
    nodeId: 'n1',
    name: 'Ask billing agent',
    type: 'executeWorkflow',
    ok: true,
    durationMs: 120,
    summary: 'Asked the billing agent; got an answer.',
    ...(overrides ?? {}),
  }
}

test('a2a-rec (a): toStoredSteps maps askedAgent, clips ids, keeps runId verbatim, scrubs secrets', async () => {
  const longAgentId = `agent-${'x'.repeat(200)}`
  const longRunId = `run-${'y'.repeat(200)}`
  const [stored] = toStoredSteps(
    [
      baseStep({
        askedAgent: {
          agentId: longAgentId,
          agentName: `Billing agent ${FAKE_SECRET} and ${FAKE_KEY_SHAPED}`,
          runId: longRunId,
        },
      }),
    ],
    [FAKE_SECRET],
  )
  assert.ok(stored.askedAgent, 'askedAgent was not mapped onto the stored step')
  assert.strictEqual(stored.askedAgent.agentId.length, 120, `agentId was not clipped to 120: ${stored.askedAgent.agentId.length}`)
  assert.ok(stored.askedAgent.agentId.startsWith('agent-'), 'clipped agentId lost its prefix')
  assert.strictEqual(stored.askedAgent.runId, longRunId, 'runId was not stored verbatim')
  assert.ok(!stored.askedAgent.agentName.includes(FAKE_SECRET), 'exact secret leaked into agentName')
  assert.ok(!stored.askedAgent.agentName.includes(FAKE_KEY_SHAPED), 'key-shaped token leaked into agentName')
  assert.ok(stored.askedAgent.agentName.includes('[redacted]'), 'scrubbed agentName carries no [redacted] marker')
  assert.strictEqual(stored.summary, 'Asked the billing agent; got an answer.', 'summary changed by the askedAgent mapping')
})

test('a2a-rec (b): toStoredSteps drops malformed askedAgent and keeps the rest of the step', async () => {
  const malformed = [
    { askedAgent: { agentId: 'a1', agentName: 'Billing' } }, // missing runId
    { askedAgent: { agentId: 'a1', runId: 'r1' } }, // missing agentName
    { askedAgent: { agentName: 'Billing', runId: 'r1' } }, // missing agentId
    { askedAgent: { agentId: 42, agentName: 'Billing', runId: 'r1' } }, // non-string agentId
    { askedAgent: { agentId: 'a1', agentName: '   ', runId: 'r1' } }, // blank agentName
    { askedAgent: { agentId: 'a1', agentName: 'Billing', runId: '' } }, // blank runId
    { askedAgent: 'a1/r1' }, // non-object
    { askedAgent: null },
    { askedAgent: {} },
  ]
  const stored = toStoredSteps(malformed.map((m) => baseStep(m)))
  assert.strictEqual(stored.length, malformed.length, 'malformed steps were dropped instead of coerced')
  for (const [index, step] of stored.entries()) {
    assert.strictEqual(step.askedAgent, undefined, `malformed askedAgent #${index} was stored: ${JSON.stringify(step.askedAgent)}`)
    assert.strictEqual(step.status, 'ok', `malformed askedAgent #${index} changed the step status`)
    assert.strictEqual(step.summary, 'Asked the billing agent; got an answer.', `malformed askedAgent #${index} changed the summary`)
  }
  // A step with no askedAgent at all stores no field either.
  const [plain] = toStoredSteps([baseStep()])
  assert.strictEqual(plain.askedAgent, undefined, 'a plain step gained an askedAgent field')
})

test('a2a-rec (c): normalizeStoredSteps preserves askedAgent; old steps without it stay plain', async () => {
  const stored = normalizeStoredSteps([
    baseStep({ askedAgent: { agentId: 'a1', agentName: 'Billing', runId: 'r1' } }),
    baseStep({ name: 'Plain step', summary: 'No ask here.' }),
  ])
  assert.deepStrictEqual(
    stored[0].askedAgent,
    { agentId: 'a1', agentName: 'Billing', runId: 'r1' },
    'normalizeStoredSteps dropped a valid askedAgent',
  )
  assert.strictEqual(stored[1].askedAgent, undefined, 'an old step without askedAgent gained the field')
  assert.strictEqual(stored[1].summary, 'No ask here.', 'old step summary changed by normalisation')
})

test('a2a-rec (d): string-path runWorkflow returns runId equal to the inserted row id; top-level row has no parentRunId', async () => {
  const agentId = await seedAgent(legacyGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  assert.ok(typeof result.runId === 'string' && result.runId.length > 0, `result carries no runId: ${JSON.stringify(result)}`)
  assert.ok(ObjectId.isValid(result.runId), `runId is not a valid ObjectId hex: ${result.runId}`)

  const row = await findRunByAgent(agentId)
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(String(row._id), result.runId, `row _id ${row._id} != result runId ${result.runId}`)
  assert.strictEqual(row.parentRunId, undefined, `top-level row carries a parentRunId: ${row.parentRunId}`)
  assert.strictEqual(row.status, 'success', `row status is not success: ${row.status}`)
})

test('a2a-rec (e): nested call writes parentRunId on its row and returns its own runId; chain composes; caller context untouched', async () => {
  const agentBId = await seedAgent(legacyGraph())
  const agentCId = await seedAgent(legacyGraph())
  llmFake.__setText('TEST-LLM-ANSWER')

  // The parent run id, as the parent's runWorkflow would have set it.
  const parentRunId = new ObjectId().toHexString()
  const callCtx = { depth: 1, parentRunId }
  const resultB = await runWorkflow({
    db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId: agentBId, input: 'Question for B.',
    agentCall: callCtx,
  })
  assert.strictEqual(resultB.ok, true, `B run failed: ${resultB.error || JSON.stringify(resultB.trace)}`)
  assert.ok(resultB.runId, 'B result carries no runId')
  assert.notStrictEqual(resultB.runId, parentRunId, 'B runId equals the parent run id — the row id was not its own')
  assert.strictEqual(callCtx.parentRunId, parentRunId, 'runWorkflow mutated the caller-supplied agentCall context')
  assert.strictEqual(callCtx.depth, 1, 'runWorkflow mutated the caller-supplied depth')

  const rowB = await findRunByAgent(agentBId)
  assert.ok(rowB, 'no workflow_runs row was recorded for B')
  assert.strictEqual(String(rowB._id), resultB.runId, `B row _id ${rowB._id} != B result runId ${resultB.runId}`)
  assert.strictEqual(rowB.parentRunId, parentRunId, `B row parentRunId ${rowB.parentRunId} != parent ${parentRunId}`)

  // C is asked from B's run: its parent is B's run id.
  const resultC = await runWorkflow({
    db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId: agentCId, input: 'Question for C.',
    agentCall: { depth: 2, parentRunId: resultB.runId },
  })
  assert.strictEqual(resultC.ok, true, `C run failed: ${resultC.error || JSON.stringify(resultC.trace)}`)
  const rowC = await findRunByAgent(agentCId)
  assert.ok(rowC, 'no workflow_runs row was recorded for C')
  assert.strictEqual(rowC.parentRunId, resultB.runId, `C row parentRunId ${rowC.parentRunId} != B run id ${resultB.runId}`)
  assert.notStrictEqual(resultC.runId, resultB.runId, 'C runId equals B runId — ids are not unique per run')
})

test('a2a-rec (e2): a blank parentRunId stores no parentRunId field', async () => {
  const agentId = await seedAgent(legacyGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({
    db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.',
    agentCall: { depth: 1, parentRunId: '   ' },
  })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  const row = await findRunByAgent(agentId)
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.parentRunId, undefined, `blank parentRunId was stored: ${JSON.stringify(row.parentRunId)}`)
  assert.ok(result.runId, 'result carries no runId')
})

test('a2a-rec (d2): opening and no-graph paths return runId on their own rows', async () => {
  // Opening: an agent with no graph takes the non-support opening branch.
  const openingAgentId = await seedAgent(null)
  const opening = await runWorkflow({
    db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId: openingAgentId, input: '', opening: true,
  })
  assert.strictEqual(opening.ok, true, `opening run failed: ${opening.error || JSON.stringify(opening)}`)
  assert.strictEqual(opening.opening, true, 'opening flag missing from the opening result')
  assert.ok(opening.runId, 'opening result carries no runId')
  const openingRow = await findRunByAgent(openingAgentId)
  assert.ok(openingRow, 'no workflow_runs row was recorded for the opening run')
  assert.strictEqual(String(openingRow._id), opening.runId, 'opening row _id != result runId')
  assert.strictEqual(openingRow.opening, true, 'opening row is not marked opening')

  // No-graph: an agent with no workflow answers via the grounded path
  // (empty knowledge base here → the honest no-documents answer).
  const plainAgentId = await seedAgent(null)
  const plain = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId: plainAgentId, input: 'Hello.' })
  assert.strictEqual(plain.ok, true, `no-graph run failed: ${plain.error || JSON.stringify(plain)}`)
  assert.ok(plain.runId, 'no-graph result carries no runId')
  const plainRow = await findRunByAgent(plainAgentId)
  assert.ok(plainRow, 'no workflow_runs row was recorded for the no-graph run')
  assert.strictEqual(String(plainRow._id), plain.runId, 'no-graph row _id != result runId')
})

test('a2a-rec (f): item-executor branch still records its run row', async () => {
  const agentId = await seedAgent(itemGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `item run failed: ${result.error || JSON.stringify(result.trace)}`)
  const row = await findRunByAgent(agentId)
  assert.ok(row, 'no workflow_runs row was recorded for the item-executor run')
  assert.strictEqual(row.status, 'success', `item row status is not success: ${row.status}`)
  assert.ok(Array.isArray(row.steps) && row.steps.length > 0, 'item row carries no stored steps')
  // runId for this branch is NOT asserted: executeWorkflowItems mints
  // the row id internally and does not return it (known gap G1, see the
  // file header and lane-b-notes.md) — asserting its absence would bake
  // the gap in, and asserting its presence would fail until Lane A
  // lands ItemRunResult.executionId.
})

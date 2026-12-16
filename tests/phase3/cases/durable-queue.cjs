/**
 * Durable queue + idempotency tests (AF-013).
 *
 * Handler-direct, through the phase-3 require hook (fake DB, fake JWT,
 * fake LLM). No real keys, no network, no live MongoDB — the fake DB
 * implements the driver calls the queue uses (find / findOne /
 * insertOne / updateOne / deleteOne / countDocuments, $set / $unset /
 * $inc, $in / $lte / sort / limit), including the duplicate-_id
 * E11000 error the idempotency claim relies on.
 *
 * What is covered:
 * - (a) Enqueue is idempotent on (userId, idempotencyKey): a second
 *   enqueue returns the existing job, never a duplicate row.
 * - (b) Claim is atomic: of two workers, exactly one claims a job;
 *   completing with the wrong worker id fails, with the owner succeeds.
 * - (c) Heartbeat extends the lease: recovery before expiry recovers
 *   nothing; after expiry it requeues the job, claimable by a new
 *   worker.
 * - (d) Retry backoff is exponential (1s, 2s) and the third failure
 *   dead-letters the job, writes a DLQ row, and terminal-fails the run
 *   row; requeueDeadLetter creates a fresh queued job and marks the
 *   DLQ entry requeued.
 * - (e) executeStepOnce fires a protected effect exactly once: a
 *   second call with the same key replays the stored result; a step
 *   that fires its effect and then fails is NOT re-fired on retry
 *   (the recorded error is returned instead); a reentrant claim
 *   inside the effect does not re-fire it; a different key runs again.
 *
 * What is NOT covered here, honestly: two workers racing on real
 * MongoDB (the atomic claim is a single updateOne filtered on status,
 * but the fake runs single-threaded, so the race is simulated by the
 * wrong-owner completion, not by true concurrency); TTL/index
 * behaviour on a real cluster.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const {
  enqueueRun,
  claimNextJob,
  heartbeatJob,
  completeJob,
  failJob,
  recoverStaleJobs,
  getJob,
  listDeadLetter,
  requeueDeadLetter,
} = require('@/lib/engine/queue')
const { executeStepOnce, stepIdempotencyKey } = require('@/lib/engine/idempotency')

const USER = jwtFake.USER_A_ID
const DB = () => dbFake.__db

async function seedRunRow(status) {
  const runId = new ObjectId()
  await DB().collection('workflow_runs').insertOne({
    _id: runId,
    userId: USER,
    agentId: new ObjectId().toHexString(),
    status: status || 'queued',
    mode: 'sequential',
    createdAt: new Date(),
  })
  return runId
}

async function queueCount() {
  return DB().collection('execution_queue').countDocuments({})
}

test('durable-queue: enqueue is idempotent on the idempotency key', async () => {
  const first = await enqueueRun(
    { userId: USER, agentId: 'agent-1', engine: 'orchestrate', input: 'Hello.', idempotencyKey: 'durable-q-key-1' },
    DB(),
  )
  const second = await enqueueRun(
    { userId: USER, agentId: 'agent-1', engine: 'orchestrate', input: 'Hello.', idempotencyKey: 'durable-q-key-1' },
    DB(),
  )
  assert.strictEqual(String(second._id), String(first._id), 'the second enqueue returned a different job')
  assert.strictEqual(await queueCount(), 1, 'the second enqueue created a duplicate job row')
  const other = await enqueueRun(
    { userId: USER, agentId: 'agent-1', engine: 'orchestrate', input: 'Hello.', idempotencyKey: 'durable-q-key-2' },
    DB(),
  )
  assert.notStrictEqual(String(other._id), String(first._id), 'a different key must enqueue a different job')
  assert.strictEqual(await queueCount(), 2, 'expected two jobs for two keys')
})

test('durable-queue: exactly one worker claims a job, and only the owner can complete it', async () => {
  const job = await enqueueRun(
    { userId: USER, agentId: 'agent-1', engine: 'orchestrate', input: 'Hello.' },
    DB(),
  )
  const claimedA = await claimNextJob('worker-a', { leaseMs: 60_000 }, DB())
  assert.ok(claimedA, 'worker-a claimed nothing')
  assert.strictEqual(String(claimedA._id), String(job._id), 'worker-a claimed the wrong job')
  assert.strictEqual(claimedA.status, 'leased', 'claimed job is not leased')
  assert.strictEqual(claimedA.leaseOwner, 'worker-a', 'claimed job has the wrong lease owner')
  const claimedB = await claimNextJob('worker-b', { leaseMs: 60_000 }, DB())
  assert.strictEqual(claimedB, null, 'worker-b claimed a job worker-a already holds')
  assert.strictEqual(await completeJob(String(job._id), 'worker-b', undefined, DB()), false, 'a non-owner completed the job')
  assert.strictEqual(await completeJob(String(job._id), 'worker-a', { status: 'completed' }, DB()), true, 'the owner could not complete the job')
  const done = await getJob(String(job._id), DB())
  assert.strictEqual(done.status, 'done', `job is not done: ${done.status}`)
  assert.strictEqual(await claimNextJob('worker-b', { leaseMs: 60_000 }, DB()), null, 'a done job was claimable')
})

test('durable-queue: heartbeat extends the lease; recovery requeues only after expiry', async () => {
  const t0 = new Date(Date.now() + 5_000)
  await enqueueRun(
    { userId: USER, agentId: 'agent-1', engine: 'orchestrate', input: 'Hello.' },
    DB(),
  )
  const claimed = await claimNextJob('worker-a', { leaseMs: 10_000, now: t0 }, DB())
  assert.ok(claimed, 'worker-a claimed nothing')
  assert.strictEqual(
    await heartbeatJob(String(claimed._id), 'worker-a', { leaseMs: 10_000, now: t0 }, DB()),
    true,
    'the owner could not heartbeat its lease',
  )
  // 5s in: the lease (10s from t0) is still alive — nothing recovers.
  assert.deepStrictEqual(
    await recoverStaleJobs({ now: new Date(t0.getTime() + 5_000) }, DB()),
    { requeued: 0, completed: 0 },
    'a live lease was recovered as stale',
  )
  // 11s in: the lease expired with no further heartbeat — requeued.
  assert.deepStrictEqual(
    await recoverStaleJobs({ now: new Date(t0.getTime() + 11_000) }, DB()),
    { requeued: 1, completed: 0 },
    'the expired lease was not requeued',
  )
  const reclaimed = await claimNextJob('worker-b', { leaseMs: 60_000, now: new Date(t0.getTime() + 11_000) }, DB())
  assert.ok(reclaimed, 'the requeued job was not claimable by a new worker')
  assert.strictEqual(reclaimed.leaseOwner, 'worker-b', 'the requeued job kept the dead owner')
})

test('durable-queue: retry backoff is exponential, then the job dead-letters and the run fails', async () => {
  const runId = await seedRunRow('queued')
  const job = await enqueueRun(
    { userId: USER, agentId: 'agent-1', runId: String(runId), engine: 'orchestrate', input: 'Hello.', maxAttempts: 3 },
    DB(),
  )
  const f0 = new Date()
  const claimed = await claimNextJob('worker-a', { leaseMs: 60_000, now: f0 }, DB())
  assert.ok(claimed, 'worker-a claimed nothing')

  const first = await failJob(String(job._id), 'worker-a', 'boom 1', { baseBackoffMs: 1_000, now: f0 }, DB())
  assert.strictEqual(first.disposition, 'retry', 'the first failure must retry')
  assert.strictEqual(first.attempts, 1, 'wrong attempt count after the first failure')
  assert.strictEqual(first.nextAttemptAt.getTime() - f0.getTime(), 1_000, 'the first backoff is not 1s')
  // Not due yet: the queue looks empty until the backoff elapses.
  assert.strictEqual(
    await claimNextJob('worker-a', { leaseMs: 60_000, now: f0 }, DB()),
    null,
    'a backing-off job was claimable early',
  )
  const f1 = new Date(f0.getTime() + 1_001)
  assert.ok(await claimNextJob('worker-a', { leaseMs: 60_000, now: f1 }, DB()), 'the job was not claimable after its backoff')

  const second = await failJob(String(job._id), 'worker-a', 'boom 2', { baseBackoffMs: 1_000, now: f1 }, DB())
  assert.strictEqual(second.disposition, 'retry', 'the second failure must retry')
  assert.strictEqual(second.attempts, 2, 'wrong attempt count after the second failure')
  assert.strictEqual(second.nextAttemptAt.getTime() - f1.getTime(), 2_000, 'the second backoff is not 2s (exponential)')

  const f2 = new Date(f1.getTime() + 2_001)
  assert.ok(await claimNextJob('worker-a', { leaseMs: 60_000, now: f2 }, DB()), 'the job was not claimable after its second backoff')
  const third = await failJob(String(job._id), 'worker-a', 'boom 3', { baseBackoffMs: 1_000, now: f2 }, DB())
  assert.strictEqual(third.disposition, 'dead', 'the third failure must dead-letter, not retry')
  assert.strictEqual(third.attempts, 3, 'wrong attempt count at dead-letter')

  const dead = await getJob(String(job._id), DB())
  assert.strictEqual(dead.status, 'dead', `dead job status is not dead: ${dead.status}`)
  const dlq = await listDeadLetter(USER, DB())
  assert.strictEqual(dlq.length, 1, `expected one DLQ entry, got ${dlq.length}`)
  assert.strictEqual(dlq[0].jobId, String(job._id), 'the DLQ entry points at the wrong job')
  assert.strictEqual(dlq[0].status, 'dead', 'the DLQ entry is not dead')
  const run = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'failed', `the dead job's run was left ${run.status}, not failed`)

  const requeued = await requeueDeadLetter(String(dlq[0]._id), USER, DB())
  assert.ok(requeued, 'the dead job could not be requeued')
  assert.strictEqual(requeued.status, 'queued', 'the requeued job is not queued')
  assert.notStrictEqual(String(requeued._id), String(job._id), 'requeue reused the dead job row instead of a fresh job')
  const entry = (await listDeadLetter(USER, DB()))[0]
  assert.strictEqual(entry.status, 'requeued', 'the DLQ entry was not marked requeued')
})

test('durable-queue: a stale job whose run already finished completes instead of re-running', async () => {
  const runId = await seedRunRow('completed')
  const job = await enqueueRun(
    { userId: USER, agentId: 'agent-1', runId: String(runId), engine: 'orchestrate', input: 'Hello.' },
    DB(),
  )
  const t0 = new Date(Date.now() + 5_000)
  assert.ok(await claimNextJob('worker-a', { leaseMs: 10_000, now: t0 }, DB()), 'worker-a claimed nothing')
  // The worker died after the run finished but before acknowledging:
  // the lease expires with the run already terminal.
  assert.deepStrictEqual(
    await recoverStaleJobs({ now: new Date(t0.getTime() + 60_000) }, DB()),
    { requeued: 0, completed: 1 },
    'a finished run was requeued instead of completed',
  )
  const done = await getJob(String(job._id), DB())
  assert.strictEqual(done.status, 'done', `the recovered job is not done: ${done.status}`)
  assert.strictEqual(done.result.status, 'completed', 'the recovered job does not carry the run outcome')
})

test('durable-idempotency: a protected effect fires exactly once per key', async () => {
  const runId = new ObjectId().toHexString()
  const outbox = DB().collection('test_outbox')
  const send = async () => {
    await outbox.insertOne({ runId, nodeId: 'send', at: new Date() })
    return { receipt: 'sent-1' }
  }
  const first = await executeStepOnce(
    { runId, userId: USER, nodeId: 'send', effect: send },
    DB(),
  )
  assert.strictEqual(first.duplicate, false, 'the first call must not be a duplicate')
  assert.strictEqual(first.completed, true, 'the first call must complete')
  assert.deepStrictEqual(first.result, { receipt: 'sent-1' }, 'the first call returned the wrong result')
  assert.strictEqual(await outbox.countDocuments({}), 1, 'the effect did not fire once')

  const second = await executeStepOnce(
    { runId, userId: USER, nodeId: 'send', effect: send },
    DB(),
  )
  assert.strictEqual(second.duplicate, true, 'the second call must be a duplicate')
  assert.strictEqual(second.completed, true, 'the duplicate must replay the completed result')
  assert.deepStrictEqual(second.result, { receipt: 'sent-1' }, 'the duplicate replayed the wrong result')
  assert.strictEqual(await outbox.countDocuments({}), 1, 'the duplicate re-fired the effect')
  assert.strictEqual(
    stepIdempotencyKey(runId, 'send'),
    'run:' + runId + ':node:send',
    'the idempotency key shape changed',
  )
})

test('durable-idempotency: a step that fires then fails is NOT re-fired on retry', async () => {
  const runId = new ObjectId().toHexString()
  const outbox = DB().collection('test_outbox')
  const fireThenFail = async () => {
    await outbox.insertOne({ runId, nodeId: 'send', at: new Date() })
    throw new Error('boom after send')
  }
  const first = await executeStepOnce(
    { runId, userId: USER, nodeId: 'send', effect: fireThenFail },
    DB(),
  )
  assert.strictEqual(first.completed, false, 'the failing call must not report completed')
  assert.strictEqual(first.error, 'boom after send', 'the failing call lost its error')
  assert.strictEqual(await outbox.countDocuments({}), 1, 'the effect did not fire once')

  // Retry with the same key: the recorded failure is returned and the
  // effect is NOT run again — the side effect fired exactly once.
  const retry = await executeStepOnce(
    { runId, userId: USER, nodeId: 'send', effect: fireThenFail },
    DB(),
  )
  assert.strictEqual(retry.duplicate, true, 'the retry must be a duplicate')
  assert.strictEqual(retry.completed, false, 'the retry must not report completed')
  assert.strictEqual(retry.error, 'boom after send', 'the retry lost the recorded error')
  assert.strictEqual(await outbox.countDocuments({}), 1, 'the retry re-fired the side effect')

  // A different key is a different step: it runs.
  const other = await executeStepOnce(
    { runId, userId: USER, nodeId: 'other-send', effect: async () => {
      await outbox.insertOne({ runId, nodeId: 'other-send', at: new Date() })
      return { receipt: 'sent-2' }
    } },
    DB(),
  )
  assert.strictEqual(other.duplicate, false, 'a different key must not be a duplicate')
  assert.strictEqual(await outbox.countDocuments({}), 2, 'the other step did not fire')
})

test('durable-idempotency: a reentrant claim inside the effect does not re-fire it', async () => {
  const runId = new ObjectId().toHexString()
  const outbox = DB().collection('test_outbox')
  let inner = null
  const effect = async () => {
    await outbox.insertOne({ runId, nodeId: 'send', at: new Date() })
    inner = await executeStepOnce(
      { runId, userId: USER, nodeId: 'send', effect: async () => 'must never run' },
      DB(),
    )
    return { receipt: 'sent-1' }
  }
  const outer = await executeStepOnce(
    { runId, userId: USER, nodeId: 'send', effect },
    DB(),
  )
  assert.strictEqual(outer.completed, true, 'the outer call must complete')
  assert.ok(inner, 'the inner call never ran')
  assert.strictEqual(inner.duplicate, true, 'the reentrant claim must be a duplicate')
  assert.strictEqual(inner.completed, false, 'the reentrant claim must not report completed while the outer runs')
  assert.strictEqual(await outbox.countDocuments({}), 1, 'the effect fired more than once')
})

/**
 * Reindex as a background job (P1-5).
 *
 * The old route awaited the whole re-embedding plus a 90s index build inside
 * a route capped at 60s, and only wrote chunks at the very end — a slow run
 * died mid-flight and lost all its work. Now POST starts a job and returns
 * its id immediately; the job re-embeds in batches and writes each chunk
 * back as soon as it is embedded, so progress survives and the client polls
 * GET for status. Job state lives in Mongo (`rag_reindex_jobs`), not in
 * process memory, so a status poll is answered by any instance.
 */

import { ObjectId } from 'mongodb'
import { logError } from '@/lib/api/errors'
import { getDb } from '@/lib/mongo/mongo'
import { generateEmbeddings, EMBEDDING_MODEL, EMBEDDING_DIMENSION } from '@/lib/rag/embeddings'
import { decryptChunkText, hashChunkTokens } from '@/lib/rag/chunkCrypto'
import { kickOffIndexBuild } from '@/lib/rag/vectorStore'

export type ReindexJobStatus = 'running' | 'completed' | 'completed_with_errors' | 'failed'

/** A 'running' job untouched this long is a dead process, not progress. */
const STALE_RUNNING_MS = 15 * 60_000

export type StartReindexResult = ReindexJob & {
  /** True when this start did NOT mint a job — one was already running. */
  alreadyRunning?: boolean
}

export type ReindexJob = {
  jobId: string
  userId: string
  status: ReindexJobStatus
  total: number
  reindexed: number
  failed: number
  error: string | null
  createdAt: Date
  updatedAt: Date
  finishedAt: Date | null
}

const PAGE_SIZE = 100
const EMBED_CONCURRENCY = 4

function asDate(value: unknown): Date {
  // Rows normally carry real Dates, but a string/number timestamp must
  // not read as epoch 0 — the stale-job check would instantly fail a
  // live job whose updatedAt was serialised on its way through.
  if (value instanceof Date) return value
  const parsed = new Date(value as string)
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed
}

function toJob(doc: Record<string, unknown>): ReindexJob {
  return {
    jobId: String(doc._id),
    userId: String(doc.userId),
    status: doc.status as ReindexJobStatus,
    total: Number(doc.total ?? 0),
    reindexed: Number(doc.reindexed ?? 0),
    failed: Number(doc.failed ?? 0),
    error: (doc.error as string | null) ?? null,
    createdAt: asDate(doc.createdAt),
    updatedAt: asDate(doc.updatedAt),
    finishedAt: doc.finishedAt == null ? null : asDate(doc.finishedAt),
  }
}

const CLAIMS_COLLECTION = 'rag_reindex_claims'

function claimId(userId: string): string {
  return `rag-reindex:${userId}`
}

/** Release/touch the per-user claim, only while it still names this job. */
async function settleClaim(
  userId: string,
  jobId: string,
  status: ReindexJobStatus,
): Promise<void> {
  const db = await getDb()
  await db.collection(CLAIMS_COLLECTION).updateOne(
    { _id: claimId(userId) as never, jobId },
    { $set: { status, updatedAt: new Date() } },
  ).catch(() => undefined)
}

async function touchClaim(userId: string, jobId: string): Promise<void> {
  const db = await getDb()
  await db.collection(CLAIMS_COLLECTION).updateOne(
    { _id: claimId(userId) as never, jobId, status: 'running' },
    { $set: { updatedAt: new Date() } },
  ).catch(() => undefined)
}

/**
 * Start a reindex job and return its id immediately. The work runs behind it.
 *
 * One live job per user, claimed ATOMICALLY: the old find-then-insert
 * let two concurrent starts both see "nothing running" and both mint
 * jobs rewriting the same chunks. Now the winner inserts a claim row
 * whose _id is per-user (duplicate key = somebody else holds it) or
 * atomically takes over a finished/stale claim via findOneAndUpdate
 * with the status/staleness condition inside the filter. The loser
 * gets the running job back with alreadyRunning: true — an honest
 * "already reindexing", never a fake fresh start. Progress writes
 * touch the claim, so a long job is never mistaken for a stale one;
 * terminal writes settle it, so the next start can claim again.
 */
export async function startReindexJob(userId: string): Promise<StartReindexResult> {
  const db = await getDb()
  const now = new Date()
  const staleCutoff = new Date(now.getTime() - STALE_RUNNING_MS)

  // Legacy guard: a fresh 'running' job row with no claim (started by
  // pre-claim code) still counts as the live job. A stale one is
  // closed as failed so it can never block reindexing forever.
  const existing = await db
    .collection('rag_reindex_jobs')
    .find({ userId, status: 'running' })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray()
  if (existing.length > 0) {
    const job = toJob(existing[0] as unknown as Record<string, unknown>)
    if (Date.now() - job.updatedAt.getTime() < STALE_RUNNING_MS) {
      const claim = await db.collection(CLAIMS_COLLECTION).findOne({ _id: claimId(userId) as never })
      // A claim naming a DIFFERENT job means the row above is the
      // claim winner's (or a leftover); either way a job is live.
      if (!claim || String(claim.jobId) === job.jobId || claim.status !== 'running') {
        return { ...job, alreadyRunning: true }
      }
    } else {
      await db.collection('rag_reindex_jobs').updateOne(
        { _id: new ObjectId(job.jobId), userId, status: 'running' },
        {
          $set: {
            status: 'failed',
            error: 'Reindex stopped before finishing (the server restarted or timed out). Start it again.',
            finishedAt: now,
            updatedAt: now,
          },
        },
      )
      await settleClaim(userId, job.jobId, 'failed')
    }
  }

  const total = await db.collection('rag_chunks').countDocuments({ userId })
  const jobObjectId = new ObjectId()
  const jobId = jobObjectId.toHexString()
  const claimDoc = {
    _id: claimId(userId),
    userId,
    jobId,
    status: 'running' as ReindexJobStatus,
    total,
    createdAt: now,
    updatedAt: now,
  }
  let claimed = false
  try {
    await db.collection(CLAIMS_COLLECTION).insertOne(claimDoc as never)
    claimed = true
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 11000) throw error
    // Claim row exists: take it over only if it is finished or stale,
    // with the condition inside the atomic update filter.
    const taken = await db.collection(CLAIMS_COLLECTION).findOneAndUpdate(
      {
        _id: claimId(userId) as never,
        $or: [{ status: { $ne: 'running' } }, { updatedAt: { $lt: staleCutoff } }],
      } as never,
      { $set: { userId, jobId, status: 'running', total, createdAt: now, updatedAt: now } },
      { returnDocument: 'after' },
    )
    claimed = Boolean(taken && String((taken as { jobId?: unknown }).jobId) === jobId)
    if (!claimed) {
      const claim = await db.collection(CLAIMS_COLLECTION).findOne({ _id: claimId(userId) as never })
      const runningJobId = typeof claim?.jobId === 'string' ? claim.jobId : ''
      const row = runningJobId && ObjectId.isValid(runningJobId)
        ? await db.collection('rag_reindex_jobs').findOne({ _id: new ObjectId(runningJobId), userId })
        : null
      if (row) return { ...toJob(row as unknown as Record<string, unknown>), alreadyRunning: true }
      // Winner claimed but has not inserted its job row yet (or died
      // doing so — staleness will free the claim). Report the claim
      // truthfully instead of minting a second job.
      return {
        jobId: runningJobId || jobId,
        userId,
        status: 'running',
        total: typeof claim?.total === 'number' ? claim.total : total,
        reindexed: 0,
        failed: 0,
        error: null,
        createdAt: claim?.createdAt ? asDate(claim.createdAt) : now,
        updatedAt: claim?.updatedAt ? asDate(claim.updatedAt) : now,
        finishedAt: null,
        alreadyRunning: true,
      }
    }
  }

  await db.collection('rag_reindex_jobs').insertOne({
    _id: jobObjectId,
    userId,
    status: 'running' as ReindexJobStatus,
    total,
    reindexed: 0,
    failed: 0,
    error: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  })
  const job: ReindexJob = {
    jobId,
    userId,
    status: 'running',
    total,
    reindexed: 0,
    failed: 0,
    error: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  }
  // Fire-and-forget by design: the route has already answered. Any failure
  // is recorded on the job row and settles the claim, never swallowed.
  void runReindexJob(job.jobId, userId).catch(async (error) => {
    // Lane D: the raw message was stored on the job and returned to the
    // client — internals stay in the (scrubbed) server log only.
    logError('[RAG Reindex] Job failed:', error)
    const message = 'Reindex failed. Start it again; if it keeps failing, the server log has the detail.'
    await getDb()
      .then((db2) => db2.collection('rag_reindex_jobs').updateOne(
        { _id: new ObjectId(job.jobId), userId },
        { $set: { status: 'failed', error: message, finishedAt: new Date(), updatedAt: new Date() } },
      ))
      .catch(() => undefined)
    await settleClaim(userId, job.jobId, 'failed')
  })
  return job
}

/** Fetch one job by id, or the caller's most recent job when no id is given. */
export async function getReindexJob(userId: string, jobId?: string): Promise<ReindexJob | null> {
  const db = await getDb()
  // An id that cannot be a job id matches no job — the old code silently
  // dropped it and returned the most recent job, labelled as the one asked for.
  if (jobId && !ObjectId.isValid(jobId)) return null
  const filter: Record<string, unknown> = { userId }
  if (jobId) filter._id = new ObjectId(jobId)
  const doc = await db
    .collection('rag_reindex_jobs')
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray()
  if (doc.length === 0) return null
  const job = toJob(doc[0] as unknown as Record<string, unknown>)
  // A job still 'running' long after its last progress write is dead
  // (process restart/timeout); report it failed instead of spinning forever.
  if (job.status === 'running') {
    const updatedAt = job.updatedAt instanceof Date ? job.updatedAt.getTime() : 0
    if (Date.now() - updatedAt >= STALE_RUNNING_MS) {
      const now = new Date()
      const error = 'Reindex stopped before finishing (the server restarted or timed out). Start it again.'
      await db.collection('rag_reindex_jobs').updateOne(
        { _id: new ObjectId(job.jobId), userId },
        { $set: { status: 'failed', error, finishedAt: now, updatedAt: now } },
      ).catch(() => undefined)
      await settleClaim(userId, job.jobId, 'failed')
      return { ...job, status: 'failed', error, finishedAt: now, updatedAt: now }
    }
  }
  return job
}

/**
 * Re-embed every chunk for the user, writing each chunk back as soon as it
 * is embedded (incremental writes — no all-at-end bulk write to lose).
 * Pages through the collection by _id so memory stays bounded.
 *
 * Docs-encryption (D8): chunk text is decrypted (dual-read) before it is
 * handed to the embedder, so an encrypted chunk re-embeds from its real
 * text and a pre-fix plaintext chunk re-embeds unchanged. The write-back
 * stores the embedding and the recomputed tokenHashes (identical for a
 * current row; it backfills legacy rows that predate tokenHashes, so a
 * reindexed chunk matches a freshly ingested one) — the text itself is
 * never rewritten, so a reindex never re-encrypts (and a corrupt
 * ciphertext fails honestly here instead of being re-embedded as
 * ciphertext). Identity/metadata (documentId, userId, chunkIndex, ...)
 * is untouched: reindex changes vectors, never which chunk is which.
 */
export async function runReindexJob(jobId: string, userId: string): Promise<void> {
  const db = await getDb()
  const jobs = db.collection('rag_reindex_jobs')
  const chunks = db.collection('rag_chunks')

  // The job's total is the snapshot taken at start. Chunks uploaded
  // while the job runs sort after the existing ones by _id, so stopping
  // once `total` chunks are processed keeps reindexed+failed <= total
  // instead of reporting progress past 100% for work the job never
  // promised. A missing job row (direct call) processes everything.
  const jobRow = ObjectId.isValid(jobId)
    ? await jobs.findOne({ _id: new ObjectId(jobId), userId })
    : null
  const total =
    jobRow && typeof jobRow.total === 'number' && Number.isFinite(jobRow.total)
      ? jobRow.total
      : null

  let reindexed = 0
  let failed = 0
  let lastId: ObjectId | null = null

  for (;;) {
    if (total !== null && reindexed + failed >= total) break
    const pageFilter: Record<string, unknown> = { userId }
    if (lastId) pageFilter._id = { $gt: lastId }
    const found = await chunks
      .find(pageFilter)
      .sort({ _id: 1 })
      .limit(PAGE_SIZE)
      .toArray()
    if (found.length === 0) break
    lastId = found[found.length - 1]._id as ObjectId
    const page =
      total === null ? found : found.slice(0, Math.max(0, total - (reindexed + failed)))
    if (page.length === 0) break

    // Dual-read decrypt before re-embedding: ciphertext becomes its
    // plaintext, pre-fix plaintext passes through untouched. Per chunk:
    // one corrupt ciphertext or empty chunk used to poison the whole
    // page (decrypt threw outside any catch and killed the job; an
    // empty text made the batch embed throw and every good chunk on
    // the page counted as failed). Now each bad chunk fails alone.
    const texts: Array<string | null> = page.map((chunk) => {
      try {
        const text = decryptChunkText(String(chunk.text ?? '')).trim()
        return text ? text : null
      } catch (error) {
        console.error(`[RAG Reindex] Chunk ${chunk._id} could not be decrypted:`, error)
        return null
      }
    })
    const embeddable = texts
      .map((text, index) => ({ text, index }))
      .filter((entry): entry is { text: string; index: number } => entry.text !== null)
    failed += page.length - embeddable.length

    let vectors: number[][] = []
    if (embeddable.length > 0) {
      try {
        vectors = await generateEmbeddings(embeddable.map((entry) => entry.text), EMBED_CONCURRENCY)
        // 1:1 or the batch fails whole: a short/holed/malformed vector
        // list used to write `embedding: undefined` (or a wrong-dim
        // vector) and still count the chunk as reindexed.
        if (
          !Array.isArray(vectors) ||
          vectors.length !== embeddable.length ||
          vectors.some(
            (vector) =>
              !Array.isArray(vector) ||
              vector.length !== EMBEDDING_DIMENSION ||
              !vector.every((v) => typeof v === 'number' && Number.isFinite(v)),
          )
        ) {
          throw new Error(
            `Expected ${embeddable.length} ${EMBEDDING_DIMENSION}-dim embeddings, received ${
              Array.isArray(vectors) ? vectors.length : 'none'
            }`,
          )
        }
      } catch (error) {
        // The batch shares one model load; if it fails, count the
        // embeddable chunks as failed and move on rather than aborting.
        console.error('[RAG Reindex] Embedding batch failed:', error)
        failed += embeddable.length
        await jobs.updateOne(
          { _id: new ObjectId(jobId), userId },
          { $set: { reindexed, failed, updatedAt: new Date() } },
        )
        await touchClaim(userId, jobId)
        continue
      }
    }

    for (let i = 0; i < embeddable.length; i++) {
      const chunk = page[embeddable[i].index]
      try {
        const result = await chunks.updateOne(
          { _id: chunk._id, userId },
          {
            $set: {
              embedding: vectors[i],
              embeddingModel: EMBEDDING_MODEL,
              tokenHashes: hashChunkTokens(embeddable[i].text),
              reindexedAt: new Date(),
            },
          },
        )
        // A chunk deleted (or re-owned) between paging and writing
        // matches nothing: count it failed, not reindexed.
        if (result && typeof result.matchedCount === 'number' && result.matchedCount === 0) {
          failed += 1
        } else {
          reindexed += 1
        }
      } catch (error) {
        console.error(`[RAG Reindex] Failed to write chunk ${chunk._id}:`, error)
        failed += 1
      }
    }

    await jobs.updateOne(
      { _id: new ObjectId(jobId), userId },
      { $set: { reindexed, failed, updatedAt: new Date() } },
    )
    await touchClaim(userId, jobId)
  }

  // Rebuild/repair the vector index in the background; never awaited here.
  kickOffIndexBuild()

  // Honest terminal status: 'completed' only when nothing failed. A job
  // where every chunk failed is 'failed'; a partial one says so, so no
  // caller can read a clean success out of a half-indexed library.
  const finalStatus: ReindexJobStatus =
    failed === 0 ? 'completed' : reindexed === 0 ? 'failed' : 'completed_with_errors'
  await jobs.updateOne(
    { _id: new ObjectId(jobId), userId },
    {
      $set: {
        status: finalStatus,
        reindexed,
        failed,
        error:
          finalStatus === 'failed'
            ? 'No chunks could be re-embedded. Check the files and try again.'
            : finalStatus === 'completed_with_errors'
              ? `${failed} chunk(s) could not be re-embedded; the rest were updated.`
              : null,
        finishedAt: new Date(),
        updatedAt: new Date(),
      },
    },
  )
  await settleClaim(userId, jobId, finalStatus)
}

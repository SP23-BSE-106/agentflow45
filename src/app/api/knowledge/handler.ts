/**
 * Knowledge-base API (AF-016) — handler module.
 *
 * Served by the single catch-all `src/app/api/knowledge/[[...path]]/route.ts`
 * (one route file, per the Vercel function-budget folding pattern).
 * Path segments after /api/knowledge:
 *
 *   GET    /                        list the caller's KBs
 *   POST   /                        create a KB {name, description?}
 *   GET    /:kbId                   KB detail + latest documents
 *   PATCH  /:kbId                   rename / re-describe {name?, description?}
 *   DELETE /:kbId                   delete the KB + its documents + chunks
 *   GET    /:kbId/documents         list latest documents (or ?versions=all)
 *   POST   /:kbId/documents         add a document {name, text} or {name, url}
 *   GET    /:kbId/documents/:key    latest version + all versions
 *   PUT    /:kbId/documents/:key    new version {text, name?}
 *   DELETE /:kbId/documents/:key    delete all versions + chunks
 *   POST   /:kbId/search            hybrid search {query, version?, topK?}
 *   POST   /:kbId/query             grounded answer {question, version?, topK?}
 *
 * All endpoints require sign-in (guests 401 — a guest has no KB). Every
 * lookup is userId-scoped in the store, so another user's KB answers 404
 * exactly as if it did not exist. No key material is ever returned.
 */

import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { errorResponse } from '@/lib/api/errors'
import { getEmbeddingModelState, warmUpEmbeddingModel, embeddingModelNotReadyBody, EMBEDDING_MODEL_RETRY_AFTER_SECONDS } from '@/lib/rag/embeddings'
import { generateEmbedding } from '@/lib/rag/embeddings'
import { hasUsableTopK, resolveTopK } from '@/lib/rag/grounding'
import { MAX_QUESTION_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import {
  createKnowledgeBase,
  listKnowledgeBases,
  getKnowledgeBase,
  renameKnowledgeBase,
  deleteKnowledgeBase,
  addDocument,
  addUrlDocument,
  editDocument,
  listDocuments,
  getDocumentVersions,
  deleteDocument,
  KbError,
} from '@/lib/knowledge/store'
import { hybridSearch } from '@/lib/knowledge/hybridSearch'
import { answerKbQuestion } from '@/lib/knowledge/answer'
import { normalizeVersionSelector } from '@/lib/knowledge/types'
import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'
import { planForUser } from '@/lib/billing/plans'
import { countKbDocuments } from '@/lib/billing/metering'
import { claimCapSlot, releaseCapSlot } from '@/lib/billing/capClaims'
import type { SubscriptionLike } from '@/lib/payments'

async function requireUser(): Promise<{ userId: string } | Response> {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  try {
    const payload = await verifyJwtSession(token)
    return { userId: String(payload.sub) }
  } catch (error) {
    // DB/config fault is a plain 503, not \"log in again\" (merge round).
    return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }
}

/**
 * Plan-cap gate for adding a document (Lane 4/7 audit fix). KB documents
 * live in the same rag_documents collection the uploader counts, but this
 * API never checked the cap — a Free user at 25 documents could keep
 * adding through here. Same check, same plain-words refusal as upload.
 */
async function documentCapClaim(userId: string): Promise<Response | null> {
  const db = await getDb()
  const userRow = await db.collection('users').findOne({ _id: new ObjectId(userId) })
  const plan = planForUser((userRow ?? {}) as SubscriptionLike)
  const current = await countKbDocuments(db, userId)
  // Atomic claim (Lane B): parallel adds cannot overshoot the cap.
  // The caller releases the slot if the add does not happen.
  const claim = await claimCapSlot(db, { userId, kind: 'kb_document', plan, currentCount: current })
  if (!claim.claimed) {
    return NextResponse.json({ error: claim.reason }, { status: 403 })
  }
  return null
}

function kbErrorResponse(err: unknown): Response | null {
  if (err instanceof KbError) {
    return NextResponse.json({ error: err.message }, { status: err.status })
  }
  return null
}

function segments(req: NextRequest): string[] {
  const pathname = new URL(req.url).pathname
  const rest = pathname.replace(/^\/api\/knowledge\/?/, '')
  // Lane D: document keys may be URL-escaped; decode each segment
  // (a malformed escape stays raw and simply will not match).
  return rest
    ? rest.split('/').filter(Boolean).map((part) => {
        try { return decodeURIComponent(part) } catch { return part }
      })
    : []
}

async function checkLimit(req: NextRequest, scope: string, windowMs: number, max: number): Promise<Response | null> {
  const rl = await rateLimit(`knowledge:${scope}:${getClientIp(req)}`, { windowMs, max })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  return null
}

/** H12: honest retryable 503 while the embedding model is still downloading. */
function modelNotReady(): Response | null {
  const model = getEmbeddingModelState()
  if (model.state !== 'ready') {
    if (model.state === 'cold' || model.state === 'failed') warmUpEmbeddingModel()
    return NextResponse.json(embeddingModelNotReadyBody(), {
      status: 503,
      headers: { 'Retry-After': String(EMBEDDING_MODEL_RETRY_AFTER_SECONDS) },
    })
  }
  return null
}

/** Explicit topK wins; absent/junk falls back to the saved workspace
 * default, then 3 — the same precedence rag/query, rag/chat and
 * /api/execute use. The old parseTopK(body.topK, 5) ignored the
 * Settings choice and defaulted to 5 where every other surface used 3. */
async function effectiveTopK(userId: string, requested: unknown): Promise<number> {
  if (hasUsableTopK(requested)) return resolveTopK(requested, undefined)
  const db = await getDb()
  const settings = await db.collection('workspace_settings').findOne({ userId })
  return resolveTopK(requested, settings?.defaults?.topK)
}

function publicKb(kb: { _id: unknown; name: string; description?: string; createdAt: Date; updatedAt: Date }) {
  return {
    id: String(kb._id),
    name: kb.name,
    ...(kb.description ? { description: kb.description } : {}),
    createdAt: kb.createdAt,
    updatedAt: kb.updatedAt,
  }
}

function publicDoc(doc: {
  _id: unknown
  documentKey: string
  version: number
  name: string
  source: { type: string; filename?: string; url?: string }
  preview: string
  createdAt: Date
  chunks?: number
}) {
  return {
    id: String(doc._id),
    documentKey: doc.documentKey,
    version: doc.version,
    name: doc.name,
    source: doc.source,
    preview: doc.preview,
    ...(typeof doc.chunks === 'number' ? { chunks: doc.chunks } : {}),
    createdAt: doc.createdAt,
  }
}

export async function GET(req: NextRequest) {
  const limited = await checkLimit(req, 'read', 60_000, 60)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const { searchParams } = new URL(req.url)

    if (parts.length === 0) {
      const kbs = await listKnowledgeBases(userId)
      return NextResponse.json({ knowledgeBases: kbs.map(publicKb) })
    }

    const [kbId, second, third] = parts
    if (parts.length === 1) {
      const kb = await getKnowledgeBase(userId, kbId)
      if (!kb) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      const documents = await listDocuments(userId, kbId)
      return NextResponse.json({ knowledgeBase: publicKb(kb), documents: documents.map(publicDoc) })
    }

    if (second === 'documents' && parts.length === 2) {
      const kb = await getKnowledgeBase(userId, kbId)
      if (!kb) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      // Lane D: no document-cap gate on a READ — being at cap must not
      // stop the owner listing what they have. Cap stays on creation.
      const documents = await listDocuments(userId, kbId, {
        versions: searchParams.get('versions') === 'all' ? 'all' : 'latest',
      })
      return NextResponse.json({ knowledgeBaseId: kbId, documents: documents.map(publicDoc) })
    }

    if (second === 'documents' && parts.length === 3) {
      const versions = await getDocumentVersions(userId, kbId, third)
      if (versions.length === 0) return NextResponse.json({ error: 'Document not found.' }, { status: 404 })
      const latest = versions[versions.length - 1]
      return NextResponse.json({
        documentKey: third,
        knowledgeBaseId: kbId,
        latest: publicDoc(latest),
        versionCount: versions.length,
        versions: versions.map(publicDoc),
      })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return kbErrorResponse(error) ?? errorResponse(error)
  }
}

export async function POST(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const parsedBody = await readJsonObject(req, 2097152)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body

    if (parts.length === 0) {
      const kb = await createKnowledgeBase(userId, { name: body.name, description: body.description })
      return NextResponse.json({ knowledgeBase: publicKb(kb) }, { status: 201 })
    }

    const [kbId, second] = parts

    if (second === 'documents' && parts.length === 2) {
      const kb = await getKnowledgeBase(userId, kbId)
      if (!kb) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      const capped = await documentCapClaim(userId)
      if (capped) return capped
      const name = typeof body.name === 'string' ? body.name : ''
      try {
        if (typeof body.text === 'string') {
          const { document, chunks } = await addDocument(userId, kbId, { name, text: body.text })
          return NextResponse.json({ document: publicDoc(document), chunks }, { status: 201 })
        }
        if (typeof body.url === 'string' && body.url.trim()) {
          const { document, chunks } = await addUrlDocument(userId, kbId, {
            name: name || body.url.trim(),
            url: body.url.trim(),
          })
          return NextResponse.json({ document: publicDoc(document), chunks }, { status: 201 })
        }
      } catch (err) {
        await releaseCapSlot(await getDb(), { userId, kind: 'kb_document' })
        throw err
      }
      await releaseCapSlot(await getDb(), { userId, kind: 'kb_document' })
      return NextResponse.json({ error: 'Provide document text, or a URL to fetch.' }, { status: 400 })
    }

    if (second === 'search' && parts.length === 2) {
      const kb = await getKnowledgeBase(userId, kbId)
      if (!kb) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      const query = typeof body.query === 'string' ? body.query.trim() : ''
      if (!query) return NextResponse.json({ error: 'Query string is required.' }, { status: 400 })
      if (isTooLong(query, MAX_QUESTION_CHARS)) {
        const err = lengthError('query', MAX_QUESTION_CHARS)
        return NextResponse.json({ error: err.error }, { status: err.status })
      }
      const notReady = modelNotReady()
      if (notReady) return notReady
      const queryVector = await generateEmbedding(query)
      const outcome = await hybridSearch({
        userId,
        query,
        queryVector,
        knowledgeBaseId: kbId,
        version: normalizeVersionSelector(body.version),
        topK: await effectiveTopK(userId, body.topK),
      })
      return NextResponse.json({
        knowledgeBaseId: kbId,
        query,
        grounded: outcome.grounded,
        empty: outcome.empty,
        vectorEngine: outcome.vectorEngine,
        results: outcome.hits.map((hit) => ({
          id: hit.id,
          documentId: hit.documentId,
          ...(hit.documentKey ? { documentKey: hit.documentKey } : {}),
          documentName: hit.documentName,
          ...(hit.knowledgeBaseId ? { knowledgeBaseId: hit.knowledgeBaseId } : {}),
          ...(typeof hit.version === 'number' ? { version: hit.version } : {}),
          chunkIndex: hit.chunkIndex,
          text: hit.text,
          vectorScore: hit.vectorScore,
          keywordScore: hit.keywordScore,
          fusedScore: hit.fusedScore,
          grounded: hit.grounded,
        })),
      })
    }

    if (second === 'query' && parts.length === 2) {
      const kb = await getKnowledgeBase(userId, kbId)
      if (!kb) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      const question = typeof body.question === 'string' ? body.question.trim() : ''
      if (!question) return NextResponse.json({ error: 'Question is required.' }, { status: 400 })
      if (isTooLong(question, MAX_QUESTION_CHARS)) {
        const err = lengthError('question', MAX_QUESTION_CHARS)
        return NextResponse.json({ error: err.error }, { status: err.status })
      }
      const notReady = modelNotReady()
      if (notReady) return notReady
      const answer = await answerKbQuestion({
        userId,
        knowledgeBaseId: kbId,
        question,
        version: normalizeVersionSelector(body.version),
        topK: await effectiveTopK(userId, body.topK),
      })
      return NextResponse.json({ knowledgeBaseId: kbId, ...answer })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return kbErrorResponse(error) ?? errorResponse(error)
  }
}

export async function PUT(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const parsedBody = await readJsonObject(req, 2097152)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body

    // New version of a document: PUT /:kbId/documents/:key {text, name?}
    if (parts.length === 3 && parts[1] === 'documents') {
      const [kbId, , documentKey] = parts
      if (typeof body.text !== 'string') {
        return NextResponse.json({ error: 'Document text is required.' }, { status: 400 })
      }
      if (body.name !== undefined && typeof body.name !== 'string') {
        return NextResponse.json({ error: 'name must be text.' }, { status: 400 })
      }
      const { document, chunks } = await editDocument(userId, kbId, documentKey, {
        text: body.text,
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
      })
      return NextResponse.json({ document: publicDoc(document), chunks })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return kbErrorResponse(error) ?? errorResponse(error)
  }
}

export async function PATCH(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const parsedBody = await readJsonObject(req, 2097152)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body

    if (parts.length === 1) {
      const kb = await renameKnowledgeBase(userId, parts[0], { name: body.name, description: body.description })
      if (!kb) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      return NextResponse.json({ knowledgeBase: publicKb(kb) })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return kbErrorResponse(error) ?? errorResponse(error)
  }
}

export async function DELETE(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)

    if (parts.length === 1) {
      const result = await deleteKnowledgeBase(userId, parts[0])
      if (!result) return NextResponse.json({ error: 'Knowledge base not found.' }, { status: 404 })
      return NextResponse.json({ success: true, ...result })
    }

    if (parts.length === 3 && parts[1] === 'documents') {
      const result = await deleteDocument(userId, parts[0], parts[2])
      return NextResponse.json({ success: true, ...result })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return kbErrorResponse(error) ?? errorResponse(error)
  }
}

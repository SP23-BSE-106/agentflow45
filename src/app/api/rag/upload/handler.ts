import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { chunkText } from '@/lib/rag/chunker'
import { generateEmbeddings, EMBEDDING_MODEL, EMBEDDING_DIMENSION } from '@/lib/rag/embeddings'
import { kickOffIndexBuild } from '@/lib/rag/vectorStore'
import { encryptChunkText, decryptChunkText, hashChunkTokens } from '@/lib/rag/chunkCrypto'
import { purgeDocumentsFromAgents } from '@/lib/rag/agentFileScope'
import { validateTextUpload, validatePdfUpload, pdfTextIsEmpty, looksBinaryText } from '@/lib/rag/uploadValidation'
import { createHash } from 'node:crypto'
import { errorResponse, logError } from '@/lib/api/errors'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { planForUser } from '@/lib/billing/plans'
import { checkEntitlement } from '@/lib/billing/entitlements'
import { claimCapSlot, releaseCapSlot } from '@/lib/billing/capClaims'
import { countKbDocuments, recordUsage } from '@/lib/billing/metering'
import type { SubscriptionLike } from '@/lib/payments'

/** Largest file (or pasted text) accepted for upload. Larger files are a 413. */
export const MAX_UPLOAD_FILE_BYTES = 20 * 1024 * 1024 // 20 MB
/** Largest chunk count accepted for one document. More chunks are a 413. */
export const MAX_UPLOAD_CHUNKS = 500
/**
 * File types the uploader accepts — exactly the types the upload forms
 * offer (`.txt,.pdf,.md` on the files page, plus `.json,.csv` on the
 * create page). Anything else is a 415: before this check any file was
 * decoded as UTF-8 text, so a binary upload was ingested as garbage
 * chunks instead of being refused.
 */
export const ALLOWED_UPLOAD_EXTENSIONS = ['.txt', '.md', '.pdf', '.json', '.csv'] as const
/** Embeddings run in bounded-concurrency batches, not one chunk at a time. */
const EMBED_BATCH_CONCURRENCY = 4

function uploadExtension(fileName: string): string {
  const lower = fileName.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot === -1 ? '' : lower.slice(dot)
}

export async function POST(req: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): 10/min per client IP. An upload
  // embeds every chunk locally, so it is the most expensive RAG write —
  // and the 413/415 refusals below still count, so a flood of rejected
  // uploads cannot spin the embedder either.
  const uploadRl = await rateLimit(`rag:upload:${getClientIp(req)}`, { windowMs: 60_000, max: 10 })
  if (!uploadRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: uploadRl.retryAfterMs }, { status: 429 })
  }
  let stage = 'request'
  // Cleanup targets for the outer catch: anything inserted before a failure
  // is deleted, so no failure path — including a timeout mid-embedding —
  // leaves a document row behind. The document row itself is only inserted
  // after embedding succeeds, so a function killed mid-embedding leaves at
  // most orphan chunks, never a listed document with zero chunks.
  let documentId: string | null = null
  let documentObjectId: ObjectId | null = null
  let chunksInserted = false
  let capClaimed = false
  let capUserId: string | null = null
  try {
    stage = 'authentication'
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    // Per-user bucket in addition to the per-IP one (merge round):
    // without a trusted proxy every caller shares the 'direct' IP
    // bucket, so one heavy uploader could starve everyone — and a
    // signed-in abuser rotating addresses still hits their own cap.
    const userRl = await rateLimit(`rag:upload:user:${String(userId)}`, { windowMs: 60_000, max: 10 })
    if (!userRl.ok) {
      return NextResponse.json({ error: 'Too many requests', retryAfterMs: userRl.retryAfterMs }, { status: 429 })
    }

    // AF-020 (merge-3): KB-document entitlement — refuse before any
    // file parsing, chunking or embedding work when the caller's plan
    // is full (Free: 25 documents). Judged on the live rag_documents
    // count; a user with no subscription row is read as Free. The
    // document is metered only once its row exists (below).
    {
      const gateDb = await getDb()
      const userRow = await gateDb.collection('users').findOne({ _id: new ObjectId(userId) })
      const plan = planForUser((userRow ?? {}) as SubscriptionLike)
      const current = await countKbDocuments(gateDb, String(userId))
      const decision = checkEntitlement(plan, 'kb_document', current)
      if (!decision.allowed) {
        return NextResponse.json({ error: decision.reason }, { status: 403 })
      }
    }

    stage = 'file parsing'
    // H8: a body truncated above the framework's clone limit (or a malformed
    // multipart body) makes `formData()` throw, which used to surface as a
    // misleading 500. If the client declared more than the handler's own
    // 20 MB cap, the honest answer is 413; a malformed body is a 400.
    let formData: FormData
    try {
      formData = await req.formData()
    } catch (formErr) {
      const declared = Number(req.headers.get('content-length') || 0)
      if (declared > MAX_UPLOAD_FILE_BYTES) {
        return NextResponse.json(
          { error: `File is too large. Maximum upload size is ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB.` },
          { status: 413 },
        )
      }
      logError('[RAG Upload] FormData parse failed:', formErr)
      return NextResponse.json(
        { error: 'Could not parse the upload. Send the file as multipart form data.' },
        { status: 400 },
      )
    }
    // Both fields can arrive as a File or as plain text, depending on how
    // the caller built the form: `file` is always a File from the upload
    // forms, but `textContent` has been sent both ways. The old code cast
    // `textContent` to `string` unconditionally, so a File there crashed
    // the byte-length check with a TypeError and the upload answered a
    // 500 instead of the 413 chunk cap. Normalise both to text first.
    const fileField = formData.get('file')
    const file: File | null =
      fileField instanceof File ? fileField : null
    const fileAsText: string | null =
      typeof fileField === 'string' ? fileField : null
    const textField = formData.get('textContent')
    let textContent: string | null =
      typeof textField === 'string' ? textField : null
    let textContentFileName: string | null = null
    if (textField instanceof File) {
      textContentFileName = textField.name
      if (textField.size > MAX_UPLOAD_FILE_BYTES) {
        return NextResponse.json(
          { error: `Text content is too large. Maximum upload size is ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB.` },
          { status: 413 },
        )
      }
      textContent = await textField.text()
    }
    // Lane D: 'name' may arrive as a File part; casting it to string
    // stored "[object File]"-style junk. Only a short string counts.
    const nameField = formData.get('name')
    if (nameField !== null && (typeof nameField !== 'string' || nameField.length > 255)) {
      return NextResponse.json({ error: 'name must be a short text field.' }, { status: 400 })
    }
    if (file && textContent) {
      return NextResponse.json(
        { error: 'Send either a file or textContent, not both — nothing was uploaded.' },
        { status: 400 },
      )
    }
    const fileName = (typeof nameField === 'string' && nameField.trim()) || file?.name || textContentFileName || 'Untitled_Document.txt'

    // File-type allow-list (see ALLOWED_UPLOAD_EXTENSIONS above).
    const uploadName = file?.name ?? textContentFileName ?? fileName
    const extension = uploadExtension(uploadName)
    if ((file || textField instanceof File) && !(ALLOWED_UPLOAD_EXTENSIONS as readonly string[]).includes(extension)) {
      return NextResponse.json(
        { error: `Only ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')} files can be uploaded.` },
        { status: 415 },
      )
    }

    let extractedText = ''
    // The extension governs (it already passed the allow-list); the MIME
    // type is client-claimed, so a .txt claiming application/pdf must not
    // be parsed as a PDF, and content sniffing below catches renames.
    const isPdf = !!file && extension === '.pdf'

    if (file) {
      // Upload cap: reject oversized files before reading them further.
      if (file.size > MAX_UPLOAD_FILE_BYTES) {
        return NextResponse.json(
          { error: `File is too large. Maximum upload size is ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB.` },
          { status: 413 },
        )
      }
      const buffer = Buffer.from(await file.arrayBuffer())

      // Content sniffing (Lane 4/7): the extension alone used to be
      // trusted, so binary/PDF bytes renamed to .txt were ingested as
      // garbage chunks and invalid .json was stored as if it were JSON.
      const verdict = isPdf ? validatePdfUpload(buffer) : validateTextUpload(extension, buffer)
      if (!verdict.ok) {
        return NextResponse.json({ error: verdict.error }, { status: verdict.status })
      }

      if (isPdf) {
        // pdf-parse v2.x is class-based: new PDFParse({ data }).getText()
        // The old v1 call style `pdfParse(buffer)` throws, so we must NEVER fall
        // back to decoding raw PDF bytes as UTF-8 — that produced "xref/trailer"
        // garbage chunks instead of readable policy text.
        try {
          const { PDFParse } = await import('pdf-parse')
          const parser = new PDFParse({ data: buffer })
          try {
            const result = await parser.getText()
            extractedText = result.text || ''
          } finally {
            await parser.destroy().catch(() => {})
          }
        } catch (pdfErr) {
          logError('[RAG Upload] PDF text extraction failed:', pdfErr)
          // Only the file's own problem is reported. An earlier version
          // appended an internal diagnostics dump (which PDF packages and
          // versions are installed on this server) to the client-facing
          // error — that is server internals, not something the uploader
          // can act on, so it stays in the server log only.
          return NextResponse.json(
            {
              error: 'Could not extract text from this PDF. It may be corrupted, password-protected, or scanned (image-only) PDF with no text layer. Please upload a text-based PDF, .txt, or .md file.',
            },
            { status: 422 }
          )
        }
      } else {
        extractedText = new TextDecoder('utf-8').decode(buffer)
      }
    } else if (fileAsText) {
      // `file` sent as a plain-text field rather than a File part.
      if (Buffer.byteLength(fileAsText, 'utf-8') > MAX_UPLOAD_FILE_BYTES) {
        return NextResponse.json(
          { error: `Text content is too large. Maximum upload size is ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB.` },
          { status: 413 },
        )
      }
      extractedText = fileAsText
    } else if (textContent) {
      if (Buffer.byteLength(textContent, 'utf-8') > MAX_UPLOAD_FILE_BYTES) {
        return NextResponse.json(
          { error: `Text content is too large. Maximum upload size is ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB.` },
          { status: 413 },
        )
      }
      extractedText = textContent
    } else {
      return NextResponse.json({ error: 'No file or text content provided' }, { status: 400 })
    }

    if (isPdf && pdfTextIsEmpty(extractedText)) {
      // Scanned/image-only (or blank) PDF: extraction "succeeded" with
      // only page markers. Refuse plainly instead of storing an empty
      // document that lists as Ready with nothing in it.
      return NextResponse.json(
        {
          error:
            'No readable text was found in this PDF. It is probably a scanned (image-only) PDF with no text layer. Upload a text-based PDF, or a .txt/.md version of the document.',
        },
        { status: 422 },
      )
    }
    if (!extractedText.trim()) {
      return NextResponse.json({ error: 'Extracted document content is empty' }, { status: 400 })
    }
    if (!isPdf && looksBinaryText(extractedText)) {
      // Pasted-text path: same honesty as the file path — binary garbage
      // must not become chunks.
      return NextResponse.json(
        { error: 'This content does not look like readable text, so it was not uploaded.' },
        { status: 415 },
      )
    }

    // Safety net: never ingest raw PDF binary as if it were document text.
    if (isPdf && (extractedText.startsWith('%PDF-') || extractedText.includes('startxref'))) {
      console.error('[RAG Upload] Extraction returned raw PDF structure data — rejecting upload.')
      return NextResponse.json(
        { error: 'PDF text extraction produced raw PDF data instead of readable text. Upload rejected.' },
        { status: 422 }
      )
    }


    stage = 'database connection'
    const db = await getDb()
    const documents = db.collection('rag_documents')
    const chunksColl = db.collection('rag_chunks')

    // Duplicate surfacing: identical content already in the library is
    // still stored if the user insists (agents select by document), but
    // the response says so instead of silently doubling the file and
    // eating the plan cap. Hash of the extracted text, owner-scoped.
    const contentHash = createHash('sha256').update(extractedText, 'utf8').digest('hex')
    const duplicateDoc = await documents.findOne({ userId, contentHash })

    // Chunk BEFORE inserting anything, so both caps are enforced before a
    // document row exists: too many chunks is a 413 with nothing to roll back.
    const textChunks = chunkText(extractedText, { chunkSize: 500, overlap: 50 })

    if (textChunks.length === 0) {
      return NextResponse.json({ error: 'No text chunks generated from document' }, { status: 400 })
    }
    if (textChunks.length > MAX_UPLOAD_CHUNKS) {
      // Honest cap: the document is refused whole — never silently
      // truncated to the first 500 chunks — and nothing is stored.
      return NextResponse.json(
        { error: `Document produces ${textChunks.length} chunks, over the maximum of ${MAX_UPLOAD_CHUNKS}, so nothing was stored. Split it into smaller documents.` },
        { status: 413 },
      )
    }

    // The document id is minted up front; the row itself is inserted only
    // after embedding and chunk storage succeed.
    documentObjectId = new ObjectId()
    documentId = documentObjectId.toString()

    // 1. Generate embeddings in bounded-concurrency batches, then store them.
    // generateEmbeddings() throws instead of falling back to a fake vector,
    // so a failure here must abort the upload rather than persist garbage
    // vectors — and with no document row inserted yet, there is nothing to
    // roll back.

    const chunkRecords: Array<Record<string, unknown>> = []
    stage = 'embedding generation'
    try {
      const vectors = await generateEmbeddings(textChunks, EMBED_BATCH_CONCURRENCY)
      // 1:1 or nothing: a short/holed vector list used to store fewer
      // chunks than totalChunks reported, silently losing the rest of
      // the document. Validate the whole batch before building records.
      if (!Array.isArray(vectors) || vectors.length !== textChunks.length) {
        throw new Error(
          `Expected ${textChunks.length} embeddings, received ${Array.isArray(vectors) ? vectors.length : 'none'}`
        )
      }
      for (const [index, vector] of vectors.entries()) {
        if (
          !Array.isArray(vector) ||
          vector.length !== EMBEDDING_DIMENSION ||
          !vector.every((v) => typeof v === 'number' && Number.isFinite(v))
        ) {
          throw new Error(
            `Expected ${EMBEDDING_DIMENSION}-dim finite embedding at index ${index}`
          )
        }
        chunkRecords.push({
          documentId,
          userId,
          chunkIndex: index,
          chunkCount: textChunks.length,
          text: encryptChunkText(textChunks[index]),
          tokenHashes: hashChunkTokens(textChunks[index]),
          embedding: vector,
          embeddingModel: EMBEDDING_MODEL,
          createdAt: new Date(),
        })
      }
    } catch (err) {
      logError('[RAG Upload] Embedding failed:', err)
      // Never echo the raw error; errorResponse maps a down database to 503.
      return errorResponse(err, 'Embedding failed. Try again.')
    }

    if (chunkRecords.length !== textChunks.length) {
      return NextResponse.json({ error: 'Failed to generate embeddings for every chunk. Nothing was stored.' }, { status: 500 })
    }

    // 2. Store chunks first, then the document row — in that order, so a
    // failure between them leaves orphan chunks (invisible, unlisted) rather
    // than a listed document with zero chunks.
    stage = 'chunk insert'
    try {
      await chunksColl.insertMany(chunkRecords)
      chunksInserted = true
    } catch (dbErr: unknown) {
      logError('[RAG Upload] MongoDB insert error:', dbErr)
      // Never echo the raw error; errorResponse maps a down database to 503.
      return errorResponse(dbErr)
    }

    // 3. Save Document Record with safe data types.
    // Claim the document slot atomically right before the row exists
    // (Lane B): the gate at the top ran before embedding, and
    // count-then-insert let parallel uploads overshoot the cap.
    {
      const userRow = await db.collection('users').findOne({ _id: new ObjectId(userId) })
      const plan = planForUser((userRow ?? {}) as SubscriptionLike)
      const current = await countKbDocuments(db, String(userId))
      const claim = await claimCapSlot(db, {
        userId: String(userId),
        kind: 'kb_document',
        plan,
        currentCount: current,
      })
      if (!claim.claimed) {
        await chunksColl.deleteMany({ documentId, userId }).catch(() => {})
        return NextResponse.json({ error: claim.reason }, { status: 403 })
      }
      capClaimed = true
      capUserId = String(userId)
    }
    const now = new Date()
    const docRecord = {
      _id: documentObjectId,
      userId: String(userId), // Ensure string type
      name: String(fileName), // Ensure string type
      source: {
        type: file ? 'file' : 'text',
        filename: String(fileName),
      },
      contentHash,
      preview: encryptChunkText(
        String(extractedText.slice(0, 200)) + (extractedText.length > 200 ? '...' : ''),
      ),
      createdAt: now,
    }

    stage = 'document insert'
    try {
      await documents.insertOne(docRecord)
    } catch (dbErr: unknown) {
      if (capClaimed) await releaseCapSlot(db, { userId: String(userId), kind: 'kb_document' })
      logError('[RAG Upload] Document insert error:', dbErr)
      // Roll the chunks back: without the document row they would be orphans.
      await chunksColl.deleteMany({ documentId, userId }).catch(() => {})
      // Never echo the raw error; errorResponse maps a down database to 503.
      return errorResponse(dbErr)
    }

    // AF-020 (merge-3): meter the new document. Best-effort: the row
    // already exists, so a metering failure must not turn a successful
    // upload into an error response.
    recordUsage(db, { userId: String(userId), kind: 'kb_document' }).catch((error) =>
      logError('rag upload usage metering', error),
    )

    // Make sure the Atlas vector index exists for this collection. Never block
    // the response on the build (it takes ~35s); retrieval falls back to an
    // exact cosine scan until the index is queryable.
    kickOffIndexBuild()

    return NextResponse.json({
      success: true,
      documentId,
      fileName,
      totalChunks: textChunks.length,
      embeddingModel: EMBEDDING_MODEL,
      ...(duplicateDoc
        ? {
            duplicate: true,
            duplicateOf: String(duplicateDoc._id),
            duplicateName: typeof duplicateDoc.name === 'string' ? duplicateDoc.name : null,
          }
        : { duplicate: false }),
      message: duplicateDoc
        ? 'Document ingested, chunked, and embedded. Note: identical content was already in your files.'
        : 'Document ingested, chunked, and embedded.',
    })
  } catch (error: unknown) {
    logError('[RAG Upload] Error:', error)
    // A database failure must answer 503 with a plain-words message, never
    // the raw error (which names server config, e.g. `MONGODB_URI is not
    // set`). Other failures keep the stage context — it says what the
    // upload was doing, not how the server is configured.
    // Roll back on EVERY failure path: delete any chunks stored for this
    // document and the document row itself, so a failed upload leaves
    // nothing listed and nothing orphaned behind it.
    if (documentId) {
      try {
        const db = await getDb()
        if (chunksInserted) {
          await db.collection('rag_chunks').deleteMany({ documentId }).catch(() => {})
        }
        if (documentObjectId) {
          await db.collection('rag_documents').deleteOne({ _id: documentObjectId }).catch(() => {})
        }
        if (capClaimed && capUserId) {
          await releaseCapSlot(db, { userId: capUserId, kind: 'kb_document' })
        }
      } catch {
        // Cleanup is best-effort; the original error is what the caller gets.
      }
    }
    return errorResponse(error, `Upload failed during ${stage}. Try again.`)
  }
}

export async function GET(req: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): listing documents is a read, 60/min.
  const listRl = await rateLimit(`rag:upload:list:${getClientIp(req)}`, { windowMs: 60_000, max: 60 })
  if (!listRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: listRl.retryAfterMs }, { status: 429 })
  }
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = payload.sub

    const db = await getDb()
    const docs = await db
      .collection('rag_documents')
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray()

    const formattedDocs = await Promise.all(
      docs.map(async (doc) => {
        const documentId = doc._id.toString()
        const chunkCount = await db
          .collection('rag_chunks')
          .countDocuments({ documentId, userId })

        // "Fresh" means written by the model currently in use. Chunks embedded
        // by an older model still have a vector but will not match the Atlas
        // index, which is exactly what Rebuild Embeddings is for — so the table
        // reports it instead of calling every document Active.
        const embeddedCount = await db
          .collection('rag_chunks')
          .countDocuments({ documentId, userId, embeddingModel: EMBEDDING_MODEL })

        // One corrupt preview must not 500 the whole list, and ciphertext
        // must never be shown as if it were the preview text.
        let preview = ''
        try {
          preview = decryptChunkText(typeof doc.preview === 'string' ? doc.preview : '')
        } catch {
          preview = '(preview unavailable)'
        }
        return {
          id: documentId,
          name: typeof doc.name === 'string' && doc.name ? doc.name : 'Untitled document',
          preview,
          chunks: chunkCount,
          embedded: embeddedCount,
          createdAt: doc.createdAt,
        }
      })
    )

    return NextResponse.json({ documents: formattedDocs })
  } catch (error: unknown) {
    logError('[RAG Upload] List error:', error)
    return errorResponse(error)
  }
}

/**
 * DELETE /api/rag/upload
 * Remove a single document (JSON body: { documentId }) or the whole knowledge
 * base (JSON body: { all: true }) together with its chunks.
 * Query params ?documentId=... / ?all=1 are also accepted.
 * Only affects the authenticated user's data.
 */
export async function DELETE(req: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): deleting documents — including
  // wiping the whole knowledge base — is a write, 30/min.
  const delRl = await rateLimit(`rag:upload:clear:${getClientIp(req)}`, { windowMs: 60_000, max: 30 })
  if (!delRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: delRl.retryAfterMs }, { status: 429 })
  }
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })

    let payload
    try {
      payload = await verifyJwtSession(token)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    const userId = String(payload.sub)

    // Accept both a JSON body ({ documentId } or { all: true }) and query
    // params (?documentId=... or ?all=1).
    const rawBody = await req.json().catch(() => null)
    if (rawBody !== null && (typeof rawBody !== 'object' || Array.isArray(rawBody))) {
      return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 })
    }
    const body = (rawBody ?? {}) as Record<string, unknown>
    if (body.all !== undefined && typeof body.all !== 'boolean') {
      return NextResponse.json({ error: 'all must be true or false.' }, { status: 400 })
    }
    if (body.documentId !== undefined && typeof body.documentId !== 'string') {
      return NextResponse.json({ error: 'documentId must be a string id.' }, { status: 400 })
    }
    const { searchParams } = new URL(req.url)
    const documentId =
      (typeof body.documentId === 'string' && body.documentId) ||
      searchParams.get('documentId') ||
      null
    const all = body.all === true || searchParams.get('all') === '1'
    // Lane D: all + a specific documentId is ambiguous and destructive —
    // 'all' used to win silently and wipe the whole library.
    if (all && documentId) {
      return NextResponse.json(
        { error: 'Send either documentId or all: true, not both — nothing was deleted.' },
        { status: 400 },
      )
    }

    const db = await getDb()
    const documents = db.collection('rag_documents')
    const chunksColl = db.collection('rag_chunks')

    if (all) {
      const doomed = await documents.find({ userId }, { projection: { _id: 1 } }).toArray()
      const chunkResult = await chunksColl.deleteMany({ userId })
      const docResult = await documents.deleteMany({ userId })
      // Deleted files leave every agent's selection too — no agent may
      // keep pointing at (or listing) a file that no longer exists.
      await purgeDocumentsFromAgents(db, userId, doomed.map((d) => String(d._id)))
      for (let i = 0; i < docResult.deletedCount; i++) {
        await releaseCapSlot(db, { userId, kind: 'kb_document' })
      }
      return NextResponse.json({
        success: true,
        deletedDocuments: docResult.deletedCount,
        deletedChunks: chunkResult.deletedCount,
      })
    }

    if (!documentId || !ObjectId.isValid(documentId)) {
      return NextResponse.json({ error: 'Valid documentId is required (or pass all: true)' }, { status: 400 })
    }

    // Existence + ownership FIRST: the old order deleted chunks before
    // checking the document, so a delete of a missing (or foreign)
    // document could still destroy chunk rows and then answer 404.
    const existing = await documents.findOne({ _id: new ObjectId(documentId), userId })
    if (!existing) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 })
    }
    // Chunks first, then the row: a failure between them leaves an empty
    // listed document (visible, deletable) rather than orphan chunks that
    // whole-library retrieval would still answer from.
    const chunkResult = await chunksColl.deleteMany({ documentId, userId })
    const docResult = await documents.deleteOne({ _id: new ObjectId(documentId), userId })
    if (docResult.deletedCount === 0) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 })
    }
    await purgeDocumentsFromAgents(db, userId, [documentId])
    await releaseCapSlot(db, { userId, kind: 'kb_document' })

    return NextResponse.json({
      success: true,
      deletedChunks: chunkResult.deletedCount,
    })
  } catch (error) {
    logError('[RAG Upload] Delete error:', error)
    return errorResponse(error)
  }
}

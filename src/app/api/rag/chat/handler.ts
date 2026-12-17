import { NextRequest, NextResponse } from 'next/server'
import type { Db } from 'mongodb'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getDb } from '@/lib/mongo/mongo'
import { normalizeRunSteps, type RunStep } from '@/app/api/agents/runs/handler'
import { generateEmbedding, getEmbeddingModelState, warmUpEmbeddingModel, embeddingModelNotReadyBody, EMBEDDING_MODEL_RETRY_AFTER_SECONDS } from '@/lib/rag/embeddings'
import { searchChunks } from '@/lib/rag/vectorStore'
import {
  extractCitedNames,
  filterGroundedHits,
  hasUsableTopK,
  NO_DOCUMENTS_MESSAGE,
  NO_RELEVANT_DOCUMENTS_MESSAGE,
  PARTIAL_EVIDENCE_RULE,
  resolveTopK,
  SIMILARITY_THRESHOLD,
  trimToContextBudget,
} from '@/lib/rag/grounding'
import { enrichSources } from '@/lib/rag/sources'
import { isSmallTalk, SMALL_TALK_SYSTEM_PROMPT } from '@/lib/rag/smallTalk'
import { chatCompletion } from '@/lib/llm'
import { MAX_QUESTION_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { errorResponse, logError } from '@/lib/api/errors'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

/**
 * POST /api/rag/chat
 *
 * RAG-augmented chat endpoint:
 * 1. Retrieves relevant document chunks from the user's knowledge base
 *    (local embedding + Atlas vector index, exact-cosine fallback)
 * 2. Sends the user question + retrieved context to the LLM
 * 3. Returns an intelligent, grounded answer
 *
 * Grounding rules (P1-4): only chunks at or above SIMILARITY_THRESHOLD
 * count. An empty knowledge base, or documents that do not contain an
 * answer, produce a plain refusal — never a general-knowledge answer to a
 * grounded question. A retrieval failure is a 502, not a silent fallback
 * to ungrounded text.
 *
 * Run-summary questions (contract S3, run-step-summary fix) are the one
 * exception to the documents-only rule: when the question asks what a
 * workflow run did, the caller's own recent exec runs WITH stored steps
 * are appended as a second context block. The run block never leaks
 * another user's runs (the query is scoped to userId), and ordinary
 * document questions still answer from documents only — the refusals
 * above still fire whenever nothing (documents or runs) answers.
 */

/** How many of the caller's recent exec runs a run-summary answer may draw on. */
const RUN_CONTEXT_RUNS = 3
/** Hard cap on the run-context block so a long run history cannot bloat the prompt. */
const MAX_RUN_CONTEXT_CHARS = 6_000

/**
 * Irrelevant-question rule for RAG chat (Job 9, I6, D1) — the frozen
 * canonical sentence, adapted to this chat's scope: what this chat can
 * answer is the user's documents and their workflow runs. It goes into
 * the Step 2 generation prompt below, so when context IS retrieved the
 * model refuses an irrelevant question directly instead of answering
 * from the context or asking for clarification. Greetings never reach
 * it — the small-talk path above returns first.
 */
export const RAG_IRRELEVANT_RULE =
  'If the question is not related to your documents or to your workflow runs, say so directly in plain words in one short sentence, then add one short line saying what this chat does help with, and stop. Do not answer the question, do not make up an answer, and do not ask the user to clarify it.'

/**
 * Deterministic refusal for a question asked when the chat has nothing
 * to answer from — no documents and no stored runs (Job 9, I6). The
 * direct irrelevant sentence opens it, then one line on what the chat
 * does help with, then the original no-documents refusal verbatim
 * (upload a document first; never guess from general knowledge), so
 * the remedy is unchanged. The on-topic-but-undocumented refusal
 * (NO_RELEVANT_DOCUMENTS_MESSAGE — documents exist but none answers)
 * is deliberately NOT this message: the two refusals stay distinct
 * (I7). Known limit: this path cannot judge relevance — a relevant
 * question asked before any upload gets this wording too — which is
 * why the message keeps the upload-first remedy; the rule above is
 * the site that judges relevance when context exists.
 */
export const RAG_IRRELEVANT_MESSAGE =
  'This question is not related to your documents or your workflow runs, so I cannot answer it here. ' +
  'I can help with questions about the documents you upload and about your workflow runs. ' +
  NO_DOCUMENTS_MESSAGE

/**
 * Run-summary intent — the rule (Lane B design):
 * the question names a run/workflow/execution AND asks about its steps or
 * for a summary of it ("summarise my last run", "what did each step do",
 * "what happened in my workflow run", "why did the run fail"). Either half
 * alone is not intent: "how do I run the tool?" names a run-word but asks
 * nothing about a past run, and "what steps do I follow?" names steps but
 * no run — both keep the documents-only path. A bare "what did the steps
 * do" counts even without a run-word, because it can only mean a run.
 */
function isRunSummaryIntent(question: string): boolean {
  const q = question.toLowerCase()
  const runNoun = /\b(runs?|workflows?|executions?)\b/.test(q)
  const stepOrSummaryCue =
    /\b(steps?|summar\w*|what did|what happened|how did|went wrong|failed?|did it do|did it)\b/.test(q) ||
    /\b(last|latest|recent|my)\b[^.]{0,24}\b(runs?|workflows?)\b/.test(q)
  const bareStepAsk = /\bwhat did (each|the|every) steps?\b/.test(q) || /\bsteps? did\b/.test(q)
  return (runNoun && stepOrSummaryCue) || bareStepAsk
}

function formatRunStepsBlock(
  run: { agentName?: unknown; status?: unknown; createdAt?: unknown; input?: unknown },
  steps: RunStep[],
  index: number,
): string {
  const lines: string[] = []
  const label =
    typeof run.agentName === 'string' && run.agentName ? run.agentName : 'workflow run'
  const when = run.createdAt ? new Date(String(run.createdAt)).toISOString() : 'unknown time'
  const input = typeof run.input === 'string' && run.input ? run.input.slice(0, 200) : ''
  lines.push(
    `Run ${index + 1} (${label}) — status ${String(run.status ?? 'unknown')} — ${when}${input ? ` — input: "${input}"` : ''}`,
  )
  steps.forEach((step, i) => {
    const state = step.status === 'failed' ? 'FAILED' : step.status === 'skipped' ? 'skipped' : 'ok'
    const did = step.summary || '(no output recorded)'
    const failedBecause =
      step.status === 'failed' && step.error ? ` — failed because: ${step.error}` : ''
    lines.push(
      `  ${i + 1}. ${step.name}${step.type ? ` (${step.type})` : ''} — ${state} — ${did} — ${step.durationMs} ms${failedBecause}`,
    )
  })
  return lines.join('\n')
}

/**
 * Loads the caller's most recent exec runs that actually recorded steps.
 * Scoped to the caller's own userId — never another user's runs. Returns
 * an empty block when the caller has no run with steps, so the caller
 * falls through to the normal document flow (and its honest refusals).
 */
async function loadRecentRunStepsContext(
  db: Db,
  userId: string,
): Promise<{ text: string; runsUsed: number; stepsUsed: number }> {
  const rows = await db
    .collection('workflow_runs')
    .find({ userId, kind: 'exec' })
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray()
  const blocks: string[] = []
  let stepsUsed = 0
  for (const row of rows) {
    if (blocks.length >= RUN_CONTEXT_RUNS) break
    const steps = normalizeRunSteps(
      (row as Record<string, unknown>).steps ??
        (row as Record<string, unknown>).nodeResults ??
        (row as Record<string, unknown>).trace,
    )
    if (steps.length === 0) continue
    blocks.push(formatRunStepsBlock(row as Record<string, unknown>, steps, blocks.length))
    stepsUsed += steps.length
  }
  if (blocks.length === 0) return { text: '', runsUsed: 0, stepsUsed: 0 }
  const text = blocks.join('\n\n').slice(0, MAX_RUN_CONTEXT_CHARS)
  return { text, runsUsed: blocks.length, stepsUsed }
}
export async function POST(req: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): 30/min per client IP — chat
  // embeds the question and calls an LLM, so it is not a cheap read.
  const chatRl = await rateLimit(`rag:chat:${getClientIp(req)}`, { windowMs: 60_000, max: 30 })
  if (!chatRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: chatRl.retryAfterMs }, { status: 429 })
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

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 })
    }
    const { question } = body
    // Explicit topK wins; absent/junk falls back to the saved workspace
    // default (resolved below once the DB is open), then 3 — the same
    // precedence /api/execute uses, so the Settings choice applies here
    // instead of being silently overridden by a hardcoded 3.
    const requestedTopK = body.topK
    // File scoping (2026-12-16): when the caller names a document scope
    // (an agent's selected files, or [] after detaching files from a
    // test), retrieval is limited to exactly those documents. Absent
    // scope keeps this endpoint's whole-library "Your files" behaviour.
    // Lane D: a present-but-wrong-typed scope used to become undefined =
    // whole-library retrieval (scope silently WIDENED). Present means
    // strict: an array of valid ids, or a 400. [] stays "no files".
    if (
      body.documentIds !== undefined &&
      (!Array.isArray(body.documentIds) ||
        body.documentIds.length > 100 ||
        body.documentIds.some(
          (id: unknown) => typeof id !== 'string' || !id.trim() || id.length > 128,
        ))
    ) {
      return NextResponse.json(
        { error: 'documentIds must be a list of document ids.' },
        { status: 400 },
      )
    }
    const documentScope: string[] | undefined =
      body.documentIds === undefined ? undefined : [...new Set(body.documentIds as string[])]

    if (typeof question !== 'string' || !question.trim()) {
      return NextResponse.json({ error: 'Question is required' }, { status: 400 })
    }
    if (isTooLong(question, MAX_QUESTION_CHARS)) {
      const err = lengthError('question', MAX_QUESTION_CHARS)
      return NextResponse.json({ error: err.error }, { status: err.status })
    }

    // ── Small talk: greetings and everyday chat get a direct reply ─────
    // A greeting is not a grounded question — there is nothing to retrieve
    // for it, so it must not hit the "no documents" / "no relevant
    // documents" refusals below. Only whole-message small talk takes this
    // path (see isSmallTalk); anything with real content still goes
    // through retrieval, so factual questions can never dodge grounding
    // by starting with a greeting.
    // (Ported from fix/rag-chat-greetings @ 3990830 in the no-auth repo;
    // adapted only for the session user: userId is payload.sub here, not
    // LOCAL_OWNER_ID.)
    if (isSmallTalk(question)) {
      const completion = await chatCompletion({ system: SMALL_TALK_SYSTEM_PROMPT, prompt: question })
      if (!completion.ok) {
        // Lane D: never fabricate a greeting as if the model answered.
        return NextResponse.json(
          { error: 'No AI service could answer just now. Try again in a moment.' },
          { status: 502 },
        )
      }
      const answer = completion.text
      return NextResponse.json({
        question,
        answer,
        grounded: false,
        model: completion.model,
        provider: completion.provider,
        sources: [],
        debugInfo: { userId, chunksFound: 0, groundedFound: 0, similarityThreshold: SIMILARITY_THRESHOLD, embeddingError: null },
      })
    }

    const db = await getDb()
    const workspaceSettings = hasUsableTopK(requestedTopK)
      ? null
      : await db.collection('workspace_settings').findOne({ userId })
    const topK = resolveTopK(requestedTopK, workspaceSettings?.defaults?.topK)

    // ── Run-summary intent (contract S3) ───────────────────────────────
    // Only a run-summary question loads run context, and only runs that
    // recorded steps count — an empty block leaves every refusal below
    // exactly as it was.
    const runContext = isRunSummaryIntent(question)
      ? await loadRecentRunStepsContext(db, userId)
      : { text: '', runsUsed: 0, stepsUsed: 0 }

    const chunkCount = await db.collection('rag_chunks').countDocuments(documentScope ? { userId, documentId: { $in: documentScope } } : { userId })

    // ── Empty knowledge base: refuse before any embedding or LLM call ───
    // Unless the run record itself answers: a run-summary question with
    // stored steps is answerable with no documents at all.
    if (chunkCount === 0 && !runContext.text) {
      return NextResponse.json({
        question,
        // A named scope with no chunks means the selected files were
        // deleted or detached — not that the library is empty. Say which.
        answer: documentScope
          ? 'The files selected for this chat are no longer available — they may have been deleted from Your Files. Re-select files that still exist, then ask again. I will not guess from general knowledge.'
          : RAG_IRRELEVANT_MESSAGE,
        grounded: false,
        model: null,
        provider: null,
        sources: [],
        debugInfo: { userId, chunksFound: 0, groundedFound: 0, similarityThreshold: SIMILARITY_THRESHOLD, embeddingError: null, runsUsed: 0, stepsUsed: 0 },
      })
    }

    // H12: honest retryable 503 while the embedding model is still
    // downloading on a fresh environment, instead of a 500 from the
    // retrieval catch below. A run-summary question with stored steps
    // does not need embeddings at all, so it skips the 503 (and the
    // retrieval below) and answers from the run record.
    const embeddingState = getEmbeddingModelState()
    if (embeddingState.state !== 'ready') {
      if (embeddingState.state === 'cold' || embeddingState.state === 'failed') warmUpEmbeddingModel()
      if (!runContext.text) {
        return NextResponse.json(embeddingModelNotReadyBody(), {
          status: 503,
          headers: { 'Retry-After': String(EMBEDDING_MODEL_RETRY_AFTER_SECONDS) },
        })
      }
    }
    const embeddingReady = embeddingState.state === 'ready'

    // ── Step 1: RAG Retrieval ──────────────────────────────────────────
    let ragContext = ''
    let ragSources: { text: string; similarity: number; documentId: string; documentName: string | null; chunkIndex: number }[] = []
    let engine: string = 'exact-cosine'
    let retrievedCount = 0

    if (chunkCount > 0 && embeddingReady) {
    try {
      const queryVector = await generateEmbedding(question)
      const outcome = await searchChunks({ userId, queryVector, topK, ...(documentScope ? { documentIds: documentScope } : {}) })
      engine = outcome.engine
      retrievedCount = outcome.hits.length
      const grounded = filterGroundedHits(outcome.hits)

      // ── Documents exist but none of them answers this question ───────
      // Unless the run record answers it: a run-summary question with
      // stored steps proceeds with the run context alone.
      if (grounded.length === 0) {
        if (!runContext.text) {
          return NextResponse.json({
            question,
            answer: NO_RELEVANT_DOCUMENTS_MESSAGE,
            grounded: false,
            model: null,
            provider: null,
            sources: [],
            debugInfo: { userId, chunksFound: retrievedCount, groundedFound: 0, similarityThreshold: SIMILARITY_THRESHOLD, engine, embeddingError: null, runsUsed: 0, stepsUsed: 0 },
          })
        }
      } else {

        // Label every passage with its real document name (never
        // invented — enrichSources yields null for unknown rows) so
        // the model can cite by source and the reader can check it.
        // Budget-trim whole lowest-ranked chunks; ragSources is the
        // trimmed list, so returned sources are exactly the chunks
        // put in the prompt.
        const enriched = await enrichSources(grounded, userId)
        const labelled = grounded.map((hit, i) => ({
          text: hit.text,
          documentId: hit.documentId,
          similarity: hit.similarity,
          documentName: enriched[i]?.documentName ?? null,
          chunkIndex: hit.chunkIndex,
        }))
        ragSources = trimToContextBudget(labelled)
        ragContext = ragSources
          .map(
            (s, i) =>
              `[Passage ${i + 1} — Source: ${s.documentName ?? 'Untitled document'}, chunk ${s.chunkIndex + 1}]:\n${s.text}`,
          )
          .join('\n\n')
      }
    } catch (ragError) {
      // A retrieval failure is a 502 — unless the run record can answer
      // on its own, in which case the run context carries the answer.
      if (!runContext.text) {
        logError('[rag/chat] RAG retrieval failed:', ragError)
        return NextResponse.json(
          {
            error: 'Retrieval failed. Try again in a moment.',
            debugInfo: { userId, chunksFound: 0, groundedFound: 0, similarityThreshold: SIMILARITY_THRESHOLD, embeddingError: null, runsUsed: 0, stepsUsed: 0 },
          },
          { status: 502 },
        )
      }
      logError('[rag/chat] RAG retrieval failed, answering from run context:', ragError)
    }
    }

    // ── Step 2: LLM Generation with grounded context only ──────────────
    // The run block is a second context source, used ONLY for run-summary
    // questions; document questions still see documents only.
    const runBlock = runContext.text
      ? `\n\n--- WORKFLOW RUN CONTEXT ---\n${runContext.text}\n--- END WORKFLOW RUN CONTEXT ---`
      : ''
    const systemPrompt = `You are a helpful AI assistant. Answer the user's question using ONLY the following retrieved knowledge base documents as context. If the answer is not found in the context, say so clearly. ${PARTIAL_EVIDENCE_RULE} When you use a passage, cite it as Source: <document name> using only the names in the passage labels — never cite a document that is not labelled there. ${RAG_IRRELEVANT_RULE} Be concise but natural, human-friendly, and conversational.${runBlock ? '\nIf the user asks about a workflow run or what its steps did, answer from the WORKFLOW RUN CONTEXT below instead: name what each step did, how long it took, and why a failed step failed. Never claim there is no information about a run when the WORKFLOW RUN CONTEXT lists its steps.' : ''}

--- KNOWLEDGE BASE CONTEXT ---
${ragContext || '(no knowledge base passages were retrieved for this question)'}
--- END CONTEXT ---${runBlock}`

    const completion = await chatCompletion({
      system: systemPrompt,
      prompt: question,
    })

    const fallbackContext = [ragContext, runContext.text].filter(Boolean).join('\n\n')
    const answer = completion.ok
      ? completion.text
      : `[LLM unavailable — showing matched content]\n\n${fallbackContext}`

    if (!completion.ok) {
      logError('[rag/chat] no inference provider accepted the request', JSON.stringify(completion.failures))
    }

    // Citation truthfulness: a `Source: <name>` the retrieval never
    // returned is an invented citation — flag it and do not present
    // the answer as grounded (same rule as the workflow answer node).
    const cited = extractCitedNames(answer)
    const realNames = new Set(
      ragSources.map((s) => s.documentName?.toLowerCase()).filter(Boolean),
    )
    const invented = cited.filter((name) => !realNames.has(name.toLowerCase()))
    const citationCheck = { cited, invented }

    return NextResponse.json({
      question,
      answer,
      grounded: completion.ok && invented.length === 0 && (ragSources.length > 0 || Boolean(runContext.text)),
      citationCheck,
      model: completion.model,
      provider: completion.provider,
      sources: ragSources.map((s) => ({
        text: s.text.slice(0, 200) + (s.text.length > 200 ? '...' : ''),
        similarity: s.similarity,
        documentId: s.documentId,
        documentName: s.documentName,
        chunkIndex: s.chunkIndex,
      })),
      debugInfo: { userId, chunksFound: retrievedCount, groundedFound: ragSources.length, similarityThreshold: SIMILARITY_THRESHOLD, engine, embeddingError: null, runsUsed: runContext.runsUsed, stepsUsed: runContext.stepsUsed },
    })
  } catch (error: unknown) {
    logError('RAG Chat Error:', error)
    // Never echo the raw error: it can name server config or provider
    // internals. errorResponse maps a down database to 503, the rest to a
    // generic 500.
    return errorResponse(error, 'RAG chat failed. Try again.')
  }
}

import type { NextRequest } from 'next/server'

import { dispatch, type DispatchContext } from '@/lib/api/routeDispatch'

import * as chat from './chat/handler'
import * as query from './query/handler'
import * as reindex from './reindex/handler'
import * as status from './status/handler'
import * as upload from './upload/handler'

// The first upload can download and initialise the local embedding model
// before it embeds the document. Vercel's default function timeout is too
// short for that cold start, so keep the RAG dispatcher alive for 60 seconds.
export const runtime = 'nodejs'
export const maxDuration = 60

/** `/api/rag/upload` also serves `GET` (list documents) and `DELETE` (clear). */
const routes = {
  chat,
  query,
  reindex,
  status,
  upload,
}

function handle(method: string) {
  return (request: NextRequest, ctx: DispatchContext) =>
    dispatch(routes, method, request, ctx)
}

/**
 * Vercel function-budget fold: this is the old `[[...path]]/route.ts`
 * dispatch table, moved verbatim — the single `/api/[[...path]]`
 * dispatcher calls it with the path segments after `/api/<area>`.
 * No URL, method, auth or response behaviour changed.
 */
export function handleRag(method: string, request: NextRequest, path: string[]) {
  return handle(method)(request, { params: Promise.resolve({ path }) })
}

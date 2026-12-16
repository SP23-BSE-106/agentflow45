import type { NextRequest } from 'next/server'

import { dispatch, type DispatchContext } from '@/lib/api/routeDispatch'

import * as apiKeys from './api-keys/handler'
import * as connections from './connections/handler'
import * as llmTest from './llm-test/handler'
import * as system from './system/handler'
import * as testKey from './test-key/handler'
import * as workspace from './workspace/handler'

const routes = {
  'api-keys': apiKeys,
  connections,
  'llm-test': llmTest,
  system,
  'test-key': testKey,
  workspace,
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
export function handleSettings(method: string, request: NextRequest, path: string[]) {
  return handle(method)(request, { params: Promise.resolve({ path }) })
}

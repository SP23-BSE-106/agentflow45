/**
 * The ONE auth helper for API handlers. Before this file, every handler
 * pasted its own copy of "read the session cookie, verifyJwt, 401 on
 * failure" — with different error shapes and, in the old verifyJwt, no
 * revocation check. Handlers should call `requireAuth()` and nothing else.
 *
 * Guest mode (2026-11-18): there is no auth gate between a visitor and the
 * product. A visitor with no session cookie is a GUEST, not an error: page
 * routes let them straight through (see src/proxy.ts) and read-only list
 * endpoints answer with empty state for them via `getOptionalAuth()`.
 * Anything that would read or change a real user's data stays login-only
 * and answers 401 with GUEST_LOGIN_REQUIRED — never with another user's
 * data, never with a shared or demo account.
 */
import { NextResponse } from 'next/server'

import { getSessionTokenFromCookies, verifyJwtSession, type JwtPayload } from '@/lib/auth/jwt'
import { errorResponse, isDbError, isServerConfigError, logError } from '@/lib/api/errors'

export type AuthResult =
  | { userId: string; email: string; tokenVersion: number; payload: JwtPayload }
  | NextResponse

/** The one plain line a guest sees when a part of the product needs login. */
export const GUEST_LOGIN_REQUIRED = 'Log in to use this part.'

/** 401 carrying the guest login line. Used by every login-only route. */
export function loginRequiredResponse(): NextResponse {
  return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
}

/**
 * A database outage or missing server secret during session
 * verification is NOT a sign-in problem (merge round): answering 401
 * "Log in" sends a signed-in user in circles and hides the real
 * fault. Returns the plain 503 for those faults, or null when the
 * failure really is the session (expired / tampered / revoked) and
 * the caller's 401 is the honest answer. Every hand-rolled copy of
 * the verify-then-401 pattern should funnel its catch through here
 * (the memory / http-test handlers were the pattern).
 */
export function authErrorResponse(error: unknown): NextResponse | null {
  if (isDbError(error) || isServerConfigError(error)) {
    logError('auth session verification', error)
    return errorResponse(error)
  }
  return null
}

/**
 * For helpers that answer `string | null` (null = not signed in): a
 * server fault must not collapse into null (which callers turn into
 * 401). Rethrow it — the catch-all dispatcher maps it to the plain
 * 503 via errorResponse.
 */
export function rethrowIfServerFault(error: unknown): void {
  if (isDbError(error) || isServerConfigError(error)) throw error
}

/** Return the authenticated user, or a ready-made 401/503 response. */
export async function requireAuth(): Promise<AuthResult> {
  const token = await getSessionTokenFromCookies()
  if (!token) return loginRequiredResponse()
  try {
    const payload = await verifyJwtSession(token)
    return {
      userId: payload.sub,
      email: payload.email,
      tokenVersion: payload.tokenVersion ?? 0,
      payload,
    }
  } catch (error) {
    return authErrorResponse(error) ?? loginRequiredResponse()
  }
}

/**
 * Guest-aware auth for read endpoints that can answer a visitor with empty
 * state. Returns the authenticated user, `'guest'` when there is no session
 * cookie at all, `'invalid'` when a cookie is present but does not verify
 * (expired / tampered), or a ready-made 503 NextResponse when verification
 * itself could not run (database down / missing server secret) — that is
 * not a sign-in problem and must never read as 401 or as a guest. Callers
 * must treat `'invalid'` exactly like a failed login — 401 — and never
 * like a guest: a visitor whose session expired must be told to log in
 * again, not silently shown an empty workspace; a NextResponse is returned
 * to the caller as-is.
 */
export type OptionalAuth =
  | { userId: string; email: string; tokenVersion: number; payload: JwtPayload }
  | 'guest'
  | 'invalid'
  | NextResponse

export async function getOptionalAuth(): Promise<OptionalAuth> {
  const token = await getSessionTokenFromCookies()
  if (!token) return 'guest'
  try {
    const payload = await verifyJwtSession(token)
    return {
      userId: payload.sub,
      email: payload.email,
      tokenVersion: payload.tokenVersion ?? 0,
      payload,
    }
  } catch (error) {
    return authErrorResponse(error) ?? 'invalid'
  }
}

/** Same as requireAuth, for handlers that answer with a plain Response. */
export async function requireAuthUserId(): Promise<string | null> {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return null
  return auth.userId
}

/**
 * Session stand-in used ONLY by the Phase 3 tests (tests/phase3).
 * The JWT itself is not under test here; the handlers' user-scoping is.
 * getSessionTokenFromCookies returns whichever test token the case set;
 * verifyJwt maps that token to a fixed user id, and throws for anything else.
 * Subjects are real 24-hex ObjectId strings because product code calls
 * new ObjectId(payload.sub).
 */
'use strict'

const USER_A_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const USER_B_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb'

let currentToken = null

const TOKENS = {
  'tok-user-a': { sub: USER_A_ID, email: 'a@example.com' },
  'tok-user-b': { sub: USER_B_ID, email: 'b@example.com' },
}

async function getSessionTokenFromCookies() {
  return currentToken
}

function verifyJwt(token) {
  const payload = TOKENS[token]
  if (!payload) throw new Error('Invalid session')
  return payload
}

// requireAuth (src/lib/auth/session.ts) calls verifyJwtSession, the async
// verifier from src/lib/auth/jwt.ts. Same token map, same claims shape
// (sub/email/tokenVersion) as the real one.
async function verifyJwtSession(token) {
  // Merge-round failure tokens: a database outage / missing server
  // secret during session verification must surface as 503, not 401
  // (src/lib/auth/session.ts). These let cases prove that mapping.
  if (token === 'tok-db-down') throw new Error('MongoNetworkError: failed to connect to server')
  if (token === 'tok-config-down') throw new Error('JWT_SECRET is not set')
  const payload = TOKENS[token]
  if (!payload) throw new Error('Invalid session')
  return { ...payload, tokenVersion: 0, iat: 0, exp: 9999999999, iss: 'agentflow' }
}

// ── Session-minting stubs (merge round, item 15) ─────────────────────
// Login / change-password / Google callback import these from
// '@/lib/auth/jwt'; without them a successful login threw
// "signJwt is not a function" AFTER the password re-hash, so
// bcrypt-cost could only assert around the throw. The fake mints a
// recognisable token and remembers it as the current session cookie,
// so a login-then-authenticated-call flow works in the harness.
const SESSION_COOKIE = 'agentflow_session'
const SESSION_MAX_AGE = 60 * 60 * 24 * 7
const NO_AUTH_TEST_USER_ID = '000000000000000000000001'
const NO_AUTH_TEST_USER_EMAIL = 'test@example.com'

function signJwt(payload, maxAgeSeconds) {
  const sub = payload && payload.sub
  if (sub === USER_A_ID) return 'tok-user-a'
  if (sub === USER_B_ID) return 'tok-user-b'
  // Unknown subject (e.g. a freshly signed-up user): register the
  // claims so verifyJwtSession accepts the minted token, like the
  // real verifier would for a token it just signed.
  const token = `tok-signed-${sub}`
  TOKENS[token] = { sub, email: (payload && payload.email) || '' }
  void maxAgeSeconds
  return token
}

async function setSessionToken(token) {
  currentToken = token
}

async function clearSessionToken() {
  currentToken = null
}

// Mirrors src/lib/auth/jwt.ts: the no-auth bypass never activates in
// a production build (devFlagEnabled in src/lib/env.ts).
function isNoAuthMode() {
  if (process.env.NODE_ENV === 'production') return false
  return process.env.AGENTFLOW_NO_AUTH === '1'
}

function __setToken(token) {
  currentToken = token
}

function __reset() {
  currentToken = null
}

module.exports = {
  getSessionTokenFromCookies,
  verifyJwt,
  verifyJwtSession,
  signJwt,
  setSessionToken,
  clearSessionToken,
  isNoAuthMode,
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  NO_AUTH_TEST_USER_ID,
  NO_AUTH_TEST_USER_EMAIL,
  __setToken,
  __reset,
  USER_A_ID,
  USER_B_ID,
}

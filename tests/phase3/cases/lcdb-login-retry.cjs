/**
 * Login retry tests (Lane B, login-cold-db-fix contract L2).
 *
 * Deterministic, no live server, no real credentials: the login request
 * helper is exercised with a stub fetch that throws or answers per plan,
 * so the retry behaviour is proven for real. The password below is a
 * throwaway fixture; every assertion that touches a result also asserts
 * the fixture password and the stub's raw error text never leak out.
 *
 * Standalone and self-bootstrapping: run it as
 *   node tests/phase3/cases/lcdb-login-retry.cjs
 * in its own process, after `tsc -p tests/phase3/tsconfig.json`.
 * It loads the helper from the compiled output
 * (tests/phase3/out/src/lib/loginRequest.js) when that exists; the
 * phase-3 tsconfig has a fixed include list, so until the merge wires
 * src/lib/loginRequest.ts into it, the test transpiles the TypeScript
 * source itself with the repo's own typescript package and loads that
 * instead. Either way it logs which source it used, and either way it
 * tests the same file the login form imports.
 *
 * What is covered:
 * - (1) first attempt throws, second succeeds -> success, exactly one
 *   retry, onRetry fires once.
 * - (2) both attempts throw -> a plain-words message, never the raw
 *   "Failed to fetch" and never the stub's raw error text; exactly two
 *   fetch calls (one retry, no more).
 * - (3) a 401 response is NOT retried (stub fetch called exactly once)
 *   and the server message is preserved verbatim.
 * - (4) a 429 response is NOT retried (called exactly once), server
 *   message preserved.
 * - (5) a 403 response is NOT retried either.
 * - (6) happy path: one call, success, no retry callback.
 * - (7) first attempt throws, second answers 401 -> the 401 is shown,
 *   no third attempt (the retry budget is one, spent on the throw).
 * - SEC1: the fixture password and the raw stub error text never appear
 *   in any result, error, or message the helper returns.
 *
 * What is NOT covered here, honestly: the React form itself (no jsdom
 * in this harness — the wiring is verified by tsc + next build, and the
 * form passes the real global fetch into this same helper), and a live
 * dropped-connection proof against a running server (the coordinator's
 * P2 live leg, if it runs one).
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const { test, run, assert } = require('../harness.cjs')

const HELPER_TS = path.join(__dirname, '..', '..', '..', 'src', 'lib', 'loginRequest.ts')
const HELPER_JS = path.join(__dirname, '..', 'out', 'src', 'lib', 'loginRequest.js')

/**
 * Load the helper under test. Prefer the compiled output (the honest
 * artifact when the phase-3 tsconfig includes the file); fall back to
 * transpiling the TypeScript source with the repo's typescript package.
 * Logs which source was used so a run never silently tests the wrong one.
 */
function loadHelper() {
  if (fs.existsSync(HELPER_JS)) {
    console.log('lcdb-login-retry: testing compiled helper tests/phase3/out/src/lib/loginRequest.js')
    return require(HELPER_JS)
  }
  const ts = require('typescript')
  const source = fs.readFileSync(HELPER_TS, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  })
  const m = new Module(HELPER_TS, module)
  m._compile(outputText, HELPER_TS)
  console.log('lcdb-login-retry: compiled helper absent from tests/phase3/out — testing transpiled src/lib/loginRequest.ts')
  return m.exports
}

const { loginRequest, NETWORK_FAILURE_MESSAGE, RETRYING_MESSAGE } = loadHelper()

// Throwaway fixture credentials — never real, never reused elsewhere.
const EMAIL = 'lcdb-test@example.com'
const PASSWORD = 'lcdb-fixture-password-9f3a'

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function networkDown() {
  // What a browser fetch throws when the connection drops.
  return new TypeError('Failed to fetch')
}

test('lcdb L2 (1): first attempt throws, second succeeds -> success after exactly one retry', async () => {
  let calls = 0
  let retries = 0
  const stubFetch = async (url, init) => {
    calls += 1
    assert.strictEqual(String(url), '/api/auth/login', 'the helper must POST to /api/auth/login')
    assert.strictEqual(init?.method, 'POST', 'the helper must POST')
    const body = JSON.parse(String(init?.body))
    assert.strictEqual(body.email, EMAIL, 'the helper must send the email')
    assert.strictEqual(body.password, PASSWORD, 'the helper must send the password')
    if (calls === 1) throw networkDown()
    return jsonResponse(200, { success: true })
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    retries += 1
  })
  assert.strictEqual(result.ok, true, `the retried login must succeed, got ${JSON.stringify(result)}`)
  assert.strictEqual(result.status, 200, 'the retried login must carry the 200 status')
  assert.strictEqual(calls, 2, `expected exactly 2 fetch calls (1 + 1 retry), got ${calls}`)
  assert.strictEqual(retries, 1, `onRetry must fire exactly once, fired ${retries} times`)
  assert.ok(!JSON.stringify(result).includes(PASSWORD), 'the fixture password leaked into the result')
})

test('lcdb L2 (2): both attempts throw -> plain-words message, never the raw error', async () => {
  let calls = 0
  let retries = 0
  const stubFetch = async () => {
    calls += 1
    throw new TypeError('Failed to fetch')
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    retries += 1
  })
  assert.strictEqual(result.ok, false, 'a twice-dropped login must fail')
  assert.strictEqual(calls, 2, `expected exactly 2 fetch calls (1 + 1 retry), got ${calls}`)
  assert.strictEqual(retries, 1, `onRetry must fire exactly once, fired ${retries} times`)
  assert.strictEqual(
    result.error,
    NETWORK_FAILURE_MESSAGE,
    `the failure message must be the plain-words constant, got: ${result.error}`,
  )
  assert.ok(!result.error.includes('Failed to fetch'), `raw "Failed to fetch" leaked: ${result.error}`)
  assert.ok(!result.error.includes('TypeError'), `raw error type leaked: ${result.error}`)
  assert.ok(!JSON.stringify(result).includes(PASSWORD), 'the fixture password leaked into the result')
  assert.ok(
    !RETRYING_MESSAGE.includes('Failed to fetch') && !NETWORK_FAILURE_MESSAGE.includes('Failed to fetch'),
    'a helper message constant itself contains the raw text',
  )
})

test('lcdb L2 (3): a 401 response is NOT retried and the server message is preserved', async () => {
  let calls = 0
  let retries = 0
  const stubFetch = async () => {
    calls += 1
    return jsonResponse(401, { error: 'Invalid email or password' })
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    retries += 1
  })
  assert.strictEqual(result.ok, false, 'a 401 must fail the login')
  assert.strictEqual(result.status, 401, 'the 401 status must be carried through')
  assert.strictEqual(calls, 1, `a 401 must NOT be retried, fetch was called ${calls} times`)
  assert.strictEqual(retries, 0, 'onRetry must not fire for an HTTP error response')
  assert.strictEqual(result.error, 'Invalid email or password', `the server message must be preserved verbatim, got: ${result.error}`)
})

test('lcdb L2 (4): a 429 response is NOT retried and the server message is preserved', async () => {
  let calls = 0
  let retries = 0
  const stubFetch = async () => {
    calls += 1
    return jsonResponse(429, { error: 'Too many login attempts. Please try again later.' })
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    retries += 1
  })
  assert.strictEqual(result.ok, false, 'a 429 must fail the login')
  assert.strictEqual(result.status, 429, 'the 429 status must be carried through')
  assert.strictEqual(calls, 1, `a 429 must NOT be retried, fetch was called ${calls} times`)
  assert.strictEqual(retries, 0, 'onRetry must not fire for an HTTP error response')
  assert.strictEqual(
    result.error,
    'Too many login attempts. Please try again later.',
    `the server message must be preserved verbatim, got: ${result.error}`,
  )
})

test('lcdb L2 (5): a 403 response is NOT retried and the server message is preserved', async () => {
  let calls = 0
  const stubFetch = async () => {
    calls += 1
    return jsonResponse(403, { error: 'Please verify your email before signing in.' })
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    calls += 100
  })
  assert.strictEqual(result.ok, false, 'a 403 must fail the login')
  assert.strictEqual(result.status, 403, 'the 403 status must be carried through')
  assert.strictEqual(calls, 1, `a 403 must NOT be retried, fetch was called ${calls} times`)
  assert.strictEqual(result.error, 'Please verify your email before signing in.', 'the server message must be preserved verbatim')
})

test('lcdb L2 (6): happy path -> one call, success, no retry callback', async () => {
  let calls = 0
  let retries = 0
  const stubFetch = async () => {
    calls += 1
    return jsonResponse(200, { success: true })
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    retries += 1
  })
  assert.strictEqual(result.ok, true, 'a clean login must succeed')
  assert.strictEqual(result.status, 200, 'a clean login must carry the 200 status')
  assert.strictEqual(calls, 1, `the happy path must call fetch exactly once, got ${calls}`)
  assert.strictEqual(retries, 0, 'onRetry must not fire on the happy path')
})

test('lcdb L2 (7): first attempt throws, second answers 401 -> the 401 is shown, no third attempt', async () => {
  let calls = 0
  let retries = 0
  const stubFetch = async () => {
    calls += 1
    if (calls === 1) throw networkDown()
    return jsonResponse(401, { error: 'Invalid email or password' })
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch, () => {
    retries += 1
  })
  assert.strictEqual(result.ok, false, 'the retried 401 must fail the login')
  assert.strictEqual(result.status, 401, 'the retried 401 status must be carried through')
  assert.strictEqual(calls, 2, `expected exactly 2 fetch calls (throw + 401), got ${calls}`)
  assert.strictEqual(retries, 1, 'onRetry must fire exactly once')
  assert.strictEqual(result.error, 'Invalid email or password', 'the server message must win over the earlier throw')
})

test('lcdb SEC1: a stub error naming the password never reaches any returned message', async () => {
  // A hostile stub whose thrown error embeds the password: the helper
  // must never surface err.message, so nothing of it can leak.
  let calls = 0
  const stubFetch = async () => {
    calls += 1
    throw new Error(`network down for password ${PASSWORD}`)
  }
  const result = await loginRequest(EMAIL, PASSWORD, stubFetch)
  assert.strictEqual(result.ok, false, 'the twice-thrown login must fail')
  assert.strictEqual(calls, 2, 'the helper must still retry exactly once')
  assert.strictEqual(result.error, NETWORK_FAILURE_MESSAGE, 'only the fixed plain-words message may be returned')
  assert.ok(!JSON.stringify(result).includes(PASSWORD), 'the password leaked into the result')
  assert.ok(!JSON.stringify(result).includes('network down'), 'the stub error text leaked into the result')
})

if (require.main === module) {
  run()
}

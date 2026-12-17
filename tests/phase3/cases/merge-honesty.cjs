/**
 * Merge-round honesty tests ("Fix everything" round, remaining lane
 * audit findings). Pins:
 *   - AGENTFLOW_NO_AUTH / MOCK_LLM production guards (devFlagEnabled)
 *   - session verification faults (DB down / missing secret) answer a
 *     plain 503, never 401 "log in" — session.ts and the hand-rolled
 *     copies that funnel through authErrorResponse
 *   - raw error echo removed (keys, signup mail failure)
 *   - FilesPanel reindex polls the job instead of reading the 202
 *   - no-graph contract: no document selection = plain LLM answer;
 *     selected documents + empty KB = honest refusal
 *   - landing pricing matches billing truth (Free caps, no Enterprise)
 *   - rate limits on credentials/keys/checkout/verify-session/
 *     verify-email; verify-session null body is a plain 400
 *   - contact form fails closed without a configured recipient
 *   - profile GET: valid token + missing user row is 401
 *   - test-key env source gated; humanizeLlmTestError scrubs secrets
 *   - knowledge preview ellipsis only when truncated
 *   - guest daily cap bucket exists; team runs meter team-scoped
 *   - jwt fake session stubs (login mints a session in the harness)
 *
 * Registered in run.cjs. Env vars are set per case and restored, so
 * nothing leaks into the shared suite process.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const mailerFake = require('../fakes/mailer.cjs')
const llmFake = require('../fakes/llm.cjs')

const session = require('@/lib/auth/session')
const keys = require('@/app/api/keys/handler')
const agents = require('@/app/api/agents/handler')
const signup = require('@/app/api/auth/signup/handler')
const contact = require('@/app/api/contact/handler')
const profile = require('@/app/api/auth/profile/handler')
const verifySession = require('@/app/api/payments/verify-session/handler')
const verifyEmail = require('@/app/api/auth/verify-email/handler')
const credentials = require('@/app/api/credentials/handler')
const testKey = require('@/app/api/settings/test-key/handler')
const { humanizeLlmTestError } = require('@/lib/byok')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { NO_DOCUMENTS_MESSAGE } = require('@/lib/rag/grounding')
const { countKbDocuments } = require('@/lib/billing/metering')

const SRC = path.join(__dirname, '..', '..', '..', 'src')
const readSrc = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')

function withEnv(vars, fn) {
  return async () => {
    const saved = {}
    for (const key of Object.keys(vars)) {
      saved[key] = process.env[key]
      if (vars[key] === undefined) delete process.env[key]
      else process.env[key] = vars[key]
    }
    try {
      await fn()
    } finally {
      for (const key of Object.keys(vars)) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }
}

// ── 1/2: production guards ──────────────────────────────────────────

test('merge: isNoAuthMode and mock generation read flags through devFlagEnabled', async () => {
  const jwt = readSrc('lib/auth/jwt.ts')
  assert.ok(jwt.includes("devFlagEnabled('AGENTFLOW_NO_AUTH')"), 'jwt.ts must guard NO_AUTH')
  assert.ok(!jwt.includes('process.env.AGENTFLOW_NO_AUTH'), 'jwt.ts must not read the flag raw')
  const generate = readSrc('app/api/agents/generate/handler.ts')
  assert.ok(generate.includes("devFlagEnabled('NEXT_PUBLIC_MOCK_LLM', 'true')"))
  assert.ok(generate.includes("devFlagEnabled('MOCK_LLM', 'true')"))
  assert.ok(!/process\.env\.(NEXT_PUBLIC_)?MOCK_LLM/.test(generate), 'generate must not read mock flags raw')
})

test('merge: no-auth bypass never activates in production, works in dev', withEnv(
  { NODE_ENV: 'production', AGENTFLOW_NO_AUTH: '1' },
  async () => {
    assert.strictEqual(jwtFake.isNoAuthMode(), false)
    process.env.NODE_ENV = 'development'
    assert.strictEqual(jwtFake.isNoAuthMode(), true)
  },
))

// ── 3: session 401-masking ──────────────────────────────────────────

test('merge: requireAuth answers plain 503 on DB/config faults, 401 on bad session', async () => {
  jwtFake.__setToken('tok-db-down')
  let res = await session.requireAuth()
  assert.strictEqual(res.status, 503)
  let body = await readJson(res)
  assert.ok(!/Mongo|JWT_SECRET/.test(body.error), `503 must be plain: ${body.error}`)

  jwtFake.__setToken('tok-config-down')
  res = await session.requireAuth()
  assert.strictEqual(res.status, 503)
  body = await readJson(res)
  assert.ok(!/JWT_SECRET/.test(body.error), `503 must not name the secret: ${body.error}`)

  jwtFake.__setToken('tok-bogus')
  res = await session.requireAuth()
  assert.strictEqual(res.status, 401)

  jwtFake.__setToken(null)
  res = await session.requireAuth()
  assert.strictEqual(res.status, 401)
})

test('merge: getOptionalAuth surfaces 503 response, guest stays guest', async () => {
  jwtFake.__setToken('tok-db-down')
  const auth = await session.getOptionalAuth()
  assert.ok(auth && typeof auth === 'object' && auth.status === 503, 'db fault must be a 503 response')
  jwtFake.__setToken(null)
  assert.strictEqual(await session.getOptionalAuth(), 'guest')
  jwtFake.__setToken('tok-bogus')
  assert.strictEqual(await session.getOptionalAuth(), 'invalid')
})

test('merge: hand-rolled auth copies answer 503, not 401, on DB fault', async () => {
  jwtFake.__setToken('tok-db-down')
  // agents list (getOptionalAuth caller) and keys GET (verify copy)
  const listRes = await agents.GET(req('http://localhost:3000/api/agents', { method: 'GET' }))
  assert.strictEqual(listRes.status, 503, `agents list: ${listRes.status}`)
  const keysRes = await keys.GET()
  assert.strictEqual(keysRes.status, 503, `keys GET: ${keysRes.status}`)
  const body = await readJson(keysRes)
  assert.ok(!/Mongo/.test(body.error))
})

// ── 4: raw error echo ───────────────────────────────────────────────

test('merge: keys handler never echoes the raw error', async () => {
  jwtFake.__setToken('tok-user-a')
  dbFake.__setGetDbFailure('reject')
  try {
    const res = await keys.GET()
    assert.strictEqual(res.status, 500)
    const body = await readJson(res)
    assert.ok(!/Fake MongoDB/.test(body.error), `raw error leaked: ${body.error}`)
  } finally {
    dbFake.__setGetDbFailure(null)
  }
})

test('merge: signup mail failure carries no raw SMTP error', async () => {
  const original = mailerFake.sendEmail
  mailerFake.sendEmail = async () => {
    throw new Error('SMTP connect ECONNREFUSED smtp.internal.example:587 user=mailer')
  }
  try {
    const res = await signup.POST(
      req('http://localhost:3000/api/auth/signup', {
        body: { email: 'merge-signup@example.com', password: 'Strong1!', fullName: 'Merge Test' },
      }),
    )
    assert.strictEqual(res.status, 502)
    const body = await readJson(res)
    assert.strictEqual(body.emailSendError, undefined, 'raw emailSendError must be gone')
    assert.ok(!/smtp\.internal|ECONNREFUSED/.test(JSON.stringify(body)), 'raw SMTP detail leaked')
    assert.strictEqual(body.mailFailed, true)
  } finally {
    mailerFake.sendEmail = original
  }
})

// ── 5: FilesPanel reindex polling ───────────────────────────────────

test('merge: FilesPanel polls the reindex job to a terminal state', async () => {
  const panel = readSrc('components/builder/FilesPanel.tsx')
  assert.ok(panel.includes('/api/rag/reindex?jobId='), 'panel must poll the job')
  assert.ok(panel.includes('job.status === "failed"'), 'panel must surface job failure')
  assert.ok(!panel.includes('Re-read ${data.reindexed'), 'panel must not read reindexed off the 202')
})

// ── 6: no-graph contract ────────────────────────────────────────────

test('merge: no-graph agent with no document selection answers via LLM', async () => {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Plain Agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  llmFake.__setText('A plain answer.')
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: jwtFake.USER_A_ID,
    agentId: agentId.toHexString(),
    input: 'Hello?',
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.output, 'A plain answer.')
})

test('merge: no-graph agent with selected documents but empty KB refuses honestly', async () => {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Knowledge Agent',
    prompt: 'Answer from the files.',
    status: 'draft',
    workflow: null,
    documentIds: ['doc-selected-but-missing'],
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: jwtFake.USER_A_ID,
    agentId: agentId.toHexString(),
    input: 'What is the refund window?',
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.output, NO_DOCUMENTS_MESSAGE)
  assert.strictEqual(result.grounded, false)
  assert.strictEqual(llmFake.__calls().length, 0, 'LLM must not be asked on an empty selected base')
})

// ── 7: landing pricing truth ────────────────────────────────────────

test('merge: landing pricing states Free caps and no Enterprise plan', async () => {
  const page = readSrc('app/page.tsx')
  assert.ok(!page.includes('90 days of full access'), 'trial must not claim full access')
  assert.ok(page.includes('100 agent runs a month'), 'Free run cap must be stated')
  assert.ok(page.includes('Up to 10 agents'), 'Free agent cap must be stated')
  assert.ok(page.includes('No separate Enterprise plan or checkout'))
  assert.ok(!page.includes('name: "Enterprise"'), 'no Enterprise tier card')
})

// ── 8: rate limits + verify-session body guard ──────────────────────

test('merge: verify-session null / wrong-type body is a plain 400', async () => {
  const nullRes = await verifySession.POST(
    new Request('http://localhost:3000/api/payments/verify-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    }),
  )
  assert.strictEqual(nullRes.status, 400)
  const wrongType = await verifySession.POST(
    req('http://localhost:3000/api/payments/verify-session', { body: { sessionId: 42 } }),
  )
  assert.strictEqual(wrongType.status, 400)
})

test('merge: credentials POST is rate limited per IP', async () => {
  jwtFake.__setToken('tok-user-a')
  let last
  for (let i = 0; i < 61; i++) {
    last = await credentials.POST(
      req('http://localhost:3000/api/credentials', { body: { type: 'nope', name: 'x', fields: {} } }),
    )
  }
  assert.strictEqual(last.status, 429, `61st credentials POST must be 429, got ${last.status}`)
})

test('merge: verify-email is rate limited per IP', async () => {
  let last
  for (let i = 0; i < 61; i++) {
    last = await verifyEmail.GET(
      new Request('http://localhost:3000/api/auth/verify-email', { method: 'GET' }),
    )
  }
  assert.strictEqual(last.status, 429, `61st verify-email must be 429, got ${last.status}`)
})

test('merge: keys/checkout/verify-session carry per-IP buckets (source pins)', async () => {
  assert.ok(readSrc('app/api/keys/handler.ts').includes('keys:create:ip'))
  assert.ok(readSrc('app/api/keys/handler.ts').includes('keys:delete:ip'))
  assert.ok(readSrc('app/api/payments/checkout/handler.ts').includes('payments:checkout:ip'))
  assert.ok(readSrc('app/api/payments/verify-session/handler.ts').includes('payments:verify-session:ip'))
})

// ── 10: contact fail-closed ─────────────────────────────────────────

test('merge: contact form fails closed with plain 503 and no fallback recipient', withEnv(
  { CONTACT_TO_EMAIL: undefined, ADMIN_EMAIL: undefined },
  async () => {
    const src = readSrc('app/api/contact/handler.ts')
    assert.ok(!src.includes('@gmail.com'), 'no hardcoded fallback recipient')
    assert.ok(!src.includes('console.log("[contact] sending email"'), 'no PII log line')
    const res = await contact.POST(
      req('http://localhost:3000/api/contact', {
        body: {
          name: 'Merge Test',
          email: 'merge@example.com',
          subject: 'Hello there',
          message: 'This is a long enough message.',
        },
      }),
    )
    assert.strictEqual(res.status, 503)
    const body = await readJson(res)
    assert.ok(!/CONTACT_TO_EMAIL|ADMIN_EMAIL/.test(body.error), '503 must be plain')
    assert.strictEqual(mailerFake.__sent().length, 0, 'nothing may be mailed without a recipient')
  },
))

// ── 11: profile missing user row ────────────────────────────────────

test('merge: profile GET with valid token but missing user row is 401', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await profile.GET()
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}`)
  jwtFake.__setToken(null)
  const guest = await profile.GET()
  assert.strictEqual(guest.status, 200)
  assert.deepStrictEqual(await readJson(guest), { user: null })
})

// ── 12: test-key env gate + byok scrub ──────────────────────────────

test('merge: test-key env source is gated behind operator opt-in', withEnv(
  { AGENTFLOW_ALLOW_ENV_KEY_TEST: undefined },
  async () => {
    jwtFake.__setToken('tok-user-a')
    const res = await testKey.POST(
      req('http://localhost:3000/api/settings/test-key', {
        body: { provider: 'google', source: 'env' },
      }),
    )
    assert.strictEqual(res.status, 403)
    const body = await readJson(res)
    assert.strictEqual(body.ok, false)
  },
))

test('merge: humanizeLlmTestError scrubs secret-shaped provider detail', async () => {
  const secret = ['sk', 'livekeymaterial1234567890'].join('-')
  const out = humanizeLlmTestError(
    `Incorrect API key provided: ${secret} see https://api.internal.example/v1?api_key=${secret}`,
    'Google',
    30,
  )
  assert.ok(!out.includes(secret), `secret leaked: ${out}`)
  assert.ok(!out.includes('api.internal.example'), `internal address leaked: ${out}`)
  assert.ok(out.includes('Incorrect API key'), 'plain provider words are kept')
  assert.strictEqual(humanizeLlmTestError('API key is not configured.', 'Google', 30), 'API key is not configured.')
})

// ── 13: knowledge preview ellipsis ──────────────────────────────────

test('merge: knowledge preview ellipsis only when truncated (source pin)', async () => {
  const store = readSrc('lib/knowledge/store.ts')
  assert.ok(!store.includes('${text.slice(0, 200)}...'), 'unconditional ellipsis must be gone')
  assert.ok(store.includes("text.length > 200 ? '...' : ''"))
  assert.ok(store.includes('Roll back the partial insert'), 'chunk rollback must exist')
})

// ── 14/16: metering, guest cap, team scope, upload bucket ───────────

test('merge: execute metering is awaited and warned; guest daily cap exists', async () => {
  const execute = readSrc('app/api/execute/handler.ts')
  assert.ok(execute.includes('execute-guest-day:'), 'guest daily bucket')
  assert.ok(execute.includes('meteringWarning'), 'metering failure must surface in the response')
  assert.ok(execute.includes('await meterRunStart(db, userId)'), 'metering is awaited per run')
  assert.ok(!execute.includes('teamId'), 'no team-scoped metering left')
  const upload = readSrc('app/api/rag/upload/handler.ts')
  assert.ok(upload.includes('rag:upload:user:'), 'per-user upload bucket')
})

// ── 15: jwt fake stubs ──────────────────────────────────────────────

test('merge: jwt fake mints and clears sessions like the real module', async () => {
  assert.strictEqual(typeof jwtFake.signJwt, 'function')
  assert.strictEqual(jwtFake.SESSION_MAX_AGE, 60 * 60 * 24 * 7)
  const token = jwtFake.signJwt({ sub: jwtFake.USER_A_ID, email: 'a@example.com' }, jwtFake.SESSION_MAX_AGE)
  await jwtFake.setSessionToken(token)
  assert.strictEqual(await jwtFake.getSessionTokenFromCookies(), token)
  const payload = await jwtFake.verifyJwtSession(token)
  assert.strictEqual(payload.sub, jwtFake.USER_A_ID)
  await jwtFake.clearSessionToken()
  assert.strictEqual(await jwtFake.getSessionTokenFromCookies(), null)
})

test('merge: KB version rows do not inflate the document count', async () => {
  const coll = dbFake.__db.collection('rag_documents')
  // One KB document edited three times = three version rows, one document.
  for (let version = 1; version <= 3; version++) {
    await coll.insertOne({ _id: new ObjectId(), userId: jwtFake.USER_A_ID, documentKey: 'doc-key-1', version })
  }
  await coll.insertOne({ _id: new ObjectId(), userId: jwtFake.USER_A_ID, name: 'plain upload' })
  await coll.insertOne({ _id: new ObjectId(), userId: jwtFake.USER_B_ID, documentKey: 'doc-key-1', version: 1 })
  assert.strictEqual(await countKbDocuments(dbFake.__db, jwtFake.USER_A_ID), 2)
})

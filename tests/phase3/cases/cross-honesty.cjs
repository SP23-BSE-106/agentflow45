/**
 * Cross-cutting honesty tests (Lane 7/7, full-app audit-fix round).
 *
 * Pins the shared honesty rules every /api/* route inherits:
 *   - dev bypass flags never activate in production (src/lib/env.ts)
 *   - strict JSON bodies: malformed / non-object -> plain 400,
 *     oversized -> 413, wrong field types -> 400 (never silent coercion)
 *   - thrown errors map to honest JSON (DB/config -> 503, else generic
 *     500) with no server config or secret in the body or the log line
 *   - the catch-all dispatcher: wrong subpath -> 404, wrong method ->
 *     405, a handler throw -> JSON error, never an empty 500
 *   - dev endpoint: invisible (404) in production, timing-safe secret
 *   - memory scoping: another user's entries are invisible; bad kind /
 *     teamId / limit are 400s, not silent rewrites
 *   - integrations + http-test mutations: cross-origin refused,
 *     wrong-typed credential fields refused
 *
 * Standalone like ffu-failover.cjs (NOT registered in run.cjs): it sets
 * NODE_ENV / dev-flag env vars per case and restores them, which must
 * not leak into the shared suite process. Run after the phase-3 tsc
 * compile:  node tests/phase3/cases/cross-honesty.cjs
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'
require('../hooks.cjs')

const { test, run, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const env = require('@/lib/env')
const { readJsonObject } = require('@/lib/api/body')
const { errorResponse, scrubForLog, isServerConfigError } = require('@/lib/api/errors')
const { dispatch, allowedMethods } = require('@/lib/api/routeDispatch')
const api = require('@/app/api/[[...path]]/route')
const memory = require('@/app/api/memory/handler')
const devInit = require('@/app/api/dev/init-collections/handler')
const integrationByProvider = require('@/app/api/integrations/[provider]/handler')
const httpTest = require('@/app/api/nodes/http-test/handler')

function rawReq(url, rawBody, headers = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  })
}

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

// --- env fail-closed -------------------------------------------------------

test('env: dev bypass flag never activates in production', withEnv(
  { NODE_ENV: 'production', AGENTFLOW_NO_AUTH: '1', MOCK_LLM: 'true' },
  async () => {
    assert.strictEqual(env.isProduction(), true)
    assert.strictEqual(env.devFlagEnabled('AGENTFLOW_NO_AUTH'), false)
    assert.strictEqual(env.devFlagEnabled('MOCK_LLM', 'true'), false)
  },
))

test('env: dev bypass flag works outside production, off by default', withEnv(
  { NODE_ENV: 'development', AGENTFLOW_NO_AUTH: '1' },
  async () => {
    assert.strictEqual(env.devFlagEnabled('AGENTFLOW_NO_AUTH'), true)
    assert.strictEqual(env.devFlagEnabled('AGENTFLOW_DEV_ERROR'), false)
  },
))

test('env: requiredEnv throws instead of falling back; weak secrets flagged', withEnv(
  { CROSS_HONESTY_MISSING: undefined },
  async () => {
    assert.throws(() => env.requiredEnv('CROSS_HONESTY_MISSING'), /is not set/)
    assert.strictEqual(env.isWeakSecret('a'), true)
    assert.strictEqual(env.isWeakSecret(undefined), true)
    assert.strictEqual(env.isWeakSecret('x'.repeat(32)), false)
  },
))

// --- strict JSON bodies ----------------------------------------------------

test('body: malformed JSON is a plain 400, not a silent {}', async () => {
  const result = await readJsonObject(rawReq('http://x.test/', '{not json'), 1024)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.response.status, 400)
  const body = await readJson(result.response)
  assert.match(body.error, /not valid JSON/)
})

test('body: JSON null / array / string are 400, not a crash or {}', async () => {
  for (const raw of ['null', '[]', '"hi"', '42']) {
    const result = await readJsonObject(rawReq('http://x.test/', raw), 1024)
    assert.strictEqual(result.ok, false, raw)
    assert.strictEqual(result.response.status, 400, raw)
  }
})

test('body: oversized payload is 413 (declared and actual)', async () => {
  const declared = await readJsonObject(
    rawReq('http://x.test/', '{}', { 'content-length': '999999' }),
    1024,
  )
  assert.strictEqual(declared.response.status, 413)
  const actual = await readJsonObject(
    rawReq('http://x.test/', JSON.stringify({ pad: 'x'.repeat(5000) })),
    1024,
  )
  assert.strictEqual(actual.response.status, 413)
})

test('body: a valid object passes through', async () => {
  const result = await readJsonObject(rawReq('http://x.test/', '{"a":1}'), 1024)
  assert.strictEqual(result.ok, true)
  assert.deepStrictEqual(result.body, { a: 1 })
})

// --- error mapping + log scrubbing -----------------------------------------

test('errors: DB/config failures are 503 plain, generic is 500, no config leaks', async () => {
  const db = errorResponse(new Error('MONGODB_URI is not set'))
  assert.strictEqual(db.status, 503)
  assert.ok(!(await db.text()).includes('MONGODB_URI'))

  const jwt = errorResponse(new Error('JWT_SECRET is not set'))
  assert.strictEqual(jwt.status, 503)
  assert.ok(!(await jwt.text()).includes('JWT_SECRET'))
  assert.strictEqual(isServerConfigError(new Error('JWT_SECRET is not set')), true)

  const generic = errorResponse(new Error('boom at /srv/secret/path with sk-live-123456789'))
  assert.strictEqual(generic.status, 500)
  const text = await generic.text()
  assert.ok(!text.includes('boom') && !text.includes('sk-live'), text)
})

test('errors: scrubForLog redacts bearer keys, provider keys, credentialed URLs', async () => {
  const line = scrubForLog(
    new Error(
      '401 Authorization: Bearer abcdef123456 key sk-proj-1234567890abcdef ' +
        'url https://api.example.com/v1?api_key=topsecretvalue ' +
        'db mongodb+srv://user:hunter2@cluster.example.net/db',
    ),
  )
  for (const secret of ['abcdef123456', 'sk-proj-1234567890abcdef', 'topsecretvalue', 'hunter2']) {
    assert.ok(!line.includes(secret), `leaked ${secret}: ${line}`)
  }
})

// --- dispatch honesty ------------------------------------------------------

test('dispatch: unknown path 404, wrong method 405, throw -> JSON 500/503', async () => {
  const table = {
    thing: {
      GET: async () => new Response('{}', { status: 200 }),
      POST: async () => { throw new Error('kaboom internal detail') },
      PUT: async () => { throw new Error('MongoNetworkError: failed to connect to server') },
    },
  }
  const ctx = (path) => ({ params: Promise.resolve({ path }) })
  const request = req('http://localhost:3000/api/thing', { method: 'GET' })

  assert.strictEqual((await dispatch(table, 'GET', request, ctx(['nope']))).status, 404)
  assert.strictEqual((await dispatch(table, 'DELETE', request, ctx(['thing']))).status, 405)
  assert.deepStrictEqual(allowedMethods(table.thing), ['GET', 'POST', 'PUT'])

  const thrown = await dispatch(table, 'POST', request, ctx(['thing']))
  assert.strictEqual(thrown.status, 500)
  assert.ok(!(await thrown.text()).includes('kaboom'))

  const dbDown = await dispatch(table, 'PUT', request, ctx(['thing']))
  assert.strictEqual(dbDown.status, 503)
})

test('catch-all: wrong subpath under a leaf area is 404, wrong method 405', async () => {
  const call = (method, url) =>
    api[method](req(url, { method }), {
      params: Promise.resolve({
        path: new URL(url).pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean),
      }),
    })
  assert.strictEqual((await call('GET', 'http://localhost:3000/api/analytics/anything')).status, 404)
  assert.strictEqual((await call('GET', 'http://localhost:3000/api/billing/anything')).status, 404)
  assert.strictEqual((await call('GET', 'http://localhost:3000/api/keys/anything')).status, 404)
  assert.strictEqual((await call('POST', 'http://localhost:3000/api/contact/anything')).status, 404)
  assert.strictEqual((await call('PUT', 'http://localhost:3000/api/billing')).status, 405)
  assert.strictEqual((await call('GET', 'http://localhost:3000/api/definitely-not-a-route')).status, 404)
})

// --- dev endpoint ----------------------------------------------------------

test('dev: init-collections is 404 in production even with the secret', withEnv(
  { NODE_ENV: 'production', DEV_INIT_COLLECTIONS_SECRET: 'dev-secret', DEV_INIT_COLLECTIONS_ALLOW_PRODUCTION: undefined },
  async () => {
    const res = await devInit.POST(
      rawReq('http://localhost:3000/api/dev/init-collections', '{}', { 'x-dev-secret': 'dev-secret' }),
    )
    assert.strictEqual(res.status, 404)
  },
))

test('dev: unconfigured is plain 503, wrong secret 401, right secret works', withEnv(
  { NODE_ENV: 'development', DEV_INIT_COLLECTIONS_SECRET: undefined },
  async () => {
    const res = await devInit.POST(rawReq('http://localhost:3000/api/dev/init-collections', '{}'))
    assert.strictEqual(res.status, 503)
    assert.ok(!(await res.text()).includes('DEV_INIT_COLLECTIONS_SECRET'))
  },
))

test('dev: secret check accepts only the exact secret', withEnv(
  { NODE_ENV: 'development', DEV_INIT_COLLECTIONS_SECRET: 'dev-secret' },
  async () => {
    const wrong = await devInit.POST(
      rawReq('http://localhost:3000/api/dev/init-collections', '{}', { 'x-dev-secret': 'dev-secre' }),
    )
    assert.strictEqual(wrong.status, 401)
    const right = await devInit.POST(
      rawReq('http://localhost:3000/api/dev/init-collections', '{}', { 'x-dev-secret': 'dev-secret' }),
    )
    assert.strictEqual(right.status, 200)
  },
))

// --- memory honesty + scoping ----------------------------------------------

async function seedAgent(userId) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId, userId, name: 'Test Agent', prompt: 'Help.', status: 'draft', createdAt: new Date(),
  })
  return agentId.toHexString()
}

test('memory: malformed/null body and wrong types are 400, never coerced', async () => {
  const agentId = await seedAgent(jwtFake.USER_A_ID)
  jwtFake.__setToken('tok-user-a')
  const url = 'http://localhost:3000/api/memory'

  assert.strictEqual((await memory.POST(rawReq(url, '{broken'))).status, 400)
  assert.strictEqual((await memory.POST(rawReq(url, 'null'))).status, 400)
  assert.strictEqual(
    (await memory.POST(req(url, { body: { agentId, text: 'hi', kind: 42 } }))).status,
    400,
  )
  // Unknown kind STRING keeps the documented 'note' fallback, and the
  // response labels it truthfully (pinned by cases/memory.cjs).
  const fallback = await memory.POST(req(url, { body: { agentId, text: 'hi', kind: 'banana' } }))
  assert.strictEqual(fallback.status, 201)
  assert.strictEqual((await readJson(fallback)).entry.kind, 'note')
  assert.strictEqual(
    (await memory.POST(req(url, { body: { agentId, text: 'hi', teamId: 42 } }))).status,
    400,
  )
  const badLimit = await memory.GET(
    req(`${url}?agentId=${agentId}&limit=abc`, { method: 'GET' }),
  )
  assert.strictEqual(badLimit.status, 400)
})

test('memory: cross-origin write refused; entries stay user-scoped', async () => {
  const agentId = await seedAgent(jwtFake.USER_A_ID)
  jwtFake.__setToken('tok-user-a')
  const url = 'http://localhost:3000/api/memory'

  const cross = await memory.POST(
    rawReq(url, JSON.stringify({ agentId, text: 'hi' }), {
      origin: 'https://evil.example',
      host: 'localhost:3000',
    }),
  )
  assert.strictEqual(cross.status, 403)

  const created = await memory.POST(req(url, { body: { agentId, text: 'remember this' } }))
  assert.strictEqual(created.status, 201)

  jwtFake.__setToken('tok-user-b')
  const otherList = await memory.GET(req(`${url}?agentId=${agentId}`, { method: 'GET' }))
  assert.strictEqual(otherList.status, 200)
  assert.strictEqual((await readJson(otherList)).entries.length, 0)
})

// --- integrations + http-test mutation honesty -----------------------------

test('integrations: unknown provider 404 without echoing caller input', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await integrationByProvider.GET(
    req('http://localhost:3000/api/integrations/nope', { method: 'GET' }),
    { params: Promise.resolve({ provider: 'x'.repeat(500) }) },
  )
  assert.strictEqual(res.status, 404)
  assert.ok(!(await res.text()).includes('xxxx'))
})

test('integrations: cross-origin POST 403; wrong-typed fields 400', async () => {
  jwtFake.__setToken('tok-user-a')
  const url = 'http://localhost:3000/api/integrations/github'
  const params = { params: Promise.resolve({ provider: 'github' }) }

  const cross = await integrationByProvider.POST(
    rawReq(url, JSON.stringify({ action: 'test', fields: {} }), {
      origin: 'https://evil.example',
      host: 'localhost:3000',
    }),
    params,
  )
  assert.strictEqual(cross.status, 403)

  const badId = await integrationByProvider.POST(
    req(url, { body: { action: 'connect', credentialId: 42 } }),
    params,
  )
  assert.strictEqual(badId.status, 400)

  const badFields = await integrationByProvider.POST(
    req(url, { body: { action: 'test', fields: ['not', 'an', 'object'] } }),
    params,
  )
  assert.strictEqual(badFields.status, 400)
})

test('http-test: wrong types and HEAD-with-body are 400; cross-origin 403', async () => {
  jwtFake.__setToken('tok-user-a')
  const url = 'http://localhost:3000/api/nodes/http-test'

  const badCredential = await httpTest.POST(
    req(url, { body: { url: 'https://example.com', credentialId: 42 } }),
  )
  assert.strictEqual(badCredential.status, 400)

  const headBody = await httpTest.POST(
    req(url, { body: { method: 'HEAD', url: 'https://example.com', body: 'x' } }),
  )
  assert.strictEqual(headBody.status, 400)

  const malformed = await httpTest.POST(rawReq(url, '{broken'))
  assert.strictEqual(malformed.status, 400)

  const cross = await httpTest.POST(
    rawReq(url, JSON.stringify({ url: 'https://example.com' }), {
      origin: 'https://evil.example',
      host: 'localhost:3000',
    }),
  )
  assert.strictEqual(cross.status, 403)
})

if (require.main === module) {
  run()
}

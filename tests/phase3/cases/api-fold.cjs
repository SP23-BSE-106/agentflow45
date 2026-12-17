/**
 * Vercel function-budget fold tests (25 route files → 1 dispatcher).
 *
 * Every call goes through the single `/api/[[...path]]` dispatcher with
 * the public URL and the path segments Next would hand it — never through
 * a handler module directly. One pin per folded area, plus the 404/405
 * edges. All calls are unauthenticated (guest / no token) and read-only
 * or refused before any write, so no test here writes a row, spends a
 * model call, or sends an email.
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) — no
 * live server, no live provider, no network.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const api = require('@/app/api/[[...path]]/route')

const AGENT_ID = '507f1f77bcf86cd799439011'

function pathOf(url) {
  return new URL(url).pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean)
}

async function call(method, url, body) {
  const res = await api[method](
    req(url, { method, body }),
    { params: Promise.resolve({ path: pathOf(url) }) },
  )
  const parsed = await readJson(res)
  return { res, body: parsed }
}

function expectStatus(got, want, body) {
  assert.strictEqual(got, want, `expected ${want}, got ${got}: ${JSON.stringify(body)}`)
}

// --- Areas that answer a guest read ---------------------------------------

test('fold: GET /api/integrations lists providers for a guest', async () => {
  const { res, body } = await call('GET', 'http://localhost:3000/api/integrations')
  expectStatus(res.status, 200, body)
  assert.ok(Array.isArray(body.integrations), 'integrations must be a list')
  assert.strictEqual(body.guest, true)
})

test('fold: GET /api/integrations/gmail returns one provider status', async () => {
  const { res, body } = await call('GET', 'http://localhost:3000/api/integrations/gmail')
  expectStatus(res.status, 200, body)
  assert.strictEqual(body.id, 'gmail')
  assert.strictEqual(body.connected, false)
})

test('fold: GET /api/agents lists an empty list for a guest', async () => {
  const { res, body } = await call('GET', 'http://localhost:3000/api/agents')
  expectStatus(res.status, 200, body)
  assert.deepStrictEqual(body, [])
})

test('fold: GET /api/auth/me answers user:null for a guest', async () => {
  const { res, body } = await call('GET', 'http://localhost:3000/api/auth/me')
  expectStatus(res.status, 200, body)
  assert.strictEqual(body.user, null)
})

test('fold: POST /api/auth/login with no credentials is a 400', async () => {
  const { res, body } = await call('POST', 'http://localhost:3000/api/auth/login', {})
  expectStatus(res.status, 400, body)
  assert.strictEqual(body.error, 'Missing email or password')
})

test('fold: GET /api/analytics answers the guest empty state', async () => {
  const { res, body } = await call('GET', 'http://localhost:3000/api/analytics')
  expectStatus(res.status, 200, body)
  assert.strictEqual(body.guest, true)
})

test('fold: GET /api/templates browses the public catalogue', async () => {
  const { res, body } = await call('GET', 'http://localhost:3000/api/templates')
  expectStatus(res.status, 200, body)
  assert.ok(Array.isArray(body.templates), 'templates must be a list')
  assert.ok(body.templates.length >= 10, 'seeded templates must be listed')
})

// --- Areas that refuse a guest before any work -----------------------------

test('fold: guest-only routes answer 401 through the dispatcher', async () => {
  const cases = [
    ['GET', 'http://localhost:3000/api/billing'],
    ['GET', 'http://localhost:3000/api/keys'],
    ['GET', 'http://localhost:3000/api/credentials'],
    ['DELETE', `http://localhost:3000/api/credentials/${AGENT_ID}`],
    ['GET', 'http://localhost:3000/api/knowledge'],
    ['GET', 'http://localhost:3000/api/memory'],
    ['GET', 'http://localhost:3000/api/settings/system'],
    ['POST', 'http://localhost:3000/api/execute', {}],
    ['POST', 'http://localhost:3000/api/nodes/http-test', {}],
    ['GET', `http://localhost:3000/api/agents/${AGENT_ID}/webhook-url`],
    ['POST', `http://localhost:3000/api/agents/${AGENT_ID}/test-execute`, {}],
  ]
  for (const [method, url, body] of cases) {
    const { res, body: parsed } = await call(method, url, body)
    expectStatus(res.status, 401, parsed)
  }
})

test('fold: POST /api/contact with no name is a 400 (nothing sent)', async () => {
  const { res, body } = await call('POST', 'http://localhost:3000/api/contact', {})
  expectStatus(res.status, 400, body)
  assert.strictEqual(body.error, 'Missing name')
})

// --- 404 / 405 edges ---------------------------------------------------------

test('fold: unknown paths are a JSON 404', async () => {
  for (const url of [
    'http://localhost:3000/api/nope',
    'http://localhost:3000/api/teams',
    'http://localhost:3000/api/orchestrate',
    'http://localhost:3000/api/orchestrate/plan',
    'http://localhost:3000/api',
    'http://localhost:3000/api/auth/unknown',
    'http://localhost:3000/api/rag/unknown',
    'http://localhost:3000/api/settings/unknown',
    'http://localhost:3000/api/dev/unknown',
    'http://localhost:3000/api/runs/a/b/c/d/e',
    'http://localhost:3000/api/credentials/a/b',
    'http://localhost:3000/api/integrations/a/b',
    'http://localhost:3000/api/nodes/unknown',
    'http://localhost:3000/api/approvals',
    `http://localhost:3000/api/approvals/${AGENT_ID}/approve`,
  ]) {
    const { res, body } = await call('GET', url)
    expectStatus(res.status, 404, body)
    assert.strictEqual(body.error, 'Not found')
  }
})

test('fold: registered path without that method is a 405', async () => {
  const cases = [
    ['PUT', 'http://localhost:3000/api/billing'],
    ['GET', 'http://localhost:3000/api/execute'],
    ['GET', 'http://localhost:3000/api/payments/checkout'],
    ['GET', 'http://localhost:3000/api/contact'],
  ]
  for (const [method, url] of cases) {
    const { res, body } = await call(method, url)
    expectStatus(res.status, 405, body)
    assert.strictEqual(body.error, 'Method not allowed')
  }
})

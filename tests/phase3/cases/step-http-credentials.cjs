/**
 * Step-data-access Lane B (M6/M7/M17, D1a/D3a/D6a) — HTTP credentials,
 * legacy API node fields, honest empty-URL failure, SSRF guard.
 *
 * Handler-direct + unit + ephemeral-server tests (no live servers, no
 * `next start` — the proof phase does live proofs):
 * (a) POST/GET/DELETE /api/credentials — auth, ownership, validation,
 *     encrypted-at-rest storage, no secret ever in a response.
 * (b) SSRF validator — private/loopback/link-local/reserved addresses
 *     refused for IPv4 and IPv6, including 169.254.169.254 and
 *     ::ffff:127.0.0.1; redirects to a private address refused.
 * (c) Credential resolution — loadCredentialsForNodes + the HTTP
 *     executor against an in-process ephemeral server: the endpoint
 *     receives the Authorization header, from the item path
 *     (ctx.credentials) and from the string path (runWorkflowNode).
 * (d) Legacy api node — method/headers/body honoured, empty URL fails
 *     honestly with "No API URL configured", plaintext Authorization
 *     refused.
 *
 * All key material below is test fixtures (test-… markers), never real
 * credentials. Last-4 only, nowhere else.
 */
'use strict'

const http = require('node:http')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const credentialsRoute = require('@/app/api/credentials/handler')
const credentialByIdRoute = require('@/app/api/credentials/[id]/handler')
const { saveCredential, loadCredentialsForNodes, collectCredentialIds } = require('@/lib/credentials/store')
const { decrypt } = require('@/lib/crypto')
const { isPrivateIp, resolvePublicAddresses } = require('@/lib/ssrf')
const { executeHttpNode, buildCredentialHeaders } = require('@/lib/nodes/executors/http')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID

// ── Ephemeral in-process server (not a long-lived server) ─────────────

let server = null
let port = 0
let lastRequest = null
// S1-F1 regression: the redirect target for the /jump route, set by the
// cross-origin test (a second local server on another port).
let jumpTarget = null

async function ensureServer() {
  if (server) return
  server = http.createServer((request, res) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      lastRequest = { method: request.method, url: request.url, headers: { ...request.headers }, body }
      if (request.url === '/redir') {
        res.writeHead(302, { Location: 'http://169.254.169.254/x' })
        res.end()
        return
      }
      if (request.url === '/fail') {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('boom')
        return
      }
      if (request.url === '/jump' && jumpTarget) {
        res.writeHead(302, { Location: jumpTarget })
        res.end()
        return
      }
      if (request.url === '/hop') {
        res.writeHead(302, { Location: '/land' })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
}

async function stopServer() {
  if (!server) return
  const closing = server
  server = null
  await new Promise((resolve) => closing.close(resolve))
}

const base = () => `http://127.0.0.1:${port}`

function setLoopback(allowed) {
  if (allowed) process.env.ALLOW_LOOPBACK_FETCH = 'true'
  else delete process.env.ALLOW_LOOPBACK_FETCH
}

function credentialRow(id) {
  return dbFake.__dump('credentials').find((row) => String(row._id) === String(id))
}

// ── (a) Credentials API ───────────────────────────────────────────────

test('step-http-credentials: GET as a guest is 401', async () => {
  jwtFake.__setToken(null)
  const res = await credentialsRoute.GET()
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}`)
})

test('step-http-credentials: POST creates a Basic credential, encrypted at rest, no secret in the response', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await credentialsRoute.POST(
    req('http://localhost:3000/api/credentials', {
      body: { type: 'httpBasicAuth', name: 'test-basic', fields: { username: 'test-user', password: 'test-pass-1234' } },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.ok(body.id, 'create must return the credential id')
  assert.strictEqual(body.type, 'httpBasicAuth')
  assert.strictEqual(body.name, 'test-basic')
  assert.ok(!('fields' in body), 'create response must not echo the fields')
  assert.ok(!JSON.stringify(body).includes('test-pass-1234'), 'password leaked into the create response')
  const row = credentialRow(body.id)
  assert.ok(row, 'no credentials row stored')
  assert.strictEqual(row.userId, USER_A)
  assert.ok(row.data && row.data !== 'test-pass-1234', 'credential must be stored encrypted, never plaintext')
  const stored = JSON.parse(decrypt(row.data))
  assert.strictEqual(stored.username, 'test-user')
  assert.strictEqual(stored.password, 'test-pass-1234')
})

test('step-http-credentials: POST rejects unknown types, missing fields, unknown fields, bad URLs, bad shapes', async () => {
  jwtFake.__setToken('tok-user-a')
  const cases = [
    [{ type: 'no-such-type', name: 'x', fields: {} }, 'unknown type'],
    [{ type: 'httpBasicAuth', name: 'x', fields: { username: 'u' } }, 'missing required password'],
    [{ type: 'httpBasicAuth', name: 'x', fields: { username: 'u', password: 'p', injected: 'v' } }, 'unknown field'],
    [{ type: 'httpBasicAuth', name: 'x', fields: { username: 'u', password: 42 } }, 'non-string field'],
    [{ type: 'httpBasicAuth', name: '', fields: { username: 'u', password: 'p' } }, 'empty name'],
    [{ type: 'httpBasicAuth', name: 'n'.repeat(101), fields: { username: 'u', password: 'p' } }, 'name too long'],
    [{ type: 'oAuth2Api', name: 'x', fields: { clientId: 'c', clientSecret: 's', baseUrl: 'ftp://example.com' } }, 'non-http baseUrl'],
    [{ type: 'httpBasicAuth', name: 'x' }, 'missing fields object'],
  ]
  for (const [payload, why] of cases) {
    const res = await credentialsRoute.POST(req('http://localhost:3000/api/credentials', { body: payload }))
    assert.strictEqual(res.status, 400, `${why}: expected 400, got ${res.status}`)
  }
  assert.strictEqual(dbFake.__dump('credentials').length, 0, 'rejected creates must store nothing')
})

test('step-http-credentials: GET lists only the caller’s credentials, id/type/name only', async () => {
  jwtFake.__setToken('tok-user-a')
  const ownId = await saveCredential(USER_A, 'httpHeaderAuth', 'test-header', { name: 'X-Test-Auth', value: 'test-value-5678' })
  await saveCredential(USER_B, 'httpBasicAuth', 'other-user-cred', { username: 'other', password: 'other-pass-9999' })
  const res = await credentialsRoute.GET()
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.ok(Array.isArray(body.credentials), 'credentials must be an array')
  assert.strictEqual(body.credentials.length, 1, `expected 1 own credential, got ${body.credentials.length}`)
  assert.deepStrictEqual(body.credentials[0], { id: ownId, type: 'httpHeaderAuth', name: 'test-header' })
  assert.ok(!JSON.stringify(body).includes('test-value-5678'), 'secret value leaked into the list response')
  assert.ok(!JSON.stringify(body).includes('other-pass-9999'), 'another user’s secret leaked into the list response')
})

test('step-http-credentials: POST with the same name replaces, DELETE removes only the owner’s row', async () => {
  jwtFake.__setToken('tok-user-a')
  const first = await credentialsRoute.POST(
    req('http://localhost:3000/api/credentials', {
      body: { type: 'httpBasicAuth', name: 'test-basic', fields: { username: 'u1', password: 'test-pass-1111' } },
    }),
  )
  const firstBody = await readJson(first)
  assert.strictEqual(first.status, 201, JSON.stringify(firstBody))
  const second = await credentialsRoute.POST(
    req('http://localhost:3000/api/credentials', {
      body: { type: 'httpBasicAuth', name: 'test-basic', fields: { username: 'u2', password: 'test-pass-2222' } },
    }),
  )
  const secondBody = await readJson(second)
  assert.strictEqual(second.status, 201, JSON.stringify(secondBody))
  assert.strictEqual(secondBody.id, firstBody.id, 'same name+type must replace, not duplicate')
  assert.strictEqual(dbFake.__dump('credentials').length, 1, 'replace must leave exactly one row')

  const otherId = await saveCredential(USER_B, 'httpBasicAuth', 'other-user-cred', { username: 'o', password: 'other-pass-9999' })
  const deleteOther = await credentialByIdRoute.DELETE(
    req(`http://localhost:3000/api/credentials/${otherId}`, { method: 'DELETE' }),
    { params: Promise.resolve({ id: otherId }) },
  )
  assert.strictEqual(deleteOther.status, 404, `deleting another user’s credential must be 404, got ${deleteOther.status}`)
  assert.ok(credentialRow(otherId), 'another user’s credential must survive a 404 delete')

  const deleteBad = await credentialByIdRoute.DELETE(
    req('http://localhost:3000/api/credentials/not-an-id', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'not-an-id' }) },
  )
  assert.strictEqual(deleteBad.status, 404, `malformed id must be 404, got ${deleteBad.status}`)

  const deleted = await credentialByIdRoute.DELETE(
    req(`http://localhost:3000/api/credentials/${firstBody.id}`, { method: 'DELETE' }),
    { params: Promise.resolve({ id: firstBody.id }) },
  )
  const deletedBody = await readJson(deleted)
  assert.strictEqual(deleted.status, 200, JSON.stringify(deletedBody))
  assert.strictEqual(deletedBody.success, true)
  assert.strictEqual(credentialRow(firstBody.id), undefined, 'deleted credential must be gone')

  jwtFake.__setToken(null)
  const guestDelete = await credentialByIdRoute.DELETE(
    req(`http://localhost:3000/api/credentials/${otherId}`, { method: 'DELETE' }),
    { params: Promise.resolve({ id: otherId }) },
  )
  assert.strictEqual(guestDelete.status, 401, `guest delete must be 401, got ${guestDelete.status}`)
})

// ── (b) SSRF validator ────────────────────────────────────────────────

test('step-http-credentials: SSRF refuses private, loopback, link-local and reserved IPs (v4 and v6)', () => {
  const blocked = [
    '127.0.0.1', '127.0.0.5', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '0.0.0.0', '100.64.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd00::1', 'ff02::1', '2001:db8::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
  ]
  for (const ip of blocked) {
    assert.strictEqual(isPrivateIp(ip), true, `${ip} must be treated as private`)
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.strictEqual(isPrivateIp(ip), false, `${ip} must be treated as public`)
  }
})

test('step-http-credentials: SSRF resolution rejects literal private IPs and localhost', async () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', 'localhost', '::1']) {
    await assert.rejects(
      resolvePublicAddresses(host, { allowLoopback: false }),
      /Refusing|Could not resolve/,
      `${host} must not resolve to a fetchable address`,
    )
  }
})

// ── (c) Credential resolution + HTTP executor ─────────────────────────

test('step-http-credentials: collectCredentialIds gathers refs and ignores junk', () => {
  const nodes = [
    { config: { credentials: { httpBasicAuth: 'aaaaaaaaaaaaaaaaaaaaaaaa', httpHeaderAuth: 'bbbbbbbbbbbbbbbbbbbbbbbb' } } },
    { config: { credentials: { httpBasicAuth: 'aaaaaaaaaaaaaaaaaaaaaaaa' } } },
    { config: { credentials: 'not-an-object' } },
    { config: {} },
    {},
  ]
  const ids = collectCredentialIds(nodes)
  assert.deepStrictEqual(ids.sort(), ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb'])
})

test('step-http-credentials: HTTP executor sends Basic auth from a resolved credential (item path)', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const id = await saveCredential(USER_A, 'httpBasicAuth', 'test-basic', { username: 'test-user', password: 'test-pass-1234' })
    const node = { id: 'h1', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/echo`, method: 'GET', credentials: { httpBasicAuth: id } } }
    const credentials = await loadCredentialsForNodes(USER_A, [node])
    assert.strictEqual(credentials.size, 1, 'one referenced credential must resolve')
    const result = await executeHttpNode({
      node,
      config: node.config,
      items: [itemFromText('hi')],
      ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
    })
    assert.strictEqual(result.items[0].json.status, 200)
    const expected = `Basic ${Buffer.from('test-user:test-pass-1234').toString('base64')}`
    assert.strictEqual(lastRequest.headers.authorization, expected, 'endpoint must receive the Basic Authorization header')
    assert.ok(!JSON.stringify(result.items).includes('test-pass-1234'), 'credential value leaked into the run result')
  } finally {
    setLoopback(false)
  }
})

test('step-http-credentials: HTTP executor sends header auth, fails honestly on unresolved refs and plaintext Authorization', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const id = await saveCredential(USER_A, 'httpHeaderAuth', 'test-header', { name: 'X-Test-Auth', value: 'test-value-5678' })
    const node = { id: 'h1', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/echo`, method: 'GET', credentials: { httpHeaderAuth: id } } }
    const credentials = await loadCredentialsForNodes(USER_A, [node])
    await executeHttpNode({
      node,
      config: node.config,
      items: [itemFromText('hi')],
      ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
    })
    assert.strictEqual(lastRequest.headers['x-test-auth'], 'test-value-5678', 'endpoint must receive the named header')

    // A credential id that belongs to nobody resolves to nothing, and the
    // node fails instead of sending the request unauthenticated.
    const ghost = { id: 'h2', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/echo`, method: 'GET', credentials: { httpBasicAuth: 'aaaaaaaaaaaaaaaaaaaaaaaa' } } }
    await assert.rejects(
      executeHttpNode({
        node: ghost,
        config: ghost.config,
        items: [itemFromText('hi')],
        ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials: await loadCredentialsForNodes(USER_A, [ghost]) },
      }),
      /was not resolved/,
      'unresolved credential must throw, not fetch unauthenticated',
    )

    // Plaintext Authorization in node config is refused, not sent.
    const plain = { id: 'h3', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/echo`, method: 'GET', headers: { Authorization: 'Bearer test-plain-0000' } } }
    await assert.rejects(
      executeHttpNode({
        node: plain,
        config: plain.config,
        items: [itemFromText('hi')],
        ctx: { userId: USER_A, vars: {}, nodeOutputs: {} },
      }),
      /saved credential/,
      'plaintext Authorization header must be refused',
    )

    // buildCredentialHeaders: unknown credential types fail, values never
    // appear in the message.
    assert.throws(
      () => buildCredentialHeaders({ credentials: { noSuchType: 'x' } }, new Map([['x', {}]])),
      /not supported/,
      'unknown credential type must throw',
    )
  } finally {
    setLoopback(false)
  }
})

test('step-http-credentials: HTTP executor refuses a redirect to 169.254.169.254 and reports non-2xx without the URL', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const node = { id: 'h1', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/redir`, method: 'GET' } }
    await assert.rejects(
      executeHttpNode({
        node,
        config: node.config,
        items: [itemFromText('hi')],
        ctx: { userId: USER_A, vars: {}, nodeOutputs: {} },
      }),
      /private|169\.254/,
      'redirect to link-local metadata address must be refused',
    )

    const failing = { id: 'h2', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/fail`, method: 'GET' } }
    await assert.rejects(
      executeHttpNode({
        node: failing,
        config: failing.config,
        items: [itemFromText('hi')],
        ctx: { userId: USER_A, vars: {}, nodeOutputs: {} },
      }),
      (error) => {
        assert.strictEqual(error.message, 'HTTP node got status 500.', 'non-2xx message must be exact')
        assert.ok(!error.message.includes('127.0.0.1'), 'URL must not appear in the error message')
        return true
      },
      'non-2xx must fail without the URL in the message',
    )
  } finally {
    setLoopback(false)
  }
})

test('step-http-credentials: item path resolves credentials from ctx.credentials end to end', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const id = await saveCredential(USER_A, 'httpBasicAuth', 'test-basic', { username: 'test-user', password: 'test-pass-1234' })
    const graph = {
      nodes: [
        { id: 't1', name: 'Trigger', type: 'trigger', config: {} },
        { id: 'h1', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/echo`, method: 'GET', credentials: { httpBasicAuth: id } } },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'h1' }],
    }
    const credentials = await loadCredentialsForNodes(USER_A, graph.nodes)
    const result = await executeWorkflowItems(graph, [itemFromText('hi')], { userId: USER_A, credentials })
    assert.strictEqual(result.status, 'success', `item run must succeed, got ${result.status}`)
    const expected = `Basic ${Buffer.from('test-user:test-pass-1234').toString('base64')}`
    assert.strictEqual(lastRequest.headers.authorization, expected, 'item-path run must send the resolved credential')
  } finally {
    setLoopback(false)
  }
})

// ── (d) Legacy api node ───────────────────────────────────────────────

test('step-http-credentials: api node with no URL fails honestly (M17)', async () => {
  const result = await runWorkflowNode({
    node: { id: 'a1', name: 'API', type: 'api', config: { url: '' } },
    userId: USER_A,
    input: 'hello',
    originalInput: 'hello',
  })
  assert.strictEqual(result.ok, false, 'empty-URL api node must not succeed')
  assert.strictEqual(result.error, 'No API URL configured', 'empty-URL message must be exact')
  assert.strictEqual(result.state, 'hello', 'failed node keeps the input state')
})

test('step-http-credentials: api node honours method, headers and body (M7)', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const result = await runWorkflowNode({
      node: {
        id: 'a1',
        name: 'API',
        type: 'api',
        config: {
          url: `${base()}/echo`,
          method: 'POST',
          headers: { 'X-Test-Auth': 'test-header-1111', 'Content-Type': 'application/json' },
          body: { hello: 'world' },
        },
      },
      userId: USER_A,
      input: 'hello',
      originalInput: 'hello',
    })
    assert.strictEqual(result.ok, true, `api node must succeed: ${result.error ?? result.summary}`)
    assert.strictEqual(lastRequest.method, 'POST', 'api node must use the configured method')
    assert.strictEqual(lastRequest.headers['x-test-auth'], 'test-header-1111', 'api node must send configured headers')
    assert.strictEqual(lastRequest.body, JSON.stringify({ hello: 'world' }), 'api node must send the JSON body')
  } finally {
    setLoopback(false)
  }
})

test('step-http-credentials: api node sends a saved credential and refuses plaintext Authorization (M7)', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const id = await saveCredential(USER_A, 'httpBasicAuth', 'test-basic', { username: 'test-user', password: 'test-pass-1234' })
    const authed = await runWorkflowNode({
      node: {
        id: 'a1',
        name: 'API',
        type: 'api',
        config: { url: `${base()}/echo`, method: 'GET', credentials: { httpBasicAuth: id } },
      },
      userId: USER_A,
      input: 'hello',
      originalInput: 'hello',
    })
    assert.strictEqual(authed.ok, true, `credentialed api node must succeed: ${authed.error ?? authed.summary}`)
    const expected = `Basic ${Buffer.from('test-user:test-pass-1234').toString('base64')}`
    assert.strictEqual(lastRequest.headers.authorization, expected, 'api node must send the resolved credential')

    const plain = await runWorkflowNode({
      node: {
        id: 'a2',
        name: 'API',
        type: 'api',
        config: { url: `${base()}/echo`, method: 'GET', headers: { Authorization: 'Bearer test-plain-0000' } },
      },
      userId: USER_A,
      input: 'hello',
      originalInput: 'hello',
    })
    assert.strictEqual(plain.ok, false, 'plaintext Authorization must fail the api node')
    assert.ok(/saved credential/.test(plain.error ?? ''), 'plaintext refusal must point at saved credentials')

    const blocked = await runWorkflowNode({
      node: { id: 'a3', name: 'API', type: 'api', config: { url: 'http://169.254.169.254/latest/meta-data/', method: 'GET' } },
      userId: USER_A,
      input: 'hello',
      originalInput: 'hello',
    })
    assert.strictEqual(blocked.ok, false, 'api node must refuse the metadata address')
    assert.ok(!JSON.stringify(blocked).includes('test-pass-1234'), 'no credential value in the blocked result')
  } finally {
    setLoopback(false)
  }
})

test('step-http-credentials: S1-F1 cross-origin redirect strips credential headers and body', async () => {
  await ensureServer()
  setLoopback(true)
  let second = null
  let secondRequest = null
  try {
    second = http.createServer((request, res) => {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        secondRequest = { method: request.method, url: request.url, headers: { ...request.headers }, body }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise((resolve) => second.listen(0, '127.0.0.1', resolve))
    // A different port is a different origin: the credential must not
    // follow the redirect there.
    jumpTarget = `http://127.0.0.1:${second.address().port}/land`
    const id = await saveCredential(USER_A, 'httpBasicAuth', 'test-basic-redirect', { username: 'test-user', password: 'test-pass-1234' })
    const node = { id: 'h1', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/jump`, method: 'POST', headers: { 'X-Test-Header': 'test-value-1' }, body: 'secret-body', credentials: { httpBasicAuth: id } } }
    const credentials = await loadCredentialsForNodes(USER_A, [node])
    const result = await executeHttpNode({
      node,
      config: node.config,
      items: [itemFromText('hi')],
      ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
    })
    assert.strictEqual(result.items[0].json.status, 200)
    assert.ok(secondRequest, 'the redirect target must have been hit')
    assert.strictEqual(secondRequest.headers.authorization, undefined, 'cross-origin redirect must not forward Authorization')
    assert.strictEqual(secondRequest.body, '', 'cross-origin redirect must not re-send the body')
    assert.strictEqual(secondRequest.headers['x-test-header'], 'test-value-1', 'non-credential headers still travel')
    assert.ok(!JSON.stringify(result.items).includes('test-pass-1234'), 'credential value leaked into the run result')
  } finally {
    jumpTarget = null
    if (second) await new Promise((resolve) => second.close(resolve))
    setLoopback(false)
  }
})

test('step-http-credentials: S1-F1 same-origin redirect keeps credential headers', async () => {
  await ensureServer()
  setLoopback(true)
  try {
    const id = await saveCredential(USER_A, 'httpBasicAuth', 'test-basic-redirect', { username: 'test-user', password: 'test-pass-1234' })
    const node = { id: 'h1', name: 'HTTP', type: 'httpRequest', config: { url: `${base()}/hop`, method: 'GET', credentials: { httpBasicAuth: id } } }
    const credentials = await loadCredentialsForNodes(USER_A, [node])
    const result = await executeHttpNode({
      node,
      config: node.config,
      items: [itemFromText('hi')],
      ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
    })
    assert.strictEqual(result.items[0].json.status, 200)
    const expected = `Basic ${Buffer.from('test-user:test-pass-1234').toString('base64')}`
    assert.strictEqual(lastRequest.url, '/land', 'the redirect must have been followed')
    assert.strictEqual(lastRequest.headers.authorization, expected, 'same-origin redirect keeps Authorization')
  } finally {
    setLoopback(false)
  }
})

test('step-http-credentials: stop the ephemeral server', async () => {
  await stopServer()
  assert.ok(true)
})

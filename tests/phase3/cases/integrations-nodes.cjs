/**
 * Integration nodes + API routes tests (AF-011/AF-012).
 *
 * (a) Descriptions: the integration nodes register, resolve, and
 *     validate config through the registry's own checks and the AF-005
 *     derived config schemas — no second copy of the config shape.
 * (b) Node executors: run through the generic integration executor
 *     against a stub transport (default-transport seam), including
 *     {{ }} template resolution and honest failures for a missing
 *     credential / unknown operation.
 * (c) API routes: connect/status/disconnect for the providers,
 *     with ownership isolation (user B never sees user A's connection)
 *     and no key material in any response.
 * (d) HTTP Request node: still registered and still working against
 *     an ephemeral local server — the escape hatch is untouched.
 *
 * All provider calls go through the stub transport; all token values
 * below are test fixtures (test-… markers). No real provider is called.
 */
'use strict'

const http = require('node:http')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const { getNodeType, listNodeTypes } = require('@/lib/nodes/registry')
const { registerIntegrationNodeTypes } = require('@/lib/nodes/descriptions/integrations')
const { validateNodeConfig } = require('@/lib/nodes/schemas/index')
const { __setDefaultTransportForTests, createStubTransport } = require('@/lib/integrations/transport')
const { executeGmailNode } = require('@/lib/nodes/executors/gmail')
const { executeSlackNode } = require('@/lib/nodes/executors/slack')
const { executeHttpNode } = require('@/lib/nodes/executors/http')
const { saveCredential, getCredential } = require('@/lib/credentials/store')
const integrationsRoute = require('@/app/api/integrations/handler')
const providerRoute = require('@/app/api/integrations/[provider]/handler')

const USER_A = jwtFake.USER_A_ID

const GOOGLE_FIELDS = {
  accessToken: 'test-access-token',
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  refreshToken: 'test-refresh-token',
}
const SLACK_FIELDS = { token: 'test-xoxb-token' }

function asUserA() {
  jwtFake.__setToken('tok-user-a')
}

function asUserB() {
  jwtFake.__setToken('tok-user-b')
}

function asGuest() {
  jwtFake.__setToken(null)
}

function ensureDescriptions() {
  if (!getNodeType('gmail')) registerIntegrationNodeTypes()
}

// ── Descriptions ─────────────────────────────────────────────────────

test('integrations nodes: all 100 descriptions register and resolve (AF-021)', () => {
  ensureDescriptions()
  for (const name of ['gmail', 'googleSheets', 'googleDrive', 'slack']) {
    const desc = getNodeType(name)
    assert.ok(desc, `${name} resolves`)
    assert.strictEqual(desc.version, 1)
    assert.ok(desc.properties.some((prop) => prop.name === 'operation'))
    assert.ok(desc.properties.some((prop) => prop.name === 'parameters'))
  }
  const names = listNodeTypes().map((desc) => desc.name)
  for (const name of ['gmail', 'googleSheets', 'googleDrive', 'slack']) {
    assert.ok(names.includes(name), `${name} is listed`)
  }
  // Every registered integration has a derived description with the
  // same operation + parameters shape as the hand-written four.
  const { listIntegrations } = require('@/lib/integrations/registry')
  for (const adapter of listIntegrations()) {
    const desc = getNodeType(adapter.id)
    assert.ok(desc, `${adapter.id} description resolves`)
    assert.strictEqual(desc.version, 1)
    assert.ok(desc.properties.some((prop) => prop.name === 'operation'), `${adapter.id}: operation property`)
    assert.ok(desc.properties.some((prop) => prop.name === 'parameters'), `${adapter.id}: parameters property`)
    const operationProp = desc.properties.find((prop) => prop.name === 'operation')
    assert.deepStrictEqual(
      operationProp.options.map((option) => option.value).sort(),
      adapter.operations.map((op) => op.name).sort(),
      `${adapter.id}: description options match adapter operations`,
    )
  }
})

test('integrations nodes: derived config schemas accept good config and reject bad operations', () => {
  ensureDescriptions()
  const good = validateNodeConfig('gmail', { operation: 'sendMessage', parameters: { to: 'a@example.com' } })
  assert.strictEqual(good.ok, true)
  const bad = validateNodeConfig('gmail', { operation: 'no-such-op', parameters: {} })
  assert.strictEqual(bad.ok, false)
  assert.ok(bad.errors.join(' ').includes('operation'))
  const missing = validateNodeConfig('slack', { parameters: {} })
  // operation has a default (first operation), so a missing operation
  // still validates — the executor then runs the default operation.
  assert.strictEqual(missing.ok, true)
  assert.strictEqual(missing.config.operation, 'postMessage')
  assert.strictEqual(validateNodeConfig('no-such-node', {}).ok, false)
})

// ── Node executors (stub transport) ──────────────────────────────────

function gmailSendStub() {
  return createStubTransport([
    { method: 'POST', pattern: '/messages/send', respond: () => ({ status: 200, json: { id: 'sent-1', threadId: 'th-1' } }) },
  ])
}

function nodeCtx(credentialId, fields) {
  return {
    userId: 'test-user',
    vars: {},
    nodeOutputs: {},
    credentials: new Map([[credentialId, fields]]),
  }
}

test('integrations nodes: Gmail executor sends through the stub and resolves {{ }} templates', async () => {
  const stub = gmailSendStub()
  __setDefaultTransportForTests(stub)
  try {
    const out = await executeGmailNode({
      node: { id: 'n1', type: 'gmail', config: {} },
      config: {
        operation: 'sendMessage',
        parameters: { to: '{{ $json.email }}', subject: 'Hi {{ $json.name }}', body: 'hello' },
        credentials: { googleOAuth2: 'cred-1' },
      },
      items: [{ json: { email: 'a@example.com', name: 'Ada' }, pairedItem: 0 }],
      ctx: nodeCtx('cred-1', GOOGLE_FIELDS),
    })
    assert.strictEqual(out.items.length, 1)
    assert.strictEqual(out.items[0].json.id, 'sent-1')
    const call = stub.calls.find((entry) => entry.url.includes('/messages/send'))
    const decoded = Buffer.from(JSON.parse(call.body).raw, 'base64url').toString('utf8')
    assert.ok(decoded.includes('To: a@example.com'))
    assert.ok(decoded.includes('Subject: Hi Ada'))
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('integrations nodes: executor fails honestly without a credential or with an unknown operation', async () => {
  const stub = gmailSendStub()
  __setDefaultTransportForTests(stub)
  try {
    await assert.rejects(
      executeGmailNode({
        node: { id: 'n1', type: 'gmail', config: {} },
        config: { operation: 'sendMessage', parameters: { to: 'a@example.com', subject: 'x', body: 'y' }, credentials: {} },
        items: [{ json: {}, pairedItem: 0 }],
        ctx: nodeCtx('cred-1', GOOGLE_FIELDS),
      }),
      (error) => error.message.includes('needs a saved googleOAuth2 credential'),
    )
    await assert.rejects(
      executeGmailNode({
        node: { id: 'n1', type: 'gmail', config: {} },
        config: { operation: 'sendMessage', parameters: { to: 'a@example.com', subject: 'x', body: 'y' }, credentials: { googleOAuth2: 'missing-id' } },
        items: [{ json: {}, pairedItem: 0 }],
        ctx: nodeCtx('cred-1', GOOGLE_FIELDS),
      }),
      (error) => error.message.includes('was not resolved'),
    )
    await assert.rejects(
      executeGmailNode({
        node: { id: 'n1', type: 'gmail', config: {} },
        config: { operation: 'nope', parameters: {}, credentials: { googleOAuth2: 'cred-1' } },
        items: [{ json: {}, pairedItem: 0 }],
        ctx: nodeCtx('cred-1', GOOGLE_FIELDS),
      }),
      (error) => error.message.includes('has no operation'),
    )
    assert.strictEqual(stub.calls.length, 0)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('integrations nodes: Slack executor posts through the stub', async () => {
  const stub = createStubTransport([
    { method: 'POST', pattern: '/chat.postMessage', respond: () => ({ status: 200, json: { ok: true, ts: '1.2', channel: 'C1' } }) },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const out = await executeSlackNode({
      node: { id: 'n1', type: 'slack', config: {} },
      config: {
        operation: 'postMessage',
        parameters: { channel: 'C1', text: 'hello from the test' },
        credentials: { slackBotToken: 'cred-9' },
      },
      items: [{ json: {}, pairedItem: 0 }],
      ctx: nodeCtx('cred-9', SLACK_FIELDS),
    })
    assert.strictEqual(out.items[0].json.ts, '1.2')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

// ── API routes ───────────────────────────────────────────────────────

test('integrations routes: guest lists all 100 providers, all disconnected, no OAuth flow claimed', async () => {
  asGuest()
  const res = await integrationsRoute.GET()
  assert.strictEqual(res.status, 200)
  const body = await readJson(res)
  assert.strictEqual(body.guest, true)
  assert.strictEqual(body.integrations.length, 100)
  const ids = body.integrations.map((entry) => entry.id).sort()
  assert.strictEqual(new Set(ids).size, 100, 'API ids must be unique')
  for (const id of ['gmail', 'googleDrive', 'googleSheets', 'slack']) {
    assert.ok(ids.includes(id), `shipped provider ${id} is listed`)
  }
  for (const entry of body.integrations) {
    assert.strictEqual(entry.connected, false)
    assert.strictEqual(entry.credentialId, null)
    assert.strictEqual(entry.oauthFlowAvailable, false)
    assert.ok(!('accessToken' in entry) && !('token' in entry))
  }
  const one = await providerRoute.GET(req('http://test/api/integrations/gmail', { method: 'GET' }), {
    params: Promise.resolve({ provider: 'gmail' }),
  })
  assert.strictEqual(one.status, 200)
  const unknown = await providerRoute.GET(req('http://test/api/integrations/nope', { method: 'GET' }), {
    params: Promise.resolve({ provider: 'nope' }),
  })
  assert.strictEqual(unknown.status, 404)
})

test('integrations routes: connect is login-only and validates fields', async () => {
  asGuest()
  const guestRes = await providerRoute.POST(
    req('http://test/api/integrations/gmail', { body: { action: 'connect', name: 'x', fields: GOOGLE_FIELDS } }),
    { params: Promise.resolve({ provider: 'gmail' }) },
  )
  assert.strictEqual(guestRes.status, 401)

  asUserA()
  const missing = await providerRoute.POST(
    req('http://test/api/integrations/gmail', { body: { action: 'connect', name: 'gmail', fields: { clientId: 'x' } } }),
    { params: Promise.resolve({ provider: 'gmail' }) },
  )
  assert.strictEqual(missing.status, 400)
  const missingBody = await readJson(missing)
  assert.ok(missingBody.error.includes('accessToken'))

  const unknownField = await providerRoute.POST(
    req('http://test/api/integrations/gmail', { body: { action: 'connect', name: 'gmail', fields: { ...GOOGLE_FIELDS, evil: '1' } } }),
    { params: Promise.resolve({ provider: 'gmail' }) },
  )
  assert.strictEqual(unknownField.status, 400)
})

test('integrations routes: connect by fields, status flips, user B sees nothing', async () => {
  asUserA()
  // D7 (amendment A1): Slack is a guided-connect provider, so connect
  // tests the key first. The stub answers the verify call
  // (listChannels) for the test token; everything else this test
  // proves — save by fields, status flip, user-B isolation, no key
  // material in any response — is unchanged.
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/conversations.list',
      respond: () => ({ status: 200, json: { ok: true, channels: [{ id: 'C1', name: 'general' }] } }),
    },
  ])
  __setDefaultTransportForTests(stub)
  let res
  try {
    res = await providerRoute.POST(
      req('http://test/api/integrations/slack', { body: { action: 'connect', name: 'team slack', fields: SLACK_FIELDS } }),
      { params: Promise.resolve({ provider: 'slack' }) },
    )
  } finally {
    __setDefaultTransportForTests(null)
  }
  assert.strictEqual(res.status, 201)
  const body = await readJson(res)
  assert.strictEqual(body.connected, true)
  assert.strictEqual(body.credentialName, 'team slack')
  assert.ok(body.credentialId)
  assert.ok(!('token' in body) && !JSON.stringify(body).includes('test-xoxb-token'))

  const status = await providerRoute.GET(req('http://test/api/integrations/slack', { method: 'GET' }), {
    params: Promise.resolve({ provider: 'slack' }),
  })
  assert.strictEqual((await readJson(status)).connected, true)

  asUserB()
  const other = await providerRoute.GET(req('http://test/api/integrations/slack', { method: 'GET' }), {
    params: Promise.resolve({ provider: 'slack' }),
  })
  assert.strictEqual((await readJson(other)).connected, false)
})

test('integrations routes: connect by linking a saved credential row', async () => {
  asUserA()
  const id = await saveCredential(USER_A, 'googleOAuth2', 'my google', GOOGLE_FIELDS)
  const res = await providerRoute.POST(
    req('http://test/api/integrations/gmail', { body: { action: 'connect', credentialId: id } }),
    { params: Promise.resolve({ provider: 'gmail' }) },
  )
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await readJson(res)).connected, true)

  const wrongType = await saveCredential(USER_A, 'httpBasicAuth', 'basic', { username: 'u', password: 'p' })
  const bad = await providerRoute.POST(
    req('http://test/api/integrations/gmail', { body: { action: 'connect', credentialId: wrongType } }),
    { params: Promise.resolve({ provider: 'gmail' }) },
  )
  assert.strictEqual(bad.status, 400)
})

test('integrations routes: refresh swaps the access token; Slack refresh honestly 501s', async () => {
  asUserA()
  await saveCredential(USER_A, 'googleOAuth2', 'my google', GOOGLE_FIELDS)
  const stub = createStubTransport([
    { method: 'POST', pattern: 'oauth2.googleapis.com/token', respond: () => ({ status: 200, json: { access_token: 'test-fresh-token-2', expires_in: 3600 } }) },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const res = await providerRoute.POST(
      req('http://test/api/integrations/gmail', { body: { action: 'refresh' } }),
      { params: Promise.resolve({ provider: 'gmail' }) },
    )
    assert.strictEqual(res.status, 200)
    const rows = await dbFake.__db.collection('credentials').find({ userId: USER_A, type: 'googleOAuth2' }).toArray()
    assert.strictEqual(rows.length, 1)
    const stored = await getCredential(USER_A, String(rows[0]._id))
    assert.strictEqual(stored.fields.accessToken, 'test-fresh-token-2')
    assert.strictEqual(stored.fields.refreshToken, 'test-refresh-token')
  } finally {
    __setDefaultTransportForTests(null)
  }

  await saveCredential(USER_A, 'slackBotToken', 'team slack', SLACK_FIELDS)
  const slackRes = await providerRoute.POST(
    req('http://test/api/integrations/slack', { body: { action: 'refresh' } }),
    { params: Promise.resolve({ provider: 'slack' }) },
  )
  assert.strictEqual(slackRes.status, 501)
})

test('integrations routes: disconnect revokes at the provider and detaches the row', async () => {
  asUserA()
  await saveCredential(USER_A, 'slackBotToken', 'team slack', SLACK_FIELDS)
  const stub = createStubTransport([
    { method: 'POST', pattern: '/auth.revoke', respond: () => ({ status: 200, json: { ok: true } }) },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const res = await providerRoute.DELETE(req('http://test/api/integrations/slack', { method: 'DELETE' }), {
      params: Promise.resolve({ provider: 'slack' }),
    })
    assert.strictEqual(res.status, 200)
    const delBody = await readJson(res)
    assert.strictEqual(delBody.success, true)
    assert.strictEqual(delBody.disconnected, true)
    assert.strictEqual(delBody.detached, true, 'disconnect detaches, never deletes')
    assert.strictEqual(delBody.revoked, true)
    assert.ok(typeof delBody.note === 'string' && delBody.note.includes('revoked'))
    const status = await providerRoute.GET(req('http://test/api/integrations/slack', { method: 'GET' }), {
      params: Promise.resolve({ provider: 'slack' }),
    })
    assert.strictEqual((await readJson(status)).connected, false)
    const again = await providerRoute.DELETE(req('http://test/api/integrations/slack', { method: 'DELETE' }), {
      params: Promise.resolve({ provider: 'slack' }),
    })
    assert.strictEqual(again.status, 404)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

// ── HTTP escape hatch ────────────────────────────────────────────────

test('integrations nodes: HTTP Request node is untouched and still works', async () => {
  ensureDescriptions()
  const desc = getNodeType('httpRequest')
  assert.ok(desc, 'httpRequest still registered')
  assert.strictEqual(desc.version, 1)
  assert.ok(listNodeTypes().some((entry) => entry.name === 'httpRequest'))

  let server = null
  let port = 0
  let seen = null
  server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      seen = { method: request.method, url: request.url, body }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ hello: 'world' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
  // Loopback is refused by the SSRF guard unless opted in; other cases
  // toggle the flag, so set it here like step-http-credentials does.
  const previousLoopback = process.env.ALLOW_LOOPBACK_FETCH
  process.env.ALLOW_LOOPBACK_FETCH = 'true'
  try {
    const out = await executeHttpNode({
      node: { id: 'n1', type: 'httpRequest', config: {} },
      config: { method: 'GET', url: `http://127.0.0.1:${port}/ping` },
      items: [{ json: {}, pairedItem: 0 }],
      ctx: { userId: 'test-user', vars: {}, nodeOutputs: {} },
    })
    assert.strictEqual(out.items[0].json.body.hello, 'world')
    assert.strictEqual(seen.url, '/ping')
  } finally {
    if (previousLoopback === undefined) delete process.env.ALLOW_LOOPBACK_FETCH
    else process.env.ALLOW_LOOPBACK_FETCH = previousLoopback
    await new Promise((resolve) => server.close(resolve))
  }
})

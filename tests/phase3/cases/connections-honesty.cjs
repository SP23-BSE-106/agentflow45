/**
 * Connections honesty regression tests.
 *
 * One provider-less token must not connect every shared-type app; app
 * A's token must never be sent to app B; disconnect detaches instead
 * of deleting; guided tests cannot be bypassed through the generic
 * credentials route; auth prefixes match each provider; HTTP-200 error
 * payloads and non-idempotent retries do not fake success.
 *
 * Stub transport only — no real provider is called. All token values
 * are test fixtures.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

require('@/lib/integrations')
const providerRoute = require('@/app/api/integrations/[provider]/handler')
const credentialsRoute = require('@/app/api/credentials/handler')
const { getIntegration } = require('@/lib/integrations/registry')
const { buildConnectionStatus } = require('@/lib/integrations/connections')
const { createStubTransport, __setDefaultTransportForTests } = require('@/lib/integrations/transport')
const {
  saveCredential,
  getCredential,
  listCredentials,
  loadCredentialsForNodes,
  detachCredential,
} = require('@/lib/credentials/store')
const { makeIntegrationExecutor } = require('@/lib/nodes/adapters/integration')
const { buildCredentialHeaders } = require('@/lib/nodes/executors/http')
const { missingCredentialEntries } = require('@/lib/templates/store')
const { scrubSecrets } = require('@/lib/integrations/errors')

const USER_A = jwtFake.USER_A_ID

function authA() {
  jwtFake.__setToken('tok-user-a')
}
function params(provider) {
  return { params: Promise.resolve({ provider }) }
}
async function postProvider(provider, body) {
  const res = await providerRoute.POST(
    req(`http://localhost:3000/api/integrations/${provider}`, { body }),
    params(provider),
  )
  return { res, body: await readJson(res) }
}
async function statusOf(provider) {
  return buildConnectionStatus(getIntegration(provider), USER_A)
}
async function rows() {
  return dbFake.__db.collection('credentials').find({ userId: USER_A }).toArray()
}

test('honesty: one provider-less apiToken connects NO shared-type app; unique-type legacy still works', async () => {
  authA()
  await saveCredential(USER_A, 'apiToken', 'API Token', { token: 'test-legacy-token' })
  for (const provider of ['dropbox', 'box', 'gitlab', 'figma']) {
    const status = await statusOf(provider)
    assert.strictEqual(status.connected, false, `${provider} must not be connected by a legacy row`)
  }
  await saveCredential(USER_A, 'notionToken', 'Notion', { token: 'test-notion-token' })
  assert.strictEqual((await statusOf('notion')).connected, true, 'unique-type legacy row serves its one app')
})

test('honesty: executor refuses another app\u2019s token before any request', async () => {
  authA()
  const dropboxId = await saveCredential(USER_A, 'apiToken', 'Dropbox', { token: 'test-dropbox-token' }, 'dropbox')
  await saveCredential(USER_A, 'apiToken', 'Box', { token: 'test-box-token' }, 'box')
  const node = {
    id: 'n1',
    type: 'box',
    config: { operation: 'listFolderItems', parameters: {}, credentials: { apiToken: dropboxId } },
  }
  const credentials = await loadCredentialsForNodes(USER_A, [node])
  const stub = createStubTransport([{ method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) }])
  __setDefaultTransportForTests(stub)
  try {
    await assert.rejects(
      makeIntegrationExecutor('box')({
        node,
        config: node.config,
        items: [{ json: {}, pairedItem: 0 }],
        ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
      }),
      (error) => error.message.includes('belongs to Dropbox'),
    )
    assert.strictEqual(stub.calls.length, 0, 'no request may be sent with the wrong token')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('honesty: runtime auto-resolve uses the connected row when the node picked none', async () => {
  authA()
  await saveCredential(USER_A, 'apiToken', 'Dropbox', { token: 'test-dropbox-token' }, 'dropbox')
  const node = { id: 'n1', type: 'dropbox', config: { operation: 'listFolder', parameters: { path: '/Documents' } } }
  const credentials = await loadCredentialsForNodes(USER_A, [node])
  const stub = createStubTransport([
    { method: 'POST', pattern: 'list_folder', respond: () => ({ status: 200, json: { entries: [] } }) },
    { method: 'GET', pattern: '', respond: () => ({ status: 200, json: { entries: [] } }) },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const out = await makeIntegrationExecutor('dropbox')({
      node,
      config: node.config,
      items: [{ json: {}, pairedItem: 0 }],
      ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
    })
    assert.strictEqual(out.items.length, 1)
    assert.ok(stub.calls.length >= 1, 'the connected row was used automatically')
    assert.strictEqual(stub.calls[0].headers.Authorization, 'Bearer ' + 'test-dropbox-token')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('honesty: missing check is per provider for shared types', async () => {
  authA()
  await saveCredential(USER_A, 'apiToken', 'Dropbox', { token: 'test-dropbox-token' }, 'dropbox')
  const owned = await listCredentials(USER_A)
  const missing = missingCredentialEntries(owned, {
    nodes: [
      { id: 'a', type: 'dropbox', config: {} },
      { id: 'b', type: 'box', config: {} },
    ],
  })
  assert.deepStrictEqual(missing, ['apiToken@box'])
})

test('honesty: generic credentials route cannot bypass the guided test', async () => {
  authA()
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/user/repos',
      respond: (call) =>
        call.headers.Authorization === 'Bearer ' + 'test-good-token'
          ? { status: 200, json: [] }
          : { status: 401, json: { message: 'Bad credentials' } },
    },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const wrong = await credentialsRoute.POST(
      req('http://localhost:3000/api/credentials', {
        body: { type: 'githubToken', name: 'GitHub', fields: { token: 'test-wrong-token' } },
      }),
    )
    assert.strictEqual(wrong.status, 400, 'a rejected GitHub key must not save')
    assert.strictEqual((await rows()).length, 0)
    const right = await credentialsRoute.POST(
      req('http://localhost:3000/api/credentials', {
        body: { type: 'githubToken', name: 'GitHub', fields: { token: 'test-good-token' }, providerId: 'github' },
      }),
    )
    const rightBody = await readJson(right)
    assert.strictEqual(right.status, 201, JSON.stringify(rightBody))
    assert.strictEqual(rightBody.tested, true)
    const status = await statusOf('github')
    assert.strictEqual(status.connected, true)
    assert.strictEqual(status.tested, true, 'status exposes the tested state')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('honesty: untested save reports saved-not-tested; test-existing stamps testedAt', async () => {
  authA()
  const connected = await postProvider('notion', {
    action: 'connect',
    name: 'Notion',
    fields: { token: 'test-notion-token' },
  })
  assert.strictEqual(connected.res.status, 201)
  assert.strictEqual(connected.body.tested, false)
  assert.ok(connected.body.note.includes('not tested'), connected.body.note)

  // GitHub: save untested via store, then test-existing through the route.
  const id = await saveCredential(USER_A, 'githubToken', 'GitHub', { token: 'test-good-token' }, 'github')
  assert.strictEqual((await statusOf('github')).tested, false)
  const stub = createStubTransport([
    { method: 'GET', pattern: '/user/repos', respond: () => ({ status: 200, json: [] }) },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const tested = await postProvider('github', { action: 'test', credentialId: id })
    assert.strictEqual(tested.body.ok, true, JSON.stringify(tested.body))
    assert.strictEqual(tested.body.tested, true)
    assert.strictEqual((await statusOf('github')).tested, true)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('honesty: disconnect detaches, stops explicit nodes, reconnect reuses the row', async () => {
  authA()
  const id = await saveCredential(USER_A, 'apiToken', 'Dropbox', { token: 'test-dropbox-token' }, 'dropbox')
  const del = await providerRoute.DELETE(
    req('http://localhost:3000/api/integrations/dropbox', { method: 'DELETE', body: {} }),
    params('dropbox'),
  )
  const delBody = await readJson(del)
  assert.strictEqual(del.status, 200, JSON.stringify(delBody))
  assert.strictEqual(delBody.detached, true)
  assert.ok(delBody.note.includes('may still be live'), delBody.note)
  assert.strictEqual((await rows()).length, 1, 'row remains in Credentials')
  assert.strictEqual((await statusOf('dropbox')).connected, false)

  const node = {
    id: 'n1',
    type: 'dropbox',
    config: { operation: 'listFolder', parameters: {}, credentials: { apiToken: id } },
  }
  const credentials = await loadCredentialsForNodes(USER_A, [node])
  await assert.rejects(
    makeIntegrationExecutor('dropbox')({
      node,
      config: node.config,
      items: [{ json: {}, pairedItem: 0 }],
      ctx: { userId: USER_A, vars: {}, nodeOutputs: {}, credentials },
    }),
    (error) => error.message.includes('disconnected'),
  )

  const reconnected = await postProvider('dropbox', {
    action: 'connect',
    name: 'A different name',
    fields: { token: 'test-new-token' },
  })
  assert.strictEqual(reconnected.res.status, 201)
  assert.strictEqual(reconnected.body.credentialId, id, 'replace in place preserves the id')
  assert.strictEqual((await rows()).length, 1)
})

test('honesty: generic save never overwrites a provider-owned row', async () => {
  authA()
  const dropboxId = await saveCredential(USER_A, 'apiToken', 'API Token', { token: 'test-dropbox-token' }, 'dropbox')
  const genericId = await saveCredential(USER_A, 'apiToken', 'API Token', { token: 'test-generic-token' })
  assert.notStrictEqual(genericId, dropboxId)
  assert.strictEqual((await getCredential(USER_A, dropboxId)).fields.token, 'test-dropbox-token')
  // Case-insensitive replace within the same provider-less scope.
  const again = await saveCredential(USER_A, 'apiToken', 'api token', { token: 'test-generic-two' })
  assert.strictEqual(again, genericId)
})

test('honesty: auth prefixes match each provider', async () => {
  const cases = [
    ['linear', 'runQuery', { query: '{ viewer { id } }' }, { token: 'test-linear-key' }, 'test-linear-key'],
    ['unsplash', 'searchPhotos', { query: 'cats' }, { token: 'test-unsplash-key' }, 'Client-ID test-unsplash-key'],
    ['statuspage', 'listPages', {}, { accessToken: 'test-statuspage-key' }, 'OAuth test-statuspage-key'],
  ]
  for (const [provider, operation, input, credentials, expected] of cases) {
    const stub = createStubTransport([
      { method: 'POST', pattern: '', respond: () => ({ status: 200, json: { data: {} } }) },
      { method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) },
    ])
    await getIntegration(provider).execute(operation, input, { credentials, transport: stub, retryBaseMs: 0 })
    assert.strictEqual(stub.calls[0].headers.Authorization, expected, provider)
  }
  // Jira/Zendesk Basic with email, Bearer without.
  const jiraStub = createStubTransport([{ method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) }])
  await getIntegration('jira').execute('getIssue', { key: 'ABC-1' }, {
    credentials: { baseUrl: 'https://example.atlassian.net', email: 'a@example.com', accessToken: 'test-jira-token' },
    transport: jiraStub,
    retryBaseMs: 0,
  })
  assert.strictEqual(
    jiraStub.calls[0].headers.Authorization,
    `Basic ${Buffer.from('a@example.com:test-jira-token').toString('base64')}`,
  )
  const zenStub = createStubTransport([{ method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) }])
  await getIntegration('zendesk').execute('listTickets', {}, {
    credentials: { baseUrl: 'https://example.zendesk.com', email: 'a@example.com', token: 'test-zen-token' },
    transport: zenStub,
    retryBaseMs: 0,
  })
  assert.strictEqual(
    zenStub.calls[0].headers.Authorization,
    `Basic ${Buffer.from('a@example.com/token:test-zen-token').toString('base64')}`,
  )
})

test('honesty: HTTP-200 GraphQL/Vonage errors fail; non-idempotent POST is not retried', async () => {
  const gqlStub = createStubTransport([
    { method: 'POST', pattern: '/graphql', respond: () => ({ status: 200, json: { errors: [{ message: 'bad query' }] } }) },
  ])
  await assert.rejects(
    getIntegration('linear').execute('runQuery', { query: '{ x }' }, {
      credentials: { token: 'test-linear-key' },
      transport: gqlStub,
      retryBaseMs: 0,
    }),
    (error) => error.message.includes('bad query'),
  )
  const vonageStub = createStubTransport([
    {
      method: 'POST',
      pattern: '/sms/json',
      respond: () => ({ status: 200, json: { messages: [{ status: '4', 'error-text': 'invalid credentials' }] } }),
    },
  ])
  await assert.rejects(
    getIntegration('vonage').execute('sendSms', { from: 'a', to: 'b', text: 'hi' }, {
      credentials: { apiKey: 'test-key', apiSecret: 'test-secret' },
      transport: vonageStub,
      retryBaseMs: 0,
    }),
    (error) => error.message.includes('invalid credentials'),
  )
  let calls = 0
  const flaky = createStubTransport([
    {
      method: 'POST',
      pattern: '/sms/json',
      respond: () => {
        calls += 1
        return { status: 500, json: { error: 'boom' } }
      },
    },
  ])
  await assert.rejects(
    getIntegration('vonage').execute('sendSms', { from: 'a', to: 'b', text: 'hi' }, {
      credentials: { apiKey: 'test-key', apiSecret: 'test-secret' },
      transport: flaky,
      retryBaseMs: 0,
    }),
  )
  assert.strictEqual(calls, 1, 'a non-idempotent POST must not be retried')
})

test('honesty: HTTP node refuses type mismatch and empty auth fields', async () => {
  authA()
  const id = await saveCredential(USER_A, 'httpHeaderAuth', 'Header', { name: 'X-Key', value: 'test-value' })
  const nodes = [{ id: 'h', type: 'httpRequest', config: { credentials: { httpBasicAuth: id } } }]
  const credentials = await loadCredentialsForNodes(USER_A, nodes)
  assert.throws(
    () => buildCredentialHeaders({ credentials: { httpBasicAuth: id } }, credentials),
    /is a httpHeaderAuth credential, not httpBasicAuth/,
  )
  assert.throws(
    () =>
      buildCredentialHeaders(
        { credentials: { httpBasicAuth: 'x' } },
        new Map([['x', { username: '', password: '' }]]),
      ),
    /has no username/,
  )
  assert.throws(
    () =>
      buildCredentialHeaders(
        { credentials: { httpHeaderAuth: 'x' } },
        new Map([['x', { name: '', value: 'v' }]]),
      ),
    /has no name/,
  )
})

test('honesty: https-only credential URLs, trimmed fields, unknown params, secret scrubbing', async () => {
  authA()
  await assert.rejects(
    saveCredential(USER_A, 'selfHostedToken', 'Local', { baseUrl: 'http://192.168.1.5:8080', token: 'test-token' }, 'n8n'),
    /must use https/,
  )
  const id = await saveCredential(USER_A, 'apiToken', 'Trimmed', { token: '  test-token  ' }, 'dropbox')
  assert.strictEqual((await getCredential(USER_A, id)).fields.token, 'test-token')
  const stub = createStubTransport([{ method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) }])
  await assert.rejects(
    getIntegration('dropbox').execute('listFolder', { typoParam: 1 }, {
      credentials: { token: 'test-token' },
      transport: stub,
      retryBaseMs: 0,
    }),
    (error) => error.message.includes('unknown parameter'),
  )
  const scrubbed = scrubSecrets(
    'failed https://api.example.com/x?key=test-secret-value with Bearer <redacted>',
    ['test-secret-value'],
  )
  assert.ok(!scrubbed.includes('test-secret-value'), scrubbed)
  assert.ok(!scrubbed.includes('abcdef123456'), scrubbed)
})

test('honesty: oauthFlowAvailable is always false (BYOK only)', async () => {
  authA()
  process.env.GOOGLE_CLIENT_ID = 'test-login-client-id'
  try {
    assert.strictEqual((await statusOf('gmail')).oauthFlowAvailable, false)
  } finally {
    delete process.env.GOOGLE_CLIENT_ID
  }
})

test('honesty: detached unique-type row does not auto-resolve', async () => {
  authA()
  const id = await saveCredential(USER_A, 'notionToken', 'Notion', { token: 'test-notion-token' }, 'notion')
  await detachCredential(USER_A, id)
  assert.strictEqual((await statusOf('notion')).connected, false)
  const node = { id: 'n1', type: 'notion', config: { operation: 'search', parameters: {} } }
  const credentials = await loadCredentialsForNodes(USER_A, [node])
  assert.strictEqual(credentials.size, 0)
})

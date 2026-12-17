/**
 * Guided one-click connect tests (D7 / V7, amendment A1).
 *
 * Through the phase-3 require hook (fake DB, fake JWT) with a STUB
 * transport only — no real provider is ever called, no real key is
 * used. All token values below are test fixtures (test-… markers).
 *
 * Proven here, for each A1 provider (github, slack, telegram, trello):
 * (a) the test action with a wrong key fails in the form with the
 *     reason and saves nothing;
 * (b) the test action with a right key passes, still saving nothing;
 * (c) connect with a wrong key is refused (400) and saves nothing;
 * (d) connect with a right key saves, the catalog entry shows
 *     connected, the raw DB row holds ciphertext only (no marker
 *     value), and the vault decrypts back to exactly what was saved
 *     (reuse: the same saved connection is what the status, the list,
 *     and a later lookup all find);
 * (e) disconnect returns the entry to unconnected;
 * (f) another user sees connected:false (per-user scoping);
 * (g) guests cannot test or connect.
 * Plus: a provider with no test (notion) answers honestly and keeps
 * today's save-without-test behaviour.
 */
'use strict'

const { ObjectId } = require('mongodb')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

require('@/lib/integrations') // registers the full catalog
const providerRoute = require('@/app/api/integrations/[provider]/handler')
const listRoute = require('@/app/api/integrations/handler')
const { getIntegration } = require('@/lib/integrations/registry')
const { createStubTransport, __setDefaultTransportForTests } = require('@/lib/integrations/transport')
const { testIntegrationCredentials, verifyOperationFor } = require('@/lib/integrations/verify')
const { getCredential, saveCredential } = require('@/lib/credentials/store')
const { listIntegrations } = require('@/lib/integrations/registry')
const { INTEGRATION_CREDENTIAL_TYPES } = require('@/lib/integrations/credentials')

const USER_A = jwtFake.USER_A_ID

// Clearly-fake marker values: the tests assert their ABSENCE from
// stored rows, never their presence anywhere real.
const GOOD = {
  github: { token: 'test-good-github-token' },
  slack: { token: 'test-good-slack-token' },
  telegram: { token: 'test-good-telegram-token' },
  trello: { apiKey: 'test-good-trello-key', token: 'test-good-trello-token' },
}
const WRONG = {
  github: { token: 'test-wrong-github-token' },
  slack: { token: 'test-wrong-slack-token' },
  telegram: { token: 'test-wrong-telegram-token' },
  trello: { apiKey: 'test-wrong-trello-key', token: 'test-wrong-trello-token' },
}
const A1 = ['github', 'slack', 'telegram', 'trello']

/**
 * Stub that answers the four A1 verify calls like the real providers
 * would for a good vs a bad key: 200 with a valid shape for the good
 * marker, 401 otherwise. Auth is checked the way each adapter sends
 * it (header for github/slack, path for telegram, query for trello).
 */
function a1Stub() {
  return createStubTransport([
    {
      method: 'GET',
      pattern: '/user/repos',
      respond: (call) =>
        call.headers.Authorization === 'Bearer test-good-github-token'
          ? { status: 200, json: [] }
          : { status: 401, json: { message: 'Bad credentials' } },
    },
    {
      method: 'GET',
      pattern: '/conversations.list',
      respond: (call) =>
        call.headers.Authorization === 'Bearer test-good-slack-token'
          ? { status: 200, json: { ok: true, channels: [{ id: 'C1', name: 'general' }] } }
          : { status: 200, json: { ok: false, error: 'invalid_auth' } },
    },
    {
      method: 'GET',
      pattern: '/getMe',
      respond: (call) =>
        call.url.includes('test-good-telegram-token')
          ? { status: 200, json: { ok: true, result: { id: 1, username: 'testbot' } } }
          : { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } },
    },
    {
      method: 'GET',
      pattern: '/members/me/boards',
      respond: (call) => {
        const url = new URL(call.url)
        return url.searchParams.get('key') === 'test-good-trello-key' &&
          url.searchParams.get('token') === 'test-good-trello-token'
          ? { status: 200, json: [{ id: 'b1', name: 'Board' }] }
          : { status: 401, json: 'invalid key' }
      },
    },
  ])
}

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

async function getProvider(provider) {
  const res = await providerRoute.GET(
    req(`http://localhost:3000/api/integrations/${provider}`, { method: 'GET' }),
    params(provider),
  )
  return { res, body: await readJson(res) }
}

async function credentialRows() {
  return dbFake.__dump('credentials')
}

test('guided connect: A1 is exactly github, slack, telegram, trello, each with a cheap read-only test', () => {
  assert.deepStrictEqual(Object.keys(require('@/lib/integrations/verify').VERIFY_OPERATION).sort(), A1)
  for (const id of A1) {
    const adapter = getIntegration(id)
    const verify = verifyOperationFor(id)
    assert.ok(verify, `${id} needs a verify operation`)
    const op = adapter.operations.find((entry) => entry.name === verify.operation)
    assert.ok(op, `${id} needs operation ${verify.operation}`)
    // The test input must need nothing from the user beyond the key:
    // every input field is optional (or there are no fields at all).
    const shape = op.inputSchema._def.shape
    for (const [field, schema] of Object.entries(shape)) {
      assert.ok(
        schema._def.type === 'optional' || schema._def.type === 'default',
        `${id} ${verify.operation}: input field ${field} must be optional for a key-only test`,
      )
    }
    assert.deepStrictEqual(verify.input, {}, `${id} test input is empty`)
  }
  assert.strictEqual(verifyOperationFor('notion'), null)
  assert.strictEqual(verifyOperationFor('no-such-app'), null)
})

test('guided connect: GET one provider carries the form fields and the test it will run', async () => {
  authA()
  const { res, body } = await getProvider('github')
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.id, 'github')
  assert.strictEqual(body.connected, false)
  assert.strictEqual(body.canTest, true)
  assert.deepStrictEqual(body.verifyOperation, { name: 'listRepos', displayName: 'List Repositories' })
  assert.deepStrictEqual(body.fields, [
    { name: 'token', displayName: 'Personal Access Token (ghp_… / github_pat_…)', type: 'password', required: true, secret: true },
  ])
  assert.ok(!JSON.stringify(body).includes('test-good'), 'status must never carry key material')
  const trello = await getProvider('trello')
  assert.strictEqual(trello.body.canTest, true)
  assert.deepStrictEqual(
    trello.body.fields.map((field) => field.name),
    ['apiKey', 'token'],
  )
  const notion = await getProvider('notion')
  assert.strictEqual(notion.body.canTest, false)
  assert.strictEqual(notion.body.verifyOperation, null)
  const unknown = await getProvider('no-such-app')
  assert.strictEqual(unknown.res.status, 404)
})

for (const id of A1) {
  test(`guided connect ${id}: test with a wrong key fails in the form and saves nothing`, async () => {
    authA()
    const stub = a1Stub()
    __setDefaultTransportForTests(stub)
    try {
      const { res, body } = await postProvider(id, { action: 'test', fields: WRONG[id] })
      assert.strictEqual(res.status, 200, JSON.stringify(body))
      assert.strictEqual(body.ok, false, JSON.stringify(body))
      assert.ok(
        body.message.includes('rejected the key') || body.message.includes('could not be tested'),
        `wrong-key reason must say the key was rejected: ${body.message}`,
      )
      assert.strictEqual((await credentialRows()).length, 0, 'a failed test must save nothing')
      const status = await getProvider(id)
      assert.strictEqual(status.body.connected, false)
    } finally {
      __setDefaultTransportForTests(null)
    }
  })

  test(`guided connect ${id}: test with a right key passes and still saves nothing`, async () => {
    authA()
    const stub = a1Stub()
    __setDefaultTransportForTests(stub)
    try {
      const { res, body } = await postProvider(id, { action: 'test', fields: GOOD[id] })
      assert.strictEqual(res.status, 200, JSON.stringify(body))
      assert.strictEqual(body.ok, true, JSON.stringify(body))
      assert.ok(body.message.includes('The key works'), JSON.stringify(body))
      assert.strictEqual((await credentialRows()).length, 0, 'a test alone must save nothing')
    } finally {
      __setDefaultTransportForTests(null)
    }
  })

  test(`guided connect ${id}: connect with a wrong key is refused and saves nothing`, async () => {
    authA()
    const stub = a1Stub()
    __setDefaultTransportForTests(stub)
    try {
      const { res, body } = await postProvider(id, {
        action: 'connect',
        name: `${id}-wrong`,
        fields: WRONG[id],
      })
      assert.strictEqual(res.status, 400, JSON.stringify(body))
      assert.ok(typeof body.error === 'string' && body.error.length > 0, JSON.stringify(body))
      assert.strictEqual((await credentialRows()).length, 0, 'a refused connect must save nothing')
    } finally {
      __setDefaultTransportForTests(null)
    }
  })

  test(`guided connect ${id}: connect with a right key saves encrypted, shows connected, and is reusable`, async () => {
    authA()
    const stub = a1Stub()
    __setDefaultTransportForTests(stub)
    try {
      const { res, body } = await postProvider(id, {
        action: 'connect',
        name: `${id}-good`,
        fields: GOOD[id],
      })
      assert.strictEqual(res.status, 201, JSON.stringify(body))
      assert.strictEqual(body.connected, true, JSON.stringify(body))
      assert.ok(typeof body.credentialId === 'string', JSON.stringify(body))
      assert.strictEqual(body.credentialName, `${id}-good`)
      assert.ok(!('fields' in body), 'the connect response must never echo secret fields')
      // The raw row holds ciphertext only: no marker value anywhere in it.
      const row = await dbFake.__db
        .collection('credentials')
        .findOne({ _id: new ObjectId(body.credentialId) })
      assert.ok(row, 'the credential row must exist')
      assert.strictEqual(typeof row.data, 'string')
      for (const marker of Object.values(GOOD[id])) {
        assert.ok(!row.data.includes(marker), `raw row must not contain the ${id} key`)
      }
      assert.ok(!row.data.includes('test-good'), 'raw row must not contain any test marker')
      // The vault decrypts back to exactly what was saved.
      const loaded = await getCredential(USER_A, body.credentialId)
      assert.ok(loaded, 'the saved credential must load back')
      assert.deepStrictEqual(loaded.fields, GOOD[id])
      // Reuse: the catalog list, the single status, and a fresh lookup
      // all find the same saved connection.
      const listRes = await listRoute.GET()
      const list = await readJson(listRes)
      const entry = list.integrations.find((item) => item.id === id)
      assert.ok(entry, `${id} must be in the catalog list`)
      assert.strictEqual(entry.connected, true)
      assert.strictEqual(entry.credentialName, `${id}-good`)
      assert.strictEqual(entry.credentialId, body.credentialId)
      const status = await getProvider(id)
      assert.strictEqual(status.body.connected, true)
      assert.strictEqual(status.body.credentialId, body.credentialId)
      // Another user sees no connection (per-user scoping).
      jwtFake.__setToken('tok-user-b')
      const other = await getProvider(id)
      assert.strictEqual(other.body.connected, false)
      assert.strictEqual(other.body.credentialId, null)
    } finally {
      __setDefaultTransportForTests(null)
    }
  })

  test(`guided connect ${id}: disconnect returns the catalog entry to unconnected`, async () => {
    authA()
    const stub = a1Stub()
    __setDefaultTransportForTests(stub)
    try {
      const connected = await postProvider(id, { action: 'connect', name: `${id}-drop`, fields: GOOD[id] })
      assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
      const delRes = await providerRoute.DELETE(
        req(`http://localhost:3000/api/integrations/${id}`, { method: 'DELETE' }),
        params(id),
      )
      const delBody = await readJson(delRes)
      assert.strictEqual(delRes.status, 200, JSON.stringify(delBody))
      assert.strictEqual(delBody.disconnected, true)
      const status = await getProvider(id)
      assert.strictEqual(status.body.connected, false)
      const rowsAfter = await credentialRows()
      assert.strictEqual(rowsAfter.length, 1, 'disconnect detaches, never deletes')
      assert.strictEqual(rowsAfter[0].detached, true, 'the row is marked detached')
    } finally {
      __setDefaultTransportForTests(null)
    }
  })
}

test('guided connect: guests cannot test or connect, and see connected:false', async () => {
  jwtFake.__setToken(null)
  const stub = a1Stub()
  __setDefaultTransportForTests(stub)
  try {
    const tested = await postProvider('github', { action: 'test', fields: GOOD.github })
    assert.strictEqual(tested.res.status, 401)
    const connected = await postProvider('github', { action: 'connect', name: 'x', fields: GOOD.github })
    assert.strictEqual(connected.res.status, 401)
    const listRes = await listRoute.GET()
    const list = await readJson(listRes)
    assert.strictEqual(list.guest, true)
    assert.ok(list.integrations.every((item) => item.connected === false), 'guests see no connections')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('guided connect: a provider with no test answers honestly and keeps save-without-test', async () => {
  authA()
  // No stub installed: notion has no verify op, so no network call is
  // made at all — the connect below must succeed without one.
  const tested = await postProvider('notion', { action: 'test', fields: { token: 'test-notion-token' } })
  assert.strictEqual(tested.res.status, 200, JSON.stringify(tested.body))
  assert.strictEqual(tested.body.ok, false)
  assert.ok(tested.body.message.includes('no automatic test'), JSON.stringify(tested.body))
  assert.strictEqual((await credentialRows()).length, 0)
  const connected = await postProvider('notion', {
    action: 'connect',
    name: 'notion-good',
    fields: { token: 'test-notion-token' },
  })
  assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
  assert.strictEqual(connected.body.connected, true)
})

test('guided connect: verify maps a provider failure and missing fields to plain words', async () => {
  const github = getIntegration('github')
  // Missing the required field fails before any network call.
  const noCall = createStubTransport([])
  const missing = await testIntegrationCredentials(github, {}, { transport: noCall, retryBaseMs: 0 })
  assert.strictEqual(missing.ok, false)
  assert.ok(missing.message.includes('token'), JSON.stringify(missing))
  assert.strictEqual(noCall.calls.length, 0)
  // A 500 is a provider-side problem, not a rejected key.
  const failing = createStubTransport([
    { method: 'GET', pattern: '/user/repos', respond: () => ({ status: 500, json: { message: 'boom' } }) },
  ])
  const providerDown = await testIntegrationCredentials(
    github,
    { token: 'test-any-token' },
    { transport: failing, retryBaseMs: 0 },
  )
  assert.strictEqual(providerDown.ok, false)
  assert.ok(providerDown.message.includes('problem on its side'), JSON.stringify(providerDown))
  assert.ok(!providerDown.message.includes('boom'), 'provider body text must not leak into the message')
  // A provider with no verify op never fakes a pass.
  const notion = getIntegration('notion')
  const noTest = await testIntegrationCredentials(notion, { token: 'test-x' }, { transport: noCall, retryBaseMs: 0 })
  assert.strictEqual(noTest.ok, false)
  assert.strictEqual(noTest.operation, null)
  assert.strictEqual(noCall.calls.length, 0)
})

// ── Lane B (all-working): the other 96 + the cross-cutting rules ────────
// Every provider is exercised through the real handler (GET status,
// POST connect, DELETE disconnect) with a stub transport only — no real
// provider is ever called. Dummy values are test-… markers; the tests
// assert their ABSENCE from stored rows and API responses, never their
// presence anywhere real.

const ALL_PROVIDERS = listIntegrations()
const V2_ROW = /^v2:[0-9a-f]{32}:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/

/** Stub for the sweep: the A1 verify routes plus the Google token / revoke
 *  endpoints and Slack's revoke endpoint, so no disconnect or refresh in
 *  the sweep ever touches a real network. Anything un-stubbed answers
 *  404, which revoke/refresh callers swallow honestly. */
function sweepStub() {
  return createStubTransport([
    {
      method: 'GET',
      pattern: '/user/repos',
      respond: (call) =>
        call.headers.Authorization === 'Bearer test-good-github-token'
          ? { status: 200, json: [] }
          : { status: 401, json: { message: 'Bad credentials' } },
    },
    {
      method: 'GET',
      pattern: '/conversations.list',
      respond: (call) =>
        call.headers.Authorization === 'Bearer test-good-slack-token'
          ? { status: 200, json: { ok: true, channels: [{ id: 'C1', name: 'general' }] } }
          : { status: 200, json: { ok: false, error: 'invalid_auth' } },
    },
    {
      method: 'GET',
      pattern: '/getMe',
      respond: (call) =>
        call.url.includes('test-good-telegram-token')
          ? { status: 200, json: { ok: true, result: { id: 1, username: 'testbot' } } }
          : { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } },
    },
    {
      method: 'GET',
      pattern: '/members/me/boards',
      respond: (call) => {
        const url = new URL(call.url)
        return url.searchParams.get('key') === 'test-good-trello-key' &&
          url.searchParams.get('token') === 'test-good-trello-token'
          ? { status: 200, json: [{ id: 'b1', name: 'Board' }] }
          : { status: 401, json: 'invalid key' }
      },
    },
    {
      method: 'POST',
      pattern: 'oauth2.googleapis.com/token',
      respond: () => ({ status: 200, json: { access_token: 'test-refreshed-access-token', expires_in: 3600 } }),
    },
    {
      method: 'POST',
      pattern: 'oauth2.googleapis.com/revoke',
      respond: () => ({ status: 200, json: {} }),
    },
    {
      method: 'POST',
      pattern: '/auth.revoke',
      respond: () => ({ status: 200, json: { ok: true } }),
    },
  ])
}

/** Dummy fields for a provider, built from its own GET field list: the
 *  A1 providers use their good markers (their connect runs a real test);
 *  every other provider gets a per-field test-… marker, with a URL
 *  where the field is a base URL. */
function dummyFields(id, fields) {
  if (A1.includes(id)) return { ...GOOD[id] }
  const out = {}
  for (const field of fields) {
    out[field.name] =
      field.name === 'baseUrl'
        ? `https://example.test/${id}`
        : field.name === 'tokenUrl'
          ? 'https://example.test/token'
          : `test-${id}-${field.name}`
  }
  return out
}

async function deleteProvider(provider, body = { confirmShared: true }) {
  const res = await providerRoute.DELETE(
    req(`http://localhost:3000/api/integrations/${provider}`, { method: 'DELETE', body }),
    params(provider),
  )
  return { res, body: await readJson(res) }
}

test('connections sweep: the catalog is exactly 100 providers over 27 defined credential types', () => {
  assert.strictEqual(ALL_PROVIDERS.length, 100, `expected 100 providers, got ${ALL_PROVIDERS.length}`)
  const ids = ALL_PROVIDERS.map((a) => a.id)
  assert.strictEqual(new Set(ids).size, 100, 'provider ids must be unique')
  const typesUsed = new Set(ALL_PROVIDERS.map((a) => a.credentialType))
  for (const type of typesUsed) {
    assert.ok(INTEGRATION_CREDENTIAL_TYPES[type], `${type} must be defined in credentials.ts`)
    assert.ok(
      INTEGRATION_CREDENTIAL_TYPES[type].properties.length >= 1,
      `${type} must define at least one field`,
    )
  }
  for (const type of Object.keys(INTEGRATION_CREDENTIAL_TYPES)) {
    assert.ok(typesUsed.has(type), `credential type ${type} is defined but used by no provider`)
  }
  assert.strictEqual(typesUsed.size, 27, `expected 27 credential types in use, got ${typesUsed.size}`)
})

test('connections sweep: every provider GET returns fields, canTest, and no key material', async () => {
  authA()
  for (const adapter of ALL_PROVIDERS) {
    const { res, body } = await getProvider(adapter.id)
    assert.strictEqual(res.status, 200, `${adapter.id}: GET must be 200, got ${JSON.stringify(body)}`)
    assert.strictEqual(body.id, adapter.id)
    assert.strictEqual(body.connected, false, `${adapter.id}: fresh user must see connected:false`)
    assert.strictEqual(body.credentialType, adapter.credentialType)
    assert.strictEqual(body.oauthFlowAvailable, false, `${adapter.id}: no OAuth app is configured in tests`)
    assert.ok(Array.isArray(body.fields) && body.fields.length >= 1, `${adapter.id}: fields must be non-empty`)
    for (const field of body.fields) {
      assert.deepStrictEqual(
        Object.keys(field).sort(),
        ['displayName', 'name', 'required', 'secret', 'type'],
        `${adapter.id}: a field definition must carry names/labels only, never a value`,
      )
    }
    if (A1.includes(adapter.id)) {
      assert.strictEqual(body.canTest, true, `${adapter.id} must offer a test`)
      assert.ok(body.verifyOperation && typeof body.verifyOperation.name === 'string')
    } else {
      assert.strictEqual(body.canTest, false, `${adapter.id} must honestly say it has no test`)
      assert.strictEqual(body.verifyOperation, null, `${adapter.id} must list no verify operation`)
    }
    assert.ok(!JSON.stringify(body).includes('test-'), `${adapter.id}: status must never carry key material`)
  }
  const unknown = await getProvider('no-such-app')
  assert.strictEqual(unknown.res.status, 404)
})

for (const adapter of ALL_PROVIDERS) {
  test(`connections sweep ${adapter.id}: connect saves v2-encrypted, shows connected, disconnect detaches the row`, async () => {
    authA()
    const stub = sweepStub()
    __setDefaultTransportForTests(stub)
    try {
      const before = await getProvider(adapter.id)
      assert.strictEqual(before.body.connected, false)
      const fields = dummyFields(adapter.id, before.body.fields)
      const { res, body } = await postProvider(adapter.id, {
        action: 'connect',
        name: `${adapter.id}-sweep`,
        fields,
      })
      assert.strictEqual(res.status, 201, `${adapter.id}: connect must be 201, got ${JSON.stringify(body)}`)
      assert.strictEqual(body.connected, true)
      assert.ok(typeof body.credentialId === 'string')
      assert.strictEqual(body.credentialName, `${adapter.id}-sweep`)
      assert.ok(!('fields' in body), `${adapter.id}: connect must never echo secret fields`)
      assert.ok(
        !JSON.stringify(body).includes(`test-${adapter.id}-`) && !JSON.stringify(body).includes('test-good-'),
        `${adapter.id}: connect response must never carry key material`,
      )
      // The raw row is v2 ciphertext: prefix + hex parts, no marker.
      const row = await dbFake.__db
        .collection('credentials')
        .findOne({ _id: new ObjectId(body.credentialId) })
      assert.ok(row, `${adapter.id}: the credential row must exist`)
      assert.strictEqual(typeof row.data, 'string')
      assert.ok(V2_ROW.test(row.data), `${adapter.id}: raw row must be v2 ciphertext (v2:salt:iv:tag:ciphertext)`)
      for (const marker of Object.values(fields)) {
        assert.ok(!row.data.includes(marker), `${adapter.id}: raw row must not contain a field value`)
      }
      // The vault decrypts back to exactly what was saved.
      const loaded = await getCredential(USER_A, body.credentialId)
      assert.ok(loaded, `${adapter.id}: the saved credential must load back`)
      assert.deepStrictEqual(loaded.fields, fields)
      assert.strictEqual(loaded.type, adapter.credentialType)
      // Connected state shows, then disconnect detaches the row.
      const status = await getProvider(adapter.id)
      assert.strictEqual(status.body.connected, true)
      assert.strictEqual(status.body.credentialId, body.credentialId)
      const { res: delRes, body: delBody } = await deleteProvider(adapter.id)
      assert.strictEqual(delRes.status, 200, `${adapter.id}: disconnect must be 200, got ${JSON.stringify(delBody)}`)
      assert.strictEqual(delBody.disconnected, true)
      assert.strictEqual(typeof delBody.revoked, 'boolean')
      const after = await getProvider(adapter.id)
      assert.strictEqual(after.body.connected, false)
      assert.strictEqual(after.body.credentialId, null)
      const rowsAfter = await credentialRows()
      assert.strictEqual(rowsAfter.length, 1, `${adapter.id}: disconnect detaches, never deletes`)
      assert.strictEqual(rowsAfter[0].detached, true, `${adapter.id}: row marked detached`)
    } finally {
      __setDefaultTransportForTests(null)
    }
  })
}

test('connections: guests cannot disconnect, and signed-in disconnect with nothing saved is 404', async () => {
  jwtFake.__setToken(null)
  const guestDel = await providerRoute.DELETE(
    req('http://localhost:3000/api/integrations/github', { method: 'DELETE' }),
    params('github'),
  )
  assert.strictEqual(guestDel.status, 401, 'guest DELETE must be refused')
  const guestDelUnknown = await providerRoute.DELETE(
    req('http://localhost:3000/api/integrations/no-such-app', { method: 'DELETE' }),
    params('no-such-app'),
  )
  assert.strictEqual(guestDelUnknown.status, 404, 'unknown provider stays 404 even for guests')
  authA()
  const emptyDel = await providerRoute.DELETE(
    req('http://localhost:3000/api/integrations/github', { method: 'DELETE' }),
    params('github'),
  )
  assert.strictEqual(emptyDel.status, 404, 'disconnect with nothing saved is 404')
  jwtFake.__setToken(null)
  const guestPost = await postProvider('github', { action: 'refresh' })
  assert.strictEqual(guestPost.res.status, 401, 'guest refresh must be refused')
})

test('connections: linking an existing credential of the wrong type is refused', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    const notion = await postProvider('notion', {
      action: 'connect',
      name: 'notion-row',
      fields: { token: 'test-notion-token' },
    })
    assert.strictEqual(notion.res.status, 201, JSON.stringify(notion.body))
    const wrongType = await postProvider('github', { action: 'connect', credentialId: notion.body.credentialId })
    assert.strictEqual(wrongType.res.status, 400, JSON.stringify(wrongType.body))
    assert.ok(
      wrongType.body.error.includes('notionToken') && wrongType.body.error.includes('githubToken'),
      `wrong-type link must name both types: ${JSON.stringify(wrongType.body)}`,
    )
    assert.strictEqual((await credentialRows()).length, 1, 'a refused link must not delete or add rows')
    const missing = await postProvider('github', {
      action: 'connect',
      credentialId: '000000000000000000000000',
    })
    assert.strictEqual(missing.res.status, 404, JSON.stringify(missing.body))
    const malformed = await postProvider('github', { action: 'connect', credentialId: 'not-an-id' })
    assert.strictEqual(malformed.res.status, 404, JSON.stringify(malformed.body))
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: linking a saved credential runs the test and refuses a dead key', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    // A good key saved directly in the store links fine…
    const goodId = await saveCredential(USER_A, 'githubToken', 'github-direct', GOOD.github)
    const linked = await postProvider('github', { action: 'connect', credentialId: goodId })
    assert.strictEqual(linked.res.status, 200, JSON.stringify(linked.body))
    assert.strictEqual(linked.body.connected, true)
    assert.strictEqual(linked.body.credentialId, goodId)
    assert.strictEqual((await credentialRows()).length, 1, 'linking must not duplicate the row')
    // Another user cannot link a credential they do not own.
    jwtFake.__setToken('tok-user-b')
    const foreign = await postProvider('github', { action: 'connect', credentialId: goodId })
    assert.strictEqual(foreign.res.status, 404, JSON.stringify(foreign.body))
    jwtFake.__setToken('tok-user-a')
    // …while a dead key saved the same way is refused and kept.
    const deadId = await saveCredential(USER_A, 'githubToken', 'github-dead', WRONG.github)
    const dead = await postProvider('github', { action: 'connect', credentialId: deadId })
    assert.strictEqual(dead.res.status, 400, JSON.stringify(dead.body))
    assert.ok(dead.body.error.includes('rejected the key'), JSON.stringify(dead.body))
    assert.strictEqual((await credentialRows()).length, 2, 'a refused link must keep the stored row')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: refresh is 501 for providers without a refresh flow', async () => {
  authA()
  __setDefaultTransportForTests(sweepStub())
  try {
    for (const id of ['slack', 'notion', 'youtube', 'bigquery']) {
      const { res, body } = await postProvider(id, { action: 'refresh' })
      assert.strictEqual(res.status, 501, `${id}: refresh must be 501, got ${JSON.stringify(body)}`)
      assert.ok(
        body.error.includes('no refresh flow') || body.error.includes('cannot be refreshed'),
        `${id}: the 501 must say so honestly: ${JSON.stringify(body)}`,
      )
    }
    const unknown = await postProvider('no-such-app', { action: 'refresh' })
    assert.strictEqual(unknown.res.status, 404)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: Google refresh with no credential saved is 404', async () => {
  authA()
  const { res, body } = await postProvider('gmail', { action: 'refresh' })
  assert.strictEqual(res.status, 404, JSON.stringify(body))
})

test('connections: Google refresh without a refresh token fails honestly and keeps the row', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    const connected = await postProvider('gmail', {
      action: 'connect',
      name: 'gmail-no-refresh-token',
      fields: { clientId: 'test-gmail-client', clientSecret: 'test-gmail-secret', accessToken: 'test-old-access' },
    })
    assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
    const { res, body } = await postProvider('gmail', { action: 'refresh' })
    assert.strictEqual(res.status, 502, JSON.stringify(body))
    assert.ok(
      body.error.includes('refresh token') || body.error.includes('Reconnect'),
      `the failure must say the refresh token is missing: ${JSON.stringify(body)}`,
    )
    const kept = await getCredential(USER_A, connected.body.credentialId)
    assert.deepStrictEqual(kept.fields.accessToken, 'test-old-access', 'a failed refresh must not touch the row')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: Google refresh swaps in the new access token and keeps the rest', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    const connected = await postProvider('gmail', {
      action: 'connect',
      name: 'gmail-refresh',
      fields: {
        clientId: 'test-gmail-client',
        clientSecret: 'test-gmail-secret',
        accessToken: 'test-old-access',
        refreshToken: 'test-refresh-token',
      },
    })
    assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
    const callsBefore = stub.calls.length
    const { res, body } = await postProvider('gmail', { action: 'refresh' })
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.connected, true)
    const tokenCall = stub.calls.slice(callsBefore).find((call) => call.url.includes('oauth2.googleapis.com/token'))
    assert.ok(tokenCall, 'refresh must call the Google token endpoint')
    assert.ok(
      typeof tokenCall.body === 'string' && tokenCall.body.includes('test-refresh-token'),
      'the refresh call must carry the stored refresh token to Google',
    )
    const updated = await getCredential(USER_A, connected.body.credentialId)
    assert.strictEqual(updated.fields.accessToken, 'test-refreshed-access-token')
    assert.strictEqual(updated.fields.refreshToken, 'test-refresh-token')
    assert.strictEqual(updated.fields.clientId, 'test-gmail-client')
    assert.strictEqual(updated.fields.clientSecret, 'test-gmail-secret')
    assert.ok(!JSON.stringify(body).includes('test-refreshed-access-token'), 'refresh must not echo the new token')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: Google refresh that returns no access token fails honestly', async () => {
  authA()
  const noToken = createStubTransport([
    {
      method: 'POST',
      pattern: 'oauth2.googleapis.com/token',
      respond: () => ({ status: 200, json: {} }),
    },
  ])
  __setDefaultTransportForTests(noToken)
  try {
    const connected = await postProvider('gmail', {
      action: 'connect',
      name: 'gmail-refresh-empty',
      fields: {
        clientId: 'test-gmail-client',
        clientSecret: 'test-gmail-secret',
        accessToken: 'test-old-access',
        refreshToken: 'test-refresh-token',
      },
    })
    assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
    const { res, body } = await postProvider('gmail', { action: 'refresh' })
    assert.strictEqual(res.status, 502, JSON.stringify(body))
    assert.ok(body.error.includes('access token'), JSON.stringify(body))
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: two providers sharing a credential type keep separate rows (L1 isolation)', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    // dropbox and box both use apiToken: one saved row PER PROVIDER.
    const dropbox = await postProvider('dropbox', {
      action: 'connect',
      name: 'dropbox-conn',
      fields: { token: 'test-dropbox-token' },
    })
    assert.strictEqual(dropbox.res.status, 201, JSON.stringify(dropbox.body))
    const box = await postProvider('box', {
      action: 'connect',
      name: 'box-conn',
      fields: { token: 'test-box-token' },
    })
    assert.strictEqual(box.res.status, 201, JSON.stringify(box.body))
    assert.strictEqual((await credentialRows()).length, 2, 'both rows are stored')
    // Each provider reports its OWN row, not the most recent one.
    const dropboxStatus = await getProvider('dropbox')
    assert.strictEqual(dropboxStatus.body.connected, true)
    assert.strictEqual(dropboxStatus.body.credentialName, 'dropbox-conn')
    assert.strictEqual(dropboxStatus.body.credentialId, dropbox.body.credentialId)
    const boxStatus = await getProvider('box')
    assert.strictEqual(boxStatus.body.connected, true)
    assert.strictEqual(boxStatus.body.credentialName, 'box-conn')
    assert.strictEqual(boxStatus.body.credentialId, box.body.credentialId)
    assert.notStrictEqual(dropbox.body.credentialId, box.body.credentialId)
    // The rows are stamped with their owning provider.
    const rows = await credentialRows()
    const dropboxRow = rows.find((row) => String(row._id) === dropbox.body.credentialId)
    const boxRow = rows.find((row) => String(row._id) === box.body.credentialId)
    assert.strictEqual(dropboxRow.providerId, 'dropbox')
    assert.strictEqual(boxRow.providerId, 'box')
    // Disconnecting dropbox detaches ONLY the dropbox row.
    const del = await deleteProvider('dropbox')
    assert.strictEqual(del.res.status, 200, JSON.stringify(del.body))
    assert.strictEqual((await credentialRows()).length, 2, 'disconnect detaches, never deletes')
    assert.strictEqual(
      (await credentialRows()).find((row) => String(row._id) === dropbox.body.credentialId).detached,
      true,
      'the dropbox row is detached',
    )
    const boxAfter = await getProvider('box')
    assert.strictEqual(boxAfter.body.connected, true, 'box stays connected on its own row')
    assert.strictEqual(boxAfter.body.credentialName, 'box-conn')
    assert.strictEqual(boxAfter.body.credentialId, box.body.credentialId)
    const dropboxAfter = await getProvider('dropbox')
    assert.strictEqual(dropboxAfter.body.connected, false, 'dropbox is disconnected')
    assert.strictEqual(dropboxAfter.body.credentialId, null)
    // And vice versa: reconnect dropbox, disconnect box, dropbox survives.
    const dropbox2 = await postProvider('dropbox', {
      action: 'connect',
      name: 'dropbox-conn',
      fields: { token: 'test-dropbox-token' },
    })
    assert.strictEqual(dropbox2.res.status, 201, JSON.stringify(dropbox2.body))
    assert.strictEqual(dropbox2.body.credentialId, dropbox.body.credentialId, 'reconnect reuses the detached row')
    const delBox = await deleteProvider('box')
    assert.strictEqual(delBox.res.status, 200, JSON.stringify(delBox.body))
    assert.strictEqual((await credentialRows()).length, 2, 'disconnect detaches, never deletes')
    const dropboxKept = await getProvider('dropbox')
    assert.strictEqual(dropboxKept.body.connected, true, 'dropbox stays connected on its own row')
    assert.strictEqual(dropboxKept.body.credentialId, dropbox2.body.credentialId)
    const boxGone = await getProvider('box')
    assert.strictEqual(boxGone.body.connected, false, 'box is disconnected')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: two Google adapters still share the one googleOAuth2 row (by design)', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    // gmail and googleDrive share googleOAuth2; neither has a verify
    // op, so the connects save without a test and no provider call
    // is made (the stub only covers the revoke endpoint on DELETE).
    const gmail = await postProvider('gmail', {
      action: 'connect',
      name: 'gmail-google',
      fields: {
        clientId: 'test-gmail-client',
        clientSecret: 'test-gmail-secret',
        accessToken: 'test-gmail-access',
      },
    })
    assert.strictEqual(gmail.res.status, 201, JSON.stringify(gmail.body))
    const drive = await postProvider('googleDrive', {
      action: 'connect',
      name: 'drive-google',
      fields: {
        clientId: 'test-drive-client',
        clientSecret: 'test-drive-secret',
        accessToken: 'test-drive-access',
      },
    })
    assert.strictEqual(drive.res.status, 201, JSON.stringify(drive.body))
    // Both adapters resolve to the SAME stored row — the shared Google
    // account — even though each connect saved under its own name.
    const gmailStatus = await getProvider('gmail')
    const driveStatus = await getProvider('googleDrive')
    assert.strictEqual(gmailStatus.body.connected, true)
    assert.strictEqual(driveStatus.body.connected, true)
    assert.strictEqual(
      gmailStatus.body.credentialId,
      driveStatus.body.credentialId,
      'both Google adapters must resolve to the one shared googleOAuth2 row',
    )
    // googleOAuth2 rows never carry a providerId: the type stays shared.
    for (const row of await credentialRows()) {
      assert.strictEqual(row.providerId, undefined, 'a googleOAuth2 row must stay owner-less')
    }
    // Exactly one shared row exists even after two connects (bug 9).
    assert.strictEqual((await credentialRows()).length, 1, 'one shared Google row')
    // Disconnecting without explicit confirmation is refused (409)
    // naming the affected Google apps.
    const refused = await deleteProvider('gmail', {})
    assert.strictEqual(refused.res.status, 409, JSON.stringify(refused.body))
    assert.ok(Array.isArray(refused.body.affected) && refused.body.affected.includes('Gmail'))
    assert.strictEqual((await getProvider('gmail')).body.connected, true, 'still connected after refused disconnect')
    // With confirmation, every Google app disconnects; the row stays.
    const del = await deleteProvider('gmail')
    assert.strictEqual(del.res.status, 200, JSON.stringify(del.body))
    const driveAfter = await getProvider('googleDrive')
    assert.strictEqual(driveAfter.body.connected, false, 'shared disconnect disconnects every Google app')
    assert.strictEqual((await credentialRows()).length, 1, 'the shared row is detached, not deleted')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: a provider-less legacy row is adopted by a connect and still works', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    // A row written before providerId existed (no providerId field).
    const legacyId = await saveCredential(USER_A, 'apiToken', 'dropbox-conn', { token: 'test-legacy-token' })
    const legacyRow = (await credentialRows()).find((row) => String(row._id) === legacyId)
    assert.strictEqual(legacyRow.providerId, undefined, 'the fixture row must start provider-less')
    // Connecting dropbox under the SAME name adopts the row instead of
    // duplicating it, and stores the new key in it.
    const connected = await postProvider('dropbox', {
      action: 'connect',
      name: 'dropbox-conn',
      fields: { token: 'test-dropbox-token' },
    })
    assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
    assert.strictEqual(connected.body.credentialId, legacyId, 'the connect must reuse the legacy row')
    assert.strictEqual((await credentialRows()).length, 1, 'adoption must not duplicate the row')
    const adopted = (await credentialRows()).find((row) => String(row._id) === legacyId)
    assert.strictEqual(adopted.providerId, 'dropbox', 'the adopted row is stamped with its provider')
    const loaded = await getCredential(USER_A, legacyId)
    assert.deepStrictEqual(loaded.fields, { token: 'test-dropbox-token' })
    // The adopted row now belongs to dropbox alone: box sees nothing.
    const boxStatus = await getProvider('box')
    assert.strictEqual(boxStatus.body.connected, false, 'box must not see dropbox’s adopted row')
    // A provider-less row of a SHARED type belongs to no app: it does
    // not mark box (or any apiToken app) connected until linked.
    const otherId = await saveCredential(USER_A, 'apiToken', 'other-legacy-key', { token: 'test-other-token' })
    assert.strictEqual((await credentialRows()).length, 2)
    const boxFallback = await getProvider('box')
    assert.strictEqual(boxFallback.body.connected, false, 'a legacy shared-type row connects nothing')
    assert.strictEqual(boxFallback.body.credentialId, null)
    assert.ok(otherId)
    // Once box connects its own key, the fallback row stops serving it.
    const boxOwn = await postProvider('box', {
      action: 'connect',
      name: 'box-conn',
      fields: { token: 'test-box-token' },
    })
    assert.strictEqual(boxOwn.res.status, 201, JSON.stringify(boxOwn.body))
    assert.strictEqual((await credentialRows()).length, 3, 'box connect adds its own row')
    const boxNow = await getProvider('box')
    assert.strictEqual(boxNow.body.credentialId, boxOwn.body.credentialId)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: linking refuses a row owned by another provider and adopts a provider-less row', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    // Dropbox owns its row after a normal connect.
    const dropbox = await postProvider('dropbox', {
      action: 'connect',
      name: 'dropbox-conn',
      fields: { token: 'test-dropbox-token' },
    })
    assert.strictEqual(dropbox.res.status, 201, JSON.stringify(dropbox.body))
    // Box cannot link dropbox's row.
    const refused = await postProvider('box', { action: 'connect', credentialId: dropbox.body.credentialId })
    assert.strictEqual(refused.res.status, 400, JSON.stringify(refused.body))
    assert.ok(
      refused.body.error.includes('dropbox'),
      `the refusal must name the owning provider: ${JSON.stringify(refused.body)}`,
    )
    assert.strictEqual((await credentialRows()).length, 1, 'a refused link must not add or delete rows')
    const boxStill = await getProvider('box')
    assert.strictEqual(boxStill.body.connected, false)
    // A provider-less row links fine — and is adopted by the link.
    const legacyId = await saveCredential(USER_A, 'apiToken', 'legacy-link', { token: 'test-legacy-link-token' })
    const linked = await postProvider('box', { action: 'connect', credentialId: legacyId })
    assert.strictEqual(linked.res.status, 200, JSON.stringify(linked.body))
    assert.strictEqual(linked.body.connected, true)
    assert.strictEqual(linked.body.credentialId, legacyId)
    assert.strictEqual((await credentialRows()).length, 2, 'linking must not duplicate the row')
    const adopted = (await credentialRows()).find((row) => String(row._id) === legacyId)
    assert.strictEqual(adopted.providerId, 'box', 'the linked row is adopted by box')
    // The adopted row now belongs to box alone: dropbox still uses
    // its own row.
    const dropboxStatus = await getProvider('dropbox')
    assert.strictEqual(dropboxStatus.body.credentialId, dropbox.body.credentialId)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('connections: reconnecting the same provider replaces its own row, not the other provider’s', async () => {
  authA()
  const stub = sweepStub()
  __setDefaultTransportForTests(stub)
  try {
    const dropbox = await postProvider('dropbox', {
      action: 'connect',
      name: 'dropbox-conn',
      fields: { token: 'test-dropbox-token-one' },
    })
    assert.strictEqual(dropbox.res.status, 201, JSON.stringify(dropbox.body))
    const box = await postProvider('box', {
      action: 'connect',
      name: 'box-conn',
      fields: { token: 'test-box-token' },
    })
    assert.strictEqual(box.res.status, 201, JSON.stringify(box.body))
    // Reconnecting dropbox under the same name updates dropbox's own
    // row — and afterwards dropbox must still resolve to that row,
    // not to box's newer row.
    const dropboxAgain = await postProvider('dropbox', {
      action: 'connect',
      name: 'dropbox-conn',
      fields: { token: 'test-dropbox-token-two' },
    })
    assert.strictEqual(dropboxAgain.res.status, 201, JSON.stringify(dropboxAgain.body))
    assert.strictEqual(dropboxAgain.body.credentialId, dropbox.body.credentialId, 'reconnect must reuse the same row')
    assert.strictEqual((await credentialRows()).length, 2, 'reconnect must not add a row')
    const loaded = await getCredential(USER_A, dropbox.body.credentialId)
    assert.deepStrictEqual(loaded.fields, { token: 'test-dropbox-token-two' })
    const dropboxStatus = await getProvider('dropbox')
    assert.strictEqual(dropboxStatus.body.connected, true)
    assert.strictEqual(dropboxStatus.body.credentialId, dropbox.body.credentialId)
    // Box is untouched by dropbox's reconnect.
    const boxStatus = await getProvider('box')
    assert.strictEqual(boxStatus.body.connected, true)
    assert.strictEqual(boxStatus.body.credentialId, box.body.credentialId)
    const boxLoaded = await getCredential(USER_A, box.body.credentialId)
    assert.deepStrictEqual(boxLoaded.fields, { token: 'test-box-token' })
  } finally {
    __setDefaultTransportForTests(null)
  }
})

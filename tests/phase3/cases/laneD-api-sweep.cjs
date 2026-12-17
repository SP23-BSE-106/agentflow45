/**
 * Lane D — fresh API sweep regression tests.
 * Bug class: silent wrong behaviour, fake success, swallowed errors
 * into 200, owner-scoping gaps, secret leakage, wrong status codes.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const { isPublicHttpsUrl, parseAgentKey } = require('@/lib/byok')
const { validateCredentialUrls } = require('@/lib/credentials/store')
const ragChat = require('@/app/api/rag/chat/handler')
const agentRuns = require('@/app/api/agents/runs/handler')
const analytics = require('@/app/api/analytics/handler')
const runs = require('@/app/api/runs/[[...path]]/handler')
const agentById = require('@/app/api/agents/[id]/handler')
const generate = require('@/app/api/agents/generate/handler')
const execute = require('@/app/api/execute/handler')
const contact = require('@/app/api/contact/handler')
const devInit = require('@/app/api/dev/init-collections/handler')
const webhook = require('@/app/api/payments/webhook/handler')
const workspace = require('@/app/api/settings/workspace/handler')
const profile = require('@/app/api/auth/profile/handler')
const ragUpload = require('@/app/api/rag/upload/handler')
const memory = require('@/app/api/memory/handler')
const versions = require('@/app/api/agents/versions/handler')
const capabilities = require('@/app/api/agents/capabilities/handler')
const agentApiKey = require('@/app/api/agents/[id]/api-key/handler')
const orchestrate = require('@/app/api/orchestrate/handler')
const { handleAgents } = require('@/app/api/agents/dispatch')
const credentials = require('@/app/api/credentials/handler')
const logout = require('@/app/api/auth/logout/handler')

function asA() { jwtFake.__setToken('tok-user-a') }

async function seedAgent(userId, extra = {}) {
  const _id = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id, userId, name: 'Seed Agent', status: 'draft', workflow: { nodes: [], edges: [] },
    createdAt: new Date(), ...extra,
  })
  return _id
}

test('laneD: custom base URLs must be public https (SSRF gate)', async () => {
  for (const bad of [
    'http://api.example.com', 'https://localhost/v1', 'https://127.0.0.1/v1',
    'https://10.0.0.5/v1', 'https://192.168.1.1/v1', 'https://172.16.0.1/v1',
    'https://169.254.169.254/latest', 'https://[::1]/v1',
    'https://user:pass@api.example.com/v1', 'https://db.internal/v1',
    'https://printer.local/v1', 'not-a-url',
  ]) {
    assert.strictEqual(isPublicHttpsUrl(bad), false, bad)
  }
  assert.strictEqual(isPublicHttpsUrl('https://api.example.com/v1'), true)
  assert.strictEqual(
    parseAgentKey({ provider: 'custom', key: 'k', baseUrl: 'https://127.0.0.1/v1' }),
    null,
  )
  assert.ok(parseAgentKey({ provider: 'custom', key: 'k', baseUrl: 'https://api.example.com/v1' }))
})

test('laneD: credential URL validator really blocks private hosts', async () => {
  assert.ok(validateCredentialUrls({ baseUrl: 'https://192.168.0.10' }))
  assert.ok(validateCredentialUrls({ tokenUrl: 'https://localhost/token' }))
  assert.strictEqual(validateCredentialUrls({ baseUrl: 'https://api.example.com' }), null)
})

test('laneD: rag chat wrong-typed documentIds is 400, never whole-library', async () => {
  asA()
  const res = await ragChat.POST(req('http://test/api/rag/chat', {
    body: { question: 'What is the policy?', documentIds: 'one-doc' },
  }))
  assert.strictEqual(res.status, 400)
  const res2 = await ragChat.POST(req('http://test/api/rag/chat', {
    body: { question: 'What is the policy?', documentIds: [42] },
  }))
  assert.strictEqual(res2.status, 400)
})

test('laneD: rag chat null body is 400 not 500', async () => {
  asA()
  const res = await ragChat.POST(new Request('http://test/api/rag/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null',
  }))
  assert.strictEqual(res.status, 400)
})

test('laneD: agents/runs refuses fabricated status/agent attribution', async () => {
  asA()
  const noStatus = await agentRuns.POST(req('http://test/api/agents/runs', {
    body: { input: 'hi', output: 'hello' },
  }))
  assert.strictEqual(noStatus.status, 400)
  const badAgent = await agentRuns.POST(req('http://test/api/agents/runs', {
    body: { status: 'success', input: 'hi', agentId: 'not-an-id', agentName: 'Fake' },
  }))
  assert.strictEqual(badAgent.status, 400)
  const otherId = await seedAgent(jwtFake.USER_B_ID)
  const foreign = await agentRuns.POST(req('http://test/api/agents/runs', {
    body: { status: 'success', input: 'hi', agentId: String(otherId) },
  }))
  assert.strictEqual(foreign.status, 404)
  const ownId = await seedAgent(jwtFake.USER_A_ID)
  const ok = await agentRuns.POST(req('http://test/api/agents/runs', {
    body: { status: 'success', input: 'hi', agentId: String(ownId), agentName: 'Spoofed Name' },
  }))
  assert.strictEqual(ok.status, 201)
  const row = await dbFake.__db.collection('workflow_runs').findOne({ agentId: String(ownId) })
  assert.strictEqual(row.agentName, 'Seed Agent')
})

test('laneD: analytics model call cannot attribute to another user agent', async () => {
  asA()
  const otherId = await seedAgent(jwtFake.USER_B_ID)
  const res = await analytics.POST(req('http://test/api/analytics/model-calls', {
    body: { provider: 'test', model: 'm', agentId: String(otherId) },
  }))
  assert.strictEqual(res.status, 404)
})

test('laneD: runs create needs agent/workflow; subresources need owned run', async () => {
  asA()
  const empty = await runs.handle(req('http://test/api/runs', { body: {} }), 'POST', [])
  assert.strictEqual(empty.status, 400)
  const ghostRun = String(new ObjectId())
  const msg = await runs.handle(
    req(`http://test/api/runs/${ghostRun}/messages`, { body: { fromAgentId: 'a1', text: 'hi' } }),
    'POST', [ghostRun, 'messages'],
  )
  assert.strictEqual(msg.status, 404)
  const ev = await runs.handle(
    req(`http://test/api/runs/${ghostRun}/evaluations`, {
      body: {
        targetTaskId: String(new ObjectId()), evaluatorAgentId: 'a1',
        scores: { accuracy: 1, relevance: 1, completeness: 1, groundedness: 1 },
      },
    }),
    'POST', [ghostRun, 'evaluations'],
  )
  assert.strictEqual(ev.status, 404)
})

test('laneD: runs 405 carries Allow', async () => {
  asA()
  const res = await runs.handle(req('http://test/api/runs', { method: 'DELETE' }), 'DELETE', [])
  assert.strictEqual(res.status, 405)
  assert.ok((res.headers.get('allow') || '').includes('GET'))
})

test('laneD: agent PATCH empty / non-string userApiKey refused, key kept', async () => {
  asA()
  const id = await seedAgent(jwtFake.USER_A_ID, { userApiKey: 'encrypted-blob' })
  const ctx = { params: Promise.resolve({ id: String(id) }) }
  const empty = await agentById.PATCH(req('http://test/api/agents/x', { method: 'PATCH', body: {} }), ctx)
  assert.strictEqual(empty.status, 400)
  const badKey = await agentById.PATCH(
    req('http://test/api/agents/x', { method: 'PATCH', body: { userApiKey: 123 } }),
    { params: Promise.resolve({ id: String(id) }) },
  )
  assert.strictEqual(badKey.status, 400)
  const row = await dbFake.__db.collection('agents').findOne({ _id: id })
  assert.strictEqual(row.userApiKey, 'encrypted-blob')
})

test('laneD: generate non-string prompt 400; autopilot failure is 422', async () => {
  asA()
  const bad = await generate.POST(req('http://test/api/agents/generate', { body: { prompt: 42 } }))
  assert.strictEqual(bad.status, 400)
  const definition = {
    version: 1,
    nodes: [
      { id: 't', type: 'trigger', config: {} },
      { id: 'o', type: 'output', config: {} },
    ],
    edges: [{ id: 'e1', source: 't', target: 'o' }],
  }
  const edit = await generate.POST(req('http://test/api/agents/generate', {
    body: { action: 'edit', definition, instruction: 'flibberty gibbet zzz' },
  }))
  assert.ok([400, 422].includes(edit.status), `status ${edit.status}`)
  const body = await readJson(edit)
  assert.strictEqual(body.ok, false)
})

test('laneD: execute wrong-typed flags refused (no silent drop)', async () => {
  asA()
  const res = await execute.POST(req('http://test/api/execute', {
    body: { agentId: String(new ObjectId()), input: 'hi', test: 'yes' },
  }))
  assert.strictEqual(res.status, 400)
  const res2 = await execute.POST(req('http://test/api/execute', {
    body: { agentId: String(new ObjectId()), input: 'hi', idempotencyKey: 123 },
  }))
  assert.strictEqual(res2.status, 400)
})

test('laneD: contact CRLF subject refused', async () => {
  const res = await contact.POST(req('http://test/api/contact', {
    body: {
      name: 'Test User', email: 't@example.com',
      subject: 'Hello\r\nBcc: victim@example.com', message: 'This is a long enough message.',
    },
  }))
  assert.strictEqual(res.status, 400)
})

test('laneD: dev init-collections has no GET and inserts no dummy rows', async () => {
  assert.strictEqual(devInit.GET, undefined)
  process.env.DEV_INIT_COLLECTIONS_SECRET = 'dev-secret'
  process.env.NODE_ENV = 'development'
  try {
    const res = await devInit.POST(req('http://test/api/dev/init-collections', {
      body: {}, headers: { 'x-dev-secret': 'dev-secret' },
    }))
    assert.strictEqual(res.status, 200)
    const dummy = await dbFake.__db.collection('workflow_runs').findOne({})
    assert.strictEqual(dummy, null)
  } finally {
    delete process.env.DEV_INIT_COLLECTIONS_SECRET
  }
})

test('laneD: stripe webhook missing secret refused generically', async () => {
  const saved = process.env.STRIPE_WEBHOOK_SECRET
  delete process.env.STRIPE_WEBHOOK_SECRET
  try {
    const res = await webhook.POST(new Request('http://test/api/payments/webhook', {
      method: 'POST', body: '{}', headers: { 'stripe-signature': 't=1,v1=x' },
    }))
    assert.strictEqual(res.status, 400)
    assert.ok(!(await res.text()).includes('STRIPE_WEBHOOK_SECRET'))
  } finally {
    if (saved !== undefined) process.env.STRIPE_WEBHOOK_SECRET = saved
  }
})

test('laneD: workspace invalid density refused, not silently dropped', async () => {
  asA()
  const res = await workspace.POST(req('http://test/api/settings/workspace', {
    body: { appearance: { density: 'roomy' } },
  }))
  assert.strictEqual(res.status, 400)
  const empty = await workspace.POST(req('http://test/api/settings/workspace', { body: {} }))
  assert.strictEqual(empty.status, 400)
})

test('laneD: profile empty update refused', async () => {
  asA()
  const res = await profile.POST(req('http://test/api/auth/profile', { body: {} }))
  assert.strictEqual(res.status, 400)
})

test('laneD: rag upload DELETE all+documentId refused, nothing deleted', async () => {
  asA()
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId, userId: jwtFake.USER_A_ID, name: 'keep.txt', createdAt: new Date(),
  })
  const res = await ragUpload.DELETE(req('http://test/api/rag/upload', {
    method: 'DELETE', body: { all: true, documentId: String(docId) },
  }))
  assert.strictEqual(res.status, 400)
  assert.ok(await dbFake.__db.collection('rag_documents').findOne({ _id: docId }))
})

test('laneD: memory limit range enforced as documented', async () => {
  asA()
  const agentId = await seedAgent(jwtFake.USER_A_ID)
  for (const limit of ['0', '101', '2.5']) {
    const res = await memory.GET(
      req(`http://test/api/memory?agentId=${agentId}&limit=${limit}`, { method: 'GET' }),
    )
    assert.strictEqual(res.status, 400, limit)
  }
})

test('laneD: versions fractional limit refused', async () => {
  asA()
  const id = await seedAgent(jwtFake.USER_A_ID)
  const res = await versions.GET(
    Object.assign(req('http://test/api/agents/x/versions?limit=2.5', { method: 'GET' }), {
      nextUrl: new URL('http://test/api/agents/x/versions?limit=2.5'),
    }),
    { params: Promise.resolve({ id: String(id) }) },
  )
  assert.strictEqual(res.status, 400)
})

test('laneD: capabilities create 201, duplicate name 409', async () => {
  asA()
  const id = await seedAgent(jwtFake.USER_A_ID)
  const ctx = () => ({ params: Promise.resolve({ id: String(id) }) })
  const first = await capabilities.POST(
    req('http://test/api/agents/x/capabilities', { body: { name: 'Search', description: 'Searches' } }),
    ctx(),
  )
  assert.strictEqual(first.status, 201)
  const dupe = await capabilities.POST(
    req('http://test/api/agents/x/capabilities', { body: { name: 'search', description: 'Again' } }),
    ctx(),
  )
  assert.strictEqual(dupe.status, 409)
})

test('laneD: per-agent api key second POST issued:false, one row', async () => {
  asA()
  const id = await seedAgent(jwtFake.USER_A_ID)
  const ctx = () => ({ params: Promise.resolve({ id: String(id) }) })
  const first = await agentApiKey.POST(req('http://test/api/agents/x/api-key', { body: {} }), ctx())
  const firstBody = await readJson(first)
  assert.strictEqual(firstBody.issued, true)
  assert.ok(firstBody.key)
  const second = await agentApiKey.POST(req('http://test/api/agents/x/api-key', { body: {} }), ctx())
  const secondBody = await readJson(second)
  assert.strictEqual(secondBody.issued, false)
  assert.strictEqual(secondBody.key, null)
  const rows = await dbFake.__db.collection('personal_api_keys').find({}).toArray()
  assert.strictEqual(rows.length, 1)
})

test('laneD: removed orchestrate paths 404, known trigger path wrong method 405+Allow', async () => {
  asA()
  for (const path of [['nope'], ['plan'], []]) {
    const res = await orchestrate.handleOrchestrate(
      'POST', req('http://test/api/orchestrate', { method: 'POST' }), path,
    )
    assert.strictEqual(res.status, 404, `path ${JSON.stringify(path)} must 404`)
  }
  const wrong = await orchestrate.handleOrchestrate(
    'DELETE', req('http://test/api/orchestrate/triggers/check', { method: 'DELETE' }),
    ['triggers', 'check'],
  )
  assert.strictEqual(wrong.status, 405)
  assert.ok((wrong.headers.get('allow') || '').includes('POST'))
})

test('laneD: agents dispatch 405 carries Allow', async () => {
  asA()
  const res = await handleAgents('DELETE', req('http://test/api/agents', { method: 'DELETE' }), [])
  assert.strictEqual(res.status, 405)
  assert.ok((res.headers.get('allow') || '').includes('GET'))
})

test('laneD: credentials non-string providerId refused', async () => {
  asA()
  const res = await credentials.POST(req('http://test/api/credentials', {
    body: { type: 'apiKey', name: 'k', fields: { apiKey: 'x' }, providerId: 42 },
  }))
  assert.strictEqual(res.status, 400)
})

test('laneD: logout with invalid token still idempotent success', async () => {
  jwtFake.__setToken('tok-garbage')
  const res = await logout.POST(req('http://test/api/auth/logout', { body: {} }))
  assert.strictEqual(res.status, 200)
})

test('laneD: auth null body is 400 not 500 (login)', async () => {
  const login = require('@/app/api/auth/login/handler')
  const res = await login.POST(new Request('http://test/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null',
  }))
  assert.strictEqual(res.status, 400)
})

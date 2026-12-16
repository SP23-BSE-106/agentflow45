/**
 * Template library / marketplace tests (AF-019).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) —
 * no live server, no live provider, no network.
 *
 * The install-and-run test uses the `text-shaper` seed (trigger →
 * set → output): it installs the template, then runs the installed
 * agent's stored workflow through the production item executor.
 * The `llm`/`rag` seeds are never executed here (they need a model);
 * what is proven for them is the canonical gate + the stored graph.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const templates = require('@/app/api/templates/handler')
const { TEMPLATE_SEEDS } = require('@/lib/templates/seeds')
const { validateWorkflow } = require('@/lib/workflow/canonical')
const { saveCredential } = require('@/lib/credentials/store')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID

function authA() {
  jwtFake.__setToken('tok-user-a')
}

function authB() {
  jwtFake.__setToken('tok-user-b')
}

async function list(params = '') {
  const res = await templates.GET(req(`http://localhost:3000/api/templates${params}`, { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  return body.templates
}

async function install(templateId, body = {}) {
  const res = await templates.POST(
    req(`http://localhost:3000/api/templates/${templateId}/install`, { body }),
  )
  const parsed = await readJson(res)
  return { res, body: parsed }
}

async function seedAgent(userId, workflow) {
  const { insertedId } = await dbFake.__db.collection('agents').insertOne({
    userId,
    name: 'My Agent',
    nameNormalized: 'my agent',
    description: 'An agent to publish.',
    prompt: '',
    workflow,
    status: 'draft',
    tags: ['mine'],
    workflowVersion: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return insertedId
}

const SIMPLE_GRAPH = {
  nodes: [
    { id: 'trigger_1', name: 'Text In', type: 'trigger', description: 'Receives the text.', config: {} },
    { id: 'set_1', name: 'Shape Text', type: 'set', description: 'Shapes the text.', config: { values: { shaped: '{{ $json.input }}' } } },
    { id: 'output_1', name: 'Return Text', type: 'output', description: 'Returns the shaped text.', config: {} },
  ],
  edges: [
    { id: 'e1', source: 'trigger_1', target: 'set_1' },
    { id: 'e2', source: 'set_1', target: 'output_1' },
  ],
}

test('templates: every seed passes the canonical gate', () => {
  assert.ok(TEMPLATE_SEEDS.length >= 8, `expected at least 8 seeds, got ${TEMPLATE_SEEDS.length}`)
  const categories = new Set(TEMPLATE_SEEDS.map((t) => t.category))
  assert.ok(categories.size >= 5, `expected at least 5 categories, got ${categories.size}`)
  for (const seed of TEMPLATE_SEEDS) {
    const checked = validateWorkflow(seed.definition)
    assert.strictEqual(checked.ok, true, `seed ${seed.id} must validate: ${checked.errors.join(' ')}`)
    assert.ok(seed.definition.nodes.length >= 2, `seed ${seed.id} needs at least 2 nodes`)
    assert.ok(seed.name && seed.description && seed.category, `seed ${seed.id} needs metadata`)
  }
})

test('templates: guests can browse; list carries node counts + required integrations', async () => {
  const all = await list()
  assert.strictEqual(all.length, TEMPLATE_SEEDS.length)
  const digest = all.find((t) => t.id === 'email-digest')
  assert.ok(digest, 'email-digest must be listed')
  assert.strictEqual(digest.nodeCount, 4)
  assert.deepStrictEqual(digest.requiredIntegrations, ['googleOAuth2'])
  assert.strictEqual(digest.installs, 0, 'no installs yet — the count starts at zero, never faked')
  const social = all.find((t) => t.id === 'social-digest')
  assert.deepStrictEqual(social.requiredIntegrations, ['slackBotToken'])
  const triage = all.find((t) => t.id === 'support-triage')
  assert.deepStrictEqual(triage.requiredIntegrations, [])
  assert.ok(!('userId' in digest), 'no user id is ever exposed')
})

test('templates: category + search filters work; unknown id is 404', async () => {
  const productivity = await list('?category=Productivity')
  assert.ok(productivity.length >= 2, 'at least two Productivity seeds')
  assert.ok(productivity.every((t) => t.category === 'Productivity'))
  const slack = await list('?search=slack')
  assert.strictEqual(slack.length, 1)
  assert.strictEqual(slack[0].id, 'social-digest')
  const none = await list('?search=zzz-no-such-word')
  assert.deepStrictEqual(none, [])
  const one = await templates.GET(req('http://localhost:3000/api/templates/email-digest', { method: 'GET' }))
  assert.strictEqual(one.status, 200)
  assert.strictEqual((await readJson(one)).template.id, 'email-digest')
  const missing = await templates.GET(req('http://localhost:3000/api/templates/nope', { method: 'GET' }))
  assert.strictEqual(missing.status, 404)
})

test('templates: guests cannot install; unknown template is 404', async () => {
  const guest = await install('text-shaper')
  assert.strictEqual(guest.res.status, 401, JSON.stringify(guest.body))
  authA()
  const unknown = await install('no-such-template')
  assert.strictEqual(unknown.res.status, 404)
  const all = await list()
  assert.ok(all.every((t) => t.installs === 0), 'a refused install never counts')
})

test('templates: install creates the caller’s own runnable agent and counts once', async () => {
  authA()
  const { res, body } = await install('text-shaper')
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.templateId, 'text-shaper')
  assert.strictEqual(body.agentName, 'Text Shaper')
  assert.deepStrictEqual(body.missingCredentials, [])
  assert.strictEqual(body.warning, undefined)
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(body.agentId) })
  assert.ok(agent, 'the agent row must exist')
  assert.strictEqual(agent.userId, USER_A)
  assert.strictEqual(agent.status, 'draft')
  assert.strictEqual(agent.workflow.nodes.length, 3)
  assert.ok(agent.workflow.nodes.some((n) => n.type === 'set'), 'the set step survives install')
  assert.ok(agent.webhookSecret, 'a webhook secret is minted at install')
  const after = await list()
  assert.strictEqual(after.find((t) => t.id === 'text-shaper').installs, 1)
})

test('templates: a second install counts again and gets a deduped agent name', async () => {
  authA()
  const first = await install('text-shaper')
  const second = await install('text-shaper')
  assert.strictEqual(second.res.status, 201, JSON.stringify(second.body))
  assert.strictEqual(second.body.agentName, 'Text Shaper (2)')
  assert.notStrictEqual(second.body.agentId, first.body.agentId)
  const after = await list()
  assert.strictEqual(after.find((t) => t.id === 'text-shaper').installs, 2)
})

test('templates: install warns in plain words when a credential is missing — and never drops the node', async () => {
  authA()
  const { res, body } = await install('email-digest')
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.deepStrictEqual(body.missingCredentials, ['googleOAuth2'])
  assert.ok(body.warning && body.warning.includes('Google'), `warning must name Google, got: ${body.warning}`)
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(body.agentId) })
  assert.ok(
    agent.workflow.nodes.some((n) => n.type === 'gmail'),
    'the Gmail step stays in the installed graph even without a credential',
  )
})

test('templates: no warning once the credential is connected', async () => {
  authA()
  await saveCredential(USER_A, 'googleOAuth2', 'test-google', {
    accessToken: 'test-access-token',
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    refreshToken: 'test-refresh-token',
  })
  const { res, body } = await install('email-digest')
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.deepStrictEqual(body.missingCredentials, [])
  assert.strictEqual(body.warning, undefined)
})

test('templates: an installed workflow runs end to end through the item executor', async () => {
  authA()
  const { res, body } = await install('text-shaper')
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(body.agentId) })
  const result = await executeWorkflowItems(agent.workflow, [itemFromText('hello')], { userId: USER_A })
  assert.strictEqual(result.status, 'success', `installed run must succeed, got ${result.status}`)
  const setStep = result.nodeResults.find((step) => step.nodeId === 'set_1')
  assert.ok(setStep && setStep.ok, 'the set step must run')
  assert.strictEqual(setStep.items[0].json.shaped, 'hello', 'the shaped value rides through the run')
})

test('templates: publish snapshots the workflow; later agent edits never change it', async () => {
  authA()
  const agentId = await seedAgent(USER_A, SIMPLE_GRAPH)
  const res = await templates.POST(
    req('http://localhost:3000/api/templates/publish', {
      body: { agentId: String(agentId), name: 'My Shaper', category: 'Productivity' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.template.source, 'community')
  assert.strictEqual(body.template.nodeCount, 3)
  assert.strictEqual(body.template.installs, 0)
  const templateId = body.template.id

  // Edit the agent afterwards — the published copy must not move.
  await dbFake.__db.collection('agents').updateOne(
    { _id: agentId },
    { $set: { workflow: { nodes: [SIMPLE_GRAPH.nodes[0]], edges: [] } } },
  )
  const again = await templates.GET(req(`http://localhost:3000/api/templates/${templateId}`, { method: 'GET' }))
  assert.strictEqual((await readJson(again)).template.nodeCount, 3, 'the snapshot keeps all 3 nodes')

  // It is listed, and /mine shows it only to its owner.
  const all = await list()
  assert.ok(all.some((t) => t.id === templateId), 'published template is listed')
  const mine = await templates.GET(req('http://localhost:3000/api/templates/mine', { method: 'GET' }))
  assert.strictEqual((await readJson(mine)).templates.length, 1)
  authB()
  const notMine = await templates.GET(req('http://localhost:3000/api/templates/mine', { method: 'GET' }))
  assert.deepStrictEqual((await readJson(notMine)).templates, [])
})

test('templates: publish refuses guests, other users’ agents, and workflow-less agents', async () => {
  const guest = await templates.POST(
    req('http://localhost:3000/api/templates/publish', { body: { agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa' } }),
  )
  assert.strictEqual(guest.status, 401)
  authA()
  const otherAgent = await seedAgent(USER_B, SIMPLE_GRAPH)
  const foreign = await templates.POST(
    req('http://localhost:3000/api/templates/publish', { body: { agentId: String(otherAgent) } }),
  )
  assert.strictEqual(foreign.status, 404, JSON.stringify(await readJson(foreign)))
  const emptyAgent = await seedAgent(USER_A, { nodes: [], edges: [] })
  const empty = await templates.POST(
    req('http://localhost:3000/api/templates/publish', { body: { agentId: String(emptyAgent) } }),
  )
  assert.strictEqual(empty.status, 400, JSON.stringify(await readJson(empty)))
})

test('templates: only the publisher can unpublish; seeds can never be removed', async () => {
  authA()
  const agentId = await seedAgent(USER_A, SIMPLE_GRAPH)
  const pub = await templates.POST(
    req('http://localhost:3000/api/templates/publish', { body: { agentId: String(agentId) } }),
  )
  const templateId = (await readJson(pub)).template.id
  authB()
  const foreign = await templates.DELETE(req(`http://localhost:3000/api/templates/${templateId}`, { method: 'DELETE' }))
  assert.strictEqual(foreign.status, 404)
  const seedDel = await templates.DELETE(req('http://localhost:3000/api/templates/text-shaper', { method: 'DELETE' }))
  assert.strictEqual(seedDel.status, 404, 'official seeds cannot be unpublished')
  authA()
  const gone = await templates.DELETE(req(`http://localhost:3000/api/templates/${templateId}`, { method: 'DELETE' }))
  assert.strictEqual(gone.status, 200, JSON.stringify(await readJson(gone)))
  const after = await templates.GET(req(`http://localhost:3000/api/templates/${templateId}`, { method: 'GET' }))
  assert.strictEqual(after.status, 404)
})

test('templates: installing a community template counts on its row', async () => {
  authA()
  const agentId = await seedAgent(USER_A, SIMPLE_GRAPH)
  const pub = await templates.POST(
    req('http://localhost:3000/api/templates/publish', { body: { agentId: String(agentId), name: 'Shared Shaper' } }),
  )
  const templateId = (await readJson(pub)).template.id
  authB()
  const { res, body } = await install(templateId)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  const row = await dbFake.__db.collection('workflow_templates').findOne({ _id: new ObjectId(templateId) })
  assert.strictEqual(row.installs, 1, 'the community row counts the install')
  assert.strictEqual(row.userId, USER_A, 'the row still belongs to its publisher')
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}

/**
 * Maker asks for keys (AF-023).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) —
 * no live server, no live provider, no network.
 *
 * Proven here:
 * (a) a generated workflow needing Gmail returns
 *     missingCredentials: ['googleOAuth2'], and the same generate
 *     returns [] once the credential is connected;
 * (b) saving via POST /api/credentials encrypts at rest — the raw row
 *     holds no marker value, and getCredential decrypts back to the
 *     exact fields that were saved;
 * (c) an agent saved with the generated workflow carries no secret
 *     value in its stored workflow JSON.
 *
 * All key material below is test fixtures (TEST-MARKER-… values),
 * never real credentials.
 */
'use strict'

const { ObjectId } = require('mongodb')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const generate = require('@/app/api/agents/generate/handler')
const credentialsRoute = require('@/app/api/credentials/handler')
const agentsRoute = require('@/app/api/agents/handler')
const { saveCredential, getCredential } = require('@/lib/credentials/store')
const { toCanonicalDefinition } = require('@/lib/workflow/generate')

const USER_A = jwtFake.USER_A_ID

// Clearly-fake marker values: the tests assert their ABSENCE from
// stored rows, never their presence anywhere real.
const MARKER_ACCESS = 'TEST-MARKER-ACCESS-ONLY-7f3a9'
const MARKER_CLIENT = 'TEST-MARKER-CLIENT-ONLY-7f3a9'
const MARKER_SECRET = 'TEST-MARKER-SECRET-ONLY-7f3a9'
const GOOGLE_FIELDS = {
  clientId: MARKER_CLIENT,
  clientSecret: MARKER_SECRET,
  accessToken: MARKER_ACCESS,
}

const GMAIL_PROMPT = 'Watch my Gmail inbox, draft replies to new messages, and send them after a person checks them.'
const GMAIL_DESIGN = {
  name: 'Inbox Reply Agent',
  role: 'custom',
  greeting: "Hello! I'm Inbox Reply Agent, ready to draft your replies.",
  tone: 'professional and careful',
  systemPrompt:
    'You are Inbox Reply Agent, a custom agent. Watch the support inbox, draft replies, and send them after a person checks them.',
  assumptions: [],
}
const GMAIL_WORKFLOW = JSON.stringify({
  ...GMAIL_DESIGN,
  workflow: {
    nodes: [
      { id: 't', type: 'trigger' },
      { id: 'g', type: 'gmail', config: { operation: 'listMessages', parameters: {} } },
      { id: 'l', type: 'llm', config: { systemPrompt: 'Draft a reply to the message.' } },
      { id: 'o', type: 'output' },
    ],
    edges: [
      ['t', 'g'],
      ['g', 'l'],
      ['l', 'o'],
    ],
  },
})

function authA() {
  jwtFake.__setToken('tok-user-a')
}

async function postGenerate(prompt, extraBody) {
  authA()
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

async function postGenerateGuest(prompt) {
  jwtFake.__setToken(null)
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt } }),
  )
  return { res, body: await readJson(res) }
}

test('maker-credentials: a generated Gmail workflow names its missing credential', async () => {
  llmFake.__setText(GMAIL_WORKFLOW)
  const { res, body } = await postGenerate(GMAIL_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.ok(body.workflow.nodes.some((n) => n.type === 'gmail'), 'the Gmail step must survive generation')
  assert.deepStrictEqual(body.missingCredentials, ['googleOAuth2'], JSON.stringify(body))

  // Connect it in the vault — the same generate now reports nothing missing.
  await saveCredential(USER_A, 'googleOAuth2', 'maker-test-google', GOOGLE_FIELDS)
  const again = await postGenerate(GMAIL_PROMPT)
  assert.deepStrictEqual(again.body.missingCredentials, [], JSON.stringify(again.body))
})

test('maker-credentials: guests are told what is missing, never shown a connection', async () => {
  llmFake.__setText(GMAIL_WORKFLOW)
  const { res, body } = await postGenerateGuest(GMAIL_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.deepStrictEqual(body.missingCredentials, ['googleOAuth2'], JSON.stringify(body))
})

test('maker-credentials: plan carries missingCredentials (empty when no integration is needed)', async () => {
  authA()
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', {
      body: { action: 'plan', prompt: 'Remind me to water the plants.' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.ok, true, JSON.stringify(body))
  assert.ok(Array.isArray(body.missingCredentials), 'plan must carry missingCredentials')
  assert.deepStrictEqual(body.missingCredentials, [], JSON.stringify(body))
})

test('maker-credentials: an applied edit on a Gmail workflow names the missing credential', async () => {
  llmFake.__setText(GMAIL_WORKFLOW)
  const { body } = await postGenerate(GMAIL_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const canonical = toCanonicalDefinition(body.workflow)
  assert.ok(!('error' in canonical), JSON.stringify(canonical))
  // User B owns no credentials (the earlier test connected one for user
  // A), so the same Gmail graph is missing its Google account for B.
  jwtFake.__setToken('tok-user-b')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', {
      body: {
        action: 'edit',
        definition: canonical.definition,
        instruction: 'replace the model with Gemini',
        apply: true,
      },
    }),
  )
  const edited = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(edited))
  assert.strictEqual(edited.ok, true, JSON.stringify(edited))
  assert.strictEqual(edited.applied, true, JSON.stringify(edited))
  assert.ok(edited.definition.nodes.some((n) => n.type === 'gmail'), 'the Gmail step must survive the edit')
  assert.deepStrictEqual(edited.missingCredentials, ['googleOAuth2'], JSON.stringify(edited))
})

test('maker-credentials: saving via the credentials API encrypts at rest', async () => {
  authA()
  const res = await credentialsRoute.POST(
    req('http://localhost:3000/api/credentials', {
      body: { type: 'googleOAuth2', name: 'maker-vault-google', fields: GOOGLE_FIELDS },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.type, 'googleOAuth2')
  assert.ok(!('fields' in body), 'the create response must never echo secret fields')
  // The raw row holds ciphertext only: no marker value anywhere in it.
  const row = await dbFake.__db
    .collection('credentials')
    .findOne({ _id: new ObjectId(body.id) })
  assert.ok(row, 'the credential row must exist')
  assert.strictEqual(typeof row.data, 'string')
  assert.ok(!row.data.includes(MARKER_ACCESS), 'raw row must not contain the access token')
  assert.ok(!row.data.includes(MARKER_CLIENT), 'raw row must not contain the client id')
  assert.ok(!row.data.includes(MARKER_SECRET), 'raw row must not contain the client secret')
  // And the vault decrypts back to exactly what was saved.
  const loaded = await getCredential(USER_A, body.id)
  assert.ok(loaded, 'the saved credential must load back')
  assert.strictEqual(loaded.type, 'googleOAuth2')
  assert.deepStrictEqual(loaded.fields, GOOGLE_FIELDS)
})

test('maker-credentials: a saved agent workflow carries no secret value', async () => {
  // Seed a live trial so the agent-create gate lets the save through.
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(USER_A),
    email: 'a@example.com',
    subscriptionPlan: 'free_trial',
    subscriptionStatus: 'trialing',
    trialEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
  })
  // The credential lives in the vault only, saved through the API.
  authA()
  const cred = await credentialsRoute.POST(
    req('http://localhost:3000/api/credentials', {
      body: { type: 'googleOAuth2', name: 'maker-workflow-google', fields: GOOGLE_FIELDS },
    }),
  )
  assert.strictEqual(cred.status, 201, JSON.stringify(await readJson(cred)))
  // Generate the Gmail workflow, then save the agent with it.
  llmFake.__setText(GMAIL_WORKFLOW)
  const { body } = await postGenerate(GMAIL_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.deepStrictEqual(body.missingCredentials, [], JSON.stringify(body))
  const saved = await agentsRoute.POST(
    req('http://localhost:3000/api/agents', {
      body: {
        name: 'Inbox Reply Agent',
        description: 'Drafts replies to new inbox messages.',
        prompt: GMAIL_PROMPT,
        workflow: body.workflow,
        status: 'draft',
      },
    }),
  )
  const savedBody = await readJson(saved)
  assert.strictEqual(saved.status, 201, JSON.stringify(savedBody))
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(savedBody._id) })
  assert.ok(agent, 'the agent row must exist')
  const workflowJson = JSON.stringify(agent.workflow)
  assert.ok(!workflowJson.includes(MARKER_ACCESS), 'workflow JSON must not contain the access token')
  assert.ok(!workflowJson.includes(MARKER_CLIENT), 'workflow JSON must not contain the client id')
  assert.ok(!workflowJson.includes(MARKER_SECRET), 'workflow JSON must not contain the client secret')
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}

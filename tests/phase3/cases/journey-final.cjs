/**
 * Final end-to-end journey (Lane E, Zohaib 2026-12-17: "Fix each and
 * everything like these bugs and all").
 *
 * ONE user, ONE continuous journey through the real handlers, seeded
 * and stubbed only where the phase-3 harness always stubs (fake DB,
 * fake LLM, fake embeddings, stub integration transport — no live
 * calls, no real keys):
 *
 *   signup → verify → login
 *   → create agent from prompt (AI design, proper name, varied nodes)
 *   → add file + select it for the agent (a second, unselected file
 *     sits in the library from here on, so every scope assertion is
 *     a real "the other file does not exist for this agent" check)
 *   → suggested questions only from the selected file
 *   → sandbox ask (answer uses the file, sources shown)
 *   → publish → deployed ask (clean answer, no sources/keys)
 *   → second agent with the different file
 *   → connected agents (second agent asks the first when its own
 *     file does not cover the question; one complete answer, each
 *     scope respected, call named in the sandbox trace)
 *   → connect an app (guided test-before-save: bad key fails
 *     honestly and saves nothing, good key passes, then connects)
 *   → analytics reflects the runs truthfully
 *   → billing free cap (11th agent refused plainly)
 *   → delete the first file (gone from sandbox/suggestions/selection,
 *     other file intact)
 *   → delete the second agent / disconnect the app
 *     (detach-not-delete consistency)
 *
 * Standing rules asserted along the way: only the specific files for
 * the specific agent; sources in the sandbox only, never deployed;
 * agents by proper name, never "workflow"/"automation"; the AI
 * builds a proper agent from the prompt (source 'ai', not template).
 *
 * Runs standalone (`node tests/phase3/cases/journey-final.cjs` after
 * `tsc -p tests/phase3/tsconfig.json`) and via run.cjs.
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const mailerFake = require('../fakes/mailer.cjs')

const signup = require('@/app/api/auth/signup/handler')
const verifyEmail = require('@/app/api/auth/verify-email/handler')
const login = require('@/app/api/auth/login/handler')
const generate = require('@/app/api/agents/generate/handler')
const agents = require('@/app/api/agents/handler')
const agentById = require('@/app/api/agents/[id]/handler')
const agentFiles = require('@/app/api/agents/[id]/files/handler')
const ragUpload = require('@/app/api/rag/upload/handler')
const executeRoute = require('@/app/api/execute/handler')
const analytics = require('@/app/api/analytics/handler')
const embeddingsFake = require('../fakes/embeddings.cjs')
require('@/lib/integrations') // registers the full catalog
const providerRoute = require('@/app/api/integrations/[provider]/handler')
const { createStubTransport, __setDefaultTransportForTests } = require('@/lib/integrations/transport')

// Same insertMany shim as rag-chunking-combine.cjs (the fake DB has
// none; real MongoDB does — this is harness plumbing, not product).
{
  const proto = Object.getPrototypeOf(dbFake.__db.collection('__shim__'))
  if (typeof proto.insertMany !== 'function') {
    proto.insertMany = async function insertMany(docs) {
      const insertedIds = {}
      for (const [i, doc] of docs.entries()) {
        const { insertedId } = await this.insertOne(doc)
        insertedIds[i] = insertedId
      }
      return { acknowledged: true, insertedCount: docs.length, insertedIds }
    }
  }
}

const EMAIL = 'journey@example.com'
const PASSWORD = 'Strong1!'
const FILE_A_NAME = 'Alkarm Company Profile'
const FILE_A_TEXT =
  'Alkarm sells solar panels in Lahore with a 25 year warranty. Alkarm panels cost 45000 rupees each.'
const FILE_B_NAME = 'Zebra Logistics Handbook'
const FILE_B_TEXT =
  'Zebra Logistics ships freight by rail with zebra-striped trucks. Zebra freight reaches Karachi in two days.'
const CRITIC_OK = JSON.stringify({
  accuracy: 1, relevance: 1, completeness: 1, groundedness: 1, feedback: [],
})

let stepNo = 0
async function step(label, fn) {
  stepNo += 1
  const n = stepNo
  try {
    const out = await fn()
    console.log(`  STEP ${n} PASS ${label}`)
    return out
  } catch (error) {
    console.log(`  STEP ${n} FAIL ${label}: ${error && error.message ? error.message : error}`)
    throw error
  }
}

function design(name, role, workflow) {
  return JSON.stringify({
    name,
    role,
    greeting: `Hello, I am ${name}. How can I help?`,
    tone: 'warm and plain',
    systemPrompt: `You are ${name}. Answer only from the files selected for you, in plain words.`,
    assumptions: ['The company file will be selected for this agent before it answers.'],
    workflow,
  })
}

const SUPPORT_GRAPH = {
  nodes: [
    { id: 't', name: 'Receive Question', type: 'trigger' },
    { id: 'g', name: 'Greet Customer', type: 'llm', config: { role: 'greet', systemPrompt: 'Greet the customer warmly once at the start.' } },
    { id: 's', name: 'Suggest Questions', type: 'llm', config: { role: 'suggest', systemPrompt: 'Suggest common questions from the selected file.' } },
    { id: 'r', name: 'Search Selected File', type: 'rag', config: { topK: 3 } },
    { id: 'a', name: 'Answer From File', type: 'llm', config: { role: 'answer', systemPrompt: 'Answer from the selected file only, citing it.' } },
    { id: 'o', name: 'Return Answer', type: 'output' },
  ],
  edges: [['t', 'g'], ['g', 's'], ['s', 'r'], ['r', 'a'], ['a', 'o']],
}

const LOGISTICS_GRAPH = {
  nodes: [
    { id: 't', name: 'Receive Freight Question', type: 'trigger' },
    { id: 'r', name: 'Search Handbook', type: 'rag', config: { topK: 3 } },
    { id: 'a', name: 'Answer Freight Question', type: 'llm', config: { role: 'answer', systemPrompt: 'Answer from the handbook only, citing it.' } },
    { id: 'o', name: 'Return Freight Answer', type: 'output' },
  ],
  edges: [['t', 'r'], ['r', 'a'], ['a', 'o']],
}

async function uploadFile(name, fileName, text) {
  const form = new FormData()
  form.append('file', new File([text], fileName, { type: 'text/plain' }))
  form.append('name', name)
  const res = await ragUpload.POST(
    new Request('http://localhost:3000/api/rag/upload', { method: 'POST', body: form }),
  )
  return { res, body: await readJson(res) }
}

async function attachFile(agentId, documentId) {
  const res = await agentFiles.POST(
    req(`http://localhost:3000/api/agents/${agentId}/files`, { body: { documentId } }),
    { params: Promise.resolve({ id: agentId }) },
  )
  return { res, body: await readJson(res) }
}

async function execute(body) {
  const res = await executeRoute.POST(req('http://localhost:3000/api/execute', { body }))
  const text = await res.text()
  return { status: res.status, text, body: JSON.parse(text) }
}

function nonCriticCalls() {
  return llmFake.__calls().filter((c) => !llmFake.isCriticCall(c))
}

test('journey: signup to delete, one user, every surface honest', async () => {
  // ── 1. Signup → verify → login ─────────────────────────────────────
  const userId = await step('signup, verify email, login (wrong password refused first)', async () => {
    const signupRes = await signup.POST(
      req('http://localhost:3000/api/auth/signup', {
        body: { email: EMAIL, password: PASSWORD, fullName: 'Journey User' },
      }),
    )
    assert.strictEqual(signupRes.status, 200, JSON.stringify(await readJson(signupRes)))
    const mail = mailerFake.__lastTo(EMAIL)
    assert.ok(mail, 'no verification mail was sent')
    const token = `${mail.text || ''}\n${mail.html || ''}`.match(/token=([A-Za-z0-9]+)/)[1]
    const confirmRes = await verifyEmail.GET(
      req(`http://localhost:3000/api/auth/verify-email?token=${token}`, { method: 'GET' }),
    )
    assert.strictEqual(confirmRes.status, 200, 'verify GET must serve confirmation page, not consume token')
    const verifyRes = await verifyEmail.POST(
      req('http://localhost:3000/api/auth/verify-email', { method: 'POST', body: { token } }),
    )
    assert.ok([200,302,307].includes(verifyRes.status), `verify POST answered ${verifyRes.status}`)
    const user = await dbFake.__db.collection('users').findOne({ email: EMAIL })
    assert.ok(user, 'verified user was not created')
    assert.strictEqual(user.emailVerified, true)
    // A fresh signup is on the Free plan (trial time-box, cap 10 agents).
    assert.strictEqual(user.subscriptionPlan, 'free_trial')

    const wrong = await login.POST(
      req('http://localhost:3000/api/auth/login', { body: { email: EMAIL, password: 'WrongPass1!' } }),
    )
    assert.strictEqual(wrong.status, 401, 'wrong password must be refused')
    const loginRes = await login.POST(
      req('http://localhost:3000/api/auth/login', { body: { email: EMAIL, password: PASSWORD } }),
    )
    assert.strictEqual(loginRes.status, 200, JSON.stringify(await readJson(loginRes)))
    return String(user._id)
  })

  // ── 2. Create agent from prompt (AI design) ────────────────────────
  const genA = await step('AI builds a proper agent from the prompt (name, varied nodes)', async () => {
    llmFake.__setText(design('Alkarm Support Agent', 'custom', SUPPORT_GRAPH))
    const res = await generate.POST(
      req('http://localhost:3000/api/agents/generate', {
        body: {
          prompt:
            '# Alkarm Support Agent\nCreate a customer support agent that answers questions from our Alkarm company file about solar panels and warranty',
          documentIds: [],
        },
      }),
    )
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'ai', `AI design must not fall back to template: ${JSON.stringify(body).slice(0, 400)}`)
    assert.strictEqual(body.persona.name, 'Alkarm Support Agent')
    assert.ok(body.persona.greeting.includes('Alkarm Support Agent'), 'greeting names the agent itself')
    assert.ok(!/workflow|automation|untitled/i.test(body.persona.name), 'agent is named properly, never workflow/automation')
    const types = new Set(body.workflow.nodes.map((n) => n.type))
    assert.ok(types.has('trigger') && types.has('llm') && types.has('rag') && types.has('output'),
      `varied nodes expected, got ${[...types].join(',')}`)
    assert.ok(body.workflow.nodes.length >= 5, 'a proper multi-step agent, not one generic step')
    assert.ok(body.workflow.nodes.every((n) => n.name && n.name !== 'Llm'), 'every step named for its job')
    assert.ok(Array.isArray(body.assumptions) && body.assumptions.length >= 1, 'design assumptions travel with the agent')
    return body
  })

  const agentA = await step('save the designed agent', async () => {
    const res = await agents.POST(
      req('http://localhost:3000/api/agents', {
        body: {
          name: genA.persona.name,
          prompt: 'Create a customer support agent that answers questions from our Alkarm company file',
          workflow: genA.workflow,
          role: genA.persona.role,
          systemPrompt: genA.persona.systemPrompt,
          greeting: genA.persona.greeting,
          documentIds: [],
        },
      }),
    )
    const body = await readJson(res)
    assert.strictEqual(res.status, 201, JSON.stringify(body))
    assert.strictEqual(body.name, 'Alkarm Support Agent')
    assert.deepStrictEqual(body.documentIds, [], 'no files selected yet — never the whole library')
    return String(body._id)
  })

  // ── 3. Add files, select one for the agent ─────────────────────────
  const { docA, docB } = await step('upload two files, select only the Alkarm file for the agent', async () => {
    const upA = await uploadFile(FILE_A_NAME, 'alkarm-profile.txt', FILE_A_TEXT)
    assert.strictEqual(upA.res.status, 200, JSON.stringify(upA.body))
    assert.ok(upA.body.documentId, JSON.stringify(upA.body))
    assert.ok(upA.body.totalChunks >= 1, 'file was chunked for real')
    const upB = await uploadFile(FILE_B_NAME, 'zebra-handbook.txt', FILE_B_TEXT)
    assert.strictEqual(upB.res.status, 200, JSON.stringify(upB.body))

    const attached = await attachFile(agentA, upA.body.documentId)
    assert.strictEqual(attached.res.status, 200, JSON.stringify(attached.body))
    assert.deepStrictEqual(attached.body.documentIds, [upA.body.documentId])

    const stored = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentA) })
    assert.deepStrictEqual(stored.documentIds, [upA.body.documentId])
    const ragNode = stored.workflow.nodes.find((n) => n.type === 'rag')
    assert.deepStrictEqual(ragNode.config.documentIds, [upA.body.documentId],
      'the search step is scoped to exactly the selected file')

    const listRes = await agentFiles.GET(
      req(`http://localhost:3000/api/agents/${agentA}/files`, { method: 'GET' }),
      { params: Promise.resolve({ id: agentA }) },
    )
    const list = await readJson(listRes)
    assert.strictEqual(list.documents, 1)
    assert.strictEqual(list.files[0].name, FILE_A_NAME)
    return { docA: upA.body.documentId, docB: upB.body.documentId }
  })

  // ── 4. Suggested questions only from the selected file ─────────────
  await step('opening suggestions come only from the selected file', async () => {
    llmFake.__reset()
    llmFake.__setText(
      'What warranty do Alkarm solar panels carry?\nWhere is Alkarm based?\nWhat do Alkarm panels cost?\nWhat does Alkarm sell?',
    )
    const { status, body } = await execute({ agentId: agentA, input: '', opening: true, test: true })
    assert.strictEqual(status, 200, JSON.stringify(body))
    assert.strictEqual(body.opening, true)
    assert.ok(body.output.includes('Alkarm Support Agent'), `greeting: ${body.output}`)
    assert.ok(Array.isArray(body.suggestions) && body.suggestions.length >= 3,
      `suggestions: ${JSON.stringify(body.suggestions)}`)
    const prompt = nonCriticCalls().map((c) => c.prompt).join('\n')
    assert.ok(prompt.includes(FILE_A_NAME), 'suggestion prompt names the selected file')
    assert.ok(prompt.includes('solar panels in Lahore'), 'suggestion prompt samples the selected file')
    assert.ok(!prompt.includes('Zebra'), 'suggestion prompt must never mention the unselected file')
    assert.ok(!prompt.includes('zebra-striped'), 'suggestion prompt must never sample unselected chunks')
    assert.ok(!JSON.stringify(body.suggestions).includes('Zebra'), 'no suggestion about the other file')
  })

  // ── 5. Sandbox ask: answer uses the file, sources shown ────────────
  await step('sandbox ask answers from the selected file with sources shown', async () => {
    llmFake.__reset()
    llmFake.__setText(`Alkarm solar panels carry a 25 year warranty. Source: ${FILE_A_NAME}`)
    const { status, body } = await execute({
      agentId: agentA, input: 'What warranty do Alkarm solar panels carry?', test: true,
    })
    assert.strictEqual(status, 200, JSON.stringify(body))
    assert.strictEqual(body.test, true)
    assert.ok(body.output.includes('25 year warranty'), body.output)
    assert.ok(body.output.includes(`Source: ${FILE_A_NAME}`), 'sandbox keeps the citation')
    assert.ok(Array.isArray(body.sources) && body.sources.length >= 1, 'sandbox shows sources')
    assert.strictEqual(body.sources[0].documentId, docA)
    assert.strictEqual(body.sources[0].documentName, FILE_A_NAME)
    assert.strictEqual(body.grounded, true)
    const prompt = nonCriticCalls().map((c) => c.prompt).join('\n')
    assert.ok(prompt.includes('solar panels in Lahore'), 'answer prompt carries the retrieved passage')
    assert.ok(!prompt.includes('zebra-striped'), 'answer prompt never carries the unselected file')
  })

  // ── 6. Publish, then deployed ask is clean ─────────────────────────
  await step('publish snapshots the agent live', async () => {
    const res = await agentById.PATCH(
      req(`http://localhost:3000/api/agents/${agentA}`, { method: 'PATCH', body: { publish: true } }),
      { params: Promise.resolve({ id: agentA }) },
    )
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.status, 'active')
    assert.ok(body.deployedWorkflow && body.deployedWorkflow.nodes.length >= 5, 'live snapshot taken')
    assert.deepStrictEqual(body.deployedDocumentIds, [docA], 'live copy reads exactly the selected file')
  })

  await step('deployed ask is clean: no sources, no file names, no keys', async () => {
    llmFake.__reset()
    llmFake.__setText(`Alkarm solar panels carry a 25 year warranty. Source: ${FILE_A_NAME}`)
    const { status, text, body } = await execute({
      agentId: agentA, input: 'What warranty do Alkarm solar panels carry?',
    })
    assert.strictEqual(status, 200, text)
    assert.strictEqual(body.deployed, true)
    assert.ok(body.output.includes('25 year warranty'), 'the answer itself survives deployment scrubbing')
    for (const marker of ['Source:', FILE_A_NAME, FILE_B_NAME, '"sources"', '"grounded"',
      '"documentName"', '"documentId"', '"chunkIndex"', 'chunk', 'test-good', 'apiKey', 'encryptedKey']) {
      assert.ok(!text.includes(marker), `deployed payload leaked ${marker}: ${text.slice(0, 400)}`)
    }
    assert.ok(!('sources' in body) && !('grounded' in body), 'no source fields at all in deployment')
    // The owner's run record keeps the sources for debugging.
    const rows = await dbFake.__db.collection('workflow_runs').find({ userId, agentId: agentA }).toArray()
    assert.ok(JSON.stringify(rows).includes(FILE_A_NAME), 'owner run record keeps the source document')
  })

  // ── 7. Second agent with the different file ────────────────────────
  const agentB = await step('second agent designed for the Zebra file, answers only from it', async () => {
    llmFake.__reset()
    llmFake.__setText(design('Zebra Logistics Agent', 'custom', LOGISTICS_GRAPH))
    const genRes = await generate.POST(
      req('http://localhost:3000/api/agents/generate', {
        body: {
          prompt:
            '# Zebra Logistics Agent\nCreate an agent that answers freight questions from our Zebra Logistics handbook',
          documentIds: [],
        },
      }),
    )
    const gen = await readJson(genRes)
    assert.strictEqual(gen.source, 'ai', JSON.stringify(gen).slice(0, 400))
    assert.strictEqual(gen.persona.name, 'Zebra Logistics Agent')
    assert.notStrictEqual(
      gen.workflow.nodes.map((n) => n.name).join('|'),
      genA.workflow.nodes.map((n) => n.name).join('|'),
      'a different request produced a visibly different agent',
    )
    const createRes = await agents.POST(
      req('http://localhost:3000/api/agents', {
        body: {
          name: gen.persona.name,
          prompt: 'Create an agent that answers freight questions from our Zebra Logistics handbook',
          workflow: gen.workflow,
          role: gen.persona.role,
          systemPrompt: gen.persona.systemPrompt,
          greeting: gen.persona.greeting,
          documentIds: [],
        },
      }),
    )
    const created = await readJson(createRes)
    assert.strictEqual(createRes.status, 201, JSON.stringify(created))
    const idB = String(created._id)
    const attached = await attachFile(idB, docB)
    assert.strictEqual(attached.res.status, 200, JSON.stringify(attached.body))
    assert.deepStrictEqual(attached.body.documentIds, [docB])

    llmFake.__reset()
    llmFake.__setText(`Zebra freight reaches Karachi in two days. Source: ${FILE_B_NAME}`)
    const { status, body } = await execute({
      agentId: idB, input: 'How fast does Zebra freight reach Karachi?', test: true,
    })
    assert.strictEqual(status, 200, JSON.stringify(body))
    assert.strictEqual(body.sources[0].documentId, docB)
    assert.strictEqual(body.sources[0].documentName, FILE_B_NAME)
    const prompt = nonCriticCalls().map((c) => c.prompt).join('\n')
    assert.ok(prompt.includes('zebra-striped'), 'second agent reads its own file')
    assert.ok(!prompt.includes('solar panels in Lahore'), 'second agent never reads the first agent file')
    return idB
  })

  // ── 8. Connected agents: B asks A ──────────────────────────────────
  await step('connected agents: B asks A, one complete answer, scopes respected, call named', async () => {
    // Give B an Ask another agent step calling A, after its own search
    // and answer steps, then a final answer step that merges.
    const connectedGraph = {
      nodes: [
        { id: 't', name: 'Receive Freight Question', type: 'trigger' },
        { id: 'r', name: 'Search Handbook', type: 'rag', config: { topK: 3 } },
        { id: 'a', name: 'Answer Freight Question', type: 'llm', config: { role: 'answer', systemPrompt: 'Answer from the handbook only, citing it.' } },
        { id: 'ask', name: 'Ask Alkarm Support Agent', type: 'executeWorkflow', config: { workflowId: agentA } },
        { id: 'f', name: 'Final Answer', type: 'llm', config: { role: 'answer', systemPrompt: 'Write the final answer in plain words.' } },
        { id: 'o', name: 'Return Answer', type: 'output' },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'r' },
        { id: 'e2', source: 'r', target: 'a' },
        { id: 'e3', source: 'a', target: 'ask' },
        { id: 'e4', source: 'ask', target: 'f' },
        { id: 'e5', source: 'f', target: 'o' },
      ],
    }
    const patchRes = await agentById.PATCH(
      req(`http://localhost:3000/api/agents/${agentB}`, { method: 'PATCH', body: { workflow: connectedGraph } }),
      { params: Promise.resolve({ id: agentB }) },
    )
    assert.strictEqual(patchRes.status, 200, JSON.stringify(await readJson(patchRes)))
    // Harness seeding: uploads embed every chunk on basis 0, so move the
    // Zebra chunks to basis 1 — an Alkarm question (basis 0) then misses
    // B's handbook and grounds in A's file, exactly as real embeddings
    // would separate the topics.
    const zebraChunks = await dbFake.__db.collection('rag_chunks').find({ documentId: docB }).toArray()
    assert.ok(zebraChunks.length >= 1, 'zebra chunks exist')
    for (const chunk of zebraChunks) {
      await dbFake.__db.collection('rag_chunks').updateOne(
        { _id: chunk._id },
        { $set: { embedding: embeddingsFake.__basisVector(1) } },
      )
    }
    embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
    llmFake.__reset()
    llmFake.__setResponder((call) => {
      const prompt = String(call.prompt || '')
      const system = String(call.system || '')
      if (llmFake.isCriticCall(call)) return CRITIC_OK
      if (system.includes('You asked the connected agent')) {
        return 'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.'
      }
      if (prompt.includes('solar panels in Lahore')) {
        return `Alkarm solar panels carry a 25 year warranty. Source: ${FILE_A_NAME}`
      }
      if (/do not have|does not cover|no relevant|not covered/i.test(system + prompt)) {
        return "I don't have information about that in my documents."
      }
      return 'Hello, how can I help?'
    })
    try {
      const { status, body } = await execute({
        agentId: agentB, input: 'What warranty do Alkarm solar panels carry?',
      })
      assert.strictEqual(status, 200, JSON.stringify(body).slice(0, 600))
      assert.strictEqual(
        body.output,
        'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.',
        'one complete merged answer, not a refusal or fragment',
      )
      const deployed = JSON.stringify(body)
      assert.ok(!deployed.includes('Source:') && !deployed.includes('askedAgent'),
        'deployed answer is clean: no sources, no call topology')
      // Owner view: the stored run record names the call.
      const bRows = await dbFake.__db.collection('workflow_runs')
        .find({ userId, agentId: agentB }).toArray()
      const trace = JSON.stringify(bRows[bRows.length - 1].steps || [])
      assert.ok(trace.includes('Zebra Logistics Agent asked Alkarm Support Agent'),
        'owner trace names the call by agent names')
      assert.ok(trace.includes('What warranty do Alkarm solar panels carry?'),
        'owner trace shows the question that was asked')
      const calls = nonCriticCalls()
      const prompts = calls.map((c) => c.prompt).join('\n')
      assert.ok(prompts.includes('solar panels in Lahore'), 'A answered from its own file')
      assert.ok(!prompts.includes('zebra-striped'), 'neither agent read the Zebra file for this question')
      assert.ok(!/0 chunks|zero chunks|no chunks/i.test(deployed + trace + prompts),
        'no false 0-chunks claim')
    } finally {
      embeddingsFake.__reset()
    }
  })

  // ── 9. Connect an app, guided test-before-save ─────────────────────
  const credentialId = await step('connect GitHub: bad key fails honestly, good key tests then saves encrypted', async () => {
    const stub = createStubTransport([
      {
        method: 'GET',
        pattern: '/user/repos',
        respond: (call) =>
          call.headers.Authorization === 'Bearer test-good-github-token'
            ? { status: 200, json: [] }
            : { status: 401, json: { message: 'Bad credentials' } },
      },
    ])
    __setDefaultTransportForTests(stub)
    try {
      const params = { params: Promise.resolve({ provider: 'github' }) }
      const post = async (body) => {
        const res = await providerRoute.POST(
          req('http://localhost:3000/api/integrations/github', { body }), params,
        )
        return { res, body: await readJson(res) }
      }
      const badTest = await post({ action: 'test', fields: { token: 'test-wrong-github-token' } })
      assert.strictEqual(badTest.body.ok, false, JSON.stringify(badTest.body))
      assert.ok(/rejected the key|could not be tested/.test(badTest.body.message),
        `bad-key failure must be plain: ${badTest.body.message}`)
      assert.strictEqual(dbFake.__dump('credentials').length, 0, 'a failed test saves nothing')

      const badConnect = await post({ action: 'connect', name: 'github-wrong', fields: { token: 'test-wrong-github-token' } })
      assert.strictEqual(badConnect.res.status, 400, JSON.stringify(badConnect.body))
      assert.strictEqual(dbFake.__dump('credentials').length, 0, 'a refused connect saves nothing')

      const goodTest = await post({ action: 'test', fields: { token: 'test-good-github-token' } })
      assert.strictEqual(goodTest.body.ok, true, JSON.stringify(goodTest.body))
      assert.strictEqual(dbFake.__dump('credentials').length, 0, 'test-before-save: a passing test alone saves nothing')

      const connected = await post({ action: 'connect', name: 'github-journey', fields: { token: 'test-good-github-token' } })
      assert.strictEqual(connected.res.status, 201, JSON.stringify(connected.body))
      assert.strictEqual(connected.body.connected, true)
      assert.ok(!JSON.stringify(connected.body).includes('test-good'), 'connect response never echoes the key')
      const row = await dbFake.__db.collection('credentials')
        .findOne({ _id: new ObjectId(connected.body.credentialId) })
      assert.ok(row && typeof row.data === 'string', 'credential row stored')
      assert.ok(!row.data.includes('test-good-github-token'), 'stored row is ciphertext, never the key')
      return connected.body.credentialId
    } finally {
      __setDefaultTransportForTests(null)
    }
  })

  // ── 10. Analytics reflects the runs ────────────────────────────────
  await step('analytics counts match the stored run rows exactly', async () => {
    const rows = await dbFake.__db.collection('workflow_runs').find({ userId }).toArray()
    assert.ok(rows.length >= 4, `journey should have recorded runs, got ${rows.length}`)
    const res = await analytics.GET(req('http://localhost:3000/api/analytics', { method: 'GET' }))
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, JSON.stringify(body).slice(0, 300))
    assert.strictEqual(body.totals.total, rows.length, 'analytics total is the real row count')
    const execRows = rows.filter((r) => r.kind !== 'session')
    assert.strictEqual(body.totals.execTotal, execRows.length)
    const succeeded = execRows.filter((r) => r.status === 'success' || r.status === 'completed').length
    assert.strictEqual(body.totals.succeeded, succeeded)
    assert.strictEqual(body.totals.failed, execRows.filter((r) => r.status === 'failed').length)
    const alkarm = body.byAgent.find((a) => a.agentName === 'Alkarm Support Agent')
    assert.ok(alkarm, `byAgent must list the journey agent: ${JSON.stringify(body.byAgent)}`)
    assert.strictEqual(alkarm.total, execRows.filter((r) => r.agentId === agentA).length)
    const zebra = body.byAgent.find((a) => a.agentName === 'Zebra Logistics Agent')
    assert.ok(zebra, `byAgent must list the second agent: ${JSON.stringify(body.byAgent)} rows=${JSON.stringify(rows.map((r) => [r.agentId, r.agentName, r.kind, r.status]))}`)
    assert.strictEqual(zebra.total, execRows.filter((r) => r.agentId === agentB).length)
  })

  // ── 11. Billing free cap: the 11th agent is refused ────────────────
  await step('free cap enforced: agents 3-10 save, the 11th is refused plainly', async () => {
    const count = () => dbFake.__db.collection('agents').countDocuments({ userId })
    assert.strictEqual(await count(), 2)
    for (let i = 3; i <= 10; i++) {
      const res = await agents.POST(
        req('http://localhost:3000/api/agents', { body: { name: `Journey Extra Agent ${i}` } }),
      )
      assert.strictEqual(res.status, 201, `agent ${i}: ${JSON.stringify(await readJson(res))}`)
    }
    assert.strictEqual(await count(), 10)
    const refused = await agents.POST(
      req('http://localhost:3000/api/agents', { body: { name: 'Journey Eleventh Agent' } }),
    )
    const refusedBody = await readJson(refused)
    assert.strictEqual(refused.status, 403, JSON.stringify(refusedBody))
    assert.ok(refusedBody.error.includes('10 of 10 agents'),
      `refusal names the limit in plain words: ${refusedBody.error}`)
    assert.ok(refusedBody.error.includes('Upgrade to Pro'), 'refusal says how to raise the limit')
    assert.strictEqual(await count(), 10, 'a refused creation is never stored')
  })

  // ── 12. Delete the first file ──────────────────────────────────────
  await step('deleting the Alkarm file purges it everywhere; Zebra file intact', async () => {
    const del = await ragUpload.DELETE(
      req('http://localhost:3000/api/rag/upload', { method: 'DELETE', body: { documentId: docA } }),
    )
    assert.strictEqual(del.status, 200, JSON.stringify(await readJson(del)))
    const storedA = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentA) })
    assert.deepStrictEqual(storedA.documentIds, [], 'selection purged')
    assert.deepStrictEqual(
      storedA.workflow.nodes.find((n) => n.type === 'rag').config.documentIds, [],
      'search step scope purged',
    )
    // The published copy is purged too: the live agent must not keep
    // pointing at a file that no longer exists.
    assert.deepStrictEqual(storedA.deployedDocumentIds, [], 'deployed selection purged')
    assert.deepStrictEqual(
      storedA.deployedWorkflow.nodes.find((n) => n.type === 'rag').config.documentIds, [],
      'deployed search step scope purged',
    )
    const listRes = await agentFiles.GET(
      req(`http://localhost:3000/api/agents/${agentA}/files`, { method: 'GET' }),
      { params: Promise.resolve({ id: agentA }) },
    )
    const list = await readJson(listRes)
    assert.strictEqual(list.documents, 0)
    assert.deepStrictEqual(list.files, [])

    // Suggestions: none, and no model call — the deleted file suggests
    // nothing and the surviving library file is not substituted.
    llmFake.__reset()
    const opening = await execute({ agentId: agentA, input: '', opening: true, test: true })
    assert.strictEqual(opening.status, 200, opening.text)
    assert.deepStrictEqual(opening.body.suggestions, [])
    assert.strictEqual(llmFake.__calls().length, 0, 'no selected file = no suggestion model call')

    // Sandbox ask: no sources, deleted passages never reach the model.
    llmFake.__reset()
    llmFake.__setText('I do not have that in my selected files.')
    const ask = await execute({ agentId: agentA, input: 'What does my file say about panels?', test: true })
    assert.strictEqual(ask.status, 200, ask.text)
    assert.deepStrictEqual(ask.body.sources, [])
    const prompt = nonCriticCalls().map((c) => c.prompt).join('\n')
    assert.ok(!prompt.includes('solar panels in Lahore'), 'deleted file content must not reappear')
    assert.ok(!prompt.includes('45000'), 'deleted file facts must not reappear')
    assert.ok(!prompt.includes('zebra-striped'), 'the other file is not substituted')

    // Deployed ask after the delete: still clean, and the deleted
    // passages never reach the model on the live copy either.
    llmFake.__reset()
    llmFake.__setText('I do not have that in my selected files.')
    const deployed = await execute({ agentId: agentA, input: 'What does my file say about panels?' })
    assert.strictEqual(deployed.status, 200, deployed.text)
    assert.ok(!deployed.text.includes(FILE_A_NAME), 'deployed payload names no deleted file')
    const deployedPrompt = nonCriticCalls().map((c) => c.prompt).join('\n')
    assert.ok(!deployedPrompt.includes('solar panels in Lahore'), 'live copy cannot read the deleted file')
    assert.ok(!deployedPrompt.includes('zebra-striped'), 'live copy is not substituted the other file')

    // The other file and its agent are untouched.
    const docBRow = await dbFake.__db.collection('rag_documents').findOne({ _id: new ObjectId(docB) })
    assert.ok(docBRow, 'other file survives in the library')
    assert.ok(await dbFake.__db.collection('rag_chunks').countDocuments({ documentId: docB }) >= 1)
    const storedB = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentB) })
    assert.deepStrictEqual(storedB.documentIds, [docB], 'other agent selection intact')
  })

  // ── 13. Delete agent / disconnect app: detach, not delete ──────────
  await step('delete second agent and disconnect app: detach-not-delete consistency', async () => {
    const delRes = await agentById.DELETE(
      req(`http://localhost:3000/api/agents/${agentB}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: agentB }) },
    )
    assert.strictEqual(delRes.status, 200, JSON.stringify(await readJson(delRes)))
    assert.strictEqual(
      await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentB) }), null,
      'deleted agent is gone',
    )
    // Deleting the agent does not delete its file from the library.
    assert.ok(
      await dbFake.__db.collection('rag_documents').findOne({ _id: new ObjectId(docB) }),
      'the file outlives the agent that selected it',
    )
    // The first agent is untouched.
    assert.ok(await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentA) }))

    const params = { params: Promise.resolve({ provider: 'github' }) }
    const disconnect = await providerRoute.DELETE(
      req('http://localhost:3000/api/integrations/github', { method: 'DELETE' }), params,
    )
    const disconnectBody = await readJson(disconnect)
    assert.strictEqual(disconnect.status, 200, JSON.stringify(disconnectBody))
    assert.strictEqual(disconnectBody.disconnected, true)
    const statusRes = await providerRoute.GET(
      req('http://localhost:3000/api/integrations/github', { method: 'GET' }), params,
    )
    const status = await readJson(statusRes)
    assert.strictEqual(status.connected, false, 'catalog shows unconnected after disconnect')
    const row = await dbFake.__db.collection('credentials')
      .findOne({ _id: new ObjectId(credentialId) })
    assert.ok(row, 'disconnect detaches the credential row, never deletes it')
    assert.strictEqual(row.detached, true)
  })
})

if (require.main === module) {
  run()
}

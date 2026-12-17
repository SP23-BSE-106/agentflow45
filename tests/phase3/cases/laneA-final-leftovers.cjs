/**
 * Lane A final leftovers (Zohaib: "Fix each and everything like these
 * bugs and all"): knowledge/dashboard/generated topK vs the workspace
 * setting, dead appearance.accent, migrate-script Unicode tokenizer,
 * concurrent reindex-start race, deployed-only file selection, and
 * single common-word document names in deployment prose.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const knowledge = require('@/app/api/knowledge/handler')
const store = require('@/lib/knowledge/store')
const workspace = require('@/app/api/settings/workspace/handler')
const { agentFileScopeParts } = require('@/lib/rag/agentFileScope')
const { stripSourceMarkers } = require('@/lib/workflow/sourceVisibility')
const { ensureRagDefaults, buildSupportWorkflow } = require('@/lib/workflow/generate')
const { planWorkflow } = require('@/lib/ai/planner')
const { startReindexJob, getReindexJob } = require('@/lib/rag/reindexJobs')
const { tokenize } = require('@/lib/rag/chunkCrypto')

const USER = jwtFake.USER_A_ID
const ROOT = path.join(__dirname, '..', '..', '..')
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

function vec(s) {
  const v = new Array(384).fill(0)
  v[0] = s
  v[1] = Math.sqrt(Math.max(0, 1 - s * s))
  return v
}

async function seedDoc(name) {
  const id = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: id, userId: USER, name, source: { type: 'text', filename: name }, createdAt: new Date(),
  })
  return id.toString()
}

async function seedChunk(text, similarity, documentId, chunkIndex = 0) {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId, text, chunkIndex, embedding: vec(similarity),
  })
}

test('laneA1: knowledge search/query honour workspace topK; explicit wins', async () => {
  jwtFake.__setToken('tok-user-a')
  await dbFake.__db.collection('workspace_settings').insertOne({ userId: USER, defaults: { topK: 2 } })
  const kbRow = await store.createKnowledgeBase(USER, { name: 'Lane A KB' })
  const kb = { id: String(kbRow._id) }
  for (let i = 0; i < 6; i++) {
    await store.addDocument(USER, kb.id, {
      name: `Refund Guide ${i}`,
      text: `Refund window detail number ${i} explains the seven day refund window clearly.`,
    })
  }
  const search = await readJson(await knowledge.POST(
    req(`http://test/api/knowledge/${kb.id}/search`, { body: { query: 'refund window' } }),
  ))
  assert.strictEqual(search.results.length, 2, `search ignored workspace topK: ${JSON.stringify(search.results?.length)}`)
  const explicit = await readJson(await knowledge.POST(
    req(`http://test/api/knowledge/${kb.id}/search`, { body: { query: 'refund window', topK: 4 } }),
  ))
  assert.strictEqual(explicit.results.length, 4, 'explicit topK must win')
  const junk = await readJson(await knowledge.POST(
    req(`http://test/api/knowledge/${kb.id}/search`, { body: { query: 'refund window', topK: 'junk' } }),
  ))
  assert.strictEqual(junk.results.length, 2, 'junk topK must fall back to workspace, not 5')
  const answer = await readJson(await knowledge.POST(
    req(`http://test/api/knowledge/${kb.id}/query`, { body: { question: 'What is the refund window?' } }),
  ))
  assert.ok(Array.isArray(answer.citations), `query answer shape: ${JSON.stringify(Object.keys(answer))}`)
  assert.strictEqual(answer.citations.length, 2, `query ignored workspace topK: ${answer.citations.length}`)
})

test('laneA2: dashboard rag test query sends no hardcoded topK', async () => {
  const page = readSrc('src/app/dashboard/rag/page.tsx')
  assert.ok(!/topK:\s*3/.test(page), 'dashboard/rag still hardcodes topK: 3 over the workspace setting')
})

test('laneA3: generated rag steps omit topK (inherit workspace at runtime)', async () => {
  const graph = {
    nodes: [
      { id: 'r', name: 'Search Files', type: 'rag', config: {} },
      { id: 'r2', name: 'Search More', type: 'rag', config: { topK: 7 } },
      { id: 'r3', name: 'Search Junk', type: 'rag', config: { topK: 'junk' } },
    ],
    edges: [],
  }
  const out = ensureRagDefaults(JSON.parse(JSON.stringify(graph)))
  assert.ok(!('topK' in out.nodes[0].config), `ensureRagDefaults stamped topK: ${JSON.stringify(out.nodes[0].config)}`)
  assert.strictEqual(out.nodes[1].config.topK, 7, 'explicit topK must be kept')
  assert.ok(!('topK' in out.nodes[2].config), 'junk topK must be dropped to inherit, not stamped 3')

  const support = buildSupportWorkflow()
  for (const node of support.nodes.filter((n) => n.type === 'rag')) {
    assert.ok(!('topK' in (node.config ?? {})), `support rag node stamped topK: ${JSON.stringify(node.config)}`)
  }
  const plan = planWorkflow('Answer questions from our files and documents')
  for (const step of plan.steps.filter((s) => s.type === 'rag')) {
    assert.ok(!('topK' in (step.config ?? {})), `planner rag step stamped topK: ${JSON.stringify(step.config)}`)
  }
  // No generation surface may stamp a literal topK into a rag config.
  for (const rel of [
    'src/lib/workflow/generate.ts',
    'src/lib/workflow/kimiEngine.ts',
    'src/lib/workflow/templates.ts',
    'src/lib/templates/seeds.ts',
    'src/lib/ai/planner.ts',
  ]) {
    assert.ok(!/topK:\s*\d/.test(readSrc(rel)), `${rel} still stamps a literal topK`)
  }
})

test('laneA3b: runWorkflow without explicit topK uses the workspace setting', async () => {
  const src = readSrc('src/lib/workflow/runWorkflow.ts')
  assert.ok(
    /workspace_settings/.test(src) && /resolveTopK\(input\.topK/.test(src),
    'runWorkflow must resolve input topK > workspace > 3 (trigger/helper runs carry no topK)',
  )
})

test('laneA4: appearance.accent is a real allowlisted setting wired to the UI', async () => {
  jwtFake.__setToken('tok-user-b') // own rate-limit bucket; suite shares in-memory limiter
  const saved = await readJson(await workspace.POST(req('http://test/api/settings/workspace', {
    body: { appearance: { accent: 'violet' } },
  })))
  assert.strictEqual(saved.settings.appearance.accent, 'violet')
  const junkRes = await workspace.POST(req('http://test/api/settings/workspace', {
    body: { appearance: { accent: 'not-a-real-accent; background:url(x)' } },
  }))
  assert.strictEqual(junkRes.status, 400, 'junk accent must be refused plainly, not fake-saved')
  const after = await readJson(await workspace.GET(req('http://test/api/settings/workspace')))
  assert.strictEqual(after.settings.appearance.accent, 'violet', 'unknown accent must not overwrite the saved choice')
  // Wired: settings page offers the choice, layout applies it.
  assert.ok(/workspace-accent/.test(readSrc('src/app/dashboard/settings/page.tsx')), 'settings page has no accent control')
  const layout = readSrc('src/components/layout/DashboardLayout.tsx')
  assert.ok(/applyAccent/.test(layout), 'DashboardLayout does not apply the accent')
  const css = readSrc('src/app/globals.css')
  for (const name of ['blue', 'violet', 'amber', 'rose']) {
    assert.ok(css.includes(`[data-accent="${name}"]`), `globals.css has no ${name} accent palette`)
    assert.ok(css.includes(`[data-theme="dark"][data-accent="${name}"]`), `globals.css has no dark ${name} accent palette`)
  }
})

test('laneA5: migrate-doc-chunks tokenizer mirrors the Unicode runtime tokenizer', async () => {
  const script = readSrc('scripts/migrate-doc-chunks.mjs')
  assert.ok(script.includes('[^\\p{L}\\p{N}]+'), 'migration tokenizer is not the Unicode split')
  assert.ok(!script.includes('[^a-z0-9]+'), 'migration tokenizer still ASCII-only (Urdu dropped)')
  const urdu = 'یہ دستاویز اردو میں ہے café naïve'
  assert.ok(tokenize(urdu).length >= 4, `runtime tokenizer sanity: ${JSON.stringify(tokenize(urdu))}`)
})

test('laneA6: concurrent reindex starts claim atomically; second is honest already-running', async () => {
  const docId = await seedDoc('Reindex Doc')
  await seedChunk('Reindex chunk text about refunds.', 0.99, docId)
  const [first, second] = await Promise.all([startReindexJob(USER), startReindexJob(USER)])
  assert.strictEqual(first.jobId, second.jobId, 'concurrent starts created two jobs')
  const flags = [first.alreadyRunning === true, second.alreadyRunning === true]
  assert.deepStrictEqual(flags.sort(), [false, true], `exactly one start wins, other reports alreadyRunning: ${JSON.stringify(flags)}`)
  const jobs = await dbFake.__db.collection('rag_reindex_jobs').find({ userId: USER }).toArray()
  assert.strictEqual(jobs.length, 1, `expected one job row, got ${jobs.length}`)
  // Let the background job finish, then a fresh start must work again
  // (claim released, not stuck running forever).
  for (let i = 0; i < 50; i++) {
    const job = await getReindexJob(USER, first.jobId)
    if (job && job.status !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const again = await startReindexJob(USER)
  assert.notStrictEqual(again.jobId, first.jobId, 'start after completion must mint a new job')
  assert.notStrictEqual(again.alreadyRunning, true)
})

test('laneA7: selection only on the agent/deployed record still retrieves (empty rag list is not a selection)', async () => {
  const graph = {
    nodes: [{ id: 'r', name: 'Search Files', type: 'rag', config: { documentIds: [] } }],
    edges: [],
  }
  const parts = agentFileScopeParts({ documentIds: ['doc-1'] }, graph)
  assert.deepStrictEqual(parts.documentIds, ['doc-1'], 'empty graph list shadowed the agent selection')
  // A non-empty graph selection stays authoritative (builder removal).
  const graph2 = {
    nodes: [{ id: 'r', name: 'Search Files', type: 'rag', config: { documentIds: ['doc-2'] } }],
    edges: [],
  }
  assert.deepStrictEqual(
    agentFileScopeParts({ documentIds: ['doc-1', 'doc-2'] }, graph2).documentIds,
    ['doc-2'],
    'non-empty graph selection must win over a stale agent list',
  )
})

test('laneA7b: rag node with empty documentIds falls back to the run scope, not nothing', async () => {
  const src = readSrc('src/lib/workflow/nodeRunner.ts')
  assert.ok(
    /configuredList\.length > 0/.test(src),
    'runRagNode must treat an empty configured list as no node selection (run scope decides)',
  )
})

test('laneA8: single common-word document name scrubbed in citation phrasing, prose untouched', async () => {
  const sources = [{ documentName: 'Pricing', documentId: 'abc123def456' }]
  assert.strictEqual(
    stripSourceMarkers('According to Pricing, refunds take seven days.', sources),
    'According to our records, refunds take seven days.',
  )
  assert.strictEqual(
    stripSourceMarkers('The Pricing document says refunds take seven days.', sources),
    'The our records document says refunds take seven days.'.replace('The our records', 'Our records'),
  )
  assert.strictEqual(
    stripSourceMarkers('Our pricing starts at ten dollars and pricing is simple.', sources),
    'Our pricing starts at ten dollars and pricing is simple.',
    'ordinary prose using the common word must not be mangled',
  )
  // Cited single word: marker removed, ordinary later use kept.
  assert.strictEqual(
    stripSourceMarkers('Refunds take seven days. Source: Pricing. Our pricing is simple.', sources),
    'Refunds take seven days. Our pricing is simple.',
  )
  assert.strictEqual(
    stripSourceMarkers('As stated in "Pricing", refunds take seven days.', sources),
    'As stated in our records, refunds take seven days.',
  )
})

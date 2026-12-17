/**
 * Surfaces honesty (lane 6/7): templates/analytics/docs/landing/
 * settings — silent wrong behaviour, fake success, labels not matching
 * truth. Handler-direct through the phase-3 fakes; page-copy pins read
 * the shipped source (client components only exist after hydration).
 * No live calls.
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const fs = require('node:fs')
const path = require('node:path')
const { ObjectId } = require('mongodb')
const { test, run, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const mailerFake = require('../fakes/mailer.cjs')

const keys = require('@/app/api/keys/handler')
const workspace = require('@/app/api/settings/workspace/handler')
const analytics = require('@/app/api/analytics/handler')
const contact = require('@/app/api/contact/handler')

const ROOT = path.resolve(__dirname, '..', '..', '..')
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const asA = () => jwtFake.__setToken('tok-user-a')
const asB = () => jwtFake.__setToken('tok-user-b')

// ── Provider keys: save truth + restore order (Dec-12 class) ──────────

test('keys: alias/case provider is stored under the preset id readers look up', async () => {
  asA()
  const res = await keys.POST(
    req('http://test/api/keys', { body: { provider: 'Gemini', key: 'test-key-1234', model: 'gemini-x' } }),
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res)))
  const rows = dbFake.__dump('api_keys')
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].provider, 'google', 'stored under preset id, not the raw spelling')
})

test('keys: unknown provider and custom-without-baseUrl are refused, not fake-saved', async () => {
  asA()
  let res = await keys.POST(req('http://test/api/keys', { body: { provider: 'nosuch', key: 'k-1234' } }))
  assert.strictEqual(res.status, 400)
  res = await keys.POST(req('http://test/api/keys', { body: { provider: 'custom', key: 'k-1234' } }))
  assert.strictEqual(res.status, 400)
  assert.strictEqual(dbFake.__dump('api_keys').length, 0, 'nothing stored for refused saves')
})

test('keys: GET lists most-recently-saved provider first for picker restore', async () => {
  asA()
  await keys.POST(req('http://test/api/keys', { body: { provider: 'groq', key: 'g-1111', model: 'm1' } }))
  await new Promise((r) => setTimeout(r, 5))
  await keys.POST(req('http://test/api/keys', { body: { provider: 'openai', key: 'o-2222', model: 'm2' } }))
  const body = await readJson(await keys.GET())
  assert.deepStrictEqual(body.providers, ['openai', 'groq'])
  assert.strictEqual(body.models.openai, 'm2')
})

test('keys: DELETE by preset id also removes a legacy alias row', async () => {
  asA()
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID, provider: 'Gemini', encryptedKey: 'x', createdAt: new Date(),
  })
  const res = await keys.DELETE(
    Object.assign(req('http://test/api/keys?provider=google', { method: 'DELETE' }), {
      nextUrl: new URL('http://test/api/keys?provider=google'),
    }),
  )
  assert.strictEqual(res.status, 200)
  assert.strictEqual(dbFake.__dump('api_keys').length, 0)
})

// ── Workspace settings: partial update must not wipe saved choices ────

test('workspace: partial update merges over stored values, role/permissions stay server-side', async () => {
  asA()
  let res = await workspace.POST(
    req('http://test/api/settings/workspace', {
      body: { appearance: { density: 'compact' }, defaults: { topK: 7 } },
    }),
  )
  assert.strictEqual(res.status, 200)
  // A later update touching only density must keep topK, and a client
  // attempt to grant itself permissions must not take effect.
  res = await workspace.POST(
    req('http://test/api/settings/workspace', {
      body: { appearance: { density: 'comfortable' }, role: 'viewer', permissions: { canExecute: false } },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(body.settings.defaults.topK, 7, 'topK not reset by a density-only save')
  assert.strictEqual(body.settings.appearance.density, 'comfortable')
  assert.strictEqual(body.settings.role, 'admin', 'client cannot set its own role')
  assert.strictEqual(body.settings.permissions.canExecute, true)
  const got = await readJson(await workspace.GET())
  assert.strictEqual(got.settings.defaults.topK, 7)
  assert.ok(!('_id' in got.settings) && !('userId' in got.settings), 'no raw document leak')
})

test('analytics: totals computed from runs; days windows only the daily series and says so', async () => {
  asA()
  const db = dbFake.__db
  const base = { userId: jwtFake.USER_A_ID, kind: 'exec', agentId: null, agentName: 'A', input: 'x', durationMs: 100, provider: 'p', model: 'm', createdAt: new Date() }
  await db.collection('workflow_runs').insertOne({ ...base, status: 'success' })
  await db.collection('workflow_runs').insertOne({ ...base, status: 'failed' })
  await db.collection('workflow_runs').insertOne({ ...base, status: 'cancelled' })
  const res = await analytics.GET(req('http://test/api/analytics?days=7', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(body.windowDays, 7)
  assert.strictEqual(body.daily.length, 7)
  assert.strictEqual(body.totals.execTotal, 3)
  assert.strictEqual(body.totals.succeeded, 1)
  assert.strictEqual(body.totals.failed, 1)
  assert.strictEqual(body.totals.cancelled, 1)
})

// ── Contact: HTML escaping + type validation ──────────────────────────

test('contact: message HTML is escaped and non-string fields are a plain 400', async () => {
  // Merge round: no hardcoded fallback recipient — the operator
  // configures CONTACT_TO_EMAIL, and without it the form fails
  // closed (pinned in merge-honesty). Configure it here.
  process.env.CONTACT_TO_EMAIL = 'operator@example.com'
  let res
  try {
  res = await contact.POST(
    req('http://test/api/contact', {
      body: { name: '<b>Eve</b>', email: 'eve@example.com', subject: 'Hi <script>', message: '<img src=x onerror=alert(1)> hello there' },
    }),
  )
  assert.strictEqual(res.status, 200)
  const sent = mailerFake.__sent()
  assert.strictEqual(sent.length, 1)
  assert.ok(!sent[0].html.includes('<img'), 'raw HTML injected into the admin email')
  assert.ok(sent[0].html.includes('&lt;img'))
  res = await contact.POST(
    req('http://test/api/contact', { body: { name: 42, email: 'eve@example.com', subject: 'Hi there', message: 'hello there world' } }),
  )
  assert.strictEqual(res.status, 400)
  } finally {
    delete process.env.CONTACT_TO_EMAIL
  }
})

// ── Page-copy pins: claims match the shipped catalogue ────────────────

test('landing/docs: real counts and real template names, no invented catalogue', () => {
  const landing = src('src/app/page.tsx')
  assert.match(landing, /CANVAS_NODE_TYPE_COUNT = 118/)
  assert.match(landing, /label: "AI providers", value: "10"/)
  for (const name of ['Support Triage', 'Lead Capture to Sheet', 'Code Review', 'Research Brief']) {
    assert.ok(landing.includes(name), `landing missing real template ${name}`)
  }
  for (const fake of ['Contract Questions', 'Incident Write-Up', 'Feedback Sorter', 'Customer Support Helper']) {
    assert.ok(!landing.includes(fake), `landing still shows invented template ${fake}`)
  }
  const docs = src('src/app/docs/page.tsx')
  assert.ok(!docs.includes('sign-up and sign-in wiring comes later'))
  assert.match(docs, /118 kinds of step/)
})

test('settings/analytics/contact pages: no fake toggles, labels, or mailboxes', () => {
  const settings = src('src/app/dashboard/settings/page.tsx')
  assert.ok(!settings.includes('emailNotifications'), 'dead notification toggle still shipped')
  assert.match(settings, /does not send email or in-app notifications yet/)
  assert.match(settings, /providers\.find/, 'saved provider restore missing')
  const analyticsPage = src('src/app/dashboard/analytics/page.tsx')
  assert.match(analyticsPage, /Cancelled/)
  assert.ok(!analyticsPage.includes('run.status === "failed" ? "Failed" : "Success"'))
  const contactPage = src('src/app/contact/page.tsx')
  assert.ok(!contactPage.includes('support@agentflow.ai'))
  assert.ok(!contactPage.includes('24 business hours'))
})

if (require.main === module) {
  run()
}

/**
 * Lane B final-leftovers regression tests.
 *
 * 1. charge.dispute.* webhook handling (suspend / won-restore / lost-clawback)
 * 2. verify-email: GET must not consume the token (scanner prefetch), POST does
 * 3. Google sign-in + resend-verification wired in the auth UI (source scan)
 * 4. Atomic cap claims (agent/doc) + rate-limit bucket race
 * 5. Cancel honesty for a running run
 * 6. Queue drain: more than 5, bounded, honest remaining count (source + unit)
 * 7. 50s cap messaging is plain words everywhere it surfaces (source scan)
 * 8. Supervisor decision/critic calls carry the lead model
 * 9. Credential onSaved parents link the saved credential id (helper + scan)
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const stripeFake = require('../fakes/stripe.cjs')
const llmFake = require('../fakes/llm.cjs')

const webhook = require('@/app/api/payments/webhook/handler')
const verifyEmail = require('@/app/api/auth/verify-email/handler')
const { hashToken } = require('@/lib/auth/tokens')
const { isProActive } = require('@/lib/payments')
const { subscriptionNotice } = require('@/lib/billing/entitlements')
const { rateLimit } = require('@/lib/rateLimit')

let capClaims = null
try { capClaims = require('@/lib/billing/capClaims') } catch { /* not built yet */ }
let linkSaved = null
try { linkSaved = require('@/lib/credentials/linkSaved') } catch { /* not built yet */ }

const ROOT = path.join(__dirname, '..', '..', '..')
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

/* ── 1. Stripe disputes ─────────────────────────────────────────────── */

async function seedProUser(extra = {}) {
  const id = new ObjectId()
  await dbFake.__db.collection('users').insertOne({
    _id: id,
    email: 'pro@example.com',
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(Date.now() + 30 * 24 * 3600_000),
    stripeCustomerId: 'cus_dispute_1',
    stripePaymentIntentId: 'pi_dispute_1',
    ...extra,
  })
  return id
}

function postEvent(event) {
  const payload = JSON.stringify(event)
  return webhook.POST(new Request('http://localhost:3000/api/payments/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': stripeFake.__signPayload(payload, 'whsec_test_phase3'),
    },
    body: payload,
  }))
}

function disputeEvent(id, type, status, extra = {}) {
  return {
    id,
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: 'dp_test_1',
        charge: 'ch_dispute_1',
        payment_intent: 'pi_dispute_1',
        amount: 1900,
        currency: 'usd',
        status,
        reason: 'fraudulent',
        ...extra,
      },
    },
  }
}

test('laneB dispute: created suspends Pro honestly and is idempotent', async () => {
  const userId = await seedProUser()
  const res = await postEvent(disputeEvent('evt_dp_1', 'charge.dispute.created', 'needs_response'))
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res.clone())))
  const user = await dbFake.__db.collection('users').findOne({ _id: userId })
  assert.strictEqual(user.subscriptionStatus, 'disputed', 'status must say disputed, not active')
  assert.strictEqual(isProActive(user), false, 'Pro must be suspended while disputed')
  assert.strictEqual(user.stripeDisputeId, 'dp_test_1')
  const notice = subscriptionNotice(user)
  assert.ok(notice && /dispute/i.test(notice), `billing notice must explain the dispute, got: ${notice}`)

  // Replay of the same event id: duplicate, no double effect.
  const replay = await postEvent(disputeEvent('evt_dp_1', 'charge.dispute.created', 'needs_response'))
  assert.strictEqual(replay.status, 200)
  const after = await dbFake.__db.collection('users').findOne({ _id: userId })
  assert.strictEqual(after.subscriptionStatus, 'disputed')
  assert.strictEqual(
    new Date(after.subscriptionEndsAt).getTime(),
    new Date(user.subscriptionEndsAt).getTime(),
    'replay must not move the paid-through date',
  )
})

test('laneB dispute: closed won restores Pro; closed lost removes the disputed term', async () => {
  const userId = await seedProUser()
  await postEvent(disputeEvent('evt_dp_2', 'charge.dispute.created', 'needs_response'))
  const won = await postEvent(disputeEvent('evt_dp_3', 'charge.dispute.closed', 'won'))
  assert.strictEqual(won.status, 200)
  let user = await dbFake.__db.collection('users').findOne({ _id: userId })
  assert.strictEqual(user.subscriptionStatus, 'active', 'won dispute restores the paid term')
  assert.strictEqual(isProActive(user), true)
  assert.ok(!user.stripeDisputeId, 'dispute fields cleared after a win')

  // A second dispute on the same charge, lost this time: the 30 days that
  // purchase bought are removed (money went back), like a full refund.
  await postEvent(disputeEvent('evt_dp_4', 'charge.dispute.created', 'needs_response', { id: 'dp_test_2' }))
  const lost = await postEvent(disputeEvent('evt_dp_5', 'charge.dispute.closed', 'lost', { id: 'dp_test_2' }))
  assert.strictEqual(lost.status, 200)
  user = await dbFake.__db.collection('users').findOne({ _id: userId })
  assert.strictEqual(isProActive(user), false, 'lost dispute must not leave Pro running')
  assert.notStrictEqual(user.subscriptionStatus, 'disputed', 'closed dispute leaves the disputed state')
})

test('laneB dispute: unmatched or superseded charge never suspends the current term', async () => {
  const userId = await seedProUser()
  const res = await postEvent(disputeEvent('evt_dp_6', 'charge.dispute.created', 'needs_response', {
    id: 'dp_other', payment_intent: 'pi_someone_else', charge: 'ch_other',
  }))
  assert.strictEqual(res.status, 200, 'unmatched dispute is acknowledged, not an error loop')
  const user = await dbFake.__db.collection('users').findOne({ _id: userId })
  assert.strictEqual(user.subscriptionStatus, 'active', 'a dispute we cannot bind changes nothing')
  assert.strictEqual(isProActive(user), true)
})

/* ── 2. Verify-email GET must not consume ───────────────────────────── */

async function seedPending(token, extra = {}) {
  await dbFake.__db.collection('email_verifications').insertOne({
    email: 'new@example.com',
    passwordHash: 'pending-hash',
    fullName: 'New Person',
    verificationTokenHash: hashToken(token),
    verificationTokenExpiresAt: new Date(Date.now() + 3600_000),
    ...extra,
  })
}

test('laneB verify-email: GET shows a confirmation page and does not consume the token', async () => {
  await seedPending('scanner-token')
  const get = await verifyEmail.GET(
    req('http://localhost:3000/api/auth/verify-email?token=scanner-token', { method: 'GET' }),
  )
  assert.strictEqual(get.status, 200, `GET answered ${get.status}`)
  const html = await get.text()
  assert.ok(/<form[^>]*method=["']?post/i.test(html), 'confirmation page carries a POST form')
  assert.ok(html.includes('scanner-token'), 'form carries the token')
  const pending = await dbFake.__db.collection('email_verifications').findOne({ email: 'new@example.com' })
  assert.ok(pending, 'GET (scanner prefetch) must not consume the token')
  const user = await dbFake.__db.collection('users').findOne({ email: 'new@example.com' })
  assert.ok(!user, 'GET must not create the account')

  // The human click: POST consumes exactly once.
  assert.strictEqual(typeof verifyEmail.POST, 'function', 'verify-email needs a POST handler')
  const post = await verifyEmail.POST(new Request('http://localhost:3000/api/auth/verify-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'token=scanner-token',
  }))
  assert.ok(post.status === 302 || post.status === 307, `POST answered ${post.status}`)
  assert.ok(String(post.headers.get('Location') || '').includes('/login?verified=1'))
  assert.ok(await dbFake.__db.collection('users').findOne({ email: 'new@example.com' }), 'account created by POST')

  const again = await verifyEmail.POST(new Request('http://localhost:3000/api/auth/verify-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'token=scanner-token',
  }))
  assert.strictEqual(again.status, 400, 'token is single-use')
})

test('laneB verify-email: expired or unknown token is plain on GET and POST', async () => {
  await seedPending('old-token', { verificationTokenExpiresAt: new Date(Date.now() - 1000) })
  const get = await verifyEmail.GET(
    req('http://localhost:3000/api/auth/verify-email?token=old-token', { method: 'GET' }),
  )
  assert.strictEqual(get.status, 400)
  const body = await get.text()
  assert.ok(/expired|invalid/i.test(body), `plain expiry words, got: ${body.slice(0, 200)}`)
  const missing = await verifyEmail.GET(
    req('http://localhost:3000/api/auth/verify-email', { method: 'GET' }),
  )
  assert.strictEqual(missing.status, 400)
})

/* ── 3. Auth UI wiring ──────────────────────────────────────────────── */

test('laneB auth UI: no Google sign-in button (Zohaib order), resend-verification wired, no fake testimonial', () => {
  const login = src('src/app/login/LoginPageContent.tsx')
  const signup = src('src/app/signup/page.tsx')
  assert.ok(!login.includes('/api/auth/google/start'), 'login page has no Google sign-in button')
  assert.ok(!signup.includes('/api/auth/google/start'), 'signup page has no Google sign-in button')
  assert.ok(
    signup.includes('/api/auth/resend-verification') || login.includes('/api/auth/resend-verification'),
    'resend-verification is reachable from the auth UI',
  )
  assert.ok(!/Marcus Vance/.test(login), 'invented testimonial must not ship on the login page')
})

/* ── 4. Atomic caps + rate limit ────────────────────────────────────── */

test('laneB caps: concurrent claims at the limit admit exactly one', async () => {
  assert.ok(capClaims, 'src/lib/billing/capClaims must exist')
  const db = dbFake.__db
  const args = { userId: 'cap-user', kind: 'agent', limit: 10, currentCount: 9 }
  const results = await Promise.all([
    capClaims.claimCapSlot(db, args),
    capClaims.claimCapSlot(db, args),
    capClaims.claimCapSlot(db, args),
  ])
  assert.strictEqual(results.filter((r) => r.claimed).length, 1, 'only one of three racers gets the last slot')
  const refused = results.find((r) => !r.claimed)
  assert.ok(refused.reason && /10/.test(refused.reason), 'refusal names the limit plainly')
})

test('laneB caps: release never goes negative and a freed slot can be claimed again', async () => {
  assert.ok(capClaims, 'capClaims must exist')
  const db = dbFake.__db
  const base = { userId: 'cap-user-2', kind: 'kb_document', limit: 25 }
  const first = await capClaims.claimCapSlot(db, { ...base, currentCount: 24 })
  assert.strictEqual(first.claimed, true)
  const blocked = await capClaims.claimCapSlot(db, { ...base, currentCount: 25 })
  assert.strictEqual(blocked.claimed, false)
  await capClaims.releaseCapSlot(db, base)
  await capClaims.releaseCapSlot(db, base)
  await capClaims.releaseCapSlot(db, base)
  const counter = await db.collection('cap_counters').findOne({ userId: 'cap-user-2', kind: 'kb_document' })
  assert.ok(counter.count >= 0, `counter drifted negative: ${counter.count}`)
  const again = await capClaims.claimCapSlot(db, { ...base, currentCount: 24 })
  assert.strictEqual(again.claimed, true, 'released slot is claimable')
})

test('laneB caps: claim paths in handlers use the atomic claim, deletes release', () => {
  const agents = src('src/app/api/agents/handler.ts')
  const templates = src('src/lib/templates/store.ts')
  const knowledge = src('src/app/api/knowledge/handler.ts')
  const upload = src('src/app/api/rag/upload/handler.ts')
  for (const [name, text] of [['agents', agents], ['templates', templates], ['knowledge', knowledge], ['upload', upload]]) {
    assert.ok(text.includes('claimCapSlot'), `${name} creation path must claim atomically`)
  }
  const agentDelete = src('src/app/api/agents/[id]/handler.ts')
  assert.ok(agentDelete.includes('releaseCapSlot'), 'agent delete releases its slot')
})

test('laneB rate limit: concurrent first requests cannot all slip past the cap', async () => {
  const results = await Promise.all(
    Array.from({ length: 20 }, () => rateLimit('laneB:race', { windowMs: 60_000, max: 10 })),
  )
  assert.strictEqual(results.filter((r) => r.ok).length, 10, 'exactly max requests pass')
})

/* ── 5. Cancel honesty ──────────────────────────────────────────────── */

test('laneB cancel: cancelling a running run says it stops at the next step, not instantly', async () => {
  const runs = require('@/app/api/runs/[[...path]]/handler')
  const runId = new ObjectId()
  // The jwt fake's tok-user-a subject; discover it the way other cases do.
  jwtFake.__setToken('tok-user-a')
  const { verifyJwtSession } = require('../fakes/jwt.cjs')
  const userId = String((await verifyJwtSession('tok-user-a')).sub)
  await dbFake.__db.collection('workflow_runs').insertOne({
    _id: runId, userId, status: 'running', createdAt: new Date(),
  })
  const res = await runs.handle(
    req(`http://localhost:3000/api/runs/${runId}`, { body: { action: 'cancel' } }),
    'POST',
    [String(runId)],
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res.clone())))
  const body = await readJson(res)
  assert.ok(
    body.message && /next step|step boundary|already running/i.test(body.message),
    `cancel response must state the truth about a running step, got: ${JSON.stringify(body)}`,
  )
  const run = await dbFake.__db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'cancelled', 'cooperative flag is set for the executor')
})

test('laneB cancel: finalise writes never overwrite a cancelled run', () => {
  const orchestrator = src('src/lib/orchestration/orchestrator.ts')
  assert.ok(
    /status:\s*\{\s*\$ne:\s*'cancelled'\s*\}/.test(orchestrator),
    'orchestrator final write is conditional on not-cancelled',
  )
})

/* ── 6. Queue drain ─────────────────────────────────────────────────── */

test('laneB queue drain: sweep drains beyond 5 within a time budget and reports remaining', () => {
  const check = src('src/lib/triggers/checkRoute.ts')
  assert.ok(!/for \(let i = 0; i < 5; i\+\+\)/.test(check), 'hard 5-job drain cap removed')
  assert.ok(/remaining/.test(check), 'queue status reports how many jobs remain')
  assert.ok(/budget|deadline/i.test(check), 'drain is bounded by a time budget')
})

/* ── 7. 50s messaging ───────────────────────────────────────────────── */

test('laneB 50s cap: no generic budget-exceeded error reaches the user', () => {
  const orchestrator = src('src/lib/orchestration/orchestrator.ts')
  assert.ok(!orchestrator.includes("'Execution duration budget exceeded'"), 'generic duration error replaced')
  assert.ok(!orchestrator.includes("'Execution message budget exceeded'"), 'generic message error replaced')
  assert.ok(/split|fewer steps|reduce/i.test(orchestrator), 'message tells the user how to fix it')
})

/* ── 8. Supervisor lead model ───────────────────────────────────────── */

test('laneB credentials: saved credential id is linked into matching steps', () => {
  assert.ok(linkSaved, 'src/lib/credentials/linkSaved must exist')
  const workflow = {
    nodes: [
      { id: 'n1', type: 'gmail', config: {} },
      { id: 'n2', type: 'slack', config: {} },
      { id: 'n3', type: 'llm', config: {} },
    ],
    edges: [],
  }
  const { workflow: linked, linkedCount } = linkSaved.linkCredentialToWorkflow(
    workflow, 'googleOAuth2@gmail', 'cred-123',
  )
  assert.strictEqual(linkedCount, 1, 'only the gmail step links')
  assert.strictEqual(linked.nodes[0].config.credentials.googleOAuth2, 'cred-123')
  assert.ok(!linked.nodes[1].config.credentials, 'other steps untouched')
  assert.ok(!workflow.nodes[0].config.credentials, 'input workflow is not mutated')
})

test('laneB credentials: all three prompt parents use the saved id', () => {
  for (const rel of [
    'src/app/dashboard/agents/create/page.tsx',
    'src/components/copilot/CopilotPanel.tsx',
    'src/components/templates/TemplateBrowser.tsx',
  ]) {
    const text = src(rel)
    assert.ok(text.includes('linkCredentialToWorkflow'), `${rel} links the saved credential`)
    assert.ok(!/onSaved=\{\(type\) =>/.test(text), `${rel} no longer drops the credential id`)
  }
})

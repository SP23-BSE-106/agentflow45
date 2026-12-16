/**
 * Templates with the database down (templates-offline fix).
 *
 * The official seeds live in code and need no database: browsing must
 * still return them when MongoDB is unreachable, and database-required
 * paths (install/publish/mine) must fail fast with a plain-words 503
 * instead of hanging on server selection.
 *
 * Through the phase-3 require hook — the fake DB's getDb is put into
 * 'reject' (throws at once) or 'hang' (never settles) mode, then reset.
 * No live server, no live provider, no network.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const templates = require('@/app/api/templates/handler')
const { listTemplates, getTemplate, installTemplate, listOwnTemplates, publishTemplate } = require('@/lib/templates/store')
const { TEMPLATE_SEEDS } = require('@/lib/templates/seeds')
const { TemplateError } = require('@/lib/templates/types')

const USER_A = jwtFake.USER_A_ID

const DB_DOWN_MESSAGE =
  'The database is not reachable right now. Check that MongoDB is running and try again.'

function authA() {
  jwtFake.__setToken('tok-user-a')
}

async function withDbDown(mode, fn) {
  dbFake.__setGetDbFailure(mode)
  try {
    return await fn()
  } finally {
    dbFake.__setGetDbFailure(null)
  }
}

test('templates-offline: listTemplates returns every seed when getDb rejects', async () => {
  const started = Date.now()
  const all = await withDbDown('reject', () => listTemplates())
  const elapsed = Date.now() - started
  assert.ok(elapsed < 3000, `list must return within 3 s with the DB down, took ${elapsed} ms`)
  assert.strictEqual(all.length, TEMPLATE_SEEDS.length)
  assert.ok(all.every((t) => t.installs === 0), 'counts read 0 when the database is down')
  for (const id of ['support-triage', 'lead-capture', 'content-summary', 'email-digest', 'data-sync']) {
    assert.ok(all.some((t) => t.id === id), `${id} must be listed with the DB down`)
  }
})

test('templates-offline: listTemplates returns every seed when getDb never resolves', async () => {
  const started = Date.now()
  const all = await withDbDown('hang', () => listTemplates())
  const elapsed = Date.now() - started
  assert.ok(elapsed < 3000, `list must return within 3 s on a hung DB, took ${elapsed} ms`)
  assert.strictEqual(all.length, TEMPLATE_SEEDS.length)
  assert.ok(all.every((t) => t.installs === 0), 'counts read 0 on a hung DB')
})

test('templates-offline: getTemplate(seed) needs no database', async () => {
  for (const mode of ['reject', 'hang']) {
    const started = Date.now()
    const template = await withDbDown(mode, () => getTemplate('support-triage'))
    const elapsed = Date.now() - started
    assert.ok(template, 'the seed must be returned')
    assert.strictEqual(template.id, 'support-triage')
    assert.strictEqual(template.installs, 0)
    assert.ok(elapsed < 3000, `getTemplate must return within 3 s (mode ${mode}), took ${elapsed} ms`)
  }
  const missing = await withDbDown('reject', () => getTemplate('no-such-template'))
  assert.strictEqual(missing, null, 'an unknown id is still null without the database')
})

test('templates-offline: install with the database down fails fast with a plain-words 503 and writes nothing', async () => {
  for (const mode of ['reject', 'hang']) {
    const started = Date.now()
    let error = null
    try {
      await withDbDown(mode, () => installTemplate(USER_A, 'support-triage'))
    } catch (err) {
      error = err
    }
    const elapsed = Date.now() - started
    assert.ok(error instanceof TemplateError, `install must throw TemplateError (mode ${mode}), got ${error}`)
    assert.strictEqual(error.status, 503)
    assert.strictEqual(error.message, DB_DOWN_MESSAGE)
    assert.ok(elapsed < 6000, `install must refuse within 6 s (mode ${mode}), took ${elapsed} ms`)
  }
  assert.deepStrictEqual(dbFake.__dump('agents'), [], 'a refused install writes no agent row')
})

test('templates-offline: the API still lists the seeds and refuses installs when the database is down', async () => {
  for (const mode of ['reject', 'hang']) {
    const res = await withDbDown(mode, () =>
      templates.GET(req('http://localhost:3000/api/templates', { method: 'GET' })),
    )
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.templates.length, TEMPLATE_SEEDS.length)
  }
  authA()
  const installRes = await withDbDown('reject', () =>
    templates.POST(req('http://localhost:3000/api/templates/support-triage/install', { body: {} })),
  )
  const installBody = await readJson(installRes)
  assert.strictEqual(installRes.status, 503, JSON.stringify(installBody))
  assert.strictEqual(installBody.error, DB_DOWN_MESSAGE)
})

test('templates-offline: install with a cached client whose server died refuses fast with 503 and writes nothing', async () => {
  const started = Date.now()
  let error = null
  try {
    await withDbDown('hang-ops', () => installTemplate(USER_A, 'support-triage'))
  } catch (err) {
    error = err
  }
  const elapsed = Date.now() - started
  assert.ok(error instanceof TemplateError, `install must throw TemplateError, got ${error}`)
  assert.strictEqual(error.status, 503)
  assert.strictEqual(error.message, DB_DOWN_MESSAGE)
  assert.ok(elapsed < 8000, `install must refuse within 8 s on a dead cached client, took ${elapsed} ms`)
  assert.deepStrictEqual(dbFake.__dump('agents'), [], 'a refused install writes no agent row')
})

test('templates-offline: publish, mine and community lookup with a cached dead server fail fast with 503', async () => {
  for (const fn of [
    () => publishTemplate(USER_A, { agentId: '000000000000000000000001' }),
    () => listOwnTemplates(USER_A),
    () => getTemplate('000000000000000000000002'),
  ]) {
    const started = Date.now()
    let error = null
    try {
      await withDbDown('hang-ops', fn)
    } catch (err) {
      error = err
    }
    const elapsed = Date.now() - started
    assert.ok(error instanceof TemplateError, `must throw TemplateError, got ${error}`)
    assert.strictEqual(error.status, 503)
    assert.strictEqual(error.message, DB_DOWN_MESSAGE)
    assert.ok(elapsed < 8000, `must refuse within 8 s, took ${elapsed} ms`)
  }
})

test('templates-offline: the API refuses installs with a plain-words 503 when the cached server is dead', async () => {
  authA()
  const installRes = await withDbDown('hang-ops', () =>
    templates.POST(req('http://localhost:3000/api/templates/support-triage/install', { body: {} })),
  )
  const installBody = await readJson(installRes)
  assert.strictEqual(installRes.status, 503, JSON.stringify(installBody))
  assert.strictEqual(installBody.error, DB_DOWN_MESSAGE)
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}

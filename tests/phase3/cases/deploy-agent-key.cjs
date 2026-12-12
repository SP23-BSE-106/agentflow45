/**
 * Per-agent API key tests (D3 / V6, Lane B).
 *
 * Fixed behaviour under test:
 * - POST /api/agents/[id]/api-key issues a per-agent key on first publish:
 *   200, issued true, the raw key shown once, and the stored row holds only
 *   a SHA-256 hash of the key plus its prefix — the raw key appears nowhere
 *   in the stored row.
 * - A second POST returns the existing record with issued false and
 *   key null — no new key is minted and the raw key is never shown again.
 * - GET returns the prefix-only record (exists true) or exists false.
 * - Another user's agent answers 404 and creates no key row; no session
 *   answers 401; a bad id answers 400; canManageKeys false answers 403.
 * - Deleting the key (the Settings revoke path) then POSTing again issues
 *   a fresh key — the lost-key recovery path.
 * - The manual path still works: POST /api/settings/api-keys creates a
 *   manual key, and its GET list carries agentId for the per-agent key.
 * - The route is reachable through the single /api/[[...path]] dispatcher.
 */
'use strict'

const crypto = require('node:crypto')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const apiKey = require('@/app/api/agents/[id]/api-key/handler')
const settingsApiKeys = require('@/app/api/settings/api-keys/handler')
const api = require('@/app/api/[[...path]]/route')

async function seedAgent(ownerId) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: ownerId,
    name: 'Helper One',
    status: 'draft',
    createdAt: new Date(),
  })
  return agentId
}

function keyRows() {
  return dbFake.__dump('personal_api_keys')
}

/** The raw key must appear nowhere in the stored row (any field, any depth). */
function assertRawKeyAbsent(row, rawKey) {
  const haystack = JSON.stringify(row)
  assert.ok(!haystack.includes(rawKey), 'the raw key must never appear in the stored row')
}

test('agent-key: first POST issues a key once; the stored row holds only a hash', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)

  const res = await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.success, true)
  assert.strictEqual(body.issued, true)
  assert.ok(typeof body.key === 'string' && body.key.startsWith('sk_live_'), 'the raw key is returned once')
  assert.strictEqual(body.keyRecord.prefix, body.key.substring(0, 12) + '...')
  assert.strictEqual(body.keyRecord.name, 'Agent key for Helper One')

  const rows = keyRows()
  assert.strictEqual(rows.length, 1)
  const row = rows[0]
  assertRawKeyAbsent(row, body.key)
  assert.strictEqual(
    row.keyHash,
    crypto.createHash('sha256').update(body.key).digest('hex'),
    'the stored hash must be the sha256 of the issued key',
  )
  assert.strictEqual(String(row.agentId), String(agentId))
  assert.strictEqual(String(row.userId), jwtFake.USER_A_ID)
  assert.strictEqual(row.prefix, body.key.substring(0, 12) + '...')
})

test('agent-key: second POST returns the existing record, mints no new key', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)

  const first = await readJson(await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  ))
  assert.strictEqual(first.issued, true)

  const res = await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.issued, false)
  assert.strictEqual(body.key, null, 'the raw key is never shown again')
  assert.strictEqual(body.keyRecord.id, first.keyRecord.id)
  assert.strictEqual(body.keyRecord.prefix, first.keyRecord.prefix)
  assert.strictEqual(keyRows().length, 1, 'still exactly one key row for the agent')
})

test('agent-key: GET returns the prefix-only record, then exists false for a keyless agent', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)
  const bareId = await seedAgent(jwtFake.USER_A_ID)

  const first = await readJson(await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  ))

  const res = await apiKey.GET(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, { method: 'GET' }),
    { params: Promise.resolve({ id: String(agentId) }) },
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.exists, true)
  assert.strictEqual(body.keyRecord.prefix, first.keyRecord.prefix)
  assert.strictEqual(body.key, undefined, 'GET never carries a raw key')

  const bare = await readJson(await apiKey.GET(
    req(`http://localhost:3000/api/agents/${bareId}/api-key`, { method: 'GET' }),
    { params: Promise.resolve({ id: String(bareId) }) },
  ))
  assert.strictEqual(bare.exists, false)
  assert.strictEqual(bare.keyRecord, null)
})

test('agent-key: another user gets 404 and no key row is created', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)

  jwtFake.__setToken('tok-user-b')
  const res = await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  )
  assert.strictEqual(res.status, 404)
  assert.strictEqual(keyRows().length, 0)

  const getRes = await apiKey.GET(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, { method: 'GET' }),
    { params: Promise.resolve({ id: String(agentId) }) },
  )
  assert.strictEqual(getRes.status, 404)
})

test('agent-key: no session is 401, a bad id is 400', async () => {
  jwtFake.__setToken(null)
  const res = await apiKey.POST(
    req('http://localhost:3000/api/agents/507f1f77bcf86cd799439011/api-key', {}),
    { params: Promise.resolve({ id: '507f1f77bcf86cd799439011' }) },
  )
  assert.strictEqual(res.status, 401)

  jwtFake.__setToken('tok-user-a')
  const bad = await apiKey.POST(
    req('http://localhost:3000/api/agents/not-an-id/api-key', {}),
    { params: Promise.resolve({ id: 'not-an-id' }) },
  )
  assert.strictEqual(bad.status, 400)
  assert.strictEqual(keyRows().length, 0)
})

test('agent-key: canManageKeys false is 403 and creates no row', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)
  await dbFake.__db.collection('workspace_settings').insertOne({
    userId: jwtFake.USER_A_ID,
    permissions: { canManageKeys: false },
  })

  const res = await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  )
  assert.strictEqual(res.status, 403)
  assert.strictEqual(keyRows().length, 0)
})

test('agent-key: after revoke, the next POST issues a fresh key', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)

  const first = await readJson(await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  ))
  assert.strictEqual(first.issued, true)

  // Revoke via the Settings path (DELETE /api/settings/api-keys?id=...).
  const del = await settingsApiKeys.DELETE(
    req(`http://localhost:3000/api/settings/api-keys?id=${first.keyRecord.id}`, { method: 'DELETE' }),
  )
  assert.strictEqual(del.status, 200)
  assert.strictEqual(keyRows().length, 0)

  const second = await readJson(await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  ))
  assert.strictEqual(second.issued, true)
  assert.ok(typeof second.key === 'string' && second.key.startsWith('sk_live_'))
  assert.notStrictEqual(second.key, first.key, 'the fresh key differs from the revoked one')
  assert.strictEqual(keyRows().length, 1)
})

test('agent-key: manual key creation still works and the list marks the agent key', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)

  const issued = await readJson(await apiKey.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, {}),
    { params: Promise.resolve({ id: String(agentId) }) },
  ))
  assert.strictEqual(issued.issued, true)

  // The manual path: five-key cap, same response shape as before.
  const manual = await readJson(await settingsApiKeys.POST(
    req('http://localhost:3000/api/settings/api-keys', { body: { name: 'My automation key' } }),
  ))
  assert.strictEqual(manual.success, true)
  assert.ok(typeof manual.key === 'string' && manual.key.startsWith('sk_live_'))

  const list = await readJson(await settingsApiKeys.GET())
  assert.strictEqual(list.keys.length, 2)
  const agentRow = list.keys.find((k) => k.id === issued.keyRecord.id)
  const manualRow = list.keys.find((k) => k.id === manual.keyRecord.id)
  assert.strictEqual(agentRow.agentId, String(agentId))
  assert.strictEqual(agentRow.prefix, issued.keyRecord.prefix)
  assert.strictEqual(manualRow.agentId, null)
  assert.ok(!('key' in agentRow) && !('keyHash' in agentRow), 'the list never leaks key material')
})

test('agent-key: reachable through the single /api/[[...path]] dispatcher', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(jwtFake.USER_A_ID)

  const res = await api.POST(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, { method: 'POST', body: {} }),
    { params: Promise.resolve({ path: ['agents', String(agentId), 'api-key'] }) },
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.issued, true)
  assert.ok(typeof body.key === 'string' && body.key.startsWith('sk_live_'))

  const getRes = await api.GET(
    req(`http://localhost:3000/api/agents/${agentId}/api-key`, { method: 'GET' }),
    { params: Promise.resolve({ path: ['agents', String(agentId), 'api-key'] }) },
  )
  const getBody = await readJson(getRes)
  assert.strictEqual(getRes.status, 200, JSON.stringify(getBody))
  assert.strictEqual(getBody.exists, true)
  assert.strictEqual(getBody.keyRecord.prefix, body.keyRecord.prefix)
})

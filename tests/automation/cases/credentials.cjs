/**
 * Credential cases (Lane H): encrypted storage, never-plaintext,
 * list without secrets, and delete. (The old testCredential helper
 * was removed: it reported ok for any reachable URL.)
 */
'use strict'

const { test, assert, dbFake } = require('../harness.cjs')
const {
  saveCredential,
  getCredential,
  listCredentials,
  deleteCredential,
} = require('@/lib/credentials/store')

test('save + get round-trips fields through AES-256-GCM', async () => {
  const id = await saveCredential('user-a', 'httpBasicAuth', 'My API', {
    username: 'alice',
    password: 's3cret-password',
  })
  assert.strictEqual(typeof id, 'string')
  assert.ok(id.length > 0)
  const loaded = await getCredential('user-a', id)
  assert.ok(loaded)
  assert.strictEqual(loaded.type, 'httpBasicAuth')
  assert.strictEqual(loaded.name, 'My API')
  assert.strictEqual(loaded.fields.username, 'alice')
  assert.strictEqual(loaded.fields.password, 's3cret-password')
})

test('stored credential data is encrypted, never plaintext', async () => {
  const id = await saveCredential('user-a', 'httpBasicAuth', 'My API', {
    username: 'alice',
    password: 's3cret-password',
  })
  const rows = dbFake.__dump('credentials')
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0]._id.toString(), id)
  assert.strictEqual(typeof rows[0].data, 'string')
  assert.ok(!rows[0].data.includes('s3cret-password'), 'plaintext password found in stored data')
  assert.ok(!rows[0].data.includes('alice'), 'plaintext username found in stored data')
})

test('listCredentials returns id/type/name only, never secret fields', async () => {
  await saveCredential('user-a', 'httpHeaderAuth', 'Header Key', { name: 'X-Key', value: 'top-secret' })
  const list = await listCredentials('user-a')
  assert.strictEqual(list.length, 1)
  assert.deepStrictEqual(Object.keys(list[0]).sort(), ['id', 'name', 'type'])
  assert.strictEqual(JSON.stringify(list).includes('top-secret'), false)
})

test('saveCredential rejects missing required fields', async () => {
  await assert.rejects(
    saveCredential('user-a', 'httpBasicAuth', 'Bad', { username: 'alice' }),
    /Missing required field/,
  )
})

test('getCredential is scoped to the owning user', async () => {
  const id = await saveCredential('user-a', 'httpBasicAuth', 'Mine', { username: 'a', password: 'p' })
  assert.strictEqual(await getCredential('user-b', id), null)
  assert.strictEqual(await getCredential('user-a', 'not-an-object-id'), null)
})

test('deleteCredential removes the record and returns true, then false', async () => {
  const id = await saveCredential('user-a', 'httpBasicAuth', 'Temp', { username: 'a', password: 'p' })
  assert.strictEqual(await deleteCredential('user-a', id), true)
  assert.strictEqual(await getCredential('user-a', id), null)
  assert.strictEqual(await deleteCredential('user-a', id), false)
  assert.strictEqual(await deleteCredential('user-b', id), false)
})

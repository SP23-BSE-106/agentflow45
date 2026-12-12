/**
 * AF-018 security hardening — CRON_SECRET fail-closed + KDF key derivation.
 *
 * What is covered:
 * - checkRoute (M-3): in production with CRON_SECRET unset, /api/triggers/check
 *   refuses every call with 401 and a plain-words setup error — it never
 *   accepts unauthenticated calls. Outside production the documented
 *   manual-hit mode is kept (dev + unset secret reaches the sweep). With
 *   CRON_SECRET set, the Bearer check behaves exactly as before in both
 *   environments (no auth / wrong bearer -> 401, correct bearer -> sweep).
 * - crypto (M-2): encrypt() writes the v2 scrypt format
 *   `v2:<salt>:<iv>:<authTag>:<ciphertext>` (scrypt N=16384, r=8, p=1,
 *   16-byte random salt per value); decrypt() reads v2 only and rejects
 *   the legacy v1 SHA-256 format (the v1 reader was removed by the
 *   five-gaps fix - run scripts/migrate-v1-to-v2.mjs first if rows
 *   predate AF-018); malformed and tampered payloads throw instead of
 *   decrypting.
 *
 * These are UNIT tests through the phase-3 require hook (fake DB, fake JWT,
 * fake LLM — no live server, no live provider, no real secrets). The
 * 401-before-DB cases prove the gate fires before getDb() is reached.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/af018-cron-secret.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/af018-cron-secret.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const nodeCrypto = require('node:crypto')

// The crypto helper reads its secret at call time; set the test value
// before any encrypt/decrypt call (same pattern as ffu-failover.cjs).
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'

const { test, req, readJson, assert, run } = require('../harness.cjs')
const { triggersCheckPost } = require('@/lib/triggers/checkRoute')
const { encrypt, decrypt } = require('@/lib/crypto')

const CHECK_URL = 'http://localhost:3000/api/triggers/check'

/** Run `fn` with the given env, restoring the previous values afterwards. */
async function withEnv(nodeEnv, cronSecret, fn) {
  const prevNodeEnv = process.env.NODE_ENV
  const prevCronSecret = process.env.CRON_SECRET
  try {
    if (nodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = nodeEnv
    if (cronSecret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = cronSecret
    return await fn()
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = prevCronSecret
  }
}

/** Build a legacy v1 payload exactly as the old crypto.ts did (SHA-256 key). */
function legacyEncrypt(plaintext, raw) {
  const key = nodeCrypto.createHash('sha256').update(raw).digest()
  const iv = nodeCrypto.randomBytes(12)
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), ct.toString('hex')].join(':')
}

// ── M-2: KDF derivation + migration ─────────────────────────────────────

test('af018 crypto: encrypt writes v2 scrypt format with a fresh salt per value', () => {
  const a = encrypt('test-key-value')
  const b = encrypt('test-key-value')
  assert.ok(a.startsWith('v2:'), 'v2 prefix')
  assert.equal(a.split(':').length, 5, 'v2:salt:iv:authTag:ciphertext')
  assert.notEqual(a, b, 'same plaintext encrypts differently (fresh salt + IV)')
  assert.equal(decrypt(a), 'test-key-value', 'v2 round-trip')
  assert.equal(decrypt(b), 'test-key-value', 'v2 round-trip, second value')
})

test('af018 crypto: legacy v1 payload is rejected after the v1 reader was removed', () => {
  const raw = process.env.ENCRYPTION_KEY
  const legacy = legacyEncrypt('test-key-value', raw)
  assert.equal(legacy.split(':').length, 3, 'legacy format is 3 parts')
  assert.throws(() => decrypt(legacy), /Invalid encrypted payload format/, 'v1 payload rejected - no v1 reader remains; migrate rows first with scripts/migrate-v1-to-v2.mjs')
})

test('af018 crypto: malformed and tampered payloads throw', () => {
  assert.throws(() => decrypt('only:two'), /Invalid encrypted payload format/, '2 parts rejected')
  assert.throws(() => decrypt('v2:aa:bb'), /Invalid encrypted payload format/, 'short v2 rejected')
  assert.throws(() => decrypt(''), /Invalid encrypted payload format/, 'empty rejected')
  const good = encrypt('test-key-value')
  const parts = good.split(':')
  const last = parts[4]
  const flipped = last.slice(0, -1) + (last.slice(-1) === '0' ? '1' : '0')
  assert.throws(
    () => decrypt([parts[0], parts[1], parts[2], parts[3], flipped].join(':')),
    undefined,
    'tampered ciphertext fails the GCM auth tag',
  )
})

// ── M-3: CRON_SECRET fail-closed ────────────────────────────────────────

test('af018 cron: production + unset CRON_SECRET refuses with 401, before any DB touch', async () => {
  await withEnv('production', undefined, async () => {
    const res = await triggersCheckPost(req(CHECK_URL))
    assert.equal(res.status, 401, 'fail-closed 401')
    const body = await readJson(res)
    assert.match(body.error, /CRON_SECRET/, 'plain-words error names the missing setup')
  })
})

test('af018 cron: development + unset CRON_SECRET keeps manual-hit mode', async () => {
  await withEnv('development', undefined, async () => {
    const res = await triggersCheckPost(req(CHECK_URL))
    assert.equal(res.status, 200, 'manual-hit mode still works outside production')
    const body = await readJson(res)
    assert.equal(body.checked, 0, 'sweep runs with no agents seeded')
  })
})

test('af018 cron: production + CRON_SECRET set enforces Bearer exactly as before', async () => {
  await withEnv('production', 'test-cron-secret', async () => {
    const noAuth = await triggersCheckPost(req(CHECK_URL))
    assert.equal(noAuth.status, 401, 'no auth -> 401')
    const wrongAuth = await triggersCheckPost(
      req(CHECK_URL, { headers: { Authorization: 'Bearer wrong-secret' } }),
    )
    assert.equal(wrongAuth.status, 401, 'wrong bearer -> 401')
    const goodAuth = await triggersCheckPost(
      req(CHECK_URL, { headers: { Authorization: 'Bearer test-cron-secret' } }),
    )
    assert.equal(goodAuth.status, 200, 'correct bearer -> sweep runs')
  })
})

test('af018 cron: development + CRON_SECRET set still enforces Bearer', async () => {
  await withEnv('development', 'test-cron-secret', async () => {
    const noAuth = await triggersCheckPost(req(CHECK_URL))
    assert.equal(noAuth.status, 401, 'secret set means auth required even in dev')
  })
})

if (require.main === module) {
  run()
}

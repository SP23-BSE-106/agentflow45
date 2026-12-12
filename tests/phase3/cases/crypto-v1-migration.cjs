/**
 * v1 -> v2 key migration (five-gaps fix, Item 1).
 *
 * What is covered:
 * (a) The migration script's conversion logic on fixture v1 rows
 *     (scripts/migrate-v1-to-v2.mjs, imported, no DB): a v1 payload
 *     converts to v2 and the converted value decrypts through the app's
 *     own decrypt(); a v2 value passes through untouched; an
 *     undecryptable v1 value is reported as failed and its input is
 *     left unchanged (the script never overwrites a row it cannot
 *     decrypt — the DB half of that rule is the script's updateOne,
 *     which only runs on status 'converted').
 * (b) decrypt() rejects a v1 payload now that the v1 read path is gone.
 * (c) encrypt()/decrypt() round-trip still works on v2.
 * Plus a pin that the removed v1 helpers are really gone from crypto.ts.
 *
 * These are UNIT tests through the phase-3 require hook (fake DB, no live
 * server, no live provider, no real secrets). The end-to-end script run
 * against a real MongoDB (scratch DB write test + live test DB counts)
 * is manual verification recorded in the lane report, not this case.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/crypto-v1-migration.cjs
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const nodeCrypto = require('node:crypto')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

// The crypto helper reads its secret at call time; set the test value
// before any encrypt/decrypt call (same pattern as ffu-failover.cjs).
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'

const { test, assert, run } = require('../harness.cjs')
const { encrypt, decrypt } = require('@/lib/crypto')

const SCRIPT_PATH = path.join(__dirname, '..', '..', '..', 'scripts', 'migrate-v1-to-v2.mjs')

let scriptModule = null
async function loadScript() {
  if (!scriptModule) {
    scriptModule = await import(pathToFileURL(SCRIPT_PATH).href)
  }
  return scriptModule
}

/** Build a legacy v1 payload exactly as the old crypto.ts did (SHA-256 key). */
function legacyEncrypt(plaintext, raw) {
  const key = nodeCrypto.createHash('sha256').update(raw).digest()
  const iv = nodeCrypto.randomBytes(12)
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), ct.toString('hex')].join(':')
}

// ── (a) script conversion logic on fixture rows ─────────────────────────

test('crypto-v1-migration script: v1 fixture converts to v2 and decrypts via the app', async () => {
  const script = await loadScript()
  const raw = process.env.ENCRYPTION_KEY
  const legacy = legacyEncrypt('sk-test-key-value', raw)
  assert.equal(script.isV1Ciphertext(legacy), true, 'fixture is detected as v1')
  assert.equal(script.isV2Ciphertext(legacy), false, 'fixture is not v2')

  const result = script.migrateValue(legacy, raw)
  assert.equal(result.status, 'converted', 'v1 converts')
  assert.ok(result.value.startsWith('v2:'), 'converted value is v2')
  assert.equal(result.value.split(':').length, 5, 'v2:salt:iv:authTag:ciphertext')
  assert.notEqual(result.value, legacy, 'converted value differs from the v1 input')
  assert.equal(decrypt(result.value), 'sk-test-key-value', 'converted value decrypts through the app')
})

test('crypto-v1-migration script: v2 value passes through untouched', async () => {
  const script = await loadScript()
  const raw = process.env.ENCRYPTION_KEY
  const v2 = encrypt('sk-test-key-value')
  const result = script.migrateValue(v2, raw)
  assert.equal(result.status, 'already-v2', 'v2 is reported already-v2')
  assert.equal(result.value, v2, 'v2 value is returned byte-identical')
  assert.equal(script.isV2Ciphertext(v2), true, 'v2 detected as v2')
})

test('crypto-v1-migration script: undecryptable v1 is reported failed, input unchanged', async () => {
  const script = await loadScript()
  const raw = process.env.ENCRYPTION_KEY

  // Tampered v1: last ciphertext hex digit flipped, GCM auth tag fails.
  const legacy = legacyEncrypt('sk-test-key-value', raw)
  const parts = legacy.split(':')
  const last = parts[2]
  const tampered = [parts[0], parts[1], last.slice(0, -1) + (last.slice(-1) === '0' ? '1' : '0')].join(':')
  const tamperedResult = script.migrateValue(tampered, raw)
  assert.equal(tamperedResult.status, 'failed', 'tampered v1 reports failed')
  assert.equal(tamperedResult.value, undefined, 'failed result carries no replacement value')
  assert.ok(tamperedResult.error, 'failed result carries an error')

  // v1 encrypted under a different key: undecryptable here.
  const wrongKey = legacyEncrypt('sk-test-key-value', 'a-different-secret')
  const wrongKeyResult = script.migrateValue(wrongKey, raw)
  assert.equal(wrongKeyResult.status, 'failed', 'wrong-key v1 reports failed')

  // Malformed payloads are failures too, not silent skips.
  assert.equal(script.migrateValue('only:two', raw).status, 'failed', '2-part payload reports failed')
  assert.equal(script.migrateValue('not-a-payload', raw).status, 'failed', 'unstructured string reports failed')

  // Non-payloads are skipped, never rewritten.
  assert.equal(script.migrateValue(null, raw).status, 'skipped', 'null is skipped')
  assert.equal(script.migrateValue('', raw).status, 'skipped', 'empty string is skipped')

  // The inputs themselves are untouched: migrateValue is pure.
  assert.equal(legacy.split(':').length, 3, 'original v1 fixture unchanged')
  assert.equal(tampered.split(':').length, 3, 'tampered fixture unchanged')
})

// ── (b) decrypt() rejects v1 after removal ───────────────────────────────

test('crypto-v1-migration decrypt: v1 payload is rejected after the v1 read path removal', () => {
  const raw = process.env.ENCRYPTION_KEY
  const legacy = legacyEncrypt('sk-test-key-value', raw)
  assert.throws(() => decrypt(legacy), /Invalid encrypted payload format/, 'v1 rejected')
  assert.throws(() => decrypt('only:two'), /Invalid encrypted payload format/, '2 parts rejected')
  assert.throws(() => decrypt('v2:aa:bb'), /Invalid encrypted payload format/, 'short v2 rejected')
  assert.throws(() => decrypt(''), /Invalid encrypted payload format/, 'empty rejected')
})

// ── (c) v2 round-trip still works ────────────────────────────────────────

test('crypto-v1-migration decrypt: encrypt/decrypt round-trip still works on v2', () => {
  const a = encrypt('sk-test-key-value')
  const b = encrypt('sk-test-key-value')
  assert.ok(a.startsWith('v2:'), 'v2 prefix')
  assert.equal(a.split(':').length, 5, 'v2:salt:iv:authTag:ciphertext')
  assert.notEqual(a, b, 'same plaintext encrypts differently (fresh salt + IV)')
  assert.equal(decrypt(a), 'sk-test-key-value', 'v2 round-trip')
  assert.equal(decrypt(b), 'sk-test-key-value', 'v2 round-trip, second value')
  const good = encrypt('sk-test-key-value')
  const goodParts = good.split(':')
  const goodLast = goodParts[4]
  const flipped = goodLast.slice(0, -1) + (goodLast.slice(-1) === '0' ? '1' : '0')
  assert.throws(
    () => decrypt([goodParts[0], goodParts[1], goodParts[2], goodParts[3], flipped].join(':')),
    undefined,
    'tampered ciphertext fails the GCM auth tag',
  )
})

test('crypto-v1-migration crypto: removed v1 helpers are gone from the module', () => {
  const cryptoModule = require('@/lib/crypto')
  assert.equal(cryptoModule.isLegacyCiphertext, undefined, 'isLegacyCiphertext removed')
  assert.equal(cryptoModule.migrateCiphertext, undefined, 'migrateCiphertext removed')
  assert.equal(typeof cryptoModule.encrypt, 'function', 'encrypt still exported')
  assert.equal(typeof cryptoModule.decrypt, 'function', 'decrypt still exported')
})

if (require.main === module) {
  run()
}

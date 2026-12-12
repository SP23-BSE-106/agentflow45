/**
 * Chunk-crypto tests (docs-encryption foundation).
 *
 * Covers src/lib/rag/chunkCrypto.ts through the phase-3 require hook:
 * round-trip, strict ciphertext detection, dual-read of plaintext,
 * legacy v1 payload rejection, tamper honesty, token-hash parity with the
 * plaintext keyword scorer, and the decrypt cache. No live server, no
 * live provider, no network. ENCRYPTION_KEY is set by run.cjs before
 * any module is required ('phase3-test-value' unless already set).
 */
'use strict'

const nodeCrypto = require('node:crypto')
const { test, assert } = require('../harness.cjs')
const chunkCrypto = require('@/lib/rag/chunkCrypto')
const { keywordScore } = require('@/lib/knowledge/hybridSearch')

const { encryptChunkText, decryptChunkText, isEncryptedText, hashChunkTokens, keywordScoreHashes, tokenize } =
  chunkCrypto

test('chunkCrypto: encrypt then decrypt returns the original text', () => {
  const texts = [
    'The refund window is seven days.',
    'Line one\nLine two: with colons: and more: text',
    'Urdu text: سلام دنیا — and emoji 🎉 and "quotes"',
    'x'.repeat(2000),
  ]
  for (const text of texts) {
    const cipher = encryptChunkText(text)
    assert.notStrictEqual(cipher, text, 'ciphertext must differ from plaintext')
    assert.strictEqual(isEncryptedText(cipher), true, 'v2 output must be detected as ciphertext')
    assert.strictEqual(decryptChunkText(cipher), text, 'decrypt must return the original text')
  }
})

test('chunkCrypto: isEncryptedText is strict — plaintext never matches', () => {
  const plaintexts = [
    '',
    'hello world',
    'a:b:c',
    'v2:not-hex',
    'v2:ab:cd',
    'The refund window is seven days.',
    'iv:authTag:ciphertext',
    'aa:bb:cc:dd',
  ]
  for (const value of plaintexts) {
    assert.strictEqual(isEncryptedText(value), false, JSON.stringify(value) + ' must not count as ciphertext')
    assert.strictEqual(decryptChunkText(value), value, 'plaintext must pass through decrypt unchanged')
  }
  assert.strictEqual(isEncryptedText(null), false, 'null is not ciphertext')
  assert.strictEqual(isEncryptedText(42), false, 'a number is not ciphertext')
})

test('chunkCrypto: a legacy v1 payload is rejected, never decrypted', () => {
  const key = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
  const derived = nodeCrypto.createHash('sha256').update(key).digest()
  const iv = nodeCrypto.randomBytes(12)
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', derived, iv)
  const plaintext = 'Legacy row, encrypted before v2 existed.'
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const payload = [iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':')
  assert.strictEqual(isEncryptedText(payload), true, 'v1 payload must still be detected as ciphertext, never served as text')
  // The v1 read path was removed from crypto.ts (five-gaps fix, Item 1):
  // v1 key material converts with scripts/migrate-v1-to-v2.mjs. Chunk text
  // was never v1-encrypted (it was plaintext before docs-encryption), so
  // no v1 chunk row can exist — a v1-shaped value here must fail loudly.
  assert.throws(() => decryptChunkText(payload), 'v1 payload must throw — v1 read path removed')
})

test('chunkCrypto: a tampered ciphertext throws, never returns ciphertext as text', () => {
  const cipher = encryptChunkText('Tamper-evident content.')
  const last = cipher[cipher.length - 1]
  const flipped = last === '0' ? '1' : '0'
  const tampered = cipher.slice(0, -1) + flipped
  assert.strictEqual(isEncryptedText(tampered), true, 'tampered value still looks like ciphertext')
  assert.throws(() => decryptChunkText(tampered), 'authentication failure must throw')
})

test('chunkCrypto: token-hash scores equal plaintext keyword scores', () => {
  const pairs = [
    ['refund window', 'The refund window is seven days.'],
    ['refund policy', 'The refund window is seven days.'],
    ['nothing matches here', 'The refund window is seven days.'],
    ['shipping cost delivery', 'Shipping costs five dollars and delivery takes three days.'],
    ['the and of', 'The refund window is seven days.'],
  ]
  for (const [query, chunk] of pairs) {
    const tokens = tokenize(query)
    const plain = keywordScore(tokens, chunk)
    const hashed = keywordScoreHashes(tokens, hashChunkTokens(chunk))
    assert.strictEqual(hashed, plain, `hash score must equal plain score for ${JSON.stringify(query)}`)
  }
})

test('chunkCrypto: hashChunkTokens is deterministic, sorted, unique, 64-hex', () => {
  const text = 'The refund window is seven days and the window closes soon.'
  const first = hashChunkTokens(text)
  const second = hashChunkTokens(text)
  assert.deepStrictEqual(first, second, 'hashing must be deterministic')
  assert.deepStrictEqual(first, [...first].sort(), 'hashes must be sorted')
  assert.strictEqual(new Set(first).size, first.length, 'hashes must be unique')
  for (const hash of first) {
    assert.match(hash, /^[0-9a-f]{64}$/, 'each token hash must be 64 hex chars')
  }
  // 'the' is a stopword, 'window' appears twice but hashes once.
  const tokens = tokenize(text)
  assert.strictEqual(tokens.includes('the'), false, 'stopwords must be excluded')
  assert.strictEqual(tokens.filter((t) => t === 'window').length, 1, 'tokens must be deduplicated')
  assert.strictEqual(first.length, tokens.length, 'one hash per distinct token')
})

test('chunkCrypto: decrypt cache holds one entry per ciphertext', () => {
  chunkCrypto.__clearDecryptCache()
  const a = encryptChunkText('Cache test one.')
  const b = encryptChunkText('Cache test two.')
  assert.strictEqual(decryptChunkText(a), 'Cache test one.')
  assert.strictEqual(chunkCrypto.__decryptCacheSize(), 1, 'first decrypt must add one cache entry')
  assert.strictEqual(decryptChunkText(a), 'Cache test one.')
  assert.strictEqual(chunkCrypto.__decryptCacheSize(), 1, 'second decrypt of the same ciphertext must not grow the cache')
  assert.strictEqual(decryptChunkText(b), 'Cache test two.')
  assert.strictEqual(chunkCrypto.__decryptCacheSize(), 2, 'a different ciphertext must add one entry')
  chunkCrypto.__clearDecryptCache()
})

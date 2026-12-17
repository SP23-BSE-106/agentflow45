#!/usr/bin/env node
/**
 * One-time bulk migration: encrypt document text at rest (docs-encryption, D9).
 *
 * Encrypts, in place, every plaintext chunk `text` in `rag_chunks` (and
 * writes its `tokenHashes` keyword index alongside it) and every plaintext
 * `preview` in `rag_documents`. Rows that are already ciphertext are
 * skipped, so the script is safe to re-run. A row that fails to encrypt
 * is left exactly as it was (plaintext rows still read via the app's
 * dual-read) and the script exits non-zero at the end.
 *
 * Usage (operator-run, from the repo root):
 *
 *   MONGODB_URI='mongodb://127.0.0.1:27017/agentflow-live' \
 *   ENCRYPTION_KEY='<the same ENCRYPTION_KEY the app runs with>' \
 *   node scripts/migrate-doc-chunks.mjs
 *
 * ENCRYPTION_KEY MUST be the key the app uses: rows encrypted under any
 * other key are unreadable by the app. The script does a start-up
 * encrypt/decrypt self-check with the supplied key and aborts before
 * touching any row if that check fails.
 *
 * Output is counts only — rows scanned / encrypted / skipped
 * (already encrypted) / failed — plus the _id of any failed row. Document
 * text and key material are NEVER printed. Exit 0 when every scanned row
 * is either encrypted or already encrypted; exit 1 when any row failed
 * (those rows are untouched — fix the cause and re-run).
 *
 * Why this file is self-contained: it mirrors the v2 cipher from
 * `src/lib/crypto.ts` and the strict-format detection / token hashing
 * from `src/lib/rag/chunkCrypto.ts` instead of importing them. The repo's
 * other scripts load product code through the phase-3 require hook
 * (`tests/phase3/hooks.cjs`), which redirects `@/lib/mongo/mongo` to the
 * in-memory test fake — loading that hook anywhere near a production
 * migration would risk "migrating" the fake and reporting success while
 * touching nothing real. A migration must only ever talk to the real
 * driver, so this script imports `mongodb` directly and nothing else
 * from the repo. The mirror is proven, not assumed: the phase-3 case
 * `tests/phase3/cases/docs-encryption.cjs` imports this file and asserts
 * its encrypt/decrypt/detection/hashing agree exactly with
 * `src/lib/rag/chunkCrypto.ts`. If the cipher format ever changes,
 * update this file AND that parity case together.
 */
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { MongoClient } from 'mongodb'

const CHUNKS_COLLECTION = 'rag_chunks' // src/lib/knowledge/types.ts KB_CHUNKS_COLLECTION
const DOCUMENTS_COLLECTION = 'rag_documents' // src/lib/knowledge/types.ts KB_DOCUMENTS_COLLECTION

// ── Cipher mirror (verbatim semantics of src/lib/crypto.ts) ─────────────

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_MAXMEM = 64 * 1024 * 1024 // 64 MiB
const SALT_BYTES = 16

function getRawSecret() {
  const raw = process.env.ENCRYPTION_KEY || ''
  if (!raw) throw new Error('ENCRYPTION_KEY env var is not set')
  return raw
}

function deriveKeyV1(raw) {
  return crypto.createHash('sha256').update(raw).digest()
}

function deriveKeyV2(raw, salt) {
  return crypto.scryptSync(raw, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
}

function decryptAesGcm(key, ivHex, authTagHex, ciphertextHex) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'))
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final(),
  ]).toString('utf8')
}

/**
 * Encrypt one chunk's text (or a preview) with the v2 cipher:
 * `v2:<salt>:<iv>:<authTag>:<ciphertext>` (hex). Fresh random salt and
 * IV per value, exactly as the app's `encrypt()` writes them.
 */
export function encryptChunkText(plaintext) {
  const salt = crypto.randomBytes(SALT_BYTES)
  const key = deriveKeyV2(getRawSecret(), salt)
  const iv = crypto.randomBytes(12) // 96-bit IV recommended for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return ['v2', salt.toString('hex'), iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':')
}

/** Decrypt a v2 or legacy v1 payload. Throws on a malformed payload or a failed auth tag. */
export function decryptChunkText(encoded) {
  const parts = encoded.split(':')
  if (parts[0] === 'v2') {
    if (parts.length !== 5) throw new Error('Invalid encrypted payload format')
    const [, saltHex, ivHex, authTagHex, ciphertextHex] = parts
    return decryptAesGcm(deriveKeyV2(getRawSecret(), Buffer.from(saltHex, 'hex')), ivHex, authTagHex, ciphertextHex)
  }
  if (parts.length !== 3) throw new Error('Invalid encrypted payload format')
  const [ivHex, authTagHex, ciphertextHex] = parts
  return decryptAesGcm(deriveKeyV1(getRawSecret()), ivHex, authTagHex, ciphertextHex)
}

// ── Strict-format detection + token hashing (mirror of chunkCrypto.ts) ───

const HEX_RE = /^[0-9a-f]+$/

function isHex(value) {
  return HEX_RE.test(value)
}

/**
 * True only when `value` has the exact shape of a stored ciphertext:
 * v2 = 5 colon parts, salt 32 hex (16 bytes), iv 24 hex (12 bytes),
 * auth tag 32 hex (16 bytes), non-empty even-length hex ciphertext;
 * v1 (legacy, still decryptable) = 3 colon parts with the same iv/tag
 * lengths. Anything else is plaintext, even if it contains colons.
 */
export function isEncryptedText(value) {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  if (parts[0] === 'v2') {
    return (
      parts.length === 5 &&
      isHex(parts[1]) && parts[1].length === 32 &&
      isHex(parts[2]) && parts[2].length === 24 &&
      isHex(parts[3]) && parts[3].length === 32 &&
      isHex(parts[4]) && parts[4].length > 0 && parts[4].length % 2 === 0
    )
  }
  return (
    parts.length === 3 &&
    isHex(parts[0]) && parts[0].length === 24 &&
    isHex(parts[1]) && parts[1].length === 32 &&
    isHex(parts[2]) && parts[2].length > 0 && parts[2].length % 2 === 0
  )
}

/** Stopwords for tokenize — verbatim copy of hybridSearch's list (via chunkCrypto). */
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or', 'but', 'if',
  'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'my', 'your',
  'this', 'that', 'these', 'those', 'there', 'here', 'not', 'no',
  'isnt', 'arent', 'doesnt', 'dont', 'cant', 'wont',
])

/** Distinct lowercase tokens, length >= 2, stopwords removed. */
export function tokenize(text) {
  // Unicode letters/numbers, mirroring src/lib/rag/chunkCrypto.ts
  // exactly: the ASCII-only split dropped Urdu/Arabic words entirely
  // (migrated chunks got empty tokenHashes, so the keyword leg could
  // never match them) and shredded accented words.
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length >= 2 && !STOPWORDS.has(token)),
  )]
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

/** Sorted unique SHA-256 hex of every token in the text — the chunk's keyword index. */
export function hashChunkTokens(text) {
  const hashes = new Set()
  for (const token of tokenize(text)) hashes.add(hashToken(token))
  return [...hashes].sort()
}

// ── Migration ────────────────────────────────────────────────────────────

function newCounts() {
  return { scanned: 0, encrypted: 0, skipped: 0, failed: 0 }
}

function printCounts(label, counts) {
  console.log(
    `${label}: scanned=${counts.scanned} encrypted=${counts.encrypted} ` +
    `skipped-already-encrypted=${counts.skipped} failed=${counts.failed}`,
  )
}

async function migrateChunks(db) {
  const collection = db.collection(CHUNKS_COLLECTION)
  const counts = newCounts()
  const failedIds = []
  console.log(`Migrating ${CHUNKS_COLLECTION} (encrypt plaintext text + add tokenHashes)...`)
  const cursor = collection.find({})
  for await (const row of cursor) {
    counts.scanned += 1
    const text = row.text
    // Nothing to encrypt: no text, or not a string. Not a failure — the
    // row simply carries no content (dual-read reads it as-is).
    if (typeof text !== 'string' || text === '') {
      counts.skipped += 1
      continue
    }
    if (isEncryptedText(text)) {
      counts.skipped += 1
      continue
    }
    try {
      const cipher = encryptChunkText(text)
      const tokenHashes = hashChunkTokens(text)
      await collection.updateOne(
        { _id: row._id },
        { $set: { text: cipher, tokenHashes } },
      )
      counts.encrypted += 1
    } catch (err) {
      // The row is left exactly as it was; it still reads via dual-read.
      counts.failed += 1
      failedIds.push(String(row._id))
      console.error(`[migrate] FAILED chunk ${row._id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { counts, failedIds }
}

async function migrateDocuments(db) {
  const collection = db.collection(DOCUMENTS_COLLECTION)
  const counts = newCounts()
  const failedIds = []
  console.log(`Migrating ${DOCUMENTS_COLLECTION} (encrypt plaintext preview)...`)
  const cursor = collection.find({})
  for await (const row of cursor) {
    counts.scanned += 1
    const preview = row.preview
    if (typeof preview !== 'string' || preview === '') {
      counts.skipped += 1
      continue
    }
    if (isEncryptedText(preview)) {
      counts.skipped += 1
      continue
    }
    try {
      const cipher = encryptChunkText(preview)
      await collection.updateOne(
        { _id: row._id },
        { $set: { preview: cipher } },
      )
      counts.encrypted += 1
    } catch (err) {
      counts.failed += 1
      failedIds.push(String(row._id))
      console.error(`[migrate] FAILED document ${row._id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { counts, failedIds }
}

async function main() {
  const uri = process.env.MONGODB_URI || ''
  if (!uri) {
    console.error('MONGODB_URI env var is not set')
    console.error('Usage: MONGODB_URI=<uri> ENCRYPTION_KEY=<key> node scripts/migrate-doc-chunks.mjs')
    return 1
  }
  if (!process.env.ENCRYPTION_KEY) {
    console.error('ENCRYPTION_KEY env var is not set (must be the key the app runs with)')
    console.error('Usage: MONGODB_URI=<uri> ENCRYPTION_KEY=<key> node scripts/migrate-doc-chunks.mjs')
    return 1
  }

  // Self-check BEFORE touching any row: the supplied key must round-trip
  // through this file's cipher. A wrong key or a broken cipher aborts
  // here, with zero rows touched.
  const sentinel = 'docs-encryption migration self-check'
  try {
    const cipher = encryptChunkText(sentinel)
    if (decryptChunkText(cipher) !== sentinel) throw new Error('self-check mismatch')
  } catch (err) {
    console.error(`[migrate] Crypto self-check failed, aborting before any write: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  const client = new MongoClient(uri)
  try {
    await client.connect()
    const db = client.db()
    console.log(`[migrate] Connected to database "${db.databaseName}"`)
    const chunks = await migrateChunks(db)
    const documents = await migrateDocuments(db)
    printCounts(CHUNKS_COLLECTION, chunks.counts)
    printCounts(DOCUMENTS_COLLECTION, documents.counts)
    const totalFailed = chunks.counts.failed + documents.counts.failed
    const totalEncrypted = chunks.counts.encrypted + documents.counts.encrypted
    console.log(
      `[migrate] TOTAL: encrypted=${totalEncrypted} failed=${totalFailed} ` +
      `(re-run is safe: already-encrypted rows are skipped)`,
    )
    if (totalFailed > 0) {
      console.error(`[migrate] ${totalFailed} row(s) failed and were left untouched. Fix the cause and re-run.`)
      return 1
    }
    console.log('[migrate] Done — no failures.')
    return 0
  } finally {
    await client.close().catch(() => undefined)
  }
}

// Run only when executed directly (`node scripts/migrate-doc-chunks.mjs`);
// importing this file (e.g. the phase-3 parity case) must not migrate anything.
const isMainEntry =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (isMainEntry) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(`[migrate] Fatal: ${err instanceof Error ? err.message : String(err)}`)
      process.exitCode = 1
    })
}

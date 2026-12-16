#!/usr/bin/env node
/**
 * Bulk-migrate legacy v1 encrypted key material to v2 (five-gaps fix, Item 1).
 *
 * Background: before AF-018, src/lib/crypto.ts encrypted with a single
 * SHA-256 of the secret (v1 format `iv:authTag:ciphertext`). AF-018 moved
 * encryption to scrypt (v2, `v2:<salt>:<iv>:<authTag>:<ciphertext>`), but
 * old rows stayed v1 until their next save. The v1 reader has now been
 * removed from the app, so v1 rows MUST be converted before deploying
 * code without it — see docs/v1-migration.md.
 *
 * What it does: scans the three collections that hold encrypted key
 * material and re-encrypts every v1 payload as v2, in place, one field:
 *   - credentials.data        (encrypted JSON of stored credential fields)
 *   - agents.userApiKey       (encrypted per-agent LLM key)
 *   - api_keys.encryptedKey   (encrypted stored provider key)
 *
 * Safety rules (this script never deletes or destroys data):
 * - A row is only overwritten after its v1 value decrypts successfully
 *   AND the new v2 value round-trips in memory. Anything else is left
 *   exactly as it was and reported as failed, with its _id printed.
 * - v2 values, nulls, and non-string values are skipped, never rewritten.
 * - Failures are reported per collection and make the exit code 1; they
 *   are never swallowed. Re-running the script is safe (idempotent):
 *   already-converted rows are skipped on the next run.
 * - No payload value is ever printed. Only counts and the _ids of failed
 *   rows appear in the output.
 *
 * Usage (run from the repo root):
 *   ENCRYPTION_KEY=... MONGODB_URI=mongodb://127.0.0.1:27017/agentflow-live \
 *     node scripts/migrate-v1-to-v2.mjs [--dry-run] [--db <name>] [--uri <uri>]
 *
 * - ENCRYPTION_KEY is required. If the deployment ever ran with the old
 *   JWT_SECRET fallback (ENCRYPTION_KEY unset), set ENCRYPTION_KEY to the
 *   old JWT_SECRET value first — v1 rows decrypt under it.
 * - MONGODB_URI defaults to mongodb://127.0.0.1:27017/agentflow-live; the
 *   database may also be given with --db. A .env.local in the working
 *   directory is read for these two variables only (env vars win).
 * - --dry-run reports what would change without writing anything.
 *
 * This script is intentionally self-contained: it carries its own one-off
 * v1 reader (SHA-256 + AES-256-GCM) instead of importing src/lib/crypto,
 * which no longer contains any v1 code and is TypeScript (not directly
 * runnable by node). After every deployment has migrated, this script is
 * the only place a v1 reader exists; delete it once no v1 rows can remain.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MongoClient } from 'mongodb'

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_MAXMEM = 64 * 1024 * 1024 // 64 MiB
const SALT_BYTES = 16

/** The three (collection, field) pairs that hold encrypted key material. */
export const MIGRATION_TARGETS = [
  { collection: 'credentials', field: 'data' },
  { collection: 'agents', field: 'userApiKey' },
  { collection: 'api_keys', field: 'encryptedKey' },
]

function deriveKeyV1(rawSecret) {
  return crypto.createHash('sha256').update(rawSecret).digest()
}

function deriveKeyV2(rawSecret, salt) {
  return crypto.scryptSync(rawSecret, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
}

function decryptAesGcm(key, ivHex, authTagHex, ciphertextHex) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivHex, 'hex'),
  )
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'))
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final(),
  ])
  return decrypted.toString('utf8')
}

function encryptV2(plaintext, rawSecret) {
  const salt = crypto.randomBytes(SALT_BYTES)
  const key = deriveKeyV2(rawSecret, salt)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [
    'v2',
    salt.toString('hex'),
    iv.toString('hex'),
    cipher.getAuthTag().toString('hex'),
    encrypted.toString('hex'),
  ].join(':')
}

function decryptV2(encoded, rawSecret) {
  const parts = encoded.split(':')
  if (parts[0] !== 'v2' || parts.length !== 5) {
    throw new Error('Invalid encrypted payload format')
  }
  const [, saltHex, ivHex, authTagHex, ciphertextHex] = parts
  return decryptAesGcm(
    deriveKeyV2(rawSecret, Buffer.from(saltHex, 'hex')),
    ivHex,
    authTagHex,
    ciphertextHex,
  )
}

/** True when `value` is a legacy v1 payload (`iv:authTag:ciphertext`). */
export function isV1Ciphertext(value) {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  return parts[0] !== 'v2' && parts.length === 3
}

/** True when `value` is a v2 payload (`v2:<salt>:<iv>:<authTag>:<ciphertext>`). */
export function isV2Ciphertext(value) {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  return parts[0] === 'v2' && parts.length === 5
}

/**
 * Convert one stored value from v1 to v2. Pure function (no DB, no env),
 * so the phase3 suite can exercise it on fixtures.
 *
 * Returns one of:
 * - { status: 'converted', value } — v1 decrypted, re-encrypted as v2,
 *   and the new value verified by an in-memory v2 round-trip.
 * - { status: 'already-v2', value } — already v2; returned unchanged.
 * - { status: 'skipped', value } — not a payload (null, non-string,
 *   empty); nothing to do.
 * - { status: 'failed', error } — looks like an encrypted payload but
 *   cannot be decrypted (wrong key, tampered, or malformed). The caller
 *   must leave the stored row untouched and report the failure.
 */
export function migrateValue(value, rawSecret) {
  if (typeof value !== 'string' || value === '') {
    return { status: 'skipped', value }
  }
  if (isV2Ciphertext(value)) {
    return { status: 'already-v2', value }
  }
  if (!isV1Ciphertext(value)) {
    return { status: 'failed', error: 'not a v1 or v2 payload' }
  }
  try {
    const [ivHex, authTagHex, ciphertextHex] = value.split(':')
    const plaintext = decryptAesGcm(deriveKeyV1(rawSecret), ivHex, authTagHex, ciphertextHex)
    const migrated = encryptV2(plaintext, rawSecret)
    // Verify the new value before anyone writes it: it must decrypt back
    // to exactly the plaintext the v1 row held.
    if (decryptV2(migrated, rawSecret) !== plaintext) {
      return { status: 'failed', error: 'v2 round-trip verification failed' }
    }
    return { status: 'converted', value: migrated }
  } catch (err) {
    return { status: 'failed', error: err && err.message ? err.message : String(err) }
  }
}

/**
 * Migrate every document of one collection. Returns counts and the _ids
 * of rows that failed (never their values). Writes only happen when
 * `dryRun` is false and only for rows whose conversion succeeded.
 */
export async function migrateCollection(db, { collection, field }, rawSecret, dryRun) {
  const counts = { scanned: 0, converted: 0, alreadyV2: 0, skipped: 0, failed: 0 }
  const failedIds = []
  const cursor = db
    .collection(collection)
    .find({ [field]: { $exists: true } }, { projection: { [field]: 1 } })
  for await (const doc of cursor) {
    counts.scanned += 1
    const result = migrateValue(doc[field], rawSecret)
    if (result.status === 'converted') {
      counts.converted += 1
      if (!dryRun) {
        await db
          .collection(collection)
          .updateOne({ _id: doc._id }, { $set: { [field]: result.value } })
      }
    } else if (result.status === 'already-v2') {
      counts.alreadyV2 += 1
    } else if (result.status === 'skipped') {
      counts.skipped += 1
    } else {
      counts.failed += 1
      failedIds.push(String(doc._id))
    }
  }
  return { ...counts, failedIds }
}

/** Read MONGODB_URI / ENCRYPTION_KEY from a .env.local in cwd (env wins). */
function loadDotEnvLocal() {
  const file = path.join(process.cwd(), '.env.local')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return
  }
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*(MONGODB_URI|ENCRYPTION_KEY)\s*=\s*(.*)\s*$/)
    if (!match) continue
    const [, key, raw] = match
    if (process.env[key]) continue
    let value = raw.trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    process.env[key] = value
  }
}

function parseArgs(argv) {
  const opts = { dryRun: false, db: null, uri: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--db') opts.db = argv[(i += 1)]
    else if (arg === '--uri') opts.uri = argv[(i += 1)]
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/migrate-v1-to-v2.mjs [--dry-run] [--db <name>] [--uri <uri>]\n' +
          '  ENCRYPTION_KEY (required) and MONGODB_URI (default mongodb://127.0.0.1:27017/agentflow-live)\n' +
          '  come from the environment or .env.local. --dry-run reports without writing.',
      )
      process.exit(0)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (opts.db === undefined || opts.uri === undefined) {
    throw new Error('missing value for --db / --uri')
  }
  return opts
}

async function main() {
  loadDotEnvLocal()
  const opts = parseArgs(process.argv.slice(2))
  const rawSecret = process.env.ENCRYPTION_KEY || ''
  if (!rawSecret) {
    console.error('ENCRYPTION_KEY env var is not set')
    process.exitCode = 2
    return
  }
  const uri = opts.uri || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/agentflow-live'
  const client = new MongoClient(uri)
  await client.connect()
  try {
    const db = opts.db ? client.db(opts.db) : client.db()
    console.log(`v1 -> v2 migration${opts.dryRun ? ' (dry run, no writes)' : ''}`)
    console.log(`database: ${db.databaseName}`)
    let totalFailed = 0
    let totalConverted = 0
    for (const target of MIGRATION_TARGETS) {
      const result = await migrateCollection(db, target, rawSecret, opts.dryRun)
      totalFailed += result.failed
      totalConverted += result.converted
      console.log(
        `${target.collection}.${target.field}: ` +
          `scanned=${result.scanned} converted=${result.converted} ` +
          `already-v2=${result.alreadyV2} skipped=${result.skipped} failed=${result.failed}`,
      )
      for (const id of result.failedIds) {
        console.log(`  FAILED (left untouched): ${target.collection} _id=${id}`)
      }
    }
    console.log(
      `total: converted=${totalConverted} failed=${totalFailed}` +
        (opts.dryRun ? ' (dry run — nothing was written)' : ''),
    )
    if (totalFailed > 0) {
      console.log(
        'Some rows could not be decrypted. They were left untouched. ' +
          'Re-run with the correct ENCRYPTION_KEY (for deployments that ran ' +
          'with the old JWT_SECRET fallback, set ENCRYPTION_KEY to the old ' +
          'JWT_SECRET value) — or inspect the failed rows manually.',
      )
      process.exitCode = 1
    }
  } finally {
    await client.close()
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch((err) => {
    console.error(`migration failed: ${err && err.message ? err.message : err}`)
    process.exitCode = 2
  })
}

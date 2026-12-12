/**
 * AES-256-GCM symmetric encryption / decryption utility.
 * Used to encrypt user-supplied LLM API keys before storing them in MongoDB.
 *
 * Key derivation (AF-018):
 * - v2 (current, the only format encrypt() writes and decrypt() reads):
 *   scrypt(ENCRYPTION_KEY, salt, 32, { N: 16384, r: 8, p: 1,
 *   maxmem: 64 MiB }) with a fresh 16-byte random salt per encryption,
 *   stored in the payload. Format (hex, colon-joined):
 *   `v2:<salt>:<iv>:<authTag>:<ciphertext>`
 *
 * Legacy v1 REMOVED (five-gaps fix, Item 1): v1 was a single SHA-256 of
 * the secret (`iv:authTag:ciphertext`). decrypt() no longer reads it and
 * this module contains no v1 code at all. Rows encrypted before AF-018
 * must be converted first — see docs/v1-migration.md and run
 * `node scripts/migrate-v1-to-v2.mjs` BEFORE deploying this version on a
 * deployment that ever stored keys before AF-018. The migration script is
 * self-contained (it carries its own one-off v1 reader) so no v1 code
 * remains in the application source.
 *
 * If this deployment ever ran with ENCRYPTION_KEY unset (the old
 * JWT_SECRET fallback), set ENCRYPTION_KEY to the old JWT_SECRET value
 * before running the migration — v1 rows decrypt under it. After that,
 * rotate JWT_SECRET.
 *
 * No JWT_SECRET fallback: ENCRYPTION_KEY is required. A JWT-secret
 * compromise must not decrypt stored credentials or BYOK keys.
 *
 * The env var is read at call time, not at module load: several modules
 * import this file at startup (nodeRunner, credentials store), so a
 * load-time read would freeze an empty key whenever the var is set after
 * the first import — the phase0 P0-4 block sets it inside main() and
 * encrypts afterwards, which broke the moment nodeRunner started
 * importing the credentials store.
 */

import crypto from 'crypto'

/** scrypt parameters for v2 derivation (stated here and in the AF-018 report). */
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_MAXMEM = 64 * 1024 * 1024 // 64 MiB
const SALT_BYTES = 16

function getRawSecret(): string {
  const raw = process.env.ENCRYPTION_KEY || ''
  if (!raw) {
    throw new Error('ENCRYPTION_KEY env var is not set')
  }
  return raw
}

/** Current v2 derivation: scrypt with the per-value salt stored in the payload. */
function deriveKeyV2(raw: string, salt: Buffer): Buffer {
  return crypto.scryptSync(raw, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
}

function decryptAesGcm(key: Buffer, ivHex: string, authTagHex: string, ciphertextHex: string): string {
  const iv = Buffer.from(ivHex, 'hex')
  const authTag = Buffer.from(authTagHex, 'hex')
  const ciphertext = Buffer.from(ciphertextHex, 'hex')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString('utf8')
}

/**
 * Encrypts `plaintext` with AES-256-GCM under a fresh scrypt-derived key.
 * Returns `v2:<salt>:<iv>:<authTag>:<ciphertext>` (hex).
 */
export function encrypt(plaintext: string): string {
  const salt = crypto.randomBytes(SALT_BYTES)
  const key = deriveKeyV2(getRawSecret(), salt)
  const iv = crypto.randomBytes(12) // 96-bit IV recommended for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ])
  const authTag = cipher.getAuthTag()

  return ['v2', salt.toString('hex'), iv.toString('hex'), authTag.toString('hex'), encrypted.toString('hex')].join(':')
}

/**
 * Decrypts a payload produced by `encrypt()` (v2 only). Throws on a
 * malformed payload, on a legacy v1 payload, or on a failed
 * authentication tag. v1 payloads must be migrated first — see
 * docs/v1-migration.md.
 */
export function decrypt(encoded: string): string {
  const parts = encoded.split(':')
  if (parts[0] !== 'v2' || parts.length !== 5) {
    throw new Error('Invalid encrypted payload format')
  }
  const [, saltHex, ivHex, authTagHex, ciphertextHex] = parts
  const key = deriveKeyV2(getRawSecret(), Buffer.from(saltHex, 'hex'))
  return decryptAesGcm(key, ivHex, authTagHex, ciphertextHex)
}

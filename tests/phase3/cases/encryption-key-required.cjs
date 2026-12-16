/**
 * Five-gaps Item 2 — JWT_SECRET fallback (VERIFICATION ONLY, no code change).
 *
 * Already-fixed claim under test: ENCRYPTION_KEY is required for encryption
 * and there is NO JWT_SECRET fallback. Evidence pinned here:
 *
 * - src/lib/crypto.ts getRawSecret() (lines 43-49) reads ONLY
 *   process.env.ENCRYPTION_KEY and throws 'ENCRYPTION_KEY env var is not
 *   set' when it is empty. The only JWT_SECRET mentions in crypto.ts are
 *   in the header comment (lines 19, 21, 23) — no code reference.
 *   Recorded grep (run 2026-12-03 from the repo root):
 *     $ grep -n "JWT_SECRET" src/lib/crypto.ts
 *     19: * JWT_SECRET fallback), set ENCRYPTION_KEY to the old JWT_SECRET value
 *     21: * re-encrypts them as v2. After that, rotate JWT_SECRET.
 *     23: * No JWT_SECRET fallback: ENCRYPTION_KEY is required. A JWT-secret
 *     $ grep -n "JWT_SECRET" src/lib/crypto.ts | grep -vE '^[0-9]+:\s*\*'
 *     (no output, exit 1 — zero JWT_SECRET references outside comments)
 * - src/lib/auth/jwt.ts uses JWT_SECRET ONLY for session signing /
 *   verification (recorded 2026-12-03):
 *     line 15  const JWT_SECRET = process.env.JWT_SECRET   (read once)
 *     line 53  signJwt guard: throw when unset
 *     line 73  signJwt: crypto.createHmac('sha256', JWT_SECRET) — sign
 *     line 80  verifyJwt guard: throw when unset
 *     line 84  verifyJwt: crypto.createHmac('sha256', JWT_SECRET) — verify
 *   No encrypt/decrypt/ENCRYPTION_KEY reference anywhere in jwt.ts.
 *
 * What is covered:
 * (a) encrypt() and decrypt() throw with ENCRYPTION_KEY unset, and work
 *     with it set.
 * (b) setting JWT_SECRET alone does NOT make encryption work — encrypt()
 *     still throws with ENCRYPTION_KEY unset — and a ciphertext produced
 *     under ENCRYPTION_KEY does not decrypt under the JWT_SECRET value,
 *     proving no fallback path exists. A static assertion that no
 *     JWT_SECRET reference exists in src/lib/crypto.ts outside comments
 *     pins the same fact at the source level.
 * (c) jwt.ts confines JWT_SECRET to session HMAC signing/verification.
 *
 * These are UNIT tests through the phase-3 require hook (no live server,
 * no live provider, no real secrets). crypto.ts reads its secret at call
 * time, so each test sets the env explicitly and restores it afterwards.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/encryption-key-required.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/encryption-key-required.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('node:fs')
const path = require('node:path')

const { test, assert, run } = require('../harness.cjs')
const { encrypt, decrypt } = require('@/lib/crypto')

const CRYPTO_SRC = path.join(__dirname, '..', '..', '..', 'src', 'lib', 'crypto.ts')
const JWT_SRC = path.join(__dirname, '..', '..', '..', 'src', 'lib', 'auth', 'jwt.ts')

/** Run `fn` with ENCRYPTION_KEY / JWT_SECRET set exactly as given, restoring afterwards. */
function withEnv(encryptionKey, jwtSecret, fn) {
  const prevEncryptionKey = process.env.ENCRYPTION_KEY
  const prevJwtSecret = process.env.JWT_SECRET
  try {
    if (encryptionKey === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = encryptionKey
    if (jwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = jwtSecret
    return fn()
  } finally {
    if (prevEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = prevEncryptionKey
    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = prevJwtSecret
  }
}

/** Lines of `src` that are code (not `*`-prefixed block-comment lines). */
function codeLines(src) {
  return src
    .split('\n')
    .filter((line) => !/^\s*\*/.test(line) && !/^\s*\/\//.test(line))
}

// ── (a) ENCRYPTION_KEY required ───────────────────────────────────────────

test('encryption-key-required: encrypt throws with ENCRYPTION_KEY unset', () => {
  withEnv(undefined, undefined, () => {
    assert.throws(() => encrypt('test-key-value'), /ENCRYPTION_KEY env var is not set/)
  })
})

test('encryption-key-required: decrypt throws with ENCRYPTION_KEY unset', () => {
  const payload = withEnv('phase3-test-encryption-key', undefined, () => encrypt('test-key-value'))
  withEnv(undefined, undefined, () => {
    assert.throws(() => decrypt(payload), /ENCRYPTION_KEY env var is not set/)
  })
})

test('encryption-key-required: encrypt/decrypt round-trip works with ENCRYPTION_KEY set', () => {
  withEnv('phase3-test-encryption-key', undefined, () => {
    const payload = encrypt('test-key-value')
    assert.ok(payload.startsWith('v2:'), 'v2 format')
    assert.equal(decrypt(payload), 'test-key-value', 'round-trip')
  })
})

// ── (b) JWT_SECRET alone is NOT a fallback ────────────────────────────────

test('encryption-key-required: JWT_SECRET alone does NOT make encryption work', () => {
  withEnv(undefined, 'phase3-test-jwt-secret', () => {
    assert.throws(() => encrypt('test-key-value'), /ENCRYPTION_KEY env var is not set/)
    assert.throws(() => decrypt('v2:aa:bb:cc:dd'), /ENCRYPTION_KEY env var is not set/)
  })
})

test('encryption-key-required: ciphertext is keyed by ENCRYPTION_KEY, not JWT_SECRET', () => {
  // Encrypt under ENCRYPTION_KEY=A while JWT_SECRET=B is also set.
  const payload = withEnv('phase3-test-encryption-key', 'phase3-test-jwt-secret', () =>
    encrypt('test-key-value'),
  )
  // Changing JWT_SECRET afterwards must not affect decryption …
  withEnv('phase3-test-encryption-key', 'a-different-jwt-secret', () => {
    assert.equal(decrypt(payload), 'test-key-value', 'decrypt ignores JWT_SECRET')
  })
  // … and the JWT_SECRET value must NOT decrypt it (no fallback key).
  withEnv('phase3-test-jwt-secret', 'phase3-test-jwt-secret', () => {
    assert.throws(() => decrypt(payload), undefined, 'JWT_SECRET value cannot decrypt')
  })
})

test('encryption-key-required: no JWT_SECRET reference in crypto.ts outside comments', () => {
  const src = fs.readFileSync(CRYPTO_SRC, 'utf8')
  // Recorded grep: grep -n "JWT_SECRET" src/lib/crypto.ts shows only
  // lines 19, 21, 23 — all inside the header comment. The assertion
  // below is the same check, enforced: strip comment lines, none remain.
  const code = codeLines(src).join('\n')
  assert.equal(
    code.includes('JWT_SECRET'),
    false,
    'crypto.ts code (non-comment lines) must not mention JWT_SECRET',
  )
  assert.ok(
    src.includes('No JWT_SECRET fallback: ENCRYPTION_KEY is required.'),
    'header comment states the no-fallback rule',
  )
  // getRawSecret() reads exactly one env var, and it is ENCRYPTION_KEY.
  const envReads = [...code.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1])
  assert.deepEqual(envReads, ['ENCRYPTION_KEY'], 'crypto.ts reads only ENCRYPTION_KEY')
})

// ── (c) JWT_SECRET is session-only in jwt.ts ──────────────────────────────

test('encryption-key-required: jwt.ts uses JWT_SECRET only for session signing/verification', () => {
  const src = fs.readFileSync(JWT_SRC, 'utf8')
  const lines = src.split('\n')
  const code = codeLines(src).join('\n')
  assert.equal(code.includes('ENCRYPTION_KEY'), false, 'jwt.ts never touches ENCRYPTION_KEY')
  assert.equal(code.includes('encrypt'), false, 'jwt.ts never encrypts')
  assert.equal(code.includes('decrypt'), false, 'jwt.ts never decrypts')
  // Every code line mentioning JWT_SECRET must be the single read, a
  // not-set guard, or an HMAC sign/verify — nothing else.
  // (Recorded 2026-12-03: lines 15 read, 53 sign guard, 73 HMAC sign,
  //  80 verify guard, 84 HMAC verify.)
  const refs = lines
    .map((line, i) => ({ line, no: i + 1 }))
    .filter(({ line }) => line.includes('JWT_SECRET') && !/^\s*\*/.test(line))
  assert.equal(refs.length, 5, 'exactly 5 JWT_SECRET code references in jwt.ts')
  for (const { line, no } of refs) {
    assert.ok(
      /const JWT_SECRET = process\.env\.JWT_SECRET/.test(line) ||
        /if \(!JWT_SECRET\) throw new Error\('JWT_SECRET is not set'\)/.test(line) ||
        /crypto\.createHmac\('sha256', JWT_SECRET\)/.test(line),
      `jwt.ts:${no} is a read, guard, or HMAC use only: ${line.trim()}`,
    )
  }
})

if (require.main === module) {
  run()
}

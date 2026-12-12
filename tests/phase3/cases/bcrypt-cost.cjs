/**
 * Bcrypt cost 10 -> 12 (five-gaps Item 4).
 *
 * Behaviour under test:
 * - signup, reset-password and change-password hash new passwords at
 *   cost 12 (bcrypt.getRounds of the stored hash is 12).
 * - a cost-10 hash still verifies (backwards compat: the cost lives
 *   inside the hash string, so old hashes keep working).
 * - login upgrades a stored cost-10 hash to cost 12 after a successful
 *   compare, and leaves a cost-12 hash untouched.
 * - the login dummy hashes are cost 12 (timing-equivalence compares).
 *
 * NOTE on the login success path: the Phase 3 JWT fake
 * (tests/phase3/fakes/jwt.cjs) exports no signJwt / setSessionToken /
 * SESSION_MAX_AGE, so a successful login POST throws at session minting
 * (TypeError: signJwt is not a function) AFTER the re-hash update has
 * already run. That is a pre-existing harness gap, not a bcrypt issue:
 * the re-hash is asserted on the stored user row, and the test accepts
 * either a 200 response or that exact throw. If the fake ever gains
 * signJwt, the 200 branch is the one taken.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const bcrypt = require('bcryptjs')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const mailerFake = require('../fakes/mailer.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const signup = require('@/app/api/auth/signup/handler')
const forgot = require('@/app/api/auth/forgot-password/handler')
const reset = require('@/app/api/auth/reset-password/handler')
const changePassword = require('@/app/api/auth/change-password/handler')
const login = require('@/app/api/auth/login/handler')

const SRC = path.join(__dirname, '..', '..', '..', 'src', 'app', 'api', 'auth')

function hashCostSites(file) {
  const src = fs.readFileSync(path.join(SRC, file), 'utf8')
  const costs = [...src.matchAll(/bcrypt\.hash\([^,]+,\s*(\d+)\s*\)/g)].map((m) => Number(m[1]))
  return { src, costs }
}

// A login attempt returns { res, body } on a real response, or { error }
// when the handler throws. The re-hash runs before session minting, so
// either outcome still proves the row upgrade.
async function attemptLogin(email, password) {
  try {
    const res = await login.POST(
      req('http://localhost:3000/api/auth/login', { body: { email, password } }),
    )
    return { res, body: await readJson(res) }
  } catch (error) {
    return { error }
  }
}

test('bcrypt: signup stores a cost-12 hash', async () => {
  const db = dbFake.__db
  const res = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'bcrypt-signup@example.com', password: 'Strong1!', fullName: 'Bcrypt Test' },
    }),
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res)))
  const pending = await db.collection('email_verifications').findOne({ email: 'bcrypt-signup@example.com' })
  assert.ok(pending, 'no pending signup record')
  assert.strictEqual(bcrypt.getRounds(pending.passwordHash), 12, `signup hash cost is not 12: ${pending.passwordHash}`)
  assert.ok(await bcrypt.compare('Strong1!', pending.passwordHash), 'signup hash does not verify')
})

test('bcrypt: reset-password stores a cost-12 hash', async () => {
  const db = dbFake.__db
  await db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'bcrypt-reset@example.com',
    passwordHash: await bcrypt.hash('OldPass1!', 10),
  })
  const forgotRes = await forgot.POST(
    req('http://localhost:3000/api/auth/forgot-password', { body: { email: 'bcrypt-reset@example.com' } }),
  )
  assert.strictEqual(forgotRes.status, 200, JSON.stringify(await readJson(forgotRes)))
  const mail = mailerFake.__lastTo('bcrypt-reset@example.com')
  assert.ok(mail, 'no reset mail was sent')
  const match = `${mail.text || ''}\n${mail.html || ''}`.match(/token=([A-Za-z0-9]+)/)
  assert.ok(match, 'no token found in reset mail')
  const res = await reset.POST(
    req('http://localhost:3000/api/auth/reset-password', {
      body: { token: match[1], password: 'NewPass1!' },
    }),
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res)))
  const user = await db.collection('users').findOne({ email: 'bcrypt-reset@example.com' })
  assert.strictEqual(bcrypt.getRounds(user.passwordHash), 12, `reset hash cost is not 12: ${user.passwordHash}`)
  assert.ok(await bcrypt.compare('NewPass1!', user.passwordHash), 'reset hash does not verify')
  assert.ok(!(await bcrypt.compare('OldPass1!', user.passwordHash)), 'old password still verifies after reset')
})

test('bcrypt: change-password stores a cost-12 hash', async () => {
  const db = dbFake.__db
  await db.collection('users').insertOne({
    _id: new ObjectId(jwtFake.USER_A_ID),
    email: 'a@example.com',
    passwordHash: await bcrypt.hash('OldPass1!', 10),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await changePassword.POST(
    req('http://localhost:3000/api/auth/change-password', {
      body: { currentPassword: 'OldPass1!', newPassword: 'NewPass1!' },
    }),
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res)))
  const user = await db.collection('users').findOne({ email: 'a@example.com' })
  assert.strictEqual(bcrypt.getRounds(user.passwordHash), 12, `change-password hash cost is not 12: ${user.passwordHash}`)
  assert.ok(await bcrypt.compare('NewPass1!', user.passwordHash), 'new password does not verify')
  assert.ok(!(await bcrypt.compare('OldPass1!', user.passwordHash)), 'old password still verifies after change')
})

test('bcrypt: a cost-10 hash still verifies (backwards compat)', async () => {
  const oldHash = await bcrypt.hash('Legacy1!', 10)
  assert.strictEqual(bcrypt.getRounds(oldHash), 10, 'fixture hash is not cost 10')
  assert.ok(await bcrypt.compare('Legacy1!', oldHash), 'cost-10 hash no longer verifies')
  assert.ok(!(await bcrypt.compare('WrongPass1!', oldHash)), 'wrong password verified against cost-10 hash')
})

test('bcrypt: login upgrades a cost-10 hash to cost 12 and leaves cost-12 untouched', async () => {
  const db = dbFake.__db

  // Cost-10 stored hash: a successful login must upgrade it in place.
  const oldHash = await bcrypt.hash('LoginPass1!', 10)
  await db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'bcrypt-upgrade@example.com',
    passwordHash: oldHash,
    emailVerified: true,
  })
  const first = await attemptLogin('bcrypt-upgrade@example.com', 'LoginPass1!')
  if (first.error) {
    assert.ok(
      /signJwt/.test(String(first.error && first.error.message)),
      `login threw an unexpected error (expected only the known missing-signJwt harness gap): ${first.error}`,
    )
  } else {
    assert.strictEqual(first.res.status, 200, JSON.stringify(first.body))
  }
  const upgraded = await db.collection('users').findOne({ email: 'bcrypt-upgrade@example.com' })
  assert.notStrictEqual(upgraded.passwordHash, oldHash, 'login did not replace the cost-10 hash')
  assert.strictEqual(bcrypt.getRounds(upgraded.passwordHash), 12, `upgraded hash cost is not 12: ${upgraded.passwordHash}`)
  assert.ok(await bcrypt.compare('LoginPass1!', upgraded.passwordHash), 'upgraded hash does not verify')

  // Cost-12 stored hash: a successful login must leave it exactly alone.
  const currentHash = await bcrypt.hash('LoginPass1!', 12)
  await db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'bcrypt-current@example.com',
    passwordHash: currentHash,
    emailVerified: true,
  })
  const second = await attemptLogin('bcrypt-current@example.com', 'LoginPass1!')
  if (second.error) {
    assert.ok(
      /signJwt/.test(String(second.error && second.error.message)),
      `login threw an unexpected error (expected only the known missing-signJwt harness gap): ${second.error}`,
    )
  } else {
    assert.strictEqual(second.res.status, 200, JSON.stringify(second.body))
  }
  const untouched = await db.collection('users').findOne({ email: 'bcrypt-current@example.com' })
  assert.strictEqual(untouched.passwordHash, currentHash, 'login rewrote a hash that was already cost 12')

  // Wrong password: no upgrade, no login.
  const wrong = await attemptLogin('bcrypt-current@example.com', 'WrongPass1!')
  assert.ok(wrong.res && wrong.res.status === 401, `wrong password did not get 401: ${JSON.stringify(wrong.body || wrong.error)}`)
  const afterWrong = await db.collection('users').findOne({ email: 'bcrypt-current@example.com' })
  assert.strictEqual(afterWrong.passwordHash, currentHash, 'failed login modified the stored hash')
})

test('bcrypt: login dummy hashes are cost 12 and every hash site is cost 12 (source pins)', async () => {
  const loginSrc = fs.readFileSync(path.join(SRC, 'login', 'handler.ts'), 'utf8')
  assert.ok(loginSrc.includes('$2b$12$'), 'login handler has no $2b$12$ dummy hash')
  assert.ok(!loginSrc.includes('$2b$10$'), 'login handler still pins a $2b$10$ dummy hash')
  assert.strictEqual(bcrypt.getRounds('$2b$12$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), 12)
  for (const file of ['signup/handler.ts', 'reset-password/handler.ts', 'change-password/handler.ts']) {
    const { costs } = hashCostSites(file)
    assert.ok(costs.length > 0, `${file} has no bcrypt.hash call`)
    for (const cost of costs) assert.strictEqual(cost, 12, `${file} hashes at cost ${cost}, not 12`)
  }
})

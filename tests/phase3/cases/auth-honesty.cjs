/**
 * Auth honesty regression tests (Lane 1/7 audit-fix round).
 *
 * Covers the silent-wrong-behaviour class in auth: host-header poisoning
 * of emailed links, pending-signup pre-hijack, cross-flow pending-record
 * contamination, logout/change-password revocation truth, enumeration
 * leaks, type-confusion 500s, bcrypt 72-byte truncation, profile fake
 * success, and Google account-linking rules.
 *
 * Stub transport only — no real mail, no real Google. All values are
 * test fixtures.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const bcrypt = require('bcryptjs')
const dbFake = require('../fakes/db.cjs')
const mailerFake = require('../fakes/mailer.cjs')
const jwtFake = require('../fakes/jwt.cjs')

// Record the mint/clear calls the handlers make so revocation
// behaviour is observable, delegating to the fake's real session
// stubs (merge round: the fake now implements signJwt /
// setSessionToken / clearSessionToken / isNoAuthMode itself, so
// these wrappers must not replace that behaviour for later suites
// sharing the process).
let signedPayloads = []
let sessionCookieSets = 0
let sessionCookieClears = 0
const realSignJwt = jwtFake.signJwt
const realSetSessionToken = jwtFake.setSessionToken
const realClearSessionToken = jwtFake.clearSessionToken
jwtFake.signJwt = (payload, maxAgeSeconds) => {
  signedPayloads.push(payload)
  return realSignJwt(payload, maxAgeSeconds)
}
jwtFake.setSessionToken = async (token) => {
  sessionCookieSets += 1
  return realSetSessionToken(token)
}
jwtFake.clearSessionToken = async () => {
  sessionCookieClears += 1
  return realClearSessionToken()
}

const signup = require('@/app/api/auth/signup/handler')
const login = require('@/app/api/auth/login/handler')
const logout = require('@/app/api/auth/logout/handler')
const forgot = require('@/app/api/auth/forgot-password/handler')
const reset = require('@/app/api/auth/reset-password/handler')
const resend = require('@/app/api/auth/resend-verification/handler')
const verifyEmail = require('@/app/api/auth/verify-email/handler')
const changePassword = require('@/app/api/auth/change-password/handler')
const profile = require('@/app/api/auth/profile/handler')
const googleCallback = require('@/app/api/auth/google/callback/handler')
const { validateJwtClaims, base64urlEncode } = require('@/lib/auth/jwtCore')
const { hashToken } = require('@/lib/auth/tokens')

// The next/server fake has no cookies jar; the real NextResponse does.
// Give instances a no-op jar so redirect handlers that clear one-time
// cookies (Google callback) run the same as in production.
const { NextResponse } = require('next/server')
if (!Object.getOwnPropertyDescriptor(NextResponse.prototype, 'cookies')) {
  Object.defineProperty(NextResponse.prototype, 'cookies', {
    get() {
      return { set() {}, delete() {}, get() { return undefined } }
    },
  })
}

const USER_A = jwtFake.USER_A_ID

function resetRecordings() {
  signedPayloads = []
  sessionCookieSets = 0
  sessionCookieClears = 0
}

function tokenFromMail(mail) {
  const match = `${mail.text || ''}\n${mail.html || ''}`.match(/token=([A-Za-z0-9]+)/)
  assert.ok(match, 'no token in mail')
  return match[1]
}

async function seedUserA(extra = {}) {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(USER_A),
    email: 'a@example.com',
    fullName: 'User A',
    emailVerified: true,
    tokenVersion: 0,
    ...extra,
  })
}

test('auth-honesty: emailed links ignore a caller-chosen forwarded host', async () => {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'victim@example.com',
    passwordHash: 'x',
    emailVerified: true,
  })
  const res = await forgot.POST(
    req('http://localhost:3000/api/auth/forgot-password', {
      body: { email: 'victim@example.com' },
      headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' },
    }),
  )
  assert.strictEqual(res.status, 200)
  const mail = mailerFake.__lastTo('victim@example.com')
  assert.ok(mail, 'reset mail sent')
  assert.ok(!`${mail.text}${mail.html}`.includes('evil.example'), 'reset link must not point at the attacker host')
  assert.ok(`${mail.text}`.includes('https://app.test/reset-password'), 'reset link uses the configured origin')
})

test('auth-honesty: signup validates email, accepts real names, refuses type confusion and >72-byte passwords', async () => {
  const badEmail = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'not-an-email', password: 'Strong1!', fullName: 'Test User' },
    }),
  )
  assert.strictEqual(badEmail.status, 400, 'invalid email refused')

  const typed = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: { $gt: '' }, password: 'Strong1!', fullName: 'Test User' },
    }),
  )
  assert.strictEqual(typed.status, 400, 'non-string email is a 400, not a 500')

  const longPw = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'long@example.com', password: `Strong1!${'x'.repeat(80)}`, fullName: 'Test User' },
    }),
  )
  assert.strictEqual(longPw.status, 400, 'password past bcrypt 72-byte limit refused, not silently truncated')

  const ok = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'mary@example.com', password: 'Strong1!', fullName: "Mary-Jane O'Brien" },
    }),
  )
  assert.strictEqual(ok.status, 200, JSON.stringify(await readJson(ok)))
})

test('auth-honesty: repeat signup cannot replace the pending password (pre-hijack)', async () => {
  const first = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'pending@example.com', password: 'FirstPass1!', fullName: 'Real Owner' },
    }),
  )
  assert.strictEqual(first.status, 200)
  const second = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'pending@example.com', password: 'Attacker1!', fullName: 'Attacker' },
    }),
  )
  assert.strictEqual(second.status, 200, 'repeat signup re-issues the link')
  const token = tokenFromMail(mailerFake.__lastTo('pending@example.com'))
  const verify = await verifyEmail.POST(
    req(`http://localhost:3000/api/auth/verify-email?token=${token}`, { method: 'POST' }),
  )
  assert.ok(verify.status === 302 || verify.status === 307)
  const user = await dbFake.__db.collection('users').findOne({ email: 'pending@example.com' })
  assert.ok(user, 'account created')
  assert.strictEqual(user.fullName, 'Real Owner', 'first name kept')
  assert.ok(await bcrypt.compare('FirstPass1!', user.passwordHash), 'first password kept')
  assert.ok(!(await bcrypt.compare('Attacker1!', user.passwordHash)), 'attacker password NOT set')
})

test('auth-honesty: signup cannot convert a pending email-change record', async () => {
  await dbFake.__db.collection('email_verifications').insertOne({
    email: 'target@example.com',
    userId: USER_A,
    verificationTokenHash: hashToken('change-token'),
    verificationTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  const res = await signup.POST(
    req('http://localhost:3000/api/auth/signup', {
      body: { email: 'target@example.com', password: 'Strong1!', fullName: 'New Person' },
    }),
  )
  assert.strictEqual(res.status, 409)
  const pending = await dbFake.__db.collection('email_verifications').findOne({ email: 'target@example.com' })
  assert.strictEqual(pending.userId, USER_A, 'email-change record untouched')
  assert.ok(!pending.passwordHash, 'no signup password planted on it')
})

test('auth-honesty: profile email change cannot overwrite a pending signup', async () => {
  await seedUserA()
  await dbFake.__db.collection('email_verifications').insertOne({
    email: 'newcomer@example.com',
    passwordHash: 'pending-hash',
    verificationTokenHash: hashToken('signup-token'),
    verificationTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await profile.POST(
    req('http://localhost:3000/api/auth/profile', {
      body: { action: 'updateProfile', email: 'newcomer@example.com' },
    }),
  )
  assert.strictEqual(res.status, 409)
  const pending = await dbFake.__db.collection('email_verifications').findOne({ email: 'newcomer@example.com' })
  assert.ok(!pending.userId, 'pending signup not converted into an email change')
})

test('auth-honesty: change-password revokes other sessions + reset link, keeps this session', async () => {
  resetRecordings()
  await seedUserA({
    passwordHash: await bcrypt.hash('OldPass1!', 12),
    tokenVersion: 3,
    passwordResetTokenHash: hashToken('live-reset'),
    passwordResetTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await changePassword.POST(
    req('http://localhost:3000/api/auth/change-password', {
      body: { currentPassword: 'OldPass1!', newPassword: 'NewPass1!' },
    }),
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res)))
  const user = await dbFake.__db.collection('users').findOne({ email: 'a@example.com' })
  assert.strictEqual(user.tokenVersion, 4, 'old sessions revoked')
  assert.ok(!user.passwordResetTokenHash, 'outstanding reset link killed')
  assert.strictEqual(sessionCookieSets, 1, 'this session re-issued, not silently logged out')
  assert.strictEqual(signedPayloads[0].tokenVersion, 4, 'new cookie carries the new version')
})

test('auth-honesty: change-password on a Google-only account says so plainly', async () => {
  await seedUserA({ oauth: { provider: 'google', subject: 'g1' } })
  jwtFake.__setToken('tok-user-a')
  const res = await changePassword.POST(
    req('http://localhost:3000/api/auth/change-password', {
      body: { currentPassword: 'Whatever1!', newPassword: 'NewPass1!' },
    }),
  )
  assert.strictEqual(res.status, 400)
  const body = await readJson(res)
  assert.ok(/no password/i.test(body.error), `truthful message, got: ${body.error}`)
})

test('auth-honesty: logout revokes the session server-side', async () => {
  resetRecordings()
  await seedUserA({ tokenVersion: 7 })
  jwtFake.__setToken('tok-user-a')
  const res = await logout.POST()
  assert.strictEqual(res.status, 200)
  const user = await dbFake.__db.collection('users').findOne({ email: 'a@example.com' })
  assert.strictEqual(user.tokenVersion, 8, 'copied token stops working after logout')
  assert.strictEqual(sessionCookieClears, 1, 'cookie cleared')
})

test('auth-honesty: reset marks the account verified so login can actually follow', async () => {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'legacy@example.com',
    passwordHash: 'old',
    emailVerified: false,
    passwordResetTokenHash: hashToken('reset-token-1'),
    passwordResetTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  const res = await reset.POST(
    req('http://localhost:3000/api/auth/reset-password', {
      body: { token: 'reset-token-1', password: 'NewPass1!' },
    }),
  )
  assert.strictEqual(res.status, 200)
  const user = await dbFake.__db.collection('users').findOne({ email: 'legacy@example.com' })
  assert.strictEqual(user.emailVerified, true)
})

test('auth-honesty: resend-verification does not leak pending existence on mail failure', async () => {
  await dbFake.__db.collection('email_verifications').insertOne({
    email: 'pending2@example.com',
    passwordHash: 'h',
    verificationTokenHash: hashToken('t'),
    verificationTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  const original = mailerFake.sendEmail
  mailerFake.sendEmail = async () => {
    throw new Error('SMTP down')
  }
  try {
    const withPending = await resend.POST(
      req('http://localhost:3000/api/auth/resend-verification', { body: { email: 'pending2@example.com' } }),
    )
    const withoutPending = await resend.POST(
      req('http://localhost:3000/api/auth/resend-verification', { body: { email: 'nobody@example.com' } }),
    )
    assert.strictEqual(withPending.status, withoutPending.status, 'same answer either way')
    assert.strictEqual(withPending.status, 200)
  } finally {
    mailerFake.sendEmail = original
  }
})

test('auth-honesty: profile refuses fake-success inputs and non-image avatars', async () => {
  await seedUserA()
  jwtFake.__setToken('tok-user-a')
  const emptyName = await profile.POST(
    req('http://localhost:3000/api/auth/profile', { body: { action: 'updateProfile', fullName: '  ' } }),
  )
  assert.strictEqual(emptyName.status, 400, 'empty name is an error, not a silent no-op success')

  const badPref = await profile.POST(
    req('http://localhost:3000/api/auth/profile', {
      body: { action: 'updateProfile', preferences: { $where: 'x' } },
    }),
  )
  assert.strictEqual(badPref.status, 400, 'unknown preference refused')

  const fakePng = await profile.POST(
    req('http://localhost:3000/api/auth/profile', {
      body: {
        action: 'updateProfile',
        avatarBase64: `data:image/png;base64,${Buffer.from('not a png at all').toString('base64')}`,
      },
    }),
  )
  assert.strictEqual(fakePng.status, 400, 'declared PNG with non-PNG bytes refused')

  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('rest'),
  ])
  const realPng = await profile.POST(
    req('http://localhost:3000/api/auth/profile', {
      body: {
        action: 'updateProfile',
        avatarBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
      },
    }),
  )
  assert.strictEqual(realPng.status, 200, 'real PNG accepted')
})

test('auth-honesty: profile email-change mail failure is honest and keeps other changes', async () => {
  await seedUserA()
  jwtFake.__setToken('tok-user-a')
  const original = mailerFake.sendEmail
  mailerFake.sendEmail = async () => {
    throw new Error('SMTP down')
  }
  try {
    const res = await profile.POST(
      req('http://localhost:3000/api/auth/profile', {
        body: { action: 'updateProfile', fullName: 'Renamed A', email: 'new-a@example.com' },
      }),
    )
    assert.strictEqual(res.status, 502, 'mail failure is not success and not a bare 500')
    const user = await dbFake.__db.collection('users').findOne({ _id: new ObjectId(USER_A) })
    assert.strictEqual(user.fullName, 'Renamed A', 'non-email change saved')
    assert.strictEqual(user.email, 'a@example.com', 'email unchanged until verified')
  } finally {
    mailerFake.sendEmail = original
  }
})

test('auth-honesty: email-change verification revokes old sessions; missing account is not fake-verified', async () => {
  await seedUserA({
    tokenVersion: 2,
    passwordResetTokenHash: hashToken('old-reset'),
    passwordResetTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  await dbFake.__db.collection('email_verifications').insertOne({
    email: 'moved@example.com',
    userId: USER_A,
    verificationTokenHash: hashToken('move-token'),
    verificationTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  const res = await verifyEmail.POST(
    req('http://localhost:3000/api/auth/verify-email?token=move-token', { method: 'POST' }),
  )
  assert.ok(res.status === 302 || res.status === 307)
  const user = await dbFake.__db.collection('users').findOne({ _id: new ObjectId(USER_A) })
  assert.strictEqual(user.email, 'moved@example.com')
  assert.strictEqual(user.tokenVersion, 3, 'sessions with the old email claim revoked')
  assert.ok(!user.passwordResetTokenHash, 'reset link to the old address killed')

  await dbFake.__db.collection('email_verifications').insertOne({
    email: 'ghost@example.com',
    userId: 'cccccccccccccccccccccccc',
    verificationTokenHash: hashToken('ghost-token'),
    verificationTokenExpiresAt: new Date(Date.now() + 3600_000),
  })
  const ghost = await verifyEmail.POST(
    req('http://localhost:3000/api/auth/verify-email?token=ghost-token', { method: 'POST' }),
  )
  assert.strictEqual(ghost.status, 404, 'deleted account is never reported verified')
})

test('auth-honesty: login answers are distinguishable and type-safe', async () => {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'login@example.com',
    passwordHash: await bcrypt.hash('RightPass1!', 12),
    emailVerified: false,
    tokenVersion: 0,
  })
  const typed = await login.POST(
    req('http://localhost:3000/api/auth/login', { body: { email: 42, password: 'RightPass1!' } }),
  )
  assert.strictEqual(typed.status, 400, 'non-string email is a 400, not a 500')

  const wrong = await login.POST(
    req('http://localhost:3000/api/auth/login', { body: { email: 'login@example.com', password: 'WrongPass1!' } }),
  )
  assert.strictEqual(wrong.status, 401, 'wrong password')

  const unverified = await login.POST(
    req('http://localhost:3000/api/auth/login', { body: { email: 'login@example.com', password: 'RightPass1!' } }),
  )
  assert.strictEqual(unverified.status, 403, 'correct password but unverified is its own honest answer')
})

test('auth-honesty: JWT claims require a sane iat and email', async () => {
  const header = base64urlEncode(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const now = Math.floor(Date.now() / 1000)
  const noIat = base64urlEncode(
    Buffer.from(JSON.stringify({ sub: 'x', email: 'a@example.com', iss: 'agentflow', exp: now + 3600 })),
  )
  assert.throws(() => validateJwtClaims(header, noIat), /issued-at/)
  const good = base64urlEncode(
    Buffer.from(
      JSON.stringify({ sub: 'x', email: 'a@example.com', iss: 'agentflow', iat: now, exp: now + 3600 }),
    ),
  )
  assert.strictEqual(validateJwtClaims(header, good).sub, 'x')
})

async function googleCallbackWithProfile(profileJson) {
  process.env.GOOGLE_CLIENT_ID = 'test-client'
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret'
  const originalFetch = global.fetch
  global.fetch = async (url) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return { ok: true, json: async () => ({ access_token: 'test-access' }) }
    }
    return { ok: true, json: async () => profileJson }
  }
  try {
    return await googleCallback.GET(
      req('http://localhost:3000/api/auth/google/callback?code=abc&state=state123', {
        method: 'GET',
        headers: { cookie: 'google_oauth_state=state123; google_oauth_verifier=verifier123' },
      }),
    )
  } finally {
    global.fetch = originalFetch
    delete process.env.GOOGLE_CLIENT_ID
    delete process.env.GOOGLE_CLIENT_SECRET
  }
}

test('auth-honesty: Google never silently links onto a non-Google account', async () => {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'linked@example.com',
    emailVerified: true,
    tokenVersion: 0,
    // passwordless but NOT a Google account
  })
  const res = await googleCallbackWithProfile({
    id: 'google-sub-1',
    email: 'linked@example.com',
    name: 'Linked Person',
    verified_email: true,
  })
  assert.strictEqual(res.status, 409, 'no silent link')
})

test('auth-honesty: Google subject mismatch refused; chosen profile name kept', async () => {
  resetRecordings()
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(),
    email: 'g@example.com',
    fullName: 'Chosen Name',
    emailVerified: true,
    tokenVersion: 0,
    oauth: { provider: 'google', subject: 'original-sub' },
  })
  const mismatch = await googleCallbackWithProfile({
    id: 'different-sub',
    email: 'g@example.com',
    name: 'Google Name',
    verified_email: true,
  })
  assert.strictEqual(mismatch.status, 409, 'same email, different Google account refused')

  const ok = await googleCallbackWithProfile({
    id: 'original-sub',
    email: 'g@example.com',
    name: 'Google Name',
    verified_email: true,
  })
  assert.ok(ok.status === 302 || ok.status === 307, `expected redirect, got ${ok.status}`)
  const user = await dbFake.__db.collection('users').findOne({ email: 'g@example.com' })
  assert.strictEqual(user.fullName, 'Chosen Name', 'profile name not overwritten by Google display name')
  assert.strictEqual(signedPayloads[signedPayloads.length - 1].fullName, 'Chosen Name')
})

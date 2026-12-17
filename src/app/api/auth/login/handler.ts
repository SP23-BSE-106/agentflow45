import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import bcrypt from 'bcryptjs'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { asString } from '@/lib/auth/validation'
import { signJwt, setSessionToken, SESSION_MAX_AGE } from '@/lib/auth/jwt'

export async function POST(request: NextRequest) {
  const parsedBody = await readJsonObject(request, 16384)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as {
    email?: string
    password?: string
  }

  const email = asString(body.email).trim().toLowerCase()
  const password = asString(body.password)

  if (!email || !password) {
    return NextResponse.json({ error: 'Missing email or password' }, { status: 400 })
  }
  if (email.length > 254 || password.length > 1024) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 400 })
  }

  // Per-email AND per-address: the email bucket caps guessing one
  // account; the address bucket caps credential stuffing across many.
  const rl = await rateLimit(`auth:login:${email}`, { windowMs: 60_000, max: 5 })
  const ipRl = await rateLimit(`auth:login:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok || !ipRl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.ok ? ipRl.retryAfterMs : rl.retryAfterMs },
      { status: 429 },
    )
  }

  const db = await getDb()
  const users = db.collection('users')

  const user = await users.findOne<{
    _id: string
    email: string
    passwordHash?: string
    fullName?: string
    emailVerified?: boolean
    tokenVersion?: number
  }>({ email })

  if (!user) {
    // Run a dummy compare so an unknown email takes about as long as a
    // known one — the timing must not reveal whether the account exists.
    await bcrypt.compare(password, '$2b$12$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
  }

  // H13: an OAuth-only account has no password hash — bcrypt.compare
  // throws on `undefined` and the login 500s. A missing hash is a wrong
  // password (401), never a 500. The dummy compare keeps the timing
  // indistinguishable from a wrong-password answer.
  if (!user.passwordHash) {
    await bcrypt.compare(password, '$2b$12$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
  }

  const ok = await bcrypt.compare(password, user.passwordHash)
  if (!ok) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
  }

  // Bcrypt cost 12: a stored hash made at a lower cost is upgraded
  // silently on the next successful login — the password was just
  // verified, so re-hashing it at the current cost needs no reset.
  // Best-effort: an upgrade failure must never block a valid login.
  if (bcrypt.getRounds(user.passwordHash) < 12) {
    try {
      const upgradedHash = await bcrypt.hash(password, 12)
      await users.updateOne({ _id: new ObjectId(user._id) }, { $set: { passwordHash: upgradedHash } })
    } catch {
      // Login proceeds with the old (still valid) hash.
    }
  }

  if (!user.emailVerified) {
    return NextResponse.json({ error: 'Email verification required' }, { status: 403 })
  }

  const jwt = signJwt(
    { sub: user._id, email: user.email, fullName: user.fullName, tokenVersion: user.tokenVersion ?? 0 },
    SESSION_MAX_AGE,
  )
  await setSessionToken(jwt)

  return NextResponse.json({ success: true })
}



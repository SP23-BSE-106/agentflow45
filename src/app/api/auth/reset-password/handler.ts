import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import bcrypt from 'bcryptjs'

import { getDb } from '@/lib/mongo/mongo'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { hashToken } from '@/lib/auth/tokens'
import {
  asString,
  isStrongPassword,
  passwordTooLong,
  PASSWORD_POLICY_MESSAGE,
  PASSWORD_TOO_LONG_MESSAGE,
} from '@/lib/auth/validation'

export async function POST(request: NextRequest) {
  const parsedBody = await readJsonObject(request, 16384)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as {
    token?: string
    password?: string
  }

  const token = asString(body.token).trim()
  const password = asString(body.password)

  if (!token || !password) {
    return NextResponse.json({ error: 'Missing token or password' }, { status: 400 })
  }

  if (passwordTooLong(password)) {
    return NextResponse.json({ error: PASSWORD_TOO_LONG_MESSAGE }, { status: 400 })
  }
  if (!isStrongPassword(password)) {
    return NextResponse.json({ error: PASSWORD_POLICY_MESSAGE }, { status: 400 })
  }

  const rl = await rateLimit(`auth:reset-password:${hashToken(token)}`, { windowMs: 60_000, max: 5 })
  const ipRl = await rateLimit(`auth:reset-password:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok || !ipRl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.ok ? ipRl.retryAfterMs : rl.retryAfterMs },
      { status: 429 },
    )
  }

  const db = await getDb()
  const users = db.collection('users')

  const passwordHash = await bcrypt.hash(password, 12)

  // Consume atomically: the token is unset and the session version bumped
  // in the same update, so a concurrent second use finds nothing and every
  // session issued before the reset stops working.
  const result = await users.findOneAndUpdate(
    {
      passwordResetTokenHash: hashToken(token),
      passwordResetTokenExpiresAt: { $gt: new Date() },
    },
    {
      // Clicking the reset link proves control of the mailbox, so the
      // account is verified too — otherwise a legacy unverified account
      // resets "successfully" and still cannot log in.
      $set: { passwordHash, passwordChangedAt: new Date(), emailVerified: true },
      $unset: { passwordResetTokenHash: '', passwordResetTokenExpiresAt: '' },
      $inc: { tokenVersion: 1 },
    },
    { returnDocument: 'after' },
  )

  if (!result) {
    return NextResponse.json({ error: 'Invalid or expired token' }, { status: 400 })
  }

  return NextResponse.json({ success: true, message: 'Password reset successfully' })
}

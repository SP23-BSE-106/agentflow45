import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import bcrypt from 'bcryptjs'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { rateLimit } from '@/lib/rateLimit'
import {
  getSessionTokenFromCookies,
  setSessionToken,
  signJwt,
  verifyJwtSession,
  SESSION_MAX_AGE,
  type JwtPayload,
} from '@/lib/auth/jwt'
import { authErrorResponse } from '@/lib/auth/session'
import {
  asString,
  isStrongPassword,
  passwordTooLong,
  PASSWORD_POLICY_MESSAGE,
  PASSWORD_TOO_LONG_MESSAGE,
} from '@/lib/auth/validation'

export async function POST(request: NextRequest) {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Revocation-aware check (tokenVersion + passwordChangedAt), like every
  // other login-only handler: a session revoked by a password reset or an
  // earlier change must not be usable to change the password again.
  let payload: JwtPayload
  try {
    payload = await verifyJwtSession(token)
  } catch (error) {
    // DB/config fault is a plain 503, not \"log in again\" (merge round).
    return authErrorResponse(error) ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const db = await getDb()
  const users = db.collection('users')
  const userId = payload.sub

  const parsedBody = await readJsonObject(request, 16384)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as {
    currentPassword?: string
    newPassword?: string
  }

  const currentPassword = asString(body.currentPassword)
  const newPassword = asString(body.newPassword)

  if (!currentPassword || !newPassword) {
    return NextResponse.json({ error: 'Missing current or new password' }, { status: 400 })
  }

  if (passwordTooLong(newPassword)) {
    return NextResponse.json({ error: PASSWORD_TOO_LONG_MESSAGE }, { status: 400 })
  }
  if (!isStrongPassword(newPassword)) {
    return NextResponse.json({ error: PASSWORD_POLICY_MESSAGE }, { status: 400 })
  }

  const rl = await rateLimit(`auth:change-password:${userId}`, { windowMs: 60_000, max: 5 })
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    )
  }

  const user = await users.findOne<{ _id: ObjectId; passwordHash?: string; email?: string; fullName?: string; tokenVersion?: number } & Record<string, unknown>>(
    { _id: new ObjectId(userId) },
  )
  if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 })

  // H13: an OAuth-only account has no password hash — comparing against
  // `undefined` throws and the request 500s. No stored password means
  // there is no current password that can match: same answer as a wrong
  // current password (400), never a 500.
  if (!user.passwordHash) {
    return NextResponse.json(
      {
        error:
          'This account has no password yet (it signs in with Google). Use "Forgot password" on the login page to set one.',
      },
      { status: 400 },
    )
  }

  const ok = await bcrypt.compare(currentPassword, user.passwordHash)
  if (!ok) return NextResponse.json({ error: 'Current password is incorrect' }, { status: 400 })

  const newHash = await bcrypt.hash(newPassword, 12)
  // Bumping tokenVersion revokes every session issued before this
  // change, and any outstanding reset link dies with it — a password
  // change made because the account may be compromised must not leave
  // a live reset token in the mailbox.
  const updated = await users.findOneAndUpdate(
    { _id: new ObjectId(userId) },
    {
      $set: { passwordHash: newHash, passwordChangedAt: new Date() },
      $unset: { passwordResetTokenHash: '', passwordResetTokenExpiresAt: '' },
      $inc: { tokenVersion: 1 },
    },
    { returnDocument: 'after' },
  )
  if (!updated) return NextResponse.json({ error: 'User not found' }, { status: 404 })

  // Re-issue THIS session at the new version. Without this the caller
  // is silently logged out by their own password change: the page says
  // "Password updated successfully" and every next request 401s.
  const jwt = signJwt(
    {
      sub: userId,
      email: (updated.email as string) || payload.email,
      fullName: (updated.fullName as string) || payload.fullName,
      tokenVersion: typeof updated.tokenVersion === 'number' ? updated.tokenVersion : 0,
    },
    SESSION_MAX_AGE,
  )
  await setSessionToken(jwt)

  return NextResponse.json({ success: true, otherSessionsSignedOut: true })
}


import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import bcrypt from 'bcryptjs'

import { getDb } from '@/lib/mongo/mongo'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { hashToken, newToken } from '@/lib/auth/tokens'
import {
  asString,
  isStrongPassword,
  isValidEmail,
  isValidFullName,
  passwordTooLong,
  PASSWORD_POLICY_MESSAGE,
  PASSWORD_TOO_LONG_MESSAGE,
} from '@/lib/auth/validation'
import { publicOrigin } from '@/lib/publicOrigin'
import { ensureUsersEmailUniqueIndex } from '@/lib/mongo/indices'
import { sendEmail } from '@/utils/mailer'
import { logError } from '@/lib/api/errors'

export async function POST(request: NextRequest) {
  const parsedBody = await readJsonObject(request, 16384)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as {
    email?: string
    password?: string
    fullName?: string
    name?: string
  }

  const email = asString(body.email).trim().toLowerCase()
  const password = asString(body.password)
  const fullName = (asString(body.fullName) || asString(body.name)).trim()

  if (!email || !password) {
    return NextResponse.json({ error: 'Missing email or password' }, { status: 400 })
  }
  if (!isValidEmail(email)) {
    return NextResponse.json({ error: 'Enter a valid email address' }, { status: 400 })
  }
  if (!fullName) {
    return NextResponse.json({ error: 'Missing full name' }, { status: 400 })
  }
  if (!isValidFullName(fullName)) {
    return NextResponse.json(
      { error: 'Full name can contain letters, spaces, hyphens and apostrophes only' },
      { status: 400 },
    )
  }
  if (passwordTooLong(password)) {
    return NextResponse.json({ error: PASSWORD_TOO_LONG_MESSAGE }, { status: 400 })
  }
  if (!isStrongPassword(password)) {
    return NextResponse.json({ error: PASSWORD_POLICY_MESSAGE }, { status: 400 })
  }

  // Per-email AND per-address: the email bucket alone lets one caller
  // rotate addresses and mail-bomb / stuff without limit.
  const rl = await rateLimit(`auth:signup:${email}`, { windowMs: 60_000, max: 5 })
  const ipRl = await rateLimit(`auth:signup:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok || !ipRl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.ok ? ipRl.retryAfterMs : rl.retryAfterMs },
      { status: 429 },
    )
  }

  const db = await getDb()
  await ensureUsersEmailUniqueIndex(db)
  const users = db.collection('users')

  const existing = await users.findOne({ email })
  if (existing) {
    return NextResponse.json({ error: 'Email already in use' }, { status: 409 })
  }

  const passwordHash = await bcrypt.hash(password, 12)
  const verificationToken = newToken()
  const verificationTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000) // 1 hour

  // One pending record per email. Only the SHA-256 hash of the token is
  // stored — a database read never yields a working verification link.
  //
  // A live pending record is never silently overwritten:
  // - an email-change record (userId set) belongs to an existing account;
  //   a signup for that address must not convert it into a new account.
  // - a pending signup keeps its FIRST password/name. Replacing them on a
  //   second unauthenticated signup is a pre-hijack: an attacker sets the
  //   password, the victim clicks the fresh link, and the account is the
  //   attacker's. A repeat signup only re-issues the link (like resend).
  const pendingUsers = db.collection('email_verifications')
  const pending = await pendingUsers.findOne({ email })
  const pendingLive =
    pending && new Date(pending.verificationTokenExpiresAt as Date).getTime() > Date.now()
  if (pendingLive && pending.userId) {
    return NextResponse.json({ error: 'Email already in use' }, { status: 409 })
  }
  if (pendingLive) {
    await pendingUsers.updateOne(
      { email },
      {
        $set: {
          verificationTokenHash: hashToken(verificationToken),
          verificationTokenExpiresAt,
        },
      },
    )
  } else {
    await pendingUsers.updateOne(
      { email },
      {
        $set: {
          email,
          passwordHash,
          fullName: fullName || undefined,
          createdAt: new Date(),
          verificationTokenHash: hashToken(verificationToken),
          verificationTokenExpiresAt,
        },
        // Clear any stale email-change fields an expired record carried,
        // so verify-email can never mistake this signup for an email
        // change on someone else's account.
        $unset: { userId: '', avatarUrl: '', preferences: '' },
      },
      { upsert: true },
    )
  }

  // publicOrigin, never raw x-forwarded-host: an untrusted caller must not
  // choose the host in a verification link mailed to someone else
  // (host-header poisoning leaks the token to the attacker's server).
  const origin = publicOrigin(request)
  const verifyUrl = `${origin}/api/auth/verify-email?token=${verificationToken}`

  try {
    await sendEmail({
      to: email,
      subject: 'Verify your email for AgentFlow',
      text: `Welcome to AgentFlow!\n\nPlease verify your email by visiting: ${verifyUrl}\n\nThis link expires in 1 hour.`,
      html: `
        <div style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;">
          <h2>Verify your email for AgentFlow</h2>
          <p>Welcome! Click the button below to verify your email address.</p>
          <p><a href="${verifyUrl}" style="display:inline-block;padding:10px 14px;background:#111827;color:#fff;text-decoration:none;border-radius:8px;">Verify Email</a></p>
          <p style="color:#6b7280;font-size:12px;">This link expires in 1 hour.</p>
        </div>
      `,
    })
  } catch (err) {
    // A failed verification email is a failed signup step, not a success:
    // the account cannot be used until the link arrives. The pending record
    // stays so the user can resend instead of signing up again.
    // Never echo the raw mailer error (merge round): it names SMTP
    // hosts / missing env vars. Logged scrubbed, answered plain.
    logError('signup verification email', err)
    return NextResponse.json(
      {
        error: 'We could not send the verification email. Your account is not active yet — try resending it.',
        mailFailed: true,
        email,
      },
      { status: 502 },
    )
  }

  return NextResponse.json({ success: true, emailVerificationRequired: true })
}

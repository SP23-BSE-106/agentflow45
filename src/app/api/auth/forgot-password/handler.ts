import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import { logError } from '@/lib/api/errors'

import { getDb } from '@/lib/mongo/mongo'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { hashToken, newToken } from '@/lib/auth/tokens'
import { asString } from '@/lib/auth/validation'
import { publicOrigin } from '@/lib/publicOrigin'
import { sendEmail } from '@/utils/mailer'

export async function POST(request: NextRequest) {
  const parsedBody = await readJsonObject(request, 16384)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as { email?: string }
  const email = asString(body.email).trim().toLowerCase()

  if (!email) {
    return NextResponse.json({ error: 'Missing email' }, { status: 400 })
  }

  const rl = await rateLimit(`auth:forgot-password:${email}`, { windowMs: 60_000, max: 5 })
  const ipRl = await rateLimit(`auth:forgot-password:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok || !ipRl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.ok ? ipRl.retryAfterMs : rl.retryAfterMs },
      { status: 429 },
    )
  }

  const db = await getDb()
  const users = db.collection('users')

  const user = await users.findOne<{ _id: string; email: string } | null>({ email })

  // Always return the same response to avoid account enumeration.
  if (!user) {
    return NextResponse.json({ success: true })
  }

  const passwordResetToken = newToken()
  const passwordResetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000) // 1 hour

  // Only the hash is stored: a database read never yields a working reset link.
  await users.updateOne(
    ({ _id: user._id } as never),
    {
      $set: {
        passwordResetTokenHash: hashToken(passwordResetToken),
        passwordResetTokenExpiresAt,
      },
    },
  )

  // publicOrigin, never raw x-forwarded-host: a caller who can choose
  // the host in a reset link mailed to the victim gets the token when
  // the victim clicks it (host-header poisoning).
  const origin = publicOrigin(request)

  const resetUrl = `${origin}/reset-password?token=${passwordResetToken}`

  try {
    await sendEmail({
      to: email,
      subject: 'Reset your AgentFlow password',
      text: `We received a request to reset your AgentFlow password.\n\nReset link: ${resetUrl}\n\nThis link expires in 1 hour.`,
      html: `
      <div style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;">
        <h2>Reset your AgentFlow password</h2>
        <p>Click the button below to reset your password.</p>
        <p><a href="${resetUrl}" style="display:inline-block;padding:10px 14px;background:#111827;color:#fff;text-decoration:none;border-radius:8px;">Reset Password</a></p>
        <p style="color:#6b7280;font-size:12px;">This link expires in 1 hour.</p>
      </div>
    `,
    })
  } catch (error) {
    // Mail failure must not leak whether the account exists (a 500 for a
    // real user and a 200 for an unknown one would do exactly that), so the
    // response stays the generic success. The token stays valid for retry.
    logError('[forgot-password] could not send reset email:', error)
  }

  return NextResponse.json({ success: true })
}

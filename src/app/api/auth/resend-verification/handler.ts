import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'

import { getDb } from '@/lib/mongo/mongo'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { hashToken, newToken } from '@/lib/auth/tokens'
import { asString } from '@/lib/auth/validation'
import { publicOrigin } from '@/lib/publicOrigin'
import { sendEmail } from '@/utils/mailer'
import { logError } from '@/lib/api/errors'

/**
 * POST /api/auth/resend-verification { email }
 * Re-issues a verification link for a pending signup. Returns the same
 * generic success whether or not a pending record exists, so the endpoint
 * does not reveal which emails have signed up.
 */
export async function POST(request: NextRequest) {
  const parsedBody = await readJsonObject(request, 16384)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as { email?: string }
  const email = asString(body.email).trim().toLowerCase()
  if (!email) return NextResponse.json({ error: 'Missing email' }, { status: 400 })

  const rl = await rateLimit(`auth:resend-verification:${email}`, { windowMs: 60_000, max: 3 })
  const ipRl = await rateLimit(`auth:resend-verification:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok || !ipRl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.ok ? ipRl.retryAfterMs : rl.retryAfterMs },
      { status: 429 },
    )
  }

  const db = await getDb()
  const pending = await db.collection('email_verifications').findOne({ email })
  if (!pending) return NextResponse.json({ success: true })

  const verificationToken = newToken()
  await db.collection('email_verifications').updateOne(
    { email },
    {
      $set: {
        verificationTokenHash: hashToken(verificationToken),
        verificationTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    },
  )

  const origin = publicOrigin(request)
  const verifyUrl = `${origin}/api/auth/verify-email?token=${verificationToken}`
  try {
    await sendEmail({
      to: email,
      subject: 'Verify your email for AgentFlow',
      text: `Please verify your email by visiting: ${verifyUrl}\n\nThis link expires in 1 hour.`,
      html: `<div style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;"><h2>Verify your email for AgentFlow</h2><p><a href="${verifyUrl}" style="display:inline-block;padding:10px 14px;background:#111827;color:#fff;text-decoration:none;border-radius:8px;">Verify Email</a></p><p style="color:#6b7280;font-size:12px;">This link expires in 1 hour.</p></div>`,
    })
  } catch (err) {
    // Generic success either way: a 502 only when a pending record
    // exists would reveal which emails have signed up, breaking the
    // promise in this handler's header. The failure is logged; the
    // token stays valid for a retry.
    logError('resend-verification email', err)
  }
  return NextResponse.json({ success: true })
}

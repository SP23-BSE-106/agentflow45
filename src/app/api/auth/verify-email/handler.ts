import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/lib/mongo/mongo'
import { hashToken } from '@/lib/auth/tokens'
import { ensureUsersEmailUniqueIndex } from '@/lib/mongo/indices'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

/**
 * Verify-email, two-step (Lane B final sweep):
 *
 * GET  — the link in the email. Mail scanners and link previewers fetch
 *        links before the human sees them, so GET must never consume
 *        the token or create the account. It only checks the token is
 *        still valid and shows a confirmation page with a POST form.
 * POST — the human pressing "Verify my email". Consumes the token
 *        atomically (single-use), then creates/updates the account.
 * Old links keep working: they land on the confirmation page.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function confirmationPage(token: string): NextResponse {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Verify your email — AgentFlow</title></head>
<body style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial; margin: 0; padding: 48px 16px; background: #0b0b0f; color: #f4f4f5;">
<main style="max-width: 420px; margin: 0 auto;">
<h1 style="font-size: 22px; margin: 0 0 8px;">Verify your email</h1>
<p style="color: #a1a1aa; font-size: 14px; line-height: 1.6; margin: 0 0 24px;">
Press the button below to confirm this email address for AgentFlow.
Opening this page alone does not verify anything — only the button does.
</p>
<form method="post" action="/api/auth/verify-email">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit" style="display: inline-block; padding: 12px 20px; background: #38bdf8; color: #082f49; font-weight: 600; border: 0; border-radius: 8px; cursor: pointer;">Verify my email</button>
</form>
</main>
</body>
</html>`
  return new NextResponse(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function checkRateLimit(request: NextRequest): Promise<NextResponse | null> {
  // Per-IP rate limit: token guessing had no bucket.
  const rl = await rateLimit(`auth:verify-email:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  return null
}

export async function GET(request: NextRequest) {
  const limited = await checkRateLimit(request)
  if (limited) return limited
  const { searchParams } = new URL(request.url)
  const token = (searchParams.get('token') || '').trim()

  if (!token) {
    return NextResponse.json({ error: 'Missing token' }, { status: 400 })
  }

  // Look, do not consume: a scanner prefetch must leave the token alive
  // for the human. An unknown/expired token is refused plainly here so
  // the person is not shown a button that cannot work.
  const db = await getDb()
  const pending = await db.collection('email_verifications').findOne({
    verificationTokenHash: hashToken(token),
    verificationTokenExpiresAt: { $gt: new Date() },
  })
  if (!pending) {
    return NextResponse.json(
      { error: 'This verification link is invalid or has expired. Request a new one from the sign-up page.' },
      { status: 400 },
    )
  }
  return confirmationPage(token)
}

export async function POST(request: NextRequest) {
  const limited = await checkRateLimit(request)
  if (limited) return limited

  // The confirmation form posts form-encoded; API callers may send JSON
  // or keep the token in the query string.
  let token = (new URL(request.url).searchParams.get('token') || '').trim()
  if (!token) {
    const contentType = request.headers.get('content-type') || ''
    try {
      if (contentType.includes('application/json')) {
        const body = (await request.json()) as { token?: unknown }
        token = typeof body?.token === 'string' ? body.token.trim() : ''
      } else {
        const form = await request.formData()
        const value = form.get('token')
        token = typeof value === 'string' ? value.trim() : ''
      }
    } catch {
      token = ''
    }
  }
  if (!token) {
    return NextResponse.json({ error: 'Missing token' }, { status: 400 })
  }

  const db = await getDb()
  await ensureUsersEmailUniqueIndex(db)
  const tokenHash = hashToken(token)

  // Consume atomically: find-and-delete in one step, so a second click on
  // the same link finds nothing instead of creating a second account.
  const pendingUsers = db.collection('email_verifications')
  const pending = await pendingUsers.findOneAndDelete({
    verificationTokenHash: tokenHash,
    verificationTokenExpiresAt: { $gt: new Date() },
  })
  if (!pending) {
    return NextResponse.json(
      { error: 'This verification link is invalid or has expired. Request a new one from the sign-up page.' },
      { status: 400 },
    )
  }

  const users = db.collection('users')

  // Email-change verification: the pending record carries the user id, so
  // update that user instead of creating a second account.
  if (pending.userId) {
    const existing = await users.findOne({ email: pending.email })
    if (existing && String(existing._id) !== String(pending.userId)) {
      return NextResponse.json({ error: 'Email already in use' }, { status: 409 })
    }
    const { ObjectId } = await import('mongodb')
    const id = ObjectId.isValid(String(pending.userId)) ? new ObjectId(String(pending.userId)) : pending.userId
    let result
    try {
      result = await users.updateOne(
        { _id: id as never },
        {
          $set: { email: pending.email, emailVerified: true, updatedAt: new Date() },
          // Sessions carry the old email claim and reset links were
          // mailed to the old address: both die with the change.
          $unset: { passwordResetTokenHash: '', passwordResetTokenExpiresAt: '' },
          $inc: { tokenVersion: 1 },
        },
      )
    } catch (err) {
      // Lost a race: another account took the address first.
      if ((err as { code?: number })?.code === 11000) {
        return NextResponse.json({ error: 'Email already in use' }, { status: 409 })
      }
      throw err
    }
    if (result.matchedCount === 0) {
      // The account is gone — never claim the email was verified.
      return NextResponse.json({ error: 'Account not found' }, { status: 404 })
    }
    return NextResponse.redirect(new URL('/login?verified=1', request.url))
  }

  // Signup verification: refuse if the email already has an account.
  // A verified account (e.g. created via Google meanwhile) can simply
  // sign in; an unverified one must not be reported as verified.
  const already = await users.findOne({ email: pending.email })
  if (already) {
    if (already.emailVerified) {
      return NextResponse.redirect(new URL('/login?verified=1', request.url))
    }
    return NextResponse.json(
      { error: 'An account with this email already exists but is not verified. Use "Forgot password" or contact support.' },
      { status: 409 },
    )
  }

  try {
    await users.insertOne({
    email: pending.email,
    passwordHash: pending.passwordHash,
    fullName: pending.fullName || undefined,
    createdAt: new Date(),
    emailVerified: true,
    tokenVersion: 0,
    trialEndsAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000), // 90 days from signup
    subscriptionPlan: 'free_trial',
      subscriptionStatus: 'trialing',
    })
  } catch (err) {
    // Lost a race with a concurrent verify/Google signup: the account
    // now exists and is verified, so signing in is the truthful answer.
    if ((err as { code?: number })?.code === 11000) {
      return NextResponse.redirect(new URL('/login?verified=1', request.url))
    }
    throw err
  }

  return NextResponse.redirect(new URL('/login?verified=1', request.url))
}

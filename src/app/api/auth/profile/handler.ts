import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'


import { getDb } from '@/lib/mongo/mongo'
import { rateLimit } from '@/lib/rateLimit'
import { effectiveSubscriptionStatus } from '@/lib/payments'
import { getSessionTokenFromCookies, verifyJwtSession, type JwtPayload } from '@/lib/auth/jwt'
import { authErrorResponse } from '@/lib/auth/session'
import { hashToken, newToken } from '@/lib/auth/tokens'
import { asString, isValidEmail, isValidFullName } from '@/lib/auth/validation'
import { publicOrigin } from '@/lib/publicOrigin'
import { sendEmail } from '@/utils/mailer'

/** The only preference keys the product reads. Anything else is refused
 *  loudly instead of stored-and-ignored (or crashing Mongo on $-keys). */
const PREFERENCE_KEYS = ['marketingEmails', 'emailNotifications', 'inAppNotifications'] as const

function base64ToBuffer(base64: string) {

  // Accept either raw base64 or data URL.
  const cleaned = base64.includes(',') ? base64.split(',')[1] : base64
  return Buffer.from(cleaned, 'base64')
}

function guessMimeFromDataUrl(base64OrDataUrl: string): string | null {
  if (!base64OrDataUrl.includes('data:')) return null
  const match = base64OrDataUrl.match(/^data:([^;]+);base64,/)
  return match?.[1] ?? null
}

function guessExtensionFromMime(mime: string) {
  const m = mime.toLowerCase()
  if (m === 'image/png') return 'png'
  if (m === 'image/jpeg') return 'jpg'
  if (m === 'image/jpg') return 'jpg'
  return null
}

export async function GET() {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ user: null }, { status: 200 })


  try {
    const payload = await verifyJwtSession(token)
    const db = await getDb()

    const user = await db
      .collection('users')
      .findOne<{ _id: ObjectId; email?: string; fullName?: string; avatarUrl?: string; preferences?: Record<string, unknown>; emailVerified?: boolean; createdAt?: string | Date; trialEndsAt?: string | Date; subscriptionPlan?: string; subscriptionStatus?: string; subscriptionEndsAt?: string | Date } & Record<string, unknown>>({ _id: new ObjectId(payload.sub) })


    // Valid token, missing user row: the session points at an account
    // that no longer exists — 401, never 200 { user: null } (merge
    // round; that shape reads as "signed in as nobody").
    if (!user) {
      return NextResponse.json(
        { error: 'Session expired or revoked — log in again.' },
        { status: 401 },
      )
    }

    return NextResponse.json({
      user: {
        id: user._id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl ?? null,
        preferences: user.preferences ?? {},
        emailVerified: user.emailVerified,
        createdAt: user.createdAt,
        trialEndsAt: user.trialEndsAt ?? (user.createdAt ? new Date(new Date(user.createdAt).getTime() + 90 * 24 * 60 * 60 * 1000) : null),
        subscriptionPlan: user.subscriptionPlan ?? 'free_trial',
        // C1: the stored status is not trusted on its own — a Pro record
        // whose paid term has passed reports `expired` here, and the raw
        // endsAt is exposed so the UI can tell a paid-up cancellation
        // (still Pro until the period end) from a lapsed one.
        subscriptionStatus: effectiveSubscriptionStatus(user),
        subscriptionEndsAt: user.subscriptionEndsAt ?? null,
      },
    })
  } catch (error) {
    // DB/config fault is a plain 503, not "log in again" (merge round).
    // A session cookie is present but does not verify (expired, tampered, or
    // revoked by a password change): 401, never a silent downgrade to
    // { user: null }. No cookie at all still answers { user: null } above.
    return authErrorResponse(error) ?? NextResponse.json(
      { error: 'Session expired or revoked — log in again.' },
      { status: 401 },
    )
  }
}

export async function POST(request: NextRequest) {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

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

  const parsedBody = await readJsonObject(request, 4194304)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body as {
    action?: 'updateProfile' | 'changePassword'
    fullName?: string
    email?: string
    avatarBase64?: string // base64 or data URL
    preferences?: Record<string, unknown>


  }

  const action = body.action ?? 'updateProfile'

  if (action !== 'updateProfile') {
    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 })
  }

  // updateProfile

  // A field that was sent but is empty/wrong-typed is an error, never a
  // silent no-op reported as "Profile updated successfully".
  if (body.fullName !== undefined && !asString(body.fullName).trim()) {
    return NextResponse.json({ error: 'Full name cannot be empty' }, { status: 400 })
  }
  if (body.email !== undefined && !asString(body.email).trim()) {
    return NextResponse.json({ error: 'Email cannot be empty' }, { status: 400 })
  }
  if (body.avatarBase64 !== undefined && typeof body.avatarBase64 !== 'string') {
    return NextResponse.json({ error: 'Avatar must be JPG or PNG' }, { status: 400 })
  }
  // Lane D: {} / empty avatar used to succeed changing nothing.
  if (body.avatarBase64 === '') {
    return NextResponse.json({ error: 'Avatar must be JPG or PNG' }, { status: 400 })
  }
  if (
    body.fullName === undefined && body.email === undefined &&
    body.avatarBase64 === undefined && body.preferences === undefined
  ) {
    return NextResponse.json({ error: 'Nothing to update — send a field to change.' }, { status: 400 })
  }
  const fullName = asString(body.fullName).trim()
  if (fullName && !isValidFullName(fullName)) {
    return NextResponse.json(
      { error: 'Full name can contain letters, spaces, hyphens and apostrophes only' },
      { status: 400 },
    )
  }
  const email = asString(body.email).trim().toLowerCase()
  const passedPreferences =
    body.preferences && typeof body.preferences === 'object' && !Array.isArray(body.preferences)
      ? body.preferences
      : {}
  if (body.preferences !== undefined && body.preferences !== passedPreferences) {
    return NextResponse.json({ error: 'Preferences must be an object' }, { status: 400 })
  }
  for (const [key, value] of Object.entries(passedPreferences)) {
    if (!(PREFERENCE_KEYS as readonly string[]).includes(key) || typeof value !== 'boolean') {
      return NextResponse.json({ error: `Unknown preference: ${key}` }, { status: 400 })
    }
  }

  // avatar validation
  const avatarBase64 = body.avatarBase64
  let avatarUrl: string | null | undefined = undefined

  if (typeof avatarBase64 === 'string' && avatarBase64.length > 0) {
    const buf = base64ToBuffer(avatarBase64)
    const sizeBytes = buf.byteLength
    const maxBytes = 2 * 1024 * 1024

    if (sizeBytes > maxBytes) {
      return NextResponse.json({ error: 'Avatar must be under 2MB' }, { status: 400 })
    }

    const mimeFromUrl = guessMimeFromDataUrl(avatarBase64)
    const ext = mimeFromUrl ? guessExtensionFromMime(mimeFromUrl) : null

    if (!mimeFromUrl || !ext) {
      return NextResponse.json({ error: 'Avatar must be JPG or PNG' }, { status: 400 })
    }

    // The declared type is caller-controlled: check the magic bytes too,
    // so arbitrary content cannot be stored wearing an image label.
    const isPng =
      buf.length >= 8 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    if ((ext === 'png' && !isPng) || (ext === 'jpg' && !isJpeg)) {
      return NextResponse.json({ error: 'Avatar must be JPG or PNG' }, { status: 400 })
    }

    // This app currently does not have a file storage service; store as data URL.
    avatarUrl = `data:${mimeFromUrl};base64,${avatarBase64.includes(',') ? avatarBase64.split(',')[1] : avatarBase64}`
  }

  const rl = await rateLimit(`auth:update-profile:${userId}`, { windowMs: 60_000, max: 5 })
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    )
  }

  const currentUser = await users.findOne<{ _id: ObjectId; email: string; emailVerified: boolean; fullName?: string; preferences?: Record<string, unknown> } & Record<string, unknown>>({ _id: new ObjectId(userId) })
  if (!currentUser) return NextResponse.json({ error: 'User not found' }, { status: 404 })

  const preferences = { ...(currentUser.preferences || {}), ...passedPreferences }

  // Always validate if email is provided.
  if (email && !isValidEmail(email)) {
    return NextResponse.json({ error: 'Invalid email format' }, { status: 400 })
  }

  const emailChanged = email && email !== currentUser.email

  if (emailChanged) {
    const existing = await users.findOne({ email })
    if (existing) {
      return NextResponse.json({ error: 'Email already in use' }, { status: 409 })
    }
    // BR-5: Email changes require re-verification.
    // The pending record carries the user id so verify-email updates this
    // account instead of creating a second one, and only the token hash —
    // never the password hash.
    const verificationToken = newToken()
    const verificationTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000)

    const pendingUsers = db.collection('email_verifications')

    // A live pending record for this address that is not this user's own
    // email change (a pending signup, or another account's change) must
    // not be overwritten: doing so kills the other flow and can turn
    // the victim's verification click into this account's email change.
    const pending = await pendingUsers.findOne({ email })
    const pendingLive =
      pending && new Date(pending.verificationTokenExpiresAt as Date).getTime() > Date.now()
    if (pendingLive && String(pending.userId || '') !== userId) {
      return NextResponse.json({ error: 'Email already in use' }, { status: 409 })
    }

    await pendingUsers.updateOne(
      { email },
      {
        $set: {
          email,
          userId,
          fullName: fullName || currentUser.fullName || undefined,
          avatarUrl: avatarUrl ?? currentUser.avatarUrl ?? undefined,
          preferences,
          createdAt: new Date(),
          verificationTokenHash: hashToken(verificationToken),
          verificationTokenExpiresAt,
        },
        // Never leave a stale signup password hash on an email-change
        // record (see the mirror-image guard in signup).
        $unset: { passwordHash: '' },
      },
      { upsert: true },
    )

    // Apply non-email changes immediately; keep email as-is until
    // verification. Done BEFORE mailing so a mail failure cannot lose
    // the name/photo/preference changes the user just saved.
    const update: Record<string, unknown> = {
      ...(fullName ? { fullName } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl: avatarUrl } : {}),
      preferences,
    }
    await users.updateOne({ _id: new ObjectId(userId) }, { $set: update })

    // publicOrigin, never raw x-forwarded-host (host-header poisoning).
    const origin = publicOrigin(request)
    const verifyUrl = `${origin}/api/auth/verify-email?token=${encodeURIComponent(verificationToken)}`

    try {
      await sendEmail({
        to: email,
        subject: 'Verify your email for AgentFlow',
        text: `Please verify your email address by visiting: ${verifyUrl}`,
        html: `
        <div style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;">
          <h2>Verify your email for AgentFlow</h2>
          <p>Click the button below to verify your email address.</p>
          <p><a href="${verifyUrl}" style="display:inline-block;padding:10px 14px;background:#111827;color:#fff;text-decoration:none;border-radius:8px;">Verify Email</a></p>
          <p style="color:#6b7280;font-size:12px;">This link expires in 1 hour.</p>
        </div>
      `,
      })
    } catch (err) {
      // Honest partial failure: profile changes saved, email NOT changed
      // and no verification mail sent. Never a bare 500, never success.
      logError('[profile] could not send email-change verification:', err)
      return NextResponse.json(
        {
          error:
            'Your profile changes were saved, but we could not send the verification email. Your email address has not changed — try again shortly.',
          emailChangePendingVerification: true,
        },
        { status: 502 },
      )
    }

    return NextResponse.json({
      success: true,
      emailChangePendingVerification: true,
      message:
        'Check your new email to confirm the change. Your email address stays the same until you do.',
    })
  }

  // Not changing email: update directly.
  const update: Record<string, unknown> = {
    ...(fullName ? { fullName } : {}),
    ...(email ? { email } : {}),
    preferences,
  }

  if (avatarUrl !== undefined) update.avatarUrl = avatarUrl

  await users.updateOne({ _id: new ObjectId(userId) }, { $set: update })

  return NextResponse.json({ success: true })
}


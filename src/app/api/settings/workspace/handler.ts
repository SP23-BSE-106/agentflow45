import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import { getDb } from '@/lib/mongo/mongo'
import { rateLimit } from '@/lib/rateLimit'
import { requireAuth } from '@/lib/auth/session'
import { DEFAULT_ACCENT, isAccentChoice, resolveAccent } from '@/lib/appearance'

async function requireUser(): Promise<{ userId: string } | NextResponse> {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  return { userId: auth.userId }
}

const DEFAULTS = {
  role: 'admin',
  permissions: {
    canExecute: true,
    canDeploy: true,
    canManageKeys: true,
    canEditWorkflows: true,
    // The full flag set: an older document that predates a flag (notably
    // `canCreateAgents`) used to lock the owner out of creating agents
    // with no reset. The owner default is allowed for every flag.
    canCreateAgents: true,
    canViewAnalytics: true,
  },
  appearance: {
    density: 'comfortable',
    accent: DEFAULT_ACCENT,
  },
  defaults: {
    topK: 3,
  },
}

/** Workspace topK range offered in Settings (select: 1/3/5/10). */
const TOPK_MIN = 1
const TOPK_MAX = 10

/**
 * Sanitize a stored/requested topK. Only a real number or numeric
 * string counts — Number(null)=0, Number(true)=1 and Number('')=0
 * used to turn junk payloads into a saved topK of 1, silently
 * overwriting the user's choice. Returns undefined for junk.
 */
function sanitizeTopK(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) return undefined
  return Math.min(TOPK_MAX, Math.max(TOPK_MIN, Math.round(n)))
}

function sanitizeAppearance(raw: unknown): { density: string; accent: string } {
  const doc = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    density: doc.density === 'compact' || doc.density === 'comfortable'
      ? doc.density
      : DEFAULTS.appearance.density,
    // Closed allowlist (lib/appearance): the value is stamped as a
    // data-accent attribute driving CSS variables, so only known
    // choices may ever be stored or echoed.
    accent: resolveAccent(doc.accent),
  }
}

function sanitizePermissions(raw: unknown): typeof DEFAULTS.permissions {
  const doc = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = { ...DEFAULTS.permissions }
  for (const key of Object.keys(DEFAULTS.permissions) as Array<keyof typeof DEFAULTS.permissions>) {
    if (typeof doc[key] === 'boolean') out[key] = doc[key] as boolean
  }
  return out
}

function sanitizeDefaults(raw: unknown): { topK: number } {
  const doc = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { topK: sanitizeTopK(doc.topK) ?? DEFAULTS.defaults.topK }
}

export async function GET() {
  const auth = await requireUser()
  if (auth instanceof NextResponse) return auth
  const db = await getDb()
  const doc = await db.collection('workspace_settings').findOne({ userId: auth.userId })
  if (!doc) return NextResponse.json({ settings: DEFAULTS })
  // Deep-merge every section over the defaults, so a document written
  // before a field existed still reports the full set instead of
  // silently dropping a capability. Only the known fields are returned
  // (the raw document also carries _id/userId/updatedAt).
  // Sanitize, never echo verbatim: a legacy/corrupt document (topK
  // "abc", density "wide", unknown junk keys) must read back as the
  // values that will actually take effect, not as stored junk the
  // Settings page then displays as if it were the user's choice.
  return NextResponse.json({
    settings: {
      role: typeof doc.role === 'string' && doc.role ? doc.role : DEFAULTS.role,
      permissions: sanitizePermissions(doc.permissions),
      appearance: sanitizeAppearance(doc.appearance),
      defaults: sanitizeDefaults(doc.defaults),
    },
  })
}

export async function POST(request: NextRequest) {
  const auth = await requireUser()
  if (auth instanceof NextResponse) return auth

  const rl = await rateLimit(`settings:workspace:${auth.userId}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })

  const parsedBody = await readJsonObject(request, 65536)
  if (!parsedBody.ok) return parsedBody.response
  const body = parsedBody.body
  // Lane D: invalid provided values were silently dropped + success.
  const rawAppearance = body.appearance as Record<string, unknown> | undefined
  const rawDefaults = body.defaults as Record<string, unknown> | undefined
  if (
    (rawAppearance !== undefined && (typeof rawAppearance !== 'object' || rawAppearance === null || Array.isArray(rawAppearance))) ||
    (rawDefaults !== undefined && (typeof rawDefaults !== 'object' || rawDefaults === null || Array.isArray(rawDefaults)))
  ) {
    return NextResponse.json({ error: 'appearance and defaults must be objects.' }, { status: 400 })
  }
  if (
    rawAppearance?.density !== undefined &&
    rawAppearance.density !== 'compact' && rawAppearance.density !== 'comfortable'
  ) {
    return NextResponse.json({ error: 'density must be "compact" or "comfortable".' }, { status: 400 })
  }
  if (
    rawAppearance?.accent !== undefined &&
    (typeof rawAppearance.accent !== 'string' || !rawAppearance.accent.trim() || rawAppearance.accent.trim().length > 32)
  ) {
    return NextResponse.json({ error: 'accent must be a short colour value.' }, { status: 400 })
  }
  if (rawAppearance === undefined && rawDefaults === undefined) {
    return NextResponse.json({ error: 'Nothing to update — send appearance or defaults.' }, { status: 400 })
  }
  // Role and permissions are server-side only: a client must not be able to
  // grant itself admin or re-enable a disabled permission by posting here.
  // They are read from the stored document and left unchanged by this call.
  // Only appearance and defaults are user-writable.
  const db = await getDb()
  const existing = await db.collection('workspace_settings').findOne({ userId: auth.userId })
  // Merge over the STORED values, not just the defaults: a partial
  // update (only density, only topK) used to reset the other saved
  // choices back to defaults without saying so. Unknown fields and
  // out-of-range values are dropped, never stored.
  const appearance = sanitizeAppearance({
    ...sanitizeAppearance(existing?.appearance),
    ...(rawAppearance?.density === 'compact' || rawAppearance?.density === 'comfortable'
      ? { density: rawAppearance.density }
      : {}),
    ...(isAccentChoice(rawAppearance?.accent)
      ? { accent: rawAppearance.accent }
      : {}),
  })
  const requestedTopK = sanitizeTopK(rawDefaults?.topK)
  const defaults = {
    topK: requestedTopK ?? sanitizeDefaults(existing?.defaults).topK,
  }
  const role = typeof existing?.role === 'string' ? existing.role : DEFAULTS.role
  // Stored permissions are filled in from the defaults (an older document
  // may predate a flag), and agent creation can never be switched off for
  // the workspace owner — there is no other account that could create
  // agents, so disabling it is a lockout with no reset, not a permission.
  const permissions = {
    ...sanitizePermissions(existing?.permissions),
    canCreateAgents: true,
  }
  await db.collection('workspace_settings').updateOne(
    { userId: auth.userId },
    { $set: { userId: auth.userId, role, permissions, appearance, defaults, updatedAt: new Date() } },
    { upsert: true },
  )

  return NextResponse.json({ success: true, settings: { role, permissions, appearance, defaults } })
}

export async function PATCH(request: NextRequest) {
  return POST(request)
}

/**
 * Template library API (AF-019) — handler module.
 *
 * Served by the single catch-all `src/app/api/templates/[[...path]]/route.ts`
 * (one route file, per the Vercel function-budget folding pattern).
 * Path segments after /api/templates:
 *
 *   GET    /                        browse all templates (?category=, ?search=) — public
 *   GET    /mine                    the caller's own published templates — sign-in
 *   GET    /:id                     one template — public
 *   POST   /:id/install             install as the caller's own agent — sign-in
 *   POST   /publish                 publish the caller's agent as a template — sign-in
 *   DELETE /:id                     unpublish the caller's own template — sign-in
 *
 * Browsing is public (guests can look, never install or publish).
 * Install counts move only on a real install (see store.ts). No key
 * material is ever returned; no user id is ever exposed.
 */

import { NextRequest, NextResponse } from 'next/server'
import { readJsonObject } from '@/lib/api/body'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { errorResponse } from '@/lib/api/errors'
import {
  deleteTemplate,
  getTemplate,
  installTemplate,
  listOwnTemplates,
  listTemplates,
  publishTemplate,
} from '@/lib/templates/store'
import { TemplateError, toPublicTemplate } from '@/lib/templates/types'

async function requireUser(): Promise<{ userId: string } | Response> {
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  try {
    const payload = await verifyJwtSession(token)
    return { userId: String(payload.sub) }
  } catch (error) {
    // DB/config fault is a plain 503, not \"log in again\" (merge round).
    return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }
}

function templateErrorResponse(err: unknown): Response | null {
  if (err instanceof TemplateError) {
    return NextResponse.json({ error: err.message }, { status: err.status })
  }
  return null
}

function segments(req: NextRequest): string[] {
  const pathname = new URL(req.url).pathname
  const rest = pathname.replace(/^\/api\/templates\/?/, '')
  return rest ? rest.split('/').filter(Boolean) : []
}

async function checkLimit(req: NextRequest, scope: string, windowMs: number, max: number): Promise<Response | null> {
  const rl = await rateLimit(`templates:${scope}:${getClientIp(req)}`, { windowMs, max })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  return null
}

export async function GET(req: NextRequest) {
  const limited = await checkLimit(req, 'read', 60_000, 60)
  if (limited) return limited
  try {
    const parts = segments(req)
    const { searchParams } = new URL(req.url)

    if (parts.length === 0) {
      if (
        (searchParams.get('category')?.length ?? 0) > 200 ||
        (searchParams.get('search')?.length ?? 0) > 200
      ) {
        return NextResponse.json({ error: 'Search text is too long.' }, { status: 400 })
      }
      const templates = await listTemplates({
        ...(searchParams.get('category') ? { category: searchParams.get('category')! } : {}),
        ...(searchParams.get('search') ? { search: searchParams.get('search')! } : {}),
      })
      return NextResponse.json({ templates: templates.map(toPublicTemplate) })
    }

    if (parts.length === 1 && parts[0] === 'mine') {
      const auth = await requireUser()
      if (auth instanceof Response) return auth
      const templates = await listOwnTemplates(auth.userId)
      return NextResponse.json({ templates: templates.map(toPublicTemplate) })
    }

    if (parts.length === 1) {
      const template = await getTemplate(parts[0])
      if (!template) return NextResponse.json({ error: 'Template not found.' }, { status: 404 })
      return NextResponse.json({ template: toPublicTemplate(template) })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return templateErrorResponse(error) ?? errorResponse(error)
  }
}

export async function POST(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const { userId } = auth
    const parts = segments(req)
    const parsedBody = await readJsonObject(req, 65536)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body

    if (parts.length === 1 && parts[0] === 'publish') {
      const template = await publishTemplate(userId, {
        agentId: body.agentId,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
      })
      return NextResponse.json({ template: toPublicTemplate(template) }, { status: 201 })
    }

    if (parts.length === 2 && parts[1] === 'install') {
      const result = await installTemplate(userId, parts[0], {
        ...(body.name !== undefined ? { name: body.name } : {}),
      })
      return NextResponse.json(result, { status: 201 })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return templateErrorResponse(error) ?? errorResponse(error)
  }
}

export async function DELETE(req: NextRequest) {
  const limited = await checkLimit(req, 'write', 60_000, 30)
  if (limited) return limited
  try {
    const auth = await requireUser()
    if (auth instanceof Response) return auth
    const parts = segments(req)

    if (parts.length === 1) {
      const removed = await deleteTemplate(auth.userId, parts[0])
      if (!removed) return NextResponse.json({ error: 'Template not found.' }, { status: 404 })
      return NextResponse.json({ success: true })
    }

    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  } catch (error) {
    return templateErrorResponse(error) ?? errorResponse(error)
  }
}

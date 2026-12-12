/**
 * Single-credential API (Lane SDA-B, M6/D6a).
 *
 *   DELETE /api/credentials/[id] — delete one of the caller's credentials.
 *
 * Auth + ownership are the same as the collection route: signed-in only,
 * and the store deletes only a row owned by the caller. A missing id, an
 * id belonging to another user, and a malformed id all answer the same
 * 404 — the response never reveals whether the id exists for someone
 * else. No credential value is ever returned.
 */
import { NextResponse } from 'next/server'

import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { deleteCredential } from '@/lib/credentials/store'

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const token = await getSessionTokenFromCookies()
    if (!token) return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    let userId: string
    try {
      userId = (await verifyJwtSession(token)).sub
    } catch {
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }

    const { id } = await params
    const deleted = await deleteCredential(userId, typeof id === 'string' ? id : '')
    if (!deleted) {
      return NextResponse.json({ error: 'Credential not found' }, { status: 404 })
    }
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('[credentials] delete failed:', error)
    return NextResponse.json({ error: 'Failed to delete credential' }, { status: 500 })
  }
}

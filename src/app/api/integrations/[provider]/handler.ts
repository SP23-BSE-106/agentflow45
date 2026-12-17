/**
 * Integrations API — one provider (AF-011/AF-012).
 *
 *   GET    /api/integrations/[provider] — connection status for one provider,
 *            plus the field definitions the guided connect form renders
 *            and the test operation it runs (D7).
 *   POST   /api/integrations/[provider] — connect or refresh:
 *            { action: 'test', fields } — run the guided test WITHOUT
 *              saving: a wrong key fails here, in the form.
 *            { action: 'connect', credentialId } — link a saved credential row
 *            { action: 'connect', name, fields } — save a new credential row
 *            { action: 'refresh' } — refresh the access token (Google only)
 *          'connect' runs the same test first whenever the provider has
 *          one (amendment A1) and refuses to save a key the provider
 *          rejected. Providers with no test keep today's save behaviour,
 *          and the response says so honestly.
 *   DELETE /api/integrations/[provider] — disconnect: revoke at the provider
 *            (best-effort) and DETACH the stored row (it stays in
 *            Credentials, serving no app, until reconnected or deleted
 *            there). The shared Google row needs { confirmShared: true }
 *            because disconnecting it disconnects every Google app;
 *            without it the route answers 409 naming them.
 *
 * Auth: guests may GET status (connected:false); POST/DELETE are
 * signed-in only. Ownership is enforced by the credential store
 * (userId on every query). Field names are allowlisted per credential
 * type and values are capped at 4096 chars, like the credentials
 * route. Credential VALUES are never returned, logged, or echoed.
 *
 * OAuth honesty: there is no authorization-code flow in this build —
 * no OAuth app is configured — so connect means saving the user's own
 * token (BYOK). The status response says `oauthFlowAvailable: false`
 * for that case instead of pretending a redirect flow exists.
 */

import { NextRequest, NextResponse } from 'next/server'

import { getOptionalAuth, loginRequiredResponse } from '@/lib/auth/session'
import { getIntegration } from '@/lib/integrations/registry'
import { buildConnectionStatus, findProviderCredential } from '@/lib/integrations/connections'
import { INTEGRATION_CREDENTIAL_TYPES } from '@/lib/integrations/credentials'
import {
  adoptCredentialProvider,
  detachCredential,
  getCredential,
  markCredentialTested,
  saveCredential,
  validateCredentialUrls,
} from '@/lib/credentials/store'
import { GOOGLE_PROVIDERS, SHARED_GOOGLE_TYPE, providerDisplayName } from '@/lib/credentials/providerMap'
import { testIntegrationCredentials, verifyOperationFor } from '@/lib/integrations/verify'
import { IntegrationError } from '@/lib/integrations/errors'
import { errorResponse, logError } from '@/lib/api/errors'
import { readJsonObject } from '@/lib/api/body'
import { isCrossOriginRequest } from '@/lib/originCheck'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

const MAX_NAME_LENGTH = 100
const MAX_FIELD_LENGTH = 4096

type RouteParams = { params: Promise<{ provider: string }> }

async function loadAdapter(provider: string) {
  return getIntegration(provider) ?? null
}

function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 })
}

/**
 * POST/DELETE here run real outbound provider calls (credential tests,
 * token refresh, revoke) — expensive and an oracle for guessing keys —
 * so they are throttled like the other mutating routes, and a browser
 * cross-origin call is refused (the session cookie must not ride CSRF).
 */
async function guardMutation(request: NextRequest): Promise<NextResponse | null> {
  if (isCrossOriginRequest(request)) {
    return NextResponse.json({ error: 'Cross-origin requests are not allowed here.' }, { status: 403 })
  }
  const rl = await rateLimit(`integrations:write:${getClientIp(request)}`, {
    windowMs: 60_000,
    max: 20,
  })
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests. Wait a minute and try again.', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    )
  }
  return null
}

/** Trim field values and drop empties before validation/storage. */
function cleanFields(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim()
  }
  return out
}

export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const { provider } = await params
    const adapter = await loadAdapter(provider)
    if (!adapter) return NextResponse.json({ error: 'Unknown integration.' }, { status: 404 })
    const auth = await getOptionalAuth()
    // Database/config fault during verification: plain 503, never 401/guest.
    if (auth instanceof NextResponse) return auth
    if (auth === 'invalid') return loginRequiredResponse()
    const userId = auth === 'guest' ? null : auth.userId
    const status = await buildConnectionStatus(adapter, userId)
    // The guided form renders from these definitions alone: field
    // names/labels (never values) and the test it will run, if any.
    const verify = verifyOperationFor(adapter.id)
    const verifyOp = verify ? adapter.operations.find((op) => op.name === verify.operation) : undefined
    return NextResponse.json({
      ...status,
      fields: (INTEGRATION_CREDENTIAL_TYPES[adapter.credentialType]?.properties ?? []).map((field) => ({
        name: field.name,
        displayName: field.displayName,
        type: field.type,
        required: field.required ?? false,
        secret: field.secret ?? false,
      })),
      verifyOperation: verifyOp ? { name: verifyOp.name, displayName: verifyOp.displayName } : null,
      canTest: verify !== null,
    })
  } catch (error) {
    logError('integrations status failed', error)
    return errorResponse(error, 'Failed to read integration status. Try again.')
  }
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const guarded = await guardMutation(request)
  if (guarded) return guarded
  try {
    const { provider } = await params
    const adapter = await loadAdapter(provider)
    if (!adapter) return NextResponse.json({ error: 'Unknown integration.' }, { status: 404 })
    const auth = await getOptionalAuth()
    // Database/config fault during verification: plain 503, never 401/guest.
    if (auth instanceof NextResponse) return auth
    if (auth === 'invalid' || auth === 'guest') return loginRequiredResponse()
    const userId = auth.userId

    // Strict body: malformed JSON / non-object is a plain 400, and an
    // oversized payload is a 413 before parsing (fields cap at 4096
    // chars each; 64 KiB covers every credential type's field set).
    const parsedBody = await readJsonObject(request, 64 * 1024)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body
    // Wrong types are refused, never silently reinterpreted: a numeric
    // credentialId used to fall through to the generic action error,
    // and a numeric name used to silently become the display name.
    if (body.credentialId !== undefined && typeof body.credentialId !== 'string') {
      return badRequest('credentialId must be text.')
    }
    if (body.name !== undefined && typeof body.name !== 'string') {
      return badRequest('name must be text.')
    }
    if (
      body.fields !== undefined &&
      (typeof body.fields !== 'object' || body.fields === null || Array.isArray(body.fields))
    ) {
      return badRequest('fields must be an object of field names and values.')
    }
    const action = typeof body.action === 'string' ? body.action : ''
    const credentialType = INTEGRATION_CREDENTIAL_TYPES[adapter.credentialType]
    if (!credentialType) return badRequest(`Unknown credential type for ${adapter.displayName}`)

    if (action === 'test' && typeof body.credentialId === 'string') {
      // Test the already-saved connection (guided providers only): a
      // pass stamps testedAt; a failure says so plainly.
      if (!verifyOperationFor(adapter.id)) {
        return badRequest(`${adapter.displayName} has no automatic test yet, so the saved key cannot be checked here.`)
      }
      const existing = await getCredential(userId, body.credentialId)
      if (!existing) return NextResponse.json({ error: 'Credential not found' }, { status: 404 })
      if (existing.type !== adapter.credentialType) {
        return badRequest(`That credential is a ${existing.type} credential, not a ${adapter.credentialType} credential`)
      }
      if (existing.providerId && existing.providerId !== adapter.id) {
        return badRequest(`That credential is already connected to ${existing.providerId}, not ${adapter.displayName}`)
      }
      const result = await testIntegrationCredentials(adapter, existing.fields)
      if (result.ok) await markCredentialTested(userId, body.credentialId)
      const status = await buildConnectionStatus(adapter, userId)
      return NextResponse.json({ ok: result.ok, message: result.message, operation: result.operation, tested: status.tested, testedAt: status.testedAt })
    }

    if (action === 'test' && body.fields && typeof body.fields === 'object') {
      // Guided test (D7): run the provider's cheap read call against
      // the supplied fields WITHOUT saving anything. A wrong key fails
      // here, in the form, with the reason — before any workflow runs.
      const fields = body.fields as Record<string, unknown>
      const allowed = new Set(credentialType.properties.map((field) => field.name))
      for (const [key, value] of Object.entries(fields)) {
        if (!allowed.has(key)) return badRequest('Unknown field for this credential type')
        if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) {
          return badRequest('Credential fields must be text of at most 4096 characters')
        }
      }
      const cleaned = cleanFields(fields)
      const urlError = validateCredentialUrls(cleaned)
      if (urlError) return badRequest(urlError)
      const result = await testIntegrationCredentials(adapter, cleaned)
      return NextResponse.json({ ok: result.ok, message: result.message, operation: result.operation })
    }

    if (action === 'connect' && typeof body.credentialId === 'string') {
      // Link an existing saved credential row (must be the right type
      // and owned by the caller — getCredential enforces ownership).
      const existing = await getCredential(userId, body.credentialId)
      if (!existing) return NextResponse.json({ error: 'Credential not found' }, { status: 404 })
      if (existing.type !== adapter.credentialType) {
        return badRequest(`That credential is a ${existing.type} credential, not a ${adapter.credentialType} credential`)
      }
      // L1: a row already owned by another provider cannot be linked
      // here — each provider keeps its own row. A provider-less
      // (legacy) row is adopted below, after the test passes.
      if (existing.providerId && existing.providerId !== adapter.id) {
        return badRequest(
          `That credential is already connected to ${existing.providerId}, not ${adapter.displayName}`,
        )
      }
      const validation = adapter.validateCredentials(existing.fields)
      if (!validation.ok) {
        return badRequest(`Credential is missing required field(s): ${validation.missing.join(', ')}`)
      }
      // Test the saved key first when the provider has a test: linking
      // a dead key would only fail later, in a workflow.
      const linkTest = await testIntegrationCredentials(adapter, existing.fields)
      if (verifyOperationFor(adapter.id) && !linkTest.ok) {
        return NextResponse.json({ error: linkTest.message }, { status: 400 })
      }
      await adoptCredentialProvider(userId, body.credentialId, adapter.id, {
        tested: Boolean(verifyOperationFor(adapter.id)) && linkTest.ok,
      })
      return NextResponse.json(await buildConnectionStatus(adapter, userId))
    }

    if (action === 'connect' && body.fields && typeof body.fields === 'object') {
      const name = typeof body.name === 'string' ? body.name.trim() : adapter.displayName
      if (!name || name.length > MAX_NAME_LENGTH) {
        return badRequest('A credential name of 1-100 characters is required')
      }
      const fields = body.fields as Record<string, unknown>
      const allowed = new Set(credentialType.properties.map((field) => field.name))
      for (const [key, value] of Object.entries(fields)) {
        if (!allowed.has(key)) return badRequest('Unknown field for this credential type')
        if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) {
          return badRequest('Credential fields must be text of at most 4096 characters')
        }
      }
      const cleaned = cleanFields(fields)
      const urlError = validateCredentialUrls(cleaned)
      if (urlError) return badRequest(urlError)
      const validation = adapter.validateCredentials(cleaned)
      if (!validation.ok) {
        return badRequest(`Missing required field(s): ${validation.missing.join(', ')}`)
      }
      // Test the key before saving it (D7): a key the provider
      // rejects is never stored. Providers with no test keep today's
      // save behaviour — testIntegrationCredentials says so honestly,
      // and the save below only skips when a real test ran and failed.
      const saveTest = await testIntegrationCredentials(adapter, cleaned)
      if (verifyOperationFor(adapter.id) && !saveTest.ok) {
        return NextResponse.json({ error: saveTest.message }, { status: 400 })
      }
      const tested = Boolean(verifyOperationFor(adapter.id)) && saveTest.ok
      const id = await saveCredential(userId, adapter.credentialType, name, cleaned, adapter.id, { tested })
      const status = await buildConnectionStatus(adapter, userId)
      return NextResponse.json(
        {
          ...status,
          credentialId: id,
          note: tested
            ? `${adapter.displayName} answered the test, so this connection is marked tested.`
            : `${adapter.displayName} has no automatic test, so this key is saved but not tested yet.`,
        },
        { status: 201 },
      )
    }

    if (action === 'refresh') {
      if (!adapter.refreshCredentials) {
        return NextResponse.json(
          { error: `${adapter.displayName} has no refresh flow — its token cannot be refreshed; reconnect it instead.` },
          { status: 501 },
        )
      }
      const credential = await findProviderCredential(userId, adapter.credentialType, adapter.id)
      if (!credential) return NextResponse.json({ error: 'No credential saved for this integration' }, { status: 404 })
      const current = await getCredential(userId, credential.id)
      if (!current) return NextResponse.json({ error: 'Credential not found' }, { status: 404 })
      let updated: Record<string, unknown>
      try {
        updated = await adapter.refreshCredentials(current.fields, {})
      } catch (error) {
        const message = error instanceof IntegrationError ? error.message : 'Refresh failed.'
        return NextResponse.json({ error: message }, { status: 502 })
      }
      // Lane D: adapter-returned fields are re-validated before saving.
      if (
        !updated || typeof updated !== 'object' || Array.isArray(updated) ||
        Object.values(updated).some((v) => typeof v !== 'string' || v.length > 8192)
      ) {
        return NextResponse.json({ error: 'Refresh failed.' }, { status: 502 })
      }
      await saveCredential(userId, adapter.credentialType, current.name, updated, adapter.id)
      return NextResponse.json(await buildConnectionStatus(adapter, userId))
    }

    return badRequest("action must be 'test' (with fields), 'connect' (with credentialId or fields) or 'refresh'")
  } catch (error) {
    logError('integrations connect failed', error)
    return errorResponse(error, 'Failed to connect integration. Try again.')
  }
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const guarded = await guardMutation(request)
  if (guarded) return guarded
  try {
    const { provider } = await params
    const adapter = await loadAdapter(provider)
    if (!adapter) return NextResponse.json({ error: 'Unknown integration.' }, { status: 404 })
    const auth = await getOptionalAuth()
    // Database/config fault during verification: plain 503, never 401/guest.
    if (auth instanceof NextResponse) return auth
    if (auth === 'invalid' || auth === 'guest') return loginRequiredResponse()
    const userId = auth.userId

    const credential = await findProviderCredential(userId, adapter.credentialType, adapter.id)
    if (!credential) return NextResponse.json({ error: 'No credential saved for this integration' }, { status: 404 })
    // The Google row is shared by every Google app: disconnecting it
    // disconnects them all, so it needs an explicit confirmation that
    // names the affected apps.
    if (adapter.credentialType === SHARED_GOOGLE_TYPE) {
      const body = await request.json().catch(() => null)
      if (!body || body.confirmShared !== true) {
        const affected = GOOGLE_PROVIDERS.map((id) => providerDisplayName(id))
        return NextResponse.json(
          {
            error: `This Google connection is shared by ${affected.join(', ')}. Disconnecting it disconnects all of them. Confirm to continue.`,
            code: 'confirm_shared',
            affected,
          },
          { status: 409 },
        )
      }
    }
    // Revoke at the provider first (best-effort — a provider outage
    // must not block disconnect), then DETACH the local row: it stays
    // in Credentials, serving no app, until reconnected or deleted.
    let revoked = false
    let revokeAttempted = false
    if (adapter.revokeCredentials) {
      const current = await getCredential(userId, credential.id)
      if (current) {
        revokeAttempted = true
        try {
          revoked = (await adapter.revokeCredentials(current.fields, {})).revoked
        } catch {
          revoked = false
        }
      }
    }
    const detached = await detachCredential(userId, credential.id)
    if (!detached) return NextResponse.json({ error: 'Credential not found' }, { status: 404 })
    const note = revoked
      ? `${adapter.displayName} is disconnected and the key was revoked at the provider. The saved row stays in Credentials; reconnecting will need a fresh key.`
      : revokeAttempted
        ? `${adapter.displayName} is disconnected here, but the provider did not confirm revoking the key — it may still be live at ${adapter.displayName}. The saved row stays in Credentials; delete it there or revoke the key at the provider to kill it.`
        : `${adapter.displayName} is disconnected here. The key was not revoked at the provider (this app offers no revoke), so it may still be live there. The saved row stays in Credentials; delete it there or revoke the key at the provider to kill it.`
    return NextResponse.json({ success: true, disconnected: true, detached: true, revoked, note })
  } catch (error) {
    logError('integrations disconnect failed', error)
    return errorResponse(error, 'Failed to disconnect integration. Try again.')
  }
}

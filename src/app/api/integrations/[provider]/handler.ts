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
 *            (best-effort) and delete the stored credential row.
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
import { adoptCredentialProvider, deleteCredential, getCredential, saveCredential } from '@/lib/credentials/store'
import { testIntegrationCredentials, verifyOperationFor } from '@/lib/integrations/verify'
import { IntegrationError } from '@/lib/integrations/errors'

const MAX_NAME_LENGTH = 100
const MAX_FIELD_LENGTH = 4096

type RouteParams = { params: Promise<{ provider: string }> }

async function loadAdapter(provider: string) {
  return getIntegration(provider) ?? null
}

function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 })
}

export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const { provider } = await params
    const adapter = await loadAdapter(provider)
    if (!adapter) return NextResponse.json({ error: `Unknown integration: ${provider}` }, { status: 404 })
    const auth = await getOptionalAuth()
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
    console.error('[integrations] status failed:', error)
    return NextResponse.json({ error: 'Failed to read integration status' }, { status: 500 })
  }
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const { provider } = await params
    const adapter = await loadAdapter(provider)
    if (!adapter) return NextResponse.json({ error: `Unknown integration: ${provider}` }, { status: 404 })
    const auth = await getOptionalAuth()
    if (auth === 'invalid' || auth === 'guest') return loginRequiredResponse()
    const userId = auth.userId

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return badRequest('Invalid request body')
    }
    const action = typeof body.action === 'string' ? body.action : ''
    const credentialType = INTEGRATION_CREDENTIAL_TYPES[adapter.credentialType]
    if (!credentialType) return badRequest(`Unknown credential type for ${adapter.displayName}`)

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
      const result = await testIntegrationCredentials(adapter, fields)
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
      if (!existing.providerId) {
        await adoptCredentialProvider(userId, body.credentialId, adapter.id)
      }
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
      const validation = adapter.validateCredentials(fields)
      if (!validation.ok) {
        return badRequest(`Missing required field(s): ${validation.missing.join(', ')}`)
      }
      // Test the key before saving it (D7): a key the provider
      // rejects is never stored. Providers with no test keep today's
      // save behaviour — testIntegrationCredentials says so honestly,
      // and the save below only skips when a real test ran and failed.
      const saveTest = await testIntegrationCredentials(adapter, fields)
      if (verifyOperationFor(adapter.id) && !saveTest.ok) {
        return NextResponse.json({ error: saveTest.message }, { status: 400 })
      }
      const id = await saveCredential(userId, adapter.credentialType, name, fields, adapter.id)
      const status = await buildConnectionStatus(adapter, userId)
      return NextResponse.json({ ...status, credentialId: id }, { status: 201 })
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
      await saveCredential(userId, adapter.credentialType, current.name, updated, adapter.id)
      return NextResponse.json(await buildConnectionStatus(adapter, userId))
    }

    return badRequest("action must be 'test' (with fields), 'connect' (with credentialId or fields) or 'refresh'")
  } catch (error) {
    console.error('[integrations] connect failed:', error)
    return NextResponse.json({ error: 'Failed to connect integration' }, { status: 500 })
  }
}

export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  try {
    const { provider } = await params
    const adapter = await loadAdapter(provider)
    if (!adapter) return NextResponse.json({ error: `Unknown integration: ${provider}` }, { status: 404 })
    const auth = await getOptionalAuth()
    if (auth === 'invalid' || auth === 'guest') return loginRequiredResponse()
    const userId = auth.userId

    const credential = await findProviderCredential(userId, adapter.credentialType, adapter.id)
    if (!credential) return NextResponse.json({ error: 'No credential saved for this integration' }, { status: 404 })
    // Revoke at the provider first (best-effort — a provider outage
    // must not block disconnect), then delete the local row.
    let revoked = false
    if (adapter.revokeCredentials) {
      const current = await getCredential(userId, credential.id)
      if (current) {
        try {
          revoked = (await adapter.revokeCredentials(current.fields, {})).revoked
        } catch {
          revoked = false
        }
      }
    }
    const deleted = await deleteCredential(userId, credential.id)
    if (!deleted) return NextResponse.json({ error: 'Credential not found' }, { status: 404 })
    return NextResponse.json({ success: true, disconnected: true, revoked })
  } catch (error) {
    console.error('[integrations] disconnect failed:', error)
    return NextResponse.json({ error: 'Failed to disconnect integration' }, { status: 500 })
  }
}

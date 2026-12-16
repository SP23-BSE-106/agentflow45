/**
 * Integration SDK — connection status (AF-011).
 *
 * One user's connection to a provider is one saved credential row of
 * the adapter's type, scoped to that provider (L1): rows carry an
 * optional `providerId`, so two providers sharing a credential type
 * (e.g. dropbox and box, both `apiToken`) keep separate rows —
 * connecting one no longer re-points the other's status, and
 * disconnecting one no longer deletes the other's row. A provider
 * resolves to its own row first, then to a provider-less (legacy)
 * row, and — for `googleOAuth2` only — to any row of the type, since
 * one Google account authorises Gmail, Sheets, Drive, … together
 * by design. Status answers never carry key material — only whether
 * a credential exists and which stored row it is.
 *
 * OAuth honesty: `oauthFlowAvailable` is true only when the platform
 * actually has an OAuth app configured (GOOGLE_CLIENT_ID set) for a
 * Google adapter. Otherwise users connect by saving their own token
 * (BYOK, same as stored provider keys) and the status says so — a
 * redirect-based OAuth flow is never faked.
 */

import { listCredentials } from '@/lib/credentials/store'
import type { IntegrationAdapter, IntegrationConnectionStatus } from './types'

/**
 * The user's credential row for one provider: its own row first, then
 * a provider-less (legacy) row, then — for googleOAuth2 only — any row
 * of the type (Google sharing is by design). Returns null when no row
 * can serve this provider.
 */
export async function findProviderCredential(
  userId: string,
  credentialType: string,
  providerId?: string,
): Promise<{ id: string; name: string } | null> {
  const rows = await listCredentials(userId)
  const typed = rows.filter((entry) => entry.type === credentialType)
  if (providerId) {
    const own = typed.find((entry) => entry.providerId === providerId)
    if (own) return { id: own.id, name: own.name }
  }
  const legacy = typed.find((entry) => !entry.providerId)
  if (legacy) return { id: legacy.id, name: legacy.name }
  if (credentialType === 'googleOAuth2') {
    const any = typed[0]
    return any ? { id: any.id, name: any.name } : null
  }
  return null
}

function oauthFlowAvailable(adapter: IntegrationAdapter): boolean {
  if (adapter.auth.kind !== 'oauth2') return false
  // Google OAuth app: only when the platform itself has a client id.
  // No client id configured means no authorization-code flow exists.
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_ID.trim())
}

export async function buildConnectionStatus(
  adapter: IntegrationAdapter,
  userId: string | null,
): Promise<IntegrationConnectionStatus> {
  const credential = userId ? await findProviderCredential(userId, adapter.credentialType, adapter.id) : null
  return {
    id: adapter.id,
    displayName: adapter.displayName,
    logo: adapter.logo,
    category: adapter.category,
    connected: credential !== null,
    credentialId: credential?.id ?? null,
    credentialName: credential?.name ?? null,
    credentialType: adapter.credentialType,
    oauthFlowAvailable: oauthFlowAvailable(adapter),
    operations: adapter.operations.map((op) => op.name),
    webhooks: adapter.webhooks,
  }
}

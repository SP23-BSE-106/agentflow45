/**
 * Integration SDK — connection status.
 *
 * One user's connection to a provider is one saved credential row scoped
 * to that provider. Resolution rules (connections honesty):
 * - the provider's own row (providerId === adapter.id), not detached;
 * - else, for `googleOAuth2` only, the shared Google row (one Google
 *   account authorises every Google app by design);
 * - else, when the credential type belongs to exactly ONE provider, a
 *   provider-less legacy row of that type (it can only be that app's).
 * A provider-less row of a SHARED type (apiToken, oauth2AccessToken,
 * apiKey, selfHostedToken) belongs to no app: it never marks any app
 * connected until explicitly linked/adopted. Detached rows (after
 * Disconnect) never count as connected.
 *
 * Status never carries key material. `tested` is true only when a real
 * provider test passed for the stored fields (testedAt on the row);
 * a merely saved key reports connected-but-untested, never "verified".
 *
 * OAuth honesty: there is no authorization-code flow in this build, so
 * `oauthFlowAvailable` is always false and users connect by saving
 * their own token (BYOK). A login OAuth client id is not an integration
 * OAuth flow and must not claim one exists.
 */

import { listCredentials, type CredentialListEntry } from '@/lib/credentials/store'
import { SHARED_GOOGLE_TYPE, uniqueProviderForType } from '@/lib/credentials/providerMap'
import type { IntegrationAdapter, IntegrationConnectionStatus } from './types'

export type ProviderCredential = {
  id: string
  name: string
  tested: boolean
  testedAt: string | null
}

/** Resolve one provider's credential row from a preloaded list. */
export function resolveProviderCredential(
  rows: CredentialListEntry[],
  credentialType: string,
  providerId?: string,
): ProviderCredential | null {
  const typed = rows.filter((entry) => entry.type === credentialType && !entry.detached)
  const pick = (entry: CredentialListEntry | undefined): ProviderCredential | null =>
    entry
      ? {
          id: entry.id,
          name: entry.name,
          tested: Boolean(entry.testedAt),
          testedAt: entry.testedAt ?? null,
        }
      : null
  if (providerId) {
    const own = typed.find((entry) => entry.providerId === providerId)
    if (own) return pick(own)
  }
  if (credentialType === SHARED_GOOGLE_TYPE) {
    return pick(typed[0])
  }
  // Legacy fallback only when the type can belong to just one app.
  if (providerId && uniqueProviderForType(credentialType) === providerId) {
    return pick(typed.find((entry) => !entry.providerId))
  }
  return null
}

/** The user's credential row for one provider, or null. */
export async function findProviderCredential(
  userId: string,
  credentialType: string,
  providerId?: string,
): Promise<ProviderCredential | null> {
  const rows = await listCredentials(userId)
  return resolveProviderCredential(rows, credentialType, providerId)
}

export async function buildConnectionStatus(
  adapter: IntegrationAdapter,
  userId: string | null,
  preloadedRows?: CredentialListEntry[],
): Promise<IntegrationConnectionStatus> {
  const credential = userId
    ? preloadedRows
      ? resolveProviderCredential(preloadedRows, adapter.credentialType, adapter.id)
      : await findProviderCredential(userId, adapter.credentialType, adapter.id)
    : null
  return {
    id: adapter.id,
    displayName: adapter.displayName,
    logo: adapter.logo,
    category: adapter.category,
    connected: credential !== null,
    credentialId: credential?.id ?? null,
    credentialName: credential?.name ?? null,
    credentialType: adapter.credentialType,
    tested: credential?.tested ?? false,
    testedAt: credential?.testedAt ?? null,
    // No authorization-code flow exists in this build (BYOK only).
    oauthFlowAvailable: false,
    operations: adapter.operations.map((op) => op.name),
    webhooks: adapter.webhooks,
  }
}

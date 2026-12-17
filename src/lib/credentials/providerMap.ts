/**
 * Provider ↔ credential-type map (connections honesty).
 *
 * Pure data derived from the client-safe catalog metadata plus the four
 * hand-written adapters, so credential code (store, picker, prompt,
 * missing-credential checks) can answer "which app does this row belong
 * to?" without importing the server-only integration SDK barrel.
 *
 * A credential TYPE is shared when more than one provider uses it
 * (apiToken, oauth2AccessToken, apiKey, selfHostedToken). A provider-less
 * (legacy) row of a shared type belongs to NO app until it is explicitly
 * linked/adopted — it must never mark every app of that type connected.
 * `googleOAuth2` is the one deliberate exception: one Google account
 * authorises every Google app together.
 */

import { INTEGRATION_NODE_META } from '@/lib/integrations/catalog-meta'

export const SHARED_GOOGLE_TYPE = 'googleOAuth2'

/** The four hand-written adapters are not in the generated metadata. */
const HAND_WRITTEN: Record<string, { displayName: string; credentialType: string }> = {
  gmail: { displayName: 'Gmail', credentialType: 'googleOAuth2' },
  googleSheets: { displayName: 'Google Sheets', credentialType: 'googleOAuth2' },
  googleDrive: { displayName: 'Google Drive', credentialType: 'googleOAuth2' },
  slack: { displayName: 'Slack', credentialType: 'slackBotToken' },
}

export const PROVIDER_CREDENTIAL_TYPE: Record<string, string> = {}
export const PROVIDER_DISPLAY_NAME: Record<string, string> = {}
for (const meta of INTEGRATION_NODE_META) {
  PROVIDER_CREDENTIAL_TYPE[meta.id] = meta.credentialType
  PROVIDER_DISPLAY_NAME[meta.id] = meta.displayName
}
for (const [id, entry] of Object.entries(HAND_WRITTEN)) {
  PROVIDER_CREDENTIAL_TYPE[id] = entry.credentialType
  PROVIDER_DISPLAY_NAME[id] = entry.displayName
}

/** credentialType -> provider ids using it. */
export const TYPE_PROVIDERS: Record<string, string[]> = {}
for (const [providerId, type] of Object.entries(PROVIDER_CREDENTIAL_TYPE)) {
  ;(TYPE_PROVIDERS[type] ??= []).push(providerId)
}

/** Providers that share the one Google credential, by design. */
export const GOOGLE_PROVIDERS: string[] = TYPE_PROVIDERS[SHARED_GOOGLE_TYPE] ?? []

export function providersForType(type: string): string[] {
  return TYPE_PROVIDERS[type] ?? []
}

/** True when several apps use this type and it is not the Google type:
 *  a provider-less row of such a type belongs to no app. */
export function isSharedNonGoogleType(type: string): boolean {
  return type !== SHARED_GOOGLE_TYPE && providersForType(type).length > 1
}

/** The one provider using this type, or null when zero/several do. */
export function uniqueProviderForType(type: string): string | null {
  const providers = providersForType(type)
  return providers.length === 1 ? providers[0] : null
}

export function providerDisplayName(providerId: string): string {
  return PROVIDER_DISPLAY_NAME[providerId] ?? providerId
}

/**
 * Missing-credential entries are plain type names when the type belongs
 * to one app (or Google), and `type@providerId` when several apps share
 * the type, so the prompt can save the key for the right app instead of
 * a provider-less row that connects nothing.
 */
export function missingEntryFor(type: string, providerId: string): string {
  return isSharedNonGoogleType(type) ? `${type}@${providerId}` : type
}

export function parseMissingEntry(entry: string): { type: string; providerId: string | null } {
  const at = entry.lastIndexOf('@')
  if (at > 0) {
    const type = entry.slice(0, at)
    const providerId = entry.slice(at + 1)
    if (PROVIDER_CREDENTIAL_TYPE[providerId] === type) return { type, providerId }
  }
  return { type: entry, providerId: uniqueProviderForType(entry) }
}

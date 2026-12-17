/**
 * Integration SDK — shared types (AF-011).
 *
 * One adapter per external service. An adapter declares everything the
 * platform needs to use it — auth, credential type, operations with
 * input/output schemas, pagination, rate limits, retry policy, webhook
 * support — and the core execution engine never changes when an adapter
 * is added: nodes call `executeIntegration()` through the generic node
 * adapter (`src/lib/nodes/adapters/integration.ts`), which looks the
 * adapter up in the registry by id.
 *
 * No adapter ever sees a plaintext credential outside a single run:
 * credential fields arrive decrypted from the encrypted store, live
 * only in the call arguments, and are never logged or returned.
 */

import type { z } from 'zod'

/** How an adapter authenticates. `oauth2` = bearer access token from an
 *  OAuth2 credential (Google); `token` = a static token sent as a header
 *  (Slack bot token). No adapter invents a third kind. */
export type IntegrationAuthKind = 'oauth2' | 'token'

export type IntegrationAuth = {
  kind: IntegrationAuthKind
  /** OAuth2 scopes the provider needs (Google only). */
  scopes?: string[]
  /** OAuth2 authorization / token / revocation endpoints (Google only). */
  authUrl?: string
  tokenUrl?: string
  revokeUrl?: string
  /** Header the static token is sent in (`token` kind only). */
  header?: string
  /** Prefix before the token in that header, e.g. 'Bearer'. */
  prefix?: string
}

/** One operation an integration can perform. Input/output schemas are
 *  zod objects: the node executor validates node config against
 *  `inputSchema` before any network call, and the adapter validates the
 *  provider's reply against `outputSchema` when one is declared. */
export type IntegrationOperation = {
  name: string
  displayName: string
  description: string
  inputSchema: z.ZodTypeAny
  outputSchema?: z.ZodTypeAny
  /** The operation pages through results (list operations). */
  paginated?: boolean
  /** The operation registers or sends through a webhook. */
  webhook?: boolean
  /** Safe to retry after a 5xx/network failure (no duplicate side effect). */
  idempotent?: boolean
}

/** What an adapter call returns: the provider's data, plus a page token
 *  when the operation is paginated and more pages exist. */
export type IntegrationResult = {
  data: unknown
  nextPageToken?: string
}

/** Decrypted credential fields for one run, plus the transport to use.
 *  `transport` is injected by tests (stub); production always uses the
 *  SSRF-guarded fetch transport. */
export type IntegrationCallContext = {
  credentials: Record<string, unknown>
  transport?: IntegrationTransport
  /** Retry budget for this call (defaults to the adapter's policy). */
  maxRetries?: number
  /** Base backoff in ms (defaults to the adapter's policy; tests use 0). */
  retryBaseMs?: number
}

/** The one adapter contract. Every integration implements all of it;
 *  `refreshCredentials` / `revokeCredentials` are optional only for
 *  token-kind adapters that have no refresh or revoke endpoint. */
export type IntegrationAdapter = {
  id: string
  displayName: string
  /** Brand logo path, served from public/: `/integrations/<slug>.svg`
   *  (one real brand SVG per app, downloaded from Simple Icons). */
  logo: string
  /** Catalog category, e.g. 'Communication' or 'Developer Tools'. */
  category: string
  /** Credential type name, as stored in the encrypted credential store
   *  (see `src/lib/integrations/credentials.ts`). */
  credentialType: string
  auth: IntegrationAuth
  baseUrl: string
  /** True when the provider offers webhook registration / delivery. */
  webhooks: boolean
  /** How many times a 429/5xx call is retried (default 3). */
  maxRetries: number
  operations: IntegrationOperation[]
  /** Validate credential fields without a network call. */
  validateCredentials: (fields: Record<string, unknown>) => { ok: boolean; missing: string[] }
  /** Run one operation. Throws IntegrationError (never a raw fetch error). */
  execute: (operation: string, input: Record<string, unknown>, ctx: IntegrationCallContext) => Promise<IntegrationResult>
  /** Exchange a refresh token for a fresh access token. Returns the
   *  updated fields (merged over the old ones). */
  refreshCredentials?: (
    fields: Record<string, unknown>,
    ctx: Pick<IntegrationCallContext, 'transport' | 'retryBaseMs'>,
  ) => Promise<Record<string, unknown>>
  /** Revoke the credential at the provider (best-effort). Returns
   *  whether the provider confirmed the revocation. */
  revokeCredentials?: (
    fields: Record<string, unknown>,
    ctx: Pick<IntegrationCallContext, 'transport' | 'retryBaseMs'>,
  ) => Promise<{ revoked: boolean }>
}

/** One request through the transport. `body` is already a string. */
export type TransportRequest = {
  method: string
  url: string
  headers?: Record<string, string>
  body?: string
}

export type TransportResponse = {
  status: number
  headers: Record<string, string>
  text: string
}

export type IntegrationTransport = (req: TransportRequest) => Promise<TransportResponse>

/** Connection status as returned by GET /api/integrations. Never
 *  carries key material — only whether a credential exists and which
 *  stored row it is. */
export type IntegrationConnectionStatus = {
  id: string
  displayName: string
  /** Brand logo path (`/integrations/<slug>.svg`) and catalog category —
   *  the connections list carries them so the UI never guesses a logo. */
  logo: string
  category: string
  connected: boolean
  credentialId: string | null
  credentialName: string | null
  credentialType: string
  /** True only when a real provider test passed for the stored fields. */
  tested: boolean
  testedAt: string | null
  /** OAuth2 is a real authorization-code flow only when an OAuth app
   *  is configured; otherwise users connect by saving their own token
   *  (BYOK), and this is false. Never faked. */
  oauthFlowAvailable: boolean
  operations: string[]
  webhooks: boolean
}

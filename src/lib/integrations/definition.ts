/**
 * Integration SDK — declarative connector definitions (AF-021).
 *
 * Tier-2 apps are data, not code: one `ConnectorDefinition` per app
 * (id, displayName, category, logo slug, credential type, auth, base
 * URL, operations as {method, path template, zod inputSchema}) and ONE
 * generic executor (`adapterFromDefinition`) that interprets them on
 * the existing SSRF-guarded transport. No per-app code is generated
 * and no endpoint is faked: an operation is only listed when its
 * method + path match the provider's real public API, and the
 * parameterized catalog test proves request construction (method +
 * URL + auth) for every entry through the stub transport.
 *
 * Auth kinds stay `oauth2` | `token` (the SDK's two kinds). How the
 * token travels is the definition's `placement`: a header (default
 * `Authorization: Bearer <token>`, or a provider header such as
 * `X-Figma-Token` / `Api-Key` with an empty prefix) or a query param
 * (e.g. `api_key`, `appid`). `extraHeaders` / `extraQuery` carry
 * provider headers/params whose values are `{field}` templates
 * resolved from the credential fields, or literals.
 */

import { z } from 'zod'

import { IntegrationError, scrubIntegrationError, scrubSecrets } from './errors'
import { callJson, errorPayloadMessage, getDefaultTransport, isIdempotentMethod, withRetry } from './transport'
import { validateIntegrationCredentialFields } from './credentials'
import { validateOperationInput } from './validate'
import type {
  IntegrationAdapter,
  IntegrationAuthKind,
  IntegrationCallContext,
  IntegrationResult,
} from './types'
import { requireCredentialField } from './adapters/shared'

export type DefinitionAuth = {
  kind: IntegrationAuthKind
  /** Credential field holding the token/key. */
  field: string
  /** Where the credential travels: a header, a query parameter, or
   *  'none' (the credential travels only via `bodyCredentials`, e.g.
   *  Plaid's client_id/secret in the JSON body). */
  placement: 'header' | 'query' | 'none'
  /** Header name for placement 'header' (default 'Authorization'). */
  header?: string
  /** Prefix before the token in that header, e.g. 'Bearer' (default
   *  'Bearer' for Authorization, '' for provider headers). */
  prefix?: string
  /** Query parameter name for placement 'query' (default 'api_key'). */
  param?: string
  /** Extra headers: values are `{field}` templates resolved from the
   *  credential fields, or literals (e.g. '2023-06-01'). */
  extraHeaders?: Record<string, string>
  /** Extra query params, same `{field}` templating. */
  extraQuery?: Record<string, string>
  /** OAuth2 scopes the provider needs (kind 'oauth2' only). */
  scopes?: string[]
  /** Credential field holding the account email for HTTP Basic auth
   *  (Jira/Zendesk API tokens). When the credential carries that field,
   *  auth is `Basic base64(email<basicEmailSuffix>:token)`; without it
   *  the token is sent with the normal header/prefix (OAuth bearer). */
  basicEmailField?: string
  /** Appended to the email in the Basic username (Zendesk: '/token'). */
  basicEmailSuffix?: string
}

export type DefinitionOperation = {
  name: string
  displayName: string
  description: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Path template, e.g. '/repos/{owner}/{repo}'. Placeholders resolve
   *  from the validated input first, then from credential fields. */
  path: string
  inputSchema: z.ZodTypeAny
  /** Input fields sent as query params (GET). Use `queryMap` to rename
   *  an input field to the provider's parameter name. */
  query?: string[]
  /** Input field -> provider query parameter name. */
  queryMap?: Record<string, string>
  /** Query params always sent with this operation. */
  fixedQuery?: Record<string, string>
  /** Input fields sent as the request body (non-GET). 'all' (the
   *  default) sends every validated field not used in the path. */
  body?: string[] | 'all'
  /** When set, the request body IS this input field's value (an object
   *  or array), sent as JSON — for APIs whose body is one value, e.g.
   *  a row array. Incompatible with bodyFormat 'form'. */
  bodyField?: string
  /** Body encoding: 'json' (default) or 'form' (application/x-www-form-urlencoded). */
  bodyFormat?: 'json' | 'form'
  /** When set, the request body IS this JSON template with `{field}`
   *  placeholders replaced by the JSON-encoded validated input value.
   *  Placeholders sit inside the GraphQL query string (a JSON-string
   *  context), so the encoded value is itself escaped for that context
   *  — write placeholders bare, e.g. `text: {text}`, and a string
   *  value arrives in the query as `"…"`. GraphQL braces are written
   *  with spaces (`{ id }`); every `{name}` token with no spaces must
   *  be a declared input field, or validation fails. POST only;
   *  incompatible with `body` / `bodyField` / `bodyFormat: 'form'`.
   *  A string placeholder in a raw-JSON position (outside a string)
   *  is not supported — use it only inside the query string. */
  bodyTemplate?: string
  /** Credential field names merged into a JSON body (APIs that need
   *  key material in the body, e.g. Plaid's client_id/secret). */
  bodyCredentials?: string[]
  /** The operation pages through results (list operations). */
  paginated?: boolean
  /** The operation registers or sends through a webhook. */
  webhook?: boolean
  /** Path placeholders whose `/` separators are preserved: the value
   *  is a multi-segment provider path (e.g. a Firestore document path
   *  `collection/doc/…`), so each `/`-separated segment is encoded
   *  on its own and the slashes reach the provider literally. Any
   *  placeholder not listed here is encoded whole, as before. */
  rawPathParams?: string[]
  outputSchema?: z.ZodTypeAny
  /** Safe to retry (default: GET/PUT/DELETE yes, POST/PATCH no). */
  idempotent?: boolean
  /** HTTP-200 error payload shape to check before reporting success. */
  errorPayload?: 'graphql' | 'vonageMessages'
}

export type ConnectorDefinition = {
  id: string
  displayName: string
  category: string
  /** Simple Icons slug — the logo file is `public/integrations/<slug>.svg`. */
  logoSlug: string
  credentialType: string
  auth: DefinitionAuth
  /** Scheme + host (and any fixed base path) of the provider's API. */
  baseUrl: string
  /** When set, the base URL comes from this credential field instead
   *  (self-hosted / per-instance APIs: Jira, Salesforce, Shopify…). */
  baseUrlField?: string
  webhooks?: boolean
  maxRetries?: number
  operations: DefinitionOperation[]
}

/** Structural validation of a definition (no network, no secrets).
 *  Returns the issues; an empty list means the definition is valid. */
export function validateConnectorDefinition(def: ConnectorDefinition): string[] {
  const issues: string[] = []
  const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  if (!nonEmpty(def.id)) issues.push('id must be a non-empty string')
  if (!nonEmpty(def.displayName)) issues.push('displayName must be a non-empty string')
  if (!nonEmpty(def.category)) issues.push('category must be a non-empty string')
  if (!nonEmpty(def.logoSlug) || !/^[a-z0-9][a-z0-9-]*$/.test(def.logoSlug)) {
    issues.push('logoSlug must be a lowercase slug (letters, digits, hyphens)')
  }
  if (!nonEmpty(def.credentialType)) issues.push('credentialType must be a non-empty string')
  if (!def.auth || (def.auth.kind !== 'oauth2' && def.auth.kind !== 'token')) {
    issues.push('auth.kind must be oauth2 or token')
  }
  if (def.auth && !nonEmpty(def.auth.field)) issues.push('auth.field must be a non-empty string')
  if (def.auth && def.auth.placement !== 'header' && def.auth.placement !== 'query' && def.auth.placement !== 'none') {
    issues.push('auth.placement must be header, query, or none')
  }
  if (!nonEmpty(def.baseUrl)) {
    issues.push('baseUrl must be a non-empty string')
  } else {
    try {
      const parsed = new URL(def.baseUrl)
      if (parsed.protocol !== 'https:') issues.push('baseUrl must use https')
    } catch {
      issues.push('baseUrl must be a valid URL')
    }
  }
  if (!Array.isArray(def.operations) || def.operations.length === 0) {
    issues.push('operations must be a non-empty array')
    return issues
  }
  const names = new Set<string>()
  for (const op of def.operations) {
    if (!nonEmpty(op.name)) {
      issues.push('every operation needs a non-empty name')
      continue
    }
    if (names.has(op.name)) issues.push(`duplicate operation name: ${op.name}`)
    names.add(op.name)
    if (!nonEmpty(op.displayName)) issues.push(`operation ${op.name}: displayName must be non-empty`)
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(op.method)) {
      issues.push(`operation ${op.name}: method must be GET/POST/PUT/PATCH/DELETE`)
    }
    if (!nonEmpty(op.path) || !op.path.startsWith('/')) {
      issues.push(`operation ${op.name}: path must start with /`)
    }
    if (op.bodyField && op.bodyFormat === 'form') {
      issues.push(`operation ${op.name}: bodyField is incompatible with bodyFormat 'form'`)
    }
    if (op.bodyTemplate !== undefined) {
      if (typeof op.bodyTemplate !== 'string' || !op.bodyTemplate.trim()) {
        issues.push(`operation ${op.name}: bodyTemplate must be a non-empty string`)
      } else {
        if (op.method !== 'POST') {
          issues.push(`operation ${op.name}: bodyTemplate is only valid with method POST`)
        }
        if (op.body !== undefined || op.bodyField) {
          issues.push(`operation ${op.name}: bodyTemplate cannot be combined with body/bodyField`)
        }
        if (op.bodyFormat === 'form') {
          issues.push(`operation ${op.name}: bodyTemplate cannot be combined with bodyFormat 'form'`)
        }
        // Every {name} token with no spaces must be a declared input
        // field; GraphQL braces are written with spaces ({ id }), so
        // they never match this pattern.
        const inputKeys =
          op.inputSchema instanceof z.ZodObject ? Object.keys(op.inputSchema.shape) : []
        for (const match of op.bodyTemplate.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
          if (!inputKeys.includes(match[1])) {
            issues.push(
              `operation ${op.name}: bodyTemplate placeholder {${match[1]}} is not a declared input field (write GraphQL braces with spaces, e.g. { id })`,
            )
          }
        }
      }
    }
    const pathParams = new Set([...op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]))
    for (const name of op.rawPathParams ?? []) {
      if (!pathParams.has(name)) {
        issues.push(`operation ${op.name}: rawPathParams entry '${name}' is not a placeholder in path`)
      }
    }
    if (!(op.inputSchema instanceof z.ZodType)) {
      issues.push(`operation ${op.name}: inputSchema must be a zod schema`)
    }
  }
  return issues
}

/** Join a base URL and an absolute path without dropping a base path
 *  (unlike `new URL(path, base)`, which does). */
export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

function substituteTemplate(
  provider: string,
  template: string,
  values: Record<string, unknown>,
  what: string,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
    const value = values[name]
    if (typeof value !== 'string' || !value) {
      throw new IntegrationError(provider, 'validation', `${what} template needs a non-empty {${name}}.`)
    }
    return value
  })
}

/** Resolve a path template's `{placeholders}` from the validated input
 *  first, then from credential fields (realm/account ids live there).
 *  A placeholder listed in `rawParams` is a multi-segment provider
 *  path: each `/`-separated segment is encoded on its own and the
 *  slashes are preserved. Every other placeholder is encoded whole. */
function resolvePath(
  provider: string,
  template: string,
  input: Record<string, unknown>,
  credentials: Record<string, unknown>,
  rawParams: Set<string> = new Set(),
): string {
  const missing: string[] = []
  const resolved = template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
    const encode = (value: string): string =>
      rawParams.has(name)
        ? value
            .split('/')
            .map((segment) => encodeURIComponent(segment))
            .join('/')
        : encodeURIComponent(value)
    const fromInput = input[name]
    if (fromInput !== undefined && fromInput !== null && String(fromInput) !== '') {
      return encode(String(fromInput))
    }
    const fromCreds = credentials[name]
    if (typeof fromCreds === 'string' && fromCreds) return encode(fromCreds)
    missing.push(name)
    return `{${name}}`
  })
  if (missing.length > 0) {
    throw new IntegrationError(
      provider,
      'validation',
      `Path needs value(s) for: ${missing.map((name) => `{${name}}`).join(', ')}.`,
    )
  }
  return resolved
}

function toStringRecord(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue
    out[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  return out
}

const PAGE_TOKEN_KEYS = ['nextPageToken', 'next_page_token', 'next_cursor', 'cursor']

function extractPageToken(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const record = json as Record<string, unknown>
  for (const key of PAGE_TOKEN_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/** Build a full `IntegrationAdapter` from a declarative definition.
 *  Throws on an invalid definition — a bad definition must fail at
 *  registration, never at first use. */
export function adapterFromDefinition(def: ConnectorDefinition): IntegrationAdapter {
  const issues = validateConnectorDefinition(def)
  if (issues.length > 0) {
    throw new Error(`Invalid connector definition '${def.id}': ${issues.join('; ')}`)
  }
  const provider = def.id
  const operations = def.operations.map((op) => ({
    name: op.name,
    displayName: op.displayName,
    description: op.description,
    inputSchema: op.inputSchema,
    outputSchema: op.outputSchema,
    paginated: op.paginated,
    webhook: op.webhook,
    idempotent: op.idempotent,
  }))
  return {
    id: def.id,
    displayName: def.displayName,
    logo: `/integrations/${def.logoSlug}.svg`,
    category: def.category,
    credentialType: def.credentialType,
    auth: {
      kind: def.auth.kind,
      header: def.auth.placement === 'header' ? (def.auth.header ?? 'Authorization') : undefined,
      prefix:
        def.auth.placement === 'header'
          ? (def.auth.prefix ?? ((def.auth.header ?? 'Authorization') === 'Authorization' ? 'Bearer' : ''))
          : undefined,
      scopes: def.auth.scopes,
    },
    baseUrl: def.baseUrl,
    webhooks: def.webhooks ?? false,
    maxRetries: def.maxRetries ?? 3,
    operations,
    validateCredentials(fields) {
      return validateIntegrationCredentialFields(def.credentialType, fields)
    },
    async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
      const op = def.operations.find((entry) => entry.name === operation)
      if (!op) {
        throw new IntegrationError(provider, 'validation', `${def.displayName} has no operation named "${operation}".`)
      }
      const validated = validateOperationInput(
        { name: op.name, displayName: op.displayName, description: op.description, inputSchema: op.inputSchema },
        input,
      )
      if (!validated.ok) {
        throw new IntegrationError(provider, 'validation', `${def.displayName} ${operation}: ${validated.issues.join('; ')}`)
      }
      const data = validated.data
      const credentials = ctx.credentials
      const baseUrl = def.baseUrlField
        ? requireCredentialField(provider, credentials, def.baseUrlField, 'base URL')
        : def.baseUrl
      if (def.baseUrlField) {
        let parsedBase: URL | null = null
        try {
          parsedBase = new URL(baseUrl)
        } catch {
          parsedBase = null
        }
        if (!parsedBase || parsedBase.protocol !== 'https:') {
          throw new IntegrationError(
            provider,
            'validation',
            `${def.displayName} base URL must be a public https address — plain http would send the key in clear text, and private or local-network hosts are blocked.`,
          )
        }
      }
      const path = resolvePath(provider, op.path, data, credentials, new Set(op.rawPathParams ?? []))
      const query: Record<string, string | number | undefined> = { ...(op.fixedQuery ?? {}) }
      if (op.method === 'GET') {
        for (const field of op.query ?? []) {
          const value = data[field]
          if (value !== undefined && value !== null && value !== '') {
            query[op.queryMap?.[field] ?? field] = String(value)
          }
        }
      }
      const headers: Record<string, string> = {}
      if (def.auth.placement !== 'none') {
        const token = requireCredentialField(provider, credentials, def.auth.field, 'credential')
        if (def.auth.placement === 'header') {
          const header = def.auth.header ?? 'Authorization'
          const email =
            def.auth.basicEmailField && typeof credentials[def.auth.basicEmailField] === 'string'
              ? (credentials[def.auth.basicEmailField] as string).trim()
              : ''
          if (email) {
            const username = `${email}${def.auth.basicEmailSuffix ?? ''}`
            headers[header] = `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`
          } else {
            const prefix = def.auth.prefix ?? (header === 'Authorization' ? 'Bearer' : '')
            headers[header] = prefix ? `${prefix} ${token}` : token
          }
        } else {
          query[def.auth.param ?? 'api_key'] = token
        }
      }
      for (const [name, template] of Object.entries(def.auth.extraHeaders ?? {})) {
        headers[name] = substituteTemplate(provider, template, credentials, `Header ${name}`)
      }
      for (const [name, template] of Object.entries(def.auth.extraQuery ?? {})) {
        query[name] = substituteTemplate(provider, template, credentials, `Query param ${name}`)
      }
      let body: string | undefined
      if (op.method !== 'GET') {
        if (op.bodyTemplate) {
          // GraphQL-style fixed body: every {field} is replaced by the
          // JSON-encoded validated input value. Placeholders sit inside
          // the query string (a JSON-string context), so the encoded
          // value is escaped again for that context: a string value
          // "test-org" is substituted as \"test-org\" and arrives in
          // the parsed query as "test-org". A placeholder left over
          // means its value was missing; the rendered body must parse
          // as JSON.
          let rendered = op.bodyTemplate
          for (const [key, value] of Object.entries(data)) {
            const encoded = JSON.stringify(value) ?? 'null'
            const escaped = encoded.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
            rendered = rendered.split(`{${key}}`).join(escaped)
          }
          const leftover = rendered.match(/\{([a-zA-Z0-9_]+)\}/)
          if (leftover) {
            throw new IntegrationError(
              provider,
              'validation',
              `${def.displayName} ${operation}: body template needs a value for {${leftover[1]}}.`,
            )
          }
          try {
            JSON.parse(rendered)
          } catch {
            throw new IntegrationError(
              provider,
              'validation',
              `${def.displayName} ${operation}: body template did not render valid JSON.`,
            )
          }
          headers['Content-Type'] = 'application/json'
          body = rendered
        } else if (op.bodyField) {
          // The body IS this field's value: an array stays an array
          // (credential fields cannot join an array); an object takes
          // the bodyCredentials merged into it.
          const value = data[op.bodyField]
          if (Array.isArray(value)) {
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(value)
          } else {
            const bodyObj: Record<string, unknown> =
              value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : {}
            for (const field of op.bodyCredentials ?? []) {
              const credentialValue = credentials[field]
              if (typeof credentialValue === 'string' && credentialValue) bodyObj[field] = credentialValue
            }
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(bodyObj)
          }
        } else {
          const pathParams = new Set([...op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]))
          const bodyObj: Record<string, unknown> = {}
          const fields =
            op.body === 'all' || !op.body
              ? Object.keys(data).filter((key) => !pathParams.has(key))
              : op.body
          for (const field of fields) {
            if (data[field] !== undefined) bodyObj[field] = data[field]
          }
          for (const field of op.bodyCredentials ?? []) {
            const value = credentials[field]
            if (typeof value === 'string' && value) bodyObj[field] = value
          }
          if (op.bodyFormat === 'form') {
            headers['Content-Type'] = 'application/x-www-form-urlencoded'
            body = new URLSearchParams(toStringRecord(bodyObj)).toString()
          } else {
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(bodyObj)
          }
        }
      }
      const url = new URL(joinUrl(baseUrl, path))
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
      }
      const transport = ctx.transport ?? getDefaultTransport()
      let result: Awaited<ReturnType<typeof callJson>>
      try {
        result = await withRetry(
          () => callJson(provider, transport, { method: op.method, url: url.toString(), headers, body }),
          {
            maxRetries: ctx.maxRetries ?? def.maxRetries ?? 3,
            baseMs: ctx.retryBaseMs ?? 200,
            idempotent: op.idempotent ?? isIdempotentMethod(op.method),
          },
        )
      } catch (error) {
        if (error instanceof IntegrationError) {
          throw scrubIntegrationError(error, Object.values(credentials))
        }
        throw error
      }
      const payloadKind =
        op.errorPayload ?? (op.bodyTemplate || op.path.includes('graphql') ? 'graphql' : null)
      if (payloadKind) {
        const payloadError = errorPayloadMessage(payloadKind, result.json)
        if (payloadError) {
          throw new IntegrationError(
            provider,
            'provider',
            scrubSecrets(
              `${def.displayName} ${operation} failed: ${payloadError}`,
              Object.values(credentials),
            ),
            { status: result.status },
          )
        }
      }
      if (op.outputSchema) {
        const parsed = op.outputSchema.safeParse(result.json)
        if (!parsed.success) {
          throw new IntegrationError(
            provider,
            'provider',
            `${def.displayName} ${operation} returned an unexpected shape.`,
          )
        }
      }
      return { data: result.json, nextPageToken: extractPageToken(result.json) }
    },
    // No refreshCredentials / revokeCredentials: token-kind credentials
    // do not refresh, and revocation is provider-specific. The route
    // answers 501 for refresh, honestly, and disconnect still deletes
    // the stored row.
  }
}

/**
 * HubSpot adapter (AF-021).
 *
 * HubSpot CRM API v3 over the SDK transport: list, read, and create
 * contacts, and list deals. Auth is a private app token
 * (`hubspotToken`) sent as a Bearer token.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { paginationInput, validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://api.hubapi.com'
const PROVIDER = 'hubspot'

const contactSchema = z.looseObject({
  id: z.string().optional(),
  properties: z.looseObject({}).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
})

const contactListSchema = z.looseObject({
  results: z.array(contactSchema).optional().default([]),
  paging: z.looseObject({}).optional(),
})

const dealSchema = z.looseObject({
  id: z.string().optional(),
  properties: z.looseObject({}).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
})

const dealListSchema = z.looseObject({
  results: z.array(dealSchema).optional().default([]),
  paging: z.looseObject({}).optional(),
})

export const hubspotAdapter: IntegrationAdapter = {
  id: 'hubspot',
  displayName: 'HubSpot',
  credentialType: 'hubspotToken',
  logo: '/integrations/hubspot.svg',
  category: 'CRM & Sales',
  auth: { kind: 'token' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'listContacts',
      displayName: 'List Contacts',
      description: 'List contacts.',
      inputSchema: z.object({ ...paginationInput }),
      outputSchema: contactListSchema,
      paginated: true,
    },
    {
      name: 'getContact',
      displayName: 'Get Contact',
      description: 'Read one contact by id.',
      inputSchema: z.object({ contactId: z.string().min(1) }),
      outputSchema: contactSchema,
    },
    {
      name: 'createContact',
      displayName: 'Create Contact',
      description: 'Create a contact. The properties object is the provider shape.',
      inputSchema: z.object({ properties: z.looseObject({}) }),
      outputSchema: contactSchema,
    },
    {
      name: 'listDeals',
      displayName: 'List Deals',
      description: 'List deals.',
      inputSchema: z.object({ ...paginationInput }),
      outputSchema: dealListSchema,
      paginated: true,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('hubspotToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? hubspotAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `HubSpot has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `HubSpot ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    let json: unknown
    let nextPageToken: string | undefined
    if (operation === 'listContacts') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/crm/v3/objects/contacts', {
          limit: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          after: typeof data.pageToken === 'string' ? data.pageToken : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'getContact') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/crm/v3/objects/contacts/${encodeURIComponent(String(data.contactId))}`),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'createContact') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/crm/v3/objects/contacts'),
        token,
        transport,
        body: { properties: data.properties },
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // listDeals
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/crm/v3/objects/deals', {
          limit: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          after: typeof data.pageToken === 'string' ? data.pageToken : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    }
    const parsed = json as { paging?: { next?: { after?: unknown } } }
    if (parsed && typeof parsed === 'object' && parsed.paging?.next?.after && typeof parsed.paging.next.after === 'string') {
      nextPageToken = parsed.paging.next.after
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `HubSpot ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: json, nextPageToken }
  },
}

export function registerHubspotAdapter(): void {
  registerIntegration(hubspotAdapter)
}

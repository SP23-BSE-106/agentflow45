/**
 * Airtable adapter (AF-021).
 *
 * Airtable API over the SDK transport: list, read, create, and update
 * records in a table. Auth is a personal access token (`airtableToken`)
 * sent as a Bearer token. Base and table ids are supplied per call,
 * the way the Airtable API addresses them in the path.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://api.airtable.com/v0'
const PROVIDER = 'airtable'

const recordSchema = z.looseObject({
  id: z.string().optional(),
  createdTime: z.string().optional(),
  fields: z.looseObject({}).optional(),
})

const listOutputSchema = z.looseObject({
  records: z.array(recordSchema).optional().default([]),
  offset: z.string().optional(),
})

export const airtableAdapter: IntegrationAdapter = {
  id: 'airtable',
  displayName: 'Airtable',
  credentialType: 'airtableToken',
  logo: '/integrations/airtable.svg',
  category: 'Data & Storage',
  auth: { kind: 'token' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'listRecords',
      displayName: 'List Records',
      description: 'List records in a table.',
      inputSchema: z.object({
        baseId: z.string().min(1),
        table: z.string().min(1),
        maxRecords: z.number().int().positive().optional(),
      }),
      outputSchema: listOutputSchema,
      paginated: true,
    },
    {
      name: 'getRecord',
      displayName: 'Get Record',
      description: 'Read one record by id.',
      inputSchema: z.object({
        baseId: z.string().min(1),
        table: z.string().min(1),
        recordId: z.string().min(1),
      }),
      outputSchema: recordSchema,
    },
    {
      name: 'createRecord',
      displayName: 'Create Record',
      description: 'Create a record. The fields object is the table shape.',
      inputSchema: z.object({
        baseId: z.string().min(1),
        table: z.string().min(1),
        fields: z.looseObject({}),
      }),
      outputSchema: recordSchema,
    },
    {
      name: 'updateRecord',
      displayName: 'Update Record',
      description: 'Update a record. The fields object is the table shape.',
      inputSchema: z.object({
        baseId: z.string().min(1),
        table: z.string().min(1),
        recordId: z.string().min(1),
        fields: z.looseObject({}),
      }),
      outputSchema: recordSchema,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('airtableToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? airtableAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Airtable has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Airtable ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    const tablePath = `/${encodeURIComponent(String(data.baseId))}/${encodeURIComponent(String(data.table))}`
    let json: unknown
    let nextPageToken: string | undefined
    if (operation === 'listRecords') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, tablePath, {
          maxRecords: typeof data.maxRecords === 'number' ? data.maxRecords : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
      const parsed = json as { offset?: unknown }
      nextPageToken = typeof parsed.offset === 'string' ? parsed.offset : undefined
    } else if (operation === 'getRecord') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `${tablePath}/${encodeURIComponent(String(data.recordId))}`),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'createRecord') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, tablePath),
        token,
        transport,
        body: { fields: data.fields },
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // updateRecord
      json = await authorizedJson(PROVIDER, {
        method: 'PATCH',
        url: buildUrl(BASE_URL, `${tablePath}/${encodeURIComponent(String(data.recordId))}`),
        token,
        transport,
        body: { fields: data.fields },
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Airtable ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: json, nextPageToken }
  },
}

export function registerAirtableAdapter(): void {
  registerIntegration(airtableAdapter)
}

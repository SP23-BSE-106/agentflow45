/**
 * Notion adapter (AF-021).
 *
 * Notion API 2022-06-28 over the SDK transport: search, read a page,
 * create a page, and query a database. Auth is an internal integration
 * token (`notionToken`) sent as a Bearer token with the Notion-Version
 * header the API requires on every call.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://api.notion.com/v1'
const PROVIDER = 'notion'
const NOTION_VERSION = '2022-06-28'

const pageSchema = z.looseObject({
  id: z.string().optional(),
  object: z.string().optional(),
  url: z.string().optional(),
  properties: z.looseObject({}).optional(),
})

const searchOutputSchema = z.looseObject({
  results: z.array(z.looseObject({})).optional().default([]),
  next_cursor: z.string().optional().nullable(),
  has_more: z.boolean().optional(),
})

const queryOutputSchema = z.looseObject({
  results: z.array(z.looseObject({})).optional().default([]),
  next_cursor: z.string().optional().nullable(),
  has_more: z.boolean().optional(),
})

export const notionAdapter: IntegrationAdapter = {
  id: 'notion',
  displayName: 'Notion',
  credentialType: 'notionToken',
  logo: '/integrations/notion.svg',
  category: 'Productivity',
  auth: { kind: 'token' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'search',
      displayName: 'Search',
      description: 'Search pages and databases by title.',
      inputSchema: z.object({ query: z.string().optional(), pageSize: z.number().int().positive().optional() }),
      outputSchema: searchOutputSchema,
      paginated: true,
    },
    {
      name: 'getPage',
      displayName: 'Get Page',
      description: 'Read one page by id.',
      inputSchema: z.object({ pageId: z.string().min(1) }),
      outputSchema: pageSchema,
    },
    {
      name: 'createPage',
      displayName: 'Create Page',
      description: 'Create a page under a parent page or database.',
      inputSchema: z.object({
        parent: z.looseObject({}),
        properties: z.looseObject({}),
      }),
      outputSchema: pageSchema,
    },
    {
      name: 'queryDatabase',
      displayName: 'Query Database',
      description: 'Query a database, optionally with a filter and sorts.',
      inputSchema: z.object({
        databaseId: z.string().min(1),
        filter: z.looseObject({}).optional(),
        sorts: z.array(z.looseObject({})).optional(),
      }),
      outputSchema: queryOutputSchema,
      paginated: true,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('notionToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? notionAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Notion has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Notion ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    const extraHeaders = { 'Notion-Version': NOTION_VERSION }
    let json: unknown
    let nextPageToken: string | undefined
    if (operation === 'search') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/search'),
        token,
        transport,
        body: { query: data.query, page_size: data.pageSize },
        extraHeaders,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
      const parsed = json as { next_cursor?: unknown }
      nextPageToken = typeof parsed.next_cursor === 'string' ? parsed.next_cursor : undefined
    } else if (operation === 'getPage') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/pages/${encodeURIComponent(String(data.pageId))}`),
        token,
        transport,
        extraHeaders,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'createPage') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/pages'),
        token,
        transport,
        body: { parent: data.parent, properties: data.properties },
        extraHeaders,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // queryDatabase
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, `/databases/${encodeURIComponent(String(data.databaseId))}/query`),
        token,
        transport,
        body: { filter: data.filter, sorts: data.sorts },
        extraHeaders,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
      const parsed = json as { next_cursor?: unknown }
      nextPageToken = typeof parsed.next_cursor === 'string' ? parsed.next_cursor : undefined
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Notion ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: json, nextPageToken }
  },
}

export function registerNotionAdapter(): void {
  registerIntegration(notionAdapter)
}

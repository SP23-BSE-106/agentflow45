/**
 * Google Sheets adapter (AF-012).
 *
 * Sheets API v4 over the SDK transport: read a range, append rows,
 * update a range, and create a spreadsheet. Auth is the shared Google
 * OAuth2 credential (`googleOAuth2`), so one Google account authorises
 * Gmail, Sheets, and Drive together. Values are plain JSON arrays of
 * rows; the node layer passes them through untouched.
 */

import { z } from 'zod'
import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, googleRefreshCredentials, googleRevokeCredentials, requireCredentialField } from './shared'

const BASE_URL = 'https://sheets.googleapis.com'
const PROVIDER = 'googleSheets'

const rowSchema = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
const valuesSchema = z.array(rowSchema)

const readOutputSchema = z.looseObject({
  range: z.string(),
  majorDimension: z.string().optional(),
  values: valuesSchema.optional().default([]),
})

const appendOutputSchema = z.looseObject({
  spreadsheetId: z.string(),
  tableRange: z.string().optional(),
  updates: z.looseObject({}).optional(),
})

const updateOutputSchema = z.looseObject({
  spreadsheetId: z.string(),
  updatedRange: z.string().optional(),
  updatedRows: z.number().optional(),
  updatedCells: z.number().optional(),
})

const createOutputSchema = z.looseObject({
  spreadsheetId: z.string(),
  spreadsheetUrl: z.string().optional(),
  properties: z.looseObject({}).optional(),
})

const valueInputOption = z.enum(['RAW', 'USER_ENTERED']).optional()

export const sheetsAdapter: IntegrationAdapter = {
  id: 'googleSheets',
  displayName: 'Google Sheets',
  credentialType: 'googleOAuth2',
  logo: '/integrations/googlesheets.svg',
  category: 'Productivity',
  auth: {
    kind: 'oauth2',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
  },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'readRange',
      displayName: 'Read Range',
      description: 'Read values from a range, e.g. Sheet1!A1:D10. Returns rows as arrays.',
      inputSchema: z.object({ spreadsheetId: z.string().min(1), range: z.string().min(1) }),
      outputSchema: readOutputSchema,
    },
    {
      name: 'appendValues',
      displayName: 'Append Rows',
      description: 'Append rows to the end of a table. Values are arrays of rows.',
      inputSchema: z.object({
        spreadsheetId: z.string().min(1),
        range: z.string().min(1),
        values: valuesSchema.min(1),
        valueInputOption,
      }),
      outputSchema: appendOutputSchema,
    },
    {
      name: 'updateValues',
      displayName: 'Update Range',
      description: 'Write values into a range, replacing what is there.',
      inputSchema: z.object({
        spreadsheetId: z.string().min(1),
        range: z.string().min(1),
        values: valuesSchema.min(1),
        valueInputOption,
      }),
      outputSchema: updateOutputSchema,
    },
    {
      name: 'createSpreadsheet',
      displayName: 'Create Spreadsheet',
      description: 'Create a new spreadsheet with the given title.',
      inputSchema: z.object({ title: z.string().min(1) }),
      outputSchema: createOutputSchema,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('googleOAuth2', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? sheetsAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Google Sheets has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Google Sheets ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'accessToken', 'access token')
    const transport = ctx.transport ?? getDefaultTransport()
    const retry = { maxRetries: ctx.maxRetries ?? adapter.maxRetries, retryBaseMs: ctx.retryBaseMs }
    const data = validated.data
    const spreadsheetId = typeof data.spreadsheetId === 'string' ? encodeURIComponent(data.spreadsheetId) : ''
    let json: unknown
    if (operation === 'readRange') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(String(data.range))}`),
        token,
        transport,
        ...retry,
      })
    } else if (operation === 'appendValues') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, `/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(String(data.range))}:append`, {
          valueInputOption: typeof data.valueInputOption === 'string' ? data.valueInputOption : 'USER_ENTERED',
          insertDataOption: 'INSERT_ROWS',
        }),
        token,
        body: { range: data.range, majorDimension: 'ROWS', values: data.values },
        transport,
        ...retry,
      })
    } else if (operation === 'updateValues') {
      json = await authorizedJson(PROVIDER, {
        method: 'PUT',
        url: buildUrl(BASE_URL, `/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(String(data.range))}`, {
          valueInputOption: typeof data.valueInputOption === 'string' ? data.valueInputOption : 'USER_ENTERED',
        }),
        token,
        body: { range: data.range, majorDimension: 'ROWS', values: data.values },
        transport,
        ...retry,
      })
    } else {
      // createSpreadsheet
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/v4/spreadsheets'),
        token,
        body: { properties: { title: data.title } },
        transport,
        ...retry,
      })
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Google Sheets ${operation} returned an unexpected shape: ${output.issues.join('; ')}`)
    }
    return { data: json }
  },
  async refreshCredentials(fields, ctx) {
    return googleRefreshCredentials(PROVIDER, fields, ctx)
  },
  async revokeCredentials(fields, ctx) {
    return googleRevokeCredentials(PROVIDER, fields, ctx)
  },
}

export function registerSheetsAdapter(): void {
  registerIntegration(sheetsAdapter)
}

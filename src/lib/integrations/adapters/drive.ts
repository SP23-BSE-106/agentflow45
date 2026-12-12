/**
 * Google Drive adapter (AF-012).
 *
 * Drive API v3 over the SDK transport: list files (paginated), read
 * file metadata, create a file record, upload text content (multipart),
 * and delete a file. Auth is the shared Google OAuth2 credential
 * (`googleOAuth2`), so one Google account authorises Gmail, Sheets,
 * and Drive together.
 */

import { z } from 'zod'
import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { paginationInput, queryInput, validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, googleRefreshCredentials, googleRevokeCredentials, requireCredentialField } from './shared'

const BASE_URL = 'https://www.googleapis.com'
const PROVIDER = 'googleDrive'

const fileSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  mimeType: z.string().optional(),
})

const listOutputSchema = z.looseObject({
  files: z.array(fileSchema).optional().default([]),
  nextPageToken: z.string().optional(),
})

const createOutputSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  mimeType: z.string().optional(),
})

const deleteOutputSchema = z.looseObject({
  deleted: z.boolean(),
  id: z.string(),
})

function buildMultipartBody(boundary: string, metadata: Record<string, unknown>, content: string, mimeType: string): string {
  return [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${mimeType}`,
    '',
    content,
    `--${boundary}--`,
    '',
  ].join('\r\n')
}

export const driveAdapter: IntegrationAdapter = {
  id: 'googleDrive',
  displayName: 'Google Drive',
  credentialType: 'googleOAuth2',
  logo: '/integrations/googledrive.svg',
  category: 'Data & Storage',
  auth: {
    kind: 'oauth2',
    scopes: ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive.readonly'],
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
  },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'listFiles',
      displayName: 'List Files',
      description: 'List files in Drive. Paginated — pass pageToken to continue. Query uses Drive search syntax.',
      inputSchema: z.object({ ...queryInput, ...paginationInput }),
      outputSchema: listOutputSchema,
      paginated: true,
    },
    {
      name: 'getFile',
      displayName: 'Get File',
      description: 'Read one file’s metadata (id, name, type, size, parents).',
      inputSchema: z.object({ fileId: z.string().min(1) }),
      outputSchema: fileSchema,
    },
    {
      name: 'createFile',
      displayName: 'Create File',
      description: 'Create a file record (metadata only — use Upload File to include content).',
      inputSchema: z.object({
        name: z.string().min(1),
        mimeType: z.string().optional(),
        parentId: z.string().optional(),
      }),
      outputSchema: createOutputSchema,
    },
    {
      name: 'uploadFile',
      displayName: 'Upload File',
      description: 'Upload a text file with content (name + text content).',
      inputSchema: z.object({
        name: z.string().min(1),
        mimeType: z.string().min(1),
        content: z.string(),
        parentId: z.string().optional(),
      }),
      outputSchema: createOutputSchema,
    },
    {
      name: 'deleteFile',
      displayName: 'Delete File',
      description: 'Move a file to trash (Drive delete).',
      inputSchema: z.object({ fileId: z.string().min(1) }),
      outputSchema: deleteOutputSchema,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('googleOAuth2', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? driveAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Google Drive has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Google Drive ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'accessToken', 'access token')
    const transport = ctx.transport ?? getDefaultTransport()
    const retry = { maxRetries: ctx.maxRetries ?? adapter.maxRetries, retryBaseMs: ctx.retryBaseMs }
    const data = validated.data
    let json: unknown
    let nextPageToken: string | undefined
    if (operation === 'listFiles') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/drive/v3/files', {
          q: typeof data.query === 'string' ? data.query : undefined,
          pageSize: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          pageToken: typeof data.pageToken === 'string' ? data.pageToken : undefined,
          fields: 'nextPageToken,files(id,name,mimeType)',
        }),
        token,
        transport,
        ...retry,
      })
      const parsed = json as { nextPageToken?: string }
      nextPageToken = typeof parsed.nextPageToken === 'string' ? parsed.nextPageToken : undefined
    } else if (operation === 'getFile') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/drive/v3/files/${encodeURIComponent(String(data.fileId))}`, {
          fields: 'id,name,mimeType,size,parents,modifiedTime',
        }),
        token,
        transport,
        ...retry,
      })
    } else if (operation === 'createFile') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/drive/v3/files'),
        token,
        body: {
          name: data.name,
          mimeType: data.mimeType,
          parents: typeof data.parentId === 'string' ? [data.parentId] : undefined,
        },
        transport,
        ...retry,
      })
    } else if (operation === 'uploadFile') {
      const boundary = `agentflow-${Date.now()}`
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl('https://www.googleapis.com', '/upload/drive/v3/files', { uploadType: 'multipart' }),
        token,
        rawBody: buildMultipartBody(
          boundary,
          {
            name: data.name,
            mimeType: data.mimeType,
            parents: typeof data.parentId === 'string' ? [data.parentId] : undefined,
          },
          String(data.content ?? ''),
          String(data.mimeType),
        ),
        contentType: `multipart/related; boundary=${boundary}`,
        transport,
        ...retry,
      })
    } else {
      // deleteFile — Drive answers 204 with an empty body.
      await authorizedJson(PROVIDER, {
        method: 'DELETE',
        url: buildUrl(BASE_URL, `/drive/v3/files/${encodeURIComponent(String(data.fileId))}`),
        token,
        transport,
        ...retry,
      })
      json = { deleted: true, id: data.fileId }
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Google Drive ${operation} returned an unexpected shape: ${output.issues.join('; ')}`)
    }
    return { data: json, nextPageToken }
  },
  async refreshCredentials(fields, ctx) {
    return googleRefreshCredentials(PROVIDER, fields, ctx)
  },
  async revokeCredentials(fields, ctx) {
    return googleRevokeCredentials(PROVIDER, fields, ctx)
  },
}

export function registerDriveAdapter(): void {
  registerIntegration(driveAdapter)
}

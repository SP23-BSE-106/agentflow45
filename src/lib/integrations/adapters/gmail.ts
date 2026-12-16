/**
 * Gmail adapter (AF-012).
 *
 * Gmail API v1 over the SDK transport: list/search, read, send, and
 * push-watch (webhook registration). Auth is the shared Google OAuth2
 * credential (`googleOAuth2` — accessToken as a Bearer token). Sending
 * builds a plain RFC 822 message and base64url-encodes it, the way the
 * Gmail API requires; no MIME library is needed for plain-text mail.
 */

import { z } from 'zod'
import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { paginationInput, queryInput, validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, googleRefreshCredentials, googleRevokeCredentials, requireCredentialField } from './shared'

const BASE_URL = 'https://gmail.googleapis.com'
const PROVIDER = 'gmail'

const messageSummarySchema = z.looseObject({
  id: z.string(),
  threadId: z.string(),
})

const listOutputSchema = z.looseObject({
  messages: z.array(messageSummarySchema).optional().default([]),
  nextPageToken: z.string().optional(),
  resultSizeEstimate: z.number().optional(),
})

const messageSchema = z.looseObject({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  payload: z.looseObject({}).optional(),
})

const sendOutputSchema = z.looseObject({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).optional(),
})

const watchOutputSchema = z.looseObject({
  historyId: z.string(),
  expiration: z.string().optional(),
})

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

function buildRawMessage(input: { to: string; subject: string; body: string; cc?: string; bcc?: string }): string {
  const lines = [`To: ${input.to}`, `Subject: ${input.subject}`]
  if (input.cc) lines.push(`Cc: ${input.cc}`)
  if (input.bcc) lines.push(`Bcc: ${input.bcc}`)
  lines.push('Content-Type: text/plain; charset="UTF-8"', '', input.body)
  return toBase64Url(lines.join('\r\n'))
}

export const gmailAdapter: IntegrationAdapter = {
  id: 'gmail',
  displayName: 'Gmail',
  credentialType: 'googleOAuth2',
  logo: '/integrations/gmail.svg',
  category: 'Communication',
  auth: {
    kind: 'oauth2',
    scopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.modify',
    ],
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
  },
  baseUrl: BASE_URL,
  webhooks: true,
  maxRetries: 3,
  operations: [
    {
      name: 'listMessages',
      displayName: 'List Messages',
      description: 'List messages in the mailbox, newest first. Paginated — pass pageToken to continue.',
      inputSchema: z.object({ ...queryInput, ...paginationInput, labelIds: z.array(z.string()).optional() }),
      outputSchema: listOutputSchema,
      paginated: true,
    },
    {
      name: 'getMessage',
      displayName: 'Get Message',
      description: 'Read one message in full, including its headers and body parts.',
      inputSchema: z.object({ id: z.string().min(1), format: z.enum(['full', 'metadata', 'minimal']).optional() }),
      outputSchema: messageSchema,
    },
    {
      name: 'sendMessage',
      displayName: 'Send Message',
      description: 'Send a plain-text email from the connected account.',
      inputSchema: z.object({
        to: z.string().min(1),
        subject: z.string().min(1),
        body: z.string(),
        cc: z.string().optional(),
        bcc: z.string().optional(),
      }),
      outputSchema: sendOutputSchema,
    },
    {
      name: 'watch',
      displayName: 'Watch Mailbox (webhook)',
      description: 'Register a push watch: Gmail notifies the given Pub/Sub topic on new mail. Needs a Google Cloud topic.',
      inputSchema: z.object({ topicName: z.string().min(1), labelIds: z.array(z.string()).optional() }),
      outputSchema: watchOutputSchema,
      webhook: true,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('googleOAuth2', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? gmailAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Gmail has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Gmail ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'accessToken', 'access token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    let json: unknown
    let nextPageToken: string | undefined
    if (operation === 'listMessages') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/gmail/v1/users/me/messages', {
          q: typeof data.query === 'string' ? data.query : undefined,
          maxResults: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          pageToken: typeof data.pageToken === 'string' ? data.pageToken : undefined,
          labelIds: Array.isArray(data.labelIds) ? (data.labelIds as string[]).join(',') : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
      const parsed = json as { nextPageToken?: string }
      nextPageToken = typeof parsed.nextPageToken === 'string' ? parsed.nextPageToken : undefined
    } else if (operation === 'getMessage') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/gmail/v1/users/me/messages/${encodeURIComponent(String(data.id))}`, {
          format: typeof data.format === 'string' ? data.format : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'sendMessage') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/gmail/v1/users/me/messages/send'),
        token,
        body: {
          raw: buildRawMessage({
            to: String(data.to),
            subject: String(data.subject),
            body: String(data.body ?? ''),
            cc: typeof data.cc === 'string' ? data.cc : undefined,
            bcc: typeof data.bcc === 'string' ? data.bcc : undefined,
          }),
        },
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // watch
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/gmail/v1/users/me/watch'),
        token,
        body: {
          topicName: data.topicName,
          labelIds: Array.isArray(data.labelIds) ? data.labelIds : undefined,
        },
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Gmail ${operation} returned an unexpected shape: ${output.issues.join('; ')}`)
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

export function registerGmailAdapter(): void {
  registerIntegration(gmailAdapter)
}

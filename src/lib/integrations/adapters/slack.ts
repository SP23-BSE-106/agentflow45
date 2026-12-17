/**
 * Slack adapter (AF-012).
 *
 * Slack Web API over the SDK transport: post a message, list channels,
 * read channel history, and post through an incoming webhook. Auth is
 * a bot token (`slackBotToken` — `xoxb-…`, sent as a Bearer token).
 *
 * Slack answers API errors with HTTP 200 and `{ ok: false, error }`,
 * so this adapter inspects `ok` on every reply instead of trusting
 * the status code — a failed Slack call must never look like data.
 * There is no refresh for bot tokens: a dead token means reconnecting.
 */

import { z } from 'zod'
import { IntegrationError, normalizeProviderError, normalizeTransportError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport, isIdempotentMethod, withRetry } from '../transport'
import { paginationInput, validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult, IntegrationTransport } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://slack.com/api'
const PROVIDER = 'slack'

const channelSchema = z.looseObject({ id: z.string(), name: z.string().optional() })
const messageSchema = z.looseObject({ ts: z.string(), text: z.string().optional(), user: z.string().optional() })

const postOutputSchema = z.looseObject({
  ok: z.literal(true),
  ts: z.string(),
  channel: z.string(),
  message: messageSchema.optional(),
})

const listChannelsOutputSchema = z.looseObject({
  ok: z.literal(true),
  channels: z.array(channelSchema).optional().default([]),
  nextPageToken: z.string().optional(),
})

const listMessagesOutputSchema = z.looseObject({
  ok: z.literal(true),
  messages: z.array(messageSchema).optional().default([]),
  nextPageToken: z.string().optional(),
})

const webhookOutputSchema = z.looseObject({ ok: z.literal(true) })

/** Slack's `ok: false` reply, mapped to a normalised error. The raw
 *  `error` string is a stable Slack code (e.g. `channel_not_found`),
 *  not user data, so it is safe to carry in the message. */
function throwSlackError(errorCode: string): never {
  const code = String(errorCode || 'unknown_error')
  if (code === 'invalid_auth' || code === 'token_revoked' || code === 'account_inactive') {
    throw new IntegrationError(PROVIDER, 'auth', `Slack rejected the token (${code}). Reconnect Slack.`)
  }
  if (code === 'ratelimited') {
    throw new IntegrationError(PROVIDER, 'rate_limited', 'Slack rate-limited the request (ratelimited).', { retryable: true })
  }
  if (code === 'channel_not_found' || code === 'message_not_found' || code === 'channel_not_found_or_not_member') {
    throw new IntegrationError(PROVIDER, 'not_found', `Slack could not find the channel or message (${code}).`)
  }
  if (code === 'invalid_arguments' || code === 'validation_error') {
    throw new IntegrationError(PROVIDER, 'validation', `Slack rejected the request (${code}).`)
  }
  throw new IntegrationError(PROVIDER, 'provider', `Slack request failed (${code}).`)
}

function assertSlackOk(json: unknown): Record<string, unknown> {
  if (!json || typeof json !== 'object') {
    throw new IntegrationError(PROVIDER, 'provider', 'Slack returned a response that is not JSON.')
  }
  const record = json as Record<string, unknown>
  if (record.ok !== true) {
    throwSlackError(typeof record.error === 'string' ? record.error : 'unknown_error')
  }
  return record
}

function nextCursor(json: Record<string, unknown>): string | undefined {
  const meta = json.response_metadata as Record<string, unknown> | undefined
  const cursor = meta?.next_cursor
  return typeof cursor === 'string' && cursor ? cursor : undefined
}

/**
 * One Slack Web API call with the adapter's retry policy. The `ok`
 * check runs INSIDE the retry: Slack reports rate limits as HTTP 200
 * with `{ ok: false, error: 'ratelimited' }`, so a check outside the
 * retry would never retry the one error that most needs retrying.
 */
async function slackCall(opts: {
  method: string
  url: string
  token: string
  body?: unknown
  transport?: IntegrationTransport
  maxRetries?: number
  retryBaseMs?: number
}): Promise<Record<string, unknown>> {
  return withRetry(
    async () => assertSlackOk(await authorizedJson(PROVIDER, opts)),
    {
      maxRetries: opts.maxRetries ?? 3,
      baseMs: opts.retryBaseMs ?? 200,
      idempotent: isIdempotentMethod(opts.method),
    },
  )
}

export const slackAdapter: IntegrationAdapter = {
  id: 'slack',
  displayName: 'Slack',
  credentialType: 'slackBotToken',
  logo: '/integrations/slack.svg',
  category: 'Communication',
  auth: { kind: 'token', header: 'Authorization', prefix: 'Bearer' },
  baseUrl: BASE_URL,
  webhooks: true,
  maxRetries: 3,
  operations: [
    {
      name: 'postMessage',
      displayName: 'Post Message',
      description: 'Post a message to a channel (channel id, e.g. C0123456789).',
      inputSchema: z.object({ channel: z.string().min(1), text: z.string().min(1) }),
      outputSchema: postOutputSchema,
    },
    {
      name: 'listChannels',
      displayName: 'List Channels',
      description: 'List channels the bot can see. Paginated via cursor.',
      inputSchema: z.object({ ...paginationInput }),
      outputSchema: listChannelsOutputSchema,
      paginated: true,
    },
    {
      name: 'listMessages',
      displayName: 'List Messages',
      description: 'Read recent messages from a channel. Paginated via cursor.',
      inputSchema: z.object({ channel: z.string().min(1), ...paginationInput }),
      outputSchema: listMessagesOutputSchema,
      paginated: true,
    },
    {
      name: 'postWebhookMessage',
      displayName: 'Post via Incoming Webhook',
      description: 'Send a message through an incoming-webhook URL (https://hooks.slack.com/…).',
      inputSchema: z.object({
        webhookUrl: z
          .string()
          .url()
          .refine((url) => url.startsWith('https://hooks.slack.com/'), { message: 'webhookUrl must be a https://hooks.slack.com/ URL' }),
        text: z.string().min(1),
      }),
      outputSchema: webhookOutputSchema,
      webhook: true,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('slackBotToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? slackAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Slack has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Slack ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'bot token')
    const transport = ctx.transport ?? getDefaultTransport()
    const retry = { maxRetries: ctx.maxRetries ?? adapter.maxRetries, retryBaseMs: ctx.retryBaseMs }
    const data = validated.data
    let record: Record<string, unknown>
    let nextPageToken: string | undefined
    if (operation === 'postMessage') {
      record = await slackCall({
        method: 'POST',
        url: buildUrl(BASE_URL, '/chat.postMessage'),
        token,
        body: { channel: data.channel, text: data.text },
        transport,
        ...retry,
      })
    } else if (operation === 'listChannels') {
      record = await slackCall({
        method: 'GET',
        url: buildUrl(BASE_URL, '/conversations.list', {
          limit: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          cursor: typeof data.pageToken === 'string' ? data.pageToken : undefined,
        }),
        token,
        transport,
        ...retry,
      })
      nextPageToken = nextCursor(record)
      record = { ...record, nextPageToken }
    } else if (operation === 'listMessages') {
      record = await slackCall({
        method: 'GET',
        url: buildUrl(BASE_URL, '/conversations.history', {
          channel: String(data.channel),
          limit: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          cursor: typeof data.pageToken === 'string' ? data.pageToken : undefined,
        }),
        token,
        transport,
        ...retry,
      })
      nextPageToken = nextCursor(record)
      record = { ...record, nextPageToken }
    } else {
      // postWebhookMessage — the webhook URL is the endpoint, not the
      // API, and it answers plain "ok" text, not JSON, so this call
      // goes through the raw transport instead of callJson.
      const res = await withRetry(
        async () => {
          let raw
          try {
            raw = await transport({
              method: 'POST',
              url: String(data.webhookUrl),
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text: data.text }),
            })
          } catch (error) {
            throw normalizeTransportError(PROVIDER, error)
          }
          if (raw.status < 200 || raw.status >= 300) {
            throw normalizeProviderError(PROVIDER, raw.status)
          }
          return raw
        },
        { maxRetries: retry.maxRetries, baseMs: retry.retryBaseMs ?? 200, idempotent: false },
      )
      if (res.text.trim() !== 'ok') {
        throw new IntegrationError(PROVIDER, 'provider', 'Slack webhook did not confirm the message.')
      }
      record = { ok: true }
    }
    const output = validateOperationOutput(op, record)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Slack ${operation} returned an unexpected shape: ${output.issues.join('; ')}`)
    }
    return { data: record, nextPageToken }
  },
  // No refreshCredentials: bot tokens do not refresh. A dead token
  // means reconnecting — the adapter reports that honestly by not
  // offering a refresh at all (the route answers 501 for refresh).
  async revokeCredentials(fields, ctx) {
    const token = typeof fields.token === 'string' ? fields.token : ''
    if (!token) return { revoked: false }
    const transport = ctx.transport ?? getDefaultTransport()
    try {
      const record = assertSlackOk(
        await authorizedJson(PROVIDER, {
          method: 'POST',
          url: buildUrl(BASE_URL, '/auth.revoke'),
          token,
          body: { test: false },
          transport,
          maxRetries: 0,
          retryBaseMs: ctx.retryBaseMs,
        }),
      )
      return { revoked: record.ok === true }
    } catch {
      return { revoked: false }
    }
  },
}

export function registerSlackAdapter(): void {
  registerIntegration(slackAdapter)
}

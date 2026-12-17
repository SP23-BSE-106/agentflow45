/**
 * Telegram adapter (AF-021).
 *
 * Telegram Bot API over the SDK transport: send a message, read the
 * bot's own identity, and poll updates. Auth is the bot token
 * (`telegramBotToken`) embedded in the path, the way the Bot API
 * addresses it — there is no Authorization header for this provider.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { callJson, getDefaultTransport, isIdempotentMethod, withRetry } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { buildUrl, requireCredentialField } from './shared'

const PROVIDER = 'telegram'

const messageSchema = z.looseObject({
  message_id: z.number().optional(),
  chat: z.looseObject({}).optional(),
  text: z.string().optional(),
  date: z.number().optional(),
})

const sendOutputSchema = z.looseObject({
  ok: z.boolean().optional(),
  result: messageSchema.optional(),
})

const meSchema = z.looseObject({
  ok: z.boolean().optional(),
  result: z
    .looseObject({
      id: z.number().optional(),
      username: z.string().optional(),
      first_name: z.string().optional(),
    })
    .optional(),
})

const updatesSchema = z.looseObject({
  ok: z.boolean().optional(),
  result: z.array(z.looseObject({})).optional().default([]),
})

export const telegramAdapter: IntegrationAdapter = {
  id: 'telegram',
  displayName: 'Telegram',
  credentialType: 'telegramBotToken',
  logo: '/integrations/telegram.svg',
  category: 'Communication',
  auth: { kind: 'token' },
  baseUrl: 'https://api.telegram.org',
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'sendMessage',
      displayName: 'Send Message',
      description: 'Send a text message to a chat.',
      inputSchema: z.object({
        chatId: z.string().min(1),
        text: z.string().min(1),
        parseMode: z.enum(['Markdown', 'HTML']).optional(),
      }),
      outputSchema: sendOutputSchema,
    },
    {
      name: 'getMe',
      displayName: 'Get Bot Info',
      description: 'Read the bot identity.',
      inputSchema: z.object({}),
      outputSchema: meSchema,
    },
    {
      name: 'getUpdates',
      displayName: 'Get Updates',
      description: 'Poll incoming updates.',
      inputSchema: z.object({ offset: z.number().int().optional(), timeout: z.number().int().optional() }),
      outputSchema: updatesSchema,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('telegramBotToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? telegramAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Telegram has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Telegram ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'bot token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    const base = `https://api.telegram.org/bot${token}`
    let method = 'GET'
    let url: string
    let body: string | undefined
    if (operation === 'sendMessage') {
      method = 'POST'
      url = buildUrl(base, '/sendMessage')
      body = JSON.stringify({ chat_id: data.chatId, text: data.text, parse_mode: data.parseMode })
    } else if (operation === 'getMe') {
      url = buildUrl(base, '/getMe')
    } else {
      // getUpdates
      url = buildUrl(base, '/getUpdates', {
        offset: typeof data.offset === 'number' ? data.offset : undefined,
        timeout: typeof data.timeout === 'number' ? data.timeout : undefined,
      })
    }
    const result = await withRetry(
      () =>
        callJson(PROVIDER, transport, {
          method,
          url,
          headers: body ? { 'Content-Type': 'application/json' } : {},
          body,
        }),
      { maxRetries: ctx.maxRetries ?? adapter.maxRetries, baseMs: ctx.retryBaseMs ?? 200, idempotent: isIdempotentMethod(method) },
    )
    const output = validateOperationOutput(op, result.json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Telegram ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: result.json }
  },
}

export function registerTelegramAdapter(): void {
  registerIntegration(telegramAdapter)
}

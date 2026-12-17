/**
 * Discord adapter (AF-021).
 *
 * Discord API v10 over the SDK transport: send a message to a channel,
 * read a channel, list a guild's channels, and read a guild. Auth is a
 * bot token (`discordBotToken`) sent as `Authorization: Bot <token>` (Discord rejects Bearer for bot tokens) token.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://discord.com/api/v10'
const PROVIDER = 'discord'

const messageSchema = z.looseObject({
  id: z.string().optional(),
  channel_id: z.string().optional(),
  content: z.string().optional(),
  author: z.looseObject({}).optional(),
})

const channelSchema = z.looseObject({
  id: z.string().optional(),
  type: z.number().optional(),
  name: z.string().optional(),
  guild_id: z.string().optional(),
})

const guildSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional().nullable(),
  owner_id: z.string().optional(),
})

export const discordAdapter: IntegrationAdapter = {
  id: 'discord',
  displayName: 'Discord',
  credentialType: 'discordBotToken',
  logo: '/integrations/discord.svg',
  category: 'Communication',
  auth: { kind: 'token', header: 'Authorization', prefix: 'Bot' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'sendMessage',
      displayName: 'Send Message',
      description: 'Send a message to a channel.',
      inputSchema: z.object({ channelId: z.string().min(1), content: z.string().min(1) }),
      outputSchema: messageSchema,
    },
    {
      name: 'getChannel',
      displayName: 'Get Channel',
      description: 'Read one channel by id.',
      inputSchema: z.object({ channelId: z.string().min(1) }),
      outputSchema: channelSchema,
    },
    {
      name: 'listGuildChannels',
      displayName: 'List Guild Channels',
      description: 'List channels in a guild.',
      inputSchema: z.object({ guildId: z.string().min(1) }),
      outputSchema: z.array(channelSchema),
    },
    {
      name: 'getGuild',
      displayName: 'Get Guild',
      description: 'Read one guild by id.',
      inputSchema: z.object({ guildId: z.string().min(1) }),
      outputSchema: guildSchema,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('discordBotToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? discordAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Discord has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Discord ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'bot token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    let json: unknown
    if (operation === 'sendMessage') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, `/channels/${encodeURIComponent(String(data.channelId))}/messages`),
        token,
        authPrefix: 'Bot',
        transport,
        body: { content: data.content },
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'getChannel') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/channels/${encodeURIComponent(String(data.channelId))}`),
        token,
        authPrefix: 'Bot',
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'listGuildChannels') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/guilds/${encodeURIComponent(String(data.guildId))}/channels`),
        token,
        authPrefix: 'Bot',
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // getGuild
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/guilds/${encodeURIComponent(String(data.guildId))}`),
        token,
        authPrefix: 'Bot',
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Discord ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: json }
  },
}

export function registerDiscordAdapter(): void {
  registerIntegration(discordAdapter)
}

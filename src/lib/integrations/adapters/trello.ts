/**
 * Trello adapter (AF-021).
 *
 * Trello API over the SDK transport: list boards, read a board, create
 * a card, and list cards. Auth is an API key plus token (`trelloToken`)
 * sent as query parameters, the way the Trello API requires.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { callJson, getDefaultTransport, isIdempotentMethod, withRetry } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://api.trello.com/1'
const PROVIDER = 'trello'

const boardSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  desc: z.string().optional(),
  url: z.string().optional(),
})

const cardSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  desc: z.string().optional(),
  idBoard: z.string().optional(),
  idList: z.string().optional(),
  url: z.string().optional(),
})

export const trelloAdapter: IntegrationAdapter = {
  id: 'trello',
  displayName: 'Trello',
  credentialType: 'trelloToken',
  logo: '/integrations/trello.svg',
  category: 'Productivity',
  auth: { kind: 'token' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'listBoards',
      displayName: 'List Boards',
      description: 'List boards of the token owner.',
      inputSchema: z.object({}),
      outputSchema: z.array(boardSchema),
    },
    {
      name: 'getBoard',
      displayName: 'Get Board',
      description: 'Read one board by id.',
      inputSchema: z.object({ boardId: z.string().min(1) }),
      outputSchema: boardSchema,
    },
    {
      name: 'createCard',
      displayName: 'Create Card',
      description: 'Create a card in a list.',
      inputSchema: z.object({
        idList: z.string().min(1),
        name: z.string().min(1),
        desc: z.string().optional(),
      }),
      outputSchema: cardSchema,
    },
    {
      name: 'listCards',
      displayName: 'List Cards',
      description: 'List cards on a board.',
      inputSchema: z.object({ boardId: z.string().min(1) }),
      outputSchema: z.array(cardSchema),
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('trelloToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? trelloAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Trello has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Trello ${operation}: ${validated.issues.join('; ')}`)
    }
    const apiKey = requireCredentialField(PROVIDER, ctx.credentials, 'apiKey', 'API key')
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    const authQuery = { key: apiKey, token }
    let method = 'GET'
    let url: string
    let body: string | undefined
    if (operation === 'listBoards') {
      url = buildUrl(BASE_URL, '/members/me/boards', authQuery)
    } else if (operation === 'getBoard') {
      url = buildUrl(BASE_URL, `/boards/${encodeURIComponent(String(data.boardId))}`, authQuery)
    } else if (operation === 'createCard') {
      method = 'POST'
      url = buildUrl(BASE_URL, '/cards', {
        ...authQuery,
        idList: String(data.idList),
        name: String(data.name),
        desc: typeof data.desc === 'string' ? data.desc : undefined,
      })
    } else {
      // listCards
      url = buildUrl(BASE_URL, `/boards/${encodeURIComponent(String(data.boardId))}/cards`, authQuery)
    }
    const result = await withRetry(
      () => callJson(PROVIDER, transport, { method, url, headers: {}, body }),
      { maxRetries: ctx.maxRetries ?? adapter.maxRetries, baseMs: ctx.retryBaseMs ?? 200, idempotent: isIdempotentMethod(method) },
    )
    const output = validateOperationOutput(op, result.json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Trello ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: result.json }
  },
}

export function registerTrelloAdapter(): void {
  registerIntegration(trelloAdapter)
}

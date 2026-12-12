/**
 * GitHub adapter (AF-021).
 *
 * GitHub REST API v3 over the SDK transport: list/search repositories,
 * read a repository, list issues, and create an issue. Auth is a
 * personal access token (`githubToken`) sent as a Bearer token.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { paginationInput, validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://api.github.com'
const PROVIDER = 'github'

const repoSchema = z.looseObject({
  id: z.number().optional(),
  name: z.string().optional(),
  full_name: z.string().optional(),
  description: z.string().optional().nullable(),
  private: z.boolean().optional(),
  html_url: z.string().optional(),
})

const listReposOutputSchema = z.array(repoSchema)

const issueSchema = z.looseObject({
  id: z.number().optional(),
  number: z.number().optional(),
  title: z.string().optional(),
  state: z.string().optional(),
  body: z.string().optional().nullable(),
  html_url: z.string().optional(),
})

const listIssuesOutputSchema = z.array(issueSchema)

export const githubAdapter: IntegrationAdapter = {
  id: 'github',
  displayName: 'GitHub',
  credentialType: 'githubToken',
  logo: '/integrations/github.svg',
  category: 'Developer Tools',
  auth: { kind: 'token' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'listRepos',
      displayName: 'List Repositories',
      description: 'List repositories the token can see.',
      inputSchema: z.object({ ...paginationInput }),
      outputSchema: listReposOutputSchema,
      paginated: true,
    },
    {
      name: 'getRepo',
      displayName: 'Get Repository',
      description: 'Read one repository by owner and name.',
      inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1) }),
      outputSchema: repoSchema,
    },
    {
      name: 'listIssues',
      displayName: 'List Issues',
      description: 'List issues in a repository.',
      inputSchema: z.object({
        owner: z.string().min(1),
        repo: z.string().min(1),
        state: z.enum(['open', 'closed', 'all']).optional(),
        ...paginationInput,
      }),
      outputSchema: listIssuesOutputSchema,
      paginated: true,
    },
    {
      name: 'createIssue',
      displayName: 'Create Issue',
      description: 'Open an issue in a repository.',
      inputSchema: z.object({
        owner: z.string().min(1),
        repo: z.string().min(1),
        title: z.string().min(1),
        body: z.string().optional(),
      }),
      outputSchema: issueSchema,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('githubToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? githubAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `GitHub has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `GitHub ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    const owner = typeof data.owner === 'string' ? data.owner : ''
    const repo = typeof data.repo === 'string' ? data.repo : ''
    let json: unknown
    if (operation === 'listRepos') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/user/repos', {
          per_page: typeof data.pageSize === 'number' ? data.pageSize : undefined,
          page: typeof data.pageToken === 'string' ? Number(data.pageToken) || undefined : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'getRepo') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'listIssues') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, {
          state: typeof data.state === 'string' ? data.state : undefined,
          per_page: typeof data.pageSize === 'number' ? data.pageSize : undefined,
        }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // createIssue
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`),
        token,
        transport,
        body: { title: data.title, body: data.body },
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `GitHub ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: json }
  },
}

export function registerGithubAdapter(): void {
  registerIntegration(githubAdapter)
}

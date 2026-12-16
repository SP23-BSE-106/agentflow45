/**
 * Asana adapter (AF-021).
 *
 * Asana API 1.0 over the SDK transport: list tasks, read a task, create
 * a task, and list projects. Auth is a personal access token
 * (`asanaToken`) sent as a Bearer token.
 */

import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { getDefaultTransport } from '../transport'
import { validateOperationInput, validateOperationOutput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { authorizedJson, buildUrl, requireCredentialField } from './shared'

const BASE_URL = 'https://app.asana.com/api/1.0'
const PROVIDER = 'asana'

const taskSchema = z.looseObject({
  gid: z.string().optional(),
  name: z.string().optional(),
  notes: z.string().optional(),
  completed: z.boolean().optional(),
  projects: z.array(z.looseObject({})).optional(),
})

const taskListSchema = z.looseObject({
  data: z.array(taskSchema).optional().default([]),
  next_page: z.looseObject({}).optional().nullable(),
})

const projectSchema = z.looseObject({
  gid: z.string().optional(),
  name: z.string().optional(),
  notes: z.string().optional(),
  archived: z.boolean().optional(),
})

const projectListSchema = z.looseObject({
  data: z.array(projectSchema).optional().default([]),
  next_page: z.looseObject({}).optional().nullable(),
})

const singleTaskSchema = z.looseObject({
  data: taskSchema.optional(),
})

export const asanaAdapter: IntegrationAdapter = {
  id: 'asana',
  displayName: 'Asana',
  credentialType: 'asanaToken',
  logo: '/integrations/asana.svg',
  category: 'Productivity',
  auth: { kind: 'token' },
  baseUrl: BASE_URL,
  webhooks: false,
  maxRetries: 3,
  operations: [
    {
      name: 'listTasks',
      displayName: 'List Tasks',
      description: 'List tasks in a project.',
      inputSchema: z.object({ projectId: z.string().min(1) }),
      outputSchema: taskListSchema,
      paginated: true,
    },
    {
      name: 'getTask',
      displayName: 'Get Task',
      description: 'Read one task by id.',
      inputSchema: z.object({ taskId: z.string().min(1) }),
      outputSchema: singleTaskSchema,
    },
    {
      name: 'createTask',
      displayName: 'Create Task',
      description: 'Create a task, optionally in a project.',
      inputSchema: z.object({
        name: z.string().min(1),
        notes: z.string().optional(),
        projects: z.array(z.string()).optional(),
      }),
      outputSchema: singleTaskSchema,
    },
    {
      name: 'listProjects',
      displayName: 'List Projects',
      description: 'List projects in a workspace.',
      inputSchema: z.object({ workspaceId: z.string().min(1) }),
      outputSchema: projectListSchema,
      paginated: true,
    },
  ],
  validateCredentials(fields) {
    return validateIntegrationCredentialFields('asanaToken', fields)
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? asanaAdapter
    const op = adapter.operations.find((o) => o.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Asana has no operation named "${operation}".`)
    }
    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Asana ${operation}: ${validated.issues.join('; ')}`)
    }
    const token = requireCredentialField(PROVIDER, ctx.credentials, 'token', 'token')
    const transport = ctx.transport ?? getDefaultTransport()
    const data = validated.data
    let json: unknown
    let nextPageToken: string | undefined
    if (operation === 'listTasks') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/tasks', { project: String(data.projectId) }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'getTask') {
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, `/tasks/${encodeURIComponent(String(data.taskId))}`),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else if (operation === 'createTask') {
      json = await authorizedJson(PROVIDER, {
        method: 'POST',
        url: buildUrl(BASE_URL, '/tasks'),
        token,
        transport,
        body: { data: { name: data.name, notes: data.notes, projects: data.projects } },
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    } else {
      // listProjects
      json = await authorizedJson(PROVIDER, {
        method: 'GET',
        url: buildUrl(BASE_URL, '/projects', { workspace: String(data.workspaceId) }),
        token,
        transport,
        maxRetries: ctx.maxRetries ?? adapter.maxRetries,
        retryBaseMs: ctx.retryBaseMs,
      })
    }
    const parsed = json as { next_page?: { offset?: unknown } | null }
    if (parsed && typeof parsed === 'object' && parsed.next_page && typeof parsed.next_page.offset === 'string') {
      nextPageToken = parsed.next_page.offset
    }
    const output = validateOperationOutput(op, json)
    if (!output.ok) {
      throw new IntegrationError(PROVIDER, 'provider', `Asana ${operation}: unexpected response (${output.issues.join('; ')})`)
    }
    return { data: json, nextPageToken }
  },
}

export function registerAsanaAdapter(): void {
  registerIntegration(asanaAdapter)
}

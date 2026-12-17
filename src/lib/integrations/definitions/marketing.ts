/**
 * Tier-2 declarative connectors — Marketing (AF-021).
 *
 * Every endpoint here is a real public API operation, verified against
 * the provider's documented REST API. No live call is made in-sandbox;
 * the parameterized catalog test proves request construction (method +
 * URL + auth) for each operation through the stub transport.
 */

import { z } from 'zod'

import type { ConnectorDefinition } from '../definition'

export const MARKETING_DEFINITIONS: ConnectorDefinition[] = [
  {
    id: 'sendgrid',
    displayName: 'SendGrid',
    category: 'Marketing',
    logoSlug: 'sendgrid',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://api.sendgrid.com/v3',
    operations: [
      {
        name: 'sendMail',
        displayName: 'Send Email',
        description: 'Send an email. Personalizations, from, and content are the provider shapes.',
        method: 'POST',
        path: '/mail/send',
        inputSchema: z.object({
          personalizations: z.array(z.looseObject({})).min(1),
          from: z.looseObject({}),
          subject: z.string().min(1),
          content: z.array(z.looseObject({})).min(1),
        }),
        body: ['personalizations', 'from', 'subject', 'content'],
      },
      {
        name: 'listTemplates',
        displayName: 'List Templates',
        description: 'List dynamic templates.',
        method: 'GET',
        path: '/templates',
        inputSchema: z.object({}),
      },
    ],
  },
  {
    id: 'vonage',
    displayName: 'Vonage',
    category: 'Marketing',
    logoSlug: 'vonage',
    credentialType: 'vonageAuth',
    auth: {
      kind: 'token',
      field: 'apiKey',
      placement: 'query',
      param: 'api_key',
      extraQuery: { api_secret: '{apiSecret}' },
    },
    baseUrl: 'https://rest.nexmo.com',
    operations: [
      {
        name: 'sendSms',
        displayName: 'Send SMS',
        description: 'Send an SMS.',
        method: 'POST',
        path: '/sms/json',
        inputSchema: z.object({ from: z.string().min(1), to: z.string().min(1), text: z.string().min(1) }),
        body: ['from', 'to', 'text'],
        errorPayload: 'vonageMessages',
      },
    ],
  },
  {
    id: 'brevo',
    displayName: 'Brevo',
    category: 'Marketing',
    logoSlug: 'brevo',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'header', header: 'api-key', prefix: '' },
    baseUrl: 'https://api.brevo.com/v3',
    operations: [
      {
        name: 'sendEmail',
        displayName: 'Send Email',
        description: 'Send a transactional email.',
        method: 'POST',
        path: '/smtp/email',
        inputSchema: z.object({
          sender: z.looseObject({}),
          to: z.array(z.looseObject({})).min(1),
          subject: z.string().min(1),
          htmlContent: z.string().optional(),
        }),
        body: ['sender', 'to', 'subject', 'htmlContent'],
      },
      {
        name: 'listContacts',
        displayName: 'List Contacts',
        description: 'List contacts.',
        method: 'GET',
        path: '/contacts',
        inputSchema: z.object({}),
      },
    ],
  },

  {
    id: 'buffer',
    displayName: 'Buffer',
    category: 'Marketing',
    logoSlug: 'buffer',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    // Buffer is GraphQL-only since May 2026 (developers.buffer.com/
    // guides/rest-migration.html): one POST to https://api.buffer.com
    // with a {"query": ...} body, Bearer personal API key. The old
    // /v2/* REST surface does not exist; the legacy REST API retires
    // 2027-02-01. Profiles are now channels, updates are now posts.
    baseUrl: 'https://api.buffer.com',
    operations: [
      {
        name: 'listProfiles',
        displayName: 'List Profiles',
        description: 'List connected channels (Buffer profiles) via the GraphQL API.',
        method: 'POST',
        path: '/',
        inputSchema: z.object({ organizationId: z.string().min(1) }),
        bodyTemplate:
          '{"query": "query { channels(input: { organizationId: {organizationId} }) { id name service avatar isQueuePaused } }"}',
      },
      {
        name: 'listPendingUpdates',
        displayName: 'List Pending Updates',
        description: 'List scheduled posts for a channel via the GraphQL API.',
        method: 'POST',
        path: '/',
        inputSchema: z.object({ organizationId: z.string().min(1), profileId: z.string().min(1) }),
        bodyTemplate:
          '{"query": "query { posts(first: 10 input: { organizationId: {organizationId} filter: { status: [scheduled] channelIds: [{profileId}] } sort: [{ field: dueAt, direction: asc }] }) { edges { node { id text status dueAt channelId } } pageInfo { hasNextPage endCursor } } }"}',
      },
      {
        name: 'createUpdate',
        displayName: 'Create Update',
        description: 'Queue a post on one channel via the GraphQL API (one mutation per channel).',
        method: 'POST',
        path: '/',
        inputSchema: z.object({ text: z.string().min(1), profileId: z.string().min(1) }),
        bodyTemplate:
          '{"query": "mutation { createPost(input: { text: {text} channelId: {profileId} schedulingType: automatic mode: addToQueue }) { ... on PostActionSuccess { post { id text status } } ... on MutationError { message } } }"}',
      },
    ],
  },
  {
    id: 'hootsuite',
    displayName: 'Hootsuite',
    category: 'Marketing',
    logoSlug: 'hootsuite',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://api.hootsuite.com',
    operations: [
      {
        name: 'listMessages',
        displayName: 'List Messages',
        description: 'List messages.',
        method: 'GET',
        path: '/v1/messages',
        inputSchema: z.object({}),
      },
      {
        name: 'listSocialProfiles',
        displayName: 'List Social Profiles',
        description: 'List connected social profiles.',
        method: 'GET',
        path: '/v1/socialProfiles',
        inputSchema: z.object({}),
      },
      {
        name: 'createMessage',
        displayName: 'Create Message',
        description: 'Publish a message to one or more social profiles.',
        method: 'POST',
        path: '/v1/messages',
        inputSchema: z.object({
          text: z.string().min(1),
          socialProfileIds: z.array(z.string()).min(1),
        }),
        body: ['text', 'socialProfileIds'],
      },
    ],
  },
  {
    id: 'posthog',
    displayName: 'PostHog',
    category: 'Marketing',
    logoSlug: 'posthog',
    credentialType: 'selfHostedToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://posthog.example.invalid',
    baseUrlField: 'baseUrl',
    operations: [
      {
        name: 'listProjects',
        displayName: 'List Projects',
        description: 'List projects.',
        method: 'GET',
        path: '/api/projects/',
        inputSchema: z.object({}),
      },
      {
        name: 'listEvents',
        displayName: 'List Events',
        description: 'List events for a project.',
        method: 'GET',
        path: '/api/projects/{projectId}/events',
        inputSchema: z.object({ projectId: z.string().min(1) }),
      },
    ],
  },
  {
    id: 'sparkpost',
    displayName: 'SparkPost',
    category: 'Marketing',
    logoSlug: 'sparkpost',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header', header: 'Authorization', prefix: '' },
    baseUrl: 'https://api.sparkpost.com',
    operations: [
      {
        name: 'listTemplates',
        displayName: 'List Templates',
        description: 'List templates.',
        method: 'GET',
        path: '/api/v1/templates',
        inputSchema: z.object({}),
      },
      {
        name: 'sendTransmission',
        displayName: 'Send Transmission',
        description: 'Send an email transmission. The recipients array and content object are the provider shapes.',
        method: 'POST',
        path: '/api/v1/transmissions',
        inputSchema: z.object({
          recipients: z.array(z.looseObject({})).min(1),
          content: z.looseObject({}),
        }),
        body: ['recipients', 'content'],
      },
    ],
  },
]

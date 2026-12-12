/**
 * Tier-2 declarative connectors — Communication (AF-021).
 *
 * Every endpoint here is a real public API operation, verified against
 * the provider's documented REST API. No live call is made in-sandbox;
 * the parameterized catalog test proves request construction (method +
 * URL + auth) for each operation through the stub transport.
 */

import { z } from 'zod'

import type { ConnectorDefinition } from '../definition'

export const COMMUNICATION_DEFINITIONS: ConnectorDefinition[] = [
  {
    id: 'mattermost',
    displayName: 'Mattermost',
    category: 'Communication',
    logoSlug: 'mattermost',
    credentialType: 'selfHostedToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://mattermost.example.invalid',
    baseUrlField: 'baseUrl',
    operations: [
      {
        name: 'listChannels',
        displayName: 'List Channels',
        description: 'List channels in a team.',
        method: 'GET',
        path: '/api/v4/teams/{teamId}/channels',
        inputSchema: z.object({ teamId: z.string().min(1) }),
      },
      {
        name: 'createPost',
        displayName: 'Create Post',
        description: 'Post a message to a channel.',
        method: 'POST',
        path: '/api/v4/posts',
        inputSchema: z.object({ channel_id: z.string().min(1), message: z.string().min(1) }),
        body: ['channel_id', 'message'],
      },
    ],
  },
  {
    id: 'rocketchat',
    displayName: 'Rocket.Chat',
    category: 'Communication',
    logoSlug: 'rocketdotchat',
    credentialType: 'rocketChatAuth',
    auth: {
      kind: 'token',
      field: 'authToken',
      placement: 'header',
      header: 'X-Auth-Token',
      prefix: '',
      extraHeaders: { 'X-User-Id': '{userId}' },
    },
    baseUrl: 'https://rocketchat.example.invalid',
    baseUrlField: 'baseUrl',
    operations: [
      {
        name: 'listChannels',
        displayName: 'List Channels',
        description: 'List channels.',
        method: 'GET',
        path: '/api/v1/channels.list',
        inputSchema: z.object({}),
      },
      {
        name: 'sendMessage',
        displayName: 'Send Message',
        description: 'Send a message to a channel or user.',
        method: 'POST',
        path: '/api/v1/chat.postMessage',
        inputSchema: z.object({ channel: z.string().min(1), text: z.string().min(1) }),
        body: ['channel', 'text'],
      },
    ],
  },
  {
    id: 'zoom',
    displayName: 'Zoom',
    category: 'Communication',
    logoSlug: 'zoom',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://api.zoom.us',
    operations: [
      {
        name: 'listMeetings',
        displayName: 'List Meetings',
        description: 'List meetings for a user (me for the token owner).',
        method: 'GET',
        path: '/v2/users/{userId}/meetings',
        inputSchema: z.object({ userId: z.string().default('me') }),
      },
      {
        name: 'createMeeting',
        displayName: 'Create Meeting',
        description: 'Create a meeting for a user.',
        method: 'POST',
        path: '/v2/users/{userId}/meetings',
        inputSchema: z.object({
          userId: z.string().default('me'),
          topic: z.string().min(1),
          type: z.number().int().default(2),
        }),
        body: ['topic', 'type'],
      },
    ],
  },
  {
    id: 'calendly',
    displayName: 'Calendly',
    category: 'Communication',
    logoSlug: 'calendly',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://api.calendly.com',
    operations: [
      {
        name: 'listEvents',
        displayName: 'List Scheduled Events',
        description: 'List scheduled events.',
        method: 'GET',
        path: '/scheduled_events',
        inputSchema: z.object({}),
      },
      {
        name: 'getCurrentUser',
        displayName: 'Get Current User',
        description: 'Read the authenticated user.',
        method: 'GET',
        path: '/users/me',
        inputSchema: z.object({}),
      },
    ],
  },
  {
    id: 'teams',
    displayName: 'Microsoft Teams',
    category: 'Communication',
    logoSlug: 'microsoftteams',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://graph.microsoft.com',
    operations: [
      {
        name: 'listJoinedTeams',
        displayName: 'List Joined Teams',
        description: 'List teams the user joined.',
        method: 'GET',
        path: '/v1.0/me/joinedTeams',
        inputSchema: z.object({}),
      },
      {
        name: 'listChannels',
        displayName: 'List Channels',
        description: 'List channels in a team.',
        method: 'GET',
        path: '/v1.0/teams/{teamId}/channels',
        inputSchema: z.object({ teamId: z.string().min(1) }),
      },
    ],
  },
  {
    id: 'outlook',
    displayName: 'Outlook',
    category: 'Communication',
    logoSlug: 'microsoftoutlook',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://graph.microsoft.com',
    operations: [
      {
        name: 'listMessages',
        displayName: 'List Messages',
        description: 'List messages in the inbox.',
        method: 'GET',
        path: '/v1.0/me/messages',
        inputSchema: z.object({}),
      },
      {
        name: 'sendMail',
        displayName: 'Send Mail',
        description: 'Send an email. The message object is the provider shape.',
        method: 'POST',
        path: '/v1.0/me/sendMail',
        inputSchema: z.object({ message: z.looseObject({}) }),
        body: ['message'],
      },
    ],
  },
  {
    id: 'whatsapp',
    displayName: 'WhatsApp Business',
    category: 'Communication',
    logoSlug: 'whatsapp',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://graph.facebook.com/v21.0',
    operations: [
      {
        name: 'sendTextMessage',
        displayName: 'Send Text Message',
        description:
          'Send a message from a phone number. The message object is the provider shape, e.g. { messaging_product: "whatsapp", to, type: "text", text: { body } }.',
        method: 'POST',
        path: '/{phoneNumberId}/messages',
        inputSchema: z.object({ phoneNumberId: z.string().min(1), message: z.looseObject({}) }),
        bodyField: 'message',
      },
      {
        name: 'getBusinessProfile',
        displayName: 'Get Business Profile',
        description: 'Read the WhatsApp business profile for a phone number.',
        method: 'GET',
        path: '/{phoneNumberId}/whatsapp_business_profile',
        inputSchema: z.object({ phoneNumberId: z.string().min(1) }),
      },
    ],
  },
  {
    id: 'line',
    displayName: 'LINE',
    category: 'Communication',
    logoSlug: 'line',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://api.line.me/v2',
    operations: [
      {
        name: 'getProfile',
        displayName: 'Get My Profile',
        description: 'Read the authenticated user profile.',
        method: 'GET',
        path: '/bot/profile',
        inputSchema: z.object({}),
      },
      {
        name: 'pushMessage',
        displayName: 'Push Message',
        description: 'Push messages to a user. The messages array is the provider shape.',
        method: 'POST',
        path: '/bot/message/push',
        inputSchema: z.object({
          to: z.string().min(1),
          messages: z.array(z.looseObject({})).min(1),
        }),
        body: ['to', 'messages'],
      },
    ],
  },
]

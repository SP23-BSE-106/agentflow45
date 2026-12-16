/**
 * Tier-2 declarative connectors — Lifestyle (AF-021).
 *
 * Every endpoint here is a real public API operation, verified against
 * the provider's documented REST API. No live call is made in-sandbox;
 * the parameterized catalog test proves request construction (method +
 * URL + auth) for each operation through the stub transport.
 */

import { z } from 'zod'

import type { ConnectorDefinition } from '../definition'

export const LIFESTYLE_DEFINITIONS: ConnectorDefinition[] = [
  {
    id: 'spotify',
    displayName: 'Spotify',
    category: 'Lifestyle',
    logoSlug: 'spotify',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://api.spotify.com',
    operations: [
      {
        name: 'getCurrentUser',
        displayName: 'Get Current User',
        description: 'Read the authenticated user.',
        method: 'GET',
        path: '/v1/me',
        inputSchema: z.object({}),
      },
      {
        name: 'search',
        displayName: 'Search',
        description: 'Search for tracks.',
        method: 'GET',
        path: '/v1/search',
        inputSchema: z.object({ q: z.string().min(1), type: z.string().default('track') }),
        query: ['q', 'type'],
      },
      {
        name: 'listPlaylists',
        displayName: 'List My Playlists',
        description: 'List playlists owned by the user.',
        method: 'GET',
        path: '/v1/me/playlists',
        inputSchema: z.object({}),
      },
    ],
  },
  {
    id: 'strava',
    displayName: 'Strava',
    category: 'Lifestyle',
    logoSlug: 'strava',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://www.strava.com/api/v3',
    operations: [
      {
        name: 'listActivities',
        displayName: 'List Activities',
        description: 'List activities of the authenticated athlete.',
        method: 'GET',
        path: '/athlete/activities',
        inputSchema: z.object({}),
      },
      {
        name: 'getActivity',
        displayName: 'Get Activity',
        description: 'Read one activity by id.',
        method: 'GET',
        path: '/activities/{id}',
        inputSchema: z.object({ id: z.string().min(1) }),
      },
    ],
  },
  {
    id: 'fitbit',
    displayName: 'Fitbit',
    category: 'Lifestyle',
    logoSlug: 'fitbit',
    credentialType: 'oauth2AccessToken',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://api.fitbit.com',
    operations: [
      {
        name: 'getProfile',
        displayName: 'Get Profile',
        description: 'Read the authenticated user profile.',
        method: 'GET',
        path: '/1/user/-/profile.json',
        inputSchema: z.object({}),
      },
      {
        name: 'getSteps',
        displayName: 'Get Steps',
        description: 'Get step counts for a date range.',
        method: 'GET',
        path: '/1/user/-/activities/steps/date/{startDate}/{endDate}.json',
        inputSchema: z.object({ startDate: z.string().min(1), endDate: z.string().min(1) }),
      },
    ],
  },
]

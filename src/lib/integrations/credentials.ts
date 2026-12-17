/**
 * Integration SDK — credential types (AF-011).
 *
 * The three Google integrations share one OAuth2 credential
 * (`googleOAuth2`: one Google account authorises Gmail, Sheets, and
 * Drive together); Slack uses its own bot-token type (`slackBotToken`).
 * These types live here, next to the adapters that use them, and are
 * stored through the same encrypted credential store as every other
 * credential (`src/lib/credentials/store.ts` — AES-256-GCM, userId on
 * every query, secret fields never listed).
 *
 * MERGE NOTE (resolved): the store's own type table
 * (`src/lib/credentials/types.ts` `CREDENTIAL_TYPES`) mirrors every
 * in-use type here — MERGE-2 added `googleOAuth2` + `slackBotToken`,
 * MERGE-5 (AF-021) added the other 25. The two tables agree exactly
 * on the 27 in-use integration types; the four types whose apps were
 * swapped out of the catalog were removed from this file in MERGE-5.
 * Saving/loading works through the type-agnostic store; the mirror is
 * UI + belt-and-braces (the store's own required-field check).
 */

export type IntegrationCredentialField = {
  name: string
  displayName: string
  type: 'string' | 'password'
  required?: boolean
  secret?: boolean
}

export type IntegrationCredentialType = {
  name: string
  displayName: string
  properties: IntegrationCredentialField[]
}

export const INTEGRATION_CREDENTIAL_TYPES: Record<string, IntegrationCredentialType> = {
  googleOAuth2: {
    name: 'googleOAuth2',
    displayName: 'Google OAuth2',
    properties: [
      { name: 'clientId', displayName: 'Client ID', type: 'string', required: true },
      { name: 'clientSecret', displayName: 'Client Secret', type: 'password', required: true, secret: true },
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
      { name: 'refreshToken', displayName: 'Refresh Token', type: 'password', secret: true },
      { name: 'tokenUrl', displayName: 'Token URL', type: 'string' },
      { name: 'scope', displayName: 'Scopes', type: 'string' },
    ],
  },
  slackBotToken: {
    name: 'slackBotToken',
    displayName: 'Slack Bot Token',
    properties: [
      { name: 'token', displayName: 'Bot Token (xoxb-…)', type: 'password', required: true, secret: true },
    ],
  },
  // ── AF-021 Tier-1 (one type per hand-written adapter) ─────────────
  githubToken: {
    name: 'githubToken',
    displayName: 'GitHub Personal Access Token',
    properties: [
      { name: 'token', displayName: 'Personal Access Token (ghp_… / github_pat_…)', type: 'password', required: true, secret: true },
    ],
  },
  notionToken: {
    name: 'notionToken',
    displayName: 'Notion Internal Integration Token',
    properties: [
      { name: 'token', displayName: 'Internal Integration Token (secret_…)', type: 'password', required: true, secret: true },
    ],
  },
  airtableToken: {
    name: 'airtableToken',
    displayName: 'Airtable Personal Access Token',
    properties: [
      { name: 'token', displayName: 'Personal Access Token (pat…)', type: 'password', required: true, secret: true },
    ],
  },
  discordBotToken: {
    name: 'discordBotToken',
    displayName: 'Discord Bot Token',
    properties: [
      { name: 'token', displayName: 'Bot Token', type: 'password', required: true, secret: true },
    ],
  },
  telegramBotToken: {
    name: 'telegramBotToken',
    displayName: 'Telegram Bot Token',
    properties: [
      { name: 'token', displayName: 'Bot Token (from @BotFather)', type: 'password', required: true, secret: true },
    ],
  },
  trelloToken: {
    name: 'trelloToken',
    displayName: 'Trello API Key + Token',
    properties: [
      { name: 'apiKey', displayName: 'API Key', type: 'password', required: true, secret: true },
      { name: 'token', displayName: 'Token', type: 'password', required: true, secret: true },
    ],
  },
  asanaToken: {
    name: 'asanaToken',
    displayName: 'Asana Personal Access Token',
    properties: [
      { name: 'token', displayName: 'Personal Access Token', type: 'password', required: true, secret: true },
    ],
  },
  hubspotToken: {
    name: 'hubspotToken',
    displayName: 'HubSpot Private App Token',
    properties: [
      { name: 'token', displayName: 'Private App Access Token (pat-…)', type: 'password', required: true, secret: true },
    ],
  },
  // ── AF-021 Tier-2 shared types ─────────────────────────────────────
  // Most declarative apps reuse one of these three; only apps whose
  // auth shape genuinely differs get their own type below.
  apiToken: {
    name: 'apiToken',
    displayName: 'API Token',
    properties: [
      { name: 'token', displayName: 'API Token', type: 'password', required: true, secret: true },
    ],
  },
  apiKey: {
    name: 'apiKey',
    displayName: 'API Key',
    properties: [
      { name: 'apiKey', displayName: 'API Key', type: 'password', required: true, secret: true },
    ],
  },
  oauth2AccessToken: {
    name: 'oauth2AccessToken',
    displayName: 'OAuth2 Access Token',
    properties: [
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
    ],
  },
  selfHostedToken: {
    name: 'selfHostedToken',
    displayName: 'Self-hosted Instance + Token',
    properties: [
      { name: 'baseUrl', displayName: 'Instance Base URL (public https://… only — private/local hosts are blocked)', type: 'string', required: true },
      { name: 'token', displayName: 'API Token', type: 'password', required: true, secret: true },
    ],
  },
  // ── AF-021 Tier-2 per-app types (auth shape differs) ───────────────
  jiraAuth: {
    name: 'jiraAuth',
    displayName: 'Jira Cloud (instance + token)',
    properties: [
      { name: 'baseUrl', displayName: 'Jira Base URL (https://<site>.atlassian.net)', type: 'string', required: true },
      { name: 'email', displayName: 'Account Email (required with an API token; leave empty for an OAuth access token)', type: 'string' },
      { name: 'accessToken', displayName: 'API Token (with email) or OAuth Access Token (without email)', type: 'password', required: true, secret: true },
    ],
  },
  salesforceAuth: {
    name: 'salesforceAuth',
    displayName: 'Salesforce (instance + token)',
    properties: [
      { name: 'baseUrl', displayName: 'Instance URL (https://<instance>.salesforce.com)', type: 'string', required: true },
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
    ],
  },
  zendeskAuth: {
    name: 'zendeskAuth',
    displayName: 'Zendesk (subdomain + token)',
    properties: [
      { name: 'baseUrl', displayName: 'Zendesk Base URL (https://<subdomain>.zendesk.com)', type: 'string', required: true },
      { name: 'email', displayName: 'Account Email (required with an API token; leave empty for an OAuth access token)', type: 'string' },
      { name: 'token', displayName: 'API Token (with email) or OAuth Access Token (without email)', type: 'password', required: true, secret: true },
    ],
  },
  shopifyAuth: {
    name: 'shopifyAuth',
    displayName: 'Shopify (store + access token)',
    properties: [
      { name: 'baseUrl', displayName: 'Store URL (https://<shop>.myshopify.com)', type: 'string', required: true },
      { name: 'accessToken', displayName: 'Admin API Access Token (shpat_…)', type: 'password', required: true, secret: true },
    ],
  },
  xeroAuth: {
    name: 'xeroAuth',
    displayName: 'Xero (token + tenant id)',
    properties: [
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
      { name: 'tenantId', displayName: 'Tenant ID', type: 'string', required: true },
    ],
  },
  quickbooksAuth: {
    name: 'quickbooksAuth',
    displayName: 'QuickBooks (token + realm id)',
    properties: [
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
      { name: 'realmId', displayName: 'Realm ID (company id)', type: 'string', required: true },
    ],
  },
  twitchAuth: {
    name: 'twitchAuth',
    displayName: 'Twitch (token + client id)',
    properties: [
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
      { name: 'clientId', displayName: 'Client ID', type: 'string', required: true },
    ],
  },
  vonageAuth: {
    name: 'vonageAuth',
    displayName: 'Vonage (API key + secret)',
    properties: [
      { name: 'apiKey', displayName: 'API Key', type: 'string', required: true },
      { name: 'apiSecret', displayName: 'API Secret', type: 'password', required: true, secret: true },
    ],
  },
  rocketChatAuth: {
    name: 'rocketChatAuth',
    displayName: 'Rocket.Chat (instance + auth token + user id)',
    properties: [
      { name: 'baseUrl', displayName: 'Instance Base URL (public https://… only — private/local hosts are blocked)', type: 'string', required: true },
      { name: 'authToken', displayName: 'Auth Token', type: 'password', required: true, secret: true },
      { name: 'userId', displayName: 'User ID', type: 'string', required: true },
    ],
  },
  algoliaAuth: {
    name: 'algoliaAuth',
    displayName: 'Algolia (host + keys)',
    properties: [
      { name: 'baseUrl', displayName: 'API Host (https://<app-id>-dsn.algolia.net)', type: 'string', required: true },
      { name: 'apiKey', displayName: 'API Key', type: 'password', required: true, secret: true },
      { name: 'appId', displayName: 'Application ID', type: 'string', required: true },
    ],
  },
  elasticAuth: {
    name: 'elasticAuth',
    displayName: 'Elasticsearch (host + API key)',
    properties: [
      { name: 'baseUrl', displayName: 'Elasticsearch Base URL (https://…)', type: 'string', required: true },
      { name: 'apiKey', displayName: 'API Key (base64)', type: 'password', required: true, secret: true },
    ],
  },
  supabaseAuth: {
    name: 'supabaseAuth',
    displayName: 'Supabase (project URL + service key)',
    properties: [
      { name: 'baseUrl', displayName: 'Project URL (https://<project>.supabase.co)', type: 'string', required: true },
      { name: 'serviceKey', displayName: 'Service Role Key', type: 'password', required: true, secret: true },
    ],
  },
  basecampAuth: {
    name: 'basecampAuth',
    displayName: 'Basecamp (account URL + token)',
    properties: [
      { name: 'baseUrl', displayName: 'Base URL (https://3.basecampapi.com/<account-id>)', type: 'string', required: true },
      { name: 'accessToken', displayName: 'Access Token', type: 'password', required: true, secret: true },
    ],
  },
}

export function integrationRequiredFields(type: string): string[] {
  return (INTEGRATION_CREDENTIAL_TYPES[type]?.properties ?? [])
    .filter((field) => field.required)
    .map((field) => field.name)
}

/** Same rule as the store's validateCredentialFields, for the
 *  integration types. Never returns a field value. */
export function validateIntegrationCredentialFields(
  type: string,
  fields: Record<string, unknown>,
): { ok: boolean; missing: string[] } {
  const missing = integrationRequiredFields(type).filter((name) => {
    const value = fields[name]
    return value === undefined || value === null || (typeof value === 'string' && !value.trim())
  })
  return { ok: missing.length === 0, missing }
}

/** Field names that must never be returned by a list/status endpoint. */
export function integrationSecretFields(type: string): string[] {
  return (INTEGRATION_CREDENTIAL_TYPES[type]?.properties ?? [])
    .filter((field) => field.secret)
    .map((field) => field.name)
}

/**
 * Credential types.
 *
 * A credential type is a shape: a name, a display name, and the fields a
 * credential of that type carries, with which fields are required and which
 * are secret (encrypted at rest — every field is, the `secret` flag only
 * documents which values must never be returned by list endpoints).
 * The three generic types below cover the HTTP nodes; integration nodes
 * add their own types here later.
 *
 * MERGE-2 (AF-011/012): `googleOAuth2` (shared by Gmail / Sheets /
 * Drive) and `slackBotToken` — shapes copied verbatim from
 * `src/lib/integrations/credentials.ts` (INTEGRATION_CREDENTIAL_TYPES),
 * so the credentials UI and the store's own required-field check know
 * them. Saving/loading already worked through the type-agnostic store;
 * this is UI + belt-and-braces.
 *
 * MERGE-5 (AF-021): all 25 remaining in-use integration types mirrored
 * the same way (8 Tier-1 tokens, 4 Tier-2 shared, 13 Tier-2 per-app).
 * The four types whose apps were swapped out of the catalog
 * (`activeCampaignAuth`, `workableAuth`, `harvestAuth`, `plaidAuth`)
 * were removed from `src/lib/integrations/credentials.ts` and are
 * deliberately absent here — the two tables now agree exactly on the
 * 27 in-use integration types plus the 3 generic HTTP types.
 */

export type CredentialField = {
  name: string
  displayName: string
  type: 'string' | 'password'
  required?: boolean
  secret?: boolean
}

export type CredentialType = {
  name: string
  displayName: string
  properties: CredentialField[]
}

export const CREDENTIAL_TYPES: Record<string, CredentialType> = {
  httpBasicAuth: {
    name: 'httpBasicAuth',
    displayName: 'Basic Auth',
    properties: [
      { name: 'username', displayName: 'Username', type: 'string', required: true },
      { name: 'password', displayName: 'Password', type: 'password', required: true, secret: true },
    ],
  },
  httpHeaderAuth: {
    name: 'httpHeaderAuth',
    displayName: 'Header Auth',
    properties: [
      { name: 'name', displayName: 'Header name', type: 'string', required: true },
      { name: 'value', displayName: 'Header value', type: 'password', required: true, secret: true },
    ],
  },
  oAuth2Api: {
    name: 'oAuth2Api',
    displayName: 'OAuth2 API',
    properties: [
      { name: 'clientId', displayName: 'Client ID', type: 'string', required: true },
      { name: 'clientSecret', displayName: 'Client Secret', type: 'password', required: true, secret: true },
      { name: 'accessToken', displayName: 'Access Token', type: 'password', secret: true },
      { name: 'tokenUrl', displayName: 'Token URL', type: 'string' },
      { name: 'baseUrl', displayName: 'Base URL', type: 'string' },
    ],
  },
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
  // ── MERGE-5 (AF-021): Tier-1 integration tokens — shapes copied
  // verbatim from `src/lib/integrations/credentials.ts`
  // (INTEGRATION_CREDENTIAL_TYPES), same as the MERGE-2 precedent
  // above. ─────────────────────────────────────────────────────────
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
  // ── MERGE-5 (AF-021): Tier-2 shared types ─────────────────────────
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
  // ── MERGE-5 (AF-021): Tier-2 per-app types (auth shape differs) ────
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

/** Names of the fields a credential type requires to be present. */
export function requiredFields(type: string): string[] {
  return (CREDENTIAL_TYPES[type]?.properties ?? [])
    .filter((field) => field.required)
    .map((field) => field.name)
}

/** Validate that all required fields for a type are present and non-empty. */
export function validateCredentialFields(
  type: string,
  fields: Record<string, unknown>,
): { ok: boolean; missing: string[] } {
  const missing = requiredFields(type).filter((name) => {
    const value = fields[name]
    return value === undefined || value === null || (typeof value === 'string' && !value.trim())
  })
  return { ok: missing.length === 0, missing }
}

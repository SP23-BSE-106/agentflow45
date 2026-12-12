/**
 * Integration SDK — barrel (AF-011/AF-012/AF-021).
 *
 * Importing this module registers the full catalog: the four shipped
 * adapters (Gmail, Google Sheets, Google Drive, Slack), the eight
 * hand-written Tier-1 adapters, and the 88 declarative Tier-2
 * definitions — 100 integrations in total. Adding an integration
 * means writing one adapter file (or one definition entry) and one
 * `register…Adapter()` line here — nothing else changes.
 */

import { registerGmailAdapter } from './adapters/gmail'
import { registerSheetsAdapter } from './adapters/sheets'
import { registerDriveAdapter } from './adapters/drive'
import { registerSlackAdapter } from './adapters/slack'
import { registerGithubAdapter } from './adapters/github'
import { registerNotionAdapter } from './adapters/notion'
import { registerAirtableAdapter } from './adapters/airtable'
import { registerDiscordAdapter } from './adapters/discord'
import { registerTelegramAdapter } from './adapters/telegram'
import { registerTrelloAdapter } from './adapters/trello'
import { registerAsanaAdapter } from './adapters/asana'
import { registerHubspotAdapter } from './adapters/hubspot'
import { adapterFromDefinition } from './definition'
import { TIER2_DEFINITIONS } from './definitions'
import { registerIntegration } from './registry'

registerGmailAdapter()
registerSheetsAdapter()
registerDriveAdapter()
registerSlackAdapter()
registerGithubAdapter()
registerNotionAdapter()
registerAirtableAdapter()
registerDiscordAdapter()
registerTelegramAdapter()
registerTrelloAdapter()
registerAsanaAdapter()
registerHubspotAdapter()
for (const definition of TIER2_DEFINITIONS) {
  registerIntegration(adapterFromDefinition(definition))
}

export { gmailAdapter } from './adapters/gmail'
export { sheetsAdapter } from './adapters/sheets'
export { driveAdapter } from './adapters/drive'
export { slackAdapter } from './adapters/slack'
export { githubAdapter } from './adapters/github'
export { notionAdapter } from './adapters/notion'
export { airtableAdapter } from './adapters/airtable'
export { discordAdapter } from './adapters/discord'
export { telegramAdapter } from './adapters/telegram'
export { trelloAdapter } from './adapters/trello'
export { asanaAdapter } from './adapters/asana'
export { hubspotAdapter } from './adapters/hubspot'
export { adapterFromDefinition, validateConnectorDefinition } from './definition'
export type { ConnectorDefinition, DefinitionAuth, DefinitionOperation } from './definition'
export { TIER2_DEFINITIONS } from './definitions'
export { registerIntegration, getIntegration, listIntegrations, integrationOperation } from './registry'
export { IntegrationError, normalizeProviderError, normalizeTransportError } from './errors'
export type { IntegrationErrorCode } from './errors'
export {
  createFetchTransport,
  createStubTransport,
  withRetry,
  callJson,
  collectPages,
  getDefaultTransport,
  __setDefaultTransportForTests,
} from './transport'
export type { StubRoute, StubTransport } from './transport'
export { validateOperationInput, validateOperationOutput, paginationInput, queryInput } from './validate'
export type { OperationValidation } from './validate'
export { testIntegrationCredentials, verifyOperationFor, VERIFY_OPERATION } from './verify'
export type { IntegrationTestResult } from './verify'
export {
  INTEGRATION_CREDENTIAL_TYPES,
  integrationRequiredFields,
  validateIntegrationCredentialFields,
  integrationSecretFields,
} from './credentials'
export type { IntegrationCredentialType, IntegrationCredentialField } from './credentials'
export type {
  IntegrationAdapter,
  IntegrationOperation,
  IntegrationResult,
  IntegrationCallContext,
  IntegrationAuth,
  IntegrationAuthKind,
  IntegrationTransport,
  TransportRequest,
  TransportResponse,
  IntegrationConnectionStatus,
} from './types'

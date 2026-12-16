/**
 * Integration node descriptions (AF-012/AF-021).
 *
 * One description per integration node. The builder renders its palette
 * and settings panel from these, so adding an integration node means
 * adding a description — no hand-built form. Config is two fields:
 * `operation` (which adapter operation to run) and `parameters` (its
 * inputs as JSON, with {{ }} expressions resolved per item).
 *
 * Registration is explicit, not a side effect: call
 * `registerIntegrationNodeTypes()` once (wired into
 * `src/lib/nodes/index.ts` next to the other description imports).
 * The descriptions validate through the registry's own
 * `registerNodeType` checks, and the AF-005 derived config schemas
 * (`src/lib/nodes/schemas`) pick them up automatically once
 * registered — no second copy of the config shape anywhere.
 *
 * The four shipped integrations (Gmail, Google Sheets, Google Drive,
 * Slack) keep hand-written descriptions. Every other adapter gets a
 * derived description with the same shape (AF-021): its operations as
 * the options list, its credential type, and the generic integration
 * executor.
 *
 * The derived descriptions are sourced from the generated, client-safe
 * metadata module (`@/lib/integrations/catalog-meta`) — pure data, no
 * imports — and NOT from the SDK barrel: importing the barrel would
 * pull the server-only transport (`node:dns/promises` via `ssrf.ts`)
 * into the client-bundled workflow-builder page and break `next
 * build`. The catalog test asserts the metadata matches the live
 * registry exactly, so a stale palette fails loudly.
 */

import { INTEGRATION_NODE_META } from '@/lib/integrations/catalog-meta'

import { registerNodeType, type NodeDescription } from '../registry'

function integrationDescription(
  name: string,
  displayName: string,
  credentialType: string,
  operations: Array<{ name: string; value: string }>,
  description: string,
): NodeDescription {
  return {
    name,
    displayName,
    group: ['output'],
    version: 1,
    inputs: ['main'],
    outputs: ['main'],
    credentials: [{ name: credentialType, required: true }],
    properties: [
      {
        name: 'operation',
        displayName: 'Operation',
        type: 'options',
        default: operations[0]?.value ?? '',
        options: operations,
        description: 'What this step does. Each operation asks for its own inputs in Parameters below.',
        required: true,
      },
      {
        name: 'parameters',
        displayName: 'Parameters',
        type: 'json',
        default: {},
        description:
          'The inputs for the chosen operation, as a JSON object. Values may use {{ }} expressions, e.g. { "to": "{{ $json.email }}" } means “use the email value that arrived here”.',
        required: true,
      },
    ],
    defaults: { name: displayName },
    icon: 'web',
    description,
  }
}

export const gmailDescription: NodeDescription = integrationDescription(
  'gmail',
  'Gmail',
  'googleOAuth2',
  [
    { name: 'List Messages', value: 'listMessages' },
    { name: 'Get Message', value: 'getMessage' },
    { name: 'Send Message', value: 'sendMessage' },
    { name: 'Watch Mailbox (webhook)', value: 'watch' },
  ],
  'Reads, searches, and sends email with the connected Google account.',
)

export const googleSheetsDescription: NodeDescription = integrationDescription(
  'googleSheets',
  'Google Sheets',
  'googleOAuth2',
  [
    { name: 'Read Range', value: 'readRange' },
    { name: 'Append Rows', value: 'appendValues' },
    { name: 'Update Range', value: 'updateValues' },
    { name: 'Create Spreadsheet', value: 'createSpreadsheet' },
  ],
  'Reads and writes rows in Google Sheets with the connected Google account.',
)

export const googleDriveDescription: NodeDescription = integrationDescription(
  'googleDrive',
  'Google Drive',
  'googleOAuth2',
  [
    { name: 'List Files', value: 'listFiles' },
    { name: 'Get File', value: 'getFile' },
    { name: 'Create File', value: 'createFile' },
    { name: 'Upload File', value: 'uploadFile' },
    { name: 'Delete File', value: 'deleteFile' },
  ],
  'Lists, reads, uploads, and deletes files in Google Drive with the connected Google account.',
)

export const slackDescription: NodeDescription = integrationDescription(
  'slack',
  'Slack',
  'slackBotToken',
  [
    { name: 'Post Message', value: 'postMessage' },
    { name: 'List Channels', value: 'listChannels' },
    { name: 'List Messages', value: 'listMessages' },
    { name: 'Post via Incoming Webhook', value: 'postWebhookMessage' },
  ],
  'Posts and reads messages in Slack with the connected bot token.',
)

export const INTEGRATION_NODE_DESCRIPTIONS = [
  gmailDescription,
  googleSheetsDescription,
  googleDriveDescription,
  slackDescription,
] as const

/** Register the four hand-written integration descriptions plus a
 *  derived description for every adapter in the generated metadata
 *  (AF-021; the metadata excludes the four hand-written ids by
 *  construction). Throws on a duplicate registration, like every
 *  other description. */
export function registerIntegrationNodeTypes(): void {
  for (const desc of INTEGRATION_NODE_DESCRIPTIONS) {
    registerNodeType(desc)
  }
  for (const meta of INTEGRATION_NODE_META) {
    registerNodeType(
      integrationDescription(
        meta.id,
        meta.displayName,
        meta.credentialType,
        meta.operations,
        `Use ${meta.displayName} (${meta.category}) with the connected credential.`,
      ),
    )
  }
}

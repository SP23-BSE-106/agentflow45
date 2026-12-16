/**
 * Node registry aggregate (Lane E).
 *
 * Imports ONLY Lane E's descriptions and registers them, so importing this
 * module is enough for the builder to list every core node type. Other
 * lanes expose their descriptions through their own register modules and
 * the coordinator wires them in at merge time.
 *
 * MERGE-2 (AF-011/012): the four integration descriptions
 * (Gmail / Google Sheets / Google Drive / Slack) are wired in below via
 * registerIntegrationNodeTypes() — the palette now lists 117 registry
 * types (17 core + 100 integrations, AF-021).
 */

import { registerNodeAlias, registerNodeType } from './registry';
import {
  webhookDescription,
  scheduleDescription,
  manualTriggerDescription,
  errorTriggerDescription,
  formTriggerDescription,
  executeWorkflowTriggerDescription,
} from './descriptions/triggers';
import { codeDescription, setDescription, httpRequestDescription } from './descriptions/core';
import {
  ifDescription,
  switchDescription,
  mergeDescription,
  splitInBatchesDescription,
  waitDescription,
  respondToWebhookDescription,
  executeWorkflowDescription,
} from './descriptions/flow';
// Multi-agent team nodes (merge-time wiring — see the module doc comment).
import { askDescription } from './descriptions/team';
// Integration nodes (MERGE-2, AF-011/012): Gmail, Google Sheets,
// Google Drive, Slack — registered via registerIntegrationNodeTypes()
// below, next to the other description imports.
import { registerIntegrationNodeTypes } from './descriptions/integrations';

export {
  registerNodeAlias,
  registerNodeType,
  getNodeType,
  defaultVersion,
  listNodeTypes,
} from './registry';
export type { NodeDescription, NodeProperty, NodePropertyType } from './registry';

export const CORE_NODE_DESCRIPTIONS = [
  webhookDescription,
  scheduleDescription,
  manualTriggerDescription,
  errorTriggerDescription,
  formTriggerDescription,
  executeWorkflowTriggerDescription,
  codeDescription,
  setDescription,
  httpRequestDescription,
  ifDescription,
  switchDescription,
  mergeDescription,
  splitInBatchesDescription,
  waitDescription,
  respondToWebhookDescription,
  executeWorkflowDescription,
  askDescription,
] as const;

for (const desc of CORE_NODE_DESCRIPTIONS) {
  registerNodeType(desc);
}

// MERGE-2 (AF-011/012): register the four integration node types
// (Gmail / Google Sheets / Google Drive / Slack). Explicit call, no
// import side effect — the descriptions module only registers when
// this runs, once, next to the core registrations above.
registerIntegrationNodeTypes();

// Canonical HTTP name is 'httpRequest'; 'http' is the alias saved workflows
// carry (see src/lib/mongo/workflow.ts). Registering the alias here makes
// getNodeType('http') resolve, so runWorkflow routes an 'http' graph to the
// item executor instead of the string executor, which cannot run it.
registerNodeAlias('http', 'httpRequest');

// AF-005 (M1): canonical manual entry trigger is 'manualTrigger'
// (registry description + dedicated executor). 'manual' is the spelling
// saved workflows and the NodeType union carry; aliasing it here makes
// getNodeType('manual') resolve, so runWorkflow routes a 'manual' graph
// to the item executor instead of the string executor, which fails it
// honestly. Never emit 'manual' for new nodes.
registerNodeAlias('manual', 'manualTrigger');

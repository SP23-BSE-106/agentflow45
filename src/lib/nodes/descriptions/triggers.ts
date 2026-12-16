/**
 * Trigger node descriptions.
 *
 * A trigger is the entry point of a workflow: it produces the first items
 * instead of consuming them, so every trigger has no inputs and one main
 * output. Descriptions are original code written fresh for AgentFlow.
 */

import type { NodeDescription } from '../registry';

export const webhookDescription: NodeDescription = {
  name: 'webhook',
  displayName: 'Webhook',
  group: ['trigger'],
  version: 1,
  inputs: [],
  outputs: ['main'],
  // Lane E (M10 / D2a): the webhook fields used to be editable here
  // (method/path/respond/code/auth), but nothing reads them — the path
  // derives from the workflow id and routing uses workflow-level
  // registration — so they were dead ends. Removed, not wired: the panel
  // now shows "needs no settings", like the other triggers.
  properties: [],
  defaults: { name: 'Webhook' },
  icon: 'link',
  description: 'Starts the flow when another app sends a message to its special link. Copy the link from the agent page and paste it into the other app — for example WhatsApp Business. The live link only works once the flow is active; while you are trying things out, use the test link instead.',
  webhooks: true,
};

export const scheduleDescription: NodeDescription = {
  name: 'schedule',
  displayName: 'Schedule Trigger',
  group: ['trigger', 'schedule'],
  version: 1,
  inputs: [],
  outputs: ['main'],
  // Lane E (M10 / D2a): the schedule fields used to be editable here
  // (rule/cron/interval/timezone), but nothing reads them — firing reads
  // agent.schedule.cron/timezone, never node config — so they were dead
  // ends. Removed, not wired: the panel now shows "needs no settings".
  properties: [],
  defaults: { name: 'Schedule Trigger' },
  icon: 'clock',
  description: 'Starts the flow at times you choose — on a repeating schedule.',
};

export const manualTriggerDescription: NodeDescription = {
  name: 'manualTrigger',
  displayName: 'Manual Trigger',
  group: ['trigger'],
  version: 1,
  inputs: [],
  outputs: ['main'],
  properties: [],
  defaults: { name: 'Manual Trigger' },
  icon: 'press',
  description: 'Starts the flow when you press Run. No settings needed.',
};

export const errorTriggerDescription: NodeDescription = {
  name: 'errorTrigger',
  displayName: 'Error Trigger',
  group: ['trigger'],
  version: 1,
  inputs: [],
  outputs: ['main'],
  properties: [],
  defaults: { name: 'Error Trigger' },
  icon: 'error',
  description: 'Starts a flow when another flow fails, so it can tell someone or tidy up. It receives what went wrong, which flow failed, and that run’s reference. This step itself has no settings: the failing flow chooses this flow as its fallback, so the link is made on the failing flow, not here.',
};

export const formTriggerDescription: NodeDescription = {
  name: 'formTrigger',
  displayName: 'Form Trigger',
  group: ['trigger'],
  version: 1,
  inputs: [],
  outputs: ['main'],
  properties: [
    {
      name: 'formTitle',
      displayName: 'Form Title',
      type: 'string',
      default: 'Submit',
      description: 'Title shown at the top of the hosted form.',
      required: true,
    },
    {
      name: 'formDescription',
      displayName: 'Form Description',
      type: 'string',
      default: '',
      description: 'Short text shown under the title. Leave empty for no description.',
    },
    {
      name: 'formFields',
      displayName: 'Form Fields',
      type: 'json',
      default: [],
      description: 'The questions on the form. Each question has a short name, the words shown to the person filling it in, a type (short answer, number, yes or no, a longer answer box, a choice from a list, or an email address), and whether it must be answered.',
    },
  ],
  defaults: { name: 'Form Trigger' },
  icon: 'form',
  description: 'Starts the flow when someone fills in its form. The answers come first.',
};

export const executeWorkflowTriggerDescription: NodeDescription = {
  name: 'executeWorkflowTrigger',
  displayName: 'Execute Workflow Trigger',
  group: ['trigger'],
  version: 1,
  inputs: [],
  outputs: ['main'],
  properties: [],
  defaults: { name: 'Execute Workflow Trigger' },
  icon: 'call-flow',
  description: 'The starting point of a helper flow that is only ever started by another flow. The calling flow runs it with its Execute Workflow step, which picks this flow from a list — nothing to paste or type. Whatever the calling flow sends arrives here first, and this flow’s answer goes back to the caller.',
};

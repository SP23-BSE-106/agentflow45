/**
 * Flow-control node descriptions: If, Switch, Merge, Split In Batches,
 * Wait, Respond To Webhook, Execute Workflow.
 *
 * Descriptions are original code written fresh for AgentFlow.
 */

import type { NodeDescription } from '../registry';

export const ifDescription: NodeDescription = {
  name: 'if',
  displayName: 'If',
  group: ['transform'],
  version: 1,
  inputs: ['main'],
  outputs: ['main', 'main'],
  properties: [
    {
      name: 'expression',
      displayName: 'Expression',
      type: 'string',
      default: '',
      description:
        'One rule as an expression, e.g. {{ $json.score }} >= 10 or $json.status == "ready". When an expression is set it decides the branch; otherwise the field rule below does.',
    },
    {
      name: 'field',
      displayName: 'Field',
      type: 'string',
      default: '',
      description:
        'Field on each item to check, e.g. status. Used only when no expression is set above.',
    },
    {
      name: 'operator',
      displayName: 'Operator',
      type: 'options',
      default: '==',
      options: [
        { name: 'Equals', value: '==' },
        { name: 'Does not equal', value: '!=' },
        { name: 'Greater than', value: '>' },
        { name: 'Greater than or equal', value: '>=' },
        { name: 'Less than', value: '<' },
        { name: 'Less than or equal', value: '<=' },
        { name: 'Contains', value: 'contains' },
        { name: 'Does not contain', value: 'not_contains' },
        { name: 'Starts with', value: 'starts_with' },
        { name: 'Ends with', value: 'ends_with' },
      ],
      description: 'How the field is compared to the value. Used only when no expression is set above.',
    },
    {
      name: 'value',
      displayName: 'Value',
      type: 'string',
      default: '',
      description:
        'Value to compare against, e.g. ready or 10. A number is compared as a number and true/false as true/false. Used only when no expression is set above.',
    },
  ],
  defaults: { name: 'If' },
  icon: 'choice',
  description: 'Sends what comes in one way or the other, depending on its rules.',
};

export const switchDescription: NodeDescription = {
  name: 'switch',
  displayName: 'Switch',
  group: ['transform'],
  version: 1,
  inputs: ['main'],
  outputs: ['main', 'main', 'main'],
  properties: [
    {
      name: 'rules',
      displayName: 'Rules',
      type: 'json',
      default: [],
      description:
        'Rules as a list, e.g. [{ "field": "status", "operator": "==", "value": "paid", "output": "output0" }]. The first matching rule wins; items matching no rule go to the default output. A rule may also match several fields at once with "match", e.g. { "match": { "status": "paid", "region": "eu" }, "output": "output0" }.',
    },
    {
      name: 'expressionRules',
      displayName: 'Expression Rules',
      type: 'json',
      default: [],
      description:
        'Rules as expressions, e.g. [{ "expression": "{{ $json.score }} >= 10", "output": "output0" }]. Checked after the field rules above, in order.',
    },
  ],
  defaults: { name: 'Switch' },
  icon: 'choice',
  description: 'Sends what comes in to one of its ways out, depending on the rules.',
};

export const mergeDescription: NodeDescription = {
  name: 'merge',
  displayName: 'Merge',
  group: ['transform'],
  version: 1,
  inputs: ['main', 'main'],
  outputs: ['main'],
  properties: [
    {
      name: 'mode',
      displayName: 'Mode',
      type: 'options',
      default: 'append',
      options: [
        { name: 'Append — stack the inputs end to end', value: 'append' },
        { name: 'Combine — join matching items side by side', value: 'combine' },
      ],
      description: 'How the two directions are joined.',
      required: true,
    },
  ],
  defaults: { name: 'Merge' },
  icon: 'merge',
  description: 'Joins what comes in from two directions into one flow.',
};

export const splitInBatchesDescription: NodeDescription = {
  name: 'splitInBatches',
  displayName: 'Split In Batches',
  group: ['transform'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  properties: [
    {
      name: 'batchSize',
      displayName: 'Batch Size',
      type: 'number',
      default: 10,
      description: 'How many to pass on per group. The step runs once per group.',
      required: true,
    },
  ],
  defaults: { name: 'Split In Batches' },
  icon: 'batches',
  description: 'Splits what comes in into small groups and handles one group at a time.',
};

export const waitDescription: NodeDescription = {
  name: 'wait',
  displayName: 'Wait',
  group: ['organisation'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  properties: [
    {
      name: 'resumeKind',
      displayName: 'Resume',
      type: 'options',
      default: 'time',
      options: [
        { name: 'After a time interval — or at a specific time below', value: 'time' },
        { name: 'On a webhook call', value: 'webhook' },
        { name: 'On a form submission', value: 'form' },
      ],
      description:
        'What picks the flow up again. A time wait picks up on its own; a webhook or form wait picks up when someone calls the wait link or fills in the form.',
      required: true,
    },
    {
      name: 'amount',
      displayName: 'Amount',
      type: 'number',
      default: 1,
      description: 'How long to wait, in the unit below. Only for time waits with no Resume At set.',
      required: true,
    },
    {
      name: 'unit',
      displayName: 'Unit',
      type: 'options',
      default: 'minutes',
      options: [
        { name: 'Seconds', value: 'seconds' },
        { name: 'Minutes', value: 'minutes' },
        { name: 'Hours', value: 'hours' },
        { name: 'Days', value: 'days' },
      ],
      description: 'Unit for the amount above. Only for time waits with no Resume At set.',
    },
    {
      name: 'resumeAt',
      displayName: 'Resume At',
      type: 'string',
      default: '',
      description:
        'Date and time to resume at, e.g. "2026-11-19T00:00:00+05:00". Only for time waits; when set it wins over Amount and Unit. Leave empty to wait the Amount + Unit instead.',
    },
  ],
  defaults: { name: 'Wait' },
  icon: 'wait',
  description: 'Pauses the flow and picks it up again later. The pause survives a restart.',
};

export const respondToWebhookDescription: NodeDescription = {
  name: 'respondToWebhook',
  displayName: 'Respond To Webhook',
  group: ['output'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  properties: [
    {
      name: 'statusCode',
      displayName: 'Response Code',
      type: 'number',
      default: 200,
      description: 'The number to send back to whoever started the flow.',
    },
    {
      name: 'body',
      displayName: 'Response Body',
      type: 'string',
      default: '',
      description: 'What to send back. To put a value from the flow into the reply, write it in double curly brackets, e.g. {{ $json.name }} puts the name from the incoming message into the reply. Leave empty to send the flow’s answer instead.',
    },
    {
      name: 'headers',
      displayName: 'Response Headers',
      type: 'json',
      default: {},
      description: 'Extra details sent back with the reply, written as name-and-value pairs, e.g. { "Content-Type": "application/json" } tells the caller the reply is in JSON format. Leave empty if you do not need any.',
    },
  ],
  defaults: { name: 'Respond To Webhook' },
  icon: 'respond',
  description: 'Answers whoever started the flow through a link. If the flow was not started that way, things pass through unchanged.',
};

export const executeWorkflowDescription: NodeDescription = {
  name: 'executeWorkflow',
  displayName: 'Ask another agent',
  group: ['agent'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  properties: [
    {
      name: 'workflowId',
      displayName: 'Agent to ask',
      type: 'string',
      default: '',
      description: 'Which of your agents to ask. It answers from its own documents, and this agent merges its answer into one complete reply. Your agent cannot ask itself.',
      required: true,
    },
    {
      name: 'question',
      displayName: 'Question to ask',
      type: 'string',
      default: '',
      description: 'Leave empty to ask the user\u2019s question exactly as they asked it. Fill this in only when this step should ask something more specific.',
    },
    {
      name: 'alwaysAsk',
      displayName: 'Ask even when my documents cover it',
      type: 'boolean',
      default: false,
      description: 'Off (recommended): this agent answers from its own documents first and only asks the connected agent when its documents do not cover the question. On: ask every time, to combine both agents\u2019 answers.',
    },
  ],
  defaults: { name: 'Ask another agent' },
  icon: 'run-flow',
  description: 'Asks one of your other agents a question. This agent tries its own documents first and only asks when they do not cover the question; the other agent answers from its own documents, and this agent replies with one complete answer.',
};

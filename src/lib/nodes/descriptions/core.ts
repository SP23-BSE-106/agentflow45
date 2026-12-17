/**
 * Core transform node descriptions: Code, Set, HTTP Request.
 *
 * Descriptions are original code written fresh for AgentFlow. The Code node
 * runs its code
 * through the sandboxed expression/code path (Lane F/H own execution); this
 * file only describes the node, it never evaluates anything.
 */

import type { NodeDescription } from '../registry';

export const codeDescription: NodeDescription = {
  name: 'code',
  displayName: 'Code',
  group: ['transform'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  properties: [
    {
      name: 'code',
      displayName: 'JavaScript Code',
      type: 'string',
      default: '// Return the items to pass on. `items` holds every incoming item.\nreturn items;',
      description: 'JavaScript that runs once over all incoming items, in a sandbox with no access to process, require, or the filesystem, and stops after 5 seconds. Return the items to pass on.',
      required: true,
    },
  ],
  defaults: { name: 'Code' },
  icon: 'code',
  description: 'Runs a small piece of code over what comes in, and passes the result on.',
};

export const setDescription: NodeDescription = {
  name: 'set',
  displayName: 'Set',
  group: ['transform'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  properties: [
    {
      name: 'values',
      displayName: 'Values to Set',
      type: 'json',
      default: {},
      description: 'Fields to set on each item, as a JSON object. Values may use {{ }} expressions, e.g. { "fullName": "{{ $json.firstName }} {{ $json.lastName }}" }.',
      required: true,
    },
  ],
  defaults: { name: 'Set' },
  icon: 'set',
  description: 'Sets values on what comes in, keeping the values already there. Use it to rename or add values before the next step.',
};

export const httpRequestDescription: NodeDescription = {
  name: 'httpRequest',
  displayName: 'HTTP Request',
  group: ['output'],
  version: 1,
  inputs: ['main'],
  outputs: ['main'],
  credentials: [
    { name: 'httpBasicAuth', required: false },
    { name: 'httpHeaderAuth', required: false },
  ],
  properties: [
    {
      name: 'method',
      displayName: 'Method',
      type: 'options',
      default: 'GET',
      options: [
        { name: 'GET', value: 'GET' },
        { name: 'POST', value: 'POST' },
        { name: 'PUT', value: 'PUT' },
        { name: 'PATCH', value: 'PATCH' },
        { name: 'DELETE', value: 'DELETE' },
      ],
      description: 'How to make the request.',
      required: true,
    },
    {
      name: 'url',
      displayName: 'URL',
      type: 'string',
      default: '',
      description: 'The web address to ask. Only public addresses are used; private or local addresses are blocked.',
      required: true,
    },
    {
      name: 'body',
      displayName: 'Body',
      type: 'string',
      default: '',
      description: 'The request body, sent whenever this is filled in (use it with POST, PUT, and PATCH; leave empty to send no body). Values may use {{ }} expressions. The step gives up if the server does not answer within 10 seconds.',
    },
  ],
  defaults: { name: 'HTTP Request' },
  icon: 'web',
  description: 'Asks a web address for information and passes the answer on.',
};

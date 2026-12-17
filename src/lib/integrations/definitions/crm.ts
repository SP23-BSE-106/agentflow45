/**
 * Tier-2 declarative connectors — CRM & Sales (AF-021).
 *
 * Every endpoint here is a real public API operation, verified against
 * the provider's documented REST API. No live call is made in-sandbox;
 * the parameterized catalog test proves request construction (method +
 * URL + auth) for each operation through the stub transport.
 */

import { z } from 'zod'

import type { ConnectorDefinition } from '../definition'

export const CRM_DEFINITIONS: ConnectorDefinition[] = [
  {
    id: 'salesforce',
    displayName: 'Salesforce',
    category: 'CRM & Sales',
    logoSlug: 'salesforce',
    credentialType: 'salesforceAuth',
    auth: { kind: 'oauth2', field: 'accessToken', placement: 'header' },
    baseUrl: 'https://salesforce.example.invalid',
    baseUrlField: 'baseUrl',
    operations: [
      {
        name: 'queryRecords',
        displayName: 'Query Records (SOQL)',
        description: 'Run a SOQL query.',
        method: 'GET',
        path: '/services/data/v59.0/query',
        inputSchema: z.object({ q: z.string().min(1) }),
        query: ['q'],
      },
      {
        name: 'createContact',
        displayName: 'Create Contact',
        description: 'Create a contact.',
        method: 'POST',
        path: '/services/data/v59.0/sobjects/Contact',
        inputSchema: z.object({
          LastName: z.string().min(1),
          FirstName: z.string().optional(),
          Email: z.string().optional(),
        }),
        body: ['LastName', 'FirstName', 'Email'],
      },
      {
        name: 'getAccount',
        displayName: 'Get Account',
        description: 'Read one account by id.',
        method: 'GET',
        path: '/services/data/v59.0/sobjects/Account/{id}',
        inputSchema: z.object({ id: z.string().min(1) }),
      },
    ],
  },
  {
    id: 'zendesk',
    displayName: 'Zendesk',
    category: 'CRM & Sales',
    logoSlug: 'zendesk',
    credentialType: 'zendeskAuth',
    // API token + email = Basic email/token:token; OAuth token = Bearer.
    auth: { kind: 'token', field: 'token', placement: 'header', basicEmailField: 'email', basicEmailSuffix: '/token' },
    baseUrl: 'https://zendesk.example.invalid',
    baseUrlField: 'baseUrl',
    operations: [
      {
        name: 'listTickets',
        displayName: 'List Tickets',
        description: 'List tickets.',
        method: 'GET',
        path: '/api/v2/tickets',
        inputSchema: z.object({}),
      },
      {
        name: 'createTicket',
        displayName: 'Create Ticket',
        description: 'Create a ticket. The ticket object is the provider shape, e.g. { subject, comment: { body } }.',
        method: 'POST',
        path: '/api/v2/tickets',
        inputSchema: z.object({ ticket: z.looseObject({}) }),
        body: ['ticket'],
      },
      {
        name: 'getCurrentUser',
        displayName: 'Get Current User',
        description: 'Read the authenticated user.',
        method: 'GET',
        path: '/api/v2/users/me',
        inputSchema: z.object({}),
      },
    ],
  },
  {
    id: 'intercom',
    displayName: 'Intercom',
    category: 'CRM & Sales',
    logoSlug: 'intercom',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://api.intercom.io',
    operations: [
      {
        name: 'listAdmins',
        displayName: 'List Admins',
        description: 'List admins.',
        method: 'GET',
        path: '/admins',
        inputSchema: z.object({}),
      },
      {
        name: 'listContacts',
        displayName: 'List Contacts',
        description: 'List contacts.',
        method: 'GET',
        path: '/contacts',
        inputSchema: z.object({}),
      },
      {
        name: 'createMessage',
        displayName: 'Create Message',
        description: 'Send a message. The message object is the provider shape.',
        method: 'POST',
        path: '/messages',
        inputSchema: z.object({ message: z.looseObject({}) }),
        bodyField: 'message',
      },
    ],
  },
  {
    id: 'zoho',
    displayName: 'Zoho CRM',
    category: 'CRM & Sales',
    logoSlug: 'zoho',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header', prefix: 'Zoho-oauthtoken' },
    baseUrl: 'https://www.zohoapis.com/crm/v2',
    operations: [
      {
        name: 'listLeads',
        displayName: 'List Leads',
        description: 'List leads.',
        method: 'GET',
        path: '/Leads',
        inputSchema: z.object({}),
      },
      {
        name: 'createLead',
        displayName: 'Create Lead',
        description: 'Create leads. The data array is the provider shape.',
        method: 'POST',
        path: '/Leads',
        inputSchema: z.object({ data: z.array(z.looseObject({})).min(1) }),
        body: ['data'],
      },
      {
        name: 'listContacts',
        displayName: 'List Contacts',
        description: 'List contacts.',
        method: 'GET',
        path: '/Contacts',
        inputSchema: z.object({}),
      },
    ],
  },
]

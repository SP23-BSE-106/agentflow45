/**
 * Integration catalog tests (AF-021).
 *
 * Parameterized over EVERY adapter in the catalog (100): schema-valid
 * definition, at least one operation, correct request construction
 * (method + URL + auth) through the stub transport for the first
 * operation, a real brand SVG on disk for every app, and a logo in
 * every entry of GET /api/integrations.
 *
 * All provider calls go through the stub transport; all token values
 * below are test fixtures (test-… markers). No real provider is
 * called, and no live logo host is hit — the files on disk are the
 * evidence. What this file does NOT prove: a real call to any of the
 * 100 providers — that needs a real account per provider and is
 * NOT_TESTED at this level.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, assert, readJson } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')

require('@/lib/integrations') // registers the whole catalog
const { listIntegrations, getIntegration } = require('@/lib/integrations/registry')
const { createStubTransport } = require('@/lib/integrations/transport')
const { INTEGRATION_CREDENTIAL_TYPES } = require('@/lib/integrations/credentials')
const { TIER2_DEFINITIONS, validateConnectorDefinition } = require('@/lib/integrations')
const integrationsRoute = require('@/app/api/integrations/handler')

const PUBLIC_DIR = path.resolve(__dirname, '..', '..', '..', 'public')

// ── Zod fixture generation (zod v4 `_def` introspection) ─────────────

/**
 * A valid value for a zod schema. Throws on a shape it cannot build,
 * so an un-generatable operation fails loudly instead of silently
 * passing with an empty input.
 */
function fixtureValue(schema, fieldName) {
  const def = schema._def
  switch (def.type) {
    case 'string':
      // Slack incoming-webhook URLs are validated to the hooks host.
      if (fieldName === 'webhookUrl') return 'https://hooks.slack.com/services/test/test/test'
      return `test-${fieldName}`
    case 'number':
      return 1
    case 'boolean':
      return true
    case 'literal':
      return def.values[0]
    case 'enum':
      return schema.options[0]
    case 'array':
      return [fixtureValue(def.element, fieldName)]
    case 'object': {
      const out = {}
      for (const [key, sub] of Object.entries(def.shape)) {
        const value = fixtureValueIfRequired(sub, key)
        if (value !== undefined) out[key] = value
      }
      return out
    }
    case 'union':
      return fixtureValue(def.options[0], fieldName)
    case 'nullable':
      return fixtureValue(def.innerType, fieldName)
    case 'optional':
    case 'default':
      // Input-optional: the caller skips these, but a nested required
      // position still needs a value — unwrap to the inner type.
      return fixtureValue(def.innerType, fieldName)
    case 'pipe':
      return fixtureValue(def.in, fieldName)
    default:
      throw new Error(`no fixture for zod type "${def.type}" (field ${fieldName})`)
  }
}

/** undefined when the field is input-optional (optional/default), else a valid value. */
function fixtureValueIfRequired(schema, fieldName) {
  const def = schema._def
  if (def.type === 'optional' || def.type === 'default') return undefined
  return fixtureValue(schema, fieldName)
}

/** A valid input object for an operation's inputSchema (required fields only). */
function fixtureInput(inputSchema) {
  const out = {}
  for (const [key, sub] of Object.entries(inputSchema._def.shape)) {
    const value = fixtureValueIfRequired(sub, key)
    if (value !== undefined) out[key] = value
  }
  return out
}

/** A valid response body for an operation's outputSchema (undefined when none). */
function fixtureOutput(outputSchema) {
  if (!outputSchema) return {}
  return fixtureValue(outputSchema, 'output')
}

/** Test-marker credentials for a credential type (baseUrl gets a test host). */
function fixtureCredentials(credentialType) {
  const type = INTEGRATION_CREDENTIAL_TYPES[credentialType]
  assert.ok(type, `credential type ${credentialType} must exist`)
  const fields = {}
  for (const prop of type.properties) {
    fields[prop.name] = prop.name === 'baseUrl' ? 'https://test.example.invalid' : `test-${prop.name}`
  }
  return fields
}

function substituteTemplate(template, values) {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => values[name])
}

// ── Catalog shape ────────────────────────────────────────────────────

test('integrations catalog: exactly 100 adapters, unique ids, every one has a logo, a category, and operations', () => {
  const adapters = listIntegrations()
  assert.strictEqual(adapters.length, 100)
  const ids = adapters.map((a) => a.id)
  assert.strictEqual(new Set(ids).size, 100, 'adapter ids must be unique')
  for (const id of ['gmail', 'googleSheets', 'googleDrive', 'slack']) {
    assert.ok(ids.includes(id), `shipped adapter ${id} is still registered`)
  }
  for (const adapter of adapters) {
    assert.ok(adapter.displayName, `${adapter.id} needs a displayName`)
    assert.ok(adapter.logo && adapter.logo.startsWith('/integrations/') && adapter.logo.endsWith('.svg'), `${adapter.id} needs a logo path`)
    assert.ok(adapter.category, `${adapter.id} needs a category`)
    assert.ok(adapter.operations.length >= 1, `${adapter.id} needs at least one operation`)
    assert.ok(adapter.credentialType, `${adapter.id} needs a credentialType`)
    assert.ok(INTEGRATION_CREDENTIAL_TYPES[adapter.credentialType], `${adapter.id}: unknown credential type ${adapter.credentialType}`)
    assert.ok(typeof adapter.validateCredentials === 'function', `${adapter.id} needs validateCredentials`)
    assert.ok(typeof adapter.execute === 'function', `${adapter.id} needs execute`)
    const opNames = adapter.operations.map((op) => op.name)
    assert.strictEqual(new Set(opNames).size, opNames.length, `${adapter.id}: duplicate operation names`)
  }
})

// ── Tier-2 definitions ───────────────────────────────────────────────

test('integrations catalog: generated node metadata matches the live registry exactly', () => {
  // The client-bundled descriptions read the generated metadata module
  // instead of the SDK barrel (which would pull server-only transport
  // into the client bundle). This test is the drift guard: any adapter
  // added, removed, renamed, or re-operated must re-run the generator.
  const { INTEGRATION_NODE_META } = require('@/lib/integrations/catalog-meta')
  const handWritten = new Set(['gmail', 'googleSheets', 'googleDrive', 'slack'])
  const derived = listIntegrations().filter((adapter) => !handWritten.has(adapter.id))
  assert.strictEqual(INTEGRATION_NODE_META.length, derived.length)
  assert.strictEqual(INTEGRATION_NODE_META.length, 96)
  const byId = new Map(INTEGRATION_NODE_META.map((meta) => [meta.id, meta]))
  assert.strictEqual(new Set(byId.keys()).size, INTEGRATION_NODE_META.length, 'metadata ids must be unique')
  for (const id of handWritten) {
    assert.ok(!byId.has(id), `metadata must not carry hand-written ${id}`)
  }
  for (const adapter of derived) {
    const meta = byId.get(adapter.id)
    assert.ok(meta, `metadata is missing ${adapter.id} — re-run scripts/generate-integration-node-meta.cjs`)
    assert.strictEqual(meta.displayName, adapter.displayName, `${adapter.id}: displayName`)
    assert.strictEqual(meta.category, adapter.category, `${adapter.id}: category`)
    assert.strictEqual(meta.credentialType, adapter.credentialType, `${adapter.id}: credentialType`)
    assert.deepStrictEqual(
      meta.operations,
      adapter.operations.map((op) => ({ name: op.displayName, value: op.name })),
      `${adapter.id}: operations`,
    )
  }
})

test('integrations catalog: all 88 Tier-2 definitions are schema-valid and their auth/base references resolve', () => {
  assert.strictEqual(TIER2_DEFINITIONS.length, 88)
  const byId = new Map(TIER2_DEFINITIONS.map((def) => [def.id, def]))
  assert.strictEqual(new Set(byId.keys()).size, 88, 'definition ids must be unique')
  for (const def of TIER2_DEFINITIONS) {
    const issues = validateConnectorDefinition(def)
    assert.deepStrictEqual(issues, [], `${def.id}: ${issues.join('; ')}`)
    assert.ok(getIntegration(def.id), `${def.id} is registered`)
    const type = INTEGRATION_CREDENTIAL_TYPES[def.credentialType]
    assert.ok(type, `${def.id}: unknown credential type ${def.credentialType}`)
    const propNames = new Set(type.properties.map((prop) => prop.name))
    assert.ok(propNames.has(def.auth.field), `${def.id}: auth field ${def.auth.field} is not a ${def.credentialType} field`)
    if (def.baseUrlField) {
      assert.ok(propNames.has(def.baseUrlField), `${def.id}: baseUrl field ${def.baseUrlField} is not a ${def.credentialType} field`)
    }
    for (const template of [
      ...Object.values(def.auth.extraHeaders ?? {}),
      ...Object.values(def.auth.extraQuery ?? {}),
    ]) {
      for (const [, name] of template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
        assert.ok(propNames.has(name), `${def.id}: template field {${name}} is not a ${def.credentialType} field`)
      }
    }
    for (const field of def.operations.flatMap((op) => op.bodyCredentials ?? [])) {
      assert.ok(propNames.has(field), `${def.id}: bodyCredentials field ${field} is not a ${def.credentialType} field`)
    }
    // Every path placeholder resolves from the input schema or the credential fields.
    for (const op of def.operations) {
      for (const [, name] of op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
        const inInput = name in op.inputSchema._def.shape
        assert.ok(inInput || propNames.has(name), `${def.id} ${op.name}: path param {${name}} is neither an input nor a credential field`)
      }
    }
  }
})

// ── Request construction, Tier-2 (generic, per definition) ──────────

/** One Tier-2 operation's full request-construction check (method +
 *  URL + auth + query/body), shared by the first-op test and the
 *  every-op sweep below. */
async function checkTier2Operation(def, op) {
  const adapter = getIntegration(def.id)
  const input = fixtureInput(op.inputSchema)
  const creds = fixtureCredentials(def.credentialType)
  const stub = createStubTransport([
    {
      method: op.method,
      pattern: '',
      respond: () => ({ status: 200, json: fixtureOutput(op.outputSchema) }),
    },
  ])
  const result = await adapter.execute(op.name, input, { credentials: creds, transport: stub, retryBaseMs: 0 })
  assert.strictEqual(stub.calls.length, 1, `${def.id} ${op.name}: expected exactly one call`)
  const call = stub.calls[0]
  assert.strictEqual(call.method, op.method, `${def.id} ${op.name}: method`)
  const effectiveBase = def.baseUrlField ? creds[def.baseUrlField] : def.baseUrl
  assert.ok(call.url.startsWith(effectiveBase), `${def.id} ${op.name}: URL ${call.url} must start with ${effectiveBase}`)
  assert.ok(!call.url.includes('{') && !call.url.includes('}'), `${def.id} ${op.name}: unresolved placeholder in ${call.url}`)
  const url = new URL(call.url)
  // Auth: header, query param, or none — exactly as the definition says.
  if (def.auth.placement === 'header') {
    const header = def.auth.header ?? 'Authorization'
    const prefix = def.auth.prefix ?? (header === 'Authorization' ? 'Bearer' : '')
    const email = def.auth.basicEmailField ? creds[def.auth.basicEmailField] : ''
    const expected = email
      ? `Basic ${Buffer.from(`${email}${def.auth.basicEmailSuffix ?? ''}:${creds[def.auth.field]}`).toString('base64')}`
      : prefix
        ? `${prefix} ${creds[def.auth.field]}`
        : creds[def.auth.field]
    assert.strictEqual(call.headers[header], expected, `${def.id} ${op.name}: ${header} header`)
  } else if (def.auth.placement === 'query') {
    assert.strictEqual(url.searchParams.get(def.auth.param ?? 'api_key'), creds[def.auth.field], `${def.id} ${op.name}: query auth`)
  } else {
    assert.ok(!call.headers.Authorization, `${def.id} ${op.name}: placement none must not send Authorization`)
  }
  for (const [name, template] of Object.entries(def.auth.extraHeaders ?? {})) {
    assert.strictEqual(call.headers[name], substituteTemplate(template, creds), `${def.id} ${op.name}: extra header ${name}`)
  }
  for (const [name, template] of Object.entries(def.auth.extraQuery ?? {})) {
    assert.strictEqual(url.searchParams.get(name), substituteTemplate(template, creds), `${def.id} ${op.name}: extra query ${name}`)
  }
  // GET query: declared query fields (mapped names) and fixed query.
  if (op.method === 'GET') {
    for (const field of op.query ?? []) {
      if (input[field] === undefined) continue
      const param = op.queryMap?.[field] ?? field
      assert.strictEqual(url.searchParams.get(param), String(input[field]), `${def.id} ${op.name}: query ${param}`)
    }
    for (const [key, value] of Object.entries(op.fixedQuery ?? {})) {
      assert.strictEqual(url.searchParams.get(key), value, `${def.id} ${op.name}: fixed query ${key}`)
    }
  }
  // Non-GET body: declared body fields (or the bodyField value) ride in the body.
  if (op.method !== 'GET' && call.body) {
    if (op.bodyFormat === 'form') {
      const params = new URLSearchParams(call.body)
      for (const field of op.body ?? Object.keys(input)) {
        if (input[field] === undefined) continue
        assert.strictEqual(params.get(field), String(input[field]), `${def.id} ${op.name}: form body ${field}`)
      }
    } else {
      const body = JSON.parse(call.body)
      if (op.bodyField) {
        const value = input[op.bodyField]
        if (Array.isArray(value)) {
          assert.deepStrictEqual(body, value, `${def.id} ${op.name}: array bodyField`)
        } else {
          for (const [key, fieldValue] of Object.entries(value && typeof value === 'object' ? value : {})) {
            assert.deepStrictEqual(body[key], fieldValue, `${def.id} ${op.name}: bodyField ${key}`)
          }
          for (const field of op.bodyCredentials ?? []) {
            assert.strictEqual(body[field], creds[field], `${def.id} ${op.name}: body credential ${field}`)
          }
        }
      } else if (op.bodyTemplate) {
        // A fixed template body (GraphQL): the fields ride inside the
        // query string, not as top-level keys, so the generic per-field
        // body assertion does not apply — the op-specific tests verify
        // the rendered query. The sweep only requires a query string.
        assert.strictEqual(typeof body.query, 'string', `${def.id} ${op.name}: bodyTemplate body must carry a query string`)
        assert.ok(body.query.length > 0, `${def.id} ${op.name}: bodyTemplate query must not be empty`)
      } else {
        const pathParams = new Set([...op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]))
        const fields = op.body === 'all' || !op.body ? Object.keys(input).filter((key) => !pathParams.has(key)) : op.body
        for (const field of fields) {
          if (input[field] === undefined) continue
          assert.deepStrictEqual(body[field], input[field], `${def.id} ${op.name}: body ${field}`)
        }
        for (const field of op.bodyCredentials ?? []) {
          assert.strictEqual(body[field], creds[field], `${def.id} ${op.name}: body credential ${field}`)
        }
      }
    }
  }
  assert.ok(result && typeof result === 'object' && 'data' in result, `${def.id} ${op.name}: result carries data`)
}

test('integrations catalog: every Tier-2 first operation builds the right request through the stub', async () => {
  for (const def of TIER2_DEFINITIONS) {
    await checkTier2Operation(def, def.operations[0])
  }
})

test('integrations catalog: every Tier-2 operation (not just the first) builds the right request through the stub', async () => {
  let checked = 0
  for (const def of TIER2_DEFINITIONS) {
    for (const op of def.operations) {
      await checkTier2Operation(def, op)
      checked += 1
    }
  }
  assert.strictEqual(checked, 201, 'the sweep must cover every Tier-2 operation')
})

// ── Request construction, hand-written adapters (first operation) ───

const HAND_WRITTEN_FIRST_OP = {
  gmail: { op: 'listMessages', method: 'GET', path: '/gmail/v1/users/me/messages', auth: { kind: 'bearer', field: 'accessToken' } },
  googleSheets: { op: 'readRange', method: 'GET', path: '/v4/spreadsheets/', auth: { kind: 'bearer', field: 'accessToken' } },
  googleDrive: { op: 'listFiles', method: 'GET', path: '/drive/v3/files', auth: { kind: 'bearer', field: 'accessToken' } },
  slack: { op: 'postMessage', method: 'POST', path: '/chat.postMessage', auth: { kind: 'bearer', field: 'token' } },
  github: { op: 'listRepos', method: 'GET', path: '/user/repos', auth: { kind: 'bearer', field: 'token' } },
  notion: { op: 'search', method: 'POST', path: '/search', auth: { kind: 'bearer', field: 'token' }, extraHeaders: { 'Notion-Version': '2022-06-28' } },
  airtable: { op: 'listRecords', method: 'GET', path: '/v0/', auth: { kind: 'bearer', field: 'token' } },
  discord: { op: 'sendMessage', method: 'POST', path: '/channels/', auth: { kind: 'bearer', field: 'token', prefix: 'Bot' } },
  telegram: { op: 'sendMessage', method: 'POST', path: '/sendMessage', auth: { kind: 'path' } },
  trello: { op: 'listBoards', method: 'GET', path: '/members/me/boards', auth: { kind: 'query', params: ['key', 'token'] } },
  asana: { op: 'listTasks', method: 'GET', path: '/tasks', auth: { kind: 'bearer', field: 'token' } },
  hubspot: { op: 'listContacts', method: 'GET', path: '/crm/v3/objects/contacts', auth: { kind: 'bearer', field: 'token' } },
}

test('integrations catalog: every hand-written adapter first operation builds the right request through the stub', async () => {
  for (const [id, expected] of Object.entries(HAND_WRITTEN_FIRST_OP)) {
    const adapter = getIntegration(id)
    assert.ok(adapter, `${id} is registered`)
    const op = adapter.operations.find((entry) => entry.name === expected.op)
    assert.ok(op, `${id} has operation ${expected.op}`)
    const input = fixtureInput(op.inputSchema)
    const creds = fixtureCredentials(adapter.credentialType)
    const stub = createStubTransport([
      {
        method: expected.method,
        pattern: '',
        respond: () => ({ status: 200, json: fixtureOutput(op.outputSchema) }),
      },
    ])
    const result = await adapter.execute(expected.op, input, { credentials: creds, transport: stub, retryBaseMs: 0 })
    assert.strictEqual(stub.calls.length, 1, `${id} ${expected.op}: expected exactly one call`)
    const call = stub.calls[0]
    assert.strictEqual(call.method, expected.method, `${id} ${expected.op}: method`)
    assert.ok(call.url.startsWith(adapter.baseUrl), `${id} ${expected.op}: URL ${call.url} must start with ${adapter.baseUrl}`)
    assert.ok(call.url.includes(expected.path), `${id} ${expected.op}: URL ${call.url} must contain ${expected.path}`)
    assert.ok(!call.url.includes('{'), `${id} ${expected.op}: unresolved placeholder in ${call.url}`)
    if (expected.auth.kind === 'bearer') {
      assert.strictEqual(call.headers.Authorization, `${expected.auth.prefix ?? 'Bearer'} ${creds[expected.auth.field]}`, `${id} ${expected.op}: Authorization header`)
    } else if (expected.auth.kind === 'query') {
      const url = new URL(call.url)
      for (const param of expected.auth.params) {
        assert.ok(url.searchParams.get(param), `${id} ${expected.op}: query param ${param} must be present`)
      }
      assert.ok(!call.headers.Authorization, `${id} ${expected.op}: query auth must not send Authorization`)
    } else if (expected.auth.kind === 'path') {
      assert.ok(call.url.includes(`/bot${creds.token}/`), `${id} ${expected.op}: token must ride in the path`)
      assert.ok(!call.headers.Authorization, `${id} ${expected.op}: path auth must not send Authorization`)
    }
    for (const [name, value] of Object.entries(expected.extraHeaders ?? {})) {
      assert.strictEqual(call.headers[name], value, `${id} ${expected.op}: header ${name}`)
    }
    assert.ok(result && typeof result === 'object' && 'data' in result, `${id} ${expected.op}: result carries data`)
  }
})

// ── Request construction, hand-written adapters (every operation) ────

test('integrations catalog: every hand-written adapter operation builds a request through the stub', async () => {
  // Generic construction sweep (no per-op expected method/path table):
  // exactly one call, a URL on the adapter base (or, for Slack's
  // webhook op, the user-supplied webhook URL), no unresolved
  // placeholder, and the credential material riding in a header, a
  // query param, or the path. The webhook op answers plain "ok" text.
  const handWrittenIds = Object.keys(HAND_WRITTEN_FIRST_OP)
  let checked = 0
  for (const id of handWrittenIds) {
    const adapter = getIntegration(id)
    assert.ok(adapter, `${id} is registered`)
    const creds = fixtureCredentials(adapter.credentialType)
    for (const op of adapter.operations) {
      const input = fixtureInput(op.inputSchema)
      let stubOutput
      try {
        stubOutput = fixtureOutput(op.outputSchema)
      } catch {
        stubOutput = {}
      }
      const stub = createStubTransport(
        ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => ({
          method,
          pattern: '',
          respond: (req) =>
            req.url.startsWith('https://hooks.slack.com/')
              ? { status: 200, text: 'ok', headers: {} }
              : { status: 200, json: stubOutput },
        })),
      )
      const result = await adapter.execute(op.name, input, { credentials: creds, transport: stub, retryBaseMs: 0 })
      assert.strictEqual(stub.calls.length, 1, `${id} ${op.name}: expected exactly one call`)
      const call = stub.calls[0]
      const isWebhookCall = typeof input.webhookUrl === 'string' && call.url === input.webhookUrl
      if (!isWebhookCall) {
        assert.ok(call.url.startsWith(adapter.baseUrl), `${id} ${op.name}: URL ${call.url} must start with ${adapter.baseUrl}`)
      }
      assert.ok(!call.url.includes('{') && !call.url.includes('}'), `${id} ${op.name}: unresolved placeholder in ${call.url}`)
      const tokenValues = Object.values(creds).filter((value) => typeof value === 'string' && value)
      const headerBlob = JSON.stringify(call.headers)
      const url = new URL(call.url)
      const carried =
        isWebhookCall ||
        tokenValues.some(
          (value) => headerBlob.includes(value) || url.searchParams.toString().includes(value) || call.url.includes(value),
        )
      assert.ok(carried, `${id} ${op.name}: no credential value in headers, query, or path`)
      assert.ok(result && typeof result === 'object' && 'data' in result, `${id} ${op.name}: result carries data`)
      checked += 1
    }
  }
  assert.strictEqual(checked, 48, 'the sweep must cover every hand-written operation')
})

// ── Lane A fixes (all-working audit, 2026-12-09) ─────────────────────

test('integrations catalog: elasticsearch sends its API key as Authorization: ApiKey', async () => {
  // Elastic's API-key auth is `Authorization: ApiKey <base64>`; a
  // header literally named `ApiKey` is not honoured and the call 401s.
  const def = TIER2_DEFINITIONS.find((entry) => entry.id === 'elasticsearch')
  const adapter = getIntegration('elasticsearch')
  const op = def.operations.find((entry) => entry.name === 'search')
  const stub = createStubTransport([
    { method: 'POST', pattern: '', respond: () => ({ status: 200, json: {} }) },
  ])
  await adapter.execute(op.name, { index: 'test-index', query: {} }, {
    credentials: { baseUrl: 'https://test.example.invalid', apiKey: 'test-apiKey' },
    transport: stub,
    retryBaseMs: 0,
  })
  assert.strictEqual(stub.calls.length, 1)
  assert.strictEqual(stub.calls[0].headers.Authorization, 'ApiKey test-apiKey')
  assert.ok(!('ApiKey' in stub.calls[0].headers), 'must not send a header named ApiKey')
})

test('integrations catalog: huggingface calls the Inference Providers router, not the retired host', async () => {
  // api-inference.huggingface.co was retired (Nov 2025); the same
  // /models/{id} shape now lives at router.huggingface.co/hf-inference.
  const def = TIER2_DEFINITIONS.find((entry) => entry.id === 'huggingface')
  const adapter = getIntegration('huggingface')
  const op = def.operations[0]
  const stub = createStubTransport([
    { method: 'POST', pattern: '', respond: () => ({ status: 200, json: {} }) },
  ])
  await adapter.execute(op.name, { modelId: 'gpt2', inputs: 'hello' }, {
    credentials: { token: 'test-token' },
    transport: stub,
    retryBaseMs: 0,
  })
  assert.strictEqual(stub.calls.length, 1)
  assert.ok(
    stub.calls[0].url.startsWith('https://router.huggingface.co/hf-inference/models/gpt2'),
    `huggingface URL must use the router host, got ${stub.calls[0].url}`,
  )
})

test('integrations catalog: firebase document paths keep their slashes; other params still encode', async () => {
  // A Firestore document path is multi-segment (collection/doc/…):
  // the slashes are part of the resource name. rawPathParams keeps
  // them literal (each segment still encoded); a plain placeholder
  // such as Mapbox's query is still encoded whole.
  const adapter = getIntegration('firebase')
  const stub = createStubTransport([
    { method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) },
  ])
  await adapter.execute('getDocument', { projectId: 'test-project', docPath: 'users/abc 123' }, {
    credentials: { accessToken: 'test-accessToken' },
    transport: stub,
    retryBaseMs: 0,
  })
  assert.strictEqual(stub.calls.length, 1)
  assert.ok(
    stub.calls[0].url.includes('/documents/users/abc%20123'),
    `docPath slashes must stay literal, got ${stub.calls[0].url}`,
  )
  assert.ok(!stub.calls[0].url.includes('%2F'), `docPath must not contain %2F, got ${stub.calls[0].url}`)

  const mapbox = getIntegration('mapbox')
  const mapboxStub = createStubTransport([
    { method: 'GET', pattern: '', respond: () => ({ status: 200, json: {} }) },
  ])
  await mapbox.execute('geocode', { query: 'New York' }, {
    credentials: { token: 'test-token' },
    transport: mapboxStub,
    retryBaseMs: 0,
  })
  assert.ok(
    mapboxStub.calls[0].url.includes('New%20York.json'),
    `plain placeholders must still encode, got ${mapboxStub.calls[0].url}`,
  )
})

test('integrations catalog: validateConnectorDefinition rejects a rawPathParams entry that is not in the path', () => {
  const def = TIER2_DEFINITIONS.find((entry) => entry.id === 'firebase')
  const broken = {
    ...def,
    operations: def.operations.map((op) =>
      op.name === 'getDocument' ? { ...op, rawPathParams: ['noSuchParam'] } : op,
    ),
  }
  const issues = validateConnectorDefinition(broken)
  assert.ok(
    issues.some((issue) => issue.includes('rawPathParams') && issue.includes('noSuchParam')),
    `expected a rawPathParams issue, got: ${issues.join('; ')}`,
  )
  const good = validateConnectorDefinition(def)
  assert.deepStrictEqual(good, [], `firebase definition must validate: ${good.join('; ')}`)
})

// ── Buffer GraphQL (all-working follow-up: the /v2/* REST surface ──
// does not exist — api.buffer.com is GraphQL-only per Buffer's own
// migration guide, and the legacy REST API retires 2027-02-01) ───────

async function runBufferOp(opName, input) {
  const adapter = getIntegration('buffer')
  const stub = createStubTransport([
    { method: 'POST', pattern: '', respond: () => ({ status: 200, json: { data: {} } }) },
  ])
  await adapter.execute(opName, input, {
    credentials: { accessToken: 'test-accessToken' },
    transport: stub,
    retryBaseMs: 0,
  })
  assert.strictEqual(stub.calls.length, 1, `buffer ${opName} must make exactly one call`)
  const call = stub.calls[0]
  assert.strictEqual(call.method, 'POST', `buffer ${opName} must POST`)
  assert.strictEqual(call.url, 'https://api.buffer.com/', `buffer ${opName} must hit the single GraphQL endpoint, got ${call.url}`)
  assert.strictEqual(call.headers.Authorization, 'Bearer test-accessToken')
  return JSON.parse(call.body)
}

test('integrations catalog: buffer listProfiles builds the GraphQL channels query', async () => {
  const body = await runBufferOp('listProfiles', { organizationId: 'test-org' })
  assert.ok(
    body.query.includes('channels(input: { organizationId: "test-org" })'),
    `channels query must carry the organization id, got: ${body.query}`,
  )
  assert.ok(!body.query.includes('/v2/'), 'must not call the dead /v2 REST surface')
})

test('integrations catalog: buffer listPendingUpdates builds the GraphQL posts query', async () => {
  const body = await runBufferOp('listPendingUpdates', { organizationId: 'test-org', profileId: 'test-channel' })
  assert.ok(body.query.includes('posts(first: 10'), `posts query must page first 10, got: ${body.query}`)
  assert.ok(body.query.includes('status: [scheduled]'), `posts query must filter scheduled, got: ${body.query}`)
  assert.ok(
    body.query.includes('channelIds: ["test-channel"]'),
    `posts query must carry the channel id, got: ${body.query}`,
  )
})

test('integrations catalog: buffer createUpdate builds the GraphQL createPost mutation', async () => {
  const body = await runBufferOp('createUpdate', { text: 'Hello world', profileId: 'test-channel' })
  assert.ok(
    body.query.includes('createPost(input: { text: "Hello world" channelId: "test-channel" schedulingType: automatic mode: addToQueue })'),
    `createPost mutation must carry text + channel, got: ${body.query}`,
  )
  assert.ok(body.query.includes('... on PostActionSuccess'), 'mutation must select the success branch')
})

test('integrations catalog: buffer createUpdate escapes quotes in the text', async () => {
  // A quote inside the post text must not break the outer JSON body:
  // the query that reaches the provider carries the quote, escaped.
  const body = await runBufferOp('createUpdate', { text: 'He said "hi"', profileId: 'test-channel' })
  assert.ok(
    body.query.includes('text: "He said \\"hi\\""'),
    `quoted text must survive the template round-trip, got: ${body.query}`,
  )
})

test('integrations catalog: validateConnectorDefinition rejects bad bodyTemplate uses', () => {
  const def = TIER2_DEFINITIONS.find((entry) => entry.id === 'buffer')
  const withUnknownPlaceholder = {
    ...def,
    operations: def.operations.map((op) =>
      op.name === 'listProfiles'
        ? { ...op, bodyTemplate: '{"query": "query { channels(input: { organizationId: {noSuchField} }) { id } }"}' }
        : op,
    ),
  }
  const unknownIssues = validateConnectorDefinition(withUnknownPlaceholder)
  assert.ok(
    unknownIssues.some((issue) => issue.includes('bodyTemplate') && issue.includes('noSuchField')),
    `expected a bodyTemplate placeholder issue, got: ${unknownIssues.join('; ')}`,
  )
  const getTemplate = {
    ...def,
    operations: def.operations.map((op) =>
      op.name === 'listProfiles' ? { ...op, method: 'GET' } : op,
    ),
  }
  const getIssues = validateConnectorDefinition(getTemplate)
  assert.ok(
    getIssues.some((issue) => issue.includes('bodyTemplate') && issue.includes('POST')),
    `expected a bodyTemplate POST-only issue, got: ${getIssues.join('; ')}`,
  )
  const combined = {
    ...def,
    operations: def.operations.map((op) =>
      op.name === 'createUpdate' ? { ...op, body: ['text'] } : op,
    ),
  }
  const combinedIssues = validateConnectorDefinition(combined)
  assert.ok(
    combinedIssues.some((issue) => issue.includes('bodyTemplate') && issue.includes('body/bodyField')),
    `expected a bodyTemplate combination issue, got: ${combinedIssues.join('; ')}`,
  )
  const good = validateConnectorDefinition(def)
  assert.deepStrictEqual(good, [], `buffer definition must validate: ${good.join('; ')}`)
})

// ── Logos on disk + in the API ───────────────────────────────────────

test('integrations catalog: every adapter has a real brand SVG on disk', () => {
  for (const adapter of listIntegrations()) {
    const file = path.join(PUBLIC_DIR, adapter.logo.replace(/^\//, ''))
    assert.ok(fs.existsSync(file), `${adapter.id}: missing logo file ${adapter.logo}`)
    const svg = fs.readFileSync(file, 'utf8')
    assert.ok(svg.startsWith('<svg'), `${adapter.id}: logo is not an SVG`)
    assert.ok(svg.includes('xmlns'), `${adapter.id}: logo SVG has no xmlns`)
    assert.ok(svg.trimEnd().endsWith('</svg>'), `${adapter.id}: logo SVG is truncated`)
    assert.ok(svg.length > 100, `${adapter.id}: logo SVG is suspiciously small`)
  }
})

test('integrations catalog: GET /api/integrations returns a logo and category for every app', async () => {
  jwtFake.__setToken(null) // guest
  const res = await integrationsRoute.GET()
  assert.strictEqual(res.status, 200)
  const body = await readJson(res)
  assert.strictEqual(body.guest, true)
  assert.strictEqual(body.integrations.length, 100)
  const ids = body.integrations.map((entry) => entry.id)
  assert.strictEqual(new Set(ids).size, 100, 'API ids must be unique')
  for (const entry of body.integrations) {
    assert.strictEqual(entry.connected, false)
    assert.ok(entry.logo && entry.logo.startsWith('/integrations/') && entry.logo.endsWith('.svg'), `${entry.id}: API entry needs a logo`)
    assert.ok(entry.category, `${entry.id}: API entry needs a category`)
    assert.ok(Array.isArray(entry.operations) && entry.operations.length >= 1, `${entry.id}: API entry needs operations`)
    assert.ok(!('accessToken' in entry) && !('token' in entry) && !('apiKey' in entry), `${entry.id}: API entry must not leak key material`)
    // The logo the API advertises is the file on disk.
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, entry.logo.replace(/^\//, ''))), `${entry.id}: API logo ${entry.logo} has no file`)
  }
})

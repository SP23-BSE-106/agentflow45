/**
 * Step inspector (AF-022, Track B of Phase 2).
 *
 * Fixed behaviour under test — the builder's step inspector renders its
 * fields from the step's Zod config schema, so the user can edit a step
 * by clicking it on the canvas:
 * - schema -> form mapping for every field kind: text (httpRequest url),
 *   number (splitInBatches batchSize), select (httpRequest method),
 *   boolean (ask requiresResponse), secret / credential picker (gmail
 *   googleOAuth2, slack slackBotToken), operation select + params
 *   (gmail operation + parameters), and the form builder (formTrigger
 *   formFields).
 * - displayOptions visibility: a field shows only when its `show`
 *   conditions match the current values, and hides when a `hide`
 *   condition matches.
 * - commit: a good edit validates and returns the full config with
 *   schema defaults filled; a bad edit is refused in plain words and
 *   the step keeps its last good config (the failed commit never
 *   mutates its input, and credentials ride through untouched).
 * - save-back round-trip: edit -> commit -> reopen shows the new
 *   values, with the untouched fields preserved.
 *
 * Coverage note (stated honestly): the mapping and commit rules live
 * as pure exported helpers in src/components/builder/StepInspector.tsx
 * and are required for real here. The React component itself (draft
 * state, Save/Cancel buttons, the credential picker dropdown) cannot
 * be rendered in node, so the static assertions tie the component to
 * these helpers (it must call commitInspectorConfig on Save, render
 * fields through inspectorFieldsFor, and use FormFieldBuilder for
 * formFields) and tie the page wiring to the component (the builder
 * page must import StepInspector, render it for the selected node, and
 * apply its save through applyInspectorSave). What this file does NOT
 * prove: clicking a step in a browser, and the credential picker's
 * network calls (GET/POST /api/credentials) — those are the merge
 * lane's live proofs.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/step-inspector.cjs
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const { test, assert, run } = require('../harness.cjs')

const { getNodeType } = require('@/lib/nodes')
const {
  inspectorFieldKind,
  isInspectorPropertyVisible,
  inspectorFieldsFor,
  inspectorCredentialFields,
  toPlainInspectorError,
  commitInspectorConfig,
  isInspectorDirty,
  mergeInspectorSave,
} = require('@/components/builder/StepInspector')

const REPO_ROOT = path.resolve(__dirname, '../../..')
const PAGE_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'src/app/workflow-builder/page.tsx'),
  'utf8',
)
const INSPECTOR_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'src/components/builder/StepInspector.tsx'),
  'utf8',
)

function fieldNamed(fields, name) {
  const found = fields.find((f) => f.name === name)
  assert.ok(found, `expected a field named ${name}`)
  return found
}

// ── Schema -> form mapping: one node of each field kind ────────────────

test('text: httpRequest url maps to a text field', () => {
  const desc = getNodeType('httpRequest')
  assert.ok(desc, 'httpRequest description must exist')
  const fields = inspectorFieldsFor(desc, {})
  const url = fieldNamed(fields, 'url')
  assert.equal(url.kind, 'text')
  assert.equal(url.label, 'URL')
  assert.equal(url.required, true)
  assert.equal(url.value, '')
})

test('number: splitInBatches batchSize maps to a number field', () => {
  const desc = getNodeType('splitInBatches')
  assert.ok(desc, 'splitInBatches description must exist')
  const fields = inspectorFieldsFor(desc, {})
  const size = fieldNamed(fields, 'batchSize')
  assert.equal(size.kind, 'number')
  assert.equal(size.label, 'Batch Size')
  assert.equal(size.value, 10)
  assert.equal(inspectorFieldKind({ type: 'number' }), 'number')
})

test('select: httpRequest method maps to a select with the five verbs', () => {
  const desc = getNodeType('httpRequest')
  const fields = inspectorFieldsFor(desc, {})
  const method = fieldNamed(fields, 'method')
  assert.equal(method.kind, 'select')
  assert.deepEqual(
    method.options.map((o) => o.value),
    ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  )
  assert.equal(method.value, 'GET')
})

test('boolean: ask requiresResponse maps to a boolean field', () => {
  const desc = getNodeType('ask')
  assert.ok(desc, 'ask description must exist')
  const fields = inspectorFieldsFor(desc, {})
  const wait = fieldNamed(fields, 'requiresResponse')
  assert.equal(wait.kind, 'boolean')
  assert.equal(wait.label, 'Wait for reply')
  assert.equal(wait.value, true)
})

test('secret: gmail needs a Google OAuth2 sign-in (credential picker)', () => {
  const desc = getNodeType('gmail')
  assert.ok(desc, 'gmail description must exist')
  const creds = inspectorCredentialFields(desc)
  assert.equal(creds.length, 1)
  assert.equal(creds[0].credentialType, 'googleOAuth2')
  assert.equal(creds[0].displayName, 'Google OAuth2')
  assert.equal(creds[0].required, true)
})

test('secret: slack needs a Slack Bot Token sign-in (credential picker)', () => {
  const desc = getNodeType('slack')
  assert.ok(desc, 'slack description must exist')
  const creds = inspectorCredentialFields(desc)
  assert.equal(creds.length, 1)
  assert.equal(creds[0].credentialType, 'slackBotToken')
  assert.equal(creds[0].displayName, 'Slack Bot Token')
  assert.equal(creds[0].required, true)
})

test('operation: gmail operation is a select of the four operations', () => {
  const desc = getNodeType('gmail')
  const fields = inspectorFieldsFor(desc, {})
  const op = fieldNamed(fields, 'operation')
  assert.equal(op.kind, 'select')
  assert.deepEqual(
    op.options.map((o) => o.value),
    ['listMessages', 'getMessage', 'sendMessage', 'watch'],
  )
  assert.equal(op.value, 'listMessages')
})

test('params: gmail parameters maps to a JSON field', () => {
  const desc = getNodeType('gmail')
  const fields = inspectorFieldsFor(desc, {})
  const params = fieldNamed(fields, 'parameters')
  assert.equal(params.kind, 'json')
  assert.equal(params.required, true)
  assert.deepEqual(params.value, {})
})

test('form fields: formTrigger formFields maps to a JSON field', () => {
  const desc = getNodeType('formTrigger')
  assert.ok(desc, 'formTrigger description must exist')
  const fields = inspectorFieldsFor(desc, {})
  const names = fields.map((f) => f.name)
  assert.deepEqual(names, ['formTitle', 'formDescription', 'formFields'])
  const formFields = fieldNamed(fields, 'formFields')
  assert.equal(formFields.kind, 'json')
  assert.deepEqual(formFields.value, [])
})

// ── Visibility: displayOptions show/hide ──────────────────────────────

test('visibility: a field shows only when its show condition matches', () => {
  const desc = {
    name: 'synthetic',
    properties: [
      { name: 'kind', displayName: 'Kind', type: 'options', default: 'a',
        options: [{ name: 'A', value: 'a' }, { name: 'B', value: 'b' }] },
      { name: 'onlyForB', displayName: 'Only For B', type: 'string', default: '',
        displayOptions: { show: { kind: ['b'] } } },
      { name: 'neverForB', displayName: 'Never For B', type: 'string', default: '',
        displayOptions: { hide: { kind: ['b'] } } },
    ],
  }
  const propB = desc.properties[1]
  const propNeverB = desc.properties[2]
  assert.equal(isInspectorPropertyVisible(propB, { kind: 'a' }), false)
  assert.equal(isInspectorPropertyVisible(propB, { kind: 'b' }), true)
  assert.equal(isInspectorPropertyVisible(propNeverB, { kind: 'a' }), true)
  assert.equal(isInspectorPropertyVisible(propNeverB, { kind: 'b' }), false)
  assert.deepEqual(
    inspectorFieldsFor(desc, { kind: 'a' }).map((f) => f.name),
    ['kind', 'neverForB'],
  )
  assert.deepEqual(
    inspectorFieldsFor(desc, { kind: 'b' }).map((f) => f.name),
    ['kind', 'onlyForB'],
  )
})

// ── Commit: good edits validate, bad edits are refused in plain words ─

test('commit ok: changing the url returns the full config with defaults filled', () => {
  const result = commitInspectorConfig('httpRequest', {
    url: 'https://api.example.com/weather?city=Karachi',
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.url, 'https://api.example.com/weather?city=Karachi')
  assert.equal(result.config.method, 'GET')
  assert.equal(result.config.body, '')
})

test('commit refused: an empty required url is a plain-words error, not Zod jargon', () => {
  const result = commitInspectorConfig('httpRequest', { method: 'GET', url: '', body: '' })
  assert.equal(result.ok, false)
  assert.ok(result.errors.length >= 1)
  assert.ok(
    result.errors.join(' ').includes('url'),
    `error should name the url field: ${result.errors.join(' | ')}`,
  )
  assert.ok(
    result.errors.join(' ').includes('is required'),
    `error should say the url is required: ${result.errors.join(' | ')}`,
  )
  assert.ok(
    !result.errors.join(' ').includes('Expected string'),
    `error must not leak Zod wording: ${result.errors.join(' | ')}`,
  )
})

test('commit refused: a non-number batchSize says it must be a number', () => {
  const result = commitInspectorConfig('splitInBatches', { batchSize: 'abc' })
  assert.equal(result.ok, false)
  assert.ok(
    result.errors.join(' ').includes('must be a number'),
    `expected "must be a number": ${result.errors.join(' | ')}`,
  )
})

test('commit refused: an unknown operation says it must be one of the listed choices', () => {
  const result = commitInspectorConfig('gmail', {
    operation: 'bogusOp',
    parameters: {},
  })
  assert.equal(result.ok, false)
  assert.ok(
    result.errors.join(' ').includes('must be one of the listed choices'),
    `expected the enum wording: ${result.errors.join(' | ')}`,
  )
})

test('commit refused: the input object is never mutated by a failed commit', () => {
  const draft = { method: 'GET', url: '', body: '' }
  const before = JSON.stringify(draft)
  const result = commitInspectorConfig('httpRequest', draft)
  assert.equal(result.ok, false)
  assert.equal(JSON.stringify(draft), before)
})

test('commit: saved credentials ride through untouched', () => {
  const result = commitInspectorConfig('gmail', {
    operation: 'sendMessage',
    parameters: { to: 'a@example.com' },
    credentials: { googleOAuth2: 'cred-1' },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.config.credentials, { googleOAuth2: 'cred-1' })
})

test('plain-words errors: Zod tails are translated, never shown raw', () => {
  // The strings below are the real Zod v4 messages this tree emits
  // (verified by the commit tests above), not the older Zod wording.
  assert.equal(
    toPlainInspectorError('gmail: operation — Invalid option: expected one of "listMessages"|"getMessage"|"sendMessage"|"watch"'),
    'gmail: operation — must be one of the listed choices.',
  )
  assert.equal(
    toPlainInspectorError('splitInBatches: batchSize — Invalid input: expected number, received string'),
    'splitInBatches: batchSize — must be a number (it is string right now).',
  )
})

// ── Save-back round-trip + dirty tracking ─────────────────────────────

test('round-trip: edit -> save -> reopen shows the new values', () => {
  const desc = getNodeType('httpRequest')
  // Open: the inspector shows the saved config.
  const opened = inspectorFieldsFor(desc, { method: 'GET', url: 'https://old.example.com', body: '' })
  assert.equal(fieldNamed(opened, 'url').value, 'https://old.example.com')
  // Edit + save: the user changes the url and switches to POST.
  const saved = commitInspectorConfig('httpRequest', {
    method: 'POST',
    url: 'https://new.example.com/ingest',
    body: '{"city":"Karachi"}',
  })
  assert.equal(saved.ok, true)
  // Reopen: the new values are there, and nothing else was lost.
  const reopened = inspectorFieldsFor(desc, saved.config)
  assert.equal(fieldNamed(reopened, 'url').value, 'https://new.example.com/ingest')
  assert.equal(fieldNamed(reopened, 'method').value, 'POST')
  assert.equal(fieldNamed(reopened, 'body').value, '{"city":"Karachi"}')
})

test('dirty: unchanged config is clean, any edit is dirty', () => {
  const config = { method: 'GET', url: 'https://x.example.com', body: '' }
  assert.equal(isInspectorDirty(config, { ...config }), false)
  assert.equal(isInspectorDirty(config, { ...config, url: 'https://y.example.com' }), true)
  assert.equal(isInspectorDirty(config, { method: 'POST', url: 'https://x.example.com', body: '' }), true)
})

// ── Three-way merge: a save must not revert a change made elsewhere ──

test('merge: an untouched key keeps the live value (headers edited while the draft was open)', () => {
  const initial = { method: 'GET', url: 'https://x.example.com', headers: { 'X-A': '1' } }
  const live = { ...initial, headers: { 'X-A': '1', 'X-B': '2' } }
  const validated = { method: 'POST', url: 'https://x.example.com', headers: { 'X-A': '1' } }
  const merged = mergeInspectorSave(initial, live, validated)
  assert.equal(merged.method, 'POST')
  assert.deepEqual(merged.headers, { 'X-A': '1', 'X-B': '2' })
})

test('merge: a key the inspector changed wins over the live value', () => {
  const initial = { method: 'GET', url: 'https://x.example.com', body: '' }
  const live = { ...initial, url: 'https://live.example.com' }
  const validated = { method: 'GET', url: 'https://inspector.example.com', body: '' }
  const merged = mergeInspectorSave(initial, live, validated)
  assert.equal(merged.url, 'https://inspector.example.com')
})

test('merge: live-only keys are kept and schema defaults still land', () => {
  const initial = { url: 'https://x.example.com' }
  const live = { url: 'https://x.example.com', extraKey: 'kept' }
  const validated = { method: 'GET', url: 'https://x.example.com', body: '' }
  const merged = mergeInspectorSave(initial, live, validated)
  assert.equal(merged.extraKey, 'kept')
  assert.equal(merged.method, 'GET')
})

// ── Static wiring: component + page ────────────────────────────────────

test('wiring: the inspector component validates on Save and renders schema fields', () => {
  assert.ok(
    INSPECTOR_SRC.includes('commitInspectorConfig'),
    'StepInspector must validate through commitInspectorConfig',
  )
  assert.ok(
    INSPECTOR_SRC.includes('inspectorFieldsFor'),
    'StepInspector must render fields through inspectorFieldsFor',
  )
  assert.ok(
    INSPECTOR_SRC.includes('FormFieldBuilder'),
    'StepInspector must reuse FormFieldBuilder for formFields',
  )
  assert.ok(
    INSPECTOR_SRC.includes('CredentialPicker'),
    'StepInspector must include the shared credential picker for integration nodes',
  )
  assert.ok(
    INSPECTOR_SRC.includes('role="alert"'),
    'StepInspector must show invalid saves as a plain-words alert',
  )
})

test('wiring: the builder page renders the inspector for the selected node', () => {
  assert.ok(
    PAGE_SRC.includes('import { StepInspector, mergeInspectorSave } from "@/components/builder/StepInspector"'),
    'page must import StepInspector and mergeInspectorSave',
  )
  assert.ok(PAGE_SRC.includes('<StepInspector'), 'page must render StepInspector')
  assert.ok(
    PAGE_SRC.includes('onSave={applyInspectorSave}'),
    'page must apply inspector saves through applyInspectorSave',
  )
  assert.ok(
    PAGE_SRC.includes('mergeInspectorSave('),
    'page must three-way merge inspector saves instead of overwriting live config',
  )
  assert.ok(
    PAGE_SRC.includes('const applyInspectorSave'),
    'page must define applyInspectorSave',
  )
  assert.ok(
    !PAGE_SRC.includes('RegistryPropertyField'),
    'page must no longer contain the old RegistryPropertyField panel',
  )
  assert.ok(
    PAGE_SRC.includes('FormLinkBox') && PAGE_SRC.includes('FormSubmissionsList'),
    'page must keep the formTrigger link + submissions next to the inspector',
  )
})

if (require.main === module) {
  run()
}

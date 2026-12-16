/**
 * Kill-invalid-payload (Job 10, Lane A): K1 JSON-mode flag + K2 lenient
 * JSON extractor.
 *
 * No live server, no live provider: the K1 tests stub global.fetch and
 * call the REAL chatCompletion (onlyAgentKey, so the env chain is never
 * reached), and the K2 tests call the extractor directly.
 *
 * Like ffu-failover.cjs this file installs its own require hook on top of
 * tests/phase3/hooks.cjs so '@/lib/llm' resolves to the REAL compiled
 * module (out/src/lib/llm.js) while every other '@/...' specifier still
 * resolves through the hooks. It is registered in run.cjs AND runs
 * standalone (`node tests/phase3/cases/kill-invalid-payload-json.cjs`,
 * after `tsc -p tests/phase3/tsconfig.json`); the `require.main` guard
 * at the bottom runs the harness only in the standalone case. The
 * override is safe inside run.cjs: it is installed at load time, after
 * every other case file has already bound the canned LLM fake, and this
 * file only ever requires the real module for its own direct
 * chatCompletion calls (no nodeRunner/itemExecutor traffic).
 *
 * Fixture keys below are recognisable placeholders — no real key ever
 * appears here.
 *
 * What is covered:
 * K1:
 * - (a) Gemini (reached through its OpenAI-compatible endpoint) sends
 *   response_format {"type": "json_object"} when jsonMode is true.
 * - (b) An OpenAI-compatible endpoint sends the same flag.
 * - (c) jsonMode absent sends NO response_format — the body key set is
 *   exactly as today (byte-identical behaviour).
 * - (d) jsonMode false sends NO response_format.
 * - (e) Anthropic is sent exactly as today even with jsonMode true —
 *   no response_format, same body shape as today.
 * - (f) jsonMode true still returns the provider's answer text.
 * K2 (extractJsonObject):
 * - plain valid JSON; ```json fenced; plain ``` fenced; uppercase tag;
 *   fence inline mid-prose; prose before AND after the JSON; trailing
 *   comma in an object and in an array; nested objects/arrays with
 *   braces inside string values; a stray closed brace-pair in prose
 *   before the real JSON; unclosed braces -> truncated; no JSON at
 *   all -> no-json; genuinely broken syntax -> invalid; empty string
 *   -> no-json; the extractor never throws (null bytes, unbalanced
 *   quotes, huge input, thousands of bare braces, non-string input);
 *   failure results echo the original text in `raw`.
 *
 * Require line for run.cjs:
 *   require('./cases/kill-invalid-payload-json.cjs')
 * tsconfig wiring (tests/phase3/tsconfig.json include list):
 *   "../../src/lib/workflow/extractJson.ts" — so the extractor compiles
 *   into out/ (src/lib/llm.ts was already included).
 */
'use strict'

const path = require('node:path')
const Module = require('node:module')

// The crypto secret must be set before any product module loads.
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

// Real LLM module, not the canned fake: the K1 flag lives in
// chatCompletion itself.
const OUT_ROOT = path.join(__dirname, '..', 'out', 'src')
const REAL_LLM_PATH = path.join(OUT_ROOT, 'lib', 'llm.js')
const prevLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '@/lib/llm') {
    return prevLoad.call(this, REAL_LLM_PATH, parent, isMain)
  }
  return prevLoad.apply(this, arguments)
}

const { test, run, assert } = require('../harness.cjs')
const llm = require('@/lib/llm')
const { extractJsonObject } = require('@/lib/workflow/extractJson')

// Fixture keys: recognisable, last-4 distinct, never real.
const GOOGLE_KEY = { provider: 'google', key: 'test-google-kip-1111', model: 'gemini-3.5-flash-lite', source: 'stored' }
const OPENAI_KEY = { provider: 'openai', key: 'test-openai-kip-2222', model: 'gpt-4o-mini', source: 'stored' }
const ANTHROPIC_KEY = { provider: 'anthropic', key: 'test-anthropic-kip-3333', model: 'claude-sonnet-4-5', source: 'stored' }

// ── K1 helpers ────────────────────────────────────────────────────────

/**
 * Stub global.fetch: record every call's URL + parsed body, answer with
 * the given text in the provider's shape. Returns { seen, restore }.
 */
function stubFetch(answerText, shape = 'openai') {
  const seen = []
  const original = global.fetch
  global.fetch = async (url, init) => {
    let body = null
    try {
      body = JSON.parse(String(init?.body ?? ''))
    } catch {
      body = null
    }
    seen.push({ url: String(url), body })
    if (shape === 'anthropic') {
      return new Response(JSON.stringify({ content: [{ type: 'text', text: answerText }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: answerText } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return { seen, restore() { global.fetch = original } }
}

/** Body keys the OpenAI-shaped request has today, without jsonMode. */
const OPENAI_BODY_KEYS_TODAY = ['max_tokens', 'messages', 'model', 'stream', 'temperature', 'top_p']

async function completeWith(agentKey, options) {
  return llm.chatCompletion({
    system: 'You are a test agent.',
    prompt: 'Return a JSON object.',
    agentKey,
    onlyAgentKey: true,
    ...options,
  })
}

// ── K1 (a): Gemini sends response_format json_object ─────────────────

test('kip-json K1 (a): Gemini sends response_format json_object when jsonMode is true', async () => {
  const stub = stubFetch('{"name":"Test Agent"}')
  try {
    const result = await completeWith(GOOGLE_KEY, { jsonMode: true })
    assert.strictEqual(result.ok, true, JSON.stringify(result.failures))
    assert.strictEqual(result.text, '{"name":"Test Agent"}')
    assert.strictEqual(stub.seen.length, 1, 'exactly one provider call')
    assert.ok(
      stub.seen[0].url.includes('generativelanguage.googleapis.com/v1beta/openai/'),
      `Gemini must be reached through its OpenAI-compatible endpoint, got ${stub.seen[0].url}`,
    )
    assert.deepStrictEqual(stub.seen[0].body.response_format, { type: 'json_object' })
  } finally {
    stub.restore()
  }
})

// ── K1 (b): OpenAI-compatible endpoint sends the flag ────────────────

test('kip-json K1 (b): OpenAI sends response_format json_object when jsonMode is true', async () => {
  const stub = stubFetch('{"name":"Test Agent"}')
  try {
    const result = await completeWith(OPENAI_KEY, { jsonMode: true })
    assert.strictEqual(result.ok, true, JSON.stringify(result.failures))
    assert.strictEqual(stub.seen.length, 1, 'exactly one provider call')
    assert.ok(stub.seen[0].url.includes('api.openai.com'), `expected the OpenAI endpoint, got ${stub.seen[0].url}`)
    assert.deepStrictEqual(stub.seen[0].body.response_format, { type: 'json_object' })
    assert.deepStrictEqual(
      Object.keys(stub.seen[0].body).sort(),
      [...OPENAI_BODY_KEYS_TODAY, 'response_format'].sort(),
      'jsonMode adds exactly one body key and nothing else',
    )
  } finally {
    stub.restore()
  }
})

// ── K1 (c): jsonMode absent — byte-identical to today ────────────────

test('kip-json K1 (c): jsonMode absent sends no response_format — body keys exactly as today', async () => {
  const stub = stubFetch('{"name":"Test Agent"}')
  try {
    const result = await completeWith(GOOGLE_KEY, {})
    assert.strictEqual(result.ok, true, JSON.stringify(result.failures))
    assert.strictEqual(stub.seen.length, 1, 'exactly one provider call')
    assert.ok(!('response_format' in stub.seen[0].body), 'no response_format without jsonMode')
    assert.deepStrictEqual(
      Object.keys(stub.seen[0].body).sort(),
      OPENAI_BODY_KEYS_TODAY,
      'the body key set must be exactly as today',
    )
  } finally {
    stub.restore()
  }
})

// ── K1 (d): jsonMode false — same as absent ──────────────────────────

test('kip-json K1 (d): jsonMode false sends no response_format', async () => {
  const stub = stubFetch('{"name":"Test Agent"}')
  try {
    const result = await completeWith(OPENAI_KEY, { jsonMode: false })
    assert.strictEqual(result.ok, true, JSON.stringify(result.failures))
    assert.strictEqual(stub.seen.length, 1, 'exactly one provider call')
    assert.ok(!('response_format' in stub.seen[0].body), 'no response_format with jsonMode false')
  } finally {
    stub.restore()
  }
})

// ── K1 (e): Anthropic untouched even with jsonMode true ──────────────

test('kip-json K1 (e): Anthropic is sent exactly as today with jsonMode true — no response_format', async () => {
  const stub = stubFetch('{"name":"Test Agent"}', 'anthropic')
  try {
    const result = await completeWith(ANTHROPIC_KEY, { jsonMode: true })
    assert.strictEqual(result.ok, true, JSON.stringify(result.failures))
    assert.strictEqual(result.text, '{"name":"Test Agent"}')
    assert.strictEqual(stub.seen.length, 1, 'exactly one provider call')
    assert.ok(stub.seen[0].url.includes('api.anthropic.com'), `expected the Anthropic endpoint, got ${stub.seen[0].url}`)
    assert.ok(!('response_format' in stub.seen[0].body), 'Anthropic must not gain a response_format field')
    assert.deepStrictEqual(
      Object.keys(stub.seen[0].body).sort(),
      ['max_tokens', 'messages', 'model', 'system', 'temperature'],
      'the Anthropic body key set must be exactly as today',
    )
  } finally {
    stub.restore()
  }
})

// ── K1 (f): jsonMode still returns the answer ────────────────────────

test('kip-json K1 (f): jsonMode true still returns the provider answer text', async () => {
  const stub = stubFetch('{"name":"Test Agent","role":"helper"}')
  try {
    const result = await completeWith(GOOGLE_KEY, { jsonMode: true })
    assert.strictEqual(result.ok, true, JSON.stringify(result.failures))
    assert.strictEqual(result.text, '{"name":"Test Agent","role":"helper"}')
    assert.strictEqual(result.provider, 'Google Gemini (gemini-3.5-flash-lite)')
  } finally {
    stub.restore()
  }
})

// ── K2 helpers ────────────────────────────────────────────────────────

function expectOk(input, value) {
  const result = extractJsonObject(input)
  assert.strictEqual(result.ok, true, `expected ok for ${JSON.stringify(input)}, got ${JSON.stringify(result)}`)
  assert.deepStrictEqual(result.value, value)
}

function expectFail(input, reason) {
  const result = extractJsonObject(input)
  assert.deepStrictEqual(
    { ok: result.ok, reason: result.reason, raw: result.raw },
    { ok: false, reason, raw: input },
    `expected ${reason} for ${JSON.stringify(input)}`,
  )
}

// ── K2: valid shapes that must parse ──────────────────────────────────

test('kip-json K2: plain valid JSON parses', () => {
  expectOk('{"name":"Test Agent","n":1}', { name: 'Test Agent', n: 1 })
})

test('kip-json K2: ```json fenced JSON parses', () => {
  expectOk('```json\n{"name":"Test Agent","n":1}\n```', { name: 'Test Agent', n: 1 })
})

test('kip-json K2: plain ``` fenced JSON parses', () => {
  expectOk('```\n{"name":"Test Agent","n":1}\n```', { name: 'Test Agent', n: 1 })
})

test('kip-json K2: fenced JSON with an uppercase language tag parses', () => {
  expectOk('```JSON\n{"a":1}\n```', { a: 1 })
})

test('kip-json K2: fence inline mid-prose parses', () => {
  expectOk('Some intro ```json {"a": 1} ``` trailing words', { a: 1 })
})

test('kip-json K2: prose before AND after the JSON parses', () => {
  expectOk('Here is your agent:\n{"name":"Test Agent"}\nHope this helps!', { name: 'Test Agent' })
})

test('kip-json K2: trailing prose after the closing brace is ignored', () => {
  expectOk('{"a":1} done {thanks}', { a: 1 })
})

test('kip-json K2: trailing comma in an object is tolerated', () => {
  expectOk('{"a":1,}', { a: 1 })
})

test('kip-json K2: trailing comma in an array is tolerated', () => {
  expectOk('{"a":[1,2,]}', { a: [1, 2] })
})

test('kip-json K2: trailing commas in nested objects and arrays are tolerated', () => {
  expectOk('{"a":{"b":1,},"c":[1,{"d":2,},],}', { a: { b: 1 }, c: [1, { d: 2 }] })
})

test('kip-json K2: nested objects/arrays with braces inside string values parse', () => {
  expectOk(
    '{"msg":"use {braces} and } here","n":{"m":[1,{"x":"}"}]}}',
    { msg: 'use {braces} and } here', n: { m: [1, { x: '}' }] } },
  )
})

test('kip-json K2: a comma inside a string value is never treated as trailing', () => {
  expectOk('{"a":"x, } y","b":1,}', { a: 'x, } y', b: 1 })
})

test('kip-json K2: a stray closed brace-pair in prose before the real JSON does not hide it', () => {
  expectOk('Note {see below} {"a":1}', { a: 1 })
})

test('kip-json K2: escaped quotes inside string values parse', () => {
  expectOk('{"msg":"she said \\"hi\\"","n":1}', { msg: 'she said "hi"', n: 1 })
})

// ── K2: failure reasons ───────────────────────────────────────────────

test('kip-json K2: unclosed braces are truncated', () => {
  expectFail('{"a":1,"b":', 'truncated')
})

test('kip-json K2: unclosed nested braces are truncated', () => {
  expectFail('{"a":{"b":1}', 'truncated')
})

test('kip-json K2: a complete inner object inside cut-off JSON is still truncated, never returned as a fragment', () => {
  // {"a":{"b":1} — the inner {"b":1} closes, the outer does not. The
  // extractor must report truncation, not hand back {b: 1} as the design.
  expectFail('{"a":{"b":1}', 'truncated')
  const result = extractJsonObject('{"a":{"b":1,"c":2}')
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.reason, 'truncated')
})

test('kip-json K2: cut-off JSON inside a fence is truncated', () => {
  expectFail('```json\n{"a":1,"b":', 'truncated')
})

test('kip-json K2: no JSON at all is no-json', () => {
  expectFail('hello world, no json here', 'no-json')
})

test('kip-json K2: empty string is no-json', () => {
  expectFail('', 'no-json')
})

test('kip-json K2: genuinely broken syntax is invalid', () => {
  expectFail('{name:}', 'invalid')
})

test('kip-json K2: an empty value is invalid, not truncated', () => {
  expectFail('{"a": }', 'invalid')
})

test('kip-json K2: a double comma is invalid (repair only fixes trailing commas)', () => {
  expectFail('{"a":1,,"b":2}', 'invalid')
})

// ── K2: never throws ──────────────────────────────────────────────────

test('kip-json K2: the extractor never throws on hostile input', () => {
  const hostile = [
    '',
    '{',
    '}',
    '```',
    '```json',
    '{"a": "',
    '{"a": "unclosed',
    '{"a": "unclosed \\',
    '\0{"a":1}\0',
    '{"a":1}\n{"b":2}',
    '{'.repeat(5000),
    '}'.repeat(5000),
    '{"a": "' + 'x'.repeat(100000) + '"}',
    '{"a": "' + 'x'.repeat(100000),
    '```json\n' + '{"k":"v",'.repeat(2000),
    '"just a string, no braces"',
    '[[[[',
  ]
  for (const input of hostile) {
    let result
    assert.doesNotThrow(() => {
      result = extractJsonObject(input)
    }, `extractJsonObject threw on ${JSON.stringify(input).slice(0, 80)}`)
    assert.strictEqual(typeof result.ok, 'boolean', `no ok flag for ${JSON.stringify(input).slice(0, 80)}`)
    if (!result.ok) {
      assert.ok(['truncated', 'no-json', 'invalid'].includes(result.reason), `bad reason ${result.reason}`)
      assert.strictEqual(result.raw, input, 'raw must echo the original text')
    }
  }
  // Non-string input passed at runtime must not throw either.
  for (const bad of [null, undefined, 42, {}, []]) {
    assert.doesNotThrow(() => extractJsonObject(bad), `extractJsonObject threw on ${String(bad)}`)
    const result = extractJsonObject(bad)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.reason, 'no-json')
  }
})

if (require.main === module) {
  run()
}

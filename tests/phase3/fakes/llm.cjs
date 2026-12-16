/**
 * LLM stand-in used ONLY by the Phase 3 tests (tests/phase3).
 * Records every completion call and answers with a canned result, so cases
 * can assert that a node really called the model and what it was given.
 * Set the canned text with __setText; set __setOk(false) to simulate
 * "no provider answered".
 */
'use strict'

let calls = []
let cannedText = 'TEST-LLM-ANSWER'
let cannedOk = true
let textQueue = []

async function chatCompletion(options) {
  // Merge-time fidelity (FFU B-M1): the real module prefers a non-empty
  // `agentKeys` list over the singular `agentKey` ("the explicit list
  // wins"), and nodes now pass both — the list with the step-provider
  // key first, the singular as the run's first key for back-compat.
  // The fake records the EFFECTIVE key as `agentKey` so existing
  // assertions (which read last.agentKey) keep meaning "the key this
  // call actually ran on"; the full list stays on the recorded options
  // as `agentKeys`. A shallow copy is recorded so the caller's object
  // is never mutated.
  const effectiveKey =
    options.agentKeys && options.agentKeys.length > 0 ? options.agentKeys[0] : options.agentKey
  calls.push({ ...options, agentKey: effectiveKey })
  if (!cannedOk) {
    return {
      ok: false,
      text: '',
      model: null,
      provider: null,
      failures: [{ provider: 'test-provider', message: 'API key is not configured.' }],
    }
  }
  const text = textQueue.length > 0 ? textQueue.shift() : cannedText
  return { ok: true, text, model: 'test-model', provider: 'test-provider' }
}

function inferenceEndpoints() {
  return [{ url: 'https://test-provider.local/v1/chat/completions', key: 'test-key', model: 'test-model', name: 'Test Provider' }]
}

// The generate handler asks whether any env provider is configured to
// phrase the no-key-anywhere failure. The fake environment has one.
function hasInferenceProvider() {
  return true
}

function __calls() {
  return calls
}

function __setText(text) {
  cannedText = text
}

// Queue of canned replies, consumed one per call (quality-retry cases:
// first design weak, second design proper). Falls back to cannedText.
function __setTextQueue(texts) {
  textQueue = [...texts]
}

function __setOk(ok) {
  cannedOk = ok
}

function __reset() {
  calls = []
  cannedText = 'TEST-LLM-ANSWER'
  cannedOk = true
  textQueue = []
}

// The always-on critic (R1) evaluates every generated content node's
// output, so a run's call list mixes node calls and critic calls. Cases
// that assert about a node's own call filter with this: a critic call
// is the evaluation call, recognised by its system prompt (the
// evaluator's default critic preamble). If that preamble ever changes,
// these filters fail loudly by miscounting — never silently.
function isCriticCall(call) {
  return typeof call?.system === 'string' && call.system.startsWith('You are a critic / fact-checker agent')
}

// The real module exports the per-provider timeout cap; handlers that
// humanise a test failure read it (llm-test, test-key).
const PER_PROVIDER_TIMEOUT_MS = 12000

module.exports = { chatCompletion, inferenceEndpoints, hasInferenceProvider, PER_PROVIDER_TIMEOUT_MS, __calls, __setText, __setTextQueue, __setOk, __reset, isCriticCall }

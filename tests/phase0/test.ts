/**
 * Phase 0 tests — run with `npm run test:phase0`.
 *
 * Pure checks, no database, no Stripe, no network:
 * - P0-1: the shared Condition comparator evaluates real branches and
 *   rejects code-execution payloads; the executor follows the labelled edge.
 * - P0-2/P0-3: the fixed Pro price and the session checks that gate Pro.
 * - P0-4: AES-256-GCM encrypt/decrypt round-trips, and a stored agent key
 *   resolves to the right inference endpoint.
 */
import {
  chooseBranchEdge,
  collectDownstreamIds,
  evaluateCondition,
  parseCondition,
  validateWorkflowGraph,
} from '../../src/lib/workflow/condition'
import { skippedNodeIds } from '../../src/lib/workflow/branching'
import { checkSessionGrantsPro, PRO_PRICE_CENTS, proLineItems } from '../../src/lib/payments'
import { endpointForAgentKey } from '../../src/lib/llm'
import { executeWorkflow } from '../../src/lib/workflow/executor'
import {
  buildRetryPrompt,
  extractRequestedSteps,
  fidelityCheck,
  fidelityGapText,
  fidelityHasMismatch,
  generateWithFidelityRetry,
  scopeRagToDocument,
  ensureRagDefaults,
  stripPlaceholderApiUrls,
  isPlaceholderApiUrl,
  GENERATE_MAX_ATTEMPTS,
  validateRagDocumentIds,
  GENERATE_SYSTEM_PROMPT,
} from '../../src/lib/workflow/generate'
import type { WorkflowGraph } from '../../src/lib/mongo/workflow'
import { mergeWorkflow } from '../../src/lib/workflow/mergeWorkflow'
import {
  checkSaveFidelity,
  isFidelityContext,
  type FidelityContext,
} from '../../src/lib/workflow/saveFidelity'
import { applyActions, planAddNode, runKimiCommand } from '../../src/lib/workflow/kimiEngine'
import { isPrivateIp } from '../../src/lib/ssrf'
import { buildCredentialHeaders } from '../../src/lib/nodes/executors/http'

let passed = 0
let failed = 0

function check(condition: boolean, message: string): void {
  if (condition) {
    passed += 1
  } else {
    failed += 1
    console.error(`FAIL: ${message}`)
  }
}

function throwsWith(fn: () => unknown, message: string): void {
  try {
    fn()
    failed += 1
    console.error(`FAIL: ${message} (did not throw)`)
  } catch {
    passed += 1
  }
}

async function main(): Promise<void> {
  // ── P0-1: structured conditions branch for real ─────────────────────
  check(
    evaluateCondition({ condition: { field: 'state', operator: '==', value: 'yes' } }, 'yes') === true,
    'structured == matches',
  )
  check(
    evaluateCondition({ condition: { field: 'state', operator: '==', value: 'yes' } }, 'no') === false,
    'structured == does not match',
  )
  check(
    evaluateCondition({ field: 'state', operator: 'contains', value: 'error' }, 'an error happened') === true,
    'contains matches',
  )
  check(
    evaluateCondition({ field: 'state.length', operator: '>', value: 5 }, 'long enough') === true,
    'state.length > compares length',
  )
  check(
    evaluateCondition({ field: 'state.length', operator: '<=', value: 3 }, 'long enough') === false,
    'state.length <= rejects long state',
  )
  check(
    evaluateCondition({ field: 'state', operator: '==', value: true }, 'true') === true,
    'boolean value compares against literal true state',
  )

  // ── P0-1: string expressions in the fixed grammar ───────────────────
  check(evaluateCondition({ expression: 'state == "yes"' }, 'yes') === true, 'string == matches')
  check(evaluateCondition({ expression: 'state contains "err"' }, 'no error') === true, 'string contains matches')
  check(evaluateCondition({ expression: 'state.length > 5' }, '123456') === true, 'string length compares')
  check(evaluateCondition({ expression: 'true' }, 'anything') === true, 'bare true branches true')

  // ── P0-1: code-execution payloads are rejected, never run ───────────
  const attacks = [
    'process.env.JWT_SECRET',
    'process.env.JWT_SECRET[0]==="a"',
    'require("child_process")',
    'state.constructor',
    'eval("1")',
    'fetch("https://attacker.example")',
    'state == "x" || true',
    'state == "x"; process.exit()',
    'state.includes("x")',
    'globalThis.process',
    'state.length > 5 && true',
    '`${process.env.X}`',
    'state == "x" ? "y" : "z"',
  ]
  for (const expression of attacks) {
    throwsWith(
      () => evaluateCondition({ expression }, 'x'),
      `attack rejected: ${expression}`,
    )
    check(
      'error' in parseCondition({ expression }),
      `attack parses to error: ${expression}`,
    )
  }
  check(
    validateWorkflowGraph({
      nodes: [{ id: 'c1', type: 'condition', name: 'c', config: { expression: 'process.env.X' } }],
      edges: [],
    }) !== null,
    'workflow validation rejects an unsafe condition node',
  )
  check(
    validateWorkflowGraph({
      nodes: [{ id: 'c1', type: 'condition', name: 'c', config: { expression: 'state == "yes"' } }],
      edges: [],
    }) === null,
    'workflow validation accepts a safe condition node',
  )

  // ── Addendum: branch choice follows edge labels ─────────────────────
  const edges = [
    { source: 'c', target: 'yes-node', label: 'true' },
    { source: 'c', target: 'no-node', label: 'false' },
  ]
  check(chooseBranchEdge(edges, true)?.target === 'yes-node', 'true result follows the true-labelled edge')
  check(chooseBranchEdge(edges, false)?.target === 'no-node', 'false result follows the false-labelled edge')
  check(
    chooseBranchEdge(
      [
        { source: 'c', target: 'first' },
        { source: 'c', target: 'last' },
      ],
      false,
    )?.target === 'last',
    'no labels: false takes the last edge',
  )
  const downstream = collectDownstreamIds(
    [
      { source: 'a', target: 'b' },
      { source: 'b', target: 'c' },
      { source: 'a', target: 'd' },
    ],
    ['b'],
  )
  check(downstream.has('b') && downstream.has('c') && !downstream.has('d'), 'downstream collection follows only the given branch')

  // ── Addendum: the executor really branches on the comparator ────────
  const graph = {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger' as const, description: '', config: {} },
      { id: 'c', name: 'Check', type: 'condition' as const, description: '', config: { expression: 'state contains "error"' } },
      { id: 'y', name: 'Yes branch', type: 'output' as const, description: '', config: {} },
      { id: 'n', name: 'No branch', type: 'output' as const, description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'c' },
      { id: 'e2', source: 'c', target: 'y', label: 'true' },
      { id: 'e3', source: 'c', target: 'n', label: 'false' },
    ],
  }
  const trueRun = await executeWorkflow(graph, 'an error happened', 'user-1')
  // Merge decision (Lane B semantics win): a Condition verdict is control
  // flow only — the data state passes through unchanged, so the run output
  // is the original payload, not the string 'true'. The old assertion
  // encoded the payload-loss bug Lane B fixed.
  check(trueRun.output === 'an error happened', 'executor condition verdict does not overwrite the payload')
  check(
    trueRun.trace.some((step) => step.nodeId === 'y') && !trueRun.trace.some((step) => step.nodeId === 'n'),
    'executor runs only the true branch',
  )
  const falseRun = await executeWorkflow(graph, 'all good', 'user-1')
  check(falseRun.output === 'all good', 'executor false branch also preserves the payload')
  check(
    falseRun.trace.some((step) => step.nodeId === 'n') && !falseRun.trace.some((step) => step.nodeId === 'y'),
    'executor runs only the false branch',
  )
  const badGraph = {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger' as const, description: '', config: {} },
      { id: 'c', name: 'Check', type: 'condition' as const, description: '', config: { expression: 'process.env.JWT_SECRET' } },
    ],
    edges: [{ id: 'e1', source: 't', target: 'c' }],
  }
  const badRun = await executeWorkflow(badGraph, 'input', 'user-1')
  check(
    badRun.trace.length === 1 && badRun.trace[0].ok === false,
    'executor refuses a workflow with an unsafe condition before running it',
  )

  // ── QA-fix C3: one shared branch rule, unlabeled + mixed labels ─────
  const unlabeledEdges = [
    { source: 'c', target: 'first' },
    { source: 'c', target: 'last' },
  ]
  check(chooseBranchEdge(unlabeledEdges, true)?.target === 'first', 'no labels: true takes the first edge')
  check(chooseBranchEdge(unlabeledEdges, false)?.target === 'last', 'no labels: false takes the last edge')
  check(
    chooseBranchEdge(
      [
        { source: 'c', target: 'no-node', label: 'false' },
        { source: 'c', target: 'other' },
      ],
      true,
    )?.target === 'other',
    'mixed labels: true takes the unlabeled edge, not the false-labelled first edge',
  )
  check(
    chooseBranchEdge(
      [
        { source: 'c', target: 'other' },
        { source: 'c', target: 'yes-node', label: 'true' },
      ],
      false,
    )?.target === 'other',
    'mixed labels: false takes the unlabeled edge, not the true-labelled last edge',
  )
  // QA-fix C3 (legacy-condition): every edge labelled true/false and
  // none matching means NO branch — never follow a label that contradicts
  // the verdict (the old first/last fallback ran the wrong branch here).
  check(
    chooseBranchEdge([{ source: 'c', target: 'only', label: 'true' }], false) === undefined,
    'all labelled, none matching: single true edge + false takes no edge',
  )
  check(
    chooseBranchEdge([{ source: 'c', target: 'only', label: 'false' }], true) === undefined,
    'all labelled, none matching: single false edge + true takes no edge',
  )
  // The executor follows the same rule on unlabeled edges (FALSE used to
  // take the first edge here while orchestrate took the last).
  const unlabeledGraph = {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger' as const, description: '', config: {} },
      { id: 'c', name: 'Check', type: 'condition' as const, description: '', config: { expression: 'state contains "apple"' } },
      { id: 'a', name: 'Out A first edge', type: 'output' as const, description: '', config: {} },
      { id: 'b', name: 'Out B second edge', type: 'output' as const, description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'c' },
      { id: 'e2', source: 'c', target: 'a' },
      { id: 'e3', source: 'c', target: 'b' },
    ],
  }
  const unlabeledFalse = await executeWorkflow(unlabeledGraph, 'banana', 'user-1')
  check(
    unlabeledFalse.trace.some((step) => step.nodeId === 'b') && !unlabeledFalse.trace.some((step) => step.nodeId === 'a'),
    'executor unlabeled FALSE runs only the second (last) edge',
  )
  const unlabeledTrue = await executeWorkflow(unlabeledGraph, 'apple pie', 'user-1')
  check(
    unlabeledTrue.trace.some((step) => step.nodeId === 'a') && !unlabeledTrue.trace.some((step) => step.nodeId === 'b'),
    'executor unlabeled TRUE runs only the first edge',
  )
  // The parallel path's skip set comes from the same rule: FALSE on
  // unlabeled edges skips the first branch only.
  const skipped = skippedNodeIds(
    unlabeledGraph.nodes as never,
    unlabeledGraph.edges as never,
    new Map([['c', 'false' as const]]),
  )
  check(skipped.has('a') && !skipped.has('b'), 'skippedNodeIds unlabeled FALSE skips only the first branch')

  // ── QA-fix H7: compound && / || conditions validate + evaluate ─────
  check(
    validateWorkflowGraph({
      nodes: [{ id: 'c1', type: 'condition', name: 'c', config: { expression: "state includes 'apple' && state includes 'pie'" } }],
      edges: [],
    }) === null,
    'workflow validation accepts a compound && condition',
  )
  check(
    validateWorkflowGraph({
      nodes: [{ id: 'c1', type: 'condition', name: 'c', config: { expression: "state includes 'apple' || state includes 'pie'" } }],
      edges: [],
    }) === null,
    'workflow validation accepts a compound || condition',
  )
  check(
    evaluateCondition({ expression: "state includes 'apple' && state includes 'pie'" }, 'apple pie') === true,
    'compound && evaluates true when both atoms hold',
  )
  check(
    evaluateCondition({ expression: "state includes 'apple' && state includes 'pie'" }, 'apple tart') === false,
    'compound && evaluates false when one atom fails',
  )
  check(
    evaluateCondition({ expression: "state includes 'apple' || state includes 'pie'" }, 'cherry pie') === true,
    'compound || evaluates true when one atom holds',
  )
  check(
    evaluateCondition({ expression: "state includes 'apple' || state includes 'pie'" }, 'banana') === false,
    'compound || evaluates false when no atom holds',
  )
  check(
    evaluateCondition({ expression: "state == 'a && b' || state == 'c'" }, 'a && b') === true,
    'quoted && inside a value is not split as an operator',
  )
  check(
    evaluateCondition({ expression: "state includes 'important'" }, 'this is important') === true,
    'quoted value containing a forbidden substring evaluates as data',
  )
  // The raw-string evaluator (node runner path) follows the same rule as
  // the config parser: bare true/false inside a compound is rejected,
  // while a whole "true" still evaluates true.
  check(
    evaluateCondition("state includes 'apple' || true", 'x').ok === false,
    'string form rejects a bare true inside a compound',
  )
  check(
    evaluateCondition('true', 'x').ok === true && evaluateCondition('true', 'x').value === true,
    'string form still evaluates a whole "true" condition',
  )
  const compoundFalseRun = await executeWorkflow(
    {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger' as const, description: '', config: {} },
        { id: 'c', name: 'Check', type: 'condition' as const, description: '', config: { expression: "state includes 'apple' && state includes 'pie'" } },
        { id: 'a', name: 'Out A first edge', type: 'output' as const, description: '', config: {} },
        { id: 'b', name: 'Out B second edge', type: 'output' as const, description: '', config: {} },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'c' },
        { id: 'e2', source: 'c', target: 'a' },
        { id: 'e3', source: 'c', target: 'b' },
      ],
    },
    'apple tart',
    'user-1',
  )
  check(
    compoundFalseRun.trace.some((step) => step.nodeId === 'b') && !compoundFalseRun.trace.some((step) => step.nodeId === 'a'),
    'executor compound && FALSE runs only the last (unlabeled) edge',
  )

  // ── P0-2/P0-3: fixed Pro price and session checks ───────────────────
  check(PRO_PRICE_CENTS === 1900, 'Pro price is 1900 cents')
  const items = proLineItems()
  check(
    items.length === 1 &&
      (items[0].price_data as { unit_amount: number }).unit_amount === 1900 &&
      (items[0].price_data as { currency: string }).currency === 'usd' &&
      !('recurring' in (items[0].price_data as Record<string, unknown>)),
    'server line items are a fixed $19 one-time payment for 30-day Pro access',
  )
  const paidSession = {
    mode: 'payment',
    amount_total: 1900,
    currency: 'usd',
    payment_status: 'paid',
    status: 'complete',
    metadata: { userId: 'user-1' },
  }
  check(checkSessionGrantsPro(paidSession, 'user-1') === null, 'paid $19 session for the caller grants Pro')
  check(
    checkSessionGrantsPro({ ...paidSession, amount_total: 1 }, 'user-1') !== null,
    '$0.01 session does not grant Pro',
  )
  check(
    checkSessionGrantsPro({ ...paidSession, currency: 'eur' }, 'user-1') !== null,
    'wrong currency does not grant Pro',
  )
  check(
    checkSessionGrantsPro(paidSession, 'user-2') !== null,
    'replaying another account session does not grant Pro',
  )
  check(
    checkSessionGrantsPro({ ...paidSession, payment_status: 'unpaid', status: 'open' }, 'user-1') !== null,
    'unpaid session does not grant Pro',
  )
  check(
    checkSessionGrantsPro({ ...paidSession, payment_status: 'unpaid', status: 'complete' }, 'user-1') !== null,
    'completed but unpaid session does not grant Pro',
  )
  check(
    checkSessionGrantsPro({ ...paidSession, mode: 'subscription' }, 'user-1') !== null,
    'recurring subscription sessions are not treated as one-time purchases',
  )

  // ── P0-4: encryption round-trip + agent key routing ─────────────────
  process.env.ENCRYPTION_KEY = 'phase0-test-key-that-is-long-enough'
  const crypto = await import('../../src/lib/crypto')
  const encrypted = crypto.encrypt('sk-test-key-value')
  check(encrypted !== 'sk-test-key-value' && encrypted.startsWith('v2:') && encrypted.split(':').length === 5, 'encrypt returns v2:salt:iv:authTag:ciphertext, not plaintext')
  check(crypto.decrypt(encrypted) === 'sk-test-key-value', 'decrypt returns the original key')
  const nvidiaEndpoint = endpointForAgentKey({ provider: 'nvidia', key: 'nv-key' })
  check(
    nvidiaEndpoint !== null && nvidiaEndpoint.url.includes('nvidia.com') && nvidiaEndpoint.key === 'nv-key',
    'stored NVIDIA agent key resolves to the NVIDIA endpoint',
  )
  // 'anthropic' used to be the unknown-provider case; it is a supported
  // BYOK preset now, so the unknown case needs a genuinely unknown id.
  check(endpointForAgentKey({ provider: 'definitely-not-a-provider', key: 'x' }) === null, 'unknown provider has no endpoint for a stored key')
  const anthropicEndpoint = endpointForAgentKey({ provider: 'anthropic', key: 'sk-ant-x' })
  check(
    anthropicEndpoint !== null && anthropicEndpoint.url.includes('anthropic.com') && anthropicEndpoint.kind === 'anthropic',
    'stored Anthropic agent key resolves to the native Messages endpoint',
  )
  const googleEndpoint = endpointForAgentKey({ provider: 'google', key: 'AIza-x' })
  check(
    googleEndpoint !== null && googleEndpoint.url.includes('generativelanguage.googleapis.com'),
    'stored Google agent key resolves to the Gemini OpenAI-compatible endpoint',
  )
  // Error parsing: Google wraps the rejection in a one-element array;
  // the message string must come out, not the raw "[{...}]" blob.
  const { parseErrorMessage } = await import('../../src/lib/llm')
  const fakeResponse = { statusText: 'Bad Request' } as Response
  check(
    parseErrorMessage(
      '[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]',
      fakeResponse,
    ) === 'Please pass a valid API key',
    'array-wrapped provider error parses to its message',
  )
  check(
    parseErrorMessage('{"error":{"message":"Insufficient credits","code":402}}', fakeResponse) ===
      'Insufficient credits',
    'object provider error parses to its message',
  )
  // Affordable-token parsing: a 402 that says what the key can still afford
  // yields that number; anything else yields null, so callers never guess.
  const { parseAffordableTokens } = await import('../../src/lib/llm')
  check(
    parseAffordableTokens(
      "This request requires more credits, or fewer max_tokens. You requested up to 1200 tokens, but can only afford 1042.",
    ) === 1042,
    'OpenRouter 402 message parses to the affordable token count',
  )
  check(
    parseAffordableTokens('You requested up to 1200 tokens, but can only afford ~1,042.') === 1042,
    'affordable count parses with a tilde and a thousands separator',
  )
  check(
    parseAffordableTokens('Insufficient credits') === null,
    'a 402 without an affordable count parses to null',
  )
  check(parseAffordableTokens('') === null, 'an empty message parses to null')

  // ── P0-5: a key test tries ONLY the supplied key ───────────────────────
  // Regression: llm-test used to fall through to the server's own keys, so
  // a dead key "passed" the Check button whenever the server had a working
  // key. With onlyAgentKey the single supplied-key attempt decides. The
  // fetch stub answers 401 for the bad agent key and 200 for the server's
  // env key, so the control call (no onlyAgentKey) proves the fallback
  // would have hidden the bad key.
  const { chatCompletion } = await import('../../src/lib/llm')
  const realFetch = globalThis.fetch
  let requestedModel = ''
  const stubFetch = (async (url: unknown, init?: unknown) => {
    const headers = (init as { headers?: Record<string, string> } | undefined)?.headers ?? {}
    const auth = headers.Authorization ?? ''
    const body = (init as { body?: string } | undefined)?.body
    if (body) requestedModel = JSON.parse(body).model
    if (auth.includes('bad-agent-key')) {
      return {
        ok: false,
        status: 401,
        text: async () => '{"error":{"message":"API key not valid. Please pass a valid API key."}}',
        json: async () => ({ error: { message: 'API key not valid. Please pass a valid API key.' } }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      text: async () => '{"choices":[{"message":{"content":"hi"}}]}',
      json: async () => ({ choices: [{ message: { content: 'hi' } }] }),
    } as Response
  }) as unknown as typeof fetch
  const prevGoogleKey = process.env.GOOGLE_API_KEY
  process.env.GOOGLE_API_KEY = 'env-key-that-works'
  try {
    globalThis.fetch = stubFetch
    const badKeyOnly = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
      agentKey: { provider: 'google', key: 'bad-agent-key', model: 'gemini-3.5-flash-lite' },
      onlyAgentKey: true,
    })
    check(
      badKeyOnly.ok === false &&
        badKeyOnly.failures?.length === 1 &&
        (badKeyOnly.failures[0].provider ?? '').includes('Google Gemini'),
      'key test with onlyAgentKey fails a bad key with exactly one failure (no env fallback)',
    )
    const badKeyFallback = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
      agentKey: { provider: 'google', key: 'bad-agent-key', model: 'gemini-3.5-flash-lite' },
    })
    check(
      badKeyFallback.ok === true,
      'control: without onlyAgentKey the same bad key passes via the server key (the bug this guards)',
    )
    const legacyHfModel = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      agentKey: { provider: 'huggingface', key: 'hf-test-key', model: 'moonshotai/Kimi-K3:together' },
      model: 'moonshotai/Kimi-K3:together',
      onlyAgentKey: true,
    })
    check(
      legacyHfModel.ok && requestedModel === 'moonshotai/Kimi-K3',
      'legacy Hugging Face model IDs normalize before sending the request',
    )
    const legacyGroqModel = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      agentKey: { provider: 'groq', key: 'gsk-test-key', model: 'llama-3.3-70b-versatile' },
      model: 'llama-3.3-70b-versatile',
      onlyAgentKey: true,
    })
    check(
      legacyGroqModel.ok && requestedModel === 'openai/gpt-oss-120b',
      'legacy Groq model IDs normalize to the supported replacement',
    )
    const grokModel = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      agentKey: { provider: 'grok', key: 'xai-test-key', model: 'grok-4.7' },
      onlyAgentKey: true,
    })
    check(
      grokModel.ok && requestedModel === 'grok-4.7',
      'a saved xAI Grok key reaches the registered Grok model',
    )
  } finally {
    globalThis.fetch = realFetch
    if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY
    else process.env.GOOGLE_API_KEY = prevGoogleKey
  }

  // ── P0-6: the model picker is registry-driven ──────────────────────────
  // Every preset lists its pickable models, default first; custom lists
  // none (the user types a model). The agent endpoint honours the picked
  // model, and the key validator keeps it.
  const { LLM_PROVIDERS } = await import('../../src/lib/llmProviders')
  for (const preset of LLM_PROVIDERS) {
    if (preset.id === 'custom') {
      check(preset.models.length === 0 && preset.defaultModel === '', 'custom preset lists no models (the user types one)')
    } else {
      check(
        preset.models.length > 0 && preset.models[0] === preset.defaultModel,
        `${preset.id} lists its default model first`,
      )
    }
  }
  const googleLite = endpointForAgentKey({ provider: 'google', key: 'AIza-x', model: 'gemini-3.5-flash-lite' })
  check(
    googleLite !== null && googleLite.model === 'gemini-3.5-flash-lite',
    'a picked Google model reaches the agent endpoint',
  )
  const legacyHfEndpoint = endpointForAgentKey({
    provider: 'huggingface',
    key: 'hf-test-key',
    model: 'moonshotai/Kimi-K3:together',
  })
  check(
    legacyHfEndpoint?.model === 'moonshotai/Kimi-K3',
    'a legacy saved Hugging Face model resolves to the current routed model',
  )
  const legacyGroqEndpoint = endpointForAgentKey({
    provider: 'groq',
    key: 'gsk-test-key',
    model: 'llama-3.3-70b-versatile',
  })
  check(
    legacyGroqEndpoint?.model === 'openai/gpt-oss-120b',
    'a legacy saved Groq model resolves to the current supported model',
  )
  const grokEndpoint = endpointForAgentKey({ provider: 'grok', key: 'xai-test-key', model: 'grok-4.7' })
  check(
    grokEndpoint?.url === 'https://api.x.ai/v1/chat/completions' && grokEndpoint.model === 'grok-4.7',
    'Grok keys use the xAI chat-completions endpoint',
  )
  const { parseAgentKey } = await import('../../src/lib/byok')
  check(
    parseAgentKey({ provider: 'google', key: 'AIza-x', model: 'gemini-3.5-flash-lite' })?.model === 'gemini-3.5-flash-lite',
    'the key validator keeps the picked model',
  )
  check(
    parseAgentKey({ provider: 'google', key: 'AIza-x' })?.model === undefined,
    'a key with no model stays model-less (the preset default applies)',
  )

  // ── P0-7: a timed-out key test reads like plain words ──────────────────
  // A provider that never answers aborts with an engine message ("The
  // operation was aborted due to timeout"); the check must translate that
  // into words the user can act on, naming the service and the wait.
  // Anything that is not a timeout passes through unchanged.
  const { humanizeLlmTestError } = await import('../../src/lib/byok')
  const timedOut = humanizeLlmTestError('The operation was aborted due to timeout', 'NVIDIA', 30)
  check(
    timedOut.includes('NVIDIA') && timedOut.includes('30 seconds') && timedOut.includes('Google lite model'),
    'a timed-out NVIDIA check names the service, the 30s wait, and the lite fallback',
  )
  check(
    humanizeLlmTestError('The operation timed out.', 'Hugging Face', 12).includes('12 seconds'),
    'the other timeout wording maps the same way, with its own wait',
  )
  check(
    humanizeLlmTestError('Authorization failed', 'NVIDIA', 30) === 'Authorization failed',
    'a non-timeout failure passes through unchanged',
  )

  // ── P0-8: a caller-supplied key never substitutes a server key ────────
  // The generate handler keeps a pasted caller key exclusive; saved
  // Settings keys use the separate bounded multi-key path. The counting
  // stub proves that onlyAgentKey never falls through to the env endpoint.
  const prevGoogleKey2 = process.env.GOOGLE_API_KEY
  process.env.GOOGLE_API_KEY = 'env-key-that-works'
  let agentCalls = 0
  let envCalls = 0
  const countingStub = (async (url: unknown, init?: unknown) => {
    const headers = (init as { headers?: Record<string, string> } | undefined)?.headers ?? {}
    const auth = headers.Authorization ?? ''
    const content = auth.includes('good-agent-key')
      ? 'agent-answer'
      : auth.includes('bad-agent-key')
        ? null
        : 'env-answer'
    if (auth.includes('agent-key')) agentCalls += 1
    else envCalls += 1
    if (content === null) {
      return {
        ok: false,
        status: 401,
        text: async () => '{"error":{"message":"API key not valid."}}',
        json: async () => ({ error: { message: 'API key not valid.' } }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      text: async () => `{"choices":[{"message":{"content":"${content}"}}]}`,
      json: async () => ({ choices: [{ message: { content } }] }),
    } as Response
  }) as unknown as typeof fetch
  try {
    globalThis.fetch = countingStub
    const goodKeyOnly = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
      agentKey: { provider: 'google', key: 'good-agent-key', model: 'gemini-3.5-flash-lite' },
      onlyAgentKey: true,
    })
    check(
      goodKeyOnly.ok === true && goodKeyOnly.text === 'agent-answer' && envCalls === 0,
      'a good user key answers the call itself; the server key is never touched',
    )
    agentCalls = 0
    envCalls = 0
    const badKeyOnly = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
      agentKey: { provider: 'google', key: 'bad-agent-key', model: 'gemini-3.5-flash-lite' },
      onlyAgentKey: true,
    })
    check(
      badKeyOnly.ok === false && agentCalls === 1 && envCalls === 0,
      'a bad user key fails on its own attempt; the server key is never called as a substitute',
    )
  } finally {
    globalThis.fetch = realFetch
    if (prevGoogleKey2 === undefined) delete process.env.GOOGLE_API_KEY
    else process.env.GOOGLE_API_KEY = prevGoogleKey2
  }

  // ── P0-9: one slow call gets one retry, then it answers ────────────────
  // A single Google answer that stalls past 12s must not turn a whole
  // generate into the practice version when the next call answers in
  // seconds. The stateful stub rejects the first call with a timeout and
  // answers the second; the control (retryTimeouts: false, the key-test
  // setting) fails on the first stall with exactly one failure.
  const prevGoogleKey3 = process.env.GOOGLE_API_KEY
  process.env.GOOGLE_API_KEY = 'env-key-that-works'
  let stallCalls = 0
  const stallStub = (async () => {
    stallCalls += 1
    if (stallCalls === 1) {
      throw new Error('The operation was aborted due to timeout')
    }
    return {
      ok: true,
      status: 200,
      text: async () => '{"choices":[{"message":{"content":"hi after retry"}}]}',
      json: async () => ({ choices: [{ message: { content: 'hi after retry' } }] }),
    } as Response
  }) as unknown as typeof fetch
  try {
    globalThis.fetch = stallStub
    const retried = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
    })
    check(
      retried.ok === true && retried.text === 'hi after retry' && stallCalls === 2,
      'a stalled first call is retried once and the second call answers',
    )
    stallCalls = 0
    const noRetry = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
      retryTimeouts: false,
    })
    check(
      noRetry.ok === false &&
        stallCalls === 1 &&
        (noRetry.failures ?? []).some((f) => f.message.includes('aborted due to timeout')),
      'control: with retryTimeouts off, the same stall fails on the first call (no second fetch)',
    )
  } finally {
    globalThis.fetch = realFetch
    if (prevGoogleKey3 === undefined) delete process.env.GOOGLE_API_KEY
    else process.env.GOOGLE_API_KEY = prevGoogleKey3
  }

  // ── P0-9b: one 503 spike gets one retry, then it answers ──────────────
  // Same transient class as a timeout: the model is briefly overloaded
  // and often answers the next call seconds later (seen live: a Google
  // lite 503 five seconds after a good answer from the same model).
  const prevGoogleKey4 = process.env.GOOGLE_API_KEY
  process.env.GOOGLE_API_KEY = 'env-key-that-works'
  let spikeCalls = 0
  const spikeStub = (async () => {
    spikeCalls += 1
    if (spikeCalls === 1) {
      return {
        ok: false,
        status: 503,
        text: async () =>
          '{"error":{"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later."}}',
        json: async () => ({
          error: { message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' },
        }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      text: async () => '{"choices":[{"message":{"content":"hi after spike"}}]}',
      json: async () => ({ choices: [{ message: { content: 'hi after spike' } }] }),
    } as Response
  }) as unknown as typeof fetch
  try {
    globalThis.fetch = spikeStub
    const spiked = await chatCompletion({
      system: 'You are a helpful assistant.',
      prompt: 'Say hi',
      maxTokens: 300,
    })
    check(
      spiked.ok === true && spiked.text === 'hi after spike' && spikeCalls === 2,
      'a 503 spike is retried once and the second call answers',
    )
  } finally {
    globalThis.fetch = realFetch
    if (prevGoogleKey4 === undefined) delete process.env.GOOGLE_API_KEY
    else process.env.GOOGLE_API_KEY = prevGoogleKey4
  }

  // ── P0-10: connections overview derivation (Lane A) ──────────────────
  // Registry-driven rows: one per preset, in registry order, plus a row
  // for any stored provider the registry no longer knows. Status is
  // derived, never invented: "Connected" only after a passed test, and a
  // configured key that was never tested is "Not tested yet", never
  // "Connected" on the basis of "Saved" alone.
  const {
    buildConnectionRows,
    classifyTestFailure,
    deriveConnectionStatus,
    last4OfKey,
    maskPrefix,
  } = await import('../../src/lib/connections')

  // Env presence is read from process.env; clear every provider env var
  // first so the checks below see exactly what they set.
  const providerEnvVars = ['OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'HF_TOKEN', 'MOONSHOT_API_KEY', 'KIMI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'ANTHROPIC_API_KEY', 'COHERE_API_KEY']
  const savedEnv: Record<string, string | undefined> = {}
  for (const name of providerEnvVars) {
    savedEnv[name] = process.env[name]
    delete process.env[name]
  }
  try {
    // No keys anywhere: every preset row is Disconnected.
    const bare = buildConnectionRows([])
    check(
      bare.length === LLM_PROVIDERS.length &&
        bare.map((r) => r.provider).join(',') === LLM_PROVIDERS.map((p) => p.id).join(','),
      'overview has one row per registry preset, in registry order',
    )
    check(
      bare.every((r) => r.status === 'Disconnected' && r.sources.length === 0 && r.maskedValue === null),
      'with no keys anywhere every row is Disconnected with no sources and no masked value',
    )

    // Env-only: Google env set, nothing stored.
    Object.assign(process.env, { GOOGLE_API_KEY: 'set' })
    const envOnly = buildConnectionRows([])
    const googleEnv = envOnly.find((r) => r.provider === 'google')
    check(
      googleEnv !== undefined &&
        googleEnv.sources.join(',') === 'env' &&
        googleEnv.status === 'Not tested yet' &&
        googleEnv.maskedValue === null &&
        googleEnv.model === 'gemini-3.5-flash-lite',
      'env-only preset shows env source, Not tested yet (never Connected on env alone), no masked value, default model',
    )
    check(
      envOnly.filter((r) => r.provider !== 'google').every((r) => r.status === 'Disconnected'),
      'env-only: the other presets stay Disconnected',
    )
    delete process.env.GOOGLE_API_KEY

    // Stored-only: an OpenAI key saved, never tested.
    const storedOnly = buildConnectionRows([
      { provider: 'openai', keyPrefix: 'sk99', model: 'gpt-4o-mini' },
    ])
    const openaiStored = storedOnly.find((r) => r.provider === 'openai')
    check(
      openaiStored !== undefined &&
        openaiStored.sources.join(',') === 'stored' &&
        openaiStored.status === 'Not tested yet' &&
        openaiStored.maskedValue === '…sk99' &&
        openaiStored.model === 'gpt-4o-mini',
      'stored-only preset shows stored source, Not tested yet, masked last-4, stored model',
    )

    // Stored + env: both sources listed, still Not tested yet.
    Object.assign(process.env, { OPENAI_API_KEY: 'set' })
    const both = buildConnectionRows([{ provider: 'openai', keyPrefix: 'sk99' }])
    const openaiBoth = both.find((r) => r.provider === 'openai')
    check(
      openaiBoth !== undefined &&
        openaiBoth.sources.join(',') === 'env,stored' &&
        openaiBoth.status === 'Not tested yet',
      'stored+env preset lists both sources and is still Not tested yet',
    )
    delete process.env.OPENAI_API_KEY

    // A passed test is the ONLY way to Connected; the timestamp rides along.
    const passed = buildConnectionRows([
      {
        provider: 'groq',
        keyPrefix: 'gsk1',
        lastTestedAt: new Date('2026-11-23T10:00:00.000Z'),
        lastTestStatus: 'ok',
      },
    ])
    const groqPassed = passed.find((r) => r.provider === 'groq')
    check(
      groqPassed !== undefined &&
        groqPassed.status === 'Connected' &&
        groqPassed.lastTestedAt === '2026-11-23T10:00:00.000Z' &&
        groqPassed.reason.includes('Last test passed'),
      'a stored key whose last test passed shows Connected with the test timestamp',
    )

    // A failed test shows the failure kind, not "Saved".
    const failedAuth = buildConnectionRows([
      { provider: 'anthropic', keyPrefix: 'ant1', lastTestStatus: 'failed', lastTestError: 'Incorrect API key provided.' },
    ])
    check(
      failedAuth.find((r) => r.provider === 'anthropic')?.status === 'Invalid',
      'a stored key whose last test failed with an auth error shows Invalid',
    )
    const failedExpired = buildConnectionRows([
      { provider: 'cohere', keyPrefix: 'co12', lastTestStatus: 'failed', lastTestError: 'Your API key has expired.' },
    ])
    check(
      failedExpired.find((r) => r.provider === 'cohere')?.status === 'Expired',
      'a stored key whose last test failed naming expiry shows Expired',
    )
    const failedTimeout = buildConnectionRows([
      { provider: 'nvidia', keyPrefix: 'nv12', lastTestStatus: 'failed', lastTestError: 'The request timed out.' },
    ])
    check(
      failedTimeout.find((r) => r.provider === 'nvidia')?.status === 'Requires Attention',
      'a stored key whose last test timed out shows Requires Attention',
    )

    // Unknown provider id: still a row, Requires Attention, never dropped.
    const unknown = buildConnectionRows([{ provider: 'definitely-not-a-provider', keyPrefix: 'xx99' }])
    check(
      unknown.length === LLM_PROVIDERS.length + 1,
      'a stored key for an unknown provider adds one extra row',
    )
    const unknownRow = unknown.find((r) => r.provider === 'definitely-not-a-provider')
    check(
      unknownRow !== undefined &&
        unknownRow.status === 'Requires Attention' &&
        unknownRow.label === 'definitely-not-a-provider' &&
        unknownRow.maskedValue === '…xx99',
      'unknown-provider row shows Requires Attention with its masked value',
    )

    // Masking: last four only, and no row anywhere carries a full key.
    check(last4OfKey('sk-or-v1-abcdefgh') === 'efgh', 'key prefix is the last four characters')
    check(maskPrefix('efgh') === '…efgh', 'masked display is an ellipsis plus the last four')
    const allRows = buildConnectionRows([
      { provider: 'openai', keyPrefix: 'sk99' },
      { provider: 'google', keyPrefix: 'AIza' },
    ])
    check(
      JSON.stringify(allRows).includes('sk-or-v1') === false &&
        allRows.every((r) => r.maskedValue === null || r.maskedValue.length <= 5),
      'no overview row carries more than a masked last-4 value',
    )

    // Status derivation units: Disconnected with nothing configured.
    check(
      deriveConnectionStatus({ providerKnown: true, envSet: false, stored: null }).status === 'Disconnected',
      'derive: nothing configured is Disconnected',
    )
    // Failure classification units (status + message).
    check(
      classifyTestFailure(401, 'Unauthorized').status === 'Invalid',
      'classify: 401 is Invalid',
    )
    check(
      classifyTestFailure(401, 'Your key expired yesterday.').status === 'Expired',
      'classify: expiry named in the message wins over the 401',
    )
    check(
      classifyTestFailure(429, 'Too many requests.').status === 'Requires Attention',
      'classify: 429 is Requires Attention',
    )
    check(
      classifyTestFailure(500, 'Internal error.').status === 'Requires Attention',
      'classify: 5xx is Requires Attention',
    )
    check(
      classifyTestFailure(undefined, 'API key is not configured.').status === 'Requires Attention',
      'classify: a status-less config failure is Requires Attention, not Invalid',
    )
    check(
      classifyTestFailure(undefined, 'Incorrect API key provided.').status === 'Invalid',
      'classify: an auth-naming message is Invalid even without a status',
    )
  } finally {
    for (const name of providerEnvVars) {
      if (savedEnv[name] === undefined) delete process.env[name]
      else process.env[name] = savedEnv[name]
    }
  }

  // ── P0-11: generate fidelity — requested vs produced steps ────────────
  // The fidelity report is deterministic (no LLM judgement): requested
  // steps come from the prompt by a fixed keyword map, present/extra
  // from the produced workflow's node types. The one-retry hook runs the
  // model at most twice, with the missing steps named on the retry.
  const R0A_PROMPT =
    'Build an agent that watches our support inbox, reads the attached help files for the answer, drafts a reply, asks a person to check it before sending, and then sends it.'
  function testWorkflow(types: string[]): WorkflowGraph {
    return {
      nodes: types.map((type, i) => ({
        id: `n${i}`,
        name: type,
        type: type as WorkflowGraph['nodes'][number]['type'],
        description: '',
        config: {},
      })),
      edges: [],
    }
  }
  check(
    GENERATE_SYSTEM_PROMPT.includes('Use exactly the steps the user asked for. Do not add a step the user did not ask for. Do not drop a step the user asked for.'),
    'generate system prompt carries the frozen INTENT wording',
  )
  const r0aRequested = extractRequestedSteps(R0A_PROMPT)
  check(
    JSON.stringify(r0aRequested) === JSON.stringify(['trigger', 'rag', 'llm', 'condition', 'api', 'output']),
    `R-0a prompt requests trigger, rag, llm, condition, api, output (got ${r0aRequested.join(',')})`,
  )
  // All-present case: every requested step produced, nothing extra.
  const allPresent = fidelityCheck(R0A_PROMPT, testWorkflow(['trigger', 'rag', 'llm', 'condition', 'api', 'output']))
  check(
    allPresent.missing.length === 0 && allPresent.extra.length === 0 && !fidelityHasMismatch(allPresent),
    'fidelity: all-present case has no missing and no extra steps',
  )
  // Missing case: the person-check step dropped.
  const missingCase = fidelityCheck(R0A_PROMPT, testWorkflow(['trigger', 'rag', 'llm', 'api', 'output']))
  check(
    JSON.stringify(missingCase.missing) === JSON.stringify(['condition']),
    `fidelity: missing case names the dropped condition step (got ${missingCase.missing.join(',')})`,
  )
  check(fidelityHasMismatch(missingCase), 'fidelity: a missing non-anchor step is a mismatch')
  check(
    fidelityGapText(missingCase) === 'Dropped requested steps: condition.',
    `fidelity: gap text names the dropped step (got "${fidelityGapText(missingCase)}")`,
  )
  // Extra case: an unrequested send step added to a greeting.
  const extraCase = fidelityCheck(
    'Greet the user warmly and chat with them.',
    testWorkflow(['trigger', 'llm', 'api', 'output']),
  )
  check(
    JSON.stringify(extraCase.extra) === JSON.stringify(['api']),
    `fidelity: extra case names the added api step (got ${extraCase.extra.join(',')})`,
  )
  check(
    fidelityGapText(extraCase) === 'Added steps not requested: api.',
    `fidelity: gap text names the added step (got "${fidelityGapText(extraCase)}")`,
  )
  // Empty-requested case: no recognisable step apart from the anchors.
  const emptyRequested = extractRequestedSteps('Do something odd.')
  check(
    JSON.stringify(emptyRequested) === JSON.stringify(['trigger', 'output']),
    `fidelity: a prompt naming no step requests only the anchors (got ${emptyRequested.join(',')})`,
  )
  const emptyCase = fidelityCheck('Do something odd.', testWorkflow(['trigger', 'output']))
  check(
    emptyCase.missing.length === 0 && emptyCase.extra.length === 0 && !fidelityHasMismatch(emptyCase),
    'fidelity: anchors-only workflow matches an anchors-only request',
  )
  // Retry prompt names the missing steps explicitly.
  check(
    buildRetryPrompt(R0A_PROMPT, ['condition']).includes('missing these requested steps: condition'),
    'retry prompt names the missing steps explicitly',
  )
  // Document scoping: a verified id lands on the rag node; an unknown
  // id fails validation the way a bad condition config does.
  const scoped = scopeRagToDocument(testWorkflow(['trigger', 'rag', 'llm', 'output']), 'aaaaaaaaaaaaaaaaaaaaaaaa')
  check(
    (scoped.nodes.find((n) => n.type === 'rag')?.config as Record<string, unknown> | undefined)?.documentId ===
      'aaaaaaaaaaaaaaaaaaaaaaaa',
    'rag node carries config.documentId when a verified id is supplied',
  )
  check(
    validateRagDocumentIds(scoped, ['aaaaaaaaaaaaaaaaaaaaaaaa']) === null,
    'a verified document id passes rag validation',
  )
  check(
    (validateRagDocumentIds(scoped, ['bbbbbbbbbbbbbbbbbbbbbbbb']) ?? '').includes('unknown document'),
    'an unknown document id fails rag validation',
  )
  check(
    validateRagDocumentIds(testWorkflow(['trigger', 'rag', 'llm', 'output']), []) === null,
    'an unscoped rag node passes rag validation',
  )
  check(
    scopeRagToDocument(testWorkflow(['trigger', 'llm', 'output']), 'aaaaaaaaaaaaaaaaaaaaaaaa').nodes.every(
      (n) => (n.config as Record<string, unknown> | undefined)?.documentId === undefined,
    ),
    'scoping a workflow with no rag node changes nothing',
  )
  // One rag shape: a rag node with no config gets topK 3; an explicit
  // topK is kept; scoping then adds documentId beside it.
  const bareRag = testWorkflow(['trigger', 'rag', 'llm', 'output'])
  delete (bareRag.nodes.find((n) => n.type === 'rag') as { config?: unknown }).config
  ensureRagDefaults(bareRag)
  check(
    (bareRag.nodes.find((n) => n.type === 'rag')?.config as Record<string, unknown> | undefined)?.topK === 3,
    'a rag node with no config gets topK 3',
  )
  const keptTopK = testWorkflow(['trigger', 'rag', 'llm', 'output'])
  ;(keptTopK.nodes.find((n) => n.type === 'rag') as { config: Record<string, unknown> }).config = { topK: 5 }
  ensureRagDefaults(keptTopK)
  check(
    (keptTopK.nodes.find((n) => n.type === 'rag')?.config as Record<string, unknown> | undefined)?.topK === 5,
    'an explicit rag topK is kept',
  )
  const scopedWithDefaults = scopeRagToDocument(ensureRagDefaults(bareRag), 'aaaaaaaaaaaaaaaaaaaaaaaa')
  check(
    JSON.stringify(
      (scopedWithDefaults.nodes.find((n) => n.type === 'rag')?.config as Record<string, unknown> | undefined),
    ) === JSON.stringify({ topK: 3, documentId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }),
    'a scoped rag node is exactly {topK: 3, documentId}',
  )
  // One-retry behaviour, with a stubbed generate attempt standing in for
  // the model call (the handler's attempt calls chatCompletion, not raw
  // fetch): at most 2 attempts, the retry names the missing steps, and
  // an erroring first attempt gets exactly ONE same-prompt retry (FP3:
  // the F2 parse-error retry — the old "never retried" behaviour is
  // superseded; a second error still returns the error).
  {
    let calls = 0
    const prompts: string[] = []
    const retryFixed = await generateWithFidelityRetry(R0A_PROMPT, async (attemptPrompt) => {
      calls += 1
      prompts.push(attemptPrompt)
      if (calls === 1) return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'api', 'output']) }
      return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'condition', 'api', 'output']) }
    })
    check(
      calls === 2 && !('error' in retryFixed) && retryFixed.attempts === 2 && retryFixed.fidelity.missing.length === 0,
      'one retry with the missing step named fixes the workflow (2 attempts)',
    )
    check(
      prompts.length === 2 && prompts[1].includes('missing these requested steps: condition'),
      'the retry prompt names the missing condition step',
    )
  }
  {
    let calls = 0
    const stillMissing = await generateWithFidelityRetry(R0A_PROMPT, async () => {
      calls += 1
      return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'api', 'output']) }
    })
    check(
      calls === 2 && !('error' in stillMissing) && stillMissing.fidelity.missing.includes('condition'),
      'a retry that still misses the step returns the best workflow after exactly 2 attempts',
    )
  }
  {
    let calls = 0
    const errored = await generateWithFidelityRetry(R0A_PROMPT, async () => {
      calls += 1
      return { error: 'All endpoints unavailable' }
    })
    check(
      calls === 2 && 'error' in errored && errored.error === 'All endpoints unavailable',
      'an erroring first attempt gets exactly one same-prompt retry, then returns the error (2 attempts)',
    )
  }

  // ── P0-HFU-D: builder merge keeps existing steps (R4.1) ─────────────
  // The merge helper is the R-0 M-C fix: generate-from-description must
  // append, never wholesale-replace.
  const hfuNode = (id: string, label: string, type: string, x: number, y: number) => ({
    id,
    type: 'customNode',
    position: { x, y },
    data: { label, type, description: '' },
  })
  const hfuEdge = (id: string, source: string, target: string) => ({ id, source, target })
  const hfuExisting = {
    nodes: [
      hfuNode('n1', 'Webhook Trigger', 'Input', 260, 80),
      hfuNode('n2', 'GPT Router', 'LLM Node', 560, 80),
    ],
    edges: [hfuEdge('e1', 'n1', 'n2')],
  }
  // Fresh workflow reuses the same ids the generator would emit — the
  // merge must still give every new node a fresh id.
  const hfuFresh = {
    nodes: [
      hfuNode('n1', 'File Search', 'RAG Node', 260, 80),
      hfuNode('n2', 'Final Response', 'Output', 560, 80),
    ],
    edges: [hfuEdge('e1', 'n1', 'n2')],
  }
  const merged = mergeWorkflow(hfuExisting, hfuFresh)
  check(merged.kept === 2 && merged.added === 2, 'merge reports kept 2, added 2')
  check(
    merged.nodes[0] === hfuExisting.nodes[0] && merged.nodes[1] === hfuExisting.nodes[1],
    'merge preserves existing nodes byte-for-byte (same references, ids and positions)',
  )
  check(
    JSON.stringify(merged.nodes.slice(0, 2)) === JSON.stringify(hfuExisting.nodes),
    'merge preserves existing nodes byte-for-byte (serialised)',
  )
  check(
    merged.edges[0] === hfuExisting.edges[0],
    'merge preserves the existing edge untouched',
  )
  const mergedIds = merged.nodes.map((n) => n.id)
  check(new Set(mergedIds).size === mergedIds.length, 'merge gives every node a unique id')
  check(
    !merged.nodes.slice(2).some((n) => n.id === 'n1' || n.id === 'n2'),
    'merge remaps fresh ids that collide with existing ids',
  )
  check(
    merged.nodes.slice(2).every((n) => n.position.y > 80),
    'merge lays fresh nodes out below the existing nodes',
  )
  check(
    merged.nodes[2].position.y === merged.nodes[3].position.y,
    'merge keeps the fresh workflow relative layout (same row stays a row)',
  )
  check(
    merged.edges.length === 2 &&
      merged.edges[1].source === merged.nodes[2].id &&
      merged.edges[1].target === merged.nodes[3].id,
    'merge remaps fresh edges onto the fresh ids',
  )
  check(
    merged.edges[1].id !== 'e1',
    'merge remaps a fresh edge id that collides with an existing edge id',
  )
  const mergedEmptyExisting = mergeWorkflow({ nodes: [], edges: [] }, hfuFresh)
  check(
    mergedEmptyExisting.kept === 0 &&
      mergedEmptyExisting.added === 2 &&
      mergedEmptyExisting.nodes.length === 2 &&
      mergedEmptyExisting.nodes[0].position.y === 80,
    'merge onto an empty canvas keeps the fresh nodes and layout',
  )
  const mergedEmptyFresh = mergeWorkflow(hfuExisting, { nodes: [], edges: [] })
  check(
    mergedEmptyFresh.kept === 2 &&
      mergedEmptyFresh.added === 0 &&
      mergedEmptyFresh.nodes.length === 2 &&
      mergedEmptyFresh.edges.length === 1,
    'merge with an empty fresh workflow returns the existing graph',
  )
  const mergedDangling = mergeWorkflow(hfuExisting, {
    nodes: [hfuNode('x1', 'Lone Step', 'LLM Node', 260, 80)],
    edges: [hfuEdge('ex', 'x1', 'ghost')],
  })
  check(
    mergedDangling.nodes.length === 3 && mergedDangling.edges.length === 1,
    'merge drops a fresh edge that points at a node the fresh workflow does not contain',
  )

  // ── P0-HFU-D: assistant remove/clear safety (R4.2) ───────────────────
  const kimiGraph = () => ({
    nodes: [
      hfuNode('n1', 'Webhook Trigger', 'Input', 260, 80),
      hfuNode('n2', 'GPT Router', 'LLM Node', 560, 80),
      hfuNode('n3', 'Manuals Search', 'RAG Node', 260, 260),
      hfuNode('n4', 'Billing Search', 'RAG Node', 560, 260),
      hfuNode('n5', 'Final Response', 'Output', 260, 440),
    ],
    edges: [
      hfuEdge('e1', 'n1', 'n2'),
      hfuEdge('e2', 'n2', 'n3'),
      hfuEdge('e3', 'n3', 'n4'),
      hfuEdge('e4', 'n4', 'n5'),
    ],
    selectedId: 'n2',
    historyDepth: 3,
  })
  // R-0c: two file-ish (rag) nodes, "remove the files step" must not
  // delete either — and a kind match with two nodes must not either.
  const multiRemove = runKimiCommand('remove the RAG node', kimiGraph())
  check(
    multiRemove.actions.length === 0 &&
      /matches 2 steps/.test(multiRemove.reply) &&
      /Manuals Search/.test(multiRemove.reply) &&
      /Billing Search/.test(multiRemove.reply),
    'multi-match remove deletes nothing and names both matches',
  )
  check(
    applyActions(kimiGraph(), multiRemove.actions).nodes.length === 5,
    'multi-match remove leaves the canvas untouched on apply',
  )
  const groupRemove = runKimiCommand('remove all RAG nodes', kimiGraph())
  check(
    groupRemove.actions.length === 0 && /matches 2 steps/.test(groupRemove.reply),
    'explicit "remove all RAG nodes" also removes nothing and asks',
  )
  const singleRemove = runKimiCommand('remove the Manuals Search', kimiGraph())
  check(
    singleRemove.actions.length === 1 &&
      singleRemove.actions[0].kind === 'remove-nodes' &&
      (singleRemove.actions[0] as { ids: string[] }).ids[0] === 'n3',
    'single-match remove removes exactly that one step',
  )
  const deleteAll = runKimiCommand('delete all nodes', kimiGraph())
  check(
    deleteAll.actions.length === 0 && /clear the canvas/.test(deleteAll.reply),
    '"delete all nodes" removes nothing (and does not wipe the canvas)',
  )
  check(
    applyActions(kimiGraph(), deleteAll.actions).nodes.length === 5,
    '"delete all nodes" leaves the canvas untouched on apply',
  )
  const resetFlow = runKimiCommand('reset the flow', kimiGraph())
  check(
    resetFlow.actions.length === 0 && !resetFlow.actions.some((a) => a.kind === 'clear'),
    '"reset the flow" does not wipe the canvas',
  )
  check(
    applyActions(kimiGraph(), resetFlow.actions).nodes.length === 5,
    '"reset the flow" leaves the canvas untouched on apply',
  )
  const bareClear = runKimiCommand('clear', kimiGraph())
  check(
    bareClear.actions.length === 0 && /clear the canvas/.test(bareClear.reply),
    'bare "clear" with no scope word clears nothing and says how to clear',
  )
  for (const phrase of ['clear the canvas', 'clear all', 'wipe the workflow', 'empty the flow']) {
    const r = runKimiCommand(phrase, kimiGraph())
    check(
      r.actions.length === 1 && r.actions[0].kind === 'clear',
      `"${phrase}" still clears the canvas`,
    )
  }

  // ── P0-HFU-D (§8): a files step is a linked rag node ──────────────────
  // §8 found the advertised example broken: "file"/"files" was not a rag
  // alias, so "add a files step after the start" refused instead of
  // adding anything. It must now resolve AND carry the shared rag shape.
  const plannedRag = planAddNode({ nodes: [], edges: [] }, { type: 'RAG Node' })
  check(
    plannedRag.length === 1 &&
      plannedRag[0].kind === 'add-node' &&
      JSON.stringify((plannedRag[0].node.data as Record<string, unknown>).config) ===
        JSON.stringify({ topK: 3 }),
    'planAddNode gives a files step config { topK: 3 } — the generate path shape, not a bare node',
  )
  const plannedLlm = planAddNode({ nodes: [], edges: [] }, { type: 'LLM Node' })
  check(
    plannedLlm.length === 1 &&
      plannedLlm[0].kind === 'add-node' &&
      (plannedLlm[0].node.data as Record<string, unknown>).config === undefined,
    'planAddNode leaves non-rag nodes without a config (no shape invented for them)',
  )
  const filesStep = runKimiCommand('add a files step after the start', kimiGraph())
  const filesCreated =
    filesStep.actions.length > 0 && filesStep.actions[0].kind === 'add-node'
      ? filesStep.actions[0].node
      : null
  check(
    filesStep.actions.map((a) => a.kind).join(',') === 'add-node,connect' &&
      filesCreated !== null &&
      (filesCreated.data as Record<string, unknown>).type === 'RAG Node' &&
      JSON.stringify((filesCreated.data as Record<string, unknown>).config) ===
        JSON.stringify({ topK: 3 }),
    '"add a files step after the start" adds a linked rag node (config { topK: 3 }) wired after the start',
  )
  check(
    /uploaded files/.test(filesStep.reply) && /RAG page/.test(filesStep.reply),
    'the files-step reply names that a file must be uploaded/attached before the step can answer from it',
  )
  const filesKind = runKimiCommand('remove the files step', kimiGraph())
  check(
    filesKind.actions.length === 0 && /matches 2 steps/.test(filesKind.reply),
    '"files" resolves by kind too: removing the files step with two rag nodes removes nothing and asks',
  )

  // ── FP1 (R5.2): save-time fidelity comparison ───────────────────────
  // The Helper save carries { prompt, preMergeNodes }; the server compares
  // the incoming graph against it. A clean merged graph warns about
  // nothing; a dropped requested step, an unrequested step, a removed
  // pre-merge step, or a renamed/retyped pre-merge step is named.
  const fp1Prompt =
    'Build an agent that watches our support inbox, reads the attached help files for the answer, drafts a reply, asks a person to check it before sending, and then sends it.'
  const fp1Node = (id: string, type: WorkflowGraph['nodes'][number]['type'], name: string): WorkflowGraph['nodes'][number] => ({
    id,
    type,
    name,
    description: '',
    config: {},
  })
  const fp1Full: WorkflowGraph = {
    nodes: [
      fp1Node('t', 'trigger', 'Trigger'),
      fp1Node('r', 'rag', 'Rag'),
      fp1Node('l', 'llm', 'Llm'),
      fp1Node('c', 'condition', 'Condition'),
      fp1Node('a', 'api', 'Api'),
      fp1Node('o', 'output', 'Output'),
    ],
    edges: [
      { id: 'e1', source: 't', target: 'r' },
      { id: 'e2', source: 'r', target: 'l' },
      { id: 'e3', source: 'l', target: 'c' },
      { id: 'e4', source: 'c', target: 'a' },
      { id: 'e5', source: 'a', target: 'o' },
    ],
  }
  const fp1Context: FidelityContext = {
    prompt: fp1Prompt,
    preMergeNodes: [
      { id: 't', type: 'trigger', name: 'Trigger' },
      { id: 'l', type: 'llm', name: 'Llm' },
      { id: 'o', type: 'output', name: 'Output' },
    ],
  }
  check(
    checkSaveFidelity(fp1Full, fp1Context) === null,
    'FP1: a clean merged graph (all requested steps, pre-merge steps intact) warns about nothing',
  )
  const fp1DroppedApi: WorkflowGraph = {
    nodes: fp1Full.nodes.filter((n) => n.type !== 'api'),
    edges: fp1Full.edges.filter((e) => e.source !== 'a' && e.target !== 'a'),
  }
  const fp1DroppedWarning = checkSaveFidelity(fp1DroppedApi, fp1Context)
  check(
    fp1DroppedWarning !== null && /Dropped requested steps: api\./.test(fp1DroppedWarning),
    'FP1: a Helper save missing the requested api step warns naming it',
  )
  const fp1ExtraContext: FidelityContext = {
    prompt: 'Answer questions from my uploaded documents.',
    preMergeNodes: [],
  }
  const fp1ExtraGraph: WorkflowGraph = {
    nodes: [
      fp1Node('t', 'trigger', 'Trigger'),
      fp1Node('r', 'rag', 'Rag'),
      fp1Node('l', 'llm', 'Llm'),
      fp1Node('a', 'api', 'Api'),
      fp1Node('o', 'output', 'Output'),
    ],
    edges: [
      { id: 'e1', source: 't', target: 'r' },
      { id: 'e2', source: 'r', target: 'l' },
      { id: 'e3', source: 'l', target: 'a' },
      { id: 'e4', source: 'a', target: 'o' },
    ],
  }
  const fp1ExtraWarning = checkSaveFidelity(fp1ExtraGraph, fp1ExtraContext)
  check(
    fp1ExtraWarning !== null && /Added steps not requested: api\./.test(fp1ExtraWarning),
    'FP1: a Helper save that gained an unrequested api step warns naming it',
  )
  const fp1RemovedPre: WorkflowGraph = {
    nodes: fp1Full.nodes.filter((n) => n.id !== 'l'),
    edges: fp1Full.edges.filter((e) => e.source !== 'l' && e.target !== 'l'),
  }
  const fp1RemovedWarning = checkSaveFidelity(fp1RemovedPre, fp1Context)
  check(
    fp1RemovedWarning !== null &&
      /Removed pre-existing steps: "Llm" \(llm\)\./.test(fp1RemovedWarning),
    'FP1: a Helper save that dropped a pre-merge step warns naming it (identity layer, not just the type-level gap)',
  )
  const fp1RenamedPre: WorkflowGraph = {
    nodes: fp1Full.nodes.map((n) => (n.id === 'l' ? { ...n, name: 'Reworded' } : n)),
    edges: fp1Full.edges,
  }
  const fp1RenamedWarning = checkSaveFidelity(fp1RenamedPre, fp1Context)
  check(
    fp1RenamedWarning !== null &&
      /Changed pre-existing steps: "Llm" \(llm\)\./.test(fp1RenamedWarning),
    'FP1: a Helper save that renamed a pre-merge step warns naming it',
  )
  check(isFidelityContext(fp1Context), 'FP1: a well-formed fidelityContext validates')
  check(!isFidelityContext(null), 'FP1: null is not a fidelityContext')
  check(
    !isFidelityContext({ prompt: fp1Prompt }),
    'FP1: a context without preMergeNodes does not validate',
  )
  check(
    !isFidelityContext({ prompt: '', preMergeNodes: [] }),
    'FP1: a context with an empty prompt does not validate',
  )
  check(
    !isFidelityContext({ prompt: fp1Prompt, preMergeNodes: [{ id: 't', type: 'trigger' }] }),
    'FP1: a pre-merge node without a name does not validate',
  )
  check(
    !isFidelityContext({ prompt: fp1Prompt, preMergeNodes: 't,l,o' }),
    'FP1: preMergeNodes must be a list, not a string',
  )

  // ── Lane B (fixpass FP2/FP3): placeholder api URLs + parse-error retry ─
  // F1: the sanitizer strips invented api URLs to the honest '' shape
  // (strip, never reject) and names what it stripped.
  check(
    isPlaceholderApiUrl('https://api.example.com/send-email') === true,
    'F1: api.example.com/send-email is a placeholder URL',
  )
  check(
    isPlaceholderApiUrl('https://example.com/send') === true &&
      isPlaceholderApiUrl('https://sub.api.example.org/x') === true &&
      isPlaceholderApiUrl('http://example.net/') === true &&
      isPlaceholderApiUrl('example.com/send') === true,
    'F1: example.com/org/net match with any subdomain, path, or no scheme',
  )
  check(
    isPlaceholderApiUrl('https://api.test.com/send') === true &&
      isPlaceholderApiUrl('http://localhost:3000/send') === true &&
      isPlaceholderApiUrl('https://api.placeholder.com/send') === true &&
      isPlaceholderApiUrl('https://your-api.com/send') === true &&
      isPlaceholderApiUrl('https://127.0.0.1:8080/send') === true,
    'F1: reserved hosts (test/localhost/placeholder/your-api/loopback) are placeholders',
  )
  check(
    isPlaceholderApiUrl('https://api.acme.com/send') === false &&
      isPlaceholderApiUrl('https://hooks.slack.com/services/xxx') === false &&
      isPlaceholderApiUrl('https://myexample.com/send') === false &&
      isPlaceholderApiUrl('') === false &&
      isPlaceholderApiUrl(undefined) === false,
    'F1: real URLs (and empty/non-string values) are not placeholders',
  )
  {
    const graph = testWorkflow(['trigger', 'rag', 'llm', 'condition', 'api', 'output'])
    const api = graph.nodes.find((n) => n.type === 'api') as { config: Record<string, unknown> }
    api.config = { url: 'https://api.example.com/send-email' }
    const { workflow, stripped } = stripPlaceholderApiUrls(graph)
    const strippedApi = workflow.nodes.find((n) => n.type === 'api')
    check(
      stripped.length === 1 &&
        stripped[0] === 'https://api.example.com/send-email' &&
        (strippedApi?.config as Record<string, unknown> | undefined)?.url === '' &&
        strippedApi?.type === 'api',
      'F1: stripPlaceholderApiUrls empties the invented URL, keeps the step, and names it',
    )
  }
  {
    // A real URL survives, an empty one is untouched, and a non-api node
    // carrying a placeholder-looking url is not the sanitizer's business.
    const graph = testWorkflow(['trigger', 'llm', 'api', 'output'])
    const api = graph.nodes.find((n) => n.type === 'api') as { config: Record<string, unknown> }
    api.config = { url: 'https://api.acme.com/send' }
    const llm = graph.nodes.find((n) => n.type === 'llm') as { config: Record<string, unknown> }
    llm.config = { url: 'https://example.com/not-an-api-node' }
    const { stripped } = stripPlaceholderApiUrls(graph)
    check(
      stripped.length === 0 &&
        (graph.nodes.find((n) => n.type === 'api')?.config as Record<string, unknown> | undefined)?.url ===
          'https://api.acme.com/send' &&
        (graph.nodes.find((n) => n.type === 'llm')?.config as Record<string, unknown> | undefined)?.url ===
          'https://example.com/not-an-api-node',
      'F1: a real api URL and a non-api node URL are left alone',
    )
  }
  // F2 (option (a) — parse-error retry): an erroring attempt gets one
  // same-prompt retry, and the whole generate stays bounded at 3.
  check(GENERATE_MAX_ATTEMPTS === 3, 'F2: the total attempt bound is frozen at 3')
  {
    let calls = 0
    const recovered = await generateWithFidelityRetry(R0A_PROMPT, async () => {
      calls += 1
      if (calls === 1) return { error: 'invalid response payload' }
      return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'condition', 'api', 'output']) }
    })
    check(
      calls === 2 && !('error' in recovered) && recovered.attempts === 2 && recovered.fidelity.missing.length === 0,
      'F2: an unparseable first attempt retries once and recovers (2 attempts)',
    )
  }
  {
    // Error retry + fidelity retry share the bound: error, then a
    // workflow still missing the condition step, then the fixed retry.
    let calls = 0
    const bounded = await generateWithFidelityRetry(R0A_PROMPT, async () => {
      calls += 1
      if (calls === 1) return { error: 'invalid response payload' }
      if (calls === 2) return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'api', 'output']) }
      return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'condition', 'api', 'output']) }
    })
    check(
      calls === 3 && !('error' in bounded) && bounded.attempts === 3 && bounded.fidelity.missing.length === 0,
      'F2: error retry plus fidelity retry together stay within 3 attempts',
    )
  }
  {
    // The fidelity retry's own error spends the same single error retry.
    let calls = 0
    const retryErrored = await generateWithFidelityRetry(R0A_PROMPT, async () => {
      calls += 1
      if (calls === 1) return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'api', 'output']) }
      if (calls === 2) return { error: 'invalid response payload' }
      return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'condition', 'api', 'output']) }
    })
    check(
      calls === 3 &&
        !('error' in retryErrored) &&
        retryErrored.attempts === 3 &&
        retryErrored.fidelity.missing.length === 0,
      'F2: an erroring fidelity retry gets the one error retry too (3 attempts total)',
    )
  }
  {
    // Nothing ever exceeds the bound: error, then a still-missing
    // workflow, then an erroring fidelity retry returns the best so far.
    let calls = 0
    const capped = await generateWithFidelityRetry(R0A_PROMPT, async () => {
      calls += 1
      if (calls === 1) return { error: 'invalid response payload' }
      if (calls === 2) return { workflow: testWorkflow(['trigger', 'rag', 'llm', 'api', 'output']) }
      return { error: 'invalid response payload' }
    })
    check(
      calls === 3 &&
        !('error' in capped) &&
        capped.attempts === 3 &&
        capped.fidelity.missing.includes('condition'),
      'F2: attempts never exceed 3 — a failed fidelity retry returns the best workflow so far',
    )
  }

  // ── P0-FP-C: merge dedupes trigger/output anchors (F3 / FP4) ─────────
  // Anchor shape (grounded in mapWorkflowToCanvas): the React Flow node
  // `type` is always 'customNode'; the kind lives in `data.type` as a
  // catalogue display name ('Input' = trigger, 'Output' = output).
  const anchorCount = (nodes: Array<{ data?: { type?: unknown } }>, kind: string) =>
    nodes.filter((n) => {
      const t = String((n.data as { type?: unknown } | undefined)?.type ?? '')
      return kind === 'trigger' ? t === 'Input' || t === 'trigger' : t === 'Output' || t === 'output'
    }).length
  const reachable = (
    nodes: Array<{ id: string }>,
    edges: Array<{ source: string; target: string }>,
    fromId: string,
  ) => {
    const next = new Map<string, string[]>()
    for (const e of edges) next.set(e.source, [...(next.get(e.source) ?? []), e.target])
    const seen = new Set<string>([fromId])
    const queue = [fromId]
    while (queue.length) {
      for (const id of next.get(queue.shift()!) ?? []) {
        if (!seen.has(id)) {
          seen.add(id)
          queue.push(id)
        }
      }
    }
    return seen
  }
  const canReach = (
    nodes: Array<{ id: string }>,
    edges: Array<{ source: string; target: string }>,
    fromId: string,
    toId: string,
  ) => reachable(nodes, edges, fromId).has(toId)
  const dedupeExisting = {
    nodes: [
      hfuNode('e-trig', 'Start', 'Input', 260, 80),
      hfuNode('e-llm', 'Router', 'LLM Node', 560, 80),
      hfuNode('e-out', 'Answer', 'Output', 860, 80),
    ],
    edges: [hfuEdge('ee1', 'e-trig', 'e-llm'), hfuEdge('ee2', 'e-llm', 'e-out')],
  }
  const dedupeFresh = {
    nodes: [
      hfuNode('f-trig', 'Trigger', 'Input', 260, 80),
      hfuNode('f-rag', 'File Search', 'RAG Node', 560, 80),
      hfuNode('f-llm', 'Draft Reply', 'LLM Node', 860, 80),
      hfuNode('f-out', 'Send', 'Output', 1160, 80),
    ],
    edges: [
      hfuEdge('fe1', 'f-trig', 'f-rag'),
      hfuEdge('fe2', 'f-rag', 'f-llm'),
      hfuEdge('fe3', 'f-llm', 'f-out'),
    ],
  }
  const deduped = mergeWorkflow(dedupeExisting, dedupeFresh)
  check(
    anchorCount(deduped.nodes, 'trigger') === 1 && anchorCount(deduped.nodes, 'output') === 1,
    'merge dedupe: exactly one trigger and one output after merging a full block onto a graph that has both',
  )
  check(
    deduped.kept === 3 && deduped.added === 2 && deduped.nodes.length === 5,
    'merge dedupe: dropped anchors are not "added" (kept 3, added 2 — the two middle nodes only)',
  )
  check(
    deduped.nodes[0] === dedupeExisting.nodes[0] &&
      deduped.nodes[1] === dedupeExisting.nodes[1] &&
      deduped.nodes[2] === dedupeExisting.nodes[2],
    'merge dedupe: existing nodes untouched (same references)',
  )
  const dedupedMiddle = deduped.nodes.slice(3)
  check(
    dedupedMiddle.every((n) => canReach(deduped.nodes, deduped.edges, 'e-trig', n.id)) &&
      dedupedMiddle.every((n) => canReach(deduped.nodes, deduped.edges, n.id, 'e-out')),
    'merge dedupe: every fresh middle node is reachable from the existing trigger and can reach the existing output (no orphaned block)',
  )
  check(
    deduped.edges.some((e) => e.source === 'e-trig' && e.target === dedupedMiddle[0].id) &&
      deduped.edges.some((e) => e.source === dedupedMiddle[1].id && e.target === 'e-out'),
    'merge dedupe: fresh edges out of the dropped trigger re-attach to the existing trigger, into the dropped output to the existing output',
  )
  // Fresh block that is trigger→output only, onto a graph with
  // trigger+output but NO direct edge: nothing is appended, and exactly
  // one rewired edge joins the existing anchors.
  const anchorOnly = mergeWorkflow(dedupeExisting, {
    nodes: [hfuNode('a-trig', 'Trigger', 'Input', 260, 80), hfuNode('a-out', 'Send', 'Output', 560, 80)],
    edges: [hfuEdge('ae1', 'a-trig', 'a-out')],
  })
  check(
    anchorOnly.kept === 3 && anchorOnly.added === 0 && anchorOnly.nodes.length === 3,
    'merge dedupe: trigger→output-only fresh block adds no nodes when both anchors exist',
  )
  check(
    anchorOnly.edges.length === 3 &&
      anchorOnly.edges.some((e) => e.source === 'e-trig' && e.target === 'e-out'),
    'merge dedupe: trigger→output-only fresh block adds exactly one existing-trigger → existing-output edge when none exists',
  )
  // Same fresh block onto a graph that ALREADY has a direct
  // trigger→output edge: the rewired edge is skipped, no parallel
  // duplicate appears.
  const directExists = mergeWorkflow(
    {
      nodes: dedupeExisting.nodes,
      edges: [
        hfuEdge('ee1', 'e-trig', 'e-llm'),
        hfuEdge('ee2', 'e-llm', 'e-out'),
        hfuEdge('ee3', 'e-trig', 'e-out'),
      ],
    },
    {
      nodes: [hfuNode('a-trig', 'Trigger', 'Input', 260, 80), hfuNode('a-out', 'Send', 'Output', 560, 80)],
      edges: [hfuEdge('ae1', 'a-trig', 'a-out')],
    },
  )
  check(
    directExists.added === 0 &&
      directExists.edges.length === 3 &&
      directExists.edges.filter((e) => e.source === 'e-trig' && e.target === 'e-out').length === 1,
    'merge dedupe: a rewired trigger→output edge that duplicates an existing edge is skipped (no parallel edge)',
  )
  // Existing graph missing an output: the fresh output is kept, the fresh
  // trigger is dropped onto the existing trigger.
  const missingOutput = mergeWorkflow(
    {
      nodes: [hfuNode('m-trig', 'Start', 'Input', 260, 80), hfuNode('m-llm', 'Router', 'LLM Node', 560, 80)],
      edges: [hfuEdge('me1', 'm-trig', 'm-llm')],
    },
    dedupeFresh,
  )
  check(
    anchorCount(missingOutput.nodes, 'trigger') === 1 &&
      anchorCount(missingOutput.nodes, 'output') === 1 &&
      missingOutput.added === 3,
    'merge dedupe: existing graph without an output keeps the fresh output (added 3: rag + llm + output)',
  )
  check(
    missingOutput.edges.some((e) => e.source === 'm-trig' && e.target === missingOutput.nodes[2].id) &&
      missingOutput.edges.some(
        (e) => e.source === missingOutput.nodes[3].id && e.target === missingOutput.nodes[4].id,
      ),
    'merge dedupe: with no existing output, fresh middle nodes wire from the existing trigger into the kept fresh output',
  )
  // Existing graph missing a trigger: the fresh trigger is kept, the fresh
  // output is dropped onto the existing output.
  const missingTrigger = mergeWorkflow(
    {
      nodes: [hfuNode('m-llm', 'Router', 'LLM Node', 260, 80), hfuNode('m-out', 'Answer', 'Output', 560, 80)],
      edges: [hfuEdge('me1', 'm-llm', 'm-out')],
    },
    dedupeFresh,
  )
  check(
    anchorCount(missingTrigger.nodes, 'trigger') === 1 &&
      anchorCount(missingTrigger.nodes, 'output') === 1 &&
      missingTrigger.added === 3,
    'merge dedupe: existing graph without a trigger keeps the fresh trigger (added 3: trigger + rag + llm)',
  )
  check(
    missingTrigger.edges.some((e) => e.source === missingTrigger.nodes[2].id && e.target === missingTrigger.nodes[3].id) &&
      missingTrigger.edges.some((e) => e.source === missingTrigger.nodes[4].id && e.target === 'm-out'),
    'merge dedupe: with no existing trigger, the kept fresh trigger wires into the middle nodes and out to the existing output',
  )
  // Multi-anchor fresh block onto a graph that has both anchors: ALL
  // fresh anchors are dropped, the single middle node wires between the
  // existing anchors, and duplicate rewired pairs collapse to one edge.
  const multiAnchor = mergeWorkflow(dedupeExisting, {
    nodes: [
      hfuNode('x-t1', 'Trigger A', 'Input', 260, 80),
      hfuNode('x-t2', 'Trigger B', 'Input', 260, 260),
      hfuNode('x-mid', 'Middle', 'LLM Node', 560, 80),
      hfuNode('x-o1', 'Send A', 'Output', 860, 80),
      hfuNode('x-o2', 'Send B', 'Output', 860, 260),
    ],
    edges: [
      hfuEdge('xe1', 'x-t1', 'x-mid'),
      hfuEdge('xe2', 'x-t2', 'x-mid'),
      hfuEdge('xe3', 'x-mid', 'x-o1'),
      hfuEdge('xe4', 'x-mid', 'x-o2'),
    ],
  })
  check(
    anchorCount(multiAnchor.nodes, 'trigger') === 1 &&
      anchorCount(multiAnchor.nodes, 'output') === 1 &&
      multiAnchor.added === 1 &&
      multiAnchor.nodes.length === 4,
    'merge dedupe: multi-anchor fresh block drops all fresh anchors when the existing side has both (added 1)',
  )
  check(
    multiAnchor.edges.filter((e) => e.source === 'e-trig').length === 2 &&
      multiAnchor.edges.some((e) => e.source === 'e-trig' && e.target === multiAnchor.nodes[3].id) &&
      multiAnchor.edges.some((e) => e.source === multiAnchor.nodes[3].id && e.target === 'e-out'),
    'merge dedupe: multi-anchor rewiring lands the middle node between the existing anchors with no duplicate pairs',
  )
  // Multi-anchor fresh block onto an EMPTY canvas: the FIRST fresh anchor
  // of each kind is kept, the rest drop onto it.
  const multiEmpty = mergeWorkflow({ nodes: [], edges: [] }, {
    nodes: [
      hfuNode('x-t1', 'Trigger A', 'Input', 260, 80),
      hfuNode('x-t2', 'Trigger B', 'Input', 260, 260),
      hfuNode('x-mid', 'Middle', 'LLM Node', 560, 80),
      hfuNode('x-o1', 'Send A', 'Output', 860, 80),
      hfuNode('x-o2', 'Send B', 'Output', 860, 260),
    ],
    edges: [
      hfuEdge('xe1', 'x-t1', 'x-mid'),
      hfuEdge('xe2', 'x-t2', 'x-mid'),
      hfuEdge('xe3', 'x-mid', 'x-o1'),
      hfuEdge('xe4', 'x-mid', 'x-o2'),
    ],
  })
  check(
    anchorCount(multiEmpty.nodes, 'trigger') === 1 &&
      anchorCount(multiEmpty.nodes, 'output') === 1 &&
      multiEmpty.added === 3 &&
      multiEmpty.nodes.length === 3,
    'merge dedupe: on an empty canvas the first fresh anchor of each kind is kept and the rest are dropped (added 3)',
  )
  check(
    multiEmpty.edges.length === 2 &&
      multiEmpty.edges.some((e) => e.source === multiEmpty.nodes[0].id && e.target === multiEmpty.nodes[1].id) &&
      multiEmpty.edges.some((e) => e.source === multiEmpty.nodes[1].id && e.target === multiEmpty.nodes[2].id),
    'merge dedupe: on an empty canvas the dropped anchors rewire onto the kept first anchors',
  )
  // A registry node (data.nodeType 'webhook') is NOT a trigger anchor:
  // the fresh trigger is kept when the existing graph has only a webhook
  // start, while the fresh output still drops onto the existing output.
  const webhookExisting = {
    nodes: [
      {
        id: 'w-hook',
        type: 'customNode',
        position: { x: 260, y: 80 },
        data: { label: 'Webhook', type: 'Webhook', nodeType: 'webhook', description: '' },
      },
      hfuNode('w-out', 'Answer', 'Output', 860, 80),
    ],
    edges: [hfuEdge('we1', 'w-hook', 'w-out')],
  }
  const webhookMerged = mergeWorkflow(webhookExisting, dedupeFresh)
  check(
    anchorCount(webhookMerged.nodes, 'trigger') === 1 &&
      anchorCount(webhookMerged.nodes, 'output') === 1 &&
      webhookMerged.added === 3,
    'merge dedupe: a registry webhook node does not count as a trigger — the fresh trigger is kept (added 3: trigger + rag + llm)',
  )
  // Raw persisted spellings in data.type ('trigger'/'output') are anchors
  // too, so unmapped workflow nodes dedupe the same way.
  const rawSpelling = mergeWorkflow(dedupeExisting, {
    nodes: [
      hfuNode('r-trig', 'Trigger', 'trigger', 260, 80),
      hfuNode('r-mid', 'Middle', 'LLM Node', 560, 80),
      hfuNode('r-out', 'Send', 'output', 860, 80),
    ],
    edges: [hfuEdge('re1', 'r-trig', 'r-mid'), hfuEdge('re2', 'r-mid', 'r-out')],
  })
  check(
    anchorCount(rawSpelling.nodes, 'trigger') === 1 &&
      rawSpelling.added === 1 &&
      rawSpelling.edges.some((e) => e.source === 'e-trig' && e.target === rawSpelling.nodes[3].id),
    'merge dedupe: raw persisted anchor spellings (data.type trigger/output) dedupe like the display names',
  )

  // Lane A (step-data-access M4/M16): the endpoint a stored/caller key
  // talks to. A Custom key works only when its baseUrl was saved with it
  // (M16); a stored key's saved model rides along so a pinned model
  // reaches the call (M4). Pure checks — no keys, no network.
  check(
    endpointForAgentKey({ provider: 'custom', key: 'test-key', baseUrl: 'https://custom.test/v1', model: 'custom-model-1' })?.url ===
      'https://custom.test/v1/chat/completions',
    'step-keys: a Custom agent key with baseUrl + model resolves to baseUrl/chat/completions',
  )
  check(
    endpointForAgentKey({ provider: 'custom', key: 'test-key', baseUrl: 'https://custom.test/v1', model: 'custom-model-1' })?.model ===
      'custom-model-1',
    'step-keys: a Custom agent key keeps its saved model',
  )
  check(
    endpointForAgentKey({ provider: 'custom', key: 'test-key' }) === null,
    'step-keys: a Custom agent key with no baseUrl has no endpoint',
  )
  check(
    endpointForAgentKey({ provider: 'google', key: 'test-key', model: 'gemini-3.1-flash-lite' })?.model ===
      'gemini-3.1-flash-lite',
    'step-keys: a Google agent key keeps its saved model (the pinned model reaches the call)',
  )
  check(
    endpointForAgentKey({ provider: 'google', key: 'test-key' })?.model === 'gemini-3.5-flash-lite',
    'step-keys: a Google agent key with no saved model uses the preset default',
  )
  check(
    endpointForAgentKey({ provider: 'definitely-not-a-provider', key: 'test-key' }) === null,
    'step-keys: an unknown provider has no endpoint',
  )
  // ── Lane SDA-B: SSRF guard + credential headers (M6/M7/M17) ─────────
  // Pure checks, no database, no network: the validator refuses every
  // private/loopback/link-local/reserved spelling (v4 and v6), and the
  // credential-header builder sends only resolved credentials — never a
  // plaintext value, never a silent unauthenticated send.
  for (const ip of [
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    check(isPrivateIp(ip), `SSRF: ${ip} is private`)
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
    check(!isPrivateIp(ip), `SSRF: ${ip} is public`)
  }
  check(
    buildCredentialHeaders(
      { credentials: { httpBasicAuth: 'cred-1' } },
      new Map([['cred-1', { username: 'u', password: 'p' }]]),
    ).Authorization === `Basic ${Buffer.from('u:p').toString('base64')}`,
    'credential headers: Basic auth is built from resolved fields',
  )
  check(
    buildCredentialHeaders(
      { credentials: { httpHeaderAuth: 'cred-2' } },
      new Map([['cred-2', { name: 'X-Api-Key', value: 'v' }]]),
    )['X-Api-Key'] === 'v',
    'credential headers: header auth uses its configured name',
  )
  check(
    buildCredentialHeaders(
      { credentials: { oAuth2Api: 'cred-3' } },
      new Map([['cred-3', { accessToken: 'tok' }]]),
    ).Authorization === 'Bearer tok',
    'credential headers: OAuth2 sends a Bearer token',
  )
  throwsWith(
    () => buildCredentialHeaders({ credentials: { httpBasicAuth: 'missing' } }, new Map()),
    'credential headers: an unresolved credential throws instead of sending unauthenticated',
  )
  throwsWith(
    () => buildCredentialHeaders({ credentials: { noSuchType: 'x' } }, new Map([['x', {}]])),
    'credential headers: an unknown credential type throws',
  )

  // ── SDA M8 (Lane C): RAG 'default' sentinel is whole-base, not a doc ──
  // Dynamic import: this block is appended at the end of main() and must
  // not touch the import block at the top of the file.
  const { resolveRagDocumentScope } = await import('../../src/lib/workflow/nodeRunner')
  type SdaRagNode = Parameters<typeof resolveRagDocumentScope>[0]
  const sdaRagNode = (config: Record<string, unknown>): SdaRagNode => ({
    id: 'n-rag',
    name: 'RAG',
    type: 'rag',
    description: 'RAG',
    config,
  })
  check(
    resolveRagDocumentScope(sdaRagNode({ ragIndex: 'default' })) === undefined,
    "sda M8: ragIndex 'default' is whole-base (undefined scope)",
  )
  check(
    resolveRagDocumentScope(sdaRagNode({ ragIndex: 'DEFAULT' })) === undefined,
    "sda M8: ragIndex 'DEFAULT' is whole-base (case-insensitive)",
  )
  check(
    resolveRagDocumentScope(sdaRagNode({ ragIndex: 'all' })) === undefined,
    "sda M8: ragIndex 'all' stays whole-base",
  )
  check(
    resolveRagDocumentScope(sdaRagNode({})) === undefined,
    'sda M8: no document config is whole-base',
  )
  check(
    resolveRagDocumentScope(sdaRagNode({ documentId: 'doc-abc' })) === 'doc-abc',
    'sda M8: documentId scopes to that document',
  )
  check(
    resolveRagDocumentScope(sdaRagNode({ documentId: 'doc-abc', ragIndex: 'default' })) === 'doc-abc',
    "sda M8: documentId wins over a stale 'default' ragIndex",
  )
  check(
    resolveRagDocumentScope(sdaRagNode({ ragIndex: 'doc-xyz' })) === 'doc-xyz',
    'sda M8: a real id in legacy ragIndex still scopes',
  )

  // ── Lane D (step-data-access M12): Condition placeholder + hint ─────
  // The panel placeholder used to be state.includes('yes'), which the
  // grammar itself rejects (dot-call form — see the attack list above), and
  // the hint promised empty = always Yes while an empty condition refuses
  // the run. Decision: fix the hint, not the behaviour — an empty rule
  // stays an error, so a misconfigured step can never silently pass.
  check(
    !('error' in parseCondition({ expression: 'state == "yes"' })),
    'M12: the new Condition placeholder state == "yes" parses',
  )
  check(
    evaluateCondition({ expression: 'state == "yes"' }, 'yes') === true &&
      evaluateCondition({ expression: 'state == "yes"' }, 'no') === false,
    'M12: the new Condition placeholder branches',
  )
  check(
    'error' in parseCondition({ expression: "state.includes('yes')" }),
    'M12: the old Condition placeholder state.includes(\'yes\') does not parse',
  )
  check(
    'error' in parseCondition({}) && 'error' in parseCondition({ expression: '' }),
    'M12: an empty condition is an error, not always-Yes',
  )
  check(
    evaluateCondition({ expression: '', condition: { field: 'state', operator: 'contains', value: 'error' } }, 'an error happened') === true,
    'M12: a structured condition evaluates with an empty expression beside it',
  )

  // ── Lane E (step-data-access): triggers / ghosts / pickers ──────────
  // Static source checks: the registry and the builder save path are
  // covered at runtime by tests/phase3/cases/step-triggers-pickers.cjs;
  // these checks pin the parts a Node harness cannot require (the React
  // page and the compile-time NodeType union) to the shipped source.
  // NOTE: no new top-level imports — this block uses dynamic import() so
  // the merge step can rebuild this file deterministically from the block
  // (the linter forbids require() here).
  const laneEfs = await import('node:fs')
  const laneEpath = await import('node:path')
  const laneERead = (rel: string): string | null => {
    const candidates = [
      laneEpath.join(__dirname, '..', '..', '..', '..', '..', rel),
      laneEpath.resolve(rel),
    ]
    for (const p of candidates) {
      if (laneEfs.existsSync(p)) return laneEfs.readFileSync(p, 'utf8')
    }
    return null
  }
  const laneETriggers = laneERead('src/lib/nodes/descriptions/triggers.ts')
  check(laneETriggers !== null, 'Lane E: triggers.ts must be readable')
  if (laneETriggers) {
    for (const dead of ['httpMethod', 'cronExpression', 'intervalMinutes', 'responseMode', 'responseCode']) {
      check(
        !laneETriggers.includes(`name: '${dead}'`),
        `Lane E M10: dead webhook/schedule field '${dead}' must be gone from triggers.ts`,
      )
    }
    check(
      /webhookDescription[\s\S]*?properties: \[\]/.test(laneETriggers),
      'Lane E M10: webhook description must carry empty properties',
    )
    check(
      /scheduleDescription[\s\S]*?properties: \[\]/.test(laneETriggers),
      'Lane E M10: schedule description must carry empty properties',
    )
  }
  const laneEExecutor = laneERead('src/lib/workflow/itemExecutor.ts')
  check(laneEExecutor !== null, 'Lane E: itemExecutor.ts must be readable')
  if (laneEExecutor) {
    check(
      laneEExecutor.includes('manualTrigger: executeManualNode'),
      'Lane E M11: manualTrigger must alias the manual pass-through executor',
    )
    check(
      laneEExecutor.includes('executeWorkflowTrigger: executeManualNode'),
      'Lane E M11: executeWorkflowTrigger must alias the manual pass-through executor',
    )
  }
  const laneEWorkflow = laneERead('src/lib/mongo/workflow.ts')
  check(laneEWorkflow !== null, 'Lane E: workflow.ts must be readable')
  if (laneEWorkflow) {
    check(
      !/^\s*\|\s*'(tool|memory)'/m.test(laneEWorkflow),
      'Lane E M19: ghost types tool/memory must be gone from the NodeType union',
    )
  }
  const laneEPage = laneERead('src/app/workflow-builder/page.tsx')
  check(laneEPage !== null, 'Lane E: workflow-builder/page.tsx must be readable')
  if (laneEPage) {
    check(
      laneEPage.includes('{ group: "team"'),
      'Lane E M20: REGISTRY_GROUP_ORDER must include the team group',
    )
    check(
      laneEPage.includes('graphLevelRef.current.pinData') &&
        laneEPage.includes('graphLevelRef.current.variables') &&
        laneEPage.includes('graphLevelRef.current.errorWorkflowId'),
      'Lane E M13: buildWorkflowPayload must re-emit pinData/variables/errorWorkflowId',
    )
    check(
      laneEPage.includes('TeammatePickerField') &&
        laneEPage.includes('selectedRegistryDesc.name === "ask" && prop.name === "to"'),
      'Lane E M18: the Ask panel must render a teammate picker for `to`',
    )
  }

  // Lane F (step-data-access M15 follow-up): every direct chatCompletion
  // call in the supervisor, team loop, and critic/retry paths passes the
  // run's key (agentKey) — a stored-key-only run must answer at every
  // Ask/teammate step, not just at LLM nodes. Pure source check, no DB:
  // the behavioural proof lives in tests/phase3/cases/step-m15-followup.cjs.
  {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const fromCompiled = path.resolve(
      __dirname,
      '../../../../../src/lib/orchestration',
    )
    const fromCwd = path.resolve('src/lib/orchestration')
    const orchDir = fs.existsSync(fromCompiled) ? fromCompiled : fromCwd
    for (const file of ['supervisor.ts', 'teamLoop.ts', 'evaluator.ts']) {
      const src = fs.readFileSync(path.join(orchDir, file), 'utf8')
      const sites = src.split('chatCompletion({').slice(1)
      check(
        sites.length >= 1,
        `step-m15-followup: ${file} has no chatCompletion call to check`,
      )
      for (const [index, site] of sites.entries()) {
        check(
          site.slice(0, 800).includes('agentKey'),
          `step-m15-followup: ${file} chatCompletion call #${index + 1} does not pass agentKey`,
        )
      }
    }
    // The shared resolver lives in resolveTeammate.ts and the projection
    // there stays: teamAsk answers with the run's key and never reads
    // the teammate's saved key, so the projection strips nothing the
    // key path needs.
    const resolveSrc = fs.readFileSync(
      path.join(orchDir, 'resolveTeammate.ts'),
      'utf8',
    )
    check(
      resolveSrc.includes('export async function resolveRunAgentKey'),
      'step-m15-followup: the shared run-key resolver is not exported from resolveTeammate.ts',
    )
    check(
      resolveSrc.includes('projection: { userApiKey: 0 }'),
      'step-m15-followup: resolveTeammate no longer strips userApiKey from the teammate load',
    )
  }

  // ── Lane G (step-data-access optionals O1–O4) ───────────────────────
  // Pure checks for the shared graph hash (O1/O3), the generate allowlist
  // (O2), kept-node config fidelity (O3), and agent-field validation
  // (O4a). Runtime behaviour lives in tests/phase3/cases/step-optionals.cjs.
  {
    const { hashValue, runnableGraphFingerprint, compareDraftToDeployed } =
      await import('../../src/lib/workflow/graphHash')
    const { expandCompactWorkflow, GENERATE_SYSTEM_PROMPT } =
      await import('../../src/lib/workflow/generate')
    const { checkSaveFidelity, isFidelityContext } =
      await import('../../src/lib/workflow/saveFidelity')
    const { validateAgentFields } = await import('../../src/lib/agents/validation')
    const laneGGraph = (llmConfig: Record<string, unknown>): WorkflowGraph => ({
      nodes: [
        { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
        { id: 'l', name: 'AI step', type: 'llm', description: '', config: llmConfig, position: { x: 100, y: 0 } },
        { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'l' },
        { id: 'e2', source: 'l', target: 'o' },
      ],
    })
    check(
      compareDraftToDeployed(laneGGraph({ systemPrompt: 'Answer briefly.' }), laneGGraph({ systemPrompt: 'Answer briefly.' })) === 'in-sync',
      'Lane G O1: identical draft and deployed graphs are in sync',
    )
    check(
      compareDraftToDeployed(laneGGraph({ systemPrompt: 'Answer at length.' }), laneGGraph({ systemPrompt: 'Answer briefly.' })) === 'diverged',
      'Lane G O1: a config change diverges the draft from deployed',
    )
    check(
      compareDraftToDeployed(laneGGraph({ systemPrompt: 'Answer briefly.' }), null) === 'never-deployed',
      'Lane G O1: no deployed snapshot is never-deployed',
    )
    check(
      hashValue({ a: 1, b: 2 }) === hashValue({ b: 2, a: 1 }),
      'Lane G O1/O3: the config hash is key-order insensitive',
    )
    check(
      runnableGraphFingerprint(laneGGraph({ systemPrompt: 'x' })) !==
        runnableGraphFingerprint(laneGGraph({ systemPrompt: 'y' })),
      'Lane G O1: the fingerprint changes when a node config changes',
    )
    const laneGExpanded = expandCompactWorkflow({
      workflow: {
        nodes: [
          { id: 't', type: 'trigger' },
          { id: 'h', type: 'httpRequest', config: { url: 'https://api.open-meteo.com/v1/forecast', method: 'GET' } },
          { id: 'i', type: 'if', config: { expression: 'state == "yes"' } },
          { id: 'c', type: 'code', config: { code: 'return items;' } },
          { id: 'o', type: 'output' },
        ],
        edges: [['t', 'h'], ['h', 'i'], ['i', 'c'], ['c', 'o']],
      },
    })
    check(
      !('error' in laneGExpanded),
      `Lane G O2: generate must accept httpRequest/if/code: ${JSON.stringify(laneGExpanded)}`,
    )
    check(
      GENERATE_SYSTEM_PROMPT.includes('httpRequest') &&
        GENERATE_SYSTEM_PROMPT.includes('config.method') &&
        GENERATE_SYSTEM_PROMPT.includes('config.code'),
      'Lane G O2: the generate prompt must teach the registry config shapes',
    )
    check(
      checkSaveFidelity(laneGGraph({ systemPrompt: 'Answer briefly.' }), {
        prompt: 'Answer the question.',
        preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: hashValue({ systemPrompt: 'Answer briefly.' }) }],
      }) === null,
      'Lane G O3: an unchanged kept-node config warns about nothing',
    )
    const laneGWarning = checkSaveFidelity(laneGGraph({ systemPrompt: 'Answer at length, in verse.' }), {
      prompt: 'Answer the question.',
      preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: hashValue({ systemPrompt: 'Answer briefly.' }) }],
    })
    check(
      typeof laneGWarning === 'string' && laneGWarning.includes('Changed settings on pre-existing steps'),
      `Lane G O3: a rewritten kept-node config must warn: ${laneGWarning}`,
    )
    check(
      isFidelityContext({ prompt: 'Do it.', preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: 'abcdef01' }] }),
      'Lane G O3: a string configHash is a valid fidelity context',
    )
    check(
      !isFidelityContext({ prompt: 'Do it.', preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: 42 }] }),
      'Lane G O3: a non-string configHash is not a valid fidelity context',
    )
    const laneGModel = validateAgentFields({ model: 'gemini-3.5-flash-lite' })
    check(
      laneGModel.ok && laneGModel.fields.model === 'gemini-3.5-flash-lite',
      'Lane G O4a: agent-field validation must accept a model id',
    )
    check(
      !validateAgentFields({ model: 'x'.repeat(257) }).ok,
      'Lane G O4a: an over-long model id must be refused',
    )
  }

  console.log(`Phase 0 tests: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

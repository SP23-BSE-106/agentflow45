/**
 * Integration dispatch tests (MERGE-2).
 *
 * Closes the AF-011/012 NOT_TESTED item: a graph containing an
 * integration node must dispatch end to end through the item executor.
 * The merge wiring (the four NEW_EXECUTORS entries in itemExecutor.ts
 * + registerIntegrationNodeTypes() in the aggregate) is what makes the
 * `gmail` type resolve instead of failing at dispatch with an
 * unknown-type error. The Gmail call itself runs against the stub
 * transport; no real provider is called, no real key exists.
 *
 * The credential save below also exercises the merge wiring in
 * src/lib/credentials/types.ts: `googleOAuth2` must be a known type
 * there, or saveCredential refuses it.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const { __setDefaultTransportForTests, createStubTransport } = require('@/lib/integrations/transport')
const { saveCredential, loadCredentialsForNodes } = require('@/lib/credentials/store')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')

const USER_A = jwtFake.USER_A_ID

const GOOGLE_FIELDS = {
  accessToken: 'test-access-token',
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  refreshToken: 'test-refresh-token',
}

test('integrations dispatch: a graph with a Gmail node runs through the item executor', async () => {
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/messages',
      respond: () => ({
        status: 200,
        json: {
          messages: [
            { id: 'm-1', threadId: 'th-1' },
            { id: 'm-2', threadId: 'th-2' },
          ],
          nextPageToken: 'tok-1',
        },
      }),
    },
  ])
  __setDefaultTransportForTests(stub)
  try {
    const credentialId = await saveCredential(USER_A, 'googleOAuth2', 'test-google', GOOGLE_FIELDS)
    const graph = {
      nodes: [
        { id: 't1', name: 'Trigger', type: 'trigger', config: {} },
        {
          id: 'g1',
          name: 'Gmail',
          type: 'gmail',
          config: {
            operation: 'listMessages',
            parameters: { pageSize: 2 },
            credentials: { googleOAuth2: credentialId },
          },
        },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'g1' }],
    }
    const credentials = await loadCredentialsForNodes(USER_A, graph.nodes)
    const result = await executeWorkflowItems(graph, [itemFromText('hi')], { userId: USER_A, credentials })
    assert.strictEqual(result.status, 'success', `item run must succeed, got ${result.status}`)
    const gmailStep = result.nodeResults.find((step) => step.nodeId === 'g1')
    assert.ok(gmailStep, 'the Gmail step ran')
    assert.strictEqual(gmailStep.type, 'gmail')
    assert.strictEqual(gmailStep.ok, true, `Gmail step must succeed, got error: ${gmailStep.error ?? ''}`)
    assert.strictEqual(gmailStep.items.length, 1)
    assert.deepStrictEqual(
      gmailStep.items[0].json.messages.map((m) => m.id),
      ['m-1', 'm-2'],
      'the stubbed messages ride through as the step output',
    )
    assert.strictEqual(gmailStep.items[0].json.nextPageToken, 'tok-1')
    // The stub proves the provider call really happened (not a
    // pass-through): exactly one GET hit the Gmail list endpoint.
    const calls = stub.calls.filter((entry) => entry.url.includes('/messages'))
    assert.strictEqual(calls.length, 1, `expected 1 Gmail list call, got ${calls.length}`)
    assert.strictEqual(calls[0].method, 'GET')
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('integrations dispatch: an unknown node type still fails honestly at dispatch', async () => {
  const graph = {
    nodes: [
      { id: 't1', name: 'Trigger', type: 'trigger', config: {} },
      { id: 'x1', name: 'Nope', type: 'notARealNode', config: {} },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'x1' }],
  }
  const result = await executeWorkflowItems(graph, [itemFromText('hi')], { userId: USER_A })
  assert.strictEqual(result.status, 'error', 'a graph with an unknown node must fail the run')
  const bad = result.nodeResults.find((step) => step.nodeId === 'x1')
  assert.ok(bad && !bad.ok, 'the unknown node fails, it does not silently pass')
  assert.ok(
    String(bad.error ?? '').includes('not supported by the item executor'),
    `failure must name the dispatch problem, got: ${bad.error ?? ''}`,
  )
})

test('integrations dispatch (MERGE-5): a Tier-1 GitHub node runs through the item executor', async () => {
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/user/repos',
      respond: () => ({
        status: 200,
        json: [
          { id: 1, name: 'demo', full_name: 'a/demo' },
          { id: 2, name: 'demo2', full_name: 'a/demo2' },
        ],
      }),
    },
  ])
  __setDefaultTransportForTests(stub)
  try {
    // Saving as 'githubToken' also exercises the MERGE-5 mirror in
    // src/lib/credentials/types.ts: an unknown type is refused here.
    const credentialId = await saveCredential(USER_A, 'githubToken', 'test-github', { token: 'test-gh-token' })
    const graph = {
      nodes: [
        { id: 't1', name: 'Trigger', type: 'trigger', config: {} },
        {
          id: 'g1',
          name: 'GitHub',
          type: 'github',
          config: {
            operation: 'listRepos',
            parameters: { pageSize: 2 },
            credentials: { githubToken: credentialId },
          },
        },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'g1' }],
    }
    const credentials = await loadCredentialsForNodes(USER_A, graph.nodes)
    const result = await executeWorkflowItems(graph, [itemFromText('hi')], { userId: USER_A, credentials })
    assert.strictEqual(result.status, 'success', `item run must succeed, got ${result.status}`)
    const step = result.nodeResults.find((s) => s.nodeId === 'g1')
    assert.ok(step, 'the GitHub step ran')
    assert.strictEqual(step.type, 'github')
    assert.strictEqual(step.ok, true, `GitHub step must succeed, got error: ${step.error ?? ''}`)
    assert.deepStrictEqual(
      step.items[0].json.data.map((r) => r.full_name),
      ['a/demo', 'a/demo2'],
      'the stubbed repos ride through as the step output',
    )
    const calls = stub.calls.filter((entry) => entry.url.includes('/user/repos'))
    assert.strictEqual(calls.length, 1, `expected 1 GitHub list call, got ${calls.length}`)
    assert.strictEqual(calls[0].method, 'GET')
    assert.ok(calls[0].url.startsWith('https://api.github.com/user/repos'), `call must hit the GitHub API host, got ${calls[0].url}`)
    assert.ok(calls[0].url.includes('per_page=2'), `pageSize must ride as per_page, got ${calls[0].url}`)
  } finally {
    __setDefaultTransportForTests(null)
  }
})

test('integrations dispatch (MERGE-5): a Tier-2 GitLab node runs through the dynamic executor loop', async () => {
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/api/v4/projects',
      respond: () => ({
        status: 200,
        json: [
          { id: 11, name: 'proj-one' },
          { id: 12, name: 'proj-two' },
        ],
      }),
    },
  ])
  __setDefaultTransportForTests(stub)
  try {
    // 'apiToken' is a shared Tier-2 type; saving it exercises the
    // MERGE-5 mirror the same way the GitHub test does for Tier-1.
    const credentialId = await saveCredential(USER_A, 'apiToken', 'test-gitlab', { token: 'test-gitlab-token' })
    const graph = {
      nodes: [
        { id: 't1', name: 'Trigger', type: 'trigger', config: {} },
        {
          id: 'g1',
          name: 'GitLab',
          type: 'gitlab',
          config: {
            operation: 'listProjects',
            parameters: { pageSize: 2 },
            credentials: { apiToken: credentialId },
          },
        },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'g1' }],
    }
    const credentials = await loadCredentialsForNodes(USER_A, graph.nodes)
    const result = await executeWorkflowItems(graph, [itemFromText('hi')], { userId: USER_A, credentials })
    assert.strictEqual(result.status, 'success', `item run must succeed, got ${result.status}`)
    const step = result.nodeResults.find((s) => s.nodeId === 'g1')
    assert.ok(step, 'the GitLab step ran')
    assert.strictEqual(step.type, 'gitlab')
    assert.strictEqual(step.ok, true, `GitLab step must succeed, got error: ${step.error ?? ''}`)
    assert.deepStrictEqual(
      step.items[0].json.data.map((p) => p.name),
      ['proj-one', 'proj-two'],
      'the stubbed projects ride through as the step output',
    )
    const calls = stub.calls.filter((entry) => entry.url.includes('/api/v4/projects'))
    assert.strictEqual(calls.length, 1, `expected 1 GitLab list call, got ${calls.length}`)
    assert.strictEqual(calls[0].method, 'GET')
    assert.ok(calls[0].url.startsWith('https://gitlab.com/api/v4/projects'), `call must hit the GitLab API path, got ${calls[0].url}`)
    assert.strictEqual(
      calls[0].headers?.['PRIVATE-TOKEN'],
      'test-gitlab-token',
      'the token must ride in the PRIVATE-TOKEN header per the definition',
    )
  } finally {
    __setDefaultTransportForTests(null)
  }
})

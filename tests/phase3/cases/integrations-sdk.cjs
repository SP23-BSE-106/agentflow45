/**
 * Integration SDK tests (AF-011/AF-012).
 *
 * Adapter + transport + error + retry + pagination tests against a
 * STUB transport only — no real provider is ever called, no real key
 * is used. All token values below are test fixtures (test-… markers).
 * What this file does NOT prove: a real Gmail/Sheets/Drive/Slack
 * call — that needs a real account and is NOT_TESTED at this level.
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const { listIntegrations, getIntegration, registerIntegration } = require('@/lib/integrations/registry')
const { createStubTransport, withRetry, collectPages } = require('@/lib/integrations/transport')
const { IntegrationError, normalizeProviderError, normalizeTransportError } = require('@/lib/integrations/errors')
const { validateIntegrationCredentialFields } = require('@/lib/integrations/credentials')
require('@/lib/integrations') // registers the full catalog
const { gmailAdapter } = require('@/lib/integrations/adapters/gmail')
const { sheetsAdapter } = require('@/lib/integrations/adapters/sheets')
const { driveAdapter } = require('@/lib/integrations/adapters/drive')
const { slackAdapter } = require('@/lib/integrations/adapters/slack')

const GOOGLE_CREDS = {
  accessToken: 'test-access-token',
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  refreshToken: 'test-refresh-token',
}
const SLACK_CREDS = { token: 'test-xoxb-token' }
const CTX = (transport) => ({ credentials: GOOGLE_CREDS, transport, retryBaseMs: 0 })
const SLACK_CTX = (transport) => ({ credentials: SLACK_CREDS, transport, retryBaseMs: 0 })

function jsonRoute(method, pattern, status, json) {
  return { method, pattern, respond: () => ({ status, json }) }
}

// ── Registry ─────────────────────────────────────────────────────────

test('integrations SDK: registry holds the full 100-app catalog (AF-021)', () => {
  const adapters = listIntegrations()
  assert.strictEqual(adapters.length, 100)
  const ids = adapters.map((a) => a.id).sort()
  assert.strictEqual(new Set(ids).size, 100, 'adapter ids must be unique')
  // The four shipped adapters are still there, plus the eight Tier-1
  // hand-written adapters and the 88 declarative Tier-2 definitions.
  for (const id of ['gmail', 'googleDrive', 'googleSheets', 'slack']) {
    assert.ok(ids.includes(id), `shipped adapter ${id} is still registered`)
  }
  for (const id of ['github', 'notion', 'airtable', 'discord', 'telegram', 'trello', 'asana', 'hubspot']) {
    assert.ok(ids.includes(id), `Tier-1 adapter ${id} is registered`)
  }
  for (const adapter of adapters) {
    assert.ok(adapter.operations.length >= 1, `${adapter.id} needs at least one operation`)
    assert.ok(adapter.credentialType, `${adapter.id} needs a credentialType`)
    assert.ok(typeof adapter.validateCredentials === 'function')
    assert.ok(typeof adapter.execute === 'function')
  }
  assert.strictEqual(getIntegration('nope'), undefined)
})

test('integrations SDK: duplicate adapter registration throws', () => {
  assert.throws(() => registerIntegration(gmailAdapter), /already registered/)
})

test('integrations SDK: adapter operations declare input schemas and pagination flags', () => {
  const gmail = getIntegration('gmail')
  const list = gmail.operations.find((op) => op.name === 'listMessages')
  assert.strictEqual(list.paginated, true)
  assert.strictEqual(gmail.operations.find((op) => op.name === 'watch').webhook, true)
  assert.strictEqual(getIntegration('googleSheets').operations.find((op) => op.name === 'readRange').paginated, undefined)
  assert.strictEqual(getIntegration('slack').webhooks, true)
  assert.strictEqual(getIntegration('googleSheets').webhooks, false)
})

// ── Credential validation ────────────────────────────────────────────

test('integrations SDK: credential validation names the missing fields, never values', () => {
  assert.deepStrictEqual(validateIntegrationCredentialFields('googleOAuth2', {}).missing, [
    'clientId',
    'clientSecret',
    'accessToken',
  ])
  assert.strictEqual(validateIntegrationCredentialFields('googleOAuth2', GOOGLE_CREDS).ok, true)
  assert.deepStrictEqual(validateIntegrationCredentialFields('slackBotToken', {}).missing, ['token'])
  assert.strictEqual(validateIntegrationCredentialFields('slackBotToken', SLACK_CREDS).ok, true)
  assert.strictEqual(validateIntegrationCredentialFields('no-such-type', {}).ok, true)
})

// ── Error normalisation ──────────────────────────────────────────────

test('integrations SDK: HTTP statuses map to stable error codes', () => {
  assert.strictEqual(normalizeProviderError('gmail', 401).code, 'auth')
  assert.strictEqual(normalizeProviderError('gmail', 401).retryable, false)
  assert.strictEqual(normalizeProviderError('gmail', 403).code, 'auth')
  const limited = normalizeProviderError('gmail', 429)
  assert.strictEqual(limited.code, 'rate_limited')
  assert.strictEqual(limited.retryable, true)
  assert.strictEqual(normalizeProviderError('gmail', 404).code, 'not_found')
  assert.strictEqual(normalizeProviderError('gmail', 400).code, 'validation')
  assert.strictEqual(normalizeProviderError('gmail', 500).retryable, true)
  assert.strictEqual(normalizeProviderError('gmail', 500).code, 'provider')
  assert.ok(!normalizeProviderError('gmail', 500, 'x'.repeat(500)).message.includes('x'.repeat(500)))
})

test('integrations SDK: transport failures map to network/timeout codes', () => {
  assert.strictEqual(normalizeTransportError('gmail', new Error('connect ECONNREFUSED')).code, 'network')
  assert.strictEqual(normalizeTransportError('gmail', new Error('request timed out')).code, 'timeout')
  assert.strictEqual(normalizeTransportError('gmail', new Error('request timed out')).retryable, true)
})

// ── Stub transport + retry + pagination ──────────────────────────────

test('integrations SDK: stub transport records calls and 404s on unmatched routes', async () => {
  const stub = createStubTransport([jsonRoute('GET', '/known', 200, { ok: true })])
  const res = await stub({ method: 'GET', url: 'https://example.test/known' })
  assert.strictEqual(res.status, 200)
  const missed = await stub({ method: 'GET', url: 'https://example.test/unknown' })
  assert.strictEqual(missed.status, 404)
  assert.strictEqual(stub.calls.length, 2)
})

test('integrations SDK: withRetry retries a 429 twice then succeeds, and never retries a 401', async () => {
  let attempts = 0
  const flaky = async () => {
    attempts += 1
    if (attempts < 3) throw new IntegrationError('gmail', 'rate_limited', 'slow down', { retryable: true })
    return 'done'
  }
  assert.strictEqual(await withRetry(flaky, { maxRetries: 3, baseMs: 0 }), 'done')
  assert.strictEqual(attempts, 3)

  let authAttempts = 0
  await assert.rejects(
    withRetry(
      async () => {
        authAttempts += 1
        throw new IntegrationError('gmail', 'auth', 'bad token', { retryable: false })
      },
      { maxRetries: 3, baseMs: 0 },
    ),
    /bad token/,
  )
  assert.strictEqual(authAttempts, 1)
})

test('integrations SDK: collectPages follows page tokens and stops at the end', async () => {
  const pages = [{ items: [1, 2], nextPageToken: 'p2' }, { items: [3] }]
  let calls = 0
  const out = await collectPages(async (token) => {
    calls += 1
    return token === undefined ? pages[0] : pages[1]
  })
  assert.deepStrictEqual(out, [1, 2, 3])
  assert.strictEqual(calls, 2)
})

// ── Gmail (stub) ─────────────────────────────────────────────────────

function gmailStub() {
  return createStubTransport([
    { method: 'POST', pattern: '/messages/send', respond: () => ({ status: 200, json: { id: 'sent-1', threadId: 'th-1' } }) },
    { method: 'GET', pattern: /\/messages\/[A-Za-z0-9_-]+(\?|$)/, respond: () => ({ status: 200, json: { id: 'm1', threadId: 'th-1', snippet: 'hello' } }) },
    { method: 'GET', pattern: '/messages', respond: () => ({ status: 200, json: { messages: [{ id: 'm1', threadId: 'th-1' }], nextPageToken: 'tok-2', resultSizeEstimate: 2 } }) },
    { method: 'POST', pattern: '/watch', respond: () => ({ status: 200, json: { historyId: '12345', expiration: '9999999999' } }) },
  ])
}

test('integrations Gmail: list + get + send + watch through the stub', async () => {
  const stub = gmailStub()
  const listed = await gmailAdapter.execute('listMessages', { query: 'from:boss', pageSize: 10 }, CTX(stub))
  assert.strictEqual(listed.data.messages[0].id, 'm1')
  assert.strictEqual(listed.nextPageToken, 'tok-2')
  const one = await gmailAdapter.execute('getMessage', { id: 'm1' }, CTX(stub))
  assert.strictEqual(one.data.snippet, 'hello')
  const sent = await gmailAdapter.execute('sendMessage', { to: 'a@example.com', subject: 'Hello', body: 'hi there' }, CTX(stub))
  assert.strictEqual(sent.data.id, 'sent-1')
  const sendCall = stub.calls.find((call) => call.url.includes('/messages/send'))
  const raw = JSON.parse(sendCall.body).raw
  const decoded = Buffer.from(raw, 'base64url').toString('utf8')
  assert.ok(decoded.includes('To: a@example.com'))
  assert.ok(decoded.includes('Subject: Hello'))
  assert.ok(decoded.includes('hi there'))
  const watched = await gmailAdapter.execute('watch', { topicName: 'projects/test/topics/mail' }, CTX(stub))
  assert.strictEqual(watched.data.historyId, '12345')
})

test('integrations Gmail: a 401 becomes an auth error after exactly one call', async () => {
  const stub = createStubTransport([jsonRoute('GET', '/messages', 401, { error: { message: 'Invalid Credentials' } })])
  await assert.rejects(gmailAdapter.execute('listMessages', {}, CTX(stub)), (error) => error.code === 'auth')
  assert.strictEqual(stub.calls.length, 1)
})

test('integrations Gmail: a 429 is retried and then succeeds', async () => {
  let calls = 0
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/messages',
      respond: () => {
        calls += 1
        if (calls < 3) return { status: 429, json: { error: 'slow down' }, headers: { 'retry-after': '0' } }
        return { status: 200, json: { messages: [] } }
      },
    },
  ])
  const out = await gmailAdapter.execute('listMessages', {}, CTX(stub))
  assert.deepStrictEqual(out.data.messages, [])
  assert.strictEqual(calls, 3)
})

test('integrations Gmail: missing access token fails before any network call', async () => {
  const stub = gmailStub()
  await assert.rejects(
    gmailAdapter.execute('listMessages', {}, { credentials: {}, transport: stub, retryBaseMs: 0 }),
    (error) => error.code === 'auth' && error.message.includes('access token'),
  )
  assert.strictEqual(stub.calls.length, 0)
})

test('integrations Gmail: send without a recipient fails validation before any call', async () => {
  const stub = gmailStub()
  await assert.rejects(
    gmailAdapter.execute('sendMessage', { subject: 'x', body: 'y' }, CTX(stub)),
    (error) => error.code === 'validation' && error.message.includes('to'),
  )
  assert.strictEqual(stub.calls.length, 0)
  await assert.rejects(gmailAdapter.execute('no-such-op', {}, CTX(stub)), /has no operation/)
})

test('integrations Gmail: list pages collect through collectPages', async () => {
  const stub = createStubTransport([
    {
      method: 'GET',
      pattern: '/messages',
      respond: (req) => {
        const url = new URL(req.url)
        return url.searchParams.get('pageToken') === 'tok-2'
          ? { status: 200, json: { messages: [{ id: 'm2', threadId: 'th-2' }] } }
          : { status: 200, json: { messages: [{ id: 'm1', threadId: 'th-1' }], nextPageToken: 'tok-2' } }
      },
    },
  ])
  const ids = await collectPages(async (token) => {
    const page = await gmailAdapter.execute('listMessages', token ? { pageToken: token } : {}, CTX(stub))
    return { items: page.data.messages, nextPageToken: page.nextPageToken }
  })
  assert.deepStrictEqual(ids.map((m) => m.id), ['m1', 'm2'])
})

test('integrations Gmail: refresh exchanges a refresh token; revoke is best-effort', async () => {
  const stub = createStubTransport([
    { method: 'POST', pattern: 'oauth2.googleapis.com/token', respond: () => ({ status: 200, json: { access_token: 'test-fresh-token', expires_in: 3600 } }) },
    { method: 'POST', pattern: 'oauth2.googleapis.com/revoke', respond: () => ({ status: 200, json: {} }) },
  ])
  const refreshed = await gmailAdapter.refreshCredentials(GOOGLE_CREDS, { transport: stub, retryBaseMs: 0 })
  assert.strictEqual(refreshed.accessToken, 'test-fresh-token')
  assert.strictEqual(refreshed.refreshToken, 'test-refresh-token')
  assert.deepStrictEqual(await gmailAdapter.revokeCredentials(GOOGLE_CREDS, { transport: stub, retryBaseMs: 0 }), { revoked: true })
  await assert.rejects(
    gmailAdapter.refreshCredentials({ accessToken: 'test-x' }, { transport: stub, retryBaseMs: 0 }),
    (error) => error.code === 'auth' && error.message.includes('refresh token'),
  )
  const failing = createStubTransport([
    { method: 'POST', pattern: 'oauth2.googleapis.com/revoke', respond: () => ({ status: 500, json: { error: 'boom' } }) },
  ])
  assert.deepStrictEqual(await gmailAdapter.revokeCredentials(GOOGLE_CREDS, { transport: failing, retryBaseMs: 0 }), { revoked: false })
})

// ── Sheets (stub) ────────────────────────────────────────────────────

function sheetsStub() {
  return createStubTransport([
    { method: 'POST', pattern: ':append', respond: () => ({ status: 200, json: { spreadsheetId: 'ss-1', tableRange: 'Sheet1!A1:B2', updates: { updatedRows: 1 } } }) },
    { method: 'PUT', pattern: '/values/', respond: () => ({ status: 200, json: { spreadsheetId: 'ss-1', updatedRange: 'Sheet1!A1:B2', updatedRows: 1, updatedCells: 2 } }) },
    { method: 'GET', pattern: '/values/', respond: () => ({ status: 200, json: { range: 'Sheet1!A1:B2', majorDimension: 'ROWS', values: [['a', 'b'], ['c', 'd']] } }) },
    { method: 'POST', pattern: '/v4/spreadsheets', respond: () => ({ status: 200, json: { spreadsheetId: 'ss-new', spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/ss-new' } }) },
  ])
}

test('integrations Sheets: read + append + update + create through the stub', async () => {
  const stub = sheetsStub()
  const read = await sheetsAdapter.execute('readRange', { spreadsheetId: 'ss-1', range: 'Sheet1!A1:B2' }, CTX(stub))
  assert.deepStrictEqual(read.data.values, [['a', 'b'], ['c', 'd']])
  const appended = await sheetsAdapter.execute(
    'appendValues',
    { spreadsheetId: 'ss-1', range: 'Sheet1!A1:B2', values: [['e', 'f']] },
    CTX(stub),
  )
  assert.strictEqual(appended.data.updates.updatedRows, 1)
  const appendCall = stub.calls.find((call) => call.url.includes(':append'))
  assert.ok(appendCall.url.includes('valueInputOption=USER_ENTERED'))
  assert.deepStrictEqual(JSON.parse(appendCall.body).values, [['e', 'f']])
  const updated = await sheetsAdapter.execute(
    'updateValues',
    { spreadsheetId: 'ss-1', range: 'Sheet1!A1:B2', values: [['x', 'y']] },
    CTX(stub),
  )
  assert.strictEqual(updated.data.updatedCells, 2)
  const created = await sheetsAdapter.execute('createSpreadsheet', { title: 'Test Sheet' }, CTX(stub))
  assert.strictEqual(created.data.spreadsheetId, 'ss-new')
  await assert.rejects(
    sheetsAdapter.execute('readRange', { spreadsheetId: 'ss-1' }, CTX(stub)),
    (error) => error.code === 'validation' && error.message.includes('range'),
  )
})

// ── Drive (stub) ─────────────────────────────────────────────────────

function driveStub() {
  return createStubTransport([
    { method: 'POST', pattern: '/upload/drive/v3/files', respond: () => ({ status: 200, json: { id: 'f2', name: 'up.txt', mimeType: 'text/plain' } }) },
    { method: 'POST', pattern: '/drive/v3/files', respond: () => ({ status: 200, json: { id: 'f2', name: 'new.txt', mimeType: 'text/plain' } }) },
    { method: 'DELETE', pattern: '/drive/v3/files/', respond: () => ({ status: 204, headers: {}, text: '' }) },
    { method: 'GET', pattern: /\/files\/[A-Za-z0-9_-]+(\?|$)/, respond: () => ({ status: 200, json: { id: 'f1', name: 'notes.txt', mimeType: 'text/plain' } }) },
    { method: 'GET', pattern: '/drive/v3/files', respond: () => ({ status: 200, json: { files: [{ id: 'f1', name: 'notes.txt', mimeType: 'text/plain' }], nextPageToken: 'dtok' } }) },
  ])
}

test('integrations Drive: list + get + create + upload + delete through the stub', async () => {
  const stub = driveStub()
  const listed = await driveAdapter.execute('listFiles', { pageSize: 10 }, CTX(stub))
  assert.strictEqual(listed.data.files[0].name, 'notes.txt')
  assert.strictEqual(listed.nextPageToken, 'dtok')
  const one = await driveAdapter.execute('getFile', { fileId: 'f1' }, CTX(stub))
  assert.strictEqual(one.data.mimeType, 'text/plain')
  const created = await driveAdapter.execute('createFile', { name: 'new.txt', mimeType: 'text/plain' }, CTX(stub))
  assert.strictEqual(created.data.id, 'f2')
  const uploaded = await driveAdapter.execute(
    'uploadFile',
    { name: 'up.txt', mimeType: 'text/plain', content: 'hello drive' },
    CTX(stub),
  )
  assert.strictEqual(uploaded.data.id, 'f2')
  const uploadCall = stub.calls.find((call) => call.url.includes('/upload/drive/v3/files'))
  assert.ok(uploadCall.headers['Content-Type'].includes('multipart/related'))
  assert.ok(uploadCall.body.includes('up.txt'))
  assert.ok(uploadCall.body.includes('hello drive'))
  const deleted = await driveAdapter.execute('deleteFile', { fileId: 'f1' }, CTX(stub))
  assert.deepStrictEqual(deleted.data, { deleted: true, id: 'f1' })
})

// ── Slack (stub) ─────────────────────────────────────────────────────

function slackStub() {
  return createStubTransport([
    { method: 'POST', pattern: '/chat.postMessage', respond: () => ({ status: 200, json: { ok: true, ts: '123.456', channel: 'C1', message: { ts: '123.456', text: 'hi' } } }) },
    { method: 'GET', pattern: '/conversations.list', respond: () => ({ status: 200, json: { ok: true, channels: [{ id: 'C1', name: 'general' }], response_metadata: { next_cursor: 'cur2' } } }) },
    { method: 'GET', pattern: '/conversations.history', respond: () => ({ status: 200, json: { ok: true, messages: [{ ts: '1', text: 'hello' }], response_metadata: { next_cursor: '' } } }) },
    { method: 'POST', pattern: 'hooks.slack.com', respond: () => ({ status: 200, headers: {}, text: 'ok' }) },
    { method: 'POST', pattern: '/auth.revoke', respond: () => ({ status: 200, json: { ok: true } }) },
  ])
}

test('integrations Slack: post + list channels + history + webhook through the stub', async () => {
  const stub = slackStub()
  const posted = await slackAdapter.execute('postMessage', { channel: 'C1', text: 'hi' }, SLACK_CTX(stub))
  assert.strictEqual(posted.data.ts, '123.456')
  const postCall = stub.calls.find((call) => call.url.includes('/chat.postMessage'))
  assert.strictEqual(postCall.headers.Authorization, 'Bearer test-xoxb-token')
  const channels = await slackAdapter.execute('listChannels', {}, SLACK_CTX(stub))
  assert.strictEqual(channels.data.channels[0].name, 'general')
  assert.strictEqual(channels.nextPageToken, 'cur2')
  const history = await slackAdapter.execute('listMessages', { channel: 'C1' }, SLACK_CTX(stub))
  assert.strictEqual(history.data.messages[0].text, 'hello')
  assert.strictEqual(history.nextPageToken, undefined)
  const hooked = await slackAdapter.execute(
    'postWebhookMessage',
    { webhookUrl: 'https://hooks.slack.com/services/T000/B000/xxxx', text: 'hook hi' },
    SLACK_CTX(stub),
  )
  assert.strictEqual(hooked.data.ok, true)
  assert.deepStrictEqual(await slackAdapter.revokeCredentials(SLACK_CREDS, { transport: stub, retryBaseMs: 0 }), { revoked: true })
  assert.strictEqual(slackAdapter.refreshCredentials, undefined)
})

test('integrations Slack: ok:false maps to codes, and ratelimited is retried', async () => {
  const stub = createStubTransport([
    { method: 'POST', pattern: '/chat.postMessage', respond: () => ({ status: 200, json: { ok: false, error: 'channel_not_found' } }) },
  ])
  await assert.rejects(
    slackAdapter.execute('postMessage', { channel: 'C9', text: 'hi' }, SLACK_CTX(stub)),
    (error) => error.code === 'not_found',
  )
  let calls = 0
  const flaky = createStubTransport([
    {
      method: 'POST',
      pattern: '/chat.postMessage',
      respond: () => {
        calls += 1
        return calls < 2
          ? { status: 200, json: { ok: false, error: 'ratelimited' } }
          : { status: 200, json: { ok: true, ts: '9.9', channel: 'C1' } }
      },
    },
  ])
  const out = await slackAdapter.execute('postMessage', { channel: 'C1', text: 'hi' }, SLACK_CTX(flaky))
  assert.strictEqual(out.data.ts, '9.9')
  assert.strictEqual(calls, 2)
  await assert.rejects(
    slackAdapter.execute('postMessage', { channel: 'C1', text: 'hi' }, { credentials: {}, transport: stub, retryBaseMs: 0 }),
    (error) => error.code === 'auth',
  )
  await assert.rejects(
    slackAdapter.execute(
      'postWebhookMessage',
      { webhookUrl: 'https://example.test/hook', text: 'hi' },
      SLACK_CTX(stub),
    ),
    (error) => error.code === 'validation' && error.message.includes('webhookUrl'),
  )
})

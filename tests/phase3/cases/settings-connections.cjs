/**
 * Settings connections overview tests (Lane A, contract
 * HELPER-FILE-UNIFIED-CONTRACT.md §3 R1).
 *
 * Two halves, like welcome.cjs:
 * (a) Handler-direct, through the phase-3 require hook (fake DB, fake
 *     JWT, fake LLM): the overview endpoint shape, masking, the stored /
 *     env test endpoints, persistence of test results, and the
 *     key-prefix storage on POST /api/keys.
 * (b) A real production server boot (same pattern as welcome.cjs) proving
 *     the Settings page ships the overview section — the page is a client
 *     component, so its rows only exist after hydration; the shipped JS
 *     chunks carry the section copy, exactly as welcome.cjs proves the
 *     dashboard link.
 *
 * What is NOT covered here, honestly: clicking Test / Update / Remove in
 * a browser, and the guest sessionStorage row (sessionStorage lives in the
 * browser). No HTTP test can observe either, so that behaviour is
 * NOT_TESTED at this level — the gate lane proves it with a real browser.
 * Do not fake browser behaviour in this file.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const connections = require('@/app/api/settings/connections/handler')
const testKey = require('@/app/api/settings/test-key/handler')
const keysRoute = require('@/app/api/keys/handler')
const { encrypt } = require('@/lib/crypto')
const { PRESET_ORDER } = require('@/lib/llmProviders')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const NEXT_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'next')
const BUILD_ID = path.join(REPO_ROOT, '.next', 'BUILD_ID')
const PORT = process.env.AGENTFLOW_SETTINGS_TEST_PORT || '3592'
const EXTERNAL_URL = (process.env.AGENTFLOW_SETTINGS_TEST_URL || '').replace(/\/$/, '')

let serverChild = null
let serverBase = null

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Seed one stored api_keys row for user A. */
async function seedStoredKey(provider, fields) {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider,
    encryptedKey: encrypt(fields.key),
    keyPrefix: fields.key.slice(-4),
    ...(fields.model ? { model: fields.model } : {}),
    ...(fields.baseUrl ? { baseUrl: fields.baseUrl } : {}),
    ...(fields.lastTestedAt ? { lastTestedAt: fields.lastTestedAt } : {}),
    ...(fields.lastTestStatus ? { lastTestStatus: fields.lastTestStatus } : {}),
    ...(fields.lastTestError ? { lastTestError: fields.lastTestError } : {}),
    createdAt: new Date(),
  })
}

function storedRow(provider) {
  return dbFake.__dump('api_keys').find((row) => row.provider === provider)
}

/** Set provider env vars for one test; returns a restore function. */
function setEnv(vars) {
  const prev = {}
  for (const [name, value] of Object.entries(vars)) {
    prev[name] = process.env[name]
    process.env[name] = value
  }
  return () => {
    for (const [name, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('settings-connections: GET as a guest returns env-only rows, one per preset, no stored state', async () => {
  const restore = setEnv({ GOOGLE_API_KEY: 'env-marker-1234' })
  try {
    jwtFake.__setToken(null)
    const res = await connections.GET()
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.guest, true, 'guest flag must be true for a signed-out caller')
    assert.ok(Array.isArray(body.connections), 'connections must be an array')
    assert.strictEqual(body.connections.length, PRESET_ORDER.length, `expected one row per preset (${PRESET_ORDER.length}), got ${body.connections.length}`)
    const google = body.connections.find((r) => r.provider === 'google')
    assert.ok(google, 'google row missing')
    assert.deepStrictEqual(google.sources, ['env'])
    assert.strictEqual(google.status, 'Not tested yet', 'an env key that was never tested must not claim Connected')
    assert.strictEqual(google.maskedValue, null, 'an env key must never expose a value')
    assert.strictEqual(google.model, 'gemini-3.5-flash-lite', 'env row shows the preset default model')
    for (const row of body.connections) {
      if (row.provider === 'google') continue
      assert.strictEqual(row.status, 'Disconnected', `${row.provider} must be Disconnected with no key`)
      assert.deepStrictEqual(row.sources, [])
    }
    // No row anywhere carries more than a masked last-4, and the env
    // key value itself never appears in the response.
    assert.ok(!JSON.stringify(body).includes('env-marker-1234'), 'env key value leaked into the overview response')
    for (const row of body.connections) {
      assert.ok(
        row.maskedValue === null || row.maskedValue.length <= 5,
        `${row.provider} masked value is longer than a last-4: ${row.maskedValue}`,
      )
    }
  } finally {
    restore()
  }
})

test('settings-connections: GET signed-in returns stored rows with masked values and real status', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedStoredKey('openai', {
    key: 'sk-test-openai-1234',
    model: 'gpt-4o-mini',
    lastTestedAt: new Date('2026-11-23T10:00:00.000Z'),
    lastTestStatus: 'ok',
  })
  await seedStoredKey('google', {
    key: 'AIza-test-google-5678',
    lastTestStatus: 'failed',
    lastTestError: 'Incorrect API key provided.',
  })
  await seedStoredKey('huggingface', {
    key: 'hf-test-huggingface-9101',
    model: 'moonshotai/Kimi-K3:together',
  })
  const res = await connections.GET()
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.guest, false)
  const openai = body.connections.find((r) => r.provider === 'openai')
  assert.ok(openai, 'openai row missing')
  assert.deepStrictEqual(openai.sources, ['stored'])
  assert.strictEqual(openai.status, 'Connected', 'a stored key whose last test passed is Connected')
  assert.strictEqual(openai.maskedValue, '…1234', 'stored key shows last-4 only')
  assert.strictEqual(openai.model, 'gpt-4o-mini')
  assert.strictEqual(openai.lastTestedAt, '2026-11-23T10:00:00.000Z')
  assert.strictEqual(openai.lastTestStatus, 'ok')
  const google = body.connections.find((r) => r.provider === 'google')
  assert.ok(google, 'google row missing')
  assert.strictEqual(google.status, 'Invalid', 'a stored key whose last test failed with an auth error is Invalid')
  assert.strictEqual(google.maskedValue, '…5678')
  const huggingface = body.connections.find((r) => r.provider === 'huggingface')
  assert.ok(huggingface, 'Hugging Face row missing')
  assert.strictEqual(huggingface.model, 'moonshotai/Kimi-K3', 'legacy model is shown as the routable Hugging Face model')
  // The full key values never appear anywhere in the response.
  assert.ok(!JSON.stringify(body).includes('sk-test-openai-1234'), 'full stored key leaked into the overview response')
  assert.ok(!JSON.stringify(body).includes('AIza-test-google-5678'), 'full stored key leaked into the overview response')
})

test('settings-connections: GET with an invalid session is 401, never another user\'s rows', async () => {
  jwtFake.__setToken('tok-bogus')
  await seedStoredKey('openai', { key: 'sk-test-openai-1234' })
  const res = await connections.GET()
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}`)
  const body = await readJson(res)
  assert.ok(!JSON.stringify(body).includes('sk-test-openai-1234'), 'invalid session leaked stored state')
})

test('settings-connections: POST /api/keys stores the last-4 prefix and GET returns it', async () => {
  jwtFake.__setToken('tok-user-a')
  const saved = await keysRoute.POST(
    req('http://localhost:3000/api/keys', {
      body: { provider: 'groq', key: 'gsk-test-groq-9876', model: 'llama-3.3-70b-versatile' },
    }),
  )
  assert.strictEqual(saved.status, 200, JSON.stringify(await readJson(saved)))
  const row = storedRow('groq')
  assert.ok(row, 'no api_keys row stored')
  assert.strictEqual(row.keyPrefix, '9876', 'POST must store the last four characters')
  assert.ok(row.encryptedKey && row.encryptedKey !== 'gsk-test-groq-9876', 'key must be stored encrypted, never plaintext')
  assert.strictEqual(row.model, 'openai/gpt-oss-120b', 'POST must normalize a deprecated Groq model')
  const listed = await keysRoute.GET()
  const body = await readJson(listed)
  assert.strictEqual(listed.status, 200, JSON.stringify(body))
  assert.ok(body.providers.includes('groq'), 'GET must list the saved provider')
  assert.strictEqual(body.prefixes.groq, '9876', 'GET must return the stored prefix')
  assert.strictEqual(body.models.groq, 'openai/gpt-oss-120b')
  assert.ok(!JSON.stringify(body).includes('gsk-test-groq-9876'), 'full key leaked into GET /api/keys')
})

test('settings-connections: POST test-key stored passes and persists Connected', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedStoredKey('openai', { key: 'sk-test-openai-1234', model: 'gpt-4o-mini' })
  llmFake.__setOk(true)
  const res = await testKey.POST(
    req('http://localhost:3000/api/settings/test-key', {
      body: { provider: 'openai', source: 'stored' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.ok, true)
  assert.strictEqual(body.provider, 'openai')
  assert.strictEqual(body.source, 'stored')
  assert.strictEqual(body.status, 'Connected')
  // The test ran against ONLY the stored key (no env fallback).
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'test-key never called the model')
  const last = calls[calls.length - 1]
  assert.strictEqual(last.onlyAgentKey, true, 'test-key must pin the call to the tested key')
  assert.strictEqual(last.agentKey.provider, 'openai')
  assert.strictEqual(last.agentKey.key, 'sk-test-openai-1234', 'test-key must test the decrypted stored key')
  // The pass is persisted on the stored row.
  const row = storedRow('openai')
  assert.strictEqual(row.lastTestStatus, 'ok', 'passed test must persist lastTestStatus ok')
  assert.ok(row.lastTestedAt instanceof Date, 'passed test must persist lastTestedAt')
  assert.ok(!row.lastTestError, 'passed test must clear lastTestError')
  assert.ok(!JSON.stringify(body).includes('sk-test-openai-1234'), 'full key leaked into the test response')
})

test('settings-connections: POST test-key stored fails and persists the failure', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedStoredKey('google', { key: 'AIza-test-google-5678' })
  llmFake.__setOk(false)
  const res = await testKey.POST(
    req('http://localhost:3000/api/settings/test-key', {
      body: { provider: 'google', source: 'stored' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 502, JSON.stringify(body))
  assert.strictEqual(body.ok, false)
  assert.strictEqual(body.status, 'Requires Attention', 'a status-less config failure is Requires Attention')
  assert.ok(body.error, 'failed test must carry a humanised error')
  const row = storedRow('google')
  assert.strictEqual(row.lastTestStatus, 'failed', 'failed test must persist lastTestStatus failed')
  assert.ok(row.lastTestedAt instanceof Date, 'failed test must persist lastTestedAt')
  assert.strictEqual(row.lastTestError, 'API key is not configured.', 'failed test must persist the humanised error')
  assert.ok(!JSON.stringify(body).includes('AIza-test-google-5678'), 'full key leaked into the test response')
})

test('settings-connections: POST test-key env returns the result but does not persist it', async () => {
  const restore = setEnv({ AGENTFLOW_ALLOW_ENV_KEY_TEST: '1', GOOGLE_API_KEY: 'env-marker-1234' })
  try {
    jwtFake.__setToken('tok-user-a')
    const testedAt = new Date('2026-11-23T09:00:00.000Z')
    await seedStoredKey('google', {
      key: 'AIza-test-google-5678',
      lastTestedAt: testedAt,
      lastTestStatus: 'ok',
    })
    llmFake.__setOk(true)
    const res = await testKey.POST(
      req('http://localhost:3000/api/settings/test-key', {
        body: { provider: 'google', source: 'env' },
      }),
    )
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.ok, true)
    assert.strictEqual(body.source, 'env')
    assert.strictEqual(body.status, 'Connected')
    assert.ok(body.note && /not saved/i.test(body.note), 'env test must say its result is not saved')
    // The stored row is untouched: env results are returned, not persisted.
    const row = storedRow('google')
    assert.strictEqual(row.lastTestStatus, 'ok')
    assert.strictEqual(row.lastTestedAt.getTime(), testedAt.getTime(), 'env test must not rewrite the stored test record')
    assert.ok(!JSON.stringify(body).includes('env-marker-1234'), 'env key value leaked into the test response')
  } finally {
    restore()
  }
})

test('settings-connections: POST test-key rejects guests, unknown providers, bad source, missing keys', async () => {
  // Guest: sign-in is required for both sources.
  jwtFake.__setToken(null)
  const guest = await testKey.POST(
    req('http://localhost:3000/api/settings/test-key', {
      body: { provider: 'openai', source: 'stored' },
    }),
  )
  assert.strictEqual(guest.status, 401, `guest test-key must be 401, got ${guest.status}`)

  jwtFake.__setToken('tok-user-a')
  const unknown = await testKey.POST(
    req('http://localhost:3000/api/settings/test-key', {
      body: { provider: 'definitely-not-a-provider', source: 'stored' },
    }),
  )
  assert.strictEqual(unknown.status, 404, `unknown provider must be 404, got ${unknown.status}`)

  const badSource = await testKey.POST(
    req('http://localhost:3000/api/settings/test-key', {
      body: { provider: 'openai', source: 'bogus' },
    }),
  )
  assert.strictEqual(badSource.status, 400, `bad source must be 400, got ${badSource.status}`)

  const noStored = await testKey.POST(
    req('http://localhost:3000/api/settings/test-key', {
      body: { provider: 'openai', source: 'stored' },
    }),
  )
  assert.strictEqual(noStored.status, 404, `stored test with no saved key must be 404, got ${noStored.status}`)

  // Merge round: env-source testing spends the server key and is
  // gated behind the operator opt-in (gate pinned in merge-honesty);
  // with it on, a missing server key is still a plain 404.
  const restoreEnvGate = setEnv({ AGENTFLOW_ALLOW_ENV_KEY_TEST: '1' })
  try {
    const noEnv = await testKey.POST(
      req('http://localhost:3000/api/settings/test-key', {
        body: { provider: 'openai', source: 'env' },
      }),
    )
    assert.strictEqual(noEnv.status, 404, `env test with no server key must be 404, got ${noEnv.status}`)
  } finally {
    restoreEnvGate()
  }
})

// ── Real-server half: the Settings page ships the overview ─────────────

function runCommand(argv, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    const lines = []
    const collect = (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) lines.push(line)
        if (lines.length > 200) lines.shift()
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(lines)
      else reject(new Error(`${argv.join(' ')} exited ${code}\n${lines.slice(-40).join('\n')}`))
    })
  })
}

async function ensureBuild() {
  if (fs.existsSync(BUILD_ID)) return
  const tmpDir = path.join(REPO_ROOT, '.tmp-settings-build')
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    console.log('    (settings-connections) no .next build found — running `next build` first')
    await runCommand([process.execPath, NEXT_BIN, 'build'], {
      cwd: REPO_ROOT,
      env: { ...process.env, TMPDIR: tmpDir, NEXT_TELEMETRY_DISABLED: '1' },
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  assert.ok(fs.existsSync(BUILD_ID), 'next build finished but .next/BUILD_ID is still missing')
}

async function ensureServer() {
  if (serverBase) return serverBase
  if (EXTERNAL_URL) {
    serverBase = EXTERNAL_URL
    return serverBase
  }
  await ensureBuild()
  serverBase = `http://127.0.0.1:${PORT}`
  const child = spawn(process.execPath, [NEXT_BIN, 'start', '-H', '127.0.0.1', '-p', PORT], {
    cwd: REPO_ROOT,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverChild = child
  const lines = []
  const collect = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) lines.push(line)
      if (lines.length > 100) lines.shift()
    }
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const deadline = Date.now() + 120000
  for (;;) {
    try {
      const res = await fetch(`${serverBase}/dashboard/settings`, { redirect: 'manual' })
      await res.text()
      return serverBase
    } catch {
      // Server is not listening yet.
    }
    if (child.exitCode !== null) {
      throw new Error(`next start exited ${child.exitCode} before serving\n${lines.slice(-40).join('\n')}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`next start did not serve /dashboard/settings within 120s\n${lines.slice(-40).join('\n')}`)
    }
    await sleep(500)
  }
}

function stopServer() {
  if (!serverChild) return Promise.resolve()
  const child = serverChild
  serverChild = null
  return new Promise((resolve) => {
    child.once('close', () => resolve())
    child.kill('SIGTERM')
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 5000)
  })
}

async function guestGet(pathname) {
  const base = await ensureServer()
  return fetch(`${base}${pathname}`, { redirect: 'manual' })
}

test('settings-connections: Settings page ships the overview section', async () => {
  const res = await guestGet('/dashboard/settings')
  assert.strictEqual(res.status, 200, `GET /dashboard/settings returned ${res.status} (expected 200 as a guest)`)
  const contentType = res.headers.get('content-type') || ''
  assert.ok(contentType.includes('text/html'), `GET /dashboard/settings is not HTML: ${contentType}`)
  const html = await res.text()
  // The Settings page is a client component behind the dashboard layout
  // shell, so the overview rows render after hydration — prove the
  // section ships in the page's own JS, as welcome.cjs does for the
  // dashboard link.
  const chunkUrls = [...html.matchAll(/src="(\/_next\/static\/chunks\/[^"]+\.js)"/g)].map((m) => m[1])
  assert.ok(chunkUrls.length > 0, 'settings HTML references no JS chunks')
  const settingsChunks = chunkUrls.filter((url) => url.includes('settings'))
  const toCheck = settingsChunks.length > 0 ? settingsChunks : chunkUrls
  let js = ''
  for (const url of new Set(toCheck)) {
    const chunkRes = await guestGet(url)
    assert.strictEqual(chunkRes.status, 200, `chunk ${url} returned ${chunkRes.status}`)
    js += `\n${await chunkRes.text()}`
  }
  assert.ok(js.includes('Connected services'), 'settings JS never mentions the "Connected services" overview')
  assert.ok(js.includes('Not tested yet'), 'settings JS never mentions the "Not tested yet" status')
  assert.ok(js.includes('Confirm remove?'), 'settings JS has no Remove confirmation step')
  assert.ok(js.includes('/api/settings/connections'), 'settings JS never fetches the connections overview')
  assert.ok(js.includes('/api/settings/test-key'), 'settings JS never calls the test-key endpoint')
  assert.ok(js.includes('this browser only'), 'settings JS never mentions the guest browser key row')
})

test('settings-connections: stop the test server', async () => {
  await ensureServer()
  await stopServer()
  assert.ok(true)
})

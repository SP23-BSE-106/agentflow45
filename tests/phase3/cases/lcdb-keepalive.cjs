/**
 * Mongo keep-alive tests (Lane A, login-cold-db-fix contract L1).
 *
 * Proves the keep-alive against a REAL local mongod (127.0.0.1:27017)
 * and the REAL compiled-from-source `mongo.ts` / `keepAlive.ts`:
 * - with no cached client, starting the keep-alive connects nothing;
 * - once connected, the ping fires on schedule and really reaches the
 *   server (`{ ping: 1 }` answers `ok: 1`);
 * - start is idempotent, the timer is unref'd, and stop halts pings;
 * - a failed ping (closed client) only warns — no throw, no unhandled
 *   rejection — and the warning never contains the URI or any secret.
 *
 * Standalone by design: it does NOT install tests/phase3/hooks.cjs
 * (whose require hook maps '@/lib/mongo/mongo' to the in-memory fake
 * DB — the exact module under test here) and does NOT use the shared
 * harness (which resets those fakes). It runs in its own process as
 * `node tests/phase3/cases/lcdb-keepalive.cjs` after
 * `tsc -p tests/phase3/tsconfig.json`, and it is deliberately NOT
 * listed in run.cjs: the phase-3 tsconfig does not include
 * src/lib/mongo/*, so the test transpiles the two real sources itself
 * with the project's TypeScript compiler into a temp dir (rewriting
 * only the '@/lib/mongo/mongo' alias to a relative require) instead of
 * depending on compiled output that may not exist.
 *
 * Requires a local mongod on 127.0.0.1:27017. It uses only a throwaway
 * database (`agentflow-lcdb-a-proof`, overridable with
 * LCDB_MONGODB_URI) and creates no collections — the ping needs none.
 * No URI, key, or password is ever printed: the URI below is the local
 * loopback default with no credentials in it.
 */
'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const WORKTREE = path.join(__dirname, '..', '..', '..')
const MONGODB_URI =
  process.env.LCDB_MONGODB_URI || 'mongodb://127.0.0.1:27017/agentflow-lcdb-a-proof'
const MONGODB_DB = 'agentflow-lcdb-a-proof'

// The URI is read at module load, so it must be set before the real
// mongo module is required.
process.env.MONGODB_URI = MONGODB_URI
process.env.MONGODB_DB = MONGODB_DB

const cases = []

function test(name, fn) {
  cases.push({ name, fn })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Transpile the two real sources into a temp dir and require them.
 * Only the '@/lib/mongo/mongo' alias in keepAlive.ts is rewritten to
 * a relative require; nothing else in either file is touched.
 */
function loadRealModules() {
  const ts = require(path.join(WORKTREE, 'node_modules', 'typescript'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcdb-keepalive-'))
  const outputs = {}
  for (const [name, srcPath] of [
    ['mongo', path.join(WORKTREE, 'src', 'lib', 'mongo', 'mongo.ts')],
    ['keepAlive', path.join(WORKTREE, 'src', 'lib', 'mongo', 'keepAlive.ts')],
  ]) {
    const source = fs.readFileSync(srcPath, 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    })
    const js = outputText
      .replace(
        "require(\"@/lib/mongo/mongo\")",
        'require("./mongo")',
      )
      // The transpiled files live in a /tmp dir, so bare 'mongodb'
      // would not resolve — point it at the worktree's driver.
      .replace(
        'require("mongodb")',
        `require(${JSON.stringify(path.join(WORKTREE, 'node_modules', 'mongodb'))})`,
      )
    const outPath = path.join(dir, `${name}.js`)
    fs.writeFileSync(outPath, js)
    outputs[name] = outPath
  }
  const mongo = require(outputs.mongo)
  const keepAlive = require(outputs.keepAlive)
  return { mongo, keepAlive, dir }
}

let mongo
let keepAlive
let tmpDir

test('lcdb L1: starting with no cached client connects nothing', async () => {
  const timer = keepAlive.startMongoKeepAlive(50)
  assert.ok(timer, 'start must return a timer')
  try {
    await sleep(200)
    assert.strictEqual(
      mongo.getCachedClient(),
      null,
      'the keep-alive must not connect on its own — no cached client may exist',
    )
  } finally {
    keepAlive.stopMongoKeepAlive()
  }
})

test('lcdb L1: once connected, the ping fires on schedule and reaches the server', async () => {
  const { MongoClient } = require(path.join(WORKTREE, 'node_modules', 'mongodb'))
  // Honest pre-check: fail loudly if the local mongod is not there
  // instead of timing out inside getDb's 30 s server selection.
  const probe = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 2000 })
  try {
    await probe.db('admin').command({ ping: 1 })
  } catch {
    assert.fail('local mongod is not reachable at 127.0.0.1:27017 — start it before running this test')
  } finally {
    await probe.close().catch(() => null)
  }

  await mongo.getDb()
  const client = mongo.getCachedClient()
  assert.ok(client, 'getDb must leave a cached client behind')

  // Count real pings: wrap client.db so every { ping: 1 } command is
  // observed and its real server answer asserted — a counted ping is
  // a ping that actually reached mongod.
  const origDb = client.db.bind(client)
  let pings = 0
  client.db = (...args) => {
    const db = origDb(...args)
    const origCommand = db.command.bind(db)
    db.command = async (cmd, ...rest) => {
      const result = await origCommand(cmd, ...rest)
      if (cmd && cmd.ping === 1) {
        pings += 1
        assert.strictEqual(result.ok, 1, `ping must answer ok: 1, got ${JSON.stringify(result)}`)
      }
      return result
    }
    return db
  }

  const timer = keepAlive.startMongoKeepAlive(50)
  assert.ok(timer, 'start must return a timer')
  assert.strictEqual(timer.hasRef(), false, 'the timer must be unref’d so it never keeps a process alive')
  try {
    await sleep(300)
    assert.ok(pings >= 2, `expected at least 2 pings in 300 ms at a 50 ms interval, got ${pings}`)
  } finally {
    keepAlive.stopMongoKeepAlive()
  }
  const pingsAtStop = pings
  await sleep(200)
  assert.strictEqual(pings, pingsAtStop, `pings must halt after stop (was ${pingsAtStop}, now ${pings})`)

  // Keep the wrapped client.db for the failure test below.
  global.__lcdbClient = client
})

test('lcdb L1: start is idempotent and stop is safe to repeat', async () => {
  const first = keepAlive.startMongoKeepAlive(50)
  const second = keepAlive.startMongoKeepAlive(50)
  assert.strictEqual(second, first, 'a second start must return the same timer, not a new one')
  assert.strictEqual(keepAlive.isMongoKeepAliveRunning(), true, 'keep-alive must report running')
  keepAlive.stopMongoKeepAlive()
  keepAlive.stopMongoKeepAlive()
  assert.strictEqual(keepAlive.isMongoKeepAliveRunning(), false, 'keep-alive must report stopped after stop')
})

test('lcdb L1/SEC1: a failed ping only warns, never throws, and never logs the URI', async () => {
  const client = global.__lcdbClient || mongo.getCachedClient()
  assert.ok(client, 'a cached client must exist for the failure test')
  await client.close()

  const warnings = []
  const origWarn = console.warn
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
  }
  try {
    keepAlive.startMongoKeepAlive(50)
    await sleep(250)
  } finally {
    keepAlive.stopMongoKeepAlive()
    console.warn = origWarn
  }
  assert.ok(warnings.length >= 1, 'a failed ping must produce at least one warning')
  for (const line of warnings) {
    assert.ok(!line.includes('mongodb://'), `warning must not contain the URI: ${line}`)
    assert.ok(!line.includes(MONGODB_URI), `warning must not contain the URI: ${line}`)
  }
})

async function run() {
  let passed = 0
  let failed = 0
  const failures = []
  try {
    const loaded = loadRealModules()
    mongo = loaded.mongo
    keepAlive = loaded.keepAlive
    tmpDir = loaded.dir
    for (const { name, fn } of cases) {
      try {
        await fn()
        passed += 1
        console.log(`PASS ${name}`)
      } catch (error) {
        failed += 1
        failures.push({ name, error })
        console.log(`FAIL ${name}`)
        console.log(`     ${String(error && error.message ? error.message : error)}`)
      }
    }
  } finally {
    try {
      if (keepAlive) keepAlive.stopMongoKeepAlive()
    } catch {
      // Never mask the test result with cleanup errors.
    }
    try {
      const client = mongo && mongo.getCachedClient()
      if (client) await client.close().catch(() => null)
    } catch {
      // Never mask the test result with cleanup errors.
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  console.log(`\n${passed}/${passed + failed} passed`)
  if (failed > 0) {
    console.log('Failures:')
    for (const { name, error } of failures) {
      console.log(
        `- ${name}: ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n  ') : error}`,
      )
    }
    process.exitCode = 1
  }
}

if (require.main === module) {
  run()
}

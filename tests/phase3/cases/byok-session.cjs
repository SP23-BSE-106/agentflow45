/**
 * BYOK guest key: sessionStorage, not localStorage (five-gaps Item 3).
 *
 * What is covered:
 * (a) saveByokKey writes sessionStorage under `agentflow.byok.session.v1`
 *     and never writes localStorage.
 * (b) loadByokKey reads the sessionStorage entry (null when empty).
 * (c) A key saved by an older build under the legacy localStorage key
 *     `agentflow.byok.v1` is migrated once on first load — moved to
 *     sessionStorage — and the localStorage entry is deleted, so no
 *     plaintext copy is left behind. A second load changes nothing.
 *     Migration never overwrites a key already in sessionStorage, and a
 *     corrupt legacy entry is deleted instead of crashing the load.
 * (d) clearByokKey removes the key from both stores.
 * (e) maskedByokKey still shows provider + last 4 only, never the key.
 * (f) Source pins: byok.ts saves via sessionStorage under the new key,
 *     and all three UI surfaces (create, settings, workflow-builder) show
 *     the plain-words warning that the key is kept only for this tab, is
 *     cleared when the tab closes, and any script on this site could read
 *     it while the tab is open.
 *
 * These are UNIT tests through the phase-3 require hook (compiled
 * src/lib/byok, no live server, no real secrets — every key value here
 * is an obviously-fake `sk-test-…` placeholder). The harness is
 * Node-based, so `window` is stubbed in this file with two in-memory
 * stores that behave like the browser's localStorage/sessionStorage
 * (getItem returns null for a missing key; setItem stringifies). The
 * stub is installed per test and restored afterwards, exactly like the
 * motion-spring case stubs `global.window` — no jsdom, no browser.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/byok-session.cjs
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('node:fs')
const path = require('node:path')
const { test, assert, run } = require('../harness.cjs')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const SESSION_KEY = 'agentflow.byok.session.v1'
const LEGACY_KEY = 'agentflow.byok.v1'
const WARNING =
  'Your key is kept only for this tab — it is cleared when this tab closes, and ' +
  'any script on this site could read it while the tab is open.'

/** Obviously-fake test key values only — never a real provider key. */
const FAKE_KEY = {
  provider: 'openrouter',
  key: 'sk-test-byok-session-0000000000000001',
  model: 'test-model',
  baseUrl: 'https://example.test/v1',
}
const FAKE_KEY_2 = {
  provider: 'openrouter',
  key: 'sk-test-byok-session-0000000000000002',
}

/** In-memory stand-in for one browser storage area. */
function makeStore() {
  const data = new Map()
  return {
    getItem: (k) => (data.has(String(k)) ? data.get(String(k)) : null),
    setItem: (k, v) => {
      data.set(String(k), String(v))
    },
    removeItem: (k) => {
      data.delete(String(k))
    },
    clear: () => data.clear(),
    keys: () => [...data.keys()],
    has: (k) => data.has(String(k)),
  }
}

/** Fresh pair of stores plus the window stub that owns them. */
function makeBrowser() {
  const localStorage = makeStore()
  const sessionStorage = makeStore()
  return { localStorage, sessionStorage, window: { localStorage, sessionStorage } }
}

/**
 * Run `fn` with a fresh stubbed window. The byok module reads `window`
 * at call time, so it is required lazily here on first use and then
 * reused from the require cache. Restores the previous global.window
 * afterwards so no other case sees the stub.
 */
function withBrowser(fn) {
  const browser = makeBrowser()
  const prevWindow = global.window
  global.window = browser.window
  try {
    const byok = require('@/lib/byok')
    return fn(byok, browser)
  } finally {
    if (prevWindow === undefined) delete global.window
    else global.window = prevWindow
  }
}

/** Read a page source with all whitespace collapsed, for copy checks. */
function readPage(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').replace(/\s+/g, ' ')
}

// ── (a) save writes sessionStorage only ──────────────────────────────────

test('byok-session: save writes sessionStorage and never localStorage', () => {
  withBrowser((byok, { localStorage, sessionStorage }) => {
    byok.saveByokKey(FAKE_KEY)
    assert.ok(sessionStorage.has(SESSION_KEY), 'sessionStorage must hold the new key')
    assert.deepEqual(sessionStorage.keys(), [SESSION_KEY], 'sessionStorage must hold exactly the new key')
    assert.deepEqual(localStorage.keys(), [], 'localStorage must stay empty after a save')
    const stored = JSON.parse(sessionStorage.getItem(SESSION_KEY))
    assert.equal(stored.provider, 'openrouter')
    assert.equal(stored.key, FAKE_KEY.key)
    assert.equal(stored.model, 'test-model')
    assert.equal(stored.baseUrl, 'https://example.test/v1')
  })
})

// ── (b) load reads sessionStorage ─────────────────────────────────────────

test('byok-session: load reads the sessionStorage entry, null when empty', () => {
  withBrowser((byok, { sessionStorage }) => {
    assert.equal(byok.loadByokKey(), null, 'empty stores load as null')
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(FAKE_KEY_2))
    const loaded = byok.loadByokKey()
    assert.ok(loaded, 'seeded session entry must load')
    assert.equal(loaded.provider, 'openrouter')
    assert.equal(loaded.key, FAKE_KEY_2.key)
    // Loading must not move the key anywhere else.
    assert.equal(sessionStorage.getItem(SESSION_KEY) !== null, true)
  })
})

// ── (c) legacy migration, once ────────────────────────────────────────────

test('byok-session: legacy localStorage entry is migrated once, then deleted', () => {
  withBrowser((byok, { localStorage, sessionStorage }) => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(FAKE_KEY))
    assert.equal(sessionStorage.has(SESSION_KEY), false, 'session starts empty')

    const first = byok.loadByokKey()
    assert.ok(first, 'first load must return the migrated key')
    assert.equal(first.key, FAKE_KEY.key)
    assert.equal(first.model, 'test-model')
    assert.ok(sessionStorage.has(SESSION_KEY), 'migrated key must be in sessionStorage')
    assert.deepEqual(JSON.parse(sessionStorage.getItem(SESSION_KEY)).key, FAKE_KEY.key)
    assert.equal(localStorage.has(LEGACY_KEY), false, 'legacy localStorage entry must be deleted')
    assert.deepEqual(localStorage.keys(), [], 'no plaintext copy left in localStorage')

    // Second load: nothing left to migrate, key still there, still no legacy.
    const second = byok.loadByokKey()
    assert.ok(second, 'second load must still return the key')
    assert.equal(second.key, FAKE_KEY.key)
    assert.equal(localStorage.has(LEGACY_KEY), false, 'legacy entry must not come back')
    assert.deepEqual(localStorage.keys(), [], 'localStorage still empty after second load')
  })
})

test('byok-session: migration never overwrites a key already in sessionStorage', () => {
  withBrowser((byok, { localStorage, sessionStorage }) => {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(FAKE_KEY_2))
    localStorage.setItem(LEGACY_KEY, JSON.stringify(FAKE_KEY))
    const loaded = byok.loadByokKey()
    assert.ok(loaded, 'load must return a key')
    assert.equal(loaded.key, FAKE_KEY_2.key, 'the session key wins over the legacy key')
    assert.equal(localStorage.has(LEGACY_KEY), false, 'legacy entry is still deleted')
  })
})

test('byok-session: corrupt legacy entry is deleted on load, load returns null', () => {
  withBrowser((byok, { localStorage, sessionStorage }) => {
    localStorage.setItem(LEGACY_KEY, 'not-json{')
    assert.equal(byok.loadByokKey(), null, 'corrupt legacy entry cannot load')
    assert.equal(localStorage.has(LEGACY_KEY), false, 'corrupt legacy entry must be deleted')
    assert.deepEqual(localStorage.keys(), [], 'no plaintext copy left behind')
    assert.equal(sessionStorage.has(SESSION_KEY), false, 'nothing migrated from a corrupt entry')
  })
})

// ── (d) clear removes both ────────────────────────────────────────────────

test('byok-session: clear removes the key from both stores', () => {
  withBrowser((byok, { localStorage, sessionStorage }) => {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(FAKE_KEY))
    localStorage.setItem(LEGACY_KEY, JSON.stringify(FAKE_KEY))
    byok.clearByokKey()
    assert.equal(sessionStorage.has(SESSION_KEY), false, 'session entry must be gone')
    assert.equal(localStorage.has(LEGACY_KEY), false, 'legacy entry must be gone')
    assert.deepEqual(sessionStorage.keys(), [], 'sessionStorage empty after clear')
    assert.deepEqual(localStorage.keys(), [], 'localStorage empty after clear')
    assert.equal(byok.loadByokKey(), null, 'load after clear is null')
  })
})

test('byok-session: save then clear round-trips through sessionStorage only', () => {
  withBrowser((byok, { localStorage }) => {
    byok.saveByokKey(FAKE_KEY)
    assert.equal(byok.loadByokKey().key, FAKE_KEY.key, 'saved key loads back')
    byok.clearByokKey()
    assert.equal(byok.loadByokKey(), null, 'cleared key is gone')
    assert.deepEqual(localStorage.keys(), [], 'localStorage never touched by save+clear')
  })
})

// ── (e) masked display unchanged ──────────────────────────────────────────

test('byok-session: masked display still shows provider + last 4 only', () => {
  withBrowser((byok) => {
    assert.equal(byok.maskedByokKey(), null, 'nothing saved means no masked line')
    byok.saveByokKey(FAKE_KEY)
    const masked = byok.maskedByokKey()
    assert.ok(masked, 'masked line must exist once a key is saved')
    assert.ok(masked.includes('…0001'), `masked line must end with the last 4, got: ${masked}`)
    assert.ok(!masked.includes(FAKE_KEY.key), 'masked line must never contain the full key')
  })
})

// ── (f) source pins ───────────────────────────────────────────────────────

test('byok-session: source saves via sessionStorage under the new key', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/byok.ts'), 'utf8')
  assert.ok(
    src.includes(`const STORAGE_KEY = '${SESSION_KEY}'`),
    'byok.ts must define the new session key',
  )
  assert.ok(
    src.includes('window.sessionStorage.setItem(STORAGE_KEY'),
    'saveByokKey must write sessionStorage',
  )
  assert.ok(
    !src.includes('window.localStorage.setItem('),
    'byok.ts must never write localStorage',
  )
  assert.ok(
    src.includes(`const LEGACY_STORAGE_KEY = '${LEGACY_KEY}'`),
    'byok.ts must still name the legacy key for migration',
  )
})

test('byok-session: all three pages show the tab-only warning', () => {
  const pages = [
    'src/app/dashboard/agents/create/page.tsx',
    'src/app/dashboard/settings/page.tsx',
    'src/app/workflow-builder/page.tsx',
  ]
  for (const rel of pages) {
    const page = readPage(rel)
    assert.ok(
      page.includes(WARNING),
      `${rel} must show the warning: "${WARNING}"`,
    )
  }
})

if (require.main === module) {
  run()
}

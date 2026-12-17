'use strict'
/**
 * 2026-12-17 dashboard crash + Google button removal.
 * - DashboardLayout had a useEffect AFTER the `if (userLoading)` early
 *   return: hooks order changed when loading finished -> React #310 ->
 *   "Something went wrong" on /dashboard for every signed-in user.
 *   Pin: every hook call in DashboardLayout sits above that return.
 * - No visible "Continue with Google" button anywhere (Zohaib's order;
 *   backend Google auth routes untouched).
 * - Error boundaries auto-reload once on stale-chunk errors.
 */
require('../hooks.cjs')
const fs = require('fs')
const path = require('path')
const assert = require('assert')
const root = path.join(__dirname, '..', '..', '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

let passed = 0
function check(name, fn) { fn(); passed++; console.log('ok -', name) }

check('no hooks after userLoading early return in DashboardLayout', () => {
  const src = read('src/components/layout/DashboardLayout.tsx')
  const ret = src.indexOf('if (userLoading)')
  assert(ret > 0)
  const after = src.slice(ret)
  assert(!/React\.use(Effect|State|Memo|Callback|Ref)\(/.test(after),
    'hook found after conditional return')
})

check('no visible Google sign-in button', () => {
  for (const p of ['src/app/login/LoginPageContent.tsx', 'src/app/signup/page.tsx']) {
    const src = read(p)
    assert(!/Continue with Google|Sign in with Google/.test(src), p)
    assert(!src.includes('/api/auth/google/start'), p)
  }
})

check('error boundaries reload once on stale chunk', () => {
  for (const p of ['src/app/error.tsx', 'src/app/global-error.tsx']) {
    assert(read(p).includes('reloadOnceForStaleChunk(error)'), p)
  }
  const errors = read('src/lib/errors.ts')
  assert(errors.includes('isChunkLoadError') && errors.includes('ChunkLoadError'))
})

console.log(`dashboard-hooks-google-button: ${passed}/3 PASS`)

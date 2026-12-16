/**
 * Shell titles + wayfinding (Apple-fix F1, 2026-11-28).
 *
 * Fixed behaviour under test — the header used to lie on most pages:
 * - getPageTitle: every route the shell can show has a real title
 *   (C1/M2 fix). /dashboard/agents is "My Agents" and /teams is "Teams",
 *   not the old "Dashboard" fallback; short titles keep long names from
 *   crowding the phone header ("System Analytics" -> "Analytics").
 * - NAV_ITEMS carries Teams (C1 fix): the page had no sidebar entry and
 *   no search entry, so it could only be reached by typing the URL.
 * - SEARCHABLE_PAGES carries Teams too, with team keywords.
 * - Invariant: every sidebar destination has a title — no nav item falls
 *   through to the generic "Dashboard" fallback.
 * - Static pins: the shell renders the title functions (not a hard-coded
 *   string), the sidebar renders NAV_ITEMS, and globals.css carries the
 *   shared contract (44px .btn, .panel padding, 16px input floor,
 *   translucent .header-material, shipped Plex @font-face, reduced-motion
 *   cross-fades instead of the 0.01ms kill, reduced-transparency and
 *   contrast rules). The components that must not use native dialogs or
 *   disabled-without-explanation buttons are pinned by source: the agents
 *   page has no confirm()/alert() and no select-none root, the teams page
 *   has no hard-coded Tailwind grays and its Create button is enabled,
 *   the welcome Save and provider Check buttons are enabled (their empty
 *   states are refused inline instead).
 *
 * Coverage note (stated honestly): the pure title/nav tables are required
 * for real here. What this file does NOT prove: a tap on the Teams nav
 * item in a browser, the drawer spring, or the visual render — those are
 * the merge lane's live proofs (re-screenshots).
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/shell-titles.cjs
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const { test, assert, run } = require('../harness.cjs')

const {
  getPageTitle,
  getPageShortTitle,
  SEARCHABLE_PAGES,
} = require('@/components/layout/DashboardLayout')
const { NAV_ITEMS } = require('@/components/ui/Sidebar')

const REPO_ROOT = path.resolve(__dirname, '../../..')
const readSrc = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
const LAYOUT_SRC = readSrc('src/components/layout/DashboardLayout.tsx')
const SIDEBAR_SRC = readSrc('src/components/ui/Sidebar.tsx')
const GLOBALS_SRC = readSrc('src/app/globals.css')
const TEAMS_SRC = readSrc('src/app/teams/page.tsx')
const AGENTS_SRC = readSrc('src/app/dashboard/agents/page.tsx')
const WELCOME_SRC = readSrc('src/components/welcome/WelcomePageClient.tsx')
const PROVIDER_SRC = readSrc('src/components/byok/ProviderKeyField.tsx')

// ── getPageTitle: every route the shell can show ────────────────────────

test('title: dashboard is Overview, agents is My Agents', () => {
  assert.strictEqual(getPageTitle('/dashboard'), 'Overview')
  assert.strictEqual(getPageTitle('/dashboard/agents'), 'My Agents')
  assert.strictEqual(getPageTitle('/dashboard/agents/create'), 'Agent Creator')
})

test('title: teams, including a team detail route', () => {
  assert.strictEqual(getPageTitle('/teams'), 'Teams')
  assert.strictEqual(getPageTitle('/teams/abc123'), 'Teams')
})

test('title: the rest of the shell routes', () => {
  const cases = [
    ['/dashboard/rag', 'Your Files'],
    ['/dashboard/deployment', 'Make it live'],
    ['/dashboard/analytics', 'System Analytics'],
    ['/dashboard/templates', 'Ready-made agents'],
    ['/dashboard/billing', 'Billing'],
    ['/dashboard/payment', 'Payment'],
    ['/dashboard/credentials', 'Credentials'],
    ['/dashboard/orchestrate', 'Run helpers together'],
    ['/dashboard/profile', 'Profile'],
    ['/dashboard/settings', 'Settings'],
    ['/testing-sandbox', 'Testing Sandbox'],
    ['/workflow-builder', 'Workflow Builder'],
    ['/docs', 'Documentation'],
  ]
  for (const [path, title] of cases) {
    assert.strictEqual(getPageTitle(path), title, `title for ${path}`)
  }
})

test('title: short titles keep long names off the phone header', () => {
  assert.strictEqual(getPageShortTitle('/dashboard/analytics'), 'Analytics')
  assert.strictEqual(getPageShortTitle('/dashboard/templates'), 'Templates')
  assert.strictEqual(getPageShortTitle('/dashboard/orchestrate'), 'Orchestrate')
  assert.strictEqual(getPageShortTitle('/dashboard/agents'), 'Agents')
  assert.strictEqual(getPageShortTitle('/teams'), 'Teams')
})

test('title: the fallback is only for genuinely unknown routes', () => {
  assert.strictEqual(getPageTitle('/something-unknown'), 'Dashboard')
  assert.strictEqual(getPageShortTitle('/something-unknown'), 'Dashboard')
})

// ── Teams has a way in ──────────────────────────────────────────────────

test('nav: Teams is in the sidebar, right after Run helpers together', () => {
  const teams = NAV_ITEMS.filter((item) => item.href === '/teams')
  assert.strictEqual(teams.length, 1, 'exactly one Teams nav item')
  assert.strictEqual(teams[0].name, 'Teams')
  const names = NAV_ITEMS.map((item) => item.name)
  assert.ok(
    names.indexOf('Teams') === names.indexOf('Run helpers together') + 1,
    'Teams sits right after Run helpers together',
  )
})

test('title: the removed approvals route falls back to the generic title', () => {
  assert.strictEqual(getPageTitle('/dashboard/approvals'), 'Overview')
  assert.strictEqual(getPageShortTitle('/dashboard/approvals'), 'Overview')
  assert.ok(
    !NAV_ITEMS.some((item) => item.href === '/dashboard/approvals'),
    'the sidebar still links to the removed approvals route',
  )
})

test('search: Teams is in the header search index', () => {
  const teams = SEARCHABLE_PAGES.filter((page) => page.href === '/teams')
  assert.strictEqual(teams.length, 1, 'exactly one Teams search entry')
  assert.strictEqual(teams[0].title, 'Teams')
  assert.ok(
    teams[0].keywords.toLowerCase().includes('team'),
    'Teams search entry carries team keywords',
  )
})

test('nav: every sidebar destination has a real title', () => {
  for (const item of NAV_ITEMS) {
    const baseHref = item.href.split('#')[0]
    assert.notStrictEqual(
      getPageTitle(baseHref),
      'Dashboard',
      `${item.name} (${item.href}) must not fall through to the Dashboard fallback`,
    )
  }
})

test('nav: Integrations is in the sidebar, right after Deployments', () => {
  const integrations = NAV_ITEMS.filter((item) => item.href === '/dashboard/integrations')
  assert.strictEqual(integrations.length, 1, 'exactly one Integrations nav item')
  assert.strictEqual(integrations[0].name, 'Integrations')
  const names = NAV_ITEMS.map((item) => item.name)
  assert.ok(
    names.indexOf('Integrations') === names.indexOf('Deployments') + 1,
    'Integrations sits right after Deployments',
  )
})

test('search: Integrations is in the header search index', () => {
  const integrations = SEARCHABLE_PAGES.filter((page) => page.href === '/dashboard/integrations')
  assert.strictEqual(integrations.length, 1, 'exactly one Integrations search entry')
  assert.strictEqual(integrations[0].title, 'Integrations')
})

test('title: Integrations resolves to its own title, not the fallback', () => {
  assert.strictEqual(getPageTitle('/dashboard/integrations'), 'Connect an app')
  assert.strictEqual(getPageShortTitle('/dashboard/integrations'), 'Apps')
})

// ── Static pins: the shell renders the tables, not hard-coded strings ───

test('shell: layout renders the title functions and the search index', () => {
  assert.ok(
    LAYOUT_SRC.includes('getPageTitle(pathname)'),
    'header must render getPageTitle(pathname)',
  )
  assert.ok(
    LAYOUT_SRC.includes('getPageShortTitle(pathname)'),
    'header must render the short title below sm',
  )
  assert.ok(
    LAYOUT_SRC.includes('SEARCHABLE_PAGES'),
    'header search must read SEARCHABLE_PAGES',
  )
  assert.ok(
    SIDEBAR_SRC.includes('const navItems = NAV_ITEMS'),
    'sidebar must render NAV_ITEMS, not an inline list',
  )
})

// Port amendment A7 (2026-12-01): the original check pinned the Apple /
// liquid-glass contract (44px .btn floor, --s4 panel padding, 16px input
// floor, .header-material glass, Plex woff2, reduced-transparency and
// more-contrast media queries) — all UI the user explicitly excluded
// ("Everything except the UI", 2026-12-01). Only the functional
// reduced-motion fix survives the port (L10 A2: the 0.01ms rule froze
// spinners), so the check keeps exactly that assertion.
test('shell: globals.css carries the shared contract', () => {
  assert.ok(
    !GLOBALS_SRC.includes('transition-duration: 0.01ms'),
    'the 0.01ms reduced-motion kill must be gone',
  )
})

test('shell: no native dialogs, no dead buttons, no hard-coded grays', () => {
  assert.ok(!/\bconfirm\([^)]/.test(AGENTS_SRC), 'agents page must not call confirm()')
  assert.ok(!/\balert\([^)]/.test(AGENTS_SRC), 'agents page must not call alert()')
  assert.ok(
    !AGENTS_SRC.includes('select-none text-left'),
    'agents page root must not disable text selection',
  )
  for (const grey of ['text-gray-500', 'text-red-600', 'bg-gray-100', 'border-gray-400']) {
    assert.ok(!TEAMS_SRC.includes(grey), `teams page must not use ${grey}`)
  }
  assert.ok(
    !TEAMS_SRC.includes('disabled={creating || !name.trim()}'),
    'teams Create must stay enabled and validate on tap',
  )
  assert.ok(
    WELCOME_SRC.includes('setSaveError("Enter your key first.")'),
    'welcome Save must refuse an empty key inline',
  )
  assert.ok(
    !WELCOME_SRC.includes('!apiKey.trim()}'),
    'welcome Save must not be disabled on an empty key',
  )
  assert.ok(
    !PROVIDER_SRC.includes('disabled={checking || !apiKey.trim()}'),
    'Check key must stay enabled so "Enter your key first." can appear',
  )
})

if (require.main === module) {
  run()
}

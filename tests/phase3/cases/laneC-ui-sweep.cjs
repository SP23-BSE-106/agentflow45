/**
 * Lane C UI sweep regressions: silent wrong behaviour, fake success,
 * lying counts/empty states, stale state. Behaviour test for the one
 * server-side fix (role clear); source pins for client-only state
 * wiring (client components exist only after hydration). No live calls.
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const fs = require('node:fs')
const path = require('node:path')
const { test, run, assert } = require('../harness.cjs')
const { validateAgentFields } = require('@/lib/agents/validation')

const ROOT = path.resolve(__dirname, '..', '..', '..')
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('persona job can be cleared: role "" and null both clear, absent leaves alone', () => {
  assert.strictEqual(validateAgentFields({ role: '' }).fields.role, null)
  assert.strictEqual(validateAgentFields({ role: null }).fields.role, null)
  assert.ok(!('role' in validateAgentFields({}).fields))
  assert.strictEqual(validateAgentFields({ role: 'writer' }).fields.role, 'writer')
  assert.strictEqual(validateAgentFields({ role: 'nosuch' }).ok, false)
})

test('agents list does not vanish on an action error; persona save sends role always', () => {
  const page = src('src/app/dashboard/agents/page.tsx')
  assert.ok(!page.includes('{!loading && !error && agents.length > 0'))
  assert.match(page, /role: string \} = \{ systemPrompt: draft, role \}/)
  assert.match(page, /\{roleLabel\(agent\.role\)\}/)
})

test('integrations: saved-key test result survives refresh; provider race guarded', () => {
  const page = src('src/app/dashboard/integrations/page.tsx')
  assert.match(page, /openProvider\(detail\.id, true, true\)/)
  assert.match(page, /openSeqRef/)
  assert.match(page, /The app list could not be loaded/)
})

test('credentials: secrets stored exactly as typed; load failure is not "none yet"', () => {
  const page = src('src/app/dashboard/credentials/page.tsx')
  assert.match(page, /field\.secret \? raw : raw\.trim\(\)/)
  assert.match(page, /could not be loaded — refresh/)
})

test('create agent: removed file deselects, greeting saved, create-another resets', () => {
  const page = src('src/app/dashboard/agents/create/page.tsx')
  assert.match(page, /docId !== removed\?\.documentId/)
  assert.match(page, /greeting: savePersona\.greeting/)
  assert.match(page, /setSelectedDocumentIds\(\[\]\);\s*\n\s*setUploadedDocuments\(\[\]\);/)
  assert.ok(!page.includes('Settings →\n                      Credentials'))
})

test('profile: fields inside the save form; only 401 redirects to login', () => {
  const page = src('src/app/dashboard/profile/page.tsx')
  assert.match(page, /res\.status === 401\) router\.push\("\/login"\)/)
  assert.ok(!page.includes('what we may email you about'))
  const formAt = page.indexOf('<form onSubmit={handleSaveProfile}')
  const nameAt = page.indexOf('id="profile-name"')
  assert.ok(formAt > -1 && nameAt > formAt, 'name field must be inside the save form')
})

test('deployment: form probe distinguishes no-form from check-failed; no dead # link', () => {
  const page = src('src/app/dashboard/deployment/page.tsx')
  assert.match(page, /res\.status === 404/)
  assert.match(page, /formInfo === "error"/)
  assert.ok(!page.includes('href={formUrl || "#"}'))
  assert.ok(!page.includes('See runs and submissions'))
  assert.ok(!page.includes('pages it\n                    found in your files'))
})

test('dashboard/settings/analytics/rag: failed loads never render as zero/none', () => {
  assert.match(src('src/app/dashboard/page.tsx'), /loading \|\| error \? "—" : String\(agents\.length\)/)
  assert.match(src('src/app/dashboard/page.tsx'), /of search data stored/)
  const settings = src('src/app/dashboard/settings/page.tsx')
  assert.match(settings, /useState<PersonalKey\[\] \| null>\(null\)/)
  assert.match(settings, /connectionsError \? null/)
  assert.match(settings, /agentflow:density/)
  const analytics = src('src/app/dashboard/analytics/page.tsx')
  assert.match(analytics, /loadFailed/)
  assert.match(analytics, /runSummary \? String\(runSummary\.total\) : "—"/)
  const rag = src('src/app/dashboard/rag/page.tsx')
  assert.ok(!rag.includes('topK: 3'), 'test search must use the saved workspace topK')
  assert.ok(!rag.includes('alert('), 'no blocking alerts')
  assert.match(rag, /Math\.max\(0, Math\.min\(100, r\.similarity/)
})

test('hosted form/sandbox/layout: honest loading, errors and counts', () => {
  const form = src('src/app/form/[workflowId]/page.tsx')
  assert.match(form, /loadFailed/)
  assert.ok(!form.includes('This workflow has no form'))
  const sandbox = src('src/app/testing-sandbox/page.tsx')
  assert.match(sandbox, /setRecorded\(\(count\) => count \+ 1\)\n\s*setLogs/)
  assert.match(sandbox, /Connection error — your message did not reach the agent/)
  assert.ok(!sandbox.includes('Chat between agents'), 'removed chat mode must not be in the sandbox')
  const layout = src('src/components/layout/DashboardLayout.tsx')
  assert.match(layout, /setMobileNavOpen\(false\);\n\s*\}, \[pathname\]\)/)
  assert.match(layout, /\/dashboard\/credentials/)
  assert.match(layout, /No page matches/)
  assert.match(src('src/components/ui/Sidebar.tsx'), /still signed in/)
})

test('copy honesty: no invented testimonial, sources sandbox-only, counts match palette', () => {
  assert.ok(!src('src/app/login/LoginPageContent.tsx').includes('Marcus Vance'))
  const docs = src('src/app/docs/page.tsx')
  assert.ok(!docs.includes('"sources": ['))
  assert.match(docs, /clean answer only/)
  assert.match(docs, /118 kinds of step/)
  assert.match(src('src/app/page.tsx'), /CANVAS_NODE_TYPE_COUNT = 118/)
  assert.ok(!src('src/components/analytics/AnalyticsCharts.tsx').includes('Workflow size'))
  assert.ok(!src('src/app/dashboard/analytics/CostPanel.tsx').includes('costThresholdUsd to /api/analytics'))
  assert.ok(!src('src/components/templates/TemplateBrowser.tsx').includes('Settings →'))
  assert.match(src('src/components/welcome/WelcomePageClient.tsx'), /DIFFERENT provider/)
  assert.match(src('src/app/dashboard/billing/page.tsx'), /Math\.min\(figure\.used, figure\.limit\)/)
})

if (require.main === module) {
  run()
}

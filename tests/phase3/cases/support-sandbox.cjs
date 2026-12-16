/**
 * Support workflow Lane C — sandbox conversation helpers.
 *
 * Pure-helper tests for src/lib/sandbox/conversation.ts (no DB, no
 * provider, no browser). The helpers are the single place that knows
 * the sandbox's conversation rules, and the testing-sandbox page calls
 * them, so what is proven here is what the page does.
 *
 * What is covered:
 * - C1: capHistory keeps the last 10 turns, in order (D3/S6).
 * - C2: capHistory honours a smaller cap, keeps everything when the
 *   conversation is shorter, keeps nothing for a non-positive cap,
 *   and never mutates its input.
 * - C3: removeAsked drops exactly the questions already asked, keeps
 *   the rest in order, never mutates either input (S2/D2).
 * - C4: toHistoryPayload maps the page's message state to {role, text}
 *   pairs, user stays user, assistant stays assistant (D3).
 * - C5: dedupeSourceNames keeps each returned document name once, in
 *   returned order, and drops null/empty names — a name the server did
 *   not return can never appear (D5).
 *
 * What is NOT covered here, honestly: clicking a chip or opening the
 * chat in a browser, and the opening /api/execute call itself — the
 * page wires these helpers in, and the literal click-throughs are
 * NOT_TESTED by this lane (see lane-c-notes.md). The opening-call
 * response shape in this tree also predates Lane A (the route still
 * rejects an empty input), so the greeting path is coded against
 * interface 1 in coordinator-notes.md and falls back to the static
 * line until Lane A lands.
 *
 * Registration (run.cjs — NOT edited by this lane; merge step adds it):
 *   require('./cases/support-sandbox.cjs')
 * Merge step also extends tests/phase3/tsconfig.json `include` with:
 *   ../../src/lib/sandbox/conversation.ts
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const {
  capHistory,
  removeAsked,
  toHistoryPayload,
  dedupeSourceNames,
} = require('@/lib/sandbox/conversation')

function turns(count) {
  const list = []
  for (let i = 1; i <= count; i += 1) {
    list.push({ role: i % 2 === 1 ? 'user' : 'assistant', text: `turn ${i}` })
  }
  return list
}

// ── C1: capHistory keeps the last 10, in order ─────────────────────────

test('C1: capHistory keeps the last 10 turns in order', () => {
  const all = turns(12)
  const kept = capHistory(all)
  assert.strictEqual(kept.length, 10)
  assert.deepStrictEqual(
    kept.map((t) => t.text),
    ['turn 3', 'turn 4', 'turn 5', 'turn 6', 'turn 7', 'turn 8', 'turn 9', 'turn 10', 'turn 11', 'turn 12'],
  )
})

test('C1b: capHistory with the default cap keeps a 10-turn conversation whole', () => {
  const all = turns(10)
  assert.deepStrictEqual(capHistory(all), all)
  assert.notStrictEqual(capHistory(all), all, 'must return a new array, not the input')
})

// ── C2: capHistory edge cases ──────────────────────────────────────────

test('C2: capHistory honours a smaller cap', () => {
  assert.deepStrictEqual(
    capHistory(turns(5), 3).map((t) => t.text),
    ['turn 3', 'turn 4', 'turn 5'],
  )
})

test('C2b: capHistory keeps everything when the conversation is shorter than the cap', () => {
  assert.deepStrictEqual(
    capHistory(turns(2), 10).map((t) => t.text),
    ['turn 1', 'turn 2'],
  )
})

test('C2c: capHistory keeps nothing for a non-positive cap', () => {
  assert.deepStrictEqual(capHistory(turns(3), 0), [])
  assert.deepStrictEqual(capHistory(turns(3), -2), [])
})

test('C2d: capHistory never mutates its input', () => {
  const all = turns(12)
  const snapshot = all.map((t) => ({ ...t }))
  capHistory(all)
  capHistory(all, 3)
  assert.deepStrictEqual(all, snapshot)
})

// ── C3: removeAsked ────────────────────────────────────────────────────

test('C3: removeAsked drops asked questions and keeps the rest in order', () => {
  const suggestions = [
    'What is your refund policy?',
    'How long is the free trial?',
    'How do I change my plan?',
    'How do I cancel?',
  ]
  const asked = new Set(['How long is the free trial?', 'How do I cancel?'])
  assert.deepStrictEqual(removeAsked(suggestions, asked), [
    'What is your refund policy?',
    'How do I change my plan?',
  ])
})

test('C3b: removeAsked keeps everything when nothing was asked yet', () => {
  const suggestions = ['What is your refund policy?', 'How do I cancel?']
  assert.deepStrictEqual(removeAsked(suggestions, new Set()), suggestions)
})

test('C3c: removeAsked keeps nothing when every suggestion was asked', () => {
  const suggestions = ['What is your refund policy?']
  assert.deepStrictEqual(removeAsked(suggestions, new Set(suggestions)), [])
})

test('C3d: removeAsked never mutates its inputs', () => {
  const suggestions = ['What is your refund policy?', 'How do I cancel?']
  const asked = new Set(['How do I cancel?'])
  const suggestionSnapshot = [...suggestions]
  removeAsked(suggestions, asked)
  assert.deepStrictEqual(suggestions, suggestionSnapshot)
  assert.deepStrictEqual([...asked], ['How do I cancel?'])
})

// ── C4: toHistoryPayload ───────────────────────────────────────────────

test('C4: toHistoryPayload maps roles correctly', () => {
  const messages = [
    { role: 'assistant', text: 'Hello! Welcome to AgentFlow Support.' },
    { role: 'user', text: 'What is your refund policy?' },
    { role: 'assistant', text: 'Refunds are available within 30 days.' },
    { role: 'user', text: 'And how do I cancel?' },
  ]
  assert.deepStrictEqual(toHistoryPayload(messages), [
    { role: 'assistant', text: 'Hello! Welcome to AgentFlow Support.' },
    { role: 'user', text: 'What is your refund policy?' },
    { role: 'assistant', text: 'Refunds are available within 30 days.' },
    { role: 'user', text: 'And how do I cancel?' },
  ])
})

test('C4b: toHistoryPayload sends the greeting as an assistant turn, never as the user', () => {
  assert.deepStrictEqual(toHistoryPayload([{ role: 'assistant', text: 'Hello!' }]), [
    { role: 'assistant', text: 'Hello!' },
  ])
})

test('C4c: toHistoryPayload maps an unknown role to assistant and keeps the text', () => {
  assert.deepStrictEqual(toHistoryPayload([{ role: 'system', text: 'note' }]), [
    { role: 'assistant', text: 'note' },
  ])
})

test('C4d: toHistoryPayload returns an empty list for an empty conversation', () => {
  assert.deepStrictEqual(toHistoryPayload([]), [])
})

// ── C5: dedupeSourceNames ─────────────────────────────────────────────

test('C5: dedupeSourceNames dedupes preserving order', () => {
  const sources = [
    { documentName: 'Billing Policy', text: 'chunk 1' },
    { documentName: 'Refund Policy', text: 'chunk 2' },
    { documentName: 'Billing Policy', text: 'chunk 3' },
    { documentName: 'Pricing', text: 'chunk 4' },
    { documentName: 'Refund Policy', text: 'chunk 5' },
  ]
  assert.deepStrictEqual(dedupeSourceNames(sources), ['Billing Policy', 'Refund Policy', 'Pricing'])
})

test('C5b: dedupeSourceNames drops null, missing and empty names', () => {
  const sources = [
    { documentName: 'Billing Policy' },
    { documentName: null },
    { text: 'a chunk with no name' },
    { documentName: '' },
    { documentName: '   ' },
    { documentName: 'Refund Policy' },
  ]
  assert.deepStrictEqual(dedupeSourceNames(sources), ['Billing Policy', 'Refund Policy'])
})

test('C5c: dedupeSourceNames trims surrounding spaces', () => {
  assert.deepStrictEqual(
    dedupeSourceNames([{ documentName: '  Billing Policy  ' }, { documentName: 'Billing Policy' }]),
    ['Billing Policy'],
  )
})

test('C5d: dedupeSourceNames returns an empty list for no sources', () => {
  assert.deepStrictEqual(dedupeSourceNames([]), [])
  assert.deepStrictEqual(dedupeSourceNames(null), [])
  assert.deepStrictEqual(dedupeSourceNames(undefined), [])
})

test('C5e: dedupeSourceNames never invents a name from chunk text alone', () => {
  assert.deepStrictEqual(dedupeSourceNames([{ text: 'Refunds are available within 30 days.' }]), [])
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}

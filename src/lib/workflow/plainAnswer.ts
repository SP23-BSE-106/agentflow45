/**
 * Plain-words answers (Job 5).
 *
 * Two layers, as the contract fixes them:
 *
 * 1. `PLAIN_WORDS_RULE` — the one instruction every answering prompt
 *    carries (SUPPORT_ANSWER_TASK, buildLlmSystem, the maker skill).
 *    A model can ignore an instruction, so there is a second layer:
 *    `IRRELEVANT_QUESTION_RULE` (Job 9) shares the same pattern — one
 *    canonical rule worded once, carried by every answering prompt —
 *    for off-topic questions.
 *
 * 2. `scrubPlainAnswer` — a small pure deterministic scrub of the final
 *    user-facing answer text. It strips markdown artifacts the sandbox
 *    would otherwise show literally (it renders `{msg.text}` raw, with
 *    no markdown renderer): bold/emphasis markers, headings, backticks,
 *    link syntax (keeping the link text), literal `\n` / `\r` sequences,
 *    and stray list/quote markers. Citations (`Source: <document name>`)
 *    are plain words already and pass through unchanged.
 *
 * The scrub is applied ONLY to a run's final output text — the answer
 * the caller receives and the `output` field stored on the run record
 * (see executor.ts, itemExecutor.ts, runWorkflow.ts). It is never
 * applied inside an LLM call, never to classifier output, never to
 * workflow JSON, and never to stored per-step data: trace summaries,
 * step items, classifications, and suggestions keep their raw text.
 * A well-formed classifier reply (`CATEGORY: …` / `KB_NEEDED: …` /
 * `QUERY: …`) contains no markdown artifact, so the scrub is a no-op
 * on it even if it ever reached the final output.
 *
 * Pure — no DB, no keys, no logging — so it is unit-testable alone.
 */

/**
 * The canonical plain-words rule, worded once and shared by every
 * prompt site so the three places cannot drift apart.
 */
export const PLAIN_WORDS_RULE =
  'Answer in plain words, in normal sentences. No asterisks, no bold or italic markers, ' +
  'no headings, no bullet symbols, no numbered lists, no code fences, and no literal backslash-n ' +
  '— use real line breaks only where a new paragraph genuinely starts.'

/**
 * The canonical irrelevant-question rule (Job 9, I1), worded once and
 * shared the same way as PLAIN_WORDS_RULE: every answering prompt
 * carries it, so an off-topic question gets one short direct sentence
 * naming it irrelevant plus one line on what the agent does help
 * with — and nothing else. No made-up answer, no pretend
 * clarification, no answering it anyway. It is a prompt rule, not a
 * deterministic filter: "irrelevant" is a judgment call no code can
 * decide for the model. Greetings and "who are you?" are not
 * questions about the agent's job, so they are not covered by this
 * rule — the greet instruction still wins for openers.
 */
export const IRRELEVANT_QUESTION_RULE =
  'If the question is not related to what this agent does or to its documents, say so directly in plain words in one short sentence, then add one short line saying what the agent does help with, and stop. Do not answer the question, do not make up an answer, and do not ask the user to clarify it.'

/**
 * Strip markdown artifacts from a final user-facing answer, keeping
 * the words. Idempotent: scrubbing an already-clean answer changes
 * nothing, so applying it at more than one output funnel is safe.
 */
export function scrubPlainAnswer(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text
  let out = text

  // 1. Literal backslash sequences become real line breaks: a model
  // that writes `\n` as two characters gets a real newline instead.
  // `\r\n` first, so it collapses to one break rather than two.
  out = out.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '\n')

  // 2. Code fences (with an optional language tag) and inline
  // backticks: drop the markers, keep the code text.
  out = out.replace(/```[a-zA-Z0-9_+-]*\n?/g, '').replace(/`/g, '')

  // 3. Markdown links [text](url): keep the text, drop the syntax.
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')

  // 4. Headings: strip leading #s at line starts.
  out = out.replace(/^#{1,6}\s*/gm, '')

  // 5. Bold first (**x** / __x__), then emphasis (*x* / _x_). The
  // underscore form only matches when the underscores sit at word
  // boundaries, so snake_case identifiers survive it.
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1')
  out = out.replace(/__([^_]+)__/g, '$1')
  out = out.replace(/\*([^*]+)\*/g, '$1')
  out = out.replace(/(^|[\s(])_([^_]+)_([\s).,!?;:]|$)/gm, '$1$2$3')

  // 6. List, quote, and rule markers at line starts. Numbered lists
  // only match 1–2 digit markers, so a year opening a line ("2024. …")
  // is never mistaken for a list item.
  out = out.replace(/^\s*(?:[-*+•]|\d{1,2}[.)])\s+/gm, '')
  out = out.replace(/^\s*>\s?/gm, '')
  out = out.replace(/^\s*(?:---|___|\*\*\*)\s*$/gm, '')

  // 7. Any stray asterisks left (unmatched markers, escaped `\*`).
  out = out.replace(/\\\*/g, '').replace(/\*/g, '')

  // 8. Tidy whitespace: collapse horizontal runs, trim each line,
  // collapse 3+ line breaks to a paragraph break, trim the whole.
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
  out = out.replace(/\n{3,}/g, '\n\n').trim()
  return out
}

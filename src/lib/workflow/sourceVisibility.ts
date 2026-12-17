/**
 * Sources by mode (Zohaib, 2026-12-17): sources, citations and chunk
 * references are shown ONLY in the Testing Sandbox (and the owner's
 * debugging surfaces — run history, analytics, the builder's draft
 * test). Deployment mode — a published agent answering an end user
 * through /api/execute, the deployed widget/page, a webhook/form/
 * schedule trigger, or a downstream agent-to-agent answer folded into
 * a deployed reply — is clean: no Sources block, no chunk ids, no
 * document names, no retrieval trace, no inline `Source:` markers.
 *
 * Enforcement is server-side at the handler boundary, not UI hiding:
 * deployment payloads carry no source fields at all, and the answer
 * text itself is scrubbed here before it leaves. The run record the
 * owner reads back keeps everything — only the end-user payload is
 * shaped. Pure functions, no DB, so every handler shares one rule.
 */

export type SourceLike = {
  documentName?: string | null
  documentId?: string
  [key: string]: unknown
}

/** JSON keys that carry retrieval/source detail — dropped whole. */
const SOURCE_KEYS = new Set([
  'sources',
  'citations',
  'citation',
  'citationCheck',
  'grounded',
  'documentName',
  'documentId',
  'chunkIndex',
  'chunkId',
  'sourceCount',
  'knowledgeBaseId',
  'documentKey',
])

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Document names split by how they may be scrubbed from prose.
 * Distinctive names (multi-word, or carrying an extension/digit/
 * underscore/hyphen) are removed wherever they appear. A single
 * common word ("Pricing") is ordinary answer vocabulary, so blanket
 * removal would mangle prose ("our pricing is simple") — but leaving
 * it everywhere leaked the document name in citation phrasing
 * ("According to Pricing, …"). Single-word names are therefore
 * scrubbed only in citation/source contexts (see
 * scrubCommonWordNames): attribution phrases, quoted mentions, and
 * "<Name> document/file/… says" shapes.
 */
function splitNames(sources: ReadonlyArray<SourceLike>): {
  distinctive: string[]
  commonWord: string[]
} {
  const distinctive = new Set<string>()
  const commonWord = new Set<string>()
  for (const source of sources) {
    const raw = typeof source?.documentName === 'string' ? source.documentName.trim() : ''
    if (!raw) continue
    const variants = [raw]
    const noExt = raw.replace(/\.[a-z0-9]{2,5}$/i, '').trim()
    if (noExt && noExt !== raw) variants.push(noExt)
    for (const name of variants) {
      if (/\s/.test(name) || /[._\-0-9]/.test(name)) distinctive.add(name)
      else if (name.length >= 2) commonWord.add(name)
    }
  }
  const byLength = (a: string, b: string) => b.length - a.length
  return {
    distinctive: [...distinctive].sort(byLength),
    commonWord: [...commonWord].sort(byLength),
  }
}

function isDistinctiveName(name: string): boolean {
  return /\s/.test(name) || /[._\-0-9]/.test(name)
}

/**
 * Scrub a single common-word document name ONLY where the phrasing
 * cites it as a document, never where the word is ordinary prose:
 *   - attribution: "According to Pricing, …", "per Pricing", "from
 *     Pricing", "in Pricing", "based on Pricing", "as stated in …"
 *   - quoted mention: 'in "Pricing"', "the 'Pricing' file"
 *   - document noun: "the Pricing document/guide/file/policy/…"
 *   - speaking verb: "Pricing says/states/notes/shows/lists …"
 *     (capitalised name only — lowercase "pricing shows" is prose)
 * Ordinary uses ("our pricing starts at…", "pricing is simple")
 * are untouched.
 */
function scrubCommonWordName(text: string, name: string): string {
  const n = escapeRegExp(name)
  let out = text
  // Quoted mention, optionally after an attribution preposition.
  out = out.replace(
    new RegExp(`\\b(according to|as stated in|as noted in|based on|per|from|in|the)\\s+["'“”]${n}["'“”]`, 'gi'),
    '$1 our records',
  )
  out = out.replace(new RegExp(`["'“”]${n}["'“”]\\s+(document|file|guide|policy|manual|handbook|page)\\b`, 'gi'), 'our records $1')
  // Attribution phrases (case-insensitive: "according to pricing").
  out = out.replace(
    new RegExp(`\\b(according to|as stated in|as noted in|as described in|based on|per|from|in|under)\\s+(?:the\\s+)?${n}\\b`, 'gi'),
    '$1 our records',
  )
  // "<Name> document/file/…" and "the <Name> document".
  out = out.replace(
    new RegExp(`\\b(the\\s+)?${n}\\s+(document|file|guide|policy|manual|handbook|page)\\b`, 'gi'),
    (match, _the, noun: string) =>
      `${/^[A-Z]/.test(match) ? 'Our records' : 'our records'} ${noun}`,
  )
  // Speaking verb with the capitalised name as subject.
  out = out.replace(
    new RegExp(`\\b${n}\\s+(says|states|notes|shows|lists|explains|describes|mentions)\\b`, 'g'),
    (match, verb: string, offset: number, whole: string) =>
      `${offset === 0 || /[.!?]\\s$/.test(whole.slice(0, offset)) ? 'Our records' : 'our records'} ${verb}`,
  )
  return out
}

function tidy(text: string, capitalizeOpener = false): string {
  let out = text
  out = out.replace(/\(\s*\)/g, '').replace(/\[\s*\]/g, '')
  out = out.replace(/[ \t]+([.,;:!?])/g, '$1')
  out = out.replace(/([.,;:])\s*([.,;:])/g, '$1')
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
  out = out.replace(/\n{3,}/g, '\n\n').trim()
  // A marker removed from the very start can leave a lowercase opener.
  if (capitalizeOpener && /^[a-z]/.test(out)) out = out.charAt(0).toUpperCase() + out.slice(1)
  return out
}

/**
 * Strip every source marker from answer text: `Source: <name>`
 * citations (inline, parenthesised, or a trailing Sources block),
 * passage/chunk references, known document ids, and known document
 * names mentioned in prose. Ordinary prose that merely contains the
 * word "source" is untouched.
 */
export function stripSourceMarkers(
  text: string,
  sources: ReadonlyArray<SourceLike> = [],
): string {
  if (typeof text !== 'string' || text.length === 0) return text
  let out = text

  // Names the text itself cites are known document names even when
  // the caller's sources list does not carry them (a helper agent's
  // answer folded into a parent reply). They join the prose scrub
  // below, so "According to Refund Policy, … Source: Refund Policy"
  // loses the name in both places.
  const citedNames = new Set<string>()
  for (const match of text.matchAll(/\bSources?\s*:\s*([^.,;\n\])]+)/g)) {
    const name = match[1].trim().replace(/^["']|["']$/g, '').trim()
    if (name && name.length <= 120) citedNames.add(name)
  }

  // Trailing/inline Sources block: a "Sources:" heading line plus the
  // list lines under it (list markers, known names, or short
  // period-free lines), stopping at a blank line or real prose.
  const split = splitNames(sources)
  const distinctive = [
    ...new Set([...split.distinctive, ...[...citedNames].filter(isDistinctiveName)]),
  ].sort((a, b) => b.length - a.length)
  const commonWord = [
    ...new Set([
      ...split.commonWord,
      ...[...citedNames].filter((name) => !isDistinctiveName(name) && name.length >= 2),
    ]),
  ].sort((a, b) => b.length - a.length)
  const names = [...distinctive, ...commonWord]
  const lines = out.split('\n')
  const kept: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*(?:sources?|citations?|references?)\s*:\s*$/i.test(line)) {
      let j = i + 1
      while (j < lines.length) {
        const next = lines[j].trim()
        if (!next) break
        const looksLikeEntry =
          /^[-*+•\d.)\]]/.test(next) ||
          /^(?:sources?|passage|chunk)\b/i.test(next) ||
          names.some((name) => next.toLowerCase().includes(name.toLowerCase())) ||
          (next.length < 80 && !/[.!?]$/.test(next))
        if (!looksLikeEntry) break
        j += 1
      }
      i = j - 1
      continue
    }
    kept.push(line)
  }
  out = kept.join('\n')

  // Bracketed/parenthesised references: (Source: X), [Passage 2 —
  // Source: X, chunk 3], [chunk 4], [Source 2].
  out = out.replace(
    /\s*[\[(][^\])]*(?:\bsources?\s*:|\bpassage\s*\d|\bchunk\s*(?:#|no\.?)?\s*\d|\bsources?\s+\d)[^\])]*[\])]/gi,
    '',
  )
  // A whole line that is only a citation.
  out = out.replace(/^[ \t]*(?:sources?|citations?)\s*:[^\n]*$/gim, '')
  // Inline citation: "…days. Source: Refund Policy." / "Source: X, …"
  out = out.replace(/\bSources?\s*:\s*[^\n]+?(?=\.\s+[A-Z]|\.$|$)/gm, '')
  // Bare chunk/passage references left in prose.
  out = out.replace(/,?\s*\bchunk\s*(?:#|no\.?|number)?\s*\d+\b/gi, '')
  out = out.replace(/,?\s*\bpassage\s*(?:#|no\.?)?\s*\d+\b/gi, '')

  // Known document ids never reach an end user.
  for (const source of sources) {
    const id = typeof source?.documentId === 'string' ? source.documentId.trim() : ''
    if (id.length >= 8) out = out.split(id).join('')
  }
  // Known document names in prose ("According to Refund Policy, …").
  // Distinctive names go everywhere; single common-word names only in
  // citation phrasing, so ordinary prose keeps its vocabulary.
  for (const name of distinctive) {
    out = out.replace(new RegExp(escapeRegExp(name), 'gi'), 'our records')
  }
  for (const name of commonWord) {
    out = scrubCommonWordName(out, name)
  }
  out = out
    .replace(/\b[Tt]he our records\b/g, (m) => (m.startsWith('T') ? 'Our records' : 'our records'))
    .replace(/\ba our records\b/gi, 'our records')

  return tidy(out, /^\s*(?:sources?|citations?)\s*:/i.test(text))
}

/** Deep-clean a parsed JSON value: drop source keys, scrub strings. */
function cleanJsonValue(value: unknown, sources: ReadonlyArray<SourceLike>): unknown {
  if (typeof value === 'string') return stripSourceMarkers(value, sources)
  if (Array.isArray(value)) return value.map((item) => cleanJsonValue(item, sources))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SOURCE_KEYS.has(key)) continue
      out[key] = cleanJsonValue(item, sources)
    }
    return out
  }
  return value
}

/**
 * The deployment-mode answer text. A structured JSON answer keeps its
 * shape with source keys dropped and string values scrubbed; plain
 * text is marker-scrubbed. Sandbox/test answers never pass through
 * here — they keep their citations.
 */
export function deploymentAnswerText(
  text: string,
  sources: ReadonlyArray<SourceLike> = [],
): string {
  if (typeof text !== 'string' || text.length === 0) return text
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return JSON.stringify(cleanJsonValue(parsed, sources))
    } catch {
      // Not actually JSON — fall through to the text scrub.
    }
  }
  return stripSourceMarkers(text, sources)
}

/**
 * A trace step as a deployment caller may see it: no citation check,
 * no grounded flag, no evaluation feedback, no helper topology, no
 * retrieval query — and summary/error text marker-scrubbed (an
 * invented-citation summary names the document).
 */
export function sanitizeTraceStepForDeployment<T extends Record<string, unknown>>(
  step: T,
  sources: ReadonlyArray<SourceLike> = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(step)) {
    if (
      key === 'citationCheck' ||
      key === 'grounded' ||
      key === 'evaluation' ||
      key === 'askedAgent' ||
      SOURCE_KEYS.has(key)
    ) {
      continue
    }
    if (key === 'classification' && value && typeof value === 'object') {
      const { searchQuery: _dropped, ...rest } = value as Record<string, unknown>
      out[key] = rest
      continue
    }
    if ((key === 'summary' || key === 'error') && typeof value === 'string') {
      // A rag step's summary is retrieval trace ("Retrieved 3
      // grounded chunk(s)") — deployment callers get a plain line.
      out[key] =
        key === 'summary' && step.type === 'rag' && step.ok !== false
          ? 'File search finished.'
          : key === 'summary' &&
              (step.type === 'executeWorkflow' || step.type === 'ask' || 'askedAgent' in step)
            ? 'Connected agent step finished.'
            : stripSourceMarkers(value, sources)
      continue
    }
    out[key] = value
  }
  return out
}

export function sanitizeTraceForDeployment(
  trace: ReadonlyArray<Record<string, unknown>> | undefined,
  sources: ReadonlyArray<SourceLike> = [],
): Array<Record<string, unknown>> | undefined {
  if (!trace) return trace
  return trace.map((step) => sanitizeTraceStepForDeployment(step, sources))
}

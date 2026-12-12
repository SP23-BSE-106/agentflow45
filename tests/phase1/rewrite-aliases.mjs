import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * `tsc` does not rewrite the `@/` path alias the app uses (tsconfig
 * `paths`), so the compiled Phase 1 test output would fail with
 * MODULE_NOT_FOUND on every `@/lib/...` import. This step rewrites those
 * requires in the compiled files under tests/phase1/out to relative
 * paths. Source files are never touched.
 *
 * Added at the port merge (2026-12-01, repair R1): the ported
 * `src/lib/agents/validation.ts` imports `@/lib/guards` (the dedup canonical
 * home), which the Phase 1 compile pulls in. At main HEAD the compiled
 * files used relative imports only, so no rewrite was needed. Same pattern
 * as tests/phase0/rewrite-aliases.mjs, except this tsconfig's rootDir is
 * `../../src`, so compiled files land in `out/lib/...` (no `src/` segment).
 */
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'out')
const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

function* jsFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* jsFiles(full)
    else if (entry.name.endsWith('.js')) yield full
  }
}

// Specs the suite's Module._load override in test.js returns FAKES for
// (LLM stub, vector-store/embedding stubs, fake Mongo, fake schemas,
// fake permissions/budget, stubbed runWorkflow). These must NOT be
// rewritten: leaving them as `@/...` lets the loader intercept them and
// return the stub. Every other spec maps to the real compiled file, so
// rewriting it to a relative path is behaviour-identical.
const STUBBED = new Set([
  'lib/llm',
  'lib/mongo/mongo',
  'lib/workflow/runWorkflow',
  'lib/rag/embeddings',
  'lib/rag/vectorStore',
  'lib/mongo/indices',
  'lib/mongo/agent',
  'lib/mongo/workflow',
  'lib/mongo/agentTasks',
  'lib/mongo/sharedContexts',
  'lib/mongo/agentMessages',
  'lib/validation/orchestrationSchemas',
  'lib/permissions',
])

let rewritten = 0
for (const file of jsFiles(outDir)) {
  const text = fs.readFileSync(file, 'utf8')
  const next = text.replace(/require\("@\/([^"]+)"\)/g, (match, spec) => {
    if (STUBBED.has(spec)) return match
    // A spec may name a directory (e.g. @/lib/nodes/schemas -> src/lib/nodes/schemas/index.ts).
    // Blindly appending `.js` breaks those: require("../nodes/schemas.js") never falls
    // back to schemas/index.js. Resolve against the source tree first.
    const suffix = fs.existsSync(path.join(srcRoot, `${spec}.ts`))
      ? '.js'
      : fs.existsSync(path.join(srcRoot, spec, 'index.ts'))
        ? '/index.js'
        : '.js'
    const target = path.join(outDir, `${spec}${suffix}`)
    let rel = path.relative(path.dirname(file), target)
    if (!rel.startsWith('.')) rel = `./${rel}`
    rewritten += 1
    return `require("${rel}")`
  })
  if (next !== text) fs.writeFileSync(file, next)
}

console.log(`Rewrote ${rewritten} @/ require(s) in compiled Phase 1 test output.`)

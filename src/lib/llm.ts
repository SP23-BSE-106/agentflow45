/**
 * One place that knows how to reach the configured inference providers.
 *
 * The provider list used to live inline in the RAG chat handler and again in
 * the workflow generator, so changing a model meant editing two files — and
 * the public `/api/execute` endpoint had no model access at all, which is why
 * it could only answer with a canned "Workflow executed".
 *
 * Providers come from the BYOK preset registry (`./llmProviders`): one list
 * drives the UI selector AND this chain. Every preset is OpenAI-shaped
 * except Anthropic, which uses its native Messages API (`x-api-key`,
 * `anthropic-version`, `system` separate, answer at `content[0].text`).
 *
 * Keys are never logged — not on their own, not inside a request body, and
 * not as part of an endpoint URL.
 */

import { LLM_PROVIDERS, getProviderPreset, normalizeModelId, type LlmProviderPreset } from './llmProviders'
import { fetchPinnedUrl } from './ssrf'
import { isPublicHttpsUrl } from './byok'

export type InferenceEndpoint = {
  url: string
  key: string | undefined
  model: string
  name: string
  kind: 'openai' | 'anthropic'
  providerId?: string
  /** Caller-supplied base URL, only for `custom` agent-key endpoints. */
  baseUrl?: string
  /** Per-attempt timeout for this endpoint, in ms. Defaults to the chain's
   *  12s cap when unset (see PER_PROVIDER_TIMEOUT_MS). */
  timeoutMs?: number
}

export type InferenceFailure = {
  provider: string
  status?: number
  message: string
  /** Model attempted (the pin, or the endpoint's model). */
  model?: string
  /** Where the key came from: caller BYOK, agent-saved, stored, or env. */
  source?: 'caller' | 'agent' | 'stored' | 'env'
  /** Last 4 characters of the key only — never key material. */
  keyLast4?: string
}

/** Where a candidate key came from (B-M4 visibility; last-4 only, never the key). */
export type KeySource = 'caller' | 'agent' | 'stored' | 'env'

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value || undefined
}

/** First set variable wins (e.g. Moonshot tries MOONSHOT_API_KEY, then KIMI_API_KEY). */
function firstEnv(names: string[]): string | undefined {
  for (const name of names) {
    const value = readEnv(name)
    if (value) return value
  }
  return undefined
}

/** Kept model overrides for the providers that had them before the registry. */
const MODEL_ENV_VARS: Record<string, string> = {
  openrouter: 'OPENROUTER_MODEL',
  nvidia: 'NVIDIA_MODEL',
  huggingface: 'HF_MODEL',
  google: 'GOOGLE_MODEL',
}

/**
 * The chain, in registry order: OpenRouter, NVIDIA, Hugging Face, Moonshot,
 * then Google, OpenAI, Groq, Anthropic, Cohere. Moonshot is listed only when
 * a key exists (its old behaviour); the rest are listed always and the chain
 * skips keyless endpoints. `custom` has no endpoint or env key, so it never
 * appears here — it only runs through an agent key with a base URL.
 */
export function inferenceEndpoints(): InferenceEndpoint[] {
  const endpoints: InferenceEndpoint[] = []
  for (const preset of LLM_PROVIDERS) {
    if (!preset.endpoint) continue
    const key = firstEnv(preset.envVars)
    if (preset.id === 'moonshot' && !key) continue
    const modelEnv = MODEL_ENV_VARS[preset.id]
    const model = normalizeModelId((modelEnv ? readEnv(modelEnv) : undefined) || preset.defaultModel, preset.id)
    endpoints.push({
      url: preset.endpoint,
      key,
      model,
      name: `${preset.label} (${model})`,
      kind: preset.kind,
      providerId: preset.id,
      timeoutMs: preset.timeoutMs,
    })
  }
  return endpoints
}

/**
 * Token counts one provider reported for one completion (R6(b)).
 * Both fields are null when the provider reported no counts — a count
 * is never invented, guessed, or carried over from another call. The
 * run paths persist these via `recordCompletionCall`
 * (`src/lib/analytics/recordCall.ts`), which prices the call from
 * them; see `src/lib/analytics/cost.ts`.
 */
export type CompletionUsage = {
  /** Prompt/input tokens the provider reported, or null when unreported. */
  inputTokens: number | null
  /** Completion/output tokens the provider reported, or null when unreported. */
  outputTokens: number | null
}

export type CompletionResult = {
  text: string
  model: string | null
  provider: string | null
  ok: boolean
  failures?: InferenceFailure[]
  /** Token counts the answering provider reported (nulls when it reported none). Absent on failure. */
  usage?: CompletionUsage
  /** Plain-words notes when the answer came from a failover candidate
   * (an earlier configured key failed first) — substitution is surfaced,
   * never silent. Absent when the first candidate answered. */
  warnings?: string[]
}

/**
 * A caller-decrypted API key saved on an agent, tried before the shared
 * environment keys. `provider` is the agent's `llmProvider` value (a preset
 * id such as 'nvidia', 'google', 'anthropic', or 'custom', with aliases
 * 'gemini', 'hf', 'kimi' resolved by the registry). `model` overrides the
 * preset's default model and `baseUrl` is required for 'custom'. Only
 * providers this file knows how to reach can use a stored key; anything else
 * is reported as a failure and the environment providers are tried instead.
 * The plaintext key is never stored or logged — it lives only in this call.
 */
export type AgentKey = {
  provider: string
  key: string
  model?: string
  baseUrl?: string
  /** Where this key came from (set by the run-key resolver; 'env' is never set here). */
  source?: KeySource
}

/** Last 4 characters of a key — the only part of a key that may ever appear in a trace, log, or response. */
export function agentKeyLast4(key: AgentKey): string {
  return key.key.slice(-4)
}

/**
 * Identity of a candidate inside one run's dead-key set (D-F4): provider
 * id + last 4. 401/403/402 outcomes add the candidate under this id; the
 * set is run-scoped and in-memory only — never persisted, never used to
 * disable or delete a stored key.
 */
export function deadKeyId(key: AgentKey): string {
  // Dedupe/dead-mark by a hash of the FULL key, not provider+last4:
  // two different keys for one provider that happen to share their
  // last 4 characters must not be treated as the same key (one dead
  // key would silently disable the other). cyrb53 — the hash is an
  // in-memory identity only, never persisted or shown.
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  const material = key.key ?? ''
  for (let i = 0; i < material.length; i++) {
    const ch = material.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const hash = (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
  return `${key.provider.trim().toLowerCase()}:${hash}`
}

/**
 * Fallback for stored provider strings that are not exact preset ids
 * (e.g. a legacy free-text value): match the first preset id contained in
 * the string, in registry order so 'openrouter' wins over 'openai'.
 */
function findPresetBySubstring(provider: string): LlmProviderPreset | null {
  for (const preset of LLM_PROVIDERS) {
    if (provider.includes(preset.id)) return preset
  }
  return null
}

/** The endpoint a stored agent key talks to, or null when unknown. */
export function endpointForAgentKey(agentKey: AgentKey): InferenceEndpoint | null {
  const provider = agentKey.provider.trim().toLowerCase()
  const preset = getProviderPreset(provider) ?? findPresetBySubstring(provider)
  if (!preset) return null

  if (preset.id === 'custom') {
    // A custom key with no base URL has nowhere to send the request.
    const baseUrl = agentKey.baseUrl?.trim().replace(/\/+$/, '')
    // Lane D: a custom base URL is fetched server-side with the key
    // attached — a private/local target is SSRF, refused at build time
    // (the fetch below is additionally DNS-pinned).
    if (!baseUrl || !isPublicHttpsUrl(baseUrl)) return null
    const model = agentKey.model?.trim() || ''
    return {
      url: `${baseUrl}/chat/completions`,
      key: agentKey.key,
      model,
      name: model ? `${preset.label} (${model})` : preset.label,
      kind: 'openai',
      providerId: preset.id,
      baseUrl,
    }
  }

  const model = normalizeModelId(agentKey.model?.trim() || preset.defaultModel, preset.id)
  return {
    url: preset.endpoint,
    key: agentKey.key,
    model,
    name: `${preset.label} (${model})`,
    kind: preset.kind,
    providerId: preset.id,
    timeoutMs: preset.timeoutMs,
  }
}

/**
 * Whether a caller/agent key can serve a pinned model (M4). The key's own
 * model matching is the easy case; the other true cases are why a stored
 * key must not be skipped on a model mismatch:
 * - the key carries no model (a Custom key with no saved model) — the pin
 *   is the model to try, and the attempt uses it;
 * - the key's provider owns the pinned model in the registry — a stored
 *   key's model is only its default, and the same provider key can call
 *   any of that provider's models;
 * - the provider is Custom — any model id is plausible on a custom
 *   endpoint, and the attempt uses the pin.
 * A key for a provider that does not own the pin cannot serve it.
 */
export function agentEndpointCanServeModel(
  agentKey: AgentKey,
  agentEndpoint: InferenceEndpoint | null,
  model?: string,
): boolean {
  if (!model?.trim()) return true
  if (!agentEndpoint) return false
  const provider = agentKey.provider.trim().toLowerCase()
  const preset = getProviderPreset(provider) ?? findPresetBySubstring(provider)
  const pin = normalizeModelId(model, preset?.id)
  if (agentEndpoint.model === pin) return true
  if (!agentEndpoint.model) return true
  if (!preset) return false
  if (preset.id === 'custom') return true
  return preset.models.includes(pin) || preset.defaultModel === pin
}
/**
 * Overall deadline for one chatCompletion call, across all providers.
 * Routes that call this live inside a 60s serverless budget, so the whole
 * chain must finish well inside it — 48s leaves room for the caller to write
 * its response. Per-provider attempts are capped at 12s each, except a
 * preset's own timeoutMs (NVIDIA: 30s — Kimi K3.1 Pro is a reasoning model
 * and warm calls take ~7-15s); the 48s deadline still caps the whole chain.
 */
export const CHAIN_DEADLINE_MS = 48_000
export const PER_PROVIDER_TIMEOUT_MS = 12_000

/**
 * Max non-env candidates tried per call (D-F5): the ordered agent-key
 * list is capped at 5 before the walk, then the env chain follows as
 * today. Five, not three: generation now walks the page-typed key plus
 * every saved Settings key, and a cap of 3 could cut off the one
 * working key behind dead ones. The 48 s chain deadline still binds
 * the whole walk, so the cap cannot stretch a call past its budget.
 */
export const MAX_NON_ENV_CANDIDATES = 5

type BuiltRequest = {
  headers: Record<string, string>
  body: string
}

/** Headers + body for one attempt, shaped by the endpoint's kind. */
function buildRequest(
  endpoint: InferenceEndpoint,
  attemptModel: string,
  system: string,
  prompt: string,
  maxTokens: number,
  temperature: number,
  jsonMode: boolean,
): BuiltRequest {
  if (endpoint.kind === 'anthropic') {
    // K1 (kill-invalid-payload): Anthropic's native Messages API has no
    // `response_format` / JSON-mode field — structured output there needs
    // tool-use with an input schema, a different mechanism from the
    // OpenAI shape. Left untouched: the request is sent exactly as
    // today and the lenient parser (K2) handles the reply.
    return {
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': endpoint.key ?? '',
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: attemptModel,
        system,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature,
      }),
    }
  }
  return {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${endpoint.key}`,
      Accept: 'application/json',
      ...(endpoint.url.includes('openrouter.ai')
        ? {
            'HTTP-Referer': readEnv('OPENROUTER_SITE_URL') || 'http://localhost:3000',
            'X-Title': readEnv('OPENROUTER_SITE_NAME') || 'AgentFlow',
          }
        : {}),
    },
    body: JSON.stringify({
      model: attemptModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens,
      temperature,
      top_p: 0.95,
      stream: false,
      // K1 (kill-invalid-payload): JSON-mode for every OpenAI-shaped
      // endpoint. That includes Google Gemini — this chain reaches it
      // through its OpenAI-compatible endpoint
      // (generativelanguage.googleapis.com/v1beta/openai/...), so the
      // OpenAI `response_format` field is the documented mechanism
      // there; the native Gemini `generationConfig.responseMimeType`
      // belongs to the native endpoint this chain does not call.
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    }),
  }
}

/** The answer text out of a provider's JSON, or null when there is none. */
function extractText(endpoint: InferenceEndpoint, data: unknown): string | null {
  if (endpoint.kind === 'anthropic') {
    const content = (data as { content?: unknown })?.content
    const blocks = Array.isArray(content) ? content : []
    const textBlock = blocks.find(
      (block): block is { type: 'text'; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    return textBlock?.text ?? null
  }
  const text = (data as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]
    ?.message?.content
  return typeof text === 'string' ? text : null
}

/**
 * Token counts a provider reported for one call (R6(b)). The shapes
 * differ by API, so all three documented shapes are read — only what
 * the provider actually reported, never an invented count:
 * - OpenAI-compatible `usage`: `{ prompt_tokens, completion_tokens }`
 *   (this is also what Google's OpenAI-compatible endpoint returns).
 * - Anthropic native `usage`: `{ input_tokens, output_tokens }`.
 * - Gemini native `usageMetadata`: `{ promptTokenCount,
 *   candidatesTokenCount }` (the native endpoint this chain does not
 *   call today, read defensively in case a provider returns it).
 * A count is a real finite number of 0 or more; anything else —
 * missing, a string, negative, NaN — reads as null, never 0.
 */
export function extractUsage(data: unknown): CompletionUsage {
  const countOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
  const body = (data ?? {}) as {
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown }
    usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown }
  }
  const usage = body.usage
  const meta = body.usageMetadata
  return {
    inputTokens:
      countOrNull(usage?.prompt_tokens) ??
      countOrNull(usage?.input_tokens) ??
      countOrNull(meta?.promptTokenCount),
    outputTokens:
      countOrNull(usage?.completion_tokens) ??
      countOrNull(usage?.output_tokens) ??
      countOrNull(meta?.candidatesTokenCount),
  }
}

/**
 * A provider's rejection, readably. OpenRouter returns error as an OBJECT
 * {message, code}; taking it verbatim stringified the failure as
 * "[object Object]" and hid the real reason (e.g. a 402 for exhausted
 * credits). Anthropic errors are {error:{type, message}} — the same object
 * shape, so the same parse takes the message string.
 */
export function parseErrorMessage(body: string, response: { status: number; statusText?: string }): string {
  let message = body.slice(0, 300).replace(/\s+/g, ' ').trim()
  try {
    const parsed = JSON.parse(body) as
      | {
          error?: string | { message?: string; code?: string }
          message?: string
          detail?: string
        }
      | Array<{
          error?: string | { message?: string; code?: string }
          message?: string
          detail?: string
        }>
    // Some providers (Google's OpenAI-compatible endpoint) wrap the error
    // in a one-element array; without this the raw "[{...}]" blob leaks
    // through to the user as the failure message.
    const first = Array.isArray(parsed) ? parsed[0] : parsed
    const errText = typeof first?.error === 'object' ? first.error?.message : first?.error
    message = errText || first?.message || first?.detail || message
  } catch {
    // Keep the bounded response text for non-JSON provider errors.
  }
  return message || response.statusText || 'Provider rejected the request.'
}

/**
 * Strip the attempted key value out of a provider message (FFU SEC1):
 * some providers echo the submitted key in their rejection body
 * (OpenAI's 401 reads "Incorrect API key provided: sk-..."), and the
 * recorded failure message is returned in run traces and persisted as
 * lastTestError — places where only the last 4 may ever appear. The
 * last-4 itself is never scrubbed (it is the allowed identifier).
 */
function scrubKeyFromMessage(message: string, key: string | undefined): string {
  if (!key) return message
  return message.split(key).join('[redacted]')
}

/**
 * What a provider says it can still afford, read from its own rejection.
 * OpenRouter 402s a nearly-empty key with "You requested up to 1200 tokens,
 * but can only afford 1042." — the number is the token budget the key can
 * still cover. Returns null when the message carries no such number, so
 * callers never guess a budget.
 */
export function parseAffordableTokens(message: string): number | null {
  const match = /can only afford[^0-9]*([0-9][0-9,]*)/i.exec(message)
  if (!match) return null
  const value = Number(match[1].replace(/,/g, ''))
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * True when a provider's rejection names an invalid API key. Google
 * reports a dead key as 400, not 401 — two shapes, both seen live:
 * the native endpoint's "API key not valid. Please pass a valid API
 * key." and the OpenAI-compatible endpoint's bare "Please pass a
 * valid API key." (the endpoint the app actually calls). So a bare
 * "400 is fail-fast" rule would never fail over for the app's default
 * provider. A 400 that names the key is a dead key (fail over, mark
 * dead); any other 400 (bad model, bad parameters, content filter)
 * stays fail-fast. The match needs BOTH halves, so "Invalid model"
 * and "max_tokens must be…" never qualify.
 */
function isKeyInvalidMessage(message: string): boolean {
  const lower = message.toLowerCase()
  if (!/api[ _-]?key/.test(lower)) return false
  return /not valid|invalid|incorrect|unauthori[sz]ed|unauthenticated|bad key|wrong key|please pass a valid api[ _-]?key/.test(lower)
}

type AttemptOutcome =
  | { outcome: 'ok'; text: string; model: string; usage: CompletionUsage }
  | { outcome: 'fail'; status?: number; keyInvalid?: boolean }
  | { outcome: 'failFast'; status?: number }

/**
 * One endpoint's attempt, with its own transient retry (B-M2/B-M3):
 * a 402 with an affordable-token count gets ONE retry at the smaller
 * budget; a 503 or a timeout gets ONE retry (shared flag, per candidate
 * — a new candidate gets a fresh retry, never the previous candidate's
 * spent one). Every failure is recorded on `failures` with provider,
 * status, model, source, and key last-4. A 400 is fail-fast (the request
 * itself is wrong — every key would reproduce it) EXCEPT a 400 that
 * names an invalid API key (Google reports dead keys as 400), which
 * fails over like a 401 and marks the key dead for the run. A hit chain
 * deadline ends the walk at once.
 */
async function attemptEndpoint(
  endpoint: InferenceEndpoint,
  args: {
    system: string
    prompt: string
    maxTokens: number
    temperature: number
    timeoutMs: number
    model?: string
    retryTimeouts: boolean
    deadline: number
    failures: InferenceFailure[]
    source: KeySource
    keyLast4?: string
    /** K1: ask the provider for a JSON object (OpenAI-shaped only). */
    jsonMode: boolean
  },
): Promise<AttemptOutcome> {
  const { system, prompt, maxTokens, temperature, timeoutMs, model, retryTimeouts, deadline, failures, source, keyLast4, jsonMode } = args
  if (!endpoint.key) {
    failures.push({ provider: endpoint.name, message: 'API key is not configured.', source, keyLast4 })
    return { outcome: 'fail' }
  }
  const attemptModel = normalizeModelId(model?.trim() ? model.trim() : endpoint.model, endpoint.providerId)
  let attemptTokens = maxTokens
  let retriedForBudget = false
  let retriedTransient = false
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      failures.push({ provider: 'chain', message: `Inference deadline of ${CHAIN_DEADLINE_MS / 1000}s exceeded before all providers were tried.`, model: attemptModel, source })
      return { outcome: 'failFast' }
    }
    // One attempt never runs past the chain deadline. The cap is the
    // larger of the caller's timeoutMs and the endpoint's own timeoutMs
    // (a preset floor — NVIDIA's 30s, because Kimi K3.1 Pro reasons
    // before answering and warm calls take ~7-15s). The caller's 12s
    // default must not clamp a preset that needs longer.
    const attemptTimeoutMs = Math.max(1, Math.min(Math.max(timeoutMs, endpoint.timeoutMs ?? PER_PROVIDER_TIMEOUT_MS), remaining))

    try {
      const { headers, body } = buildRequest(endpoint, attemptModel, system, prompt, attemptTokens, temperature, jsonMode)
      // Lane D: custom (caller-supplied) endpoints go through the
      // DNS-pinned SSRF fetch — plain fetch would re-resolve and could
      // be rebound to an internal address, and would follow redirects
      // carrying the Authorization header to any origin.
      const response = endpoint.baseUrl
        ? await fetchPinnedUrl(endpoint.url, {
            method: 'POST',
            headers,
            body,
            timeoutMs: attemptTimeoutMs,
            maxBytes: 4_194_304,
            sensitiveHeaders: ['Authorization', 'x-api-key'],
          }).then((pinned) => ({
            ok: pinned.status >= 200 && pinned.status < 300,
            status: pinned.status,
            text: async () => pinned.text,
            json: async () => JSON.parse(pinned.text) as unknown,
          }))
        : await fetch(endpoint.url, {
            method: 'POST',
            headers,
            body,
            signal: AbortSignal.timeout(attemptTimeoutMs),
          })

      if (!response.ok) {
        const responseBody = await response.text().catch(() => '')
        // FFU SEC1: the key is scrubbed out of the provider's message
        // BEFORE it is recorded or parsed — an echoed key must neither
        // reach the trace/lastTestError nor pollute the 402
        // affordable-token parse below with its own digits.
        const message = scrubKeyFromMessage(parseErrorMessage(responseBody, response), endpoint.key)
        failures.push({
          provider: endpoint.name,
          status: response.status,
          message,
          model: attemptModel,
          source,
          keyLast4,
        })
        // A 400 is the request's fault (bad model id, bad parameters,
        // content filter) — another key reproduces it, so stop the
        // chain at once instead of burning paid calls on every key.
        // EXCEPT a 400 that names an invalid API key: Google reports a
        // dead key as 400, so that shape is a dead key, not a bad
        // request — it fails over like a 401 (and is marked dead below).
        if (response.status === 400) {
          if (isKeyInvalidMessage(message)) return { outcome: 'fail', status: 400, keyInvalid: true }
          return { outcome: 'failFast', status: 400 }
        }
        if (!retriedForBudget && response.status === 402) {
          const affordable = parseAffordableTokens(message)
          const retryTokens = affordable === null ? null : Math.max(64, affordable - 50)
          if (retryTokens !== null && retryTokens < attemptTokens) {
            attemptTokens = retryTokens
            retriedForBudget = true
            continue
          }
        }
        // A 503 is the same transient class as a timeout — the model is
        // briefly overloaded and often answers the next call seconds
        // later (seen live: one Google lite 503 seconds after a good
        // answer from the same model). One retry, shared with the
        // timeout retry (one retry total per provider attempt), bounded
        // by the deadline.
        if (response.status === 503 && retryTimeouts && !retriedTransient) {
          retriedTransient = true
          continue
        }
        return { outcome: 'fail', status: response.status }
      }

      const data = await response.json().catch(() => null)
      const text = extractText(endpoint, data)

      if (typeof text === 'string' && text.trim().length > 0) {
        // R6(b): the answering provider's reported token counts ride
        // the outcome — nulls when it reported none, never invented.
        return { outcome: 'ok', text, model: attemptModel, usage: extractUsage(data) }
      }
      failures.push({ provider: endpoint.name, status: 502, message: 'Provider returned no text.', model: attemptModel, source, keyLast4 })
      return { outcome: 'fail', status: 502 }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // One slow call gets one retry: a provider that stalls once often
      // answers the second call in seconds, and a single stall must not
      // turn a whole generate into the practice version. Bounded by the
      // deadline (the loop top refuses a retry with no time left).
      const lower = message.toLowerCase()
      const isTimeout =
        lower.includes('timed out') || lower.includes('aborted due to timeout') || lower.includes('timeouterror')
      if (isTimeout && retryTimeouts && !retriedTransient) {
        retriedTransient = true
        continue
      }
      // Timeout or transport failure — try the next provider.
      failures.push({ provider: endpoint.name, message: message.slice(0, 300), model: attemptModel, source, keyLast4 })
      return { outcome: 'fail' }
    }
  }
}

/**
 * Runs one completion, walking the provider list until one accepts the request.
 *
 * Never throws and never returns a partial success: callers get `ok: false`
 * and decide how to phrase the failure, so a dead provider can't be mistaken
 * for a real answer.
 *
 * Budget: the whole chain aborts at CHAIN_DEADLINE_MS (48s) and no single
 * provider attempt runs longer than its cap — 12s by default, or the
 * preset's own timeoutMs when one is set (NVIDIA: 30s) — so the chain can
 * never outlive the 60s route budget that contains it. A provider that
 * 402s with an affordable-token count gets ONE retry at that smaller
 * budget (see parseAffordableTokens) — the key is nearly out of credits
 * and the provider itself says what it can still afford. A provider that
 * times out gets ONE retry too (retryTimeouts, default true), so a single
 * slow call does not turn a whole generate into the practice version;
 * the key test opts out so a slow key fails fast instead. `model`, when set (e.g. from a node's config), overrides the model string for every
 * provider attempt; a provider that rejects the override just falls through
 * to the next one.
 */
export async function chatCompletion(options: {
  system: string
  prompt: string
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  agentKey?: AgentKey
  /**
   * Ordered candidate keys for this call (B-M1, D-F11): caller BYOK >
   * agent-saved > stored-for-provider > other stored in preset order.
   * Walked in order, capped at MAX_NON_ENV_CANDIDATES, then the env
   * chain unless `onlyAgentKeys` is set. When present and non-empty it wins over the singular
   * `agentKey` (which stays as the single-key back-compat path).
   */
  agentKeys?: AgentKey[]
  /**
   * Run-scoped dead-key set (D-F4, B-M5), keyed by deadKeyId
   * (provider + ':' + last 4). Candidates in the set are skipped;
   * 401/403/402 outcomes add the candidate during the walk, so later
   * nodes in the same run skip them. 429/503/timeout never add.
   * In-memory only, never persisted. Ignored under onlyAgentKey.
   */
  deadKeys?: Set<string>
  /** Pin the call to one configured model (from a node's saved config). */
  model?: string
  /**
   * When true, try ONLY the supplied agent key — no fallback to the shared
   * environment keys. Used by the key test (llm-test): a bad key must fail
   * even when the server has its own working keys, or the Check button
   * tells the user a dead key works.
   */
  onlyAgentKey?: boolean
  /** Try supplied candidate keys only; never fall through to server env keys. */
  onlyAgentKeys?: boolean
  /**
   * Retry a provider ONCE after a timeout or a 503 (default true). A
   * single slow call — one Google answer that stalls past 12s — or one
   * 503 "high demand" spike must not turn a whole generate into the
   * practice version when the next call answers in seconds. Bounded by
   * the chain deadline; the key test sets it false so a slow key fails
   * fast with its human message instead.
   */
  retryTimeouts?: boolean
  /**
   * K1 (kill-invalid-payload): ask the provider for a JSON object.
   * OpenAI-shaped endpoints (including Google Gemini, reached through
   * its OpenAI-compatible endpoint) get
   * `response_format: { "type": "json_object" }`; providers with no
   * documented JSON-mode equivalent (Anthropic, native Messages API)
   * are sent exactly as today. When absent or false the request is
   * byte-identical to before — no change to timeouts, deadline, key
   * handling, provider order, or error shapes.
   */
  jsonMode?: boolean
}): Promise<CompletionResult> {
  const { system, prompt, maxTokens = 1024, temperature = 0.4, timeoutMs = PER_PROVIDER_TIMEOUT_MS, model: requestedModel, agentKey, agentKeys, deadKeys, onlyAgentKey, onlyAgentKeys, retryTimeouts = true, jsonMode = false } = options
  const model = requestedModel?.trim() ? normalizeModelId(requestedModel) : undefined
  const failures: InferenceFailure[] = []
  const deadline = Date.now() + CHAIN_DEADLINE_MS

  let endpoints = inferenceEndpoints()
  // The caller's key is resolved BEFORE the pinned-model filter runs (M4):
  // filtering the env list first failed a pinned model no env endpoint
  // currently serves — e.g. a registry model that is not the env default —
  // without ever trying the agent/stored key for exactly that model.
  const agentEndpoint = agentKey?.key ? endpointForAgentKey(agentKey) : null
  // Ordered non-env candidates (B-M1): the explicit list wins; else the
  // single key. Dead keys (D-F4) are skipped before the cap, so a dead
  // first candidate does not eat one of the capped tries.
  const rawCandidates: AgentKey[] =
    agentKeys && agentKeys.length > 0 ? agentKeys : agentKey?.key ? [agentKey] : []
  // Honesty rule (connected-agents fix): when the user configured ANY
  // key for this call, the walk NEVER falls through to server env keys.
  // A dead configured key must fail visibly, not be masked by the
  // server's key. Env keys answer only when no key was configured at
  // all. `onlyAgentKeys` stays as the explicit form of the same rule.
  const effectiveOnlyAgentKeys = onlyAgentKeys === true || rawCandidates.length > 0
  const seenCandidateIds = new Set<string>()
  const dedupedCandidates = rawCandidates.filter((candidate) => {
    const id = deadKeyId(candidate)
    if (seenCandidateIds.has(id)) return false
    seenCandidateIds.add(id)
    return true
  })
  const liveCandidates = dedupedCandidates.filter((candidate) => !(deadKeys?.has(deadKeyId(candidate))))
  const skippedDead = dedupedCandidates.length - liveCandidates.length
  if (model) {
    endpoints = endpoints.filter((endpoint) => endpoint.model === normalizeModelId(model, endpoint.providerId))
    const anyCandidateServes = liveCandidates.some((candidate) => {
      const endpoint = endpointForAgentKey(candidate)
      return endpoint !== null && agentEndpointCanServeModel(candidate, endpoint, model)
    })
    if (endpoints.length === 0 && !anyCandidateServes) {
      // Do not silently fall back to another model: the user picked this one.
      return {
        text: '',
        model: null,
        provider: null,
        ok: false,
        failures: [{ provider: 'model', message: `Model ${model} is not configured. Set its provider key first.` }],
      }
    }
  }
  if (onlyAgentKey) {
    // A key test must test ONLY the supplied key: a bad key must fail even
    // when the server has its own working keys, or the Check button lies.
    // No fallback to the shared providers — the single attempt decides.
    // agentKeys/deadKeys are ignored here (D-F10).
    if (!agentEndpoint) {
      return {
        text: '',
        model: null,
        provider: null,
        ok: false,
        failures: [{
          provider: `agent key (${agentKey?.provider || 'unknown provider'})`,
          message: agentKey?.key ? 'No matching inference endpoint for this provider.' : 'No key was supplied to test.',
        }],
      }
    }
    if (model && agentKey && !agentEndpointCanServeModel(agentKey, agentEndpoint, model)) {
      return {
        text: '',
        model: null,
        provider: null,
        ok: false,
        failures: [{
          provider: `agent key (${agentKey?.provider || 'unknown provider'})`,
          message: `The agent key is for model ${agentEndpoint.model}, not the pinned model ${model}.`,
        }],
      }
    }
    endpoints = [agentEndpoint]
  }

  // Walk one endpoint (candidate or env) and fold its outcome into the
  // chain: ok answers, fail moves on, failFast (400 / deadline) ends it.
  const walk = async (
    endpoint: InferenceEndpoint,
    source: KeySource,
    keyLast4?: string,
  ): Promise<AttemptOutcome> =>
    attemptEndpoint(endpoint, {
      system,
      prompt,
      maxTokens,
      temperature,
      timeoutMs,
      model,
      retryTimeouts,
      deadline,
      failures,
      source,
      keyLast4,
      jsonMode,
    })

  if (onlyAgentKey) {
    const outcome = await walk(endpoints[0], agentKey?.source ?? 'agent', agentKey ? agentKeyLast4(agentKey) : undefined)
    if (outcome.outcome === 'ok') {
      return { text: outcome.text, model: outcome.model, provider: endpoints[0].name, ok: true, failures, usage: outcome.usage }
    }
    return { text: '', model: null, provider: null, ok: false, failures }
  }

  // ── Non-env candidates first, in order, capped at MAX_NON_ENV_CANDIDATES (D-F5). ────────
  // A candidate that cannot serve a pinned model is skipped with a
  // recorded failure, exactly as the single-key path did; a candidate
  // with no endpoint is recorded the same way. 401/403/402 mark the
  // candidate dead for the rest of the run (D-F4); 429/503/timeout/
  // transport/empty-text do not.
  const candidates = liveCandidates.slice(0, MAX_NON_ENV_CANDIDATES)
  if (skippedDead > 0) {
    // Visible, not silent: the trace names the key that was skipped and
    // why, so a later node that never tries it is explained.
    for (const candidate of dedupedCandidates) {
      if (!deadKeys?.has(deadKeyId(candidate))) continue
      const endpoint = endpointForAgentKey(candidate)
      failures.push({
        provider: endpoint?.name ?? `agent key (${candidate.provider || 'unknown provider'})`,
        message: 'Skipped: this key failed earlier in this run (401/402/403, or a 400 naming an invalid key), so it was not retried.',
        model: endpoint?.model,
        source: candidate.source ?? 'stored',
        keyLast4: agentKeyLast4(candidate),
      })
    }
  }
  for (const candidate of candidates) {
    if (Date.now() >= deadline) break
    const endpoint = endpointForAgentKey(candidate)
    const source = candidate.source ?? 'stored'
    const keyLast4 = agentKeyLast4(candidate)
    if (!endpoint) {
      failures.push({
        provider: `agent key (${candidate.provider || 'unknown provider'})`,
        message: effectiveOnlyAgentKeys
          ? 'No matching inference endpoint for this provider; skipping this saved key.'
          : 'No matching inference endpoint for this provider; using shared providers instead.',
        source,
        keyLast4,
      })
      continue
    }
    // The candidate is tried first — unless a model is pinned and this
    // key cannot serve it; a pin is never overridden.
    if (model && !agentEndpointCanServeModel(candidate, endpoint, model)) {
      failures.push({
        provider: `agent key (${candidate.provider || 'unknown provider'})`,
        message: effectiveOnlyAgentKeys
          ? `The agent key is for model ${endpoint.model}, not the pinned model ${model}; skipping this saved key.`
          : `The agent key is for model ${endpoint.model}, not the pinned model ${model}; using shared providers instead.`,
        model: endpoint.model,
        source,
        keyLast4,
      })
      continue
    }
    const outcome = await walk(endpoint, source, keyLast4)
    if (outcome.outcome === 'ok') {
      const warnings =
        failures.length > 0
          ? [
              `Answered by ${endpoint.name} after ${failures.length} earlier configured key attempt(s) failed (${failures.map((f) => f.provider).join(', ')}). The first configured key did not answer.`,
            ]
          : undefined
      return { text: outcome.text, model: outcome.model, provider: endpoint.name, ok: true, failures, usage: outcome.usage, ...(warnings ? { warnings } : {}) }
    }
    if (outcome.outcome === 'failFast') {
      return { text: '', model: null, provider: null, ok: false, failures }
    }
    if (outcome.status === 401 || outcome.status === 403 || outcome.status === 402 || outcome.keyInvalid) {
      deadKeys?.add(deadKeyId(candidate))
    }
  }

  if (effectiveOnlyAgentKeys) {
    return { text: '', model: null, provider: null, ok: false, failures }
  }

  // ── Then the env chain, in registry order, as before. ──────────────
  for (const endpoint of endpoints) {
    if (Date.now() >= deadline) break
    const outcome = await walk(endpoint, 'env', endpoint.key ? endpoint.key.slice(-4) : undefined)
    if (outcome.outcome === 'ok') {
      return { text: outcome.text, model: outcome.model, provider: endpoint.name, ok: true, failures, usage: outcome.usage }
    }
    if (outcome.outcome === 'failFast') {
      return { text: '', model: null, provider: null, ok: false, failures }
    }
  }

  return { text: '', model: null, provider: null, ok: false, failures }
}

/** True when at least one provider is actually configured in this environment. */
export function hasInferenceProvider(): boolean {
  return inferenceEndpoints().some((endpoint) => Boolean(endpoint.key))
}

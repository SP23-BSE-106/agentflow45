import { NextRequest, NextResponse } from 'next/server'

import { humanizeLlmTestError } from '@/lib/byok'
import { chatCompletion, PER_PROVIDER_TIMEOUT_MS } from '@/lib/llm'
import { getProviderPreset } from '@/lib/llmProviders'
import { classifyTestFailure } from '@/lib/connections'
import { loadStoredAgentKey, recordStoredKeyTest } from '@/lib/storedProviderKey'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { requireAuth } from '@/lib/auth/session'

// Same budget as the pasted-key test (llm-test): 10 tests per hour per IP,
// and the SAME bucket key (`llm-test:<ip>`) so stored/env tests and
// pasted-key tests share one budget — a test-all sweep cannot spend 10
// per endpoint. See src/app/api/settings/llm-test/handler.ts.
const TEST_WINDOW_MS = 60 * 60 * 1000
const TEST_MAX = 10

/**
 * POST /api/settings/test-key
 *
 * Tests a key the user does NOT have to re-paste, without ever returning
 * key material:
 * - `{ provider, source: 'stored' }` — decrypts the user's stored key
 *   server-side and tests it. A pass or a fail is persisted on the
 *   stored row (`lastTestedAt` / `lastTestStatus` / `lastTestError`), so
 *   the overview can show it.
 * - `{ provider, source: 'env' }` — tests the server env key for the
 *   preset. The result is returned but NOT persisted: env keys belong to
 *   the server config, not to the user, and there is no per-user row to
 *   hang the result on.
 *
 * Sign-in is required for both sources: testing spends the server's /
 * the user's key and the shared rate-limit budget, and a guest can
 * already test their own pasted key through llm-test.
 *
 * One tiny call, only the tested key (onlyAgentKey), no timeout retry —
 * the same shape as llm-test, so a bad key fails even when the server
 * has its own working keys.
 */
export async function POST(request: NextRequest) {
  // ── Auth (required) ───────────────────────────────────────────────────
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  const userId = auth.userId

  // ── Parse + validate ──────────────────────────────────────────────────
  const body = await request.json().catch(() => null)
  const provider = body && typeof body.provider === 'string' ? body.provider.trim() : ''
  const source = body && typeof body.source === 'string' ? body.source.trim() : ''
  if (!provider || provider.length > 64) {
    return NextResponse.json({ ok: false, error: 'provider is required' }, { status: 400 })
  }
  if (source !== 'stored' && source !== 'env') {
    return NextResponse.json(
      { ok: false, error: "source must be 'stored' or 'env'" },
      { status: 400 },
    )
  }
  const preset = getProviderPreset(provider)
  if (!preset) {
    return NextResponse.json({ ok: false, error: 'Unknown provider.' }, { status: 404 })
  }

  // ── Rate limit (shared llm-test bucket) ───────────────────────────────
  const ip = getClientIp(request)
  const rl = await rateLimit(`llm-test:${ip}`, { windowMs: TEST_WINDOW_MS, max: TEST_MAX })
  if (!rl.ok) {
    return NextResponse.json(
      { ok: false, error: 'Too many key tests from this address. Please try again later.', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    )
  }

  // ── Resolve the key to test ───────────────────────────────────────────
  let agentKey: { provider: string; key: string; model?: string; baseUrl?: string } | null = null
  if (source === 'stored') {
    agentKey = await loadStoredAgentKey(userId, preset.id)
    if (!agentKey) {
      return NextResponse.json(
        { ok: false, error: `No saved key for ${preset.label}. Save one first, then test it.` },
        { status: 404 },
      )
    }
  } else {
    // Env source spends the SERVER's key, so any signed-in user could
    // burn operator quota one tiny call at a time. It is gated behind
    // an explicit operator opt-in (merge round): without
    // AGENTFLOW_ALLOW_ENV_KEY_TEST=1 only the user's own saved key can
    // be tested here. The operator sets the flag where server-key
    // checks from Settings are wanted.
    if (process.env.AGENTFLOW_ALLOW_ENV_KEY_TEST !== '1') {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Testing the server key from here is turned off. Save your own key for this service, then test that instead.',
        },
        { status: 403 },
      )
    }
    // Env: first set variable wins, same rule as the chain's firstEnv.
    let envKey: string | undefined
    for (const name of preset.envVars) {
      const value = process.env[name]?.trim()
      if (value) {
        envKey = value
        break
      }
    }
    if (!envKey) {
      return NextResponse.json(
        { ok: false, error: `No server key is configured for ${preset.label}.` },
        { status: 404 },
      )
    }
    agentKey = { provider: preset.id, key: envKey, model: preset.defaultModel || undefined }
  }

  // ── One tiny call ─────────────────────────────────────────────────────
  const completion = await chatCompletion({
    system: 'You are a helpful assistant.',
    prompt: 'Say hi',
    maxTokens: 300,
    agentKey,
    onlyAgentKey: true,
    retryTimeouts: false,
  })

  const timeoutSeconds = Math.round((preset.timeoutMs ?? PER_PROVIDER_TIMEOUT_MS) / 1000)

  if (!completion.ok) {
    const first = completion.failures?.[0]
    const reason = humanizeLlmTestError(
      first?.message || 'The provider did not answer.',
      preset.label,
      timeoutSeconds,
    )
    const classified = classifyTestFailure(first?.status, reason)
    // A failed test is data: persist it on the stored row (stored keys
    // only — env results are returned, not persisted).
    if (source === 'stored') {
      await recordStoredKeyTest(userId, preset.id, { ok: false, error: reason })
    }
    return NextResponse.json(
      {
        ok: false,
        error: reason,
        provider: preset.id,
        source,
        status: classified.status,
        lastTestedAt: new Date().toISOString(),
      },
      { status: 502 },
    )
  }

  if (source === 'stored') {
    await recordStoredKeyTest(userId, preset.id, { ok: true })
  }
  return NextResponse.json({
    ok: true,
    provider: preset.id,
    model: completion.model,
    source,
    status: 'Connected',
    lastTestedAt: new Date().toISOString(),
    ...(source === 'env'
      ? { note: 'Env test results are not saved — press Test again any time to re-check.' }
      : {}),
  })
}

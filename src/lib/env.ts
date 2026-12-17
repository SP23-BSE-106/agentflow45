/**
 * Environment handling — fail closed (cross-cutting lane).
 *
 * One place answers "are we in production?" and "may a dev-only bypass
 * run?", so the guard cannot drift between call sites. The rule:
 *
 *   A dev/test bypass flag (AGENTFLOW_NO_AUTH, MOCK_LLM,
 *   NEXT_PUBLIC_MOCK_LLM, AGENTFLOW_DEV_ERROR, …) NEVER activates in a
 *   production build, even when the variable is set. An operator who
 *   copies a dev .env onto a real deployment must get the real,
 *   fail-closed behaviour — not a silently unwired auth or a mock LLM
 *   answering real users.
 *
 * Required secrets are read through `requiredEnv`, which throws a clear
 * "<NAME> is not set" error the API error mapper turns into a plain 503.
 * There is deliberately NO default/fallback secret anywhere: a missing
 * JWT_SECRET / ENCRYPTION_KEY / MONGODB_URI is a setup error, never an
 * insecure default.
 *
 * Wiring: dev/init-collections, src/lib/auth/jwt.ts (isNoAuthMode) and
 * agents/generate (useMock) all read their flags through
 * `devFlagEnabled`, so the production guard covers every bypass.
 */

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

/**
 * True only when `name` is set to `value` (default '1') AND this is not a
 * production build. In production a dev bypass flag is ignored, always.
 */
export function devFlagEnabled(name: string, value = '1'): boolean {
  if (isProduction()) return false
  return process.env[name] === value
}

/**
 * Read a required secret/config value or throw. The thrown message names
 * the variable for the server log; the API error mapper
 * (src/lib/api/errors.ts) replaces it with plain words for the client, so
 * the name itself never reaches a caller.
 */
export function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

/** Minimum sensible length for a signing/encryption secret. */
export const MIN_SECRET_LENGTH = 32

/**
 * True when a secret is present but too weak to trust (e.g. JWT_SECRET=a).
 * Callers that mint/verify credentials should refuse to run with one
 * instead of silently signing with a guessable key.
 */
export function isWeakSecret(value: string | undefined): boolean {
  return !value || value.length < MIN_SECRET_LENGTH
}

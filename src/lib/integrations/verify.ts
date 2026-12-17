/**
 * Integration SDK — guided-connect test call (D7, amendment A1).
 *
 * The guided-connect model: an API key is pasted, saved, and a test request runs
 * on save, so a wrong key fails in the form instead of in a workflow.
 * This module is the test half of that model: for each A1 provider it
 * names one cheap, read-only operation whose input needs nothing from
 * the user beyond the key itself, and runs it against the supplied
 * (unsaved) fields.
 *
 * A1 providers (measured, see lane-c-REPORT.md): github, slack,
 * telegram, trello. Any other provider has no entry here: callers must
 * say so honestly ("no automatic test for this app") and keep today's
 * save-without-test behaviour — never fake a pass.
 *
 * No key material is ever logged, returned, or copied into a message:
 * failures are reported by IntegrationError code (auth / not_found /
 * provider / network / timeout / validation), in plain words.
 */

import { IntegrationError } from './errors'
import { validateIntegrationCredentialFields } from './credentials'
import type { IntegrationAdapter, IntegrationTransport } from './types'

/** One cheap read-only operation per A1 provider, with its input. */
export const VERIFY_OPERATION: Record<string, { operation: string; input: Record<string, unknown> }> = {
  github: { operation: 'listRepos', input: {} },
  slack: { operation: 'listChannels', input: {} },
  telegram: { operation: 'getMe', input: {} },
  trello: { operation: 'listBoards', input: {} },
}

export function verifyOperationFor(provider: string): { operation: string; input: Record<string, unknown> } | null {
  return VERIFY_OPERATION[provider] ?? null
}

export type IntegrationTestResult = {
  ok: boolean
  /** IntegrationError code when a real test ran and failed. */
  code?: string
  /** Plain-words reason, safe to show in the form. Never carries key material. */
  message: string
  /** The operation that was run as the test (null when no test exists). */
  operation: string | null
}

function plainReason(adapter: IntegrationAdapter, error: IntegrationError): string {
  const name = adapter.displayName
  switch (error.code) {
    case 'auth':
      return `${name} rejected the key. Check the key and try again.`
    case 'not_found':
      return `${name} answered, but the test could not find what it asked for. The key may belong to an account without access.`
    case 'rate_limited':
      return `${name} asked us to slow down. Wait a moment and try the test again.`
    case 'timeout':
      return `${name} took too long to answer. Check your connection and try the test again.`
    case 'network':
      return `${name} could not be reached. Check your connection and try the test again.`
    case 'validation':
      return `The test for ${name} was not set up right. ${error.message}`
    case 'provider':
      return `${name} had a problem on its side. Try the test again in a moment.`
    default:
      return `${name} could not be tested right now. Try again in a moment.`
  }
}

/**
 * Test a set of credential fields against the provider, without saving
 * anything. Returns ok:true only when the provider answered the cheap
 * read operation. A provider with no verify operation returns ok:false
 * with an honest message — never a fake pass.
 */
export async function testIntegrationCredentials(
  adapter: IntegrationAdapter,
  fields: Record<string, unknown>,
  opts?: { transport?: IntegrationTransport; retryBaseMs?: number },
): Promise<IntegrationTestResult> {
  const verify = verifyOperationFor(adapter.id)
  if (!verify) {
    return {
      ok: false,
      message: `${adapter.displayName} has no automatic test yet, so the key cannot be checked here. You can still save it and test it in a workflow.`,
      operation: null,
    }
  }
  const validation = adapter.validateCredentials(fields)
  if (!validation.ok) {
    return {
      ok: false,
      message: `Fill in ${validation.missing.join(', ')} first — ${validation.missing.length === 1 ? 'it is' : 'they are'} required for ${adapter.displayName}.`,
      operation: verify.operation,
    }
  }
  // validateCredentials above already checked the adapter's own rule;
  // the shared table is the same rule — belt and braces, no values.
  const shared = validateIntegrationCredentialFields(adapter.credentialType, fields)
  if (!shared.ok) {
    return {
      ok: false,
      message: `Fill in ${shared.missing.join(', ')} first — ${shared.missing.length === 1 ? 'it is' : 'they are'} required for ${adapter.displayName}.`,
      operation: verify.operation,
    }
  }
  try {
    await adapter.execute(verify.operation, verify.input, {
      credentials: fields,
      transport: opts?.transport,
      retryBaseMs: opts?.retryBaseMs,
    })
    return {
      ok: true,
      message: `${adapter.displayName} answered. The key works.`,
      operation: verify.operation,
    }
  } catch (error) {
    if (error instanceof IntegrationError) {
      return { ok: false, code: error.code, message: plainReason(adapter, error), operation: verify.operation }
    }
    return {
      ok: false,
      message: `${adapter.displayName} could not be tested right now. Try again in a moment.`,
      operation: verify.operation,
    }
  }
}

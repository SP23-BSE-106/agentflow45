/**
 * Shared run-key resolution (FFU Lane A, A-M1).
 *
 * The single source for "which provider key(s) does this run use", used
 * by both run entry points:
 *   - the fresh run path (`runWorkflow`, src/lib/workflow/runWorkflow.ts)
 *   - the resume path (`resumeWaitingExecution`,
 *     src/lib/execution/resume.ts), which re-resolves from the stored /
 *     agent keys because no caller key exists at resume time.
 *
 * Order (extracted verbatim in behaviour from the inline block that
 * used to live at runWorkflow.ts:101-158 — caller > agent-saved >
 * stored-for-provider > first-stored — and extended with the remaining
 * stored keys, for the failover lane to walk):
 *   1. the caller-supplied BYOK key for this run, when one was given;
 *   2. the key saved on the agent (decrypted here, at the moment it is
 *      used; the agent's model rides along, and a Custom agent key takes
 *      its baseUrl — and its model, when the agent has none — from the
 *      stored Custom row);
 *   3. the key the user stored for the agent's provider;
 *   4. every other stored key, in registry PRESET_ORDER.
 * Env keys are NOT in this list: they stay the tail inside
 * `chatCompletion` (src/lib/llm.ts), exactly as before.
 *
 * Behaviour notes, so the next reader does not "fix" them back:
 * - A stored key is read from the `db` passed in (never from the
 *   process-wide handle), so a throwaway/test database is honoured.
 *   A missing or corrupt stored row behaves as if no key were stored
 *   for that provider — the same fail-through `loadStoredAgentKey`
 *   (src/lib/storedProviderKey.ts) has always had.
 * - The stored-for-provider candidate (step 3) is pushed as-is, even
 *   when it is a Custom row without a baseUrl: the old inline block
 *   did exactly that (only the first-stored fallback skipped unusable
 *   Custom rows). The Custom-without-baseUrl skip applies to the sweep
 *   in step 4 only, so the FIRST candidate of this list is identical
 *   to the old inline block's result in every case.
 * - Duplicates are skipped by provider id (normalised), so the list
 *   holds at most one key per provider.
 * - Guests get no stored keys (steps 3–4 are skipped for `guest`),
 *   matching the old block.
 * - An undecryptable agent-saved key throws the same 502 the old block
 *   threw ("could not be decrypted…") instead of silently falling
 *   through — a corrupt agent key is a configuration error the user
 *   must fix, not a missing key.
 * - A caller key with no key material is not a candidate (the old
 *   block could only receive one through a route that validates it
 *   via `parseAgentKey`, so this changes no reachable behaviour).
 * - Every candidate carries a `source` label ('caller' | 'agent' |
 *   'stored') so the failover trace can name where each attempted key
 *   came from (FFU B-M4); the label is metadata only and changes no
 *   resolution behaviour.
 *
 * Key material is never logged: this module returns plaintext keys in
 * memory only, for the calling run, exactly as the old block did.
 */

import type { Db } from 'mongodb'
import { decrypt } from '@/lib/crypto'
import { ensureApiKeysIndex } from '@/lib/mongo/indices'
import type { AgentKey } from '@/lib/llm'
import { PRESET_ORDER } from '@/lib/llmProviders'

/** The agent fields key resolution reads. `Agent` satisfies this, as
 * does the narrow agent object `loadRunnableAgent` returns (hence the
 * index signature: the two shapes share no named field, so without it
 * TypeScript refuses the call even though every read here is guarded). */
export type RunAgentLike = {
  userApiKey?: unknown
  llmProvider?: unknown
  model?: unknown
  [key: string]: unknown
}

function decryptError(): Error {
  return Object.assign(
    new Error(
      'The API key saved on this agent could not be decrypted. Re-enter the key on the agent.',
    ),
    { status: 502 },
  )
}

/**
 * One stored `api_keys` row from the passed db, as an AgentKey — the
 * stored model and baseUrl ride along, as in `loadStoredAgentKey`.
 * Null when the row is absent, has no key, or cannot be decrypted.
 */
async function loadStoredKeyRow(
  db: Db,
  userId: string,
  provider: string,
): Promise<AgentKey | null> {
  try {
    // G4: the { userId, provider } lookup had no index (107 ms logged).
    await ensureApiKeysIndex(db)
    const row = await db.collection('api_keys').findOne({ userId, provider })
    if (!row || typeof row.encryptedKey !== 'string') return null
    return {
      provider:
        typeof row.provider === 'string' && row.provider ? row.provider : provider,
      key: decrypt(row.encryptedKey),
      source: 'stored',
      ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
      ...(typeof row.baseUrl === 'string' && row.baseUrl ? { baseUrl: row.baseUrl } : {}),
    }
  } catch {
    // A corrupt row, a decrypt failure, or a DB error all behave as
    // "no stored key" — the caller falls through to the next candidate.
    return null
  }
}

/**
 * The key saved on the agent, decrypted — or null when the agent has
 * none. Throws the 502 decrypt error when the saved value cannot be
 * decrypted (the old inline block's behaviour, preserved).
 */
async function agentSavedKey(
  db: Db,
  userId: string,
  agent: RunAgentLike | null | undefined,
): Promise<AgentKey | null> {
  const storedKey =
    typeof agent?.userApiKey === 'string' ? agent.userApiKey.trim() : ''
  if (!storedKey) return null
  const llmProvider =
    typeof agent?.llmProvider === 'string' ? agent.llmProvider : ''
  const agentModel = typeof agent?.model === 'string' ? agent.model : ''
  let key: AgentKey
  try {
    key = {
      provider: llmProvider,
      key: decrypt(storedKey),
      source: 'agent',
      // The agent's chosen model rides along: it is the model the agent
      // is configured to use, and a Custom key needs its saved model.
      ...(agentModel.trim() ? { model: agentModel.trim() } : {}),
    }
  } catch {
    throw decryptError()
  }
  // A Custom key saved on the agent has nowhere to go without the base
  // URL it was saved with (M16): the agent doc carries no baseUrl
  // field, so take it — and the model, when the agent has none — from
  // the stored Custom row when one exists.
  if (key.provider.trim().toLowerCase() === 'custom') {
    const customStored = await loadStoredKeyRow(db, userId, 'custom')
    if (customStored?.baseUrl) key.baseUrl = customStored.baseUrl
    if (!key.model && customStored?.model) key.model = customStored.model
  }
  return key
}

/**
 * The ordered candidate keys for a run: caller BYOK first, then the
 * agent-saved key, then the stored key for the agent's provider, then
 * all other stored keys in registry PRESET_ORDER. At most one key per
 * provider id; Custom rows without a baseUrl are skipped in the sweep
 * (they have nowhere to send a request). Env keys are not in this list.
 */
export async function resolveRunAgentKeys(
  db: Db,
  userId: string,
  agent: RunAgentLike | null | undefined,
  callerKey?: AgentKey,
): Promise<AgentKey[]> {
  const keys: AgentKey[] = []
  const seen = new Set<string>()
  const push = (key: AgentKey | null | undefined): void => {
    if (!key || !key.key) return
    const id = key.provider.trim().toLowerCase()
    if (id) {
      if (seen.has(id)) return
      seen.add(id)
    }
    keys.push(key)
  }

  // 1. Caller-supplied BYOK key for this run wins over everything.
  if (callerKey?.key) push({ ...callerKey, source: 'caller' })

  // 2. Key saved on the agent (throws 502 when undecryptable).
  push(await agentSavedKey(db, userId, agent))

  // 3–4. Stored keys. Guests never have stored keys.
  if (userId !== 'guest') {
    const llmProvider =
      typeof agent?.llmProvider === 'string' ? agent.llmProvider : ''
    // 3. Stored key for the agent's provider, pushed as-is (see the
    // header note: the old block did not skip an unusable Custom row
    // here, so neither do we — the first candidate stays identical).
    if (llmProvider.trim()) {
      push(await loadStoredKeyRow(db, userId, llmProvider))
    }
    // 4. Every other stored key, in registry PRESET_ORDER. A Custom
    // row without a baseUrl can never run, so it is not a candidate.
    // This sweep applies to EVERY run — top-level, nested agent call,
    // ask/teammate, critic (Round 10, live connected-agent bug): a helper whose
    // own provider key is dead (OpenRouter out of credits) fails over
    // to the owner's other saved Settings keys, exactly as a standalone
    // run of the same agent does. Substitution is never silent:
    // chatCompletion names the dead key in failures/warnings, and env
    // keys still never answer when any user key is configured.
    for (const provider of PRESET_ORDER) {
      const stored = await loadStoredKeyRow(db, userId, provider)
      if (!stored) continue
      if (provider === 'custom' && !stored.baseUrl?.trim()) continue
      push(stored)
    }
  }

  return keys
}

/**
 * The single key a run uses: the first candidate of
 * `resolveRunAgentKeys`, or undefined when the run has no key at all
 * (the chain then falls through to the env keys inside
 * `chatCompletion`). This is the exact replacement for the old inline
 * block at runWorkflow.ts:101-158.
 */
export async function resolveRunAgentKey(
  db: Db,
  userId: string,
  agent: RunAgentLike | null | undefined,
  callerKey?: AgentKey,
): Promise<AgentKey | undefined> {
  const keys = await resolveRunAgentKeys(db, userId, agent, callerKey)
  return keys[0]
}

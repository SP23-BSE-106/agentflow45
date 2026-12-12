/**
 * Agent-to-agent calls (Job 3, Phase 1 — coordinator interface I1).
 *
 * One whole agent asks another whole agent by running the callee's full
 * graph through the existing `executeWorkflow` node. This file owns the
 * only guard on that call: a depth cap and a self-call refusal, both
 * enforced server-side (the builder pickers exclude the current agent
 * too, but a hand-built graph must not recurse).
 *
 * Depth counts nested agent calls already in progress: 0 at a top-level
 * run. A→B runs at depth 1, B→C at depth 2, and C may not call a fourth
 * agent (MAX_AGENT_CALL_DEPTH = 2, decision D3).
 *
 * No caller key is ever passed to the callee (decision D2): B resolves
 * its own key chain inside runWorkflow, exactly as the registry
 * `executeWorkflow` node already does.
 */

/** Nested agent calls stop at depth 2 (A→B→C allowed; C may not call a fourth agent). */
export const MAX_AGENT_CALL_DEPTH = 2

/**
 * Threaded through a run (coordinator interface I1/I4): `depth` is the
 * nested agent calls already in progress; `parentRunId` is the id of the
 * run that started this chain (set by runWorkflow, Lane B — Lane A only
 * threads the incoming value through, never invents it).
 */
export type AgentCallContext = { depth: number; parentRunId?: string }

/** The agent a step asked, carried on the trace / node result (coordinator interface I3). */
export type AskedAgent = { agentId: string; agentName: string; runId: string }

/**
 * Is this agent call allowed? Allowed iff caller !== callee AND
 * depth < MAX_AGENT_CALL_DEPTH. Errors are plain words and name the
 * callee where known. An empty caller id means the caller is unknown
 * (a direct graph run with no agent document) — the self-call check
 * cannot apply there, so only the depth rule is enforced; runWorkflow
 * always supplies the agent, so server runs are fully guarded.
 */
export function checkAgentCallAllowed(
  callerAgentId: string,
  calleeAgentId: string,
  depth: number,
): { ok: true } | { ok: false; error: string } {
  if (callerAgentId && callerAgentId === calleeAgentId) {
    return { ok: false, error: 'An agent cannot ask itself.' }
  }
  if (depth >= MAX_AGENT_CALL_DEPTH) {
    return {
      ok: false,
      error:
        `Cannot ask agent ${calleeAgentId}: that would be a third nested agent call, ` +
        `past the limit of ${MAX_AGENT_CALL_DEPTH} nested agent calls.`,
    }
  }
  return { ok: true }
}

// ── Graceful fallback (five-gaps Item 5, Lane 5) ────────────────────────
// When the callee agent has no usable provider key, the agent-call step
// returns an honest result instead of failing the caller run: the step
// output names the callee and says plainly it has no provider key set,
// and the caller's run continues with that result as the step output.
// Depth cap (2) and self-call refusal above are unchanged — the fallback
// only applies AFTER the guard allowed the call and the callee's run
// failed for lack of a key.

/**
 * The exact message `src/lib/llm.ts` pushes for an endpoint with no key
 * (read-only reference, llm.ts:435) — and the message the phase-3 fake
 * LLM mirrors for a keyless attempt. It is the one signal that says
 * "no key", as opposed to any other provider failure.
 */
export const NO_KEY_FAILURE_MESSAGE = 'API key is not configured.'

/** Marker the LLM node puts in front of its per-attempt list. */
export const NO_KEY_ATTEMPTS_MARKER = 'No inference provider answered: '

/**
 * True when every failure in a completion's `failures` list is the
 * no-key failure. A mixed list (one provider keyless, another failing
 * some other way) is NOT a no-key failure — the callee had a key and
 * something else went wrong, so the run still fails honestly.
 */
export function isNoKeyFailure(
  failures: ReadonlyArray<{ message?: string } | null | undefined> | undefined | null,
): boolean {
  if (!failures || failures.length === 0) return false
  return failures.every(
    (failure) =>
      typeof failure?.message === 'string' &&
      failure.message.includes(NO_KEY_FAILURE_MESSAGE),
  )
}

/**
 * True when a composed error string says the run failed ONLY because no
 * provider key was configured. The string is the composed chain
 * (`<callee> could not answer: The '<step>' step failed: No inference
 * provider answered: <provider>: API key is not configured.`) — so the
 * check reads the attempt list after the LAST marker and requires
 * EVERY `; `-separated attempt to be the no-key failure. A trailing
 * non-no-key attempt, or a later failed step, makes it false (fail
 * honestly, as today). When the marker is absent the text is not a
 * composed LLM failure, so only a bare literal match counts.
 */
export function isNoKeyFailureText(text: string | undefined | null): boolean {
  if (!text) return false
  const markerAt = text.lastIndexOf(NO_KEY_ATTEMPTS_MARKER)
  if (markerAt === -1) return text.includes(NO_KEY_FAILURE_MESSAGE)
  const tail = text.slice(markerAt + NO_KEY_ATTEMPTS_MARKER.length).trim()
  const attempts = tail
    .split('; ')
    .map((attempt) => attempt.trim())
    .filter((attempt) => attempt.length > 0)
  return (
    attempts.length > 0 &&
    attempts.every((attempt) => attempt.includes(NO_KEY_FAILURE_MESSAGE))
  )
}

/**
 * The honest no-key result text: names the callee and says plainly it
 * has no provider key set, so it cannot run. No markdown, no invented
 * answer — this text IS the step output the caller continues with.
 */
export function buildNoKeyFallbackText(agentName: string, agentId?: string): string {
  const name = agentName?.trim()
    ? agentName.trim()
    : agentId?.trim()
      ? `agent ${agentId.trim()}`
      : 'The agent'
  return (
    `${name} could not answer: no provider key is set for ${name}, ` +
    `so it cannot run. Set a provider key for ${name} and ask again.`
  )
}

/**
 * The fallback for one failed agent-call step, or null when the failure
 * is not a no-key failure. `askedAgent` (when the child run id is known)
 * names the callee; otherwise the callee id from the node config does.
 * The caller checks the node type itself — this helper only decides
 * "no-key, and who to name".
 */
export function noKeyFallbackForFailedStep(args: {
  error?: string
  summary?: string
  askedAgent?: AskedAgent
  calleeId?: string
}): string | null {
  if (!isNoKeyFailureText(args.error ?? args.summary)) return null
  return buildNoKeyFallbackText(
    args.askedAgent?.agentName ?? '',
    args.askedAgent?.agentId ?? args.calleeId,
  )
}

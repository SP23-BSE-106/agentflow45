/**
 * Agent pause enforcement (Job 6 — agent controls, contract S3/S5).
 *
 * One predicate for every enforcement path: POST /api/execute, the
 * sandbox (which runs through /api/execute), the orchestrate team run
 * and agent-to-agent chat, the ask-agent step, and the trigger /
 * webhook / form entries (Lane D). An agent is paused iff its document
 * carries status === 'paused'. Anything else — 'active', 'draft', or an
 * old row with no status field at all — runs exactly as today
 * (contract S4), so this check is a no-op for every agent that was
 * never paused.
 *
 * The refusal wording is the contract's frozen plain-words message.
 */

/** The plain-words refusal for a paused agent (contract S3). */
export const PAUSED_MESSAGE = 'This agent is paused.'

/** True only when the agent document carries status === 'paused'. */
export function isAgentPaused(agent: unknown): boolean {
  return (
    typeof agent === 'object' &&
    agent !== null &&
    (agent as { status?: unknown }).status === 'paused'
  )
}

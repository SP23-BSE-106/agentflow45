/**
 * Agent Start/Pause (Job 6, Lane B — S1/S2/S6), deduped (M-2 / MERGE-8,
 * from C3 F3 + F11 + F14).
 *
 * One clear state per agent, in plain words, shared by the agents list,
 * the analytics page and the workflow builder. A paused agent is never
 * "Draft": draft means never deployed, paused means deployed and held.
 *
 * - agentStatusLabel: Running (active) / Paused (paused) / Draft (draft
 *   or anything unknown — an agent with no stored status has never run).
 * - agentToggleLabel: the button word for this state, or null when there
 *   is nothing to pause or start (a draft has never run).
 * - nextAgentStatus: the status the toggle PATCHes to, or null for a draft.
 * - toggleAgentStatus: the PATCH itself. It never fails silently: on
 *   failure it returns `{ ok: false, message }` with a plain-words
 *   message from `describeError` (src/lib/errors.ts) — the caller shows
 *   it, it is never `console.error`-only. This is the fix for the
 *   analytics page's silent toggle failure (C3 §5).
 * - isAgentPaused: re-exported from `lib/agents/paused.ts`, the
 *   canonical predicate (`status === 'paused'`); the orchestrate page's
 *   local copy is deleted in favour of this.
 *
 * The workflow builder (`app/workflow-builder/page.tsx`) still carries
 * its own local copy of the trio: that file belongs to another lane,
 * so its rewire is deferred to Wave-2. The phase-3 case file pins both
 * copies to the same table, so the two surfaces cannot disagree.
 */
import { describeError } from '@/lib/errors'

export { isAgentPaused, PAUSED_MESSAGE } from '@/lib/agents/paused'

/**
 * One-click deployment (Lane A, D5): the plain-words refusal an
 * outside caller gets when the agent is not live — never published, or
 * live but without a deployed snapshot to serve. An inactive
 * workflow answers 404; this message rides that 404.
 */
export const DRAFT_NOT_LIVE_MESSAGE =
  'This agent is not live yet. Publish it first, then call it again.'

/**
 * One-click deployment (Lane A, D1/D2): true only when the agent is
 * live — status active AND a deployed snapshot with steps to serve.
 * A paused agent is not live; a draft (never published) is not live;
 * an active row whose snapshot went missing is not live either.
 */
export function isAgentLive(agent: unknown): boolean {
  if (typeof agent !== 'object' || agent === null) return false
  const row = agent as { status?: unknown; deployedWorkflow?: unknown }
  if (row.status !== 'active') return false
  const workflow = row.deployedWorkflow as { nodes?: unknown } | undefined
  return Array.isArray(workflow?.nodes) && workflow.nodes.length > 0
}

/**
 * One-click deployment (Lane A, D2): the live state as the agents list
 * and the builder show it — Live when the agent is serving its published
 * version, Paused when it was published and then held, Never live when
 * it has never been published.
 */
export function agentLiveLabel(status?: string | null): 'Live' | 'Paused' | 'Never live' {
  if (status === 'active') return 'Live'
  if (status === 'paused') return 'Paused'
  return 'Never live'
}

export type AgentPublishResult =
  | { ok: true; status: 'active'; liveVersion: number; deployedAt: string }
  | { ok: false; message: string }

/**
 * One-click deployment (Lane A, D1): publish one agent — one action
 * that snapshots the draft as the new live version AND activates it
 * (PATCH /api/agents/[id] { publish: true }). The builder's Deploy
 * button and the agents list's Publish button share this helper, so the
 * two surfaces cannot drift apart. Returns the new live version on
 * success; on failure `{ ok: false, message }` in plain words, never a
 * throw, never console-only — the caller shows it. Like
 * toggleAgentStatus, it never fails silently.
 */
export async function publishAgent(agentId: string): Promise<AgentPublishResult> {
  try {
    const res = await fetch(`/api/agents/${agentId}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publish: true }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(
        typeof data?.error === 'string' && data.error
          ? data.error
          : 'Could not publish this agent.',
      )
    }
    return {
      ok: true,
      status: 'active',
      liveVersion: typeof data?.liveVersion === 'number' ? data.liveVersion : 1,
      deployedAt:
        typeof data?.deployedAt === 'string' ? data.deployedAt : new Date().toISOString(),
    }
  } catch (err) {
    return { ok: false, message: describeError(err).message }
  }
}

export function agentStatusLabel(status?: string | null): string {
  if (status === 'active') return 'Running'
  if (status === 'paused') return 'Paused'
  return 'Draft'
}

export function agentToggleLabel(status?: string | null): 'Pause' | 'Start' | null {
  if (status === 'active') return 'Pause'
  if (status === 'paused') return 'Start'
  return null
}

export function nextAgentStatus(status?: string | null): 'active' | 'paused' | null {
  if (status === 'active') return 'paused'
  if (status === 'paused') return 'active'
  return null
}

/** The stored value, or null when it is not one of the three known
 *  states (a record the GET returned without one). */
export function normalizeAgentStatus(status: unknown): 'draft' | 'active' | 'paused' | null {
  if (status === 'draft' || status === 'active' || status === 'paused') return status
  return null
}

export type AgentToggleResult =
  | { ok: true; status: 'active' | 'paused' }
  | { ok: false; message: string }

/**
 * Flip one agent between Running and Paused (PATCH /api/agents/[id]).
 * Returns the new status on success. On failure — including a draft,
 * which has never run and so has nothing to pause or start — returns
 * `{ ok: false, message }` in plain words; the caller shows the
 * message to the user. Never throws for a failed toggle, never logs
 * only to the console.
 */
export async function toggleAgentStatus(
  agentId: string,
  currentStatus: string | null | undefined,
): Promise<AgentToggleResult> {
  const next = nextAgentStatus(currentStatus)
  if (!next) {
    return {
      ok: false,
      message: 'This agent is a draft — it has never run, so there is nothing to pause or start.',
    }
  }
  try {
    const res = await fetch(`/api/agents/${agentId}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(
        typeof data?.error === 'string' && data.error
          ? data.error
          : 'Could not change the agent’s state.',
      )
    }
    return { ok: true, status: next }
  } catch (err) {
    return { ok: false, message: describeError(err).message }
  }
}

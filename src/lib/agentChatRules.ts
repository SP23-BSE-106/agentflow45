// Agent-to-agent chat rules (Job 3, Phase 2 — Lane F, C4/C7/D7).
//
// Moved here from src/components/runs/TeamConversation.tsx (gap-close
// lane G3a): the rules lived in the same module as the transcript
// component, so both pages that import them pinned the 515-line
// component in their initial chunk and it could not be lazy-loaded.
// They are pure functions shared by the dashboard entry
// (src/app/dashboard/orchestrate/page.tsx) and the testing sandbox
// (src/app/testing-sandbox/page.tsx), so the entry and the sandbox
// enforce the same pick, the same quota warning and the same end-state
// words. The server (Lane E, J3) enforces them again; this is the UI's
// copy, never the authority. No React, no network here.

import { isSystemMessage, type TeamMessage } from "@/lib/teamConversation";


/** Chat caps (J4 — the team loop's proven rails, not new numbers). */
export const AGENT_CHAT_TURN_CAP = 10;
export const AGENT_CHAT_TIME_BUDGET_MINUTES = 5;
/** Gemini free tier, 15 requests/minute (contract §6, Job 2 proofs). */
export const FREE_TIER_REQUESTS_PER_MINUTE = 15;
/** Setup LLM calls in a chat beyond the per-turn calls: the caller, the
 *  classifier and the answer node (contract §6). */
export const AGENT_CHAT_SETUP_LLM_CALLS = 3;
/** Planning figure for the quota warning: a whole-agent turn runs the
 *  speaker's full graph — at least its classifier and its answer step —
 *  so plan on about two LLM calls per turn, not one. Lane E's U2
 *  measurement replaces this figure with a measured one; the warning
 *  text names the figure it used. */
export const AGENT_CHAT_PLANNED_CALLS_PER_TURN = 2;

/** Planned LLM calls for a chat of `turnCap` turns at `callsPerTurn`
 *  calls per turn, plus the setup calls. */
export function estimateChatLlmCalls(turnCap: number, callsPerTurn: number): number {
  return turnCap * callsPerTurn + AGENT_CHAT_SETUP_LLM_CALLS;
}

/** Minimum LLM calls for a chat of `turnCap` turns: one per turn plus
 *  the setup calls (contract §6: "≥10 LLM calls plus the caller, the
 *  classifier, and the answer node"). */
export function estimateMinChatLlmCalls(turnCap: number): number {
  return estimateChatLlmCalls(turnCap, 1);
}

/**
 * Free-tier warning for a chat about to start (C7), or null when the
 * planned cost fits inside one minute window. The warning names the
 * numbers — planned calls vs the 15 free calls allowed per minute —
 * and says plainly that the transcript is kept when the chat stops
 * early. It never claims the chat will fail, only that it may stop.
 */
export function freeTierQuotaWarning(
  turnCap: number,
  callsPerTurn: number = AGENT_CHAT_PLANNED_CALLS_PER_TURN,
): string | null {
  const planned = estimateChatLlmCalls(turnCap, callsPerTurn);
  if (planned <= FREE_TIER_REQUESTS_PER_MINUTE) return null;
  return (
    `The free plan allows ${FREE_TIER_REQUESTS_PER_MINUTE} AI calls a minute. ` +
    `This chat can run up to ${turnCap} turns, and each turn runs a whole agent — ` +
    `about ${callsPerTurn} AI calls per turn, plus ${AGENT_CHAT_SETUP_LLM_CALLS} to start — ` +
    `around ${planned} calls in all. It may stop early if the limit is hit; ` +
    `everything said so far stays on screen.`
  );
}

export type AgentChatPick = { agentAId: string; agentBId: string };

/**
 * The pick guard, in plain words. Two different agents, both chosen,
 * and at least two agents on the account at all — the same agent cannot
 * talk to itself, and a chat cannot start from a single agent.
 */
export function validateAgentChatPick(
  agentAId: string,
  agentBId: string,
  agentCount: number,
): { ok: true } | { ok: false; error: string } {
  if (agentCount < 2) {
    return {
      ok: false,
      error: "You need at least two agents to start a chat between agents — make another agent first.",
    };
  }
  if (!agentAId || !agentBId) {
    return { ok: false, error: "Pick two different agents for the chat." };
  }
  if (agentAId === agentBId) {
    return {
      ok: false,
      error: "Pick two different agents — the same agent cannot talk to itself.",
    };
  }
  return { ok: true };
}

/** Chat-start shape (J3, as landed by Lane E): POST /api/orchestrate
 *  with mode 'chat' — the lead is `agentId`, the other speaker is
 *  `secondAgentId`, the task rides in `input`. Lane F built against
 *  the frozen {agentAId, agentBId, task} sketch; reconciled at merge
 *  to Lane E's landed shape (merge record R5). */
export const AGENT_CHAT_ENDPOINT = "/api/orchestrate";

export function buildAgentChatRequest(
  pick: AgentChatPick,
  task: string,
): { agentId: string; input: string; mode: "chat"; secondAgentId: string } {
  return {
    agentId: pick.agentAId,
    input: task.trim(),
    mode: "chat",
    secondAgentId: pick.agentBId,
  };
}

export type AgentChatStart = {
  runId: string;
  status: string;
  finalText: string;
  messages: TeamMessage[];
  /** Precise failure reason from output.error, when the server sent one. */
  error: string;
  /** Real LLM-call count from the server when reported, else null — the
   *  pages fall back to the labelled "at least N" floor. */
  llmCalls: number | null;
};

/**
 * Read a chat-start response tolerantly. The run id is required — a
 * reply without one cannot be shown live, so it is an honest error,
 * never a made-up run. Lane E's landed shape carries the result in
 * `output`: `text` (final text), `transcript` (messages), `status`
 * (the precise chat status — cap-exceeded / budget-exceeded ride
 * here, while the top-level status collapses them to failed) and
 * `error` (the failure reason). The older string-output and
 * top-level `finalText` / `messages` shapes still parse, and a
 * missing status means the chat is still running — the transcript
 * poll, not this reply, decides when it ends.
 */
export function parseAgentChatResponse(
  data: unknown,
): { ok: true; chat: AgentChatStart } | { ok: false; error: string } {
  if (!data || typeof data !== "object") {
    return { ok: false, error: "The chat could not start — the server's reply was empty." };
  }
  const record = data as Record<string, unknown>;
  if (typeof record.runId !== "string" || record.runId.trim() === "") {
    return {
      ok: false,
      error: "The chat could not start — the server's reply was missing the run id.",
    };
  }
  const output = record.output;
  const outputRecord =
    output && typeof output === "object" ? (output as Record<string, unknown>) : null;
  const finalText =
    outputRecord && typeof outputRecord.text === "string"
      ? outputRecord.text
      : typeof output === "string"
        ? output
        : typeof record.finalText === "string"
          ? record.finalText
          : "";
  const messages = outputRecord && Array.isArray(outputRecord.transcript)
    ? (outputRecord.transcript as TeamMessage[])
    : Array.isArray(record.messages)
      ? (record.messages as TeamMessage[])
      : [];
  const preciseStatus =
    outputRecord && typeof outputRecord.status === "string" && outputRecord.status
      ? outputRecord.status
      : null;
  const error =
    outputRecord && typeof outputRecord.error === "string" ? outputRecord.error : "";
  const llmCalls =
    typeof record.llmCalls === "number" &&
    Number.isFinite(record.llmCalls) &&
    record.llmCalls >= 0
      ? Math.floor(record.llmCalls)
      : null;
  return {
    ok: true,
    chat: {
      runId: record.runId,
      status:
        preciseStatus ??
        (typeof record.status === "string" && record.status ? record.status : "running"),
      finalText,
      messages,
      error,
      llmCalls,
    },
  };
}

/**
 * Turns so far in a chat: agent messages in the transcript, in order.
 * System messages (approvals, status notes) are not turns — the same
 * rule the transcript itself renders by.
 */
export function countChatTurns(messages: TeamMessage[]): number {
  return messages.filter((message) => !isSystemMessage(message)).length;
}

/**
 * End state in plain words (C4/C7). The reason is always named — the
 * turn cap, the time budget, or the provider failure the server
 * reported — and the transcript is never presented as finished when it
 * stopped early. The final text itself renders separately, below this
 * line; this is only the one-line verdict.
 */
export function chatEndStateText(
  status: string,
  opts?: { finalText?: string; error?: string },
): string {
  switch (status) {
    case "completed":
      return "The chat finished — the final answer is below.";
    case "cap-exceeded":
      return (
        `The chat stopped at the ${AGENT_CHAT_TURN_CAP}-turn limit without a final answer. ` +
        "Everything said so far is above."
      );
    case "budget-exceeded":
      return (
        `The chat stopped at the ${AGENT_CHAT_TIME_BUDGET_MINUTES}-minute limit without a final answer. ` +
        "Everything said so far is above."
      );
    case "failed": {
      const reason = (opts?.error ?? "").trim();
      const named = reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
      if (!named) {
        return "The chat stopped because one of the agents could not answer. Everything said so far is above.";
      }
      const stopped = /[.!?…]$/.test(named) ? named : `${named}.`;
      return `The chat stopped because ${stopped} Everything said so far is above.`;
    }
    case "cancelled":
      return "The chat was stopped. Everything said so far is above.";
    default:
      return "The chat ended. Everything said so far is above.";
  }
}

"use client";

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as React from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { Send, RefreshCw, ArrowLeft, ChevronRight } from "lucide-react";
import { BuilderLayout } from "@/components/layout/BuilderLayout";
import { Button } from "@/components/ui/Button";
import { loadGuestWorkflow, type GuestWorkflow } from "@/lib/guestWorkflow";
import {
  capHistory,
  dedupeSourceNames,
  removeAsked,
  toHistoryPayload,
  type ChatTurn,
} from "@/lib/sandbox/conversation";

// M-3b: the KB file picker is lazy-loaded. It lives at the bottom of the
// right-hand metrics panel and is only needed when the user uploads a
// file, so its chunk stays out of the initial load and arrives after
// hydration. `ssr: false` keeps it out of the initial HTML script list
// (same pattern as C4's TemplateBrowserLazy). Wiring is untouched: the
// same props, the same `onFiles` -> `handleKbUpload`, the same testId
// the D2 drop probe waits for.
//
// NOTE: the loader uses the `{ default: m.DropZone }` shape — Next's
// documented form for a named export. The async boundary is verified
// in the built output (the page chunk calls the async loader) and at
// runtime (the DropZone chunk loads after hydration, never in the
// initial HTML script list).
const DropZone = dynamic(
  () =>
    import("@/components/ui/DropZone").then((m) => ({
      default: m.DropZone,
    })),
  {
    ssr: false,
    loading: () => (
      <div className="bg-[var(--surface-2)] rounded-[2px] border border-[var(--border)] px-3 py-4 text-center text-[11px] text-muted">
        Loading upload…
      </div>
    ),
  },
);

/** Elapsed-ms clock for this page's own timing logs. Module-level on
 * purpose: the timing reads happen in async event handlers, never during
 * render, but the react-hooks/purity rule treats `Date.now()` calls
 * lexically inside the component as render work once the component
 * gains a new call path (the suggestion-chip handler); a module-level
 * wrapper keeps the same `Date.now()` semantics without tripping it. */
const nowMs = (): number => Date.now();

/** One chat bubble. `sources` / `warnings` ride on assistant answers only:
 * the document names the server returned for that answer, and the
 * plain-words notes the server attached to a partial success. */
type ChatMessage = ChatTurn & {
  sources?: string[];
  warnings?: string[];
};

/** Lamp for a trace line, read off the line's own mark: a failed step
 *  is an alarm (red), a passed step is good standing (teal), anything else
 *  (system notes, boot banner) is unmarked grey. Display only — the text
 *  itself is untouched. */
function traceLamp(text: string): string {
  if (text.includes("✗") || text.includes("[ERROR]")) return "lamp-danger";
  if (text.includes("✓")) return "lamp-ok";
  return "lamp-soon";
}

function TestingSandboxInner() {
  const searchParams = useSearchParams();
  const agentId = searchParams?.get("agentId");
  const agentName = searchParams?.get("name") || "Your agent";
  const [input, setInput] = React.useState("");
  // Guest mode: no agentId and a workflow held in this browser (no account).
  // Loaded after mount so the first render matches the server render.
  const [guestWorkflow, setGuestWorkflow] = React.useState<GuestWorkflow | null>(null);
  const isGuestRun = !agentId && guestWorkflow !== null;
  const guestName = guestWorkflow?.name ?? "Your agent";
  const displayName = agentId ? agentName : guestWorkflow ? guestName : agentName;
  const [chatHistory, setChatHistory] = React.useState<ChatMessage[]>([
    { role: "assistant", text: `Connected to ${displayName}. Send a message and I'll run it through your steps, showing each one as it goes.` }
  ]);
  // Suggested questions from the opening call (support workflow, D2):
  // the server's list, minus anything already asked this conversation.
  const [suggestions, setSuggestions] = React.useState<string[]>([]);
  const [askedQuestions, setAskedQuestions] = React.useState<string[]>([]);
  // Plain-words note shown when the greeting could not be loaded; the
  // static "Connected to X" line stays up instead. Never a raw error.
  const [openingNote, setOpeningNote] = React.useState<string | null>(null);
  // Bumped by "Start over" so the opening call runs again for the fresh
  // conversation.
  const [conversationId, setConversationId] = React.useState(0);
  // Opening-call guard: one greeting per conversation, never twice.
  const openingDoneRef = React.useRef(false);
  // True once a user turn exists; the opening handler must not wipe a
  // conversation the user has already started.
  const hasUserTurnRef = React.useRef(false);
  // Initialize logs without timestamps to avoid hydration mismatch
  const [logs, setLogs] = React.useState<any[]>([]);
  const [isTyping, setIsTyping] = React.useState(false);
  // The model that actually answered, read back from the response. This panel
  // used to print "Kimi (HuggingFace Router)" unconditionally, including when
  // no provider answered at all.
  const [engine, setEngine] = React.useState<{ provider: string | null; model: string | null } | null>(null);
  const [recorded, setRecorded] = React.useState(0);
  const [saveStatus, setSaveStatus] = React.useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const lastQuestionRef = React.useRef<string | null>(null);
  const [kbStatus, setKbStatus] = React.useState<{ documents: number; chunks: number } | null>(null);
  const [kbError, setKbError] = React.useState(false);
  // On small screens the trace is a tab, not a hidden panel: below `md` the
  // chat and the trace share the screen and the user picks which to see.
  const [mobileTab, setMobileTab] = React.useState<"chat" | "trace">("chat");
  const [kbUploadBusy, setKbUploadBusy] = React.useState(false);
  const [kbUploadMessage, setKbUploadMessage] = React.useState<string | null>(null);
  const [kbClearBusy, setKbClearBusy] = React.useState(false);
  // Detach-only (2026-12-16): removing files from this test never
  // deletes them from Your Files. While detached, file chat is scoped
  // to no documents; uploading or re-attaching restores access.
  const [filesDetached, setFilesDetached] = React.useState(false);
  const filesDetachedRef = React.useRef(false);
  const setDetached = (value: boolean) => {
    filesDetachedRef.current = value;
    setFilesDetached(value);
  };
  // This agent's files only (2026-12-16): when an agent is loaded, the
  // panel lists/counts ONLY the files selected for that agent, from
  // GET /api/agents/[id]/files — never the whole library. Deleted
  // files never appear. No agent = the Your Files library chat, and
  // the panel says so plainly.
  const [agentFiles, setAgentFiles] = React.useState<{
    scope: string;
    files: Array<{ id: string; name: string; chunks: number }>;
    documents: number;
    chunks: number;
  } | null>(null);

  const refreshKbStatus = React.useCallback(async () => {
    try {
      if (agentId) {
        const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/files`, { credentials: 'include' });
        if (res.ok) {
          const data = await res.json();
          setAgentFiles({
            scope: typeof data.scope === 'string' ? data.scope : 'selected',
            files: Array.isArray(data.files) ? data.files : [],
            documents: typeof data.documents === 'number' ? data.documents : 0,
            chunks: typeof data.chunks === 'number' ? data.chunks : 0,
          });
          setKbStatus({ documents: data.documents ?? 0, chunks: data.chunks ?? 0 });
          setKbError(false);
        } else {
          setKbError(true);
        }
        return;
      }
      const res = await fetch('/api/rag/status', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setKbStatus({
          documents: data.knowledge_base.documents,
          chunks: data.knowledge_base.chunks
        });
        setKbError(false);
      } else {
        setKbError(true);
      }
    } catch (err) {
      console.warn('Failed to fetch KB status:', err);
      setKbError(true);
    }
  }, [agentId]);

  const handleKbClear = () => {
    // Detach from this test session only — NO delete call. The files
    // stay in Your Files; real deletion happens only there.
    setDetached(true);
    setKbUploadMessage('✓ Files removed from this test only — they are still in Your Files');
    setTimeout(() => setKbUploadMessage(null), 4000);
  };

  // Same upload as before, now fed by the DropZone instead of the hidden
  // input: one file at a time, POST /api/rag/upload with the file + name.
  const handleKbUpload = async (file: File | null) => {
    if (!file) return;

    setKbUploadBusy(true);
    setKbUploadMessage(null);

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('name', file.name);

      const res = await fetch('/api/rag/upload', {
        method: 'POST',
        body: formData,
        credentials: 'include', // Send auth cookie
      });

      if (res.ok) {
        const data = await res.json();
        setDetached(false);
        // Attach to THIS agent (2026-12-16): uploading here used to add
        // the file to the library only, while the panel implied the
        // agent could read it. Now it is selected for this agent, so
        // retrieval and suggested questions include exactly it.
        let attached = false;
        if (agentId && typeof data.documentId === 'string' && data.documentId) {
          const attachRes = await fetch(`/api/agents/${encodeURIComponent(agentId)}/files`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ documentId: data.documentId }),
            credentials: 'include',
          }).catch(() => null);
          attached = !!attachRes?.ok;
        }
        setKbUploadMessage(
          agentId
            ? attached
              ? `✓ Added "${data.fileName}" (${data.totalChunks} pieces) and selected it for this agent`
              : `✓ Added "${data.fileName}" to Your Files, but selecting it for this agent failed — pick it in the builder`
            : `✓ Added "${data.fileName}" (${data.totalChunks} pieces)`,
        );
        await refreshKbStatus();
        // Fresh suggestions from the newly attached file, if the user
        // has not started chatting yet.
        if (agentId && attached && !hasUserTurnRef.current) {
          openingDoneRef.current = false;
          setSuggestions([]);
          setConversationId((id) => id + 1);
        }
        setTimeout(() => setKbUploadMessage(null), 4000);
      } else {
        // Never default to "Unauthorized": a Vercel gateway/timeout page or a
        // 404 returns HTML, `res.json()` fails, and the old `|| 'Unauthorized'`
        // fallback blamed auth for what was really a 5xx.
        const raw = await res.text().catch(() => "");
        let errData: { error?: string } = {};
        try {
          errData = raw ? JSON.parse(raw) : {};
        } catch {
          /* non-JSON error page — fall through to the status line below */
        }

        if (res.status === 401) {
          setKbUploadMessage("✗ Session expired — log in again, then retry the upload.");
        } else if (errData.error) {
          setKbUploadMessage(`✗ Upload failed (${res.status}): ${errData.error}`);
        } else {
          const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 140);
          setKbUploadMessage(
            `✗ Upload failed — HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}` +
              (snippet ? ` — ${snippet}` : ""),
          );
        }
      }
    } catch (err) {
      console.error('KB upload error:', err);
      setKbUploadMessage('✗ Connection error during upload');
    } finally {
      setKbUploadBusy(false);
    }
  };

  /**
   * The boot banner is derived rather than stored, so it follows `agentName`
   * without a state write inside an effect. Its timestamps are deliberately
   * blank: those lines predate the client clock and must match SSR output.
   */
  const bootLogs = React.useMemo(
    () => [
      {
        type: "sys",
        text: isGuestRun
          ? `Connected to ${displayName} — running ${displayName}, saved in this browser. Your files are not available as a guest.`
          : agentId
          ? `Connected to ${displayName} — this test reads only the files selected for this agent.`
          : `Connected to ${displayName} — this is your files chat, over all of Your Files.`,
        time: "",
      },
      { type: "sys", text: "Ready. Send a message to try it out.", time: "" },
    ],
    [displayName, isGuestRun],
  );
  const visibleLogs = React.useMemo(() => [...bootLogs, ...logs], [bootLogs, logs]);

  // Guest workflow: read once from this browser. The greeting follows the
  // workflow's name once it is known. The read runs in an async step (not
  // synchronously in the effect body) so the state writes happen in a
  // callback, per the set-state-in-effect rule — behaviour is unchanged.
  React.useEffect(() => {
    if (agentId) return;
    let cancelled = false;
    (async () => {
      const found = loadGuestWorkflow();
      if (cancelled || !found) return;
      setGuestWorkflow(found);
      setChatHistory([
        { role: "assistant", text: `Connected to ${found.name}. Send a message and I'll run it through your steps, showing each one as it goes.` },
      ]);
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  // Greeting on open (support workflow, S1/D4 — interface 1):
  // POST /api/execute {agentId, input: "", opening: true} runs the
  // greet + suggest steps only and returns {output: greeting,
  // suggestions: string[], opening: true, sources: []}. The greeting
  // becomes the FIRST assistant message, replacing the static
  // "Connected to X" line, once per conversation. Guests and the plain
  // file-chat mode have no agentId, so they keep the static line.
  // If the call fails, the static line stays and a plain-words note
  // says so — never a bare technical error. The server side of this
  // call is Lane A's; this tree's route still rejects an empty input,
  // so until Lane A lands the fallback is what the user sees.
  React.useEffect(() => {
    if (!agentId) return;
    if (openingDoneRef.current) return;
    openingDoneRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, input: '', opening: true, test: true, ...(filesDetachedRef.current ? { filesDetached: true } : {}) }),
          credentials: 'include',
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        const greeting = typeof data.output === 'string' ? data.output.trim() : '';
        const suggested = Array.isArray(data.suggestions)
          ? data.suggestions.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          : [];
        const warnings = Array.isArray(data.warnings)
          ? data.warnings.filter((w: unknown): w is string => typeof w === 'string' && w.trim().length > 0)
          : [];
        if (!res.ok || !greeting) {
          setOpeningNote("I couldn't load the greeting just now — you can still send a message and I'll answer.");
          return;
        }
        // Never wipe a conversation the user has already started while
        // the greeting was in flight.
        if (!hasUserTurnRef.current) {
          setChatHistory([
            {
              role: 'assistant',
              text: greeting,
              ...(warnings.length ? { warnings } : {}),
            },
          ]);
          setSuggestions(removeAsked(suggested, new Set(askedQuestions)));
        }
      } catch {
        if (cancelled) return;
        setOpeningNote("I couldn't load the greeting just now — you can still send a message and I'll answer.");
      }
    })();
    return () => {
      cancelled = true;
    };
    // Runs once per conversation: on open, and again after Start over
    // bumps conversationId. askedQuestions is read only for the fresh
    // conversation, where Start over has just cleared it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, conversationId]);

  // Chips still on offer: the server's suggestions minus the questions
  // already asked this conversation. No regeneration call — the row
  // just shrinks as questions are asked.
  const visibleSuggestions = React.useMemo(
    () => removeAsked(suggestions, new Set(askedQuestions)),
    [suggestions, askedQuestions],
  );

  // Fetch knowledge base status — login-only, so guests never fetch it.
  React.useEffect(() => {
    if (isGuestRun) return;
    void refreshKbStatus();
    // Refresh status every 5 seconds — agent-scoped when an agent is
    // loaded, so a file deleted in Your Files disappears here too.
    const interval = setInterval(() => void refreshKbStatus(), 5000);
    return () => clearInterval(interval);
  }, [isGuestRun, refreshKbStatus]);

  /**
   * Every execution is written to the run history so Monitoring & Control has
   * real numbers to show. Fire-and-forget: a monitoring failure must never be
   * able to fail the test it is recording.
   *
   * H17: this is ONLY for runs the server does not record itself — the
   * /api/rag/chat turns below and saved sessions. Runs that go through
   * POST /api/execute are recorded once on the server (see runWorkflow),
   * so this page must not post them again or each run counts twice.
   */
  const recordRun = async (
    kind: "exec" | "session",
    payload: {
      input: string;
      output: string;
      status: "success" | "failed";
      durationMs?: number;
      sourceCount?: number;
      provider?: string | null;
      model?: string | null;
      error?: string | null;
    },
  ): Promise<boolean> => {
    try {
      const res = await fetch("/api/agents/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ kind, agentId, agentName, ...payload }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) return false;
      setRecorded((count) => count + 1);
      return true;
    } catch {
      // Recording is best-effort; the run itself already happened.
      return false;
    }
  };

  const runQuestion = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || isTyping) return;

    lastQuestionRef.current = question;
    hasUserTurnRef.current = true;
    setChatHistory((prev) => [...prev, { role: "user", text: question }]);
    setInput("");
    setIsTyping(true);

    const startedAt = nowMs();
    const stamp = () => new Date().toLocaleTimeString();

    // Conversation context (support workflow, D3/S6): the last 10 turns
    // travel with every /api/execute call so follow-ups can refer back
    // to earlier turns. The static "Connected to X" line is not a real
    // turn and never goes with them; the greeting, once loaded, does.
    const historyTurns = [...chatHistory, { role: "user", text: question }].filter(
      (turn) => !turn.text.startsWith("Connected to "),
    );
    const history = toHistoryPayload(capHistory(historyTurns, 10));

    // No topK in any sandbox request below: the server resolves the
    // saved workspace default (Settings → file pieces), then 3. A
    // hardcoded topK here silently overrode that saved choice.
    // Trace lines are appended only after their step actually runs — the
    // old code logged Node 1/2 before the fetch started, so a failed run
    // still read as half-executed.
    if (agentId) {
      setEngine({ provider: 'Starting…', model: null })
      setLogs((prev) => [...prev, { type: 'sys', text: 'Starting…', time: stamp() }])
      try {
        const execRes = await fetch('/api/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, input: question, history, test: true, ...(filesDetached ? { filesDetached: true } : {}) }),
          credentials: 'include',
        })
        const elapsedMs = nowMs() - startedAt
        const execData = await execRes.json().catch(() => ({}))
        if (!execRes.ok) {
          // A failed run shows the step's own error in plain words (the
          // error field) — never a stack trace, raw JSON, or a provider
          // dump. The step record in the trace panel keeps the detail.
          const reason =
            typeof execData.error === 'string' && execData.error.trim()
              ? execData.error.trim()
              : 'Something went wrong — please try again.'
          setIsTyping(false)
          setEngine(null)
          setChatHistory((prev) => [...prev, { role: 'assistant', text: reason }])
          setLogs((prev) => [...prev, { type: 'exec', text: `[Run] ✗ ${reason}`, time: stamp() }])
          // H17: no client-side record — POST /api/execute already wrote
          // the one `workflow_runs` row for this run on the server.
          return
        }
        const answer = execData.output || 'No answer was generated.'
        const provider = execData.provider ?? null
        const model = execData.model ?? null
        setEngine({ provider, model })
        setIsTyping(false)
        // Sources (D5): only the document names the server returned, each
        // once, in returned order. Warnings ride on the answer as
        // plain-words notes (the A4 partial-success display).
        const sourceNames = dedupeSourceNames(Array.isArray(execData.sources) ? execData.sources : [])
        const answerWarnings = Array.isArray(execData.warnings)
          ? execData.warnings.filter((w: unknown): w is string => typeof w === 'string' && w.trim().length > 0)
          : []
        setChatHistory((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: answer,
            ...(sourceNames.length ? { sources: sourceNames } : {}),
            ...(answerWarnings.length ? { warnings: answerWarnings } : {}),
          },
        ])
        const traceLogs = Array.isArray(execData.trace)
          ? execData.trace.map((step: any) => ({ type: 'exec', text: `[${step.name}] ${step.summary} (${step.durationMs ?? 0} ms)`, time: stamp() }))
          : []
        setLogs((prev) => [...prev, ...traceLogs])
        // H17: no client-side record — POST /api/execute already wrote the
        // one `workflow_runs` row for this run on the server, so the run is
        // already in past runs.
        setRecorded((count) => count + 1)
        setLogs((prev) => [...prev, { type: 'sys', text: `Saved in past runs (${elapsedMs} ms).`, time: stamp() }])
      } catch (err) {
        const elapsedMs = nowMs() - startedAt
        const reason = err instanceof Error ? err.message : 'network failure'
        setIsTyping(false)
        setEngine(null)
        setChatHistory((prev) => [...prev, { role: 'assistant', text: 'Connection error — your message did not reach the agent. Please try again.' }])
        setLogs((prev) => [...prev, { type: 'exec', text: `[ERROR] Network failure after ${elapsedMs} ms: ${reason}`, time: stamp() }])
        // H17: a failed fetch never reached the server, so no execution
        // happened and no row is recorded.
      }
      return
    }

    // Guest run: the workflow lives in this browser, not on an account.
    // It runs statelessly through POST /api/execute with the workflow
    // itself — nothing is saved, and the step-by-step record comes back
    // exactly like a signed-in run (trace included even on failure).
    if (guestWorkflow) {
      setEngine({ provider: 'Starting…', model: null })
      setLogs((prev) => [...prev, { type: 'sys', text: 'Starting…', time: stamp() }])
      try {
        const execRes = await fetch('/api/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workflow: guestWorkflow.workflow, input: question }),
          credentials: 'include',
        })
        const elapsedMs = nowMs() - startedAt
        const execData = await execRes.json().catch(() => ({}))
        const traceLogs = Array.isArray(execData.trace)
          ? execData.trace.map((step: any) => ({ type: 'exec', text: `[${step.name}] ${step.summary} (${step.durationMs ?? 0} ms)`, time: stamp() }))
          : []
        const ragFailed = Array.isArray(execData.trace) && execData.trace.some((step: any) => step.type === 'rag' && step.ok === false)
        const guestNotes = [
          { type: 'sys', text: 'Guest runs are not saved — log in to keep past runs.', time: stamp() },
          ...(ragFailed
            ? [{ type: 'sys', text: 'Your files are not available as a guest — log in to add files and use the file-search step.', time: stamp() }]
            : []),
        ]
        if (!execRes.ok) {
          const reason = execData.error || `HTTP ${execRes.status}`
          setIsTyping(false)
          setEngine(null)
          setChatHistory((prev) => [...prev, { role: 'assistant', text: `Error: ${reason}` }])
          setLogs((prev) => [...prev, ...traceLogs, { type: 'exec', text: `[Run] ✗ ${reason}`, time: stamp() }, ...guestNotes])
          return
        }
        const answer = execData.output || 'No answer was generated.'
        const provider = execData.provider ?? null
        const model = execData.model ?? null
        setEngine({ provider, model })
        setIsTyping(false)
        setChatHistory((prev) => [...prev, { role: 'assistant', text: answer }])
        setLogs((prev) => [
          ...prev,
          ...traceLogs,
          { type: 'sys', text: `Finished in ${elapsedMs} ms.`, time: stamp() },
          ...guestNotes,
        ])
      } catch (err) {
        const elapsedMs = nowMs() - startedAt
        const reason = err instanceof Error ? err.message : 'network failure'
        setIsTyping(false)
        setEngine(null)
        setChatHistory((prev) => [...prev, { role: 'assistant', text: 'Connection error — your message did not reach the agent. Please try again.' }])
        setLogs((prev) => [...prev, { type: 'exec', text: `[ERROR] Network failure after ${elapsedMs} ms: ${reason}`, time: stamp() }])
      }
      return
    }

    setEngine({ provider: 'Looking in your files…', model: null })
    setLogs((prev) => [...prev, { type: 'sys', text: 'Looking in your files…', time: stamp() }])

    try {
      const chatRes = await fetch("/api/rag/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, ...(filesDetached ? { documentIds: [] } : {}) }),
        credentials: "include",
      });

      const elapsedMs = nowMs() - startedAt;

      if (!chatRes.ok) {
        const errData = await chatRes.json().catch(() => ({}));
        const reason: string = errData.error || `HTTP ${chatRes.status}`;

        setIsTyping(false);
        setEngine(null);
        setChatHistory((prev) => [...prev, { role: "assistant", text: `Error: ${reason}` }]);
        setLogs((prev) => [
          ...prev,
          { type: "exec", text: `[Your files] ✗ ${reason}`, time: stamp() },
          { type: "sys", text: `Didn't finish — stopped after ${elapsedMs} ms.`, time: stamp() },
        ]);

        await recordRun("exec", {
          input: question,
          output: reason,
          status: "failed",
          durationMs: elapsedMs,
          error: reason,
        });
        return;
      }

      const chatData = await chatRes.json();
      const sources: Array<{ similarity?: number }> = Array.isArray(chatData.sources)
        ? chatData.sources
        : [];
      const provider: string | null = chatData.provider ?? null;
      const model: string | null = chatData.model ?? null;
      const answer: string = chatData.answer || "No answer was generated.";
      const engineLabel = model || provider || "not set yet";

      setEngine({ provider, model });
      setIsTyping(false);
      setChatHistory((prev) => [...prev, { role: "assistant", text: answer }]);

      const topSimilarity = Number(sources[0]?.similarity ?? 0);
      // No agent is loaded here, so there is no workflow graph and no Node
      // 1–4 to report on. Log the two steps that really happened — retrieval
      // and the chat completion — and say so plainly.
      setLogs((prev) => [
        ...prev,
        sources.length > 0
          ? {
              type: "exec",
              text: `[Your files] ✓ Found ${sources.length} piece(s) (best match ${(topSimilarity * 100).toFixed(1)}%).`,
              time: stamp(),
            }
          : {
              type: "exec",
              text: "[Your files] No matching pieces — answering without your files.",
              time: stamp(),
            },
        {
          type: "exec",
          text: `[Answer] ✓ Written by ${engineLabel} in ${elapsedMs} ms.`,
          time: stamp(),
        },
      ]);

      const recordedOk = await recordRun("exec", {
        input: question,
        output: answer,
        status: "success",
        durationMs: elapsedMs,
        sourceCount: sources.length,
        provider,
        model,
      });
      setLogs((prev) => [
        ...prev,
        { type: "sys", text: recordedOk ? "Saved in past runs." : "Finished, but saving it in past runs failed.", time: stamp() },
      ]);
    } catch (err) {
      const elapsedMs = nowMs() - startedAt;
      const reason = err instanceof Error ? err.message : "network failure";

      console.error("Sandbox RAG chat error:", err);
      setIsTyping(false);
      setEngine(null);
      setChatHistory((prev) => [
        ...prev,
        { role: "assistant", text: "Connection error — could not reach the answering service. Please try again." },
      ]);
      setLogs((prev) => [
        ...prev,
        { type: "exec", text: `[ERROR] Network failure after ${elapsedMs} ms: ${reason}`, time: stamp() },
      ]);

      await recordRun("exec", {
        input: question,
        output: reason,
        status: "failed",
        durationMs: elapsedMs,
        error: reason,
      });
    }
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    void runQuestion(input);
  };

  /**
   * Clicking a suggested question (S2/D2) sends it through the normal
   * pipeline exactly as if it had been typed, and takes it off the chip
   * row for the rest of the conversation. No regeneration call.
   */
  const handleSuggestionClick = (question: string) => {
    setAskedQuestions((prev) => (prev.includes(question) ? prev : [...prev, question]));
    void runQuestion(question);
  };

  /**
   * "Run Agent" re-executes the last question. It used to call the reset
   * handler, so the button that said Run quietly threw the session away.
   */
  const handleRerun = () => {
    const last = lastQuestionRef.current;
    if (!last) {
      setLogs((prev) => [
        ...prev,
        {
          type: "sys",
          text: "Nothing to run yet — send a message first, then Run repeats it.",
          time: new Date().toLocaleTimeString(),
        },
      ]);
      return;
    }
    void runQuestion(last);
  };

  /** Saves the whole conversation to the run history, where the dashboard can read it back. Guests have no run history — say so plainly instead of posting to a login-only endpoint. */
  const handleSaveSession = async () => {
    if (isGuestRun) {
      setSaveStatus("error");
      setSaveError("Log in to save chats — guest chats are not saved.");
      window.setTimeout(() => setSaveStatus("idle"), 6000);
      return;
    }
    if (chatHistory.length < 2) {
      setSaveStatus("error");
      setSaveError("Nothing to save yet — run at least one exchange first.");
      window.setTimeout(() => setSaveStatus("idle"), 6000);
      return;
    }

    const transcript = chatHistory
      .map((message) => `${message.role === "user" ? "User" : "Agent"}: ${message.text}`)
      .join("\n");

    setSaveStatus("saving");
    setSaveError(null);

    try {
      const res = await fetch("/api/agents/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          kind: "session",
          agentId,
          agentName,
          input: transcript,
          output: chatHistory[chatHistory.length - 1]?.text ?? "",
          status: "success",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);

      setSaveStatus("saved");
      window.setTimeout(() => setSaveStatus("idle"), 4000);
    } catch (err) {
      setSaveStatus("error");
      setSaveError(err instanceof Error ? err.message : "Could not save the session.");
      window.setTimeout(() => setSaveStatus("idle"), 8000);
    }
  };

  const handleReset = () => {
    lastQuestionRef.current = null;
    hasUserTurnRef.current = false;
    setEngine(null);
    setSaveStatus("idle");
    setSaveError(null);
    // Start over (S6): a fresh conversation — turns, asked questions and
    // suggestions are cleared, and the opening call runs again for the
    // new conversation (conversationId bump re-runs the opening effect).
    setAskedQuestions([]);
    setSuggestions([]);
    setOpeningNote(null);
    openingDoneRef.current = false;
    setChatHistory([
      { role: "assistant", text: `Connected to ${displayName}. Send a message and I'll run it through your steps, showing each one as it goes.` }
    ]);
    // Dropping the trace returns the right-hand panel to its boot banner.
    setLogs([]);
    setConversationId((id) => id + 1);
  };

  return (
    <BuilderLayout
      title={`Try it out: ${displayName}`}
      subtitle="Send a message and watch each step run, one by one. If this agent asks another of your agents, the record shows who was asked and what they answered."
      onRun={handleRerun}
      runLabel="Run again"
      isRunning={isTyping}
      onSave={handleSaveSession}
      saveLabel="Save chat"
      isSaving={saveStatus === "saving"}
      autoSaveStatus={saveStatus}
      autoSaveError={saveError}
    >
      <div className="absolute inset-0 flex flex-col select-none bg-[var(--bg)]">
        {/* Small screens: Chat / Steps tabs. The record used to be hidden
            below `md` with no way to see it at all. */}
        <div className="flex md:hidden border-b border-[var(--border)] bg-[var(--surface)]" role="tablist" aria-label="Sandbox view">
          <button role="tab" aria-selected={mobileTab === "chat"} onClick={() => setMobileTab("chat")} className={`flex-1 px-4 py-2 text-xs font-semibold ${mobileTab === "chat" ? "text-accent border-b-2 border-accent" : "text-muted"}`}>Chat</button>
          <button role="tab" aria-selected={mobileTab === "trace"} onClick={() => setMobileTab("trace")} className={`flex-1 px-4 py-2 text-xs font-semibold ${mobileTab === "trace" ? "text-accent border-b-2 border-accent" : "text-muted"}`}>Steps</button>
        </div>
        <div className="flex flex-1 min-h-0">
        {/* Left chat panel */}
        <div className={`${mobileTab === "chat" ? "flex" : "hidden"} md:flex flex-1 flex-col min-w-0 border-r border-border text-left relative`}>
          <div className="h-11 px-4 border-b border-[var(--border)] flex items-center justify-between bg-[var(--surface)]">
            <div className="flex items-center gap-2">
              <Link
                href={
                  agentId
                    ? `/workflow-builder?agentId=${encodeURIComponent(agentId)}&agentName=${encodeURIComponent(agentName)}`
                    : "/workflow-builder"
                }
                className="text-muted hover:text-[var(--accent)] p-1 rounded-[2px] transition-colors flex items-center gap-1 text-xs"
              >
                <ArrowLeft className="icon-xs" /> Back to the builder
              </Link>
            </div>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="sm" onClick={handleReset} className="h-7 text-[10px] font-semibold text-muted hover:text-accent">
                <RefreshCw className="h-3 w-3 mr-1" />
                Start over
              </Button>
            </div>
          </div>

          {/* Messages feed */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {chatHistory.map((msg, i) => (
              <div key={i} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
                <div
                  className={`max-w-[80%] rounded-[2px] p-3.5 text-xs leading-relaxed break-words border ${
                    msg.role === "user"
                      ? "border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] font-semibold"
                      : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                  }`}
                >
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
                    {msg.role === "user" ? "You" : displayName}
                  </div>
                  {msg.text}
                  {/* Sources (D5): only under answers the server returned
                      document names for — each name once, in order.
                      No sources, no line. */}
                  {msg.role === "assistant" && msg.sources && msg.sources.length > 0 && (
                    <div className="mt-2 text-[11px] text-muted">
                      Sources: {msg.sources.join(", ")}
                    </div>
                  )}
                  {/* Partial-success notes ride on the answer itself. */}
                  {msg.role === "assistant" &&
                    msg.warnings &&
                    msg.warnings.map((warning, j) => (
                      <div key={j} className="mt-2 text-[11px] text-muted">
                        Note: {warning}
                      </div>
                    ))}
                </div>
              </div>
            ))}
            {isTyping && (
              <div className="flex justify-start">
                <div className="max-w-[80%] rounded-[2px] p-3 bg-[var(--surface)] border border-[var(--border)] flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 rounded-[2px] bg-accent animate-bounce" />
                  <span className="h-1.5 w-1.5 rounded-[2px] bg-accent animate-bounce [animation-delay:0.2s]" />
                  <span className="h-1.5 w-1.5 rounded-[2px] bg-accent animate-bounce [animation-delay:0.4s]" />
                </div>
              </div>
            )}
          </div>

          {/* Greeting-load note (plain words, only when the opening call
              failed) and the suggested-question chips (S2/D2). The row
              sits under the greeting, above the input, and shrinks as
              questions are asked — no chips at all when the server sent
              none. */}
          {openingNote && (
            <div className="px-4 pb-2 text-[11px] text-muted">{openingNote}</div>
          )}
          {visibleSuggestions.length > 0 && (
            <div className="px-4 pb-3 bg-[var(--surface-2)]">
              <div className="text-[11px] font-semibold text-muted pb-2">Suggested questions for {displayName}</div>
              <div className="flex flex-wrap gap-2">
                {visibleSuggestions.map((question) => (
                  <button
                    key={question}
                    type="button"
                    onClick={() => handleSuggestionClick(question)}
                    disabled={isTyping}
                    className="rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs text-[var(--text)] hover:border-[var(--accent)] disabled:opacity-50"
                  >
                    {question}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Input Box */}
          <form onSubmit={handleSend} className="p-4 border-t border-[var(--border)] bg-[var(--surface)] flex gap-2">
            <input
              type="text"
              placeholder={`Message ${displayName}…`}
              className="input flex-1 px-3.5 py-2 text-xs"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={isTyping}
            />
            <Button type="submit" size="sm" disabled={isTyping} aria-label="Send message">
              <Send className="icon-xs" />
            </Button>
          </form>
        </div>

        {/* Right step-by-step record panel */}
        <div className={`${mobileTab === "trace" ? "flex" : "hidden"} md:flex w-full md:w-95 flex-col border-l border-border bg-surface text-left`}>
          <div className="h-11 px-4 border-b border-[var(--border)] flex items-center justify-between bg-[var(--surface)] shrink-0">
            <span className="text-xs font-bold text-foreground">Step-by-step record</span>
          </div>

          {/* Step-by-step record items */}
          <div className="flex-1 overflow-y-auto px-4 py-2">
            {visibleLogs.map((log, i) => (
              <div key={i} className="ruled-row flex items-start gap-3 py-2 text-[11px] font-mono leading-normal">
                <span className={`lamp mt-1 ${traceLamp(log.text)}`} />
                <span className="text-[10px] text-muted shrink-0 mt-0.5">{log.time || "—"}</span>
                <div className="flex flex-col min-w-0">
                  {log.type === "sys" ? (
                    <span className="text-accent font-semibold break-words">{log.text}</span>
                  ) : (
                    <span className="text-foreground/90 break-words">{log.text}</span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* Metrics summary */}
          <div className="p-4 border-t border-[var(--border)] bg-[var(--surface)] text-[10px] text-muted space-y-3">
            {/* Which model answered is detail, not the headline: it lives
                behind "More options" and still works exactly as before. */}
            <details>
              <summary className="cursor-pointer font-semibold text-[var(--text)]">More options</summary>
              <div className="space-y-3 pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0">Answered by:</span>
              <span
                className={`font-mono font-bold truncate min-w-0 ${engine ? "text-[var(--text)]" : "text-muted"}`}
                title={
                  engine
                    ? [engine.provider, engine.model].filter(Boolean).join(" — ")
                    : undefined
                }
              >
                {engine ? engine.model || engine.provider || "not set yet" : "not run yet"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0">Service:</span>
              <span className={`font-mono font-bold truncate min-w-0 ${engine?.provider ? "text-[var(--text)]" : "text-muted"}`}>
                {engine?.provider || "—"}
              </span>
            </div>
              </div>
            </details>
            <div className="flex items-center justify-between">
              <span>Runs saved:</span>
              <span className="font-mono font-bold text-[var(--text)]">{recorded}</span>
            </div>
            <Link
              href="/dashboard/analytics"
              className="inline-flex items-center gap-0.5 pt-1 text-[9px] font-semibold text-accent hover:underline"
            >
              See past runs
              <ChevronRight className="h-3 w-3" aria-hidden />
            </Link>
            
            {/* Your files status & upload — login-only. Guests see the
                plain line instead of upload buttons that would 401. */}
            <div className="pt-2 border-t border-border/30 space-y-2">
              {isGuestRun ? (
                <div className="flex items-center justify-between">
                  <span>Your files:</span>
                  <span className="status-line">Log in to add files</span>
                </div>
              ) : (
              <>
              <div className="flex items-center justify-between">
                <span>{agentId ? "This agent's files:" : "All your files:"}</span>
                <span className="status-line">
                  <span className={`lamp ${kbStatus && kbStatus.chunks > 0 && !filesDetached ? "lamp-ok" : "lamp-soon"}`} />
                  {filesDetached
                    ? "Detached from this test"
                    : kbStatus
                      ? kbStatus.chunks > 0
                        ? `Ready (${kbStatus.chunks} pieces)`
                        : agentId
                          ? "No files selected for this agent"
                          : "No files yet"
                      : kbError
                        ? "Could not be loaded"
                        : "Loading…"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Files:</span>
                <span className="font-mono font-bold text-[var(--text)]">{kbStatus ? kbStatus.documents : "—"}</span>
              </div>
              {agentId && agentFiles && (
                agentFiles.files.length > 0 ? (
                  <ul className="space-y-1">
                    {agentFiles.files.map((file) => (
                      <li key={file.id} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate text-[var(--text)]">{file.name}</span>
                        <span className="shrink-0 text-muted">{file.chunks} pieces</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[10px] leading-relaxed text-muted">
                    This agent reads no files. Add one below and it will be selected for this agent only.
                  </p>
                )
              )}
              {agentId && agentFiles?.scope === 'all' && (
                <p className="text-[10px] leading-relaxed text-muted">
                  This agent's file step is set to All your files, so it can read every file above.
                </p>
              )}
              
              {/* Upload / Clear — drop a file onto this area, or tap it to
                  browse. Same handleKbUpload as the old Upload button. */}
              <div className="mt-3 pt-3 border-t border-border/30 space-y-2">
                <DropZone
                  accept=".txt,.pdf,.md"
                  disabled={kbUploadBusy}
                  onFiles={(files) => void handleKbUpload(files[0] ?? null)}
                  title="Drop a file here, or tap to browse"
                  hint="TXT, PDF and MD — up to 20 MB"
                  compact
                  testId="sandbox-dropzone"
                />
                {kbStatus && kbStatus.chunks > 0 && !filesDetached && (
                  <button
                    onClick={handleKbClear}
                    disabled={kbUploadBusy || kbClearBusy}
                    className="btn btn-danger w-full"
                  >
                    Remove files from this test
                  </button>
                )}
                {filesDetached && (
                  <button
                    onClick={() => setDetached(false)}
                    className="btn w-full"
                  >
                    Use my files in this test again
                  </button>
                )}
                <p className="text-[10px] leading-relaxed text-muted">
                  Removing files here only detaches them from this test — answers and suggested questions then use no files. To delete a file for good, use Your Files.
                </p>
                {kbUploadMessage && (
                  <div className={kbUploadMessage.startsWith('✓') ? 'notice' : 'notice-danger'}>
                    {kbUploadMessage}
                  </div>
                )}
              </div>
              </>
              )}
            </div>
          </div>
        </div>
      </div>
      </div>
    </BuilderLayout>
  );
}

export default function TestingSandboxPage() {
  return (
    <React.Suspense fallback={<div className="h-screen w-screen flex items-center justify-center bg-background text-muted text-sm">Loading…</div>}>
      <TestingSandboxInner />
    </React.Suspense>
  );
}

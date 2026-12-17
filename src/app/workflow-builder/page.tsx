"use client";

/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps */

import * as React from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import type { Node, Edge } from "reactflow";

import { BuilderLayout } from "@/components/layout/BuilderLayout";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import {
  Trash2,
  Send,
  Bot,
  Plus,
  Undo2,
  Redo2,
  FileText,
  X,
  ChevronDown,
  Copy,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import { connectionForNode } from "@/components/icons/app-icons";
import { TypeIcon, TypeIconTile } from "@/components/builder/NodeTypeIcon";
import { FilesPanel } from "@/components/builder/FilesPanel";
import {
  formAnswerText,
  normaliseFormFields,
} from "@/components/builder/FormFieldBuilder";
import { StepInspector, mergeInspectorSave } from "@/components/builder/StepInspector";
import { ProviderKeyField } from "@/components/byok/ProviderKeyField";
import type { FormFieldDef } from "@/lib/triggers/forms";
import { clearByokKey, loadByokKey, saveByokKey } from "@/lib/byok";
import {
  NODE_CATALOG,
  QUICK_COMMANDS,
  applyActions,
  findFreeSlot,
  labelOf,
  planAddNode,
  runKimiCommand,
  toCanvasType,
  toPersistedType,
  typeOf,
  uniqueLabel,
} from "@/lib/workflow/kimiEngine";
import {
  defaultVersion,
  getNodeType,
  listNodeTypes,
  type NodeDescription,
  type NodeProperty,
} from "@/lib/nodes";
import { mergeWorkflow } from "@/lib/workflow/mergeWorkflow";
import { canonicalizeWorkflow, isExecutableNodeType, type WorkflowDefinition } from "@/lib/workflow/canonical";
import { guestBlockedReason } from "@/lib/workflow/guestValidation";
import {
  builderGraphIssues,
  canvasFromWorkflow,
  workflowPayloadFromCanvas,
  type GraphLevelFields,
} from "@/lib/workflow/builderCheck";
import { evaluateCondition } from "@/lib/workflow/condition";
import dynamic from "next/dynamic";
/**
 * M-3a (MERGE-8): the copilot loads on demand (C4 deferred). It only
 * renders after the user opens it, so it is kept out of the initial
 * bundle; the panel placeholder below is what shows while its chunk
 * loads. `ssr: false` — the panel is interaction-only, never first
 * paint, and the page itself is a client component.
 */
const CopilotPanel = dynamic(() => import("@/components/copilot/CopilotPanel"), {
  ssr: false,
  loading: () => (
    <div className="panel p-4" role="status" aria-label="Loading helper">
      <p className="text-xs font-semibold">Loading helper…</p>
      <p className="mt-1 text-xs leading-relaxed text-muted">
        The helper panel is loading.
      </p>
    </div>
  ),
});

/**
 * G2 (gap-close): the canvas loads on demand (C4's CopilotPanel pattern).
 * It only renders the workflow graph, so `ssr: false` is safe — the page
 * itself is a client component, and the skeleton below is what shows
 * while the React Flow chunk loads. The canvas IS the first paint, so
 * the skeleton fills the canvas box instead of leaving a blank hole.
 */
const CanvasLoadingSkeleton = () => (
  <div
    data-testid="canvas-loading"
    className="absolute inset-0 flex items-center justify-center p-6"
    role="status"
    aria-label="Loading the canvas"
  >
    <div className="panel max-w-md px-6 py-5 text-center">
      <p className="text-sm font-semibold text-[var(--text)]">Loading the canvas…</p>
      <p className="mt-2 text-xs leading-relaxed text-muted">
        Your steps appear in a moment.
      </p>
    </div>
  </div>
);

const WorkflowCanvas = dynamic(() => import("@/components/builder/WorkflowCanvas"), {
  ssr: false,
  loading: () => <CanvasLoadingSkeleton />,
});
import { CredentialPicker } from "@/components/credentials/CredentialPicker";
import type { FidelityContext } from "@/lib/workflow/saveFidelity";
import { hashValue, runnableGraphFingerprint } from "@/lib/workflow/graphHash";
import { readGuestWorkflow, saveGuestWorkflow, type GuestWorkflowStore } from "@/lib/guestWorkflow";
import { AGENT_ROLES } from "@/lib/agents/validation";
import {
  agentLiveLabel,
  agentStatusLabel,
  agentToggleLabel,
  normalizeAgentStatus,
  publishAgent,
  toggleAgentStatus,
} from "@/lib/agents/status";
import { MAX_PROMPT_CHARS } from "@/lib/inputLimits";
import {
  deriveGreeting,
  derivePersona,
  deriveTone,
  isAgentPersona,
  type AgentPersona,
} from "@/lib/workflow/persona";
import {
  hapticError,
  hapticSuccess,
  houseSpringTransition,
  inspectorMode,
} from "@/lib/motion/spring";


/** Narrow canvas: below this React Flow width the whole-graph fit shrinks
 * cards unreadably small at 390px (B7), so fits target a subset instead.
 * 640 matches the Tailwind `sm` breakpoint (the minimap hides below it). */
const NARROW_FIT_WIDTH = 640;


// ── Agent-naming (Job 1, Lane B): builder identity helpers ─────────────
// Pure helpers, free of React: the phase-3 case file
// (tests/phase3/cases/agent-naming-builder.cjs) extracts and runs them
// in plain node, so they are the tested statement of the builder's
// naming and prompt rules. The component below only wires them in.

/** A guest draft as the builder stores it: the base store plus the
 *  persona, which GuestWorkflowStore does not declare (that file is
 *  outside this lane's frozen set, so the extra field rides on the
 *  same JSON the helper already stringifies). */
type GuestDraftWithPersona = GuestWorkflowStore & { persona?: AgentPersona };

/** True when a stored name is the builder's placeholder, numbered or not. */
function isUntitledAgentName(name: string | null | undefined): boolean {
  if (!name) return true;
  const trimmed = name.trim();
  return trimmed === "Untitled Draft" || /^Untitled Draft \(\d+\)$/.test(trimmed);
}

/**
 * Name precedence (N1): a name the user typed (the ?agentName= the
 * builder was opened with) wins; then the persona name — the explicit
 * name in the prompt, else the derived name (Lane A improves the
 * derivation itself; this function only orders the sources); then the
 * placeholder, only when the prompt supplies no name at all.
 */
function resolveBuilderAgentName(userTypedName: string, personaName: string | null): string {
  const typed = (userTypedName || "").trim();
  if (typed && !isUntitledAgentName(typed)) return typed;
  if (personaName && personaName.trim()) return personaName.trim();
  return "Untitled Draft";
}

/** The stored prompt, capped at MAX_PROMPT_CHARS (N2). */
function capBuilderPrompt(prompt: string): string {
  return (prompt || "").slice(0, MAX_PROMPT_CHARS);
}

/**
 * A PATCH update renames only to repair a placeholder: the stored name
 * is still "Untitled Draft (N)" and the persona now supplies a real
 * one. A real stored name is never overwritten by a pasted prompt — the
 * old "send no name on update" rule stays for every other agent.
 */
function shouldSendNameOnUpdate(storedName: string | null, personaName: string | null): boolean {
  return Boolean(personaName && personaName.trim()) && isUntitledAgentName(storedName);
}

/**
 * Agent Start/Pause (Job 6, Lane B — S1/S2). M-3a (MERGE-8): the trio
 * below used to be defined here, byte-identical to the agents list
 * copy; both now live in one place, `src/lib/agents/status.ts`
 * (M-2), and this page imports them. The phase-3 case file pins the
 * shared module's table, and the strip below renders through it, so
 * the two surfaces can never disagree about what an agent's state is
 * called. A paused agent is never "Draft".
 */




/** Plain kind name shown on a step card. Built-in kinds get plain words;
 *  automation steps get a plain reading of their display name where one
 *  exists, otherwise the display name itself. Display only — the stored
 *  type is untouched. */
const PLAIN_KIND_NAMES: Record<string, string> = {
  Input: "Start",
  "LLM Node": "AI step",
  "RAG Node": "Your files",
  "API Node": "Web call",
  Condition: "Choice",
  Output: "Answer",
  Webhook: "Link start",
  "Schedule Trigger": "Timed start",
  "Manual Trigger": "Button start",
  "Form Trigger": "Form start",
  "Error Trigger": "Error start",
  "Execute Workflow Trigger": "Asked by another agent",
  "Respond To Webhook": "Reply to the link",
  "Execute Workflow": "Ask another agent",
  "Ask a Teammate": "Ask another agent",
  "HTTP Request": "Web call",
  "Split In Batches": "In small groups",
  Code: "Run code",
  Set: "Set values",
  If: "Choice",
  Switch: "Choice",
  Merge: "Join flows",
  Wait: "Pause",
};
const plainKindName = (type?: string) => (type ? PLAIN_KIND_NAMES[type] ?? type : "");


// ── Properties-driven settings fields (registry nodes) ────────────────────
// The settings panel for an automation node is rendered from the node's
// `properties` array, not hand-built per node: one field per property, with
// the control chosen by the property's type and its default as the value
// when the node has nothing saved yet. This is the same shape the registry
// descriptions are written in, so a new node type gets a working panel
// for free.



// ── Lane C (T3): the hosted form link ─────────────────────────────────────
// workflowId IS the agent id: the hosted form page (/form/[workflowId]) loads
// the agent by that id, so the link is /form/<agentId>. Until the flow is
// saved there is no agent id, so there is no link yet.
function FormLinkBox({ agentId }: { agentId: string | null }) {
  const [origin, setOrigin] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  const [copyFailed, setCopyFailed] = React.useState(false);
  // Read the origin after the first paint, not during render: the page is
  // rendered on the server too, where window does not exist, and reading it
  // during render would mismatch the server's HTML.
  React.useEffect(() => {
    const frame = window.requestAnimationFrame(() => setOrigin(window.location.origin));
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const formUrl = agentId && origin ? `${origin}/form/${agentId}` : null;

  const copyLink = async () => {
    if (!formUrl) return;
    try {
      await navigator.clipboard.writeText(formUrl);
      setCopied(true);
      setCopyFailed(false);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <div className="space-y-1.5">
      <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">
        Your form link
      </span>
      {!agentId ? (
        <p className="text-[10px] text-muted">
          Save this flow first — the form link appears once the flow is saved.
        </p>
      ) : !formUrl ? (
        <p className="text-[10px] text-muted">Getting the form link…</p>
      ) : (
        <>
          <p className="text-[10px] text-muted">
            Anyone with this link can fill in the form, and each answer starts this flow.
          </p>
          <p className="break-all rounded-[2px] border border-[var(--border)] px-2 py-1.5 font-mono text-[11px] text-foreground">
            {formUrl}
          </p>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copyLink}>
              <Copy className="icon-xs mr-1.5" />
              {copied ? "Copied" : "Copy link"}
            </Button>
            <a
              href={formUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-sm border border-[var(--border)] px-2 py-1 text-[11px] font-semibold text-foreground hover:bg-[var(--row-hover)]"
            >
              <ExternalLink className="icon-xs" />
              Open the form
            </a>
          </div>
          {copyFailed && (
            <p className="text-[10px] text-muted">
              Copy did not work — select the link above to copy it by hand.
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** A run's saved input, parsed as form answers when it is a JSON object. */
function parseFormAnswers(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "string" || !input.trim().startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(input);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

type FormSubmissionRow = {
  id: string;
  status?: string;
  input?: unknown;
  output?: unknown;
  createdAt?: string | null;
};

// ── Lane C (T3): answers sent through the hosted form ─────────────────────
// Reuses the existing runs list (GET /api/runs) — no new endpoint. A form
// submission runs the workflow for real through runWorkflow, which writes one
// workflow_runs row with the submitted answers as its input (a JSON object),
// so submissions are the runs for this flow whose input is a JSON object.
// There is no per-run page in the app, so each row links to the Analytics
// "Past runs" table where the run appears, and shows the run's answer here.
function FormSubmissionsList({
  agentId,
  fields,
}: {
  agentId: string | null;
  fields: FormFieldDef[];
}) {
  const [rows, setRows] = React.useState<FormSubmissionRow[] | null>(null);
  const [error, setError] = React.useState(false);

  // State is only set in the fetch callbacks, never synchronously here, so
  // calling load() from the effect below stays a plain data fetch.
  const load = React.useCallback(() => {
    if (!agentId) return;
    fetch("/api/runs?limit=100", { credentials: "include" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("runs list failed"))))
      .then((list: unknown) => {
        setError(false);
        if (!Array.isArray(list)) {
          setRows([]);
          return;
        }
        const submissions = list
          .filter(
            (row): row is FormSubmissionRow =>
              !!row &&
              typeof row === "object" &&
              typeof (row as { id?: unknown }).id === "string" &&
              (row as { agentId?: unknown }).agentId === agentId &&
              parseFormAnswers((row as { input?: unknown }).input) !== null,
          )
          .slice(0, 10);
        setRows(submissions);
      })
      .catch(() => {
        setError(true);
        setRows([]);
      });
  }, [agentId]);

  React.useEffect(() => {
    load();
  }, [load]);

  if (!agentId) {
    return (
      <div className="space-y-1.5">
        <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">
          Answers
        </span>
        <p className="text-[10px] text-muted">
          Answers appear here once the flow is saved and someone fills in the form.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">
          Answers
        </span>
        <button
          type="button"
          onClick={load}
          className="flex items-center gap-1 text-[11px] text-muted hover:text-foreground"
        >
          <RefreshCw className="icon-xs" />
          Refresh
        </button>
      </div>
      {rows === null ? (
        <p className="text-[10px] text-muted">Loading answers…</p>
      ) : error ? (
        <p className="text-[10px] text-muted">
          Could not load the answers. Press Refresh to try again.
        </p>
      ) : rows.length === 0 ? (
        <p className="text-[10px] text-muted">
          No answers yet — share the link above and the answers will appear here, with the run
          each one started.
        </p>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => {
            const answers = parseFormAnswers(row.input) ?? {};
            const fieldNames = new Set(fields.map((field) => field.name));
            const extraKeys = Object.keys(answers).filter((key) => !fieldNames.has(key));
            const shownAnswers = [
              ...fields
                .filter((field) => answers[field.name] !== undefined)
                .map((field) => ({ label: field.label, value: answers[field.name] })),
              ...extraKeys.map((key) => ({ label: key, value: answers[key] })),
            ];
            const output = typeof row.output === "string" ? row.output.trim() : "";
            return (
              <div
                key={row.id}
                className="space-y-1 rounded-[2px] border border-[var(--border)] p-3"
              >
                <p className="text-[11px] text-foreground">
                  {row.createdAt ? new Date(row.createdAt).toLocaleString() : "—"}
                  {" · "}
                  {row.status === "failed" ? "Didn’t work" : "Worked"}
                </p>
                {shownAnswers.length === 0 ? (
                  <p className="text-[10px] text-muted">No answers saved with this run.</p>
                ) : (
                  <dl className="space-y-0.5">
                    {shownAnswers.map((answer) => (
                      <div key={answer.label} className="flex gap-2 text-[11px]">
                        <dt className="shrink-0 font-semibold text-foreground">{answer.label}:</dt>
                        <dd className="min-w-0 break-words text-muted">
                          {formAnswerText(answer.value)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
                {output && (
                  <p className="break-words text-[11px] text-muted">
                    The flow answered: {output.length > 200 ? `${output.slice(0, 200)}…` : output}
                  </p>
                )}
                <a
                  href="/dashboard/analytics"
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)] underline"
                >
                  <ExternalLink className="icon-xs" />
                  See this run in Past runs
                </a>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}


// ── Lane SDA-B (M6/M7): saved-sign-in picker + headers field ──────────
// The HTTP Request and legacy API panels offer a credential PICKER — a
// dropdown of the user's saved sign-ins from GET /api/credentials —
// never a bare text field for an id, and never a field for a secret.
// Creating and removing sign-ins happens here too (POST / DELETE
// /api/credentials); values are typed into password inputs and are never
// rendered back. The picked value stored on the node is only
// config.credentials[typeName] = credentialId — the secret itself lives
// in the encrypted store and is resolved at run time.

// ── Lane SDA-B (M6/M7): saved-sign-in picker ─────────────────────────
// The HTTP Request and legacy API panels offer a credential PICKER — a
// dropdown of the user's saved sign-ins from GET /api/credentials —
// never a bare text field for an id, and never a field for a secret.
// M-3a (MERGE-8): the picker used to be defined here; it now lives in
// one place, `src/components/credentials/CredentialPicker.tsx` (M-2),
// imported at the top of this file and rendered below with
// `allowRemove`. Same load, same "Give the sign-in a name." check,
// same POST /api/credentials with `{ type, name, fields }`.

/** Headers as a JSON object — commits only valid JSON objects, so a
 *  half-typed object is left on screen rather than saved broken (the
 *  same pattern as the inspector's JSON field). */
function HeadersField({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (next: Record<string, string>) => void;
}) {
  // Local text: a fully controlled box snapped back on every keystroke
  // that was not yet valid JSON, so headers could only be pasted whole.
  // Invalid text stays on screen with a plain hint and is not saved.
  const shown = JSON.stringify(value ?? {}, null, 2);
  const [text, setText] = React.useState(shown);
  const [lastShown, setLastShown] = React.useState(shown);
  const [emitted, setEmitted] = React.useState<string | null>(null);
  const [invalid, setInvalid] = React.useState(false);
  if (shown !== lastShown) {
    setLastShown(shown);
    if (shown !== emitted) {
      setText(shown);
      setInvalid(false);
    }
  }
  return (
    <div className="space-y-1.5">
      <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Headers</label>
      <textarea
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          try {
            const parsed = JSON.parse(next);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              setEmitted(JSON.stringify(parsed, null, 2));
              setInvalid(false);
              onChange(parsed);
            } else {
              setInvalid(true);
            }
          } catch {
            setInvalid(true);
          }
        }}
        spellCheck={false}
        placeholder={'{\n  "Accept": "application/json"\n}'}
        className="input min-h-20 w-full font-mono"
      />
      {invalid ? (
        <p className="text-[10px] text-[var(--danger)]">
          That is not a valid JSON object yet — it is not saved until it is.
        </p>
      ) : (
        <p className="text-[10px] text-muted">
          Extra headers to send, as a JSON object. Never put a secret here — use a saved sign-in for auth.
        </p>
      )}
    </div>
  );
}

/** A numeric step setting with local text, so typing "0." on the way
 *  to "0.5" (or clearing the box) does not snap back. Commits the
 *  parsed number, or undefined when cleared; the caller clamps. */
function BuilderNumberField({
  label,
  value,
  placeholder,
  hint,
  max,
  onCommit,
}: {
  label: string;
  value: number | undefined;
  placeholder?: string;
  hint?: string;
  max?: number;
  onCommit: (next: number | undefined) => void;
}) {
  const shown = value === undefined ? "" : String(value);
  const [text, setText] = React.useState(shown);
  const [lastShown, setLastShown] = React.useState(shown);
  const [emitted, setEmitted] = React.useState<string | null>(null);
  if (shown !== lastShown) {
    setLastShown(shown);
    if (shown !== emitted) setText(shown);
  }
  return (
    <div className="space-y-1.5">
      <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">{label}</label>
      <input
        type="text"
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        max={max}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          if (next.trim() === "") {
            setEmitted("");
            onCommit(undefined);
            return;
          }
          const parsed = Number(next);
          if (Number.isNaN(parsed)) return; // stays on screen, not saved
          setEmitted(String(parsed));
          onCommit(parsed);
        }}
        className="input w-full text-xs"
      />
      {hint ? <p className="text-[10px] text-muted">{hint}</p> : null}
    </div>
  );
}

// Lane E (M18): agent picker for the Ask another agent step — a
// dropdown of the user's agents instead of a bare id/name text field.
// The stored value is the agent id. When the list cannot be loaded (no
// agentsToAsk yet, or the fetch failed), or the stored value names a
// agent no longer listed (a role/name typed before the picker, or a
// deleted agent), the field falls back to the plain text input / keeps
// the stored value as an option — so the picker never hides or drops
// what is already stored.
const AgentPickerField = ({
  prop,
  value,
  agentsToAsk,
  onChange,
}: {
  prop: NodeProperty;
  value: unknown;
  agentsToAsk: Array<{ id: string; name: string; role?: string }>;
  onChange: (next: unknown) => void;
}) => {
  const label = (
    <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
      {prop.displayName}
      {prop.required ? " *" : ""}
    </label>
  );
  const hint = prop.description ? <p className="text-[10px] text-muted">{prop.description}</p> : null;
  const inputClass = "input w-full text-xs";
  const stored = typeof value === "string" ? value : "";

  if (agentsToAsk.length === 0) {
    return (
      <div className="space-y-1.5">
        {label}
        <input
          type="text"
          value={stored}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Agent id, role, or name"
          className={inputClass}
        />
        {hint}
        <p className="text-[10px] text-muted">No agents loaded — type an agent id, role, or name.</p>
      </div>
    );
  }

  const storedKnown = stored === "" || agentsToAsk.some((t) => t.id === stored);
  return (
    <div className="space-y-1.5">
      {label}
      <select value={stored} onChange={(e) => onChange(e.target.value)} className={inputClass}>
        <option value="">Pick an agent to ask…</option>
        {agentsToAsk.map((t) => (
          <option key={t.id} value={t.id}>
            {t.role ? `${t.name} (${t.role})` : t.name}
          </option>
        ))}
        {!storedKnown && <option value={stored}>{stored} (no longer listed)</option>}
      </select>
      {hint}
    </div>
  );
};

// Merge (M18): workflow picker for the Execute Workflow step — the user's
// own agents (each agent IS a workflow) from the same GET /api/agents list
// the Ask picker uses. The stored value is the workflow id; the current
// agent is already excluded from `agentsToAsk`, so a flow cannot pick itself
// and recurse. Same fallback rule as the agent picker: no list loaded,
// or a stored id no longer listed, falls back to the plain text input /
// keeps the stored value as an option — the picker never hides or drops
// what is already stored.
const WorkflowPickerField = ({
  prop,
  value,
  workflows,
  onChange,
}: {
  prop: NodeProperty;
  value: unknown;
  workflows: Array<{ id: string; name: string }>;
  onChange: (next: unknown) => void;
}) => {
  const label = (
    <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
      {prop.displayName}
      {prop.required ? " *" : ""}
    </label>
  );
  const hint = prop.description ? <p className="text-[10px] text-muted">{prop.description}</p> : null;
  const inputClass = "input w-full text-xs";
  const stored = typeof value === "string" ? value : "";

  if (workflows.length === 0) {
    return (
      <div className="space-y-1.5">
        {label}
        <input
          type="text"
          value={stored}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Agent id"
          className={inputClass}
        />
        {hint}
        <p className="text-[10px] text-muted">No agents loaded — type an agent id.</p>
      </div>
    );
  }

  const storedKnown = stored === "" || workflows.some((w) => w.id === stored);
  return (
    <div className="space-y-1.5">
      {label}
      <select value={stored} onChange={(e) => onChange(e.target.value)} className={inputClass}>
        <option value="">Pick an agent to ask…</option>
        {workflows.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
        {!storedKnown && <option value={stored}>{stored} (no longer listed)</option>}
      </select>
      {hint}
    </div>
  );
};

// Registry groups in palette order, with the heading shown above each group.
const REGISTRY_GROUP_ORDER: Array<{ group: string; heading: string }> = [
  { group: "trigger", heading: "Ways to start" },
  { group: "transform", heading: "Change things" },
  { group: "output", heading: "Finish" },
  { group: "organisation", heading: "Organise" },
  // Connected agents: the ask-another-agent step lives in group
  // 'agent' — without this entry it would be missing from this sidebar.
  { group: "agent", heading: "Connected agents" },
];

// AF-005 (M2): the two legacy-only kinds have no registry description
// (their executors live in the string dispatcher), so the unified
// palette lists them as explicitly-marked classic steps after the
// registry groups — one list, one count, no second taxonomy. They are
// the only NODE_CATALOG entries the palette still offers: Input, API
// Node, Condition and Output are the registry's triggers, HTTP Request,
// If/Switch and Respond To Webhook under their registry names.
const CLASSIC_PALETTE_ENTRIES = NODE_CATALOG.filter(
  (entry) => entry.type === "LLM Node" || entry.type === "RAG Node",
);

// Empty canvas by default; workflows are loaded from Create Agent or an existing agent.
const initialNodes: Node[] = [];
const initialEdges: Edge[] = [];

function mapWorkflowToCanvas(workflow: any) {
  // The mapping itself is pure and tested (builderCheck); this wrapper
  // only injects the registry/catalogue lookups. It also returns the
  // graph-level fields so the load path can stash them for the next
  // save instead of wiping them.
  const mapped = canvasFromWorkflow(workflow, {
    getRegistry: (type) => getNodeType(type) ?? null,
    canvasEntry: (type) => toCanvasType(type),
    toPersisted: toPersistedType,
  });
  return {
    nodes: mapped.nodes as Node[],
    edges: mapped.edges as Edge[],
    graphLevel: mapped.graphLevel,
  };
}

function WorkflowBuilderInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const agentId = searchParams?.get("agentId");
  const agentNameFromQuery = searchParams?.get("agentName") ?? "";

  const [nodes, setNodes] = React.useState<Node[]>(initialNodes);
  const [edges, setEdges] = React.useState<Edge[]>(initialEdges);
  const [isRunning, setIsRunning] = React.useState(false);

  // Selection is derived from React Flow's own `selected` flags instead of a
  // separate copy, so it can never go stale after a delete, a rename or an edit
  // made from the assistant.
  const selectedNodes = React.useMemo(() => nodes.filter((n) => n.selected), [nodes]);
  const selectedEdges = React.useMemo(() => edges.filter((e) => e.selected), [edges]);
  const selectedNode = selectedNodes[0] ?? null;
  const hasSelection = selectedNodes.length > 0 || selectedEdges.length > 0;
  // Apple-fix (Lane F2): the inspector shows whenever a step or a
  // connection is selected — docked on desktop, a bottom sheet on a
  // phone (inspectorMode in src/lib/motion/spring.ts).
  const showInspector = hasSelection;

  const [saveBusy, setSaveBusy] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState<string | null>(null);
  const [assistantInput, setAssistantInput] = React.useState("");
  const [generateInput, setGenerateInput] = React.useState("");
  const [generating, setGenerating] = React.useState(false);

  // ── Agent-naming (Job 1, Lane B): builder identity ───────────────────
  // The pasted instructions and the persona they derive — the agent's
  // name, role, greeting, tone and systemPrompt. A ref, not state
  // alone: the 3 s auto-save timer reads it outside a render and must
  // see the latest value without a stale closure (same reason as
  // fidelityContextRef). The state mirrors exist only so the review
  // panel below can render and edit them.
  const identityRef = React.useRef<{ prompt: string; persona: AgentPersona | null }>({
    prompt: "",
    persona: null,
  });
  const [builderPersona, setBuilderPersona] = React.useState<AgentPersona | null>(null);
  const [builderPrompt, setBuilderPrompt] = React.useState("");
  // The name of the agent as last loaded from the server (or the guest
  // copy) — the PATCH rename rule reads it, so a real stored name is
  // never overwritten by a pasted prompt.
  const loadedAgentNameRef = React.useRef<string | null>(null);
  // True only when the user typed a name into the review panel. A
  // derived persona name must never overwrite a real stored name, but
  // a name the user typed is a rename and must actually save.
  const nameEditedRef = React.useRef(false);

  /** Set the in-force prompt + persona together (generate, rebuild, load). */
  const setBuilderIdentity = React.useCallback((prompt: string, persona: AgentPersona | null) => {
    nameEditedRef.current = false;
    identityRef.current = { prompt, persona };
    setBuilderPersona(persona);
    setBuilderPrompt(prompt);
  }, []);

  /** One field of the review panel changed — keep ref and panel in sync. */
  const patchBuilderPersona = React.useCallback((patch: Partial<AgentPersona>) => {
    if (patch.name !== undefined) nameEditedRef.current = true;
    setBuilderPersona((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      identityRef.current = { ...identityRef.current, persona: next };
      return next;
    });
  }, []);

  /**
   * Rebuild the review persona from a stored agent record (GET
   * /api/agents/:id). Stored systemPrompt/role win when present; the
   * greeting and tone are re-derived from the stored words (the record
   * keeps no greeting of its own). Null when the record carries no
   * prompt and no systemPrompt — a graph-only agent has no identity
   * to restore.
   */
  const personaFromStoredAgent = React.useCallback(
    (agent: { name?: unknown; prompt?: unknown; role?: unknown; systemPrompt?: unknown; greeting?: unknown }): AgentPersona | null => {
      const prompt = typeof agent?.prompt === "string" ? agent.prompt : "";
      const systemPrompt = typeof agent?.systemPrompt === "string" ? agent.systemPrompt : "";
      if (!prompt && !systemPrompt) return null;
      const base = derivePersona(prompt || systemPrompt);
      const storedName = typeof agent?.name === "string" ? agent.name.trim() : "";
      const role = (typeof agent?.role === "string" && (AGENT_ROLES as readonly string[]).includes(agent.role)
        ? agent.role
        : base.role) as AgentPersona["role"];
      const name = storedName && !isUntitledAgentName(storedName) ? storedName : base.name;
      return {
        name,
        role,
        greeting:
          typeof agent?.greeting === "string" && agent.greeting.trim()
            ? agent.greeting
            : deriveGreeting(name, role, prompt || systemPrompt),
        tone: deriveTone(prompt || systemPrompt),
        systemPrompt: systemPrompt || base.systemPrompt,
      };
    },
    [],
  );

  /**
   * The identity fields every server save carries (N2). Prompt,
   * systemPrompt and role ride only when the builder has an identity:
   * omitting them on a manual edit can never wipe a prompt stored
   * elsewhere (create page, API). The name rides on create always;
   * on update only to repair an "Untitled Draft" placeholder.
   */
  const builderIdentitySaveFields = React.useCallback(
    (forUpdate: boolean): Record<string, unknown> => {
      const { prompt, persona } = identityRef.current;
      const capped = capBuilderPrompt(prompt);
      const fields: Record<string, unknown> = {};
      if (capped) fields.prompt = capped;
      if (persona) {
        fields.systemPrompt = persona.systemPrompt;
        fields.role = persona.role;
        // The greeting is editable in the review panel and writable on
        // the agent record; it used to be dropped on every save.
        if (persona.greeting && persona.greeting.trim()) {
          fields.greeting = persona.greeting;
        }
      }
      const typedName =
        nameEditedRef.current && persona?.name && persona.name.trim()
          ? persona.name.trim()
          : null;
      const resolvedName =
        typedName ?? resolveBuilderAgentName(agentNameFromQuery, persona?.name ?? null);
      if (!forUpdate) {
        fields.name = resolvedName;
      } else if (
        typedName ||
        shouldSendNameOnUpdate(loadedAgentNameRef.current, persona?.name ?? null)
      ) {
        fields.name = resolvedName;
      }
      return fields;
    },
    [agentNameFromQuery],
  );

  /** The guest draft for this browser: graph + resolved name + prompt + persona. */
  const buildGuestStore = React.useCallback((): GuestDraftWithPersona => {
    const { prompt, persona } = identityRef.current;
    return {
      workflow: buildWorkflowPayload(),
      name: resolveBuilderAgentName(agentNameFromQuery, persona?.name ?? null),
      prompt: capBuilderPrompt(prompt),
      ...(persona ? { persona } : {}),
    };
  }, [agentNameFromQuery]);

  /**
   * Send a server save; a PATCH whose repair rename collides (409)
   * is retried once without the name, so the prompt + persona still
   * land and the auto-save does not fail on a name another agent
   * already holds. The user can pick a different name in the review
   * panel; the stored name stays until then.
   */
  const sendAgentSave = React.useCallback(
    async (endpoint: string, method: "POST" | "PATCH", body: Record<string, unknown>) => {
      const init = (payload: Record<string, unknown>): RequestInit => ({
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        credentials: "include",
      });
      const res = await fetch(endpoint, init(body));
      if (method === "PATCH" && res.status === 409 && "name" in body) {
        const withoutName = { ...body };
        delete withoutName.name;
        return fetch(endpoint, init(withoutName));
      }
      return res;
    },
    [],
  );
  // One-line "kept N steps, added M steps" summary shown after a merge
  // (R6.1); cleared when a new build starts.
  const [mergeSummary, setMergeSummary] = React.useState<string | null>(null);
  // O1 (G-24): the deployed snapshot the builder last saw — fingerprint
  // of agent.deployedWorkflow plus when it was published, or null when
  // nothing has been loaded (guest / not yet fetched). fingerprint null
  // means the agent was never deployed. A successful Deploy refreshes it
  // to the just-deployed draft, so the banner clears immediately.
  // One-click deployment (Lane A, D2): the live version number and
  // whether the live graph carries a Form Trigger ride along, so the
  // strip can show the live state, the live version, and the issued
  // public URL and form link with no extra request.
  const [deployedSnapshot, setDeployedSnapshot] = React.useState<{
    fingerprint: string | null;
    deployedAt: string | null;
    liveVersion: number | null;
    hasFormTrigger: boolean;
  } | null>(null);
  // One-click deployment (Lane A, D2): which live link was just copied.
  const [copiedLink, setCopiedLink] = React.useState<string | null>(null);
  // All-working (Lane C, item 6): the app password a Deploy just minted,
  // shown once. The first publish mints one (POST /api/agents/[id]/api-key);
  // later publishes return the existing record, so nothing is shown then.
  // It lives only in this state — never saved anywhere — and the Hide
  // button (or a fresh Deploy) clears it.
  const [issuedAppKey, setIssuedAppKey] = React.useState<{
    key: string;
    prefix: string;
  } | null>(null);
  // Agent Start/Pause (Job 6, Lane B — S1/S2): the state of the agent
  // this builder opened, as the GET returned it (null = not loaded yet,
  // or no stored state). The ref mirrors it so the save bodies — which
  // run in timers outside a render — always read the state the user
  // last set, never a stale closure. Both are set together, in the load
  // effect, the toggle handler and Deploy; never separately.
  const [agentStatus, setAgentStatus] = React.useState<"draft" | "active" | "paused" | null>(null);
  const agentStatusRef = React.useRef<"draft" | "active" | "paused" | null>(null);
  const setAgentStatusBoth = React.useCallback((next: "draft" | "active" | "paused" | null) => {
    agentStatusRef.current = next;
    setAgentStatus(next);
  }, []);
  // Job 6 (S2): the Pause/Start PATCH in flight, and what it just did.
  const [togglingStatus, setTogglingStatus] = React.useState(false);
  const [statusNotice, setStatusNotice] = React.useState<string | null>(null);
  // Rebuild-from-scratch confirmation (R4.1): the step names listed here
  // are the ones the rebuild will remove. Null means no confirmation is
  // open. The page has no destructive-confirm pattern of its own (the
  // selection delete has none), so this is a simple inline confirm
  // state, not a new dependency.
  const [rebuildConfirm, setRebuildConfirm] = React.useState<string[] | null>(null);
  const [addMenuOpen, setAddMenuOpen] = React.useState(false);
  // C2c: the Files panel (agent's knowledge files, docked in the builder).
  const [filesPanelOpen, setFilesPanelOpen] = React.useState(false);
  // Left-panel disclosure. AF-005 (M2): one merged list — the steps
  // start open and own the scroll space. (Was: two disclosures, the
  // plain list and a "More steps" section behind a second toggle, whose
  // content-sized minimum height starved the plain list's scroll area
  // down to a 32px sliver.)
  const [stepsOpen, setStepsOpen] = React.useState(true);
  // MERGE-2 (AF-008/009): the AI Copilot disclosure below the steps
  // list. Closed by default so the palette keeps its place; one tap
  // opens Plan / Edit / Debug / Optimize for the graph on the canvas.
  const [copilotOpen, setCopilotOpen] = React.useState(false);
  const [fitToken, setFitToken] = React.useState(0);
  // Which subset the canvas fit targets on a narrow canvas (B7): "first" fits
  // the workflow's first column (generate/load), "latest" fits the step
  // just added. Wide canvases always fit everything; the mode is inert
  // there. (H15: on narrow, the fit first tries the whole graph when
  // the fitted zoom stays readable, and only then uses this mode.)
  const [fitMode, setFitMode] = React.useState<"first" | "latest">("first");
  // Narrow canvas (H15): a phone-width canvas gets a lower zoom floor
  // so the fit-view control can frame a whole flow instead of stopping
  // at React Flow's 0.5 default and clipping the end nodes.
  const [isNarrowCanvas, setIsNarrowCanvas] = React.useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_FIT_WIDTH,
  );
  React.useEffect(() => {
    const onResize = () => setIsNarrowCanvas(window.innerWidth < NARROW_FIT_WIDTH);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // §8: on narrow widths the Helper is NOT the layout's right drawer —
  // BuilderLayout renders that aside max-md:fixed, an overlay over the
  // canvas. It lives below the canvas instead, as an in-flow section
  // that swaps canvas space rather than covering it. It starts closed
  // so the canvas is fully visible first (same as the layout's own
  // phone default for its panels).
  const [narrowHelperOpen, setNarrowHelperOpen] = React.useState(false);
  const toggleNarrowHelper = () => {
    setNarrowHelperOpen((open) => !open);
    // The canvas area just grew or shrank; re-fit so no step stays
    // hidden in the space the section took or gave back.
    setFitToken((t) => t + 1);
    setFitMode("first");
  };
  const [canUndo, setCanUndo] = React.useState(false);
  // C2b: redo is undo's mirror — a stack of graphs undone, cleared by the
  // next real edit (same rule as every editor: a new change discards redo).
  const [canRedo, setCanRedo] = React.useState(false);
  const redoRef = React.useRef<Array<{ nodes: Node[]; edges: Edge[] }>>([]);
  const [assistantMessages, setAssistantMessages] = React.useState<Array<{ role: "assistant" | "user"; content: string }>>([
    {
      role: "assistant",
      content: "I'm ready. Ask me to add, remove, rename or connect steps and I'll update the canvas straight away.",
    },
  ]);
  const [logs, setLogs] = React.useState<string[]>([
    "Canvas ready.",
    "Waiting for an agent — or ask the helper.",
  ]);

  // ── Undo history ────────────────────────────────────────────────────────
  // A snapshot is taken only for structural changes (a node or an edge appearing
  // or disappearing), plus Kimi renames. Dragging a card or typing in the name
  // field therefore cannot bury the useful history under keystrokes. C2b: a
  // manual rename typed in the inspector IS undoable — one snapshot per
  // editing session, captured on focus and committed on blur (below), so a
  // rename reverts with Undo without one snapshot per keystroke.
  const historyRef = React.useRef<Array<{ nodes: Node[]; edges: Edge[] }>>([]);
  const prevGraphRef = React.useRef<{ nodes: Node[]; edges: Edge[] }>({ nodes: initialNodes, edges: initialEdges });
  const suppressHistoryRef = React.useRef(false);
  const lastHandledRenameRef = React.useRef(0);

  // C2b: the graph as it stood when the user started typing in an
  // inspector name/description field. Captured on focus, committed as a
  // single undo snapshot on blur — only when the text actually changed.
  const labelEditStartRef = React.useRef<{ nodes: Node[]; edges: Edge[] } | null>(null);
  const labelEditKey = (nds: Node[]) =>
    JSON.stringify(
      nds.map((n) => [
        n.id,
        n.data?.label ?? "",
        n.data?.description ?? "",
        n.data?.config ?? {},
      ]),
    );
  const beginLabelEdit = React.useCallback(() => {
    if (!labelEditStartRef.current) {
      labelEditStartRef.current = { nodes, edges };
    }
  }, [nodes, edges]);
  const commitLabelEdit = React.useCallback(() => {
    const start = labelEditStartRef.current;
    labelEditStartRef.current = null;
    if (!start) return;
    if (labelEditKey(start.nodes) === labelEditKey(nodes)) return;
    // Renaming a step does not rewrite $node["Old name"] references in
    // other steps' expressions — warn instead of letting them break
    // silently at run time.
    for (const before of start.nodes) {
      const after = nodes.find((n) => n.id === before.id);
      const oldName = String(before.data?.label ?? "").trim();
      const newName = String(after?.data?.label ?? "").trim();
      if (!after || !oldName || oldName === newName) continue;
      const needleA = `$node["${oldName}"]`;
      const needleB = `$node['${oldName}']`;
      const referencing = nodes.filter(
        (n) =>
          n.id !== before.id &&
          JSON.stringify(n.data?.config ?? {}).includes(needleA) ||
          (n.id !== before.id &&
            JSON.stringify(n.data?.config ?? {}).includes(needleB)),
      );
      if (referencing.length > 0) {
        setLogs((prev) => [
          ...prev,
          `Renamed '${oldName}' to '${newName}'. ${referencing.length} step(s) still refer to $node["${oldName}"] — update those expressions to the new name.`,
        ]);
      }
    }
    historyRef.current.push(start);
    if (historyRef.current.length > 50) historyRef.current.shift();
    setCanUndo(true);
    // A new edit discards anything that could have been redone.
    if (redoRef.current.length > 0) {
      redoRef.current = [];
      setCanRedo(false);
    }
  }, [nodes]);

  // A rename from Kimi leaves the node count untouched, so it needs its own
  // signal rather than being inferred from the graph's shape. Kept as state
  // because this is the value the effect below watches.
  const [renameRequest, setRenameRequest] = React.useState(0);

  React.useEffect(() => {
    const previous = prevGraphRef.current;
    const structural = previous.nodes.length !== nodes.length || previous.edges.length !== edges.length;
    const labelEdit = renameRequest !== lastHandledRenameRef.current;

    if (suppressHistoryRef.current) {
      suppressHistoryRef.current = false;
    } else if (structural || labelEdit) {
      historyRef.current.push(previous);
      if (historyRef.current.length > 50) historyRef.current.shift();
      setCanUndo(historyRef.current.length > 0);
      // C2b: a new edit discards anything that could have been redone.
      if (redoRef.current.length > 0) {
        redoRef.current = [];
        setCanRedo(false);
      }
    }

    lastHandledRenameRef.current = renameRequest;
    prevGraphRef.current = { nodes, edges };
  }, [nodes, edges, renameRequest]);

  // Keyboard shortcuts the toolbar buttons advertise in their titles:
  // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo, Ctrl/Cmd+S save.
  // Never while typing in a field — there Ctrl+Z is the field's own.
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        handleUndo();
      } else if ((key === "z" && event.shiftKey) || key === "y") {
        event.preventDefault();
        handleRedo();
      } else if (key === "s") {
        event.preventDefault();
        void handleSaveDraft();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  /** Close the floating add-node menu when clicking anywhere outside it. */
  React.useEffect(() => {
    if (!addMenuOpen) return undefined;
    const onDocClick = (event: MouseEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && target.closest("[data-add-menu]")) return;
      setAddMenuOpen(false);
    };
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, [addMenuOpen]);

  // Track if workflow has been loaded from persistent storage
  const workflowLoadedFromStorage = React.useRef(false);
  // The agent id whose saved graph is currently on the canvas. The load
  // effect must not re-fetch (and clobber the canvas) when router.replace
  // only adds that same id to the URL after a save.
  const loadedAgentIdRef = React.useRef<string | null>(null);
  // Lane E (M13): graph-level fields the builder never edits — pinData,
  // variables, errorWorkflowId. The load effect stashes the loaded
  // graph's values here; buildWorkflowPayload re-emits them on every
  // save, so opening an agent in the builder and autosaving cannot wipe
  // values set via API. A ref, not state: the values are never rendered.
  // (The stash line and the ref itself sit outside buildWorkflowPayload's
  // own lines — they are Lane E's M13 change, flagged in the lane report.)
  const graphLevelRef = React.useRef<GraphLevelFields>({});
  // Set when the saved agent could not be loaded: the canvas is NOT
  // the agent's graph, so server saves are blocked until a reload —
  // autosaving the empty canvas would wipe the real workflow.
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const loadFailedRef = React.useRef(false);
  // One save at a time: autosave and manual save share this lock so two
  // concurrent PATCHes cannot last-writer-win each other.
  const saveInFlightRef = React.useRef(false);
  // Input the Run button executes the workflow with (POST /api/execute).
  const [runInput, setRunInput] = React.useState("Run this agent and summarise what each step did.");

  // Lane E (M18): agents for the Ask another agent picker — the user's own
  // agents from GET /api/agents (id + name + role). Fetched once, the first
  // time an Ask node is selected; a failed fetch leaves the list empty and
  // the picker falls back to the plain text field.
  const [agentsToAsk, setAgentsToAsk] = React.useState<Array<{ id: string; name: string; role?: string }>>([]);
  const agentsToAskLoadedRef = React.useRef(false);

  // ── Guest vs logged-in ───────────────────────────────────────────────
  // Whether this browser holds a signed-in user decides where saves go:
  // logged in → the server, exactly as before; a guest → this browser
  // only (localStorage, via the guest helper). `null` means not checked
  // yet. The answer lives in a ref (not state) so the 3s auto-save timer
  // — which runs outside a render — reads the latest answer without a
  // stale closure.
  const isLoggedInRef = React.useRef<boolean | null>(null);
  // True when the last save landed in this browser, so the header can say
  // "Saved in this browser" instead of "Saved".
  const [savedInBrowser, setSavedInBrowser] = React.useState(false);

  /** Ask the server whether this browser is signed in; caches the answer. */
  const checkLoggedIn = React.useCallback(async (): Promise<boolean> => {
    if (isLoggedInRef.current !== null) return isLoggedInRef.current;
    try {
      const res = await fetch("/api/auth/me", { credentials: "include" });
      const data = (await res.json().catch(() => ({}))) as { user?: unknown };
      const loggedIn = Boolean(data?.user);
      // Cache only a definite answer: a 5xx with no user is not proof
      // of a guest, and caching it would divert every later save to
      // this browser for the rest of the session.
      if (loggedIn || res.status === 401) isLoggedInRef.current = loggedIn;
      return loggedIn;
    } catch {
      // Unreachable auth check: treat as a guest for this save so no
      // server save is attempted, but do not cache it — the next save
      // asks again.
      return false;
    }
  }, []);

  React.useEffect(() => {
    void checkLoggedIn();
  }, [checkLoggedIn]);

  // M-3a (MERGE-8, C4 finding): a template-picked workflow arrives in
  // sessionStorage under "pendingWorkflow". It used to be removed the
  // moment it was first read, so a refresh after opening it fell back
  // to the guest-draft auto-save — and lost the workflow entirely if
  // that save had not run yet (it only fires 3 s after a change). The
  // key now stays until a save has confirmed the workflow somewhere
  // durable (see the autoSaveStatus effect below, which clears it on
  // "saved" — every save path funnels through that status), so a
  // refresh re-reads the same workflow. `pendingWorkflowLoadedRef`
  // stops the load effect re-applying it over newer edits when the
  // effect re-runs (e.g. after the auto-save POST puts an agentId in
  // the URL); the key itself is tab-scoped sessionStorage, so it
  // never leaks into another tab and dies with the tab.
  const pendingWorkflowLoadedRef = React.useRef(false);

  React.useEffect(() => {
    const workflowFromQuery = searchParams?.get("workflow");
    const workflowFromSession = typeof window !== "undefined" ? window.sessionStorage.getItem("pendingWorkflow") : null;

    // Already showing this agent's saved graph, or the canvas has edits
    // newer than the last save: do not replace the canvas with a stale fetch.
    if (agentId && loadedAgentIdRef.current === agentId) return;
    if (agentId && loadedAgentIdRef.current && unsavedChanges.current) return;

    const loadWorkflow = (workflow: any) => {
      console.log("[LOAD] Loading workflow:", workflow);
      loadedAgentIdRef.current = agentId ?? null;
      loadFailedRef.current = false;
      setLoadError(null);
      const { nodes: mappedNodes, edges: mappedEdges, graphLevel } =
        mapWorkflowToCanvas(workflow);
      graphLevelRef.current = graphLevel;
      // The loaded graph becomes the new baseline: undo should not be able to
      // wipe it back to an empty canvas.
      historyRef.current = [];
      suppressHistoryRef.current = true;
      setCanUndo(false);
      setNodes(mappedNodes);
      setEdges(mappedEdges);
      workflowLoadedFromStorage.current = true;
      initialLoadDone.current = false; // Reset so auto-save will trigger after load
      setLogs((prev) => [...prev, "Agent loaded."]);
    };

    if (workflowFromQuery) {
      try {
        const parsed = JSON.parse(workflowFromQuery);
        loadWorkflow(parsed);
        // The query is the source of truth: a stale pending key must
        // not resurrect over it on a later refresh.
        if (typeof window !== "undefined") {
          window.sessionStorage.removeItem("pendingWorkflow");
        }
        return;
      } catch (error) {
        console.error("[ERROR] Failed to parse workflow from query:", error);
        setLogs((prev) => [
          ...prev,
          "The agent in this link could not be read — showing what was saved instead.",
        ]);
      }
    }

    // M-3a: consume once per mount (see pendingWorkflowLoadedRef
    // above) and keep the key until a save confirms — a refresh
    // re-reads it instead of falling back to the guest draft.
    if (workflowFromSession && !pendingWorkflowLoadedRef.current) {
      try {
        const parsed = JSON.parse(workflowFromSession);
        loadWorkflow(parsed);
        pendingWorkflowLoadedRef.current = true;
        return;
      } catch (error) {
        console.error("[ERROR] Failed to parse workflow from session:", error);
        // Corrupt past repair: it can never load, so drop it rather
        // than logging the same failure on every refresh.
        if (typeof window !== "undefined") {
          window.sessionStorage.removeItem("pendingWorkflow");
        }
        setLogs((prev) => [
          ...prev,
          "The agent handed over from the previous page could not be read.",
        ]);
      }
    }

    // Guest handoff: no agent on the server, but the create page (or an
    // earlier builder visit) saved a workflow in this browser. Load that
    // copy with no account and no server round-trip. An agentId always wins
    // over the browser copy — the server copy is the saved one.
    if (!agentId) {
      const guest = readGuestWorkflow();
      if (guest?.workflow) {
        loadWorkflow(guest.workflow);
        // N2: a guest draft carries its prompt + persona (saved by the
        // create page's template pick or by this builder's own guest
        // auto-save). Restore both so the next save keeps them; a
        // prompt with no persona (older draft, template pick) gets one
        // derived here from the same words.
        const storedGuest = guest as GuestDraftWithPersona;
        if (typeof storedGuest.name === "string" && storedGuest.name.trim()) {
          loadedAgentNameRef.current = storedGuest.name;
        }
        if (isAgentPersona(storedGuest.persona) && typeof storedGuest.prompt === "string") {
          setBuilderIdentity(storedGuest.prompt, storedGuest.persona as AgentPersona);
        } else if (typeof storedGuest.prompt === "string" && storedGuest.prompt.trim()) {
          setBuilderIdentity(storedGuest.prompt, derivePersona(storedGuest.prompt));
        }
        setLogs((prev) => [...prev, "Loaded the agent saved in this browser."]);
        return;
      }
    }

    if (!agentId) {
      setNodes([]);
      setEdges([]);
      workflowLoadedFromStorage.current = false;
      return;
    }

    console.log("[LOAD] Fetching agent:", agentId);
    fetch(`/api/agents/${agentId}`, {
      credentials: 'include',
    })
      .then(async (res) => {
        const agent = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            typeof agent?.error === "string" && agent.error
              ? agent.error
              : `the server answered ${res.status}`,
          );
        }
        return agent;
      })
      .then((agent) => {
        console.log("[LOAD] Agent data:", agent);
        // Job 6 (S1/S2): the agent's state rides on the same GET, so the
        // header strip shows it with no extra request.
        setAgentStatusBoth(normalizeAgentStatus(agent?.status));
        if (agent?.workflow) {
          loadWorkflow(agent.workflow);
          // N2: restore the stored identity so the review panel shows
          // it and the next save keeps it — opening an agent in the
          // builder must not wipe the prompt/persona it already has.
          if (typeof agent?.name === "string") loadedAgentNameRef.current = agent.name;
          const restored = personaFromStoredAgent(agent ?? {});
          if (restored) {
            setBuilderIdentity(typeof agent?.prompt === "string" ? agent.prompt : "", restored);
          }
          // O1: the deployed snapshot rides on the same GET (the handler
          // projects out only the key and webhook secret), so no extra
          // request is needed to know what is live.
          const deployedNodes = Array.isArray(agent?.deployedWorkflow?.nodes)
            ? (agent.deployedWorkflow.nodes as Array<{ type?: unknown }>)
            : [];
          setDeployedSnapshot({
            fingerprint: agent?.deployedWorkflow
              ? runnableGraphFingerprint(agent.deployedWorkflow)
              : null,
            deployedAt:
              agent?.deployedAt != null ? String(agent.deployedAt) : null,
            liveVersion:
              typeof agent?.liveVersion === "number" ? agent.liveVersion : null,
            hasFormTrigger: deployedNodes.some((n) => n?.type === "formTrigger"),
          });
          setLogs((prev) => [...prev, `Loaded the saved flow for ${agent.name}.`]);
        } else {
          // A real agent with no workflow yet: an empty canvas is the
          // truth. Reset the autosave gate so merely opening it does
          // not save an empty graph over anything.
          console.log("[LOAD] No workflow found in agent");
          if (typeof agent?.name === "string") loadedAgentNameRef.current = agent.name;
          graphLevelRef.current = {};
          setNodes([]);
          setEdges([]);
          workflowLoadedFromStorage.current = true;
          initialLoadDone.current = false;
        }
      })
      .catch((err) => {
        console.error("[ERROR] Failed to load agent workflow:", err);
        // Honest failure: this empty canvas is NOT the saved agent.
        // Block server saves so autosave cannot wipe the real graph.
        loadFailedRef.current = true;
        const reason = err instanceof Error ? err.message : "unknown error";
        setLoadError(
          `Couldn't load the saved workflow (${reason}). Nothing here is saved over it — reload the page to try again.`,
        );
        setLogs((prev) => [...prev, `Couldn't load the saved workflow: ${reason}`]);
      });
  }, [agentId, searchParams, setNodes, setEdges]);

  // ── One payload builder for every save path ──────────────────────────
  // Autosave, manual Save Draft, and Deploy all send exactly this graph:
  // node config (model, system prompt, RAG index/topK, API URL, condition
  // expression), node positions, and edge labels — plus the graph-level
  // pinData/variables/errorWorkflowId carried from the loaded graph
  // (Lane E, M13). What the panel shows is what gets saved, and what
  // gets saved is what runs.
  const buildWorkflowPayload = () => {
    const draftName = (agentNameFromQuery || "Untitled Draft").trim() || "Untitled Draft";
    return workflowPayloadFromCanvas(
      nodes as never,
      edges as never,
      draftName,
      graphLevelRef.current,
      { toPersisted: toPersistedType },
    ) as {
      name: string;
      description: string;
      nodes: Array<{
        id: string;
        name: string;
        type: string;
        version?: number;
        description: string;
        config: Record<string, unknown>;
        position: { x: number; y: number };
      }>;
      edges: Array<{ id: string; source: string; target: string; label?: string }>;
      pinData?: Record<string, unknown>;
      variables?: Record<string, unknown>;
      errorWorkflowId?: string;
    };
  };

  // O1 (G-24): draft-vs-deployed divergence. The fingerprint compares
  // only what the live endpoint runs (graphHash), so dragging a node or
  // renaming the agent does not cry wolf. Null while no agent is loaded
  // or the snapshot has not arrived yet — the banner stays hidden then.
  // graphLevelRef is read inside buildWorkflowPayload; it only changes on
  // load, which also replaces nodes, so [nodes, edges] is the full dep set.
  const draftFingerprint = React.useMemo(
    () => runnableGraphFingerprint(buildWorkflowPayload()),
    [nodes, edges],
  );
  const deployDivergence = React.useMemo(() => {
    if (!agentId || !deployedSnapshot) return null;
    if (deployedSnapshot.fingerprint === null) return "never-deployed" as const;
    return draftFingerprint === deployedSnapshot.fingerprint ? ("in-sync" as const) : ("diverged" as const);
  }, [agentId, deployedSnapshot, draftFingerprint]);

  // MERGE-2 (AF-008/009): the graph on the canvas as the canonical
  // definition the Copilot panel edits. Same serialisation the save
  // path uses (buildWorkflowPayload), so the panel always sees the
  // live canvas, never a stale copy. Null on an empty canvas — the
  // panel's Plan tab still works (it builds a fresh definition), while
  // Edit / Debug / Optimize say to load a workflow first.
  // canonicalizeWorkflow never throws; the try/catch is belt-and-
  // braces so a bad canvas can never break the panel's render.
  const copilotDefinition = React.useMemo((): WorkflowDefinition | null => {
    if (nodes.length === 0) return null;
    try {
      // The cast is honest: buildWorkflowPayload types node.type as
      // string (toPersistedType returns string) while the runtime
      // values are valid NodeType spellings; canonicalizeWorkflow
      // resolves aliases at runtime and never throws on unknown
      // types (they fail later, at validation, like a saved graph).
      return canonicalizeWorkflow(
        buildWorkflowPayload() as Parameters<typeof canonicalizeWorkflow>[0],
      ).definition;
    } catch {
      return null;
    }
  }, [nodes, edges]);

  /** Apply a Copilot definition to the canvas (plan result or an
   *  approved edit/debug patch). Same mapping the load path uses, so
   *  a planned workflow lands exactly as a saved one would — nodes
   *  without positions fall back to the grid layout. Graph-level
   *  fields the canvas never shows ride along in the ref, as on load.
   *  Plain setNodes/setEdges, like the merge apply beside it, so the
   *  undo history records the change like any other edit. */
  const handleCopilotDefinitionChange = React.useCallback((definition: WorkflowDefinition) => {
    graphLevelRef.current = {
      ...(definition.pinData !== undefined ? { pinData: definition.pinData } : {}),
      ...(definition.variables !== undefined ? { variables: definition.variables } : {}),
      ...(definition.errorWorkflowId !== undefined ? { errorWorkflowId: definition.errorWorkflowId } : {}),
    };
    const { nodes: mappedNodes, edges: mappedEdges } = mapWorkflowToCanvas(definition);
    setNodes(mappedNodes);
    setEdges(mappedEdges);
    setLogs((prev) => [...prev, "Copilot applied a change to this agent."]);
  }, [setNodes, setEdges]);

  /** Merge a config patch into the selected node's saved config. */
  const updateSelectedConfig = (patch: Record<string, unknown>) => {
    if (!selectedNode) return;
    const id = selectedNode.id;
    setNodes((nds) =>
      nds.map((n) =>
        n.id === id
          ? { ...n, data: { ...n.data, config: { ...((n.data?.config ?? {}) as Record<string, unknown>), ...patch } } }
          : n,
      ),
    );
  };

  /**
   * Apply a validated inspector save to the selected node (AF-022).
   * The inspector hands over the full validated config plus the
   * config its draft was derived from; the save is a three-way merge
   * (see `mergeInspectorSave`), so a change made elsewhere in the
   * panel while the inspector was open — e.g. the HTTP headers editor
   * — is kept instead of being silently reverted. The auto-save picks
   * the change up through the existing save path.
   */
  const applyInspectorSave = (
    nextConfig: Record<string, unknown>,
    baseConfig: Record<string, unknown>,
  ) => {
    if (!selectedNode) return;
    const id = selectedNode.id;
    // A settings save is an edit like any other: snapshot first so
    // Undo reverts it instead of jumping past it to a structural edit.
    historyRef.current.push({ nodes, edges });
    if (historyRef.current.length > 50) historyRef.current.shift();
    setCanUndo(true);
    if (redoRef.current.length > 0) {
      redoRef.current = [];
      setCanRedo(false);
    }
    setNodes((nds) =>
      nds.map((n) =>
        n.id === id
          ? {
              ...n,
              data: {
                ...n.data,
                config: mergeInspectorSave(
                  baseConfig,
                  (n.data?.config ?? {}) as Record<string, unknown>,
                  nextConfig,
                ),
              },
            }
          : n,
      ),
    );
  };

  /** The config of the selected node, as a plain object. */
  const selectedConfig = ((selectedNode?.data?.config ?? {}) as Record<string, unknown>);

  /**
   * The registry description of the selected node, if it is an automation
   * node. Legacy nodes carry no `nodeType` and keep their hand-built panel
   * below; registry nodes get the properties-driven panel instead.
   */
  const selectedRegistryDesc = React.useMemo(() => {
    const nodeType = selectedNode?.data?.nodeType;
    if (typeof nodeType !== "string" || !nodeType) return null;
    const version =
      typeof selectedNode?.data?.registryVersion === "number"
        ? selectedNode.data.registryVersion
        : defaultVersion(nodeType);
    return getNodeType(nodeType, version) ?? null;
  }, [selectedNode]);

  // Lane E (M18): load the agent list when an Ask another agent step is selected.
  // The current agent is excluded — it cannot ask itself. A failed load
  // leaves the guard unset so a later selection retries.
  // Merge (M18): the same agent list also feeds the Execute Workflow picker,
  // so the fetch fires for that step too (not only Ask).
  React.useEffect(() => {
    if (selectedNode?.data?.nodeType !== "ask" && selectedNode?.data?.nodeType !== "executeWorkflow") return;
    if (agentsToAskLoadedRef.current) return;
    fetch("/api/agents", { credentials: "include" })
      .then((res) => (res.ok ? res.json() : null))
      .then((list) => {
        if (!Array.isArray(list)) return;
        agentsToAskLoadedRef.current = true;
        setAgentsToAsk(
          list
            .filter((a: any) => a && typeof a?._id === "string" && a._id !== agentId)
            .map((a: any) => ({
              id: a._id as string,
              name: typeof a?.name === "string" && a.name ? (a.name as string) : (a._id as string),
              role: typeof a?.role === "string" ? (a.role as string) : undefined,
            })),
        );
      })
      .catch(() => {
        // Picker data unavailable — the panel falls back to text input.
      });
  }, [selectedNode, agentId]);


  // FP1 (R5.2): save-time fidelity context. Set by a Helper generate/merge
  // (and by a confirmed rebuild) and carried on the NEXT server save only,
  // then cleared — so later manual-edit saves are silent. A ref, not state:
  // the 3 s auto-save timer reads it outside a render and must see the
  // latest value without a stale closure. The identity set is captured
  // from buildWorkflowPayload() (id+type+name exactly as the save sends
  // them), never from canvas internals.
  const fidelityContextRef = React.useRef<FidelityContext | null>(null);

  // FP1: surface the server's save-fidelity warning on the same surfaces
  // the merge summary uses — the log and a helper message — so a user who
  // just merged sees the mismatch where they already look.
  const surfaceFidelityWarning = React.useCallback((warning: string) => {
    console.warn(`[AUTO-SAVE] Save fidelity warning: ${warning}`);
    setLogs((prev) => [...prev, `[Helper] Save warning: ${warning}`]);
    setAssistantMessages((prev) => [
      ...prev,
      {
        role: "assistant",
        content: `Saved, but the result doesn't fully match what you asked for: ${warning}`,
      },
    ]);
  }, []);

  // ── Auto-save draft every 3s after changes ───────────────────────────
  const [autoSaveStatus, setAutoSaveStatus] = React.useState<"idle" | "saving" | "saved" | "error">("idle");
  // Why the last save failed. Without this the only signal is a red "Save
  // Failed" badge plus a console line that names neither the endpoint nor the
  // server's reason.
  const [autoSaveError, setAutoSaveError] = React.useState<string | null>(null);
  const [lastSavedTime, setLastSavedTime] = React.useState<Date | null>(null);
  const initialLoadDone = React.useRef(false);
  const unsavedChanges = React.useRef(false);
  // The latest canvas, readable from a save that started earlier: a
  // save may only claim "Saved" (and clear the unsaved flag) when the
  // graph it sent is still the graph on screen. An edit made while a
  // save was in flight used to be silently marked saved.
  const latestCanvasRef = React.useRef({ nodes, edges, builderPersona });
  latestCanvasRef.current = { nodes, edges, builderPersona };
  const canvasFingerprint = (
    nds: Node[],
    eds: Edge[],
    persona: AgentPersona | null,
  ) => JSON.stringify({ nds, eds, persona });

  React.useEffect(() => {
    // Skip the very first render (initial load / workflow fetch)
    if (!initialLoadDone.current) {
      initialLoadDone.current = true;
      console.log("[AUTO-SAVE] Initial load skipped, will save on next change");
      return;
    }

    // Only track changes after workflow has been loaded
    if (!workflowLoadedFromStorage.current && nodes.length === 0) {
      console.log("[AUTO-SAVE] No nodes and workflow not loaded yet, skipping save");
      return;
    }

    unsavedChanges.current = true;
    console.log("[AUTO-SAVE] Unsaved changes detected:", nodes.length, "nodes");

    const timer = setTimeout(async () => {
      if (loadFailedRef.current) {
        // The saved agent never loaded; this canvas is not it.
        setAutoSaveError("Not saved: the saved agent failed to load. Reload the page.");
        setAutoSaveStatus("error");
        return;
      }
      // A save already in flight must not swallow this one: wait for
      // it, then save this (newer) graph. Dropping the timer here
      // used to lose the edit while the header said Saved.
      for (let waited = 0; saveInFlightRef.current && waited < 30000; waited += 250) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (saveInFlightRef.current) {
        setAutoSaveError("Not saved yet: an earlier save is still running. It will retry on your next change.");
        setAutoSaveStatus("error");
        return;
      }
      saveInFlightRef.current = true;
      const savingFingerprint = canvasFingerprint(nodes, edges, builderPersona);
      setAutoSaveStatus("saving");
      // Computed outside `try` so a thrown request can still name what it was
      // talking to — a bare "Error:" tells you nothing about which call failed.
      const saveTarget = agentId ? `PATCH /api/agents/${agentId}` : "POST /api/agents";
      console.log("[AUTO-SAVE] Starting save...", { agentId, nodeCount: nodes.length, edgeCount: edges.length });
      try {
        // Guest: no account, so the 3s auto-save writes to this browser
        // instead of the server. A server save for a guest would fail with
        // "Log in to use this part." — that stays the answer for server
        // saves (Run / Make live), but an auto-save must never lose work
        // to a login wall.
        const loggedIn = isLoggedInRef.current ?? (await checkLoggedIn());
        if (!loggedIn) {
          // N2: a guest draft keeps the prompt + persona in this
          // browser, not an empty prompt — the next visit restores
          // them, and the builder never saves a nameless draft the
          // prompt already named.
          const stored = saveGuestWorkflow(buildGuestStore());
          if (stored) {
            setSavedInBrowser(true);
            setAutoSaveStatus("saved");
            setAutoSaveError(null);
            setLastSavedTime(new Date());
            unsavedChanges.current = false;
            // Reset to idle after 2s
            setTimeout(() => setAutoSaveStatus("idle"), 2000);
          } else {
            setAutoSaveError("Could not save in this browser — browser storage is full or blocked.");
            setAutoSaveStatus("error");
          }
          return;
        }
        setSavedInBrowser(false);
        const identityFields = builderIdentitySaveFields(Boolean(agentId));
        const resolvedName = resolveBuilderAgentName(
          agentNameFromQuery,
          identityRef.current.persona?.name ?? null,
        );
        const workflowPayload = buildWorkflowPayload();
        const endpoint = agentId ? `/api/agents/${agentId}` : "/api/agents";
        const method = agentId ? "PATCH" : "POST";
        const body = agentId
          ? {
              workflow: workflowPayload,
              // Job 6 (S2): a paused agent stays paused while its draft
              // is edited — the old hard-coded "draft" used to silently
              // un-pause it on the next auto-save, so only the paused
              // state is named here. A live agent is NOT un-published by
              // this save: the server (amendment A-L1) drops a 'draft'
              // status that rides a workflow save, so the live version
              // keeps running while the draft is edited.
              status: agentStatusRef.current === "paused" ? "paused" : "draft",
              // N2: the pasted instructions become the stored prompt,
              // with the persona's systemPrompt + role; the name rides
              // only to repair an "Untitled Draft" placeholder — the
              // old no-name-on-update rule stays for real names, so a
              // stale URL name can never trip the 409 guard.
              ...identityFields,
              // FP1: the save-time fidelity context rides ONLY the save
              // right after a Helper generate/merge. A POST create cannot
              // carry it (POST /api/agents has no fidelity check), so a
              // new agent's context waits for the next PATCH save.
              ...(fidelityContextRef.current
                ? { fidelityContext: fidelityContextRef.current }
                : {}),
            }
          : {
              // N2: a new draft is created whole — resolved name,
              // prompt, systemPrompt and role — never prompt "".
              ...identityFields,
              description: "Auto-saved draft from the visual builder.",
              workflow: workflowPayload,
              status: "draft",
              // The builder never asks for a name, so it accepts a numbered
              // variant instead of failing the save on a collision.
              autoName: true,
            };

        console.log("[AUTO-SAVE] Sending to", endpoint, "with", method);
        const res = await sendAgentSave(endpoint, method, body);

        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          console.log("[AUTO-SAVE] Success! Saved agent:", data._id);
          // FP1: the context was carried on this PATCH save (or the save
          // was a POST create, which cannot carry it). Surface a warning
          // the server returned, then clear the context so later
          // manual-edit saves are silent. A failed save below keeps the
          // context, so the retry still carries it.
          if (agentId && fidelityContextRef.current) {
            if (typeof data?.fidelityWarning === "string" && data.fidelityWarning) {
              surfaceFidelityWarning(data.fidelityWarning);
            }
            fidelityContextRef.current = null;
          }
          // The canvas now matches this saved graph; the load effect must
          // not re-fetch it and clobber edits typed since the save started.
          if (data?._id) loadedAgentIdRef.current = data._id;
          else if (agentId) loadedAgentIdRef.current = agentId;
          if (typeof data?.name === "string") loadedAgentNameRef.current = data.name;
          // Update URL with agentId if this was a new save
          if (data?._id && !agentId && typeof window !== "undefined") {
            const params = new URLSearchParams(window.location.search);
            params.set("agentId", data._id);
            params.set("agentName", data.name || resolvedName);
            router.replace(`${window.location.pathname}?${params.toString()}`);
          }
          const latest = latestCanvasRef.current;
          if (
            canvasFingerprint(latest.nodes, latest.edges, latest.builderPersona) ===
            savingFingerprint
          ) {
            setAutoSaveStatus("saved");
            setAutoSaveError(null);
            setLastSavedTime(new Date());
            unsavedChanges.current = false;
            // Reset to idle after 2s
            setTimeout(() => setAutoSaveStatus("idle"), 2000);
          } else {
            // Edited while saving: the newer graph is not saved yet.
            // Its own autosave timer is already queued behind this one.
            setAutoSaveStatus("saving");
          }
        } else {
          const raw = await res.text().catch(() => "");
          let reason = raw.slice(0, 400);
          if (raw.startsWith("{")) {
            try {
              const parsed = JSON.parse(raw) as { error?: unknown };
              if (typeof parsed.error === "string" && parsed.error) reason = parsed.error;
            } catch {
              reason = raw.slice(0, 400);
            }
          }
          if (!reason) reason = "empty response body";
          console.error(`[AUTO-SAVE] ${saveTarget} -> HTTP ${res.status} ${res.statusText}: ${reason}`);
          setAutoSaveError(`${saveTarget} returned ${res.status}: ${reason}`);
          setAutoSaveStatus("error");
          // The error stays until a later save succeeds — a user looking away
          // must not miss the only signal that their work is not saved.
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`[AUTO-SAVE] ${saveTarget} threw: ${reason}`);
        setAutoSaveError(`${saveTarget} failed: ${reason}`);
        setAutoSaveStatus("error");
        // See above: the error stays until a later save succeeds.
      } finally {
        saveInFlightRef.current = false;
      }
    }, 3000); // 3 second debounce

    return () => clearTimeout(timer);
    // N2: a review-panel persona edit is an unsaved change too — the
    // effect re-runs on it and the next save carries the edited identity.
  }, [nodes, edges, builderPersona]);

  // Apple-fix (Lane F2): a save failure gets a short double-pulse so
  // the failure is felt, not just seen. Transition-gated: a
  // persistently failing auto-save buzzes once per failure, not on
  // every keystroke (a re-render with the same "error" does not buzz).
  const prevAutoSaveStatusRef = React.useRef(autoSaveStatus);
  React.useEffect(() => {
    if (autoSaveStatus === "error" && prevAutoSaveStatusRef.current !== "error") {
      hapticError();
    }
    prevAutoSaveStatusRef.current = autoSaveStatus;
  }, [autoSaveStatus]);

  // M-3a (MERGE-8, C4 finding): the other half of the pendingWorkflow
  // fix. Every save path — guest auto-save, server auto-save, manual
  // Save Draft (guest or server) — funnels through autoSaveStatus
  // "saved" once the workflow is durable somewhere, so that is the
  // one place the pending key is cleared. Until then the key stays
  // and a refresh re-loads the same workflow. Clearing on a failed
  // save would re-introduce the loss, so only "saved" clears it.
  React.useEffect(() => {
    if (autoSaveStatus !== "saved") return;
    try {
      window.sessionStorage.removeItem("pendingWorkflow");
    } catch {
      // Storage blocked: the key is harmless — the next load re-reads
      // the same workflow, which the save just confirmed.
    }
  }, [autoSaveStatus]);

  // ── Warn on unsaved changes before leaving ───────────────────────────
  React.useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (unsavedChanges.current && autoSaveStatus !== "saved") {
        e.preventDefault();
        e.returnValue = "";
        return "";
      }
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [autoSaveStatus]);


  // Clicking empty canvas clears the selection. Only touch the array when
  // something is actually selected, so a stray click cannot trigger a save.
  const onPaneClick = React.useCallback(() => {
    setNodes((nds) =>
      nds.some((n) => n.selected) ? nds.map((n) => (n.selected ? { ...n, selected: false } : n)) : nds,
    );
  }, [setNodes]);

  /**
   * Record a REAL execution in the run history. Compile checks are never
   * recorded: analytics counts only runs that actually executed.
   */
  const recordRealRun = async (
    status: "success" | "failed",
    input: string,
    output: string,
    durationMs: number,
    extra?: { provider?: string | null; model?: string | null; sourceCount?: number; error?: string | null },
  ) => {
    try {
      const res = await fetch("/api/agents/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          kind: "exec",
          agentId,
          agentName: agentNameFromQuery || null,
          status,
          input,
          output,
          durationMs,
          provider: extra?.provider ?? null,
          model: extra?.model ?? null,
          sourceCount: extra?.sourceCount ?? 0,
          error: extra?.error ?? null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        setLogs((prev) => [...prev, "The run worked, but saving it in past runs failed."]);
      }
    } catch {
      setLogs((prev) => [...prev, "The run worked, but saving it in past runs failed."]);
    }
  };

  /**
   * Plain connection line for a step in the step-by-step run record,
   * looked up by the step's name on the canvas (" · AI step · OpenRouter").
   * Display only — the record is text, so the mark itself cannot ride
   * along; the words carry the same information.
   */
  const stepRecordSuffix = (stepName: string) => {
    const node = nodes.find((n) => labelOf(n) === stepName);
    if (!node) return "";
    return ` · ${connectionForNode(typeOf(node), (node.data?.config ?? {}) as Record<string, unknown>).label}`;
  };

  /**
   * C2a: paint a run's trace onto the canvas. Each trace step carries its
   * nodeId, so the match is exact — no label guessing. A step that ran
   * fine gets a done state; the failed step gets the red glow and its
   * error in plain words (step.error is the failing step's own detail;
   * step.summary is the short log line). Edges into a failed step turn
   * red too. Run states live only on the canvas — buildWorkflowPayload
   * maps nodes/edges explicitly, so they never reach a save, and the
   * history effect only records structural or rename changes, so they
   * never pollute undo either.
   * G6b: for a signed-in run the trace also arrives live — `step-started`
   * marks the step running (applyStepStartedToCanvas), `step-done` /
   * `step-failed` paint the verdict the moment the step finishes, and
   * `run-done` repaints the full trace. The single POST remains the
   * fallback (and the only path for guest runs). While any run is in
   * flight the whole execution path animates (dotted lines, below).
   */
  const applyTraceToCanvas = (
    trace: Array<{ nodeId?: string; ok?: boolean; error?: string; summary?: string; durationMs?: number }>,
  ) => {
    const byId = new Map<string, { ok: boolean; error: string; ms: number }>();
    for (const step of trace) {
      if (!step.nodeId) continue;
      byId.set(step.nodeId, {
        ok: step.ok !== false,
        error: (step.error ?? step.summary ?? "").trim(),
        ms: typeof step.durationMs === "number" ? step.durationMs : 0,
      });
    }
    if (byId.size === 0) return;
    const failedIds = new Set([...byId.entries()].filter(([, v]) => !v.ok).map(([id]) => id));
    setNodes((nds) =>
      nds.map((n) => {
        const result = byId.get(n.id);
        if (!result) return n;
        return {
          ...n,
          data: {
            ...n.data,
            runState: result.ok ? "done" : "failed",
            runError: result.ok ? undefined : result.error || "This step failed.",
            runMs: result.ms,
          },
        };
      }),
    );
    setEdges((eds) =>
      eds.map((e) =>
        failedIds.has(e.target)
          ? { ...e, style: { ...((e.style ?? {}) as Record<string, unknown>), stroke: "var(--danger)", strokeWidth: 2 } }
          : e,
      ),
    );
  };

  /** C2a: clear every run state — a fresh canvas for the next run. */
  const clearRunStates = () => {
    setNodes((nds) =>
      nds.some((n) => (n.data as any)?.runState !== undefined)
        ? nds.map((n) => {
            // Strip the run-state keys — a fresh copy, never the live data.
            const rest = { ...((n.data ?? {}) as Record<string, unknown>) };
            delete rest.runState;
            delete rest.runError;
            delete rest.runMs;
            return { ...n, data: rest };
          })
        : nds,
    );
    setEdges((eds) =>
      eds.some((e) => e.style !== undefined)
        ? eds.map((e) => {
            // Strip the edge style — a fresh copy, never the live edge.
            const rest = { ...e };
            delete rest.style;
            return rest;
          })
        : eds,
    );
  };

  /**
   * G6b: mark one step as running, the moment its `step-started` event
   * arrives — the card shows "Running…" while the step is in flight.
   * `step-done` / `step-failed` (via applyTraceToCanvas) replace this
   * state with the step's verdict; clearRunStates removes it.
   */
  const applyStepStartedToCanvas = (nodeId: string) => {
    setNodes((nds) =>
      nds.map((n) =>
        n.id === nodeId
          ? { ...n, data: { ...n.data, runState: "running", runError: undefined, runMs: undefined } }
          : n,
      ),
    );
  };

  /**
   * G6b: render a finished run — the exact lines the POST path has always
   * logged, shared by the stream `run-done` path and the POST fallback so
   * a 502 (or a success) reads identically whichever transport delivered
   * it. `ok` is the run's outcome status (HTTP status for the POST, the
   * `run-done` status for the stream); `execData` is the single-POST
   * payload in both cases. With `logSteps: false` (stream path) the
   * per-step lines are skipped — they were already logged live as each
   * step finished — but the trace is still repainted in full, which is
   * idempotent over the live-painted steps and covers any live event that
   * was missed.
   */
  const renderRunResult = (
    ok: boolean,
    execData: Record<string, unknown>,
    elapsedMs: number,
    opts?: { logSteps?: boolean; test?: boolean },
  ) => {
    const trace = Array.isArray(execData.trace)
      ? (execData.trace as Array<{
          nodeId?: string;
          ok?: boolean;
          error?: string;
          summary?: string;
          durationMs?: number;
          name?: string;
          type?: string;
        }>)
      : [];
    const allOk = ok && trace.every((step) => step.ok !== false);
    // One-click deployment (Lane A, D4): a draft test run logs as
    // [Test], so the builder's run record says what it was.
    const runTag = opts?.test ? "[Test]" : "[Run]";
    // C2a: paint the run's verdict onto the canvas.
    applyTraceToCanvas(trace);
    if (opts?.logSteps !== false) {
      for (const step of trace) {
        setLogs((prev) => [
          ...prev,
          `${runTag} ${step.ok ? "✓" : "✗"} [${step.name}]${stepRecordSuffix(step.name ?? "")} ${step.summary} (${step.durationMs ?? 0} ms)`,
        ]);
      }
      if (trace.length === 0) {
        setLogs((prev) => [
          ...prev,
          `${runTag} ${ok ? "✓" : "✗"} ${typeof execData.error === "string" ? execData.error : "No step-by-step record came back."}`,
        ]);
      }
    }
    const provider = typeof execData.provider === "string" ? execData.provider : null;
    const model = typeof execData.model === "string" ? execData.model : null;
    setLogs((prev) => [
      ...prev,
      `${runTag} ${allOk ? "✓" : "✗"} Finished in ${elapsedMs} ms${provider ? ` via ${provider}` : ""}${model ? ` (${model})` : ""}.`,
      ...(typeof execData.output === "string" && execData.output
        ? [`[Answer] ${execData.output.slice(0, 500)}${execData.output.length > 500 ? "…" : ""}`]
        : []),
    ]);
  };

  /**
   * G6b: run through the live per-step stream (G6a). Subscribes to POST
   * /api/execute/stream with the same body the single POST takes and
   * applies each event as it arrives, so steps paint live. Returns true
   * only when `run-done` arrived and was rendered; any failure — fetch
   * throws, a non-OK pre-flight status, no body, a reader error, or the
   * stream closing without `run-done` — returns false and the caller
   * falls back to the single POST. Nothing here throws: a stream problem
   * is a fallback, never a failed run.
   */
  const runViaStream = async (body: Record<string, unknown>, startedAt: number): Promise<boolean> => {
    // One-click deployment (Lane A, D4): the stream carries the same
    // draft-test body as the single POST, so its steps log as [Test].
    const runTag = body.test === true ? "[Test]" : "[Run]";
    let streamRes: Response;
    try {
      streamRes = await fetch("/api/execute/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      });
    } catch {
      return false;
    }
    // A pre-flight refusal (missing agent 404, guest 400, async 400)
    // never opens a stream — the POST fallback reproduces today's error
    // path for it, so the stream simply declines here.
    if (!streamRes.ok || !streamRes.body) return false;
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawRunDone = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const eventName = (chunk.match(/^event: (.+)$/m)?.[1] ?? "").trim();
          const dataLine = chunk.match(/^data: ([\s\S]*)$/m)?.[1] ?? "";
          if (!eventName || !dataLine) {
            boundary = buffer.indexOf("\n\n");
            continue;
          }
          let event: Record<string, unknown>;
          try {
            event = JSON.parse(dataLine) as Record<string, unknown>;
          } catch {
            boundary = buffer.indexOf("\n\n");
            continue;
          }
          if (eventName === "step-started" && typeof event.nodeId === "string") {
            applyStepStartedToCanvas(event.nodeId);
            if (typeof event.message === "string") {
              setLogs((prev) => [...prev, `${runTag} ${event.message}`]);
            }
          } else if (
            (eventName === "step-done" || eventName === "step-failed") &&
            event.step &&
            typeof event.step === "object"
          ) {
            const step = event.step as {
              nodeId?: string;
              ok?: boolean;
              error?: string;
              summary?: string;
              durationMs?: number;
              name?: string;
            };
            applyTraceToCanvas([step]);
            setLogs((prev) => [
              ...prev,
              `${runTag} ${step.ok ? "✓" : "✗"} [${step.name}]${stepRecordSuffix(step.name ?? "")} ${step.summary} (${step.durationMs ?? 0} ms)`,
            ]);
          } else if (eventName === "run-done") {
            const status = typeof event.status === "number" ? event.status : 500;
            const result = (event.result ?? {}) as Record<string, unknown>;
            renderRunResult(status >= 200 && status < 300, result, Date.now() - startedAt, { logSteps: false, test: body.test === true });
            sawRunDone = true;
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      return false;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Already released or cancelled — nothing to free.
      }
    }
    return sawRunDone;
  };

  /**
   * "Run" on the authoring canvas is two steps, in order. First the same
   * compile pass as before (catalogue, connections, entry/output, cycles).
   * Then — only if the graph compiles — a REAL execution of the DRAFT as
   * a test (one-click deployment, Lane A, D4): the canvas is saved,
   * then POST /api/execute runs the draft with `test: true` through the
   * same executor production uses, and the log shows per-node outputs,
   * latency, and the provider/model that actually answered. The live
   * snapshot is untouched — testing the draft never changes what is
   * live — and the run is labelled Test in run history. Nothing here is
   * a simulation: if no provider answers, the run fails and says so.
   */
  const handleRun = async () => {
    if (isRunning) return;
    setIsRunning(true);
    // C2a: a fresh run starts from a clean canvas — last run's verdicts go.
    clearRunStates();

    const startedAt = Date.now();
    setLogs((prev) => [
      ...prev,
      `[Check] Checking ${nodes.length} step(s) and ${edges.length} connection(s)...`,
    ]);

    const issues: string[] = [];
    // Registry (automation) nodes are known types too: their canvas type
    // is the description's display name, and a trigger node starts the
    // flow just as an Input Trigger does.
    const registryTypes = listNodeTypes();
    const registryDisplayNames = registryTypes.map((d) => d.displayName);
    const registryTriggerNames = new Set(
      registryTypes.filter((d) => d.group.includes("trigger")).map((d) => d.displayName),
    );
    const knownTypes = new Set([...NODE_CATALOG.map((entry) => entry.type), ...registryDisplayNames]);
    const nodeIds = new Set(nodes.map((node) => node.id));

    if (nodes.length === 0) issues.push("the canvas is empty — add a step first");

    // One shared statement of the graph-shape rules (builderCheck):
    // unlinked steps with the form-definition exemption the badge
    // shows, duplicate ids/connections, self-loops, wires into a
    // starting step, and branch labels the executor would not follow.
    issues.push(...builderGraphIssues(nodes as never, edges as never));

    const typeCounts = new Map<string, number>();
    // R5(b)/R5(c) (eval-fix Lane 4): the check refuses, before anything
    // runs, a step no engine can run — and, on a guest run, a step guests
    // cannot run. Both are decided on the persisted type (the machine
    // name the executor dispatches on, via toPersistedType), not the
    // canvas display name: a step whose display name looks known but
    // whose persisted type is a ghost type ('tool' / 'memory') or, for a
    // guest, a registry/automation type must not pass the check and fail
    // only at run time with "not supported". A step whose display name
    // is unknown is already refused above, so these two checks only fire
    // for known display names — no step is reported twice for the same
    // problem.
    const isGuestRun = !agentId;
    for (const node of nodes) {
      const type = typeOf(node);
      typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);

      if (!knownTypes.has(type)) {
        issues.push(`'${labelOf(node) || node.id}' has an unknown step type '${type}'`);
      }
      if (knownTypes.has(type)) {
        const persisted = toPersistedType(type, node.data?.nodeType as string | undefined);
        if (!isExecutableNodeType(persisted)) {
          issues.push(`'${labelOf(node) || node.id}' is a '${persisted}' step, which the execution engine cannot run — remove it or replace it with a step from the list`);
        } else if (isGuestRun) {
          const guestReason = guestBlockedReason(persisted);
          if (guestReason) {
            issues.push(`'${labelOf(node) || node.id}' — ${guestReason}`);
          }
        }
      }
    }

    if (nodes.length > 0) {
      const hasStarter =
        typeCounts.has("Input") || registryDisplayNames.some((n) => registryTriggerNames.has(n) && typeCounts.has(n));
      if (!hasStarter) issues.push("nothing starts the flow — add a starting step (a Start step, or a link that starts it)");
      const hasFinisher = typeCounts.has("Output") || typeCounts.has("Respond To Webhook");
      if (!hasFinisher) issues.push("no final step — the flow never gives an answer");
    }

    // Kahn's algorithm: any node that never reaches indegree 0 sits on a cycle,
    // which would loop forever at execution time.
    const indegree = new Map<string, number>(nodes.map((node) => [node.id, 0]));
    for (const edge of edges) {
      if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
      indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    }
    const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id);
    let settled = 0;
    while (queue.length > 0) {
      const id = queue.shift() as string;
      settled += 1;
      for (const edge of edges) {
        if (edge.source !== id || !nodeIds.has(edge.target)) continue;
        const next = (indegree.get(edge.target) ?? 0) - 1;
        indegree.set(edge.target, next);
        if (next === 0) queue.push(edge.target);
      }
    }
    if (nodes.length > 0 && settled < nodeIds.size) issues.push("the steps loop back on themselves — a step can't lead back to an earlier one");

    const summary = issues.length === 0
      ? `Checked ${nodes.length} step(s) / ${edges.length} connection(s) — all good.`
      : `${issues.length} issue(s): ${issues.join("; ")}`;

    setLogs((prev) => [
      ...prev,
      ...(issues.length === 0
        ? [
            `[Check] ✓ Steps, connections, start, finish, and no loops all check out.`,
            `[Check] ✓ ${summary}`,
            "Nothing ran yet — open Try it out to run it for real.",
          ]
        : [
            ...issues.map((issue) => `[Check] ✗ ${issue}`),
            `Check finished with ${issues.length} issue(s). Nothing ran.`,
          ]),
    ]);

    if (issues.length > 0) {
      setIsRunning(false);      return;
    }

    // The graph compiles. Save it, then execute what is on the canvas —
    // never an older saved graph.
    const input = runInput.trim() || "Run this agent.";
    if (!agentId) {
      // Guest Run: no account, so there is nothing to save — run the canvas
      // as-is, statelessly, through POST /api/execute with the workflow
      // itself. The step-by-step record renders exactly like a signed-in
      // run; guest runs are simply never written to past runs.
      setLogs((prev) => [...prev, `[Run] Running ${resolveBuilderAgentName(agentNameFromQuery, builderPersona?.name ?? null)} with: "${input.slice(0, 120)}${input.length > 120 ? "…" : ""}"`]);
      // M5: a guest's only key is the browser BYOK key — send it with the
      // run (the guest branch of /api/execute already accepts agentKey).
      const byokKey = loadByokKey();
      if (byokKey) {
        setLogs((prev) => [...prev, `[Run] Using the key saved in this browser for this run.`]);
      }
      try {
        const execRes = await fetch("/api/execute", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            workflow: buildWorkflowPayload(),
            input,
            ...(byokKey ? { agentKey: byokKey } : {}),
          }),
        });
        const execData = await execRes.json().catch(() => ({}));
        const elapsedMs = Date.now() - startedAt;
        const trace = Array.isArray(execData.trace) ? execData.trace : [];
        const allOk = execRes.ok && trace.every((step: { ok?: boolean }) => step.ok !== false);
        // C2a: paint the run's verdict onto the canvas.
        applyTraceToCanvas(trace);
        for (const step of trace) {
          setLogs((prev) => [
            ...prev,
            `[Run] ${step.ok ? "✓" : "✗"} [${step.name}]${stepRecordSuffix(step.name)} ${step.summary} (${step.durationMs ?? 0} ms)`,
          ]);
        }
        if (trace.length === 0) {
          setLogs((prev) => [...prev, `[Run] ${execRes.ok ? "✓" : "✗"} ${execData.error || "No step-by-step record came back."}`]);
        }
        const provider = execData.provider ?? null;
        const model = execData.model ?? null;
        const ragFailed = trace.some((step: { type?: string; ok?: boolean }) => step.type === "rag" && step.ok === false);
        setLogs((prev) => [
          ...prev,
          `[Run] ${allOk ? "✓" : "✗"} Finished in ${elapsedMs} ms${provider ? ` via ${provider}` : ""}${model ? ` (${model})` : ""}.`,
          ...(typeof execData.output === "string" && execData.output
            ? [`[Answer] ${execData.output.slice(0, 500)}${execData.output.length > 500 ? "…" : ""}`]
            : []),
          "Guest runs are not saved in past runs — log in to keep them.",
          ...(ragFailed ? ["Your files are not available as a guest — log in to add files and use the file-search step."] : []),
        ]);
      } catch (err) {
        const reason = err instanceof Error ? err.message : "network failure";
        setLogs((prev) => [...prev, `[Run] ✗ ${reason}`]);
      } finally {
        setIsRunning(false);
        hapticSuccess();
      }
      return;
    }
    setLogs((prev) => [...prev, `[Test] Saving your work, then testing the draft with: "${input.slice(0, 120)}${input.length > 120 ? "…" : ""}"`, "[Test] This is a test — the live version is untouched."]);
    const savedId = await saveDraftInternal();
    if (!savedId) {
      setLogs((prev) => [...prev, "[Test] ✗ Could not save the agent, so nothing ran. Fix the save error above and try again."]);
      setIsRunning(false);
      return;
    }
    try {
      const runBody: Record<string, unknown> = {
        agentId: savedId,
        input,
        // One-click deployment (Lane A, D4): the builder's Run is a
        // draft test — it runs the draft on screen, never the live
        // snapshot, and the run is labelled Test in run history.
        test: true,
      };
      // G6b: live per-step stream first (signed-in runs only); if it
      // drops or refuses, the single POST below runs the same workflow
      // and renders the same result — never a stuck spinner, never a
      // fake completion.
      const streamed = await runViaStream(runBody, startedAt);
      if (!streamed) {
        const execRes = await fetch("/api/execute", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(runBody),
        });
        const execData = await execRes.json().catch(() => ({}));
        renderRunResult(execRes.ok, execData as Record<string, unknown>, Date.now() - startedAt, { test: true });
      }
      // H17: no client-side record — the server already wrote the one
      // `workflow_runs` row for this run (stream and POST run the same
      // server-side execution).
    } catch (err) {
      const reason = err instanceof Error ? err.message : "network failure";
      setLogs((prev) => [...prev, `[Test] ✗ ${reason}`]);
      await recordRealRun("failed", input, reason, Date.now() - startedAt, { error: reason });
    } finally {
      setIsRunning(false);
      // Apple-fix (Lane F2): a 10ms tap when the run completes.
      hapticSuccess();
    }
  };

  /**
   * Pause / Start this agent (Job 6, S2). One tap, no form. M-3a
   * (MERGE-8): the PATCH used to live here, inlined next to the
   * agents list's copy; it now lives in the shared
   * `toggleAgentStatus` (`src/lib/agents/status.ts`, M-2), which
   * returns the new status or a plain-words message instead of
   * throwing — the strip shows that message, it is never
   * console-only. The strip updates in place from the new state; no
   * page reload. Draft agents get no button: a draft has never run
   * (and the shared helper answers a draft call with the same
   * plain-words message instead of flipping it to active).
   */
  const handleToggleAgentStatus = async () => {
    if (!agentId) return;
    setTogglingStatus(true);
    setStatusNotice(null);
    const result = await toggleAgentStatus(agentId, agentStatus);
    if (!result.ok) {
      setStatusNotice(result.message);
    } else {
      setAgentStatusBoth(result.status);
      setStatusNotice(
        result.status === "paused"
          ? "Paused. This agent will not run until you start it again."
          : "Running again.",
      );
    }
    setTogglingStatus(false);
  };

  /**
   * One-click deployment (Lane A, D2): copy a live link (public URL or
   * form link) to the clipboard. The button says Copied for two seconds;
   * a clipboard that refuses is a plain-words notice, never a throw.
   */
  const copyLiveLink = async (kind: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLink(kind);
      setTimeout(() => setCopiedLink((cur) => (cur === kind ? null : cur)), 2000);
    } catch {
      setStatusNotice("Could not copy — copy the address by hand.");
    }
  };

  /**
   * Deploy saves the canvas first, then publishes it in one action:
   * the draft is snapshotted as the new live version AND activated.
   * Deploying the last-saved graph while the
   * canvas held newer edits used to ship stale work; the deployed graph
   * is now exactly what is on screen. A failed save aborts the deploy
   * — nothing is activated. The toggle (Pause/Start) is a separate
   * action: it switches the live copy on and off without re-snapshotting.
   */
  const handleDeploy = async () => {
    if (!(isLoggedInRef.current ?? (await checkLoggedIn()))) {
      setSaveMessage("Log in to make this live — as a guest it is saved in this browser only.");
      setLogs((prev) => [...prev, "[Live] ✗ Log in to make this live. Nothing went live."]);
      return;
    }
    setSaveBusy(true);
    setIssuedAppKey(null);
    try {
      const savedId = await saveDraftInternal();
      if (!savedId) {
        setLogs((prev) => [...prev, "[Live] ✗ Save failed, so nothing went live. Fix the save error and try again."]);
        return;
      }
      // One-click deployment (Lane A, D1): publish is one action —
      // snapshot the draft as the new live version AND activate it.
      // The save above already stored the draft; publish snapshots
      // exactly what was saved.
      const published = await publishAgent(savedId);
      if (!published.ok) throw new Error(published.message);

      // All-working (Lane C, item 6): a first publish mints the agent's
      // own app password, shown once above the canvas. A later publish
      // returns the existing record (no new key, nothing shown again).
      // The agent stays live even if the password step fails — the log
      // says so and points at Settings, where a password can still be
      // made by hand.
      try {
        const keyRes = await fetch(`/api/agents/${savedId}/api-key`, {
          method: "POST",
          credentials: "include",
        });
        const keyData = await keyRes.json().catch(() => null);
        if (!keyRes.ok || !keyData?.keyRecord) {
          setLogs((prev) => [
            ...prev,
            `[Live] Published version ${published.liveVersion}, but no app password could be made automatically${typeof keyData?.error === "string" && keyData.error ? `: ${keyData.error}` : ""}. Make one in Settings instead — the agent still answers with it.`,
          ]);
        } else if (keyData.issued && typeof keyData.key === "string") {
          setIssuedAppKey({ key: keyData.key, prefix: keyData.keyRecord.prefix });
        }
      } catch {
        setLogs((prev) => [
          ...prev,
          `[Live] Published version ${published.liveVersion}, but no app password could be made automatically. Make one in Settings instead — the agent still answers with it.`,
        ]);
      }

      // Job 6 (S2/S4): Deploy switches the agent on — a paused agent
      // that is deployed starts running again, so the strip says so.
      setAgentStatusBoth("active");
      // O1: what just went live is exactly the draft on screen (Deploy
      // saves first), so the divergence banner clears immediately instead
      // of waiting for the next load.
      setDeployedSnapshot({
        fingerprint: runnableGraphFingerprint(buildWorkflowPayload()),
        deployedAt: published.deployedAt,
        liveVersion: published.liveVersion,
        hasFormTrigger: nodes.some(
          (n) => toPersistedType(n.data?.type, n.data?.nodeType as string | undefined) === "formTrigger",
        ),
      });
      setLogs((prev) => [
        ...prev,
        `[Live] Published version ${published.liveVersion}. It is now live and can be called from outside.`,
      ]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "deploy failed";
      setLogs((prev) => [...prev, `[Live] ✗ ${reason}`]);
    } finally {
      setSaveBusy(false);
    }
  };

  /**
   * Everything the assistant needs to reason about the canvas right now.
   * Reads component state only — no refs — so it stays safe to hand to handlers.
   */
  const graphSnapshot = () => ({
    nodes,
    edges,
    selectedId: selectedNode?.id ?? null,
    // The engine only needs to know whether "undo" is a real option.
    historyDepth: canUndo ? 1 : 0,
  });

  /** Add a node of `type`, on a free grid slot with a unique id and title. */
  const handleAddNode = (type: string) => {
    const graph = graphSnapshot();
    const actions = planAddNode(graph, { type });
    const next = applyActions(graph, actions);
    const created = actions.find((a) => a.kind === "add-node");
    const title = created && created.kind === "add-node" ? labelOf(created.node) : type;

    setNodes(next.nodes);
    setEdges(next.edges);
    setFitToken((t) => t + 1);
    setFitMode("latest");
    setLogs((prev) => [...prev, `Added step '${title}' to the canvas.`]);
  };

  /**
   * Add a registry (automation) node of the given description. Its config
   * starts as the description's property defaults, so the node is runnable
   * as placed and the settings panel shows real values from the first click.
   * The machine name rides on `data.nodeType` (with its version) so the
   * properties panel and the executor can resolve the description; `data.type`
   * carries the display name the canvas card shows.
   */
  const handleAddRegistryNode = (desc: NodeDescription) => {
    const config: Record<string, unknown> = {};
    for (const prop of desc.properties) {
      config[prop.name] =
        prop.default && typeof prop.default === "object"
          ? JSON.parse(JSON.stringify(prop.default))
          : prop.default;
    }
    const label = uniqueLabel(nodes, desc.displayName);
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node";
    let counter = nodes.length + 1;
    let id = `n_${slug}_${counter}`;
    while (nodes.some((n) => n.id === id)) {
      counter += 1;
      id = `n_${slug}_${counter}`;
    }
    const node: Node = {
      id,
      type: "customNode",
      position: findFreeSlot(nodes),
      data: {
        label,
        type: desc.displayName,
        description: desc.description ?? "",
        config,
        nodeType: desc.name,
        registryVersion: desc.version,
      },
    };
    setNodes((nds) => [...nds, node]);
    setFitToken((t) => t + 1);
    setFitMode("latest");
    setLogs((prev) => [...prev, `Added step '${label}' to the canvas.`]);
  };

  /**
   * Delete whatever is selected: nodes (React Flow drops their edges too) or
   * loose connections. Shared by the canvas toolbar and the panel's Remove Node
   * button so there is one deletion path.
   */
  const handleDeleteSelection = () => {
    if (selectedNodes.length > 0) {
      const ids = new Set(selectedNodes.map((n) => n.id));
      const titles = selectedNodes.map((n) => `'${labelOf(n) || "(untitled)"}'`).join(", ");
      const lost = edges.filter((e) => ids.has(e.source) || ids.has(e.target)).length;

      setNodes((nds) => nds.filter((n) => !ids.has(n.id)));
      setEdges((eds) => eds.filter((e) => !ids.has(e.source) && !ids.has(e.target)));
      setLogs((prev) => [
        ...prev,
        `Removed ${titles}${lost ? ` and ${lost} connection${lost === 1 ? "" : "s"}` : ""}.`,
      ]);
      return;
    }

    if (selectedEdges.length > 0) {
      const ids = new Set(selectedEdges.map((e) => e.id));
      setEdges((eds) => eds.filter((e) => !ids.has(e.id)));
      setLogs((prev) => [...prev, `Removed ${ids.size} connection${ids.size === 1 ? "" : "s"}.`]);
    }
  };

  /**
   * C2b: Duplicate the selected steps. Each copy keeps the original's type,
   * settings and description, lands 40px down-right so it is visibly
   * separate, and gets a fresh id plus a " copy" label. A connection whose
   * both ends are duplicated is duplicated too, so a copied pair stays
   * connected. Run states never ride along — a copy has not run yet.
   */
  const handleDuplicateSelection = () => {
    if (selectedNodes.length === 0) return;
    const idMap = new Map<string, string>();
    const copies: Node[] = [];
    for (const node of selectedNodes) {
      const base = labelOf(node) || "Step";
      const label = uniqueLabel([...nodes, ...copies], `${base} copy`);
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node";
      let counter = nodes.length + 1;
      let id = `n_${slug}_${counter}`;
      while (nodes.some((n) => n.id === id) || [...idMap.values()].includes(id)) {
        counter += 1;
        id = `n_${slug}_${counter}`;
      }
      idMap.set(node.id, id);
      // Strip the run-state keys — a fresh copy, never the live data.
      // Config is deep-cloned so editing the copy can never reach
      // back into the original through a shared nested object.
      const restData = { ...((node.data ?? {}) as Record<string, unknown>) };
      delete restData.runState;
      delete restData.runError;
      delete restData.runMs;
      if (restData.config && typeof restData.config === "object") {
        restData.config = JSON.parse(JSON.stringify(restData.config));
      }
      copies.push({
        ...node,
        id,
        position: { x: node.position.x + 40, y: node.position.y + 40 },
        selected: true,
        data: { ...restData, label },
      });
    }
    const copiedEdges: Edge[] = edges
      .filter((e) => idMap.has(e.source) && idMap.has(e.target))
      .map((e, i) => ({
        ...e,
        id: `e_${idMap.get(e.source)}_${idMap.get(e.target)}_${nodes.length + i + 1}`,
        source: idMap.get(e.source) as string,
        target: idMap.get(e.target) as string,
        selected: false,
      }));
    setNodes((nds) => [...nds.map((n) => ({ ...n, selected: false })), ...copies]);
    setEdges((eds) => [...eds, ...copiedEdges]);
    setLogs((prev) => [...prev, `Duplicated ${copies.length} step${copies.length === 1 ? "" : "s"}.`]);
  };

  /** Step back to the graph as it was before the last structural edit. */
  const handleUndo = () => {
    const previous = historyRef.current[historyRef.current.length - 1];
    if (!previous) return;

    const unchanged = previous.nodes === nodes && previous.edges === edges;
    historyRef.current.pop();
    setCanUndo(historyRef.current.length > 0);
    if (unchanged) return;

    // C2b: the graph being left behind is what Redo restores.
    redoRef.current.push({ nodes, edges });
    if (redoRef.current.length > 50) redoRef.current.shift();
    setCanRedo(true);
    suppressHistoryRef.current = true;
    setNodes(previous.nodes);
    setEdges(previous.edges);
    setLogs((prev) => [...prev, "Undid the last change."]);
  };

  /**
   * C2b: Redo — step forward to the graph as it was before the last undo.
   * Mirrors handleUndo: the graph being left behind goes back on the undo
   * stack, so Undo and Redo walk the same history in opposite directions.
   */
  const handleRedo = () => {
    const next = redoRef.current[redoRef.current.length - 1];
    if (!next) return;

    const unchanged = next.nodes === nodes && next.edges === edges;
    redoRef.current.pop();
    setCanRedo(redoRef.current.length > 0);
    if (unchanged) return;

    historyRef.current.push({ nodes, edges });
    if (historyRef.current.length > 50) historyRef.current.shift();
    setCanUndo(true);
    suppressHistoryRef.current = true;
    setNodes(next.nodes);
    setEdges(next.edges);
    setLogs((prev) => [...prev, "Redid the last change."]);
  };

  /**
   * The one save implementation. Returns the agent id on success, null on
   * failure. Used by Save Draft, by Run (execute the saved canvas), and by
   * Deploy (save first, then activate) — so all three always save the same
   * graph. Shares the autosave lock and sends credentials like autosave does.
   */
  const saveDraftInternal = async (): Promise<string | null> => {
    if (loadFailedRef.current) {
      throw new Error(
        "Not saved: the saved agent failed to load, so this canvas is not it. Reload the page.",
      );
    }
    if (saveInFlightRef.current) {
      // A save is already running; wait for it instead of firing a second one.
      for (let i = 0; i < 50 && saveInFlightRef.current; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (saveInFlightRef.current) return null;
    }
    saveInFlightRef.current = true;
    const savingFingerprint = canvasFingerprint(nodes, edges, builderPersona);
    const identityFields = builderIdentitySaveFields(Boolean(agentId));
    const resolvedName = resolveBuilderAgentName(
      agentNameFromQuery,
      identityRef.current.persona?.name ?? null,
    );
    try {
      const workflowPayload = buildWorkflowPayload();
      const endpoint = agentId ? `/api/agents/${agentId}` : "/api/agents";
      const method = agentId ? "PATCH" : "POST";
      const body = agentId
        ? {
            workflow: workflowPayload,
            // Job 6 (S2): same paused-preservation as the auto-save —
            // saving a draft must never silently un-pause the agent.
            // A live agent is NOT un-published by this save either: the
            // server (amendment A-L1) drops a 'draft' status that rides
            // a workflow save, so the live version keeps running.
            status: agentStatusRef.current === "paused" ? "paused" : "draft",
            // N2: same identity rule as the autosave — prompt +
            // systemPrompt + role ride the update, and the name rides
            // only to repair an "Untitled Draft" placeholder.
            ...identityFields,
            // FP1: same rule as the autosave — the context rides only the
            // save right after a Helper generate/merge.
            ...(fidelityContextRef.current
              ? { fidelityContext: fidelityContextRef.current }
              : {}),
          }
        : {
            // N2: a new draft is created whole — resolved name, prompt,
            // systemPrompt and role — never prompt "".
            ...identityFields,
            description: "Saved draft from the visual builder.",
            workflow: workflowPayload,
            status: "draft",
            autoName: true,
          };

      const res = await sendAgentSave(endpoint, method, body);

      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Failed to save draft.");

      // FP1: surface a save-fidelity warning, then clear the context so
      // later manual-edit saves are silent (a throw above keeps it, so a
      // retry still carries it).
      if (agentId && fidelityContextRef.current) {
        if (typeof data?.fidelityWarning === "string" && data.fidelityWarning) {
          surfaceFidelityWarning(data.fidelityWarning);
        }
        fidelityContextRef.current = null;
      }

      const savedId = (data?._id as string | undefined) ?? agentId ?? null;
      if (!savedId) {
        throw new Error("The server answered without an agent id, so the save cannot be confirmed.");
      }
      loadedAgentIdRef.current = savedId;
      if (typeof data?.name === "string") loadedAgentNameRef.current = data.name;
      if (data?._id && typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        params.set("agentId", data._id);
        params.set("agentName", data.name || resolvedName);
        router.replace(`${window.location.pathname}?${params.toString()}`);
      }

      const latest = latestCanvasRef.current;
      if (
        canvasFingerprint(latest.nodes, latest.edges, latest.builderPersona) ===
        savingFingerprint
      ) {
        setAutoSaveStatus("saved");
        setAutoSaveError(null);
        setLastSavedTime(new Date());
        unsavedChanges.current = false;
        setTimeout(() => setAutoSaveStatus("idle"), 2000);
      }
      return savedId;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Failed to save draft.";
      setAutoSaveStatus("error");
      setAutoSaveError(msg);
      throw error;
    } finally {
      saveInFlightRef.current = false;
    }
  };

  const handleSaveDraft = async () => {
    setSaveBusy(true);
    setSaveMessage(null);
    try {
      // Guest: Save writes to this browser, in plain words. The server save
      // below stays login-only — a guest asking the server to save still gets
      // its plain "Log in to use this part." answer (Run / Make live go
      // through saveDraftInternal and keep that behaviour).
      if (!(isLoggedInRef.current ?? (await checkLoggedIn()))) {
        // N2: a guest Save keeps the prompt + persona in this browser,
        // like the guest auto-save above.
        const stored = saveGuestWorkflow(buildGuestStore());
        if (!stored) throw new Error("Could not save in this browser — browser storage is full or blocked.");
        setSavedInBrowser(true);
        setAutoSaveStatus("saved");
        setAutoSaveError(null);
        setLastSavedTime(new Date());
        unsavedChanges.current = false;
        setTimeout(() => setAutoSaveStatus("idle"), 2000);
        setSaveMessage("Saved in this browser.");
        setLogs((prev) => [...prev, "Saved in this browser."]);
        return;
      }
      const savedId = await saveDraftInternal();
      if (!savedId) throw new Error("Save is already in progress — try again in a moment.");
      setSaveMessage("Draft saved.");
      setLogs((prev) => [...prev, "Draft saved."]);
      router.refresh();
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Failed to save draft.";
      setSaveMessage(msg);
      setLogs((prev) => [...prev, `${msg}`]);
      // Apple-fix (Lane F2): a short double-pulse when a save fails.
      hapticError();
    } finally {
      setSaveBusy(false);
    }
  };

  /**
   * Ask the deterministic engine what this prompt means, then apply whatever it
   * comes back with. The engine never guesses: if a reference resolves to zero
   * or several nodes it says so and returns no actions, which is what keeps the
   * canvas from drifting every time the prompt is something it didn't expect.
   */
  const submitPrompt = (raw: string) => {
    const promptText = raw.trim();
    if (!promptText) return;

    setAssistantMessages((prev) => [...prev, { role: "user", content: promptText }]);
    setAssistantInput("");

    const graph = graphSnapshot();
    const result = runKimiCommand(promptText, graph);
    const firstLine = result.reply.split("\n")[0];
    setLogs((prev) => [...prev, `[Helper] ${firstLine}`]);

    const wantsUndo = result.actions.some((a) => a.kind === "undo");
    if (wantsUndo) {
      handleUndo();
    } else if (result.actions.length > 0) {
      // A rename leaves the node count alone, so tell the history effect about
      // it explicitly; structural edits are picked up automatically.
      if (result.actions.some((a) => a.kind === "rename-node")) setRenameRequest((n) => n + 1);

      const next = applyActions(graph, result.actions);
      const grew = next.nodes.length > graph.nodes.length;
      setNodes(next.nodes);
      setEdges(next.edges);
      if (grew) setFitToken((t) => t + 1);
    }

    setAssistantMessages((prev) => [...prev, { role: "assistant", content: result.reply }]);
  };

  const handleAssistantSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    submitPrompt(assistantInput);
  };

  const fetchGeneratedWorkflow = async (prompt: string) => {
    const res = await fetch('/api/agents/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const workflow = data.workflow || data;
    // N2 (R2): the persona the generator returns is the agent's
    // identity — consume it here instead of dropping it. When the
    // server sent none (older response), derive the same persona
    // locally from the same words, so the agent is never left
    // identity-less after a generate.
    const persona: AgentPersona = isAgentPersona(data?.persona)
      ? (data.persona as AgentPersona)
      : derivePersona(prompt);
    return { mapped: mapWorkflowToCanvas(workflow), persona };
  };

  const generateFromDescription = async (event: React.FormEvent) => {
    event.preventDefault();
    const prompt = generateInput.trim();
    if (!prompt || generating) return;
    setGenerating(true);
    setMergeSummary(null);
    setRebuildConfirm(null);
    setLogs((prev) => [...prev, `[Helper] Building a workflow for: ${prompt}`]);
    try {
      // FP1: capture the pre-merge identity set BEFORE the merge, from the
      // same payload shape the save sends — id+type+name of every step on
      // the canvas right now. O3: each node also carries the canonical hash
      // of its config, so the save can warn when the merge rewrites a kept
      // step's settings instead of leaving it untouched.
      const preMergeNodes = buildWorkflowPayload().nodes.map((n) => ({
        id: n.id,
        type: n.type,
        name: n.name,
        configHash: hashValue(n.config ?? {}),
      }));
      const { mapped, persona } = await fetchGeneratedWorkflow(prompt);
      // N2: the generated persona becomes this agent's identity, so
      // the next save stores it — and the review panel shows it for
      // checking before that save.
      setBuilderIdentity(prompt, persona);
      // R4.1: merge, never wholesale-replace. The steps already on the
      // canvas stay exactly as they are; only the new ones are appended
      // (fresh ids, laid out after the existing nodes). The 3 s auto-save
      // then persists exactly this merged graph.
      const merged = mergeWorkflow({ nodes, edges }, mapped);
      setNodes(merged.nodes);
      setEdges(merged.edges);
      // FP1: the NEXT save (the 3 s auto-save or an explicit save) carries
      // this context so the server can compare the saved graph against
      // what was asked and what was already there; that save clears it.
      fidelityContextRef.current = { prompt, preMergeNodes };
      const summary = `kept ${merged.kept} steps, added ${merged.added} steps`;
      setMergeSummary(summary);
      setFitToken((t) => t + 1);
      setFitMode("first");
      setLogs((prev) => [...prev, `[Helper] ${summary}.`]);
      setAssistantMessages((prev) => [...prev, { role: 'assistant', content: `Built from your description — ${summary}. You can change it with the helper or by dragging steps yourself.` }]);
      setGenerateInput('');
    } catch (err) {
      setLogs((prev) => [...prev, `[Helper] Couldn't build it: ${err instanceof Error ? err.message : 'unknown error'}`]);
    } finally {
      setGenerating(false);
    }
  };

  /**
   * R4.1: the only path that wholesale-replaces the canvas. Opens an
   * inline confirmation listing the steps that will be removed; nothing
   * is replaced until the user confirms it there.
   */
  const requestRebuild = () => {
    if (generating || !generateInput.trim() || nodes.length === 0) return;
    setRebuildConfirm(nodes.map((n) => labelOf(n) || "(untitled)"));
  };

  const confirmRebuild = async () => {
    const prompt = generateInput.trim();
    const removed = rebuildConfirm ?? [];
    if (!prompt || generating) return;
    setRebuildConfirm(null);
    setGenerating(true);
    setMergeSummary(null);
    setLogs((prev) => [...prev, `[Helper] Rebuilding from scratch for: ${prompt}`]);
    try {
      const { mapped, persona } = await fetchGeneratedWorkflow(prompt);
      // N2: the rebuilt agent's identity is the generated persona.
      setBuilderIdentity(prompt, persona);
      graphLevelRef.current = mapped.graphLevel;
      setNodes(mapped.nodes);
      setEdges(mapped.edges);
      // FP1: a rebuild intentionally removes the pre-existing steps, so
      // there is nothing to preserve (empty identity set) — but the prompt
      // check still applies to the rebuilt graph on the next save.
      fidelityContextRef.current = { prompt, preMergeNodes: [] };
      setFitToken((t) => t + 1);
      setFitMode("first");
      setLogs((prev) => [...prev, `[Helper] Rebuilt from scratch: removed ${removed.length} step(s), built ${mapped.nodes.length} step(s).`]);
      setAssistantMessages((prev) => [...prev, { role: 'assistant', content: `Rebuilt from scratch — the ${removed.length} step(s) listed were removed and replaced with ${mapped.nodes.length} new step(s).` }]);
      setGenerateInput('');
    } catch (err) {
      setLogs((prev) => [...prev, `[Helper] Couldn't rebuild it: ${err instanceof Error ? err.message : 'unknown error'}`]);
    } finally {
      setGenerating(false);
    }
  };

  /** Quick-command chip. The prompt rides on the element so this stays a named
   *  handler rather than a fresh closure per item. */
  const handleQuickCommand = (event: React.MouseEvent<HTMLButtonElement>) => {
    const prompt = event.currentTarget.getAttribute("data-prompt");
    if (prompt) submitPrompt(prompt);
  };

  // Render left library. Two disclosures, each a real <button> with
  // aria-expanded, so the headers actually open and close. The plain
  // list starts open and owns the scroll space. AF-005 (M2): one
  // merged list — the registry groups first, then the two classic
  // steps (AI step, Your files) that have no registry description —
  // with a single count in the header, so the panel never shows two
  // contradictory counts again.
  const renderLeftPanel = () => (
    <div className="flex-1 flex flex-col min-h-0 text-left select-none">
      <button
        type="button"
        onClick={() => setStepsOpen((open) => !open)}
        aria-expanded={stepsOpen}
        className="p-4 border-b border-[var(--border)] flex items-center justify-between w-full text-left hover:bg-[var(--row-hover)] transition-colors"
      >
        <span className="text-xs font-bold text-[var(--text)] uppercase tracking-wide">Steps to add</span>
        <span className="flex items-center gap-2">
          <span className="text-[10px] text-muted">{listNodeTypes().length + CLASSIC_PALETTE_ENTRIES.length} kinds of step</span>
          <ChevronDown className={`icon-xs shrink-0 text-muted transition-transform ${stepsOpen ? "rotate-180" : ""}`} />
        </span>
      </button>
      {stepsOpen && (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {REGISTRY_GROUP_ORDER.map(({ group, heading }) => {
            const entries = listNodeTypes(group);
            if (entries.length === 0) return null;
            return (
              <div key={group} className="space-y-1.5">
                <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">{heading}</span>
                {entries.map((desc) => (
                  <div
                    key={desc.name}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleAddRegistryNode(desc)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleAddRegistryNode(desc);
                      }
                    }}
                    aria-label={`Add ${plainKindName(desc.displayName)}`}
                    className="ruled-row flex cursor-pointer gap-3 px-1 py-3 select-none group"
                  >
                    <TypeIconTile type={desc.displayName} />
                    <div className="flex flex-col text-left min-w-0">
                      <span className="text-xs font-semibold text-[var(--text)] group-hover:text-[var(--accent)] transition-colors">
                        {plainKindName(desc.displayName)}
                      </span>
                      <span className="font-mono text-[8px] text-muted tracking-wide uppercase mt-0.5">
                        {connectionForNode(desc.displayName).label}
                      </span>
                      <span className="text-[9px] text-muted mt-1 leading-relaxed">
                        {desc.description ?? ""}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
          <div className="space-y-1.5">
            <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">Classic steps</span>
            {CLASSIC_PALETTE_ENTRIES.map((node) => {
              return (
                <div
                  key={node.type}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleAddNode(node.type)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleAddNode(node.type);
                    }
                  }}
                  aria-label={`Add ${node.label} step`}
                  className="ruled-row flex cursor-pointer gap-3 px-1 py-3 select-none group"
                >
                  <TypeIconTile type={node.type} />
                  <div className="flex flex-col text-left min-w-0">
                    <span className="text-xs font-semibold text-[var(--text)] group-hover:text-[var(--accent)] transition-colors">
                      {node.label}
                    </span>
                    <span className="font-mono text-[8px] text-muted tracking-wide uppercase mt-0.5">
                      {connectionForNode(node.type).label}
                    </span>
                    <span className="text-[9px] text-muted mt-1 leading-relaxed">
                      {node.description}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-[10px] text-muted leading-relaxed">
            These steps run on their own as part of your flow. Pick one on the canvas to change its settings.
          </p>
        </div>
      )}
      {/* MERGE-2 (AF-008/009): AI Copilot — plan a workflow in plain
          words, edit the graph on the canvas, debug a failed run, or
          check for waste. Same disclosure pattern as the steps list
          above; the panel reads the live canvas and applies approved
          changes back onto it. */}
      <button
        type="button"
        onClick={() => setCopilotOpen((open) => !open)}
        aria-expanded={copilotOpen}
        className="p-4 border-t border-b border-[var(--border)] flex items-center justify-between w-full text-left hover:bg-[var(--row-hover)] transition-colors active:scale-[0.97]"
      >
        <span className="text-xs font-bold text-[var(--text)] uppercase tracking-wide">AI Copilot</span>
        <span className="flex items-center gap-2">
          <span className="text-[10px] text-muted">Plan · Edit · Debug · Optimize</span>
          <ChevronDown className={`icon-xs shrink-0 text-muted transition-transform ${copilotOpen ? "rotate-180" : ""}`} />
        </span>
      </button>
      {/* The panel opens and closes on the house spring from its
          trigger (audit M7): height-auto so the spring rides the live
          content height, symmetric on enter and exit. */}
      <AnimatePresence initial={false}>
        {copilotOpen && (
          <motion.div
            key="copilot"
            className="flex-1 min-h-0 overflow-hidden"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={houseSpringTransition}
          >
            <div className="max-h-[60vh] overflow-y-auto p-4">
              <CopilotPanel definition={copilotDefinition} onDefinitionChange={handleCopilotDefinitionChange} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

    </div>
  );

  // Render right helper panel (no step settings: those live in
  // renderStepSettings below, so the inspector can dock or sheet).
  const renderHelperPanel = () => (
    <div className="flex-grow flex flex-col min-h-0 text-left select-none">
      <div className="p-4 border-b border-[var(--border)] flex items-center justify-between">
        <span className="text-xs font-bold text-[var(--text)] uppercase tracking-wide">Helper</span>
      </div>
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        <div className="notice">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--accent)]">
            Live editing
          </div>
          <p className="mt-2 text-[10px] text-muted leading-relaxed">
            I read what is on the canvas and change it directly — add, remove, rename, connect or undo. If I
            cannot tell which step you mean, I say so instead of guessing.
          </p>
        </div>

        <form onSubmit={generateFromDescription} className="space-y-2">
          <textarea
            value={generateInput}
            onChange={(e) => setGenerateInput(e.target.value)}
            placeholder="Describe what you want it to do, in your own words"
            className="textarea min-h-20 w-full"
          />
          <Button type="submit" size="sm" className="w-full" disabled={generating}>
            <Bot className="mr-1.5 icon-xs" />
            {generating ? 'Building...' : 'Build it for me'}
          </Button>
        </form>

        {mergeSummary && (
          <p className="text-[11px] text-muted leading-relaxed break-words" role="status">
            {mergeSummary}
          </p>
        )}

        {/* Agent identity (N2): the derived persona, shown for review
            and edit before the first save — like the create page. The
            name, greeting and instructions here are what the next save
            stores with the agent. */}
        {builderPersona && (
          <div className="space-y-2 rounded border border-[var(--border)] p-3">
            <p className="text-xs font-semibold text-[var(--text)]">Who this agent is</p>
            <p className="text-[11px] text-muted leading-relaxed">
              Built from your description. Change anything that does not sound right — this is how the
              agent will introduce itself and answer.
            </p>
            <div className="space-y-1.5">
              <label htmlFor="builder-persona-name" className="text-[10px] font-semibold text-[var(--muted)]">
                Agent name
              </label>
              <input
                id="builder-persona-name"
                type="text"
                className="input w-full text-xs"
                value={builderPersona.name}
                onChange={(e) => patchBuilderPersona({ name: e.target.value })}
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="builder-persona-role" className="text-[10px] font-semibold text-[var(--muted)]">
                Role — what kind of helper this is
              </label>
              <select
                id="builder-persona-role"
                className="input w-full text-xs"
                value={builderPersona.role}
                onChange={(e) => patchBuilderPersona({ role: e.target.value as AgentPersona["role"] })}
              >
                {AGENT_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {role.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="builder-persona-greeting" className="text-[10px] font-semibold text-[var(--muted)]">
                First hello — what the agent says when it greets you
              </label>
              <textarea
                id="builder-persona-greeting"
                className="textarea min-h-17.5 w-full text-xs"
                value={builderPersona.greeting}
                onChange={(e) => patchBuilderPersona({ greeting: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="builder-persona-system-prompt" className="text-[10px] font-semibold text-[var(--muted)]">
                Instructions — how the agent should act
              </label>
              <textarea
                id="builder-persona-system-prompt"
                className="textarea min-h-40 w-full text-[11px]"
                value={builderPersona.systemPrompt}
                onChange={(e) => patchBuilderPersona({ systemPrompt: e.target.value })}
              />
              <p className="text-[10px] text-[var(--muted)]">
                Tone: {builderPersona.tone}. Saved with the agent on the next save.
              </p>
            </div>
            {builderPrompt && (
              <p className="text-[10px] text-[var(--muted)] leading-relaxed break-words">
                Instructions saved with this agent ({builderPrompt.length} characters):{" "}
                {builderPrompt.length > 200 ? `${builderPrompt.slice(0, 200)}…` : builderPrompt}
              </p>
            )}
          </div>
        )}

        {rebuildConfirm ? (
          <div className="space-y-2 rounded border border-[var(--border)] p-3">
            <p className="text-xs font-semibold text-[var(--text)]">Rebuild from scratch?</p>
            <p className="text-[11px] text-muted leading-relaxed">
              This removes these {rebuildConfirm.length} step{rebuildConfirm.length === 1 ? "" : "s"} and
              replaces them with a fresh agent:
            </p>
            <ul className="list-disc pl-4 text-[11px] text-muted leading-relaxed break-words">
              {rebuildConfirm.map((step) => (
                <li key={step} className="break-words">{step}</li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="danger"
                className="flex-1"
                onClick={confirmRebuild}
                disabled={generating}
              >
                Yes, remove them
              </Button>
              <Button type="button" size="sm" variant="outline" className="flex-1" onClick={() => setRebuildConfirm(null)}>
                Keep my steps
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="w-full"
            onClick={requestRebuild}
            disabled={generating || !generateInput.trim() || nodes.length === 0}
            title={
              nodes.length === 0
                ? "Add a step first — there is nothing to rebuild from"
                : "Replace the whole canvas with a fresh agent (asks first)"
            }
          >
            Rebuild from scratch
          </Button>
        )}

        <form onSubmit={handleAssistantSubmit} className="space-y-2">
          <textarea
            value={assistantInput}
            onChange={(e) => setAssistantInput(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends; Shift+Enter keeps the newline.
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="e.g. add a files step and connect it to the start"
            className="textarea min-h-24 w-full"
          />
          <Button type="submit" size="sm" className="w-full">
            <Send className="mr-1.5 icon-xs" />
            Send
          </Button>
        </form>

        <div className="space-y-1.5">
          <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">Try</span>
          <div className="flex flex-wrap gap-1.5">
            {QUICK_COMMANDS.map((command) => (
              <button
                key={command}
                type="button"
                data-prompt={command}
                onClick={handleQuickCommand}
                className="rounded-[2px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1 text-[10px] text-muted transition-colors hover:border hover:border-[var(--border-strong)] hover:text-[var(--accent)]"
              >
                {command}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          {assistantMessages.map((msg, index) => (
            <div key={`${msg.role}-${index}`} className={`rounded-[2px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-[10px] leading-relaxed ${msg.role === "assistant" ? "border-l-[3px] border-l-[var(--accent)] text-[var(--text)]" : "text-muted"}`}>
              <div className="mb-1 text-[9px] font-semibold uppercase tracking-wider opacity-70">{msg.role === "assistant" ? "Helper" : "You"}</div>
              <div className="whitespace-pre-line">{msg.content}</div>
            </div>
          ))}
        </div>

        {/* Run input: what Run executes the workflow with */}
        <div className="space-y-1.5 border-t border-[var(--border)] pt-4">
          <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">What to run it with</label>
          <textarea
            value={runInput}
            onChange={(e) => setRunInput(e.target.value)}
            placeholder="What should this agent do?"
            className="textarea h-16 w-full"
          />
          <p className="text-[10px] text-muted">Run saves your work first, then runs it for real.</p>
        </div>
      </div>
    </div>
  );

  // Render right panel — the whole right column: the inspector docked
  // at the top (wide only) above the Helper. The dock is gated on the
  // inspector mode as well as the selection, so this same function is
  // safe to call for the narrow Helper section below the canvas: on a
  // narrow canvas the mode is "sheet", the dock stays out, and the
  // Helper renders in-flow — the same panel, not a copy (§8).
  const renderRightPanel = () => (
    <div className="flex h-full flex-col min-h-0">
      <AnimatePresence initial={false}>
        {showInspector && inspectorMode(isNarrowCanvas) === "docked" && (
          <motion.div
            key="inspector"
            className="flex shrink-0 flex-col border-b border-[var(--border)] max-h-[45%]"
            initial={{ x: 32, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 32, opacity: 0 }}
            transition={houseSpringTransition}
          >
            {renderStepSettings(onPaneClick)}
          </motion.div>
        )}
      </AnimatePresence>
      {/* C2c: Files — the agent's knowledge files, docked in the builder
          between the inspector and the helper, so files are managed where
          the agent is edited. On a narrow canvas this rides the same
          in-flow section as the helper below. */}
      {filesPanelOpen && (
        <div className="flex max-h-[45%] shrink-0 flex-col">
          <FilesPanel
            onClose={() => setFilesPanelOpen(false)}
            selectedDocumentIds={nodes.flatMap((n) => {
              const config = (n.data?.config ?? {}) as Record<string, unknown>;
              const ids = Array.isArray(config.documentIds)
                ? config.documentIds.filter((id): id is string => typeof id === 'string')
                : [];
              const single = typeof config.documentId === 'string' ? config.documentId : '';
              return single && !['all', 'default'].includes(single.toLowerCase()) ? [...ids, single] : ids;
            })}
            readsAllFiles={nodes.some((n) => {
              const config = (n.data?.config ?? {}) as Record<string, unknown>;
              const single = typeof config.documentId === 'string' ? config.documentId : '';
              return ['all', 'default'].includes(single.toLowerCase());
            })}
            onDetachDocument={(documentId) =>
              setNodes((nds) =>
                nds.map((n) => {
                  const config = { ...((n.data?.config ?? {}) as Record<string, unknown>) };
                  if (Array.isArray(config.documentIds)) {
                    config.documentIds = (config.documentIds as unknown[]).filter((id) => id !== documentId);
                  }
                  if (config.documentId === documentId) config.documentId = undefined;
                  if (config.ragIndex === documentId) config.ragIndex = undefined;
                  // Detaching from an All-your-files step: the sentinel
                  // must go too, or the agent would keep reading the
                  // file the user just removed (false success).
                  const single = typeof config.documentId === 'string' ? config.documentId : '';
                  if (['all', 'default'].includes(single.toLowerCase())) {
                    config.documentId = undefined;
                    config.documentIds = [];
                  }
                  return { ...n, data: { ...n.data, config } };
                }),
              )
            }
          />
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col">{renderHelperPanel()}</div>
    </div>
  );

  // Phone inspector sheet (audit M5): when a step or connection is
  // tapped on a narrow canvas, its settings ride a bottom sheet up
  // from the bottom edge on the house spring, with a scrim behind it.
  // Tapping the scrim, or the sheet's close button, deselects
  // (onPaneClick). The sheet exits the same way it entered — symmetric,
  // from the trigger. Extracted so the narrow Helper section below
  // stays a plain in-flow flex child (§8): no fixed/absolute markup
  // lives in that section's source.
  const renderInspectorSheet = () => (
    <>
      <AnimatePresence>
        {inspectorMode(isNarrowCanvas) === "sheet" && showInspector && (
          <motion.div
            key="inspector-scrim"
            className="fixed inset-0 z-40 bg-black/55"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={houseSpringTransition}
            onClick={onPaneClick}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {inspectorMode(isNarrowCanvas) === "sheet" && showInspector && (
          <motion.div
            key="inspector-sheet"
            role="dialog"
            aria-label="Step settings"
            className="fixed inset-x-0 bottom-0 z-50 max-h-[85dvh] overflow-y-auto rounded-t-[4px] border border-[var(--border)] bg-[var(--surface)]"
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={houseSpringTransition}
          >
            <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-[var(--border-strong)]" aria-hidden="true" />
            {renderStepSettings(onPaneClick)}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );

  // Render step settings — the inspector for the tapped step.
  // On a wide screen it docks at the top of the right column;
  // on a phone it rides the bottom sheet (see the return below).
  // onClose deselects the step (the sheet/scrim and the docked
  // panel both close through it).
  const renderStepSettings = (onClose?: () => void) => (
    <div
      className="flex-grow flex flex-col min-h-0 text-left select-none"
      onFocusCapture={beginLabelEdit}
      onBlurCapture={commitLabelEdit}
    >
      <div className="p-4 border-b border-[var(--border)] flex items-center justify-between">
        <span className="text-xs font-bold text-[var(--text)] uppercase tracking-wide">Step settings</span>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close step settings"
            className="flex h-11 w-11 items-center justify-center rounded-sm text-muted hover:text-foreground active:scale-[0.97]"
          >
            <X className="icon-sm" />
          </button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto p-4 space-y-4">

        {selectedNode ? (
          <div className="space-y-3.5">
            {/* Which app this step involves, at a glance. */}
            <div className="flex items-center gap-2.5 rounded-[2px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
              <TypeIconTile type={selectedNode.data.type} config={selectedConfig} selected />
              <div className="flex flex-col text-left min-w-0">
                <span className="text-xs font-semibold text-[var(--text)] truncate">{selectedNode.data.label}</span>
                <span className="font-mono text-[8px] text-muted tracking-wide uppercase mt-0.5">
                  {connectionForNode(selectedNode.data.type, selectedConfig).label}
                </span>
              </div>
            </div>
            <Input
              label="Step name"
              value={selectedNode.data.label}
              onFocus={beginLabelEdit}
              onBlur={commitLabelEdit}
              onChange={(e) => {
                const val = e.target.value;
                setNodes((nds) =>
                  nds.map((n) => (n.id === selectedNode.id ? { ...n, data: { ...n.data, label: val } } : n))
                );
              }}
            />
            <Input
              label="What this step does"
              value={selectedNode.data.description}
              onFocus={beginLabelEdit}
              onBlur={commitLabelEdit}
              onChange={(e) => {
                const val = e.target.value;
                setNodes((nds) =>
                  nds.map((n) => (n.id === selectedNode.id ? { ...n, data: { ...n.data, description: val } } : n))
                );
              }}
            />

            {selectedNode.data.type === "LLM Node" && (
              <div className="space-y-4">
                {(() => {
                  // M2/M3, D5(a): the step takes provider + key + model
                  // through the shared ProviderKeyField — no second key
                  // field. Signed-in steps use the provider key saved in
                  // Settings; only guests can enter a browser-only key.
                  // The step stores a provider reference only
                  // (config.llmProvider) and a model (config.model):
                  // never key material, so the workflow doc holds no
                  // secret. The key typed by a guest lives in this
                  // browser only and the Run button sends it with the
                  // run; Check key tests it without saving it anywhere. Picking a
                  // provider here runs this step on that provider's
                  // stored key, even when the agent's key is another
                  // provider. No provider picked: the step uses the
                  // run's key (agent / stored / env).
                  const stepProvider =
                    typeof selectedConfig.llmProvider === "string" && selectedConfig.llmProvider
                      ? selectedConfig.llmProvider
                      : "";
                  const savedByok = agentId ? null : loadByokKey();
                  const byokForStep =
                    savedByok && (!stepProvider || savedByok.provider === stepProvider)
                      ? savedByok
                      : null;
                  const saveStepKey = (key: string, baseUrl: string) => {
                    if (!key.trim()) {
                      clearByokKey();
                    } else {
                      saveByokKey({
                        provider: stepProvider || savedByok?.provider || "openrouter",
                        key: key.trim(),
                        ...(typeof selectedConfig.model === "string" && selectedConfig.model
                          ? { model: selectedConfig.model }
                          : {}),
                        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
                      });
                    }
                    // The key lives outside the node config, so
                    // re-render through a no-op config patch — the
                    // field above reads it back from the browser
                    // store on the next render.
                    updateSelectedConfig({});
                  };
                  return (
                    <>
                      <ProviderKeyField
                        provider={stepProvider || savedByok?.provider || ""}
                        onProviderChange={(id) => updateSelectedConfig({ llmProvider: id })}
                        apiKey={byokForStep?.key ?? ""}
                        onApiKeyChange={(v) => saveStepKey(v, byokForStep?.baseUrl ?? "")}
                        baseUrl={byokForStep?.baseUrl ?? ""}
                        onBaseUrlChange={(v) => saveStepKey(byokForStep?.key ?? "", v)}
                        model={typeof selectedConfig.model === "string" ? selectedConfig.model : ""}
                        onModelChange={(v) => updateSelectedConfig({ model: v || undefined })}
                        useAccountKey={Boolean(agentId)}
                        idPrefix={`llm-${selectedNode.id}`}
                      />
                      {!agentId && (
                        <p className="text-[10px] text-muted">
                          Your key is kept only for this tab — it is cleared when this tab closes, and
                          any script on this site could read it while the tab is open. It is sent when
                          you press Run and is never saved in the agent. For a Custom service, type
                          the key first, then the web address.
                        </p>
                      )}
                    </>
                  );
                })()}
                <div className="space-y-1.5">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">System Prompt</label>
                  <textarea
                    value={typeof selectedConfig.systemPrompt === "string" ? selectedConfig.systemPrompt : ""}
                    onChange={(e) => updateSelectedConfig({ systemPrompt: e.target.value })}
                    placeholder="You are a helpful assistant..."
                    className="textarea h-24 w-full text-xs"
                  />
                </div>
                <BuilderNumberField
                  label="Max tokens"
                  value={typeof selectedConfig.maxTokens === "number" ? selectedConfig.maxTokens : undefined}
                  placeholder="1200"
                  hint="Longest answer this step may write. Leave empty for the usual 1200."
                  onCommit={(n) =>
                    updateSelectedConfig({
                      maxTokens: n === undefined ? undefined : Math.max(1, Math.floor(n)),
                    })
                  }
                />
                <BuilderNumberField
                  label="Temperature"
                  value={typeof selectedConfig.temperature === "number" ? selectedConfig.temperature : undefined}
                  placeholder="0.4"
                  hint="How adventurous the answers are: 0 is focused, 2 is wild. Leave empty for the usual 0.4."
                  onCommit={(n) =>
                    updateSelectedConfig({ temperature: n === undefined ? undefined : Math.min(2, Math.max(0, n)) })
                  }
                />
              </div>
            )}

            {selectedNode.data.type === "RAG Node" && (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Your files</label>
                  {(() => {
                    // M8 (step-data-access): a real document picker. The list
                    // comes from GET /api/rag/upload (the same list the
                    // Files page shows); no list endpoint was added.
                    // This panel owns no component state (frozen region),
                    // so the list lives in a namespaced globalThis cache
                    // with a fetch-on-render guard: one in-flight fetch
                    // at most, and a re-render (via updateSelectedConfig)
                    // when it resolves. A future cleanup can move this
                    // into a useState + useEffect pair at the top of the
                    // component; the behaviour is the same either way.
                    type RagPickerDoc = { id: string; name: string; chunks: number }
                    type RagPickerCache = {
                      docs: RagPickerDoc[] | null
                      loading: boolean
                      error: string | null
                      guest: boolean
                    }
                    const holder = globalThis as unknown as { __agentflowRagDocs?: RagPickerCache }
                    const cache =
                      holder.__agentflowRagDocs ??
                      (holder.__agentflowRagDocs = { docs: null, loading: false, error: null, guest: false })
                    if (!cache.docs && !cache.loading && !cache.error && !cache.guest) {
                      cache.loading = true
                      fetch('/api/rag/upload', { credentials: 'include' })
                        .then(async (res) => {
                          if (res.status === 401) {
                            cache.guest = true
                            return
                          }
                          if (!res.ok) throw new Error(`Document list failed (${res.status})`)
                          const data = (await res.json()) as { documents?: Array<{ id?: unknown; name?: unknown; chunks?: unknown }> }
                          cache.docs = (Array.isArray(data.documents) ? data.documents : []).map((d) => ({
                            id: String(d.id ?? ''),
                            name: String(d.name ?? 'Unnamed document'),
                            chunks: typeof d.chunks === 'number' ? d.chunks : 0,
                          })).filter((d) => d.id)
                        })
                        .catch((err: unknown) => {
                          cache.error = err instanceof Error ? err.message : 'Could not load your files.'
                        })
                        .finally(() => {
                          cache.loading = false
                          updateSelectedConfig({})
                        })
                    }
                    // The linked document: a real id in documentId wins;
                    // a non-sentinel legacy ragIndex is honoured too.
                    // File scoping (2026-12-16): absent/empty means NO
                    // files for this agent; only an explicit 'all' /
                    // 'default' sentinel searches the whole library.
                    const linkedId =
                      typeof selectedConfig.documentId === 'string' && selectedConfig.documentId.trim()
                        ? selectedConfig.documentId.trim()
                        : undefined
                    const legacyIndex =
                      typeof selectedConfig.ragIndex === 'string' ? selectedConfig.ragIndex.trim() : ''
                    const legacyId =
                      legacyIndex && legacyIndex.toLowerCase() !== 'all' && legacyIndex.toLowerCase() !== 'default'
                        ? legacyIndex
                        : undefined
                    const effectiveId = linkedId ?? legacyId
                    const linkedDoc = effectiveId && cache.docs ? cache.docs.find((d) => d.id === effectiveId) : undefined
                    const linkedMissing = Boolean(effectiveId && cache.docs && !linkedDoc)
                    const selectedIds = Array.isArray(selectedConfig.documentIds)
                      ? (selectedConfig.documentIds as unknown[]).filter((id): id is string => typeof id === 'string')
                      : []
                    const explicitAll =
                      !effectiveId &&
                      (legacyIndex.toLowerCase() === 'all' || legacyIndex.toLowerCase() === 'default')
                    const status = cache.guest
                      ? 'Log in to pick files for this agent.'
                      : selectedIds.length > 1
                        ? `Searching only the ${selectedIds.length} files selected for this agent.`
                        : effectiveId && linkedDoc
                          ? `Searching only "${linkedDoc.name}" (${linkedDoc.chunks} passages).`
                          : linkedMissing
                            ? 'That file is no longer in your files — this step will find nothing until you pick another file or detach it.'
                            : explicitAll
                              ? 'Everything you have uploaded is searched (you chose all files).'
                              : cache.error
                                ? `Could not load your files (${cache.error})`
                                : !cache.docs
                                  ? 'Loading your files…'
                                  : 'No files selected — this agent cannot read your files until you pick one.'
                    return (
                      <>
                        <select
                          value={effectiveId ?? (explicitAll ? 'all' : '')}
                          onChange={(e) => {
                            const v = e.target.value
                            if (v === 'all') {
                              updateSelectedConfig({ documentId: 'all', ragIndex: undefined, documentIds: undefined })
                            } else if (v) {
                              updateSelectedConfig({ documentId: v, ragIndex: undefined, documentIds: [v] })
                            } else {
                              updateSelectedConfig({ documentId: undefined, ragIndex: undefined, documentIds: [] })
                            }
                          }}
                          className="select w-full text-xs"
                        >
                          <option value="">No files (agent reads nothing)</option>
                          <option value="all">All your files</option>
                          {cache.docs
                            ? cache.docs.map((d) => (
                                <option key={d.id} value={d.id}>
                                  {d.name} ({d.chunks})
                                </option>
                              ))
                            : null}
                          {effectiveId && !linkedDoc ? (
                            <option value={effectiveId}>
                              {linkedMissing ? 'Linked file (no longer in your files)' : 'Linked file (loading…)'}
                            </option>
                          ) : null}
                        </select>
                        <p className="text-[10px] text-muted">{status}</p>
                        {effectiveId ? (
                          <button
                            type="button"
                            onClick={() => updateSelectedConfig({ documentId: undefined, ragIndex: undefined, documentIds: [] })}
                            className="text-[10px] font-semibold text-[var(--accent)] underline"
                          >
                            Detach from this agent (file stays in Your Files)
                          </button>
                        ) : null}
                        {cache.docs || cache.error ? (
                          <button
                            type="button"
                            onClick={() => {
                              cache.docs = null
                              cache.error = null
                              cache.guest = false
                              updateSelectedConfig({})
                            }}
                            className="block text-[10px] text-muted underline"
                          >
                            Refresh file list
                          </button>
                        ) : null}
                      </>
                    )
                  })()}
                </div>
                <BuilderNumberField
                  label="How many file passages to use"
                  max={50}
                  value={typeof selectedConfig.topK === "number" ? selectedConfig.topK : undefined}
                  placeholder="Your Settings choice"
                  hint="Between 1 and 50. Leave empty to use your Settings choice."
                  onCommit={(n) =>
                    updateSelectedConfig({
                      topK: n === undefined ? undefined : Math.min(50, Math.max(1, Math.round(n))),
                    })
                  }
                />
              </div>
            )}

            {selectedNode.data.type === "API Node" && (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Web address</label>
                  <input
                    type="url"
                    value={typeof selectedConfig.url === "string" ? selectedConfig.url : ""}
                    onChange={(e) => updateSelectedConfig({ url: e.target.value })}
                    placeholder="https://api.example.com/data"
                    className="input w-full text-xs"
                  />
                  <p className="text-[10px] text-muted">Only public web addresses are used. Private or local addresses are blocked.</p>
                </div>
                <div className="space-y-1.5">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Method</label>
                  <select
                    value={typeof selectedConfig.method === "string" ? selectedConfig.method : "GET"}
                    onChange={(e) => updateSelectedConfig({ method: e.target.value })}
                    className="select w-full text-xs"
                  >
                    {["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
                <HeadersField
                  value={selectedConfig.headers}
                  onChange={(next) => updateSelectedConfig({ headers: next })}
                />
                <div className="space-y-1.5">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Body</label>
                  <textarea
                    value={typeof selectedConfig.body === "string" ? selectedConfig.body : ""}
                    onChange={(e) => updateSelectedConfig({ body: e.target.value })}
                    placeholder='{"key": "value"}'
                    spellCheck={false}
                    className="input min-h-20 w-full font-mono text-xs"
                  />
                  <p className="text-[10px] text-muted">Sent with POST, PUT, and PATCH. A JSON object is sent as JSON.</p>
                </div>
                <CredentialPicker
                  types={["httpBasicAuth", "httpHeaderAuth", "oAuth2Api"]}
                  value={(selectedConfig.credentials ?? {}) as Record<string, string>}
                  onChange={(next) => updateSelectedConfig({ credentials: next })}
                  allowRemove
                />
              </div>
            )}

              {selectedNode.data.type === "Condition" && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Rule, in code</label>
                    <input
                      type="text"
                      value={typeof selectedConfig.expression === "string" ? selectedConfig.expression : ""}
                      onChange={(e) => updateSelectedConfig({ expression: e.target.value, condition: undefined })}
                      placeholder='state == "yes"'
                      className="input w-full text-xs"
                    />
                    <p className="text-[10px] text-muted">Checked against the current text. The flow follows the connection labelled Yes or No. A step with no rule stops the run — set a rule, or use exactly true to always take the Yes way. Typing a rule here clears the structured rule below.</p>
                    {typeof selectedConfig.expression === "string" &&
                      selectedConfig.expression.trim() &&
                      (() => {
                        const preview = evaluateCondition(
                          selectedConfig.expression as string,
                          runInput,
                        );
                        return preview.ok ? (
                          <p className="text-[10px] text-muted">
                            Rule is valid. Against the current &ldquo;What to run it with&rdquo;
                            text it takes the {preview.value ? "Yes" : "No"} way.
                          </p>
                        ) : (
                          <p className="text-[10px] text-[var(--danger)]">
                            This rule cannot run: {preview.error}
                          </p>
                        );
                      })()}
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">Rule, as fields</label>
                    <select
                      value={
                        typeof selectedConfig.condition === "object" && selectedConfig.condition !== null && typeof (selectedConfig.condition as Record<string, unknown>).field === "string"
                          ? String((selectedConfig.condition as Record<string, unknown>).field)
                          : "state"
                      }
                      onChange={(e) => {
                        const current = (typeof selectedConfig.condition === "object" && selectedConfig.condition !== null ? selectedConfig.condition : {}) as Record<string, unknown>;
                        const nextCondition = { field: e.target.value, operator: typeof current.operator === "string" ? current.operator : "==", value: current.value ?? "" };
                        updateSelectedConfig({ condition: nextCondition, expression: undefined });
                      }}
                      className="select w-full text-xs"
                    >
                      <option value="state">The text</option>
                      <option value="state.length">The text length</option>
                    </select>
                    <select
                      value={
                        typeof selectedConfig.condition === "object" && selectedConfig.condition !== null && typeof (selectedConfig.condition as Record<string, unknown>).operator === "string"
                          ? String((selectedConfig.condition as Record<string, unknown>).operator)
                          : "=="
                      }
                      onChange={(e) => {
                        const current = (typeof selectedConfig.condition === "object" && selectedConfig.condition !== null ? selectedConfig.condition : {}) as Record<string, unknown>;
                        const nextCondition = { field: typeof current.field === "string" ? current.field : "state", operator: e.target.value, value: current.value ?? "" };
                        updateSelectedConfig({ condition: nextCondition, expression: undefined });
                      }}
                      className="select w-full text-xs"
                    >
                      <option value="==">is</option>
                      <option value="!=">is not</option>
                      <option value="contains">contains</option>
                      <option value="not_contains">does not contain</option>
                      <option value="starts_with">starts with</option>
                      <option value="ends_with">ends with</option>
                      <option value="&lt;">is less than</option>
                      <option value="&lt;=">is less than or equal to</option>
                      <option value="&gt;">is greater than</option>
                      <option value="&gt;=">is greater than or equal to</option>
                    </select>
                    <input
                      type="text"
                      value={
                        typeof selectedConfig.condition === "object" && selectedConfig.condition !== null && (selectedConfig.condition as Record<string, unknown>).value !== undefined
                          ? String((selectedConfig.condition as Record<string, unknown>).value)
                          : ""
                      }
                      onChange={(e) => {
                        const text = e.target.value;
                        const trimmed = text.trim();
                        const coerced: string | number | boolean =
                          trimmed === "true" ? true : trimmed === "false" ? false : /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : text;
                        const current = (typeof selectedConfig.condition === "object" && selectedConfig.condition !== null ? selectedConfig.condition : {}) as Record<string, unknown>;
                        const nextCondition = { field: typeof current.field === "string" ? current.field : "state", operator: typeof current.operator === "string" ? current.operator : "==", value: coerced };
                        updateSelectedConfig({ condition: nextCondition, expression: undefined });
                      }}
                      placeholder="yes"
                      className="input w-full text-xs"
                    />
                    <p className="text-[10px] text-muted">The same rule as fields: what to compare, how, and to what. Type a word, a number, or true/false — no quotes needed. Editing these clears the rule in code above; only one form is kept, so the rule you see is the rule that runs.</p>
                  </div>
                </div>
              )}

            {selectedRegistryDesc && (
              <StepInspector
                key={selectedNode.id}
                nodeId={selectedNode.id}
                desc={selectedRegistryDesc}
                config={selectedConfig}
                isRunning={isRunning}
                onTestIt={handleRun}
                onSave={applyInspectorSave}
                renderSpecialField={(prop, value, onChange) => {
                  // Lane E (M18): the Ask another agent step's agent field is a
                  // picker, not a bare id text field. (The Execute
                  // Workflow picker is Lane D's — its field lives in
                  // descriptions/flow.ts, outside this lane's set.)
                  if (selectedRegistryDesc.name === "ask" && prop.name === "to") {
                    return (
                      <AgentPickerField
                        prop={prop}
                        value={value ?? prop.default}
                        agentsToAsk={agentsToAsk}
                        onChange={onChange}
                      />
                    );
                  }
                  if (selectedRegistryDesc.name === "executeWorkflow" && prop.name === "workflowId") {
                    return (
                      <WorkflowPickerField
                        prop={prop}
                        value={value ?? prop.default}
                        workflows={agentsToAsk}
                        onChange={onChange}
                      />
                    );
                  }
                  return null;
                }}
                extra={
                  selectedRegistryDesc.name === "httpRequest" ? (
                    <HeadersField
                      value={selectedConfig.headers}
                      onChange={(next) => updateSelectedConfig({ headers: next })}
                    />
                  ) : undefined
                }
              />
            )}
            {/* Lane C (T3): the hosted form link and the answers it
                collects, next to the form's own settings. */}
            {selectedRegistryDesc?.name === "formTrigger" && (
              <div className="space-y-4 border-t border-[var(--border)] pt-4">
                <FormLinkBox agentId={agentId} />
                <FormSubmissionsList
                  agentId={agentId}
                  fields={normaliseFormFields(selectedConfig.formFields)}
                />
              </div>
            )}

            {/* Per-node error and retry (M14): the same three fields on every
                step, registry or legacy. The item executor reads them; on a
                basic legacy-only flow they have no effect, because that
                engine never reads them. */}
            <details className="rounded-[2px] border border-[var(--border)] px-3 py-2">
              <summary className="cursor-pointer text-[11px] font-semibold text-[var(--text)]">
                Advanced
              </summary>
              <div className="space-y-4 pt-3">
                <p className="text-[10px] text-muted">
                  What happens when this step fails. Applies when the agent runs through the step engine (any app step in the agent). On a basic agent with only built-in steps these settings have no effect.
                </p>
                <div className="space-y-1.5">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">On error</label>
                  <select
                    value={typeof selectedConfig.onError === "string" ? selectedConfig.onError : "stop"}
                    onChange={(e) => updateSelectedConfig({ onError: e.target.value })}
                    className="select w-full text-xs"
                  >
                    <option value="stop">Stop the run</option>
                    <option value="continueRegularOutput">Carry on as normal</option>
                    <option value="continueErrorOutput">Carry on down the error path</option>
                  </select>
                  <p className="text-[10px] text-muted">Stop ends the run at this step. Carry on sends the failed step&apos;s error onward instead — down the error connection, or the normal one.</p>
                </div>
                <BuilderNumberField
                  label="Tries"
                  value={typeof selectedConfig.maxTries === "number" ? selectedConfig.maxTries : 1}
                  hint="How many times to try this step before giving up. 1 means try once, no retry."
                  onCommit={(n) =>
                    updateSelectedConfig({
                      maxTries: n === undefined ? 1 : Math.max(1, Math.floor(n)),
                    })
                  }
                />
                <BuilderNumberField
                  label="Wait between tries (ms)"
                  value={typeof selectedConfig.waitBetweenTries === "number" ? selectedConfig.waitBetweenTries : 0}
                  hint="Pause in milliseconds between one try and the next. 0 means retry at once."
                  onCommit={(n) =>
                    updateSelectedConfig({
                      waitBetweenTries: n === undefined ? 0 : Math.max(0, Math.floor(n)),
                    })
                  }
                />
              </div>
            </details>

          </div>
        ) : (
          <div className="border-y border-[var(--border)] py-8 text-center text-xs text-muted">
            Pick a step on the canvas to change its settings.
          </div>
        )}
            {/* Edge labels: Yes/No for Choice steps (Condition and If),
                rule outputs for Switch, and the error path for any
                step whose On error setting arms it. The Run check
                refuses labels the executor would not follow, so every
                label it demands must be settable here. */}
            {selectedEdges.length > 0 && (
              <div className="space-y-4 border-t border-[var(--border)] pt-4">
                <div className="space-y-1.5">
                  <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">Which way to go</span>
                  {(() => {
                    const edge = selectedEdges[0];
                    const sourceNode = nodes.find((n) => n.id === edge.source);
                    const sourceKind =
                      (sourceNode?.data?.nodeType as string | undefined) ??
                      (sourceNode?.data?.type as string | undefined) ??
                      "";
                    const currentLabel = typeof edge.label === "string" ? edge.label : "";
                    const setLabel = (label: string) =>
                      setEdges((eds) =>
                        eds.map((ed) =>
                          ed.id === edge.id ? { ...ed, label: label || undefined } : ed,
                        ),
                      );
                    const sourceConfig = (sourceNode?.data?.config ?? {}) as Record<
                      string,
                      unknown
                    >;
                    const errorArmed = sourceConfig.onError === "continueErrorOutput";

                    if (sourceKind === "Condition" || sourceKind === "if" || sourceKind === "If") {
                      return (
                        <>
                          <select
                            value={currentLabel}
                            onChange={(e) => setLabel(e.target.value)}
                            className="select w-full text-xs"
                          >
                            <option value="">No label (only way out)</option>
                            <option value="true">Yes — follow when the rule is true</option>
                            <option value="false">No — follow when the rule is false</option>
                            {currentLabel &&
                              currentLabel !== "true" &&
                              currentLabel !== "false" && (
                                <option value={currentLabel}>
                                  {currentLabel} (saved label — pick Yes or No)
                                </option>
                              )}
                          </select>
                          <p className="text-[10px] text-muted">The flow follows the connection whose label matches the result.</p>
                        </>
                      );
                    }

                    if (sourceKind === "switch" || sourceKind === "Switch") {
                      const outputs = new Set<string>(["default"]);
                      for (const key of ["rules", "expressionRules"]) {
                        const rules = sourceConfig[key];
                        if (!Array.isArray(rules)) continue;
                        rules.forEach((rule, index) => {
                          const output =
                            rule && typeof rule === "object"
                              ? (rule as Record<string, unknown>).output
                              : undefined;
                          outputs.add(
                            typeof output === "string" && output
                              ? output
                              : `output${index}`,
                          );
                        });
                      }
                      return (
                        <>
                          <select
                            value={currentLabel}
                            onChange={(e) => setLabel(e.target.value)}
                            className="select w-full text-xs"
                          >
                            <option value="">No label (pick the rule output)</option>
                            {[...outputs].map((output) => (
                              <option key={output} value={output}>
                                {output === "default"
                                  ? "default — no rule matched"
                                  : `${output} — that rule matched`}
                              </option>
                            ))}
                            {errorArmed && (
                              <option value="error">error — this step failed</option>
                            )}
                            {currentLabel &&
                              !outputs.has(currentLabel) &&
                              currentLabel !== "error" && (
                                <option value={currentLabel}>
                                  {currentLabel} (saved label — no rule produces it)
                                </option>
                              )}
                          </select>
                          <p className="text-[10px] text-muted">Each connection follows one rule output. The names come from the Switch step&apos;s rules.</p>
                        </>
                      );
                    }

                    if (errorArmed || currentLabel) {
                      return (
                        <>
                          <select
                            value={currentLabel}
                            onChange={(e) => setLabel(e.target.value)}
                            className="select w-full text-xs"
                          >
                            <option value="">Normal way out</option>
                            {errorArmed && (
                              <option value="error">Error way — follow when this step fails</option>
                            )}
                            {currentLabel && currentLabel !== "error" && (
                              <option value={currentLabel}>
                                {currentLabel} (saved label — it would never run)
                              </option>
                            )}
                            {currentLabel === "error" && !errorArmed && (
                              <option value="error">
                                error (saved label — arm it in the step&apos;s Advanced settings)
                              </option>
                            )}
                          </select>
                          <p className="text-[10px] text-muted">
                            {errorArmed
                              ? "This step is set to carry on down the error path when it fails."
                              : "Labels only steer Choice steps and error paths."}
                          </p>
                        </>
                      );
                    }

                    return (
                      <p className="text-[10px] text-muted">
                        This connection comes from a {plainKindName(sourceNode?.data?.type) || "step"} — labels only steer Choice steps and error paths.
                      </p>
                    );
                  })()}
                </div>
              </div>
            )}

      </div>
    </div>
  );

  // Render bottom log panel — the step-by-step record (audit m7).
  // Run traces ([Run], [EXECUTION], [Answer]) are machine output and
  // stay mono; the user-facing status lines are sans, with no
  // bracketed Note prefix — the record reads as status, not logs.
  const renderBottomLogs = () => (
    <div className="h-full px-4 py-2 text-[11px] flex flex-col text-left select-text">
      {logs.map((log, i) => {
        const isTrace = /^\[(Run|EXECUTION|Answer)\]/.test(log);
        return (
          <div
            key={i}
            className={`border-b border-[var(--border)] py-1 ${
              isTrace ? "font-mono text-[var(--text)]" : "text-muted"
            }`}
          >
            {log}
          </div>
        );
      })}
    </div>
  );

  // The latest line, for the collapsed log bar (audit m7: one status
  // line on a phone until the record is expanded).
  const lastLogLine = logs.length > 0 ? logs[logs.length - 1] : null;

  return (
    <BuilderLayout
      title="Agent builder"
      subtitle="Add steps, connect them in order, then press Run."
      leftPanel={renderLeftPanel()}
      // Apple-fix (Lane F2, audit M5): the inspector is anchored to the
      // tapped step. On wide screens it docks at the top of the right
      // column and slides in from the side on the house spring, above
      // the Helper; on narrow widths BuilderLayout would render that
      // aside as a fixed overlay over the canvas, so narrow gets no
      // rightPanel at all — the inspector rides a bottom sheet (below)
      // and the Helper is rendered in-flow below the canvas instead.
      rightPanel={isNarrowCanvas ? undefined : renderRightPanel()}
      bottomLogs={renderBottomLogs()}
      lastLogLine={lastLogLine}
      onRun={handleRun}
      isRunning={isRunning}
      onSave={handleSaveDraft}
      isSaving={saveBusy}
      onDeploy={handleDeploy}
      sandboxHref={
        agentId
          ? `/testing-sandbox?agentId=${encodeURIComponent(agentId)}&name=${encodeURIComponent(agentNameFromQuery || "Your agent")}`
          : "/testing-sandbox"
      }
      autoSaveStatus={autoSaveStatus}
      savedInBrowser={savedInBrowser}
      autoSaveError={autoSaveError}
      lastSavedTime={lastSavedTime}
    >
      {/* §8: the canvas and the narrow Helper share one in-flow column.
          The canvas keeps its own box (flex-1, min-h-0); the Helper
          section below it takes canvas space instead of covering it, so
          canvas fit — which measures this box — can never hide a step
          under the panel. Closed, the canvas has the whole column. */}
      <div className="flex h-full w-full flex-col">
      {/* Job 6 (S1/S2): this agent's state, in plain words, with its
          Pause/Start button — the builder is the "agent page" (there is
          no dedicated detail page). Shown only once the GET has returned
          a state, so it never flashes a wrong one; a draft gets no
          button, only the hint that Make live starts it. */}
      {agentId && agentStatus && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border)] px-4 py-2" role="status">
          <span className="text-[11px] font-semibold text-[var(--text)]">
            {resolveBuilderAgentName(agentNameFromQuery, builderPersona?.name ?? null)}
          </span>
          <span className="status-line">
            <span className={`lamp ${agentStatus === "active" ? "lamp-ok" : agentStatus === "paused" ? "lamp-paused" : "lamp-soon"}`} />
            {agentStatusLabel(agentStatus)}
          </span>
          {deployedSnapshot?.liveVersion != null && (
            <span className="text-[11px] text-[var(--muted)]">
              {agentLiveLabel(agentStatus)} · version {deployedSnapshot.liveVersion}
            </span>
          )}
          {deployedSnapshot?.liveVersion == null && agentStatus === "draft" && (
            <span className="text-[11px] text-[var(--muted)]">{agentLiveLabel(agentStatus)}</span>
          )}
          {deployedSnapshot?.liveVersion != null && typeof window !== "undefined" && (
            <span className="flex items-center gap-1 text-[11px] text-[var(--muted)]">
              <span className="font-mono break-all">{`${window.location.origin}/api/execute`}</span>
              <button
                type="button"
                onClick={() => copyLiveLink("api", `${window.location.origin}/api/execute`)}
                className="btn btn-ghost"
              >
                {copiedLink === "api" ? "Copied" : "Copy address"}
              </button>
            </span>
          )}
          {deployedSnapshot?.liveVersion != null && deployedSnapshot.hasFormTrigger && typeof window !== "undefined" && (
            <span className="flex items-center gap-1 text-[11px] text-[var(--muted)]">
              <span className="font-mono break-all">{`${window.location.origin}/form/${agentId}`}</span>
              <button
                type="button"
                onClick={() => copyLiveLink("form", `${window.location.origin}/form/${agentId}`)}
                className="btn btn-ghost"
              >
                {copiedLink === "form" ? "Copied" : "Copy form link"}
              </button>
            </span>
          )}
          {/* All-working (Lane C, item 6): the app password this Deploy
              just minted, shown once. It lives only in state — leaving
              the page, hiding it, or deploying again clears it, and the
              full password is never shown again. */}
          {issuedAppKey && (
            <span className="flex items-center gap-1 text-[11px] text-[var(--muted)]">
              <span>App password (shown once — copy it now):</span>
              <span className="font-mono break-all">{issuedAppKey.key}</span>
              <button
                type="button"
                onClick={() => copyLiveLink("appkey", issuedAppKey.key)}
                className="btn btn-ghost"
              >
                {copiedLink === "appkey" ? "Copied" : "Copy password"}
              </button>
              <button
                type="button"
                onClick={() => setIssuedAppKey(null)}
                className="btn btn-ghost"
              >
                Hide
              </button>
            </span>
          )}
          {agentStatus === "paused" && (
            <span className="text-[11px] text-[var(--muted)]">It will not run until you start it again.</span>
          )}
          {agentStatus === "draft" && (
            <span className="text-[11px] text-[var(--muted)]">Not running yet — press Make live to start it.</span>
          )}
          {agentToggleLabel(agentStatus) && (
            <button
              type="button"
              onClick={handleToggleAgentStatus}
              disabled={togglingStatus}
              className="btn btn-secondary"
              aria-label={`${agentToggleLabel(agentStatus)} ${resolveBuilderAgentName(agentNameFromQuery, builderPersona?.name ?? null)}`}
            >
              {agentToggleLabel(agentStatus)}
            </button>
          )}
          {statusNotice && (
            <span className="text-[11px] text-[var(--text)]">{statusNotice}</span>
          )}
        </div>
      )}
      {/* O1 (G-24): draft-vs-deployed divergence. Hidden while in sync or
          while no deployed snapshot is known; a saved-but-undeployed edit
          shows the Deploy hint, because /api/execute still runs the old
          snapshot until the next deploy. */}
      {deployDivergence === "diverged" && (
        <p className="px-4 py-2 text-[11px] leading-relaxed text-[var(--text)]" role="status">
          This draft differs from the live version
          {deployedSnapshot?.deployedAt
            ? ` (deployed ${new Date(deployedSnapshot.deployedAt).toLocaleString()})`
            : ""}
          . Press Deploy to run this version.
        </p>
      )}
      {deployDivergence === "never-deployed" && (
        <p className="px-4 py-2 text-[11px] leading-relaxed text-muted" role="status">
          Not deployed yet — press Deploy to make this version live.
        </p>
      )}
      {loadError && (
        <p
          className="border-b border-[var(--danger)] px-4 py-2 text-[11px] font-semibold leading-relaxed text-[var(--danger)]"
          role="alert"
        >
          {loadError}
        </p>
      )}
      <div className="relative min-h-0 flex-1">
        <WorkflowCanvas
          nodes={nodes}
          edges={edges}
          onNodesChange={setNodes}
          onEdgesChange={setEdges}
          onPaneClick={onPaneClick}
          onInvalidConnection={(reason) =>
            setLogs((prev) => [...prev, `Connection not drawn: ${reason}`])
          }
          isRunning={isRunning}
          isNarrowCanvas={isNarrowCanvas}
          narrowFitWidth={NARROW_FIT_WIDTH}
          fitToken={fitToken}
          fitMode={fitMode}
        />

        {/* Canvas toolbar — add, delete and undo without leaving the graph. */}
        <div className="pointer-events-none absolute left-4 top-4 z-10 flex max-w-[calc(100%-2rem)] flex-wrap items-center gap-2">
          <div data-add-menu className="pointer-events-auto relative">
            <button
              type="button"
              onClick={() => setAddMenuOpen((open) => !open)}
              aria-expanded={addMenuOpen}
              aria-haspopup="menu"
              className="flex items-center gap-1.5 rounded-[2px] border border-[var(--accent)] bg-[var(--surface)] px-3 py-2 text-[11px] font-semibold text-[var(--accent)] transition-colors hover:bg-[var(--row-hover)] active:scale-[0.97]"
            >
              <Plus className="icon-xs" />
              Add step
              <ChevronDown className={`h-3 w-3 transition-transform ${addMenuOpen ? "rotate-180" : ""}`} />
            </button>

            <AnimatePresence>
              {addMenuOpen && (
                <motion.div
                  role="menu"
                  className="absolute left-0 top-full z-20 mt-2 w-56 overflow-hidden rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface)] shadow-[var(--shadow-pop)]"
                  style={{ transformOrigin: "top left" }}
                  initial={{ opacity: 0, scale: 0.96, y: -4 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.96, y: -4 }}
                  transition={houseSpringTransition}
                >
                  {listNodeTypes().map((desc) => (
                    <button
                      key={desc.name}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAddMenuOpen(false);
                        handleAddRegistryNode(desc);
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-[var(--text)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--accent)] active:scale-[0.97]"
                    >
                      <TypeIcon type={desc.displayName} className="icon-xs shrink-0 text-accent" />
                      <span className="flex-1 min-w-0 truncate" title={desc.displayName}>{desc.displayName}</span>
                    </button>
                  ))}
                  <div className="border-t border-[var(--border)] px-3 pt-2 pb-1 text-[9px] font-semibold uppercase tracking-wider text-muted">
                    Classic steps
                  </div>
                  {CLASSIC_PALETTE_ENTRIES.map((entry) => {
                    return (
                      <button
                        key={entry.type}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setAddMenuOpen(false);
                          handleAddNode(entry.type);
                        }}
                        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-[var(--text)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--accent)] active:scale-[0.97]"
                      >
                        <TypeIcon type={entry.type} className="icon-xs shrink-0 text-accent" />
                        <span className="flex-1 min-w-0 truncate" title={entry.label}>{entry.label}</span>
                      </button>
                    );
                  })}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <button
            type="button"
            onClick={handleDeleteSelection}
            disabled={!hasSelection}
            title={hasSelection ? `Delete ${selectedNodes.length + selectedEdges.length} selected` : "Select a step or a connection first"}
            className="pointer-events-auto flex items-center gap-1.5 rounded-[2px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11px] font-semibold text-muted transition-colors hover:border-[var(--danger)] hover:text-[var(--danger)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-[var(--border)] disabled:hover:text-muted active:scale-[0.97]"
          >
            <Trash2 className="icon-xs" />
            Delete
            {hasSelection && (
              <span className="rounded-[2px] bg-[var(--surface-2)] px-1 font-mono text-[9px] text-[var(--text)]">
                {selectedNodes.length + selectedEdges.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={handleUndo}
            disabled={!canUndo}
            title={canUndo ? "Undo the last change (Ctrl+Z)" : "Nothing to undo yet"}
            className="pointer-events-auto flex items-center gap-1.5 rounded-[2px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11px] font-semibold text-muted transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-[var(--border)] disabled:hover:text-muted active:scale-[0.97]"
          >
            <Undo2 className="icon-xs" />
            Undo
          </button>

          {/* C2b: Redo — the mirror of Undo, enabled only after an undo. */}
          <button
            type="button"
            onClick={handleRedo}
            disabled={!canRedo}
            title={canRedo ? "Redo the last undone change (Ctrl+Shift+Z)" : "Nothing to redo yet"}
            className="pointer-events-auto flex items-center gap-1.5 rounded-[2px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11px] font-semibold text-muted transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-[var(--border)] disabled:hover:text-muted active:scale-[0.97]"
          >
            <Redo2 className="icon-xs" />
            Redo
          </button>

          {/* C2b: Duplicate — copies the selected steps (and the connections
              between them) next to the originals. */}
          <button
            type="button"
            onClick={handleDuplicateSelection}
            disabled={selectedNodes.length === 0}
            title={selectedNodes.length > 0 ? `Duplicate ${selectedNodes.length} selected step${selectedNodes.length === 1 ? "" : "s"}` : "Select a step first"}
            className="pointer-events-auto flex items-center gap-1.5 rounded-[2px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11px] font-semibold text-muted transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-[var(--border)] disabled:hover:text-muted active:scale-[0.97]"
          >
            <Copy className="icon-xs" />
            Duplicate
          </button>

          {/* C2c: Files — the agent's knowledge files, docked beside the
              canvas instead of a separate trip to the RAG page. */}
          <button
            type="button"
            onClick={() => setFilesPanelOpen((open) => !open)}
            aria-expanded={filesPanelOpen}
            title={filesPanelOpen ? "Close the files panel" : "Show the agent's files"}
            className="pointer-events-auto flex items-center gap-1.5 rounded-[2px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11px] font-semibold text-muted transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] active:scale-[0.97]"
          >
            <FileText className="icon-xs" />
            Files
          </button>
        </div>

        {nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <div className="panel max-w-md px-6 py-5 text-center">
              <p className="text-sm font-semibold text-[var(--text)]">Start with one step</p>
              <p className="mt-2 text-xs leading-relaxed text-muted">
                Press Add step above, pick a step to add, or ask the helper to build the flow for you.
                Then connect the steps in order and press Run.
              </p>
              <p className="mt-4 text-[10px] font-semibold text-muted uppercase tracking-wider">
                Or begin with
              </p>
              <div className="pointer-events-auto mt-2 flex flex-wrap items-center justify-center gap-2">
                {(["Input", "LLM Node", "Output"] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => handleAddNode(type)}
                    className="flex items-center gap-2 rounded-[2px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-[11px] font-semibold text-[var(--text)] transition-colors hover:border hover:border-[var(--accent)] hover:text-[var(--accent)] active:scale-[0.97]"
                  >
                    <TypeIcon type={type} className="icon-xs text-[var(--accent)]" />
                    {connectionForNode(type).label.split(" · ")[0]}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {saveMessage && (
          <div className="absolute right-4 top-4 max-w-[calc(100%-2rem)] break-words rounded-[2px] border border-[var(--border-strong)] border-l-[3px] border-l-[var(--accent)] bg-[var(--surface)] px-3 py-2 text-[10px] text-[var(--text)] shadow-[var(--shadow-pop)]">
            {saveMessage}
          </div>
        )}
      </div>

        {/* §8: narrow Helper — in-flow below the canvas, never an
            overlay. No fixed/absolute positioning anywhere on this
            section: it is a normal flex child of the column above, so
            opening it shrinks the canvas box and closing it gives the
            space back, with the canvas fully visible when closed. */}
        {isNarrowCanvas && (
          <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)]">
            <button
              type="button"
              aria-expanded={narrowHelperOpen}
              aria-label={narrowHelperOpen ? "Close helper" : "Open helper"}
              onClick={toggleNarrowHelper}
              className="flex w-full items-center justify-between px-4 py-3 text-left active:scale-[0.97]"
            >
              <span className="text-xs font-bold text-[var(--text)] uppercase tracking-wide">Helper</span>
              <span className="flex items-center gap-1.5 text-[11px] font-semibold text-muted">
                {narrowHelperOpen ? "Close" : "Open"}
                <ChevronDown className={`icon-xs transition-transform ${narrowHelperOpen ? "rotate-180" : ""}`} />
              </span>
            </button>
            {narrowHelperOpen && (
              <div className="max-h-[55vh] overflow-y-auto border-t border-[var(--border)]">
                {renderRightPanel()}
              </div>
            )}
          </div>
        )}
        {/* Phone inspector sheet (audit M5) — see renderInspectorSheet
            above; the sheet + scrim ride up from the bottom edge on the
            house spring when a step is tapped on a narrow canvas. */}
        {renderInspectorSheet()}
      </div>
    </BuilderLayout>
  );
}

export default function WorkflowBuilderPage() {
  return (
    <React.Suspense fallback={<div className="h-screen w-screen flex items-center justify-center bg-background text-muted text-sm">Loading the builder…</div>}>
      <WorkflowBuilderInner />
    </React.Suspense>
  );
}

"use client";

import * as React from "react";
import Link from "next/link";
import {
  Sparkles, Send, CheckCircle, ArrowRight, ArrowLeft,
  Cpu, AlertTriangle, Loader2, Key, Headphones, TrendingUp, BookOpen,
  Save, ExternalLink, Tag, Info,
  Zap, Database, GitMerge, Globe, BrainCircuit, Terminal,
} from "lucide-react";
import { DropZone } from "@/components/ui/DropZone";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import type { WorkflowGraph, WorkflowNode, NodeType } from "@/lib/mongo/workflow";
import {
  agentNameFromPrompt,
  cleanAgentName,
  isDuplicateAgentName,
  isUsableAgentName,
  nextAvailableAgentName,
} from "@/lib/agentName";
import {
  saveGuestWorkflow,
  workflowSourceFromResponse,
  workflowSourceLabel,
  type WorkflowSource,
} from "@/lib/guestWorkflow";
import { LLM_PROVIDERS } from "@/lib/llmProviders";
import { clearByokKey, loadByokKey, maskedByokKey, saveByokKey } from "@/lib/byok";
import { ProviderKeyField } from "@/components/byok/ProviderKeyField";
import { AGENT_ROLES } from "@/lib/agents/validation";
import { derivePersona, isAgentPersona, type AgentPersona } from "@/lib/workflow/persona";
import CredentialPrompt from "@/components/credentials/CredentialPrompt";
import { linkCredentialToWorkflow } from "@/lib/credentials/linkSaved";
import { CREDENTIAL_TYPES } from "@/lib/credentials/types";

// ─── Types ──────────────────────────────────────────────────────────────────

type Step = 1 | 2 | 3;

// ─── Clarification gate (R3.5) ──────────────────────────────────────────────
// D5 (frozen): the gate lives in this page, not in an extracted lib file.
// It is a small pure function over the prompt text, mirroring the step
// keywords Lane B's fidelity check uses (document → rag, send → api,
// branch/approve → condition, answer/reply → llm), plus step-like wording.
// A prompt naming no recognisable step at all gets one question before
// generating, instead of a silently generic workflow.
const STEP_KEYWORDS = [
  /document|file|upload|knowledge base|guide|manual|polic|record|\bnotes?\b/i,
  /\bsend|email|notif|message|alert|forward/i,
  /\bbranch|\bcheck|\bapprove|\breview|\bif\b|\bwhen\b|before send/i,
  /answer|reply|draft|write|respond/i,
  /\bwatch|\bmonitor|look ?up|\bsearch|\bfind|\bread|\btrack/i,
];
const STEP_LIKE_WORDING = /\bstep\b|\bthen\b|after that|\bfirst\b|\bnext\b/i;

function recognisesRequestedStep(prompt: string): boolean {
  const text = prompt.trim();
  if (!text) return false;
  return STEP_KEYWORDS.some((re) => re.test(text)) || STEP_LIKE_WORDING.test(text);
}

const CLARIFICATION_QUESTION =
  "I couldn't tell which steps you want — is this a Customer Support Helper, a New Lead Helper, or a Questions From Your Files agent?";

// ─── Real stage status (R2.3) ───────────────────────────────────────────────
// One job, one status line. A stage is only ever marked done when it
// really happened: uploading + embedding complete when the upload API
// answers success (its response proves the chunks were embedded);
// building while the generate POST is in flight; checking while the
// returned workflow + fidelity report are being read.
type JobStage = "uploading" | "embedding" | "building" | "checking";
const STAGE_LABELS: Record<JobStage, string> = {
  uploading: "Uploading your file…",
  embedding: "Reading and indexing your file…",
  building: "Building your agent…",
  checking: "Checking the steps match what you asked…",
};
const STAGE_ORDER: JobStage[] = ["uploading", "embedding", "building", "checking"];

// ─── Fidelity report (R3.4, Lane B interface) ───────────────────────────────
type FidelityReport = {
  requested: string[];
  present: string[];
  missing: string[];
  extra: string[];
};

// ─── Uploaded documents (R2.1/R2.4) ─────────────────────────────────────────
// Signed-in: the file is ingested via POST /api/rag/upload and the entry
// carries the returned documentId; its text is never pasted into the
// prompt (the server already extracted + embedded it). Guest: browser-local
// only, text capped at 4000 chars, honestly labelled.
type UploadStatus = "uploading" | "embedded" | "error" | "local";
type UploadedDocument = {
  id: string;
  name: string;
  size: string;
  status: UploadStatus;
  documentId?: string;
  error?: string;
  content?: string;
};

type SelectableDocument = {
  id: string;
  name: string;
  documentId?: string;
  content?: string;
};

type ExistingDocument = {
  id: string;
  name: string;
};

// ─── Constants ──────────────────────────────────────────────────────────────

const QUICK_TEMPLATES = [
  { category: "Support", name: "Customer Support Helper", icon: Headphones, prompt: "Create a customer support agent that reads uploaded documents, works out what the customer wants, looks in your files for the answer, and drafts a personal reply." },
  { category: "Sales", name: "New Lead Helper", icon: TrendingUp, prompt: "Build an agent that looks up new leads, works out how good a fit they are, and drafts a personal first message." },
  { category: "Operations", name: "Questions From Your Files", icon: BookOpen, prompt: "Create an agent that answers employee questions from uploaded product guides, onboarding notes, and policy files." },
];

// ─── Node type → icon / colour mapping ──────────────────────────────────────

// Node-type colours: one signal colour only. All node icons are muted;
// the mono type label carries the distinction, not a rainbow.
const NODE_META: Partial<Record<NodeType, { icon: React.FC<{ className?: string }>; colour: string }>> = {
  trigger:   { icon: Zap,         colour: "text-[var(--muted)]" },
  llm:       { icon: BrainCircuit, colour: "text-[var(--muted)]" },
  rag:       { icon: Database,    colour: "text-[var(--muted)]" },
  api:       { icon: Globe,       colour: "text-[var(--muted)]" },
  condition: { icon: GitMerge,    colour: "text-[var(--muted)]" },
  output:    { icon: Terminal,    colour: "text-[var(--muted)]" },
};

function getNodeMeta(type: string) {
  return NODE_META[type as NodeType] ?? { icon: Cpu, colour: "text-[var(--muted)]" };
}

// ─── Step indicator ──────────────────────────────────────────────────────────

function StepIndicator({ current }: { current: Step }) {
  const steps = [
    { n: 1 as Step, label: "Describe" },
    { n: 2 as Step, label: "Check" },
    { n: 3 as Step, label: "Save" },
  ];
  return (
    <div className="flex items-center gap-0 select-none">
      {steps.map((s, i) => (
        <React.Fragment key={s.n}>
          <div className="flex flex-col items-center gap-1">
            <div
              className={[
                "h-8 w-8 rounded-sm bg-surface-2 flex items-center justify-center text-xs font-bold border transition-all",
                current === s.n
                  ? "bg-[color-mix(in_srgb,var(--accent)_82%,transparent)] border-[var(--accent)] text-white"
                  : current > s.n
                  ? "border-[var(--accent)] text-[var(--accent)]"
                  : "border-[var(--border-strong)] text-[var(--muted)]",
              ].join(" ")}
            >
              {current > s.n ? <CheckCircle className="icon-sm" /> : s.n}
            </div>
            <span className={`text-[10px] font-semibold ${current >= s.n ? "text-[var(--text)]" : "text-[var(--muted)]"}`}>
              {s.label}
            </span>
          </div>
          {i < steps.length - 1 && (
            <div className={`h-px w-10 sm:w-16 mb-4 mx-1 transition-colors ${current > s.n ? "bg-[var(--accent)]" : "bg-[var(--border)]"}`} />
          )}
        </React.Fragment>
      ))}
    </div>
  );
}

// ─── Workflow node card ──────────────────────────────────────────────────────

// Plain words for the step types shown on the badges. The stored type
// (node.type) is unchanged — only the label a person reads is simplified:
// a "trigger" is the step that starts things off.
const NODE_TYPE_LABELS: Record<string, string> = {
  trigger: "start",
  llm: "AI step",
  rag: "your files",
  api: "other app",
  condition: "choice",
  output: "answer",
};

function NodeCard({ node, index }: { node: WorkflowNode; index: number }) {
  const meta = getNodeMeta(node.type);
  const Icon = meta.icon;
  return (
    <div className="relative group flex gap-4 pl-2">
      {/* connector line */}
      <div className="flex flex-col items-center">
        <div className="h-8 w-8 rounded-sm bg-surface-2 flex items-center justify-center shrink-0">
          <Icon className={`icon-xs ${meta.colour}`} />
        </div>
        <div className="w-px flex-1 bg-[var(--border)] mt-1 mb-0 min-h-4" />
      </div>
      <div className="flex-1 pb-4">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[10px] text-[var(--muted)] font-bold font-mono">#{index + 1}</span>
          <span className="text-xs font-semibold text-[var(--text)]">{node.name}</span>
          <span className="text-[10px] font-mono text-[var(--muted)] border border-[var(--border)] rounded-sm bg-surface-2 px-1.5 py-0">
            {NODE_TYPE_LABELS[node.type] ?? node.type}
          </span>
        </div>
        <p className="text-[10px] text-[var(--muted)] mt-1 leading-relaxed">{node.description}</p>
      </div>
    </div>
  );
}

// ─── Main page ───────────────────────────────────────────────────────────────

export default function CreateAgentPage() {

  // ── Form state ─────────────────────────────────────────────────────────────
  const [step, setStep] = React.useState<Step>(1);
  const [prompt, setPrompt] = React.useState("");
  // Apple-fix m3: "Build my agent" stays enabled on an empty prompt —
  // a dead primary button with no explanation trains the user to
  // guess. Tapping it with nothing typed shows this inline hint and
  // focuses the textarea instead.
  const [emptyPromptHint, setEmptyPromptHint] = React.useState(false);
  const promptRef = React.useRef<HTMLTextAreaElement | null>(null);

  // Step 2 — generated workflow + metadata
  const [workflow, setWorkflow] = React.useState<WorkflowGraph | null>(null);
  const [agentName, setAgentName] = React.useState("");
  const [agentDesc, setAgentDesc] = React.useState("");
  const [tags, setTags] = React.useState("");
  const [provider, setProvider] = React.useState(LLM_PROVIDERS[0].id);
  const [apiKey, setApiKey] = React.useState("");
  // Custom preset extras (only used when the Custom service is picked).
  const [baseUrl, setBaseUrl] = React.useState("");
  const [customModel, setCustomModel] = React.useState("");
  // Plain-words saved state for the key kept in this browser, e.g.
  // "Google Gemini key saved in this browser · …1234". Null when none.
  const [savedByokLabel, setSavedByokLabel] = React.useState<string | null>(null);
  const [knowledgeBaseEnabled, setKnowledgeBaseEnabled] = React.useState(true);
  const [knowledgeBase, setKnowledgeBase] = React.useState("");
  const [uploadedDocuments, setUploadedDocuments] = React.useState<UploadedDocument[]>([]);
  const [existingDocuments, setExistingDocuments] = React.useState<ExistingDocument[]>([]);
  const [selectedDocumentIds, setSelectedDocumentIds] = React.useState<string[]>([]);
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  // Signed-in or guest from /api/auth/me. Null until that check settles;
  // guests keep uploads browser-local and never call the upload API.
  const [signedIn, setSignedIn] = React.useState<boolean | null>(null);
  // Real stage status (R2.3): the current stage, plus the stages that
  // really finished. Nothing is ever shown as done unless it happened.
  const [jobStage, setJobStage] = React.useState<JobStage | null>(null);
  const [completedStages, setCompletedStages] = React.useState<JobStage[]>([]);
  // Fidelity report from the generate response (R3.4). Null until a
  // workflow is generated, and null again when the server sends none —
  // the page renders no report rather than inventing one.
  const [fidelity, setFidelity] = React.useState<FidelityReport | null>(null);
  // Assumptions from the generate response (Job 4, Lane D / I3): what
  // the maker filled in from a short description. Null until a workflow
  // is generated, and null again when the server sends none or an empty
  // list — the page renders no section rather than an empty box.
  const [assumptions, setAssumptions] = React.useState<string[] | null>(null);
  // Clarification gate (R3.5): true while the one question is showing.
  const [clarification, setClarification] = React.useState(false);

  // ── Async state ────────────────────────────────────────────────────────────
  const [generating, setGenerating] = React.useState(false);
  const [generateError, setGenerateError] = React.useState<string | null>(null);
  // Why the last generate fell back to the practice version, in the
  // server's own words (e.g. an NVIDIA timeout). Null when the build was
  // real, or the server gave no reason.
  const [generateWarning, setGenerateWarning] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [savedAgent, setSavedAgent] = React.useState<{ _id: string; name: string } | null>(null);
  const [isMock, setIsMock] = React.useState(false);
  // AF-023: credential types the generated workflow needs that this
  // account has not connected yet, from the generate response. The
  // agent is not ready until the list is empty or the user explicitly
  // skips — skipping shows the plain-words warning, never a green tick.
  const [missingCredentials, setMissingCredentials] = React.useState<string[]>([]);
  const [credentialsSkipped, setCredentialsSkipped] = React.useState(false);
  // Where the generated steps came from (Lane A's `source` flag). Shown in
  // plain words next to the steps; null until a workflow has been generated.
  const [workflowSource, setWorkflowSource] = React.useState<WorkflowSource | null>(null);
  // Derived persona (A2): the agent's name, role, greeting and full
  // instructions, from the generate response when the server sent one,
  // else derived here from the same words. Shown for review/edit in
  // step 2 and sent with the save. Null until a workflow is generated.
  const [persona, setPersona] = React.useState<AgentPersona | null>(null);

  // Names this user already owns, so a duplicate is flagged while typing
  // instead of only after the save round-trip.
  const [existingNames, setExistingNames] = React.useState<string[]>([]);

  React.useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/agents", { credentials: "include" }),
      fetch("/api/auth/me", { credentials: "include" }),
    ])
      .then(async ([agentsRes, authRes]) => {
        const [agents, auth] = await Promise.all([
          agentsRes.ok ? agentsRes.json() : [],
          authRes.ok ? authRes.json() : null,
        ]);
        const isSignedIn = Boolean(auth?.user);
        if (!cancelled) {
          setSignedIn(isSignedIn);
          if (Array.isArray(agents)) {
            setExistingNames(agents.map((a: { name?: string }) => cleanAgentName(a.name)).filter(Boolean));
          }
        }
        if (!isSignedIn) return;

        const documentsRes = await fetch("/api/rag/upload", { credentials: "include" });
        if (!documentsRes.ok) return;
        const documentsData = await documentsRes.json();
        if (!cancelled && Array.isArray(documentsData.documents)) {
          setExistingDocuments(
            documentsData.documents.filter(
              (doc: ExistingDocument) =>
                typeof doc.id === "string" &&
                typeof doc.name === "string",
            ),
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Browser key (BYOK): if one was saved in this tab, pick up its
  // provider so the panel matches what will actually be used. Read after
  // mount (sessionStorage only exists in the browser) and apply on the next
  // tick, so the first paint is not a cascading re-render.
  React.useEffect(() => {
    const saved = loadByokKey();
    if (!saved) return;
    const timer = setTimeout(() => {
      setProvider(saved.provider);
      if (saved.baseUrl) setBaseUrl(saved.baseUrl);
      if (saved.model) setCustomModel(saved.model);
      setSavedByokLabel(maskedByokKey());
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  // Keep the typed key in this browser as well, so building and running can
  // use it right away without an account. Signed-in saving still sends
  // userApiKey with the agent, as before.
  const handleSaveByok = () => {
    if (!apiKey.trim()) return;
    saveByokKey({
      provider,
      key: apiKey.trim(),
      ...(customModel.trim() ? { model: customModel.trim() } : {}),
      ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
    });
    setSavedByokLabel(maskedByokKey());
  };

  const handleRemoveByok = () => {
    clearByokKey();
    setSavedByokLabel(null);
  };

  const cleanedName = cleanAgentName(agentName);
  const nameIsUsable = isUsableAgentName(cleanedName);
  const selectableDocuments = React.useMemo(() => {
    const documents = new Map<string, SelectableDocument>();
    for (const doc of existingDocuments) {
      documents.set(doc.id, { id: doc.id, documentId: doc.id, name: doc.name });
    }
    for (const doc of uploadedDocuments) {
      if (doc.status === "embedded" && doc.documentId) {
        documents.set(doc.documentId, { id: doc.documentId, documentId: doc.documentId, name: doc.name });
      } else if (doc.status === "local" && doc.content) {
        documents.set(doc.id, { id: doc.id, name: doc.name, content: doc.content });
      }
    }
    return Array.from(documents.values());
  }, [existingDocuments, uploadedDocuments]);
  const duplicateName =
    cleanedName.length === 0
      ? null
      : existingNames.find((existing) => isDuplicateAgentName(existing, cleanedName)) ?? null;

  // ── Real stage status (R2.3) ─────────────────────────────────────────────
  function markStageDone(stage: JobStage) {
    setCompletedStages((prev) => (prev.includes(stage) ? prev : [...prev, stage]));
  }

  function clearStage() {
    setJobStage(null);
    setCompletedStages([]);
  }

  // Resolve signed-in vs guest if an upload arrives before the initial
  // authentication check settles.
  async function resolveSignedIn(): Promise<boolean> {
    if (signedIn !== null) return signedIn;
    try {
      const res = await fetch("/api/auth/me", { credentials: "include" });
      const data = res.ok ? await res.json() : null;
      const isSignedIn = Boolean(data?.user);
      setSignedIn(isSignedIn);
      return isSignedIn;
    } catch {
      setSignedIn(false);
      return false;
    }
  }

  const handleDocumentUpload = async (files: FileList | File[] | null) => {
    if (!files?.length) return;

    setUploadError(null);
    const isSignedIn = await resolveSignedIn();

    if (!isSignedIn) {
      // Guest path (unchanged, honestly labelled): browser-local only,
      // text capped at 4000 chars, PDFs replaced by a placeholder — the
      // upload API is never called for guests.
      try {
        const nextDocs = await Promise.all(
          Array.from(files).map(async (file) => {
            const isTextLike = file.type.startsWith("text/") || /\.(txt|md|json|csv)$/i.test(file.name);
            const content = isTextLike
              ? await file.text()
              : "[This kind of file can't be previewed here. Upload a text file instead, so the agent can read it.]";
            return {
              id: `${file.name}-${file.size}-${Date.now()}`,
              name: file.name,
              size: `${(file.size / 1024).toFixed(0)} KB`,
              status: "local" as UploadStatus,
              content: content.slice(0, 4000),
            };
          }),
        );
        setUploadedDocuments((prev) => [...nextDocs, ...prev]);
      } catch (error) {
        setUploadError(error instanceof Error ? error.message : "Unable to read the selected file.");
      }
      return;
    }

    // Signed-in path (R2.1/R2.4): ingest via the existing
    // POST /api/rag/upload — server-side extraction + embedding is the
    // single copy, so PDFs work and nothing is pasted into the prompt.
    for (const file of Array.from(files)) {
      const localId = `${file.name}-${file.size}-${Date.now()}`;
      setUploadedDocuments((prev) => [
        { id: localId, name: file.name, size: `${(file.size / 1024).toFixed(0)} KB`, status: "uploading" },
        ...prev,
      ]);
      setJobStage("uploading");
      try {
        const form = new FormData();
        form.append("file", file);
        form.append("name", file.name);
        const res = await fetch("/api/rag/upload", { method: "POST", body: form, credentials: "include" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.documentId) {
          const message =
            typeof data?.error === "string" && data.error.trim()
              ? data.error
              : `Upload failed (${res.status}).`;
          setUploadedDocuments((prev) =>
            prev.map((doc) => (doc.id === localId ? { ...doc, status: "error", error: message } : doc)),
          );
          continue;
        }
        // The success response proves the server embedded the document
        // (it reports totalChunks), so both stages really happened.
        markStageDone("uploading");
        markStageDone("embedding");
        setUploadedDocuments((prev) =>
          prev.map((doc) =>
            doc.id === localId ? { ...doc, status: "embedded", documentId: String(data.documentId) } : doc,
          ),
        );
        // A file added while creating THIS agent is selected for this
        // agent only (2026-12-16): the agent reads exactly the ticked
        // files, never the whole library. Unticking detaches it from
        // the agent; the file itself stays in Your Files.
        setSelectedDocumentIds((prev) =>
          prev.includes(String(data.documentId)) ? prev : [...prev, String(data.documentId)],
        );
      } catch (error) {
        setUploadedDocuments((prev) =>
          prev.map((doc) =>
            doc.id === localId
              ? { ...doc, status: "error", error: error instanceof Error ? error.message : "Upload failed." }
              : doc,
          ),
        );
      } finally {
        setJobStage(null);
      }
    }
  };

  // Detach only: removing a file from this agent never deletes it from
  // Your Files — deletion happens only in the Files section.
  const removeDocument = (id: string) => {
    // The row id is local; selection holds the server documentId.
    // Drop both, or a removed file stayed selected and still got linked.
    const removed = uploadedDocuments.find((doc) => doc.id === id);
    setUploadedDocuments((prev) => prev.filter((doc) => doc.id !== id));
    setSelectedDocumentIds((prev) =>
      prev.filter((docId) => docId !== id && docId !== removed?.documentId),
    );
  };

  // ── Step 1 → Generate ──────────────────────────────────────────────────────
  const handleGenerate = async (e: React.FormEvent, promptOverride?: string) => {
    e.preventDefault();
    const activePrompt = (promptOverride ?? prompt).trim();
    if (!activePrompt) {
      // Empty tap: say what is missing inline instead of a dead button.
      setEmptyPromptHint(true);
      promptRef.current?.focus();
      return;
    }
    if (generating) return;

    // Clarification gate (R3.5): a prompt naming no recognisable step
    // gets one concise question instead of a silently generic workflow.
    // Choosing a template answers it; "Build it anyway" proceeds as-is.
    if (!promptOverride && !recognisesRequestedStep(activePrompt)) {
      setClarification(true);
      return;
    }
    setClarification(false);

    setGenerating(true);
    setGenerateError(null);
    setGenerateWarning(null);
    setWorkflow(null);
    setPersona(null);
    setFidelity(null);
    setAssumptions(null);
    setIsMock(false);
    clearStage();
    setJobStage("building");

    try {
      // Only checked server-side files are referenced by id; their text is
      // never pasted into the prompt. Checked guest uploads stay browser-local
      // and are pasted as before, with the 4000-char cap.
      const selectedDocuments = selectableDocuments.filter((doc) => selectedDocumentIds.includes(doc.id));
      const documentIds = selectedDocuments.flatMap((doc) => doc.documentId ? [doc.documentId] : []);
      const guestDocs = selectedDocuments.filter(
        (doc): doc is SelectableDocument & { content: string } =>
          typeof doc.content === "string" && doc.content.length > 0,
      );
      const baseContext = [
        knowledgeBaseEnabled && knowledgeBase.trim() ? `Knowledge base notes:\n${knowledgeBase.trim()}` : null,
        documentIds.length > 0
          ? `Selected documents (already in your files):\n${selectedDocuments
              .filter((doc) => doc.documentId)
              .map((doc) => `- ${doc.name} (document id: ${doc.documentId})`)
              .join("\n")}`
          : null,
        guestDocs.length > 0
          ? `Uploaded documents:\n${guestDocs
              .map((doc) => `- ${doc.name}: ${doc.content}`)
              .join("\n\n")}`
          : null,
      ]
        .filter(Boolean)
        .join("\n\n");

      const enrichedPrompt = baseContext ? `${activePrompt}\n\n${baseContext}` : activePrompt;

      // The key goes along with the build — the one just typed on this
      // page first, else one saved earlier in this browser. A pasted key
      // must work the first time, without the user having to press Save
      // first; typing it here also keeps it in this browser, so the next
      // visit finds it (the saved-state line below the key panel shows it,
      // and Remove takes it back out).
      const liveKey = apiKey.trim()
        ? {
            provider,
            key: apiKey.trim(),
            ...(customModel.trim() ? { model: customModel.trim() } : {}),
            ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          }
        : null;
      if (liveKey) {
        saveByokKey(liveKey);
        setSavedByokLabel(maskedByokKey());
      }
      const byok = liveKey ?? loadByokKey();
      const generateBody: Record<string, unknown> = { prompt: enrichedPrompt, documentIds };
      if (byok?.key) {
        const agentKey: Record<string, string> = { provider: byok.provider, key: byok.key };
        if (byok.model) agentKey.model = byok.model;
        if (byok.baseUrl) agentKey.baseUrl = byok.baseUrl;
        generateBody.agentKey = agentKey;
      }

      const res = await fetch("/api/agents/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(generateBody),
      });

      const data = await res.json();

      if (!res.ok) {
        let errMsg = data?.error || "Generation failed.";
        if (data?.hint) errMsg += `\n\n${data.hint}`;
        if (data?.detail) errMsg += `\n${data.detail}`;
        throw new Error(errMsg);
      }

      // Checking stage: the workflow + fidelity report are being read
      // before anything is shown — a stage that only happens now.
      markStageDone("building");
      setJobStage("checking");
      setIsMock(!!data._mock);
      setGenerateWarning(
        typeof data?.warning === "string" && data.warning.trim() ? data.warning : null,
      );
      // Fidelity comes from the server (Lane B). Absent (older server) =
      // no report rendered, never an invented one.
      const fidelityReport = data?.fidelity;
      setFidelity(
        fidelityReport && Array.isArray(fidelityReport.requested)
          ? {
              requested: fidelityReport.requested,
              present: Array.isArray(fidelityReport.present) ? fidelityReport.present : [],
              missing: Array.isArray(fidelityReport.missing) ? fidelityReport.missing : [],
              extra: Array.isArray(fidelityReport.extra) ? fidelityReport.extra : [],
            }
          : null,
      );
      const source = workflowSourceFromResponse(data);
      setWorkflowSource(source);
      // Assumptions (Job 4, I3): what the maker filled in from a short
      // prompt. The backend lane adds `assumptions` to the response; it
      // does not exist yet, so this reads defensively — absent (older
      // server / template fallback), not an array, or empty after
      // trimming blanks all mean "no section", never a placeholder.
      // Only non-empty strings survive, so a stray blank line never
      // renders an empty bullet.
      const rawAssumptions = data?.assumptions;
      const listedAssumptions = Array.isArray(rawAssumptions)
        ? rawAssumptions
            .map((a: unknown) => (typeof a === "string" ? a.trim() : ""))
            .filter((a): a is string => a.length > 0)
        : [];
      setAssumptions(listedAssumptions.length > 0 ? listedAssumptions : null);
      setWorkflow(data.workflow as WorkflowGraph);
      // AF-023: the server names the connections this workflow needs
      // that are not in the vault yet. A fresh generate re-asks; a
      // missing list is never carried over from the previous prompt.
      const missing = Array.isArray(data?.missingCredentials)
        ? (data.missingCredentials as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      setMissingCredentials(missing);
      setCredentialsSkipped(false);
      // Persona (A2): the server's derived persona when it sent one;
      // otherwise the same derivation run here on the prompt, so the
      // review section below always has something real to show. The
      // persona name is the suggested agent name — it describes the
      // agent, where the workflow name describes the steps.
      const derivedPersona: AgentPersona = isAgentPersona(data?.persona)
        ? (data.persona as AgentPersona)
        : derivePersona(activePrompt);
      setPersona(derivedPersona);
      // Guest handoff: the generated workflow lives in this browser, so the
      // builder can open it with no account and no server round-trip. The
      // visitor still reviews the steps here first (Step 2) and opens the
      // builder from there; saving to an account stays a separate, login-only
      // step (Step 3 / Save Agent).
      saveGuestWorkflow({
        workflow: data.workflow as WorkflowGraph,
        name: data.workflow?.name,
        description: data.workflow?.description,
        prompt: activePrompt,
        source,
      });
      setAgentDesc((prev) => (data.workflow?.name ? data.workflow.description ?? "" : prev));

      // Always re-derive the name. Carrying over whatever was typed for the
      // previous prompt is how agents end up with titles that describe nothing
      // — and the suggested name is checked against the ones already saved, so
      // the pre-filled value is usable without editing. The persona name
      // wins over the workflow name: it names the agent, not the steps.
      const suggested =
        cleanAgentName(derivedPersona.name) ||
        cleanAgentName(data.workflow?.name) ||
        agentNameFromPrompt(activePrompt, "New Agent");
      setAgentName(nextAvailableAgentName(suggested, existingNames));

      markStageDone("checking");
      setStep(2);
    } catch (err) {
      clearStage();
      setGenerateError(err instanceof Error ? err.message : "An unexpected error occurred.");
    } finally {
      setGenerating(false);
      setJobStage(null);
    }
  };

  // Answering the clarification question with a template: use that
  // template's prompt and generate from it.
  const answerClarification = (templatePrompt: string) => {
    setPrompt(templatePrompt);
    setClarification(false);
    void handleGenerate({ preventDefault: () => {} } as React.FormEvent, templatePrompt);
  };

  // ── Step 3 → Save ──────────────────────────────────────────────────────────
  const handleSave = async () => {
    if (!workflow || saving) return;
    setSaveError(null);
    if (!nameIsUsable) {
      setSaveError("Give the agent a name that contains letters or numbers.");
      return;
    }
    if (duplicateName) {
      setSaveError(`You already have an agent named "${duplicateName}". Choose a different name.`);
      return;
    }

    setSaving(true);
    try {
      // Persona (A2): the reviewed persona travels with the save, so the
      // agent is stored with its identity — systemPrompt and role — and
      // not just its steps. When no persona exists (e.g. a template was
      // picked without generating), derive one here from the same words
      // instead of saving an agent with no identity.
      const savePersona: AgentPersona = persona ?? derivePersona(prompt);
      const res = await fetch("/api/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: cleanedName,
          description: agentDesc,
          prompt,
          workflow,
          systemPrompt: savePersona.systemPrompt,
          role: savePersona.role,
          // The edited greeting must travel too, or the server derives
          // a different one and the edit is silently lost.
          greeting: savePersona.greeting, 
          llmProvider: provider,
          userApiKey: apiKey || undefined,
          status: "draft",
          documentIds: selectableDocuments
            .filter((doc) => selectedDocumentIds.includes(doc.id))
            .flatMap((doc) => (doc.documentId ? [doc.documentId] : [])),
          tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Save failed.");
      setSavedAgent({ _id: data._id, name: data.name });
      setStep(3);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Failed to save agent.");
    } finally {
      setSaving(false);
    }
  };

  // ──────────────────────────────────────────────────────────────────────────
  return (
    <DashboardLayout>
      <div className="space-y-8 select-none text-left max-w-5xl mx-auto">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="space-y-1">
            <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
              <Sparkles className="icon-lg text-[var(--accent)]" />
              Create Agent
            </h2>
            <p className="text-xs text-[var(--muted)] max-w-xl">
              Tell us what you want your helper to do, in plain words. We will
              build the steps for you — then you check them and save.
            </p>
          </div>
          <StepIndicator current={step} />
        </div>

        {/* ─── STEP 1 — Describe ───────────────────────────────────────────── */}
        {step === 1 && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
            {/* Main form */}
            <div className="lg:col-span-2 space-y-5">
              <div className="panel p-4">
                <form onSubmit={handleGenerate} className="space-y-4">
                  <div className="space-y-2">
                    <label htmlFor="agent-prompt" className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wider">
                      What should this agent do?
                    </label>
                    <textarea
                      id="agent-prompt"
                      ref={promptRef}
                      placeholder="e.g. Build an agent that watches our support inbox, looks in our help files for answers, drafts a reply, and asks a person to check it before sending…"
                      className="textarea min-h-40 w-full resize-none"
                      value={prompt}
                      onChange={(e) => {
                        setPrompt(e.target.value.slice(0, 40000));
                        if (emptyPromptHint) setEmptyPromptHint(false);
                      }}
                      disabled={generating}
                      maxLength={40000}
                    />
                    <div className="text-right text-[10px] text-[var(--muted)]">
                      {prompt.length}/40000
                    </div>
                    {emptyPromptHint && (
                      <p className="text-[11px] text-[var(--danger)]" role="status">
                        Describe what the agent should do first.
                      </p>
                    )}
                  </div>

                  {/* Drop files onto this area, or tap it to browse — the files
                      go through the same handleDocumentUpload as the old
                      Upload button did. */}
                  <DropZone
                    accept=".txt,.md,.json,.csv,.pdf"
                    multiple
                    disabled={generating}
                    onFiles={(files) => void handleDocumentUpload(files)}
                    title="Drop files here, or tap to browse"
                    hint="TXT, MD, JSON, CSV and PDF — up to 20 MB each"
                    testId="maker-dropzone"
                    files={uploadedDocuments.map((doc) => ({
                      id: doc.id,
                      name: doc.name,
                      size: doc.size,
                      statusText:
                        doc.status === "uploading"
                          ? "Uploading…"
                          : doc.status === "embedded"
                            ? "Added to your knowledge base"
                            : doc.status === "local"
                              ? "Kept in this browser only, not in the knowledge base"
                              : (doc.error ?? "Upload failed."),
                    }))}
                    onRemoveFile={removeDocument}
                  />

                  <div className="flex items-center justify-between flex-wrap gap-3">
                    <span className="text-[10px] text-[var(--muted)] flex items-center gap-1.5">
                      <Sparkles className="icon-xs text-[var(--accent)] animate-pulse" />
                      Built for you by AI
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="submit" className="btn btn-primary" disabled={generating || uploadedDocuments.some((d) => d.status === "uploading")}>
                        {generating ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : <Send className="icon-xs mr-1.5" />}
                        Build my agent
                      </button>
                    </div>
                  </div>
                </form>
              </div>

              {/* Clarification gate (R3.5): one question before generating. */}
              {clarification && !generating && (
                <div className="panel p-4 space-y-3">
                  <p className="text-xs font-semibold text-[var(--text)]">{CLARIFICATION_QUESTION}</p>
                  <div className="flex flex-wrap gap-2">
                    {QUICK_TEMPLATES.map((t) => (
                      <button
                        key={t.name}
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => answerClarification(t.prompt)}
                      >
                        {t.name}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => {
                        setClarification(false);
                        void handleGenerate({ preventDefault: () => {} } as React.FormEvent, prompt);
                      }}
                    >
                      Build it anyway
                    </button>
                  </div>
                </div>
              )}

              {/* Real stage status (R2.3): one line, real stages only. */}
              {(generating || jobStage) && (
                <div className="panel p-4">
                  <div className="flex items-center gap-3 mb-4">
                    <Loader2 className="icon-sm text-[var(--accent)] animate-spin" />
                    <span className="text-xs font-semibold text-[var(--text)]">
                      {jobStage ? STAGE_LABELS[jobStage] : "Building your agent…"}
                    </span>
                  </div>
                  <div className="space-y-2 font-mono">
                    {STAGE_ORDER.filter((s) => completedStages.includes(s)).map((s) => (
                      <div key={s} className="flex items-center gap-2 text-[10px] text-[var(--muted)]">
                        <CheckCircle className="h-3 w-3 text-[var(--accent)] shrink-0" />
                        {STAGE_LABELS[s].replace(/…$/, "")} — done
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Error */}
              {generateError && !generating && (
                <div className="notice notice-danger">
                  <div className="flex items-start gap-3">
                    <AlertTriangle className="icon-sm mt-0.5 shrink-0" />
                    <div className="space-y-1">
                      <p className="text-xs font-semibold">Couldn&apos;t build it</p>
                      <p className="text-[11px] whitespace-pre-wrap">{generateError}</p>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Quick templates */}
            <div className="space-y-4">
              <h3 className="font-h3 font-semibold text-[var(--text)] text-sm">Quick Templates</h3>
              <div className="space-y-3">
                {QUICK_TEMPLATES.map(({ icon: Icon, ...t }, i) => (
                  <button
                    key={i}
                    type="button"
                    className="panel w-full p-4 text-left cursor-pointer hover:border-[var(--accent)]"
                    onClick={() => setPrompt(t.prompt)}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h4 className="text-xs font-semibold text-[var(--text)] flex items-center gap-2">
                          <div className="h-8 w-8 rounded-sm bg-surface-2 border border-[var(--border)] flex items-center justify-center text-[var(--muted)]">
                            <Icon className="icon-sm" />
                          </div>
                          <span className="min-w-0 truncate" title={t.name}>{t.name}</span>
                        </h4>
                        <p className="text-[10px] text-[var(--muted)] mt-2 leading-relaxed line-clamp-3">
                          {t.prompt}
                        </p>
                      </div>
                      <span className="text-[9px] text-[var(--muted)] font-semibold uppercase tracking-wider whitespace-nowrap mt-1">
                        {t.category}
                      </span>
                    </div>
                  </button>
                ))}
              </div>

              <div className="panel p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[10px] font-semibold text-[var(--muted)] uppercase tracking-wider flex items-center gap-1.5">
                    <Database className="h-3 w-3" /> Your files
                  </p>
                  <label className="flex items-center gap-2 text-[10px] text-[var(--muted)]">
                    <input
                      type="checkbox"
                      checked={knowledgeBaseEnabled}
                      onChange={(e) => setKnowledgeBaseEnabled(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    Use notes
                  </label>
                </div>
                <p className="text-[10px] text-[var(--muted)] leading-relaxed">
                  Add files and short notes here so the agent can work from the same information you use.
                  {signedIn === false
                    ? " Files are kept in this browser only, not in the knowledge base."
                    : signedIn === true
                      ? " Check the files this agent should be allowed to search. Unchecked files stay in Your files but are not linked to this agent."
                      : ""}
                </p>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-semibold text-[var(--muted)]">
                      Choose which files this agent can use
                    </p>
                    {selectableDocuments.length > 0 && (
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className="text-[10px] text-[var(--accent)] hover:underline"
                          onClick={() => setSelectedDocumentIds(selectableDocuments.map((doc) => doc.id))}
                        >
                          Select all
                        </button>
                        <button
                          type="button"
                          className="text-[10px] text-[var(--accent)] hover:underline"
                          onClick={() => setSelectedDocumentIds([])}
                        >
                          Clear
                        </button>
                      </div>
                    )}
                  </div>
                  {selectableDocuments.length === 0 ? (
                    <p className="rounded-sm border border-dashed border-[var(--border-strong)] px-3 py-3 text-[10px] text-[var(--muted)]">
                      No files available. Upload a file or add one from Your files.
                    </p>
                  ) : (
                    <div className="max-h-48 space-y-1 overflow-y-auto rounded-sm border border-[var(--border)] p-2">
                      {selectableDocuments.map((doc) => (
                        <label key={doc.id} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-surface-2">
                          <input
                            type="checkbox"
                            checked={selectedDocumentIds.includes(doc.id)}
                            onChange={(event) =>
                              setSelectedDocumentIds((current) =>
                                event.target.checked
                                  ? [...current, doc.id]
                                  : current.filter((id) => id !== doc.id),
                              )
                            }
                            className="h-3.5 w-3.5 accent-[var(--accent)]"
                          />
                          <span className="min-w-0 flex-1 truncate text-[10px] text-[var(--text)]" title={doc.name}>
                            {doc.name}
                          </span>
                          <span className="text-[9px] text-[var(--muted)]">
                            {doc.content ? "This upload" : "Your files"}
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                  <p className="text-[10px] text-[var(--muted)]">
                    Only checked files are linked to this agent. With none checked, it cannot search your files.
                  </p>
                </div>

                {uploadError && <p className="text-[10px] text-[var(--danger)]">{uploadError}</p>}

                <textarea
                  value={knowledgeBase}
                  onChange={(e) => setKnowledgeBase(e.target.value)}
                  placeholder="Paste policy snippets, FAQs, onboarding notes, or product context…"
                  className="textarea min-h-25 w-full resize-none"
                  disabled={!knowledgeBaseEnabled}
                />
              </div>

              <div className="rounded-md bg-surface-2 border border-[var(--border)] p-4 space-y-2">
                <p className="text-[10px] font-semibold text-[var(--muted)] uppercase tracking-wider flex items-center gap-1.5">
                  <Info className="h-3 w-3" /> How it works
                </p>
                <ul className="space-y-1.5 text-[10px] text-[var(--muted)]">
                  <li className="flex gap-2"><span className="text-[var(--accent)] font-bold">1.</span> You describe what the agent should do</li>
                  <li className="flex gap-2"><span className="text-[var(--accent)] font-bold">2.</span> We build the steps for it</li>
                  <li className="flex gap-2"><span className="text-[var(--accent)] font-bold">3.</span> Add your files and AI key</li>
                  <li className="flex gap-2"><span className="text-[var(--accent)] font-bold">4.</span> Save, then open it to change the steps</li>
                </ul>
              </div>
            </div>
          </div>
        )}

        {/* ─── STEP 2 — Review & Configure ─────────────────────────────────── */}
        {step === 2 && (
          workflow ? (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
            {/* Workflow preview */}
            <div className="lg:col-span-2 space-y-5">
              <div className="panel p-4">
                <div className="border-b border-[var(--border)] pb-4">
                  <div className="flex items-center gap-2 flex-wrap">
                    <CheckCircle className="icon-sm text-[var(--accent)]" />
                    <h3 className="text-sm font-semibold text-[var(--text)]">
                      Your agent&apos;s steps — {workflow.nodes?.length ?? 0} steps
                    </h3>
                    <span className="status-line ml-auto">
                      <span className="lamp lamp-ok" />
                      Ready to check
                    </span>
                  </div>
                  <p className="text-[10px] mt-1 text-[var(--muted)]">
                    Read through the steps below. Give the agent a name and add your AI key on the right.
                  </p>
                  <ol className="mt-2 list-none space-y-1 p-0 text-[10px] leading-relaxed text-[var(--muted)]">
                    <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">1.</span><span>Read the steps — check each one does what you asked for.</span></li>
                    <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">2.</span><span>Give the agent a name on the right, so you can find it later.</span></li>
                    <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">3.</span><span>Add your AI key on the right — the password this agent uses to talk to its AI service.</span></li>
                    <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">4.</span><span>Press Save Agent. It is saved as a draft, not running yet.</span></li>
                  </ol>
                  {workflowSource && (
                    <p className="text-[10px] mt-1 font-semibold text-[var(--text)]">
                      {workflowSourceLabel(workflowSource, isMock)}
                    </p>
                  )}
                </div>

                {isMock && (
                  <div className="notice notice-warn mt-4">
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="icon-sm shrink-0 mt-0.5" />
                      <div>
                        <p className="text-xs font-semibold">Sample template — not built from your request</p>
                        <p className="text-[10px] text-[var(--muted)] mt-0.5 leading-relaxed">
                          {generateWarning ??
                            "The AI agent could not be generated this time, so this is only a starting structure to customize — not your finished agent. Check your AI key in Settings and generate again, or open it in the builder and make it yours (name, key, files, steps)."}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* Fidelity report (R3.4): rendered only from what the
                    server returned. Absent = nothing shown, never invented. */}
                {fidelity && (fidelity.requested.length > 0 || fidelity.extra.length > 0) && (
                  <div className="mt-4 rounded-[2px] border border-[var(--border)] p-3 space-y-2">
                    <p className="text-[10px] font-semibold text-[var(--muted)] uppercase tracking-wider">
                      Steps you asked for
                    </p>
                    <ul className="space-y-1">
                      {fidelity.requested.map((stepName) => {
                        const done = fidelity.present.includes(stepName);
                        return (
                          <li key={stepName} className="flex items-center gap-2 text-[11px] text-[var(--text)]">
                            {done ? (
                              <CheckCircle className="h-3 w-3 text-[var(--accent)] shrink-0" />
                            ) : (
                              <AlertTriangle className="h-3 w-3 text-[var(--warn)] shrink-0" />
                            )}
                            {NODE_TYPE_LABELS[stepName] ?? stepName}
                            <span className="text-[10px] text-[var(--muted)]">
                              {done ? "— included" : "— missing"}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                    {fidelity.extra.length > 0 && (
                      <p className="text-[11px] text-[var(--warn)]">
                        Extra steps added that you did not ask for:{" "}
                        {fidelity.extra.map((stepName) => NODE_TYPE_LABELS[stepName] ?? stepName).join(", ")}
                      </p>
                    )}
                  </div>
                )}

                <div className="pt-5">
                  {/* Node chain */}
                  <div className="space-y-0">
                    {(workflow.nodes ?? []).map((node, idx) => (
                      <NodeCard key={node.id ?? idx} node={node} index={idx} />
                    ))}
                  </div>

                  {/* Edges summary */}
                  {(workflow.edges ?? []).length > 0 && (
                    <div className="mt-4 pt-4 border-t border-[var(--border)]">
                      <p className="text-[10px] font-semibold text-[var(--muted)] uppercase tracking-wider mb-2">
                        How the steps link together ({workflow.edges.length})
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {workflow.edges.map((edge, i) => {
                          const src = workflow.nodes?.find((n) => n.id === edge.source)?.name ?? edge.source;
                          const tgt = workflow.nodes?.find((n) => n.id === edge.target)?.name ?? edge.target;
                          return (
                            <span key={edge.id ?? i} className="text-[10px] font-mono border border-[var(--border)] rounded-[2px] bg-surface-2 px-2 py-0.5 text-[var(--muted)] min-w-0 max-w-full break-words">
                              {src} → {tgt}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Connections (AF-023): the maker asks for what this
                  workflow needs before it can run. Saving a connection
                  stores it scrambled in the vault — never in the steps.
                  Skipping keeps the agent a draft and says so plainly. */}
              {missingCredentials.length > 0 && !credentialsSkipped && (
                <div className="panel p-4">
                  <CredentialPrompt
                    missing={missingCredentials}
                    signedIn={signedIn === true}
                    onSaved={(entry, credentialId) => {
                      // Link the saved connection into its steps now:
                      // with an older connection of the same type also
                      // in the vault, auto-resolution picks neither.
                      if (credentialId) {
                        setWorkflow((prev) =>
                          prev
                            ? (linkCredentialToWorkflow(prev as never, entry, credentialId)
                                .workflow as typeof prev)
                            : prev,
                        );
                      }
                      setMissingCredentials((prev) => prev.filter((t) => t !== entry));
                    }}
                    onSkip={() => setCredentialsSkipped(true)}
                  />
                </div>
              )}
              {credentialsSkipped && missingCredentials.length > 0 && (
                <div className="notice notice-warn">
                  <span className="flex items-start gap-2">
                    <AlertTriangle className="icon-sm shrink-0 mt-0.5" />
                    <span className="text-xs">
                      This agent can&apos;t run yet — it still needs{' '}
                      {missingCredentials
                        .map((t) => CREDENTIAL_TYPES[t]?.displayName ?? t)
                        .join(' and ')}
                      . Connect {missingCredentials.length > 1 ? 'them' : 'it'} on the Credentials page
                      before running, or those steps will fail.
                    </span>
                  </span>
                </div>
              )}

              {/* Action buttons */}
              <div className="flex items-center gap-3 flex-wrap">
                <button type="button" className="btn btn-secondary" onClick={() => { setStep(1); setWorkflow(null); setPersona(null); setAssumptions(null); setGenerateError(null); setSaveError(null); setMissingCredentials([]); setCredentialsSkipped(false); }}>
                  <ArrowLeft className="icon-xs mr-1.5" />
                  Back
                </button>
                {/* Guest handoff: the steps are already saved in this browser,
                    so the builder opens them with no account and no server
                    round-trip. Saving to an account still needs Save Agent. */}
                <Link href="/workflow-builder" className="btn btn-secondary">
                  <ExternalLink className="icon-xs mr-1.5" />
                  Open in builder
                </Link>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleSave}
                  disabled={!nameIsUsable || Boolean(duplicateName) || saving}
                >
                  {saving ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : <Save className="icon-xs mr-1.5" />}
                  {isMock ? "Save as draft" : "Save Agent"}
                </button>
              </div>
              {saveError && (
                <div className="notice notice-danger">
                  <span className="flex items-start gap-2">
                    <AlertTriangle className="icon-sm shrink-0 mt-0.5" />
                    <span className="text-xs">{saveError}</span>
                  </span>
                </div>
              )}
            </div>

            {/* Config panel */}
            <div className="space-y-5">
              {/* Agent metadata */}
              <div className="panel p-4 space-y-4">
                <h3 className="text-xs font-semibold text-[var(--text)] uppercase tracking-wider">
                  Agent Details
                </h3>

                <div className="space-y-1.5">
                  <label htmlFor="agent-name" className="text-[10px] font-semibold text-[var(--muted)]">
                    Agent Name *
                  </label>
                  <input
                    id="agent-name"
                    type="text"
                    className="input"
                    placeholder="My Support Agent"
                    value={agentName}
                    onChange={(e) => {
                      setAgentName(e.target.value);
                      // The persona name and the agent name are the same
                      // name: editing one updates the other, so the saved
                      // agent and its greeting never disagree.
                      setPersona((prev) => (prev ? { ...prev, name: e.target.value } : prev));
                      setSaveError(null);
                    }}
                    autoComplete="off"
                    aria-invalid={Boolean(duplicateName) || (agentName.length > 0 && !nameIsUsable)}
                  />
                  {duplicateName && (
                    <p className="flex items-center gap-1.5 text-[10px] text-[var(--danger)]" role="alert">
                      <AlertTriangle className="h-3 w-3 shrink-0" />
                      You already have an agent named &ldquo;{duplicateName}&rdquo;.
                    </p>
                  )}
                  {!duplicateName && agentName.length > 0 && !nameIsUsable && (
                    <p className="flex items-center gap-1.5 text-[10px] text-[var(--danger)]" role="alert">
                      <AlertTriangle className="h-3 w-3 shrink-0" />
                      The name needs at least one letter or number.
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="agent-desc" className="text-[10px] font-semibold text-[var(--muted)]">
                    Description
                  </label>
                  <textarea
                    id="agent-desc"
                    className="textarea resize-none min-h-17.5"
                    placeholder="Short description of what this agent does"
                    value={agentDesc}
                    onChange={(e) => setAgentDesc(e.target.value)}
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="agent-tags" className="text-[10px] font-semibold text-[var(--muted)] flex items-center gap-1.5">
                    <Tag className="h-3 w-3" /> Tags (comma-separated)
                  </label>
                  <input
                    id="agent-tags"
                    type="text"
                    className="input"
                    placeholder="support, email, replies"
                    value={tags}
                    onChange={(e) => setTags(e.target.value)}
                    autoComplete="off"
                  />
                </div>
              </div>

              {/* Persona (A2): the agent's identity, derived from your
                  words — shown here so you can check and change it
                  before saving. The name, role, greeting and
                  instructions are what the agent acts as when it runs.
                  When no persona exists (template picked without
                  generating), nothing is shown here and the save derives
                  one from your words instead. */}
              {persona && (
                <div className="panel p-4 space-y-4">
                  <div>
                    <h3 className="text-xs font-semibold text-[var(--text)] uppercase tracking-wider">
                      Who this agent is
                    </h3>
                    <p className="text-[10px] text-[var(--muted)] mt-1">
                      Built from your description. Change anything that
                      does not sound right — this is how the agent will
                      introduce itself and answer.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="persona-name" className="text-[10px] font-semibold text-[var(--muted)]">
                      Agent name
                    </label>
                    <input
                      id="persona-name"
                      type="text"
                      className="input"
                      value={persona.name}
                      onChange={(e) => {
                        const next = e.target.value;
                        setPersona((prev) => (prev ? { ...prev, name: next } : prev));
                        setAgentName(next);
                      }}
                      autoComplete="off"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="persona-role" className="text-[10px] font-semibold text-[var(--muted)]">
                      Role — what kind of helper this is
                    </label>
                    <select
                      id="persona-role"
                      className="input"
                      value={persona.role}
                      onChange={(e) =>
                        setPersona((prev) =>
                          prev ? { ...prev, role: e.target.value as AgentPersona["role"] } : prev,
                        )
                      }
                    >
                      {AGENT_ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role.replace(/_/g, " ")}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="persona-greeting" className="text-[10px] font-semibold text-[var(--muted)]">
                      First hello — what the agent says when it greets you
                    </label>
                    <textarea
                      id="persona-greeting"
                      className="textarea resize-none min-h-17.5"
                      value={persona.greeting}
                      onChange={(e) =>
                        setPersona((prev) => (prev ? { ...prev, greeting: e.target.value } : prev))
                      }
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="persona-system-prompt" className="text-[10px] font-semibold text-[var(--muted)]">
                      Instructions — how the agent should act
                    </label>
                    <textarea
                      id="persona-system-prompt"
                      className="textarea resize-none min-h-40 text-[11px]"
                      value={persona.systemPrompt}
                      onChange={(e) =>
                        setPersona((prev) => (prev ? { ...prev, systemPrompt: e.target.value } : prev))
                      }
                    />
                    <p className="text-[10px] text-[var(--muted)]">
                      Tone: {persona.tone}. Keep it in plain words — the agent
                      answers as this person, not as a general assistant.
                    </p>
                  </div>

                  {/* Assumptions (Job 4, D7): what the maker filled in
                      from a short description — shown here next to the
                      persona, before saving, so you can see what was
                      guessed. Read-only: you correct an assumption by
                      changing the name, role, greeting or instructions
                      above, not by editing this list. Rendered only when
                      the server sent a non-empty list; absent or empty =
                      no section at all, never an empty box. */}
                  {assumptions && assumptions.length > 0 && (
                    <div className="space-y-1.5 border-t border-[var(--border)] pt-4">
                      <p className="text-[10px] font-semibold text-[var(--muted)]">
                        What the maker assumed
                      </p>
                      <p className="text-[10px] text-[var(--muted)] leading-relaxed">
                        Your description was short, so a few details were
                        filled in for you. If any of these are wrong, change
                        the fields above before you save — this list is only
                        a note.
                      </p>
                      <ul className="space-y-1">
                        {assumptions.map((assumption, i) => (
                          <li
                            key={i}
                            className="flex items-start gap-2 text-[11px] text-[var(--text)]"
                          >
                            <span aria-hidden="true" className="font-bold text-[var(--accent)]">
                              •
                            </span>
                            <span>{assumption}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* API Key config */}
              <div className="panel p-4 space-y-4">
                <div>
                  <h3 className="text-xs font-semibold text-[var(--text)] uppercase tracking-wider flex items-center gap-2">
                    <Key className="icon-xs text-[var(--accent)]" />
                    AI key
                  </h3>
                  <p className="text-[10px] text-[var(--muted)] mt-1">
                    The password this agent uses to talk to its AI service. It is only used
                    when the agent runs, and it is stored locked away.
                    Leave it blank to add it later.
                  </p>
                </div>

                <ProviderKeyField
                  provider={provider}
                  onProviderChange={setProvider}
                  apiKey={apiKey}
                  onApiKeyChange={setApiKey}
                  baseUrl={baseUrl}
                  onBaseUrlChange={setBaseUrl}
                  model={customModel}
                  onModelChange={setCustomModel}
                  idPrefix="create"
                />

                {/* Key kept in this browser */}
                {savedByokLabel && (
                  <p className="status-line">
                    <span className="lamp lamp-ok" />
                    {savedByokLabel}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleSaveByok}
                    disabled={!apiKey.trim()}
                  >
                    Save key in this browser
                  </button>
                  {savedByokLabel && (
                    <button
                      type="button"
                      className="btn btn-ghost text-[var(--danger)]"
                      onClick={handleRemoveByok}
                    >
                      Remove
                    </button>
                  )}
                </div>
                <p className="text-[10px] text-[var(--muted)] leading-relaxed">
                  Your key is kept only for this tab — it is cleared when this tab closes, and
                  any script on this site could read it while the tab is open. It is used when
                  you build and run, and you can remove it here any time.
                </p>
              </div>
            </div>
          </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-24 text-center gap-4">
              <AlertTriangle className="h-8 w-8 text-[var(--warn)]" />
              <p className="text-sm font-semibold text-[var(--text)]">No steps were built</p>
              <p className="text-xs text-[var(--muted)]">Something went wrong. Go back and try again.</p>
              <button type="button" className="btn btn-secondary" onClick={() => { setStep(1); setGenerateError(null); }}>
                <ArrowLeft className="icon-xs mr-1.5" /> Back
              </button>
            </div>
          )
        )}

        {/* ─── STEP 3 — Saved ──────────────────────────────────────────────── */}
        {step === 3 && savedAgent && (
          <div className="max-w-2xl mx-auto">
            <div className="panel p-8 text-center">
              <div className="flex flex-col items-center gap-5">
                {/* Success icon */}
                <div className="h-16 w-16 rounded-md bg-surface-2 border border-[var(--accent)] flex items-center justify-center">
                  <CheckCircle className="h-8 w-8 text-[var(--accent)]" />
                </div>

                <div className="space-y-1">
                  <h3 className="font-h1 font-semibold text-[var(--text)]">Your agent is saved!</h3>
                  <p className="text-xs text-[var(--muted)]">
                    <span className="font-semibold text-[var(--text)]">{savedAgent.name}</span> has been
                    saved as a draft — it is not running yet. Open it to change its steps.
                  </p>
                  {/* AF-023: a saved draft is never shown as ready while
                      its connections are missing — the warning travels
                      with the save, not just the review step. */}
                  {missingCredentials.length > 0 && (
                    <p className="text-xs text-[var(--warn)] leading-relaxed">
                      This agent can&apos;t run yet — it still needs{' '}
                      {missingCredentials
                        .map((t) => CREDENTIAL_TYPES[t]?.displayName ?? t)
                        .join(' and ')}
                      . Connect {missingCredentials.length > 1 ? 'them' : 'it'} on the Credentials page
                      before running, or those steps will fail.
                    </p>
                  )}
                </div>

                <ol className="w-full list-none space-y-1.5 p-0 text-left text-xs leading-relaxed text-[var(--muted)]">
                  <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">1.</span><span>Open and edit — change the steps and pick what starts the agent running.</span></li>
                  <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">2.</span><span>Try it once yourself and check the answer looks right.</span></li>
                  <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">3.</span><span>Make it live from the dashboard when you are ready for other people to use it.</span></li>
                </ol>

                <div className="flex flex-col sm:flex-row gap-3 w-full">
                  <Link href={`/workflow-builder?agentId=${savedAgent._id}`} className="btn btn-primary flex-1">
                    <ExternalLink className="icon-xs mr-1.5" />
                    Open and edit
                  </Link>
                  <Link href="/dashboard/agents" className="btn btn-secondary flex-1">
                    <ArrowRight className="icon-xs mr-1.5" />
                    View All Agents
                  </Link>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setStep(1);
                    setPrompt("");
                    setWorkflow(null);
                    setPersona(null);
                    setAssumptions(null);
                    setAgentName("");
                    setAgentDesc("");
                    setTags("");
                    setApiKey("");
                    setBaseUrl("");
                    setCustomModel("");
                    if (savedAgent) setExistingNames((prev) => [...prev, savedAgent.name]);
                    setSavedAgent(null);
                    setGenerateError(null);
                    setMissingCredentials([]);
                    setCredentialsSkipped(false);
                    // Nothing from the last agent carries into the next:
                    // files, notes and mock/source state start clean.
                    setSelectedDocumentIds([]);
                    setUploadedDocuments([]);
                    setKnowledgeBase("");
                    setKnowledgeBaseEnabled(true);
                    setIsMock(false);
                    setWorkflowSource(null);
                    setFidelity(null);
                  }}
                  className="text-[10px] text-[var(--muted)] hover:text-[var(--text)] underline underline-offset-2"
                >
                  Create another agent
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
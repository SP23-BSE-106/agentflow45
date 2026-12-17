"use client";

import * as React from "react";
import Link from "next/link";
import { Copy, Check, ExternalLink, Loader2, Rocket, Send, Link2, Globe } from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { useBrowserOrigin } from "@/lib/useBrowserOrigin";
import { useCopyToClipboard } from "@/lib/clipboard";

type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  createdAt?: string;
  lastUsedAt?: string | null;
  agentId?: string | null;
};

type AgentRow = { _id: string; name: string; status?: string; liveVersion?: number };

type FormInfo = { title: string } | null;

/**
 * Deployment page — one connected wiring flow, in plain words.
 *
 * Everything shown here is read from the workspace: the app passwords are
 * the ones actually issued by /api/settings/api-keys, the address is this
 * site's real address (never a placeholder host), the form link is the
 * agent's real hosted form at /form/[agentId] (the workflow id in that
 * URL is the agent id — see src/lib/triggers/forms.ts getFormDefinition),
 * and the counts come from /api/agents. The "Send a test" button calls the
 * deployed agent through POST /api/agents/[id]/test-execute, which only
 * ever runs the signed-in owner's deployed snapshot — never a draft.
 *
 * The page can also publish: the Publish button calls the same publish
 * action as the builder's Deploy (PATCH /api/agents/[id] {publish: true}),
 * then issues the agent's own app password (POST /api/agents/[id]/api-key)
 * — the first publish mints one and shows it once, later publishes show
 * only its start. Making a password by hand in Settings still works.
 * The live version the publish minted is shown in step 1 and in the
 * publish panel, read from the agent row the page already loads.
 */
export default function DeploymentCenterPage() {
  const [keys, setKeys] = React.useState<ApiKeyRow[]>([]);
  const [agents, setAgents] = React.useState<AgentRow[]>([]);
  const origin = useBrowserOrigin();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const { copied, copy, error: copyError } = useCopyToClipboard();

  const [selectedAgentId, setSelectedAgentId] = React.useState<string>("");
  const [formInfo, setFormInfo] = React.useState<FormInfo | null | "error" | undefined>(undefined);

  const [testInput, setTestInput] = React.useState("Hello Agent");
  const [testSending, setTestSending] = React.useState(false);
  const [testAnswer, setTestAnswer] = React.useState<string | null>(null);
  const [testError, setTestError] = React.useState<string | null>(null);

  // Publish from this page (D1/D3). The raw key below lives only in this
  // page's state — it is never saved anywhere, so leaving the page (or
  // picking another agent) loses it for good and only the prefix is shown
  // afterwards.
  const [publishBusy, setPublishBusy] = React.useState(false);
  const [publishError, setPublishError] = React.useState<string | null>(null);
  const [publishNote, setPublishNote] = React.useState<string | null>(null);
  const [issuedKey, setIssuedKey] = React.useState<string | null>(null);
  const [publishedKeyPrefix, setPublishedKeyPrefix] = React.useState<string | null>(null);
  const [justPublishedId, setJustPublishedId] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const [keysRes, agentsRes] = await Promise.all([
          fetch("/api/settings/api-keys", { credentials: "include" }),
          fetch("/api/agents", { credentials: "include" }),
        ]);
        if ([keysRes, agentsRes].some((response) => response.status === 401)) {
          throw new Error("Your session has expired. Please log in again.");
        }
        if ([keysRes, agentsRes].some((response) => !response.ok)) {
          throw new Error("Deployment details could not be loaded.");
        }
        const [keysData, agentsData] = await Promise.all([keysRes.json(), agentsRes.json()]);
        if (cancelled) return;
        setKeys(Array.isArray(keysData?.keys) ? keysData.keys : []);
        const agentList: AgentRow[] = Array.isArray(agentsData) ? agentsData : [];
        setAgents(agentList);
        if (agentList.length > 0) setSelectedAgentId(agentList[0]._id);
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Failed to load deployment details.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Does the selected agent have a form? The hosted form lives at
  // /form/[agentId]; GET /api/forms/[agentId] answers 200 with the form
  // when the agent has a Form Trigger, and 404 when it has none.
  React.useEffect(() => {
    if (!selectedAgentId) return;
    let cancelled = false;
    fetch(`/api/forms/${selectedAgentId}`)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          res
            .json()
            .then((data) => {
              if (!cancelled) setFormInfo({ title: typeof data?.title === "string" ? data.title : "Form" });
            })
            .catch(() => {
              if (!cancelled) setFormInfo(null);
            });
        } else if (res.status === 404) {
          setFormInfo(null); // genuinely no form
        } else {
          setFormInfo("error"); // unknown — never claim "no form yet"
        }
      })
      .catch(() => {
        if (!cancelled) setFormInfo("error");
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAgentId]);

  const selectedAgent = agents.find((agent) => agent._id === selectedAgentId) ?? null;
  const activeAgents = agents.filter((agent) => agent.status === "active").length;
  const isLive = selectedAgent?.status === "active";
  // The app password auto-issued for the selected agent, if it has one —
  // matched by agentId, which GET /api/settings/api-keys now carries.
  const agentKey = keys.find((key) => key.agentId === selectedAgentId) ?? null;
  const fullAddress = origin ? `${origin}/api/execute` : "";
  const formUrl = origin && selectedAgentId ? `${origin}/form/${selectedAgentId}` : "";

  const apiSnippet = origin
    ? `curl -X POST ${origin}/api/execute \\
  -H "Authorization: Bearer sk_live_..." \\
  -H "Content-Type: application/json" \\
  -d '{"agentId": "${selectedAgentId || "<your-agent-id>"}", "input": "Hello Agent"}'`
    : "";

  /**
   * Publish from this page — the same publish action as the builder's
   * Deploy button: PATCH /api/agents/[id] with {publish: true} snapshots
   * the draft as the new live version and turns it on. A plain
   * {status: "active"} would only flip a live agent on again — it never
   * re-snapshots — so "Publish again" after a draft edit would silently
   * leave the old live copy in place. Then the agent's own app
   * password is issued (POST /api/agents/[id]/api-key): the first publish
   * mints one and shows it once; later publishes return the existing one.
   * The agent stays live even if the password step fails — the page says
   * so and points at Settings, where a password can still be made by hand.
   */
  const publishAgent = async () => {
    if (!selectedAgentId || publishBusy) return;
    setPublishBusy(true);
    setPublishError(null);
    setPublishNote(null);
    setIssuedKey(null);
    setPublishedKeyPrefix(null);
    setJustPublishedId(null);
    try {
      const patchRes = await fetch(`/api/agents/${selectedAgentId}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publish: true }),
      });
      const patchData = await patchRes.json().catch(() => null);
      if (!patchRes.ok) {
        setPublishError(
          typeof patchData?.error === "string" && patchData.error
            ? patchData.error
            : "Publishing did not work. Please try again.",
        );
        return;
      }
      const keyRes = await fetch(`/api/agents/${selectedAgentId}/api-key`, {
        method: "POST",
        credentials: "include",
      });
      const keyData = await keyRes.json().catch(() => null);
      if (!keyRes.ok || !keyData?.keyRecord) {
        setPublishNote(
          `${selectedAgent?.name ?? "The agent"} is live now, but no app password could be made automatically${
            typeof keyData?.error === "string" && keyData.error ? `: ${keyData.error}` : ""
          } Make one in Settings instead — the agent still answers with it.`,
        );
      } else if (keyData.issued && typeof keyData.key === "string") {
        setIssuedKey(keyData.key);
        setPublishedKeyPrefix(keyData.keyRecord.prefix);
      } else {
        setPublishedKeyPrefix(keyData.keyRecord.prefix);
      }
      setAgents((prev) =>
        prev.map((agent) =>
          agent._id === selectedAgentId
            ? {
                ...agent,
                status: "active",
                ...(typeof patchData?.liveVersion === "number"
                  ? { liveVersion: patchData.liveVersion }
                  : {}),
              }
            : agent,
        ),
      );
      setJustPublishedId(selectedAgentId);
      const keysRes = await fetch("/api/settings/api-keys", { credentials: "include" });
      if (keysRes.ok) {
        const keysData = await keysRes.json().catch(() => null);
        if (Array.isArray(keysData?.keys)) setKeys(keysData.keys);
      }
    } catch {
      setPublishError("Publishing did not work. Please try again.");
    } finally {
      setPublishBusy(false);
    }
  };

  const sendTest = async () => {
    if (!selectedAgentId || !testInput.trim()) {
      setTestError("Type a message to send to the agent first.");
      return;
    }
    setTestSending(true);
    setTestAnswer(null);
    setTestError(null);
    try {
      const res = await fetch(`/api/agents/${selectedAgentId}/test-execute`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: testInput.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setTestError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The test could not run. Please try again.",
        );
        return;
      }
      setTestAnswer(typeof data?.output === "string" ? data.output : "The agent answered, but there was no text to show.");
    } catch {
      setTestError("The test could not run. Please try again.");
    } finally {
      setTestSending(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8 select-none text-left">
        {/* Header */}
        <div className="space-y-1">
          <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
            <Rocket className="icon-lg text-[var(--accent)]" />
            Make it live
          </h2>
          <p className="text-xs text-muted">
            Connect your agent to the outside world. It is one flow with two ways to connect the
            same agent: plug it into another app, or share a form that anyone can fill in. Both
            ways start here, and both end with the same agent answering.
          </p>
        </div>

        {error && <div className="notice notice-danger" role="alert">{error}</div>}
        {copyError && <div className="notice notice-danger" role="alert">{copyError}</div>}

        {/* Pick the agent everything below is about */}
        <Card className="p-5">
          <label htmlFor="deploy-agent" className="block text-xs font-bold uppercase tracking-wider text-foreground">
            Which agent are you connecting?
          </label>
          <p className="mt-1 text-[11px] text-muted">
            Everything on this page — the address, the example, the test, the form link — is for
            the agent you pick here.
          </p>
          {loading ? (
            <div className="mt-3 flex items-center gap-2 text-xs text-muted">
              <Loader2 className="icon-sm animate-spin" />
              Loading your agents…
            </div>
          ) : agents.length === 0 ? (
            <p className="mt-3 text-xs text-muted">
              You have no agents yet.{" "}
              <Link href="/dashboard/agents/create" className="text-accent underline underline-offset-2">
                Make one first
              </Link>
              , then come back here to connect it.
            </p>
          ) : (
            <select
              id="deploy-agent"
              value={selectedAgentId}
              onChange={(event) => {
                setSelectedAgentId(event.target.value);
                // Back to "checking…" until the form probe for the new
                // agent answers (the reset lives here, not in the effect,
                // so no setState runs synchronously in an effect body).
                setFormInfo(undefined);
                // A fresh agent means a fresh publish result: the
                // once-shown password for the old agent is gone for good.
                setIssuedKey(null);
                setPublishedKeyPrefix(null);
                setJustPublishedId(null);
                setPublishError(null);
                setTestAnswer(null);
                setTestError(null);
                setPublishNote(null);
              }}
              className="mt-3 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
            >
              {agents.map((agent) => (
                <option key={agent._id} value={agent._id}>
                  {agent.name}
                  {agent.status === "active" ? " — live" : " — not live yet"}
                </option>
              ))}
            </select>
          )}
          {selectedAgent && (
            <p className="mt-2 text-[11px] text-muted">
              Agent ID: <code className="break-all font-mono text-foreground">{selectedAgent._id}</code>
              <button
                type="button"
                onClick={() => copy(selectedAgent._id, "selected_agent_id")}
                aria-label="Copy selected agent ID"
                className="btn-copy ml-1"
              >
                {copied === "selected_agent_id" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
              </button>
            </p>
          )}
        </Card>

        {/* The one flow, in numbered steps */}
        <Card className="p-6">
          <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
            How the wiring works — one flow, two ways to connect
          </h3>
          <p className="mt-1 text-[11px] text-muted">
            Follow the steps in order. Steps 1 and 2 are the same for both ways. Then pick Way 1,
            Way 2, or use both — they connect the same agent.
          </p>
          <ol className="mt-4 space-y-3 text-xs leading-relaxed text-muted list-decimal list-inside marker:font-bold marker:text-foreground">
            <li>
              <span className="font-semibold text-foreground">Deploy the agent.</span>{" "}
              {selectedAgent ? (
                isLive ? (
                  <>
                    {selectedAgent.name} is already live
                    {typeof selectedAgent.liveVersion === "number" ? (
                      <> — live version {selectedAgent.liveVersion}</>
                    ) : null}
                    , so this step is done. If you change the
                    agent later, publish it again here — or open it in the{" "}
                    <Link href="/workflow-builder" className="text-accent underline underline-offset-2">
                      Agent Builder
                    </Link>{" "}
                    and press Deploy — so the live copy matches.
                  </>
                ) : (
                  <>
                    {selectedAgent.name} is not live yet. Publish it here and it goes live at
                    once — its public address, its form link, and its own app password are made
                    for you. Until you do, nothing outside can reach it.
                  </>
                )
              ) : (
                "Open your agent in the Agent Builder and press Deploy. Until you do, nothing outside can reach it."
              )}
              {selectedAgent && (
                <div className="mt-3">
                  <Button size="sm" onClick={publishAgent} disabled={publishBusy}>
                    {publishBusy ? (
                      <Loader2 className="icon-xs mr-1.5 animate-spin" />
                    ) : (
                      <Rocket className="icon-xs mr-1.5" />
                    )}
                    {publishBusy ? "Publishing…" : isLive ? "Publish again" : `Publish ${selectedAgent.name}`}
                  </Button>
                </div>
              )}
              {publishError && (
                <div className="notice notice-danger mt-3" role="alert">
                  {publishError}
                </div>
              )}
              {publishNote && (
                <div className="notice notice-warn mt-3" role="status">
                  {publishNote}{" "}
                  <Link href="/dashboard/settings" className="text-accent underline underline-offset-2">
                    Open Settings
                  </Link>
                </div>
              )}
              {justPublishedId === selectedAgentId && (issuedKey || publishedKeyPrefix) && (
                <div className="mt-3 rounded border border-[var(--border)] bg-[var(--surface-2)] p-4">
                  <p className="text-xs font-semibold text-foreground">
                    {selectedAgent?.name ?? "The agent"} is live.
                    {typeof selectedAgent?.liveVersion === "number" ? (
                      <> Live version {selectedAgent.liveVersion}.</>
                    ) : null}
                  </p>
                  <p className="mt-2 text-[11px] text-muted">Its public address:</p>
                  <p className="mt-1 break-all font-mono text-[11px] text-accent">
                    {fullAddress || "Loading the address…"}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!fullAddress}
                      onClick={() => copy(fullAddress, "publish_address")}
                    >
                      {copied === "publish_address" ? <Check className="icon-xs mr-1.5" /> : <Copy className="icon-xs mr-1.5" />}
                      Copy public address
                    </Button>
                    {formInfo && formInfo !== "error" && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!formUrl}
                        onClick={() => copy(formUrl, "publish_form_link")}
                      >
                        {copied === "publish_form_link" ? <Check className="icon-xs mr-1.5" /> : <Copy className="icon-xs mr-1.5" />}
                        Copy form link
                      </Button>
                    )}
                  </div>
                  {issuedKey ? (
                    <>
                      <p className="mt-4 text-xs font-semibold text-foreground">
                        Its app password — copy it now
                      </p>
                      <p className="mt-1 text-[11px] leading-relaxed text-muted">
                        This password is shown once. Copy it now — you will not see the full
                        password again. After this, only the start of it is shown.
                      </p>
                      <div className="mt-2 flex items-center gap-2 rounded border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                        <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">
                          {issuedKey}
                        </code>
                        <button
                          type="button"
                          onClick={() => copy(issuedKey, "agent_key_once")}
                          aria-label="Copy the app password"
                          className="btn-copy"
                        >
                          {copied === "agent_key_once" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                        </button>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button size="sm" variant="secondary" onClick={() => copy(issuedKey, "agent_key_once")}>
                          {copied === "agent_key_once" ? <Check className="icon-xs mr-1.5" /> : <Copy className="icon-xs mr-1.5" />}
                          Copy app password
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setIssuedKey(null)}>
                          I copied it — hide this
                        </Button>
                      </div>
                    </>
                  ) : (
                    <p className="mt-4 text-[11px] leading-relaxed text-muted">
                      Its app password starts with{" "}
                      <code className="font-mono text-[10px] text-foreground">{publishedKeyPrefix}</code>. The
                      full password was shown once when it was made.
                    </p>
                  )}
                </div>
              )}
            </li>
            <li>
              <span className="font-semibold text-foreground">Make an app password — only for Way 1.</span>{" "}
              {agentKey ? (
                <>
                  {selectedAgent?.name ?? "This agent"} already has one — it starts with{" "}
                  <code className="font-mono text-[10px] text-foreground">{agentKey.prefix}</code>. It
                  was made when the agent was first published, and the full password was shown
                  once then. If you lost it, delete it in{" "}
                  <Link href="/dashboard/settings" className="text-accent underline underline-offset-2">
                    Settings
                  </Link>{" "}
                  and publish again to get a fresh one. Way 2, the form, needs no password: anyone
                  with the form link can fill it in.
                </>
              ) : (
                <>
                  An app password is a secret word another app shows to prove it is allowed to talk to
                  your agent. Publishing the agent above makes one for it automatically. You can also
                  make one by hand in{" "}
                  <Link href="/dashboard/settings" className="text-accent underline underline-offset-2">
                    Settings
                  </Link>{" "}
                  (see “App passwords” below). It is shown once when you make it — copy it then, because
                  you will never see the full password again. Way 2, the form, needs no password: anyone
                  with the form link can fill it in.
                </>
              )}
            </li>
          </ol>

          {/* Way 1 — business app */}
          <div className="mt-6 border-t border-[var(--border)] pt-5">
            <h4 className="text-xs font-bold text-foreground flex items-center gap-2">
              <Globe className="icon-sm text-[var(--accent)]" />
              Way 1 — plug the agent into another app
            </h4>
            <p className="mt-1 text-[11px] text-muted">
              For example: your shop&apos;s WhatsApp Business account, another app, or any
              other app that can send a message to a web address.
            </p>
            <ol
              start={3}
              className="mt-3 space-y-3 text-xs leading-relaxed text-muted list-decimal list-inside marker:font-bold marker:text-foreground"
            >
              <li>
                <span className="font-semibold text-foreground">Copy the full address below.</span>{" "}
                This is the address the other app sends its messages to. Copy the whole thing —
                never type it from memory.
              </li>
              <li>
                <span className="font-semibold text-foreground">
                  In the other app, paste the address and the app password.
                </span>{" "}
                In another app, that usually means a “Webhooks” step: paste the address
                into the URL box and the app password into the password box. In WhatsApp Business, paste both into the
                settings of the tool that connects WhatsApp to AgentFlow. In any other app, look
                for the place where it asks for a web address (URL) and a password or secret key.
              </li>
              <li>
                <span className="font-semibold text-foreground">Send a test.</span>{" "}
                Use the “Send a test” box below, or send one message from the other app. The agent
                answers, and you see its answer here.
              </li>
              <li>
                <span className="font-semibold text-foreground">See the answer.</span>{" "}
                If the answer is right, the wiring works — every message the other app sends from
                now on gets answered the same way.
              </li>
            </ol>
          </div>

          {/* Way 2 — form */}
          <div className="mt-6 border-t border-[var(--border)] pt-5">
            <h4 className="text-xs font-bold text-foreground flex items-center gap-2">
              <Link2 className="icon-sm text-[var(--accent)]" />
              Way 2 — share a form anyone can fill in
            </h4>
            <p className="mt-1 text-[11px] text-muted">
              Same agent, different door: instead of another app talking to it, a person fills in a
              web form and the agent answers.
            </p>
            <ol
              start={3}
              className="mt-3 space-y-3 text-xs leading-relaxed text-muted list-decimal list-inside marker:font-bold marker:text-foreground"
            >
              <li>
                <span className="font-semibold text-foreground">Build the form by clicking.</span>{" "}
                In the{" "}
                <Link href="/workflow-builder" className="text-accent underline underline-offset-2">
                  Agent Builder
                </Link>
                , add a Form Trigger step and add the fields you want (for example “Name” and
                “Your question”). No typing code — you click to add each field.
              </li>
              <li>
                <span className="font-semibold text-foreground">
                  Copy the hosted form link below and share it.
                </span>{" "}
                Send it to people, or put it on your website as a link or button. Anyone who opens
                it sees your form — no password needed.
              </li>
              <li>
                <span className="font-semibold text-foreground">
                  Submissions appear with the runs they started.
                </span>{" "}
                When someone fills in the form, the agent runs and answers them. Every submission
                shows up in the run history with the run it started, so you can see what was asked
                and what the agent answered.
              </li>
            </ol>

            <div className="mt-4 rounded border border-[var(--border)] bg-[var(--surface-2)] p-4">
              {!selectedAgentId ? (
                <p className="text-xs leading-relaxed text-muted">Pick an agent above first — its form link, if it has one, appears here.</p>
              ) : formInfo === undefined ? (
                <p className="flex items-center gap-2 text-xs text-muted">
                  <Loader2 className="icon-sm animate-spin" />
                  Checking whether this agent has a form…
                </p>
              ) : formInfo === "error" ? (
                <p className="text-xs leading-relaxed text-muted" role="alert">
                  Whether this agent has a form could not be checked. Refresh the page to try again.
                </p>
              ) : formInfo === null ? (
                <p className="text-xs leading-relaxed text-muted">
                  <span className="font-semibold text-foreground">
                    {selectedAgent?.name ?? "This agent"} has no form yet.
                  </span>{" "}
                  Add a Form Trigger step in the Agent Builder, press Deploy, and the form link
                  will appear here.
                </p>
              ) : (
                <>
                  <p className="text-xs text-muted">
                    <span className="font-semibold text-foreground">Your form: {formInfo.title}</span>
                  </p>
                  <p className="mt-1 break-all font-mono text-[11px] text-accent">{formUrl || "Loading the link…"}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!formUrl}
                      onClick={() => copy(formUrl, "form_link")}
                    >
                      {copied === "form_link" ? <Check className="icon-xs mr-1.5" /> : <Copy className="icon-xs mr-1.5" />}
                      Copy form link
                    </Button>
                    {formUrl && (
                      <Link href={formUrl} target="_blank" rel="noreferrer">
                        <Button size="sm" variant="secondary">
                          Open the form
                          <ExternalLink className="icon-xs ml-1.5" />
                        </Button>
                      </Link>
                    )}
                    <Link href={`/workflow-builder?agentId=${encodeURIComponent(selectedAgentId)}`}>
                      <Button size="sm" variant="ghost">
                        See form submissions in the builder
                      </Button>
                    </Link>
                  </div>
                </>
              )}
            </div>
          </div>
        </Card>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
          <div className="lg:col-span-2 space-y-6">
            {/* Real keys */}
            <Card className="p-6">
              <div className="flex items-center gap-3 mb-6">
                <div className="space-y-0.5 flex-1 min-w-0">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
                    App passwords
                  </h3>
                  <p className="text-[10px] text-muted">
                    The full password is shown once when you make it. Only a scrambled copy is kept.
                  </p>
                </div>
                <Link href="/dashboard/settings" className="shrink-0">
                  <Button variant="secondary" size="sm">
                    Manage app passwords
                    <ExternalLink className="icon-xs ml-1.5" />
                  </Button>
                </Link>
              </div>

              {loading ? (
                <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted">
                  <Loader2 className="icon-sm animate-spin" />
                  Loading app passwords…
                </div>
              ) : keys.length === 0 ? (
                <div className="border-y border-[var(--border)] px-4 py-5 text-center">
                  <p className="text-xs font-semibold text-foreground">No app passwords yet</p>
                  <p className="mt-1 text-[11px] text-muted">
                    Make one in Settings — it will be shown there exactly once.
                  </p>
                  <Link href="/dashboard/settings" className="mt-3 inline-block">
                    <Button size="sm">Make an app password</Button>
                  </Link>
                </div>
              ) : (
                <div className="border-t border-[var(--border)]">
                  {keys.map((key) => (
                    <div
                      key={key.id}
                      className="ruled-row flex items-center justify-between gap-3 py-3"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs text-foreground">{key.prefix}</p>
                        <p className="mt-0.5 text-[10px] text-muted">
                          {key.name} · last used{" "}
                          {key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleString() : "never"}
                        </p>
                      </div>
                      <span className="status-line shrink-0">
                        <span className="lamp lamp-ok" />
                        Active
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            {/* Full address + example, read line by line */}
            <Card className="p-6">
              <div className="flex items-center gap-3 mb-6">
                <div className="space-y-0.5">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
                    Run a helper from another app
                  </h3>
                  <p className="text-[10px] text-muted">
                    Send a message and say which helper should answer; you get back the helper&apos;s clean answer only —
                    the file pieces behind it stay in your own test views.
                  </p>
                </div>
              </div>

              <p className="text-xs font-semibold text-foreground">The full address</p>
              <div className="mt-2 flex items-center gap-2 rounded border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-accent">
                  {fullAddress || "Loading the address…"}
                </code>
                <button
                  type="button"
                  disabled={!fullAddress}
                  onClick={() => copy(fullAddress, "full_address")}
                  aria-label="Copy the full address"
                  className="btn-copy"
                >
                  {copied === "full_address" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                </button>
              </div>
              <p className="mt-2 text-[10px] leading-relaxed text-muted">
                This is the real address of this site, right now — copy it whole. There is no
                separate “test” address: the same address works for tests and for real messages.
              </p>

              <p className="mt-5 text-xs font-semibold text-foreground">An example request, read line by line</p>
              <p className="mt-1 text-[11px] text-muted">
                This is what the other app actually sends. You do not need to type any of it — it is
                here so you can see what each part means.
              </p>
              {apiSnippet ? (
                <div className="relative mt-2 font-mono text-[11px] bg-[var(--surface-2)] border border-[var(--border)] rounded-[2px] p-4 text-muted leading-relaxed">
                  <pre className="overflow-x-auto pr-12">{apiSnippet}</pre>
                  <button
                    type="button"
                    onClick={() => copy(apiSnippet, "api_code")}
                    aria-label="Copy example request"
                    className="btn-copy absolute right-3.5 top-3.5"
                  >
                    {copied === "api_code" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                  </button>
                </div>
              ) : (
                <p className="mt-2 flex items-center gap-2 text-xs text-muted">
                  <Loader2 className="icon-sm animate-spin" />
                  Loading the example…
                </p>
              )}
              <ol className="mt-3 space-y-2 text-[11px] leading-relaxed text-muted list-decimal list-inside marker:font-bold marker:text-foreground">
                <li>
                  <code className="font-mono text-[10px] text-foreground">curl -X POST {origin || "…"} /api/execute</code>
                  {" — "}call the full address above, and send information (POST means “send”, as
                  opposed to just asking for something).
                </li>
                <li>
                  <code className="font-mono text-[10px] text-foreground">Authorization: Bearer sk_live_...</code>
                  {" — "}prove who you are. Replace <code className="font-mono text-[10px] text-foreground">sk_live_...</code> with
                  your own app password from Settings. Without it, the request is refused.
                </li>
                <li>
                  <code className="font-mono text-[10px] text-foreground">Content-Type: application/json</code>
                  {" — "}say the message is written as JSON — named values in curly brackets, like{" "}
                  <code className="font-mono text-[10px] text-foreground">{`{"agentId": "...", "input": "..."}`}</code>.
                </li>
                <li>
                  <code className="font-mono text-[10px] text-foreground">{"{"}&quot;agentId&quot;: &quot;...&quot;, &quot;input&quot;: &quot;Hello Agent&quot;{"}"}</code>
                  {" — "}the message itself: <code className="font-mono text-[10px] text-foreground">agentId</code> says
                  which agent should answer (the one you picked above), and{" "}
                  <code className="font-mono text-[10px] text-foreground">input</code> is what you are
                  asking it.
                </li>
              </ol>

              <p className="mt-3 text-[10px] leading-relaxed text-muted">
                Requests are limited to 20 per minute, and an app password can only reach your own helpers. See{" "}
                <Link href="/docs" className="text-accent underline underline-offset-2">
                  the docs
                </Link>{" "}
                for what comes back and what can go wrong.
              </p>
            </Card>

            {/* Send a test */}
            <Card className="p-6">
              <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
                Send a test
              </h3>
              <p className="mt-1 text-[11px] text-muted">
                Try the live agent from this page, before the other app ever talks to it. This runs
                the deployed agent — the same live copy the other app will reach — never an
                unfinished draft.
              </p>
              {!selectedAgent ? (
                <p className="mt-3 text-xs text-muted">Pick an agent above to send a test.</p>
              ) : !isLive ? (
                <p className="mt-3 text-xs text-muted">
                  {selectedAgent.name} is not live yet, so there is nothing deployed to test. Deploy
                  it from the Agent Builder first, then send the test again.
                </p>
              ) : (
                <>
                  <label htmlFor="deploy-test-input" className="mt-4 block text-xs font-semibold text-foreground">
                    Message to send to {selectedAgent.name}
                  </label>
                  <input
                    id="deploy-test-input"
                    type="text"
                    value={testInput}
                    onChange={(event) => setTestInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") sendTest();
                    }}
                    className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
                  />
                  <div className="mt-3">
                    <Button size="sm" onClick={sendTest} disabled={testSending || !testInput.trim()}>
                      {testSending ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : <Send className="icon-xs mr-1.5" />}
                      {testSending ? "Sending…" : "Send a test"}
                    </Button>
                  </div>
                  {testError && (
                    <div className="notice notice-danger mt-3" role="alert">
                      {testError}
                    </div>
                  )}
                  {testAnswer !== null && (
                    <div className="mt-3 rounded border border-[var(--border)] bg-[var(--surface-2)] p-4">
                      <p className="text-xs font-semibold text-foreground">The agent answered:</p>
                      <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-muted">{testAnswer}</p>
                    </div>
                  )}
                </>
              )}
            </Card>
          </div>

          {/* Real status */}
          <div className="space-y-6">
            <Card className="p-5 space-y-4">
              <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--text)]">Your setup</h4>
              <div className="border-t border-[var(--border)] w-full" />
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">Agents</span>
                <span className="font-semibold text-foreground">{agents.length}</span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">Active agents</span>
                <span className="font-semibold text-foreground">{activeAgents}</span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">App passwords</span>
                <span className="font-semibold text-foreground">{keys.length}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="shrink-0 text-muted">Address</span>
                <span className="font-mono text-[10px] text-accent truncate max-w-[160px]" title={fullAddress}>
                  {fullAddress || "Loading…"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="shrink-0 text-muted">Form link</span>
                <span className="font-mono text-[10px] text-accent truncate max-w-[160px]" title={formUrl}>
                  {!selectedAgentId ? "Pick an agent first" : formInfo === undefined ? "Checking…" : formInfo === "error" ? "Could not check" : formInfo === null ? "No form yet" : formUrl || "Loading…"}
                </span>
              </div>
            </Card>

            <Card className="p-5 space-y-3.5 text-xs text-muted leading-relaxed">
              <h5 className="font-bold text-[var(--text)]">
                Abuse protection
              </h5>
              <p>
                Every request has a limit per caller, wrong passwords are counted separately, and an app password
                can only reach the helpers in your account — never anyone else&apos;s.
              </p>
            </Card>

            <Card className="p-5 space-y-3.5 text-xs text-muted leading-relaxed">
              <h5 className="font-bold text-[var(--text)]">
                Wiring an API from inside an agent?
              </h5>
              <p>
                That is the other direction — your agent calling another app, step by step, with a
                button to test the call. It lives on the{" "}
                <Link href="/dashboard/credentials" className="text-accent underline underline-offset-2">
                  Credentials page
                </Link>
                , where your saved logins for other apps are kept.
              </p>
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}

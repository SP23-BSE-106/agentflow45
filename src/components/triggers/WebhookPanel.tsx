"use client";

import * as React from "react";
import { Copy, Loader2, Play, Radio, Send } from "lucide-react";
import { COPY_ERROR_MESSAGE, useCopyToClipboard } from "@/lib/clipboard";

/**
 * Webhook panel for one agent (T2).
 *
 * A webhook is an address another app can send a message to, and every
 * message sent to it starts this agent. The panel shows the two addresses:
 *
 *   - Test address — only works while "Listen for a test" is on. It is
 *     for trying things out from here.
 *   - Live address — the one to paste into another app (an automation
 *     tool, WhatsApp Business, or any app that can send a web message).
 *     It only works while the agent is active.
 *
 * Security: the live address carries a secret token
 * (`?token=…`), and the token is never shown here without it. The full
 * live address is fetched from the owner-only
 * `GET /api/agents/:id/webhook-url` endpoint only when you press "Show live
 * address", and only you — the signed-in owner — can fetch it. Anyone with
 * the full address can start this agent, so keep it like a password.
 * The token is never written to the console or to any log anywhere here.
 */
export function WebhookPanel({
  agentId,
  agentName,
  agentStatus,
  webhookLastReceivedAt,
  webhookLastReceivedSummary,
}: {
  agentId: string;
  agentName: string;
  agentStatus?: string;
  /** Written by the webhook route when a message arrives; absent = no message yet. */
  webhookLastReceivedAt?: string | Date | null;
  webhookLastReceivedSummary?: string | null;
}) {
  const [listening, setListening] = React.useState(false);
  const [testUrl, setTestUrl] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const { copied, copy: copyText } = useCopyToClipboard();

  // A refused copy surfaces through the panel's own error line — set at
  // the copy call site (an event handler), never synced through an
  // effect (react-hooks/set-state-in-effect).
  const [sending, setSending] = React.useState(false);
  const [sendResult, setSendResult] = React.useState<string | null>(null);
  const [liveUrl, setLiveUrl] = React.useState<string | null>(null);
  const [liveLoading, setLiveLoading] = React.useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const productionPath = `/api/webhooks/${agentId}/production?token=••••••••`;

  const handleListen = async () => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await fetch(`/api/webhooks/${agentId}/test/register`, {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not start listening.");
      // The reply carries the full test address, secret token included —
      // shown only to the owner who just asked for it.
      setTestUrl(typeof data.url === "string" ? data.url : `${origin}/api/webhooks/${agentId}/test`);
      setListening(true);
      setMessage("Listening for a test message. Send one from the step below, or from another app.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start listening.");
    } finally {
      setBusy(false);
    }
  };

  const handleStopListening = async () => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await fetch(`/api/webhooks/${agentId}/test/register`, {
        method: "DELETE",
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not stop listening.");
      setListening(false);
      setTestUrl(null);
      setSendResult(null);
      setMessage("Stopped listening. Test messages will no longer reach this agent.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not stop listening.");
    } finally {
      setBusy(false);
    }
  };

  const handleShowLive = async () => {
    setLiveLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${agentId}/webhook-url`, {
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not show the live address.");
      // The reply carries the full live address, secret token included —
      // shown only to the owner who just asked for it.
      if (typeof data.url !== "string" || !data.url) {
        throw new Error("Could not show the live address.");
      }
      setLiveUrl(data.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not show the live address.");
    } finally {
      setLiveLoading(false);
    }
  };

  const handleSendTest = async () => {
    if (!testUrl) return;
    setSending(true);
    setSendResult(null);
    setError(null);
    try {
      const res = await fetch(testUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: `Hello from AgentFlow — this is a test message for ${agentName}.`,
          source: "AgentFlow test button",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error(
            "Nobody is listening for a test message right now. Press “Listen for a test” first, then send again.",
          );
        }
        throw new Error(data.error || "The test message did not go through.");
      }
      const output =
        typeof data.output === "string" && data.output.trim() ? data.output.slice(0, 500) : "";
      setSendResult(
        output
          ? `It worked — the agent ran and answered: ${output}`
          : "It worked — the agent ran. Check the run history for the full answer.",
      );
    } catch (err) {
      setSendResult(null);
      setError(err instanceof Error ? err.message : "The test message did not go through.");
    } finally {
      setSending(false);
    }
  };

  const lastReceived =
    webhookLastReceivedAt && webhookLastReceivedSummary
      ? `Last message received: ${new Date(webhookLastReceivedAt).toLocaleString("en-GB", {
          day: "numeric",
          month: "long",
          hour: "numeric",
          minute: "2-digit",
        })} — ${webhookLastReceivedSummary}`
      : webhookLastReceivedAt
        ? `Last message received: ${new Date(webhookLastReceivedAt).toLocaleString("en-GB", {
            day: "numeric",
            month: "long",
            hour: "numeric",
            minute: "2-digit",
          })}`
        : null;

  return (
    <div id="webhook" className="space-y-2">
      <h4 className="text-xs font-semibold text-[var(--text)] flex items-center gap-1.5">
        <Radio className="h-3.5 w-3.5 text-[var(--accent)]" />
        Webhook — let another app start this agent
      </h4>
      <p className="text-[11px] text-[var(--muted)]">
        A webhook is an address you give to another app. Whenever that app
        sends a message to the address, this agent runs with that message as
        its input. For example, paste the live address into an automation
        tool, WhatsApp Business, or any app that can send a web message, and every message
        it sends will start {agentName}.
      </p>

      {message && (
        <p className="text-xs text-[var(--text)]" role="status">{message}</p>
      )}
      {error && (
        <p className="text-xs text-[var(--danger)]" role="alert">{error}</p>
      )}

      {/* Test address */}
      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold text-[var(--text)]">Test address — for trying it out</p>
        <p className="text-[11px] text-[var(--muted)]">
          Only works while you are listening (step 1 below). Use it to check
          that a message reaches the agent before you give the live address
          to another app.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {testUrl ? (
            <>
              <code className="text-[11px] break-all text-[var(--text)]">
                {testUrl}
              </code>
              <button
                onClick={async () => {
                  const ok = await copyText(testUrl, "test");
                  if (!ok) setError(COPY_ERROR_MESSAGE);
                }}
                className="btn btn-ghost"
                aria-label="Copy test address"
              >
                <Copy className="icon-xs mr-1" />
                {copied === "test" ? "Copied" : "Copy"}
              </button>
            </>
          ) : (
            <p className="text-[11px] text-[var(--muted)]">
              Press “Listen for a test” below — the test address appears here,
              with its copy button. (The address alone, without the secret
              that comes with it, would not work, so it is not shown yet.)
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!listening ? (
            <button onClick={handleListen} disabled={busy} className="btn btn-secondary">
              {busy ? <Loader2 className="icon-xs animate-spin" /> : <Play className="icon-xs mr-1" />}
              1. Listen for a test
            </button>
          ) : (
            <button onClick={handleStopListening} disabled={busy} className="btn btn-secondary">
              {busy ? <Loader2 className="icon-xs animate-spin" /> : null}
              Stop listening
            </button>
          )}
          <button
            onClick={handleSendTest}
            disabled={!listening || sending}
            className="btn btn-secondary"
            title={listening ? undefined : "Press “Listen for a test” first"}
          >
            {sending ? <Loader2 className="icon-xs animate-spin" /> : <Send className="icon-xs mr-1" />}
            2. Send a test message
          </button>
        </div>
        {sendResult && (
          <p className="text-[11px] text-[var(--text)]" role="status">{sendResult}</p>
        )}
      </div>

      {/* Live address */}
      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold text-[var(--text)]">Live address — for other apps to use</p>
        <p className="text-[11px] text-[var(--muted)]">
          This is the address to paste into an automation tool, WhatsApp Business, or
          another app. It only works while the agent is active
          {agentStatus === "active" ? " — this agent is active." : " — this agent is not active yet, so messages sent now will be refused."}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {liveUrl ? (
            <>
              <code className="text-[11px] break-all text-[var(--text)]">{liveUrl}</code>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyText(liveUrl, "live");
                  if (!ok) setError(COPY_ERROR_MESSAGE);
                }}
                className="btn-ghost"
                aria-label="Copy live address"
              >
                <Copy className="icon-xs mr-1" />
                {copied === "live" ? "Copied" : "Copy"}
              </button>
            </>
          ) : (
            <>
              <code className="text-[11px] break-all text-[var(--muted)]">
                {origin}
                {productionPath}
              </code>
              <button
                type="button"
                onClick={handleShowLive}
                disabled={liveLoading}
                className="btn-ghost"
              >
                {liveLoading ? "Showing…" : "Show live address"}
              </button>
            </>
          )}
        </div>
        <p className="text-[11px] text-[var(--muted)]">
          The full live address includes its secret token. Anyone with it can
          start this agent, so keep it like a password and only paste it into
          apps you trust. The address above is masked until you press
          &quot;Show live address&quot;.
        </p>
      </div>

      {lastReceived && (
        <p className="text-[11px] text-[var(--text)]" role="status">{lastReceived}</p>
      )}
    </div>
  );
}

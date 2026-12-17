"use client";

import * as React from "react";
import { PublicLayout } from "@/components/layout/PublicLayout";
import { ArrowLeftRight, BookOpen, Check, Copy, KeyRound, Layers, Play, Rocket, TriangleAlert } from "lucide-react";
import { useBrowserOrigin } from "@/lib/useBrowserOrigin";
import { useCopyToClipboard } from "@/lib/clipboard";

const ERROR_ROWS = [
  { code: "400 Bad Request", detail: "Missing or malformed fields — `input` and `agentId` are required." },
  { code: "401 Unauthorized", detail: "Missing, empty or unknown API key, or an expired session cookie." },
  { code: "404 Not Found", detail: "The agent id does not exist, or it belongs to another workspace." },
  { code: "429 Too Many Requests", detail: "More than 20 requests in a minute; wait and retry." },
  { code: "502 Bad Gateway", detail: "No inference provider accepted the request. Nothing was executed." },
];

/**
 * Documents only endpoints that exist in this repository. Snippets are built
 * from the running origin so the examples a reader copies are the requests
 * that actually work against their deployment.
 */
export default function DocsPage() {
  const { copied, copy, error: copyError } = useCopyToClipboard();
  const origin = useBrowserOrigin();

  const endpointUrl = `${origin}/api/execute`;

  const curlSnippet = `curl -X POST ${endpointUrl} \\
  -H "Authorization: Bearer sk_live_your_key_here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "agentId": "665f0c1e8b3f2a0012345678",
    "input": "What is the Pro plan price?"
  }'`;

  const responseSnippet = `{
  "executed": true,
  "agentId": "665f0c1e8b3f2a0012345678",
  "agentName": "Support Triage Agent",
  "output": "Pro costs $19 for 30 days of access as a one-time Stripe payment.",
  "model": "openai/gpt-4o",
  "provider": "OpenRouter (GPT-4o)",
  "executedAt": "2026-09-30T12:04:11.208Z"
}`;

  const inputSnippet = `{
  "agentId": "665f0c1e8b3f2a0012345678",
  "input": "What is the Pro plan price for billing?",
  "topK": 3
}`;

  const errorSnippet = `{
  "error": "Invalid API key."
}`;

  const codeBlock =
    "relative rounded-[2px] border border-[var(--border)] bg-[var(--surface-2)] p-4 font-mono text-[11px] leading-relaxed text-[var(--muted)]";
  const copyButton =
    "btn-copy absolute right-3 top-3";

  return (
    <PublicLayout>
      <div className="mx-auto max-w-[1120px] px-4 py-12 font-sans text-[var(--text)] sm:px-6">
        {copyError && <p className="notice notice-danger mb-6" role="alert">{copyError}</p>}
        <div className="flex flex-col gap-12 lg:flex-row">
          {/* Left Docs Navigation */}
          <aside className="w-full shrink-0 space-y-6 lg:w-60">
            <nav className="space-y-1" aria-label="Getting started">
              <h2 className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Getting Started</h2>
              <ul className="list-none space-y-2 p-0 text-xs">
                <li>
                  <a href="#overview" className="inline-flex items-center gap-2 font-semibold">
                    <BookOpen className="icon-xs text-[var(--accent)]" aria-hidden />
                    Overview
                  </a>
                </li>
                <li>
                  <a href="#first-trigger" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <Rocket className="icon-xs text-[var(--accent)]" aria-hidden />
                    Your first trigger, in 5 steps
                  </a>
                </li>
                <li>
                  <a href="#auth" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <KeyRound className="icon-xs text-[var(--accent)]" aria-hidden />
                    Authentication
                  </a>
                </li>
                <li>
                  <a href="#quickstart" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <Rocket className="icon-xs text-[var(--accent)]" aria-hidden />
                    Quickstart Guide
                  </a>
                </li>
                <li>
                  <a href="#core-concepts" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <Layers className="icon-xs text-[var(--accent)]" aria-hidden />
                    Core Concepts
                  </a>
                </li>
              </ul>
            </nav>

            <nav className="space-y-1" aria-label="API reference">
              <h2 className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">API Reference</h2>
              <ul className="list-none space-y-2 p-0 text-xs">
                <li>
                  <a href="#trigger" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <Play className="icon-xs text-[var(--accent)]" aria-hidden />
                    Run an Agent
                  </a>
                </li>
                <li>
                  <a href="#examples" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <ArrowLeftRight className="icon-xs text-[var(--accent)]" aria-hidden />
                    Request/Response Examples
                  </a>
                </li>
                <li>
                  <a href="#errors" className="inline-flex items-center gap-2 text-[var(--muted)] hover:text-[var(--text)]">
                    <TriangleAlert className="icon-xs text-[var(--accent)]" aria-hidden />
                    Errors &amp; Limits
                  </a>
                </li>
              </ul>
            </nav>
          </aside>

          {/* Center Docs Content */}
          <div className="min-w-0 flex-1 space-y-12">
            {/* Overview */}
            <div id="overview" className="space-y-3 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h1 className="text-3xl font-semibold tracking-[-0.015em] sm:text-4xl">AgentFlow API Docs</h1>
              <p className="max-w-3xl text-sm leading-relaxed text-[var(--muted)]">
                This page is for people connecting another app to AgentFlow. Send a message to one of your agents
                and get back an answer — plus the pieces of your files it used to answer. Each request is signed
                with a Workspace API key (a secret code that proves the request is yours) and the answer comes
                back as JSON (a standard format apps can read).
              </p>
              <p className="max-w-3xl text-sm leading-relaxed text-[var(--muted)]">
                No account is needed to try AgentFlow itself: describe what you want, the AI builds the steps,
                edit them on the canvas, and test them in the sandbox — your work lives in your own browser.
                What still needs an account is saving an agent to an account, uploading your files and
                chatting with them, app passwords and keys, and payments. The API key flow on this
                page is one of those account parts: create an account, then make an app password
                under Settings.
              </p>

              <dl className="grid grid-cols-1 gap-x-6 pt-6 md:grid-cols-3">
                <div className="border-t border-[var(--border)] py-4">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Endpoint</dt>
                  <dd className="mt-1 break-all font-mono text-sm">POST /api/execute</dd>
                </div>
                <div className="border-t border-[var(--border)] py-4">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Auth</dt>
                  <dd className="mt-1 font-mono text-sm">Bearer {"<API_KEY>"}</dd>
                </div>
                <div className="border-t border-[var(--border)] py-4">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Response</dt>
                  <dd className="mt-1 font-mono text-sm">JSON (clean answer only)</dd>
                </div>
              </dl>
            </div>

            {/* Your first trigger — the non-technical guide. No code
                here: everything below is done by clicking in the app.
                The developer API reference further down stays as-is. */}
            <div id="first-trigger" className="space-y-4 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h2 className="text-xl font-semibold">Your first trigger, in 5 steps</h2>
              <p className="max-w-3xl text-xs leading-relaxed text-[var(--muted)]">
                A trigger is simply what starts your agent running. No code is
                needed — every step below is done by clicking in the app.
              </p>
              <ol className="max-w-3xl list-none space-y-3 p-0 text-xs leading-relaxed text-[var(--muted)]">
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--accent)]">1. </span>
                  <span className="font-semibold text-[var(--text)]">Make an agent. </span>
                  On the <a href="/dashboard/agents/create" className="font-semibold text-[var(--accent)]">Make an agent</a> page,
                  describe what you want it to do in plain words, check the steps it builds, and save it.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--accent)]">2. </span>
                  <span className="font-semibold text-[var(--text)]">Pick what starts it. </span>
                  Open the agent and choose its starting step: run it yourself whenever you press Run; run it
                  on a timetable, such as every morning at 9; run it when someone fills in a form; or run it
                  when another app sends it a message.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--accent)]">3. </span>
                  <span className="font-semibold text-[var(--text)]">Set it up by clicking. </span>
                  Fill in the choices on the screen — pick days and times from lists, or copy the web address
                  the page shows you into the other app. Nothing to type in code.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--accent)]">4. </span>
                  <span className="font-semibold text-[var(--text)]">Send a test. </span>
                  Try it once yourself — press Run, fill in the form, or send a test message — and check the
                  answer looks right before anyone else uses it.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--accent)]">5. </span>
                  <span className="font-semibold text-[var(--text)]">Watch it run. </span>
                  After it runs, check the Runs count on your <a href="/dashboard" className="font-semibold text-[var(--accent)]">home page</a> to
                  see how many runs worked and how many didn&apos;t.
                </li>
              </ol>
              <p className="max-w-3xl text-xs leading-relaxed text-[var(--muted)]">
                The rest of this page is the developer reference for connecting another app with code — you
                do not need it to use triggers.
              </p>
            </div>

            {/* Authentication */}
            <div id="auth" className="space-y-4 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h2 className="text-xl font-semibold">Authentication</h2>
              <p className="max-w-3xl text-xs leading-relaxed text-[var(--muted)]">
                Include a Workspace API key in the <span className="font-semibold text-[var(--accent)]">Authorization</span>{" "}
                header of your request — that is how the app knows the request is yours. Create one from the
                dashboard under Settings; you need an account for this, and the key flow is not part of the
                no-account loop. The full key is shown exactly once, so copy it then; only a scrambled
                copy (its SHA-256 hash) is stored.
              </p>

              <div className={codeBlock}>
                <pre className="overflow-x-auto pr-12">Authorization: Bearer {'<API_KEY>'}</pre>
                <button
                  type="button"
                  aria-label="Copy authorization header example"
                  onClick={() => copy("Authorization: Bearer <API_KEY>", "auth")}
                  className={copyButton}
                >
                  {copied === "auth" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                </button>
              </div>

              <p className="max-w-3xl text-xs leading-relaxed text-[var(--muted)]">
                If the key is missing, empty or unknown the API returns a{" "}
                <span className="font-semibold text-[var(--accent)]">401</span> (not allowed). If you are already
                signed in on the dashboard, that session is also accepted — that is how the Make it live page
                previews requests.
              </p>
            </div>

            {/* Quickstart */}
            <div id="quickstart" className="space-y-4 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h2 className="text-xl font-semibold">Quickstart: Run an Agent</h2>
              <p className="max-w-3xl text-xs leading-relaxed text-[var(--muted)]">
                Send (POST) an <span className="font-semibold text-[var(--accent)]">agentId</span> (which agent should
                answer) and your <span className="font-semibold text-[var(--accent)]">input</span> (your message). The
                agent is looked up for the key&apos;s own workspace — an id from another account returns 404 (not found).
              </p>

              <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
                <div className="space-y-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Shell curl request</span>
                  <div className={codeBlock}>
                    <pre className="overflow-x-auto pr-12">{curlSnippet}</pre>
                    <button
                      type="button"
                      aria-label="Copy curl example"
                      onClick={() => copy(curlSnippet, "curl")}
                      className={copyButton}
                    >
                      {copied === "curl" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">JSON response payload</span>
                  <div className={codeBlock}>
                    <pre className="overflow-x-auto pr-12">{responseSnippet}</pre>
                    <button
                      type="button"
                      aria-label="Copy response example"
                      onClick={() => copy(responseSnippet, "resp")}
                      className={copyButton}
                    >
                      {copied === "resp" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Core Concepts */}
            <div id="core-concepts" className="space-y-4 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h2 className="text-xl font-semibold">Core Concepts</h2>
              <ul className="max-w-3xl list-none space-y-3 p-0 text-xs leading-relaxed text-[var(--muted)]">
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--text)]">Agents</span>: a saved helper with its instructions,
                  AI provider and your files. Every run targets exactly one agent id.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--text)]">Your files</span>: documents you upload, split into
                  short pieces and searched by meaning, so the agent answers from your files.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--text)]">Sources</span>: the pieces of your files an answer
                  came from. You see them only in your own test views (the sandbox); answers sent to other
                  apps or people carry the clean answer only, never your file pieces.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--text)]">Connected agents</span>: add an
                  &ldquo;Ask another agent&rdquo; step inside one agent and pick another of your agents.
                  The first agent answers from its own documents first; only when they do not cover the
                  question does it ask the connected agent, which answers from its own documents, and
                  the first agent replies with one complete answer. In your sandbox you can see which
                  agent was asked and what it answered; deployed answers stay clean, with no sources.
                </li>
                <li className="border-t border-[var(--border)] pt-3">
                  <span className="font-semibold text-[var(--text)]">An agent&apos;s steps</span>: the steps you drew on the canvas,
                  joined by lines — 118 kinds of step to pick from, including connections to 100 apps. It is what you edit;
                  without an account it is saved in your browser, and saving it to an account needs a login.
                  Running it executes those steps and returns the answer with a step-by-step record.
                </li>
              </ul>
            </div>

            {/* Trigger endpoint details */}
            <div id="trigger" className="space-y-4 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h2 className="text-xl font-semibold">Run an Agent</h2>
              <div className="border-t border-b border-[var(--border)] py-4">
                <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
                  <div>
                    <div className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">POST</div>
                    <div className="font-mono text-sm">/api/execute</div>
                  </div>
                  <div className="max-w-xl text-xs leading-relaxed text-[var(--muted)]">
                    Runs one question: finds the closest pieces of your files, then answers using them and the
                    agent&apos;s instructions. Returns a 502 error rather than a made-up answer if no AI provider responds.
                  </div>
                </div>
              </div>
            </div>

            {/* Request/Response Examples */}
            <div id="examples" className="space-y-4 border-b border-[var(--border)] pb-8 scroll-mt-24">
              <h2 className="text-xl font-semibold">Request/Response Examples</h2>
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
                <div className="space-y-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Request body</span>
                  <div className={codeBlock}>
                    <pre className="overflow-x-auto pr-12">{inputSnippet}</pre>
                    <button
                      type="button"
                      aria-label="Copy request body example"
                      onClick={() => copy(inputSnippet, "req")}
                      className={copyButton}
                    >
                      {copied === "req" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                    </button>
                  </div>
                  <p className="text-[11px] text-[var(--muted)]">
                    <span className="font-semibold text-[var(--text)]">topK</span> (default 3) sets how many pieces of
                    your files are looked up for the answer.
                  </p>
                </div>

                <div className="space-y-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--muted)]">Error payload</span>
                  <div className={codeBlock}>
                    <pre className="overflow-x-auto pr-12">{errorSnippet}</pre>
                    <button
                      type="button"
                      aria-label="Copy error payload example"
                      onClick={() => copy(errorSnippet, "err")}
                      className={copyButton}
                    >
                      {copied === "err" ? <Check className="icon-xs" /> : <Copy className="icon-xs" />}
                    </button>
                  </div>
                  <p className="text-[11px] text-[var(--muted)]">
                    When something goes wrong you always get an <span className="font-mono">error</span> message and a
                    status code that is not 2xx (not a success code).
                  </p>
                </div>
              </div>
            </div>

            {/* Errors & Limits */}
            <div id="errors" className="space-y-4 scroll-mt-24">
              <h2 className="text-xl font-semibold">Errors &amp; Limits</h2>

              <div className="overflow-x-auto">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th>Error</th>
                      <th>Meaning</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ERROR_ROWS.map((row) => (
                      <tr key={row.code}>
                        <td className="whitespace-nowrap font-mono text-xs font-semibold">{row.code}</td>
                        <td className="text-xs text-[var(--muted)]">{row.detail}</td>
                      </tr>
                    ))}
                    <tr>
                      <td className="whitespace-nowrap font-mono text-xs font-semibold">Workspace isolation</td>
                      <td className="text-xs text-[var(--muted)]">
                        Keys are scoped to their owner. Agents, documents and keys from other accounts are never visible,
                        even with a valid key.
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </PublicLayout>
  );
}

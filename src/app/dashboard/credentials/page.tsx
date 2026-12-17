"use client";

import * as React from "react";
import Link from "next/link";
import { Key, Loader2, Plus, Send, Trash2 } from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { CREDENTIAL_TYPES } from "@/lib/credentials/types";
import { providerDisplayName } from "@/lib/credentials/providerMap";

type CredentialRow = {
  id: string;
  type: string;
  name: string;
  providerId?: string;
  detached?: boolean;
  testedAt?: string;
};

const TYPE_ORDER = ["httpBasicAuth", "httpHeaderAuth", "oAuth2Api"] as const;

/** Plain-words help for each saved-login field, so nobody has to guess. */
const FIELD_HINTS: Record<string, string> = {
  username: "The username the other app gave you.",
  password: "The password or secret the other app gave you. Stored scrambled — it is never shown again.",
  name: "The name of the header, for example X-API-Key.",
  value: "The secret value that goes with that header name. Stored scrambled — it is never shown again.",
  clientId: "The ID the other app gave your connection.",
  clientSecret: "The secret that goes with that ID. Stored scrambled — it is never shown again.",
  accessToken: "The token that lets AgentFlow act for you, if the other app gave you one.",
  tokenUrl: "The address where new tokens are fetched, if the other app gave you one.",
  baseUrl: "The other app's main address, for example https://api.example.com. Public https only — private or local-network addresses are blocked.",
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/**
 * Credentials — saved logins for other apps, managed by clicking.
 *
 * A credential is a saved login for one outside app (a username + password,
 * or a secret key). The HTTP Request step in the Agent Builder picks one
 * by name, so the secret itself is never typed into a workflow. Secrets are
 * stored scrambled and are never sent back to this page after saving — the
 * list below shows names only, and deleting one removes it for good.
 *
 * This page also holds the T6 API-wiring guide and the "Test this call"
 * button, which runs one request through POST /api/nodes/http-test and
 * shows the answer in plain words. That route never returns a secret: it
 * scrubs every saved value out of the answer before replying.
 */
export default function CredentialsPage() {
  const [credentials, setCredentials] = React.useState<CredentialRow[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [savedNote, setSavedNote] = React.useState<string | null>(null);

  const [newName, setNewName] = React.useState("");
  const [newType, setNewType] = React.useState<string>("httpBasicAuth");
  const [newFields, setNewFields] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);

  const [testMethod, setTestMethod] = React.useState<string>("GET");
  const [testUrl, setTestUrl] = React.useState("");
  const [testCredentialId, setTestCredentialId] = React.useState("");
  const [testBody, setTestBody] = React.useState("");
  const [testSending, setTestSending] = React.useState(false);
  const [testResult, setTestResult] = React.useState<{ status: number; statusText: string; answer: string } | null>(null);
  const [testError, setTestError] = React.useState<string | null>(null);

  // The list is loaded when the page mounts. The fetch lives in an async
  // continuation so no setState runs synchronously in the effect body
  // (react-hooks rule — the same convention as the agents page).
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/credentials", { credentials: "include" });
        if (res.status === 401) throw new Error("Your session has expired. Please log in again.");
        if (!res.ok) throw new Error("Saved logins could not be loaded.");
        const data = await res.json();
        if (!cancelled) setCredentials(Array.isArray(data?.credentials) ? data.credentials : []);
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Saved logins could not be loaded.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const typeDefinition = CREDENTIAL_TYPES[newType];
  const testCredential = credentials.find((c) => c.id === testCredentialId) ?? null;

  const saveCredential = async () => {
    setFormError(null);
    setSavedNote(null);
    const name = newName.trim();
    if (!name) {
      setFormError("Give the login a name first, for example “Weather app”.");
      return;
    }
    if (!typeDefinition) {
      setFormError("Pick what kind of login this is.");
      return;
    }
    const fields: Record<string, string> = {};
    for (const field of typeDefinition.properties) {
      const raw = newFields[field.name] ?? "";
      // Secrets are stored exactly as typed — trimming silently changed
      // passwords with leading/trailing spaces. Plain fields still trim.
      const value = field.secret ? raw : raw.trim();
      if (field.required && !value.trim()) {
        setFormError(`Fill in “${field.displayName}” — it is required for this kind of login.`);
        return;
      }
      if (value) fields[field.name] = value;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/credentials", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: newType, name, fields }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The login could not be saved. Please try again.",
        );
        return;
      }
      setNewName("");
      setNewFields({});
      setSavedNote(
        typeof data?.note === "string" && data.note
          ? `“${name}” is saved. ${data.note}`
          : `“${name}” is saved but not tested yet. The secret is stored scrambled and will never be shown again — not here, not anywhere.`,
      );
      // The create response carries id/type/name only — never a secret —
      // so the new row can join the list without a refetch.
      if (typeof data?.id === "string") {
        setCredentials((prev) => [
          ...prev.filter((c) => c.id !== data.id),
          { id: data.id, type: newType, name },
        ]);
      }
    } catch {
      setFormError("The login could not be saved. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const deleteCredential = async (credential: CredentialRow) => {
    const warning = credential.providerId
      ? `Delete “${credential.name}”? This disconnects ${providerDisplayName(credential.providerId)} — its steps will stop working — and the key may still be live at ${providerDisplayName(credential.providerId)} because deleting here does not revoke it there.`
      : credential.type === "googleOAuth2"
        ? `Delete “${credential.name}”? This disconnects every Google app, and the key may still be live at Google because deleting here does not revoke it there.`
        : `Delete the saved login “${credential.name}”? Any step using it will stop working until you save a new one.`;
    if (!window.confirm(warning)) {
      return;
    }
    setDeletingId(credential.id);
    setSavedNote(null);
    try {
      const res = await fetch(`/api/credentials/${credential.id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        setError("That login could not be deleted. Please try again.");
        return;
      }
      setCredentials((prev) => prev.filter((c) => c.id !== credential.id));
      if (testCredentialId === credential.id) setTestCredentialId("");
    } catch {
      setError("That login could not be deleted. Please try again.");
    } finally {
      setDeletingId(null);
    }
  };

  const sendTestCall = async () => {
    setTestError(null);
    setTestResult(null);
    const url = testUrl.trim();
    if (!url) {
      setTestError("Enter the full web address to test first, starting with https://.");
      return;
    }
    if (testMethod === "GET" && testBody.trim()) {
      setTestError("GET only fetches — it sends nothing. Use POST to send information.");
      return;
    }
    setTestSending(true);
    try {
      const res = await fetch("/api/nodes/http-test", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: testMethod,
          url,
          body: testBody,
          credentialId: testCredentialId || undefined,
          credentialType: testCredential?.type || undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setTestError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The call could not be made. Please try again.",
        );
        return;
      }
      setTestResult({
        status: typeof data?.status === "number" ? data.status : 0,
        statusText: typeof data?.statusText === "string" ? data.statusText : "",
        answer: typeof data?.answer === "string" ? data.answer : "",
      });
    } catch {
      setTestError("The call could not be made. Please try again.");
    } finally {
      setTestSending(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8 select-none text-left">
        <div className="space-y-1">
          <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
            <Key className="icon-lg text-[var(--accent)]" />
            Saved logins for other apps
          </h2>
          <p className="text-xs text-muted">
            When one of your agents needs to talk to another app — a weather service, your shop,
            a spreadsheet — the login lives here. You save it once by clicking, and the agent&apos;s
            steps pick it by name. Secrets are stored scrambled and are never shown again after
            saving. To connect an app step by step, with the key tested before it is saved, use
            the{" "}
            <Link href="/dashboard/integrations" className="text-accent underline underline-offset-2">
              app catalog
            </Link>
            .
          </p>
        </div>

        {error && <div className="notice notice-danger" role="alert">{error}</div>}
        {savedNote && <div className="notice" role="status">{savedNote}</div>}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
          <div className="lg:col-span-2 space-y-6">
            {/* Saved logins */}
            <Card className="p-6">
              <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">Your saved logins</h3>
              <p className="mt-1 text-[10px] text-muted">
                Names only — the secrets themselves are never displayed, not even to you.
              </p>
              {loading ? (
                <div className="mt-4 flex items-center gap-2 px-4 py-3 text-xs text-muted">
                  <Loader2 className="icon-sm animate-spin" />
                  Loading saved logins…
                </div>
              ) : credentials.length === 0 ? (
                <p className="mt-4 border-y border-[var(--border)] px-4 py-5 text-center text-xs text-muted">
                  {error ? "Your saved logins could not be loaded — refresh the page to try again." : "No saved logins yet. Save your first one below."}
                </p>
              ) : (
                <div className="mt-4 border-t border-[var(--border)]">
                  {credentials.map((credential) => (
                    <div key={credential.id} className="ruled-row flex items-center justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-foreground">{credential.name}</p>
                        <p className="mt-0.5 text-[10px] text-muted">
                          {CREDENTIAL_TYPES[credential.type]?.displayName ?? credential.type}
                          {credential.providerId
                            ? ` — ${credential.detached ? "disconnected from" : "connected to"} ${providerDisplayName(credential.providerId)}`
                            : credential.detached
                              ? " — disconnected"
                              : ""}
                          {credential.testedAt ? " — tested" : " — not tested"}
                        </p>
                      </div>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={deletingId === credential.id}
                        onClick={() => deleteCredential(credential)}
                      >
                        <Trash2 className="icon-xs mr-1.5" />
                        {deletingId === credential.id ? "Deleting…" : "Delete"}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            {/* Add a login */}
            <Card className="p-6">
              <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">Save a new login</h3>
              <p className="mt-1 text-[10px] text-muted">
                Step 1 of connecting an outside app: save its login here first. The next steps are
                in the guide below.
              </p>
              <label htmlFor="cred-name" className="mt-4 block text-xs font-semibold text-foreground">
                Name for this login
              </label>
              <input
                id="cred-name"
                type="text"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="For example: Weather app"
                className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
              />
              <label htmlFor="cred-type" className="mt-4 block text-xs font-semibold text-foreground">
                What kind of login is it?
              </label>
              <select
                id="cred-type"
                value={newType}
                onChange={(event) => {
                  setNewType(event.target.value);
                  setNewFields({});
                }}
                className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
              >
                {TYPE_ORDER.map((type) => (
                  <option key={type} value={type}>
                    {CREDENTIAL_TYPES[type].displayName}
                    {type === "httpBasicAuth" ? " — a username and password" : ""}
                    {type === "httpHeaderAuth" ? " — a secret key sent in a header" : ""}
                    {type === "oAuth2Api" ? " — a login for apps that use OAuth2" : ""}
                  </option>
                ))}
              </select>
              {typeDefinition && (
                <div className="mt-4 space-y-4">
                  {typeDefinition.properties.map((field) => (
                    <div key={field.name}>
                      <label htmlFor={`cred-field-${field.name}`} className="block text-xs font-semibold text-foreground">
                        {field.displayName}
                        {field.required ? " (required)" : " (optional)"}
                      </label>
                      <input
                        id={`cred-field-${field.name}`}
                        type={field.type === "password" ? "password" : "text"}
                        autoComplete="off"
                        value={newFields[field.name] ?? ""}
                        onChange={(event) =>
                          setNewFields((prev) => ({ ...prev, [field.name]: event.target.value }))
                        }
                        className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
                      />
                      <p className="mt-1 text-[10px] text-muted">{FIELD_HINTS[field.name] ?? ""}</p>
                    </div>
                  ))}
                </div>
              )}
              {formError && (
                <div className="notice notice-danger mt-4" role="alert">
                  {formError}
                </div>
              )}
              <div className="mt-4">
                <Button size="sm" onClick={saveCredential} disabled={saving}>
                  {saving ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : <Plus className="icon-xs mr-1.5" />}
                  {saving ? "Saving…" : "Save this login"}
                </Button>
              </div>
            </Card>

            {/* Test this call */}
            <Card className="p-6">
              <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">Test this call</h3>
              <p className="mt-1 text-[10px] text-muted">
                Try one request to another app before you put it in an agent. Type the address,
                pick the login if the app needs one, and press the button — the answer comes back
                below in plain words. Your saved secrets are never shown in the answer, even if
                the other app echoes them back.
              </p>
              <div className="mt-4 grid grid-cols-1 sm:grid-cols-[120px_1fr] gap-3">
                <div>
                  <label htmlFor="test-method" className="block text-xs font-semibold text-foreground">
                    Method
                  </label>
                  <select
                    id="test-method"
                    value={testMethod}
                    onChange={(event) => setTestMethod(event.target.value)}
                    className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
                  >
                    {METHODS.map((method) => (
                      <option key={method} value={method}>
                        {method}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="test-url" className="block text-xs font-semibold text-foreground">
                    Full web address
                  </label>
                  <input
                    id="test-url"
                    type="text"
                    value={testUrl}
                    onChange={(event) => setTestUrl(event.target.value)}
                    placeholder="https://api.example.com/weather?city=Karachi"
                    className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
                  />
                </div>
              </div>
              <label htmlFor="test-credential" className="mt-4 block text-xs font-semibold text-foreground">
                Saved login to use (if the app needs one)
              </label>
              <select
                id="test-credential"
                value={testCredentialId}
                onChange={(event) => setTestCredentialId(event.target.value)}
                className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
              >
                <option value="">No login — the address is public</option>
                {credentials
                  .filter((credential) =>
                    ["httpBasicAuth", "httpHeaderAuth", "oAuth2Api"].includes(credential.type),
                  )
                  .map((credential) => (
                  <option key={credential.id} value={credential.id}>
                    {credential.name} ({CREDENTIAL_TYPES[credential.type]?.displayName ?? credential.type})
                  </option>
                ))}
              </select>
              {testMethod !== "GET" && (
                <>
                  <label htmlFor="test-body" className="mt-4 block text-xs font-semibold text-foreground">
                    Information to send
                  </label>
                  <textarea
                    id="test-body"
                    value={testBody}
                    onChange={(event) => setTestBody(event.target.value)}
                    placeholder='{ "city": "Karachi" }'
                    rows={3}
                    className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 font-mono text-xs text-foreground"
                  />
                  <p className="mt-1 text-[10px] text-muted">
                    Named values in curly brackets.{" "}
                    <code className="font-mono text-[10px] text-foreground">{"{{ $json.city }}"}</code>{" "}
                    fills in a value from an earlier step — it means “use the city value that
                    arrived here”.
                  </p>
                </>
              )}
              <div className="mt-4">
                <Button size="sm" onClick={sendTestCall} disabled={testSending}>
                  {testSending ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : <Send className="icon-xs mr-1.5" />}
                  {testSending ? "Testing…" : "Test this call"}
                </Button>
              </div>
              {testError && (
                <div className="notice notice-danger mt-3" role="alert">
                  {testError}
                </div>
              )}
              {testResult && (
                <div className="mt-3 rounded border border-[var(--border)] bg-[var(--surface-2)] p-4">
                  <p className="text-xs font-semibold text-foreground">
                    {testResult.statusText} (status {testResult.status})
                  </p>
                  <p className="mt-1 text-[10px] text-muted">The answer, exactly as the other app sent it:</p>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted">
                    {testResult.answer || "(The other app sent back no text.)"}
                  </pre>
                </div>
              )}
            </Card>
          </div>

          {/* Step-by-step guide */}
          <div className="space-y-6">
            <Card className="p-5">
              <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--text)]">
                Connect an outside app, step by step
              </h4>
              <p className="mt-1 text-[11px] text-muted">
                This is how an agent asks another app for information, using the HTTP Request step.
              </p>
              <ol className="mt-4 space-y-3 text-xs leading-relaxed text-muted list-decimal list-inside marker:font-bold marker:text-foreground">
                <li>
                  <span className="font-semibold text-foreground">Save the login here, on this page.</span>{" "}
                  If the other app needs a username, password or secret key, save it above first.
                  If the address is public, skip this step.
                </li>
                <li>
                  <span className="font-semibold text-foreground">
                    In the Agent Builder, add an HTTP Request step.
                  </span>{" "}
                  It is the step that talks to other apps. Place it where the answer is needed.
                </li>
                <li>
                  <span className="font-semibold text-foreground">Pick the method.</span>{" "}
                  GET only fetches information (the usual choice). POST sends information to the
                  other app. PUT or PATCH updates something that already exists. DELETE removes
                  something.
                </li>
                <li>
                  <span className="font-semibold text-foreground">Paste the full web address.</span>{" "}
                  For example{" "}
                  <code className="font-mono text-[10px] text-foreground">https://api.example.com/weather?city=Karachi</code>.
                  Only public addresses work — private or local addresses are blocked.
                </li>
                <li>
                  <span className="font-semibold text-foreground">Pick the saved login.</span>{" "}
                  In the step&apos;s settings, pick the login you saved here by name. Never paste a
                  password straight into the step.
                </li>
                <li>
                  <span className="font-semibold text-foreground">
                    If you are sending information, fill in the body.
                  </span>{" "}
                  Named values in curly brackets, for example{" "}
                  <code className="font-mono text-[10px] text-foreground">{`{ "city": "Karachi" }`}</code>.
                  Only needed for POST, PUT and PATCH.{" "}
                  <code className="font-mono text-[10px] text-foreground">{"{{ $json.city }}"}</code>{" "}
                  fills in a value from an earlier step — it means “use the city value that arrived
                  here”.
                </li>
                <li>
                  <span className="font-semibold text-foreground">Use the answer in the next step.</span>{" "}
                  The answer arrives as the step&apos;s output, so the next step in your agent can
                  read it — for example, the agent can quote the weather in its reply.
                </li>
                <li>
                  <span className="font-semibold text-foreground">Test the call here first.</span>{" "}
                  The “Test this call” box on this page tries the same address and login before you
                  run the whole agent, and shows the answer in plain words.
                </li>
              </ol>
              <p className="mt-4 border-t border-[var(--border)] pt-3 text-[11px] text-muted">
                The other direction — another app calling <em>your</em> agent — is explained on the{" "}
                <Link href="/dashboard/deployment" className="text-accent underline underline-offset-2">
                  Deployment page
                </Link>
                .
              </p>
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}

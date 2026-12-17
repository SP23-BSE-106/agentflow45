"use client";

import * as React from "react";
import { Loader2, Plug, Search, Unplug } from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";

type CatalogEntry = {
  id: string;
  displayName: string;
  logo: string;
  category: string;
  connected: boolean;
  credentialId: string | null;
  credentialName: string | null;
  credentialType: string;
  tested?: boolean;
  testedAt?: string | null;
  oauthFlowAvailable: boolean;
  operations: string[];
  webhooks: boolean;
};

type ConnectField = {
  name: string;
  displayName: string;
  type: string;
  required: boolean;
  secret: boolean;
};

type ProviderDetail = CatalogEntry & {
  fields: ConnectField[];
  verifyOperation: { name: string; displayName: string } | null;
  canTest: boolean;
};

/**
 * App catalog — connect an outside app step by step (D7).
 *
 * Every app in the catalog shows whether it is connected. Picking one
 * opens its guided form: fill in the fields the app asks for, press
 * "Test this key" to check the key with the app itself, then press
 * "Connect" to save it. A key the app rejects fails in the form, with
 * the reason — before any agent runs. Saved keys are stored scrambled,
 * are never shown again, and one saved connection is reused by every
 * agent that needs that app.
 */
export default function IntegrationsPage() {
  const [entries, setEntries] = React.useState<CatalogEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState("");
  const [category, setCategory] = React.useState("All");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<ProviderDetail | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [fieldValues, setFieldValues] = React.useState<Record<string, string>>({});
  const [testResult, setTestResult] = React.useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = React.useState(false);
  const [connecting, setConnecting] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [savedNote, setSavedNote] = React.useState<string | null>(null);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [testingSaved, setTestingSaved] = React.useState(false);

  const loadCatalog = React.useCallback(async () => {
    try {
      const res = await fetch("/api/integrations", { credentials: "include" });
      if (!res.ok) throw new Error("The app list could not be loaded.");
      const data = await res.json();
      setEntries(Array.isArray(data?.integrations) ? data.integrations : []);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "The app list could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      if (cancelled) return;
      await loadCatalog();
    })();
    return () => {
      cancelled = true;
    };
  }, [loadCatalog]);

  const openSeqRef = React.useRef(0);
  const openProvider = async (id: string, keepNote = false, keepTestResult = false) => {
    const seq = ++openSeqRef.current;
    setSelectedId(id);
    setDetail(null);
    setFieldValues({});
    if (!keepTestResult) setTestResult(null);
    setFormError(null);
    setDetailError(null);
    if (!keepNote) setSavedNote(null);
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/integrations/${encodeURIComponent(id)}`, { credentials: "include" });
      const data = await res.json().catch(() => null);
      if (seq !== openSeqRef.current) return; // a newer pick won
      if (!res.ok) {
        setDetailError(
          typeof data?.error === "string" && data.error ? data.error : "That app could not be opened.",
        );
        return;
      }
      setDetail(data as ProviderDetail);
    } catch {
      if (seq === openSeqRef.current) setDetailError("That app could not be opened. Please try again.");
    } finally {
      if (seq === openSeqRef.current) setDetailLoading(false);
    }
  };

  const categories = React.useMemo(() => {
    const seen = new Set<string>();
    for (const entry of entries) seen.add(entry.category);
    return ["All", ...[...seen].sort()];
  }, [entries]);

  const visible = React.useMemo(() => {
    const query = search.trim().toLowerCase();
    return entries.filter((entry) => {
      if (category !== "All" && entry.category !== category) return false;
      if (!query) return true;
      return entry.displayName.toLowerCase().includes(query) || entry.id.toLowerCase().includes(query);
    });
  }, [entries, search, category]);

  const requiredMissing =
    detail?.fields.filter((field) => field.required && !(fieldValues[field.name] ?? "").trim()) ?? [];

  const testKey = async () => {
    if (!detail) return;
    setFormError(null);
    setTestResult(null);
    if (requiredMissing.length > 0) {
      setFormError(`Fill in ${requiredMissing.map((field) => field.displayName).join(", ")} first.`);
      return;
    }
    setTesting(true);
    try {
      const res = await fetch(`/api/integrations/${encodeURIComponent(detail.id)}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", fields: fieldValues }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The test could not be run. Please try again.",
        );
        return;
      }
      setTestResult({
        ok: data?.ok === true,
        message: typeof data?.message === "string" ? data.message : "The test finished.",
      });
    } catch {
      setFormError("The test could not be run. Please try again.");
    } finally {
      setTesting(false);
    }
  };

  const connect = async () => {
    if (!detail) return;
    setFormError(null);
    setSavedNote(null);
    if (requiredMissing.length > 0) {
      setFormError(`Fill in ${requiredMissing.map((field) => field.displayName).join(", ")} first.`);
      return;
    }
    setConnecting(true);
    try {
      const res = await fetch(`/api/integrations/${encodeURIComponent(detail.id)}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "connect", name: detail.displayName, fields: fieldValues }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The connection could not be saved. Please try again.",
        );
        return;
      }
      setSavedNote(
        typeof data?.note === "string" && data.note
          ? `${detail.displayName} is connected. ${data.note} Its steps will use this saved connection automatically — no need to pick it on each step.`
          : `${detail.displayName} is connected. The key is stored scrambled and will never be shown again.`,
      );
      setTestResult(null);
      setFieldValues({});
      await loadCatalog();
      await openProvider(detail.id, true);
    } catch {
      setFormError("The connection could not be saved. Please try again.");
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    if (!detail) return;
    const isGoogle = detail.credentialType === "googleOAuth2";
    const confirmText = isGoogle
      ? `Disconnect the shared Google connection? It disconnects every Google app (Gmail, Google Sheets, Google Drive and the other Google apps), and any agent using them will stop working until you connect again. The saved row stays in Credentials.`
      : `Disconnect ${detail.displayName}? Any agent using it will stop working until you connect it again. The saved row stays in Credentials — disconnecting does not delete it.`;
    if (!window.confirm(confirmText)) {
      return;
    }
    setFormError(null);
    setSavedNote(null);
    setDisconnecting(true);
    try {
      const res = await fetch(`/api/integrations/${encodeURIComponent(detail.id)}`, {
        method: "DELETE",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isGoogle ? { confirmShared: true } : {}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The connection could not be removed. Please try again.",
        );
        return;
      }
      setSavedNote(
        typeof data?.note === "string" && data.note
          ? data.note
          : `${detail.displayName} is disconnected.`,
      );
      setFieldValues({});
      setTestResult(null);
      await loadCatalog();
      await openProvider(detail.id, true);
    } catch {
      setFormError("The connection could not be removed. Please try again.");
    } finally {
      setDisconnecting(false);
    }
  };

  const testSaved = async () => {
    if (!detail?.credentialId) return;
    setFormError(null);
    setTestingSaved(true);
    try {
      const res = await fetch(`/api/integrations/${encodeURIComponent(detail.id)}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", credentialId: detail.credentialId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(
          typeof data?.error === "string" && data.error
            ? data.error
            : "The test could not be run. Please try again.",
        );
        return;
      }
      const result = {
        ok: data?.ok === true,
        message: typeof data?.message === "string" ? data.message : "The test finished.",
      };
      await loadCatalog();
      await openProvider(detail.id, true, true);
      setTestResult(result);
    } catch {
      setFormError("The test could not be run. Please try again.");
    } finally {
      setTestingSaved(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8 select-none text-left">
        <div className="space-y-1">
          <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
            <Plug className="icon-lg text-[var(--accent)]" />
            Connect an app
          </h2>
          <p className="text-xs text-muted">
            Pick an app and fill in the key it asks for, then connect. GitHub, Slack, Telegram
            and Trello keys are tested with the app itself before saving, so a rejected key
            fails here. Other apps have no automatic test yet — their keys are saved untested
            and checked when an agent first runs. One saved connection is reused by every
            agent that needs that app.
          </p>
        </div>

        {error && <div className="notice notice-danger" role="alert">{error}</div>}
        {savedNote && <div className="notice" role="status">{savedNote}</div>}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
          <div className="lg:col-span-2 space-y-6">
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="icon-xs absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                <input
                  type="text"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search apps, for example GitHub"
                  aria-label="Search apps"
                  className="w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] pl-8 pr-3 py-2 text-xs text-foreground"
                />
              </div>
              <select
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                aria-label="Filter by category"
                className="rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
              >
                {categories.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted">
                <Loader2 className="icon-sm animate-spin" />
                Loading apps…
              </div>
            ) : visible.length === 0 ? (
              <p className="border-y border-[var(--border)] px-4 py-5 text-center text-xs text-muted">
                {error ? "The app list could not be loaded — refresh the page to try again." : "No apps match that search."}
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {visible.map((entry) => (
                  <Card
                    key={entry.id}
                    className={`p-4 ${selectedId === entry.id ? "ring-1 ring-[var(--accent)]" : ""}`}
                  >
                    <button
                      type="button"
                      onClick={() => openProvider(entry.id)}
                      className="flex w-full items-center gap-3 text-left"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={entry.logo} alt="" width={28} height={28} className="shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold text-foreground">
                          {entry.displayName}
                        </span>
                        <span className="mt-0.5 block text-[10px] text-muted">{entry.category}</span>
                      </span>
                      {entry.connected ? (
                        <span className="shrink-0 rounded-full border border-[var(--border)] px-2 py-0.5 text-[10px] font-semibold text-foreground">
                          {entry.tested ? "Connected (tested)" : "Saved — not tested"}
                        </span>
                      ) : (
                        <span className="shrink-0 rounded-full border border-[var(--border)] px-2 py-0.5 text-[10px] text-muted">
                          Connect
                        </span>
                      )}
                    </button>
                  </Card>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-6">
            <Card className="p-5">
              {!selectedId ? (
                <>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
                    How connecting works
                  </h3>
                  <ol className="mt-4 space-y-3 text-xs leading-relaxed text-muted list-decimal list-inside marker:font-bold marker:text-foreground">
                    <li>
                      <span className="font-semibold text-foreground">Pick an app on the left.</span>{" "}
                      Its form shows exactly what key it needs.
                    </li>
                    <li>
                      <span className="font-semibold text-foreground">Test the key, where offered.</span>{" "}
                      GitHub, Slack, Telegram and Trello can be tested here; other apps say so
                      honestly and save the key untested.
                    </li>
                    <li>
                      <span className="font-semibold text-foreground">Connect.</span>{" "}
                      The key is saved scrambled and the app shows as connected.
                    </li>
                    <li>
                      <span className="font-semibold text-foreground">Use it in any agent.</span>{" "}
                      The app&apos;s steps use the saved connection automatically — the key is
                      never typed into an agent.
                    </li>
                  </ol>
                </>
              ) : detailLoading ? (
                <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted">
                  <Loader2 className="icon-sm animate-spin" />
                  Loading…
                </div>
              ) : !detail ? (
                <div className="space-y-3">
                  <div className="notice notice-danger" role="alert">
                    {detailError ?? "That app could not be opened."}
                  </div>
                  <Button size="sm" variant="secondary" onClick={() => selectedId && openProvider(selectedId)}>
                    Try again
                  </Button>
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-3">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={detail.logo} alt="" width={28} height={28} className="shrink-0" />
                    <div className="min-w-0">
                      <h3 className="truncate text-xs font-bold text-foreground">{detail.displayName}</h3>
                      <p className="text-[10px] text-muted">
                        {detail.category}
                        {detail.connected && detail.credentialName
                          ? ` — connected as “${detail.credentialName}”`
                          : ""}
                      </p>
                    </div>
                  </div>

                  {detail.connected ? (
                    <>
                      <p className="mt-4 text-xs leading-relaxed text-muted">
                        {detail.tested
                          ? "This app is connected and its key passed a test with the app. Its steps in any agent use this saved connection automatically. The key itself is never shown again."
                          : "This key is saved but has not been tested yet, so it is not proven to work. Its steps in any agent will use this saved connection automatically and fail honestly if the app rejects it. The key itself is never shown again."}
                      </p>
                      <div className="mt-4 flex flex-wrap gap-2">
                        {detail.canTest && (
                          <Button size="sm" variant="secondary" onClick={testSaved} disabled={testingSaved}>
                            {testingSaved ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : null}
                            {testingSaved ? "Testing…" : "Test saved key"}
                          </Button>
                        )}
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={disconnect}
                          disabled={disconnecting}
                        >
                          <Unplug className="icon-xs mr-1.5" />
                          {disconnecting ? "Disconnecting…" : "Disconnect"}
                        </Button>
                      </div>
                      <p className="mt-2 text-[11px] text-muted">
                        Disconnecting detaches the saved row — it stays in Credentials and
                        stops serving this app until you reconnect.
                      </p>
                      <p className="mt-4 border-t border-[var(--border)] pt-3 text-[11px] text-muted">
                        To replace the key, fill in the new key below and connect again.
                      </p>
                    </>
                  ) : null}

                  <div className="mt-4 space-y-4">
                    {detail.fields.map((field) => (
                      <div key={field.name}>
                        <label
                          htmlFor={`connect-field-${field.name}`}
                          className="block text-xs font-semibold text-foreground"
                        >
                          {field.displayName}
                          {field.required ? " (required)" : " (optional)"}
                        </label>
                        <input
                          id={`connect-field-${field.name}`}
                          type={field.secret ? "password" : "text"}
                          autoComplete="off"
                          value={fieldValues[field.name] ?? ""}
                          onChange={(event) => {
                            setFieldValues((prev) => ({ ...prev, [field.name]: event.target.value }));
                            setTestResult(null);
                          }}
                          className="mt-2 w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-foreground"
                        />
                      </div>
                    ))}
                  </div>

                  {!detail.canTest && (
                    <p className="mt-4 text-[11px] text-muted">
                      This app has no automatic test yet, so the key cannot be checked here.
                      You can still save it and test it in an agent.
                    </p>
                  )}
                  {detail.canTest && detail.verifyOperation && (
                    <p className="mt-4 text-[11px] text-muted">
                      The test asks {detail.displayName} to run “{detail.verifyOperation.displayName}”
                      with this key. Nothing is changed or sent anywhere else.
                    </p>
                  )}

                  {formError && (
                    <div className="notice notice-danger mt-4" role="alert">
                      {formError}
                    </div>
                  )}
                  {testResult && (
                    <div
                      className={`mt-4 notice ${testResult.ok ? "" : "notice-danger"}`}
                      role="status"
                    >
                      {testResult.message}
                    </div>
                  )}

                  <div className="mt-4 flex flex-wrap gap-2">
                    {detail.canTest && (
                      <Button size="sm" variant="secondary" onClick={testKey} disabled={testing || connecting}>
                        {testing ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : null}
                        {testing ? "Testing…" : "Test this key"}
                      </Button>
                    )}
                    <Button size="sm" onClick={connect} disabled={connecting || testing}>
                      {connecting ? <Loader2 className="icon-xs mr-1.5 animate-spin" /> : <Plug className="icon-xs mr-1.5" />}
                      {connecting ? "Connecting…" : detail.connected ? "Save new key" : "Connect"}
                    </Button>
                  </div>
                </>
              )}
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}

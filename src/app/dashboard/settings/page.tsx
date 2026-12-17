"use client";

import * as React from "react";
import { Key, Bell, Server, Plus, Trash2, Copy, Check, Loader2, Users } from "lucide-react";

import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { getProviderPreset } from "@/lib/llmProviders";
import { loadByokKey, maskedByokKey } from "@/lib/byok";
import { ProviderKeyField } from "@/components/byok/ProviderKeyField";
import { statusLampFor } from "@/components/ui/statusLamp";
import { useCopyToClipboard } from "@/lib/clipboard";
import { ACCENT_CHOICES, applyAccent, resolveAccent } from "@/lib/appearance";

type SystemInfo = {
  environment: string;
  region: string | null;
  runtime: string;
  appUrl: string;
  serverTime: string;
  database: { status: "connected" } | { status: "error"; message: string };
  vectorIndex: { name: string; state: string; queryable: boolean } | null;
  embedding: { model: string; dimension: number };
};

type PersonalKey = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
};

/** One row of the connections overview (GET /api/settings/connections). */
type ConnectionRow = {
  provider: string;
  label: string;
  sources: string[];
  maskedValue: string | null;
  model: string | null;
  baseUrl: string | null;
  status: string;
  reason: string;
  lastTestedAt: string | null;
  lastTestStatus: string | null;
  lastTestError: string | null;
};

const CONNECTION_STATUS_LAMP: Record<string, string> = {
  Connected: "lamp-ok",
  Invalid: "lamp-danger",
  Expired: "lamp-danger",
};

function PanelHeader({ icon, title, subtitle }: { icon: React.ReactNode; title: string; subtitle: string }) {
  return (
    <div className="flex items-center gap-3 mb-6">
      <span className="text-[var(--muted)] shrink-0">{icon}</span>
      <div>
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text)]">{title}</h3>
        <p className="text-[11px] text-[var(--muted)]">{subtitle}</p>
      </div>
    </div>
  );
}

function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-[var(--border)] last:border-0">
      <span className="text-[var(--muted)] shrink-0">{label}</span>
      <span className="text-[var(--text)] font-medium text-right break-all">{children}</span>
    </div>
  );
}

/** The populated System card body. */
function SystemDetails({ system }: { system: SystemInfo }) {
  const isProduction = system.environment === "production";

  return (
    <div className="text-xs">
      <MetaRow label="Where this runs">
        <span className="status-line">
          <span className={`lamp ${isProduction ? "lamp-ok" : "lamp-paused"}`} />
          {isProduction ? "Live" : system.environment}
        </span>
      </MetaRow>
      <MetaRow label="Location">{system.region || "Not reported by this deployment"}</MetaRow>
      <MetaRow label="Software">{system.runtime}</MetaRow>
      <MetaRow label="Web address">
        <a href={system.appUrl} className="text-[var(--accent)] hover:underline font-mono text-[11px] break-all">
          {system.appUrl}
        </a>
      </MetaRow>
      <MetaRow label="Saved data">
        {system.database.status === "connected" ? (
          <span className="status-line">
            <span className="lamp lamp-ok" />
            Connected
          </span>
        ) : (
          <span className="status-line" title={system.database.message}>
            <span className="lamp lamp-danger" />
            Unavailable
          </span>
        )}
      </MetaRow>
      <MetaRow label="File search">
        {system.vectorIndex ? (
          system.vectorIndex.queryable ? (
            <span className="status-line" title={system.vectorIndex.name}>
              <span className="lamp lamp-ok" />
              Ready
            </span>
          ) : (
            <span className="status-line" title={system.vectorIndex.name}>
              <span className="lamp lamp-paused" />
              {system.vectorIndex.state}
            </span>
          )
        ) : (
          <span className="text-[var(--muted)]">Unknown</span>
        )}
      </MetaRow>
      <MetaRow label="File reader">
        <span>Built-in reader</span>
      </MetaRow>
    </div>
  );
}

export default function SettingsPage() {
  // Personal API Keys
  const [personalKeys, setPersonalKeys] = React.useState<PersonalKey[] | null>(null);
  const { copied, copy, error: copyError } = useCopyToClipboard();
  const [newKey, setNewKey] = React.useState<{ key: string; name: string } | null>(null);
  const [keyName, setKeyName] = React.useState("");
  const [isGeneratingKey, setIsGeneratingKey] = React.useState(false);
  const [keyError, setKeyError] = React.useState("");

  // Your AI keys (keys for other AI services, saved on your account)
  const [byokProvider, setByokProvider] = React.useState("openrouter");
  const [byokKey, setByokKey] = React.useState("");
  const [byokBaseUrl, setByokBaseUrl] = React.useState("");
  const [byokModel, setByokModel] = React.useState("");
  // Stored model / base URL per provider, from GET /api/keys — so the
  // picker shows the saved model when a provider is picked again, and
  // re-saving a key does not silently wipe its model.
  const [savedByokModels, setSavedByokModels] = React.useState<Record<string, string>>({});
  const [savedByokBaseUrls, setSavedByokBaseUrls] = React.useState<Record<string, string>>({});
  const [byokError, setByokError] = React.useState("");
  const [byokMessage, setByokMessage] = React.useState("");
  const [byokSaving, setByokSaving] = React.useState(false);

  // Connected services overview (GET /api/settings/connections): one row
  // per registry preset, with status + masked value + last test. The
  // guest browser key (agentflow.byok.session.v1) is client-side only, so it is
  // read here, never from the server.
  const [connections, setConnections] = React.useState<ConnectionRow[] | null>(null);
  const [connectionsError, setConnectionsError] = React.useState("");
  const [guestByokMasked, setGuestByokMasked] = React.useState<string | null>(null);
  const [guestByokProvider, setGuestByokProvider] = React.useState<string | null>(null);
  const [testingProvider, setTestingProvider] = React.useState<string | null>(null);
  const [testNotes, setTestNotes] = React.useState<Record<string, string>>({});
  const [confirmRemoveId, setConfirmRemoveId] = React.useState<string | null>(null);

  const fetchConnections = React.useCallback(async () => {
    try {
      const res = await fetch("/api/settings/connections");
      const data = await res.json().catch(() => null);
      if (res.ok && data && Array.isArray(data.connections)) {
        setConnections(data.connections);
        setConnectionsError("");
      } else {
        setConnectionsError("Connected services are unavailable right now.");
      }
    } catch {
      setConnectionsError("Connected services are unavailable right now.");
    }
  }, []);

  // System status
  const [system, setSystem] = React.useState<SystemInfo | null>(null);
  const [systemLoading, setSystemLoading] = React.useState(true);
  const [systemError, setSystemError] = React.useState("");
  const [workspace, setWorkspace] = React.useState<{
    role?: string;
    permissions?: Record<string, boolean>;
    appearance?: { density?: string; accent?: string };
    defaults?: { topK?: number };
  } | null>(null);
  const [workspaceSaving, setWorkspaceSaving] = React.useState(false);
  const [workspaceError, setWorkspaceError] = React.useState("");

  React.useEffect(() => {
    const fetchSettings = async () => {
      const [keysRes, systemRes, workspaceRes] = await Promise.all([
        fetch("/api/settings/api-keys").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch("/api/settings/system").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch("/api/settings/workspace").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);

      if (keysRes?.keys) setPersonalKeys(keysRes.keys);
      else setKeyError("Your app passwords could not be loaded. Refresh the page to try again.");

      if (systemRes?.system) setSystem(systemRes.system);
      else setSystemError("System status is unavailable.");
      if (workspaceRes?.settings) setWorkspace(workspaceRes.settings);
      else setWorkspaceError("Your saved workspace choices could not be loaded, so the choices below may not match what is saved. Refresh the page before changing them.");
      setSystemLoading(false);
    };
    fetchSettings();
    fetchConnections();

    // Guest browser key (agentflow.byok.session.v1): read client-side only. The
    // server cannot see it, so it is shown as its own row below the
    // preset rows, with the existing masked display (last 4 only).
    const savedGuest = loadByokKey();
    if (savedGuest) {
      setGuestByokProvider(savedGuest.provider);
      setGuestByokMasked(maskedByokKey());
    }

    // Saved AI services. The list route may not exist in this build yet —
    // any failure just means an empty list, never a broken page.
    fetch("/api/keys")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const models = data && typeof data.models === "object" && data.models !== null ? data.models : {};
        const baseUrls = data && typeof data.baseUrls === "object" && data.baseUrls !== null ? data.baseUrls : {};
        setSavedByokModels(models);
        setSavedByokBaseUrls(baseUrls);
        // Restore the service the user actually saved (most recent
        // first from GET /api/keys), with its model and base URL.
        // Reopening on a hardcoded default provider is the Dec-12 bug:
        // the form looked empty/wrong and a re-save could wipe the
        // saved model.
        const providers = Array.isArray(data?.providers)
          ? data.providers.filter((id: unknown): id is string => typeof id === "string")
          : [];
        const restored = providers.find((id: string) => getProviderPreset(id));
        if (restored) {
          setByokProvider(restored);
          setByokModel(typeof models[restored] === "string" ? models[restored] : "");
          setByokBaseUrl(typeof baseUrls[restored] === "string" ? baseUrls[restored] : "");
        }
      })
      .catch(() => undefined);
  }, [fetchConnections]);

  const handleSaveByokKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!byokKey.trim() || byokSaving) return;
    setByokError("");
    setByokMessage("");
    setByokSaving(true);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: byokProvider,
          key: byokKey.trim(),
          ...(byokModel.trim() ? { model: byokModel.trim() } : {}),
          ...(byokBaseUrl.trim() ? { baseUrl: byokBaseUrl.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save that key");
      setByokKey("");
      setByokMessage("Saved.");
      // Keep the in-page record in step: switching provider away and
      // back must show the model just saved, or a re-save would send
      // an empty model and wipe it on the server.
      setSavedByokModels((prev) => ({ ...prev, [byokProvider]: byokModel.trim() }));
      setSavedByokBaseUrls((prev) => ({ ...prev, [byokProvider]: byokBaseUrl.trim() }));
      await fetchConnections();
    } catch (err) {
      setByokError(err instanceof Error ? err.message : "Failed to save that key");
    } finally {
      setByokSaving(false);
    }
  };

  const handleRemoveByokProvider = async (id: string) => {
    // Remove is a two-step action: the first tap arms the confirmation,
    // the second tap (on the same row) really deletes the key. There was
    // no confirmation step before; a stray tap used to wipe a key.
    if (confirmRemoveId !== id) {
      setConfirmRemoveId(id);
      return;
    }
    setConfirmRemoveId(null);
    setByokError("");
    try {
      const res = await fetch(`/api/keys?provider=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to remove that key");
      }
      setByokMessage("Removed.");
      setSavedByokModels((prev) => { const next = { ...prev }; delete next[id]; return next; });
      setSavedByokBaseUrls((prev) => { const next = { ...prev }; delete next[id]; return next; });
      if (byokProvider === id) { setByokModel(""); setByokBaseUrl(""); }
      await fetchConnections();
    } catch (err) {
      setByokError(err instanceof Error ? err.message : "Failed to remove that key");
    }
  };

  /** Test one overview row: the saved key when one exists, else the server key. */
  const handleTestConnection = async (row: ConnectionRow) => {
    const source = row.sources.includes("stored") ? "stored" : "env";
    setTestingProvider(row.provider);
    setTestNotes((prev) => ({ ...prev, [row.provider]: "" }));
    try {
      const res = await fetch("/api/settings/test-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: row.provider, source }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "That test failed");
      setTestNotes((prev) => ({
        ...prev,
        [row.provider]: data.status === "Connected" ? "That key works." : "Tested.",
      }));
    } catch (err) {
      setTestNotes((prev) => ({
        ...prev,
        [row.provider]: err instanceof Error ? err.message : "That test failed",
      }));
    } finally {
      setTestingProvider(null);
      await fetchConnections();
    }
  };

  /** Test the guest browser key via the existing pasted-key test route. */
  const handleTestGuestKey = async () => {
    const saved = loadByokKey();
    if (!saved) return;
    setTestingProvider("guest");
    try {
      const res = await fetch("/api/settings/llm-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = await res.json().catch(() => ({}));
      setTestNotes((prev) => ({
        ...prev,
        guest: res.ok ? "That key works." : data.error || "That test failed",
      }));
    } catch (err) {
      setTestNotes((prev) => ({
        ...prev,
        guest: err instanceof Error ? err.message : "That test failed",
      }));
    } finally {
      setTestingProvider(null);
    }
  };

  /** Prefill the key form above with the row's provider, model and base URL. */
  const handleUpdateConnection = (row: ConnectionRow) => {
    setByokProvider(row.provider);
    setByokModel(row.model ?? "");
    setByokBaseUrl(row.baseUrl ?? "");
    setByokMessage("");
    document.getElementById("ai-keys")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleGenerateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setKeyError("");
    setNewKey(null);
    setIsGeneratingKey(true);

    try {
      const res = await fetch("/api/settings/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: keyName || "Untitled password" }),
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error || "Failed to make an app password");

      setPersonalKeys((prev) => [data.keyRecord, ...(prev ?? [])]);
      setNewKey({ key: data.key, name: data.keyRecord.name });
      setKeyName("");
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : "Failed to make an app password");
    } finally {
      setIsGeneratingKey(false);
    }
  };

  const handleRevokeKey = async (id: string) => {
    setKeyError("");
    try {
      const res = await fetch(`/api/settings/api-keys?id=${id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to turn off that app password");
      }
      setPersonalKeys((prev) => (prev ? prev.filter((k) => k.id !== id) : prev));
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : "Failed to turn off that app password");
    }
  };

  const saveWorkspace = async (next: Record<string, unknown>) => {
    setWorkspaceSaving(true);
    setWorkspaceError("");
    try {
      const res = await fetch('/api/settings/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to save workspace settings');
      setWorkspace(data.settings || next);
      window.dispatchEvent(new CustomEvent('agentflow:density', {
        detail: (data.settings || next)?.appearance?.density,
      }));
    } catch (err) {
      // Never silent: the control flips back to the saved value, so
      // say why instead of leaving the user guessing.
      setWorkspaceError(err instanceof Error ? err.message : "Failed to save workspace settings");
    } finally {
      setWorkspaceSaving(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8 select-none text-left">
        <div className="space-y-1">
          <h2 className="font-h1 font-bold text-[var(--text)]">Settings</h2>
          <p className="text-xs text-[var(--muted)]">Change how AgentFlow works for you. Everyday choices are at the top; the technical ones are under Advanced below.</p>
          <ol className="list-none space-y-1 p-0 pt-2 text-xs leading-relaxed text-[var(--muted)]" aria-label="Start here">
            <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">1.</span><span>Add your AI keys below, so your agents can use those AI services.</span></li>
            <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">2.</span><span>Make an app password if another app needs to talk to AgentFlow for you.</span></li>
            <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">3.</span><span>Adjust spacing and file-reading choices under &ldquo;Who can do what&rdquo;.</span></li>
            <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">4.</span><span>Anything under Advanced is optional — most people never need it.</span></li>
          </ol>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
          <div className="lg:col-span-2 space-y-6 min-w-0">
            {/* Notifications: no sender exists yet, so no fake toggles.
                The old switches saved a preference nothing ever read. */}
            <div className="panel">
              <PanelHeader
                icon={<Bell className="icon-lg" />}
                title="Notifications"
                subtitle="How you hear about what happens."
              />
              <p className="text-xs leading-relaxed text-[var(--muted)]">
                AgentFlow does not send email or in-app notifications yet, so there is
                nothing to switch on here. Failed runs do show on the bell in the top
                bar, which opens your run monitor.
              </p>
            </div>

            {/* Advanced — developer surfaces, grouped out of the everyday path. */}
            <div id="advanced" className="pt-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text)]">Advanced</h3>
              <p className="text-[11px] text-[var(--muted)] mt-1 leading-relaxed">
                For connecting other apps and checking the technical details. Most
                people never need anything here.
              </p>
            </div>

            {/* Personal API Keys */}
            <div className="panel" id="api-keys">
              <PanelHeader
                icon={<Key className="icon-lg" />}
                title="App passwords"
                subtitle="A password that lets another app use AgentFlow for you. Make one here, copy it once, and keep it safe — you will not see it again."
              />

              {keyError && <div className="notice notice-danger mb-4">{keyError}</div>}

              {newKey && (
                <div className="border border-[var(--border-strong)] bg-[var(--surface-2)] rounded-[4px] p-4 mb-6">
                  <h4 className="text-sm font-semibold text-[var(--text)] mb-1">Your new app password: {newKey.name}</h4>
                  <p className="text-xs text-[var(--muted)] mb-3">Copy this password now. You will not be able to see it again!</p>
                  <div className="flex items-center gap-2 flex-wrap">
                    <code className="flex-1 min-w-0 bg-[var(--surface)] border border-[var(--border)] rounded-[2px] p-2 text-xs font-mono break-all select-all">{newKey.key}</code>
                    <button type="button" className="btn btn-secondary" onClick={() => copy(newKey.key, "app_password")} aria-label={copied === "app_password" ? "Copied" : "Copy app password"}>
                      {copied === "app_password" ? <Check className="icon-sm" /> : <Copy className="icon-sm" />}
                    </button>
                  </div>
                  {copyError && <p className="notice notice-danger mt-3" role="alert">{copyError}</p>}
                </div>
              )}

              <form onSubmit={handleGenerateKey} className="flex flex-col sm:flex-row gap-3 sm:items-end mb-6">
                <div className="flex-1 min-w-0 space-y-1.5">
                  <label htmlFor="key-name" className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wide">
                    Name (optional)
                  </label>
                  <input
                    id="key-name"
                    className="input"
                    placeholder="e.g. My other app"
                    value={keyName}
                    onChange={(e) => setKeyName(e.target.value)}
                  />
                </div>
                <button type="submit" disabled={isGeneratingKey} className="btn btn-primary shrink-0">
                  {isGeneratingKey && <Loader2 className="icon-sm mr-2 animate-spin" />}
                  <Plus className="icon-sm mr-2" />
                  Make a new password
                </button>
              </form>

              <div className="space-y-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text)] mb-2">Your app passwords ({personalKeys ? `${personalKeys.length} of 5` : "could not be loaded"})</h4>
                {personalKeys === null ? (
                  <p className="text-xs text-[var(--muted)]">Your app passwords could not be loaded — refresh the page to try again.</p>
                ) : personalKeys.length === 0 ? (
                  <p className="text-xs text-[var(--muted)]">You have no app passwords yet. Make one above if another app needs to talk to AgentFlow.</p>
                ) : (
                  personalKeys.map((key) => (
                    <div key={key.id} className="ruled-row flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[var(--text)]">{key.name}</div>
                        <div className="text-[11px] text-[var(--muted)] font-mono break-all">{key.prefix}</div>
                      </div>
                      <div className="flex items-center gap-4 flex-wrap">
                        <div className="text-[11px] text-[var(--muted)] sm:text-right font-mono">
                          <div>Created: {new Date(key.createdAt).toLocaleDateString()}</div>
                          <div>Last used: {key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleDateString() : "Never"}</div>
                        </div>
                        <button type="button" className="btn btn-ghost text-[var(--danger)]" onClick={() => handleRevokeKey(key.id)} aria-label={`Revoke ${key.name}`}>
                          <Trash2 className="icon-sm" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Your AI keys — keys for OTHER AI services, not AgentFlow passwords. */}
            <div className="panel" id="ai-keys">
              <PanelHeader
                icon={<Key className="icon-lg" />}
                title="Your AI keys"
                subtitle="Keys for other AI services, so your agents can use them. These are not AgentFlow passwords — they belong to the AI services themselves."
              />

              {byokError && <div className="notice notice-danger mb-4">{byokError}</div>}

              <form onSubmit={handleSaveByokKey} className="space-y-4">
                <ProviderKeyField
                  provider={byokProvider}
                  onProviderChange={(id) => {
                    setByokProvider(id);
                    // A provider picked again shows its saved model, not
                    // the default — otherwise re-saving would wipe the pick.
                    setByokModel(savedByokModels[id] ?? "");
                    setByokBaseUrl(savedByokBaseUrls[id] ?? "");
                    setByokMessage("");
                  }}
                  apiKey={byokKey}
                  onApiKeyChange={setByokKey}
                  baseUrl={byokBaseUrl}
                  onBaseUrlChange={setByokBaseUrl}
                  model={byokModel}
                  onModelChange={setByokModel}
                  idPrefix="settings"
                />
                <div className="flex items-center gap-3 flex-wrap">
                  <button type="submit" disabled={byokSaving || !byokKey.trim()} className="btn btn-primary">
                    {byokSaving && <Loader2 className="icon-sm mr-2 animate-spin" />}
                    Save key
                  </button>
                  {byokMessage && (
                    <span className="status-line">
                      <span className="lamp lamp-ok" />
                      {byokMessage}
                    </span>
                  )}
                </div>
              </form>

              {/* Connected services: one row per registry preset, so a new
                  preset appears here automatically. The old "Saved keys"
                  list showed only providers with a stored key and only the
                  word "Saved" — it never said whether a key works, and it
                  never showed the server keys at all. */}
              <div className="space-y-3 mt-6">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text)] mb-2">
                  Connected services
                </h4>
                <p className="text-[11px] text-[var(--muted)] leading-relaxed">
                  Every AI service AgentFlow can use, and whether its key
                  works. A key that has never been tested shows Not tested
                  yet — saved is not the same as working.
                </p>
                {connectionsError && <div className="notice notice-danger">{connectionsError}</div>}
                {connections === null ? (
                  connectionsError ? null : (
                    <p className="text-xs text-[var(--muted)]">Loading connected services…</p>
                  )
                ) : (
                  connections.map((row) => (
                    <div key={row.provider} className="ruled-row flex flex-col gap-2">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-[var(--text)]">{row.label}</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            {row.sources.includes("env") && <span>Server key set · </span>}
                            {row.sources.includes("stored") && <span>Your saved key · </span>}
                            {row.sources.length === 0 && <span>No key configured · </span>}
                            {row.maskedValue ? (
                              <span className="font-mono">{row.maskedValue}</span>
                            ) : row.sources.includes("env") ? (
                              <span>saved on the server</span>
                            ) : null}
                            {row.model && <span className="break-all"> · {row.model}</span>}
                            {row.baseUrl && <span className="font-mono break-all"> · {row.baseUrl}</span>}
                          </div>
                          <span className="status-line" title={row.reason}>
                            <span className={`lamp ${statusLampFor(row.status, CONNECTION_STATUS_LAMP, "lamp-paused")}`} />
                            {row.status}
                          </span>
                          <div className="text-[11px] text-[var(--muted)]">{row.reason}</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            {row.lastTestedAt
                              ? `Last tested ${new Date(row.lastTestedAt).toLocaleString()}`
                              : "Never tested"}
                          </div>
                          {testNotes[row.provider] && (
                            <div className="text-[11px] text-[var(--text)]">{testNotes[row.provider]}</div>
                          )}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap shrink-0">
                          {row.sources.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => handleTestConnection(row)}
                              disabled={testingProvider === row.provider}
                            >
                              {testingProvider === row.provider ? "Testing…" : "Test"}
                            </button>
                          )}
                          {row.sources.includes("stored") && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => handleUpdateConnection(row)}
                            >
                              Update
                            </button>
                          )}
                          {row.sources.includes("stored") && (
                            <>
                              <button
                                type="button"
                                className="btn btn-ghost text-[var(--danger)]"
                                onClick={() => handleRemoveByokProvider(row.provider)}
                                aria-label={`Remove ${row.label} key`}
                              >
                                <Trash2 className="icon-sm" />
                                {confirmRemoveId === row.provider ? " Confirm remove?" : ""}
                              </button>
                              {confirmRemoveId === row.provider && (
                                <button
                                  type="button"
                                  className="btn btn-ghost"
                                  onClick={() => setConfirmRemoveId(null)}
                                >
                                  Cancel
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  ))
                )}
                {/* Guest browser key: saved in this browser only, never on
                    the server. Shown when present, with its masked value. */}
                {guestByokMasked && guestByokProvider && (
                  <div className="ruled-row flex flex-col gap-2">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[var(--text)]">
                          {getProviderPreset(guestByokProvider)?.label ?? guestByokProvider} — this browser only
                        </div>
                        <div className="text-[11px] text-[var(--muted)]">{guestByokMasked}</div>
                        <span className="status-line" title="Saved in this browser only — the server cannot see or test it.">
                          <span className="lamp lamp-paused" />
                          Not tested yet
                        </span>
                        <div className="text-[11px] text-[var(--muted)]">
                          Your key is kept only for this tab — it is cleared when this tab closes, and
                          any script on this site could read it while the tab is open. The server cannot
                          see or test it.
                        </div>
                        {testNotes.guest && (
                          <div className="text-[11px] text-[var(--text)]">{testNotes.guest}</div>
                        )}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap shrink-0">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handleTestGuestKey}
                          disabled={testingProvider === "guest"}
                        >
                          {testingProvider === "guest" ? "Testing…" : "Test"}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Roles & Customization */}
            <div className="panel">
              <PanelHeader
                icon={<Users className="icon-lg" />}
                title="Who can do what"
                subtitle="Choose what people in this workspace are allowed to do."
              />
              <div className="space-y-4 text-xs">
                {workspaceError && <div className="notice notice-danger" role="alert">{workspaceError}</div>}
                <div className="space-y-1">
                  <span className="text-[var(--muted)]">Your role</span>
                  <p className="text-[var(--text)] font-medium capitalize">{workspace?.role || 'admin'}</p>
                  <p className="text-[11px] text-[var(--muted)]">
                    Your role and the permissions below are set by the workspace
                    owner on the server — they cannot be changed from this page,
                    so they are shown read-only instead of as switches that
                    silently flip back.
                  </p>
                </div>
                <div className="space-y-2">
                  {([
                    ['canExecute', 'Run agents'],
                    ['canDeploy', 'Make agents live'],
                    ['canManageKeys', 'Manage app passwords'],
                    ['canEditWorkflows', 'Change agent steps'],
                  ] as const).map(([field, label]) => (
                    <label key={field} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(workspace?.permissions?.[field])}
                        readOnly
                        disabled
                        className="w-4 h-4 accent-[var(--accent)]"
                      />
                      <span className="text-[11px]">{label}</span>
                    </label>
                  ))}
                </div>
                <div className="space-y-1">
                  <label htmlFor="workspace-density" className="text-[var(--muted)]">Spacing</label>
                  <select
                    id="workspace-density"
                    value={workspace?.appearance?.density || 'comfortable'}
                    onChange={(e) => saveWorkspace({
                      ...(workspace || {}),
                      appearance: { ...(workspace?.appearance || {}), density: e.target.value },
                    })}
                    disabled={workspaceSaving}
                    className="input"
                  >
                    <option value="comfortable">Comfortable</option>
                    <option value="compact">Compact</option>
                  </select>
                  <p className="text-[11px] text-[var(--muted)]">
                    Comfortable leaves more space between things; compact packs more on the screen.
                  </p>
                </div>

                <div className="space-y-1">
                  <label htmlFor="workspace-accent" className="text-[var(--muted)]">Accent colour</label>
                  <select
                    id="workspace-accent"
                    value={resolveAccent(workspace?.appearance?.accent)}
                    onChange={(e) => {
                      // Apply immediately so the choice is visible
                      // before the save round-trip finishes.
                      applyAccent(e.target.value);
                      saveWorkspace({
                        ...(workspace || {}),
                        appearance: { ...(workspace?.appearance || {}), accent: e.target.value },
                      });
                    }}
                    disabled={workspaceSaving}
                    className="input"
                  >
                    {ACCENT_CHOICES.map((choice) => (
                      <option key={choice.value} value={choice.value}>{choice.label}</option>
                    ))}
                  </select>
                  <p className="text-[11px] text-[var(--muted)]">
                    The colour used for highlights, links and buttons across your dashboard.
                  </p>
                </div>

                <div className="space-y-1">
                  <label htmlFor="workspace-topk" className="text-[var(--muted)]">How many file pieces to read when answering</label>
                  <select
                    id="workspace-topk"
                    value={workspace?.defaults?.topK ?? 3}
                    onChange={(e) => saveWorkspace({
                      ...(workspace || {}),
                      defaults: { ...(workspace?.defaults || {}), topK: Number(e.target.value) },
                    })}
                    disabled={workspaceSaving}
                    className="input"
                  >
                    {/* Include the saved value even when it is not a
                        preset (e.g. 7): otherwise the select renders
                        blank and misreports the effective setting. */}
                    {[...new Set([1, 3, 5, 10, workspace?.defaults?.topK ?? 3])]
                      .sort((a, b) => a - b)
                      .map((value) => (
                        <option key={value} value={value}>{value}</option>
                      ))}
                  </select>
                  <p className="text-[11px] text-[var(--muted)]">
                    When your agent answers from your files, this is how many pieces it
                    reads first. 3 is a good place to start.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-6 min-w-0">
            {/* System */}
            <div className="panel" id="system">
              <PanelHeader
                icon={<Server className="icon-lg" />}
                title="System status"
                subtitle="Technical details about this AgentFlow setup."
              />

              {systemLoading ? (
                <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
                  <Loader2 className="icon-xs animate-spin" />
                  Loading system status…
                </p>
              ) : systemError ? (
                <p className="text-xs text-[var(--danger)]">{systemError}</p>
              ) : system ? (
                <SystemDetails system={system} />
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}

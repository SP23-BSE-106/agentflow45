"use client";

import * as React from "react";
import { Globe, Key, Loader2 } from "lucide-react";
import { LLM_PROVIDERS, getProviderPreset } from "@/lib/llmProviders";
import { AppMark } from "@/components/icons/app-icons";

/**
 * The shared AI-key field: provider selector + key input + Check key.
 * Used by the create-agent page (Step 2) and Settings ("Your AI keys") so
 * both stay on the one preset registry (src/lib/llmProviders.ts).
 *
 * Hand-drawn marks exist for OpenRouter, NVIDIA, Hugging Face and Moonshot
 * only — every other preset gets a plain Key (Custom gets a Globe). No brand
 * mark is ever invented here.
 */

// Presets with a hand-drawn mark in src/components/icons/app-icons.tsx.
const BRAND_MARKS = new Set(["openrouter", "nvidia", "huggingface", "moonshot"]);

export type ProviderKeyFieldProps = {
  provider: string;
  onProviderChange: (id: string) => void;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  model: string;
  onModelChange: (value: string) => void;
  /** Use the signed-in account's saved provider key instead of prompting here. */
  useAccountKey?: boolean;
  /** Prefix for element ids, so the two uses on different pages never clash. */
  idPrefix: string;
};

export function ProviderKeyField({
  provider,
  onProviderChange,
  apiKey,
  onApiKeyChange,
  baseUrl,
  onBaseUrlChange,
  model,
  onModelChange,
  useAccountKey = false,
  idPrefix,
}: ProviderKeyFieldProps) {
  const [showKey, setShowKey] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [checkResult, setCheckResult] = React.useState<{ ok: boolean; message: string } | null>(null);

  const preset = getProviderPreset(provider) ?? LLM_PROVIDERS[0];

  // The model picker: the preset's known models, default first, plus an
  // "Other" text field for any model id the list does not carry. Empty
  // model state means "the preset's default" — the same convention the
  // save path already uses, so a default is never stored as a stale id.
  const models = preset.models ?? [];
  const currentModel = model.trim();
  const isListedModel = currentModel !== "" && models.includes(currentModel);
  const [otherPicked, setOtherPicked] = React.useState(false);
  // "Other" shows for Custom (no list at all), when the user picked Other,
  // or when the saved model is not one of the listed ids.
  const showOtherModel =
    preset.needsModel || otherPicked || (currentModel !== "" && !isListedModel);

  const pickProvider = (id: string) => {
    setCheckResult(null);
    setOtherPicked(false);
    // A model picked for one service is meaningless on another — back to
    // the new preset's default instead of carrying a stale model across.
    onModelChange("");
    onProviderChange(id);
  };

  const pickModel = (value: string) => {
    if (value === "__other__") {
      setOtherPicked(true);
      return;
    }
    setOtherPicked(false);
    // Picking the default stores empty — "use the default" — so a
    // default is never saved as a stale id.
    onModelChange(value === preset.defaultModel ? "" : value);
  };

  const handleCheck = async () => {
    if (!apiKey.trim()) {
      setCheckResult({ ok: false, message: "Enter your key first." });
      return;
    }
    setChecking(true);
    setCheckResult(null);
    try {
      const body: Record<string, string> = { provider: preset.id, key: apiKey.trim() };
      if (preset.needsBaseUrl && baseUrl.trim()) body.baseUrl = baseUrl.trim();
      // The picked model goes to the check for every preset, not just
      // Custom — a check that ignores the pick would bless a dead model.
      if (model.trim()) body.model = model.trim();
      const res = await fetch("/api/settings/llm-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        setCheckResult({ ok: true, message: "That key works." });
      } else if (res.status === 404) {
        // The check route is not in this build yet — the key itself is
        // still usable; only the check is unavailable.
        setCheckResult({ ok: false, message: "Key checking is not available yet." });
      } else {
        setCheckResult({
          ok: false,
          message:
            typeof data?.error === "string" && data.error.trim()
              ? data.error
              : "That key did not work.",
        });
      }
    } catch {
      setCheckResult({ ok: false, message: "Could not check the key right now. Try again." });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Provider selector — every preset in the shared registry. */}
      <div className="space-y-1.5">
        <label className="text-xs font-semibold text-[var(--muted)]">AI service</label>
        <div className="grid grid-cols-2 gap-1.5">
          {LLM_PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => pickProvider(p.id)}
              aria-pressed={provider === p.id}
              className={[
                "text-sm font-semibold px-2 py-1.5 rounded-sm border transition-all flex items-center gap-1.5 text-left",
                provider === p.id
                  ? "border-[var(--accent)] bg-[var(--surface-2)] text-[var(--accent)]"
                  : "border-[var(--border)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]",
              ].join(" ")}
            >
              {BRAND_MARKS.has(p.id) ? (
                <AppMark markKey={p.id} className="icon-xs shrink-0" />
              ) : p.id === "custom" ? (
                <Globe className="icon-xs shrink-0" />
              ) : (
                <Key className="icon-xs shrink-0" />
              )}
              {/* The grid is two narrow columns: the Custom preset's full
                  label ("Custom (OpenAI-compatible)") truncates to
                  "Custom (OpenAI-c…", so the button shows the short name.
                  The full meaning stays in the help text below. */}
              <span className="min-w-0 truncate">{p.id === "custom" ? "Custom" : p.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Base URL + model — only the Custom preset asks for these. */}
      {preset.needsBaseUrl && !useAccountKey && (
        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-base-url`} className="text-xs font-semibold text-[var(--muted)]">
            Web address
          </label>
          <input
            id={`${idPrefix}-base-url`}
            type="text"
            className="input font-mono"
            placeholder="https://your-service.example.com/v1"
            value={baseUrl}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            autoComplete="off"
          />
        </div>
      )}
      {/* Model picker — every preset, not just Custom. */}
      <div className="space-y-1.5">
        <label htmlFor={`${idPrefix}-model`} className="text-xs font-semibold text-[var(--muted)]">
          Model
        </label>
        {models.length > 0 && (
          <select
            id={`${idPrefix}-model`}
            className="input font-mono"
            value={showOtherModel ? "__other__" : currentModel || preset.defaultModel}
            onChange={(e) => pickModel(e.target.value)}
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value="__other__">Other — type a model name</option>
          </select>
        )}
        {showOtherModel && (
          <input
            id={models.length > 0 ? `${idPrefix}-model-other` : `${idPrefix}-model`}
            type="text"
            className="input font-mono"
            placeholder="Model name, e.g. gemini-3.5-flash-lite"
            value={model}
            onChange={(e) => onModelChange(e.target.value)}
            autoComplete="off"
          />
        )}
        <p className="text-xs text-[var(--muted)] leading-relaxed">
          Pick the model this service runs. Left alone it uses the service&apos;s default.
        </p>
      </div>

      {useAccountKey ? (
        <div className="space-y-1.5">
          <span className="text-xs font-semibold text-[var(--muted)]">API key</span>
          <p className="text-xs text-[var(--muted)] leading-relaxed">
            Signed-in runs look for your {preset.label} key in{" "}
            <a href="/dashboard/settings#ai-keys" className="text-[var(--accent)] hover:underline">
              Settings → Your AI keys
            </a>
            . Add it there if you have not saved it yet. The key is never added to this workflow.
          </p>
        </div>
      ) : (
        <>
          {/* Key input */}
          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-api-key`} className="text-xs font-semibold text-[var(--muted)]">
              Your key
            </label>
            <div className="relative">
              <input
                id={`${idPrefix}-api-key`}
                type={showKey ? "text" : "password"}
                className="input pr-16 font-mono"
                placeholder={preset.placeholder}
                value={apiKey}
                onChange={(e) => onApiKeyChange(e.target.value)}
                autoComplete="new-password"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 min-h-8 text-xs text-[var(--muted)] hover:text-[var(--text)] px-2 py-1.5 rounded-sm"
              >
                {showKey ? "Hide" : "Show"}
              </button>
            </div>
            <p className="text-xs text-[var(--muted)] leading-relaxed">
              {preset.keyHelp}{" "}
              {preset.keyUrl && (
                <a
                  href={preset.keyUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[var(--accent)] hover:underline"
                >
                  Where to get a key
                </a>
              )}
            </p>
          </div>

          {/* Check key */}
          <div className="space-y-1.5">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleCheck}
              disabled={checking}
            >
              {checking && <Loader2 className="icon-xs mr-1.5 animate-spin" />}
              Check key
            </button>
            {checking && (
              <p className="status-line">Checking… some services take up to 30 seconds to answer.</p>
            )}
            {checkResult && (
              <p className="status-line">
                <span className={`lamp ${checkResult.ok ? "lamp-ok" : "lamp-danger"}`} />
                {checkResult.message}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

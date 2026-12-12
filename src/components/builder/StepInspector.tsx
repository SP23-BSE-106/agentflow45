"use client";

/**
 * StepInspector — AF-022: the step inspector panel for the workflow builder.
 *
 * Clicking a step on the canvas opens this panel (the builder page wires
 * its selection into it). The fields come from the step's registry
 * description — the same source the Zod config schema in
 * `src/lib/nodes/schemas/` is derived from — so a property added to a
 * description appears here with the right control, and the Save-time
 * check is the same schema the engine trusts.
 *
 * Draft Save/Cancel, not live edit: the user edits a draft copy of the
 * node's config. Save validates the draft with `validateNodeConfig` and
 * only then hands the validated config to `onSave` (the page writes it
 * into canvas state; the existing auto-save carries it to the server).
 * Cancel discards the draft. An invalid draft is refused with a
 * plain-words message and the canvas keeps its last good config — the
 * step never holds a value its own schema rejects.
 *
 * Secrets: the credential section lists saved sign-ins by name only and
 * stores `config.credentials[type] = credentialId`. No secret value is
 * ever rendered, typed into a field here, or written into the workflow.
 * Adding a sign-in posts to the vault (`POST /api/credentials`) and the
 * new id is picked automatically.
 *
 * Pure helpers are exported for the phase-3 tests (node, no DOM):
 * `inspectorFieldKind`, `inspectorFieldsFor`,
 * `inspectorCredentialFields`, `commitInspectorConfig`,
 * `isInspectorDirty`.
 */

import * as React from "react";
import { ExternalLink, Play } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { FormFieldBuilder } from "@/components/builder/FormFieldBuilder";
// M-3a (MERGE-8): the picker's local copy is deleted; the shared
// component is imported directly from
// `components/credentials/CredentialPicker.tsx` (M-2). The phase-3 pin
// in tests/phase3/cases/step-inspector.cjs was re-pointed by the merge
// step to the shared `CredentialPicker` name.
import { CredentialPicker } from "@/components/credentials/CredentialPicker";
import { CREDENTIAL_TYPES } from "@/lib/credentials/types";
import type { NodeDescription, NodeProperty } from "@/lib/nodes";
import { validateNodeConfig } from "@/lib/nodes/schemas";

/** Properties whose string value reads better as a multi-line editor. */
const LONG_TEXT_PROPERTIES = new Set(["code", "body", "responseBody"]);

export type InspectorFieldKind =
  | "text"
  | "number"
  | "select"
  | "boolean"
  | "json"
  | "stringArray"
  | "collection"
  | "secret";

/** The control a property gets, from its registry type. */
export function inspectorFieldKind(prop: NodeProperty): InspectorFieldKind {
  switch (prop.type) {
    case "string":
      return "text";
    case "number":
      return "number";
    case "options":
      return "select";
    case "boolean":
      return "boolean";
    case "json":
      return "json";
    case "stringArray":
      return "stringArray";
    case "collection":
      return "collection";
    case "credentials":
      return "secret";
    default:
      return "text";
  }
}

/** Whether a property is shown for the current config values (same rule
 *  the builder page used for its panel: `displayOptions.show` / `hide`). */
export function isInspectorPropertyVisible(
  prop: NodeProperty,
  config: Record<string, unknown>,
): boolean {
  const show = prop.displayOptions?.show;
  if (show) {
    for (const [key, allowed] of Object.entries(show)) {
      if (!allowed.includes(config[key])) return false;
    }
  }
  const hide = prop.displayOptions?.hide;
  if (hide) {
    for (const [key, blocked] of Object.entries(hide)) {
      if (blocked.includes(config[key])) return false;
    }
  }
  return true;
}

export type InspectorField = {
  prop: NodeProperty;
  name: string;
  label: string;
  kind: InspectorFieldKind;
  required: boolean;
  options: Array<{ name: string; value: string }>;
  default: unknown;
  description: string;
  value: unknown;
};

/** The fields the inspector shows for a node, in description order,
 *  with the config's current value (or the property default) on each. */
export function inspectorFieldsFor(
  desc: NodeDescription,
  config: Record<string, unknown>,
): InspectorField[] {
  return desc.properties
    .filter((prop) => isInspectorPropertyVisible(prop, config))
    .map((prop) => ({
      prop,
      name: prop.name,
      label: prop.displayName,
      kind: inspectorFieldKind(prop),
      required: prop.required === true,
      options: prop.options ?? [],
      default: prop.default,
      description: prop.description ?? "",
      value: config[prop.name] ?? prop.default,
    }));
}

export type InspectorCredentialField = {
  credentialType: string;
  displayName: string;
  required: boolean;
};

/** The sign-ins a node needs, from its registry `credentials` — e.g.
 *  Gmail needs `googleOAuth2`, Slack needs `slackBotToken`. These are
 *  not config properties; they are the node's declared requirement. */
export function inspectorCredentialFields(desc: NodeDescription): InspectorCredentialField[] {
  return (desc.credentials ?? []).map((c) => ({
    credentialType: c.name,
    displayName: CREDENTIAL_TYPES[c.name]?.displayName ?? c.name,
    required: c.required !== false,
  }));
}

/** Turn a schema error into plain words. `validateNodeConfig` returns
 *  strings like `Gmail: operation — Expected number, received string` or
 *  `Gmail: operation — Gmail: "operation" is required — set it before the
 *  step can run.` — the node + field head stays, the Zod tail is
 *  translated; anything unrecognised is kept as-is, never dropped. */
export function toPlainInspectorError(error: string): string {
  const split = error.indexOf(" — ");
  if (split === -1) return error;
  const head = error.slice(0, split);
  const message = error.slice(split + 3);
  const typeMatch = message.match(/^(?:invalid input: )?expected (\w+), received (\w+)$/i);
  if (typeMatch) {
    const plain: Record<string, string> = {
      number: "a number",
      boolean: "yes or no",
      string: "text",
      object: "an object",
      array: "a list",
    };
    const expected = plain[typeMatch[1]] ?? typeMatch[1];
    return `${head} — must be ${expected} (it is ${typeMatch[2]} right now).`;
  }
  if (message.startsWith("Invalid enum value") || message.startsWith("Invalid option")) {
    return `${head} — must be one of the listed choices.`;
  }
  if (message.startsWith("Required")) {
    return `${head} — is required.`;
  }
  if (message.includes("is required")) {
    // The schema's own plain message, e.g. `"operation" is required — set
    // it before the step can run.` — strip the duplicated node prefix.
    const quoteAt = message.indexOf('"');
    if (quoteAt >= 0) return `${head} — ${message.slice(quoteAt)}`;
  }
  return error;
}

export type InspectorCommit =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Validate a draft against the node's Zod config schema. On success the
 * returned config is the schema's own output (declared defaults filled
 * for absent keys, unknown keys passed through untouched). On failure the
 * draft is refused in plain words and the caller keeps the last good
 * config — this function never mutates its input.
 */
export function commitInspectorConfig(
  nodeType: string,
  draft: Record<string, unknown>,
): InspectorCommit {
  const result = validateNodeConfig(nodeType, draft);
  if (result.ok) return { ok: true, config: result.config };
  return { ok: false, errors: result.errors.map(toPlainInspectorError) };
}

/** True when the draft differs from the saved config. */
export function isInspectorDirty(
  config: Record<string, unknown>,
  draft: Record<string, unknown>,
): boolean {
  return JSON.stringify(config) !== JSON.stringify(draft);
}

// ── Field controls ────────────────────────────────────────────────────

function fieldLabel(field: InspectorField) {
  return (
    <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
      {field.label}
      {field.required ? " *" : ""}
    </label>
  );
}

function fieldHint(field: InspectorField) {
  return field.description ? <p className="text-[10px] text-muted">{field.description}</p> : null;
}

const inputClass = "input w-full";

/** A JSON / collection field: free-form text that only reaches the draft
 *  when it parses. Invalid text stays on screen with a plain hint and is
 *  reported up (via `onValidity`) so Save stays blocked until it parses. */
function InspectorJsonField({
  field,
  value,
  onChange,
  onValidity,
}: {
  field: InspectorField;
  value: unknown;
  onChange: (next: unknown) => void;
  onValidity: (name: string, message: string | null) => void;
}) {
  const stringify = (v: unknown) => JSON.stringify(v ?? field.default, null, 2);
  const [text, setText] = React.useState(() => stringify(value));
  const [error, setError] = React.useState<string | null>(null);
  const [lastKey, setLastKey] = React.useState(() => JSON.stringify(value ?? field.default));
  const key = JSON.stringify(value ?? field.default);
  // Adopt an outside change (Cancel, or a new selection) — the React
  // documented "adjust state during render" pattern, not an effect.
  if (key !== lastKey) {
    setLastKey(key);
    setText(stringify(value));
    setError(null);
  }
  React.useEffect(() => {
    onValidity(field.name, error);
    // Unmount (e.g. the field hides behind another option) clears the
    // error, so a hidden field can never block Save.
    return () => onValidity(field.name, null);
  }, [field.name, error, onValidity]);
  return (
    <div className="space-y-1.5">
      {fieldLabel(field)}
      <textarea
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          try {
            onChange(JSON.parse(next));
            setError(null);
          } catch {
            setError("That isn't valid JSON yet — fix it before saving.");
          }
        }}
        spellCheck={false}
        className={`${inputClass} min-h-20 font-mono`}
      />
      {error ? <p className="text-[10px] text-[var(--danger)]">{error}</p> : fieldHint(field)}
    </div>
  );
}

/** One property's control, from its field kind. `value` is the draft's
 *  value for the property; `onChange` writes the draft only — nothing
 *  here touches canvas state. */
function InspectorPropertyField({
  field,
  value,
  onChange,
  onJsonValidity,
}: {
  field: InspectorField;
  value: unknown;
  onChange: (next: unknown) => void;
  onJsonValidity: (name: string, message: string | null) => void;
}) {
  if (field.name === "formFields") {
    // The hosted form's questions are built by clicking, not by typing
    // JSON (same stored FormFieldDef[] array as before).
    return <FormFieldBuilder value={value} onChange={(next) => onChange(next)} />;
  }

  if (field.kind === "select") {
    return (
      <div className="space-y-1.5">
        {fieldLabel(field)}
        <select
          value={typeof value === "string" ? value : String(field.default)}
          onChange={(e) => onChange(e.target.value)}
          className={inputClass}
        >
          {field.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.name}
            </option>
          ))}
        </select>
        {fieldHint(field)}
      </div>
    );
  }

  if (field.kind === "boolean") {
    return (
      <div className="space-y-1.5">
        <label className="flex items-center gap-2 text-xs text-foreground">
          <input
            type="checkbox"
            checked={value === true}
            onChange={(e) => onChange(e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
          />
          {field.label}
          {field.required ? " *" : ""}
        </label>
        {fieldHint(field)}
      </div>
    );
  }

  if (field.kind === "number") {
    // Text input (not number): a wrong value must stay visible so Save
    // can refuse it in plain words, instead of the browser silently
    // emptying the box.
    return (
      <div className="space-y-1.5">
        {fieldLabel(field)}
        <input
          type="text"
          inputMode="decimal"
          value={
            typeof value === "number" ? String(value) : typeof value === "string" ? value : ""
          }
          onChange={(e) => {
            const text = e.target.value;
            if (text.trim() === "") {
              onChange(undefined);
              return;
            }
            const parsed = Number(text);
            onChange(Number.isNaN(parsed) ? text : parsed);
          }}
          className={inputClass}
        />
        {fieldHint(field)}
      </div>
    );
  }

  if (field.kind === "json" || field.kind === "collection") {
    return (
      <InspectorJsonField field={field} value={value} onChange={onChange} onValidity={onJsonValidity} />
    );
  }

  if (field.kind === "stringArray") {
    const lines = Array.isArray(value) ? (value as unknown[]).join("\n") : "";
    return (
      <div className="space-y-1.5">
        {fieldLabel(field)}
        <textarea
          value={lines}
          onChange={(e) =>
            onChange(
              e.target.value
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
            )
          }
          placeholder="One value per line"
          className={`${inputClass} min-h-16`}
        />
        {fieldHint(field)}
      </div>
    );
  }

  if (field.kind === "secret") {
    // A `credentials`-type property: the stored value is only a saved
    // sign-in's id, never a secret. No description uses this type today;
    // the node-level credential section below is the picker for
    // integration nodes.
    return (
      <div className="space-y-1.5">
        {fieldLabel(field)}
        <input
          type="text"
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || undefined)}
          placeholder="Saved sign-in"
          className={inputClass}
        />
        <p className="text-[10px] text-muted">
          {field.description || "The saved sign-in for this service."}
        </p>
      </div>
    );
  }

  if (LONG_TEXT_PROPERTIES.has(field.name)) {
    return (
      <div className="space-y-1.5">
        {fieldLabel(field)}
        <textarea
          value={typeof value === "string" ? value : String(field.default ?? "")}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
          className={`${inputClass} min-h-24 font-mono`}
        />
        {fieldHint(field)}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {fieldLabel(field)}
      <input
        type="text"
        value={typeof value === "string" ? value : typeof value === "number" ? String(value) : ""}
        onChange={(e) => onChange(e.target.value)}
        placeholder={typeof field.default === "string" ? field.default : ""}
        className={inputClass}
      />
      {fieldHint(field)}
    </div>
  );
}

// ── Credential picker ────────────────────────────────────────────────
// M-3a (MERGE-8): the local `InspectorCredentialPicker` (its own load,
// its own `saveNew` — same validation, same POST /api/credentials,
// same `{ type, name, fields }` body as the builder page's copy) is
// deleted. The call site below renders the shared component, imported
// directly (see the import comment). One picker, one save flow, in
// `src/components/credentials/CredentialPicker.tsx` (M-2).

// ── Empty state ──────────────────────────────────────────────────────

/** Plain-words help for steps with no settings (moved from the builder
 *  page with the inspector: the webhook step's address lives on the
 *  agent page, the schedule lives there too, and the execute-workflow
 *  trigger gets its Test button here). */
function InspectorEmptyNote({
  nodeName,
  isRunning,
  onTestIt,
}: {
  nodeName: string;
  isRunning: boolean;
  onTestIt: () => void;
}) {
  if (nodeName === "webhook") {
    return (
      <div className="space-y-2">
        <p className="text-[10px] text-muted">
          This step has no settings here. Its web address lives on the agent page — open the
          Webhook section there to copy the address, listen for a test message, and see the
          last message that arrived.
        </p>
        <a
          href="/dashboard/agents#webhook"
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)] underline"
        >
          <ExternalLink className="icon-xs" />
          Open the Webhook section
        </a>
      </div>
    );
  }
  if (nodeName === "schedule") {
    return (
      <p className="text-[10px] text-muted">
        Nothing to set on this step. The timetable is set on the agent page.
      </p>
    );
  }
  if (nodeName === "manualTrigger") {
    return <p className="text-[10px] text-muted">Nothing to set here — press Run to start this flow.</p>;
  }
  if (nodeName === "errorTrigger") {
    return <p className="text-[10px] text-muted">Nothing to set on this step itself.</p>;
  }
  if (nodeName === "executeWorkflowTrigger") {
    return (
      <div className="space-y-2">
        <p className="text-[10px] text-muted">
          Another flow starts this one. When that flow reaches its “Run another flow” step and
          picks this flow, this flow runs from the start, and whatever the other flow sends
          arrives as the first message.
        </p>
        <p className="text-[10px] text-muted">
          Test it runs this flow once now, the same as pressing Run, using the words in “What
          to run it with” below.
        </p>
        <Button type="button" variant="outline" size="sm" disabled={isRunning} onClick={onTestIt}>
          <Play className="icon-xs mr-1.5" />
          {isRunning ? "Running…" : "Test it — run this flow once"}
        </Button>
      </div>
    );
  }
  return <p className="text-[10px] text-muted">Nothing to set on this step — place it and connect it.</p>;
}

// ── The inspector ────────────────────────────────────────────────────

/**
 * Three-way merge for an inspector save (AF-022). The inspector edits a
 * snapshot (`initial`) of the node's config; meanwhile the live config
 * may have moved — the HTTP headers editor below the fields writes
 * straight to canvas state, and the error/retry fields do too. A key
 * the inspector never touched (validated value still equals the
 * snapshot) keeps the live value; a key the inspector changed wins;
 * keys only in the live config are kept. Without this, saving the
 * inspector would silently revert a headers edit made while the draft
 * was open.
 */
export function mergeInspectorSave(
  initial: Record<string, unknown>,
  live: Record<string, unknown>,
  validated: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...live };
  for (const [key, value] of Object.entries(validated)) {
    const touched = JSON.stringify(value) !== JSON.stringify(initial[key]);
    const liveMoved = JSON.stringify(live[key]) !== JSON.stringify(initial[key]);
    if (!touched && liveMoved) continue; // keep the live value
    merged[key] = value;
  }
  return merged;
}

export type StepInspectorProps = {
  nodeId: string;
  desc: NodeDescription;
  config: Record<string, unknown>;
  isRunning: boolean;
  onTestIt: () => void;
  /** Called only with a validated config (see `commitInspectorConfig`).
   *  The second argument is the config the draft was derived from, so
   *  the page can three-way merge (see `mergeInspectorSave`) instead of
   *  overwriting a change made elsewhere while the draft was open. */
  onSave: (config: Record<string, unknown>, baseConfig: Record<string, unknown>) => void;
  /** Page-owned pickers (Ask teammate, Execute Workflow) — the inspector
   *  asks the page first; a null return falls back to the generic field. */
  renderSpecialField?: (
    prop: NodeProperty,
    value: unknown,
    onChange: (next: unknown) => void,
  ) => React.ReactNode | null;
  /** Page-owned extras rendered below the fields (e.g. the HTTP Request
   *  headers editor). */
  extra?: React.ReactNode;
};

export function StepInspector({
  nodeId,
  desc,
  config,
  isRunning,
  onTestIt,
  onSave,
  renderSpecialField,
  extra,
}: StepInspectorProps) {
  const [draft, setDraft] = React.useState<Record<string, unknown>>(() => ({ ...config }));
  const [jsonErrors, setJsonErrors] = React.useState<Record<string, string>>({});
  const [saveErrors, setSaveErrors] = React.useState<string[] | null>(null);
  const [justSaved, setJustSaved] = React.useState(false);
  // The config the draft was last derived from. The draft is "dirty"
  // against this base, not against the live config prop: the live
  // config may move under the inspector (a save, or the headers editor
  // below the fields), and that movement must neither mark an untouched
  // draft dirty nor silently overwrite an in-progress edit.
  const [baseConfig, setBaseConfig] = React.useState<Record<string, unknown>>(() => ({ ...config }));

  // Adopt an outside change to the saved config — but only while the
  // draft is untouched, so an in-progress edit is never silently
  // overwritten. Done during render (the supported "adjusting state
  // when a prop changes" pattern), not in an effect.
  if (config !== baseConfig && !isInspectorDirty(baseConfig, draft)) {
    setBaseConfig(config);
    setDraft({ ...config });
  }

  const dirty = isInspectorDirty(baseConfig, draft);
  const fields = React.useMemo(() => inspectorFieldsFor(desc, draft), [desc, draft]);
  const credentialFields = React.useMemo(() => inspectorCredentialFields(desc), [desc]);
  const isAdvancedField = (field: InspectorField) =>
    field.kind === "json" ||
    field.kind === "collection" ||
    LONG_TEXT_PROPERTIES.has(field.name) ||
    field.name === "expression";
  const basicFields = fields.filter((field) => !isAdvancedField(field));
  const advancedFields = fields.filter(isAdvancedField);

  const reportJsonValidity = React.useCallback((name: string, message: string | null) => {
    setJsonErrors((prev) => {
      if (message === null) {
        if (!(name in prev)) return prev;
        const next = { ...prev };
        delete next[name];
        return next;
      }
      if (prev[name] === message) return prev;
      return { ...prev, [name]: message };
    });
  }, []);

  const updateDraft = (patch: Record<string, unknown>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setJustSaved(false);
    setSaveErrors(null);
  };

  const save = () => {
    const badJson = Object.entries(jsonErrors);
    if (badJson.length > 0) {
      setSaveErrors(badJson.map(([name, message]) => `${name} — ${message}`));
      return;
    }
    const result = commitInspectorConfig(desc.name, draft);
    if (!result.ok) {
      // Refused: the canvas keeps its last good config, the draft stays
      // editable with the bad values still visible.
      setSaveErrors(result.errors);
      return;
    }
    setSaveErrors(null);
    setJustSaved(true);
    // The draft is now clean against the validated config; the page
    // merges it over the live config (three-way — see
    // `mergeInspectorSave`), and the new live config is adopted above.
    setDraft({ ...result.config });
    setBaseConfig({ ...result.config });
    onSave(result.config, baseConfig);
  };

  const cancel = () => {
    setDraft({ ...config });
    setBaseConfig({ ...config });
    setJsonErrors({});
    setSaveErrors(null);
    setJustSaved(false);
  };

  const credentialsValue =
    draft.credentials && typeof draft.credentials === "object" && !Array.isArray(draft.credentials)
      ? (draft.credentials as Record<string, string>)
      : {};

  const renderField = (field: InspectorField) => {
    const special = renderSpecialField?.(field.prop, field.value, (next) =>
      updateDraft({ [field.name]: next }),
    );
    if (special !== null && special !== undefined) return special;
    return (
      <InspectorPropertyField
        key={field.name}
        field={field}
        value={field.value}
        onChange={(next) => updateDraft({ [field.name]: next })}
        onJsonValidity={reportJsonValidity}
      />
    );
  };

  return (
    <div className="space-y-4" data-inspector-node={nodeId}>
      <div className="space-y-1.5">
        <span className="text-[10px] font-semibold text-muted uppercase tracking-wider">
          {desc.displayName} settings
        </span>
        <p className="text-[10px] text-muted">
          {desc.description ??
            "These fields come from the node itself. What you set here is saved with the node and used when the workflow runs."}
        </p>
      </div>

      {fields.length === 0 && credentialFields.length === 0 ? (
        <InspectorEmptyNote nodeName={desc.name} isRunning={isRunning} onTestIt={onTestIt} />
      ) : (
        <>
          {basicFields.map((field) => (
            <React.Fragment key={field.name}>{renderField(field)}</React.Fragment>
          ))}
          {advancedFields.length > 0 && (
            <details className="bg-surface-2 rounded-md px-3 py-2">
              <summary className="cursor-pointer text-[11px] font-semibold text-[var(--text)]">
                More options
              </summary>
              <div className="space-y-4 pt-3">
                <p className="text-[10px] text-muted">
                  Advanced. These fields hold code or structured text — most flows don&apos;t need them.
                </p>
                {advancedFields.map((field) => (
                  <React.Fragment key={field.name}>{renderField(field)}</React.Fragment>
                ))}
              </div>
            </details>
          )}
          {credentialFields.length > 0 && (
            <div className="space-y-4 border-t border-[var(--border)] pt-4">
              {credentialFields.map((cred) => (
                <CredentialPicker
                  key={cred.credentialType}
                  types={[cred.credentialType]}
                  value={
                    typeof credentialsValue[cred.credentialType] === "string"
                      ? { [cred.credentialType]: credentialsValue[cred.credentialType] }
                      : {}
                  }
                  onChange={(next) => {
                    const nextCredentials = { ...credentialsValue };
                    const picked = next[cred.credentialType];
                    if (picked === undefined) delete nextCredentials[cred.credentialType];
                    else nextCredentials[cred.credentialType] = picked;
                    updateDraft({ credentials: nextCredentials });
                  }}
                  required={cred.required}
                  emptyOptionLabel="None — this step can't run without one"
                />
              ))}
            </div>
          )}
        </>
      )}

      {extra}

      {saveErrors && saveErrors.length > 0 && (
        <div className="space-y-1 rounded-md border border-[var(--danger)] px-3 py-2" role="alert">
          <p className="text-[11px] font-semibold text-[var(--danger)]">
            This step can&apos;t be saved yet:
          </p>
          {saveErrors.map((message) => (
            <p key={message} className="text-[11px] text-[var(--danger)]">
              {message}
            </p>
          ))}
          <p className="text-[10px] text-muted">
            Fix the values above and save again — the step still has its last good settings.
          </p>
        </div>
      )}

      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="text-xs"
          disabled={!dirty || Object.keys(jsonErrors).length > 0}
          onClick={save}
        >
          Save step
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="text-xs"
          disabled={!dirty}
          onClick={cancel}
        >
          Cancel
        </Button>
        {justSaved && !dirty && (
          <span className="text-[11px] text-muted">Saved.</span>
        )}
        {!dirty && !justSaved && (
          <span className="text-[11px] text-muted">No changes.</span>
        )}
      </div>
    </div>
  );
}

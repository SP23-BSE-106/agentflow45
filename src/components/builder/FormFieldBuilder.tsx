"use client";

/**
 * FormFieldBuilder — build a hosted form's questions by clicking (Lane C, T3).
 *
 * The Form Trigger node used to store its fields as raw JSON typed into a
 * textarea (`formFields`, type `json`). This replaces that box: add a
 * question, pick what kind of answer it takes from a dropdown, type the
 * question words, tick "Must answer" when it is required. No JSON anywhere.
 *
 * What is stored is unchanged — the same `FormFieldDef[]` array
 * (`{ name, label, type, required, options? }`) the hosted form page
 * (`/form/[workflowId]`, via `getFormDefinition` in `@/lib/triggers/forms`)
 * already reads. The `name` is an internal key derived from the question
 * when the question is added; the user never types it, and renaming the
 * question words later keeps the same key so past answers still line up.
 */

import * as React from "react";
import { Plus, X } from "lucide-react";

import { Button } from "@/components/ui/Button";
import type { FormFieldDef, FormFieldType } from "@/lib/triggers/forms";

/** Plain-words choices for the answer-kind dropdown. */
const FIELD_TYPE_CHOICES: { value: FormFieldType; label: string }[] = [
  { value: "text", label: "Short answer" },
  { value: "email", label: "Email address" },
  { value: "number", label: "Number" },
  { value: "textarea", label: "Long answer" },
  { value: "boolean", label: "Yes / No" },
  { value: "select", label: "Pick from a list" },
];

const FIELD_TYPES: FormFieldType[] = FIELD_TYPE_CHOICES.map((choice) => choice.value);

/** Keep only well-formed stored fields; a half-saved or hand-edited value degrades to an empty list. Exported so the submissions list can match answers to their questions. */
export function normaliseFormFields(value: unknown): FormFieldDef[] {
  if (!Array.isArray(value)) return [];
  const fields: FormFieldDef[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.name !== "string" || !item.name.trim()) continue;
    const type =
      typeof item.type === "string" && (FIELD_TYPES as string[]).includes(item.type)
        ? (item.type as FormFieldType)
        : "text";
    fields.push({
      name: item.name.trim(),
      // Keep the label exactly as typed (including a trailing space
      // mid-word and an empty label on a just-added question): trimming
      // here made the controlled input snap back on every keystroke.
      label: typeof item.label === "string" ? item.label : item.name.trim(),
      type,
      required: item.required === true,
      options: Array.isArray(item.options)
        ? item.options.filter((o): o is string => typeof o === "string" && o.trim() !== "")
        : undefined,
    });
  }
  return fields;
}

/** Internal key for a new question: question words turned into one safe word, made unique among the questions already on the form. */
function keyFor(label: string, taken: Set<string>): string {
  const base =
    label
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "question";
  let name = base;
  let n = 2;
  while (taken.has(name)) {
    name = `${base}_${n}`;
    n += 1;
  }
  return name;
}

function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "—";
  return JSON.stringify(value);
}

/** Choices, one per line, with local text so Enter can start a new
 *  line (the stored list drops empty lines, so a fully controlled box
 *  snapped back and a second choice was untypable). */
function OptionsField({
  options,
  onChange,
}: {
  options: string[];
  onChange: (next: string[]) => void;
}) {
  const shown = options.join("\n");
  const [text, setText] = React.useState(shown);
  const [lastShown, setLastShown] = React.useState(shown);
  const [emitted, setEmitted] = React.useState<string | null>(null);
  if (shown !== lastShown) {
    setLastShown(shown);
    if (shown !== emitted) setText(shown);
  }
  return (
    <div className="space-y-1.5">
      <textarea
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const parsed = next
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
          setEmitted(parsed.join("\n"));
          onChange(parsed);
        }}
        placeholder={"One choice per line, e.g.\nMorning\nAfternoon\nEvening"}
        className="input min-h-16 w-full"
        aria-label="Choices for this question, one per line"
      />
      <p className="text-[10px] text-muted">
        One choice per line — people pick one from this list.
      </p>
    </div>
  );
}

export function FormFieldBuilder({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (next: FormFieldDef[]) => void;
}) {
  const fields = normaliseFormFields(value);

  const addField = () => {
    const taken = new Set(fields.map((field) => field.name));
    const label = `Question ${fields.length + 1}`;
    onChange([...fields, { name: keyFor(label, taken), label: "", type: "text", required: false }]);
  };

  const updateField = (index: number, patch: Partial<FormFieldDef>) => {
    onChange(fields.map((field, i) => (i === index ? { ...field, ...patch } : field)));
  };

  const removeField = (index: number) => {
    onChange(fields.filter((_, i) => i !== index));
  };

  return (
    <div className="space-y-1.5">
      <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
        Questions on the form
      </label>
      <p className="text-[10px] text-muted">
        These are the questions people answer on your form. Add one at a time — no code needed.
      </p>

      {fields.length === 0 ? (
        <p className="text-[10px] text-muted">
          No questions yet — add your first question below. If you add no questions, the form shows
          one box called “Your message”.
        </p>
      ) : (
        <div className="space-y-2">
          {fields.map((field, index) => (
            <div
              key={field.name}
              className="space-y-2 rounded-md bg-surface-2 p-3"
            >
              <input
                type="text"
                value={field.label}
                onChange={(e) => updateField(index, { label: e.target.value })}
                placeholder="Question, e.g. Your name"
                className="input w-full"
              />
              {field.label.trim() === "" && (
                <p className="text-[10px] text-muted">
                  Add the question words so people know what to answer.
                </p>
              )}
              <div className="flex items-center gap-2">
                <select
                  value={field.type}
                  onChange={(e) =>
                    updateField(index, { type: e.target.value as FormFieldType })
                  }
                  className="select min-w-0 flex-1"
                  aria-label="What kind of answer this question takes"
                >
                  {FIELD_TYPE_CHOICES.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
                </select>
                <label className="flex shrink-0 items-center gap-1.5 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={field.required === true}
                    onChange={(e) => updateField(index, { required: e.target.checked })}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                  Must answer
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => removeField(index)}
                  className="shrink-0 text-xs"
                  aria-label={`Remove question ${field.label || index + 1}`}
                >
                  <X className="icon-xs" />
                  Remove
                </Button>
              </div>
              {field.type === "select" && (
                <OptionsField
                  options={field.options ?? []}
                  onChange={(options) => updateField(index, { options })}
                />
              )}
            </div>
          ))}
        </div>
      )}

      <Button type="button" variant="outline" size="sm" onClick={addField}>
        <Plus className="icon-xs mr-1.5" />
        Add a question
      </Button>
    </div>
  );
}

/** Plain-words rendering of one submitted answer value (shared with the submissions list). */
export function formAnswerText(value: unknown): string {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return valueText(value);
}

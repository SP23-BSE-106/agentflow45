"use client";

import * as React from "react";
import { FileText, Trash2, UploadCloud } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Shared drag-and-drop file picker (lane D2).
 *
 * One component for every file input in the app: drop files onto it, or
 * tap/click it to browse (phones have no drag — tap still opens the picker).
 * It changes the interaction only: files are handed to the parent's
 * `onFiles` exactly as the old `<input type="file">` handed them over, and
 * the parent keeps its own upload path, size rules and list. The only rules
 * enforced here are the ones the replaced input already had — the same
 * `accept` string, the same `multiple`, and the server's 20 MB cap (or the
 * smaller cap the caller passes, e.g. 2 MB for the profile photo).
 */

export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB — the /api/rag/upload cap

export type DropZoneFileItem = {
  id: string;
  name: string;
  /** Pre-formatted size, e.g. "12 KB" — the parent formats it, as before. */
  size: string;
  /** One plain-words line under the name, e.g. "Added to your knowledge base". */
  statusText?: string;
};

export type DropZoneProps = {
  /** Exactly the accept string the replaced input used. */
  accept: string;
  multiple?: boolean;
  /** Largest file accepted, in bytes. Defaults to the 20 MB server cap. */
  maxSizeBytes?: number;
  disabled?: boolean;
  /** Called with the accepted files, in the order they were added. */
  onFiles: (files: File[]) => void;
  title?: string;
  hint?: string;
  /** Optional controlled list rendered under the drop area, with remove. */
  files?: DropZoneFileItem[];
  onRemoveFile?: (id: string) => void;
  /** Smaller padding/icon, for tight spots (testing sandbox). */
  compact?: boolean;
  /** data-testid on the drop area, for the headless drop probe. */
  testId?: string;
};

/** True when the file passes one entry of an accept string (".pdf" or "image/png"). */
export function fileMatchesAccept(file: File, accept: string): boolean {
  const parts = accept
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return true;
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  return parts.some((p) => {
    if (p.startsWith(".")) return name.endsWith(p);
    if (p.endsWith("/*")) return type.startsWith(p.slice(0, -1));
    return type === p;
  });
}

/** Plain-words label for an accept string: ".txt,.md" -> "TXT and MD", "image/png,image/jpeg" -> "PNG or JPG". */
export function describeAccept(accept: string): string {
  const parts = accept
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const words = [
    ...new Set(
      parts.map((p) => {
        if (p.startsWith(".")) return p.slice(1).toUpperCase();
        if (p === "image/jpeg" || p === "image/jpg") return "JPG";
        if (p === "image/png") return "PNG";
        if (p.endsWith("/*")) return `${p.slice(0, -2).toUpperCase()} files`;
        return p.toUpperCase();
      }),
    ),
  ];
  if (words.length === 0) return "files";
  if (words.length === 1) return words[0];
  const allMime = parts.every((p) => p.includes("/"));
  if (allMime) return words.join(" or ");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

export function DropZone({
  accept,
  multiple = false,
  maxSizeBytes = DEFAULT_MAX_FILE_BYTES,
  disabled = false,
  onFiles,
  title = "Drop files here, or tap to browse",
  hint,
  files,
  onRemoveFile,
  compact = false,
  testId,
}: DropZoneProps) {
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const dragCountRef = React.useRef(0);
  const [isDragging, setIsDragging] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const hintId = React.useId();
  const errorId = React.useId();

  const handleIncoming = React.useCallback(
    (incoming: FileList | File[] | null) => {
      if (!incoming || incoming.length === 0 || disabled) return;
      const all = Array.from(incoming);
      const accepted: File[] = [];
      const problems: string[] = [];
      for (const file of all) {
        if (!fileMatchesAccept(file, accept)) {
          problems.push(
            `“${file.name}” won’t work here — this takes ${describeAccept(accept)} files.`,
          );
          continue;
        }
        if (file.size > maxSizeBytes) {
          problems.push(
            `“${file.name}” is ${formatSize(file.size)} — files must be under ${formatSize(maxSizeBytes)}.`,
          );
          continue;
        }
        accepted.push(file);
      }
      // Single-file zones take the first good file and say so plainly.
      let kept = accepted;
      if (!multiple && accepted.length > 1) {
        kept = accepted.slice(0, 1);
        problems.push("Only one file at a time — we took the first one.");
      }
      setError(problems.length > 0 ? problems.join(" ") : null);
      if (kept.length > 0) onFiles(kept);
    },
    [accept, maxSizeBytes, multiple, disabled, onFiles],
  );

  const openPicker = () => {
    if (!disabled) inputRef.current?.click();
  };

  const onDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (disabled) return;
    if (!e.dataTransfer.types.includes("Files")) return;
    dragCountRef.current += 1;
    setIsDragging(true);
  };

  const onDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (disabled) return;
    dragCountRef.current = Math.max(0, dragCountRef.current - 1);
    if (dragCountRef.current === 0) setIsDragging(false);
  };

  const onDragOver = (e: React.DragEvent) => {
    // preventDefault is what lets the drop fire at all.
    e.preventDefault();
    e.stopPropagation();
    if (!disabled && e.dataTransfer.types.includes("Files")) setIsDragging(true);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCountRef.current = 0;
    setIsDragging(false);
    if (disabled) return;
    handleIncoming(e.dataTransfer.files);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openPicker();
    }
  };

  return (
    <div className="space-y-2">
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label={title}
        aria-describedby={hint ? hintId : undefined}
        data-testid={testId}
        onClick={openPicker}
        onKeyDown={onKeyDown}
        onDragEnter={onDragEnter}
        onDragLeave={onDragLeave}
        onDragOver={onDragOver}
        onDrop={onDrop}
        onDragEnd={() => {
          dragCountRef.current = 0;
          setIsDragging(false);
        }}
        className={cn(
          "w-full border border-dashed rounded-sm flex flex-col items-center justify-center text-center transition-colors",
          compact ? "px-3 py-3" : "px-4 py-6",
          disabled
            ? "opacity-60 cursor-not-allowed border-[var(--border-strong)]"
            : "cursor-pointer border-[var(--border-strong)] hover:border-[var(--accent)]",
          isDragging && !disabled && "border-[var(--accent)] bg-accent-muted",
        )}
      >
        <input
          ref={inputRef}
          type="file"
          className="hidden"
          accept={accept}
          multiple={multiple}
          disabled={disabled}
          onChange={(e) => {
            handleIncoming(e.target.files);
            // Reset so picking the same file again still fires onChange.
            e.target.value = "";
          }}
        />
        <UploadCloud
          className={cn(
            compact ? "h-6 w-6 mb-1.5" : "h-8 w-8 mb-2",
            isDragging && !disabled ? "text-[var(--accent)]" : "text-[var(--muted)]",
          )}
          aria-hidden
        />
        <span className="text-xs font-semibold text-[var(--text)]">
          {isDragging ? "Drop it here" : title}
        </span>
        {hint && (
          <span id={hintId} className="text-[11px] text-[var(--muted)] mt-1">
            {hint}
          </span>
        )}
      </div>

      {error && (
        <p id={errorId} role="alert" className="text-[11px] text-[var(--danger)]">
          {error}
        </p>
      )}

      {files && files.length > 0 && (
        <div className="space-y-2" aria-label="Added files">
          {files.map((file) => (
            <div
              key={file.id}
              className="flex items-start justify-between gap-2 rounded-sm bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="flex min-w-0 items-start gap-2">
                <FileText className="mt-0.5 icon-xs text-[var(--accent)]" aria-hidden />
                <div className="min-w-0">
                  <p className="truncate text-[10px] font-semibold text-[var(--text)]">{file.name}</p>
                  <p className="text-[9px] text-[var(--muted)]">{file.size}</p>
                  {file.statusText && (
                    <p className="text-[9px] text-[var(--muted)]">{file.statusText}</p>
                  )}
                </div>
              </div>
              {onRemoveFile && (
                <button
                  type="button"
                  onClick={() => onRemoveFile(file.id)}
                  aria-label={`Remove ${file.name}`}
                  className="text-[var(--muted)] transition hover:text-[var(--danger)]"
                >
                  <Trash2 className="icon-xs" aria-hidden />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

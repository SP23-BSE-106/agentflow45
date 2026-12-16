"use client";

import * as React from "react";
import { FileText, Trash2, RefreshCw, X } from "lucide-react";
import { DropZone } from "@/components/ui/DropZone";
import { Button } from "@/components/ui/Button";

/**
 * Files panel — the agent's knowledge files, docked in the builder.
 *
 * This is the "files editing" half of the live/files merge (CANVAS-CONTRACT
 * C2c): the same documents the RAG page's Files tab manages, shown where the
 * workflow is edited, so there is no separate trip to the RAG page.
 * Detach-only (2026-12-16): removing a file here unlinks it from this
 * agent via onDetachDocument and never deletes it — real deletion
 * happens only in the Files section (/dashboard/rag).
 * Allowed types are the server's allow-list (.txt .md .pdf .json .csv).
 * A guest (401) sees a plain-words note, never a redirect to /login:
 * the builder must not yank a guest out of their work.
 */

interface FilesPanelDocument {
  id: string;
  name: string;
  preview: string;
  chunks: number;
  embedded: number;
  createdAt: string;
}

const ACCEPT = ".txt,.md,.pdf,.json,.csv";

export function FilesPanel({
  onClose,
  onDetachDocument,
}: {
  onClose: () => void;
  /** Detach a file from this agent only (never deletes the file). */
  onDetachDocument?: (documentId: string) => void;
}) {
  const [documents, setDocuments] = React.useState<FilesPanelDocument[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [needsLogin, setNeedsLogin] = React.useState(false);
  const [notice, setNotice] = React.useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [uploadingName, setUploadingName] = React.useState<string | null>(null);
  const [reindexing, setReindexing] = React.useState(false);

  const fetchDocuments = React.useCallback(async () => {
    try {
      const res = await fetch("/api/rag/upload", { credentials: "include" });
      if (res.status === 401) {
        setNeedsLogin(true);
        return;
      }
      if (!res.ok) throw new Error("Could not load your files.");
      const data = await res.json().catch(() => ({}));
      setDocuments(Array.isArray(data.documents) ? data.documents : []);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : "Could not load your files." });
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    // Awaited: the state updates inside fetchDocuments happen after the
    // fetch resolves, not synchronously in the effect body. (Same shape
    // as the RAG page's mount load, which the linter accepts.)
    void (async () => {
      await fetchDocuments();
    })();
  }, [fetchDocuments]);

  const handleFiles = async (files: File[]) => {
    setNotice(null);
    for (const file of files) {
      setUploadingName(file.name);
      try {
        const form = new FormData();
        form.append("file", file);
        form.append("name", file.name);
        const res = await fetch("/api/rag/upload", { method: "POST", body: form, credentials: "include" });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          setNeedsLogin(true);
          setNotice({ kind: "error", text: "Log in to add files." });
          return;
        }
        if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not add that file.");
        setNotice({ kind: "info", text: `"${file.name}" added to Your Files. Pick it in a Your-files step to let this agent read it.` });
      } catch (err) {
        setNotice({ kind: "error", text: err instanceof Error ? err.message : "Could not add that file." });
      } finally {
        setUploadingName(null);
      }
    }
    void fetchDocuments();
  };

  // Detach-only (2026-12-16): removing a file here unlinks it from
  // this agent; the file stays in Your Files. Real deletion happens
  // only in the Files section (/dashboard/rag).
  const handleDelete = (doc: FilesPanelDocument) => {
    if (!window.confirm(`Remove "${doc.name}" from this agent? The file stays in Your Files.`)) return;
    onDetachDocument?.(doc.id);
    setNotice({ kind: "info", text: `"${doc.name}" removed from this agent. It is still in Your Files.` });
  };

  const handleReindex = async () => {
    setReindexing(true);
    setNotice(null);
    try {
      const res = await fetch("/api/rag/reindex", { method: "POST", credentials: "include" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Re-reading the files failed.");
      setNotice({ kind: "info", text: `Re-read ${data.reindexed ?? 0} of ${data.total ?? 0} files.` });
      void fetchDocuments();
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : "Re-reading the files failed." });
    } finally {
      setReindexing(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col border-b border-[var(--border)]" data-testid="files-panel">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="text-xs font-bold uppercase tracking-wide text-[var(--text)]">
          Files {documents.length > 0 && <span className="text-muted normal-case">· {documents.length}</span>}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onClose}
          aria-label="Close files panel"
        >
          <X className="icon-xs" />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {needsLogin ? (
          <p className="text-xs leading-relaxed text-muted">
            Log in to manage files. An agent reads only the files selected for it in its &ldquo;Your files&rdquo; step.
          </p>
        ) : (
          <>
            <DropZone accept={ACCEPT} multiple onFiles={(files) => void handleFiles(files)} />
            <p className="mt-2 text-[10px] leading-relaxed text-muted">
              Drop a file here or tap to pick one. Text, Markdown, PDF, JSON or CSV — up to 20 MB each. This
              agent reads only the files selected in its &ldquo;Your files&rdquo; step — removing a file here
              detaches it from this agent; delete files for good in Your Files.
            </p>
            {uploadingName && (
              <p className="mt-2 text-xs text-[var(--text)]">Adding &ldquo;{uploadingName}&rdquo;…</p>
            )}
            {notice && (
              <p
                className={`mt-2 text-xs leading-relaxed ${
                  notice.kind === "error" ? "text-[var(--danger)]" : "text-[var(--text)]"
                }`}
              >
                {notice.text}
              </p>
            )}
            {loading ? (
              <p className="mt-3 text-xs text-muted">Loading your files…</p>
            ) : documents.length === 0 ? (
              <p className="mt-3 text-xs leading-relaxed text-muted">
                No files yet. Add one above, then select it in a Your-files step.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {documents.map((doc) => (
                  <li
                    key={doc.id}
                    className="flex items-center gap-2 rounded-sm bg-surface-2 px-2.5 py-2"
                  >
                    <FileText className="icon-xs shrink-0 text-[var(--accent)]" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold text-[var(--text)]">{doc.name}</span>
                      <span className="block text-[10px] text-muted">
                        {doc.chunks} part{doc.chunks === 1 ? "" : "s"}
                        {doc.embedded > 0 && ` · ${doc.embedded} searchable`}
                      </span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => handleDelete(doc)}
                      aria-label={`Remove ${doc.name} from this agent`}
                      title={`Remove ${doc.name} from this agent (file stays in Your Files)`}
                      className="shrink-0 hover:text-[var(--danger)]"
                    >
                      <Trash2 className="icon-xs" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {documents.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleReindex()}
                disabled={reindexing}
                className="mt-3"
              >
                <RefreshCw className={`icon-xs ${reindexing ? "animate-spin" : ""}`} />
                {reindexing ? "Re-reading…" : "Re-read all files"}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

"use client";

import * as React from "react";
import { Headphones, Loader2, MessageCircle, Send, X } from "lucide-react";

type ChatMessage = {
  role: "user" | "assistant";
  text: string;
};

type SupportReply = {
  output: string;
  suggestions: string[];
};

async function requestSupport(body: Record<string, unknown>): Promise<SupportReply> {
  const response = await fetch("/api/support-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);

  if (!response.ok || typeof data?.output !== "string") {
    throw new Error(
      typeof data?.error === "string" ? data.error : "Support chat is temporarily unavailable.",
    );
  }

  return {
    output: data.output,
    suggestions: Array.isArray(data.suggestions)
      ? data.suggestions.filter((item: unknown): item is string => typeof item === "string").slice(0, 6)
      : [],
  };
}

export function SupportChatWidget() {
  const [open, setOpen] = React.useState(false);
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [suggestions, setSuggestions] = React.useState<string[]>([]);
  const [input, setInput] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const openingRequested = React.useRef(false);

  React.useEffect(() => {
    if (!open || openingRequested.current) return;
    openingRequested.current = true;
    setLoading(true);
    setError("");

    void requestSupport({ opening: true })
      .then((reply) => {
        setMessages([{ role: "assistant", text: reply.output }]);
        setSuggestions(reply.suggestions);
      })
      .catch((reason: unknown) => {
        // Let a later reopen retry the opening instead of leaving a
        // permanently dead chat after one transient failure.
        openingRequested.current = false;
        setError(reason instanceof Error ? reason.message : "Support chat is temporarily unavailable.");
      })
      .finally(() => setLoading(false));
  }, [open]);

  const sendMessage = async (value: string) => {
    const text = value.trim();
    if (!text || loading) return;

    const history = messages.map(({ role, text: messageText }) => ({ role, text: messageText }));
    setMessages((current) => [...current, { role: "user", text }]);
    setInput("");
    setSuggestions([]);
    setLoading(true);
    setError("");

    try {
      const reply = await requestSupport({ input: text, history });
      setMessages((current) => [...current, { role: "assistant", text: reply.output }]);
      setSuggestions(reply.suggestions);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Support chat is temporarily unavailable.");
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendMessage(input);
  };

  return (
    <div className="fixed bottom-4 right-4 z-[80]">
      {open && (
        <section
          aria-label="AgentFlow customer support chat"
          className="mb-3 flex h-[min(34rem,calc(100dvh-6rem))] w-[calc(100vw-2rem)] max-w-sm flex-col overflow-hidden rounded-md border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] shadow-2xl"
        >
          <header className="flex items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface-2)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--accent)]">
                <Headphones className="h-4 w-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-sm font-semibold">AgentFlow Support</h2>
                <p className="text-[11px] text-[var(--muted)]">Ask us a support question</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-sm p-2 text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--text)]"
              aria-label="Close support chat"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </header>

          <div className="flex-1 space-y-3 overflow-y-auto p-4" aria-live="polite">
            {messages.length === 0 && !loading && !error && (
              <p className="text-sm leading-relaxed text-[var(--muted)]">
                Open the chat to get started.
              </p>
            )}
            {messages.map((message, index) => (
              <div
                key={`${message.role}-${index}`}
                className={`max-w-[90%] whitespace-pre-wrap rounded-md px-3 py-2 text-sm leading-relaxed ${
                  message.role === "user"
                    ? "ml-auto bg-[var(--accent)] text-white"
                    : "mr-auto bg-[var(--surface-2)] text-[var(--text)]"
                }`}
              >
                {message.text}
              </div>
            ))}
            {loading && (
              <div className="flex items-center gap-2 text-xs text-[var(--muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                Getting a response…
              </div>
            )}
            {error && (
              <p role="alert" className="rounded-sm border border-[var(--danger)] px-3 py-2 text-xs text-[var(--danger)]">
                {error}
              </p>
            )}
            {suggestions.length > 0 && !loading && (
              <div className="space-y-2 pt-1">
                <p className="text-[11px] font-semibold text-[var(--muted)]">Suggested questions</p>
                {suggestions.map((question) => (
                  <button
                    key={question}
                    type="button"
                    onClick={() => void sendMessage(question)}
                    className="block w-full rounded-sm border border-[var(--border)] px-3 py-2 text-left text-xs leading-relaxed hover:border-[var(--accent)] hover:text-[var(--accent)]"
                  >
                    {question}
                  </button>
                ))}
              </div>
            )}
          </div>

          <form onSubmit={handleSubmit} className="flex items-end gap-2 border-t border-[var(--border)] p-3">
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void sendMessage(input);
                }
              }}
              rows={2}
              maxLength={8000}
              placeholder="Type your question…"
              aria-label="Your support question"
              className="max-h-28 min-h-10 flex-1 resize-y rounded-sm border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
            <button
              type="submit"
              disabled={loading || !input.trim()}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-sm bg-[var(--accent)] text-white disabled:cursor-not-allowed disabled:opacity-50"
              aria-label="Send message"
            >
              <Send className="h-4 w-4" aria-hidden />
            </button>
          </form>
        </section>
      )}

      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="ml-auto flex h-14 items-center gap-2 rounded-full bg-[var(--accent)] px-5 text-sm font-semibold text-white shadow-lg transition-transform hover:scale-[1.02]"
        aria-label={open ? "Close customer support chat" : "Open customer support chat"}
        aria-expanded={open}
      >
        {open ? <X className="h-5 w-5" aria-hidden /> : <MessageCircle className="h-5 w-5" aria-hidden />}
        <span>Support</span>
      </button>
    </div>
  );
}

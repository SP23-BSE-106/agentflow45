/**
 * Plain-words errors (canvas lane C1).
 *
 * Client-safe companion to src/lib/api/errors.ts, which is server-only
 * (it imports next/server). Same voice, same promises: the message names
 * what failed and why, in plain words, and never shows a raw code, a
 * stack trace, or server config. Used by the error pages, and by any
 * component that has to tell the user something went wrong — including
 * the canvas run panel (contract E2: the failed step shows what failed
 * and why, where it happened).
 *
 * Nothing in this file imports server-only modules, so it is safe to
 * use from client components, error boundaries, and the canvas.
 */

export type PlainErrorKind =
  | "network"
  | "database"
  | "auth"
  | "not-found"
  | "timeout"
  | "rate-limit"
  | "key"
  | "unknown";

export interface PlainError {
  kind: PlainErrorKind;
  /** Short heading, e.g. "The page could not load". */
  title: string;
  /** One plain-words sentence: what failed and why. */
  message: string;
  /** What the user can do next, in plain words. */
  whatToDo: string;
}

const DB_PATTERNS = [
  "MONGODB_URI is not set",
  "MONGODB_URI",
  "MongoServerError",
  "MongoNetworkError",
  "MongoServerSelectionError",
  "MongoTopologyClosedError",
  "failed to connect to server",
  "Topology is closed",
  "ECONNREFUSED",
  "database is not available",
  "database is down",
];

const KEY_PATTERNS = [
  "ENCRYPTION_KEY env var is not set",
  "incorrect api key",
  "invalid api key",
  "invalid key",
  "api key",
  "insufficient_quota",
  "quota exceeded",
];

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    if (typeof e.message === "string") return e.message;
    if (typeof e.error === "string") return e.error;
    if (e.error && typeof e.error === "object") {
      const inner = (e.error as Record<string, unknown>).message;
      if (typeof inner === "string") return inner;
    }
  }
  return "";
}

function statusOf(error: unknown): number | null {
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    for (const key of ["status", "statusCode"]) {
      const value = e[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
  }
  return null;
}

function includesAny(message: string, patterns: string[]): boolean {
  const lower = message.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern.toLowerCase()));
}

const NETWORK_PATTERNS = [
  "failed to fetch",
  "load failed",
  "networkerror",
  "network error",
  "err_network",
  "offline",
  "connection refused",
  "econnreset",
  "enotfound",
];

const TIMEOUT_PATTERNS = ["timed out", "timeout", "aborterror", "aborted", "took too long"];

const AUTH_PATTERNS = [
  "session has expired",
  "session expired",
  "unauthorized",
  "unauthenticated",
  "sign in again",
  "log in again",
  "please log in",
  "401",
  "403",
];

const NOT_FOUND_PATTERNS = ["not found", "does not exist", "no longer exists", "404"];

const RATE_LIMIT_PATTERNS = ["too many requests", "rate limit", "429"];

/**
 * Turn anything thrown into plain words: what failed, why, and what
 * the user can do next. Never returns a raw code, a stack trace, or
 * server config.
 */
export function describeError(error: unknown): PlainError {
  const status = statusOf(error);
  if (status === 404) {
    return {
      kind: "not-found",
      title: "We could not find that",
      message: "The thing you asked for is not there any more. It may have been moved or deleted.",
      whatToDo: "Go back to the dashboard and try from there.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      title: "Your sign-in ran out",
      message: "Your session has expired. Sign in again to keep going.",
      whatToDo: "Sign in again.",
    };
  }
  if (status === 429) {
    return {
      kind: "rate-limit",
      title: "Too many tries",
      message: "You tried that too many times in a row. Wait a little before you try again.",
      whatToDo: "Wait a minute, then try again.",
    };
  }

  const message = messageOf(error);
  if (includesAny(message, DB_PATTERNS)) {
    return {
      kind: "database",
      title: "The database is not available",
      message: "The database is not available right now. Try again in a moment.",
      whatToDo: "Wait a moment, then press Try again.",
    };
  }
  if (includesAny(message, KEY_PATTERNS)) {
    return {
      kind: "key",
      title: "The AI service turned down the key",
      message: "The key saved for this AI service was refused. Check the key, or add a different one.",
      whatToDo: "Open the key settings and check the saved key.",
    };
  }
  if (includesAny(message, NETWORK_PATTERNS)) {
    return {
      kind: "network",
      title: "You seem to be offline",
      message: "We could not reach the server. Check your connection and try again.",
      whatToDo: "Check your connection, then press Try again.",
    };
  }
  if (includesAny(message, TIMEOUT_PATTERNS)) {
    return {
      kind: "timeout",
      title: "This took too long",
      message: "The server took too long to answer, so we stopped waiting.",
      whatToDo: "Try again — it often works the second time.",
    };
  }
  if (includesAny(message, AUTH_PATTERNS)) {
    return {
      kind: "auth",
      title: "Your sign-in ran out",
      message: "Your session has expired. Sign in again to keep going.",
      whatToDo: "Sign in again.",
    };
  }
  if (includesAny(message, NOT_FOUND_PATTERNS)) {
    return {
      kind: "not-found",
      title: "We could not find that",
      message: "The thing you asked for is not there any more. It may have been moved or deleted.",
      whatToDo: "Go back to the dashboard and try from there.",
    };
  }
  if (includesAny(message, RATE_LIMIT_PATTERNS)) {
    return {
      kind: "rate-limit",
      title: "Too many tries",
      message: "You tried that too many times in a row. Wait a little before you try again.",
      whatToDo: "Wait a minute, then try again.",
    };
  }
  return {
    kind: "unknown",
    title: "Something went wrong",
    message: "Something went wrong. Try again.",
    whatToDo: "Press Try again. If it keeps happening, go back to the dashboard.",
  };
}

/** Convenience: just the plain-words message for an error. */
export function plainErrorMessage(error: unknown): string {
  return describeError(error).message;
}

/**
 * Stale-build recovery: after a new deploy, a phone holding old HTML
 * asks for JS chunks that no longer exist (ChunkLoadError) and lands
 * on "Something went wrong" forever. One automatic reload fetches the
 * fresh build; a sessionStorage guard stops reload loops if the new
 * build is genuinely broken.
 */
export function isChunkLoadError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  const message = messageOf(error);
  return (
    name === "ChunkLoadError" ||
    /loading chunk [\w-]+ failed/i.test(message) ||
    /failed to fetch dynamically imported module/i.test(message) ||
    /importing a module script failed/i.test(message)
  );
}

export function reloadOnceForStaleChunk(error: unknown): boolean {
  if (typeof window === "undefined" || !isChunkLoadError(error)) return false;
  try {
    const key = "agentflow:chunk-reload";
    const last = Number(window.sessionStorage.getItem(key) || 0);
    if (Date.now() - last < 60_000) return false;
    window.sessionStorage.setItem(key, String(Date.now()));
  } catch {
    /* storage unavailable: still reload once per error mount */
  }
  window.location.reload();
  return true;
}

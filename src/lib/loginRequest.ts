/**
 * Login request with exactly one retry on a dropped connection (L2).
 *
 * The sign-in form calls this instead of a bare fetch. The retry fires
 * ONLY when fetch itself throws (network failure / TypeError / aborted
 * request) — an HTTP error response (401 wrong password, 403 unverified,
 * 429 too many attempts) is returned as-is and is never retried, so the
 * server's message is shown exactly as before.
 *
 * On final failure after the retry the caller gets a plain-words message
 * — never the raw "Failed to fetch" and never err.message verbatim for a
 * network failure. No request bodies, passwords, or tokens are ever
 * logged or included in any message here.
 */

export type LoginFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface LoginResult {
  ok: boolean;
  status: number;
  /** Server error text for HTTP failures; plain-words text for a dropped connection. */
  error?: string;
}

export const NETWORK_FAILURE_MESSAGE =
  "The connection dropped. Check your connection and try again.";

export const RETRYING_MESSAGE = "Connection dropped — trying again…";

/** Thrown internally when fetch itself throws; never surfaces to the caller. */
class NetworkFailure extends Error {
  constructor() {
    super("login request failed at the network layer");
  }
}

async function attemptLogin(
  email: string,
  password: string,
  fetchImpl: LoginFetch,
): Promise<LoginResult> {
  let res: Response;
  try {
    res = await fetchImpl("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  } catch {
    // fetch itself threw: the request never reached the server (or the
    // response never came back). This is the only case that is retried.
    throw new NetworkFailure();
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    success?: boolean;
  };

  if (!res.ok) {
    return { ok: false, status: res.status, error: data.error || "Login failed" };
  }
  return { ok: true, status: res.status };
}

export async function loginRequest(
  email: string,
  password: string,
  fetchImpl: LoginFetch = fetch,
  onRetry?: () => void,
): Promise<LoginResult> {
  try {
    return await attemptLogin(email, password, fetchImpl);
  } catch (err) {
    if (!(err instanceof NetworkFailure)) throw err;
    // First attempt dropped: retry exactly once, telling the caller so
    // it can show the retrying state.
    onRetry?.();
    try {
      return await attemptLogin(email, password, fetchImpl);
    } catch (err2) {
      if (!(err2 instanceof NetworkFailure)) throw err2;
      return { ok: false, status: 0, error: NETWORK_FAILURE_MESSAGE };
    }
  }
}

/**
 * Mongo keep-alive (login "Failed to fetch" fix, L1).
 *
 * The cached Mongo connection goes stale when the server sits idle for
 * minutes (the sandbox/Atlas path closes idle sockets; reconnecting
 * costs ~4 s). The first request after that idle stretch — the login's
 * `rateLimit()` shared-store attempt, boxed at 2 s — times out, logs
 * "[rateLimit] shared store unavailable", and on a phone the stretched
 * request dies as "Failed to fetch".
 *
 * This module pings the *already-connected* cached client every minute
 * so the connection never goes idle long enough to go stale. It never
 * connects on its own: with no cached client the tick is a no-op, so
 * the first request still connects lazily exactly as before.
 *
 * Safety: the ping is the cheap `{ ping: 1 }` admin command, time-boxed
 * to 5 s so a hung ping can never pile up; a failed ping logs one
 * warning line with no URI, credential, or error detail (the error
 * object could echo connection details); the timer is unref'd so it
 * never keeps a process alive on its own; overlapping ticks are
 * skipped while a ping is in flight.
 */
import { getCachedClient } from '@/lib/mongo/mongo'

/** How often the cached client is pinged (1 minute). */
export const MONGO_KEEP_ALIVE_INTERVAL_MS = 60_000

/** A single ping gets this long before it is abandoned. */
const PING_TIMEOUT_MS = 5_000

let timer: NodeJS.Timeout | null = null
let pingInFlight = false

/**
 * Start the periodic ping. Idempotent: a second call returns the
 * existing timer. Returns the timer (unref'd) so tests can assert on
 * it, or `null` only if starting failed (never throws).
 */
export function startMongoKeepAlive(
  intervalMs: number = MONGO_KEEP_ALIVE_INTERVAL_MS,
): NodeJS.Timeout | null {
  if (timer) return timer
  const interval =
    Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : MONGO_KEEP_ALIVE_INTERVAL_MS
  timer = setInterval(() => {
    void pingCachedClient()
  }, interval)
  timer.unref()
  return timer
}

/** Stop the periodic ping. Safe to call when it was never started. */
export function stopMongoKeepAlive(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/** Whether the keep-alive timer is currently running. */
export function isMongoKeepAliveRunning(): boolean {
  return timer !== null
}

async function pingCachedClient(): Promise<void> {
  if (pingInFlight) return
  const client = getCachedClient()
  // No cached client yet: do NOT connect just to ping. The first
  // request still connects lazily, exactly as before.
  if (!client) return
  pingInFlight = true
  try {
    await Promise.race([
      client.db('admin').command({ ping: 1 }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('mongo keep-alive ping timeout')), PING_TIMEOUT_MS),
      ),
    ])
  } catch {
    // One warning line, no error detail: the error could carry
    // connection strings or credentials. A failed ping is not fatal —
    // the next request reconnects if it has to.
    console.warn('[mongo keep-alive] ping failed; the next request will reconnect if needed')
  } finally {
    pingInFlight = false
  }
}

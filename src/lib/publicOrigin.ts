import type { NextRequest } from 'next/server'

/**
 * The public address of this site, for URLs handed to outside callers
 * (webhook addresses). `new URL(request.url).origin` is wrong behind a
 * tunnel or proxy: the request arrives at localhost, so the origin comes
 * out as `https://localhost:3440` and the address handed out is dead.
 *
 * Order (first usable wins):
 *   1. `DOMAIN` — the operator's configured public address (the same
 *      source of truth the Stripe checkout return URL uses). Skipped when
 *      it is empty or a localhost address, so a dev default never
 *      overrides a real host.
 *   2. `x-forwarded-host`, but ONLY when a trusted proxy is configured
 *      (`TRUSTED_PROXY_COUNT > 0`) — the same trust rule the rate limiter
 *      applies to `x-forwarded-for`. An untrusted caller must not be able
 *      to choose the address we hand out.
 *   3. `request.url` origin (correct on a direct deployment, e.g. Vercel,
 *      where the Host header is the real one).
 */
export function publicOrigin(request: NextRequest): string {
  const fallback = new URL(request.url).origin

  const domain = (process.env.DOMAIN || '').trim().replace(/\/+$/, '')
  if (domain) {
    try {
      const parsed = new URL(domain)
      const host = parsed.hostname.toLowerCase()
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        host !== 'localhost' &&
        host !== '127.0.0.1' &&
        host !== '[::1]' &&
        host !== '::1'
      ) {
        return parsed.origin
      }
    } catch {
      // Not a URL — fall through to the next source.
    }
  }

  const trusted = Math.max(0, Math.floor(Number(process.env.TRUSTED_PROXY_COUNT ?? '0')) || 0)
  if (trusted > 0) {
    const forwarded = (request.headers.get('x-forwarded-host') || '').split(',')[0]?.trim()
    if (forwarded && !/[\s/]/.test(forwarded)) {
      const protocol = new URL(request.url).protocol
      return `${protocol}//${forwarded}`
    }
  }

  return fallback
}

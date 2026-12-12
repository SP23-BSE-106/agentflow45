/**
 * URL fetch for KB documents (AF-016).
 *
 * A document can be added to a KB from a URL as well as from pasted text.
 * Fetching goes through the SSRF-guarded `fetchPinnedUrl` (same guard the
 * HTTP Request node uses): only http/https, public addresses only,
 * redirects capped, byte cap enforced. The fetcher is injectable so tests
 * can pass a stub instead of touching the network — production never
 * passes one.
 *
 * HTML pages are reduced to readable text (scripts/styles/tags stripped,
 * whitespace collapsed); anything else is taken as plain text. A
 * non-200 answer or an empty page is an error, never an empty document.
 */

import { fetchPinnedUrl, SsrfError } from '@/lib/ssrf'

/** Largest fetched page accepted (5 MB — a page, not a file upload). */
export const MAX_KB_FETCH_BYTES = 5 * 1024 * 1024

export type UrlFetcher = (url: string) => Promise<{ status: number; text: string }>

async function defaultFetcher(url: string): Promise<{ status: number; text: string }> {
  const result = await fetchPinnedUrl(url, { maxBytes: MAX_KB_FETCH_BYTES })
  return { status: result.status, text: result.text }
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export async function fetchUrlText(url: string, fetcher: UrlFetcher = defaultFetcher): Promise<string> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('A valid http or https URL is required.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('A valid http or https URL is required.')
  }
  let result: { status: number; text: string }
  try {
    result = await fetcher(url)
  } catch (err) {
    if (err instanceof SsrfError) throw new Error(`Could not fetch that URL: ${err.message}`)
    throw new Error(`Could not fetch that URL: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`Could not fetch that URL: the page answered HTTP ${result.status}.`)
  }
  const raw = typeof result.text === 'string' ? result.text : ''
  const looksHtml = /<\s*html[\s>]|<\s*body[\s>]|<\s*div[\s>]|<\s*p[\s>]/i.test(raw.slice(0, 2000))
  const text = looksHtml ? stripHtml(raw) : raw.trim()
  if (!text) throw new Error('Could not fetch that URL: the page has no readable text.')
  return text
}

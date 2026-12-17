import { NextResponse } from 'next/server'

/**
 * Strict JSON-object body reading for API handlers (cross-cutting lane).
 *
 * The old per-handler pattern `await request.json().catch(() => ({}))`
 * had three dishonest edges:
 *   - malformed JSON silently became `{}` and the caller was told some
 *     field was "required" instead of "your JSON is broken";
 *   - a JSON `null` / array / string body crashed on `body.field` (500)
 *     or silently behaved like an empty object;
 *   - nothing capped the payload before parsing, so a multi-megabyte
 *     body was fully buffered and parsed before any field limit ran
 *     (Next's proxy cap is 32 MB — see next.config.ts).
 *
 * This helper answers plainly instead: 413 when the body is larger than
 * the route's own cap (declared Content-Length first, then the actual
 * bytes), 400 when the JSON is malformed or is not an object.
 */

export type JsonBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: NextResponse }

export async function readJsonObject(
  request: Request,
  maxBytes: number,
): Promise<JsonBodyResult> {
  const declared = Number(request.headers.get('content-length') || 0)
  if (Number.isFinite(declared) && declared > maxBytes) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'That request is too large. Send less information and try again.' },
        { status: 413 },
      ),
    }
  }

  let text: string
  try {
    text = await request.text()
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'The request body could not be read. Try again.' },
        { status: 400 },
      ),
    }
  }
  if (new TextEncoder().encode(text).length > maxBytes) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'That request is too large. Send less information and try again.' },
        { status: 413 },
      ),
    }
  }
  if (!text.trim()) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'A request body is required.' }, { status: 400 }),
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'The request body is not valid JSON. Check it and try again.' },
        { status: 400 },
      ),
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'The request body must be a JSON object.' },
        { status: 400 },
      ),
    }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

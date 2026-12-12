'use client'

/**
 * Shared clipboard copy (dedup lane M-2 / MERGE-8, from C3 F10).
 *
 * One `useCopyToClipboard` for the whole tree. The WebhookPanel copy
 * is canonical: the write is awaited, the "Copied" flag is set only
 * on success, and a failure shows a plain-words error instead of
 * failing silently. The deployment and docs copies used to set the
 * flag even when the write failed (`.catch(() => undefined)` then
 * set anyway); the settings copy had no feedback at all. Both are
 * fixed by using this hook.
 */
import * as React from 'react'

/** The plain-words error shown when the browser refuses the copy. */
export const COPY_ERROR_MESSAGE =
  'Could not copy — please select the address and copy it by hand.'

export function useCopyToClipboard() {
  const [copied, setCopied] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    [],
  )

  /**
   * Copy `text`; on success mark `label` as copied for 2 seconds and
   * return true. On failure set `error` to COPY_ERROR_MESSAGE and
   * return false — the caller shows `error`, it never pretends the
   * copy worked.
   */
  const copy = React.useCallback(async (text: string, label: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text)
      setError(null)
      setCopied(label)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied((c) => (c === label ? null : c)), 2000)
      return true
    } catch {
      setError(COPY_ERROR_MESSAGE)
      return false
    }
  }, [])

  return { copied, copy, error }
}

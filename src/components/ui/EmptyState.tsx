/**
 * Generic empty state (dedup lane M-2 / MERGE-8, from C3 F19).
 *
 * One bordered empty panel for the whole tree: a title, a hint, and
 * optional children (an action link or button) below. The agents page
 * passes its "No agents yet" copy and its "Make your first agent"
 * link as children; the analytics page passes only title + hint.
 */
import type * as React from 'react'

export function EmptyState({
  title,
  hint,
  children,
}: {
  title: string
  hint: string
  children?: React.ReactNode
}) {
  return (
    <div className="border-t border-b border-[var(--border)] py-6">
      <p className="text-xs font-semibold">{title}</p>
      <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--muted)]">{hint}</p>
      {children ? <div className="mt-4">{children}</div> : null}
    </div>
  )
}

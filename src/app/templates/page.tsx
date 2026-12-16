/**
 * Public template library (AF-019).
 *
 * Anyone can browse; installing needs sign-in (the browser sends
 * guests to /login). The list comes from GET /api/templates — the
 * same real catalogue the dashboard page shows.
 */
import Link from 'next/link'
import TemplateBrowserLazy from '@/components/templates/TemplateBrowserLazy'

export default function TemplatesPage() {
  return (
    <main className="mx-auto max-w-5xl px-4 py-10">
      <p className="text-xs text-muted mb-6">
        <Link href="/" className="underline">
          ← AgentFlow
        </Link>
        {' · '}
        <Link href="/login" className="underline">
          Sign in to install
        </Link>
      </p>
      <TemplateBrowserLazy />
    </main>
  )
}

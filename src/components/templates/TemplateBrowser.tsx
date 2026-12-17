/**
 * Template browser (AF-019) — the one template list UI, used by both
 * the public page (/templates) and the dashboard page
 * (/dashboard/templates). It reads only from GET /api/templates, so
 * the list it shows is always the real catalogue — never hardcoded
 * entries, never invented ratings or download counts.
 *
 * Install calls POST /api/templates/:id/install. A guest is sent to
 * sign in; a signed-in install creates their own agent and the result
 * carries the plain-words warning when the template needs a
 * connection they have not added yet.
 */
'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Download, LayoutTemplate, Search } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import CredentialPrompt from '@/components/credentials/CredentialPrompt'
import { linkCredentialToWorkflow } from '@/lib/credentials/linkSaved'
import { CREDENTIAL_TYPES } from '@/lib/credentials/types'
import type { PublicTemplate } from '@/lib/templates/types'

/**
 * Friendly account names for the "Needs:" line — the raw credential-type
 * ids (googleOAuth2, slackBotToken) mean nothing to the reader. Unknown
 * types fall back to the vault's display name, then to the raw id, so
 * the line never goes blank.
 */
const CREDENTIAL_FRIENDLY_NAMES: Record<string, string> = {
  googleOAuth2: 'Google account',
  slackBotToken: 'Slack account',
  githubToken: 'GitHub account',
  notionToken: 'Notion account',
  airtableToken: 'Airtable account',
  discordBotToken: 'Discord account',
  telegramBotToken: 'Telegram account',
  trelloToken: 'Trello account',
  asanaToken: 'Asana account',
  hubspotToken: 'HubSpot account',
}

function credentialFriendlyName(type: string): string {
  return CREDENTIAL_FRIENDLY_NAMES[type] ?? CREDENTIAL_TYPES[type]?.displayName ?? type
}

type InstallResult = {
  agentId: string
  agentName: string
  templateId: string
  templateName: string
  missingCredentials: string[]
  warning?: string
  /**
   * G4 (gap-close): the graph copied into the new agent, returned by the
   * install call so "Open in builder" can hand it to the builder through
   * sessionStorage["pendingWorkflow"].
   */
  workflow?: { nodes: unknown[]; edges: unknown[] }
}

export default function TemplateBrowser() {
  const router = useRouter()
  const [templates, setTemplates] = React.useState<PublicTemplate[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [searchQuery, setSearchQuery] = React.useState('')
  const [category, setCategory] = React.useState('All')
  const [installingId, setInstallingId] = React.useState<string | null>(null)
  const [installed, setInstalled] = React.useState<InstallResult | null>(null)
  const [installError, setInstallError] = React.useState<string | null>(null)
  // AF-023: connections the installed template still needs, from the
  // install response. The prompt is the same one the maker uses —
  // saving stores the key in the vault, never in the agent's steps.
  const [missingNow, setMissingNow] = React.useState<string[]>([])
  const [credentialsSkipped, setCredentialsSkipped] = React.useState(false)

  async function fetchTemplates(search: string, cat: string): Promise<PublicTemplate[]> {
    const params = new URLSearchParams()
    if (search.trim()) params.set('search', search.trim())
    if (cat !== 'All') params.set('category', cat)
    const query = params.toString()
    const res = await fetch(`/api/templates${query ? `?${query}` : ''}`)
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : 'Could not load templates.')
    return Array.isArray(body.templates) ? body.templates : []
  }

  const loadSeqRef = React.useRef(0)
  const load = React.useCallback(async (search: string, cat: string) => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const rows = await fetchTemplates(search, cat)
      if (seq !== loadSeqRef.current) return // a newer filter won
      setTemplates(rows)
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : 'Could not load templates.')
      setTemplates([])
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    let cancelled = false
    async function loadInitial() {
      try {
        const rows = await fetchTemplates('', 'All')
        if (!cancelled) setTemplates(rows)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load templates.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void loadInitial()
    return () => {
      cancelled = true
    }
  }, [])

  // Categories accumulate across loads: deriving them from the
  // currently filtered list collapsed the dropdown to the selected
  // category, so switching straight to another category was impossible.
  const [knownCategories, setKnownCategories] = React.useState<string[]>([])
  React.useEffect(() => {
    setKnownCategories((prev) => {
      const set = new Set(prev)
      for (const t of templates) set.add(t.category)
      return Array.from(set).sort((a, b) => a.localeCompare(b))
    })
  }, [templates])
  const categories = ['All', ...knownCategories]

  function applyFilters() {
    setInstalled(null)
    setInstallError(null)
    setMissingNow([])
    setCredentialsSkipped(false)
    load(searchQuery, category)
  }

  async function install(template: PublicTemplate) {
    setInstallingId(template.id)
    setInstalled(null)
    setInstallError(null)
    try {
      const res = await fetch(`/api/templates/${encodeURIComponent(template.id)}/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (res.status === 401) {
        router.push('/login')
        return
      }
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : 'Install failed.')
      setInstalled(body as InstallResult)
      setTemplates((prev) =>
        prev.map((t) => (t.id === template.id ? { ...t, installs: t.installs + 1 } : t)),
      )
      setMissingNow(Array.isArray(body.missingCredentials) ? body.missingCredentials : [])
      setCredentialsSkipped(false)
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : 'Install failed.')
    } finally {
      setInstallingId(null)
    }
  }

  /**
   * G4 (gap-close): the pendingWorkflow write path. The builder reads
   * sessionStorage["pendingWorkflow"] on mount (before the agent fetch),
   * so the installed template shows on the canvas immediately and a
   * quick refresh before the first auto-save cannot lose it. Written
   * here, at click time — not at install time — so a stale key can
   * never leak into an unrelated later builder visit. The workflow is
   * the exact graph the install just copied into the agent, so the
   * canvas and the saved agent agree. A missing workflow or blocked
   * storage falls back silently to the agent fetch (no regression).
   */
  function openInBuilder() {
    if (!installed) return
    if (installed.workflow) {
      try {
        window.sessionStorage.setItem('pendingWorkflow', JSON.stringify(installed.workflow))
      } catch {
        // Storage full or blocked: the builder loads the agent by id.
      }
    }
    router.push(`/workflow-builder?agentId=${installed.agentId}`)
  }

  return (
    <div className="space-y-8 text-left">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
            <LayoutTemplate className="icon-lg text-[var(--accent)]" />
            Templates
          </h2>
          <p className="text-xs text-muted">
            A template is only a preloaded structure to build from — not a finished agent. Starting from one copies the structure into your drafts; make it yours (name, key, files, steps) before running it.
          </p>
        </div>
        <div className="max-w-xs w-full relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 icon-xs text-muted" />
          <input
            type="text"
            placeholder="Search by name or type..."
            aria-label="Search templates"
            className="input w-full pl-9 pr-3 py-1.5 text-xs"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') applyFilters()
            }}
          />
        </div>
        <div className="min-w-[180px]">
          <label className="block text-[10px] text-muted font-semibold mb-1">Category</label>
          <select
            value={category}
            onChange={(e) => {
              setCategory(e.target.value)
              setInstalled(null)
              setInstallError(null)
              setMissingNow([])
              setCredentialsSkipped(false)
              load(searchQuery, e.target.value)
            }}
            className="select w-full px-3 py-1.5 text-xs"
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <Button size="sm" className="min-h-[44px]" onClick={applyFilters}>
          Search
        </Button>
      </div>

      {installed && (
        <div className="border border-[var(--border)] rounded p-4 space-y-2">
          <p className="text-sm font-semibold text-[var(--text)]">
            Structure “{installed.templateName}” copied as draft “{installed.agentName}” — now make it your own agent.
          </p>
          {installed.warning && <p className="text-xs text-muted leading-relaxed">{installed.warning}</p>}
          <Button size="sm" className="min-h-[44px]" onClick={openInBuilder}>
            Open in builder
          </Button>
        </div>
      )}
      {installed && missingNow.length > 0 && !credentialsSkipped && (
        <div className="border border-[var(--border)] rounded p-4">
          <CredentialPrompt
            missing={missingNow}
            onSaved={(entry, credentialId) => {
              setMissingNow((prev) => prev.filter((t) => t !== entry))
              // The installed agent already exists on the server: link
              // the saved connection into its steps and save that, or
              // an older connection of the same type leaves the steps
              // with no connection picked at run time.
              if (!credentialId || !installed?.workflow) return
              const linked = linkCredentialToWorkflow(
                installed.workflow as never,
                entry,
                credentialId,
              )
              if (linked.linkedCount === 0) return
              const nextWorkflow = linked.workflow as typeof installed.workflow
              setInstalled((prev) => (prev ? { ...prev, workflow: nextWorkflow } : prev))
              void fetch(`/api/agents/${encodeURIComponent(installed.agentId)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ workflow: nextWorkflow }),
              })
                .then(async (res) => {
                  if (!res.ok) {
                    const body = await res.json().catch(() => ({}))
                    setInstallError(
                      typeof body.error === 'string' && body.error
                        ? body.error
                        : 'The connection was saved, but linking it into this agent failed. Open the agent in the builder and pick the connection on its steps.',
                    )
                  }
                })
                .catch(() => {
                  setInstallError(
                    'The connection was saved, but linking it into this agent failed. Open the agent in the builder and pick the connection on its steps.',
                  )
                })
            }}
            onSkip={() => setCredentialsSkipped(true)}
          />
        </div>
      )}
      {installed && credentialsSkipped && missingNow.length > 0 && (
        <p className="text-xs text-[var(--warn)] leading-relaxed" role="alert">
          This agent can&apos;t run yet — it still needs its connections. Add them on the Credentials page
          before running, or those steps will fail.
        </p>
      )}
      {installError && <p className="text-xs text-[var(--danger,red)]" role="alert">{installError}</p>}
      {error && <p className="text-xs text-[var(--danger,red)]" role="alert">{error}</p>}

      {loading ? (
        <p className="py-12 text-center text-xs text-muted">Loading templates…</p>
      ) : (
        <div className="border-t border-[var(--border)]">
          {templates.map((temp) => (
            <div key={temp.id} className="ruled-row flex flex-col gap-2 py-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex items-start gap-3">
                  <LayoutTemplate className="icon-sm shrink-0 mt-0.5 text-[var(--accent)]" aria-hidden />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-sm font-semibold text-[var(--text)]">{temp.name}</span>
                      <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-muted">
                        {temp.category}
                      </span>
                      {temp.source === 'community' && (
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-muted">
                          Community
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted leading-relaxed max-w-[68ch]">{temp.description}</p>
                    {temp.requiredIntegrations.length > 0 && (
                      <p className="mt-1 text-[11px] text-muted">
                        Needs: {temp.requiredIntegrations.map(credentialFriendlyName).join(', ')} — connect{' '}
                        {temp.requiredIntegrations.length === 1 ? 'it' : 'them'} before running.
                      </p>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="font-mono text-[11px] tabular-nums text-muted min-w-0 break-words">
                  {temp.nodeCount} steps · {temp.installs} {temp.installs === 1 ? 'install' : 'installs'}
                  {temp.tags.length > 0 ? ` · ${temp.tags.join(', ')}` : ''}
                </span>
                <Button size="sm" className="min-h-[44px]" onClick={() => install(temp)} disabled={installingId === temp.id}>
                  <Download className="icon-xs mr-1.5" />
                  {installingId === temp.id ? 'Copying template…' : 'Use this template'}
                </Button>
              </div>
            </div>
          ))}
          {templates.length === 0 && (
            <div className="py-12 text-center text-xs text-muted border-b border-[var(--border)]">
              {error ? 'Templates could not be loaded — refresh the page to try again.' : 'Nothing matched. Try a different word, or clear the filters above.'}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Credential prompt (AF-023) — the one place the maker asks for the
 * connections an agent needs, shared by the agent maker (create page),
 * the Copilot panel, and template install.
 *
 * Props carry type names only (e.g. ['googleOAuth2']). Each type renders
 * its fields from CREDENTIAL_TYPES — the same shapes the Settings →
 * Credentials page uses — and saving posts to POST /api/credentials,
 * the app's secure vault: values are encrypted at rest and are never
 * written into the workflow JSON. The values live only in this
 * component's local state while the form is open; on save they are
 * cleared. The parent owns the `missing` list and drops a type when
 * onSaved fires for it; onSkip records an explicit skip, so the parent
 * can warn in plain words that the agent cannot run yet.
 */
'use client'

import * as React from 'react'
import { Key } from 'lucide-react'
import { CREDENTIAL_TYPES } from '@/lib/credentials/types'
import { Button } from '@/components/ui/Button'

export type CredentialPromptProps = {
  /** Credential type names still missing, e.g. ['googleOAuth2']. */
  missing: string[]
  /** Called with the type after its credential is saved in the vault. */
  onSaved: (type: string) => void
  /** Called when the user explicitly skips connecting. */
  onSkip: () => void
  /** False for guests: they see a sign-in note instead of the forms. */
  signedIn?: boolean
}

function CredentialForm({
  type,
  onSaved,
}: {
  type: string
  onSaved: (type: string) => void
}) {
  const definition = CREDENTIAL_TYPES[type]
  const [name, setName] = React.useState(definition?.displayName ?? type)
  const [values, setValues] = React.useState<Record<string, string>>({})
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [saved, setSaved] = React.useState(false)

  if (!definition) {
    return (
      <p className="text-xs text-muted leading-relaxed">
        This agent needs a {type} connection — add it in Settings → Credentials before running.
      </p>
    )
  }

  async function save() {
    setError(null)
    if (!name.trim()) {
      setError('Give the connection a name first.')
      return
    }
    const fields: Record<string, string> = {}
    for (const field of definition.properties) {
      const value = (values[field.name] ?? '').trim()
      if (field.required && !value) {
        setError(`Fill in “${field.displayName}” — it is required for this connection.`)
        return
      }
      if (value) fields[field.name] = value
    }
    setSaving(true)
    try {
      const res = await fetch('/api/credentials', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, name: name.trim(), fields }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        setError(
          typeof data?.error === 'string' && data.error
            ? data.error
            : 'The connection could not be saved. Please try again.',
        )
        return
      }
      // Clear the secret values the moment they are stored — they live
      // in the vault now, never in this page, never in the workflow.
      setValues({})
      setSaved(true)
      onSaved(type)
    } catch {
      setError('The connection could not be saved. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  if (saved) {
    return (
      <p className="text-xs text-[var(--text)]">
        <span className="lamp lamp-ok" aria-hidden /> {definition.displayName} connected — stored
        locked away in the vault.
      </p>
    )
  }

  return (
    <div className="space-y-3 rounded-md bg-surface-2 p-3">
      <div className="space-y-1">
        <p className="text-sm font-semibold text-[var(--text)] flex items-center gap-2">
          <Key className="icon-xs text-[var(--accent)]" aria-hidden />
          {definition.displayName}
        </p>
        <p className="text-[11px] text-muted leading-relaxed">
          The steps above need this connection to run. It is stored scrambled in the vault and
          never written into the agent&apos;s steps.
        </p>
      </div>
      <div className="space-y-1.5">
        <label className="text-[10px] font-semibold text-[var(--muted)]" htmlFor={`cred-name-${type}`}>
          Connection name
        </label>
        <input
          id={`cred-name-${type}`}
          type="text"
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="off"
        />
      </div>
      {definition.properties.map((field) => (
        <div key={field.name} className="space-y-1.5">
          <label
            className="text-[10px] font-semibold text-[var(--muted)]"
            htmlFor={`cred-${type}-${field.name}`}
          >
            {field.displayName}
            {field.required ? ' *' : ''}
          </label>
          <input
            id={`cred-${type}-${field.name}`}
            type={field.type === 'password' ? 'password' : 'text'}
            className="input"
            value={values[field.name] ?? ''}
            onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
            autoComplete="off"
          />
        </div>
      ))}
      {error && (
        <p className="text-[11px] text-[var(--danger)]" role="alert">
          {error}
        </p>
      )}
      <div>
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? 'Saving…' : `Save ${definition.displayName}`}
        </Button>
      </div>
    </div>
  )
}

export default function CredentialPrompt({ missing, onSaved, onSkip, signedIn = true }: CredentialPromptProps) {
  if (missing.length === 0) return null
  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-xs font-semibold text-[var(--text)] uppercase tracking-wider">
          Connections this agent needs
        </h3>
        <p className="text-[11px] text-muted leading-relaxed mt-1">
          {signedIn
            ? 'Add each one below. Your keys are stored locked away in the vault — they are never written into the agent’s steps.'
            : 'This agent needs connections to run. Log in to add them — a guest cannot save keys.'}
        </p>
      </div>
      {signedIn ? (
        <>
          {missing.map((type) => (
            <CredentialForm key={type} type={type} onSaved={onSaved} />
          ))}
          <button
            type="button"
            onClick={onSkip}
            className="text-[11px] text-[var(--muted)] hover:text-[var(--text)] underline underline-offset-2 active:scale-[0.97]"
          >
            Skip for now — I&apos;ll connect these later
          </button>
        </>
      ) : (
        <p className="text-xs text-muted">
          Log in, then come back here to connect them before running this agent.
        </p>
      )}
    </div>
  )
}

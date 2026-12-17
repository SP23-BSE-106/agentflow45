'use client'

/**
 * One shared saved-sign-in picker (dedup lane M-2 / MERGE-8, from
 * C3 F12).
 *
 * Merges the builder page's `CredentialPicker`
 * (`app/workflow-builder/page.tsx`) and the StepInspector's
 * `InspectorCredentialPicker` (`components/builder/StepInspector.tsx`):
 * same load (GET /api/credentials), same validation ("Give the
 * sign-in a name."), same create (POST /api/credentials with
 * `{ type, name, fields }`), same two-second-shape feedback. The
 * picked value stored on the node is only
 * `config.credentials[typeName] = credentialId` — the secret itself
 * lives in the encrypted store and is never rendered back.
 *
 * Props are shaped so BOTH call sites can use this component
 * (rewiring them is Wave-2 work — this file only creates the shared
 * component, it does not touch either call site):
 * - Builder: `types={["httpBasicAuth", "httpHeaderAuth", "oAuth2Api"]}`,
 *   `value={(selectedConfig.credentials ?? {}) as Record<string, string>}`,
 *   `onChange={(next) => updateSelectedConfig({ credentials: next })}`,
 *   `allowRemove` (its per-type two-tap Remove button).
 * - StepInspector (one picker per credential field):
 *   `types={[cred.credentialType]}`, `value={credentialsValue}`,
 *   `onChange={(next) => updateDraft({ credentials: next })}`,
 *   `required={cred.required}`,
 *   `emptyOptionLabel="None — this step can't run without one"`.
 *   The inspector's single-string `value`/`onChange(next: string |
 *   undefined)` adapts with a one-line wrapper at its call site:
 *   `value={credentialsValue[cred.credentialType] ?? ""}` is already
 *   the record lookup, and `onChange` deletes the key when the shared
 *   picker clears it.
 * The display name always comes from `CREDENTIAL_TYPES`, which is
 * where both old copies read it from.
 */
import * as React from 'react'
import { Button } from '@/components/ui/Button'
import { CREDENTIAL_TYPES } from '@/lib/credentials/types'
import {
  SHARED_GOOGLE_TYPE,
  isSharedNonGoogleType,
  providerDisplayName,
  uniqueProviderForType,
} from '@/lib/credentials/providerMap'

type SavedCredential = {
  id: string
  type: string
  name: string
  providerId?: string
  detached?: boolean
  testedAt?: string
}

export type CredentialPickerProps = {
  /** Credential types this picker offers (one or more). */
  types: string[]
  /** Picked credential id per type: `{ [typeName]: credentialId }`. */
  value: Record<string, string>
  onChange: (next: Record<string, string>) => void
  /** Show the "this step can't run without one" hint when nothing is picked. */
  required?: boolean
  /** Show the per-type two-tap Remove button (builder only). */
  allowRemove?: boolean
  /** Text of the "none picked" option; defaults to "None — send no sign-in". */
  emptyOptionLabel?: string
  /** App this step belongs to. When set (or inferable from a unique
   *  credential type), only that app's sign-ins are offered — another
   *  app's token is never offered for this step. */
  providerId?: string
}

export function CredentialPicker({
  types,
  value,
  onChange,
  required = false,
  allowRemove = false,
  emptyOptionLabel = 'None — send no sign-in',
  providerId,
}: CredentialPickerProps) {
  const [list, setList] = React.useState<SavedCredential[]>([])
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [showCreate, setShowCreate] = React.useState(false)
  const [createType, setCreateType] = React.useState(types[0] ?? 'httpBasicAuth')
  const [createName, setCreateName] = React.useState('')
  const [createFields, setCreateFields] = React.useState<Record<string, string>>({})
  const [createError, setCreateError] = React.useState<string | null>(null)
  const [creating, setCreating] = React.useState(false)
  const [deleteId, setDeleteId] = React.useState<string | null>(null)
  const [deleteError, setDeleteError] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    try {
      const res = await fetch('/api/credentials', { credentials: 'include' })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setLoadError('Could not load your saved sign-ins. Sign in and try again.')
        return
      }
      setList(Array.isArray(body?.credentials) ? body.credentials : [])
      setLoadError(null)
    } catch {
      setLoadError('Could not load your saved sign-ins.')
    }
  }, [])

  // The sign-in list loads once, when this panel mounts. The fetch only
  // touches state after it answers, but the linter cannot see that, so
  // the call is deferred a microtask out of the effect body.
  React.useEffect(() => {
    queueMicrotask(() => void load())
  }, [load])

  const pick = (typeName: string, id: string) => {
    const next = { ...(value ?? {}) }
    if (id) next[typeName] = id
    else delete next[typeName]
    onChange(next)
  }

  const createDefinition = CREDENTIAL_TYPES[createType]

  const saveNew = async () => {
    setCreateError(null)
    if (!createName.trim()) {
      setCreateError('Give the sign-in a name.')
      return
    }
    setCreating(true)
    try {
      const createProvider = providerId ?? uniqueProviderForType(createType) ?? undefined
      const res = await fetch('/api/credentials', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: createType,
          name: createName.trim(),
          fields: createFields,
          ...(createProvider ? { providerId: createProvider } : {}),
        }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setCreateError(typeof body?.error === 'string' ? body.error : 'Could not save the sign-in.')
        return
      }
      await load()
      if (typeof body?.id === 'string') pick(createType, body.id)
      setShowCreate(false)
      setCreateName('')
      setCreateFields({})
    } catch {
      setCreateError('Could not save the sign-in.')
    } finally {
      setCreating(false)
    }
  }

  const remove = async (typeName: string, id: string) => {
    if (deleteId !== id) {
      setDeleteId(id)
      return
    }
    setDeleteId(null)
    setDeleteError(null)
    try {
      const res = await fetch(`/api/credentials/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setDeleteError(
          typeof body?.error === 'string' && body.error
            ? body.error
            : 'That sign-in could not be deleted. It is still saved.',
        )
        return
      }
      await load()
      pick(typeName, '')
    } catch {
      setDeleteError('That sign-in could not be deleted. It is still saved.')
    }
  }

  return (
    <div className="space-y-3">
      {types.map((typeName) => {
        const definition = CREDENTIAL_TYPES[typeName]
        const selectedId = typeof value?.[typeName] === 'string' ? (value[typeName] as string) : ''
        const stepProvider = providerId ?? uniqueProviderForType(typeName) ?? undefined
        const options = list.filter((c) => {
          if (c.type !== typeName || c.detached) return false
          if (typeName === SHARED_GOOGLE_TYPE) return true
          if (stepProvider) return !c.providerId || c.providerId === stepProvider
          return true
        })
        const optionLabel = (c: SavedCredential): string => {
          if (c.providerId && stepProvider && c.providerId === stepProvider) return c.name
          if (c.providerId) return `${c.name} — belongs to ${providerDisplayName(c.providerId)}`
          if (isSharedNonGoogleType(typeName))
            return `${c.name} — not linked to an app yet (link it on Connect an app)`
          return c.name
        }
        // Runtime auto-resolve default: exactly one connected row for
        // this app will be used when nothing is picked.
        const autoCandidates = options.filter(
          (c) =>
            typeName === SHARED_GOOGLE_TYPE ||
            (stepProvider && c.providerId === stepProvider),
        )
        const autoDefault = !selectedId && autoCandidates.length === 1 ? autoCandidates[0] : null
        const selectedMissing = Boolean(selectedId) && !options.some((c) => c.id === selectedId)
        return (
          <div key={typeName} className="space-y-1.5">
            <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
              Sign-in ({definition?.displayName ?? typeName})
              {required ? ' *' : ''}
            </label>
            <div className="flex gap-2">
              <select
                value={selectedId}
                onChange={(e) => pick(typeName, e.target.value)}
                className="select w-full"
              >
                <option value="">
                  {autoDefault
                    ? `None picked — will use your connected sign-in “${autoDefault.name}”`
                    : emptyOptionLabel}
                </option>
                {selectedMissing && (
                  <option value={selectedId}>
                    Saved sign-in no longer available — pick another
                  </option>
                )}
                {options.map((c) => (
                  <option key={c.id} value={c.id}>
                    {optionLabel(c)}
                  </option>
                ))}
              </select>
              {allowRemove && selectedId && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => remove(typeName, selectedId)}
                  className="shrink-0 text-[11px]"
                >
                  {deleteId === selectedId ? 'Delete for every agent?' : 'Delete'}
                </Button>
              )}
            </div>
            {!selectedId && required && !autoDefault && (
              <p className="text-[10px] text-muted">
                Pick a saved sign-in, or add one below — this step can&apos;t run without it.
              </p>
            )}
            {selectedMissing && (
              <p className="text-[10px] text-muted" role="alert">
                The sign-in this step picked was deleted or disconnected. Pick another one —
                this step cannot run until you do.
              </p>
            )}
            {allowRemove && deleteId === selectedId && selectedId && (
              <p className="text-[10px] text-muted" role="alert">
                Delete removes this sign-in for every agent that uses it, not just this step.
                The key may still be live at the provider.
              </p>
            )}
          </div>
        )
      })}
      {loadError && <p className="text-[10px] text-muted">{loadError}</p>}
      {deleteError && (
        <p className="text-[10px] text-muted" role="alert">
          {deleteError}
        </p>
      )}
      <p className="text-[10px] text-muted">
        The secret itself is stored encrypted — only the sign-in&apos;s name is shown here, never its value.
      </p>
      {showCreate ? (
        <div className="space-y-2 rounded-md bg-surface-2 p-3">
          <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">New sign-in</label>
          <input
            type="text"
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
            placeholder="Name, e.g. My API login"
            className="input w-full"
          />
          {types.length > 1 && (
            <select
              value={createType}
              onChange={(e) => {
                setCreateType(e.target.value)
                setCreateFields({})
              }}
              className="select w-full"
            >
              {types.map((typeName) => (
                <option key={typeName} value={typeName}>
                  {CREDENTIAL_TYPES[typeName]?.displayName ?? typeName}
                </option>
              ))}
            </select>
          )}
          {(createDefinition?.properties ?? []).map((field) => (
            <div key={field.name} className="space-y-1">
              <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                {field.displayName}
                {field.required ? ' *' : ''}
              </label>
              <input
                type={field.type === 'password' ? 'password' : 'text'}
                autoComplete="off"
                value={createFields[field.name] ?? ''}
                onChange={(e) => setCreateFields((prev) => ({ ...prev, [field.name]: e.target.value }))}
                className="input w-full"
              />
            </div>
          ))}
          {createError && <p className="text-[10px] text-muted">{createError}</p>}
          <div className="flex gap-2">
            <Button size="sm" className="text-xs" disabled={creating} onClick={saveNew}>
              {creating ? 'Saving…' : 'Save sign-in'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setShowCreate(false)
                setCreateError(null)
              }}
              className="text-[11px]"
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setShowCreate(true)}
          className="text-[11px]"
        >
          + Add a sign-in
        </Button>
      )}
    </div>
  )
}

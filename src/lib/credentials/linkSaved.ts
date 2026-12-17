/**
 * Link a just-saved credential into the steps that need it (Lane B).
 *
 * Runtime auto-resolution (loadCredentialsForNodes) only picks a
 * credential when exactly ONE matching row exists. A user who already
 * had an older connection of the same type and saves a new one in the
 * maker prompt therefore ended with two matches, no auto-pick, and
 * steps that fail — while the prompt claimed "its steps will use this
 * saved connection automatically". The prompt parents now take the
 * saved credential id from onSaved and write it explicitly into each
 * matching step's `config.credentials[type]`, which the runtime
 * resolves by id ahead of any auto-pick.
 *
 * Matching: a step links when its provider's credential type is the
 * saved type and either the saved entry names no provider, the step
 * IS that provider, or the type is the shared Google type (one Google
 * account authorises every Google app). A step that already carries
 * an explicit credential for the type is left alone — a deliberate
 * earlier pick is never overwritten by a later save.
 *
 * Pure: returns a new workflow object; the input is not mutated.
 */
import { parseMissingEntry, PROVIDER_CREDENTIAL_TYPE, SHARED_GOOGLE_TYPE } from './providerMap'

export type LinkableWorkflow = {
  nodes: Array<{
    id?: string
    type?: string
    config?: Record<string, unknown> | null
    [key: string]: unknown
  }>
  [key: string]: unknown
}

export function linkCredentialToWorkflow<T extends LinkableWorkflow>(
  workflow: T,
  entry: string,
  credentialId: string,
): { workflow: T; linkedCount: number } {
  if (!workflow || !Array.isArray(workflow.nodes) || !credentialId) {
    return { workflow, linkedCount: 0 }
  }
  const { type, providerId } = parseMissingEntry(entry)
  let linkedCount = 0
  const nodes = workflow.nodes.map((node) => {
    const nodeType = typeof node?.type === 'string' ? node.type : ''
    if (PROVIDER_CREDENTIAL_TYPE[nodeType] !== type) return node
    if (providerId && nodeType !== providerId && type !== SHARED_GOOGLE_TYPE) return node
    const config =
      node.config && typeof node.config === 'object' ? (node.config as Record<string, unknown>) : {}
    const refs =
      config.credentials && typeof config.credentials === 'object'
        ? (config.credentials as Record<string, unknown>)
        : {}
    const existing = refs[type]
    if (typeof existing === 'string' && existing.trim()) return node
    linkedCount += 1
    return {
      ...node,
      config: { ...config, credentials: { ...refs, [type]: credentialId } },
    }
  })
  return { workflow: { ...workflow, nodes }, linkedCount }
}

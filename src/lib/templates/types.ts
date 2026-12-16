/**
 * Template library / marketplace types (AF-019).
 *
 * A template is a canonical WorkflowDefinition v1 (see
 * src/lib/workflow/canonical.ts) plus marketplace metadata. Two kinds:
 *
 * - Official seeds: live in code (src/lib/templates/seeds.ts), never in
 *   the database, so they can never drift from the canonical gate. Their
 *   install counts live in `template_install_counts` (one row per
 *   template id, incremented only by a real install).
 * - Community templates: rows in `workflow_templates`, published by a
 *   user from one of their agents. Publishing snapshots the definition
 *   at publish time — later edits to the agent never change the
 *   published copy. Install counts live on the row itself.
 *
 * No fake popularity anywhere: a template with no installs reads 0,
 * and there are no ratings (nothing in the product collects them).
 */

import type { WorkflowDefinition } from '@/lib/workflow/canonical'

export const WORKFLOW_TEMPLATES_COLLECTION = 'workflow_templates'
export const TEMPLATE_INSTALL_COUNTS_COLLECTION = 'template_install_counts'

/** Longest template name / category accepted. */
export const MAX_TEMPLATE_NAME_CHARS = 100
export const MAX_TEMPLATE_CATEGORY_CHARS = 40
export const MAX_TEMPLATE_DESCRIPTION_CHARS = 500
export const MAX_TEMPLATE_TAGS = 10

/** Where a template came from. */
export type TemplateSource = 'official' | 'community'

/** A template as stored / seeded, before the public shape is built. */
export type TemplateRecord = {
  id: string
  name: string
  description: string
  category: string
  tags: string[]
  definition: WorkflowDefinition
  /** Credential types the graph needs (derived from the node registry). */
  requiredIntegrations: string[]
  source: TemplateSource
  /** Owner for community templates; undefined for official seeds. */
  userId?: string
  installs: number
  createdAt: Date
  updatedAt: Date
}

/** What the API returns for one template (never includes a user id). */
export type PublicTemplate = {
  id: string
  name: string
  description: string
  category: string
  tags: string[]
  nodeCount: number
  requiredIntegrations: string[]
  installs: number
  source: TemplateSource
  createdAt: string
}

export function toPublicTemplate(record: TemplateRecord): PublicTemplate {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    category: record.category,
    tags: [...record.tags],
    nodeCount: record.definition.nodes.length,
    requiredIntegrations: [...record.requiredIntegrations],
    installs: record.installs,
    source: record.source,
    createdAt: record.createdAt.toISOString(),
  }
}

/** An error that already knows its HTTP status (handlers pass it through). */
export class TemplateError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

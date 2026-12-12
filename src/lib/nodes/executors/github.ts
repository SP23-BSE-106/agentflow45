/**
 * Github node executor (AF-021).
 *
 * Thin wrapper: the generic integration executor does the work
 * (credential resolution, operation validation, SDK call, item
 * mapping). The merge lane adds `github: executeGithubNode` to the
 * item executor's map; no other engine change is needed.
 */

import { makeIntegrationExecutor } from '@/lib/nodes/adapters/integration'

export const executeGithubNode = makeIntegrationExecutor('github')

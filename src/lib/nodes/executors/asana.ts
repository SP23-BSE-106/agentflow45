/**
 * Asana node executor (AF-021).
 *
 * Thin wrapper: the generic integration executor does the work
 * (credential resolution, operation validation, SDK call, item
 * mapping). The merge lane adds `asana: executeAsanaNode` to the
 * item executor's map; no other engine change is needed.
 */

import { makeIntegrationExecutor } from '@/lib/nodes/adapters/integration'

export const executeAsanaNode = makeIntegrationExecutor('asana')

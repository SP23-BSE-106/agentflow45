/** Template library / marketplace (AF-019). */
export { TEMPLATE_SEEDS, findSeedTemplate } from './seeds'
export {
  listTemplates,
  getTemplate,
  listOwnTemplates,
  publishTemplate,
  deleteTemplate,
  installTemplate,
  requiredIntegrationsFor,
  type InstallResult,
} from './store'
export {
  toPublicTemplate,
  TemplateError,
  WORKFLOW_TEMPLATES_COLLECTION,
  TEMPLATE_INSTALL_COUNTS_COLLECTION,
  type PublicTemplate,
  type TemplateRecord,
  type TemplateSource,
} from './types'

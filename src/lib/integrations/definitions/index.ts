/**
 * Tier-2 declarative connectors — full catalog (AF-021).
 *
 * Concatenates the per-category definition arrays into one frozen
 * catalog. The counts are asserted by the catalog test.
 */

import type { ConnectorDefinition } from '../definition'

import { AI_DEFINITIONS } from './ai'
import { BUSINESS_DEFINITIONS } from './business'
import { COMMUNICATION_DEFINITIONS } from './communication'
import { CRM_DEFINITIONS } from './crm'
import { DATA_DEFINITIONS } from './data'
import { DEVTOOLS_DEFINITIONS } from './devtools'
import { FINANCE_DEFINITIONS } from './finance'
import { LIFESTYLE_DEFINITIONS } from './lifestyle'
import { MARKETING_DEFINITIONS } from './marketing'
import { PRODUCTIVITY_DEFINITIONS } from './productivity'
import { SOCIAL_DEFINITIONS } from './social'

export const TIER2_DEFINITIONS: ConnectorDefinition[] = [
  ...DEVTOOLS_DEFINITIONS,
  ...PRODUCTIVITY_DEFINITIONS,
  ...CRM_DEFINITIONS,
  ...MARKETING_DEFINITIONS,
  ...FINANCE_DEFINITIONS,
  ...SOCIAL_DEFINITIONS,
  ...AI_DEFINITIONS,
  ...DATA_DEFINITIONS,
  ...COMMUNICATION_DEFINITIONS,
  ...BUSINESS_DEFINITIONS,
  ...LIFESTYLE_DEFINITIONS,
]

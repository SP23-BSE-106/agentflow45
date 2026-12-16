/**
 * Dashboard template library (AF-019).
 *
 * Rewired from the v6 hardcoded list (which shipped invented ratings
 * and download counts and built a throwaway workflow in the browser)
 * to the real catalogue: TemplateBrowser reads GET /api/templates and
 * installs through POST /api/templates/:id/install, which copies the
 * template into the caller's own agents.
 */
'use client'

import { DashboardLayout } from '@/components/layout/DashboardLayout'
import TemplateBrowserLazy from '@/components/templates/TemplateBrowserLazy'

export default function TemplateMarketplacePage() {
  return (
    <DashboardLayout>
      <TemplateBrowserLazy />
    </DashboardLayout>
  )
}

/**
 * Wait node — pauses the run. The executor itself does the pausing; this
 * module only works out *when* to resume from the node config.
 *
 * Config (one of):
 *   amount + unit: number of seconds/minutes/hours/days to wait
 *     (default: 60 seconds when nothing is given)
 *   resumeAt: ISO date string to resume at
 *   resumeKind: 'time' (default) | 'webhook' | 'form' — webhook/form waits
 *     resume through the same resume endpoint when the external event
 *     arrives; a time wait also carries a `resumeAt` so the sweep can
 *     resume it. The panel writes `resumeKind`; the old panel key `resume`
 *     ('afterTimeInterval' | 'specificTime' | 'onWebhookCall' |
 *     'onFormSubmission') is still translated, so saved workflows keep
 *     waiting the same way.
 */

import type { NodeExecutor } from './context'

const UNIT_MS: Record<string, number> = {
  seconds: 1000,
  second: 1000,
  minutes: 60_000,
  minute: 60_000,
  hours: 3_600_000,
  hour: 3_600_000,
  days: 86_400_000,
  day: 86_400_000,
}

/**
 * The panel writes `resumeKind` ('time' | 'webhook' | 'form'). Back-compat:
 * the old panel wrote `resume` ('afterTimeInterval' | 'specificTime' |
 * 'onWebhookCall' | 'onFormSubmission') — translate it, so a workflow
 * saved before the fix keeps waiting the same way. New panels never write
 * `resume`.
 */
function normalizeResumeKind(value: unknown): 'time' | 'webhook' | 'form' {
  if (value === 'webhook' || value === 'onWebhookCall') return 'webhook'
  if (value === 'form' || value === 'onFormSubmission') return 'form'
  return 'time'
}

export const executeWaitNode: NodeExecutor = async ({ config }) => {
  const resumeKind = normalizeResumeKind(config.resumeKind ?? config.resume)
  let resumeAt: Date
  const MAX_WAIT_MS = 366 * 86_400_000
  if (typeof config.resumeAt === 'string' && config.resumeAt.trim()) {
    resumeAt = new Date(config.resumeAt)
    if (Number.isNaN(resumeAt.getTime())) {
      throw new Error('Wait node: config.resumeAt is not a valid date.')
    }
    if (resumeAt.getTime() - Date.now() > MAX_WAIT_MS) {
      throw new Error('Wait node: resumeAt is more than a year away — that run would never resume.')
    }
  } else if (config.amount !== undefined || config.unit !== undefined) {
    // A configured amount/unit must mean what it says: a typo'd unit or
    // a non-positive amount used to silently become 60 seconds.
    const amount = Number(config.amount)
    const unit = typeof config.unit === 'string' ? config.unit.toLowerCase() : 'seconds'
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Wait node: amount must be a positive number.')
    }
    if (!(unit in UNIT_MS)) {
      throw new Error(`Wait node: unknown unit "${unit}" (use seconds, minutes, hours or days).`)
    }
    const ms = amount * UNIT_MS[unit]
    if (ms > MAX_WAIT_MS) {
      throw new Error('Wait node: that wait is more than a year — the run would never resume.')
    }
    resumeAt = new Date(Date.now() + ms)
  } else {
    resumeAt = new Date(Date.now() + 60_000)
  }
  return { items: [], wait: { resumeAt, resumeKind } }
}

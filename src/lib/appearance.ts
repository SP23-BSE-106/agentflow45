/**
 * Workspace accent choices (appearance.accent).
 *
 * The setting used to be stored and echoed but never applied — no UI
 * control, no CSS read it. Now it is a closed allowlist: the Settings
 * page offers exactly these, the workspace-settings API stores only
 * these, and DashboardLayout stamps the choice as `data-accent` on
 * <html>, where globals.css maps each name to the --accent* variables
 * (light and dark). Anything else (legacy junk) reads as 'emerald',
 * the original brand teal, so a corrupt row can never inject CSS.
 */

export const ACCENT_CHOICES = [
  { value: 'emerald', label: 'Emerald (default)' },
  { value: 'blue', label: 'Blue' },
  { value: 'violet', label: 'Violet' },
  { value: 'amber', label: 'Amber' },
  { value: 'rose', label: 'Rose' },
] as const

export type AccentChoice = (typeof ACCENT_CHOICES)[number]['value']

export const DEFAULT_ACCENT: AccentChoice = 'emerald'

export function isAccentChoice(value: unknown): value is AccentChoice {
  return ACCENT_CHOICES.some((choice) => choice.value === value)
}

/** The accent that will actually take effect for a stored value. */
export function resolveAccent(value: unknown): AccentChoice {
  return isAccentChoice(value) ? value : DEFAULT_ACCENT
}

/** Apply an accent choice to the document (browser only; no-op on server). */
export function applyAccent(value: unknown): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.accent = resolveAccent(value)
}

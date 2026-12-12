/**
 * Shared user display helpers (dedup lane M-2 / MERGE-8, from C3 F9).
 *
 * One `getUserInitials` + `getUserDisplayName` for the whole tree;
 * the same split-on-space → first letters → uppercase → 2 chars logic
 * used to live, copied, in Navbar, Sidebar and DashboardLayout.
 *
 * Guest fallback, settled once here: a guest (no user record) is "G"
 * for initials and "Guest" for the name — the Sidebar's reading, which
 * treats a guest as a settled state, not a loading one. "??" is kept
 * only for a signed-in user with no name or email on record.
 */
export type DisplayUser = { fullName?: string | null; email?: string | null } | null | undefined

export function getUserInitials(user: DisplayUser): string {
  if (!user) return 'G'
  const name = user.fullName || user.email || ''
  if (!name) return '??'
  return name
    .split(' ')
    .map((p) => p[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)
}

export function getUserDisplayName(user: DisplayUser): string {
  if (!user) return 'Guest'
  return user.fullName || user.email?.split('@')[0] || 'User'
}

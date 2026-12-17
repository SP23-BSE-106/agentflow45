/**
 * Shared input rules for the auth endpoints — one place, so signup,
 * reset, change-password and profile can never drift apart (the password
 * policy used to be copy-pasted into three handlers).
 */

/** A JSON field that is not a string is missing, never a crash. */
export function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

/**
 * Names as people actually write them: Unicode letters, spaces, hyphens,
 * apostrophes and periods (Mary-Jane, O'Brien, José). The old
 * /^[A-Za-z\s]+$/ rule rejected all of those at signup.
 */
export function isValidFullName(fullName: string): boolean {
  return fullName.length <= 100 && /^[\p{L}][\p{L}\s.'-]*$/u.test(fullName)
}

export const PASSWORD_POLICY_MESSAGE =
  'Password must be at least 8 characters and include an uppercase letter, a number, and a special character'

export const PASSWORD_TOO_LONG_MESSAGE =
  'Password is too long. Use at most 72 characters.'

/**
 * bcrypt only reads the first 72 BYTES of a password and silently ignores
 * the rest, so a longer password would accept logins that differ after
 * byte 72. Refuse those at set-time instead of pretending the whole
 * password is checked.
 */
export function passwordTooLong(password: string): boolean {
  return new TextEncoder().encode(password).length > 72
}

export function isStrongPassword(password: string): boolean {
  return (
    password.length >= 8 &&
    /[A-Z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  )
}

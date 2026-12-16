/**
 * Billing barrel (AF-020). Plans, entitlements, metering, team ownership.
 * Stripe itself is NOT re-exported here: checkout, verify-session and
 * the signed webhook already exist under src/app/api/payments/ and
 * src/lib/stripe.ts / src/lib/payments.ts — this lane reuses them, it
 * does not build a second payment integration.
 */
export * from './plans'
export * from './entitlements'
export * from './metering'
export * from './teams'
export * from './summary'

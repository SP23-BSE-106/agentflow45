import Stripe from 'stripe'

// Stripe client is created lazily, on first use, rather than at module load.
// `next build` imports this module while collecting page data, and Vercel does
// not have `.env.local`, so eager initialization crashed the deploy.
let client: Stripe | null = null

/**
 * Fail closed on test/live mode confusion. Production must hold a live key
 * (sk_live_/rk_live_); every other environment must hold a test key
 * (sk_test_/rk_test_). A test key in production would let test cards mint
 * real Pro; a live key outside production risks real charges from a dev or
 * preview deployment. The key value itself is never echoed.
 */
export function assertStripeKeyMode(key: string): void {
  const isLiveKey = key.startsWith('sk_live_') || key.startsWith('rk_live_')
  const isTestKey = key.startsWith('sk_test_') || key.startsWith('rk_test_')
  if (!isLiveKey && !isTestKey) {
    throw new Error(
      'STRIPE_SECRET_KEY is not a recognisable Stripe secret key for either mode. Refusing to start Stripe.',
    )
  }
  if (process.env.NODE_ENV === 'production' && !isLiveKey) {
    throw new Error(
      'STRIPE_SECRET_KEY is a test-mode key but this is a production deployment. Set the live-mode key; refusing to run checkout in test mode.',
    )
  }
  if (process.env.NODE_ENV !== 'production' && !isTestKey) {
    throw new Error(
      'STRIPE_SECRET_KEY is a live-mode key outside production. Set a test-mode key for this environment; refusing to risk real charges.',
    )
  }
}

export function getStripe(): Stripe {
  if (client) return client

  const key = process.env.STRIPE_SECRET_KEY
  if (!key) {
    throw new Error(
      'STRIPE_SECRET_KEY is missing from environment variables. Set it in Vercel project settings.'
    )
  }
  assertStripeKeyMode(key)

  // Initializing Stripe client without explicit apiVersion per guidelines
  client = new Stripe(key)
  return client
}

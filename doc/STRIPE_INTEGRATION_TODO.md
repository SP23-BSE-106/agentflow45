# Stripe integration — one-time payments, no webhook

## What the code does

- Checkout lives in `src/app/api/payments/checkout/handler.ts`, reached
  through the payments catch-all (`src/app/api/payments/[[...path]]/`).
- The server creates a fixed $19 USD one-time payment for 30 days of Pro.
  Client-supplied modes and line items are ignored.
- `success_url` / `cancel_url` point at `/dashboard/payment`. Local
  development returns to the current app origin; production uses `DOMAIN`,
  which must be the deployed app's absolute HTTP(S) URL.
- The buyer must be signed in before checkout. On return,
  `verify-session` retrieves the session with Stripe's secret key, checks
  its payment status, amount, currency, and account owner, then grants
  30 days of Pro.
- No webhook or publishable key is required for hosted Checkout. The buyer
  must return to the app for activation; if they do not, payment needs
  manual verification.
- Payments do not renew automatically. The buyer must purchase again after
  the 30-day term to keep Pro access.

## Environment variables

```env
STRIPE_SECRET_KEY=sk_test_...
DOMAIN=https://your-deployed-app.example.com
```

The publishable key is not used by this server-created hosted Checkout flow.
Use Stripe test keys and the test card `4242 4242 4242 4242` for demos.
See the Stripe dashboard for keys: https://dashboard.stripe.com/test/apikeys

import { notFound } from "next/navigation";

/**
 * Dev-only error-boundary trigger (gap-close lane G5).
 *
 * Throws during render so the route error boundary (src/app/error.tsx)
 * renders live. Production users can never reach the throw by default:
 * in a production build NODE_ENV is "production" and the route answers
 * 404 via notFound(). The ONLY exception is the explicit operator
 * opt-in AGENTFLOW_DEV_ERROR=1, which exists because `next dev` cannot
 * run this tree in this environment (webpack dev fails tree-wide on
 * `Can't resolve 'net'` from the instrumentation's mongo import, and
 * Turbopack dev dies compiling — both proven 2026-11-29, see
 * audit/gap-close-g5/REPORT.md), so a live trigger needs a production
 * build with the var set. The var is unset in every real deployment;
 * even with it set, the only effect is rendering the error page.
 * force-dynamic so the build never tries to prerender it (a prerender
 * would throw and fail the build) and the gate is evaluated per request.
 *
 * Keep-or-remove decision: audit/gap-close-g5/REPORT.md.
 */
export const dynamic = "force-dynamic";

export default function DevErrorPage() {
  if (process.env.NODE_ENV === "production" && process.env.AGENTFLOW_DEV_ERROR !== "1") {
    notFound();
  }
  throw new Error("dev-error trigger: intentional render failure");
}

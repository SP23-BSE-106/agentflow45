"use client";

import * as React from "react";
import { ErrorState } from "@/components/ui/ErrorState";
import { describeError, reloadOnceForStaleChunk } from "@/lib/errors";

/**
 * Root error page (canvas lane C1, contract E1): catches errors thrown
 * by the root layout itself, where nothing else can render. It must
 * render its own <html> and <body>, and it cannot use PublicLayout or
 * next/link — there is no router context when the root has failed —
 * so the way-back link is a plain <a>. The small inline styles keep
 * the page centred and readable even if the stylesheet fails to load
 * along with the root.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const plain = describeError(error);

  React.useEffect(() => {
    console.error(error);
    reloadOnceForStaleChunk(error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <div
          style={{
            display: "flex",
            minHeight: "100vh",
            alignItems: "center",
            justifyContent: "center",
            padding: "24px 16px",
          }}
        >
          <ErrorState
            title={plain.title}
            message={plain.message}
            whatToDo={plain.whatToDo}
            onRetry={reset}
            retryLabel="Try again"
            plainLinks
          />
        </div>
      </body>
    </html>
  );
}

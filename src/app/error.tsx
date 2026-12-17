"use client";

import * as React from "react";
import { PublicLayout } from "@/components/layout/PublicLayout";
import { ErrorState } from "@/components/ui/ErrorState";
import { describeError, reloadOnceForStaleChunk } from "@/lib/errors";

/**
 * Route error page (canvas lane C1, contract E1): catches any error
 * thrown while a page renders. Plain words only — the raw error stays
 * in the console for debugging and is never shown to the user.
 */
export default function Error({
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
    <PublicLayout>
      <div className="mx-auto flex min-h-[60vh] w-full max-w-[720px] flex-col justify-center px-4 py-12 sm:px-6">
        <ErrorState
          title={plain.title}
          message={plain.message}
          whatToDo={plain.whatToDo}
          onRetry={reset}
          retryLabel="Try again"
        />
      </div>
    </PublicLayout>
  );
}

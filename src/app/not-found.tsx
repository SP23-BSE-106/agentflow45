import { PublicLayout } from "@/components/layout/PublicLayout";
import { ErrorState } from "@/components/ui/ErrorState";

/**
 * Plain-language 404 (canvas lane C1, contract E1): one clear
 * sentence, one clear next step, in the liquid-glass style — the
 * same shared ErrorState the error pages use, so every error surface
 * looks and reads the same.
 */
export default function NotFound() {
  return (
    <PublicLayout>
      <div className="mx-auto flex min-h-[60vh] w-full max-w-[720px] flex-col justify-center px-4 py-12 sm:px-6">
        <ErrorState
          title="This page does not exist"
          message="The link may be mistyped, or the page may have moved."
          whatToDo="Go back to the dashboard and start again from there."
          backHref="/dashboard"
          backLabel="Go to the dashboard"
        />
      </div>
    </PublicLayout>
  );
}

"use client";

/**
 * C4a: the template browser loads on demand. It is the whole content of the
 * templates pages, but it is not needed for first paint — the page shell
 * (header, back link) renders first and the browser chunk loads after
 * hydration. `ssr: false` is only allowed in a client component, hence this
 * wrapper: the public templates page is a server component, so it renders
 * this instead of TemplateBrowser directly.
 */
import dynamic from "next/dynamic";

const TemplateBrowser = dynamic(() => import("./TemplateBrowser"), {
  ssr: false,
  loading: () => (
    <div
      className="border-t border-b border-[var(--border)] py-6"
      role="status"
      aria-label="Loading templates"
    >
      <p className="text-xs font-semibold">Loading templates…</p>
      <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--muted)]">
        The template library is loading.
      </p>
    </div>
  ),
});

export default function TemplateBrowserLazy() {
  return <TemplateBrowser />;
}

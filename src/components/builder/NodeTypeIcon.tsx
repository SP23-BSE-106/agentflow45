// G2 (gap-close, MERGE-9): the app-mark icon + tile shared by the builder
// page (palette, inspector, empty state) and the lazily-loaded canvas
// (node cards). They live in this module — not in the page — because the
// canvas cannot import them from the page (circular: the page dynamically
// imports the canvas) and the page cannot import them from the canvas
// module (a static import of the canvas file would pull React Flow back
// into the page's initial chunk and defeat the lazy split). Duplicating
// them in both files would recreate the duplicate the dedup work just
// removed. Moved verbatim from src/app/workflow-builder/page.tsx.
import { AppMark, connectionForNode } from "@/components/icons/app-icons";

/**
 * The app mark for a node kind: the recognisable mark of the app or service
 * the step involves (OpenRouter, NVIDIA, Hugging Face, Moonshot for AI
 * steps; files, web, link, clock, and so on for the rest), drawn as an
 * original inline SVG in `@/components/icons/app-icons`. For an AI step the
 * mark follows the model picked in the step's settings, so the card shows
 * which provider actually answers. Deliberately a small wrapper rather
 * than a lookup table of components: resolving a component through a map
 * during render is exactly what react-hooks/static-components warns about.
 */
export const TypeIcon = ({
  type,
  className,
  config,
}: {
  type?: string;
  className?: string;
  config?: Record<string, unknown> | null;
}) => {
  const connection = connectionForNode(type, config);
  return <AppMark markKey={connection.key} className={className} />;
};

/** The small tile an app mark sits in: tinted surface, 10px radius, accent outline when selected. */
export const TypeIconTile = ({
  type,
  config,
  selected,
}: {
  type?: string;
  config?: Record<string, unknown> | null;
  selected?: boolean;
}) => (
  <span
    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-surface-2 ${
      selected ? "border border-[var(--accent)]" : ""
    }`}
  >
    <TypeIcon type={type} config={config} className="icon-sm text-[var(--accent)]" />
  </span>
);

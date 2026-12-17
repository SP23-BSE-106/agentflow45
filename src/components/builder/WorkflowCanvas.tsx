"use client";

// G2 (gap-close, MERGE-9): the builder canvas in its own module, so it
// loads as a separate lazy chunk instead of one 1,026,501-byte chunk with
// the page (merge-8 §5, measured by M-3a). The page statically imported 10
// runtime values from `reactflow` and called its hooks at top level; every
// one of those imports and hook calls now lives here, and the page owns
// only the workflow data (nodes/edges as plain state) plus type imports
// (`import type { Node, Edge }`), which the compiler erases. The canvas
// is a controlled renderer: it applies React Flow's changes with
// applyNodeChanges/applyEdgeChanges/addEdge and reports the new arrays
// up through onNodesChange/onEdgesChange, so every page handler (add,
// delete, duplicate, rename, undo/redo, run trace) keeps working on the
// same arrays it always owned. The canvas IS the first paint, so the
// page covers it with a skeleton while the chunk loads (the skeleton
// itself lives in the page — importing it from here would pull React
// Flow back into the initial bundle).
//
// Moved verbatim from src/app/workflow-builder/page.tsx except for the
// narrow-fit width, which arrives as a prop (narrowWidth) instead of the
// page's module constant — a static import of that constant from the page
// would be circular, and duplicating the number would recreate a
// duplicate. Run-panel / run-state code is untouched: the node card only
// renders the runState the page already paints onto data (C2a), and the
// in-flight dotted edges come from the defaultEdgeOptions prop.

/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps */

import * as React from "react";
import ReactFlow, {
  MiniMap,
  Controls,
  Background,
  useReactFlow,
  useStore,
  Handle,
  Position,
  applyNodeChanges,
  applyEdgeChanges,
  addEdge,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange,
  type Connection,
} from "reactflow";
import "reactflow/dist/style.css";

import { X } from "lucide-react";
import { connectionForNode } from "@/components/icons/app-icons";
import { TypeIconTile } from "@/components/builder/NodeTypeIcon";
import {
  connectionRefusal,
  isDefinitionOnlyNode,
  isTriggerNodeType,
  nodeConnectionLabel,
} from "@/lib/workflow/builderCheck";
import {
  animateViewport,
  controlsPosition,
  fitViewportForNodes,
  type Viewport,
} from "@/lib/motion/spring";

/** Ids of the leftmost column: the workflow's first steps. Node positions
 * are grid values, so the minimum x names the column exactly. */
const firstColumnIds = (nodes: { id: string; position: { x: number; y: number } }[]) => {
  if (nodes.length === 0) return [];
  const minX = Math.min(...nodes.map((n) => n.position.x));
  return nodes.filter((n) => n.position.x - minX < 1).map((n) => ({ id: n.id }));
};

// ── Spring-driven viewport fits (Apple-fix, Lane F2) ────────────────────
// fitView's fixed 300ms tween cannot be grabbed mid-flight, so fits now
// ride the house spring from the live viewport instead. One in-flight
// fit at a time (a single builder instance owns the canvas); a new fit
// stops the old one, and a user grab stops it too (onMoveStart on the
// ReactFlow component below). Under reduced motion the fit jumps.
let activeFitAnimation: { stop: () => void } | null = null;

function stopFitAnimation(): void {
  activeFitAnimation?.stop();
  activeFitAnimation = null;
}

/** Spring the canvas to fit these nodes (same target fitView would pick). */
function springFit(
  rf: { getViewport: () => Viewport; setViewport: (v: Viewport) => void },
  nodes: { id: string; x: number; y: number; width: number; height: number }[],
  viewWidth: number,
  viewHeight: number,
  minZoom: number,
): void {
  const target = fitViewportForNodes(
    nodes.map((n) => ({ x: n.x, y: n.y, width: n.width, height: n.height })),
    viewWidth,
    viewHeight,
    { padding: 0.3, minZoom, maxZoom: 1 },
  );
  if (!target) return;
  stopFitAnimation();
  activeFitAnimation = animateViewport(rf.getViewport(), target, (next) => rf.setViewport(next));
}

/**
 * Fits the viewport to whatever is on the canvas. Lives *inside* ReactFlow so
 * it can reach `useReactFlow`, and only runs when the token changes — adding a
 * node from the library or from Kimi would otherwise drop it out of view.
 *
 * Two guards, learned from the no-auth red-team (Lane D2): React Flow's
 * fitView is a silent no-op while ANY node is still unmeasured, and a new
 * node only gets its size after layout — so a fit fired in the same commit
 * as the add sees the new node with no size and does nothing. The canvas
 * then stayed on the first step's fit (2x zoom, capped), with every later
 * step fitted never and landing off-canvas — on narrow widths, under the
 * Helper drawer, which used to overlay the canvas. (§8: the Helper is now
 * an in-flow section below the canvas on narrow widths, so the fit no
 * longer has to dodge it; on wide screens the docked panel is in-flow
 * flex and the canvas box already accounts for it.) So the fit runs after
 * layout, names every node explicitly, never zooms past 1x, and runs once
 * more after the animation settles — the second pass catches a first pass
 * that no-opped.
 * (H14: this is the fixed AutoFit ported from the no-auth build; the old
 * auth version called fitView with no node subset and no maxZoom, so it
 * fitted the first step at ~2x and never re-fitted.)
 *
 * Narrow canvases (B7): fitting the whole graph at 390px shrinks a
 * 2-column workflow to ~0.54x — cards 138px wide, body text ~6px. So on
 * a canvas narrower than 640px the fit targets a subset instead: the
 * step just added (`latest`, so an add lands legibly in view) or the
 * first column (`first`, so a generated workflow starts legible); the
 * rest of the graph is a pan away. Wide canvases fit everything, as
 * before. `width`/`mode` are read from the token-change render.
 *
 * Narrow canvases (H15): that subset rule is wrong for a flow the user
 * just built by adding steps one by one on a phone — the adds now stack
 * in a single vertical column (see `isNarrowViewport`), so a 4-step flow
 * spans one card width and fitting it whole stays legible. The fit
 * therefore tries the whole graph first and only falls back to the
 * subset when the fitted zoom would drop below 0.35 (a long flow, where
 * whole-graph would shrink cards to postage stamps). The zoom is
 * estimated from the measured node bounds against the viewport, with
 * the same 0.3 padding fitView applies.
 */
const AutoFit = ({
  token,
  mode,
  narrowWidth,
}: {
  token: number;
  mode: "first" | "latest";
  narrowWidth: number;
}) => {
  const { getNodes, getViewport, setViewport } = useReactFlow();
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  React.useEffect(() => {
    if (token <= 0) return;
    let cancelled = false;
    const fitAll = () => {
      if (cancelled) return;
      const nodes = getNodes();
      if (nodes.length === 0) return;
      // The fit rides the house spring from the live viewport (Apple-fix
      // Lane F2); the same 0.3 padding and 1x ceiling fitView used.
      const fitNodes = (
        targets: { id: string; x: number; y: number; width: number; height: number }[],
      ) =>
        springFit(
          { getViewport, setViewport },
          targets,
          width || 800,
          height || 600,
          width && width < narrowWidth ? 0.1 : 0.5,
        );
      if (width && width < narrowWidth) {
        // H15: estimate the zoom a whole-graph fit would pick, from the
        // measured node bounds against the viewport (0.3 padding on
        // each side, as fitView applies it). At 0.35 or above the whole
        // flow stays readable, so fit it whole; below that, fall back
        // to the B7 subset fit.
        const measured = nodes.map((n) => ({
          id: n.id,
          x: n.position.x,
          y: n.position.y,
          w: n.width ?? 256,
          h: n.height ?? 170,
        }));
        const minX = Math.min(...measured.map((n) => n.x));
        const minY = Math.min(...measured.map((n) => n.y));
        const maxX = Math.max(...measured.map((n) => n.x + n.w));
        const maxY = Math.max(...measured.map((n) => n.y + n.h));
        const spanW = Math.max(1, maxX - minX);
        const spanH = Math.max(1, maxY - minY);
        const zoomAll = Math.min(width / (spanW * 1.6), (height || 600) / (spanH * 1.6));
        if (zoomAll >= 0.35) {
          fitNodes(measured.map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.w, height: n.h })));
          return;
        }
        if (mode === "latest") {
          const last = nodes[nodes.length - 1];
          const m = measured.find((n) => n.id === last.id);
          if (m) fitNodes([{ id: m.id, x: m.x, y: m.y, width: m.w, height: m.h }]);
        } else {
          const firstIds = new Set(firstColumnIds(nodes).map((n) => n.id));
          fitNodes(
            measured
              .filter((n) => firstIds.has(n.id))
              .map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.w, height: n.h })),
          );
        }
        return;
      }
      // Wide canvas. C2b: the whole graph is not always fittable at the
      // 0.5 floor — a tall graph overflows the canvas and strands its top
      // and bottom rows where no tap could reach them (measured 2026-11-29:
      // a 16-node graph fit at 0.5 spanned y=6..693 in a 389px canvas, so
      // Start, Greet and any fresh top-row step sat under the header and
      // could not be selected). Same rule as the narrow B7 fit above: at
      // 0.35 or above the whole flow stays readable, so fit it whole;
      // below that, fit the first column (or the latest node for a fresh
      // add) and let the rest be a pan away.
      const measured = nodes.map((n) => ({
        id: n.id,
        x: n.position.x,
        y: n.position.y,
        w: n.width ?? 256,
        h: n.height ?? 170,
      }));
      const minX = Math.min(...measured.map((n) => n.x));
      const minY = Math.min(...measured.map((n) => n.y));
      const maxX = Math.max(...measured.map((n) => n.x + n.w));
      const maxY = Math.max(...measured.map((n) => n.y + n.h));
      const spanW = Math.max(1, maxX - minX);
      const spanH = Math.max(1, maxY - minY);
      const zoomAll = Math.min(width / (spanW * 1.6), (height || 600) / (spanH * 1.6));
      if (zoomAll >= 0.35) {
        fitNodes(measured.map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.w, height: n.h })));
        return;
      }
      if (mode === "latest") {
        const last = nodes[nodes.length - 1];
        const m = measured.find((n) => n.id === last.id);
        if (m) fitNodes([{ id: m.id, x: m.x, y: m.y, width: m.w, height: m.h }]);
      } else {
        const firstIds = new Set(firstColumnIds(nodes).map((n) => n.id));
        fitNodes(
          measured
            .filter((n) => firstIds.has(n.id))
            .map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.w, height: n.h })),
        );
      }
    };
    const raf = requestAnimationFrame(() => {
      window.setTimeout(fitAll, 60);
    });
    const settle = window.setTimeout(fitAll, 500);
    return () => {
      cancelled = true;
      stopFitAnimation();
      cancelAnimationFrame(raf);
      window.clearTimeout(settle);
    };
  }, [token]);
  return null;
};

/**
 * Mount-only fit for narrow canvases (B7). React Flow's initial `fitView`
 * fits the whole graph, which at 390px shrinks a 2-column workflow to
 * ~0.54x. On a canvas narrower than 640px this re-fits once, shortly
 * after mount, to the leftmost column (the workflow's first steps) at up
 * to 1x, so the start is legible and the rest is a pan away — the same
 * two-pass shape as AutoFit, so a workflow loaded from storage just
 * after mount is caught by the settle pass. Wide canvases are untouched
 * (the initial fitView already fits all), and later resizes never refit,
 * so a view the user panned or zoomed deliberately is never moved.
 */
const NarrowInitialFit = ({ narrowWidth }: { narrowWidth: number }) => {
  const { getNodes, getViewport, setViewport } = useReactFlow();
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const doneRef = React.useRef(false);
  const mountedAtRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (mountedAtRef.current === null) mountedAtRef.current = Date.now();
    if (doneRef.current || !width || width >= narrowWidth) return;
    if (mountedAtRef.current !== null && Date.now() - mountedAtRef.current > 3000) return;
    doneRef.current = true;
    let cancelled = false;
    const fitFirst = () => {
      if (cancelled) return;
      const nodes = getNodes();
      if (nodes.length === 0) return;
      const firstIds = new Set(firstColumnIds(nodes).map((n) => n.id));
      springFit(
        { getViewport, setViewport },
        nodes
          .filter((n) => firstIds.has(n.id))
          .map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, width: n.width ?? 256, height: n.height ?? 170 })),
        width,
        height || 600,
        0.1,
      );
    };
    const raf = requestAnimationFrame(() => {
      window.setTimeout(fitFirst, 60);
    });
    const settle = window.setTimeout(fitFirst, 500);
    return () => {
      cancelled = true;
      stopFitAnimation();
      cancelAnimationFrame(raf);
      window.clearTimeout(settle);
    };
  }, [width]);
  return null;
};

/**
 * Re-fits once when the canvas width moves shortly after mount.
 * Merge interaction (Lane C x Lane D): the canvas mounts with both
 * side panels closed (Lane D: panels start closed so the server HTML
 * is correct on phones) and React Flow's initial `fitView` fits the
 * workflow to that full-width canvas; the mount effect then opens
 * both panels on desktop, the canvas narrows by ~560px, and the
 * fitted zoom goes stale — the right column of cards runs off the
 * canvas and the fit-aware minimap pops up over the top-right card.
 * Watching the width and re-fitting once when it first moves keeps
 * the end state fitted, without ever touching a view the user panned
 * or zoomed deliberately (later resizes do not refit).
 */
const RefitAfterPanelsOpen = ({ narrowWidth }: { narrowWidth: number }) => {
  const { getNodes, getViewport, setViewport } = useReactFlow();
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const nodeCount = useStore((s) => s.nodeInternals.size);
  const firstWidthRef = React.useRef<number | null>(null);
  const doneRef = React.useRef(false);
  const mountedAtRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (mountedAtRef.current === null) mountedAtRef.current = Date.now();
    if (doneRef.current || nodeCount === 0 || !width) return;
    if (firstWidthRef.current === null) {
      firstWidthRef.current = width;
      return;
    }
    // Panels opening narrows the canvas by hundreds of px within a
    // frame or two of mount; a later window resize is not this.
    if (Math.abs(width - firstWidthRef.current) > 50 && mountedAtRef.current !== null && Date.now() - mountedAtRef.current < 3000) {
      doneRef.current = true;
      // H14: cap at 1x like every other fit — an uncapped refit could put a
      // one-step canvas back at ~2x, the exact defect this lane fixes.
      springFit(
        { getViewport, setViewport },
        getNodes().map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, width: n.width ?? 256, height: n.height ?? 170 })),
        width,
        height || 600,
        width < narrowWidth ? 0.1 : 0.5,
      );
    }
  }, [width, nodeCount, getViewport, setViewport, getNodes]);
  return null;
};

// Ledger-panel node: surface, 4px radius, hairline border, mono id,
// status lamp + word. Teal appears only on the selected node. The lamp
// reads the node's own connection state (display only, from the store):
// a node with no edge cannot run, so it reads Unlinked in amber; a
// connected node reads Connected in teal. A definition-only node (a Form
// Trigger, which only defines the hosted form and is unconnected by
// design) never reads Unlinked — it reads "Form definition" instead.
const CustomNodeComponent = ({ id, data, selected }: { id: string; data: any; selected: boolean }) => {
  const { deleteElements } = useReactFlow();
  const connected = useStore((s) => s.edges.some((e) => e.source === id || e.target === id));
  const definitionOnly = isDefinitionOnlyNode(data.type);

  /** Deleting from the card itself, without a trip through the side panel.
   *  React Flow removes the attached edges along with the node. */
  const handleCardDelete = (event: React.MouseEvent) => {
    event.stopPropagation();
    deleteElements({ nodes: [{ id }] });
  };

  // Node cards are w-64 (not w-52): the plain-words connection line under
  // the title — e.g. "Form start · someone fills a form" (35 chars at 8px
  // mono) — must fit on one line; at w-52 it truncated mid-word.
  // C2a: a run paints its result onto the card itself — done steps get a
  // green check, the failed step gets a red glow and its error in plain
  // words. G6b: while a step is in flight its card shows "Running…"
  // (runState "running", set the moment the step-started event arrives).
  // The state rides on data.runState / data.runError, which
  // buildWorkflowPayload never serialises (it maps nodes explicitly), so
  // a run can never leak into a saved graph.
  const runState = (data.runState === "done" || data.runState === "failed" || data.runState === "running") ? data.runState : null;
  return (
    <div
      className={`group relative rounded-[4px] border bg-[var(--surface)] p-3 text-left w-64 ${
        selected ? "border-[var(--accent)]" : "border-[var(--border)] hover:border-[var(--border-strong)]"
      } ${runState === "failed" ? "run-state-failed" : runState === "done" ? "run-state-done" : runState === "running" ? "run-state-running" : ""}`}
    >
      {/* Delete — a 44px hit area (audit M1): the visible chip stays
          24px but the button is 44px, so a finger does not have to
          hit the chip exactly. On a coarse pointer the chip is fully
          opaque (audit m4): hover-reveal does not exist on touch. */}
      <button
        type="button"
        data-card-control
        aria-label={`Delete ${data.label}`}
        title={`Delete ${data.label}`}
        onClick={handleCardDelete}
        onMouseDown={(e) => e.stopPropagation()}
        className="nodrag nopan absolute -right-2.5 -top-2.5 z-10 flex h-11 w-11 items-center justify-center text-muted opacity-60 transition-colors hover:text-[var(--danger)] focus-visible:opacity-100 focus-visible:outline-none group-hover:opacity-100 pointer-coarse:opacity-100 active:scale-[0.97]"
      >
        <span className="flex h-6 w-6 items-center justify-center rounded-sm border border-[var(--border)] bg-[var(--surface-2)] hover:border-[var(--danger)]">
          <X className="icon-xs" />
        </span>
      </button>

      {/* Top Handles — a starting step takes no incoming connection,
          so it offers no target handle to draw one into. */}
      {!isTriggerNodeType(data.nodeType ?? data.type) && (
        <Handle
          type="target"
          position={Position.Top}
          style={{ background: selected ? "var(--accent)" : "var(--surface)", borderColor: "var(--border-strong)" }}
        />
      )}

      <div className="flex items-center gap-2 mb-2 pr-4">
        <TypeIconTile type={data.type} config={data.config} selected={selected} />
        <div className="flex flex-col text-left min-w-0">
          <span className="text-[11px] font-semibold text-[var(--text)] leading-none truncate">{data.label}</span>
          {/* What the step connects to, in plain words — e.g. "AI step · OpenRouter". */}
          <span className="font-mono text-[8px] text-muted tracking-wide uppercase mt-0.5 truncate">
            {connectionForNode(data.type, data.config).label}
          </span>
        </div>
      </div>

      <p className="text-[9px] text-muted leading-relaxed font-medium mt-1 select-none">
        {data.description}
      </p>

      {/* C2a: the run's verdict, on the card where the failure happened. */}
      {runState === "done" && (
        <p className="mt-2 flex items-center gap-1.5 text-[10px] font-semibold text-[var(--accent)]">
          <span aria-hidden="true">✓</span> Done
          {typeof data.runMs === "number" ? <span className="font-normal text-muted">· {data.runMs} ms</span> : null}
        </p>
      )}
      {runState === "failed" && (
        <p
          className="mt-2 line-clamp-3 text-[10px] font-semibold leading-relaxed text-[var(--danger)]"
          title={typeof data.runError === "string" ? data.runError : undefined}
        >
          ✗ {typeof data.runError === "string" && data.runError.trim() ? data.runError : "This step failed."}
        </p>
      )}
      {/* G6b: the step is running right now — set by its step-started
          event, replaced by the done/failed verdict when it finishes. */}
      {runState === "running" && (
        <p className="mt-2 flex items-center gap-1.5 text-[10px] font-semibold text-[var(--accent)]">
          <span aria-hidden="true" className="run-pulse">●</span> Running…
        </p>
      )}

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2">
        <span className="truncate font-mono text-[9px] text-muted min-w-0">{id}</span>
        <span className="status-line shrink-0 text-[10px]">
          <span className={`lamp ${connected || definitionOnly ? "lamp-ok" : "lamp-paused"}`} />
          {nodeConnectionLabel(data.type, connected)}
        </span>
      </div>

      {/* Bottom Handles */}
      {data.type !== "Output" && (
        <Handle
          type="source"
          position={Position.Bottom}
          style={{ background: selected ? "var(--accent)" : "var(--surface)", borderColor: "var(--border-strong)" }}
        />
      )}
    </div>
  );
};

const nodeTypes = {
  customNode: CustomNodeComponent,
};

export type WorkflowCanvasProps = {
  /** The workflow graph, owned by the page as plain state. */
  nodes: Node[];
  edges: Edge[];
  /** Called with the next full arrays (changes already applied). */
  onNodesChange: (next: Node[]) => void;
  onEdgesChange: (next: Edge[]) => void;
  /** Clicking empty canvas clears the selection. */
  onPaneClick: () => void;
  /** A drawn connection was refused; the reason, in plain words. */
  onInvalidConnection?: (reason: string) => void;
  /** While a run is in flight, every connection animates dotted (C2a). */
  isRunning: boolean;
  /** Narrow (phone) canvas: zoom rail goes bottom-right. */
  isNarrowCanvas: boolean;
  /** Width in px below which fits target a subset (page's NARROW_FIT_WIDTH). */
  narrowFitWidth: number;
  /** Fit token + mode, driven by the page when steps are added/loaded. */
  fitToken: number;
  fitMode: "first" | "latest";
};

/**
 * The builder canvas: React Flow + minimap + zoom rail + background +
 * the spring fits + the node cards. Rendered by the page through
 * next/dynamic (ssr: false) so the React Flow chunk loads on demand
 * instead of with the page.
 */
export default function WorkflowCanvas({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onPaneClick,
  onInvalidConnection,
  isRunning,
  isNarrowCanvas,
  narrowFitWidth,
  fitToken,
  fitMode,
}: WorkflowCanvasProps) {
  const handleNodesChange = (changes: NodeChange[]) => {
    onNodesChange(applyNodeChanges(changes, nodes));
  };
  const handleEdgesChange = (changes: EdgeChange[]) => {
    onEdgesChange(applyEdgeChanges(changes, edges));
  };
  const handleConnect = (params: Connection) => {
    // Refuse wiring the executor would misroute or never follow —
    // self-loops, duplicates, wires into a starting step — and say why,
    // instead of drawing it and failing at run time.
    const refusal = connectionRefusal(
      nodes as never,
      edges as never,
      params.source,
      params.target,
    );
    if (refusal) {
      onInvalidConnection?.(refusal);
      return;
    }
    onEdgesChange(addEdge(params, edges));
  };
  const isValidConnection = (params: Connection) =>
    connectionRefusal(nodes as never, edges as never, params.source, params.target) ===
    null;

  return (
    <>
      <style>{`
        .react-flow__background circle { fill: var(--border); }
        .react-flow__edge-textbg { fill: color-mix(in srgb, var(--surface) 78%, transparent); }
        .react-flow__edge-text { fill: var(--muted); font-family: var(--font-mono); }
        .react-flow__minimap { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-sm); }
        .react-flow__minimap-node { fill: var(--border-strong); stroke: var(--border-strong); }
        .react-flow__minimap-node.selected { fill: var(--accent); stroke: var(--accent); }
        /* C2a: run states on the card. The failed step glows red so the
           failure is visible at a glance; the done step carries a green
           edge. G6b: the running step carries an accent edge and a
           pulsing dot until its verdict arrives. The in-flight dotted
           flow is React Flow's own animated edges (defaultEdgeOptions
           while a run is in flight). */
        .run-state-failed { border-color: var(--danger) !important; box-shadow: 0 0 0 2px color-mix(in srgb, var(--danger) 55%, transparent), 0 0 18px color-mix(in srgb, var(--danger) 35%, transparent); }
        .run-state-done { border-color: color-mix(in srgb, var(--accent) 65%, transparent); }
        .run-state-running { border-color: color-mix(in srgb, var(--accent) 65%, transparent); }
        .run-pulse { animation: run-pulse 1s ease-in-out infinite; }
        @keyframes run-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
      `}</style>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onConnect={handleConnect}
        isValidConnection={isValidConnection}
        nodeTypes={nodeTypes}
        // C2a: while a run is in flight, every connection animates as a
        // dotted line — the run is moving through the flow. Per-edge
        // values (e.g. the red style on an edge into a failed step) win
        // over these defaults.
        defaultEdgeOptions={isRunning ? { animated: true, style: { strokeDasharray: "6 4" } } : undefined}
        onPaneClick={onPaneClick}
        // Apple-fix (Lane F2): a user grab stops an in-flight spring
        // fit — the spring re-targets from the live transform, so the
        // canvas follows the finger, not the fit.
        onMoveStart={stopFitAnimation}
        // Guarded by React Flow against keystrokes typed into inputs, so
        // Backspace still edits text in the properties panel.
        deleteKeyCode={["Backspace", "Delete"]}
        fitView
        // The first fit fires when the first step gets its size; cap it
        // at 1x so a one-step canvas never blows up to 2x (see AutoFit).
        fitViewOptions={{ maxZoom: 1, padding: 0.3 }}
        // H15: on a phone the 0.5 default floor stops a whole-graph fit
        // short and clips the end nodes; 0.1 lets it frame everything.
        // C2b: 0.1 on every width, so a user can always zoom out far
        // enough to frame a tall graph whole; the 0.5 desktop floor
        // stranded the top and bottom rows where no tap could reach
        // them (the fit itself keeps the readable first-column view).
        minZoom={0.1}
      >
        <MiniMap
          nodeBorderRadius={2}
          maskColor="rgb(24 33 48 / 0.12)"
          className="hidden sm:block"
        />
        {/* Zoom rail — bottom-right on a phone (audit C3), where the
            empty-state card covers the default bottom-left corner
            and hides the zoom-in (+) button. */}
        <Controls position={controlsPosition(isNarrowCanvas)} />
        <Background gap={16} />
        <AutoFit token={fitToken} mode={fitMode} narrowWidth={narrowFitWidth} />
        <NarrowInitialFit narrowWidth={narrowFitWidth} />
        <RefitAfterPanelsOpen narrowWidth={narrowFitWidth} />
      </ReactFlow>
    </>
  );
}

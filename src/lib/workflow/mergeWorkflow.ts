/**
 * Pure merge for the builder's "generate from description" (R4.1).
 *
 * The old behaviour wholesale-replaced the canvas with whatever the
 * generator returned, so a small change request silently dropped every
 * step the user had not mentioned. The default is now merge: the freshly
 * generated nodes are appended to the existing graph, the existing
 * nodes/edges come back untouched (same object references), and only the
 * new nodes get fresh ids and positions below the existing graph.
 *
 * Anchor dedupe (F3, fix pass FP4): a generated block always carries its
 * own trigger and output, so a plain append leaves the canvas with a
 * second trigger/output block, unconnected. When the existing graph
 * already has a trigger (resp. output), the fresh trigger (resp. output)
 * nodes are dropped instead of appended and their edges are rewired onto
 * the existing anchor: fresh edges out of a dropped trigger re-attach to
 * the existing trigger, fresh edges into a dropped output re-attach to
 * the existing output, and a fresh trigger→output edge becomes
 * existing-trigger → existing-output. If the existing graph lacks an
 * anchor, the first fresh anchor of that kind is kept (same as today)
 * and any further fresh anchors of that kind are dropped onto it.
 *
 * A whole-workflow rebuild is a separate, explicitly confirmed action on
 * the page and never goes through this helper.
 *
 * Pure by design — no React, no React Flow runtime — so it is unit
 * testable. Only the `Node`/`Edge` shapes are used, as plain data.
 */

import type { Node, Edge } from "reactflow";

export interface WorkflowGraph {
  nodes: Node[];
  edges: Edge[];
}

export interface MergeResult extends WorkflowGraph {
  /** Steps that were already on the canvas and were kept untouched. */
  kept: number;
  /** Steps the generated workflow added. */
  added: number;
}

const ROW_GAP = 190;

function labelOf(node: Node): string {
  return String((node?.data as { label?: unknown } | undefined)?.label ?? "").trim();
}

function slugOf(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node";
}

/** Fresh node id that collides with nothing already on the canvas. */
function freshNodeId(label: string, taken: Set<string>, startAt: number): string {
  let counter = startAt;
  let id = `n_${slugOf(label)}_${counter}`;
  while (taken.has(id)) {
    counter += 1;
    id = `n_${slugOf(label)}_${counter}`;
  }
  taken.add(id);
  return id;
}

function freshEdgeId(taken: Set<string>, startAt: number): string {
  let counter = startAt;
  let id = `e_${counter}`;
  while (taken.has(id)) {
    counter += 1;
    id = `e_${counter}`;
  }
  taken.add(id);
  return id;
}

function positionOf(node: Node, index: number): { x: number; y: number } {
  const pos = node.position as { x?: unknown; y?: unknown } | undefined;
  if (typeof pos?.x === "number" && typeof pos?.y === "number") return { x: pos.x, y: pos.y };
  // Nodes without a saved position fall back to the same grid the builder
  // uses for position-less restores, so they still land somewhere sane.
  return { x: 260 + (index % 2) * 300, y: 80 + Math.floor(index / 2) * 180 };
}

/**
 * Which anchor a canvas node is, if any.
 *
 * Grounding (FP4.4): the React Flow node `type` is always `"customNode"`
 * and carries no step kind — see `mapWorkflowToCanvas` in
 * `src/app/workflow-builder/page.tsx`, which builds every canvas node
 * with `type: "customNode"` and puts the kind in `data.type`. `data.type`
 * is a catalogue display name (`"Input"` for a trigger, `"Output"` for an
 * output, `"LLM Node"` / `"RAG Node"` / `"API Node"` / `"Condition"` for
 * the rest — `NODE_CATALOG` in `src/lib/workflow/kimiEngine.ts`).
 * Registry (automation) nodes instead carry their machine name on
 * `data.nodeType` (e.g. `"webhook"`) with the display name in `data.type`.
 * This mirrors `toPersistedType` in kimiEngine: a non-empty `nodeType`
 * wins verbatim, otherwise the display name maps back (`"Input"` →
 * trigger, `"Output"` → output). The raw persisted spellings
 * (`"trigger"` / `"output"` in `data.type`) are accepted too, so the
 * helper also works on unmapped workflow nodes. A registry node such as
 * `"webhook"` persists as `"webhook"`, not `"trigger"`, so it is NOT an
 * anchor — only a node whose persisted type is exactly `trigger` /
 * `output` counts.
 */
function anchorKind(node: Node): "trigger" | "output" | null {
  const data = (node?.data ?? {}) as { type?: unknown; nodeType?: unknown };
  const machine =
    typeof data.nodeType === "string" && data.nodeType.trim()
      ? data.nodeType.trim().toLowerCase()
      : "";
  const raw = (
    machine || (typeof data.type === "string" ? data.type.trim() : "")
  ).toLowerCase();
  if (raw === "trigger" || raw === "input") return "trigger";
  if (raw === "output") return "output";
  return null;
}

/**
 * Append `fresh` to `existing` and return the merged graph.
 *
 * - Existing nodes and edges are returned untouched (same references).
 * - Every fresh node gets a fresh id (generated ids routinely collide
 *   with ids already on the canvas) and keeps its relative layout,
 *   shifted as one block below the lowest existing node.
 * - Fresh edges are remapped onto the fresh ids; an edge that points at
 *   a node the fresh workflow does not contain is dropped rather than
 *   left dangling. A fresh edge id that collides with an existing edge
 *   id gets a fresh one.
 * - Anchor dedupe (F3): a fresh trigger (resp. output) is appended only
 *   when the existing graph has no trigger (resp. output) — and then
 *   only the first fresh anchor of that kind is kept. Every dropped
 *   anchor's edges are rewired onto the reused anchor (the existing one,
 *   or the kept first fresh one). A rewired edge that would duplicate an
 *   edge already on the canvas (same source → target pair, e.g. a fresh
 *   trigger→output edge onto an existing trigger→output edge) is
 *   skipped, so the merge never adds a parallel duplicate edge.
 * - `kept` is the existing node count; `added` counts only nodes
 *   actually appended — dropped anchors are not "added", so the
 *   builder's "kept N, added M" summary stays honest with no page
 *   change.
 * - Empty on either side is a no-op in that direction: an empty existing
 *   graph returns the fresh nodes as-is (ids still remapped, positions
 *   unshifted, first fresh anchor of each kind kept); an empty fresh
 *   workflow returns the existing graph.
 */
export function mergeWorkflow(existing: WorkflowGraph, fresh: WorkflowGraph): MergeResult {
  const kept = existing.nodes.length;
  const freshCount = fresh.nodes.length;

  if (freshCount === 0) {
    return { nodes: existing.nodes.slice(), edges: existing.edges.slice(), kept, added: 0 };
  }

  // FROZEN (D4): the reused anchor is the FIRST trigger / first output in
  // existing node order. Multi-anchor rule: drop ALL fresh anchors of a
  // kind when the existing side has one; keep the FIRST fresh anchor of
  // that kind when it has none, and drop the rest onto it.
  const existingTrigger = existing.nodes.find((n) => anchorKind(n) === "trigger");
  const existingOutput = existing.nodes.find((n) => anchorKind(n) === "output");
  const freshTriggers = fresh.nodes.filter((n) => anchorKind(n) === "trigger");
  const freshOutputs = fresh.nodes.filter((n) => anchorKind(n) === "output");
  const keepFreshTrigger = existingTrigger ? undefined : freshTriggers[0];
  const keepFreshOutput = existingOutput ? undefined : freshOutputs[0];
  const droppedAnchorIds = new Set<string>();
  for (const n of freshTriggers) {
    if (n !== keepFreshTrigger) droppedAnchorIds.add(n.id);
  }
  for (const n of freshOutputs) {
    if (n !== keepFreshOutput) droppedAnchorIds.add(n.id);
  }
  const appended = fresh.nodes.filter((n) => !droppedAnchorIds.has(n.id));
  const added = appended.length;

  // New ids for the nodes that are actually appended.
  const takenIds = new Set(existing.nodes.map((n) => n.id));
  const idMap = new Map<string, string>();
  const newNodes = appended.map((node, i) => {
    const id = freshNodeId(labelOf(node) || "node", takenIds, existing.nodes.length + i + 1);
    idMap.set(node.id, id);
    return { ...node, id };
  });

  // Where a dropped anchor's edges re-attach: the existing anchor, or
  // the kept first fresh anchor's new id when the existing side has none.
  const anchorResolve = new Map<string, string>();
  for (const n of freshTriggers) {
    if (n === keepFreshTrigger) continue;
    anchorResolve.set(
      n.id,
      existingTrigger ? existingTrigger.id : (idMap.get(keepFreshTrigger!.id) as string),
    );
  }
  for (const n of freshOutputs) {
    if (n === keepFreshOutput) continue;
    anchorResolve.set(
      n.id,
      existingOutput ? existingOutput.id : (idMap.get(keepFreshOutput!.id) as string),
    );
  }
  const resolveId = (id: string): string | undefined =>
    anchorResolve.get(id) ?? idMap.get(id);

  // Remap fresh edges onto the merged ids. An edge is dropped when an
  // endpoint resolves to nothing (dangling, as before) or when its
  // (source, target) pair already exists on the canvas (no parallel
  // duplicate edge from a rewired anchor→anchor edge).
  const takenEdgeIds = new Set(existing.edges.map((e) => e.id));
  const seenPairs = new Set(existing.edges.map((e) => `${e.source}\u0000${e.target}`));
  const remapEdges = (edges: Edge[], startAt: number): Edge[] => {
    const out: Edge[] = [];
    edges.forEach((edge, i) => {
      const source = resolveId(edge.source);
      const target = resolveId(edge.target);
      if (source === undefined || target === undefined) return;
      const pair = `${source}\u0000${target}`;
      if (seenPairs.has(pair)) return;
      seenPairs.add(pair);
      const id = takenEdgeIds.has(edge.id)
        ? freshEdgeId(takenEdgeIds, startAt + i + 1)
        : edge.id;
      takenEdgeIds.add(id);
      out.push({ ...edge, id, source, target });
    });
    return out;
  };

  if (kept === 0) {
    const edges = remapEdges(fresh.edges, 0);
    return { nodes: newNodes, edges, kept: 0, added };
  }

  // Lay the appended block out after the existing nodes: shift it as one
  // block so its top sits one row below the lowest existing node, keeping
  // the generated workflow's own relative layout intact. The shift is
  // computed over the appended nodes only — a dropped anchor no longer
  // sets the block's top edge.
  if (added === 0) {
    // Every fresh node was a dropped anchor: nothing to lay out, only
    // the rewired edges (e.g. existing-trigger → existing-output) join.
    const edges = remapEdges(fresh.edges, existing.edges.length);
    return {
      nodes: existing.nodes.slice(),
      edges: [...existing.edges, ...edges],
      kept,
      added: 0,
    };
  }
  const existingBottom = Math.max(...existing.nodes.map((n) => positionOf(n, 0).y));
  const appendedPositions = appended.map((n, i) => positionOf(n, i));
  const freshTop = Math.min(...appendedPositions.map((p) => p.y));
  const shiftY = existingBottom + ROW_GAP - freshTop;
  // Keep the block clear of the existing rows horizontally too: if the
  // generated layout would overlap an existing node after the vertical
  // shift alone, the shift already puts it a full row below the lowest
  // existing node, so no horizontal move is needed.

  const nodes = newNodes.map((node, i) => {
    const pos = appendedPositions[i];
    return { ...node, position: { x: pos.x, y: pos.y + shiftY } };
  });

  const edges = remapEdges(fresh.edges, existing.edges.length);

  return { nodes: [...existing.nodes, ...nodes], edges: [...existing.edges, ...edges], kept, added };
}

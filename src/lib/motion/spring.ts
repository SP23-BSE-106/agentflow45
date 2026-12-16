/**
 * House spring (Apple-design fix, Lane F2) — the one motion preset for
 * the whole app. Other lanes import this module read-only; nobody
 * invents a second spring.
 *
 * Apple ships two designer-friendly spring parameters (WWDC *Designing
 * Fluid Interfaces*): damping ratio (1.0 = critically damped, no
 * overshoot; ~0.8 = a little bounce) and response (how quickly the
 * value reaches the target, in seconds — not a duration). framer-motion
 * expresses the same spring as `bounce` + `duration`, so the preset
 * keeps Apple's words (`damping`, `response`) and maps them:
 * `bounce = 1 - damping` (damping 1.0 -> bounce 0, damping 0.8 ->
 * bounce 0.2), `duration = response`.
 *
 * Rules: default damping 1.0, response 0.3-0.4 — graceful, no bounce.
 * Damping 0.8 only when the gesture itself carried momentum (a flick,
 * a throw, a drag release). Overshoot on a menu that just faded in
 * feels wrong; overshoot on a card you flicked feels right.
 *
 * Everything here is safe to call in node (tests): window/navigator
 * access is guarded, and the haptics + reduced-motion helpers no-op
 * without a browser.
 */

import { animate, type AnimationPlaybackControls, type Transition } from "framer-motion";

/** Apple's spring, in Apple's words. */
export type SpringPreset = {
  /** 1.0 = critically damped (no overshoot); 0.8 = a little bounce. */
  damping: number;
  /** How quickly the value reaches the target, in seconds. */
  response: number;
};

/** The default: critically damped, no overshoot, 0.35s response. */
export const houseSpring: SpringPreset = { damping: 1.0, response: 0.35 };

/** Only for flick-driven motion: a little bounce, because a flick preceded it. */
export const flickSpring: SpringPreset = { damping: 0.8, response: 0.35 };

/** framer-motion Transition for a preset (bounce = 1 - damping). */
export function springTransition(preset: SpringPreset): Transition {
  const bounce = Math.max(0, Math.min(0.3, 1 - preset.damping));
  return { type: "spring", bounce, duration: preset.response };
}

/** The house spring as a framer-motion Transition. */
export const houseSpringTransition: Transition = springTransition(houseSpring);

/** The flick spring as a framer-motion Transition. */
export const flickSpringTransition: Transition = springTransition(flickSpring);

/** True when the user asked for reduced motion (false in node / no browser). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * One guarded vibration. Best-effort only: skipped under reduced
 * motion, skipped where the device has no vibrator, never throws.
 */
function vibrate(pattern: number | number[]): void {
  if (prefersReducedMotion()) return;
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  try {
    navigator.vibrate(pattern);
  } catch {
    // Vibration is a nicety, never a load-bearing signal.
  }
}

/** A commit moment: a run finished, a step saved. One 10ms tap. */
export function hapticSuccess(): void {
  vibrate(10);
}

/** A failure moment: a short double-pulse, so it reads differently from success. */
export function hapticError(): void {
  vibrate([25, 50, 25]);
}

// ── Placement (pure, so the phase-3 tests can pin it) ────────────────

/** Where the React Flow zoom rail lives. Narrow screens get the
 *  bottom-right: the empty-state card is centred, so the bottom-left
 *  rail's top button (+ zoom-in) hides behind it (audit C3). */
export type ControlsPosition = "bottom-right" | "bottom-left";

export function controlsPosition(isNarrow: boolean): ControlsPosition {
  return isNarrow ? "bottom-right" : "bottom-left";
}

/** How the step inspector is presented. A phone gets a bottom sheet
 *  rising from the tapped step; a wide screen gets a docked panel
 *  sliding in from the right (audit M6). */
export type InspectorMode = "sheet" | "docked";

export function inspectorMode(isNarrow: boolean): InspectorMode {
  return isNarrow ? "sheet" : "docked";
}

// ── Spring-driven viewport fits (replaces fitView's fixed 300ms tween) ──

export type NodeBounds = { x: number; y: number; width: number; height: number };

export type Viewport = { x: number; y: number; zoom: number };

/**
 * The viewport React Flow's fitView would pick for these nodes — the
 * same math as `getViewportForBounds` (bounds inflated by `1 + padding`,
 * zoom clamped to [minZoom, maxZoom], centred on the bounds), as a pure
 * function so it can be tested against the real one. Returns null when
 * there is nothing to fit.
 */
export function fitViewportForNodes(
  nodes: NodeBounds[],
  viewWidth: number,
  viewHeight: number,
  opts?: { padding?: number; minZoom?: number; maxZoom?: number },
): Viewport | null {
  if (nodes.length === 0 || viewWidth <= 0 || viewHeight <= 0) return null;
  const padding = opts?.padding ?? 0.3;
  const minZoom = opts?.minZoom ?? 0.5;
  const maxZoom = opts?.maxZoom ?? 1;
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + n.width));
  const maxY = Math.max(...nodes.map((n) => n.y + n.height));
  const boundsWidth = Math.max(1, maxX - minX);
  const boundsHeight = Math.max(1, maxY - minY);
  const zoom = Math.min(
    Math.max(
      Math.min(
        viewWidth / (boundsWidth * (1 + padding)),
        viewHeight / (boundsHeight * (1 + padding)),
      ),
      minZoom,
    ),
    maxZoom,
  );
  return {
    x: viewWidth / 2 - (minX + boundsWidth / 2) * zoom,
    y: viewHeight / 2 - (minY + boundsHeight / 2) * zoom,
    zoom,
  };
}

export type ViewportAnimation = { stop: () => void };

/**
 * Animate a viewport from its live value to a target with the house
 * spring — interruptible by design (a new call re-targets from the
 * current value; `.stop()` halts it, e.g. when the user grabs the
 * canvas mid-flight). Under reduced motion it jumps straight to the
 * target instead of animating.
 */
export function animateViewport(
  from: Viewport,
  to: Viewport,
  onUpdate: (next: Viewport) => void,
): ViewportAnimation {
  if (prefersReducedMotion()) {
    onUpdate(to);
    return { stop: () => undefined };
  }
  const controls: AnimationPlaybackControls = animate(from, to, {
    ...houseSpringTransition,
    onUpdate: (latest) => onUpdate({ x: latest.x, y: latest.y, zoom: latest.zoom }),
  });
  return { stop: () => controls.stop() };
}

/**
 * House spring (Apple-design fix, Lane F2).
 *
 * Fixed behaviour under test — one motion preset for the whole app:
 * - house spring: damping 1.0 (critically damped, no overshoot),
 *   response 0.35s; flick spring: damping 0.8, response 0.35s.
 * - framer-motion mapping: bounce = 1 - damping (1.0 -> 0, 0.8 -> 0.2),
 *   duration = response.
 * - narrow-screen placement: zoom rail bottom-right on narrow screens
 *   (C3), inspector as a bottom sheet on narrow / docked panel on wide
 *   (M6).
 * - viewport fits: fitViewportForNodes matches React Flow's real
 *   getViewportForBounds exactly (bounds inflated by 1 + padding, zoom
 *   clamped to [minZoom, maxZoom], centred on the bounds), so the
 *   spring-driven fit lands where fitView would have landed.
 * - reduced motion: animateViewport jumps straight to the target;
 *   haptics no-op without a browser and are skipped under reduced
 *   motion.
 * - wiring (static): the builder (page + lazy canvas module) uses the
 *   spring module for the rail position and the fits, carries no
 *   fixed-duration fitView call and no "[Note]" log prefix, renders the
 *   inspector sheet, and wires haptics on run-complete / save failure;
 *   the inspector's inputs are 16px (no text-xs override); the builder
 *   header is translucent. MERGE-9: the rail/fit pins read the canvas
 *   module since gap-close lane G2 moved the React Flow canvas there.
 *
 * Coverage note (stated honestly): the live spring animation itself
 * cannot run in node — framer-motion's animate() resolves subjects
 * against the DOM and throws `NodeList is not defined` here. The
 * reduced-motion branch is tested for real (stubbed matchMedia); the
 * live animation is the merge lane's browser proof (re-screenshots +
 * live smoke). What this file does NOT prove: a spring landing in a
 * browser, or a tap opening the bottom sheet — both need the live
 * server.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/motion-spring.cjs
 */

require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const { test, assert, run } = require('../harness.cjs')

const {
  houseSpring,
  flickSpring,
  houseSpringTransition,
  flickSpringTransition,
  springTransition,
  prefersReducedMotion,
  hapticSuccess,
  hapticError,
  controlsPosition,
  inspectorMode,
  fitViewportForNodes,
  animateViewport,
} = require('@/lib/motion/spring')

const { getViewportForBounds } = require('reactflow')

const SRC = (...parts) => fs.readFileSync(path.join(__dirname, '..', '..', '..', ...parts), 'utf8')
const PAGE_SRC = SRC('src', 'app', 'workflow-builder', 'page.tsx')
const CANVAS_SRC = SRC('src', 'components', 'builder', 'WorkflowCanvas.tsx')
const LAYOUT_SRC = SRC('src', 'components', 'layout', 'BuilderLayout.tsx')
const INSPECTOR_SRC = SRC('src', 'components', 'builder', 'StepInspector.tsx')
const MAKER_SRC = SRC('src', 'app', 'dashboard', 'agents', 'create', 'page.tsx')

test('house spring: damping 1.0, response 0.35; flick spring: damping 0.8', () => {
  assert.deepEqual({ damping: houseSpring.damping, response: houseSpring.response }, { damping: 1.0, response: 0.35 })
  assert.deepEqual({ damping: flickSpring.damping, response: flickSpring.response }, { damping: 0.8, response: 0.35 })
})

test('spring -> framer mapping: bounce = 1 - damping, duration = response', () => {
  assert.equal(houseSpringTransition.type, 'spring')
  assert.equal(houseSpringTransition.bounce, 0)
  assert.equal(houseSpringTransition.duration, 0.35)
  // 1 - 0.8 is 0.19999999999999996 in binary floating point, so the
  // 0.2 bounce is compared within an epsilon, not exactly.
  assert.ok(Math.abs(flickSpringTransition.bounce - 0.2) < 1e-9)
  assert.equal(flickSpringTransition.duration, 0.35)
  assert.equal(springTransition({ damping: 1.0, response: 0.4 }).bounce, 0)
  assert.ok(Math.abs(springTransition({ damping: 0.8, response: 0.4 }).bounce - 0.2) < 1e-9)
  assert.equal(springTransition({ damping: 0.9, response: 0.3 }).duration, 0.3)
})

test('narrow-screen placement: rail bottom-right, inspector a sheet', () => {
  assert.equal(controlsPosition(true), 'bottom-right')
  assert.equal(controlsPosition(false), 'bottom-left')
  assert.equal(inspectorMode(true), 'sheet')
  assert.equal(inspectorMode(false), 'docked')
})

test('fitViewportForNodes matches React Flow getViewportForBounds exactly', () => {
  const cases = [
    { nodes: [{ x: 0, y: 0, width: 256, height: 170 }], w: 800, h: 600, opts: { padding: 0.3, minZoom: 0.5, maxZoom: 1 } },
    { nodes: [{ x: 0, y: 0, width: 1000, height: 800 }], w: 800, h: 600, opts: { padding: 0.3, minZoom: 0.1, maxZoom: 1 } },
    { nodes: [{ x: 100, y: 50, width: 200, height: 100 }], w: 800, h: 600, opts: { padding: 0.3, minZoom: 0.1, maxZoom: 1 } },
    {
      nodes: [
        { x: 0, y: 0, width: 256, height: 170 },
        { x: 300, y: 200, width: 256, height: 170 },
      ],
      w: 390, h: 700, opts: { padding: 0.3, minZoom: 0.1, maxZoom: 1 },
    },
    {
      nodes: [{ x: -50, y: -20, width: 100, height: 60 }],
      w: 1440, h: 900, opts: { padding: 0, minZoom: 0.5, maxZoom: 1 },
    },
  ]
  for (const c of cases) {
    const mine = fitViewportForNodes(c.nodes, c.w, c.h, c.opts)
    const minX = Math.min(...c.nodes.map((n) => n.x))
    const minY = Math.min(...c.nodes.map((n) => n.y))
    const maxX = Math.max(...c.nodes.map((n) => n.x + n.width))
    const maxY = Math.max(...c.nodes.map((n) => n.y + n.height))
    const theirs = getViewportForBounds(
      { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
      c.w, c.h, c.opts.minZoom, c.opts.maxZoom, c.opts.padding,
    )
    assert.ok(mine !== null, 'must fit a non-empty graph')
    assert.ok(Math.abs(mine.x - theirs.x) < 1e-9, `x must match (mine ${mine.x}, real ${theirs.x})`)
    assert.ok(Math.abs(mine.y - theirs.y) < 1e-9, `y must match (mine ${mine.y}, real ${theirs.y})`)
    assert.ok(Math.abs(mine.zoom - theirs.zoom) < 1e-9, `zoom must match (mine ${mine.zoom}, real ${theirs.zoom})`)
  }
})

test('fitViewportForNodes: null on nothing to fit, zoom clamped', () => {
  assert.equal(fitViewportForNodes([], 800, 600), null)
  assert.equal(fitViewportForNodes([{ x: 0, y: 0, width: 10, height: 10 }], 0, 600), null)
  // A tiny graph in a huge viewport: zoom caps at maxZoom, never past 1x.
  const capped = fitViewportForNodes([{ x: 0, y: 0, width: 10, height: 10 }], 1440, 900, { padding: 0.3, minZoom: 0.5, maxZoom: 1 })
  assert.ok(capped !== null && capped.zoom === 1, 'zoom must cap at maxZoom 1')
  // A huge graph on a phone: zoom floors at minZoom, never below it.
  const floored = fitViewportForNodes([{ x: 0, y: 0, width: 5000, height: 4000 }], 390, 700, { padding: 0.3, minZoom: 0.1, maxZoom: 1 })
  assert.ok(floored !== null && floored.zoom === 0.1, 'zoom must floor at minZoom 0.1')
})

test('reduced motion: no browser -> false; stubbed matchMedia -> true; animateViewport jumps', () => {
  assert.equal(prefersReducedMotion(), false, 'node has no window, so reduced motion is false')
  const prevWindow = global.window
  global.window = { matchMedia: () => ({ matches: true }) }
  try {
    assert.equal(prefersReducedMotion(), true, 'stubbed matchMedia must report reduced motion')
    const seen = []
    const anim = animateViewport({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 50, zoom: 0.5 }, (v) => seen.push(v))
    assert.deepEqual(seen, [{ x: 100, y: 50, zoom: 0.5 }], 'reduced motion must jump straight to the target')
    assert.equal(typeof anim.stop, 'function', 'must still return a stop handle')
    anim.stop()
  } finally {
    if (prevWindow === undefined) delete global.window
    else global.window = prevWindow
  }
  assert.equal(prefersReducedMotion(), false, 'restoring the window must restore the real answer')
})

test('haptics no-op without a browser and never throw', () => {
  assert.doesNotThrow(() => hapticSuccess(), 'hapticSuccess must not throw in node')
  assert.doesNotThrow(() => hapticError(), 'hapticError must not throw in node')
  const prevWindow = global.window
  global.window = { matchMedia: () => ({ matches: true }) }
  try {
    assert.doesNotThrow(() => hapticSuccess(), 'haptics must be skipped under reduced motion, not throw')
    assert.doesNotThrow(() => hapticError(), 'haptics must be skipped under reduced motion, not throw')
  } finally {
    if (prevWindow === undefined) delete global.window
    else global.window = prevWindow
  }
})

test('wiring: builder page uses the spring module for the rail and the fits', () => {
  // MERGE-9 amendment: gap-close lane G2 moved the React Flow canvas
  // (rail, fits, onMoveStart) into the lazy WorkflowCanvas module, so
  // the rail/fit pins now read the canvas source; the page keeps the
  // spring import and the haptics. Behaviour unchanged, file moved.
  assert.ok(PAGE_SRC.includes('@/lib/motion/spring'), 'page must import the house-spring module')
  assert.ok(CANVAS_SRC.includes('controlsPosition(isNarrowCanvas)'), 'Controls position must come from controlsPosition')
  assert.ok(CANVAS_SRC.includes('springFit('), 'canvas must fit the viewport through the spring helper')
  assert.ok(!PAGE_SRC.includes('duration: 300'), 'page must carry no fixed-duration fitView call')
  assert.ok(!CANVAS_SRC.includes('duration: 300'), 'canvas must carry no fixed-duration fitView call')
  assert.ok(CANVAS_SRC.includes('onMoveStart'), 'canvas must stop an in-flight fit when the user grabs the canvas')
  assert.ok(PAGE_SRC.includes('hapticSuccess()'), 'page must buzz on run-complete')
  assert.ok(PAGE_SRC.includes('hapticError()'), 'page must buzz on save failure')
})

test('wiring: log record is a status line, not a debug console', () => {
  assert.ok(!PAGE_SRC.includes('[Note]'), 'page must carry no [Note] log prefix')
  assert.ok(PAGE_SRC.includes('[Run]'), 'run traces must stay tagged [Run]')
  assert.ok(PAGE_SRC.includes('font-mono'), 'run traces must keep the mono face')
})

test('wiring: inspector is a sheet on phone, a docked panel on desktop', () => {
  assert.ok(PAGE_SRC.includes('inspectorMode(isNarrowCanvas)'), 'page must pick the inspector mode from the canvas width')
  assert.ok(PAGE_SRC.includes('role="dialog"'), 'the phone sheet must be a dialog')
  assert.ok(PAGE_SRC.includes('Step settings'), 'the inspector must keep its Step settings heading')
  assert.ok(PAGE_SRC.includes('AnimatePresence'), 'inspector enter/exit must go through AnimatePresence')
})

test('wiring: inspector inputs are 16px (no text-xs override)', () => {
  assert.ok(!INSPECTOR_SRC.includes('inputClass = "input w-full text-xs"'), 'inspector inputClass must not shrink inputs to 12px')
  assert.ok(!INSPECTOR_SRC.includes('className="select w-full text-xs"'), 'inspector selects must not shrink to 12px')
  assert.ok(!INSPECTOR_SRC.includes('className="input w-full text-xs"'), 'inspector text inputs must not shrink to 12px')
})

test('wiring: builder header layout, log pane is a spring', () => {
  // Port amendment A7 (2026-12-01): the original check pinned the
  // Merge-7 .header-material glass class — UI the user explicitly
  // excluded. The port keeps main's flat header; the remaining pins
  // (no inline backdrop style, no retired D1 surface mix, log pane
  // through framer-motion with the house spring) are the functional
  // part and stay.
  assert.ok(!LAYOUT_SRC.includes('backdropFilter'), 'builder header must not carry its own inline backdrop style')
  assert.ok(!LAYOUT_SRC.includes('color-mix(in srgb, var(--surface) 72%, transparent)'), 'builder header must not use the retired D1 surface mix')
  assert.ok(LAYOUT_SRC.includes('motion.div'), 'log pane must animate through framer-motion')
  assert.ok(LAYOUT_SRC.includes('houseSpringTransition'), 'log pane must use the house spring')
  assert.ok(LAYOUT_SRC.includes('lastLogLine'), 'collapsed log bar must show the latest line as a status line')
})

test('wiring: maker Build button stays enabled and explains an empty prompt', () => {
  assert.ok(!MAKER_SRC.includes('disabled={!prompt.trim() || generating'), 'Build my agent must not be disabled on an empty prompt')
  assert.ok(MAKER_SRC.includes('Describe what the agent should do first'), 'an empty tap must show an inline hint')
})

if (require.main === module) {
  run()
}

/**
 * Live per-step stream (G6a, 2026-11-29): SSE events for a run in
 * progress, so a run's steps resolve live instead of all at once on
 * return.
 *
 * The stream runs the SAME `runWorkflow` as the single POST — same steps,
 * same order, same run record, same metering point. No new execution
 * semantics: this module only names the events, writes them as SSE, and
 * owns the response plumbing. The per-step events are emitted by the
 * executors through the optional `onStep` callback threaded through
 * `runWorkflow`.
 *
 * Event shape (each carries the step's nodeId and a plain-words message):
 * - `step-started` — a node started running.
 * - `step-done` / `step-failed` — a node finished; carries the full
 *   TraceStep in `step` (what the builder paints) and the plain-words
 *   message (the failed message is the same `describeStepFailure` text
 *   the builder already shows on a failed card).
 * - `run-done` — the run finished; carries `status` (200 or 502, the
 *   same outcome the single POST returns) and the exact single-POST
 *   payload in `result` (plus `runId` as an additive field).
 *
 * The stream's HTTP status is 200 by necessity — SSE headers must be
 * sent before the run's outcome is known, so a 502 cannot be the
 * transport status. The 502-on-failed-steps behaviour is preserved at
 * the event level in `run-done`; the builder (wave-2 G6b) reads it there.
 */

import type { TraceStep } from '@/lib/workflow/executor'

export type StepEvent =
  | {
      type: 'step-started'
      nodeId: string
      name: string
      nodeType: string
      message: string
    }
  | {
      type: 'step-done'
      nodeId: string
      name: string
      nodeType: string
      durationMs: number
      message: string
      step: TraceStep
    }
  | {
      type: 'step-failed'
      nodeId: string
      name: string
      nodeType: string
      durationMs: number
      message: string
      step: TraceStep
    }
  | {
      type: 'run-done'
      status: number
      runId?: string
      result: Record<string, unknown>
    }

/** The callback the executors invoke once per step event. */
export type StepEventHandler = (event: StepEvent) => void

/** Plain-words message for a step starting. */
export function stepStartedMessage(name: string): string {
  return `Starting the '${name}' step.`
}

/** Serialize one event as a single SSE chunk. */
export function toSseChunk(event: StepEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

/**
 * Build the SSE Response around an async runner. The runner receives
 * `send` and drives the run, emitting step events as they happen; when
 * it resolves, its `{status, result}` is sent as the final `run-done`
 * event and the stream closes. The runner is expected to map its own
 * errors to a run-done payload; a throw that escapes it is caught here
 * so a bug never leaves the stream hanging open.
 */
export function createEventStreamResponse(
  run: (
    send: StepEventHandler,
  ) => Promise<{ status: number; runId?: string; result: Record<string, unknown> }>,
): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send: StepEventHandler = (event) => {
        // Client disconnected: enqueue throws. The run must continue
        // and be recorded — a dropped stream is not a failed run.
        try {
          controller.enqueue(encoder.encode(toSseChunk(event)))
        } catch {
          /* stream closed by the client */
        }
      }
      try {
        const done = await run(send)
        send({
          type: 'run-done',
          status: done.status,
          ...(done.runId ? { runId: done.runId } : {}),
          result: done.result,
        })
      } catch (error) {
        // Last-resort guard — the runner maps its own errors; this only
        // fires on an unexpected throw inside the runner itself.
        console.error('[execute-stream] runner threw:', error)
        send({
          type: 'run-done',
          status: 500,
          result: { executed: false, error: 'Execution failed. Please try again.' },
        })
      } finally {
        try { controller.close() } catch { /* already closed */ }
      }
    },
  })
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

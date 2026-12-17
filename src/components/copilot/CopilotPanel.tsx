/**
 * AI Copilot panel (AF-008 / AF-009).
 *
 * The in-app face of Autopilot: plan a workflow from plain words,
 * edit one in plain words, debug a failed run, or ask for waste to
 * fix. Every action calls POST /api/agents/generate with an
 * `action` — plan / edit / debug / optimize — which are pure, local
 * operations (no model call, nothing persisted).
 *
 * Ask-first is the rule here, not a label: an edit returns a patch
 * proposal first, and the Apply button sends it back with
 * `apply: true`. A risky patch (deletes a step, adds an external
 * send) additionally shows an approval checkbox — without it the
 * server refuses to apply. A debugger fix works the same way.
 *
 * Usage (not yet wired into a page — the panel is standalone until
 * the builder adopts it):
 *
 *   <CopilotPanel definition={definition} onDefinitionChange={setDefinition} />
 */
'use client'

import { useCallback, useState } from 'react'
import type { WorkflowDefinition } from '@/lib/workflow/canonical'
import CredentialPrompt from '@/components/credentials/CredentialPrompt'
import { linkCredentialToWorkflow } from '@/lib/credentials/linkSaved'

type Tab = 'plan' | 'edit' | 'debug' | 'optimize'

/** One step of a run trace, as the Debug tab holds it (pasted JSON or loaded from a run). */
type TraceStepView = {
  nodeId: string
  nodeName?: string
  nodeType?: string
  status: string
  durationMs?: number
  error?: string
  input?: string
  config?: Record<string, unknown>
}

type AutopilotReply = {
  ok: boolean
  error?: string
  definition?: WorkflowDefinition
  hash?: string
  patch?: { summary: string; risky: boolean; riskReasons: string[]; ops: unknown[] }
  applied?: boolean
  requiresApproval?: boolean
  plan?: { requirements: Array<{ label: string }>; missing: string[] }
  analysis?: {
    failingStep: { nodeName?: string; nodeId: string; error?: string; config?: Record<string, unknown>; input?: string }
    previousStep?: { nodeName?: string; nodeId: string } | null
    classification: string
    explanation: string
    nextStep: string
    requiresApproval: boolean
    recommendedPatch: { summary: string } | null
  }
  report?: { summary: string; findings: Array<{ message: string; saving: string }> }
  missing?: string[]
  /** AF-023: credential types the returned workflow needs that are not in the vault yet. */
  missingCredentials?: string[]
}

export type CopilotPanelProps = {
  /** The workflow the panel edits / debugs / optimizes. Null until one is loaded. */
  definition?: WorkflowDefinition | null
  /** Called with the new definition after an approved patch is applied. */
  onDefinitionChange?: (definition: WorkflowDefinition) => void
}

async function callAutopilot(body: Record<string, unknown>): Promise<AutopilotReply> {
  const res = await fetch('/api/agents/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as AutopilotReply | null
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'The copilot did not answer — try again.' }
  }
  return data
}

export default function CopilotPanel({ definition, onDefinitionChange }: CopilotPanelProps) {
  const [tab, setTab] = useState<Tab>('plan')
  const [prompt, setPrompt] = useState('')
  const [instruction, setInstruction] = useState('')
  const [traceText, setTraceText] = useState('')
  const [traceSteps, setTraceSteps] = useState<TraceStepView[]>([])
  const [runId, setRunId] = useState('')
  const [rerunResult, setRerunResult] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reply, setReply] = useState<AutopilotReply | null>(null)
  const [approved, setApproved] = useState(false)
  // AF-023: connections the latest reply's workflow still needs. A new
  // run re-asks; skipping shows the plain-words warning, never a tick.
  const [missingNow, setMissingNow] = useState<string[]>([])
  const [credentialsSkipped, setCredentialsSkipped] = useState(false)

  const run = useCallback(
    async (body: Record<string, unknown>) => {
      setBusy(true)
      setError('')
      setReply(null)
      setApproved(false)
      setRerunResult('')
      try {
        const data = await callAutopilot(body)
        if (!data.ok && data.error) setError(data.error)
        setReply(data)
        setMissingNow(Array.isArray(data.missingCredentials) ? data.missingCredentials : [])
        setCredentialsSkipped(false)
        if (data.ok && data.definition && onDefinitionChange) onDefinitionChange(data.definition)
      } catch {
        setError('The copilot did not answer — try again.')
      } finally {
        setBusy(false)
      }
    },
    [onDefinitionChange],
  )

  const plan = useCallback(() => run({ action: 'plan', prompt }), [run, prompt])

  const edit = useCallback(
    (apply: boolean) =>
      run({ action: 'edit', definition, instruction, apply, approved: apply ? approved : false }),
    [run, definition, instruction, approved],
  )

  const debug = useCallback(
    (applyFix: boolean, traceOverride?: TraceStepView[]) => {
      let steps: TraceStepView[] | null = traceOverride ?? null
      if (!steps) {
        try {
          steps = JSON.parse(traceText || '[]') as TraceStepView[]
        } catch {
          setError('The trace is not valid JSON — paste the run’s steps as a JSON list.')
          return
        }
      }
      if (!Array.isArray(steps)) {
        setError('The trace is not valid JSON — paste the run’s steps as a JSON list.')
        return
      }
      setTraceSteps(steps)
      return run({ action: 'debug', definition, trace: steps, applyFix, approved: applyFix ? approved : false })
    },
    [run, definition, traceText, approved],
  )

  /** Task rows (what GET /api/runs/:id returns) into trace steps. */
  const tasksToTrace = useCallback((tasks: Array<Record<string, unknown>>): TraceStepView[] => {
    return tasks.map((t) => {
      const started = typeof t.startedAt === 'string' ? Date.parse(t.startedAt) : NaN
      const finished = typeof t.completedAt === 'string' ? Date.parse(t.completedAt) : NaN
      const status =
        t.status === 'completed'
          ? 'success'
          : t.status === 'failed'
            ? 'failed'
            : t.status === 'cancelled'
              ? 'skipped'
              : 'waiting'
      return {
        nodeId: String(t._id ?? t.title ?? ''),
        nodeName: typeof t.title === 'string' ? t.title : undefined,
        status,
        ...(typeof t.error === 'string' && t.error ? { error: t.error } : {}),
        ...(Number.isFinite(started) && Number.isFinite(finished)
          ? { durationMs: Math.max(0, finished - started) }
          : {}),
        ...(typeof t.input === 'string' && t.input ? { input: t.input.slice(0, 200) } : {}),
      }
    })
  }, [])

  /** Load a run by id and diagnose it: the run's tasks become the trace. */
  const loadRun = useCallback(async () => {
    if (!runId.trim()) return
    setBusy(true)
    setError('')
    setReply(null)
    setRerunResult('')
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(runId.trim())}`)
      const data = (await res.json().catch(() => null)) as { tasks?: unknown; error?: string } | null
      if (!res.ok || !data || !Array.isArray(data.tasks)) {
        setError(data?.error || 'That run could not be loaded — check the run id and that you are signed in.')
        return
      }
      const steps = tasksToTrace(data.tasks as Array<Record<string, unknown>>)
      setTraceSteps(steps)
      setTraceText(JSON.stringify(steps))
      await run({ action: 'debug', definition, trace: steps, applyFix: false, approved: false })
    } catch {
      setError('The run could not be loaded — try again.')
    } finally {
      setBusy(false)
    }
  }, [run, runId, definition, tasksToTrace])

  /**
   * Regression check (AF-010, req 4): after a fix is applied, resume
   * the run from its checkpoint through the existing resume endpoint,
   * reload the run, and say whether the step that used to fail passes
   * now. The comparison is by step name — task rows carry no node id.
   */
  const rerunFromCheckpoint = useCallback(async () => {
    if (!runId.trim() || !reply?.analysis) return
    setBusy(true)
    setError('')
    setRerunResult('')
    try {
      const resume = await fetch(`/api/runs/${encodeURIComponent(runId.trim())}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resume' }),
      })
      const resumeData = (await resume.json().catch(() => null)) as { error?: string } | null
      if (!resume.ok) {
        setRerunResult(
          `The re-run was refused: ${resumeData?.error || 'the run cannot resume from its checkpoint.'}`,
        )
        return
      }
      const res = await fetch(`/api/runs/${encodeURIComponent(runId.trim())}`)
      const data = (await res.json().catch(() => null)) as { tasks?: unknown; error?: string } | null
      if (!res.ok || !data || !Array.isArray(data.tasks)) {
        setRerunResult('The run resumed, but its new trace could not be loaded — open the run to check it.')
        return
      }
      const failingName = reply.analysis.failingStep.nodeName || reply.analysis.failingStep.nodeId
      const step = (data.tasks as Array<Record<string, unknown>>).find(
        (t) => t.title === failingName || String(t._id ?? '') === reply.analysis!.failingStep.nodeId,
      )
      if (!step) {
        setRerunResult(`The "${failingName}" step has not run again yet — check the run again in a moment.`)
      } else if (step.status === 'completed') {
        setRerunResult(`Fixed — the "${failingName}" step passes now.`)
      } else if (step.status === 'failed') {
        setRerunResult(
          `Still failing — the "${failingName}" step failed again${typeof step.error === 'string' && step.error ? `: ${step.error}` : '.'}`,
        )
      } else {
        setRerunResult(`The "${failingName}" step has not finished yet — it is still ${String(step.status)}.`)
      }
    } catch {
      setRerunResult('The re-run could not be checked — open the run to see its new state.')
    } finally {
      setBusy(false)
    }
  }, [runId, reply])

  const optimize = useCallback(() => run({ action: 'optimize', definition }), [run, definition])

  const patch = reply?.patch
  const analysis = reply?.analysis

  return (
    <section aria-label="AI Copilot" className="flex flex-col gap-3">
      <div role="tablist" aria-label="Copilot" className="flex flex-wrap gap-2">
        {(
          [
            ['plan', 'Plan'],
            ['edit', 'Edit'],
            ['debug', 'Debug'],
            ['optimize', 'Optimize'],
          ] as Array<[Tab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            className={`btn btn-ghost active:scale-[0.97] ${tab === key ? 'font-bold' : 'font-normal'}`}
            role="tab"
            aria-selected={tab === key}
            type="button"
            onClick={() => {
              setTab(key)
              setReply(null)
              setError('')
            }}
            disabled={busy}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'plan' && (
        <div className="flex flex-col gap-2">
          <label htmlFor="copilot-prompt">Describe the agent in plain words</label>
          <textarea
            className="textarea"
            id="copilot-prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Receive customer emails, categorise them, check our knowledge base, draft replies and ask me before sending"
            rows={3}
            disabled={busy}
          />
          <button type="button" className="btn btn-primary active:scale-[0.97]" onClick={plan} disabled={busy || !prompt.trim()}>
            {busy ? 'Planning…' : 'Plan agent'}
          </button>
          {reply?.ok && reply.plan && (
            <div>
              <p>Planned steps: {reply.plan.requirements.map((r) => r.label).join(' · ')}</p>
              {reply.plan.missing.length > 0 && (
                <p>Left out: {reply.plan.missing.join(' ')}</p>
              )}
              {reply.definition && <p>Valid agent plan, hash {reply.hash?.slice(0, 12)}…</p>}
            </div>
          )}
        </div>
      )}

      {tab === 'edit' && (
        <div className="flex flex-col gap-2">
          <label htmlFor="copilot-edit">What should change?</label>
          <textarea
            className="textarea"
            id="copilot-edit"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Run research and fact-checking in parallel"
            rows={2}
            disabled={busy}
          />
          <button type="button" className="btn btn-primary active:scale-[0.97]" onClick={() => edit(false)} disabled={busy || !instruction.trim() || !definition}>
            {busy ? 'Reading…' : 'Propose change'}
          </button>
          {!definition && <p>Load an agent first — there is nothing to edit yet.</p>}
          {patch && (
            <div>
              <p>{patch.summary}</p>
              {patch.risky && (
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
                  I approve this change — it {patch.riskReasons.join(' ')}
                </label>
              )}
              <button type="button" className="btn btn-primary active:scale-[0.97]" onClick={() => edit(true)} disabled={busy || (patch.risky && !approved)}>
                {reply?.applied ? 'Applied' : 'Apply change'}
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'debug' && (
        <div className="flex flex-col gap-2">
          <label htmlFor="copilot-run-id">Run id — load a failed run’s trace</label>
          <div className="flex gap-2">
            <input
              id="copilot-run-id"
              value={runId}
              onChange={(e) => setRunId(e.target.value)}
              placeholder="Paste a run id from the dashboard"
              disabled={busy}
              className="flex-1"
            />
            <button type="button" className="btn btn-secondary active:scale-[0.97]" onClick={loadRun} disabled={busy || !runId.trim()}>
              {busy ? 'Loading…' : 'Load run'}
            </button>
          </div>
          <label htmlFor="copilot-trace">Or paste the failed run’s steps as JSON</label>
          <textarea
            className="textarea"
            id="copilot-trace"
            value={traceText}
            onChange={(e) => setTraceText(e.target.value)}
            placeholder='[{"nodeId":"n1","nodeName":"Send Email","status":"failed","error":"Request timed out"}]'
            rows={4}
            disabled={busy}
          />
          <button type="button" className="btn btn-primary active:scale-[0.97]" onClick={() => debug(false)} disabled={busy || !traceText.trim()}>
            {busy ? 'Reading…' : 'Diagnose'}
          </button>
          {traceSteps.length > 0 && (
            <div>
              <p>
                Trace — {traceSteps.length} step{traceSteps.length === 1 ? '' : 's'} ·{' '}
                {traceSteps.reduce((total, s) => total + (s.durationMs ?? 0), 0) > 0
                  ? `${(traceSteps.reduce((total, s) => total + (s.durationMs ?? 0), 0) / 1000).toFixed(1)} s total`
                  : 'no durations recorded'}
              </p>
              <ol className="m-0 pl-5">
                {traceSteps.map((step, i) => {
                  const isFailing =
                    step.status === 'failed' && traceSteps.findIndex((s) => s.status === 'failed') === i
                  return (
                    <li key={`${step.nodeId}-${i}`} className={isFailing ? 'font-bold' : 'font-normal'}>
                      {step.nodeName || step.nodeId} — {step.status}
                      {step.durationMs !== undefined ? ` (${(step.durationMs / 1000).toFixed(1)} s)` : ''}
                      {step.error ? `: ${step.error}` : ''}
                    </li>
                  )
                })}
              </ol>
            </div>
          )}
          {analysis && (
            <div>
              <p>
                {analysis.explanation} {analysis.nextStep}
              </p>
              {analysis.previousStep && (
                <p>Previous step: {analysis.previousStep.nodeName || analysis.previousStep.nodeId}</p>
              )}
              {analysis.failingStep.config && (
                <p>Failing step’s settings: {JSON.stringify(analysis.failingStep.config).slice(0, 300)}</p>
              )}
              {analysis.failingStep.input && <p>Failing step’s input: {analysis.failingStep.input.slice(0, 300)}</p>}
              {analysis.recommendedPatch && (
                <>
                  <p>Proposed fix: {analysis.recommendedPatch.summary}</p>
                  {analysis.requiresApproval && (
                    <label className="flex items-center gap-1.5">
                      <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
                      I approve this fix
                    </label>
                  )}
                  <button type="button" className="btn btn-primary active:scale-[0.97]" onClick={() => debug(true)} disabled={busy || (analysis.requiresApproval && !approved)}>
                    Apply fix
                  </button>
                </>
              )}
              {reply?.applied && runId.trim() && (
                <button type="button" className="btn btn-secondary active:scale-[0.97]" onClick={rerunFromCheckpoint} disabled={busy}>
                  {busy ? 'Re-running…' : 'Re-run from checkpoint'}
                </button>
              )}
              {rerunResult && <p>{rerunResult}</p>}
            </div>
          )}
        </div>
      )}

      {tab === 'optimize' && (
        <div className="flex flex-col gap-2">
          <button type="button" className="btn btn-primary active:scale-[0.97]" onClick={optimize} disabled={busy || !definition}>
            {busy ? 'Checking…' : 'Check for waste'}
          </button>
          {!definition && <p>Load an agent first — there is nothing to check yet.</p>}
          {reply?.ok && reply.report && (
            <div>
              <p>{reply.report.summary}</p>
              {reply.report.findings.map((finding, i) => (
                <p key={i}>
                  {finding.message} {finding.saving}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      {error && <p role="alert">{error}</p>}

      {/* AF-023: the planned / edited workflow names its connections
          here, with the same vault prompt the maker uses. */}
      {missingNow.length > 0 && !credentialsSkipped && (
        <div className="mt-3">
          <CredentialPrompt
            missing={missingNow}
            onSaved={(entry, credentialId) => {
              if (credentialId && definition && onDefinitionChange) {
                onDefinitionChange(
                  linkCredentialToWorkflow(definition as never, entry, credentialId)
                    .workflow as typeof definition,
                )
              }
              setMissingNow((prev) => prev.filter((t) => t !== entry))
            }}
            onSkip={() => setCredentialsSkipped(true)}
          />
        </div>
      )}
      {credentialsSkipped && missingNow.length > 0 && (
        <p className="mt-3">
          This agent can&apos;t run yet — it still needs its connections. Add them in Settings →
          Credentials before running, or those steps will fail.
        </p>
      )}
    </section>
  )
}

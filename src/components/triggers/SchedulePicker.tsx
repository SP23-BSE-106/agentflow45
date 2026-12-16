"use client";

import * as React from "react";
import { Clock, Loader2, Play, Save, X } from "lucide-react";

import {
  buildCron,
  cronErrorToPlainWords,
  describeSchedule,
  isValidTimezone,
  nextRunText,
  parseCronToPicker,
  timezoneLabel,
  DEFAULT_TIMEZONE,
  TIMEZONES,
  WEEKDAY_NAMES,
  type PickerSchedule,
  type RepeatChoice,
} from "@/lib/schedule/scheduleWords";

type ScheduleValue = { cron: string; timezone?: string } | null;

const REPEAT_LABELS: Array<{ value: RepeatChoice; label: string }> = [
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays (Mon–Fri)" },
  { value: "weekends", label: "Weekends (Sat–Sun)" },
  { value: "weekly", label: "Once a week" },
  { value: "monthly", label: "Once a month" },
  { value: "hourly", label: "Every hour" },
];

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const DAYS_OF_MONTH = Array.from({ length: 31 }, (_, i) => i + 1);

function formatHour(hour: number): string {
  const suffix = hour < 12 ? "AM" : "PM";
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12} ${suffix}`;
}

function plainError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback;
  // Server errors can carry cron jargon — always translate to plain words.
  return raw.includes("cron") || raw.includes("Cron")
    ? cronErrorToPlainWords(raw)
    : raw;
}

/**
 * Schedule picker for one agent (T1 + T9).
 *
 * Day / time / repeat dropdowns + a time-zone picker write the cron — the
 * user never has to type a timetable. A plain-words preview reads the
 * choice back ("Runs every day at 9:00 AM, Karachi time") with the next
 * run time. The old raw cron box stays behind an "Advanced" toggle, never
 * as the only way. Bad input is refused with plain-words errors.
 *
 * Honesty (T9): on this test setup timetables do NOT run by themselves —
 * no Vercel timer calls the checker here — so the panel says so plainly
 * and offers "Run agent now" (runs the agent once, right away) and "Check
 * timetables now" (runs the checker once for every agent whose time has
 * come) instead of letting the user wait in silence.
 */
export function SchedulePicker({
  agentId,
  agentName,
  schedule,
  onScheduleSaved,
}: {
  agentId: string;
  agentName: string;
  schedule: ScheduleValue;
  onScheduleSaved: (schedule: ScheduleValue) => void;
}) {
  const initialPicker: PickerSchedule = React.useMemo(() => {
    if (schedule?.cron) {
      const parsed = parseCronToPicker(schedule.cron);
      if (parsed) return parsed;
    }
    return { repeat: "daily", hour: 9, minute: 0, weekday: 1, dayOfMonth: 1 };
  }, [schedule]);

  const [picker, setPicker] = React.useState<PickerSchedule>(initialPicker);
  const [timezone, setTimezone] = React.useState(
    schedule?.timezone && isValidTimezone(schedule.timezone)
      ? schedule.timezone
      : DEFAULT_TIMEZONE,
  );
  // A stored timetable the dropdowns cannot show (e.g. several times a
  // day) opens straight in Advanced so nothing is silently changed.
  const [advanced, setAdvanced] = React.useState(
    schedule?.cron ? parseCronToPicker(schedule.cron) === null : false,
  );
  const [advancedCron, setAdvancedCron] = React.useState(schedule?.cron ?? "");
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [running, setRunning] = React.useState(false);
  const [runResult, setRunResult] = React.useState<string | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [checkResult, setCheckResult] = React.useState<string | null>(null);

  const currentCron = advanced ? advancedCron.trim() : buildCron(picker);
  const preview = describeSchedule(currentCron, timezone);
  const nextRun = nextRunText(currentCron, timezone);

  const setField = <K extends keyof PickerSchedule>(key: K, value: PickerSchedule[K]) => {
    setPicker((prev) => ({ ...prev, [key]: value }));
    setError(null);
    setMessage(null);
  };

  const saveSchedule = async (value: ScheduleValue) => {
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${agentId}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schedule: value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the timetable.");
      onScheduleSaved(value);
      setMessage(
        value
          ? `Timetable saved: ${describeSchedule(value.cron, value.timezone ?? DEFAULT_TIMEZONE) ?? "saved"}.`
          : "Timetable cleared — this agent will no longer run on its own.",
      );
    } catch (err) {
      setError(plainError(err, "Could not save the timetable."));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (!isValidTimezone(timezone)) {
      setError("That time zone name is not recognised. Pick one from the list.");
      return;
    }
    if (advanced) {
      if (!advancedCron.trim()) {
        // An empty Advanced box clears the schedule, same as before.
        await saveSchedule(null);
        return;
      }
      if (!describeSchedule(advancedCron.trim(), timezone)) {
        setError(cronErrorToPlainWords("invalid cron expression"));
        return;
      }
    }
    await saveSchedule({ cron: currentCron, timezone });
  };

  const handleRunNow = async () => {
    setRunning(true);
    setRunResult(null);
    setError(null);
    try {
      // Reuses the existing run endpoint (POST /api/execute) with the
      // owner's session — the same call the "Try it out" page makes.
      // No new run endpoint was needed.
      const res = await fetch("/api/execute", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId,
          input: `Manual run from the Agents page — "Run agent now" for ${agentName}.`,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "The run did not start.");
      const output =
        typeof data.output === "string" && data.output.trim()
          ? data.output.slice(0, 500)
          : "";
      setRunResult(
        data.executed === false
          ? `The run started but did not finish cleanly: ${data.error || "see the run history for details."}`
          : output
            ? `It ran. The answer was: ${output}`
            : "It ran — check the run history for the full answer.",
      );
    } catch (err) {
      setRunResult(null);
      setError(plainError(err, "The run did not start. Please try again."));
    } finally {
      setRunning(false);
    }
  };

  const handleCheckNow = async () => {
    setChecking(true);
    setCheckResult(null);
    setError(null);
    try {
      // The manual check: POST /api/triggers/check fires every agent
      // whose timetable says it is due right now. No code change was
      // needed here — the endpoint already works this way.
      const res = await fetch("/api/triggers/check", {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401) {
          throw new Error(
            "The automatic checker needs its own password on this setup, so it cannot be run from here. Use the “Run agent now” button instead.",
          );
        }
        throw new Error(data.error || "The timetable check did not run.");
      }
      const fired = Array.isArray(data.fired) ? data.fired : [];
      const ran = fired.filter((f: { ok?: boolean }) => f.ok !== false).length;
      setCheckResult(
        fired.length === 0
          ? "Checked — no agent was due to run right now."
          : ran === fired.length
            ? `Checked — ${fired.length} agent${fired.length === 1 ? "" : "s"} ran just now.`
            : `Checked — ${ran} of ${fired.length} due agents ran; the rest had a problem. Check the run history for details.`,
      );
    } catch (err) {
      setCheckResult(null);
      setError(plainError(err, "The timetable check did not run."));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-[var(--text)] flex items-center gap-1.5">
        <Clock className="h-3.5 w-3.5 text-[var(--accent)]" />
        When should this agent run?
        {schedule?.cron && (
          <span className="font-normal text-[var(--muted)]">
            — currently {describeSchedule(schedule.cron, schedule.timezone) ?? "set"}
          </span>
        )}
      </h4>

      {/* T9 honesty: timetables do not fire by themselves on this setup. */}
      <div className="rounded border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 space-y-2">
        <p className="text-[11px] text-[var(--text)]">
          <strong>Please note:</strong> on this test setup, timetables do{" "}
          <strong>not</strong> run by themselves — nothing here checks the
          clock every minute, so an agent will not start on its own even
          after you save a time below. Use the buttons to run it yourself
          instead.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={handleRunNow} disabled={running} className="btn btn-secondary">
            {running ? <Loader2 className="icon-xs animate-spin" /> : <Play className="icon-xs mr-1" />}
            Run agent now
          </button>
          <button onClick={handleCheckNow} disabled={checking} className="btn btn-ghost">
            {checking ? <Loader2 className="icon-xs animate-spin" /> : <Clock className="icon-xs mr-1" />}
            Check timetables now
          </button>
        </div>
        {runResult && (
          <p className="text-[11px] text-[var(--text)]" role="status">{runResult}</p>
        )}
        {checkResult && (
          <p className="text-[11px] text-[var(--text)]" role="status">{checkResult}</p>
        )}
      </div>

      <p className="text-[11px] text-[var(--muted)]">
        Pick when this agent should run. It runs once at that time — for
        example, every morning to prepare a summary — and only while it is
        active. Leave it unset and it only runs when you press “Run agent now”.
      </p>

      {message && (
        <p className="text-xs text-[var(--text)]" role="status">{message}</p>
      )}
      {error && (
        <p className="text-xs text-[var(--danger)]" role="alert">{error}</p>
      )}

      {!advanced ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
            How often
            <select
              value={picker.repeat}
              onChange={(e) => setField("repeat", e.target.value as RepeatChoice)}
              className="input text-xs"
              aria-label="How often should the agent run"
            >
              {REPEAT_LABELS.map((r) => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
            </select>
          </label>

          {picker.repeat === "weekly" && (
            <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
              Which day
              <select
                value={picker.weekday}
                onChange={(e) => setField("weekday", Number(e.target.value))}
                className="input text-xs"
                aria-label="Which day of the week"
              >
                {WEEKDAY_NAMES.map((name, i) => (
                  <option key={name} value={i}>{name}</option>
                ))}
              </select>
            </label>
          )}

          {picker.repeat === "monthly" && (
            <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
              Which date
              <select
                value={picker.dayOfMonth}
                onChange={(e) => setField("dayOfMonth", Number(e.target.value))}
                className="input text-xs"
                aria-label="Which date of the month"
              >
                {DAYS_OF_MONTH.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </label>
          )}

          {picker.repeat !== "hourly" && (
            <>
              <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
                Hour
                <select
                  value={picker.hour}
                  onChange={(e) => setField("hour", Number(e.target.value))}
                  className="input text-xs"
                  aria-label="Hour"
                >
                  {HOURS.map((h) => (
                    <option key={h} value={h}>{formatHour(h)}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
                Minute
                <select
                  value={picker.minute}
                  onChange={(e) => setField("minute", Number(e.target.value))}
                  className="input text-xs"
                  aria-label="Minute"
                >
                  {MINUTES.map((m) => (
                    <option key={m} value={m}>{m === 0 ? "on the hour" : `:${String(m).padStart(2, "0")}`}</option>
                  ))}
                </select>
              </label>
            </>
          )}

          <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
            Time zone
            <select
              value={timezone}
              onChange={(e) => { setTimezone(e.target.value); setError(null); }}
              className="input text-xs"
              aria-label="Time zone"
            >
              {TIMEZONES.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
            Timetable (advanced — five parts: minute, hour, day, month, weekday)
            <input
              value={advancedCron}
              onChange={(e) => { setAdvancedCron(e.target.value); setError(null); setMessage(null); }}
              placeholder="0 9 * * *"
              className="input font-mono text-xs w-44"
              aria-label="Advanced timetable"
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
            Time zone
            <select
              value={timezone}
              onChange={(e) => { setTimezone(e.target.value); setError(null); }}
              className="input text-xs"
              aria-label="Time zone"
            >
              {TIMEZONES.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      {/* Plain-words preview + next run */}
      {preview ? (
        <p className="text-[11px] text-[var(--text)]" role="status">
          {preview}
          {nextRun ? <span className="text-[var(--muted)]"> · {nextRun}</span> : ""}
        </p>
      ) : (
        <p className="text-[11px] text-[var(--danger)]" role="alert">
          That timetable does not look right. Pick a time from the dropdowns
          above and try again.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button onClick={handleSave} disabled={saving || !preview} className="btn btn-secondary">
          {saving ? <Loader2 className="icon-xs animate-spin" /> : <Save className="icon-xs mr-1" />}
          Save timetable
        </button>
        {schedule?.cron && (
          <button
            onClick={() => saveSchedule(null)}
            disabled={saving}
            className="btn btn-ghost"
          >
            <X className="icon-xs mr-1" />
            Clear timetable
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            setAdvanced((v) => !v);
            setError(null);
            setMessage(null);
            if (!advanced) setAdvancedCron(currentCron);
          }}
          className="btn btn-ghost"
          aria-expanded={advanced}
        >
          {advanced ? "Hide advanced" : "Advanced — type the timetable"}
        </button>
      </div>
      <p className="text-[11px] text-[var(--muted)]">
        The time is read in {timezoneLabel(timezone)}. On the live site the
        agent would start by itself at that time; on this test setup use
        “Run agent now” above.
      </p>
    </div>
  );
}

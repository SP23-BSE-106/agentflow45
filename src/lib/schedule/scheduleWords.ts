/**
 * Schedule picker helpers — cron <-> plain words.
 *
 * The schedule picker (SchedulePicker.tsx) never shows a cron expression
 * to the user unless they open the "Advanced" box. Everything here turns
 * dropdown choices into a cron string, and turns a stored cron string
 * back into plain words ("Runs every day at 9:00 AM, Karachi time") plus
 * the next run time.
 *
 * The real cron parsing lives in `@/lib/triggers/schedule` (parseCron,
 * validateCron, nextRun) — this file only adds the plain-words layer on
 * top of it. No error message here ever repeats a raw cron error: bad
 * input is refused with a plain-words sentence instead.
 */

import { validateCron, nextRun } from '@/lib/triggers/schedule'

/** Time zones offered in the picker. Asia/Karachi is the default. */
export const TIMEZONES: Array<{ value: string; label: string }> = [
  { value: 'Asia/Karachi', label: 'Pakistan time (Karachi)' },
  { value: 'Asia/Dubai', label: 'Dubai time' },
  { value: 'Asia/Kolkata', label: 'India time (Kolkata)' },
  { value: 'Asia/Dhaka', label: 'Bangladesh time (Dhaka)' },
  { value: 'Asia/Kathmandu', label: 'Nepal time (Kathmandu)' },
  { value: 'Asia/Singapore', label: 'Singapore time' },
  { value: 'Asia/Tokyo', label: 'Japan time (Tokyo)' },
  { value: 'Australia/Sydney', label: 'Sydney time' },
  { value: 'Europe/London', label: 'London time' },
  { value: 'Europe/Berlin', label: 'Berlin time' },
  { value: 'America/New_York', label: 'New York time' },
  { value: 'America/Chicago', label: 'Chicago time' },
  { value: 'America/Los_Angeles', label: 'Los Angeles time' },
  { value: 'UTC', label: 'UTC (world time)' },
]

export const DEFAULT_TIMEZONE = 'Asia/Karachi'

/** Plain-words label for a time zone, e.g. "Karachi time". */
export function timezoneLabel(timezone: string): string {
  const found = TIMEZONES.find((t) => t.value === timezone)
  if (found) {
    // Strip the parenthetical city ("Pakistan time (Karachi)" -> "Pakistan time").
    const base = found.label.replace(/\s*\(.*\)\s*$/, '').trim()
    if (base === 'UTC') return 'UTC time'
    if (base === 'Pakistan time') return 'Karachi time'
    return base.endsWith('time') ? base : `${base} time`
  }
  return `${timezone.replace(/_/g, ' ')} time`
}

/** True when the name is a real time zone the browser/server understands. */
export function isValidTimezone(timezone: string): boolean {
  if (!timezone || typeof timezone !== 'string') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

export type RepeatChoice =
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekends'
  | 'weekly'
  | 'monthly'

export type PickerSchedule = {
  repeat: RepeatChoice
  /** 0–23. */
  hour: number
  /** 0–59. */
  minute: number
  /** 0 = Sunday … 6 = Saturday. Used when repeat is "weekly". */
  weekday: number
  /** 1–31. Used when repeat is "monthly". */
  dayOfMonth: number
}

export const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
]

/** Build the cron string the picker choices stand for. */
export function buildCron(picker: PickerSchedule): string {
  const { repeat, hour, minute, weekday, dayOfMonth } = picker
  switch (repeat) {
    case 'hourly':
      return '0 * * * *'
    case 'daily':
      return `${minute} ${hour} * * *`
    case 'weekdays':
      return `${minute} ${hour} * * 1-5`
    case 'weekends':
      return `${minute} ${hour} * * 0,6`
    case 'weekly':
      return `${minute} ${hour} * * ${weekday}`
    case 'monthly':
      return `${minute} ${hour} ${dayOfMonth} * *`
  }
}

/**
 * Turn a stored cron string back into picker choices, when it is one of
 * the shapes the picker can show. Returns null for anything fancier
 * (several times a day, lists of days, steps) — the caller then shows
 * the "Advanced" box instead of guessing.
 */
export function parseCronToPicker(cron: string): PickerSchedule | null {
  const checked = validateCron(cron)
  if (!checked.ok) return null
  const parsed = checked.cron
  if (parsed.minute.size !== 1 || parsed.hour.size !== 1) {
    // The one multi-value shape the picker knows: every hour on the hour.
    if (parsed.minute.size === 1 && parsed.minute.has(0) && parsed.hour.size === 24) {
      return { repeat: 'hourly', hour: 9, minute: 0, weekday: 1, dayOfMonth: 1 }
    }
    return null
  }
  const minute = [...parsed.minute][0]
  const hour = [...parsed.hour][0]
  const base = { hour, minute, weekday: 1, dayOfMonth: 1 }
  const domStar = parsed.dayOfMonthStar
  const dowStar = parsed.dayOfWeekStar
  if (domStar && dowStar) return { ...base, repeat: 'daily' }
  if (domStar && !dowStar) {
    const days = [...parsed.dayOfWeek].sort((a, b) => a - b)
    if (days.length === 5 && days.join(',') === '1,2,3,4,5') return { ...base, repeat: 'weekdays' }
    if (days.length === 2 && days.join(',') === '0,6') return { ...base, repeat: 'weekends' }
    if (days.length === 1) return { ...base, repeat: 'weekly', weekday: days[0] }
    return null
  }
  if (!domStar && dowStar && parsed.dayOfMonth.size === 1) {
    return { ...base, repeat: 'monthly', dayOfMonth: [...parsed.dayOfMonth][0] }
  }
  return null
}

function formatTime(hour: number, minute: number): string {
  const suffix = hour < 12 ? 'AM' : 'PM'
  const hour12 = hour % 12 === 0 ? 12 : hour % 12
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`
}

function joinWords(words: string[]): string {
  if (words.length === 0) return ''
  if (words.length === 1) return words[0]
  if (words.length === 2) return `${words[0]} and ${words[1]}`
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

/**
 * Plain-words reading of a cron string, e.g.
 * "Runs every day at 9:00 AM, Karachi time". Returns null when the
 * expression is not valid — the caller then shows a plain-words error
 * instead of the raw parser message.
 */
export function describeSchedule(cron: string, timezone?: string): string | null {
  const checked = validateCron(cron)
  if (!checked.ok) return null
  const parsed = checked.cron
  const tz = timezone && timezone.trim() ? timezone.trim() : DEFAULT_TIMEZONE
  const tzWords = timezoneLabel(tz)

  // "Every hour" shape: minute 0, every hour, every day.
  if (
    parsed.minute.size === 1 &&
    parsed.minute.has(0) &&
    parsed.hour.size === 24 &&
    parsed.dayOfMonthStar &&
    parsed.dayOfWeekStar
  ) {
    return `Runs every hour, on the hour, ${tzWords}`
  }

  // Time part.
  let timeWords: string
  if (parsed.minute.size === 1 && parsed.hour.size === 1) {
    timeWords = `at ${formatTime([...parsed.hour][0], [...parsed.minute][0])}`
  } else if (parsed.minute.size === 1 && parsed.hour.size > 1 && parsed.hour.size <= 4) {
    const minute = [...parsed.minute][0]
    const times = [...parsed.hour].sort((a, b) => a - b).map((h) => formatTime(h, minute))
    timeWords = `at ${joinWords(times)}`
  } else if (parsed.minute.size === 1 && parsed.hour.size > 4) {
    timeWords = 'several times a day'
  } else {
    timeWords = 'on a repeating timetable'
  }

  // Day part.
  let dayWords: string
  if (parsed.dayOfMonthStar && parsed.dayOfWeekStar) {
    dayWords = 'every day'
  } else if (parsed.dayOfMonthStar && !parsed.dayOfWeekStar) {
    const days = [...parsed.dayOfWeek].sort((a, b) => a - b)
    if (days.length === 5 && days.join(',') === '1,2,3,4,5') {
      dayWords = 'on weekdays (Monday to Friday)'
    } else if (days.length === 2 && days.join(',') === '0,6') {
      dayWords = 'on weekends (Saturday and Sunday)'
    } else {
      dayWords = `every ${joinWords(days.map((d) => WEEKDAY_NAMES[d]))}`
    }
  } else if (!parsed.dayOfMonthStar && parsed.dayOfWeekStar && parsed.dayOfMonth.size === 1) {
    const day = [...parsed.dayOfMonth][0]
    const suffix =
      day % 100 >= 11 && day % 100 <= 13
        ? 'th'
        : day % 10 === 1
          ? 'st'
          : day % 10 === 2
            ? 'nd'
            : day % 10 === 3
              ? 'rd'
              : 'th'
    dayWords = `on the ${day}${suffix} of every month`
  } else {
    dayWords = 'on some days of the month'
  }

  return `Runs ${dayWords} ${timeWords}, ${tzWords}`
}

/**
 * Plain-words next run, e.g. "Next run: Tuesday, 25 November at 9:00 AM
 * (Karachi time)". Returns null when the expression is invalid or never
 * runs within a year.
 */
export function nextRunText(cron: string, timezone?: string, from: Date = new Date()): string | null {
  const checked = validateCron(cron)
  if (!checked.ok) return null
  const tz = timezone && timezone.trim() ? timezone.trim() : DEFAULT_TIMEZONE
  let next: Date | null
  try {
    next = nextRun(checked.cron, from, tz)
  } catch {
    return null
  }
  if (!next) return null
  const dateParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).formatToParts(next)
  const part = (type: string) => dateParts.find((p) => p.type === type)?.value ?? ''
  const datePart = `${part('weekday')}, ${part('day')} ${part('month')}`
  const timePart = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(next)
  return `Next run: ${datePart} at ${timePart} (${timezoneLabel(tz)})`
}

/**
 * Turn a raw cron/parser/server error into a plain-words sentence.
 * Never repeats cron jargon ("field 3", "5 fields") back at the user.
 */
export function cronErrorToPlainWords(error: string): string {
  const lower = error.toLowerCase()
  if (lower.includes('empty')) {
    return 'The timetable is empty. Pick a time above, or clear the schedule to turn it off.'
  }
  if (lower.includes('exactly 5') || lower.includes('fields')) {
    return 'That timetable has the wrong number of parts. Use the dropdowns above instead of typing it.'
  }
  if (lower.includes('out of range') || lower.includes('bad value') || lower.includes('bad step')) {
    return 'One of the numbers in that timetable is out of range — for example, hours go from 0 to 23 and minutes from 0 to 59. Use the dropdowns above instead.'
  }
  if (lower.includes('timezone') || lower.includes('time zone')) {
    return 'That time zone name is not recognised. Pick one from the list.'
  }
  if (lower.includes('lastfiredat')) {
    return 'That setting is managed by the app itself and cannot be changed here.'
  }
  return 'That timetable does not look right. Pick a time from the dropdowns above and try again.'
}

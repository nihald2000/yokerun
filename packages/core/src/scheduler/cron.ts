/**
 * Five-field cron (`minute hour day-of-month month day-of-week`), evaluated in UTC.
 * Supports `*`, lists, ranges, steps, month/weekday names and the `@hourly|@daily|@weekly|@monthly|@yearly` aliases.
 * Not supported: a seconds field, `L`, `W`, `#`, `?`.
 */

export class InvalidCronError extends Error {}

// Kept from the previous version of this module.
export { ScheduleManager } from "./index.ts";

/** True when `expression` parses. Stricter than before: it used to accept any 5 or 6 whitespace-separated words. */
export function isValidCronExpression(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface Field {
  allowed: Set<number>;
  /** True for a star field, with or without a step: standard cron ORs day-of-month and day-of-week only when neither is a wildcard. */
  wildcard: boolean;
}

export interface CronSchedule {
  minute: Field;
  hour: Field;
  dayOfMonth: Field;
  month: Field;
  dayOfWeek: Field;
}

function parseValue(token: string, names: string[] | undefined, offset: number, label: string): number {
  const named = names?.indexOf(token.toLowerCase());
  if (named !== undefined && named >= 0) return named + offset;
  if (!/^\d{1,2}$/.test(token)) throw new InvalidCronError(`Invalid ${label} value "${token}"`);
  return Number(token);
}

function parseField(source: string, min: number, max: number, label: string, names?: string[], offset = 0): Field {
  const allowed = new Set<number>();
  let wildcard = false;
  for (const part of source.split(",")) {
    if (!part) throw new InvalidCronError(`Empty ${label} list item`);
    const [range, stepText, extra] = part.split("/");
    if (extra !== undefined) throw new InvalidCronError(`Invalid ${label} step "${part}"`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new InvalidCronError(`Invalid ${label} step "${part}"`);
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
      wildcard = true;
    } else if (range!.includes("-")) {
      const [a, b, more] = range!.split("-");
      if (more !== undefined || !a || !b) throw new InvalidCronError(`Invalid ${label} range "${range}"`);
      from = parseValue(a, names, offset, label);
      to = parseValue(b, names, offset, label);
    } else {
      from = parseValue(range!, names, offset, label);
      to = stepText !== undefined ? max : from;
    }
    if (from < min || to > max || from > to) {
      throw new InvalidCronError(`${label} must be between ${min} and ${max}`);
    }
    // Day-of-week accepts 7 for Sunday.
    for (let v = from; v <= to; v += step) allowed.add(label === "day-of-week" ? v % 7 : v);
  }
  return { allowed, wildcard };
}

export function parseCron(expression: string): CronSchedule {
  const text = ALIASES[expression.trim().toLowerCase()] ?? expression.trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new InvalidCronError("Cron needs 5 fields: minute hour day-of-month month day-of-week");
  return {
    minute: parseField(parts[0]!, 0, 59, "minute"),
    hour: parseField(parts[1]!, 0, 23, "hour"),
    dayOfMonth: parseField(parts[2]!, 1, 31, "day-of-month"),
    month: parseField(parts[3]!, 1, 12, "month", MONTHS, 1),
    dayOfWeek: parseField(parts[4]!, 0, 7, "day-of-week", WEEKDAYS, 0),
  };
}

function dayMatches(cron: CronSchedule, date: Date): boolean {
  const domOk = cron.dayOfMonth.allowed.has(date.getUTCDate());
  const dowOk = cron.dayOfWeek.allowed.has(date.getUTCDay());
  if (cron.dayOfMonth.wildcard && cron.dayOfWeek.wildcard) return true;
  if (cron.dayOfMonth.wildcard) return dowOk;
  if (cron.dayOfWeek.wildcard) return domOk;
  return domOk || dowOk;
}

/** The first matching minute strictly after `afterMs`, or null if none exists within five years. */
export function nextCronRun(expression: string, afterMs: number): number | null {
  const cron = parseCron(expression);
  const date = new Date(afterMs);
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const limit = afterMs + 5 * 366 * 24 * 60 * 60_000;
  while (date.getTime() <= limit) {
    if (!cron.month.allowed.has(date.getUTCMonth() + 1)) {
      date.setUTCMonth(date.getUTCMonth() + 1, 1);
      date.setUTCHours(0, 0, 0, 0);
    } else if (!dayMatches(cron, date)) {
      date.setUTCDate(date.getUTCDate() + 1);
      date.setUTCHours(0, 0, 0, 0);
    } else if (!cron.hour.allowed.has(date.getUTCHours())) {
      date.setUTCHours(date.getUTCHours() + 1, 0, 0, 0);
    } else if (!cron.minute.allowed.has(date.getUTCMinutes())) {
      date.setUTCMinutes(date.getUTCMinutes() + 1, 0, 0);
    } else {
      return date.getTime();
    }
  }
  return null;
}

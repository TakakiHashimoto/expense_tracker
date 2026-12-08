// The ONE reporting calendar for BankOS financial screens.
//
// Financial dates (transactions.posted_date, budgets.month) are calendar DATEs,
// not instants. Only "what is today?" needs a time zone, and BankOS answers it
// with one explicit reporting time zone (America/Vancouver, the MVP default),
// never the browser's or the server process's time zone.
//
// Month arithmetic below is pure integer arithmetic on "YYYY-MM" strings, so it
// is independent of time zones, DST and the host clock.

import { DateTime } from "luxon";

export const REPORTING_TIME_ZONE = "America/Vancouver";

export type ReportingToday = {
  timeZone: string;
  /** YYYY-MM-DD in the reporting time zone. */
  todayDate: string;
  /** The day after todayDate (exclusive end of "today"). */
  tomorrowDate: string;
  /** YYYY-MM */
  currentMonth: string;
  /** YYYY-MM-01 */
  monthStartDate: string;
  /** First day of the following month (exclusive end of the month). */
  nextMonthStartDate: string;
};

const MIN_YEAR = 1;
const MAX_YEAR = 9999;

function pad(value: number, length: number) {
  return String(value).padStart(length, "0");
}

function splitYearMonth(ym: string): { year: number; month: number } {
  const match = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!match) throw new Error(`Invalid year-month: ${ym}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12) {
    throw new Error(`Invalid year-month: ${ym}`);
  }
  return { year, month };
}

/** "YYYY-MM" (validated) or null. */
export function parseYearMonth(input: unknown): string | null {
  if (typeof input !== "string") return null;
  try {
    splitYearMonth(input);
    return input;
  } catch {
    return null;
  }
}

/** Adds whole months to "YYYY-MM" (handles December -> January). */
export function addMonths(ym: string, delta: number): string {
  const { year, month } = splitYearMonth(ym);
  const index = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(index / 12);
  const nextMonth = (index % 12) + 1;
  if (nextYear < MIN_YEAR || nextYear > MAX_YEAR) {
    throw new Error("Month exceeds supported year range");
  }
  return `${pad(nextYear, 4)}-${pad(nextMonth, 2)}`;
}

/** "YYYY-MM" -> "YYYY-MM-01". */
export function monthStartDate(ym: string): string {
  splitYearMonth(ym);
  return `${ym}-01`;
}

/** True only for a valid first-of-month DATE string "YYYY-MM-01". */
export function isMonthStartDate(input: unknown): input is string {
  return (
    typeof input === "string" &&
    /^\d{4}-\d{2}-01$/.test(input) &&
    parseYearMonth(input.slice(0, 7)) !== null
  );
}

/** "YYYY-MM-01" -> first day of the next month, e.g. 2026-12-01 -> 2027-01-01. */
export function nextMonthStartDate(monthStart: string): string {
  if (!isMonthStartDate(monthStart)) {
    throw new Error(`Invalid month: ${monthStart}`);
  }
  return monthStartDate(addMonths(monthStart.slice(0, 7), 1));
}

const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;
const MONTH_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export function formatMonthLabel(
  ym: string,
  style: "short" | "long" = "short",
): string {
  const { year, month } = splitYearMonth(ym);
  const names = style === "long" ? MONTH_LONG : MONTH_SHORT;
  return `${names[month - 1]} ${year}`;
}

/**
 * Today and the current month in the reporting time zone. `now` is injectable
 * for tests; the result never depends on process.env.TZ.
 */
export function getReportingToday(
  now: Date = new Date(),
  timeZone: string = REPORTING_TIME_ZONE,
): ReportingToday {
  const local = DateTime.fromJSDate(now, { zone: timeZone });
  if (!local.isValid) {
    throw new Error(`Invalid reporting time zone: ${timeZone}`);
  }

  const todayDate = local.toISODate();
  const tomorrowDate = local.plus({ days: 1 }).toISODate();
  if (!todayDate || !tomorrowDate) {
    throw new Error("Failed to compute the reporting date");
  }

  const currentMonth = todayDate.slice(0, 7);
  const monthStart = monthStartDate(currentMonth);

  return {
    timeZone,
    todayDate,
    tomorrowDate,
    currentMonth,
    monthStartDate: monthStart,
    nextMonthStartDate: nextMonthStartDate(monthStart),
  };
}

export type MonthOption = { value: string; label: string };

/**
 * Budget month choices with an explicit year: `monthsBack` past months, the
 * current month and `monthsAhead` future months. In December 2026 this
 * includes January 2027 (value "2027-01-01").
 */
export function getBudgetMonthOptions(
  currentMonth: string,
  monthsBack = 12,
  monthsAhead = 12,
): MonthOption[] {
  const options: MonthOption[] = [];
  for (let offset = -monthsBack; offset <= monthsAhead; offset++) {
    const ym = addMonths(currentMonth, offset);
    options.push({ value: monthStartDate(ym), label: formatMonthLabel(ym, "long") });
  }
  return options;
}

export type ZonedInstant = {
  date: string;
  time: string;
  /** Short zone name for that instant, e.g. "PST" or "PDT". */
  zoneAbbreviation: string;
  timeZone: string;
};

/**
 * Displays a stored instant (timestamptz serialized as ISO 8601 with an offset)
 * in an explicit time zone. Returns null for a missing or unparseable value.
 */
export function formatInstantInZone(
  isoInstant: string | null | undefined,
  timeZone: string = REPORTING_TIME_ZONE,
): ZonedInstant | null {
  if (!isoInstant) return null;
  const instant = DateTime.fromISO(isoInstant, { setZone: true });
  if (!instant.isValid) return null;
  // Fixed locale so the abbreviation (PST/PDT) does not depend on the host.
  const local = instant.setZone(timeZone).setLocale("en-US");
  if (!local.isValid) return null;
  return {
    date: local.toFormat("yyyy-LL-dd"),
    time: local.toFormat("HH:mm"),
    zoneAbbreviation: local.toFormat("ZZZZ"),
    timeZone,
  };
}

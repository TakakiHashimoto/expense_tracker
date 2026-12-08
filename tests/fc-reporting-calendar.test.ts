// FC: one reporting calendar (FC1-B03, R5, R6).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REPORTING_TIME_ZONE,
  addMonths,
  formatInstantInZone,
  formatMonthLabel,
  getBudgetMonthOptions,
  getReportingToday,
  isMonthStartDate,
  monthStartDate,
  nextMonthStartDate,
  parseYearMonth,
} from "@/lib/reportingCalendar";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("getReportingToday", () => {
  it("uses America/Vancouver", () => {
    expect(REPORTING_TIME_ZONE).toBe("America/Vancouver");
  });

  it("is still the previous day in Vancouver when UTC has rolled over", () => {
    // 2026-12-01 05:00 UTC = 2026-11-30 21:00 PST
    expect(getReportingToday(new Date("2026-12-01T05:00:00Z"))).toEqual({
      timeZone: "America/Vancouver",
      todayDate: "2026-11-30",
      tomorrowDate: "2026-12-01",
      currentMonth: "2026-11",
      monthStartDate: "2026-11-01",
      nextMonthStartDate: "2026-12-01",
    });
  });

  it("rolls the year at Vancouver midnight on Dec 31 -> Jan 1", () => {
    const before = getReportingToday(new Date("2027-01-01T07:59:59Z"));
    const after = getReportingToday(new Date("2027-01-01T08:00:00Z"));
    expect(before.todayDate).toBe("2026-12-31");
    expect(before.nextMonthStartDate).toBe("2027-01-01");
    expect(before.tomorrowDate).toBe("2027-01-01");
    expect(after.todayDate).toBe("2027-01-01");
    expect(after.currentMonth).toBe("2027-01");
  });

  it("handles DST transitions without skipping or repeating days", () => {
    // Spring forward 2026-03-08 (PST -> PDT), fall back 2026-11-01.
    expect(getReportingToday(new Date("2026-03-08T07:59:59Z")).todayDate).toBe("2026-03-07");
    expect(getReportingToday(new Date("2026-03-08T08:00:00Z")).todayDate).toBe("2026-03-08");
    expect(getReportingToday(new Date("2026-03-08T12:00:00Z")).tomorrowDate).toBe("2026-03-09");
    expect(getReportingToday(new Date("2026-11-01T06:59:59Z")).todayDate).toBe("2026-10-31");
    expect(getReportingToday(new Date("2026-11-01T07:00:00Z")).todayDate).toBe("2026-11-01");
    expect(getReportingToday(new Date("2026-11-02T07:59:59Z")).todayDate).toBe("2026-11-01");
    expect(getReportingToday(new Date("2026-11-02T08:00:00Z")).todayDate).toBe("2026-11-02");
  });

  it("handles leap days", () => {
    const today = getReportingToday(new Date("2028-02-29T20:00:00Z"));
    expect(today.todayDate).toBe("2028-02-29");
    expect(today.tomorrowDate).toBe("2028-03-01");
    expect(today.nextMonthStartDate).toBe("2028-03-01");
  });

  it.each(["UTC", "Asia/Tokyo", "America/Vancouver", "Pacific/Kiritimati"])(
    "does not depend on the server time zone (TZ=%s)",
    (tz) => {
      vi.stubEnv("TZ", tz);
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-01T05:00:00Z"));
      expect(getReportingToday().todayDate).toBe("2026-11-30");
    },
  );

  it("can compute another zone for comparison", () => {
    const at = new Date("2026-12-01T05:00:00Z");
    expect(getReportingToday(at, "Asia/Tokyo").todayDate).toBe("2026-12-01");
    expect(getReportingToday(at).todayDate).toBe("2026-11-30");
  });

  it("rejects an invalid zone", () => {
    expect(() => getReportingToday(new Date(), "Not/AZone")).toThrow();
  });
});

describe("month arithmetic", () => {
  it.each([
    ["2026-12", 1, "2027-01"],
    ["2027-01", -1, "2026-12"],
    ["2026-01", 12, "2027-01"],
    ["2026-01", -13, "2024-12"],
    ["2026-06", 0, "2026-06"],
  ])("addMonths(%s, %i) = %s", (ym, delta, expected) => {
    expect(addMonths(ym, delta)).toBe(expected);
  });

  it("has no end-of-month overflow (Jan 31 + 1 month is February)", () => {
    // Pure year-month arithmetic, unlike Date#setMonth(1) on Jan 31.
    expect(addMonths("2026-01", 1)).toBe("2026-02");
    expect(nextMonthStartDate("2026-01-01")).toBe("2026-02-01");
  });

  it("builds half-open month ranges", () => {
    expect(monthStartDate("2026-12")).toBe("2026-12-01");
    expect(nextMonthStartDate("2026-12-01")).toBe("2027-01-01");
    expect(nextMonthStartDate("2028-02-01")).toBe("2028-03-01");
  });

  it.each(["2026-13", "2026-00", "26-01", "2026-1", "2026-01-01", "", null, 202601, "0000-01"])(
    "rejects invalid year-month %j",
    (value) => {
      expect(parseYearMonth(value)).toBeNull();
    },
  );

  it.each([
    ["2026-12-01", true],
    ["2027-01-01", true],
    ["2026-12-02", false],
    ["2026-13-01", false],
    ["2026-12", false],
    [null, false],
  ])("isMonthStartDate(%j) = %s", (value, expected) => {
    expect(isMonthStartDate(value)).toBe(expected);
  });

  it("formats month labels with an explicit year", () => {
    expect(formatMonthLabel("2027-01")).toBe("Jan 2027");
    expect(formatMonthLabel("2027-01", "long")).toBe("January 2027");
  });
});

describe("budget month options (FC1-B03)", () => {
  it("offers next January with the correct year in December", () => {
    const options = getBudgetMonthOptions("2026-12");
    const values = options.map((o) => o.value);
    expect(values).toContain("2027-01-01");
    expect(options.find((o) => o.value === "2027-01-01")?.label).toBe("January 2027");
    // January of the current year is in the past window, with its own year.
    expect(options.find((o) => o.value === "2026-01-01")?.label).toBe("January 2026");
  });

  it("is contiguous, unique and includes the current month", () => {
    const options = getBudgetMonthOptions("2026-12", 12, 12);
    expect(options).toHaveLength(25);
    expect(new Set(options.map((o) => o.value)).size).toBe(25);
    expect(options[0].value).toBe("2025-12-01");
    expect(options[12].value).toBe("2026-12-01");
    expect(options[24].value).toBe("2027-12-01");
    for (const option of options) expect(isMonthStartDate(option.value)).toBe(true);
  });
});

describe("formatInstantInZone (R6)", () => {
  it("shows provider datetimes in the reporting zone with the zone name", () => {
    // 03:30 UTC on Dec 1 is 19:30 PST on Nov 30.
    expect(formatInstantInZone("2026-12-01T03:30:00Z")).toEqual({
      date: "2026-11-30",
      time: "19:30",
      zoneAbbreviation: "PST",
      timeZone: "America/Vancouver",
    });
  });

  it("honours an explicit offset in the provider value", () => {
    expect(formatInstantInZone("2026-07-01T12:00:00+09:00")).toMatchObject({
      date: "2026-06-30",
      time: "20:00",
      zoneAbbreviation: "PDT",
    });
  });

  it("does not depend on the server time zone", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    expect(formatInstantInZone("2026-12-01T03:30:00Z")?.time).toBe("19:30");
  });

  it.each([null, undefined, "", "not-a-date"])("returns null for %j", (value) => {
    expect(formatInstantInZone(value)).toBeNull();
  });
});

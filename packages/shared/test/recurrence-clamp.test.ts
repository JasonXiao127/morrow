import { describe, expect, it } from "vitest";
import {
  generateOccurrences,
  listOccurrences,
  nextOccurrenceAfter,
  nextOccurrenceForMode,
  nextScheduledOccurrence,
  type RecurrenceInput,
} from "../src/index.js";

// Regression: YEARLY BYMONTH=2 BYMONTHDAY=30/31 never yields a valid rrule
// date, so the generated list contains only the inserted DTSTART. The
// last-day clamp must still synthesize clamped month-end occurrences up to
// the query horizon (limit, after, upTo, until, count).
const yearlyFeb30: RecurrenceInput = {
  rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
  dtstartLocal: "2026-02-28T09:00:00",
  timezone: "UTC",
  clampPolicy: "last-day",
};

const yearlyFeb31: RecurrenceInput = {
  ...yearlyFeb30,
  rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=31",
};

describe("last-day clamp with no valid rrule candidates", () => {
  it("synthesizes yearly Feb 30 clamped occurrences for limit", () => {
    expect(
      generateOccurrences(yearlyFeb30, { limit: 4 }).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
      "2029-02-28T09:00:00",
    ]);
  });

  it("synthesizes yearly Feb 31 clamped occurrences for limit", () => {
    expect(
      generateOccurrences(yearlyFeb31, { limit: 4 }).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
      "2029-02-28T09:00:00",
    ]);
    expect(listOccurrences(yearlyFeb31, 3).map((o) => o.index)).toEqual([
      0, 1, 2,
    ]);
  });

  it("finds the next occurrence after DTSTART and later anchors", () => {
    const next = nextOccurrenceAfter(
      yearlyFeb30,
      "2026-02-28T09:00:00.000Z",
    );
    expect(next?.local).toBe("2027-02-28T09:00:00");
    expect(next?.index).toBe(1);

    const afterLeap = nextOccurrenceAfter(
      yearlyFeb31,
      "2028-02-29T09:00:00.000Z",
    );
    expect(afterLeap?.local).toBe("2029-02-28T09:00:00");
    expect(afterLeap?.index).toBe(3);

    expect(
      nextScheduledOccurrence(
        yearlyFeb30,
        "2026-02-28T09:00:00.000Z",
      )?.local,
    ).toBe("2027-02-28T09:00:00");
    expect(
      nextOccurrenceForMode(yearlyFeb30, {
        mode: "schedule",
        occurrenceInstant: "2027-02-28T09:00:00.000Z",
      })?.local,
    ).toBe("2028-02-29T09:00:00");
  });

  it("supports after with a limit and preserves absolute indexes", () => {
    const occurrences = generateOccurrences(yearlyFeb30, {
      after: "2027-06-01T00:00:00.000Z",
      limit: 2,
    });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2028-02-29T09:00:00",
      "2029-02-28T09:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([2, 3]);
  });

  it("supports an inclusive upTo window edge", () => {
    expect(
      generateOccurrences(yearlyFeb31, {
        upTo: "2028-02-29T09:00:00.000Z",
        limit: 500,
      }).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
    ]);
    expect(
      generateOccurrences(yearlyFeb31, {
        upTo: "2027-12-31T23:59:59.999Z",
        limit: 500,
      }).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
    ]);
  });

  it("supports UNTIL and untilDate windows", () => {
    expect(
      generateOccurrences(
        {
          ...yearlyFeb30,
          rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30;UNTIL=20280229T090000Z",
        },
        { limit: 10 },
      ).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
    ]);
    expect(
      generateOccurrences(
        { ...yearlyFeb31, untilDate: "2028-02-29" },
        { limit: 10 },
      ).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
    ]);
  });

  it("supports COUNT from the rule and from input count", () => {
    expect(
      generateOccurrences(
        { ...yearlyFeb30, rrule: `${yearlyFeb30.rrule};COUNT=3` },
        { limit: 10 },
      ).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
    ]);
    expect(
      generateOccurrences({ ...yearlyFeb31, count: 2 }, { limit: 10 }).map(
        (o) => o.local,
      ),
    ).toEqual(["2026-02-28T09:00:00", "2027-02-28T09:00:00"]);
    expect(
      nextOccurrenceAfter(
        { ...yearlyFeb30, count: 2 },
        "2028-01-01T00:00:00.000Z",
      ),
    ).toBeNull();
  });

  it("resolves timezone offsets and after wall-period rollover", () => {
    const ny: RecurrenceInput = {
      ...yearlyFeb30,
      timezone: "America/New_York",
    };
    const occurrences = generateOccurrences(ny, { limit: 3 });
    expect(occurrences.map((o) => [o.local, o.instantIso])).toEqual([
      ["2026-02-28T09:00:00", "2026-02-28T14:00:00.000Z"],
      ["2027-02-28T09:00:00", "2027-02-28T14:00:00.000Z"],
      ["2028-02-29T09:00:00", "2028-02-29T14:00:00.000Z"],
    ]);
    // 2027-12-31T23:00Z is already 2028-01-01 in Pacific/Auckland; the next
    // yearly clamped occurrence is still 2028-02-29 local.
    expect(
      nextOccurrenceAfter(
        { ...yearlyFeb30, timezone: "Pacific/Auckland" },
        "2027-12-31T23:00:00.000Z",
      )?.local,
    ).toBe("2028-02-29T09:00:00");
  });

  it("fills aligned monthly series that never match rrule", () => {
    const monthlyFeb31: RecurrenceInput = {
      rrule: "FREQ=MONTHLY;INTERVAL=12;BYMONTHDAY=31",
      dtstartLocal: "2026-02-28T09:00:00",
      timezone: "UTC",
      clampPolicy: "last-day",
    };
    expect(
      generateOccurrences(monthlyFeb31, { limit: 4 }).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
      "2029-02-28T09:00:00",
    ]);
    expect(
      nextOccurrenceAfter(
        monthlyFeb31,
        "2026-02-28T09:00:00.000Z",
      )?.local,
    ).toBe("2027-02-28T09:00:00");
  });

  it("clamps monthly BYMONTH rules with nonexistent BYMONTHDAY values", () => {
    const monthlyFeb30: RecurrenceInput = {
      rrule: "FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30",
      dtstartLocal: "2026-02-28T09:00:00",
      timezone: "UTC",
      clampPolicy: "last-day",
    };
    expect(
      generateOccurrences(monthlyFeb30, { limit: 4 }).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
      "2029-02-28T09:00:00",
    ]);
  });

  it("leaves already-valid negative BYMONTHDAY rules unchanged", () => {
    expect(
      listOccurrences(
        {
          rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1",
          dtstartLocal: "2026-02-28T09:00:00",
          timezone: "UTC",
          clampPolicy: "last-day",
        },
        3,
      ).map((o) => o.local),
    ).toEqual([
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
      "2028-02-29T09:00:00",
    ]);
  });
});

describe("last-day clamp exact-date and multi-value fills", () => {
  it("fills a clamped date in the same month/year as DTSTART", () => {
    expect(
      listOccurrences(
        {
          rrule: "FREQ=MONTHLY;BYMONTHDAY=31",
          dtstartLocal: "2026-06-15T09:00:00",
          timezone: "UTC",
          clampPolicy: "last-day",
        },
        3,
      ).map((o) => o.local),
    ).toEqual([
      "2026-06-15T09:00:00",
      "2026-06-30T09:00:00",
      "2026-07-31T09:00:00",
    ]);
    expect(
      listOccurrences(
        {
          rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
          dtstartLocal: "2026-01-15T09:00:00",
          timezone: "UTC",
          clampPolicy: "last-day",
        },
        3,
      ).map((o) => o.local),
    ).toEqual([
      "2026-01-15T09:00:00",
      "2026-02-28T09:00:00",
      "2027-02-28T09:00:00",
    ]);
  });

  it("bounds synthetic fills when time expansions are large", () => {
    const hours = Array.from({ length: 24 }, (_, index) => index).join(",");
    const minutes = Array.from({ length: 60 }, (_, index) => index).join(",");
    const seconds = Array.from({ length: 60 }, (_, index) => index).join(",");
    const input: RecurrenceInput = {
      rrule: `FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=31;BYHOUR=${hours};BYMINUTE=${minutes};BYSECOND=${seconds}`,
      dtstartLocal: "2026-02-28T09:00:00",
      timezone: "UTC",
      clampPolicy: "last-day",
    };
    const occurrences = listOccurrences(input, 5);
    expect(occurrences).toHaveLength(5);
    expect(new Set(occurrences.map((o) => o.local)).size).toBe(5);
    const after = generateOccurrences(input, {
      after: "2027-03-01T00:00:00.000Z",
      limit: 2,
    });
    expect(after.map((o) => [o.index, o.local])).toEqual([
      [172800, "2028-02-29T00:00:00"],
      [172801, "2028-02-29T00:00:01"],
    ]);
  });

  it("does not fast-count days whose local midnight falls in a DST gap", () => {
    const daily = generateOccurrences(
      {
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-09-01T00:00:00",
        timezone: "America/Santiago",
      },
      { after: "2026-09-06T03:30:00.000Z", limit: 2 },
    );
    expect(daily.map((o) => [o.index, o.local, o.wall, o.instantIso])).toEqual([
      [
        5,
        "2026-09-06T00:00:00",
        "2026-09-06T01:00:00",
        "2026-09-06T04:00:00.000Z",
      ],
      [
        6,
        "2026-09-07T00:00:00",
        "2026-09-07T00:00:00",
        "2026-09-07T03:00:00.000Z",
      ],
    ]);
    const clamped = generateOccurrences(
      {
        rrule: "FREQ=MONTHLY;BYMONTH=4;BYMONTHDAY=31;BYHOUR=0",
        dtstartLocal: "2026-04-30T00:00:00",
        timezone: "Africa/Cairo",
        clampPolicy: "last-day",
      },
      { after: "2027-04-29T21:30:00.000Z", limit: 1 },
    );
    expect(
      clamped.map((o) => [o.index, o.local, o.wall, o.instantIso]),
    ).toEqual([
      [
        1,
        "2027-04-30T00:00:00",
        "2027-04-30T01:00:00",
        "2027-04-29T22:00:00.000Z",
      ],
    ]);
  });

  it("fills multi-value BYMONTH, BYMONTHDAY, and BYHOUR rules", () => {
    expect(
      listOccurrences(
        {
          rrule: "FREQ=MONTHLY;BYMONTH=1,2;BYMONTHDAY=31",
          dtstartLocal: "2026-01-15T09:00:00",
          timezone: "UTC",
          clampPolicy: "last-day",
        },
        4,
      ).map((o) => o.local),
    ).toEqual([
      "2026-01-15T09:00:00",
      "2026-01-31T09:00:00",
      "2026-02-28T09:00:00",
      "2027-01-31T09:00:00",
    ]);
    expect(
      listOccurrences(
        {
          rrule: "FREQ=MONTHLY;BYMONTHDAY=15,31",
          dtstartLocal: "2026-01-15T09:00:00",
          timezone: "UTC",
          clampPolicy: "last-day",
        },
        4,
      ).map((o) => o.local),
    ).toEqual([
      "2026-01-15T09:00:00",
      "2026-01-31T09:00:00",
      "2026-02-15T09:00:00",
      "2026-02-28T09:00:00",
    ]);
    expect(
      listOccurrences(
        {
          rrule: "FREQ=MONTHLY;BYMONTHDAY=31;BYHOUR=9,17",
          dtstartLocal: "2026-01-15T09:00:00",
          timezone: "UTC",
          clampPolicy: "last-day",
        },
        5,
      ).map((o) => o.local),
    ).toEqual([
      "2026-01-15T09:00:00",
      "2026-01-31T09:00:00",
      "2026-01-31T17:00:00",
      "2026-02-28T09:00:00",
      "2026-02-28T17:00:00",
    ]);
  });
});

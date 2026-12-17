import { describe, expect, it } from "vitest";
import {
  assertValidRecurrence,
  completionAnchor,
  generateOccurrences,
  listOccurrences,
  nextCompletionOccurrence,
  nextOccurrenceAfter,
  nextOccurrenceForMode,
  nextScheduledOccurrence,
  resolveWallTime,
  toUtcIso,
  type RecurrenceInput,
} from "../src/index.js";

const NY = "America/New_York";

function monthly31(
  clampPolicy: "skip" | "last-day" = "skip",
  extra: Partial<RecurrenceInput> = {},
): RecurrenceInput {
  return {
    rrule: "FREQ=MONTHLY;BYMONTHDAY=31",
    dtstartLocal: "2026-01-31T09:00:00",
    timezone: NY,
    clampPolicy,
    ...extra,
  };
}

describe("monthly invalid dates", () => {
  it("skips months without day 31 by default", () => {
    const occurrences = listOccurrences(monthly31("skip"), 4);
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-31T09:00:00",
      "2026-03-31T09:00:00",
      "2026-05-31T09:00:00",
      "2026-07-31T09:00:00",
    ]);
  });

  it("clamps missing months to the last day when requested", () => {
    const occurrences = listOccurrences(monthly31("last-day"), 5);
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-31T09:00:00",
      "2026-02-28T09:00:00",
      "2026-03-31T09:00:00",
      "2026-04-30T09:00:00",
      "2026-05-31T09:00:00",
    ]);
    expect(occurrences.map((o) => o.instantIso)).toEqual([
      "2026-01-31T14:00:00.000Z",
      "2026-02-28T14:00:00.000Z",
      "2026-03-31T13:00:00.000Z",
      "2026-04-30T13:00:00.000Z",
      "2026-05-31T13:00:00.000Z",
    ]);
  });

  it("clamps only the missing month for day 30 (not a blanket -1)", () => {
    const occurrences = listOccurrences(
      {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=30",
        dtstartLocal: "2026-01-30T09:00:00",
        timezone: NY,
        clampPolicy: "last-day",
      },
      4,
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-30T09:00:00",
      "2026-02-28T09:00:00",
      "2026-03-30T09:00:00",
      "2026-04-30T09:00:00",
    ]);
  });

  it("handles every 6 months from Aug 31 with skip and last-day", () => {
    const base: RecurrenceInput = {
      rrule: "FREQ=MONTHLY;INTERVAL=6;BYMONTHDAY=31",
      dtstartLocal: "2026-08-31T09:00:00",
      timezone: NY,
    };
    expect(listOccurrences({ ...base, clampPolicy: "skip" }, 3).map((o) => o.local)).toEqual([
      "2026-08-31T09:00:00",
      "2027-08-31T09:00:00",
      "2028-08-31T09:00:00",
    ]);
    expect(
      listOccurrences({ ...base, clampPolicy: "last-day" }, 4).map((o) => o.local),
    ).toEqual([
      "2026-08-31T09:00:00",
      "2027-02-28T09:00:00",
      "2027-08-31T09:00:00",
      "2028-02-29T09:00:00",
    ]);
  });

  it("clamps a yearly Feb 29 series", () => {
    const occurrences = listOccurrences(
      {
        rrule: "FREQ=YEARLY",
        dtstartLocal: "2024-02-29T09:00:00",
        timezone: NY,
        clampPolicy: "last-day",
        count: 3,
      },
      3,
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2024-02-29T09:00:00",
      "2025-02-28T09:00:00",
      "2026-02-28T09:00:00",
    ]);
  });
});

describe("COUNT / UNTIL", () => {
  it("COUNT includes DTSTART and counts valid occurrences", () => {
    const occurrences = listOccurrences(
      monthly31("last-day", {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=31;COUNT=3",
      }),
      10,
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-31T09:00:00",
      "2026-02-28T09:00:00",
      "2026-03-31T09:00:00",
    ]);
  });

  it("COUNT includes DTSTART even when it does not match BYDAY", () => {
    const occurrences = listOccurrences(
      {
        // 2026-01-01 is a Thursday; the rule selects Mondays.
        rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=3",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      },
      10,
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-05T09:00:00",
      "2026-01-12T09:00:00",
    ]);
  });

  it("UNTIL is inclusive and uses a UTC instant", () => {
    const occurrences = listOccurrences(
      {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=31;UNTIL=20260331T235959Z",
        dtstartLocal: "2026-01-31T09:00:00",
        timezone: NY,
      },
      10,
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-31T09:00:00",
      "2026-03-31T09:00:00",
    ]);
  });

  it("UNTIL date is inclusive of the whole local day", () => {
    const occurrences = listOccurrences(
      monthly31("last-day", { untilDate: "2026-03-31" }),
      10,
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-31T09:00:00",
      "2026-02-28T09:00:00",
      "2026-03-31T09:00:00",
    ]);
  });

  it("COUNT and UNTIL are mutually exclusive", () => {
    expect(() =>
      listOccurrences(
        {
          rrule: "FREQ=DAILY;COUNT=3;UNTIL=20260110T000000Z",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: NY,
        },
        10,
      ),
    ).toThrow(/mutually exclusive/);

    expect(() =>
      listOccurrences(
        monthly31("skip", {
          count: 3,
          untilUtc: "2026-03-01T00:00:00.000Z",
        }),
        10,
      ),
    ).toThrow(/mutually exclusive/);
  });

  it("rejects UNTIL before DTSTART and bad counts", () => {
    expect(() =>
      listOccurrences(
        {
          rrule: "FREQ=DAILY;UNTIL=20260101T000000Z",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: NY,
        },
        1,
      ),
    ).toThrow(/before DTSTART/);
    expect(() =>
      listOccurrences(
        {
          rrule: "FREQ=DAILY;COUNT=0",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: NY,
        },
        1,
      ),
    ).toThrow(/COUNT/);
  });
});

describe("DST recurrence", () => {
  it("resolves a spring-forward gap while keeping the floating local", () => {
    const occurrences = listOccurrences(
      {
        rrule: "FREQ=DAILY;COUNT=3",
        dtstartLocal: "2026-03-07T02:30:00",
        timezone: NY,
      },
      3,
    );
    expect(occurrences[0]?.local).toBe("2026-03-07T02:30:00");
    expect(occurrences[0]?.instantIso).toBe("2026-03-07T07:30:00.000Z");
    expect(occurrences[1]?.local).toBe("2026-03-08T02:30:00");
    expect(occurrences[1]?.wall).toBe("2026-03-08T03:30:00");
    expect(occurrences[1]?.instantIso).toBe("2026-03-08T07:30:00.000Z");
    expect(occurrences[2]?.instantIso).toBe("2026-03-09T06:30:00.000Z");
  });

  it("uses the first fold for a fall-back recurrence", () => {
    const occurrences = listOccurrences(
      {
        rrule: "FREQ=DAILY;COUNT=2",
        dtstartLocal: "2026-10-31T01:30:00",
        timezone: NY,
      },
      2,
    );
    expect(occurrences[0]?.instantIso).toBe("2026-10-31T05:30:00.000Z");
    expect(occurrences[1]?.local).toBe("2026-11-01T01:30:00");
    expect(occurrences[1]?.instantIso).toBe("2026-11-01T05:30:00.000Z");
  });

  it("all-day recurrence resolves each date with reminder_time_local", () => {
    const occurrences = listOccurrences(
      {
        rrule: "FREQ=DAILY;COUNT=2",
        dtstartLocal: "2026-03-07",
        timezone: NY,
        allDay: true,
        reminderTimeLocal: "02:30:00",
      },
      2,
    );
    expect(occurrences.map((o) => o.occurrenceKey)).toEqual([
      "2026-03-07",
      "2026-03-08",
    ]);
    expect(occurrences[0]?.instantIso).toBe("2026-03-07T07:30:00.000Z");
    expect(occurrences[1]?.wall).toBe("2026-03-08T03:30:00");
    expect(occurrences[1]?.instantIso).toBe("2026-03-08T07:30:00.000Z");
  });
});

describe("schedule vs completion anchors", () => {
  it("completion anchor is max(completed_at, occurrence)", () => {
    const occurrence = "2026-01-31T14:00:00.000Z";
    expect(
      toUtcIso(completionAnchor("2026-01-30T12:00:00.000Z", occurrence)),
    ).toBe(occurrence);
    expect(
      toUtcIso(completionAnchor("2026-02-02T12:00:00.000Z", occurrence)),
    ).toBe("2026-02-02T12:00:00.000Z");
  });

  it("schedule mode advances from the scheduled occurrence", () => {
    const first = listOccurrences(monthly31("last-day"), 1)[0];
    expect(first).toBeDefined();
    const next = nextScheduledOccurrence(monthly31("last-day"), first!.instantIso);
    expect(next?.local).toBe("2026-02-28T09:00:00");
    expect(next?.instantIso).toBe("2026-02-28T14:00:00.000Z");
  });

  it("schedule mode anchors an overdue completion on the completion instant", () => {
    const daily: RecurrenceInput = {
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
    };
    // Completing Monday's overdue occurrence on Thursday afternoon moves to
    // Friday 09:00, not to the Tuesday boundary the grid already passed.
    expect(
      nextOccurrenceForMode(daily, {
        mode: "schedule",
        occurrenceInstant: "2026-11-02T09:00:00.000Z",
        completedAt: "2026-11-05T10:00:00.000Z",
      })?.instantIso,
    ).toBe("2026-11-06T09:00:00.000Z");

    // Completing before the scheduled instant still anchors on the occurrence
    // itself, so an early completion does not drift the grid backwards.
    expect(
      nextOccurrenceForMode(daily, {
        mode: "schedule",
        occurrenceInstant: "2026-11-02T09:00:00.000Z",
        completedAt: "2026-11-02T08:00:00.000Z",
      })?.instantIso,
    ).toBe("2026-11-03T09:00:00.000Z");

    const weekly: RecurrenceInput = {
      rrule: "FREQ=WEEKLY;BYDAY=TH",
      dtstartLocal: "2026-11-05T09:00:00",
      timezone: "UTC",
    };
    // 2026-11-05 is a Thursday; completing it the following Monday keeps the
    // next Thursday on the same RRULE grid.
    expect(
      nextOccurrenceForMode(weekly, {
        mode: "schedule",
        occurrenceInstant: "2026-11-05T09:00:00.000Z",
        completedAt: "2026-11-09T10:00:00.000Z",
      })?.instantIso,
    ).toBe("2026-11-12T09:00:00.000Z");
  });

  it("completion mode advances from an early completion anchor", () => {
    const first = listOccurrences(monthly31("last-day"), 1)[0]!;
    const next = nextCompletionOccurrence(
      monthly31("last-day"),
      first.instantIso,
      "2026-01-30T12:00:00.000Z",
    );
    expect(next?.local).toBe("2026-02-28T09:00:00");
  });

  it("completion mode advances from a late completion anchor", () => {
    const first = listOccurrences(monthly31("last-day"), 1)[0]!;
    const next = nextCompletionOccurrence(
      monthly31("last-day"),
      first.instantIso,
      "2026-02-02T12:00:00.000Z",
    );
    expect(next?.local).toBe("2026-02-28T09:00:00");
  });

  it("completion mode can skip several boundaries when very late", () => {
    const first = listOccurrences(monthly31("last-day"), 1)[0]!;
    const next = nextCompletionOccurrence(
      monthly31("last-day"),
      first.instantIso,
      "2026-03-15T12:00:00.000Z",
    );
    expect(next?.local).toBe("2026-03-31T09:00:00");
  });

  it("skip policy still skips February after an early completion", () => {
    const first = listOccurrences(monthly31("skip"), 1)[0]!;
    const next = nextCompletionOccurrence(
      monthly31("skip"),
      first.instantIso,
      "2026-02-02T12:00:00.000Z",
    );
    expect(next?.local).toBe("2026-03-31T09:00:00");
  });

  it("mode dispatcher validates completion parameters", () => {
    const first = listOccurrences(monthly31("last-day"), 1)[0]!;
    expect(() =>
      nextOccurrenceForMode(monthly31("last-day"), {
        mode: "completion",
        occurrenceInstant: first.instantIso,
      }),
    ).toThrow(/completedAt/);
    expect(
      nextOccurrenceForMode(monthly31("last-day"), {
        mode: "schedule",
        occurrenceInstant: first.instantIso,
      })?.local,
    ).toBe("2026-02-28T09:00:00");
  });
});

describe("generation options and validation", () => {
  it("filters strictly after an instant and respects limit", () => {
    const all = listOccurrences(monthly31("last-day"), 3);
    const after = generateOccurrences(monthly31("last-day"), {
      after: all[0]!.instantIso,
      limit: 2,
    });
    expect(after.map((o) => o.local)).toEqual([
      "2026-02-28T09:00:00",
      "2026-03-31T09:00:00",
    ]);
    expect(
      nextOccurrenceAfter(monthly31("last-day"), all[2]!.instantIso)?.local,
    ).toBe("2026-04-30T09:00:00");
  });

  it("finds the next occurrence of a long-running daily series", () => {
    const daily: RecurrenceInput = {
      rrule: "FREQ=DAILY",
      dtstartLocal: "2020-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(
      nextOccurrenceAfter(daily, "2026-06-01T12:00:00.000Z")?.local,
    ).toBe("2026-06-02T09:00:00");
    expect(
      nextOccurrenceAfter(daily, "2019-12-01T00:00:00.000Z")?.local,
    ).toBe("2020-01-01T09:00:00");
  });

  it("validates recurrence definitions", () => {
    expect(() => assertValidRecurrence(monthly31())).not.toThrow();
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=DAILY;TZID=America/New_York",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      }),
    ).toThrow(/TZID/);
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: "Not/AZone",
      }),
    ).toThrow(/timezone/);
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=DAILY;INTERVAL=0",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      }),
    ).toThrow(/INTERVAL/);
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=DAILY;INTERVAL=1.5",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      }),
    ).toThrow(/INTERVAL/);
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=SECONDLY;COUNT=2",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      }),
    ).toThrow(/SECONDLY/);
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=MINUTELY;COUNT=2",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      }),
    ).toThrow(/MINUTELY/);
  });

  it("bounds inline COUNT to the column limit", () => {
    const rule = (count: string): RecurrenceInput => ({
      rrule: `FREQ=DAILY;COUNT=${count}`,
      dtstartLocal: "2026-11-20T09:00:00",
      timezone: NY,
    });
    expect(() => assertValidRecurrence(rule("100000"))).not.toThrow();
    expect(() => assertValidRecurrence(rule("100001"))).toThrow(/COUNT/);
    expect(() => assertValidRecurrence(rule("999999999999999"))).toThrow(
      /COUNT/,
    );
  });

  it("rejects recurrence parts the parser tolerates but cannot schedule", () => {
    const rule = (rrule: string): RecurrenceInput => ({
      rrule,
      dtstartLocal: "2026-11-20T09:00:00",
      timezone: NY,
    });
    for (const rrule of [
      "FREQ=WEEKLY;BYDAY=XX",
      "FREQ=WEEKLY;BYDAY=MO,XX",
      "FREQ=MONTHLY;BYDAY=1XX",
      "FREQ=WEEKLY;BYDAY=0MO",
      "FREQ=WEEKLY;BYDAY=54MO",
    ]) {
      expect(() => assertValidRecurrence(rule(rrule)), rrule).toThrow(/BYDAY/);
    }
    expect(() =>
      assertValidRecurrence(rule("FREQ=MONTHLY;BYMONTHDAY=0")),
    ).toThrow(/BYMONTHDAY/);
    expect(() =>
      assertValidRecurrence(rule("FREQ=YEARLY;BYMONTH=13")),
    ).toThrow(/BYMONTH/);
    expect(() =>
      assertValidRecurrence(rule("FREQ=WEEKLY;BYHOUR=24")),
    ).toThrow(/BYHOUR/);
    expect(() =>
      assertValidRecurrence(rule("FREQ=WEEKLY;WKST=XX")),
    ).toThrow(/WKST/);

    // Ordinals and weekday lists that RRULE actually defines stay valid.
    expect(() =>
      assertValidRecurrence(rule("FREQ=MONTHLY;BYDAY=1MO,-1SU")),
    ).not.toThrow();
    expect(() =>
      assertValidRecurrence(rule("FREQ=WEEKLY;BYDAY=MO,WE,FR")),
    ).not.toThrow();
  });

  it("generates inline WKST=MO/SU like the wkst parameter", () => {
    // 2026-01-04 is a Sunday. With INTERVAL=2;BYDAY=MO,SU the week start
    // decides whether the Sunday and the following Monday share a week,
    // so MO and SU must produce different series crossing that boundary.
    const byWkst = new Map<string, string[]>();
    for (const wkst of ["MO", "SU"]) {
      const inline = generateOccurrences(
        {
          rrule: `FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=${wkst}`,
          dtstartLocal: "2026-01-04T09:00:00",
          timezone: NY,
        },
        { limit: 8 },
      );
      const param = generateOccurrences(
        {
          rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU",
          dtstartLocal: "2026-01-04T09:00:00",
          timezone: NY,
          wkst,
        },
        { limit: 8 },
      );
      expect(inline.map((o) => o.local)).toEqual(param.map((o) => o.local));
      expect(inline.map((o) => o.index)).toEqual(param.map((o) => o.index));
      expect(inline.map((o) => o.instantIso)).toEqual(
        param.map((o) => o.instantIso),
      );
      byWkst.set(wkst, inline.map((o) => o.local));
    }
    expect(byWkst.get("MO")).not.toEqual(byWkst.get("SU"));
    // Inline WKST imported verbatim from ICS must validate without the
    // wkst parameter as well.
    expect(() =>
      assertValidRecurrence({
        rrule: "FREQ=WEEKLY;BYDAY=MO;WKST=MO",
        dtstartLocal: "2026-01-04T09:00:00",
        timezone: NY,
      }),
    ).not.toThrow();
  });

  it("rejects inline WKST=9 and an invalid wkst parameter", () => {
    const rule = (rrule: string): RecurrenceInput => ({
      rrule,
      dtstartLocal: "2026-01-04T09:00:00",
      timezone: NY,
    });
    expect(() => assertValidRecurrence(rule("FREQ=WEEKLY;WKST=9"))).toThrow(
      /WKST/,
    );
    expect(() =>
      generateOccurrences(rule("FREQ=WEEKLY;WKST=9"), { limit: 2 }),
    ).toThrow(/WKST/);
    expect(() =>
      generateOccurrences(
        { ...rule("FREQ=WEEKLY"), wkst: "9" },
        { limit: 2 },
      ),
    ).toThrow(/WKST/);
  });

  it("returns the first occurrence for a huge COUNT when only limit=1 is needed", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY;COUNT=100001",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: NY,
      },
      { limit: 1 },
    );
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]?.local).toBe("2026-01-01T09:00:00");
    // The speed guard against an unbounded COUNT walk lives in
    // scripts/bench-recurrence.mjs.
  });

  it("resolving the fold directly confirms first-occurrence semantics", () => {
    const r = resolveWallTime("2026-11-01T01:30:00", NY);
    expect(r.instantIso).toBe("2026-11-01T05:30:00.000Z");
    expect(r.zoned.offset).toBe("-04:00");
  });
});

// Regression (case #93): for non-stepped COUNT-terminated sparse rules the
// first collect generates baseLimit matched dates ignoring COUNT. When
// COUNT (< limit) was already satisfied within them, the undershoot retry
// used to recollect at maxScan=20000 anyway (100-900ms instead of ~10ms),
// which could never yield more than the COUNT occurrences already found.
describe("COUNT-satisfied undershoot retry exclusion", () => {
  const sparseWeekly: RecurrenceInput = {
    rrule:
      "FREQ=WEEKLY;BYMONTHDAY=15;BYDAY=TH,SU,MO;BYHOUR=12;WKST=SU;COUNT=11",
    dtstartLocal: "2026-04-08T01:30:00",
    timezone: "Pacific/Apia",
  };

  it("limit above COUNT returns the exact COUNT occurrences without the maxScan recollect", () => {
    const atCount = generateOccurrences(sparseWeekly, { limit: 11 });
    const occurrences = generateOccurrences(sparseWeekly, { limit: 61 });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-04-08T01:30:00",
      "2026-06-15T12:30:00",
      "2026-10-15T12:30:00",
      "2026-11-15T12:30:00",
      "2027-02-15T12:30:00",
      "2027-03-15T12:30:00",
      "2027-04-15T12:30:00",
      "2027-07-15T12:30:00",
      "2027-08-15T12:30:00",
      "2027-11-15T12:30:00",
      "2028-05-15T12:30:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    // Byte-identical to the limit=COUNT result.
    const tuple = (list: typeof occurrences) =>
      list.map((o) => [o.index, o.local, o.wall, o.instantIso, o.occurrenceKey]);
    expect(tuple(occurrences)).toEqual(tuple(atCount));
    // The speed guard against the maxScan recollect lives in
    // scripts/bench-recurrence.mjs.
  }, 5_000);

  it("still retries when COUNT is not reached at baseLimit (after undershoot)", () => {
    // The estimate assumes ~5 matches per weekly period, but BYDAY expands
    // to 7/week, so the first collect ends (~84 weeks of matches, valid
    // count ~591 < COUNT=1000) before the anchor and finds nothing after
    // it. The maxScan retry must still run and find the anchor-crossing
    // occurrences; indexes count DTSTART plus the 728 preceding noons.
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYHOUR=12;COUNT=1000",
        dtstartLocal: "2026-01-05T09:00:00",
        timezone: "UTC",
      },
      { after: "2028-01-03T09:00:00.000Z", limit: 5 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2028-01-03T12:00:00",
      "2028-01-04T12:00:00",
      "2028-01-05T12:00:00",
      "2028-01-06T12:00:00",
      "2028-01-07T12:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([729, 730, 731, 732, 733]);
  }, 5_000);

  it("does not retry the after-undershoot when COUNT ended before the anchor", () => {
    // Same undershooting shape, but COUNT=10 is consumed by candidates at
    // or before the anchor: the series has ended, so no retry may run and
    // the result stays empty.
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYHOUR=12;COUNT=10",
        dtstartLocal: "2026-01-05T09:00:00",
        timezone: "UTC",
      },
      { after: "2028-01-03T09:00:00.000Z", limit: 5 },
    );
    expect(occurrences).toEqual([]);
  }, 5_000);

describe("recurrence parser/seek edge regressions", () => {
  it("keeps YEARLY BYMONTHDAY cadence across chunked restarts", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=YEARLY;BYMONTHDAY=15",
      dtstartLocal: "2026-01-15T09:00:00",
      timezone: "UTC",
    };
    const prefix = generateOccurrences(input, { limit: 3 });
    expect(prefix.map((o) => o.local)).toEqual([
      "2026-01-15T09:00:00",
      "2026-02-15T09:00:00",
      "2026-03-15T09:00:00",
    ]);
    const after = generateOccurrences(input, {
      after: "2050-01-01T00:00:00.000Z",
      limit: 3,
    });
    expect(after.map((o) => [o.index, o.local])).toEqual([
      [288, "2050-01-15T09:00:00"],
      [289, "2050-02-15T09:00:00"],
      [290, "2050-03-15T09:00:00"],
    ]);
  });

  it("keeps WEEKLY BYMONTHDAY without BYDAY exact", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=WEEKLY;BYMONTHDAY=1",
      dtstartLocal: "2026-10-15T00:30:00",
      timezone: "UTC",
    };
    const after = generateOccurrences(input, {
      after: "2026-12-01T00:00:00.000Z",
      limit: 3,
    });
    expect(after.map((o) => [o.index, o.local])).toEqual([
      [2, "2026-12-01T00:30:00"],
      [3, "2027-01-01T00:30:00"],
      [4, "2027-02-01T00:30:00"],
    ]);
  });

  it("keeps local UNTIL valid occurrences after an unsorted BYHOUR candidate", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYHOUR=17,9;UNTIL=20260102T100000",
      dtstartLocal: "2026-01-01T00:00:00",
      timezone: "UTC",
    };
    const result = generateOccurrences(input, { limit: 20 });
    expect(result.map((o) => o.local)).toContain("2026-01-02T09:00:00");
    for (const occurrence of result) {
      expect(occurrence.local <= "2026-01-02T10:00:00").toBe(true);
    }
  });

  it("keeps HOURLY duplicate expansion window results equal to filtered prefix", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY;BYHOUR=0,12;BYMINUTE=0,0;BYSECOND=0,30",
      dtstartLocal: "2026-01-01T00:00:00",
      timezone: "UTC",
    };
    const plain = generateOccurrences(input, { limit: 6 });
    const bounded = generateOccurrences(input, {
      limit: 6,
      upTo: "2026-01-01T01:00:00.000Z",
    });
    expect(bounded).toEqual(
      plain.filter((o) => o.instantIso <= "2026-01-01T01:00:00.000Z"),
    );
    expect(new Set(plain.map((o) => o.instantIso)).size).toBe(plain.length);
  });

  it("preserves years 0000-0099 in recurrence carriers", () => {
    const out = generateOccurrences(
      {
        rrule: "FREQ=DAILY",
        dtstartLocal: "0099-01-01T09:00:00",
        timezone: "UTC",
      },
      { limit: 1 },
    );
    expect(out[0]?.local).toBe("0099-01-01T09:00:00");
  });
});
});

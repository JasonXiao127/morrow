import { describe, expect, it } from "vitest";
import {
  generateOccurrences,
  nextOccurrenceAfter,
  type RecurrenceInput,
} from "../src/index.js";

// Regression tests for the unreachable-filter generation hang: stepped
// periods whose BY* filters never pass used to walk the rrule iterator
// toward year 9999 (effectively forever for HOURLY parity mismatches).
// The speed/hang guards for these shapes live in scripts/bench-recurrence.mjs;
// these correctness tests rely on Vitest's default timeout as a hang guard.
describe("unreachable recurrence filters terminate promptly", () => {
  it("HOURLY INTERVAL=2 BYHOUR=1,3 COUNT=5 returns only DTSTART", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1,3",
        dtstartLocal: "2026-01-01T00:00:00",
        timezone: "UTC",
        count: 5,
      },
      { limit: 5 },
    );
    expect(occurrences.map((o) => o.local)).toEqual(["2026-01-01T00:00:00"]);
    expect(occurrences.map((o) => o.index)).toEqual([0]);
  });

  it("HOURLY unreachable with scheduler-shaped after/upTo/limit returns promptly", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1,3",
      dtstartLocal: "2026-01-01T00:00:00",
      timezone: "UTC",
      count: 5,
    };
    const inWindow = generateOccurrences(input, {
      after: "2025-12-31T23:00:00.000Z",
      upTo: "2026-01-03T00:00:00.000Z",
      limit: 500,
    });
    expect(inWindow.map((o) => o.local)).toEqual(["2026-01-01T00:00:00"]);

    const pastSeries = generateOccurrences(input, {
      after: "2026-01-02T00:00:00.000Z",
      upTo: "2026-01-03T00:00:00.000Z",
      limit: 500,
    });
    expect(pastSeries).toEqual([]);
  });

  it("DAILY BYMONTH=2 BYMONTHDAY=31 COUNT=5 returns only DTSTART", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31",
        dtstartLocal: "2026-01-01T00:00:00",
        timezone: "UTC",
        count: 5,
      },
      { limit: 5 },
    );
    expect(occurrences.map((o) => o.local)).toEqual(["2026-01-01T00:00:00"]);
    expect(occurrences.map((o) => o.index)).toEqual([0]);
  });

  it("MONTHLY BYMONTH=2 BYMONTHDAY=31 returns only DTSTART", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=31",
        dtstartLocal: "2026-01-31T09:00:00",
        timezone: "UTC",
        count: 5,
      },
      { limit: 5 },
    );
    expect(occurrences.map((o) => o.local)).toEqual(["2026-01-31T09:00:00"]);
  });

  it("reachable sparse HOURLY INTERVAL=2 BYHOUR=0,2 COUNT=3 still matches", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=0,2",
        dtstartLocal: "2026-01-01T00:00:00",
        timezone: "UTC",
        count: 3,
      },
      { limit: 3 },
    );
    // DTSTART counts toward COUNT; the other stepped even hours on Jan 1
    // are filtered by BYHOUR, so the third occurrence is Jan 2 00:00.
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T00:00:00",
      "2026-01-01T02:00:00",
      "2026-01-02T00:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 2]);
  });

  it("reachable sparse DAILY Feb 29 manual filter still matches", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29",
        dtstartLocal: "2023-01-01T09:00:00",
        timezone: "UTC",
        count: 2,
      },
      { limit: 2 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2023-01-01T09:00:00",
      "2024-02-29T09:00:00",
    ]);
  });

  it("HOURLY BYHOUR expansion hours still match within the day", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;BYHOUR=9,17",
        dtstartLocal: "2026-01-01T00:00:00",
        timezone: "UTC",
        count: 3,
      },
      { limit: 3 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T00:00:00",
      "2026-01-01T09:00:00",
      "2026-01-01T17:00:00",
    ]);
  });

  it("DAILY Feb 29 with a local UNTIL derived stop still matches", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;UNTIL=20240301T000000",
        dtstartLocal: "2023-03-01T09:00:00",
        timezone: "UTC",
      },
      { limit: 10 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2023-03-01T09:00:00",
      "2024-02-29T09:00:00",
    ]);
  });

  it("HOURLY BYYEARDAY=366 with BYMONTH=2 returns only DTSTART promptly", () => {
    // Leap-aware BYYEARDAY x BYMONTH proof: day 366 is Dec 31 in leap
    // years only, never in February. Without the proof this is the
    // no-proof unreachable family that previously scanned to the
    // stepped-period cap.
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;BYYEARDAY=366;BYMONTH=2;BYHOUR=9",
        dtstartLocal: "2026-01-01T09:00:00",
        timezone: "UTC",
      },
      { limit: 2 },
    );
    expect(occurrences.map((o) => o.local)).toEqual(["2026-01-01T09:00:00"]);
    expect(occurrences.map((o) => o.index)).toEqual([0]);
  });

  it("HOURLY sparse alignment with no match before year 9999 returns only DTSTART promptly", () => {
    // INTERVAL=999 steps past year 9999 before any Feb-29-Sunday 09:00
    // alignment; generation must end at the representable domain
    // (as the rrule iterator does) instead of resolving a 5-digit year.
    const occurrences = generateOccurrences(
      {
        rrule:
          "FREQ=HOURLY;INTERVAL=999;BYMONTH=2;BYMONTHDAY=29;BYDAY=SU;BYHOUR=9",
        dtstartLocal: "2026-01-06T09:00:00",
        timezone: "UTC",
      },
      { limit: 2 },
    );
    expect(occurrences.map((o) => o.local)).toEqual(["2026-01-06T09:00:00"]);
  });

  it("HOURLY BYSETPOS selecting nothing from the period returns only DTSTART promptly", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;BYMINUTE=0,30;BYSETPOS=5;BYMONTH=1",
        dtstartLocal: "2026-01-01T08:00:00",
        timezone: "UTC",
      },
      { limit: 3 },
    );
    expect(occurrences.map((o) => o.local)).toEqual(["2026-01-01T08:00:00"]);
    expect(occurrences.map((o) => o.index)).toEqual([0]);
  });
});

// Regression tests for the stepped-period cap falsely ending sparse but
// reachable series (the transformed DAILY/HOURLY path capped scanned
// periods at min(200_000, max(20_000, limit*1000)) with no floating stop,
// and the undershoot retry reused the same ceiling).
describe("sparse stepped series beyond the old period cap (repro053)", () => {
  const repro053: RecurrenceInput = {
    rrule: "FREQ=HOURLY;BYMONTH=2;BYMONTHDAY=29;BYDAY=SU;BYHOUR=9",
    dtstartLocal: "2032-03-01T09:00:00",
    timezone: "UTC",
  };

  it("repro053 generateOccurrences(limit=2) reaches 2060-02-29", () => {
    // The second match is ~245,280 hourly steps after DTSTART (28 years
    // to the next Sunday Feb 29), beyond the old 200k cap.
    const occurrences = generateOccurrences(repro053, { limit: 2 });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2032-03-01T09:00:00",
      "2060-02-29T09:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([0, 1]);
  });

  it("repro053 nextOccurrenceAfter returns 2060-02-29, not null", () => {
    const occurrence = nextOccurrenceAfter(
      repro053,
      "2032-03-02T00:00:00.000Z",
    );
    expect(occurrence?.local).toBe("2060-02-29T09:00:00");
    expect(occurrence?.instantIso).toBe("2060-02-29T09:00:00.000Z");
    expect(occurrence?.index).toBe(1);
  });
});

// NIT-1 pinning test: the transformed HOURLY path deliberately deviates
// from raw rrule for BYHOUR + negative BYSETPOS when DTSTART's hour is
// outside BYHOUR. Raw rrule yields a spurious 2026-01-01T19:00:00 first
// (outside BYHOUR, not minute-aligned); the transformed path applies
// BYSETPOS per stepped hour (RFC 5545) and yields 09:30, 17:30, ...
describe("HOURLY BYHOUR with BYSETPOS", () => {
  it("negative BYSETPOS selects per stepped hour (deliberate deviation from raw rrule)", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;BYMINUTE=0,30;BYHOUR=9,17;BYSETPOS=-1",
        dtstartLocal: "2026-01-01T08:00:00",
        timezone: "UTC",
      },
      { limit: 4 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T08:00:00",
      "2026-01-01T09:30:00",
      "2026-01-01T17:30:00",
      "2026-01-02T09:30:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 2, 3]);
  });

  it("positive BYSETPOS behaviour is unchanged from the raw rule", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY;BYMINUTE=0,30;BYHOUR=9,17;BYSETPOS=1",
        dtstartLocal: "2026-01-01T08:00:00",
        timezone: "UTC",
      },
      { limit: 4 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T08:00:00",
      "2026-01-01T09:00:00",
      "2026-01-01T17:00:00",
      "2026-01-02T09:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 2, 3]);
  });
});

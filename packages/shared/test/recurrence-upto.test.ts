import { describe, expect, it } from "vitest";
import { generateOccurrences, type RecurrenceInput } from "../src/index.js";

const NY = "America/New_York";

function daily(extra: Partial<RecurrenceInput> = {}): RecurrenceInput {
  return {
    rrule: "FREQ=DAILY",
    dtstartLocal: "2026-01-01T09:00:00",
    timezone: NY,
    ...extra,
  };
}

describe("generateOccurrences upTo", () => {
  it("includes an occurrence exactly at upTo and stops at the window end", () => {
    // 09:00 EST is 14:00Z in January.
    const occurrences = generateOccurrences(daily(), {
      limit: 500,
      upTo: "2026-01-03T14:00:00.000Z",
    });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-02T09:00:00",
      "2026-01-03T09:00:00",
    ]);

    const beforeBoundary = generateOccurrences(daily(), {
      limit: 500,
      upTo: "2026-01-03T13:59:59.999Z",
    });
    expect(beforeBoundary.map((o) => o.local)).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-02T09:00:00",
    ]);
  });

  it("accepts a Date upTo and still honors limit below the window size", () => {
    const occurrences = generateOccurrences(daily(), {
      limit: 2,
      upTo: new Date("2026-01-10T14:00:00.000Z"),
    });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-02T09:00:00",
    ]);
  });

  it("combines with after as an interior window and preserves indexes", () => {
    const occurrences = generateOccurrences(daily(), {
      after: "2026-01-02T14:00:00.000Z",
      upTo: "2026-01-04T14:00:00.000Z",
      limit: 500,
    });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-03T09:00:00",
      "2026-01-04T09:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([2, 3]);
  });

  it("returns nothing for an empty or pre-start window", () => {
    expect(
      generateOccurrences(daily(), {
        after: "2026-01-05T14:00:00.000Z",
        upTo: "2026-01-05T14:00:00.000Z",
      }),
    ).toEqual([]);
    expect(
      generateOccurrences(daily(), {
        after: "2026-01-05T14:00:00.000Z",
        upTo: "2026-01-04T14:00:00.000Z",
      }),
    ).toEqual([]);
    expect(
      generateOccurrences(
        daily({ dtstartLocal: "2026-01-10T09:00:00" }),
        { upTo: "2026-01-01T14:00:00.000Z" },
      ),
    ).toEqual([]);
  });

  it("preserves COUNT inside and beyond the window", () => {
    const counted = daily({ count: 3 });
    expect(
      generateOccurrences(counted, { upTo: "2026-01-10T14:00:00.000Z" }).map(
        (o) => o.local,
      ),
    ).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-02T09:00:00",
      "2026-01-03T09:00:00",
    ]);
    expect(
      generateOccurrences(counted, { upTo: "2026-01-02T14:00:00.000Z" }).map(
        (o) => o.local,
      ),
    ).toEqual(["2026-01-01T09:00:00", "2026-01-02T09:00:00"]);
    // COUNT is consumed before `after`, so only the third occurrence remains.
    expect(
      generateOccurrences(counted, {
        after: "2026-01-02T14:00:00.000Z",
        upTo: "2026-01-10T14:00:00.000Z",
      }).map((o) => o.local),
    ).toEqual(["2026-01-03T09:00:00"]);
  });

  it("preserves UNTIL when the window extends past it", () => {
    const occurrences = generateOccurrences(
      daily({ rrule: "FREQ=DAILY;UNTIL=20260103T140000Z" }),
      { upTo: "2026-01-10T14:00:00.000Z" },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-02T09:00:00",
      "2026-01-03T09:00:00",
    ]);
  });

  it("keeps the clamped last-day occurrence at the window edge (monthly 31)", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=31",
        dtstartLocal: "2026-01-31T09:00:00",
        timezone: NY,
        clampPolicy: "last-day",
      },
      // Feb 28 09:00 EST, exactly the clamped occurrence.
      { upTo: "2026-02-28T14:00:00.000Z", limit: 500 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-31T09:00:00",
      "2026-02-28T09:00:00",
    ]);

    const skipped = generateOccurrences(
      {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=31",
        dtstartLocal: "2026-01-31T09:00:00",
        timezone: NY,
        clampPolicy: "skip",
      },
      { upTo: "2026-02-28T14:00:00.000Z", limit: 500 },
    );
    expect(skipped.map((o) => o.local)).toEqual(["2026-01-31T09:00:00"]);
  });

  it("keeps a yearly Feb 29 clamp at the window edge", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=YEARLY",
        dtstartLocal: "2024-02-29T09:00:00",
        timezone: NY,
        clampPolicy: "last-day",
      },
      { upTo: "2025-02-28T14:00:00.000Z", limit: 500 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2024-02-29T09:00:00",
      "2025-02-28T09:00:00",
    ]);
  });

  it("bounds a DST-gap occurrence by its resolved instant", () => {
    // 2026-03-08 02:30 does not exist in New York; it resolves to 03:30 EDT,
    // i.e. 07:30Z. An upTo at exactly that instant includes it; the next
    // day's occurrence (2026-03-09T06:30Z) is outside the window.
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-03-07T02:30:00",
      timezone: NY,
    };
    const occurrences = generateOccurrences(input, {
      upTo: "2026-03-08T07:30:00.000Z",
      limit: 500,
    });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-03-07T02:30:00",
      "2026-03-08T02:30:00",
    ]);
    expect(occurrences[1]!.wall).toBe("2026-03-08T03:30:00");
    expect(occurrences[1]!.instantIso).toBe("2026-03-08T07:30:00.000Z");
  });

  it("bounds all-day occurrences by their reminder instant", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-01-01",
        timezone: NY,
        allDay: true,
        reminderTimeLocal: "09:00",
      },
      { upTo: "2026-01-02T14:00:00.000Z", limit: 500 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01",
      "2026-01-02",
    ]);
    expect(occurrences.map((o) => o.occurrenceKey)).toEqual([
      "2026-01-01",
      "2026-01-02",
    ]);
  });

  it("is unchanged when upTo is omitted", () => {
    const occurrences = generateOccurrences(daily(), { limit: 3 });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-01-01T09:00:00",
      "2026-01-02T09:00:00",
      "2026-01-03T09:00:00",
    ]);
  });

  // Pacific/Apia skipped 2011-12-30 entirely (UTC-10 -> UTC+14). Floating
  // times on the skipped day resolve +24h, so instants rise through
  // 2011-12-31T09:00Z and then DROP back at the first real 2011-12-31 local
  // times. Instant-based cutoffs must therefore filter, not break early.
  it("collects post-dateline-jump hourly occurrences at or before upTo (Apia)", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=HOURLY",
        dtstartLocal: "2011-12-29T20:00:00",
        timezone: "Pacific/Apia",
      },
      { limit: 500, upTo: "2011-12-30T15:00:00.000Z" },
    );
    // idx0-9 (Dec 29 evening + skipped Dec 30 00:00-05:00 shifted to
    // Dec 31 00:00-05:00 +14:00) and idx28-33 (real Dec 31 00:00-05:00)
    // are <= upTo; idx10-27 (skipped Dec 30 06:00-23:00) and idx34+
    // are past it. Filtering idx0-33 by instant<=upTo yields 16.
    expect(occurrences).toHaveLength(16);
    expect(occurrences.map((o) => o.index)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 28, 29, 30, 31, 32, 33,
    ]);
    expect(occurrences.map((o) => o.local)).toEqual([
      "2011-12-29T20:00:00",
      "2011-12-29T21:00:00",
      "2011-12-29T22:00:00",
      "2011-12-29T23:00:00",
      "2011-12-30T00:00:00",
      "2011-12-30T01:00:00",
      "2011-12-30T02:00:00",
      "2011-12-30T03:00:00",
      "2011-12-30T04:00:00",
      "2011-12-30T05:00:00",
      "2011-12-31T00:00:00",
      "2011-12-31T01:00:00",
      "2011-12-31T02:00:00",
      "2011-12-31T03:00:00",
      "2011-12-31T04:00:00",
      "2011-12-31T05:00:00",
    ]);
    const postJump = occurrences.slice(10);
    expect(postJump.map((o) => o.instantIso)).toEqual([
      "2011-12-30T10:00:00.000Z",
      "2011-12-30T11:00:00.000Z",
      "2011-12-30T12:00:00.000Z",
      "2011-12-30T13:00:00.000Z",
      "2011-12-30T14:00:00.000Z",
      "2011-12-30T15:00:00.000Z",
    ]);
  });

  it("collects post-dateline-jump BYHOUR occurrences at or before upTo (Apia)", () => {
    // 19:00Z is exactly idx2 (skipped Dec 30 09:00 -> Dec 31 09:00 +14:00)
    // and idx4 (real Dec 31 09:00). idx3 (skipped Dec 30 17:00 ->
    // Dec 31 17:00 +14:00 -> 2011-12-31T03:00Z) and idx5 are past upTo,
    // so a break at idx3 would lose idx4.
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY;BYHOUR=9,17",
        dtstartLocal: "2011-12-29T09:00:00",
        timezone: "Pacific/Apia",
      },
      { limit: 500, upTo: "2011-12-30T19:00:00.000Z" },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2011-12-29T09:00:00",
      "2011-12-29T17:00:00",
      "2011-12-30T09:00:00",
      "2011-12-31T09:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 2, 4]);
    expect(occurrences.map((o) => o.instantIso)).toEqual([
      "2011-12-29T19:00:00.000Z",
      "2011-12-30T03:00:00.000Z",
      "2011-12-30T19:00:00.000Z",
      "2011-12-30T19:00:00.000Z",
    ]);
  });

  it("does not stop a UTC UNTIL at the dateline instant peak (Apia)", () => {
    // Same instants as the BYHOUR upTo case, but bounded by UNTIL=19:00Z
    // instead of the window. Occurrences past UNTIL are not part of the
    // valid set and do not consume an index, so idx4 above is the 4th
    // valid occurrence (index 3) here.
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY;BYHOUR=9,17;UNTIL=20111230T190000Z",
        dtstartLocal: "2011-12-29T09:00:00",
        timezone: "Pacific/Apia",
      },
      { limit: 500 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2011-12-29T09:00:00",
      "2011-12-29T17:00:00",
      "2011-12-30T09:00:00",
      "2011-12-31T09:00:00",
    ]);
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 2, 3]);
    expect(occurrences.map((o) => o.instantIso)).toEqual([
      "2011-12-29T19:00:00.000Z",
      "2011-12-30T03:00:00.000Z",
      "2011-12-30T19:00:00.000Z",
      "2011-12-30T19:00:00.000Z",
    ]);
  });
});

// A nonexistent wall time resolves (Temporal `compatible`) onto a real
// occurrence: 02:30 in the NY spring-forward gap -> 03:30 EDT, and the
// Apia-skipped 2011-12-30 -> 2011-12-31. The pair shares one instant and
// (timed) one occurrenceKey, so emitting both would conflate two series
// members into one delivery/completion. Generation now drops the second
// of a consecutive equal-instant pair. Chosen COUNT/index semantics: the
// dropped duplicate is still a series member, so it consumes its index
// and COUNT (indexes of later occurrences do not shift, and a COUNT=n
// series ends after n generated members, yielding n-1 distinct instants
// across a collision). Only *consecutive* candidates dedupe: the Apia
// non-monotonic cases above (distinct intermediate instant, hence
// non-consecutive equal instants) are unaffected.
describe("duplicate instants from nonexistent wall times", () => {
  const nyHourly: RecurrenceInput = {
    rrule: "FREQ=HOURLY",
    dtstartLocal: "2026-03-08T00:30:00",
    timezone: NY,
  };

  it("emits no duplicate instants/keys for the NY hourly gap", () => {
    const occurrences = generateOccurrences(nyHourly, { limit: 8 });
    expect(occurrences.map((o) => o.local)).toEqual([
      "2026-03-08T00:30:00",
      "2026-03-08T01:30:00",
      "2026-03-08T02:30:00",
      "2026-03-08T04:30:00",
      "2026-03-08T05:30:00",
      "2026-03-08T06:30:00",
      "2026-03-08T07:30:00",
      "2026-03-08T08:30:00",
    ]);
    // The gap member (02:30 -> 03:30 EDT) is kept; the real 03:30 is the
    // skipped duplicate and consumes index 3.
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 2, 4, 5, 6, 7, 8]);
    expect(occurrences[2]!.wall).toBe("2026-03-08T03:30:00");
    expect(occurrences[2]!.instantIso).toBe("2026-03-08T07:30:00.000Z");
    expect(new Set(occurrences.map((o) => o.instantIso)).size).toBe(
      occurrences.length,
    );
    expect(new Set(occurrences.map((o) => o.occurrenceKey)).size).toBe(
      occurrences.length,
    );
  });

  it("keeps the upTo window property on the collision boundary", () => {
    const unbounded = generateOccurrences(nyHourly, { limit: 20 });
    for (const upTo of ["2026-03-08T07:30:00.000Z", "2026-03-08T08:30:00.000Z"]) {
      const windowed = generateOccurrences(nyHourly, { limit: 20, upTo });
      const filtered = unbounded.filter((o) => o.instantIso <= upTo);
      expect(windowed).toEqual(filtered);
    }
    // At the shared instant itself the window holds exactly one entry.
    const atCollision = generateOccurrences(nyHourly, {
      limit: 20,
      upTo: "2026-03-08T07:30:00.000Z",
    });
    expect(atCollision.map((o) => o.local)).toEqual([
      "2026-03-08T00:30:00",
      "2026-03-08T01:30:00",
      "2026-03-08T02:30:00",
    ]);
  });

  it("collapses the Apia-skipped day onto one Dec 31 instant (daily)", () => {
    const occurrences = generateOccurrences(
      {
        rrule: "FREQ=DAILY",
        dtstartLocal: "2011-12-29T09:00:00",
        timezone: "Pacific/Apia",
      },
      { limit: 5 },
    );
    expect(occurrences.map((o) => o.local)).toEqual([
      "2011-12-29T09:00:00",
      "2011-12-30T09:00:00",
      "2012-01-01T09:00:00",
      "2012-01-02T09:00:00",
      "2012-01-03T09:00:00",
    ]);
    // Skipped Dec 30 (index 1) resolves to Dec 31 09:00 +14:00; the real
    // Dec 31 (index 2) is the consumed duplicate. One 19:00Z entry only.
    expect(occurrences.map((o) => o.index)).toEqual([0, 1, 3, 4, 5]);
    expect(occurrences[1]!.wall).toBe("2011-12-31T09:00:00");
    expect(occurrences.map((o) => o.instantIso)).toEqual([
      "2011-12-29T19:00:00.000Z",
      "2011-12-30T19:00:00.000Z",
      "2011-12-31T19:00:00.000Z",
      "2012-01-01T19:00:00.000Z",
      "2012-01-02T19:00:00.000Z",
    ]);
    expect(new Set(occurrences.map((o) => o.occurrenceKey)).size).toBe(
      occurrences.length,
    );
  });

  it("consumes COUNT/index for the skipped duplicate (documented semantics)", () => {
    const counted: RecurrenceInput = { ...nyHourly, rrule: "FREQ=HOURLY;COUNT=4" };
    // Members: 00:30(0), 01:30(1), 02:30 gap(2), 03:30 duplicate(3, consumed
    // but not emitted). Series ends; 04:30 is outside COUNT=4.
    expect(generateOccurrences(counted, { limit: 20 }).map((o) => o.local)).toEqual([
      "2026-03-08T00:30:00",
      "2026-03-08T01:30:00",
      "2026-03-08T02:30:00",
    ]);
    expect(
      generateOccurrences(counted, {
        limit: 20,
        after: "2026-03-08T07:30:00.000Z",
      }),
    ).toEqual([]);
    // COUNT=5 admits the next distinct instant, still at its absolute index.
    const five = generateOccurrences(
      { ...nyHourly, rrule: "FREQ=HOURLY;COUNT=5" },
      { limit: 20 },
    );
    expect(five.map((o) => o.index)).toEqual([0, 1, 2, 4]);
    expect(five[3]!.local).toBe("2026-03-08T04:30:00");
  });
});

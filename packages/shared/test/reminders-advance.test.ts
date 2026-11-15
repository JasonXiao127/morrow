/**
 * Recurrence advance re-arming (A1).
 *
 * `rearmAfterAdvance` is the single source of truth for the armed columns after
 * a series moves on. The cases that matter are the ones the three former call
 * sites disagreed about: all-day series, the wall-vs-floating day key, and a
 * task whose reminder the user turned off.
 */
import { describe, expect, it } from "vitest";
import { Temporal } from "@js-temporal/polyfill";
import {
  hasReminderIntent,
  rearmAfterAdvance,
  type Occurrence,
} from "../src/index.js";

const NY = "America/New_York";

function occurrence(input: {
  local: string;
  wall: string;
  instantIso: string;
  index?: number;
  allDay?: boolean;
}): Occurrence {
  const allDay = Boolean(input.allDay);
  return {
    index: input.index ?? 0,
    local: input.local,
    wall: input.wall,
    instant: Temporal.Instant.from(input.instantIso),
    instantIso: input.instantIso,
    occurrenceKey: allDay ? input.local : input.instantIso,
    allDay,
  };
}

describe("hasReminderIntent", () => {
  it("treats an armed remind_at as intent", () => {
    expect(hasReminderIntent({ remindAt: "2026-11-16T09:00:00.000Z" })).toBe(true);
  });

  it("treats a zero offset as intent", () => {
    // 0 means "at the due instant", not "no reminder".
    expect(hasReminderIntent({ remindOffsetMinutes: 0 })).toBe(true);
  });

  it("treats a wall time as intent", () => {
    expect(hasReminderIntent({ reminderTimeLocal: "07:30" })).toBe(true);
  });

  it("is false when nothing is configured", () => {
    expect(
      hasReminderIntent({
        remindAt: null,
        remindOffsetMinutes: null,
        reminderTimeLocal: null,
      }),
    ).toBe(false);
  });
});

describe("rearmAfterAdvance", () => {
  it("clears every armed column when the series ended", () => {
    expect(
      rearmAfterAdvance({ next: null, hadReminderIntent: true }),
    ).toEqual({
      nextOccurrenceAt: null,
      nextOccurrenceLocal: null,
      remindAt: null,
      occurrenceSeq: null,
    });
  });

  it("arms a timed occurrence with a negative offset", () => {
    const next = occurrence({
      local: "2026-11-16T09:00:00",
      wall: "2026-11-16T09:00:00",
      instantIso: "2026-11-16T09:00:00.000Z",
      index: 4,
    });

    expect(
      rearmAfterAdvance({
        next,
        timezone: "UTC",
        remindOffsetMinutes: -10,
        hadReminderIntent: true,
      }),
    ).toEqual({
      nextOccurrenceAt: "2026-11-16T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-16T09:00:00",
      remindAt: "2026-11-16T08:50:00.000Z",
      occurrenceSeq: 4,
    });
  });

  it("defaults a null offset to the occurrence instant", () => {
    const next = occurrence({
      local: "2026-11-16T09:00:00",
      wall: "2026-11-16T09:00:00",
      instantIso: "2026-11-16T09:00:00.000Z",
    });

    expect(
      rearmAfterAdvance({
        next,
        timezone: "UTC",
        remindOffsetMinutes: null,
        hadReminderIntent: true,
      }).remindAt,
    ).toBe("2026-11-16T09:00:00.000Z");
  });

  it("leaves remind_at unarmed when the task has no reminder intent", () => {
    const next = occurrence({
      local: "2026-11-16T09:00:00",
      wall: "2026-11-16T09:00:00",
      instantIso: "2026-11-16T09:00:00.000Z",
    });

    const rearm = rearmAfterAdvance({
      next,
      timezone: "UTC",
      hadReminderIntent: false,
    });

    expect(rearm.remindAt).toBeNull();
    // The schedule still advances.
    expect(rearm.nextOccurrenceAt).toBe("2026-11-16T09:00:00.000Z");
  });

  it("resolves an all-day reminder at 09:00 local, not at the occurrence instant", () => {
    const next = occurrence({
      local: "2026-11-16",
      wall: "2026-11-16T09:00:00",
      instantIso: "2026-11-16T09:00:00.000Z",
      allDay: true,
    });

    expect(
      rearmAfterAdvance({
        next,
        timezone: "UTC",
        hadReminderIntent: true,
      }),
    ).toEqual({
      nextOccurrenceAt: "2026-11-16T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-16",
      remindAt: "2026-11-16T09:00:00.000Z",
      occurrenceSeq: 0,
    });
  });

  it("honours a custom all-day wall time", () => {
    const next = occurrence({
      local: "2026-11-16",
      wall: "2026-11-16T07:30:00",
      instantIso: "2026-11-16T07:30:00.000Z",
      allDay: true,
    });

    expect(
      rearmAfterAdvance({
        next,
        timezone: "UTC",
        reminderTimeLocal: "07:30:00",
        hadReminderIntent: true,
      }).remindAt,
    ).toBe("2026-11-16T07:30:00.000Z");
  });

  it("applies the offset to an all-day wall time", () => {
    const next = occurrence({
      local: "2026-11-16",
      wall: "2026-11-16T07:30:00",
      instantIso: "2026-11-16T07:30:00.000Z",
      allDay: true,
    });

    expect(
      rearmAfterAdvance({
        next,
        timezone: "UTC",
        reminderTimeLocal: "07:30:00",
        remindOffsetMinutes: -10,
        hadReminderIntent: true,
      }).remindAt,
    ).toBe("2026-11-16T07:20:00.000Z");
  });

  it("resolves an all-day occurrence across a DST boundary", () => {
    // 2026-03-08 is the US spring-forward day: 09:00 EDT is 13:00Z.
    const next = occurrence({
      local: "2026-03-08",
      wall: "2026-03-08T09:00:00",
      instantIso: "2026-03-08T13:00:00.000Z",
      allDay: true,
    });

    expect(
      rearmAfterAdvance({
        next,
        timezone: NY,
        hadReminderIntent: true,
      }).remindAt,
    ).toBe("2026-03-08T13:00:00.000Z");
  });

  it("keeps the resolved wall time for a timed DST-gap occurrence", () => {
    const next = occurrence({
      local: "2026-03-08T02:30:00",
      wall: "2026-03-08T03:30:00",
      instantIso: "2026-03-08T07:30:00.000Z",
    });

    const rearm = rearmAfterAdvance({
      next,
      timezone: NY,
      hadReminderIntent: true,
    });

    expect(rearm.nextOccurrenceLocal).toBe("2026-03-08T03:30:00");
    expect(rearm.remindAt).toBe("2026-03-08T07:30:00.000Z");
  });

  it("does not abort the advance on an unusable wall time", () => {
    const next = occurrence({
      local: "2026-11-16",
      wall: "2026-11-16T09:00:00",
      instantIso: "2026-11-16T09:00:00.000Z",
      allDay: true,
    });

    const rearm = rearmAfterAdvance({
      next,
      timezone: "UTC",
      reminderTimeLocal: "not-a-time",
      hadReminderIntent: true,
    });

    expect(rearm.remindAt).toBeNull();
    expect(rearm.nextOccurrenceAt).toBe("2026-11-16T09:00:00.000Z");
    expect(rearm.nextOccurrenceLocal).toBe("2026-11-16");
  });
});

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
  applyReminderOffset,
  deriveReminder,
  hasReminderIntent,
  rearmAfterAdvance,
  sanitizeReminderOffset,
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

describe("sanitizeReminderOffset", () => {
  it("preserves in-range integer offsets, including both bounds", () => {
    expect(sanitizeReminderOffset(-43_200)).toBe(-43_200);
    expect(sanitizeReminderOffset(-10)).toBe(-10);
    expect(sanitizeReminderOffset(0)).toBe(0);
    expect(sanitizeReminderOffset(43_200)).toBe(43_200);
  });

  it("normalizes -0 to 0", () => {
    expect(sanitizeReminderOffset(-0)).toBe(0);
  });

  it("maps out-of-range, fractional, non-finite and non-numeric values to 0", () => {
    for (const value of [
      43_201,
      -43_201,
      60_000,
      1e9,
      1e12,
      1.5,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      "10",
      {},
      [],
    ]) {
      expect(sanitizeReminderOffset(value)).toBe(0);
    }
  });
});

describe("applyReminderOffset", () => {
  const instant = "2026-11-16T09:00:00.000Z";

  it("shifts by a valid offset, including the ±43200 bounds", () => {
    expect(applyReminderOffset(instant, -10)).toBe("2026-11-16T08:50:00.000Z");
    expect(applyReminderOffset(instant, 43_200)).toBe("2026-12-16T09:00:00.000Z");
    expect(applyReminderOffset(instant, -43_200)).toBe("2026-10-17T09:00:00.000Z");
  });

  it("treats a garbage offset as 0 (the instant itself) and never throws", () => {
    for (const offset of [
      null,
      undefined,
      0,
      43_201,
      60_000,
      1e9,
      1e12,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "10",
    ]) {
      expect(() => applyReminderOffset(instant, offset)).not.toThrow();
      expect(applyReminderOffset(instant, offset)).toBe(instant);
    }
  });

  it("returns null for a non-strict-UTC-ISO instant instead of verbatim garbage", () => {
    for (const bad of [
      "garbage",
      "",
      "2026-11-16",
      "2026-11-16T09:00:00Z",
      "2026-11-16T09:00:00.000+00:00",
      "2026-02-30T09:00:00.000Z",
      null,
      undefined,
      1_700_000_000_000,
      Number.NaN,
    ]) {
      expect(() => applyReminderOffset(bad as string, -10)).not.toThrow();
      expect(applyReminderOffset(bad as string, -10)).toBeNull();
      expect(applyReminderOffset(bad as string, 0)).toBeNull();
    }
  });

  it("never throws across a fuzz grid of offsets and instants", () => {
    const offsets: unknown[] = [
      0, -10, 43_200, 43_201, 60_000, 1e9, 1e12, -1e12, 1.5,
      Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
      null, undefined, "x", {},
    ];
    for (const offset of offsets) {
      for (const value of [instant, "garbage", "", null]) {
        expect(() =>
          applyReminderOffset(value as string, offset),
        ).not.toThrow();
      }
    }
  });
});

describe("derive/rearm offset parity", () => {
  const dueAt = "2026-11-16T09:00:00.000Z";

  it("deriveReminder sanitizes poisoned offsets to the due instant", () => {
    for (const offset of [60_000, 1e12, Number.NaN, 1.5]) {
      const out = deriveReminder({
        dueAt,
        allDay: false,
        fallbackTimezone: "UTC",
        remindOffsetMinutes: offset,
        explicitRemindAt: undefined,
      });
      expect(out.remindAt).toBe(dueAt);
    }
    expect(
      deriveReminder({
        dueAt,
        allDay: false,
        fallbackTimezone: "UTC",
        remindOffsetMinutes: 43_200,
        explicitRemindAt: undefined,
      }).remindAt,
    ).toBe("2026-12-16T09:00:00.000Z");
  });

  it("rearmAfterAdvance applies the same sanitization on timed and all-day paths", () => {
    const timed = occurrence({
      local: "2026-11-16T09:00:00",
      wall: "2026-11-16T09:00:00",
      instantIso: dueAt,
    });
    // 60000 previously armed +41.7d and 1e12 threw RangeError uncaught here.
    for (const offset of [60_000, 1e9, 1e12, Number.NaN, 1.5]) {
      expect(() =>
        rearmAfterAdvance({
          next: timed,
          timezone: "UTC",
          remindOffsetMinutes: offset,
          hadReminderIntent: true,
        }),
      ).not.toThrow();
      expect(
        rearmAfterAdvance({
          next: timed,
          timezone: "UTC",
          remindOffsetMinutes: offset,
          hadReminderIntent: true,
        }).remindAt,
      ).toBe(dueAt);
    }
    expect(
      rearmAfterAdvance({
        next: timed,
        timezone: "UTC",
        remindOffsetMinutes: 43_200,
        hadReminderIntent: true,
      }).remindAt,
    ).toBe("2026-12-16T09:00:00.000Z");

    const allDay = occurrence({
      local: "2026-11-16",
      wall: "2026-11-16T09:00:00",
      instantIso: dueAt,
      allDay: true,
    });
    expect(
      rearmAfterAdvance({
        next: allDay,
        timezone: "UTC",
        remindOffsetMinutes: 1e12,
        hadReminderIntent: true,
      }).remindAt,
    ).toBe(dueAt);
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
import { describe, expect, it } from "vitest";
import {
  mergeSchedulePatch,
  planRecurrenceAdvance,
  validateMergedSchedule,
  type ScheduleState,
} from "../src/reminders.js";

const BASE: ScheduleState = {
  recurrenceCount: null,
  recurrenceUntilUtc: null,
  recurrenceUntilDate: null,
  allDay: false,
  dueDate: null,
  dueAt: "2026-11-02T09:00:00.000Z",
  rrule: "FREQ=DAILY",
  dtstartLocal: "2026-11-02T09:00:00",
};

describe("mergeSchedulePatch / validateMergedSchedule", () => {
  it("preserves untouched fields and validates exclusivity", () => {
    const merged = mergeSchedulePatch(BASE, { recurrenceCount: 3 });
    expect(merged.dueAt).toBe(BASE.dueAt);
    expect(merged.recurrenceCount).toBe(3);
    expect(validateMergedSchedule(merged)).toBeNull();
    expect(
      validateMergedSchedule({
        ...merged,
        recurrenceUntilUtc: "2026-12-01T00:00:00.000Z",
      }),
    ).toMatch(/mutually exclusive/);
  });

  it("requires dtstartLocal for a rule and dueDate for all-day", () => {
    expect(
      validateMergedSchedule({ ...BASE, dtstartLocal: null }),
    ).toMatch(/dtstartLocal/);
    expect(
      validateMergedSchedule({
        ...BASE,
        allDay: true,
        dueAt: "2026-11-02T00:00:00.000Z",
        dueDate: null,
      }),
    ).toMatch(/dueDate/);
  });
});

describe("planRecurrenceAdvance", () => {
  it("advances to the next occurrence and re-arms the reminder", () => {
    const plan = planRecurrenceAdvance({
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
      count: null,
      untilUtc: null,
      untilDate: null,
      wkst: null,
      clampPolicy: "skip",
      allDay: false,
      reminderTimeLocal: null,
      remindOffsetMinutes: -10,
      remindAt: "2026-11-02T08:50:00.000Z",
      recurrenceMode: "schedule",
      occurrenceKey: "2026-11-02T09:00:00.000Z",
      completedAtIso: "2026-11-02T09:05:00.000Z",
    });
    expect(plan?.nextAt).toBe("2026-11-03T09:00:00.000Z");
    expect(plan?.remindAt).toBe("2026-11-03T08:50:00.000Z");
    expect(plan?.seq).toBe(1);
  });

  it("anchors a schedule-mode overdue completion on completedAt", () => {
    const plan = planRecurrenceAdvance({
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
      count: null,
      untilUtc: null,
      untilDate: null,
      wkst: null,
      clampPolicy: "skip",
      allDay: false,
      reminderTimeLocal: null,
      remindOffsetMinutes: -10,
      remindAt: "2026-11-02T08:50:00.000Z",
      recurrenceMode: "schedule",
      occurrenceKey: "2026-11-02T09:00:00.000Z",
      completedAtIso: "2026-11-05T10:00:00.000Z",
    });
    // Completing an overdue routine today moves to tomorrow's grid slot, not
    // to the boundaries the RRULE already passed.
    expect(plan?.nextAt).toBe("2026-11-06T09:00:00.000Z");
    expect(plan?.remindAt).toBe("2026-11-06T08:50:00.000Z");
    expect(plan?.seq).toBe(4);
  });

  it("returns null for an unresolvable occurrence key", () => {
    expect(
      planRecurrenceAdvance({
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-11-02T09:00:00",
        timezone: "UTC",
        count: null,
        untilUtc: null,
        untilDate: null,
        wkst: null,
        clampPolicy: "skip",
        allDay: true,
        reminderTimeLocal: "09:00:00",
        remindOffsetMinutes: 0,
        remindAt: null,
        recurrenceMode: "schedule",
        occurrenceKey: "not-a-date",
        completedAtIso: "2026-11-02T09:05:00.000Z",
      }),
    ).toBeNull();
  });
});

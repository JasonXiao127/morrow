import { describe, expect, it } from "vitest";
import type { ParsedCapture } from "@/api";
import {
  RECURRENCE_OPTIONS,
  addDaysToDateKey,
  captureScheduleFromParsed,
  extractRruleBounds,
  inMinutes,
  localDateKey,
  localDateTimeToIso,
  recurrenceBoundsPatch,
  recurrenceLabelForValue,
  recurrenceNeedsStart,
  recurrenceValue,
  reminderFormChanged,
  rruleEndFields,
  rruleForValue,
  rruleUntilDate,
  rruleUntilUtc,
  savedEndFields,
  scheduleFields,
  scheduleForTask,
  snoozeLabel,
  stripRruleBounds,
  toDateInput,
  toDateTimeLocal,
  todayDateInput,
  tomorrowAtNine,
  wallDateTimeFromLocal,
  wallDateTimeInZoneToIso,
} from "../src/lib/schedule.js";
import { dateKey } from "../src/lib/format.js";
import { makeTask } from "./helpers.js";

const NY = "America/New_York";

describe("recurrence values and labels", () => {
  it("maps known RRULEs to their picker value, ignoring case and whitespace", () => {
    expect(recurrenceValue(null)).toBe("none");
    expect(recurrenceValue("rrule:freq=daily")).toBe("daily");
    expect(
      recurrenceValue(" RRULE:FREQ=WEEKLY ; BYDAY=MO,TU,WE,TH,FR "),
    ).toBe("weekdays");
    expect(recurrenceValue("RRULE:FREQ=WEEKLY;INTERVAL=2")).toBe("biweekly");
    expect(recurrenceValue("RRULE:FREQ=MONTHLY")).toBe("monthly");
    expect(recurrenceValue("RRULE:FREQ=YEARLY")).toBe("yearly");
  });

  it("keeps bounded or extended rules custom instead of dropping parts", () => {
    expect(recurrenceValue("RRULE:FREQ=WEEKLY;COUNT=4")).toBe("custom");
    expect(recurrenceValue("RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10")).toBe(
      "custom",
    );
    expect(recurrenceValue("FREQ=HOURLY;INTERVAL=3")).toBe("custom");
    expect(recurrenceValue("not-an-rrule")).toBe("custom");
  });

  it("extracts and strips inline COUNT/UNTIL without touching BYDAY", () => {
    const rule = "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10";
    expect(extractRruleBounds(rule)).toEqual({ count: 10, until: null });
    expect(stripRruleBounds(rule)).toBe(
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
    );
    const until = "RRULE:FREQ=DAILY;UNTIL=20261231T000000Z";
    expect(extractRruleBounds(until)).toEqual({
      count: null,
      until: "20261231T000000Z",
    });
    expect(stripRruleBounds(until)).toBe("RRULE:FREQ=DAILY");
    expect(rruleUntilDate("20261231T000000Z")).toBe("2026-12-31");
    expect(rruleUntilDate("2026-12-31")).toBe("2026-12-31");
    expect(rruleUntilDate("2026-12-31T23:59:59Z")).toBe("2026-12-31");
    expect(rruleUntilDate("20261340")).toBe("");
  });

  it("preserves exact inline UNTIL instants instead of truncating to a day", () => {
    expect(rruleUntilUtc("20261231T235959Z")).toBe(
      "2026-12-31T23:59:59.000Z",
    );
    expect(rruleUntilUtc("2026-12-31T23:59:59Z")).toBe(
      "2026-12-31T23:59:59.000Z",
    );
    // Floating wall UNTIL is resolved in the task/account zone.
    expect(rruleUntilUtc("20261231T235959", NY)).toBe(
      "2027-01-01T04:59:59.000Z",
    );
    expect(rruleUntilUtc("20261231", NY)).toBeNull();
    expect(rruleUntilUtc("20261340T000000Z")).toBeNull();
    expect(rruleUntilUtc(null)).toBeNull();
  });

  it("builds recurrence bound columns from the editor schedule", () => {
    expect(
      recurrenceBoundsPatch({
        recurrence: "custom",
        repeatEndMode: "count",
        repeatCount: "4",
        repeatUntilDate: "",
      }),
    ).toEqual({
      recurrenceCount: 4,
      recurrenceUntilDate: null,
      recurrenceUntilUtc: null,
    });
    expect(
      recurrenceBoundsPatch({
        recurrence: "daily",
        repeatEndMode: "date",
        repeatUntilDate: "2026-12-31",
        repeatCount: "10",
      }),
    ).toEqual({
      recurrenceCount: null,
      recurrenceUntilDate: "2026-12-31",
      recurrenceUntilUtc: null,
    });
    expect(
      recurrenceBoundsPatch({
        recurrence: "none",
        repeatEndMode: "count",
        repeatCount: "4",
      }),
    ).toEqual({
      recurrenceCount: null,
      recurrenceUntilDate: null,
      recurrenceUntilUtc: null,
    });
  });

  it("turns inline COUNT/UNTIL into Ends fields before the bounds are stripped", () => {
    // Regression: a bounded custom rule saved through the editor or capture
    // sheet used to lose its COUNT/UNTIL because only the stripped string was
    // persisted. The bounds must travel in the dedicated columns.
    expect(rruleEndFields("RRULE:FREQ=DAILY;COUNT=3")).toEqual({
      mode: "count",
      untilDate: "",
      count: "3",
    });
    expect(
      rruleEndFields("RRULE:FREQ=WEEKLY;UNTIL=20270630T235959Z;BYDAY=MO"),
    ).toEqual({
      mode: "date",
      untilDate: "2027-06-30",
      count: "10",
    });
    expect(rruleEndFields("RRULE:FREQ=DAILY")).toEqual({
      mode: "none",
      untilDate: "",
      count: "10",
    });
    expect(rruleEndFields(null)).toEqual({
      mode: "none",
      untilDate: "",
      count: "10",
    });
  });

  it("keeps a stored COUNT when a CalDAV rule has no inline bound", () => {
    // Regression: CalDAV normalizes RRULE:FREQ=DAILY;COUNT=5 to `FREQ=DAILY`
    // and keeps the 5 in recurrence_count. An unrelated edit must not clear it.
    const stored = { mode: "count" as const, untilDate: "", count: "5" };
    expect(savedEndFields("custom", "FREQ=DAILY", stored)).toEqual(stored);
    expect(savedEndFields("custom", "RRULE:FREQ=DAILY", stored)).toEqual(stored);
    // An explicitly typed inline bound still wins.
    expect(savedEndFields("custom", "RRULE:FREQ=DAILY;COUNT=3", stored)).toEqual({
      mode: "count",
      untilDate: "",
      count: "3",
    });
    expect(savedEndFields("custom", "RRULE:FREQ=DAILY;UNTIL=20270630T235959Z", stored)).toEqual({
      mode: "date",
      untilDate: "2027-06-30",
      count: "10",
    });
  });

  it("returns labels and RRULE payloads for picker values", () => {
    expect(recurrenceLabelForValue("weekdays")).toBe("Every weekday");
    expect(recurrenceLabelForValue("custom", "RRULE:FREQ=DAILY;COUNT=3")).toBe(
      "Custom repeat",
    );
    expect(recurrenceLabelForValue("custom")).toBe("Repeat");
    expect(recurrenceLabelForValue("unknown-value")).toBe("Doesn’t repeat");

    expect(rruleForValue("none")).toBeNull();
    expect(rruleForValue("daily")).toBe("RRULE:FREQ=DAILY");
    expect(rruleForValue("custom", "  RRULE:FREQ=DAILY;COUNT=3  ")).toBe(
      "RRULE:FREQ=DAILY;COUNT=3",
    );
    expect(rruleForValue("custom", "   ")).toBeNull();
    expect(rruleForValue("RRULE:FREQ=DAILY")).toBe("RRULE:FREQ=DAILY");
    expect(rruleForValue("FREQ=WEEKLY;BYDAY=MO")).toBe(
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
    );
  });

  it("keeps the public recurrence options unique by id and rrule", () => {
    expect(new Set(RECURRENCE_OPTIONS.map((option) => option.id)).size).toBe(
      RECURRENCE_OPTIONS.length,
    );
    expect(RECURRENCE_OPTIONS[0]).toEqual({
      id: "none",
      label: "Doesn’t repeat",
      rrule: null,
    });
  });
});

describe("schedule payloads", () => {
  it("builds a timed payload with a UTC instant and wall DTSTART", () => {
    const fields = scheduleFields({
      dateTimeLocal: "2026-07-15T09:30",
      rrule: "daily",
      timezone: NY,
    });

    expect(fields).toEqual({
      dueAt: "2026-07-15T13:30:00.000Z",
      dueDate: null,
      allDay: false,
      timezone: NY,
      rrule: "RRULE:FREQ=DAILY",
      dtstartLocal: "2026-07-15T09:30:00",
    });
  });

  it("resolves timed values in the account timezone, not the browser timezone", () => {
    const utc = scheduleFields({
      dateTimeLocal: "2026-07-15T09:30",
      timezone: "UTC",
    });
    expect(utc.dueAt).toBe("2026-07-15T09:30:00.000Z");

    const ny = scheduleFields({
      dateTimeLocal: "2026-07-15T09:30",
      timezone: NY,
    });
    expect(ny.dueAt).toBe("2026-07-15T13:30:00.000Z");
  });

  it("builds an all-day payload keyed by the wall date", () => {
    const fields = scheduleFields({
      dateLocal: "2026-07-15",
      allDay: true,
      rrule: "weekly",
      timezone: NY,
    });

    // No `timezone` key: an explicit stamp would pin the task to the
    // creation zone (rebase only touches null-tz tasks). Omitting it lets
    // the server store null and inherit the account timezone. Timed
    // payloads above keep their explicit timezone (wall-time intent).
    expect(fields).toEqual({
      dueAt: null,
      dueDate: "2026-07-15",
      allDay: true,
      rrule: "RRULE:FREQ=WEEKLY",
      dtstartLocal: "2026-07-15",
    });
    expect(fields).not.toHaveProperty("timezone");
  });

  it("infers all-day when only a date is supplied", () => {
    const fields = scheduleFields({
      dateLocal: "2026-07-16",
      timezone: NY,
    });
    expect(fields.allDay).toBe(true);
    expect(fields.dueDate).toBe("2026-07-16");
    expect(fields.dueAt).toBeNull();
    expect(fields.dtstartLocal).toBeNull();
    expect(fields).not.toHaveProperty("timezone");
  });

  it("clears the schedule and recurrence together", () => {
    const fields = scheduleFields({
      dateTimeLocal: "",
      dateLocal: "",
      rrule: "daily",
      timezone: NY,
    });
    expect(fields).toEqual({
      dueAt: null,
      dueDate: null,
      allDay: false,
      timezone: NY,
      rrule: null,
      dtstartLocal: null,
    });
  });

  it("uses a trimmed custom RRULE and never invents a DTSTART", () => {
    const fields = scheduleFields({
      dateTimeLocal: "2026-07-15T09:30",
      rrule: "custom",
      customRrule: "  RRULE:FREQ=DAILY;COUNT=3  ",
      timezone: NY,
    });
    expect(fields.rrule).toBe("RRULE:FREQ=DAILY;COUNT=3");
    expect(fields.dtstartLocal).toBe("2026-07-15T09:30:00");

    const noRepeat = scheduleFields({
      dateLocal: "2026-07-15",
      allDay: true,
      rrule: "custom",
      customRrule: "   ",
      timezone: NY,
    });
    expect(noRepeat.rrule).toBeNull();
    expect(noRepeat.dtstartLocal).toBeNull();
    expect(noRepeat).not.toHaveProperty("timezone");
  });

  it("keeps a raw capture RRULE and gives it a DTSTART", () => {
    // Regression: InlineQuickAdd passes parsed.rrule (an RRULE string) into
    // scheduleFields; treating it as an unknown preset silently dropped it.
    const daily = scheduleFields({
      dateTimeLocal: "2026-12-01T09:00",
      allDay: false,
      rrule: "RRULE:FREQ=DAILY",
      timezone: "UTC",
    });
    expect(daily.rrule).toBe("RRULE:FREQ=DAILY");
    expect(daily.dueAt).toBe("2026-12-01T09:00:00.000Z");
    expect(daily.dtstartLocal).toBe("2026-12-01T09:00:00");

    const weekly = scheduleFields({
      dateLocal: "2026-12-07",
      allDay: true,
      rrule: "FREQ=WEEKLY;BYDAY=MO",
      timezone: "UTC",
    });
    expect(weekly.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO");
    expect(weekly.dueDate).toBe("2026-12-07");
    expect(weekly.dtstartLocal).toBe("2026-12-07");
  });
});

describe("local date and datetime helpers", () => {
  it("formats a datetime-local value from an ISO instant", () => {
    expect(toDateTimeLocal("2026-07-15T13:30:00.000Z")).toBe(
      "2026-07-15T09:30",
    );
    expect(toDateTimeLocal(null)).toBe("");
    expect(toDateTimeLocal("not-a-date")).toBe("");
  });

  it("normalises wall datetimes and ISO input", () => {
    expect(wallDateTimeFromLocal("2026-07-15T09:30")).toBe(
      "2026-07-15T09:30:00",
    );
    expect(wallDateTimeFromLocal("2026-07-15T09:30:45")).toBe(
      "2026-07-15T09:30:45",
    );
    expect(wallDateTimeFromLocal("2026-07-15")).toBe(
      "2026-07-15T00:00:00",
    );
    expect(wallDateTimeFromLocal("")).toBeNull();

    expect(localDateTimeToIso("2026-07-15T09:30")).toBe(
      "2026-07-15T13:30:00.000Z",
    );
    expect(localDateTimeToIso("not-a-date")).toBeNull();
    expect(localDateTimeToIso("")).toBeNull();
  });

  it("converts wall time in an explicit IANA zone", () => {
    expect(wallDateTimeInZoneToIso("2026-07-15T09:30", "UTC")).toBe(
      "2026-07-15T09:30:00.000Z",
    );
    expect(wallDateTimeInZoneToIso("2026-07-15T09:30", NY)).toBe(
      "2026-07-15T13:30:00.000Z",
    );
    expect(wallDateTimeInZoneToIso("not-a-date", NY)).toBeNull();
    expect(wallDateTimeInZoneToIso("2026-07-15T09:30", "Not/AZone")).toBeNull();
  });

  it("requires a start before a repeat can be saved", () => {
    expect(
      recurrenceNeedsStart({
        rrule: "RRULE:FREQ=DAILY",
        dueAt: null,
        dueDate: null,
      }),
    ).toBe(true);
    expect(
      recurrenceNeedsStart({
        rrule: "RRULE:FREQ=DAILY",
        dueAt: null,
        dueDate: "2026-07-15",
      }),
    ).toBe(false);
    expect(
      recurrenceNeedsStart({
        rrule: null,
        dueAt: null,
        dueDate: null,
      }),
    ).toBe(false);
  });

  it("keeps all-day dates as plain keys", () => {
    expect(toDateInput("2026-07-15T00:00:00")).toBe("2026-07-15");
    expect(toDateInput(null)).toBe("");
    expect(localDateKey("2026-07-15T23:59:59")).toBe("2026-07-15");
    expect(todayDateInput(new Date(2026, 6, 15, 23, 59))).toBe("2026-07-15");
  });

  it("adds days across month and leap-year boundaries", () => {
    expect(addDaysToDateKey("2026-07-31", 1)).toBe("2026-08-01");
    expect(addDaysToDateKey("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDaysToDateKey("2026-01-01", -1)).toBe("2025-12-31");
    expect(addDaysToDateKey("not-a-date", 1)).toBe("not-a-date");
  });

  it("computes relative snooze and tomorrow targets in local time", () => {
    const now = new Date(2026, 6, 15, 15, 0, 0, 0);
    expect(inMinutes(10, now.getTime()).toISOString()).toBe(
      "2026-07-15T19:10:00.000Z",
    );

    const tomorrow = tomorrowAtNine(now);
    expect(dateKey(tomorrow)).toBe("2026-07-16");
    expect(tomorrow.getHours()).toBe(9);
    expect(tomorrow.getMinutes()).toBe(0);
  });

  it("resolves Tomorrow 9:00 in the account zone", () => {
    expect(
      tomorrowAtNine(
        new Date("2026-11-20T12:00:00Z"),
        "America/New_York",
      ).toISOString(),
    ).toBe("2026-11-21T14:00:00.000Z");
    expect(
      tomorrowAtNine(
        new Date("2026-11-20T12:00:00Z"),
        "Asia/Tokyo",
      ).toISOString(),
    ).toBe("2026-11-21T00:00:00.000Z");
  });

  it("labels a snooze target with a weekday and time", () => {
    const until = new Date("2026-07-15T13:30:00.000Z");
    const expected = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(until);
    expect(snoozeLabel(until)).toBe(expected);
  });
});

describe("capture and task schedule hydration", () => {
  it("returns empty capture fields for a missing parse", () => {
    expect(captureScheduleFromParsed(null)).toEqual({
      dateTimeLocal: "",
      dateLocal: "",
      allDay: false,
      recurrence: "none",
      customRrule: "",
    });
  });

  it("hydrates a timed capture from dueAt or dtstartLocal", () => {
    const fromDueAt = captureScheduleFromParsed({
      title: "Call Sam",
      dueAt: "2026-07-15T13:30:00.000Z",
      allDay: false,
    } satisfies ParsedCapture);
    expect(fromDueAt.dateTimeLocal).toBe("2026-07-15T09:30");
    expect(fromDueAt.dateLocal).toBe("");

    const accountZone = captureScheduleFromParsed(
      {
        title: "Call Sam",
        dueAt: "2026-07-15T13:30:00.000Z",
        allDay: false,
      } satisfies ParsedCapture,
      "UTC",
    );
    expect(accountZone.dateTimeLocal).toBe("2026-07-15T13:30");

    const fromWall = captureScheduleFromParsed({
      title: "Call Sam",
      dtstartLocal: "2026-07-15T09:30:00",
      rrule: "RRULE:FREQ=DAILY",
    } satisfies ParsedCapture);
    expect(fromWall.dateTimeLocal).toBe("2026-07-15T09:30");
    expect(fromWall.recurrence).toBe("daily");
  });

  it("hydrates an all-day capture and preserves a custom RRULE", () => {
    const parsed = captureScheduleFromParsed({
      title: "Water plants",
      dueDate: "2026-07-16",
      allDay: true,
      rrule: "RRULE:FREQ=HOURLY;INTERVAL=6",
    } satisfies ParsedCapture);

    expect(parsed).toEqual({
      dateTimeLocal: "",
      dateLocal: "2026-07-16",
      allDay: true,
      recurrence: "custom",
      customRrule: "RRULE:FREQ=HOURLY;INTERVAL=6",
    });
  });

  it("hydrates a task from its next occurrence without changing wall time", () => {
    const allDay = scheduleForTask(
      makeTask({
        id: "all-day",
        allDay: true,
        dueDate: "2026-07-10",
        nextOccurrenceLocal: "2026-07-17T00:00:00",
        rrule: "RRULE:FREQ=DAILY",
      }),
    );
    expect(allDay.dateLocal).toBe("2026-07-17");
    expect(allDay.allDay).toBe(true);
    expect(allDay.recurrence).toBe("daily");

    const timed = scheduleForTask(
      makeTask({
        id: "timed",
        allDay: false,
        dueAt: "2026-07-10T13:30:00.000Z",
        nextOccurrenceAt: "2026-07-17T13:30:00.000Z",
      }),
    );
    expect(timed.dateTimeLocal).toBe("2026-07-17T09:30");
    expect(timed.dateLocal).toBe("");
    expect(timed.allDay).toBe(false);

    const timedInUtc = scheduleForTask(
      makeTask({
        id: "timed-utc",
        allDay: false,
        dueAt: "2026-07-10T13:30:00.000Z",
        nextOccurrenceAt: "2026-07-17T13:30:00.000Z",
      }),
      "UTC",
    );
    expect(timedInUtc.dateTimeLocal).toBe("2026-07-17T13:30");
  });

  it("hydrates a date-only row without the allDay flag as all-day in the editor", () => {
    // Server defaults `allDay=false` for `{ dueDate }`-only creates. The
    // editor must still open all-day with the date populated (via
    // `isDateOnlyTask`), not timed with an empty datetime-local. A proper
    // timed row (dueAt present) and a flagged all-day row are unchanged —
    // both are already asserted in the test above.
    const dateOnly = scheduleForTask(
      makeTask({ id: "date-only", allDay: false, dueDate: "2026-07-15", dueAt: null }),
    );
    expect(dateOnly.allDay).toBe(true);
    expect(dateOnly.dateLocal).toBe("2026-07-15");
    expect(dateOnly.dateTimeLocal).toBe("");

    // Recurring date-only series missing the flag: next occurrence is a
    // plain wall date, so the editor date follows it, not the DTSTART.
    const recurring = scheduleForTask(
      makeTask({
        id: "date-only-recurring",
        allDay: false,
        dueDate: "2026-07-10",
        nextOccurrenceAt: "2026-07-17T09:00:00.000Z",
        nextOccurrenceLocal: "2026-07-17",
        rrule: "RRULE:FREQ=DAILY",
      }),
    );
    expect(recurring.allDay).toBe(true);
    expect(recurring.dateLocal).toBe("2026-07-17");
    expect(recurring.dateTimeLocal).toBe("");
  });

  it("hydrates Ends from dedicated UTC/inline bounds and COUNT rules", () => {
    const utcBound = scheduleForTask(
      makeTask({
        id: "utc-bound",
        allDay: true,
        dueDate: "2026-12-01",
        rrule: "RRULE:FREQ=MONTHLY",
        recurrenceUntilUtc: "2026-12-31T23:59:59.000Z",
      }),
      "UTC",
    );
    expect(utcBound.repeatEndMode).toBe("date");
    expect(utcBound.repeatUntilDate).toBe("2026-12-31");

    const inlineCount = scheduleForTask(
      makeTask({
        id: "inline-count",
        allDay: true,
        dueDate: "2026-12-01",
        rrule: "RRULE:FREQ=WEEKLY;COUNT=3",
      }),
    );
    expect(inlineCount.recurrence).toBe("weekly");
    expect(inlineCount.customRrule).toBe("");
    expect(inlineCount.repeatEndMode).toBe("count");
    expect(inlineCount.repeatCount).toBe("3");

    const inlineUntil = scheduleForTask(
      makeTask({
        id: "inline-until",
        allDay: true,
        dueDate: "2026-12-01",
        rrule: "RRULE:FREQ=DAILY;UNTIL=20261231T235959Z",
      }),
    );
    expect(inlineUntil.recurrence).toBe("daily");
    expect(inlineUntil.customRrule).toBe("");
    expect(inlineUntil.repeatEndMode).toBe("date");
    expect(inlineUntil.repeatUntilDate).toBe("2026-12-31");
  });
});

describe("DST edges", () => {
  it("resolves the spring-forward gap to the post-transition instant", () => {
    // 02:30 does not exist on 2026-03-08 in New York; the runtime reads it as
    // 03:30 EDT, the same instant as 07:30Z.
    const iso = localDateTimeToIso("2026-03-08T02:30");
    expect(iso).toBe("2026-03-08T07:30:00.000Z");
    expect(new Date(iso ?? "").getHours()).toBe(3);
  });

  it("keeps the fold ambiguous time on the first (EDT) occurrence", () => {
    // 01:30 happens twice on 2026-11-01; Date chooses the earlier EDT one.
    const iso = localDateTimeToIso("2026-11-01T01:30");
    expect(iso).toBe("2026-11-01T05:30:00.000Z");
    expect(new Date(iso ?? "").getTime()).toBe(
      new Date("2026-11-01T05:30:00.000Z").getTime(),
    );
  });

  it("matches the shared compatible DST policy for an explicit zone", () => {
    expect(wallDateTimeInZoneToIso("2026-03-08T02:30", NY)).toBe(
      "2026-03-08T07:30:00.000Z",
    );
    expect(wallDateTimeInZoneToIso("2026-11-01T01:30", NY)).toBe(
      "2026-11-01T05:30:00.000Z",
    );
    expect(wallDateTimeInZoneToIso("2026-07-15T09:30", NY)).toBe(
      "2026-07-15T13:30:00.000Z",
    );
  });

  it("keeps an all-day recurrence anchored to the wall date across a DST change", () => {
    const fields = scheduleFields({
      dateLocal: "2026-03-08",
      allDay: true,
      rrule: "daily",
      timezone: NY,
    });
    expect(fields.dueDate).toBe("2026-03-08");
    expect(fields.dtstartLocal).toBe("2026-03-08");
    expect(fields.dueAt).toBeNull();
    expect(fields).not.toHaveProperty("timezone");
  });
});

describe("reminder form change detection", () => {
  const base = {
    selection: "custom",
    customOffset: "-30",
    allDay: false,
    reminderTime: "09:00",
  };

  it("detects an edited custom offset even when the select stays custom", () => {
    expect(
      reminderFormChanged({ ...base, customOffset: "-5" }, base),
    ).toBe(true);
  });

  it("does not report an unchanged custom reminder", () => {
    expect(reminderFormChanged({ ...base }, base)).toBe(false);
  });

  it("detects preset, all-day, and all-day-time changes", () => {
    expect(
      reminderFormChanged({ ...base, selection: "0" }, base),
    ).toBe(true);
    expect(
      reminderFormChanged(
        { selection: "custom", customOffset: "", allDay: true, reminderTime: "09:00" },
        { selection: "custom", customOffset: "", allDay: false, reminderTime: "09:00" },
      ),
    ).toBe(true);
    expect(
      reminderFormChanged(
        { selection: "custom", customOffset: "", allDay: true, reminderTime: "14:30" },
        { selection: "custom", customOffset: "", allDay: true, reminderTime: "09:00" },
      ),
    ).toBe(true);
  });
});

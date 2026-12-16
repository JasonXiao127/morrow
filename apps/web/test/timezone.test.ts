import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatTaskDate,
  formatTimestamp,
  taskTimeLabel,
} from "../src/lib/format.js";
import {
  customReminderOffset,
  localDateTimeToIso,
  reminderSelectValue,
} from "../src/lib/schedule.js";
import {
  detectedTimezone,
  localTimeFor,
  timezoneList,
} from "../src/lib/timezone.js";

describe("timezone helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports the browser-resolved timezone", () => {
    expect(detectedTimezone()).toBe(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    expect(detectedTimezone()).toBeTruthy();
  });

  it("lists the current zone exactly once", () => {
    const zones = timezoneList();
    expect(zones).toContain(detectedTimezone());
    expect(zones.filter((zone) => zone === detectedTimezone())).toHaveLength(
      1,
    );
    expect(new Set(zones).size).toBe(zones.length);
  });

  it("always includes UTC exactly once, sorted, even when supportedValuesOf omits it", () => {
    vi.spyOn(Intl, "supportedValuesOf").mockImplementation(() => [
      "Africa/Abidjan",
      "Europe/London",
      "Europe/Berlin",
    ]);

    const zones = timezoneList();
    expect(zones.filter((zone) => zone === "UTC")).toHaveLength(1);
    expect(zones).toContain(detectedTimezone());
    expect(new Set(zones).size).toBe(zones.length);
    expect(zones).toEqual([...zones].sort((a, b) => a.localeCompare(b)));
  });

  it("falls back to a short list when supportedValuesOf is unavailable", () => {
    vi.spyOn(Intl, "supportedValuesOf").mockImplementation(() => {
      throw new Error("not supported");
    });

    const expected = Array.from(
      new Set([
        detectedTimezone(),
        "UTC",
        "Europe/London",
        "Europe/Berlin",
        "America/New_York",
        "America/Los_Angeles",
      ]),
    );
    expect(timezoneList()).toEqual(expected);
  });

  it("formats the current time in another zone", () => {
    const expected = new Intl.DateTimeFormat(undefined, {
      timeZone: "Europe/Berlin",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date());
    expect(localTimeFor("Europe/Berlin")).toBe(expected);
  });

  it("returns an em dash for unknown or empty zones", () => {
    expect(localTimeFor("Mars/Olympus")).toBe("—");
    expect(localTimeFor("")).toBe("—");
  });

  it("keeps spring-forward gap times on the post-transition offset", () => {
    expect(localDateTimeToIso("2026-03-08T02:30")).toBe(
      "2026-03-08T07:30:00.000Z",
    );
    expect(localDateTimeToIso("2026-03-08T01:30")).toBe(
      "2026-03-08T06:30:00.000Z",
    );
  });

  it("keeps fall-back fold times on the first occurrence", () => {
    expect(localDateTimeToIso("2026-11-01T01:30")).toBe(
      "2026-11-01T05:30:00.000Z",
    );
    expect(localDateTimeToIso("2026-11-01T02:30")).toBe(
      "2026-11-01T07:30:00.000Z",
    );
  });

  it("labels task times in the account timezone, not the browser zone", () => {
    const dueAt = "2026-11-02T23:00:00.000Z";
    const task = { allDay: false, dueAt } as never;
    expect(taskTimeLabel(task, "UTC")).toBe("11:00 PM");
    expect(formatTaskDate(task, "UTC")).toContain("Nov 2");
    expect(formatTaskDate(task, "Asia/Tokyo")).toContain("Nov 3");
    expect(formatTimestamp(dueAt, "UTC")).toContain("11:00 PM");
    expect(formatTimestamp(dueAt, "Asia/Tokyo")).toContain("Nov 3");
  });

  it("selects Custom for a non-preset reminder offset", () => {
    expect(
      reminderSelectValue({ remindAt: "2026-11-02T08:30:00.000Z", remindOffsetMinutes: -30 }),
    ).toBe("custom");
    expect(
      customReminderOffset({
        remindAt: "2026-11-02T08:30:00.000Z",
        remindOffsetMinutes: -30,
      }),
    ).toBe("-30");
    expect(
      reminderSelectValue({ remindAt: "2026-11-02T09:00:00.000Z", remindOffsetMinutes: -60 }),
    ).toBe("-60");
    expect(
      reminderSelectValue({ remindAt: null, remindOffsetMinutes: null }),
    ).toBe("none");
  });
});

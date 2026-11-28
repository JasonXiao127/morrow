import { describe, expect, it } from "vitest";
import {
  defaultTaskOccurrenceKey,
  TASK_SORT_TS_MAX,
  todayKeyInTz,
} from "../src/index.js";

describe("defaultTaskOccurrenceKey", () => {
  it("uses the wall date for an all-day occurrence, never the UTC instant", () => {
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: 1,
          next_occurrence_at: "2026-11-02T09:00:00.000Z",
          next_occurrence_local: "2026-11-02",
          due_date: "2026-11-01",
        },
        "America/New_York",
      ),
    ).toBe("2026-11-02");
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: true,
          next_occurrence_at: "2026-11-02T09:00:00.000Z",
          next_occurrence_local: "2026-11-02T09:00:00",
        },
        "UTC",
      ),
    ).toBe("2026-11-02");
  });

  it("prefers due_date over next_occurrence_at for all-day rows", () => {
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: 1,
          next_occurrence_at: "2026-11-02T09:00:00.000Z",
          due_date: "2026-10-31",
        },
        "UTC",
      ),
    ).toBe("2026-10-31");
  });

  it("derives the local wall date from a resolved all-day instant", () => {
    // 02:00 UTC is still the previous evening in New York.
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: 1,
          next_occurrence_at: "2026-11-02T02:00:00.000Z",
        },
        "America/New_York",
      ),
    ).toBe("2026-11-01");
  });

  it("falls back to today in the task timezone for an undated all-day row", () => {
    expect(
      defaultTaskOccurrenceKey({ all_day: 1 }, "Asia/Tokyo"),
    ).toBe(todayKeyInTz("Asia/Tokyo"));
  });

  it("prefers the scheduled instant for timed tasks", () => {
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: 0,
          next_occurrence_at: "2026-11-02T09:00:00.000Z",
          due_at: "2026-11-01T09:00:00.000Z",
          due_date: "2026-10-31",
        },
        "UTC",
      ),
    ).toBe("2026-11-02T09:00:00.000Z");
  });

  it("falls back through due_at and due_date for timed tasks", () => {
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: 0,
          next_occurrence_at: "not-a-timestamp",
          due_at: "2026-11-01T09:00:00.000Z",
          due_date: "2026-10-31",
        },
        "UTC",
      ),
    ).toBe("2026-11-01T09:00:00.000Z");
    expect(
      defaultTaskOccurrenceKey(
        {
          all_day: 0,
          due_at: "not-a-timestamp",
          due_date: "2026-10-31T12:00:00",
        },
        "UTC",
      ),
    ).toBe("2026-10-31");
  });

  it("uses today in the task timezone when a timed row has no date", () => {
    expect(
      defaultTaskOccurrenceKey({ all_day: 0 }, "Europe/Berlin"),
    ).toBe(todayKeyInTz("Europe/Berlin"));
  });

  it("keeps the shared no-date sort sentinel safe for better-sqlite3", () => {
    expect(TASK_SORT_TS_MAX).toBe(8_000_000_000_000_000);
    expect(Number.isSafeInteger(TASK_SORT_TS_MAX)).toBe(true);
  });
});

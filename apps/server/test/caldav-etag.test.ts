/**
 * Representation ETag cache regressions: the signature must cover every
 * serialized field, including fields that change without a rev bump.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { clearCalDavEtagCache, etagFor } from "../src/caldavEtag.js";
import type { CalTask } from "../src/caldavCore.js";

const BASE: CalTask = {
  id: "01900000-0000-7000-8000-000000000201",
  user_id: "01900000-0000-7000-8000-0000000000a1",
  list_id: null,
  ical_uid: "etag-cache@example.test",
  caldav_href: "etag-cache.ics",
  ical_sequence: 1,
  title: "ETag cache task",
  notes: null,
  status: "open",
  priority: 0,
  due_at: "2026-11-10T09:30:00.000Z",
  due_date: null,
  all_day: 0,
  timezone: "UTC",
  remind_at: "2026-11-10T09:00:00.000Z",
  reminder_time_local: null,
  remind_offset_minutes: null,
  dtstart_local: "2026-11-10T09:00:00",
  next_occurrence_at: "2026-11-10T09:30:00.000Z",
  next_occurrence_local: "2026-11-10T09:30:00",
  rrule: "FREQ=DAILY",
  recurrence_until_utc: null,
  recurrence_until_date: null,
  recurrence_count: null,
  occurrence_seq: 0,
  wkst: null,
  recurrence_mode: "schedule",
  clamp_policy: "skip",
  series_ended_at: null,
  completed_at: null,
  attachments_json: null,
  exdates_json: null,
  recurrence_id: null,
  recurrence_range: null,
  recurrence_timing_patched: false,
  rev: 3,
  created_at: "2026-11-02T12:00:00.000Z",
  updated_at: "2026-11-02T12:00:00.000Z",
};

beforeEach(() => {
  clearCalDavEtagCache();
});

describe("CalDAV ETag cache signature", () => {
  it("changes after a rev-less scheduler clear of remind_at/next_occurrence_at", () => {
    const before = etagFor(BASE);
    const after = etagFor({
      ...BASE,
      remind_at: null,
      next_occurrence_at: null,
    });
    expect(after).not.toBe(before);
    // Unchanged inputs still reuse the same hash.
    expect(etagFor(BASE)).toBe(before);
  });

  it("changes for serialized edits that keep rev and updated_at fixed", () => {
    const baseline = etagFor(BASE);
    expect(etagFor({ ...BASE, title: "Retitled" })).not.toBe(baseline);
    expect(etagFor({ ...BASE, notes: "New notes" })).not.toBe(baseline);
    expect(
      etagFor({ ...BASE, due_at: "2026-11-10T10:00:00.000Z" }),
    ).not.toBe(baseline);
    expect(
      etagFor({ ...BASE, rrule: "FREQ=WEEKLY;INTERVAL=2" }),
    ).not.toBe(baseline);
    expect(
      etagFor({ ...BASE, recurrence_count: 5 }),
    ).not.toBe(baseline);
    expect(
      etagFor({ ...BASE, updated_at: "2026-11-03T12:00:00.000Z" }),
    ).not.toBe(baseline);
    expect(
      etagFor({ ...BASE, attachments_json: '[{"id":"a","filename":"f.txt","mimeType":"text/plain","bytes":1}]' }),
    ).not.toBe(baseline);
    expect(
      etagFor({ ...BASE, exdates_json: '["2026-11-11T09:30:00.000Z"]' }),
    ).not.toBe(baseline);
  });

  it("changes for a high-base-rev virtual exception title/DUE edit", () => {
    const virtual = {
      ...BASE,
      caldav_href: "etag-cache~ex.ics",
      recurrence_id: "2026-11-10T09:30:00.000Z",
      rrule: null,
      recurrence_until_utc: null,
      recurrence_until_date: null,
      recurrence_count: null,
      rev: 20,
      // Keep the combined rev and updated_at fixed to prove the title/DUE
      // fields themselves are part of the signature.
      updated_at: "2026-11-05T10:00:00.000Z",
    } satisfies CalTask;
    const before = etagFor(virtual);
    expect(
      etagFor({ ...virtual, title: "Edited occurrence" }),
    ).not.toBe(before);
    expect(
      etagFor({ ...virtual, due_at: "2026-11-10T12:00:00.000Z" }),
    ).not.toBe(before);
  });
});

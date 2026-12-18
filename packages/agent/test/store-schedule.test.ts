/**
 * Store schedule invariants (A4).
 *
 * The agent store keeps its own copy of the task write path. It never received
 * the `seriesAnchorChanged` guard, so a timezone- or offset-only edit rewound a
 * live series to DTSTART, and its advance never re-armed `remind_at` or cleared
 * it on a one-off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId, TASK_SORT_TS_MAX } from "@morrow/shared";
import { TaskStore } from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const NOW = "2026-11-02T12:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

function seed(): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  const db = database.sqlite;
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
  ).run(USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
     VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
  ).run(LIST_ID, USER_ID, NOW, NOW);
  return database;
}

/** A daily 09:00 series with a 10 minute reminder offset. */
function createSeries(store: TaskStore, extra: Record<string, unknown> = {}) {
  return store.createTask({
    title: "Standup",
    listId: LIST_ID,
    rrule: "FREQ=DAILY",
    dtstartLocal: "2026-11-01T09:00:00",
    timezone: "UTC",
    remindOffsetMinutes: -10,
    ...extra,
  });
}

describe("agent store schedule handling", () => {
  it("re-arms the reminder when a series advances", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);

    expect(created.nextOccurrenceAt).toBe("2026-11-01T09:00:00.000Z");
    expect(created.remindAt).toBe("2026-11-01T08:50:00.000Z");

    const done = store.completeTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );

    expect(done.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");
    expect(done.after.remindAt).toBe("2026-11-03T08:50:00.000Z");
  });

  it("does not rewind a live series on a timezone-only edit", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    const done = store.completeTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );
    expect(done.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");

    const patched = store.updateTask(
      created.id,
      { timezone: "America/New_York" },
      done.after.rev,
    );

    // The stored occurrence survives; deriveReminder would have returned the
    // first DTSTART occurrence (2026-11-01).
    expect(patched.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");
  });

  it("re-resolves the reminder for the stored occurrence on an offset edit", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    const done = store.completeTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );

    const patched = store.updateTask(
      created.id,
      { remindOffsetMinutes: -30 },
      done.after.rev,
    );

    expect(patched.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");
    expect(patched.after.remindAt).toBe("2026-11-03T08:30:00.000Z");
  });

  it("re-anchors when the rule itself changes", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    const done = store.completeTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );

    const patched = store.updateTask(
      created.id,
      { dtstartLocal: "2026-12-01T09:00:00" },
      done.after.rev,
    );

    expect(patched.after.nextOccurrenceAt).toBe("2026-12-01T09:00:00.000Z");
  });

  it("does not re-anchor a live series when an update echoes unchanged schedule fields", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const created = store.createTask({
        title: "Echo series",
        listId: LIST_ID,
        dueAt: "2026-11-01T09:00:00.000Z",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-11-01T09:00:00",
        timezone: "UTC",
      });
      const done = store.completeTask(
        created.id,
        created.nextOccurrenceAt as string,
        created.rev,
      );
      expect(done.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");
      const beforeRow = database.sqlite
        .prepare("SELECT occurrence_seq FROM tasks WHERE id = ?")
        .get(created.id) as { occurrence_seq: number };

      const patched = store.updateTask(
        created.id,
        {
          title: "Echo series renamed",
          dueAt: "2026-11-01T09:00:00.000Z",
          dueDate: null,
          allDay: false,
          timezone: "UTC",
          rrule: "FREQ=DAILY",
          dtstartLocal: "2026-11-01T09:00:00",
        },
        done.after.rev,
      );

      expect(patched.after.title).toBe("Echo series renamed");
      expect(patched.after.nextOccurrenceAt).toBe(
        "2026-11-03T09:00:00.000Z",
      );
      const row = database.sqlite
        .prepare("SELECT occurrence_seq FROM tasks WHERE id = ?")
        .get(created.id) as { occurrence_seq: number };
      expect(row.occurrence_seq).toBe(beforeRow.occurrence_seq);
      const completions = database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
        )
        .get(created.id) as { n: number };
      expect(completions.n).toBe(1);
    } finally {
      database.close();
    }
  });

  it("clears a pinned timezone when converting a timed task to all-day", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const created = store.createTask({
        title: "Timed pinned",
        listId: LIST_ID,
        dueAt: "2026-11-03T14:00:00.000Z",
        allDay: false,
        timezone: "America/New_York",
      });
      expect(created.timezone).toBe("America/New_York");

      const patched = store.updateTask(
        created.id,
        {
          dueDate: "2026-11-05",
          dueAt: null,
          allDay: true,
        },
        created.rev,
      );

      expect(patched.after.allDay).toBe(true);
      expect(patched.after.timezone).toBeNull();
      expect(patched.after.dueDate).toBe("2026-11-05");
      // The all-day reminder now resolves in the account timezone (UTC),
      // not the old pinned America/New_York zone.
      expect(patched.after.remindAt).toBe("2026-11-05T09:00:00.000Z");
    } finally {
      database.close();
    }
  });

  it("clears the armed columns when a one-off completes", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = store.createTask({
      title: "One off",
      listId: LIST_ID,
      dueAt: "2026-11-02T09:00:00.000Z",
    });
    expect(created.remindAt).toBe("2026-11-02T09:00:00.000Z");

    const done = store.completeTask(created.id, undefined, created.rev);

    expect(done.after.status).toBe("done");
    expect(done.after.remindAt).toBeNull();
    expect(done.after.nextOccurrenceAt).toBeNull();
  });

  it("clears the armed columns when a series ends", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store, { recurrenceCount: 1 });

    const done = store.completeTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );

    expect(done.after.status).toBe("done");
    expect(done.after.nextOccurrenceAt).toBeNull();
    expect(done.after.remindAt).toBeNull();
  });

  it("skips a one-off without leaving a reminder armed", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = store.createTask({
      title: "Cancel me",
      id: newId(),
      listId: LIST_ID,
      dueAt: "2026-11-03T09:00:00.000Z",
    });

    const skipped = store.skipTask(created.id, undefined, created.rev);

    expect(skipped.after.status).toBe("cancelled");
    expect(skipped.after.remindAt).toBeNull();
  });
});

describe("agent store completion parity", () => {
  it("records an all-day recurring completion with a wall-date key", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = store.createTask({
      title: "All-day standup",
      listId: LIST_ID,
      allDay: true,
      dueDate: "2026-11-01",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-01",
      timezone: "UTC",
    });
    expect(created.nextOccurrenceLocal).toBe("2026-11-01");
    expect(created.nextOccurrenceAt).toBe("2026-11-01T09:00:00.000Z");

    const done = store.completeTask(created.id, undefined, created.rev);

    expect(done.completion?.["occurrence_key"]).toBe("2026-11-01");
    const completion = database.sqlite
      .prepare(
        "SELECT occurrence_key FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
      )
      .get(created.id) as { occurrence_key: string };
    expect(completion.occurrence_key).toBe("2026-11-01");
  });

  it("clears a snooze when a recurring task advances", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    const until = new Date(Date.now() + 3_600_000).toISOString();

    const snoozed = store.snoozeTask(created.id, until, created.rev);
    expect(snoozed.after.snoozedUntil).toBe(until);

    const done = store.completeTask(
      created.id,
      created.nextOccurrenceAt as string,
      snoozed.after.rev,
    );

    expect(done.after.snoozedUntil).toBeNull();
    expect(done.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");
    const row = database.sqlite
      .prepare("SELECT snoozed_until FROM tasks WHERE id = ?")
      .get(created.id) as { snoozed_until: string | null };
    expect(row.snoozed_until).toBeNull();
  });

  it("does not set completed_at on a continuing skip", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);

    const skipped = store.skipTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );

    expect(skipped.after.completedAt).toBeNull();
    expect(skipped.after.nextOccurrenceAt).toBe("2026-11-03T09:00:00.000Z");
  });

  it("leaves an existing completed_at untouched on a continuing skip", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    const prior = "2026-10-01T00:00:00.000Z";
    database.sqlite
      .prepare("UPDATE tasks SET completed_at = ? WHERE id = ?")
      .run(prior, created.id);

    const skipped = store.skipTask(
      created.id,
      created.nextOccurrenceAt as string,
      created.rev,
    );

    expect(skipped.after.completedAt).toBe(prior);
  });

  it("sets completed_at when a completion or a skip ends the series", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const completed = createSeries(store, { recurrenceCount: 1 });
    const done = store.completeTask(
      completed.id,
      completed.nextOccurrenceAt as string,
      completed.rev,
    );
    expect(done.after.completedAt).not.toBeNull();
    expect(done.after.seriesEndedAt).not.toBeNull();

    const skippedSeries = createSeries(store, { recurrenceCount: 1 });
    const skipped = store.skipTask(
      skippedSeries.id,
      skippedSeries.nextOccurrenceAt as string,
      skippedSeries.rev,
    );
    expect(skipped.after.completedAt).not.toBeNull();
    expect(skipped.after.seriesEndedAt).not.toBeNull();
  });
});

describe("agent store inbox view and search escaping", () => {
  it("matches the REST inbox predicate and excludes dated/done tasks", () => {
    const database = seed();
    const db = database.sqlite;
    const workListId = newId();
    db.prepare(
      `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
       VALUES (?, ?, 'Work', 'V00000000000001', 0, 1, ?, ?)`,
    ).run(workListId, USER_ID, NOW, NOW);
    const store = new TaskStore(db);

    const inboxTask = store.createTask({ title: "Inbox task", listId: LIST_ID });
    const listTask = store.createTask({ title: "List task", listId: workListId });
    const dated = store.createTask({
      title: "Dated task",
      listId: LIST_ID,
      dueDate: "2026-11-10",
    });
    const completed = store.createTask({
      title: "Completed task",
      listId: LIST_ID,
    });
    store.completeTask(completed.id, undefined, completed.rev);

    const ids = store
      .listTasks({ view: "inbox", status: "all" })
      .map((task) => task.id)
      .sort();
    const expected = (
      db
        .prepare(
          `SELECT id FROM tasks
            WHERE status = 'open' AND list_id IS NULL
              AND sort_day_key IS NULL AND sort_ts = ?
              AND deleted_at IS NULL
            ORDER BY id`,
        )
        .all(TASK_SORT_TS_MAX) as Array<{ id: string }>
    )
      .map((row) => row.id)
      .sort();

    expect(ids).toEqual(expected);
    expect(ids).toContain(inboxTask.id);
    // v1.1: a list-assigned undated task belongs to its list, not Inbox.
    expect(ids).not.toContain(listTask.id);
    expect(ids).not.toContain(dated.id);
    expect(ids).not.toContain(completed.id);
  });

  it("treats % and _ as literal search characters", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const literal = store.createTask({
      title: "100%_test literal",
      listId: LIST_ID,
    });
    store.createTask({ title: "100Xtest wildcard", listId: LIST_ID });
    store.createTask({ title: "100%Xtest mixed", listId: LIST_ID });

    expect(store.searchTasks("100%_test").map((task) => task.id)).toEqual([
      literal.id,
    ]);
  });

  it("does not treat an underscore as a single-character wildcard", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const literal = store.createTask({ title: "foo_bar", listId: LIST_ID });
    store.createTask({ title: "fooXbar", listId: LIST_ID });

    expect(store.searchTasks("foo_bar").map((task) => task.id)).toEqual([
      literal.id,
    ]);
  });

  it("escapes a backslash literally instead of as an ESCAPE prefix", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const literal = store.createTask({ title: "a\\b", listId: LIST_ID });
    store.createTask({ title: "ab", listId: LIST_ID });

    expect(store.searchTasks("a\\b").map((task) => task.id)).toEqual([
      literal.id,
    ]);
  });
});

describe("agent store write parity", () => {
  it("rejects snoozing a task that is no longer open", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = store.createTask({ title: "Close me", listId: LIST_ID });
    store.completeTask(created.id, undefined, created.rev);
    expect(() =>
      store.snoozeTask(
        created.id,
        new Date(Date.now() + 3_600_000).toISOString(),
      ),
    ).toThrowError(/open task/);
  });

  it("rejects completing or skipping a task that is no longer open", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const completed = store.createTask({ title: "Done", listId: LIST_ID });
    store.completeTask(completed.id, undefined, completed.rev);
    expect(() =>
      store.completeTask(completed.id, undefined, completed.rev + 1),
    ).toThrowError(/open task/);
    expect(() =>
      store.skipTask(completed.id, undefined, completed.rev + 1),
    ).toThrowError(/open task/);

    const skipped = store.createTask({ title: "Skipped", listId: LIST_ID });
    store.skipTask(skipped.id, undefined, skipped.rev);
    expect(() =>
      store.completeTask(skipped.id, undefined, skipped.rev + 1),
    ).toThrowError(/open task/);
  });

  it("rejects COUNT and UNTIL together before writing", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    expect(() =>
      store.updateTask(
        created.id,
        {
          recurrenceCount: 3,
          recurrenceUntilDate: "2026-12-01",
        },
        created.rev,
      ),
    ).toThrowError(/mutually exclusive/);
    const row = database.sqlite
      .prepare("SELECT recurrence_count, recurrence_until_date FROM tasks WHERE id = ?")
      .get(created.id) as {
      recurrence_count: number | null;
      recurrence_until_date: string | null;
    };
    expect(row).toEqual({
      recurrence_count: null,
      recurrence_until_date: null,
    });
  });

  it("rejects an invalid RRULE before writing", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = createSeries(store);
    expect(() =>
      store.updateTask(created.id, { rrule: "FREQ=NOPE" }, created.rev),
    ).toThrowError(/invalid|frequency|FREQ/i);
    const row = database.sqlite
      .prepare("SELECT rrule FROM tasks WHERE id = ?")
      .get(created.id) as { rrule: string };
    expect(row.rrule).toBe("FREQ=DAILY");
  });

  it("rejects a snooze time in the past", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = store.createTask({ title: "Snooze me", listId: LIST_ID });
    expect(() =>
      store.snoozeTask(created.id, "2020-01-01T00:00:00.000Z", created.rev),
    ).toThrowError(/future/);
  });

  it("attributes user-approved proposal writes to the user", () => {
    const database = seed();
    const store = new TaskStore(database.sqlite);
    const created = store.createTask({ title: "Apply me", listId: LIST_ID });
    store.withActor("user").updateTask(
      created.id,
      { title: "Applied" },
      created.rev,
    );
    const row = database.sqlite
      .prepare("SELECT updated_by FROM tasks WHERE id = ?")
      .get(created.id) as { updated_by: string };
    expect(row.updated_by).toBe("user");
  });
});

describe("sort key robustness", () => {
  it("survives a malformed stored sort key", () => {
    const database = seed();
    const now = NOW;
    // A client can send any `sortKey` string; a 15 character key would make
    // sortKeyAfter throw and block every later create.
    database.sqlite
      .prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day,
            recurrence_mode, clamp_policy, occurrence_seq, missed_count,
            sort_key, rev, created_at, updated_at)
         VALUES (?, ?, ?, 'Bad key', 'open', 0, 0, 'schedule', 'skip', 0, 0,
                 'V00000000000000', 1, ?, ?)`,
      )
      .run(newId(), USER_ID, LIST_ID, now, now);

    const store = new TaskStore(database.sqlite);
    const created = store.createTask({ title: "Still creatable", listId: LIST_ID });
    expect(created.id).toBeTruthy();
  });
});

describe("agent reminder_disabled and explicit trigger parity", () => {
  it("maintains reminder_disabled on create, update, and snooze", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const read = (id: string) =>
        database.sqlite
          .prepare(
            "SELECT reminder_disabled, remind_at, reminder_time_local, snoozed_until FROM tasks WHERE id = ?",
          )
          .get(id) as {
          reminder_disabled: number;
          remind_at: string | null;
          reminder_time_local: string | null;
          snoozed_until: string | null;
        };

      const disabled = store.createTask({
        title: "No reminder",
        listId: LIST_ID,
        dueAt: "2026-11-03T09:00:00.000Z",
        remindAt: null,
      });
      expect(read(disabled.id)).toMatchObject({
        reminder_disabled: 1,
        remind_at: null,
      });

      store.updateTask(disabled.id, {
        remindAt: "2026-11-03T08:00:00.000Z",
      });
      expect(read(disabled.id)).toMatchObject({
        reminder_disabled: 0,
        remind_at: "2026-11-03T08:00:00.000Z",
      });

      store.updateTask(disabled.id, { remindAt: null });
      expect(read(disabled.id)).toMatchObject({
        reminder_disabled: 1,
        remind_at: null,
      });

      store.updateTask(disabled.id, { reminderTimeLocal: "07:30" });
      expect(read(disabled.id)).toMatchObject({
        reminder_disabled: 0,
        reminder_time_local: "07:30:00",
      });

      const snoozeTarget = store.createTask({
        title: "Snooze disabled",
        listId: LIST_ID,
        dueAt: "2026-11-04T09:00:00.000Z",
        remindAt: null,
      });
      store.snoozeTask(
        snoozeTarget.id,
        "2030-01-01T00:00:00.000Z",
        snoozeTarget.rev,
      );
      expect(read(snoozeTarget.id)).toMatchObject({
        reminder_disabled: 0,
        snoozed_until: "2030-01-01T00:00:00.000Z",
      });
    } finally {
      database.close();
    }
  });

  it("preserves an explicit remind_at across a timezone-only update", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const recurring = createSeries(store, {
        remindAt: "2026-11-03T20:00:00.000Z",
      });
      const patched = store.updateTask(
        recurring.id,
        { timezone: "Asia/Tokyo" },
        recurring.rev,
      );
      expect(patched.after.remindAt).toBe("2026-11-03T20:00:00.000Z");

      const allDay = store.createTask({
        title: "Explicit all-day trigger",
        listId: LIST_ID,
        allDay: true,
        dueDate: "2026-11-03",
        remindAt: "2026-11-03T20:00:00.000Z",
      });
      const patchedAllDay = store.updateTask(
        allDay.id,
        { timezone: "Asia/Tokyo" },
        allDay.rev,
      );
      expect(patchedAllDay.after.remindAt).toBe("2026-11-03T20:00:00.000Z");
    } finally {
      database.close();
    }
  });

  it("normalizes a legacy HH:mm reminder time on an all-day timezone update", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const created = store.createTask({
        title: "Legacy HH:mm all-day series",
        listId: LIST_ID,
        allDay: true,
        dueDate: "2026-11-03",
        timezone: "UTC",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-11-03",
        reminderTimeLocal: "09:00:00",
      });
      database.sqlite
        .prepare("UPDATE tasks SET reminder_time_local = '09:00' WHERE id = ?")
        .run(created.id);
      const patched = store.updateTask(
        created.id,
        { timezone: "Asia/Tokyo" },
        created.rev,
      );
      expect(patched.after.remindAt).toBe("2026-11-03T00:00:00.000Z");
      expect(patched.after.reminderTimeLocal).toBe("09:00:00");
    } finally {
      database.close();
    }
  });
});

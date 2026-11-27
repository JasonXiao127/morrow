/**
 * Store schedule invariants (A4).
 *
 * The agent store keeps its own copy of the task write path. It never received
 * the `seriesAnchorChanged` guard, so a timezone- or offset-only edit rewound a
 * live series to DTSTART, and its advance never re-armed `remind_at` or cleared
 * it on a one-off.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { TaskStore } from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const NOW = "2026-11-02T12:00:00.000Z";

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

    expect(done.after.nextOccurrenceAt).toBe("2026-11-02T09:00:00.000Z");
    expect(done.after.remindAt).toBe("2026-11-02T08:50:00.000Z");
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
    expect(done.after.nextOccurrenceAt).toBe("2026-11-02T09:00:00.000Z");

    const patched = store.updateTask(
      created.id,
      { timezone: "America/New_York" },
      done.after.rev,
    );

    // The stored occurrence survives; deriveReminder would have returned the
    // first DTSTART occurrence (2026-11-01).
    expect(patched.after.nextOccurrenceAt).toBe("2026-11-02T09:00:00.000Z");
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

    expect(patched.after.nextOccurrenceAt).toBe("2026-11-02T09:00:00.000Z");
    expect(patched.after.remindAt).toBe("2026-11-02T08:30:00.000Z");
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

/**
 * Hermes prompt context: server-side notes win over the client copy, but an
 * unsaved client scratchpad is surfaced as live text. Prompt assembly stays
 * bounded and carries the proposal-only note instructions.
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import { SnapshotService, TaskStore } from "@morrow/agent";
import {
  buildHermesContext,
  buildSystemPrompt,
} from "../src/routesHermes.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const INBOX_ID = "01900000-0000-7000-8000-000000000002";
const LIST_ID = "01900000-0000-7000-8000-000000000003";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const TODAY = "2026-12-06";
const TOMORROW = "2026-12-07";

function seed() {
  const database = openDatabase({ path: ":memory:" });
  const db = database.sqlite;
  const now = NOW.toISOString();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
  ).run(USER_ID, now, now);
  db.prepare(
    `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
     VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
  ).run(INBOX_ID, USER_ID, now, now);
  db.prepare(
    `INSERT INTO lists
       (id, user_id, name, sort_key, is_inbox, header_note, rev, created_at, updated_at)
     VALUES (?, ?, 'Travel', 'V00000000000001', 0, 'Packing list', 1, ?, ?)`,
  ).run(LIST_ID, USER_ID, now, now);
  db.prepare(
    `INSERT INTO daily_notes (user_id, date, content, rev, created_at, updated_at)
     VALUES (?, ?, 'Today plan', 1, ?, ?)`,
  ).run(USER_ID, TODAY, now, now);
  db.prepare(
    `INSERT INTO daily_notes (user_id, date, content, rev, created_at, updated_at)
     VALUES (?, ?, 'Tomorrow plan', 1, ?, ?)`,
  ).run(USER_ID, TOMORROW, now, now);
  const task = db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, notes, status, priority, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'open', 0, ?, 1, 'UTC', 0, 'schedule', 'skip', 0,
        ?, 1, ?, ?)`,
  );
  task.run(
    "01900000-0000-7000-8000-000000000010",
    USER_ID,
    LIST_ID,
    "Dentist",
    "Bring insurance card",
    "2026-12-08",
    "V00000000000002",
    now,
    now,
  );
  task.run(
    "01900000-0000-7000-8000-000000000011",
    USER_ID,
    LIST_ID,
    "Flight",
    null,
    "2026-12-20",
    "V00000000000003",
    now,
    now,
  );
  task.run(
    "01900000-0000-7000-8000-000000000012",
    USER_ID,
    INBOX_ID,
    "Overdue thing",
    null,
    "2026-12-05",
    "V00000000000004",
    now,
    now,
  );
  // Inbox = unfiled and undated.
  task.run(
    "01900000-0000-7000-8000-000000000013",
    USER_ID,
    null,
    "Unsorted idea",
    null,
    null,
    "V00000000000005",
    now,
    now,
  );
  return database;
}

describe("hermes prompt context", () => {
  it("merges server note truth with a newer client scratchpad", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const workspace = new SnapshotService(store).getWorkspace({ now: NOW });
      const context = buildHermesContext(store, workspace, {
        activeView: "calendar",
        activeListId: LIST_ID,
        activeDate: TOMORROW,
        selectedItemId: "01900000-0000-7000-8000-000000000010",
        dailyNote: "Unsaved client note",
        listHeaderNote: "Ignored client note",
      });

      expect(context.activeListName).toBe("Travel");
      expect(context.activeDate).toBe(TOMORROW);
      expect(context.todayNote).toBe("Today plan");
      expect(context.activeDateNote).toBe("Tomorrow plan");
      expect(context.listHeaderNote).toBe("Packing list");
      expect(context.clientDailyNote).toBe("Unsaved client note");
      expect(context.selectedItemTitle).toBe("Dentist");
      expect(context.selectedItemNotes).toBe("Bring insurance card");

      const prompt = buildSystemPrompt(workspace, context);
      expect(prompt).toContain("Active view: calendar");
      expect(prompt).toContain("Active list: Travel");
      expect(prompt).toContain(`Scratchpad for ${TOMORROW}: Tomorrow plan`);
      expect(prompt).toContain("Today's scratchpad (2026-12-06): Today plan");
      expect(prompt).toContain("Active list header note: Packing list");
      expect(prompt).toContain("Live scratchpad text from the client");
      expect(prompt).toContain("Unsaved client note");
      expect(prompt).toContain("Inbox open items: 1");
      expect(prompt).toContain("Overdue open items: 1");
      expect(prompt).toContain("This week's open reminders");
      const weekSection = prompt.slice(
        prompt.indexOf("This week's open reminders"),
        prompt.indexOf("Upcoming deadlines after"),
      );
      expect(weekSection).toContain("“Dentist”");
      expect(weekSection).not.toContain("“Flight”");
      expect(prompt).toContain("Upcoming deadlines after 2026-12-13");
      expect(prompt).toContain("“Flight”");
      expect(prompt).toContain("update_task_note");
      expect(prompt).toContain("update_daily_note");
      expect(prompt).toContain("update_list_note");
      expect(prompt).toContain(
        "Never delete or rewrite user notes unless asked",
      );
      expect(prompt).toContain("summarize or plan my day");
    } finally {
      database.close();
    }
  });
});

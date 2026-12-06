/**
 * Contextual note and reopen proposals: normalize, atomic apply, activity
 * snapshots, optimistic conflict checks, and undo. No direct note-write tool
 * exists, so every mutation here goes through an approved proposal.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  QuotaTracker,
  TaskStore,
  applyProposal,
  callTool,
  createProposal,
  normalizeItemOperations,
  previewOperations,
  undoProposal,
  type McpToolContext,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const INBOX_ID = "01900000-0000-7000-8000-000000000002";
const LIST_ID = "01900000-0000-7000-8000-000000000003";
const TASK_ID = "01900000-0000-7000-8000-000000000004";
const OTHER_TASK_ID = "01900000-0000-7000-8000-000000000005";
const NOW = "2026-11-02T12:00:00.000Z";
const NOTE_DATE = "2026-11-02";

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
  ).run(INBOX_ID, USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO lists
       (id, user_id, name, sort_key, is_inbox, mode, pinned, header_note,
        rev, created_at, updated_at)
     VALUES (?, ?, 'Travel', 'V00000000000001', 0, 'checklist', 1, 'Pack',
        1, ?, ?)`,
  ).run(LIST_ID, USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, notes, status, priority, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, ?, 'Milk', 'first line', 'open', 0, '2026-11-03', 1,
        'UTC', 0, 'schedule', 'skip', 0, 'V00000000000002', 1, ?, ?)`,
  ).run(TASK_ID, USER_ID, LIST_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, status, priority, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, ?, 'Bread', 'open', 0, '2026-11-04', 1,
        'UTC', 0, 'schedule', 'skip', 0, 'V00000000000003', 1, ?, ?)`,
  ).run(OTHER_TASK_ID, USER_ID, LIST_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO daily_notes (user_id, date, content, rev, created_at, updated_at)
     VALUES (?, ?, 'Morning plan', 2, ?, ?)`,
  ).run(USER_ID, NOTE_DATE, NOW, NOW);
  return database;
}

function toolContext(database: MorrowDatabase): McpToolContext {
  return {
    store: new TaskStore(database.sqlite),
    quotas: new QuotaTracker(),
    auth: {
      tokenId: "primary",
      userId: USER_ID,
      scopes: ["read", "write", "propose"],
    },
    sessionId: "session-contextual-operations",
    actorId: "assistant",
    now: new Date(NOW),
  };
}

function taskRow(database: MorrowDatabase) {
  return database.sqlite
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(TASK_ID) as Record<string, unknown>;
}

function dailyNoteRow(database: MorrowDatabase, date = NOTE_DATE) {
  return database.sqlite
    .prepare("SELECT * FROM daily_notes WHERE user_id = ? AND date = ?")
    .get(USER_ID, date) as Record<string, unknown> | undefined;
}

function listRow(database: MorrowDatabase) {
  return database.sqlite
    .prepare("SELECT * FROM lists WHERE id = ?")
    .get(LIST_ID) as Record<string, unknown>;
}

async function proposeAndApply(
  ctx: McpToolContext,
  operations: Array<Record<string, unknown>>,
): Promise<{ proposalId: string; batchId: string }> {
  const proposed = await callTool(ctx, "morrow_propose_changes", {
    summary: "contextual proposal",
    operations,
  });
  if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
  const proposalId = (proposed.data as { proposalId: string }).proposalId;
  const proposal = ctx.store.getProposal(proposalId);
  if (!proposal) throw new Error("proposal missing");
  const applied = applyProposal(ctx.store, proposalId, {
    actorId: USER_ID,
    baseRev: proposal.baseRev ?? undefined,
  });
  return { proposalId, batchId: applied.batchId };
}

describe("contextual note proposals", () => {
  it("appends and replaces a task note, with undo restoring the original", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const appended = await proposeAndApply(ctx, [
        {
          kind: "update_task_note",
          taskId: TASK_ID,
          note: "second line",
          mode: "append",
        },
      ]);
      expect(taskRow(database)["notes"]).toBe("first line\nsecond line");
      undoProposal(ctx.store, appended.proposalId, USER_ID);
      expect(taskRow(database)["notes"]).toBe("first line");

      const replaced = await proposeAndApply(ctx, [
        {
          kind: "update_task_note",
          itemId: TASK_ID,
          note: "only line",
          mode: "replace",
        },
      ]);
      expect(taskRow(database)["notes"]).toBe("only line");
      undoProposal(ctx.store, replaced.proposalId, USER_ID);
      expect(taskRow(database)["notes"]).toBe("first line");
    } finally {
      database.close();
    }
  });

  it("appends to a daily note and undo restores the previous content", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const applied = await proposeAndApply(ctx, [
        {
          kind: "update_daily_note",
          date: NOTE_DATE,
          content: "Second thought",
          mode: "append",
        },
      ]);
      expect(dailyNoteRow(database)?.content).toBe(
        "Morning plan\nSecond thought",
      );
      undoProposal(ctx.store, applied.proposalId, USER_ID);
      expect(dailyNoteRow(database)?.content).toBe("Morning plan");
      expect(dailyNoteRow(database)?.rev).toBe(4);
    } finally {
      database.close();
    }
  });

  it("deletes the row on an empty replace and undo restores it", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const applied = await proposeAndApply(ctx, [
        {
          kind: "update_daily_note",
          date: NOTE_DATE,
          content: "",
          mode: "replace",
        },
      ]);
      expect(dailyNoteRow(database)).toBeUndefined();
      undoProposal(ctx.store, applied.proposalId, USER_ID);
      expect(dailyNoteRow(database)?.content).toBe("Morning plan");
    } finally {
      database.close();
    }
  });

  it("updates a list header note by name and undo leaves other columns alone", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const applied = await proposeAndApply(ctx, [
        {
          kind: "update_list_note",
          listName: "Travel",
          content: "Sleeping bag",
          mode: "append",
        },
      ]);
      expect(listRow(database)["header_note"]).toBe("Pack\nSleeping bag");
      expect(listRow(database)["name"]).toBe("Travel");
      expect(listRow(database)["mode"]).toBe("checklist");
      expect(listRow(database)["pinned"]).toBe(1);
      undoProposal(ctx.store, applied.proposalId, USER_ID);
      expect(listRow(database)["header_note"]).toBe("Pack");
      expect(listRow(database)["mode"]).toBe("checklist");
      expect(listRow(database)["pinned"]).toBe(1);
    } finally {
      database.close();
    }
  });

  it("reopens a completed task and undo restores the completion row", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      ctx.store.completeTask(TASK_ID);
      expect(taskRow(database)["status"]).toBe("done");
      const applied = await proposeAndApply(ctx, [
        { kind: "uncomplete_task", taskId: TASK_ID },
      ]);
      expect(taskRow(database)["status"]).toBe("open");
      expect(taskRow(database)["completed_at"]).toBeNull();
      const liveAfterReopen = database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
        )
        .get(TASK_ID) as { n: number };
      expect(liveAfterReopen.n).toBe(0);

      undoProposal(ctx.store, applied.proposalId, USER_ID);
      expect(taskRow(database)["status"]).toBe("done");
      expect(taskRow(database)["completed_at"]).not.toBeNull();
      const liveAfterUndo = database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
        )
        .get(TASK_ID) as { n: number };
      expect(liveAfterUndo.n).toBe(1);
    } finally {
      database.close();
    }
  });

  it("rolls the whole batch back when a later operation is stale", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "atomic note batch",
        operations: [
          {
            kind: "update_task_note",
            operationId: "note",
            taskId: TASK_ID,
            baseRev: 1,
            note: "should not persist",
            mode: "replace",
          },
          {
            kind: "update_task",
            operationId: "stale",
            taskId: OTHER_TASK_ID,
            baseRev: 99,
            patch: { title: "Should not persist" },
          },
        ],
      });
      expect(() =>
        applyProposal(ctx.store, proposal.id, {
          actorId: USER_ID,
          baseRev: proposal.baseRev ?? undefined,
        }),
      ).toThrow(expect.objectContaining({ code: "stale_revision" }));
      expect(taskRow(database)["notes"]).toBe("first line");
      expect(taskRow(database)["title"]).toBe("Milk");
      const other = database.sqlite
        .prepare("SELECT title FROM tasks WHERE id = ?")
        .get(OTHER_TASK_ID) as { title: string };
      expect(other.title).toBe("Bread");
      const noteActivity = database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM activity WHERE action = 'task.note'",
        )
        .get() as { n: number };
      expect(noteActivity.n).toBe(0);
    } finally {
      database.close();
    }
  });

  it("refuses to undo a daily note edited after apply unless forced", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const applied = await proposeAndApply(ctx, [
        {
          kind: "update_daily_note",
          date: NOTE_DATE,
          content: "From proposal",
          mode: "replace",
        },
      ]);
      database.sqlite
        .prepare(
          "UPDATE daily_notes SET content = 'Manual edit', rev = rev + 1, updated_at = ? WHERE user_id = ? AND date = ?",
        )
        .run(NOW, USER_ID, NOTE_DATE);

      expect(() => undoProposal(ctx.store, applied.proposalId, USER_ID)).toThrow(
        expect.objectContaining({ code: "undo_conflict" }),
      );
      expect(dailyNoteRow(database)?.content).toBe("Manual edit");
      undoProposal(ctx.store, applied.proposalId, USER_ID, { force: true });
      expect(dailyNoteRow(database)?.content).toBe("Morning plan");
    } finally {
      database.close();
    }
  });
});

describe("contextual operation normalization and previews", () => {
  it("validates note fields and resolves the active list", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const operations = normalizeItemOperations(store, [
        {
          kind: "update_task_note",
          taskId: TASK_ID,
          note: "another",
          mode: "append",
        },
        {
          kind: "update_daily_note",
          date: NOTE_DATE,
          content: "Evening review",
        },
        {
          kind: "update_list_note",
          listName: "Travel",
          content: "Passport",
          mode: "append",
        },
        { kind: "uncomplete_task", itemId: TASK_ID },
      ]);
      expect(operations.map((operation) => operation.kind)).toEqual([
        "update_task_note",
        "update_daily_note",
        "update_list_note",
        "uncomplete_task",
      ]);
      const previews = previewOperations(operations, "UTC");
      expect(previews[0]?.detail).toBe("Append to note on “Milk”");
      expect(previews[0]?.taskId).toBe(TASK_ID);
      expect(previews[1]?.detail).toBe(`Update scratchpad for ${NOTE_DATE}`);
      expect(previews[1]?.taskId).toBeNull();
      expect(previews[2]?.detail).toBe("Update note on list “Travel”");
      expect(previews[2]?.taskId).toBeNull();
      expect(previews[3]?.detail).toBe("Reopen “Milk”");
      expect(previews[3]?.after).toEqual({ status: "open" });
    } finally {
      database.close();
    }
  });

  it("rejects empty append notes, unknown lists, the inbox, and bad dates", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "update_task_note", taskId: TASK_ID, note: "  ", mode: "append" },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_note" }));
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "update_daily_note", date: "2026-02-30", content: "x" },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_date" }));
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "update_list_note", listName: "Missing", content: "x" },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_list_name" }));
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "update_list_note", listName: "Inbox", content: "x" },
        ]),
      ).toThrow(expect.objectContaining({ code: "protected_list" }));
    } finally {
      database.close();
    }
  });
});

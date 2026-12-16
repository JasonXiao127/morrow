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
  getProposalWithPreview,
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
const MEMBER_ID = "01900000-0000-7000-8000-000000000006";
const PRIVATE_LIST_ID = "01900000-0000-7000-8000-000000000007";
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

  it("shows the current note being replaced in pending proposal previews", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "replace every note",
        operations: [
          {
            kind: "update_task_note",
            operationId: "task-note",
            taskId: TASK_ID,
            note: "only line",
            mode: "replace",
          },
          {
            kind: "update_daily_note",
            operationId: "daily-note",
            date: NOTE_DATE,
            content: "shiny new plan",
            mode: "replace",
          },
          {
            kind: "update_list_note",
            operationId: "list-note",
            listId: LIST_ID,
            content: "new header",
            mode: "replace",
          },
        ],
      });
      expect(proposal.status).toBe("pending");
      expect(proposal.preview[0]?.before).toEqual({ note: "first line" });
      expect(proposal.preview[0]?.detail).toContain("Replaces note: first line");
      expect(proposal.preview[1]?.before).toEqual({ content: "Morning plan" });
      expect(proposal.preview[1]?.detail).toContain(
        "Replaces scratchpad: Morning plan",
      );
      expect(proposal.preview[2]?.before).toEqual({ content: "Pack" });
      expect(proposal.preview[2]?.detail).toContain("Replaces list note: Pack");

      // Generic update_item notes (normalized to update_task) are covered too.
      const viaUpdateItem = createProposal(ctx.store, {
        conversationId: null,
        summary: "update item notes",
        operations: normalizeItemOperations(ctx.store, [
          { kind: "update_item", itemId: TASK_ID, notes: "replacement notes" },
        ]),
      });
      expect(viaUpdateItem.preview[0]?.before).toEqual({ notes: "first line" });
      expect(viaUpdateItem.preview[0]?.detail).toContain(
        "Replaces note: first line",
      );

      // Once applied, the proposal is no longer pending and the enriched
      // before-state is dropped again.
      const applied = applyProposal(ctx.store, proposal.id, {
        actorId: USER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      expect(applied.proposal.status).toBe("applied");
      expect(applied.proposal.preview.map((item) => item.before)).toEqual([
        null,
        null,
        null,
      ]);
    } finally {
      database.close();
    }
  });

  it("re-reads the before-note at review time, not proposal time", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "daily replace",
        operations: [
          {
            kind: "update_daily_note",
            operationId: "daily-note",
            date: NOTE_DATE,
            content: "overwritten plan",
            mode: "replace",
          },
        ],
      });
      expect(proposal.preview[0]?.before).toEqual({ content: "Morning plan" });
      // The note changed after the proposal was created; a reviewer opening
      // it now must see the text apply would actually overwrite.
      ctx.store.writeDailyNote(NOTE_DATE, "Edited after proposal");
      const reviewed = getProposalWithPreview(ctx.store, proposal.id);
      expect(reviewed?.preview[0]?.before).toEqual({
        content: "Edited after proposal",
      });
      expect(reviewed?.preview[0]?.detail).toContain(
        "Replaces scratchpad: Edited after proposal",
      );
    } finally {
      database.close();
    }
  });

  it("stamps the server-side expectedRev and strips client-supplied values", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      // Seed: daily note rev 2, list rev 1.
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "stamped replace",
        operations: [
          {
            kind: "update_daily_note",
            operationId: "daily",
            date: NOTE_DATE,
            content: "new plan",
            mode: "replace",
            expectedRev: 999,
          },
          {
            kind: "update_list_note",
            operationId: "list",
            listId: LIST_ID,
            content: "new header",
            mode: "replace",
            expectedRev: 42,
          },
          {
            kind: "update_daily_note",
            operationId: "daily-append",
            date: NOTE_DATE,
            content: "more",
            mode: "append",
            expectedRev: 7,
          },
        ],
      });
      const stored = ctx.store.getProposal(proposal.id);
      expect(stored?.operations[0]).toMatchObject({ expectedRev: 2 });
      expect(stored?.operations[1]).toMatchObject({ expectedRev: 1 });
      // Append carries no stamp (it joins live content at apply time).
      expect(stored?.operations[2]).not.toHaveProperty("expectedRev");

      // The normalize path likewise never takes expectedRev from the client;
      // createProposal then stamps the real rev.
      const normalized = normalizeItemOperations(ctx.store, [
        {
          kind: "update_daily_note",
          date: NOTE_DATE,
          content: "normalized",
          mode: "replace",
          expectedRev: 999,
        },
      ]);
      expect(normalized[0]).not.toHaveProperty("expectedRev");
    } finally {
      database.close();
    }
  });

  it("rejects a daily-note replace applied after an intervening edit", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "daily replace",
        operations: [
          {
            kind: "update_daily_note",
            operationId: "daily",
            date: NOTE_DATE,
            content: "proposal overwrite",
            mode: "replace",
          },
        ],
      });
      ctx.store.writeDailyNote(NOTE_DATE, "Intervening edit");
      expect(() =>
        applyProposal(ctx.store, proposal.id, {
          actorId: USER_ID,
          baseRev: proposal.baseRev ?? undefined,
        }),
      ).toThrow(expect.objectContaining({ code: "stale_revision", status: 412 }));
      // Content untouched and the proposal stays pending for re-review.
      expect(dailyNoteRow(database)?.content).toBe("Intervening edit");
      expect(ctx.store.getProposal(proposal.id)?.status).toBe("pending");
    } finally {
      database.close();
    }
  });

  it("rejects a list-note replace applied after an intervening edit", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "list replace",
        operations: [
          {
            kind: "update_list_note",
            operationId: "list",
            listId: LIST_ID,
            content: "proposal header",
            mode: "replace",
          },
        ],
      });
      ctx.store.writeListHeaderNote(LIST_ID, "Intervening header");
      expect(() =>
        applyProposal(ctx.store, proposal.id, {
          actorId: USER_ID,
          baseRev: proposal.baseRev ?? undefined,
        }),
      ).toThrow(expect.objectContaining({ code: "stale_revision", status: 412 }));
      expect(listRow(database)["header_note"]).toBe("Intervening header");
      expect(ctx.store.getProposal(proposal.id)?.status).toBe("pending");
    } finally {
      database.close();
    }
  });

  it("leaves append proposals unaffected by intervening edits", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const proposed = await callTool(ctx, "morrow_propose_changes", {
        summary: "append after edit",
        operations: [
          {
            kind: "update_daily_note",
            date: NOTE_DATE,
            content: "Second thought",
            mode: "append",
          },
        ],
      });
      if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
      const proposalId = (proposed.data as { proposalId: string }).proposalId;
      const proposal = ctx.store.getProposal(proposalId);
      if (!proposal) throw new Error("proposal missing");
      ctx.store.writeDailyNote(NOTE_DATE, "Intervening edit");
      applyProposal(ctx.store, proposalId, {
        actorId: USER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      expect(dailyNoteRow(database)?.content).toBe(
        "Intervening edit\nSecond thought",
      );
    } finally {
      database.close();
    }
  });

  it("applies legacy replace proposals that carry no recorded expectedRev", () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      // Simulate a pre-fix stored proposal by writing through the low-level
      // store (bypassing createProposal's stamp).
      const legacy = ctx.store.createProposal({
        conversationId: null,
        summary: "legacy daily replace",
        operations: [
          {
            kind: "update_daily_note",
            operationId: "legacy",
            date: NOTE_DATE,
            content: "Legacy overwrite",
            mode: "replace",
          },
        ],
        baseRev: ctx.store.currentMaxRev(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
      ctx.store.writeDailyNote(NOTE_DATE, "Intervening edit");
      applyProposal(ctx.store, legacy.id, {
        actorId: USER_ID,
        baseRev: legacy.baseRev ?? undefined,
      });
      expect(dailyNoteRow(database)?.content).toBe("Legacy overwrite");
    } finally {
      database.close();
    }
  });

  it("lets a shared-list member apply a list-note proposal; private lists stay not_found", () => {
    const database = seed();
    try {
      const db = database.sqlite;
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
         VALUES (?, 'member', 'not-used', 'UTC', 1, ?, ?)`,
      ).run(MEMBER_ID, NOW, NOW);
      db.prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      ).run(LIST_ID, MEMBER_ID, NOW);
      db.prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, header_note, rev, created_at, updated_at)
         VALUES (?, ?, 'Owner private', 'V00000000000009', 0, 'secret', 1, ?, ?)`,
      ).run(PRIVATE_LIST_ID, USER_ID, NOW, NOW);

      const memberStore = new TaskStore(db, MEMBER_ID);
      const proposal = createProposal(memberStore, {
        conversationId: null,
        summary: "member list note",
        operations: [
          {
            kind: "update_list_note",
            operationId: "member-note",
            listId: LIST_ID,
            content: "Member update",
            mode: "replace",
          },
        ],
      });
      applyProposal(memberStore, proposal.id, {
        actorId: MEMBER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      expect(listRow(database)["header_note"]).toBe("Member update");

      // The member can also undo their own apply on the shared list.
      undoProposal(memberStore, proposal.id, MEMBER_ID);
      expect(listRow(database)["header_note"]).toBe("Pack");

      const privateProposal = createProposal(memberStore, {
        conversationId: null,
        summary: "member private note",
        operations: [
          {
            kind: "update_list_note",
            operationId: "private-note",
            listId: PRIVATE_LIST_ID,
            content: "should not land",
            mode: "replace",
          },
        ],
      });
      expect(() =>
        applyProposal(memberStore, privateProposal.id, {
          actorId: MEMBER_ID,
          baseRev: privateProposal.baseRev ?? undefined,
        }),
      ).toThrow(expect.objectContaining({ code: "not_found", status: 404 }));
      const privateRow = db
        .prepare("SELECT header_note FROM lists WHERE id = ?")
        .get(PRIVATE_LIST_ID) as { header_note: string };
      expect(privateRow.header_note).toBe("secret");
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

  it("rejects an explicit bogus listId at propose time and creates no proposal", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      expect(() =>
        normalizeItemOperations(ctx.store, [
          { kind: "create_item", title: "Nowhere", listId: "bogus-list-id" },
        ]),
      ).toThrow(
        expect.objectContaining({ code: "invalid_list_name", status: 400 }),
      );
      // The update path resolves listId through the same helper.
      expect(() =>
        normalizeItemOperations(ctx.store, [
          { kind: "update_item", itemId: TASK_ID, listId: "bogus-list-id" },
        ]),
      ).toThrow(
        expect.objectContaining({ code: "invalid_list_name", status: 400 }),
      );
      const proposed = await callTool(ctx, "morrow_propose_changes", {
        summary: "Bogus list",
        operations: [
          { kind: "create_item", title: "Nowhere", listId: "bogus-list-id" },
        ],
      });
      expect(proposed.ok).toBe(false);
      if (!proposed.ok) {
        expect(proposed.error?.code).toBe("invalid_list_name");
        expect(proposed.error?.status).toBe(400);
      }
      const count = database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM proposals WHERE summary = 'Bogus list' AND deleted_at IS NULL",
        )
        .get() as { n: number };
      expect(count.n).toBe(0);
    } finally {
      database.close();
    }
  });

  it("accepts a valid explicit listId", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const operations = normalizeItemOperations(store, [
        { kind: "create_item", title: "Groceries", listId: LIST_ID },
      ]);
      expect(operations[0]).toMatchObject({
        kind: "create_task",
        input: { title: "Groceries", listId: LIST_ID },
      });
    } finally {
      database.close();
    }
  });

  it("accepts an in-batch create_list reference by explicit id and by name", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const operations = normalizeItemOperations(store, [
        { kind: "create_list", name: "New List", listId: "pending-list-1" },
        { kind: "create_item", title: "By id", listId: "pending-list-1" },
        { kind: "create_item", title: "By name", listName: "new list" },
      ]);
      expect(operations[1]).toMatchObject({
        kind: "create_task",
        input: { title: "By id", listId: "pending-list-1" },
      });
      expect(operations[2]).toMatchObject({
        kind: "create_task",
        input: { title: "By name", listId: "pending-list-1" },
      });
    } finally {
      database.close();
    }
  });
});

/**
 * v1.1 regression coverage for the review fixes: reminder-only updates keep
 * their date, invalid wall values are typed errors, multi-operation proposals
 * undo without a false conflict, reopening a completion is undoable, and a
 * read-scoped token cannot propose.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  QuotaTracker,
  TaskStore,
  applyProposal,
  callTool,
  createProposal,
  undoProposal,
  type McpToolContext,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
const NOW = "2026-11-02T12:00:00.000Z";

function seed(): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  const db = database.sqlite;
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'owner', 'not-used', 'Europe/Berlin', 1, ?, ?)`,
  ).run(USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
     VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
  ).run(LIST_ID, USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, status, priority, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, ?, 'Milk', 'open', 0, '2026-11-03', 1,
        'Europe/Berlin', 0, 'schedule', 'skip', 0, 'V001', 1, ?, ?)`,
  ).run(TASK_ID, USER_ID, LIST_ID, NOW, NOW);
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
    sessionId: "session-v11-regressions",
    actorId: "assistant",
    now: new Date(NOW),
  };
}

async function proposeAndApply(
  ctx: McpToolContext,
  operations: Array<Record<string, unknown>>,
): Promise<{ proposalId: string; batchId: string }> {
  const proposed = await callTool(ctx, "morrow_propose_changes", {
    summary: "regression proposal",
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

function taskRow(database: MorrowDatabase, id = TASK_ID) {
  return database.sqlite
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

describe("v1.1 review regressions", () => {
  it("keeps the existing date for a reminder-only update", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      await proposeAndApply(ctx, [
        { kind: "update_item", itemId: TASK_ID, remindTime: "10:30" },
      ]);
      const row = taskRow(database);
      // A date-only task becomes timed, but stays on its own date rather
      // than jumping to "today".
      expect(row["due_date"]).toBeNull();
      expect(row["due_at"]).toBe("2026-11-03T09:30:00.000Z");
      expect(row["reminder_time_local"]).toBe("10:30:00");
    } finally {
      database.close();
    }
  });

  it("renders proposal previews in the account timezone, not UTC", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Timed item",
        operations: [
          {
            kind: "create_task",
            operationId: "timed",
            input: {
              title: "Timed",
              dueAt: "2026-11-03T09:30:00.000Z",
              allDay: false,
              timezone: "Europe/Berlin",
            },
          },
        ],
      });
      expect(proposal.preview?.[0]?.detail).toContain("2026-11-03 10:30");
      expect(proposal.preview?.[0]?.detail).not.toContain("UTC");
    } finally {
      database.close();
    }
  });

  it("rejects impossible wall dates and times as validation errors", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const badDate = await callTool(ctx, "morrow_propose_changes", {
        summary: "bad date",
        operations: [{ kind: "create_item", title: "Never", dueDate: "2026-02-30" }],
      });
      expect(badDate.ok).toBe(false);
      expect(badDate.error?.code).toBe("invalid_date");

      const badTime = await callTool(ctx, "morrow_propose_changes", {
        summary: "bad time",
        operations: [{ kind: "create_item", title: "Never", remindTime: "25:99" }],
      });
      expect(badTime.ok).toBe(false);
      expect(badTime.error?.code).toBe("invalid_time");
      expect(
        database.sqlite
          .prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = 'Never'")
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      database.close();
    }
  });

  it("undoes a proposal that updates the same item twice", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const applied = await proposeAndApply(ctx, [
        { kind: "update_item", itemId: TASK_ID, title: "Milk first" },
        { kind: "update_item", itemId: TASK_ID, title: "Milk second" },
      ]);
      expect(taskRow(database)["title"]).toBe("Milk second");
      const undone = undoProposal(ctx.store, applied.proposalId, USER_ID);
      expect(undone.undone).toBeGreaterThan(0);
      expect(taskRow(database)["title"]).toBe("Milk");
    } finally {
      database.close();
    }
  });

  it("restores a completion row when undo reopens completed work", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      await proposeAndApply(ctx, [
        { kind: "complete_item", itemId: TASK_ID, completed: true },
      ]);
      const reopened = await proposeAndApply(ctx, [
        { kind: "complete_item", itemId: TASK_ID, completed: false },
      ]);
      expect(taskRow(database)["status"]).toBe("open");
      expect(
        database.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
          )
          .get(TASK_ID),
      ).toEqual({ n: 0 });

      undoProposal(ctx.store, reopened.proposalId, USER_ID);
      const restored = taskRow(database);
      expect(restored["status"]).toBe("done");
      expect(
        database.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
          )
          .get(TASK_ID),
      ).toEqual({ n: 1 });
    } finally {
      database.close();
    }
  });

  it("restores all live completion rows when undo reopens multi-completion work", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const db = database.sqlite;
      db.prepare(
        "UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?",
      ).run(NOW, TASK_ID);
      const insert = db.prepare(
        `INSERT INTO task_completions
           (id, task_id, occurrence_key, status, completed_at, source, rev,
            created_at, deleted_at)
         VALUES (?, ?, ?, 'completed', ?, 'user', 1, ?, NULL)`,
      );
      insert.run("tc_multi_1", TASK_ID, "2026-11-01", NOW, NOW);
      insert.run("tc_multi_2", TASK_ID, "2026-11-02", NOW, NOW);
      const reopened = await proposeAndApply(ctx, [
        { kind: "complete_item", itemId: TASK_ID, completed: false },
      ]);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
          )
          .get(TASK_ID),
      ).toEqual({ n: 0 });
      undoProposal(ctx.store, reopened.proposalId, USER_ID);
      expect(taskRow(database)["status"]).toBe("done");
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
          )
          .get(TASK_ID),
      ).toEqual({ n: 2 });
    } finally {
      database.close();
    }
  });

  it("refuses to hide tasks added to a created list after apply", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const listId = newId();
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "New list with an item",
        operations: [
          {
            kind: "create_list",
            operationId: "new-list",
            listId,
            name: "Weekend",
          },
          {
            kind: "create_task",
            operationId: "new-item",
            input: { title: "In the list", listId },
          },
        ],
      });
      applyProposal(ctx.store, proposal.id, {
        actorId: USER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      const extra = ctx.store.createTask({
        title: "Added later",
        listId,
      });
      expect(() =>
        undoProposal(ctx.store, proposal.id, USER_ID),
      ).toThrowError(/changed after the proposal was applied/);

      undoProposal(ctx.store, proposal.id, USER_ID, { force: true });
      expect(ctx.store.getList(listId)).toBeNull();
      const moved = taskRow(database, extra.id);
      expect(moved["list_id"]).toBeNull();
      expect(moved["deleted_at"]).toBeNull();
    } finally {
      database.close();
    }
  });

  it("undoes a list.create + list.note proposal without a false conflict", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const listId = newId();
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "New list with note and item",
        operations: [
          {
            kind: "create_list",
            operationId: "new-list",
            listId,
            name: "Weekend",
          },
          {
            kind: "create_task",
            operationId: "new-item",
            input: { title: "In the list", listId },
          },
          {
            kind: "update_list_note",
            operationId: "note",
            listId,
            mode: "replace",
            content: "Plan it",
          },
        ],
      });
      applyProposal(ctx.store, proposal.id, {
        actorId: USER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      expect(ctx.store.getList(listId)?.["header_note"]).toBe("Plan it");

      const undone = undoProposal(ctx.store, proposal.id, USER_ID);
      expect(undone.undone).toBe(3);
      expect(ctx.store.getList(listId)).toBeNull();
    } finally {
      database.close();
    }
  });

  it("refuses a non-forced undo of list.create + list.note when a task was added later", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      const listId = newId();
      const proposal = createProposal(ctx.store, {
        conversationId: null,
        summary: "New list with note and item",
        operations: [
          {
            kind: "create_list",
            operationId: "new-list",
            listId,
            name: "Weekend",
          },
          {
            kind: "create_task",
            operationId: "new-item",
            input: { title: "In the list", listId },
          },
          {
            kind: "update_list_note",
            operationId: "note",
            listId,
            mode: "replace",
            content: "Plan it",
          },
        ],
      });
      applyProposal(ctx.store, proposal.id, {
        actorId: USER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      const extra = ctx.store.createTask({
        title: "Added later",
        listId,
      });
      expect(() =>
        undoProposal(ctx.store, proposal.id, USER_ID),
      ).toThrowError(/changed after the proposal was applied/);

      undoProposal(ctx.store, proposal.id, USER_ID, { force: true });
      expect(ctx.store.getList(listId)).toBeNull();
      const moved = taskRow(database, extra.id);
      expect(moved["list_id"]).toBeNull();
      expect(moved["deleted_at"]).toBeNull();
    } finally {
      database.close();
    }
  });

  it("auto-applies a simple batch and undoes it atomically", async () => {
    const database = seed();
    try {
      database.sqlite
        .prepare(
          `INSERT INTO settings (key, value, rev, updated_at)
           VALUES ('hermesApprovalPolicy', ?, 1, ?)`,
        )
        .run(JSON.stringify("auto_apply_simple_adds"), NOW);
      const ctx = toolContext(database);
      const proposed = await callTool(ctx, "morrow_propose_changes", {
        summary: "Auto adds",
        operations: [
          { kind: "create_item", title: "Auto A" },
          { kind: "create_item", title: "Auto B" },
        ],
      });
      expect(proposed.ok).toBe(true);
      const data = proposed.data as {
        proposalId: string;
        status: string;
        appliedImmediately: boolean;
      };
      expect(data.appliedImmediately).toBe(true);
      expect(data.status).toBe("applied");
      expect(
        database.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM tasks WHERE title IN ('Auto A','Auto B') AND deleted_at IS NULL",
          )
          .get(),
      ).toEqual({ n: 2 });

      undoProposal(ctx.store, data.proposalId, USER_ID);
      expect(
        database.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM tasks WHERE title IN ('Auto A','Auto B') AND deleted_at IS NULL",
          )
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      database.close();
    }
  });

  it("rejects a propose call from a read-scoped token", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database);
      ctx.auth.scopes = ["read"];
      const result = await callTool(ctx, "morrow_propose_changes", {
        summary: "Not allowed",
        operations: [{ kind: "create_item", title: "Nope" }],
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe("insufficient_scope");
      expect(result.error?.status).toBe(403);
    } finally {
      database.close();
    }
  });

  it("does not duplicate an auto-applied batch when the quota is exhausted", async () => {
    const database = seed();
    try {
      database.sqlite
        .prepare(
          `INSERT INTO settings (key, value, rev, updated_at)
           VALUES ('hermesApprovalPolicy', ?, 1, ?)`,
        )
        .run(JSON.stringify("auto_apply_simple_adds"), NOW);
      const ctx: McpToolContext = {
        ...toolContext(database),
        quotas: new QuotaTracker({ toolCallsPerMinute: 1 }),
      };
      const args = {
        summary: "Retry once",
        operations: [{ kind: "create_item", title: "Only once" }],
        clientRequestId: "quota-replay-1",
      };
      const first = await callTool(ctx, "morrow_propose_changes", args);
      expect(first.ok).toBe(true);
      const second = await callTool(ctx, "morrow_propose_changes", args);
      expect(second.ok).toBe(true);
      expect(
        database.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Only once' AND deleted_at IS NULL",
          )
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      database.close();
    }
  });
});

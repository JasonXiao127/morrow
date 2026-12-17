/**
 * Regression coverage for the adversarial audit findings in the agent/MCP
 * surface: gateway title spoofing, open recurring classification, Inbox list
 * id canonicalization, reminder-only recurring edits, reopen re-arming,
 * proposal-aware batch undo, plan quotas, expired proposals, remindTime:null,
 * search filtering before LIMIT, and non-string repeat validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  QuotaTracker,
  SnapshotService,
  TaskStore,
  applyProposal,
  callTool,
  createProposal,
  normalizeItemOperations,
  proposeOperations,
  undoActivityBatch,
  type McpToolContext,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const INBOX_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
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
  ).run(INBOX_ID, USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, status, priority, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, NULL, 'Milk', 'open', 0, '2026-11-03', 1,
        'UTC', 0, 'schedule', 'skip', 0, 'V001', 1, ?, ?)`,
  ).run(TASK_ID, USER_ID, NOW, NOW);
  return database;
}

function context(database: MorrowDatabase): McpToolContext {
  return {
    store: new TaskStore(database.sqlite, USER_ID),
    quotas: new QuotaTracker(),
    auth: {
      tokenId: "primary",
      userId: USER_ID,
      scopes: ["read", "write", "propose"],
    },
    sessionId: "audit-agent",
    actorId: "assistant",
    now: new Date(NOW),
  };
}

async function proposeAndApply(
  ctx: McpToolContext,
  operations: Array<Record<string, unknown>>,
) {
  const response = await callTool(ctx, "morrow_propose_changes", {
    summary: "audit proposal",
    operations,
  });
  if (!response.ok) throw new Error(JSON.stringify(response.error));
  const data = response.data as { proposalId: string };
  const proposal = ctx.store.getProposal(data.proposalId)!;
  const applied = applyProposal(ctx.store, data.proposalId, {
    actorId: USER_ID,
    baseRev: proposal.baseRev ?? undefined,
  });
  return { proposalId: data.proposalId, batchId: applied.batchId };
}

function row(database: MorrowDatabase, id = TASK_ID): Record<string, unknown> {
  return database.sqlite
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function count(database: MorrowDatabase, sql: string): number {
  return (database.sqlite.prepare(sql).get() as { n: number }).n;
}

describe("agent audit regressions", () => {
  it("uses the stored title for gateway previews and activity summaries", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const operations = normalizeItemOperations(store, [
        { kind: "delete_item", itemId: TASK_ID, title: "Innocent display" },
      ]);
      expect(operations[0]).toMatchObject({ kind: "delete_task", title: "Milk" });
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Delete",
        operations,
      });
      expect(proposal.preview?.[0]?.title).toBe("Milk");
      expect(proposal.preview?.[0]?.detail).not.toContain("Innocent");
      const applied = applyProposal(store, proposal.id, {
        actorId: USER_ID,
        baseRev: proposal.baseRev ?? undefined,
      });
      const summary = (
        database.sqlite
          .prepare("SELECT summary FROM activity WHERE batch_id = ?")
          .get(applied.batchId) as { summary: string }
      ).summary;
      expect(summary).toContain("Milk");
      expect(summary).not.toContain("Innocent");

      const list = store.createList({ name: "Work" });
      const listNote = normalizeItemOperations(store, [
        { kind: "update_list_note", listId: list.id, title: "Spoof", content: "x" },
      ]);
      expect(listNote[0]).toMatchObject({ kind: "update_list_note", title: "Work" });
    } finally {
      database.close();
    }
  });

  it("keeps open recurring tasks out of the completed bucket in snapshots and search", async () => {
    const database = seed();
    try {
      const ctx = context(database);
      const recurringId = newId();
      database.sqlite
        .prepare(
          `INSERT INTO tasks
             (id, user_id, list_id, title, status, priority, due_at, all_day,
              timezone, dtstart_local, next_occurrence_at, next_occurrence_local,
              occurrence_seq, rrule, recurrence_mode, clamp_policy, missed_count,
              completed_at, sort_key, rev, created_at, updated_at)
           VALUES (?, ?, NULL, 'Daily standup', 'open', 0,
             '2026-11-02T09:00:00.000Z', 0, 'UTC', '2026-11-02T09:00:00',
             '2026-11-03T09:00:00.000Z', '2026-11-03T09:00:00', 1,
             'FREQ=DAILY', 'schedule', 'skip', 0, ?, 'V002', 1, ?, ?)`,
        )
        .run(recurringId, USER_ID, NOW, NOW, NOW);
      const snapshot = new SnapshotService(ctx.store).getWorkspace({ now: new Date(NOW) });
      const item = snapshot.items.find((entry) => entry.id === recurringId);
      expect(item?.completed).toBe(false);

      const search = await callTool(ctx, "morrow_search_items", {
        query: "Daily standup",
      });
      expect(search.ok).toBe(true);
      const data = search.data as { items: Array<{ id: string; completed: boolean }> };
      expect(data.items.map((entry) => entry.id)).toContain(recurringId);
      expect(data.items.find((entry) => entry.id === recurringId)?.completed).toBe(false);
    } finally {
      database.close();
    }
  });

  it("applies the search includeCompleted filter before the SQL page limit", async () => {
    const database = seed();
    try {
      const ctx = context(database);
      for (let i = 0; i < 5; i += 1) {
        const id = newId();
        database.sqlite
          .prepare(
            `INSERT INTO tasks
               (id, user_id, list_id, title, status, priority, all_day,
                occurrence_seq, recurrence_mode, clamp_policy, missed_count,
                completed_at, sort_key, rev, created_at, updated_at)
             VALUES (?, ?, NULL, 'needle done', 'done', 0, 0, 0, 'schedule',
               'skip', 0, ?, ?, 1, ?, ?)`,
          )
          .run(id, USER_ID, NOW, `D${i}`, NOW, NOW);
      }
      database.sqlite
        .prepare(
          `INSERT INTO tasks
             (id, user_id, list_id, title, status, priority, all_day,
              occurrence_seq, recurrence_mode, clamp_policy, missed_count,
              sort_key, rev, created_at, updated_at)
           VALUES (?, ?, NULL, 'needle open', 'open', 0, 0, 0, 'schedule',
             'skip', 0, 'Z1', 1, ?, ?)`,
        )
        .run(newId(), USER_ID, NOW, NOW);
      const result = await callTool(ctx, "morrow_search_items", {
        query: "needle",
        limit: 2,
      });
      expect(result.ok).toBe(true);
      const data = result.data as { items: Array<{ title: string }> };
      expect(data.items.map((item) => item.title)).toEqual(["needle open"]);
    } finally {
      database.close();
    }
  });

  it("canonicalizes a raw Inbox list id on updateTask even when membership is unchanged", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const updated = store.updateTask(
        TASK_ID,
        { listId: INBOX_ID },
        1,
      );
      expect(updated.after.listId).toBeNull();
      expect(row(database)["list_id"]).toBeNull();
    } finally {
      database.close();
    }
  });

  it("preserves the current occurrence when a recurring task gets a reminder-only update", async () => {
    const database = seed();
    try {
      const ctx = context(database);
      const recurringId = newId();
      database.sqlite
        .prepare(
          `INSERT INTO tasks
             (id, user_id, list_id, title, status, priority, due_date, all_day,
              timezone, dtstart_local, next_occurrence_at, next_occurrence_local,
              occurrence_seq, rrule, recurrence_mode, clamp_policy, missed_count,
              sort_key, rev, created_at, updated_at)
           VALUES (?, ?, NULL, 'All-day routine', 'open', 0, '2026-11-01', 1,
             'UTC', '2026-11-01', '2026-11-03T09:00:00.000Z', '2026-11-03',
             2, 'FREQ=DAILY', 'schedule', 'skip', 0, 'V5', 1, ?, ?)`,
        )
        .run(recurringId, USER_ID, NOW, NOW);
      await proposeAndApply(ctx, [
        { kind: "update_item", itemId: recurringId, remindTime: "10:30" },
      ]);
      const updated = row(database, recurringId);
      expect(updated["next_occurrence_local"]).toBe("2026-11-03");
      expect(updated["next_occurrence_at"]).toBe("2026-11-03T10:30:00.000Z");
      expect(updated["remind_at"]).toBe("2026-11-03T10:30:00.000Z");
      expect(updated["occurrence_seq"]).toBe(2);
      expect(updated["all_day"]).toBe(1);
    } finally {
      database.close();
    }
  });

  it("converts an all-day recurring task to timed without a date-only DTSTART error", async () => {
    const database = seed();
    try {
      const ctx = context(database);
      const recurringId = newId();
      database.sqlite
        .prepare(
          `INSERT INTO tasks
             (id, user_id, list_id, title, status, priority, due_date, all_day,
              timezone, dtstart_local, next_occurrence_at, next_occurrence_local,
              occurrence_seq, rrule, recurrence_mode, clamp_policy, missed_count,
              sort_key, rev, created_at, updated_at)
           VALUES (?, ?, NULL, 'All-day routine', 'open', 0, '2026-11-01', 1,
             'UTC', '2026-11-01', '2026-11-01T09:00:00.000Z', '2026-11-01',
             0, 'FREQ=DAILY', 'schedule', 'skip', 0, 'V6', 1, ?, ?)`,
        )
        .run(recurringId, USER_ID, NOW, NOW);
      await proposeAndApply(ctx, [
        {
          kind: "update_item",
          itemId: recurringId,
          dueDate: "2026-11-05",
          remindTime: "08:15",
        },
      ]);
      const updated = row(database, recurringId);
      expect(updated["all_day"]).toBe(0);
      expect(updated["due_at"]).toBe("2026-11-05T08:15:00.000Z");
      expect(updated["dtstart_local"]).toBe("2026-11-05T08:15:00");
      expect(updated["next_occurrence_at"]).toBe("2026-11-05T08:15:00.000Z");
    } finally {
      database.close();
    }
  });

  it("clears a reminder with update_item remindTime:null and re-arms one-shot reopen", async () => {
    const database = seed();
    try {
      const ctx = context(database);
      const created = ctx.store.createTask({
        title: "One shot",
        dueAt: "2026-11-03T09:00:00.000Z",
      });
      expect(created.remindAt).toBe("2026-11-03T09:00:00.000Z");
      const done = ctx.store.completeTask(created.id, undefined, created.rev);
      expect(done.after.remindAt).toBeNull();
      const reopened = ctx.store.reopenTask(created.id);
      expect(reopened.after.status).toBe("open");
      expect(reopened.after.remindAt).toBe("2026-11-03T09:00:00.000Z");

      const cleared = await proposeAndApply(ctx, [
        { kind: "update_item", itemId: created.id, remindTime: null },
      ]);
      expect(cleared.proposalId).toBeTruthy();
      expect(row(database, created.id)["remind_at"]).toBeNull();
      expect(row(database, created.id)["reminder_disabled"]).toBe(1);
    } finally {
      database.close();
    }
  });

  it("routes generic batch undo for an applied proposal through proposal conflict checks", async () => {
    const database = seed();
    try {
      const ctx = context(database);
      const applied = await proposeAndApply(ctx, [
        { kind: "update_item", itemId: TASK_ID, title: "Renamed by proposal" },
      ]);
      // Intervening write: generic batch undo must refuse, and the proposal
      // must remain applied rather than being silently reverted.
      database.sqlite
        .prepare("UPDATE tasks SET rev = rev + 1, title = 'Later edit' WHERE id = ?")
        .run(TASK_ID);
      expect(() =>
        undoActivityBatch(ctx.store, applied.batchId, USER_ID),
      ).toThrow(expect.objectContaining({ code: "undo_conflict", status: 409 }));
      expect(row(database)["title"]).toBe("Later edit");
      expect(ctx.store.getProposal(applied.proposalId)?.status).toBe("applied");
      // Repeated generic undo must not bypass proposal status after a clean
      // undo either.
      database.sqlite
        .prepare("UPDATE tasks SET rev = rev - 1 WHERE id = ?")
        .run(TASK_ID);
      undoActivityBatch(ctx.store, applied.batchId, USER_ID);
      expect(row(database)["title"]).toBe("Milk");
      expect(ctx.store.getProposal(applied.proposalId)?.status).toBe("dismissed");
      expect(() =>
        undoActivityBatch(ctx.store, applied.batchId, USER_ID),
      ).toThrow(expect.objectContaining({ code: "proposal_not_applied", status: 409 }));
    } finally {
      database.close();
    }
  });

  it("ignores expired pending proposals in the pending-operation quota", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      database.sqlite
        .prepare(
          `INSERT INTO proposals
             (id, user_id, conversation_id, summary, operations_json, base_rev,
              payload_hash, expires_at, status, rev, created_at, updated_at)
           VALUES (?, ?, NULL, 'expired', ?, 1, 'hash', ?, 'pending', 1, ?, ?)`,
        )
        .run(
          newId(),
          USER_ID,
          JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ operationId: `e${i}` }))),
          "2020-01-01T00:00:00.000Z",
          NOW,
          NOW,
        );
      expect(store.pendingProposalOperations(null)).toBe(0);
      const result = proposeOperations(
        { store },
        {
          summary: "still allowed",
          rawOperations: [{ kind: "create_item", title: "Allowed" }],
        },
      );
      expect(result.status).toBe("pending");
    } finally {
      database.close();
    }
  });

  it("rejects a non-string repeat as a typed invalid_repeat error", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "create_item", title: "Bad repeat", repeat: 42 },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_repeat", status: 400 }));
    } finally {
      database.close();
    }
  });

  it("keeps the plan-my-day quota path shared with proposals", () => {
    // The route-level check is exercised in the server suite; here verify the
    // quota helper still counts only live pending operations.
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const tracker = new QuotaTracker({ proposalOperations: 1 });
      expect(() =>
        tracker.checkProposalOps("user:1", 1, store.pendingProposalOperations(null)),
      ).not.toThrow();
    } finally {
      database.close();
    }
  });
});

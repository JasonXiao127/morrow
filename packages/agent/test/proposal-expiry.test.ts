/**
 * Expired-proposal apply: the `expired` status mark must survive the failed
 * apply. Previously the mark was written inside the apply transaction and
 * then undone when the `proposal_expired` throw rolled it back, leaving the
 * row `pending` forever (every retry returned `proposal_expired` again).
 * The fix persists the transition in a guarded update (`WHERE status =
 * 'pending'`) after the apply transaction rolls back, then rethrows.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  TaskStore,
  applyProposal,
  createProposal,
  dismissProposal,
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
     VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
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
        'UTC', 0, 'schedule', 'skip', 0, 'V00000000000002', 1, ?, ?)`,
  ).run(TASK_ID, USER_ID, LIST_ID, NOW, NOW);
  return database;
}

function proposalRow(database: MorrowDatabase, id: string) {
  return database.sqlite
    .prepare("SELECT status, rev FROM proposals WHERE id = ?")
    .get(id) as { status: string; rev: number };
}

describe("expired proposal apply settles the row", () => {
  it("persists status=expired after the 409, mutates no task, and bumps rev exactly once", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Rename too late",
        operations: [
          {
            kind: "update_task",
            operationId: "rename",
            taskId: TASK_ID,
            baseRev: 1,
            patch: { title: "Renamed too late" },
          },
        ],
      });
      database.sqlite
        .prepare("UPDATE proposals SET expires_at = ? WHERE id = ?")
        .run("2020-01-01T00:00:00.000Z", proposal.id);
      const before = proposalRow(database, proposal.id);
      expect(before.status).toBe("pending");

      // First apply: still 409 proposal_expired (contract preserved) ...
      expect(() =>
        applyProposal(store, proposal.id, {
          actorId: USER_ID,
          baseRev: proposal.baseRev ?? undefined,
        }),
      ).toThrow(
        expect.objectContaining({ code: "proposal_expired", status: 409 }),
      );

      // ... but the expired mark is now durable in the DB (pre-fix it rolled
      // back with the apply transaction and the row stayed `pending`).
      const settled = proposalRow(database, proposal.id);
      expect(settled.status).toBe("expired");
      expect(store.getProposal(proposal.id)?.status).toBe("expired");
      // Exactly-once transition: one rev bump for pending -> expired.
      expect(settled.rev).toBe(before.rev + 1);

      // No task mutation leaked from the failed apply.
      const task = database.sqlite
        .prepare("SELECT title, rev FROM tasks WHERE id = ?")
        .get(TASK_ID) as { title: string; rev: number };
      expect(task).toEqual({ title: "Milk", rev: 1 });

      // Second apply: error precedence in applyProposalOnce checks
      // `status !== 'pending'` BEFORE the expiry check, and the row is now
      // durably `expired`, so the pinned contract is 409
      // proposal_not_pending (not proposal_expired again). Status and rev
      // must not move a second time.
      expect(() =>
        applyProposal(store, proposal.id, {
          actorId: USER_ID,
          baseRev: proposal.baseRev ?? undefined,
        }),
      ).toThrow(
        expect.objectContaining({ code: "proposal_not_pending", status: 409 }),
      );
      expect(proposalRow(database, proposal.id)).toEqual(settled);
      const taskAfter = database.sqlite
        .prepare("SELECT title, rev FROM tasks WHERE id = ?")
        .get(TASK_ID) as { title: string; rev: number };
      expect(taskAfter).toEqual({ title: "Milk", rev: 1 });
    } finally {
      database.close();
    }
  });

  it("rejects dismissing an expired pending proposal with 409 proposal_not_pending", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Dismiss too late",
        operations: [
          {
            kind: "update_task",
            operationId: "rename",
            taskId: TASK_ID,
            baseRev: 1,
            patch: { title: "Dismissed too late" },
          },
        ],
      });
      database.sqlite
        .prepare("UPDATE proposals SET expires_at = ? WHERE id = ?")
        .run("2020-01-01T00:00:00.000Z", proposal.id);
      const before = proposalRow(database, proposal.id);

      expect(() => dismissProposal(store, proposal.id, USER_ID)).toThrow(
        expect.objectContaining({
          code: "proposal_not_pending",
          status: 409,
        }),
      );

      const settled = proposalRow(database, proposal.id);
      expect(settled).toEqual({ status: "expired", rev: before.rev + 1 });
      // A second dismiss is still rejected and does not bump rev again.
      expect(() => dismissProposal(store, proposal.id, USER_ID)).toThrow(
        expect.objectContaining({ code: "proposal_not_pending", status: 409 }),
      );
      expect(proposalRow(database, proposal.id)).toEqual(settled);
      const task = database.sqlite
        .prepare("SELECT title, rev FROM tasks WHERE id = ?")
        .get(TASK_ID) as { title: string; rev: number };
      expect(task).toEqual({ title: "Milk", rev: 1 });
    } finally {
      database.close();
    }
  });
});

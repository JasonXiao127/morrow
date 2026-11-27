/**
 * ADR-06 proposal ownership at the store boundary. The routes and MCP surface
 * both rely on these scoped reads; an ID from another account must look
 * exactly like a missing proposal.
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import {
  TaskStore,
  createProposal,
  dismissProposal,
  listProposalsWithPreview,
} from "../src/index.js";

const USER_A = "01900000-0000-7000-8000-0000000000a1";
const USER_B = "01900000-0000-7000-8000-0000000000b1";

function seed() {
  const database = openDatabase({ path: ":memory:" });
  const stmt = database.sqlite.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, ?, 'not-used', 'UTC', 1, ?, ?)`,
  );
  const now = "2026-11-26T09:00:00.000Z";
  stmt.run(USER_A, "owner", now, now);
  stmt.run(USER_B, "member", now, now);
  return database;
}

function propose(store: TaskStore, title: string) {
  return createProposal(store, {
    conversationId: null,
    summary: title,
    operations: [
      { kind: "create_task", operationId: "create", input: { title } },
    ],
  });
}

describe("proposal ownership", () => {
  it("scopes reads, lists, and pending counts to the proposing user", () => {
    const database = seed();
    try {
      const owner = new TaskStore(database.sqlite, USER_A);
      const member = new TaskStore(database.sqlite, USER_B);
      const ownerProposal = propose(owner, "Owner plan");
      const memberProposal = propose(member, "Member plan");

      expect(ownerProposal.userId).toBe(USER_A);
      expect(memberProposal.userId).toBe(USER_B);

      expect(owner.getProposal(ownerProposal.id)?.summary).toBe("Owner plan");
      expect(owner.getProposal(memberProposal.id)).toBeNull();
      expect(member.getProposal(ownerProposal.id)).toBeNull();

      expect(
        listProposalsWithPreview(owner, { status: "pending" }).map(
          (row) => row.summary,
        ),
      ).toEqual(["Owner plan"]);
      expect(
        listProposalsWithPreview(member, { status: "pending" }).map(
          (row) => row.summary,
        ),
      ).toEqual(["Member plan"]);

      expect(owner.pendingProposalOperations(null)).toBe(1);
      expect(member.pendingProposalOperations(null)).toBe(1);
    } finally {
      database.close();
    }
  });

  it("cannot dismiss or mutate another user's proposal", () => {
    const database = seed();
    try {
      const owner = new TaskStore(database.sqlite, USER_A);
      const member = new TaskStore(database.sqlite, USER_B);
      const memberProposal = propose(member, "Member plan");

      expect(() =>
        dismissProposal(owner, memberProposal.id, USER_A),
      ).toThrowError(/not found/i);
      owner.markProposal(memberProposal.id, "dismissed");
      expect(member.getProposal(memberProposal.id)?.status).toBe("pending");
    } finally {
      database.close();
    }
  });
});

/**
 * `onProposalCreated` hook: fired by `proposeOperations` after its
 * transaction, only for a still-pending result. Auto-applied batches and
 * idempotent MCP replays must stay silent; a throwing hook must never
 * fail a committed proposal.
 */
import { describe, expect, it, vi } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  QuotaTracker,
  TaskStore,
  callTool,
  proposeOperations,
  type McpToolContext,
  type ProposalToolResult,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const INBOX_ID = "01900000-0000-7000-8000-000000000002";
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
  ).run(INBOX_ID, USER_ID, NOW, NOW);
  return database;
}

function setAutoApply(database: MorrowDatabase): void {
  database.sqlite
    .prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES ('hermesApprovalPolicy', ?, 1, ?)`,
    )
    .run(JSON.stringify("auto_apply_simple_adds"), NOW);
}

function toolContext(
  database: MorrowDatabase,
  onProposalCreated?: (result: ProposalToolResult) => void,
): McpToolContext {
  return {
    store: new TaskStore(database.sqlite, USER_ID),
    quotas: new QuotaTracker(),
    auth: {
      tokenId: "primary",
      userId: USER_ID,
      scopes: ["read", "write", "propose"],
    },
    sessionId: "session-notify-hook",
    actorId: "assistant",
    now: new Date(NOW),
    onProposalCreated,
  };
}

describe("onProposalCreated hook", () => {
  it("fires once for a pending MCP proposal, with the committed result", async () => {
    const database = seed();
    try {
      const hook = vi.fn<(result: ProposalToolResult) => void>();
      const ctx = toolContext(database, hook);
      const result = await callTool(ctx, "morrow_propose_changes", {
        summary: "pending one",
        operations: [{ kind: "create_item", title: "Hook item" }],
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect((result.data as { status: string }).status).toBe("pending");
      expect(hook).toHaveBeenCalledTimes(1);
      const notified = hook.mock.calls[0]![0];
      expect(notified.status).toBe("pending");
      expect(notified.proposalId).toBe(
        (result.data as { proposalId: string }).proposalId,
      );
    } finally {
      database.close();
    }
  });

  it("stays silent for an auto-applied batch", async () => {
    const database = seed();
    try {
      setAutoApply(database);
      const hook = vi.fn<(result: ProposalToolResult) => void>();
      const ctx = toolContext(database, hook);
      const result = await callTool(ctx, "morrow_propose_changes", {
        summary: "auto one",
        operations: [{ kind: "create_item", title: "Auto item" }],
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect((result.data as { status: string }).status).toBe("applied");
      expect(hook).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it("does not fire again for an idempotent replay", async () => {
    const database = seed();
    try {
      const hook = vi.fn<(result: ProposalToolResult) => void>();
      const ctx = toolContext(database, hook);
      const args = {
        summary: "replay one",
        operations: [{ kind: "create_item", title: "Replay item" }],
        clientRequestId: "hook-replay-1",
      };
      const first = await callTool(ctx, "morrow_propose_changes", args);
      const second = await callTool(ctx, "morrow_propose_changes", args);
      expect((second.data as { proposalId: string }).proposalId).toBe(
        (first.data as { proposalId: string }).proposalId,
      );
      expect(hook).toHaveBeenCalledTimes(1);
    } finally {
      database.close();
    }
  });

  it("fires from proposeOperations directly (the shared pocket/MCP path)", () => {
    const database = seed();
    try {
      const hook = vi.fn<(result: ProposalToolResult) => void>();
      const store = new TaskStore(database.sqlite, USER_ID);
      const result = proposeOperations(
        { store, onProposalCreated: hook },
        {
          summary: "direct one",
          rawOperations: [{ kind: "create_item", title: "Direct item" }],
        },
      );
      expect(result.status).toBe("pending");
      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook.mock.calls[0]![0].proposalId).toBe(result.proposalId);
    } finally {
      database.close();
    }
  });

  it("a throwing hook never fails the committed proposal", async () => {
    const database = seed();
    try {
      const ctx = toolContext(database, () => {
        throw new Error("notifier down");
      });
      const result = await callTool(ctx, "morrow_propose_changes", {
        summary: "hook throws",
        operations: [{ kind: "create_item", title: "Survivor item" }],
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect((result.data as { status: string }).status).toBe("pending");
      const row = database.sqlite
        .prepare("SELECT status FROM proposals WHERE summary = 'hook throws'")
        .get() as { status: string } | undefined;
      expect(row?.status).toBe("pending");
    } finally {
      database.close();
    }
  });
});

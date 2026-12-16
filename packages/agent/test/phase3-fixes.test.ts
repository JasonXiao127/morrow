/**
 * Phase-3 agent boundary fixes: shared write/pending quotas on every
 * proposal entry point, modern-only LLM operation kinds, server-stamped
 * revisions, user-scoped revision watermarks, `__proto__`-safe canonical
 * JSON, and invalid-RRULE rejection at proposal creation.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  QuotaTracker,
  TaskStore,
  callTool,
  canonicalJson,
  createProposal,
  hashPayload,
  normalizeItemOperations,
  proposeOperations,
  type McpToolContext,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const OTHER_USER_ID = "01900000-0000-7000-8000-0000000000aa";
const MEMBER_ID = "01900000-0000-7000-8000-000000000006";
const INBOX_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000004";
const NOW = "2026-11-02T12:00:00.000Z";

function seed(userId: string = USER_ID): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  const db = database.sqlite;
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
  ).run(userId, NOW, NOW);
  db.prepare(
    `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
     VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
  ).run(INBOX_ID, userId, NOW, NOW);
  db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, notes, status, priority, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, ?, 'Milk', 'first line', 'open', 0, '2026-11-03', 1,
        'UTC', 0, 'schedule', 'skip', 0, 'V00000000000002', 1, ?, ?)`,
  ).run(TASK_ID, userId, INBOX_ID, NOW, NOW);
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
  quotas: QuotaTracker = new QuotaTracker(),
  userId: string = USER_ID,
): McpToolContext {
  return {
    store: new TaskStore(database.sqlite, userId),
    quotas,
    auth: {
      tokenId: "primary",
      userId,
      scopes: ["read", "write", "propose"],
    },
    sessionId: "session-phase3",
    actorId: "assistant",
    now: new Date(NOW),
  };
}

function count(database: MorrowDatabase, sql: string): number {
  return (
    database.sqlite.prepare(sql).get() as { n: number }
  ).n;
}

function proposalsCount(database: MorrowDatabase): number {
  return count(
    database,
    "SELECT COUNT(*) AS n FROM proposals WHERE deleted_at IS NULL",
  );
}

describe("C2 write quota on auto-apply", () => {
  it("degrades to pending once the burst bucket is exhausted (graceful, no partial apply)", async () => {
    const database = seed();
    try {
      setAutoApply(database);
      const ctx = toolContext(database);
      for (let i = 0; i < 10; i += 1) {
        const result = await callTool(ctx, "morrow_propose_changes", {
          summary: `add ${i}`,
          operations: [{ kind: "create_item", title: `Item ${i}` }],
          clientRequestId: `burst-${i}`,
        });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        const data = result.data as { status: string; appliedImmediately: boolean };
        expect(data.appliedImmediately).toBe(true);
        expect(data.status).toBe("applied");
      }
      expect(count(database, "SELECT COUNT(*) AS n FROM tasks WHERE title LIKE 'Item %' AND deleted_at IS NULL")).toBe(10);

      const denied = await callTool(ctx, "morrow_propose_changes", {
        summary: "one too many",
        operations: [{ kind: "create_item", title: "Item overflow" }],
      });
      expect(denied.ok).toBe(true);
      const data = denied.data as { status: string; appliedImmediately: boolean };
      expect(data.status).toBe("pending");
      expect(data.appliedImmediately).toBe(false);
      expect(
        count(database, "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Item overflow'"),
      ).toBe(0);
    } finally {
      database.close();
    }
  });

  it("counts writes, not batches: two 5-write batches exhaust the bucket", async () => {
    const database = seed();
    try {
      setAutoApply(database);
      const ctx = toolContext(database);
      const batch = (label: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({
          kind: "create_item",
          title: `${label} ${i}`,
        }));
      for (const label of ["A", "B"]) {
        const result = await callTool(ctx, "morrow_propose_changes", {
          summary: label,
          operations: batch(label, 5),
        });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect((result.data as { appliedImmediately: boolean }).appliedImmediately).toBe(true);
      }
      const third = await callTool(ctx, "morrow_propose_changes", {
        summary: "C",
        operations: batch("C", 1),
      });
      expect(third.ok).toBe(true);
      expect((third.data as { status: string }).status).toBe("pending");
      expect(count(database, "SELECT COUNT(*) AS n FROM tasks WHERE title LIKE 'C %'")).toBe(0);
    } finally {
      database.close();
    }
  });

  it("serves idempotent replays without consuming write quota", async () => {
    const database = seed();
    try {
      setAutoApply(database);
      const ctx = toolContext(database);
      const args = {
        summary: "once",
        operations: [{ kind: "create_item", title: "Only once" }],
        clientRequestId: "replay-me",
      };
      const first = await callTool(ctx, "morrow_propose_changes", args);
      expect(first.ok).toBe(true);
      // Exhaust the remaining nine tokens with distinct writes.
      for (let i = 0; i < 9; i += 1) {
        const result = await callTool(ctx, "morrow_propose_changes", {
          summary: `fill ${i}`,
          operations: [{ kind: "create_item", title: `Fill ${i}` }],
        });
        expect(result.ok).toBe(true);
      }
      // Bucket is empty; the replay must still succeed from the
      // idempotency record and must not duplicate the task.
      const replay = await callTool(ctx, "morrow_propose_changes", args);
      expect(replay.ok, JSON.stringify(replay)).toBe(true);
      expect((replay.data as { status: string }).status).toBe("applied");
      expect(count(database, "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Only once'")).toBe(1);
    } finally {
      database.close();
    }
  });

  it("enforces the write bucket on the direct proposeOperations (pocket) path via the shared tracker", () => {
    const database = seed(OTHER_USER_ID);
    try {
      setAutoApply(database);
      const store = new TaskStore(database.sqlite, OTHER_USER_ID);
      for (let i = 0; i < 10; i += 1) {
        const result = proposeOperations(
          { store },
          {
            summary: `pocket ${i}`,
            rawOperations: [{ kind: "create_item", title: `Pocket ${i}` }],
          },
        );
        expect(result.appliedImmediately).toBe(true);
      }
      const eleventh = proposeOperations(
        { store },
        {
          summary: "pocket overflow",
          rawOperations: [{ kind: "create_item", title: "Pocket overflow" }],
        },
      );
      expect(eleventh.status).toBe("pending");
      expect(eleventh.appliedImmediately).toBe(false);
      expect(count(database, "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Pocket overflow'")).toBe(0);
    } finally {
      database.close();
    }
  });

  it("enforces the 20-op pending cap on the pocket path", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const batch = (label: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({
          kind: "create_item",
          title: `${label} ${i}`,
        }));
      for (let i = 0; i < 4; i += 1) {
        // always_review (default): every batch stays pending.
        const result = proposeOperations(
          { store },
          { summary: `pending ${i}`, rawOperations: batch(`P${i}`, 5) },
        );
        expect(result.status).toBe("pending");
      }
      expect(store.pendingProposalOperations(null)).toBe(20);
      expect(() =>
        proposeOperations(
          { store },
          { summary: "over cap", rawOperations: batch("X", 1) },
        ),
      ).toThrow(expect.objectContaining({ code: "quota_proposal", status: 429 }));
      expect(proposalsCount(database)).toBe(4);
    } finally {
      database.close();
    }
  });
});

describe("C3/C4 legacy operation kinds and baseRev", () => {
  it("rejects legacy passthrough kinds at normalize", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const legacyBatches: Array<Array<Record<string, unknown>>> = [
        [
          {
            kind: "create_task",
            operationId: "legacy-create",
            input: {
              id: "chosen-id",
              title: "Sneaky",
              rrule: "FREQ=DAILY",
              dtstartLocal: "2026-11-03T09:00:00",
            },
          },
        ],
        [
          {
            kind: "update_task",
            operationId: "legacy-update",
            itemId: TASK_ID,
            baseRev: 999,
            patch: { sortKey: "ZZZZ", title: "Hijacked" },
          },
        ],
        [
          {
            kind: "snooze_task",
            operationId: "legacy-snooze",
            itemId: TASK_ID,
            until: "2030-01-01T00:00:00.000Z",
          },
        ],
        [{ kind: "skip_task", operationId: "legacy-skip", itemId: TASK_ID }],
        [{ kind: "complete_task", operationId: "legacy-complete", itemId: TASK_ID }],
        [{ kind: "delete_task", operationId: "legacy-delete", itemId: TASK_ID }],
      ];
      for (const ops of legacyBatches) {
        expect(() => normalizeItemOperations(store, ops)).toThrow(
          expect.objectContaining({ code: "invalid_proposal", status: 400 }),
        );
      }
    } finally {
      database.close();
    }
  });

  it("stamps baseRev from the store for modern ops, ignoring any supplied value", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      const operations = normalizeItemOperations(store, [
        { kind: "update_item", itemId: TASK_ID, title: "Renamed", baseRev: 999 },
      ]);
      expect(operations[0]).toMatchObject({ kind: "update_task", baseRev: 1 });
    } finally {
      database.close();
    }
  });

  it("does not auto-apply or persist a legacy create_task batch", () => {
    const database = seed();
    try {
      setAutoApply(database);
      const store = new TaskStore(database.sqlite);
      expect(() =>
        proposeOperations(
          { store },
          {
            summary: "legacy",
            rawOperations: [
              {
                kind: "create_task",
                input: { id: "chosen-id", title: "Sneaky" },
              },
            ],
          },
        ),
      ).toThrow(expect.objectContaining({ code: "invalid_proposal" }));
      expect(count(database, "SELECT COUNT(*) AS n FROM tasks WHERE id = 'chosen-id'")).toBe(0);
      expect(proposalsCount(database)).toBe(0);
    } finally {
      database.close();
    }
  });

  it("rejects internal bookkeeping fields in proposal patches and ignores them in direct store patches", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "dangerous patch",
          operations: [
            {
              kind: "update_task",
              operationId: "dangerous",
              taskId: TASK_ID,
              patch: { title: "New", sortKey: "ZZZZ" } as never,
            },
          ],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_proposal" }));
      expect(proposalsCount(database)).toBe(0);

      const before = database.sqlite
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(TASK_ID) as Record<string, unknown>;
      store.updateTask(
        TASK_ID,
        {
          sortKey: "ZZZZZZZZZZZZZZZ",
          occurrenceSeq: 99,
          missedCount: 42,
          seriesEndedAt: "2030-01-01T00:00:00.000Z",
          snoozedUntil: "2030-01-01T00:00:00.000Z",
          nextOccurrenceAt: "2030-01-01T00:00:00.000Z",
          nextOccurrenceLocal: "2030-01-01T00:00:00",
        } as never,
      );
      const after = database.sqlite
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(TASK_ID) as Record<string, unknown>;
      for (const column of [
        "sort_key",
        "occurrence_seq",
        "missed_count",
        "series_ended_at",
        "snoozed_until",
        "next_occurrence_at",
        "next_occurrence_local",
      ]) {
        expect(after[column], column).toBe(before[column]);
      }

      // The dedicated snooze path still writes snoozed_until.
      const snoozed = store.snoozeTask(
        TASK_ID,
        "2030-01-01T00:00:00.000Z",
        Number(after["rev"]),
      );
      expect(snoozed.after.snoozedUntil).toBe("2030-01-01T00:00:00.000Z");
    } finally {
      database.close();
    }
  });
});

describe("S3 invalid RRULE rejection", () => {
  it("rejects FREQ=BANANA at normalize and at the MCP tool, storing nothing", async () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      expect(() =>
        normalizeItemOperations(store, [
          {
            kind: "create_item",
            title: "Bad repeat",
            dueDate: "2026-11-03",
            remindTime: "09:00",
            repeat: "FREQ=BANANA",
          },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence", status: 400 }));
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "update_item", itemId: TASK_ID, repeat: "FREQ=BANANA" },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence" }));

      const ctx = toolContext(database);
      const result = await callTool(ctx, "morrow_propose_changes", {
        summary: "bad rule",
        operations: [
          { kind: "create_item", title: "Bad repeat", repeat: "FREQ=BANANA" },
        ],
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe("invalid_recurrence");
      expect(proposalsCount(database)).toBe(0);
      expect(count(database, "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Bad repeat'")).toBe(0);
    } finally {
      database.close();
    }
  });

  it("rejects invalid RRULEs on the direct createProposal path (no stuck pending)", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite);
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "bad create",
          operations: [
            {
              kind: "create_task",
              operationId: "bad-create",
              input: {
                title: "Bad",
                rrule: "FREQ=BANANA",
                dtstartLocal: "2026-11-03T09:00:00",
                timezone: "UTC",
              },
            },
          ],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence" }));
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "bad update",
          operations: [
            {
              kind: "update_task",
              operationId: "bad-update",
              taskId: TASK_ID,
              patch: {
                rrule: "FREQ=BANANA",
                dtstartLocal: "2026-11-03T09:00:00",
              },
            },
          ],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence" }));
      // Rule-only patch validated against the merged target schedule.
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "bad rule-only update",
          operations: [
            {
              kind: "update_task",
              operationId: "bad-rule-only",
              taskId: TASK_ID,
              patch: { rrule: "FREQ=BANANA" },
            },
          ],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence" }));
      // Rule-only / malformed-dtstart patches against a target that does
      // not exist (reachable only via a supplied baseRev) must also fail
      // creation, not sit pending.
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "bad rule-only missing target",
          operations: [
            {
              kind: "update_task",
              operationId: "bad-rule-only-missing",
              taskId: "no-such-task",
              baseRev: 999,
              patch: { rrule: "FREQ=BANANA" },
            } as never,
          ],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence" }));
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "bad dtstart type missing target",
          operations: [
            {
              kind: "update_task",
              operationId: "bad-dtstart-type",
              taskId: "no-such-task",
              baseRev: 999,
              patch: { rrule: "FREQ=BANANA", dtstartLocal: 123 },
            } as never,
          ],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_recurrence" }));
      expect(proposalsCount(database)).toBe(0);
    } finally {
      database.close();
    }
  });
});

describe("C5 user-scoped revision watermark and activity reads", () => {
  it("scopes currentMaxRev and proposal baseRev to the store user", () => {
    const database = seed();
    try {
      const db = database.sqlite;
      db.prepare("UPDATE tasks SET rev = 41 WHERE id = ?").run(TASK_ID);
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
         VALUES (?, 'member', 'not-used', 'UTC', 1, ?, ?)`,
      ).run(MEMBER_ID, NOW, NOW);
      db.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            occurrence_seq, recurrence_mode, clamp_policy, missed_count,
            sort_key, rev, created_at, updated_at)
         VALUES ('member-task', ?, NULL, 'Member task', 'open', 0, 0, 'UTC',
            0, 'schedule', 'skip', 0, 'V00000000000009', 7, ?, ?)`,
      ).run(MEMBER_ID, NOW, NOW);

      const ownerStore = new TaskStore(db, USER_ID);
      const memberStore = new TaskStore(db, MEMBER_ID);
      expect(ownerStore.currentMaxRev()).toBe(41);
      expect(memberStore.currentMaxRev()).toBe(7);

      const proposal = createProposal(memberStore, {
        conversationId: null,
        summary: "member proposal",
        operations: [
          {
            kind: "create_task",
            operationId: "member-create",
            input: { title: "Member item" },
          },
        ],
      });
      expect(proposal.baseRev).toBe(7);
    } finally {
      database.close();
    }
  });

  it("scopes activitySeq to the store user", () => {
    const database = seed();
    try {
      const db = database.sqlite;
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
         VALUES (?, 'member', 'not-used', 'UTC', 1, ?, ?)`,
      ).run(MEMBER_ID, NOW, NOW);
      const ownerStore = new TaskStore(db, USER_ID);
      const memberStore = new TaskStore(db, MEMBER_ID);
      const seq = ownerStore.insertActivity({
        actor: "user",
        actorId: USER_ID,
        action: "task.update",
        entityType: "task",
        entityId: TASK_ID,
        before: null,
        after: { title: "Milk" },
        summary: "seed activity",
      });
      expect(ownerStore.activitySeq(seq)?.["seq"]).toBe(seq);
      expect(memberStore.activitySeq(seq)).toBeNull();
    } finally {
      database.close();
    }
  });
});

describe("S2 canonicalJson __proto__ handling", () => {
  it("keeps __proto__ as an own key so differing payloads hash differently", () => {
    const a = JSON.parse('{"__proto__":{"polluted":1},"a":1}') as unknown;
    const b = JSON.parse('{"__proto__":{"polluted":2},"a":1}') as unknown;
    expect(canonicalJson(a)).toContain('"__proto__"');
    expect(hashPayload(a)).not.toBe(hashPayload(b));
    expect(hashPayload(a)).not.toBe(hashPayload({ a: 1 }));
    expect(hashPayload(b)).not.toBe(hashPayload({ a: 1 }));
    expect(
      ({} as Record<string, unknown>)["polluted"],
    ).toBeUndefined();
  });
});

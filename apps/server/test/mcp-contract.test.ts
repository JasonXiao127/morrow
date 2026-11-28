/**
 * Phase 2 MCP contract: exact tool surface, model-facing clock/approval URL,
 * required baseRev, safe 412s, and clientRequestId replay.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import { TASK_SORT_TS_MAX } from "@morrow/shared";
import {
  buildMcpApp,
  mcpStatus,
  rotateMcpToken,
  type McpServerOptions,
} from "../src/mcp.js";
import { MCP_TOOL_NAMES } from "@morrow/agent";

const USER_ID = "01900000-0000-7000-8000-000000000001";

type Db = ReturnType<typeof openDatabase>["sqlite"];

function seedOwner(db: Db): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
     VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
  ).run(USER_ID, now, now);
  db.prepare(
    `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
     VALUES ('inbox', ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
  ).run(USER_ID, now, now);
}

function parseRpc(response: { body: string; headers: Record<string, unknown> }) {
  const contentType = String(response.headers["content-type"] ?? "");
  if (contentType.includes("text/event-stream")) {
    const data = response.body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data[data.length - 1] ?? "{}") as Record<string, unknown>;
  }
  return JSON.parse(response.body) as Record<string, unknown>;
}

let db: Db;
let app: Awaited<ReturnType<typeof buildMcpApp>>;
let token = "";

async function rpc(payload: Record<string, unknown>) {
  const response = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    payload: { jsonrpc: "2.0", id: 1, ...payload },
  });
  return { status: response.statusCode, body: parseRpc(response) };
}

beforeEach(async () => {
  const opened = openDatabase({ path: ":memory:" });
  db = opened.sqlite;
  seedOwner(db);
  token = rotateMcpToken(db).token;
  app = await buildMcpApp({
    db: db as McpServerOptions["db"],
    appUrl: undefined,
  } as McpServerOptions);
  process.env["APP_URL"] = "https://morrow.example";
});

describe("MCP contract", () => {
  it("exposes exactly eleven reminders tools and no destructive surface", async () => {
    const listed = await rpc({ method: "tools/list", params: {} });
    const tools = (listed.body["result"] as { tools: Array<Record<string, unknown>> })
      .tools;
    expect(tools.map((tool) => tool["name"]).sort()).toEqual(
      [...MCP_TOOL_NAMES].sort(),
    );
    expect(
      tools.some((tool) =>
        /delete|shell|exec|file|web|browser/i.test(String(tool["name"])),
      ),
    ).toBe(false);
    const descriptions = tools.map((tool) => String(tool["description"]));
    expect(descriptions.some((text) => text.includes("baseRev"))).toBe(true);
    expect(
      descriptions.some((text) => text.includes("clientRequestId")),
    ).toBe(true);
    expect(mcpStatus(db).tokens).toHaveLength(1);
  });

  it("puts the server clock inside model-facing text", async () => {
    const called = await rpc({
      method: "tools/call",
      params: { name: "reminders_lists", arguments: {} },
    });
    const result = called.body["result"] as {
      content: Array<{ type: string; text: string }>;
    };
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("clock");
    expect(text).toContain("serverNowUtc");
    expect(text).toContain('"timezone": "UTC"');
    expect(text).not.toContain("structuredContent");
  });

  it("returns approvalUrl inside model-facing text", async () => {
    const called = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_propose",
        arguments: {
          summary: "One task",
          operations: [{ kind: "create_task", input: { title: "Proposed" } }],
        },
      },
    });
    const text = (
      called.body["result"] as { content: Array<{ text: string }> }
    ).content[0]?.text;
    expect(text).toContain("https://morrow.example/proposal/");
  });

  it("rejects a stale baseRev without leaking the task title", async () => {
    const created = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_create",
        arguments: { title: "Secret title" },
      },
    });
    const createdText = (
      created.body["result"] as { content: Array<{ text: string }> }
    ).content[0]?.text ?? "";
    const taskId = /"id": "([^"]+)"/.exec(createdText)?.[1] as string;
    expect(taskId).toBeTruthy();

    const stale = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_update",
        arguments: { taskId, baseRev: 999, patch: { title: "Renamed" } },
      },
    });
    const staleResult = stale.body["result"] as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const text = staleResult.content[0]?.text ?? "";
    expect(text).toContain("stale_revision");
    expect(text).not.toContain("Secret title");
  });

  it("rejects a non-IANA timezone as invalid arguments", async () => {
    const called = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_create",
        arguments: { title: "Bad zone", timezone: "Not/A_Zone" },
      },
    });
    const result = called.body["result"] as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    const error = JSON.parse(result.content[0]?.text ?? "{}") as {
      ok: boolean;
      error: { code: string; status: number };
    };
    expect(error.ok).toBe(false);
    expect(error.error.code).toBe("invalid_arguments");
    expect(error.error.status).toBe(400);
  });

  it("does not spend the write burst on stale revisions", async () => {
    const created = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_create",
        arguments: { title: "Quota target" },
      },
    });
    expect(created.status).toBe(200);
    const row = db
      .prepare("SELECT id, rev FROM tasks WHERE title = 'Quota target'")
      .get() as { id: string; rev: number };
    expect(row.id).toBeTruthy();

    for (let i = 0; i < 11; i += 1) {
      const stale = await rpc({
        method: "tools/call",
        params: {
          name: "reminders_update",
          arguments: {
            taskId: row.id,
            baseRev: row.rev + 100 + i,
            patch: { title: `Stale rename ${i}` },
          },
        },
      });
      const result = stale.body["result"] as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(result.isError).toBe(true);
      const error = JSON.parse(result.content[0]?.text ?? "{}") as {
        ok: boolean;
        error: { code: string; status: number };
      };
      expect(error.error.code).toBe("stale_revision");
      expect(error.error.status).toBe(412);
      expect(error.error.code).not.toBe("quota_writes");
    }

    const unchanged = db
      .prepare("SELECT rev FROM tasks WHERE id = ?")
      .get(row.id) as { rev: number };
    expect(unchanged.rev).toBe(row.rev);

    const updated = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_update",
        arguments: {
          taskId: row.id,
          baseRev: unchanged.rev,
          patch: { title: "Renamed after stale attempts" },
        },
      },
    });
    const result = updated.body["result"] as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("Renamed after stale attempts");
  });

  it("returns the REST inbox ids through reminders_list", async () => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
       VALUES ('work', ?, 'Work', 'V00000000000001', 0, 1, ?, ?)`,
    ).run(USER_ID, now, now);

    const create = async (arguments_: Record<string, unknown>) => {
      const called = await rpc({
        method: "tools/call",
        params: { name: "reminders_create", arguments: arguments_ },
      });
      const text = (
        called.body["result"] as { content: Array<{ text: string }> }
      ).content[0]?.text ?? "";
      return /"id": "([^"]+)"/.exec(text)?.[1] as string;
    };

    const inboxTask = await create({ title: "Inbox undated" });
    const listTask = await create({ title: "List undated", listId: "work" });
    const dated = await create({
      title: "Dated",
      dueDate: "2026-12-01",
    });
    const completed = await create({ title: "Completed" });
    const completedCall = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_complete",
        arguments: { taskId: completed, baseRev: 1 },
      },
    });
    expect(
      (completedCall.body["result"] as { isError?: boolean }).isError,
    ).toBeFalsy();

    const listed = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_list",
        arguments: { view: "inbox", status: "all" },
      },
    });
    const text = (
      listed.body["result"] as { content: Array<{ text: string }> }
    ).content[0]?.text ?? "";
    const ids = [...text.matchAll(/"id": "([^"]+)"/g)]
      .map((match) => match[1])
      .sort();
    const expected = (
      db
        .prepare(
          `SELECT id FROM tasks
            WHERE status = 'open' AND sort_day_key IS NULL AND sort_ts = ?
              AND deleted_at IS NULL
            ORDER BY id`,
        )
        .all(TASK_SORT_TS_MAX) as Array<{ id: string }>
    )
      .map((row) => row.id)
      .sort();

    expect(ids).toEqual(expected);
    expect(ids).toContain(inboxTask);
    expect(ids).toContain(listTask);
    expect(ids).not.toContain(dated);
    expect(ids).not.toContain(completed);
  });

  it("accepts a 20-task brain dump in one proposal", async () => {
    const operations = Array.from({ length: 20 }, (_, index) => ({
      kind: "create_task",
      input: { title: `Dump ${index + 1}` },
    }));
    const called = await rpc({
      method: "tools/call",
      params: {
        name: "reminders_propose",
        arguments: { summary: "Brain dump", operations },
      },
    });
    const text = (
      called.body["result"] as { content: Array<{ text: string }> }
    ).content[0]?.text ?? "";
    expect(text).toContain('"operationCount": 20');
  });

  it("replays a clientRequestId without creating a second task", async () => {
    const args = {
      title: "Only once",
      clientRequestId: "req-123",
    };
    const first = await rpc({
      method: "tools/call",
      params: { name: "reminders_create", arguments: args },
    });
    const second = await rpc({
      method: "tools/call",
      params: { name: "reminders_create", arguments: args },
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = 'Only once'")
      .get() as { n: number };
    expect(count.n).toBe(1);
    expect(
      (await rpc({
        method: "tools/call",
        params: {
          name: "reminders_create",
          arguments: { title: "Different", clientRequestId: "req-123" },
        },
      })).body["result"],
    ).toMatchObject({ isError: true });
  });
});

/**
 * v1.1 MCP contract: four coarse morrow_* tools, model-facing clock and
 * review URL, local-list/date normalization, and approval policies.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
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

function untrustedJson(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
}

async function call(name: string, args: Record<string, unknown>) {
  const response = await rpc({
    method: "tools/call",
    params: { name, arguments: args },
  });
  return response.body["result"] as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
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
  it("exposes exactly four morrow tools and no destructive surface", async () => {
    const listed = await rpc({ method: "tools/list", params: {} });
    const tools = (
      listed.body["result"] as { tools: Array<Record<string, unknown>> }
    ).tools;
    expect(tools.map((tool) => tool["name"]).sort()).toEqual(
      [...MCP_TOOL_NAMES].sort(),
    );
    expect(tools).toHaveLength(4);
    expect(
      tools.some((tool) =>
        /delete|shell|exec|file|web|browser/i.test(String(tool["name"])),
      ),
    ).toBe(false);
    const descriptions = tools.map((tool) => String(tool["description"]));
    expect(descriptions.some((text) => text.includes("clientRequestId"))).toBe(
      true,
    );
    expect(mcpStatus(db).tokens).toHaveLength(1);
  });

  it("puts the server clock inside model-facing text", async () => {
    const result = await call("morrow_get_workspace", {});
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("clock");
    expect(text).toContain("serverNowUtc");
    expect(text).toContain('"timezone": "UTC"');
    expect(text).not.toContain("structuredContent");
  });

  it("returns the canonical review URL inside model-facing text", async () => {
    const result = await call("morrow_propose_changes", {
      summary: "One task",
      operations: [{ kind: "create_item", title: "Proposed" }],
    });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("https://morrow.example/?review=");
  });

  it("rejects invalid local dates and times as invalid arguments", async () => {
    for (const operation of [
      { kind: "create_item", title: "Bad date", dueDate: "12/01/2026" },
      { kind: "create_item", title: "Bad time", remindTime: "9am" },
    ]) {
      const result = await call("morrow_propose_changes", {
        summary: "Bad schedule",
        operations: [operation],
      });
      expect(result.isError).toBe(true);
      const error = JSON.parse(result.content[0]?.text ?? "{}") as {
        ok: boolean;
        error: { code: string; status: number };
      };
      expect(error.ok).toBe(false);
      expect(error.error.code).toBe("invalid_arguments");
      expect(error.error.status).toBe(400);
    }
  });

  it("keeps the Inbox unfiled plus undated in the workspace snapshot", async () => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
       VALUES ('work', ?, 'Work', 'V00000000000001', 0, 1, ?, ?)`,
    ).run(USER_ID, now, now);
    const insert = (id: string, title: string, listId: string | null, due: string | null) => {
      db.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, due_date, all_day,
            occurrence_seq, recurrence_mode, clamp_policy, missed_count,
            sort_key, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', 0, ?, 1, 0, 'schedule', 'skip', 0,
           ?, 1, ?, ?)`,
      ).run(id, USER_ID, listId, title, due, id.slice(-4), now, now);
    };
    insert("01900000-0000-7000-8000-000000000101", "Inbox undated", null, null);
    insert("01900000-0000-7000-8000-000000000102", "List undated", "work", null);
    insert("01900000-0000-7000-8000-000000000103", "Dated", null, "2026-12-01");

    const result = await call("morrow_get_workspace", {});
    const data = untrustedJson(result.content[0]?.text ?? "") as {
      counts: { inbox: number };
      items: Array<{ id: string; dueDate: string | null }>;
    };
    expect(data.counts.inbox).toBe(1);
    const ids = data.items.map((item) => item.id);
    expect(ids).toContain("01900000-0000-7000-8000-000000000102");
    expect(ids).toContain("01900000-0000-7000-8000-000000000103");
  });

  it("resolves listName and converts local date/time using the account zone", async () => {
    const result = await call("morrow_propose_changes", {
      summary: "Groceries",
      operations: [
        { kind: "create_list", name: "Groceries" },
        {
          kind: "create_item",
          title: "Oat milk",
          listName: "groceries",
          dueDate: "2026-11-05",
          remindTime: "09:30",
        },
      ],
    });
    expect(result.isError).toBeFalsy();
    const text = result.content[0]?.text ?? "";
    const proposalId = /[?&]review=([0-9a-zA-Z-]+)/.exec(text)?.[1] as string;
    const proposed = db
      .prepare("SELECT operations_json FROM proposals WHERE id = ?")
      .get(proposalId) as { operations_json: string };
    const operations = JSON.parse(proposed.operations_json) as Array<
      Record<string, unknown>
    >;
    const item = operations.find((operation) => operation["kind"] === "create_task");
    const input = item?.["input"] as Record<string, unknown>;
    expect(input["dueAt"]).toBe("2026-11-05T09:30:00.000Z");
    expect(input["reminderTimeLocal"]).toBe("09:30:00");
    expect(input["listId"]).toBeTruthy();
  });

  it("accepts a 20-item brain dump in one proposal", async () => {
    const operations = Array.from({ length: 20 }, (_, index) => ({
      kind: "create_item",
      title: `Dump ${index + 1}`,
    }));
    const result = await call("morrow_propose_changes", {
      summary: "Brain dump",
      operations,
    });
    expect(result.content[0]?.text).toContain('"operationCount": 20');
  });

  it("auto-applies up to five simple creates under the opt-in policy", async () => {
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES ('hermesApprovalPolicy', ?, 1, ?)`,
    ).run(JSON.stringify("auto_apply_simple_adds"), new Date().toISOString());

    const result = await call("morrow_propose_changes", {
      summary: "Two adds",
      operations: [
        { kind: "create_item", title: "Auto one" },
        { kind: "create_item", title: "Auto two" },
      ],
    });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain('"appliedImmediately": true');
    expect(text).toContain('"status": "applied"');
    const count = db
      .prepare(
        "SELECT COUNT(*) AS n FROM tasks WHERE title IN ('Auto one','Auto two') AND deleted_at IS NULL",
      )
      .get() as { n: number };
    expect(count.n).toBe(2);

    const six = await call("morrow_propose_changes", {
      summary: "Six adds",
      operations: Array.from({ length: 6 }, (_, index) => ({
        kind: "create_item",
        title: `Too many ${index}`,
      })),
    });
    expect(six.content[0]?.text).toContain('"appliedImmediately": false');
    const pending = db
      .prepare(
        "SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' AND deleted_at IS NULL",
      )
      .get() as { n: number };
    expect(pending.n).toBe(1);
  });

  it("replays a clientRequestId without creating a second proposal", async () => {
    const args = {
      summary: "Only once",
      operations: [{ kind: "create_item", title: "Only once" }],
      clientRequestId: "req-123",
    };
    const first = await call("morrow_propose_changes", args);
    const second = await call("morrow_propose_changes", args);
    expect(first.content[0]?.text).toContain("proposalId");
    const firstData = untrustedJson(first.content[0]?.text ?? "");
    const secondData = untrustedJson(second.content[0]?.text ?? "");
    expect(secondData["proposalId"]).toBe(firstData["proposalId"]);
    const count = db
      .prepare(
        "SELECT COUNT(*) AS n FROM proposals WHERE summary = 'Only once' AND deleted_at IS NULL",
      )
      .get() as { n: number };
    expect(count.n).toBe(1);
    const conflicting = await call("morrow_propose_changes", {
      ...args,
      operations: [{ kind: "create_item", title: "Different" }],
    });
    expect(conflicting.isError).toBe(true);
    expect(conflicting.content[0]?.text).toContain("idempotency_conflict");
  });

  it("lists pending proposals through morrow_get_proposals", async () => {
    await call("morrow_propose_changes", {
      summary: "Review me",
      operations: [{ kind: "create_item", title: "Review me" }],
    });
    const result = await call("morrow_get_proposals", {});
    expect(result.content[0]?.text).toContain("Review me");
    expect(result.content[0]?.text).toContain('"status": "pending"');
  });
});

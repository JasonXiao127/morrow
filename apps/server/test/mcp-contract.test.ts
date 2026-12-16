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

async function rpcRaw(payload: unknown) {
  const response = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    payload: JSON.stringify(payload),
  });
  return {
    status: response.statusCode,
    bodyText: response.body,
    contentType: String(response.headers["content-type"] ?? ""),
  };
}

const validInitialize = (id: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
});

const invalidInitialize = (id: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: { protocolVersion: "2024-11-05", capabilities: {} },
});

const pingRequest = (id: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "ping",
  params: {},
});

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

  it("maps invalid JSON to a 400 JSON-RPC parse error envelope", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      payload: "{not valid json",
    });
    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body) as {
      jsonrpc: string;
      id: unknown;
      error: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(-32700);
    expect(body.error.message).toContain("Parse error");
    expect(response.body).not.toContain("FST_ERR_CTP_INVALID_JSON_BODY");

    // The parse failure must not poison the app: valid calls still work.
    const listed = await rpc({ method: "tools/list", params: {} });
    expect(listed.status).toBe(200);
  });

  it("maps invalid JSON on the encoded /%6dcp path to the same parse error", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/%6dcp",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      payload: "{not valid json",
    });
    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body) as {
      jsonrpc: string;
      id: unknown;
      error: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(-32700);
    expect(body.error.message).toContain("Parse error");
    expect(response.body).not.toContain("FST_ERR_CTP_INVALID_JSON_BODY");
  });

  it("maps an oversized body to a 413 JSON-RPC parse error envelope", async () => {
    const payload = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"${"x".repeat(2 * 1024 * 1024)}"}}`;
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      payload,
    });
    expect(response.statusCode).toBe(413);
    const body = JSON.parse(response.body) as {
      jsonrpc: string;
      id: unknown;
      error: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(-32700);
    expect(body.error.message).toContain("Parse error");
    expect(response.body).not.toContain("FST_ERR_CTP_BODY_TOO_LARGE");
  });

  it("keeps the 401 auth envelope for unauthenticated invalid JSON", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: "{not valid json",
    });
    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body) as {
      jsonrpc: string;
      id: unknown;
      error: { code: number };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(-32001);
  });

  it("maps an initialize without clientInfo to a sanitized -32602", async () => {
    const missing = await rpc({
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    });
    expect(missing.status).toBe(400);
    const missingError = missing.body["error"] as {
      code: number;
      message: string;
    };
    expect(missing.body["id"]).toBe(1);
    expect(missingError.code).toBe(-32602);
    expect(missingError.message).toBe(
      "Invalid params: clientInfo is required.",
    );
    expect(JSON.stringify(missing.body)).not.toContain("ZodError");
    expect(JSON.stringify(missing.body)).not.toContain('"issues"');

    const incomplete = await rpc({
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client" },
      },
    });
    const incompleteError = incomplete.body["error"] as {
      code: number;
      message: string;
    };
    expect(incompleteError.code).toBe(-32602);
    expect(incompleteError.message).toBe(
      "Invalid params: clientInfo.version is required.",
    );
    expect(JSON.stringify(incomplete.body)).not.toContain("ZodError");
  });

  it("maps an initialize without params to a sanitized -32602", async () => {
    const response = await rpc({ method: "initialize" });
    expect(response.status).toBe(400);
    const error = response.body["error"] as { code: number; message: string };
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("Invalid params:");
    expect(JSON.stringify(response.body)).not.toContain("ZodError");
    expect(JSON.stringify(response.body)).not.toContain('"issues"');
  });

  it("keeps valid initialize negotiation unchanged", async () => {
    const valid = await rpc({
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(valid.status).toBe(200);
    const result = valid.body["result"] as Record<string, unknown>;
    expect(result["protocolVersion"]).toBe("2024-11-05");

    const future = await rpc({
      method: "initialize",
      params: {
        protocolVersion: "2099-01-01",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(future.status).toBe(200);
    const futureResult = future.body["result"] as Record<string, unknown>;
    expect(futureResult["protocolVersion"]).toBe("2025-11-25");
  });

  it("sanitizes a single-element batch bad initialize to -32602 without a Zod dump", async () => {
    const response = await rpcRaw([invalidInitialize(7)]);
    expect(response.status).toBe(200);
    const body = JSON.parse(response.bodyText) as Array<
      Record<string, unknown>
    >;
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(body[0]?.["id"]).toBe(7);
    const error = body[0]?.["error"] as { code: number; message: string };
    expect(error.code).toBe(-32602);
    expect(error.message).toBe("Invalid params: clientInfo is required.");
    expect(response.bodyText).not.toContain("ZodError");
    expect(response.bodyText).not.toContain('"issues"');
    expect(response.bodyText).not.toContain("-32603");
  });

  it("keeps mixed batch order: bad initialize synthesized, ping still dispatched", async () => {
    const response = await rpcRaw([invalidInitialize(7), pingRequest(2)]);
    expect(response.status).toBe(200);
    const body = JSON.parse(response.bodyText) as Array<
      Record<string, unknown>
    >;
    expect(body).toHaveLength(2);
    expect(body[0]?.["id"]).toBe(7);
    expect(
      (body[0]?.["error"] as { code: number }).code,
    ).toBe(-32602);
    expect(body[1]?.["id"]).toBe(2);
    expect(body[1]?.["result"]).toEqual({});
    expect(response.bodyText).not.toContain("ZodError");

    const reversed = await rpcRaw([pingRequest(2), invalidInitialize(7)]);
    const reversedBody = JSON.parse(reversed.bodyText) as Array<
      Record<string, unknown>
    >;
    expect(reversedBody.map((entry) => entry["id"])).toEqual([2, 7]);
    expect(reversedBody[0]?.["result"]).toEqual({});
    expect(
      (reversedBody[1]?.["error"] as { code: number }).code,
    ).toBe(-32602);
  });

  it("serves a valid initialize+ping batch with both results", async () => {
    const response = await rpcRaw([validInitialize(1), pingRequest(2)]);
    expect(response.status).toBe(200);
    const body = JSON.parse(response.bodyText) as Array<
      Record<string, unknown>
    >;
    expect(body.map((entry) => entry["id"])).toEqual([1, 2]);
    const result = body[0]?.["result"] as Record<string, unknown>;
    expect(result["protocolVersion"]).toBe("2024-11-05");
    expect(body[1]?.["result"]).toEqual({});
  });

  it("rejects object/array ids with -32600 and a null id", async () => {
    const arrayIdBatch = await rpcRaw([pingRequest([1]), pingRequest(2)]);
    expect(arrayIdBatch.status).toBe(200);
    const batchBody = JSON.parse(arrayIdBatch.bodyText) as Array<
      Record<string, unknown>
    >;
    expect(batchBody[0]?.["id"]).toBeNull();
    expect(
      (batchBody[0]?.["error"] as { code: number; message: string }).code,
    ).toBe(-32600);
    expect(batchBody[1]?.["id"]).toBe(2);
    expect(batchBody[1]?.["result"]).toEqual({});

    const objectIdBatch = await rpcRaw([pingRequest({ bad: 1 })]);
    const objectBody = JSON.parse(objectIdBatch.bodyText) as Array<
      Record<string, unknown>
    >;
    expect(objectBody[0]?.["id"]).toBeNull();
    expect(
      (objectBody[0]?.["error"] as { code: number }).code,
    ).toBe(-32600);

    const objectIdSingle = await rpcRaw(pingRequest({ bad: 1 }));
    expect(objectIdSingle.status).toBe(400);
    const singleBody = JSON.parse(objectIdSingle.bodyText) as Record<
      string,
      unknown
    >;
    expect(singleBody["id"]).toBeNull();
    expect(
      (singleBody["error"] as { code: number }).code,
    ).toBe(-32600);
    expect(objectIdSingle.bodyText).not.toContain("ZodError");

    const arrayIdSingle = await rpcRaw(pingRequest([1, 2]));
    expect(arrayIdSingle.status).toBe(400);
    const arraySingleBody = JSON.parse(arrayIdSingle.bodyText) as Record<
      string,
      unknown
    >;
    expect(arraySingleBody["id"]).toBeNull();
    expect(
      (arraySingleBody["error"] as { code: number }).code,
    ).toBe(-32600);
  });

  it("passes a valid ping+ping batch through unchanged", async () => {
    const response = await rpcRaw([pingRequest(1), pingRequest(2)]);
    expect(response.status).toBe(200);
    expect(response.contentType).toContain("text/event-stream");
    expect(response.bodyText).toContain('"id":1');
    expect(response.bodyText).toContain('"id":2');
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

/**
 * v1.1 acceptance: list mode/pin, inbox semantics, Hermes settings/pocket,
 * proposal overrides, and create_list undo through the real app.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { TaskStore, createProposal } from "@morrow/agent";
import { buildApp } from "../src/index.js";
import { resetConfigCache } from "../src/config.js";

// urlGuard resolves every gateway host at send time. Keep the manual gateway
// test hermetic and public-classified without touching the network.
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async (host: string) => [
      {
        address: host === "rebind.example" ? "127.0.0.1" : "93.184.216.34",
        family: 4,
      },
    ]),
  },
}));

const PASSWORD = "correct-horse-battery-staple-v11-01";
const SETUP_TOKEN = "test-setup-token-v11-01";
const NOW = new Date().toISOString();

let dir = "";
let app: FastifyInstance;
let baseUrl = "";
let cookie = "";
let userId = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

async function api(
  method: string,
  url: string,
  payload?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie, ...extraHeaders },
    payload,
  });
}

async function createTask(title: string, listId: string | null = null) {
  const id = newId();
  const res = await api("POST", "/api/tasks", { id, title, listId });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; rev: number };
}

function sseFrames(body: string): Array<{
  event: string;
  data: Record<string, unknown>;
}> {
  return body
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() ?? "message";
      const raw = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      return { event, data: JSON.parse(raw) as Record<string, unknown> };
    });
}

/**
 * Drive the SSE route over a real loopback socket. A stubbed upstream `fetch`
 * would otherwise also replace the test's own client fetch, so use node:http.
 */
function postSseStream(payload: unknown) {
  let buffer = "";
  let responseRaw: http.IncomingMessage | null = null;
  let resolveEnded = (): void => {};
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  const request = http.request(`${baseUrl}/api/hermes/ask/stream`, {
    method: "POST",
    headers: {
      cookie,
      "content-type": "application/json",
      accept: "text/event-stream",
    },
  });
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    request.once("response", (res) => {
      responseRaw = res;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
      });
      res.once("end", resolveEnded);
      res.once("close", resolveEnded);
      // Client teardown in the abort test is expected.
      res.on("error", () => {});
      resolve(res);
    });
    request.once("error", (error) => {
      if (buffer.length === 0) reject(error);
    });
  });
  request.end(JSON.stringify(payload));
  const waitFor = async (needle: string, timeoutMs = 2_000): Promise<string> => {
    const started = Date.now();
    while (!buffer.includes(needle)) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(
          `stream did not receive ${needle}; got ${buffer.slice(0, 400)}`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    return buffer;
  };
  return {
    response,
    ended,
    text: () => buffer,
    waitFor,
    destroy: () => {
      responseRaw?.destroy();
      request.destroy();
    },
  };
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "MCP_ENABLED",
    "HERMES_LLM_API_KEY",
    "OPENAI_API_KEY",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-v11-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  delete process.env["MCP_ENABLED"];
  delete process.env["HERMES_LLM_API_KEY"];
  delete process.env["OPENAI_API_KEY"];
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = cookieOf(setup);
  userId = (setup.json() as { user: { id: string } }).user.id;
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  await app.close();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
});

describe("v1.1 lists", () => {
  it("stores mode and pinned on create and patch", async () => {
    const id = newId();
    const created = await api("POST", "/api/lists", {
      id,
      name: "Groceries",
      color: "moss",
      mode: "checklist",
      pinned: true,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ mode: "checklist", pinned: 1 });

    const patched = await api(
      "PATCH",
      `/api/lists/${id}`,
      { mode: "tasks", pinned: false },
      { "if-match": `"rev-${(created.json() as { rev: number }).rev}"` },
    );
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ mode: "tasks", pinned: 0 });

    const bootstrap = await api("GET", "/api/bootstrap");
    const lists = (bootstrap.json() as { lists: Array<Record<string, unknown>> })
      .lists;
    expect(lists.find((list) => list["id"] === id)).toMatchObject({
      mode: "tasks",
      pinned: 0,
    });
  });

  it("stores list header notes, collapse state, and manual rail order", async () => {
    const id = newId();
    const created = await api("POST", "/api/lists", {
      id,
      name: "Trip",
      pinned: true,
      pinnedOrder: 3,
      headerNote: "Passport, tickets, charger",
      headerNoteCollapsed: true,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      pinned_order: 3,
      header_note: "Passport, tickets, charger",
      header_note_collapsed: 1,
    });

    const lists = (await api("GET", "/api/lists")).json() as {
      lists: Array<Record<string, unknown>>;
    };
    expect(lists.lists.find((list) => list["id"] === id)).toMatchObject({
      pinned_order: 3,
      header_note: "Passport, tickets, charger",
      header_note_collapsed: 1,
    });
    const bootstrap = (await api("GET", "/api/bootstrap")).json() as {
      lists: Array<Record<string, unknown>>;
    };
    expect(bootstrap.lists.find((list) => list["id"] === id)).toMatchObject({
      pinned_order: 3,
      header_note_collapsed: 1,
    });

    const rev = (created.json() as { rev: number }).rev;
    const cleared = await api(
      "PATCH",
      `/api/lists/${id}`,
      { pinnedOrder: null, headerNote: null, headerNoteCollapsed: false },
      { "if-match": `"rev-${rev}"` },
    );
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({
      pinned_order: null,
      header_note: null,
      header_note_collapsed: 0,
    });

    const tooLong = await api(
      "PATCH",
      `/api/lists/${id}`,
      { headerNote: "x".repeat(100_001) },
      { "if-match": `"rev-${(cleared.json() as { rev: number }).rev}"` },
    );
    expect(tooLong.statusCode).toBe(400);
    expect((tooLong.json() as { code?: string }).code).toBe("bad_request");

    const badCollapsed = await api(
      "PATCH",
      `/api/lists/${id}`,
      { headerNoteCollapsed: "yes" },
      { "if-match": `"rev-${(cleared.json() as { rev: number }).rev}"` },
    );
    expect(badCollapsed.statusCode).toBe(400);

    const badOrder = await api("POST", "/api/lists", {
      name: "Bad order",
      pinnedOrder: 1.5,
    });
    expect(badOrder.statusCode).toBe(400);
  });

  it("clears checked items atomically and keeps undo activity", async () => {
    const listRes = await api("POST", "/api/lists", {
      name: "Chores",
      mode: "checklist",
    });
    const list = listRes.json() as { id: string; rev: number };
    const first = await createTask("Dishes", list.id);
    const second = await createTask("Laundry", list.id);
    await createTask("Still open", list.id);
    for (const task of [first, second]) {
      const done = await api(
        "POST",
        `/api/tasks/${task.id}/complete`,
        {},
        { "if-match": `"rev-${task.rev}"` },
      );
      expect(done.statusCode).toBe(200);
    }

    const cleared = await api(
      "POST",
      `/api/lists/${list.id}/clear-checked`,
      {},
      { "if-match": `"rev-${list.rev}"` },
    );
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ cleared: 2 });
    const rows = getDb()
      .prepare(
        "SELECT id, deleted_at FROM tasks WHERE list_id = ? ORDER BY title",
      )
      .all(list.id) as Array<{ id: string; deleted_at: string | null }>;
    expect(rows.find((row) => row.id === first.id)?.deleted_at).not.toBeNull();
    expect(rows.find((row) => row.id === second.id)?.deleted_at).not.toBeNull();
    expect(rows.find((row) => row.deleted_at === null)).toBeTruthy();

    const undoActivity = getDb()
      .prepare(
        "SELECT seq FROM activity WHERE action = 'task.delete' AND entity_id = ?",
      )
      .get(first.id) as { seq: number } | undefined;
    expect(undoActivity?.seq).toBeTruthy();
    const undone = await api(
      "POST",
      `/api/activity/${undoActivity!.seq}/undo`,
    );
    expect(undone.statusCode).toBe(200);
    const restored = getDb()
      .prepare("SELECT deleted_at FROM tasks WHERE id = ?")
      .get(first.id) as { deleted_at: string | null };
    expect(restored.deleted_at).toBeNull();
  });

  it("restores a whole clear-checked batch through the batch undo route", async () => {
    const listRes = await api("POST", "/api/lists", {
      name: "Batch restore",
      mode: "checklist",
    });
    const list = listRes.json() as { id: string; rev: number };
    const first = await createTask("Batch one", list.id);
    const second = await createTask("Batch two", list.id);
    for (const task of [first, second]) {
      const done = await api(
        "POST",
        `/api/tasks/${task.id}/complete`,
        {},
        { "if-match": `"rev-${task.rev}"` },
      );
      expect(done.statusCode).toBe(200);
    }
    const cleared = await api(
      "POST",
      `/api/lists/${list.id}/clear-checked`,
      {},
      { "if-match": `"rev-${list.rev}"` },
    );
    expect(cleared.statusCode).toBe(200);
    const body = cleared.json() as { cleared: number; batchId: string };
    expect(body.cleared).toBe(2);

    const undone = await api(
      "POST",
      `/api/activity/batch/${body.batchId}/undo`,
    );
    expect(undone.statusCode).toBe(200);
    const rows = getDb()
      .prepare(
        "SELECT id, status, deleted_at FROM tasks WHERE list_id = ? ORDER BY title",
      )
      .all(list.id) as Array<{
      id: string;
      status: string;
      deleted_at: string | null;
    }>;
    expect(rows.map((row) => row.deleted_at)).toEqual([null, null]);
    expect(rows.map((row) => row.status)).toEqual(["done", "done"]);
  });
});

describe("v1.1 daily notes", () => {
  it("upserts, clears, filters, and bootstraps non-empty notes", async () => {
    const empty = await api("GET", "/api/daily-notes/2026-12-04");
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      date: "2026-12-04",
      content: "",
      rev: 0,
      updatedAt: null,
    });

    const saved = await api("PUT", "/api/daily-notes/2026-12-04", {
      content: "Call the dentist\nPick up parcel",
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      date: "2026-12-04",
      content: "Call the dentist\nPick up parcel",
      rev: 1,
    });
    expect(typeof (saved.json() as { updatedAt?: unknown }).updatedAt).toBe(
      "string",
    );

    const updated = await api("PUT", "/api/daily-notes/2026-12-04", {
      content: "Call the dentist",
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      date: "2026-12-04",
      content: "Call the dentist",
      rev: 2,
    });

    await api("PUT", "/api/daily-notes/2026-12-05", {
      content: "Weekend plan",
    });
    const list = await api("GET", "/api/daily-notes");
    expect(list.statusCode).toBe(200);
    expect(
      (list.json() as { notes: Array<{ date: string }> }).notes.map(
        (note) => note.date,
      ),
    ).toEqual(["2026-12-04", "2026-12-05"]);

    const dateFiltered = await api(
      "GET",
      "/api/daily-notes?date=2026-12-05",
    );
    expect(
      (dateFiltered.json() as { notes: Array<{ content: string }> }).notes,
    ).toEqual([
      expect.objectContaining({ date: "2026-12-05", content: "Weekend plan" }),
    ]);
    const range = await api(
      "GET",
      "/api/daily-notes?from=2026-12-05&to=2026-12-05",
    );
    expect(
      (range.json() as { notes: Array<{ date: string }> }).notes.map(
        (note) => note.date,
      ),
    ).toEqual(["2026-12-05"]);

    const bootstrap = (await api("GET", "/api/bootstrap")).json() as {
      dailyNotes: Array<{ date: string; content: string }>;
    };
    expect(bootstrap.dailyNotes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          date: "2026-12-04",
          content: "Call the dentist",
        }),
      ]),
    );

    const cleared = await api("PUT", "/api/daily-notes/2026-12-04", {
      content: "  \n\t ",
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({
      date: "2026-12-04",
      content: "",
      rev: 0,
      updatedAt: null,
    });
    const afterClear = await api("GET", "/api/daily-notes");
    expect(
      (afterClear.json() as { notes: Array<{ date: string }> }).notes.map(
        (note) => note.date,
      ),
    ).toEqual(["2026-12-05"]);
  });

  it("rejects malformed dates, ranges, and bodies", async () => {
    for (const url of [
      "/api/daily-notes/2026-02-30",
      "/api/daily-notes/not-a-date",
      "/api/daily-notes?from=2026-12-05&to=2026-12-01",
      "/api/daily-notes?date=nope",
    ]) {
      const res = await api("GET", url);
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe("bad_request");
    }
    const missing = await api("PUT", "/api/daily-notes/2026-12-04", {});
    expect(missing.statusCode).toBe(400);
    const oversized = await api("PUT", "/api/daily-notes/2026-12-04", {
      content: "x".repeat(100_001),
    });
    expect(oversized.statusCode).toBe(400);
  });
});

describe("v1.1 inbox", () => {
  it("returns only unfiled AND undated open items", async () => {
    const listRes = await api("POST", "/api/lists", { name: "Work" });
    const list = listRes.json() as { id: string };
    const inbox = await createTask("Inbox undated");
    const listed = await createTask("List undated", list.id);
    const dated = await createTask("Dated");
    const patch = await api(
      "PATCH",
      `/api/tasks/${dated.id}`,
      { dueDate: "2026-12-01", allDay: true },
      { "if-match": `"rev-${dated.rev}"` },
    );
    expect(patch.statusCode).toBe(200);

    const res = await api("GET", "/api/tasks?view=inbox&limit=200");
    expect(res.statusCode).toBe(200);
    const ids = (res.json() as { tasks: Array<{ id: string }> }).tasks.map(
      (task) => task.id,
    );
    expect(ids).toContain(inbox.id);
    expect(ids).not.toContain(listed.id);
    expect(ids).not.toContain(dated.id);
  });
});

describe("v1.1 settings and Hermes", () => {
  it("saves non-secret Hermes preferences without exposing credentials", async () => {
    const res = await api("PATCH", "/api/settings", {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "auto_apply_simple_adds",
      hermesGatewayUrl: "",
      weekStartsOn: 1,
      defaultRemindTime: "08:30",
    });
    expect(res.statusCode).toBe(200);
    const settings = (await api("GET", "/api/settings")).json() as {
      settings: Record<string, unknown>;
    };
    expect(settings.settings).toMatchObject({
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "auto_apply_simple_adds",
      weekStartsOn: 1,
      defaultRemindTime: "08:30",
    });
    process.env["HERMES_LLM_API_KEY"] = "sk-test-secret-never-export";
    try {
      const bootstrap = (await api("GET", "/api/bootstrap")).json() as {
        settings: Record<string, unknown>;
      };
      expect(JSON.stringify(bootstrap.settings)).not.toContain(
        "sk-test-secret-never-export",
      );
    } finally {
      delete process.env["HERMES_LLM_API_KEY"];
    }
  });

  it("returns 409 when Hermes is off", async () => {
    await api("PATCH", "/api/settings", { hermesMode: "off" });
    const res = await api("POST", "/api/hermes/ask", {
      prompt: "Plan my day",
      context: { activeView: "today" },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { code?: string }).code).toBe("hermes_off");
  });

  it("returns a problem+json 409 before hijacking the progress stream", async () => {
    await api("PATCH", "/api/settings", { hermesMode: "off" });
    const res = await api("POST", "/api/hermes/ask/stream", {
      prompt: "Plan my day",
      context: { activeView: "today" },
    });
    expect(res.statusCode).toBe(409);
    expect(String(res.headers["content-type"])).toContain(
      "application/problem+json",
    );
    expect((res.json() as { code?: string }).code).toBe("hermes_off");
  });

  it("rejects an invalid stream body before opening the stream", async () => {
    const res = await api("POST", "/api/hermes/ask/stream", {
      prompt: "",
      context: { activeView: "today" },
    });
    expect(res.statusCode).toBe(400);
    expect(String(res.headers["content-type"])).toContain(
      "application/problem+json",
    );
    expect((res.json() as { code?: string }).code).toBe("invalid_request");
  });

  it("fails cleanly when direct_llm has no key", async () => {
    await api("PATCH", "/api/settings", { hermesMode: "direct_llm" });
    const res = await api("POST", "/api/hermes/ask", {
      prompt: "What is next?",
      context: { activeView: "today" },
    });
    expect(res.statusCode).toBe(503);
    expect((res.json() as { code?: string }).code).toBe("hermes_config_missing");
  });

  it("calls an OpenAI-compatible endpoint and normalizes a proposal", async () => {
    process.env["HERMES_LLM_API_KEY"] = "sk-test-key";
    await api("PATCH", "/api/settings", {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "I can add that.",
                  proposalSummary: "Add milk",
                  operations: [{ kind: "create_item", title: "Milk" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Add milk",
        context: { activeView: "today" },
        turns: [{ role: "user", text: "Hello" }],
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        reply: string;
        proposal: { proposalId: string; status: string };
        persisted: boolean;
      };
      expect(body.reply).toBe("I can add that.");
      expect(body.proposal?.status).toBe("pending");
      expect(body.persisted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      delete process.env["HERMES_LLM_API_KEY"];
    }
  });

  it("streams progress stages and the final answer for direct_llm", async () => {
    process.env["HERMES_LLM_API_KEY"] = "sk-test-key";
    await api("PATCH", "/api/settings", {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "I can add that.",
                  proposalSummary: "Add milk",
                  operations: [{ kind: "create_item", title: "Milk" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await api("POST", "/api/hermes/ask/stream", {
        prompt: "Add milk",
        context: { activeView: "today" },
      });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers["content-type"])).toContain(
        "text/event-stream",
      );
      expect(String(res.headers["cache-control"])).toContain("no-cache");
      expect(res.headers["x-accel-buffering"]).toBe("no");
      const frames = sseFrames(res.body);
      const progress = frames.filter((frame) => frame.event === "progress");
      const stages = progress.map((frame) => frame.data["stage"]);
      expect(stages.slice(0, 3)).toEqual([
        "preparing",
        "connecting",
        "waiting",
      ]);
      expect(stages).toContain("proposal");
      for (const frame of progress) {
        expect(typeof frame.data["label"]).toBe("string");
        expect(typeof frame.data["elapsedMs"]).toBe("number");
      }
      const done = frames.find((frame) => frame.event === "done");
      expect(done?.data).toMatchObject({
        reply: "I can add that.",
        mode: "direct_llm",
        persisted: false,
      });
      expect(typeof done?.data["elapsedMs"]).toBe("number");
      expect(
        (done?.data["proposal"] as { status?: string } | undefined)?.status,
      ).toBe("pending");
      expect(frames.some((frame) => frame.event === "error")).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      delete process.env["HERMES_LLM_API_KEY"];
    }
  });

  it("streams progress and done over a real Node HTTP socket", async () => {
    process.env["HERMES_LLM_API_KEY"] = "sk-test-key";
    await api("PATCH", "/api/settings", {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "I can add that.",
                  proposalSummary: "Add milk",
                  operations: [{ kind: "create_item", title: "Milk" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const stream = postSseStream({
      prompt: "Add milk",
      context: { activeView: "today" },
    });
    try {
      const res = await stream.response;
      expect(res.statusCode).toBe(200);
      expect(String(res.headers["content-type"])).toContain(
        "text/event-stream",
      );
      await stream.waitFor("event: done", 5_000);
      await stream.ended;
      const frames = sseFrames(stream.text());
      const stages = frames
        .filter((frame) => frame.event === "progress")
        .map((frame) => frame.data["stage"]);
      expect(stages.slice(0, 3)).toEqual([
        "preparing",
        "connecting",
        "waiting",
      ]);
      expect(stages).toContain("proposal");
      const done = frames.find((frame) => frame.event === "done");
      expect(done?.data).toMatchObject({
        reply: "I can add that.",
        mode: "direct_llm",
        persisted: false,
      });
      expect(frames.some((frame) => frame.event === "error")).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      stream.destroy();
      vi.unstubAllGlobals();
      delete process.env["HERMES_LLM_API_KEY"];
      await api("PATCH", "/api/settings", { hermesMode: "off" });
    }
  });

  it("aborts the upstream call when the client disconnects mid-stream", async () => {
    process.env["HERMES_LLM_API_KEY"] = "sk-test-key";
    await api("PATCH", "/api/settings", {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
    });
    let upstreamSignal: AbortSignal | undefined;
    let resolveAborted = (): void => {};
    const aborted = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          upstreamSignal = init?.signal ?? undefined;
          upstreamSignal?.addEventListener(
            "abort",
            () => {
              resolveAborted();
              reject(new Error("upstream aborted"));
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const stream = postSseStream({
      prompt: "Hold the stream open",
      context: { activeView: "today" },
    });
    try {
      const res = await stream.response;
      expect(res.statusCode).toBe(200);
      await stream.waitFor('"stage":"waiting"', 5_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(upstreamSignal).toBeDefined();
      expect(upstreamSignal?.aborted).toBe(false);

      stream.destroy();
      await Promise.race([
        aborted,
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("client disconnect did not abort upstream")),
            2_000,
          );
          timer.unref?.();
        }),
      ]);
      expect(upstreamSignal?.aborted).toBe(true);
    } finally {
      stream.destroy();
      vi.unstubAllGlobals();
      delete process.env["HERMES_LLM_API_KEY"];
      await api("PATCH", "/api/settings", { hermesMode: "off" });
    }
  });

  it("streams hermes_gateway progress and reports upstream failures as SSE errors", async () => {
    const saved = await api("PATCH", "/api/settings", {
      hermesMode: "hermes_gateway",
      hermesGatewayUrl: "https://gateway.example/ask",
      hermesApprovalPolicy: "always_review",
    });
    expect(saved.statusCode).toBe(200);
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          reply: "Gateway here.",
          proposalSummary: "One gateway item",
          operations: [{ kind: "create_item", title: "From gateway" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await api("POST", "/api/hermes/ask/stream", {
        prompt: "Add one",
        context: { activeView: "upcoming" },
      });
      expect(res.statusCode).toBe(200);
      const frames = sseFrames(res.body);
      const progress = frames.filter((frame) => frame.event === "progress");
      expect(progress.map((frame) => frame.data["label"])).toContain(
        "Checking Hermes gateway…",
      );
      const stages = progress.map((frame) => frame.data["stage"]);
      expect(stages.slice(0, 3)).toEqual([
        "preparing",
        "connecting",
        "waiting",
      ]);
      expect(stages).toContain("proposal");
      const done = frames.find((frame) => frame.event === "done");
      expect(done?.data).toMatchObject({
        reply: "Gateway here.",
        mode: "hermes_gateway",
        persisted: false,
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("upstream down", { status: 500 })),
      );
      const failed = await api("POST", "/api/hermes/ask/stream", {
        prompt: "Add two",
        context: { activeView: "today" },
      });
      expect(failed.statusCode).toBe(200);
      const failedFrames = sseFrames(failed.body);
      expect(failedFrames.some((frame) => frame.event === "done")).toBe(false);
      const error = failedFrames.find((frame) => frame.event === "error");
      expect(error?.data).toMatchObject({
        status: 502,
        code: "hermes_upstream_error",
      });
      expect(typeof error?.data["detail"]).toBe("string");
    } finally {
      vi.unstubAllGlobals();
      await api("PATCH", "/api/settings", {
        hermesMode: "off",
        hermesGatewayUrl: "",
      });
    }
  });

  it("forwards hermes_gateway with the workspace snapshot", async () => {
    const saved = await api("PATCH", "/api/settings", {
      hermesMode: "hermes_gateway",
      hermesGatewayUrl: "https://gateway.example/ask",
      hermesApprovalPolicy: "always_review",
    });
    expect(saved.statusCode).toBe(200);
    let forwarded: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      forwarded = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return new Response(
        JSON.stringify({
          reply: "Gateway here.",
          proposalSummary: "One gateway item",
          operations: [{ kind: "create_item", title: "From gateway" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Add one",
        context: { activeView: "upcoming" },
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { reply: string }).reply).toBe("Gateway here.");
      expect(forwarded?.["prompt"]).toBe("Add one");
      expect(forwarded?.["workspaceSnapshot"]).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("re-checks DNS at send time and blocks a rebinding gateway", async () => {
    const saved = await api("PATCH", "/api/settings", {
      hermesMode: "hermes_gateway",
      hermesGatewayUrl: "https://rebind.example/ask",
    });
    expect(saved.statusCode).toBe(200);
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Do not forward this",
        context: { activeView: "today" },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe(
        "hermes_gateway_blocked",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await api("PATCH", "/api/settings", {
        hermesMode: "off",
        hermesGatewayUrl: "",
      });
    }
  });

  it("blocks private gateway URLs unless explicitly allowed", async () => {
    const res = await api("PATCH", "/api/settings", {
      hermesGatewayUrl: "https://127.0.0.1:9999/ask",
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe("invalid_settings");
  });

  it("validates at most three turns", async () => {
    const res = await api("POST", "/api/hermes/ask", {
      prompt: "Too much context",
      context: { activeView: "today" },
      turns: Array.from({ length: 4 }, () => ({
        role: "user",
        text: "turn",
      })),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("v1.1 proposal review", () => {
  it("applies selected indices with list and date overrides", async () => {
    const listRes = await api("POST", "/api/lists", { name: "Override target" });
    const list = listRes.json() as { id: string };
    const task = await createTask("Needs a date");
    const store = new TaskStore(getDb(), userId);
    const proposal = createProposal(store, {
      conversationId: null,
      summary: "Reschedule and move",
      operations: [
        {
          kind: "update_task",
          operationId: "move",
          taskId: task.id,
          baseRev: task.rev,
          patch: { listId: null },
        },
        {
          kind: "create_task",
          operationId: "other",
          input: { title: "Not selected" },
        },
      ],
    });

    const res = await api(
      "POST",
      `/api/proposals/${proposal.id}/apply`,
      {
        selectedIndices: [0],
        baseRev: proposal.baseRev,
        payloadHash: undefined,
        overrides: {
          "0": { listId: list.id, dueDate: "2026-12-15", remindTime: "10:00" },
        },
      },
    );
    expect(res.statusCode).toBe(200);
    const row = getDb()
      .prepare(
        "SELECT list_id, due_at, due_date, reminder_time_local FROM tasks WHERE id = ?",
      )
      .get(task.id) as {
      list_id: string;
      due_at: string;
      due_date: string | null;
      reminder_time_local: string;
    };
    expect(row.list_id).toBe(list.id);
    expect(row.due_at).toBe("2026-12-15T10:00:00.000Z");
    expect(row.due_date).toBeNull();
    expect(row.reminder_time_local).toBe("10:00:00");
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = 'Not selected'")
        .get(),
    ).toEqual({ n: 0 });
  });

  it("undoes a create_list proposal and reports conflicts without force", async () => {
    const store = new TaskStore(getDb(), userId);
    const proposal = createProposal(store, {
      conversationId: null,
      summary: "New checklist",
      operations: [
        {
          kind: "create_list",
          operationId: "list",
          name: "Weekend",
          mode: "checklist",
        },
        {
          kind: "create_task",
          operationId: "item",
          input: { title: "Long walk" },
        },
      ],
    });
    const applied = await api(
      "POST",
      `/api/proposals/${proposal.id}/apply`,
      { baseRev: proposal.baseRev, payloadHash: proposal.payloadHash },
    );
    expect(applied.statusCode).toBe(200);
    const list = getDb()
      .prepare("SELECT id FROM lists WHERE name = 'Weekend'")
      .get() as { id: string };
    expect(list.id).toBeTruthy();

    // Modify the created task after apply; undo must refuse without force.
    const task = getDb()
      .prepare("SELECT id, rev FROM tasks WHERE title = 'Long walk'")
      .get() as { id: string; rev: number };
    const patched = await api(
      "PATCH",
      `/api/tasks/${task.id}`,
      { title: "Long walk (edited)" },
      { "if-match": `"rev-${task.rev}"` },
    );
    expect(patched.statusCode).toBe(200);

    const refused = await api(
      "POST",
      `/api/proposals/${proposal.id}/undo`,
      {},
    );
    expect(refused.statusCode).toBe(409);
    const problem = refused.json() as {
      code: string;
      modifiedTitles?: string[];
    };
    expect(problem.code).toBe("undo_conflict");
    expect(problem.modifiedTitles?.[0]).toContain("Long walk");

    const forced = await api(
      "POST",
      `/api/proposals/${proposal.id}/undo`,
      { force: true },
    );
    expect(forced.statusCode).toBe(200);
    const listRow = getDb()
      .prepare("SELECT deleted_at FROM lists WHERE id = ?")
      .get(list.id) as { deleted_at: string | null };
    expect(listRow.deleted_at).not.toBeNull();
  });
});

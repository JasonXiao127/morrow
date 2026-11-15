/**
 * Cross-account access boundaries (B2).
 *
 * Three gaps that only show up once a workspace has a second account:
 * the delivery ledger was scoped by task creator instead of task access, the
 * `tagId` filter accepted any tag id, and trash restore could put a task back
 * into a list the caller had been removed from.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const OWNER_PASSWORD = "correct-horse-battery-staple-99";
const MEMBER_PASSWORD = "member-password-member-password-01";
const SETUP_TOKEN = "test-setup-token-access-01";

let dir = "";
let app: FastifyInstance;
let ownerCookie = "";
let memberCookie = "";
let memberId = "";
let ownerId = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

function api(
  method: string,
  url: string,
  opts: {
    payload?: unknown;
    headers?: Record<string, string>;
    cookie?: string;
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

/** Owner-owned list shared with the member, by direct membership row. */
function shareList(listId: string): void {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    )
    .run(listId, memberId, new Date().toISOString());
}

function unshareList(listId: string): void {
  getDb()
    .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
    .run(listId, memberId);
}

async function inboxListId(cookie: string): Promise<string> {
  const res = await api("GET", "/api/bootstrap", { cookie });
  expect(res.statusCode).toBe(200);
  const body = res.json() as {
    lists?: Array<{ id: string; name: string; is_inbox?: boolean }>;
  };
  // Name-based until D1 seeds the virtual inbox with is_inbox = 1.
  const inbox = (body.lists ?? []).find((list) => list.name === "Inbox");
  expect(inbox).toBeTruthy();
  return inbox!.id as string;
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-access-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  ownerCookie = cookieOf(setup);
  ownerId = (setup.json() as { user?: { id?: string } }).user?.id ?? "";
  expect(ownerId).not.toBe("");

  const stepUp = await api("POST", "/api/auth/password", {
    payload: { password: OWNER_PASSWORD },
    cookie: ownerCookie,
  });
  expect(stepUp.statusCode).toBe(200);

  const created = await api("POST", "/api/users", {
    payload: { username: "member", password: MEMBER_PASSWORD, timezone: "UTC" },
    cookie: ownerCookie,
  });
  expect(created.statusCode).toBe(201);
  memberId = (created.json() as { user: { id: string } }).user.id;

  const login = await api("POST", "/api/login", {
    payload: { username: "member", password: MEMBER_PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  memberCookie = cookieOf(login);
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("delivery ledger access", () => {
  it("lets a shared-list member read the ledger of the owner's task", async () => {
    const listId = await inboxListId(ownerCookie);
    shareList(listId);

    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Shared ledger task", listId },
      cookie: ownerCookie,
    });
    expect(created.statusCode).toBe(201);

    const res = await api("GET", `/api/tasks/${id}/ledger`, {
      cookie: memberCookie,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { taskId: string }).taskId).toBe(id);
  });

  it("still hides a task in a list the member cannot see", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Private task" },
      cookie: ownerCookie,
    });
    expect(created.statusCode).toBe(201);

    const res = await api("GET", `/api/tasks/${id}/ledger`, {
      cookie: memberCookie,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("tag filter isolation", () => {
  it("does not expose another account's private tag", async () => {
    const listId = await inboxListId(ownerCookie);
    shareList(listId);

    const taskId = newId();
    await api("POST", "/api/tasks", {
      payload: { id: taskId, title: "Tagged shared task", listId },
      cookie: ownerCookie,
    });

    const tag = await api("POST", "/api/tags", {
      payload: { name: "owner-private", color: "#334455" },
      cookie: ownerCookie,
    });
    expect(tag.statusCode).toBe(201);
    const tagId = (tag.json() as { id: string }).id;

    const tagged = await api("PUT", `/api/tasks/${taskId}/tags`, {
      payload: { tagIds: [tagId] },
      cookie: ownerCookie,
    });
    expect(tagged.statusCode).toBe(200);

    // The member can see the task through the list, but not the owner's tag.
    const memberView = await api(
      "GET",
      `/api/tasks?view=all&tagId=${encodeURIComponent(tagId)}`,
      { cookie: memberCookie },
    );
    expect(memberView.statusCode).toBe(200);
    const items = (memberView.json() as { items?: unknown[] }).items ?? [];
    expect(items).toHaveLength(0);

    // The owner's own filter still works.
    const ownerView = await api(
      "GET",
      `/api/tasks?view=all&tagId=${encodeURIComponent(tagId)}`,
      { cookie: ownerCookie },
    );
    expect(ownerView.statusCode).toBe(200);
    const ownerItems = (ownerView.json() as { items?: Array<{ id: string }> })
      .items ?? [];
    expect(ownerItems.map((item) => item.id)).toContain(taskId);
  });
});

describe("trash restore access", () => {
  it("returns a task to the inbox when the caller lost the list", async () => {
    const listId = await inboxListId(ownerCookie);
    shareList(listId);

    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Member task in shared list", listId },
      cookie: memberCookie,
    });
    expect(created.statusCode).toBe(201);

    const deleted = await api("DELETE", `/api/tasks/${id}`, {
      headers: { "if-match": created.headers["etag"] as string },
      cookie: memberCookie,
    });
    expect(deleted.statusCode).toBe(200);

    // The owner revokes access while the task sits in the trash.
    unshareList(listId);

    const restored = await api("POST", `/api/trash/tasks/${id}/restore`, {
      cookie: memberCookie,
    });
    expect(restored.statusCode).toBe(200);
    const task = (restored.json() as { task: { list_id: string | null } }).task;
    expect(task.list_id).toBeNull();
  });
});

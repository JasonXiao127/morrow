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
import { runRetention } from "../src/retention.js";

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
  const inbox = (body.lists ?? []).find(
    (list) => list.is_inbox === true || list.is_inbox === 1 as unknown as boolean,
  );
  expect(inbox, "bootstrap must seed the virtual inbox").toBeTruthy();
  return inbox!.id as string;
}

/** A real (non-inbox) list shared with the member. */
async function sharedListId(cookie: string, name: string): Promise<string> {
  const created = await api("POST", "/api/lists", {
    payload: { id: newId(), name },
    cookie,
  });
  expect(created.statusCode).toBe(201);
  const id = (created.json() as { id: string }).id;
  shareList(id);
  return id;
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

  // Bootstrap seeds the inbox only while the account has no lists, so do it
  // before any test creates one.
  const bootstrap = await api("GET", "/api/bootstrap", { cookie: ownerCookie });
  expect(bootstrap.statusCode).toBe(200);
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
    const listId = await sharedListId(ownerCookie, "Shared ledger");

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
    const listId = await sharedListId(ownerCookie, "Shared tags");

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
  it("restores a trashed list's tasks to that list", async () => {
    const listId = await sharedListId(ownerCookie, "Restore with tasks");
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Task in restorable list", listId },
      cookie: ownerCookie,
    });
    expect(created.statusCode).toBe(201);

    const deletedList = await api("DELETE", `/api/lists/${listId}`, {
      headers: { "if-match": '"rev-1"' },
      cookie: ownerCookie,
    });
    expect(deletedList.statusCode).toBe(200);
    const unlinked = await api("GET", `/api/tasks/${id}`, {
      cookie: ownerCookie,
    });
    expect(
      (unlinked.json() as { list_id: string | null }).list_id,
    ).toBeNull();

    const restored = await api("POST", `/api/trash/lists/${listId}/restore`, {
      cookie: ownerCookie,
    });
    expect(restored.statusCode).toBe(200);
    const reattached = await api("GET", `/api/tasks/${id}`, {
      cookie: ownerCookie,
    });
    expect(
      (reattached.json() as { list_id: string | null }).list_id,
    ).toBe(listId);
  });

  it("keeps the list-delete task journal through activity retention until the list is restored", async () => {
    const listId = await sharedListId(ownerCookie, "Restore after retention");
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Task kept through retention", listId },
      cookie: ownerCookie,
    });
    expect(created.statusCode).toBe(201);
    const deletedList = await api("DELETE", `/api/lists/${listId}`, {
      headers: { "if-match": '"rev-1"' },
      cookie: ownerCookie,
    });
    expect(deletedList.statusCode).toBe(200);

    // Age the delete row past the retention window while the list sits in
    // trash: the list-delete task journal must survive so restore can
    // reattach the task.
    getDb()
      .prepare(
        "UPDATE activity SET created_at = ? WHERE action = 'list.delete' AND entity_id = ?",
      )
      .run("2024-01-01T00:00:00.000Z", listId);
    const retained = runRetention(getDb(), {
      now: new Date(),
      activityRetentionDays: 90,
    });
    expect(retained.activity).toBeGreaterThanOrEqual(0);
    const journal = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM activity WHERE action = 'list.delete' AND entity_id = ?",
      )
      .get(listId) as { n: number };
    expect(journal.n).toBe(1);

    const restored = await api("POST", `/api/trash/lists/${listId}/restore`, {
      cookie: ownerCookie,
    });
    expect(restored.statusCode).toBe(200);
    const reattached = await api("GET", `/api/tasks/${id}`, {
      cookie: ownerCookie,
    });
    expect(
      (reattached.json() as { list_id: string | null }).list_id,
    ).toBe(listId);
  });

  it("hides and blocks restoring a shared-list task after the caller loses the list", async () => {
    const listId = await sharedListId(ownerCookie, "Shared trash");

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

    // The owner revokes access while the task sits in the trash. Access
    // follows the list, so the member must no longer see or restore the
    // row (the owner can edit its notes/attachments before deleting it).
    unshareList(listId);

    const trash = await api("GET", "/api/trash", { cookie: memberCookie });
    expect(trash.statusCode).toBe(200);
    const trashIds = (
      (trash.json() as { tasks?: Array<{ id: string }> }).tasks ?? []
    ).map((task) => task.id);
    expect(trashIds).not.toContain(id);

    const restored = await api("POST", `/api/trash/tasks/${id}/restore`, {
      cookie: memberCookie,
    });
    expect(restored.statusCode).toBe(404);
    const row = getDb()
      .prepare("SELECT deleted_at FROM tasks WHERE id = ?")
      .get(id) as { deleted_at: string | null };
    expect(row.deleted_at).not.toBeNull();
  });
});

describe("virtual inbox", () => {
  it("seeds exactly one inbox list and stores inbox tasks without a list id", async () => {
    const inboxId = await inboxListId(ownerCookie);
    const bootstrap = await api("GET", "/api/bootstrap", { cookie: ownerCookie });
    const lists = (bootstrap.json() as {
      lists?: Array<{ id: string; is_inbox?: unknown }>;
    }).lists ?? [];
    expect(
      lists.filter((list) => Boolean(list.is_inbox)),
    ).toHaveLength(1);

    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Inbox task", listId: inboxId },
      cookie: ownerCookie,
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as { list_id?: string | null }).list_id).toBeNull();
  });

  it("protects the virtual inbox and repairs a missing one on bootstrap", async () => {
    const inboxId = await inboxListId(ownerCookie);
    const rev = (
      getDb()
        .prepare("SELECT rev FROM lists WHERE id = ?")
        .get(inboxId) as { rev: number }
    ).rev;
    const denied = await api("DELETE", `/api/lists/${inboxId}`, {
      cookie: ownerCookie,
      headers: { "if-match": `"rev-${rev}"` },
    });
    expect(denied.statusCode).toBe(409);
    expect((denied.json() as { code?: string }).code).toBe("inbox_protected");

    const shared = await api("POST", `/api/lists/${inboxId}/share`, {
      cookie: ownerCookie,
      payload: { username: "member" },
    });
    expect(shared.statusCode).toBe(409);
    expect((shared.json() as { code?: string }).code).toBe(
      "inbox_not_shareable",
    );

    // Simulate a legacy database whose Inbox was soft-deleted while another
    // list still exists: bootstrap must recreate a live Inbox row.
    getDb()
      .prepare("UPDATE lists SET deleted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), inboxId);
    const repaired = await inboxListId(ownerCookie);
    expect(repaired).not.toBe(inboxId);
    const live = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
      )
      .get(ownerId) as { n: number };
    expect(live.n).toBe(1);

    // A shared owner Inbox in the bootstrap list must not suppress repair of
    // the member's own missing Inbox.
    const memberInbox = await inboxListId(memberCookie);
    getDb()
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(repaired, memberId, new Date().toISOString());
    try {
      getDb()
        .prepare("UPDATE lists SET deleted_at = ? WHERE id = ?")
        .run(new Date().toISOString(), memberInbox);
      const repairedMemberInbox = await inboxListId(memberCookie);
      expect(repairedMemberInbox).not.toBe(memberInbox);
      const owned = getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
        )
        .get(memberId) as { n: number };
      expect(owned.n).toBe(1);
    } finally {
      getDb()
        .prepare(
          "DELETE FROM list_members WHERE list_id = ? AND user_id = ?",
        )
        .run(repaired, memberId);
    }
  });

  it("accepts a CalDAV-style list id from the REST API", async () => {
    // CalDAV MKCALENDAR accepts [A-Za-z0-9_-]{1,64}; the REST list schema is
    // uuid-only, so seed the collection the way the CalDAV server would.
    const listId = "work-2026";
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Work', 'Uzzzzzzzzzzzzzzz', 0, 1, ?, ?)`,
      )
      .run(listId, ownerId, now, now);

    const id = newId();
    const task = await api("POST", "/api/tasks", {
      payload: { id, title: "In a CalDAV list", listId },
      cookie: ownerCookie,
    });
    expect(task.statusCode).toBe(201);
    expect((task.json() as { list_id?: string | null }).list_id).toBe(listId);
  });
});

/**
 * A removed member created a task inside the owner's shared list. The task row
 * keeps `user_id = member`, but access must follow the list: after the unshare
 * the member loses REST, ledger, bootstrap and CalDAV access, while the list
 * owner keeps it.
 */
describe("MKCALENDAR collection-name opacity", () => {
  it("does not reveal a foreign UUID list id through 405 vs 201", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Owner private UUID list" },
      cookie: ownerCookie,
    });
    expect(list.statusCode).toBe(201);
    const ownerListId = (list.json() as { id: string }).id;

    const stepUp = await app.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: { cookie: memberCookie },
      payload: { password: MEMBER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const tokenRes = await api("POST", "/api/capture/tokens", {
      payload: { name: "member dav", kind: "caldav" },
      cookie: memberCookie,
    });
    expect(tokenRes.statusCode).toBe(201);
    const token = (tokenRes.json() as { token: string }).token;
    const mk = (key: string) =>
      app.inject({
        method: "MKCALENDAR" as "POST",
        url: `/caldav/calendars/${key}/`,
        headers: {
          // CalDAV clients use the `owner` Basic username for any account's
          // token; the token itself selects the account.
          authorization: `Basic ${Buffer.from(`owner:${token}`).toString("base64")}`,
        },
      });

    const foreign = await mk(ownerListId);
    expect(foreign.statusCode).toBe(405);
    const missingId = newId();
    const missing = await mk(missingId);
    expect(missing.statusCode).toBe(405);
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM lists WHERE id = ?")
        .get(missingId),
    ).toBeUndefined();
  });

  it("lets two accounts own the same MKCALENDAR slug independently", async () => {
    const ownerTokenRes = await api("POST", "/api/capture/tokens", {
      payload: { name: "owner dav slug", kind: "caldav" },
      cookie: ownerCookie,
    });
    expect(ownerTokenRes.statusCode).toBe(201);
    const ownerToken = (ownerTokenRes.json() as { token: string }).token;

    const memberStepUp = await app.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: { cookie: memberCookie },
      payload: { password: MEMBER_PASSWORD },
    });
    expect(memberStepUp.statusCode).toBe(200);
    const memberTokenRes = await api("POST", "/api/capture/tokens", {
      payload: { name: "member dav slug", kind: "caldav" },
      cookie: memberCookie,
    });
    expect(memberTokenRes.statusCode).toBe(201);
    const memberToken = (memberTokenRes.json() as { token: string }).token;

    const mk = (token: string, key: string) =>
      app.inject({
        method: "MKCALENDAR" as "POST",
        url: `/caldav/calendars/${key}/`,
        headers: {
          authorization: `Basic ${Buffer.from(`owner:${token}`).toString("base64")}`,
        },
      });

    const slug = "shared-name";
    expect((await mk(ownerToken, slug)).statusCode).toBe(201);
    expect((await mk(memberToken, slug)).statusCode).toBe(201);

    const rows = getDb()
      .prepare(
        `SELECT id, user_id, caldav_slug FROM lists
          WHERE caldav_slug = ? AND deleted_at IS NULL
          ORDER BY user_id`,
      )
      .all(slug) as Array<{
      id: string;
      user_id: string;
      caldav_slug: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    expect(new Set(rows.map((row) => row.user_id))).toEqual(
      new Set([ownerId, memberId]),
    );
  });

  it("keeps a legacy slug-backed list id and URL working", async () => {
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, caldav_slug, rev, created_at, updated_at)
         VALUES ('legacy-work', ?, 'Legacy Work', 'Ulllllllllllllll', 0, 'legacy-work', 1, ?, ?)`,
      )
      .run(ownerId, now, now);

    const tokenRes = await api("POST", "/api/capture/tokens", {
      payload: { name: "legacy slug dav", kind: "caldav" },
      cookie: ownerCookie,
    });
    expect(tokenRes.statusCode).toBe(201);
    const token = (tokenRes.json() as { token: string }).token;

    const home = await app.inject({
      method: "PROPFIND",
      url: "/caldav/calendars/",
      headers: {
        depth: "1",
        authorization: `Basic ${Buffer.from(`owner:${token}`).toString("base64")}`,
      },
    });
    expect(home.statusCode).toBe(207);
    expect(home.body).toContain("/caldav/calendars/legacy-work/");
    expect(home.body).toContain("Legacy Work");

    const bySlug = await app.inject({
      method: "PROPFIND",
      url: "/caldav/calendars/legacy-work/",
      headers: {
        depth: "0",
        authorization: `Basic ${Buffer.from(`owner:${token}`).toString("base64")}`,
      },
    });
    expect(bySlug.statusCode).toBe(207);
    expect(bySlug.body).toContain("Legacy Work");
    expect(
      getDb()
        .prepare("SELECT id FROM lists WHERE caldav_slug = 'legacy-work'")
        .get(),
    ).toEqual({ id: "legacy-work" });
  });
});

describe("shared-list member collaboration", () => {
  it("lets a member update the header note and pin, but not owner-only fields", async () => {
    const created = await api("POST", "/api/lists", {
      cookie: ownerCookie,
      payload: { id: newId(), name: "Shared notes list", mode: "checklist" },
    });
    expect(created.statusCode).toBe(201);
    const list = created.json() as { id: string; rev: number };
    shareList(list.id);

    const patched = await api("PATCH", `/api/lists/${list.id}`, {
      cookie: memberCookie,
      payload: {
        headerNote: "Packed by member",
        headerNoteCollapsed: false,
        pinned: true,
      },
      headers: { "if-match": `"rev-${list.rev}"` },
    });
    expect(patched.statusCode).toBe(200);
    const updated = patched.json() as {
      rev: number;
      header_note: string | null;
      header_note_collapsed: number;
      pinned: number;
    };
    expect(updated).toMatchObject({
      header_note: "Packed by member",
      header_note_collapsed: 0,
      pinned: 1,
    });

    for (const payload of [
      { name: "Member rename" },
      { color: "red" },
      { mode: "tasks" },
      { pinnedOrder: 2 },
    ]) {
      const denied = await api("PATCH", `/api/lists/${list.id}`, {
        cookie: memberCookie,
        payload,
        headers: { "if-match": `"rev-${updated.rev}"` },
      });
      expect(denied.statusCode).toBe(403);
      expect((denied.json() as { code?: string }).code).toBe("owner_only");
    }

    const ownerView = await api("GET", "/api/lists", { cookie: ownerCookie });
    const owned = (
      (ownerView.json() as { lists: Array<Record<string, unknown>> }).lists
    ).find((row) => row["id"] === list.id);
    expect(owned).toMatchObject({
      name: "Shared notes list",
      mode: "checklist",
      header_note: "Packed by member",
      pinned: 1,
    });
  });

  it("lets a shared-list member clear checked items", async () => {
    const created = await api("POST", "/api/lists", {
      cookie: ownerCookie,
      payload: { id: newId(), name: "Shared checklist", mode: "checklist" },
    });
    expect(created.statusCode).toBe(201);
    const listId = (created.json() as { id: string }).id;
    shareList(listId);

    const task = await api("POST", "/api/tasks", {
      cookie: ownerCookie,
      payload: { id: newId(), title: "Shared checked item", listId },
    });
    expect(task.statusCode).toBe(201);
    const taskBody = task.json() as { id: string; rev: number };
    const completed = await api(
      "POST",
      `/api/tasks/${taskBody.id}/complete`,
      {
        cookie: memberCookie,
        headers: { "if-match": `"rev-${taskBody.rev}"` },
      },
    );
    expect(completed.statusCode).toBe(200);

    const cleared = await api("POST", `/api/lists/${listId}/clear-checked`, {
      cookie: memberCookie,
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as { cleared: number }).cleared).toBe(1);
    const row = getDb()
      .prepare("SELECT deleted_at FROM tasks WHERE id = ?")
      .get(taskBody.id) as { deleted_at: string | null };
    expect(row.deleted_at).not.toBeNull();
  });
});

describe("post-revocation creator access", () => {
  it("does not rebase a removed member's shared-list task via PATCH /api/me", async () => {
    const listId = await sharedListId(ownerCookie, "Revoked rebase list");
    const id = newId();
    const dueDate = "2030-06-15";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Member-created all-day reminder",
        listId,
        allDay: true,
        dueDate,
        reminderTimeLocal: "09:00:00",
      },
      cookie: memberCookie,
    });
    expect(created.statusCode).toBe(201);
    const before = getDb()
      .prepare(
        "SELECT remind_at, rev, next_occurrence_at FROM tasks WHERE id = ?",
      )
      .get(id) as {
      remind_at: string | null;
      rev: number;
      next_occurrence_at: string | null;
    };
    expect(before.remind_at).toBe(`${dueDate}T09:00:00.000Z`);

    const now = new Date().toISOString();
    const deliveryId = newId();
    getDb()
      .prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, subscription_id,
            status, attempts, rev, created_at, updated_at)
         VALUES (?, ?, ?, 'reminder', 'webpush', '', 'pending', 0, 1, ?, ?)`,
      )
      .run(deliveryId, id, newId(), now, now);

    unshareList(listId);
    const hidden = await api("GET", `/api/tasks/${id}`, {
      cookie: memberCookie,
    });
    expect(hidden.statusCode).toBe(404);

    const rebased = await api("PATCH", "/api/me", {
      cookie: memberCookie,
      payload: { timezone: "Pacific/Auckland" },
    });
    expect(rebased.statusCode).toBe(200);
    expect((rebased.json() as { rebased?: { tasks: number } }).rebased).toMatchObject({
      tasks: 0,
    });

    const after = getDb()
      .prepare(
        "SELECT remind_at, rev, next_occurrence_at FROM tasks WHERE id = ?",
      )
      .get(id) as {
      remind_at: string | null;
      rev: number;
      next_occurrence_at: string | null;
    };
    expect(after).toEqual(before);
    const pending = getDb()
      .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE id = ? AND status = 'pending'")
      .get(deliveryId) as { n: number };
    expect(pending.n).toBe(1);
  });

  it("scopes a shared-list task to the list, not its creator", async () => {
    const listId = await sharedListId(ownerCookie, "Revoked creator list");
    const id = newId();
    const title = "Member-created shared task";
    const created = await api("POST", "/api/tasks", {
      payload: { id, title, listId },
      cookie: memberCookie,
    });
    expect(created.statusCode).toBe(201);

    const stepUp = await app.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: { cookie: memberCookie },
      payload: { password: MEMBER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const tokenRes = await api("POST", "/api/capture/tokens", {
      payload: { name: "member caldav", kind: "caldav" },
      cookie: memberCookie,
    });
    expect(tokenRes.statusCode).toBe(201);
    const token = (tokenRes.json() as { token: string }).token;

    const before = await api("GET", `/api/tasks/${id}`, { cookie: memberCookie });
    expect(before.statusCode).toBe(200);

    unshareList(listId);

    const after = await api("GET", `/api/tasks/${id}`, { cookie: memberCookie });
    expect(after.statusCode).toBe(404);

    const list = await api("GET", "/api/tasks?view=all", {
      cookie: memberCookie,
    });
    expect(list.statusCode).toBe(200);
    expect(
      ((list.json() as { items?: Array<{ id: string }> }).items ?? []).map(
        (row) => row.id,
      ),
    ).not.toContain(id);

    const ledger = await api("GET", `/api/tasks/${id}/ledger`, {
      cookie: memberCookie,
    });
    expect(ledger.statusCode).toBe(404);

    const bootstrap = await api("GET", "/api/bootstrap", {
      cookie: memberCookie,
    });
    expect(bootstrap.statusCode).toBe(200);
    expect(
      ((bootstrap.json() as { tasks?: Array<{ id: string }> }).tasks ?? []).map(
        (row) => row.id,
      ),
    ).not.toContain(id);

    const feed = await api(
      "GET",
      `/api/tasks.ics?token=${encodeURIComponent(token)}`,
      { cookie: "" },
    );
    expect(feed.statusCode).toBe(200);
    expect(feed.body).not.toContain(title);

    // The list owner still sees the task and can still read its ledger.
    const ownerTask = await api("GET", `/api/tasks/${id}`, {
      cookie: ownerCookie,
    });
    expect(ownerTask.statusCode).toBe(200);
    const ownerLedger = await api("GET", `/api/tasks/${id}/ledger`, {
      cookie: ownerCookie,
    });
    expect(ownerLedger.statusCode).toBe(200);
  });
});

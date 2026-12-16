/**
 * Delivery cancellation on access changes (Round 3).
 *
 * Uses the real Fastify app + a file-backed DB, but a fake push transport:
 * enqueue due reminders for an owner and a shared-list member, remove access
 * through the real unshare/move routes, run the real scheduler, and assert the
 * removed member's endpoint is never called while the owner still receives.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { enqueueDueWork, runSchedulerTick } from "../src/scheduler.js";
import type { PushConfig, PushTransport } from "../src/push.js";

const OWNER_PASSWORD = "owner-delivery-password-01";
const MEMBER_PASSWORD = "member-delivery-password-01";
const SETUP_TOKEN = "delivery-setup-token-01";
const NOW = new Date("2026-11-02T12:00:00.000Z");
const OWNER_ENDPOINT = "https://fcm.googleapis.com/fcm/send/owner-device";
const MEMBER_ENDPOINT = "https://fcm.googleapis.com/fcm/send/member-device";

const PUSH_CONFIG: PushConfig = {
  enabled: true,
  publicKey: "BPublicKeyForTestsOnly",
  privateKey: "PrivateKeyForTestsOnly",
  subject: "mailto:test@example.com",
};

let dir = "";
let app: FastifyInstance;
let ownerCookie = "";
let memberCookie = "";
let ownerId = "";
let memberId = "";
let listId = "";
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
  opts: {
    cookie?: string;
    payload?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie: opts.cookie ?? ownerCookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

function addSubscription(userId: string, id: string, endpoint: string): void {
  const now = NOW.toISOString();
  getDb()
    .prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
          fail_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
    )
    .run(id, userId, endpoint, `hash-${id}`, now, now);
}

function recordingTransport(): { transport: PushTransport; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    transport: {
      async send(request) {
        calls.push(request.subscription.endpoint);
        return { statusCode: 201 };
      },
    },
  };
}

async function createDueTask(title: string): Promise<string> {
  const res = await api("POST", "/api/tasks", {
    payload: {
      id: newId(),
      title,
      listId,
      dueAt: new Date(NOW.getTime() - 60_000).toISOString(),
    },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

function deliveryRows(taskId: string): Array<{
  subscription_id: string;
  status: string;
}> {
  return getDb()
    .prepare(
      `SELECT subscription_id, status FROM deliveries
        WHERE task_id = ? ORDER BY subscription_id`,
    )
    .all(taskId) as Array<{ subscription_id: string; status: string }>;
}

function insertDeliveryRow(opts: {
  taskId: string;
  channel: "webpush";
  subscriptionId: string;
  status: string;
  lastStatus: string | null;
  sentAt: string | null;
  createdAt: string;
}): string {
  const id = newId();
  getDb()
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id,
          status, attempts, last_status, sent_at, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', ?, ?, ?, 1, ?, ?, 1, ?, ?)`,
    )
    .run(
      id,
      opts.taskId,
      `ledger:${id}`,
      opts.channel,
      opts.subscriptionId,
      opts.status,
      opts.lastStatus,
      opts.sentAt,
      opts.createdAt,
      opts.createdAt,
    );
  return id;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-delivery-access-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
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
  ownerId = (setup.json() as { user: { id: string } }).user.id;

  const stepUp = await api("POST", "/api/auth/password", {
    payload: { password: OWNER_PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
  const member = await api("POST", "/api/users", {
    payload: {
      username: "member",
      password: MEMBER_PASSWORD,
      timezone: "UTC",
    },
  });
  expect(member.statusCode).toBe(201);
  memberId = (member.json() as { user: { id: string } }).user.id;
  const login = await app.inject({
    method: "POST",
    url: "/api/login",
    payload: { username: "member", password: MEMBER_PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  memberCookie = cookieOf(login);

  const list = await api("POST", "/api/lists", {
    payload: { id: newId(), name: "Shared delivery list" },
  });
  expect(list.statusCode).toBe(201);
  listId = (list.json() as { id: string }).id;
  const share = await api("POST", `/api/lists/${listId}/share`, {
    payload: { username: "member" },
  });
  expect(share.statusCode).toBe(201);

  addSubscription(
    ownerId,
    "01900000-0000-7000-8000-0000000000a1",
    OWNER_ENDPOINT,
  );
  addSubscription(
    memberId,
    "01900000-0000-7000-8000-0000000000a2",
    MEMBER_ENDPOINT,
  );
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("delivery cancellation on access changes", () => {
  it("does not send after an unshare; the current owner still receives", async () => {
    const taskId = await createDueTask("Unshare delivery task");
    const enqueued = enqueueDueWork(getDb(), { now: NOW });
    expect(enqueued.deliveriesInserted).toBeGreaterThanOrEqual(2);
    expect(deliveryRows(taskId)).toHaveLength(2);

    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: OWNER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const unshare = await api(
      "DELETE",
      `/api/lists/${listId}/share/${memberId}`,
    );
    expect(unshare.statusCode).toBe(200);

    const after = deliveryRows(taskId);
    const member = after.find(
      (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a2",
    );
    const owner = after.find(
      (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a1",
    );
    expect(member?.status).toBe("skipped");
    expect(owner?.status).toBe("pending");

    const { transport, calls } = recordingTransport();
    const tick = await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: { now: NOW, config: PUSH_CONFIG, transport },
    });
    expect(tick.sent).toBeGreaterThanOrEqual(1);
    expect(calls).toContain(OWNER_ENDPOINT);
    expect(calls).not.toContain(MEMBER_ENDPOINT);
  });

  it("does not send after a task moves to a private list", async () => {
    // Re-share so both recipients are eligible again, then enqueue a new task.
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: OWNER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const share = await api("POST", `/api/lists/${listId}/share`, {
      payload: { username: "member" },
    });
    expect(share.statusCode).toBe(201);

    // Re-sharing re-queues the first test's still-due member delivery (the
    // lost-access skip is reset to pending on the next tick). Flush that
    // leftover with a throwaway transport so the assertions below isolate
    // this test's task.
    await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: {
        now: NOW,
        config: PUSH_CONFIG,
        transport: {
          async send() {
            return { statusCode: 201 };
          },
        },
      },
    });

    const taskId = await createDueTask("Move delivery task");
    enqueueDueWork(getDb(), { now: NOW });
    expect(deliveryRows(taskId)).toHaveLength(2);

    const current = await api("GET", `/api/tasks/${taskId}`);
    expect(current.statusCode).toBe(200);
    const rev = (current.json() as { rev: number }).rev;
    const moved = await api("PATCH", `/api/tasks/${taskId}`, {
      headers: { "if-match": `"rev-${rev}"` },
      payload: { listId: null },
    });
    expect(moved.statusCode).toBe(200);

    const after = deliveryRows(taskId);
    expect(
      after.find(
        (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a2",
      )?.status,
    ).toBe("skipped");
    expect(
      after.find(
        (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a1",
      )?.status,
    ).toBe("pending");

    const { transport, calls } = recordingTransport();
    const tick = await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: { now: NOW, config: PUSH_CONFIG, transport },
    });
    expect(tick.sent).toBeGreaterThanOrEqual(1);
    expect(calls).toContain(OWNER_ENDPOINT);
    expect(calls).not.toContain(MEMBER_ENDPOINT);
  });

  it("delivers a member-created shared task to the list owner", async () => {
    // The list is shared again by the previous test. Create the task as the
    // member and assert both the member and the list owner are eligible.
    const created = await api("POST", "/api/tasks", {
      cookie: memberCookie,
      payload: {
        id: newId(),
        title: "Member-created owner delivery",
        listId,
        dueAt: new Date(NOW.getTime() - 60_000).toISOString(),
      },
    });
    expect(created.statusCode).toBe(201);
    const taskId = (created.json() as { id: string }).id;
    enqueueDueWork(getDb(), { now: NOW });
    expect(deliveryRows(taskId)).toHaveLength(2);

    const { transport, calls } = recordingTransport();
    const tick = await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: { now: NOW, config: PUSH_CONFIG, transport },
    });
    expect(tick.sent).toBeGreaterThanOrEqual(2);
    expect(calls).toContain(OWNER_ENDPOINT);
    expect(calls).toContain(MEMBER_ENDPOINT);
  });

  it("does not send after the shared list is deleted", async () => {
    const taskId = await createDueTask("Deleted list delivery task");
    enqueueDueWork(getDb(), { now: NOW });
    expect(deliveryRows(taskId)).toHaveLength(2);

    const current = await api("GET", "/api/lists");
    expect(current.statusCode).toBe(200);
    const rev = (
      (current.json() as { lists: Array<{ id: string; rev: number }> }).lists
        .find((row) => row.id === listId) as { rev: number }
    ).rev;
    const deleted = await api("DELETE", `/api/lists/${listId}`, {
      headers: { "if-match": `"rev-${rev}"` },
    });
    expect(deleted.statusCode).toBe(200);

    const after = deliveryRows(taskId);
    expect(
      after.find(
        (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a2",
      )?.status,
    ).toBe("skipped");
    expect(
      after.find(
        (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a1",
      )?.status,
    ).toBe("pending");

    const { transport, calls } = recordingTransport();
    const tick = await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: { now: NOW, config: PUSH_CONFIG, transport },
    });
    expect(tick.sent).toBeGreaterThanOrEqual(1);
    expect(calls).toContain(OWNER_ENDPOINT);
    expect(calls).not.toContain(MEMBER_ENDPOINT);
  });

  it("stops a member's own task after the shared list is unshared", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Revoked creator deliveries" },
    });
    expect(list.statusCode).toBe(201);
    const revokedListId = (list.json() as { id: string }).id;
    const share = await api("POST", `/api/lists/${revokedListId}/share`, {
      payload: { username: "member" },
    });
    expect(share.statusCode).toBe(201);

    const created = await api("POST", "/api/tasks", {
      cookie: memberCookie,
      payload: {
        id: newId(),
        title: "Member-created revoked delivery",
        listId: revokedListId,
        dueAt: new Date(NOW.getTime() - 60_000).toISOString(),
      },
    });
    expect(created.statusCode).toBe(201);
    const taskId = (created.json() as { id: string }).id;
    enqueueDueWork(getDb(), { now: NOW });
    expect(deliveryRows(taskId)).toHaveLength(2);

    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: OWNER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const unshare = await api(
      "DELETE",
      `/api/lists/${revokedListId}/share/${memberId}`,
    );
    expect(unshare.statusCode).toBe(200);

    const after = deliveryRows(taskId);
    expect(
      after.find(
        (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a2",
      )?.status,
    ).toBe("skipped");
    expect(
      after.find(
        (row) => row.subscription_id === "01900000-0000-7000-8000-0000000000a1",
      )?.status,
    ).toBe("pending");

    const { transport, calls } = recordingTransport();
    await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: { now: NOW, config: PUSH_CONFIG, transport },
    });
    expect(calls).toContain(OWNER_ENDPOINT);
    expect(calls).not.toContain(MEMBER_ENDPOINT);
  });
});

describe("delivery ledger isolation", () => {
  it("shows only the caller's delivery metadata", async () => {
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: OWNER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);

    const viewerPassword = "viewer-delivery-password-01";
    const viewer = await api("POST", "/api/users", {
      payload: { username: "viewer", password: viewerPassword, timezone: "UTC" },
    });
    expect(viewer.statusCode).toBe(201);
    const viewerLogin = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "viewer", password: viewerPassword },
    });
    expect(viewerLogin.statusCode).toBe(200);
    const viewerCookie = cookieOf(viewerLogin);

    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Ledger isolation list" },
    });
    expect(list.statusCode).toBe(201);
    const ledgerListId = (list.json() as { id: string }).id;
    for (const username of ["member", "viewer"]) {
      const share = await api("POST", `/api/lists/${ledgerListId}/share`, {
        payload: { username },
      });
      expect(share.statusCode).toBe(201);
    }

    const created = await api("POST", "/api/tasks", {
      payload: {
        id: newId(),
        title: "Ledger isolation task",
        listId: ledgerListId,
        dueAt: new Date(NOW.getTime() - 60_000).toISOString(),
      },
    });
    expect(created.statusCode).toBe(201);
    const taskId = (created.json() as { id: string }).id;

    expect(
      enqueueDueWork(getDb(), { now: NOW }).deliveriesInserted,
    ).toBeGreaterThanOrEqual(2);
    expect(deliveryRows(taskId)).toHaveLength(2);
    const { transport } = recordingTransport();
    const tick = await runSchedulerTick(getDb(), {
      now: NOW,
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: { now: NOW, config: PUSH_CONFIG, transport },
    });
    expect(tick.sent).toBeGreaterThanOrEqual(2);

    const memberSubId = "01900000-0000-7000-8000-0000000000a2";
    const memberDelivery = getDb()
      .prepare(
        `SELECT id, sent_at FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(taskId, memberSubId) as
      | { id: string; sent_at: string | null }
      | undefined;
    expect(memberDelivery?.sent_at).toBeTruthy();

    // A member with no devices sees no delivery state at all.
    const viewerLedger = await api("GET", `/api/tasks/${taskId}/ledger`, {
      cookie: viewerCookie,
    });
    expect(viewerLedger.statusCode).toBe(200);
    expect(viewerLedger.json()).toMatchObject({
      devices: 0,
      last_sent: null,
      last_status: null,
    });

    // The member sees their own Web Push row, not the owner's.
    const memberLedger = await api("GET", `/api/tasks/${taskId}/ledger`, {
      cookie: memberCookie,
    });
    expect(memberLedger.statusCode).toBe(200);
    expect(memberLedger.json()).toMatchObject({
      devices: 1,
      last_sent: memberDelivery?.sent_at,
      last_status: "sent",
    });

    // Insert a newer owner Web Push row, then make the member's Web Push row
    // the newest row overall: an unscoped latest-row query would hand it to
    // the owner. The owner must still see only their own delivery row.
    const ownerSentAt = new Date(NOW.getTime() + 60_000).toISOString();
    insertDeliveryRow({
      taskId,
      channel: "webpush",
      subscriptionId: "01900000-0000-7000-8000-0000000000a1",
      status: "sent",
      lastStatus: "sent",
      sentAt: ownerSentAt,
      createdAt: ownerSentAt,
    });
    getDb()
      .prepare("UPDATE deliveries SET created_at = ? WHERE id = ?")
      .run(
        new Date(NOW.getTime() + 7_200_000).toISOString(),
        memberDelivery!.id,
      );

    const ownerLedger = await api("GET", `/api/tasks/${taskId}/ledger`);
    expect(ownerLedger.statusCode).toBe(200);
    expect(ownerLedger.json()).toMatchObject({
      last_sent: ownerSentAt,
      last_status: "sent",
    });

    const memberLedgerAfter = await api("GET", `/api/tasks/${taskId}/ledger`, {
      cookie: memberCookie,
    });
    expect(memberLedgerAfter.json()).toMatchObject({
      last_sent: memberDelivery?.sent_at,
      last_status: "sent",
    });
  });
});

/**
 * Cross-account login push release contract.
 *
 * When account B logs in on a browser that still presents account A's session
 * cookie, POST /api/login must release A's matching browser endpoint while A's
 * session authenticates the request, before issuing B's cookie:
 * - A's matching row is disabled (soft-deleted) and its pending/retry
 *   deliveries are skipped;
 * - A's other devices stay registered;
 * - failed logins, same-account logins, and unauthenticated logins never
 *   release another account's row;
 * - DELETE remains scoped to the caller's own account.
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
import { resetPushConfigCache } from "../src/push.js";

const OWNER_PASSWORD = "owner-password-owner-password-r4b19";
const MEMBER_PASSWORD = "member-password-member-password-r4b19";
const SETUP_TOKEN = "test-setup-token-r4b19-push";

let dir = "";
let app: FastifyInstance;
let ownerId = "";
let memberId = "";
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
  opts: { cookie?: string; payload?: unknown } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: opts.cookie ? { cookie: opts.cookie } : {},
    payload: opts.payload,
  });
}

async function login(
  username: string,
  password: string,
  cookie?: string,
  releasePushEndpoint?: string,
) {
  return api("POST", "/api/login", {
    cookie,
    payload: {
      username,
      password,
      ...(releasePushEndpoint ? { releasePushEndpoint } : {}),
    },
  });
}

async function loginOk(
  username: string,
  password: string,
  cookie?: string,
): Promise<string> {
  const res = await login(username, password, cookie);
  expect(res.statusCode).toBe(200);
  return cookieOf(res);
}

async function subscribe(cookie: string, endpoint: string): Promise<string> {
  const res = await api("POST", "/api/push/subscriptions", {
    cookie,
    payload: {
      subscription: {
        endpoint,
        keys: { p256dh: "p256dh-r4b19", auth: "auth-r4b19" },
      },
    },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { id: string }).id;
}

function pushRow(endpoint: string) {
  return getDb()
    .prepare(
      `SELECT id, user_id, enabled, deleted_at FROM push_subscriptions
        WHERE endpoint = ?`,
    )
    .get(endpoint) as
    | { id: string; user_id: string; enabled: number; deleted_at: string | null }
    | undefined;
}

function insertDelivery(
  taskId: string,
  subscriptionId: string,
  status: "pending" | "retry" | "sent",
): string {
  const id = newId();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id, status,
          next_attempt_at, claim_token, lease_until, last_error, sent_at,
          created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', 'webpush', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      taskId,
      newId(),
      subscriptionId,
      status,
      status === "sent" ? null : now,
      status === "pending" ? "claim-token" : null,
      status === "pending" ? now : null,
      status === "sent" ? null : "queued",
      status === "sent" ? now : null,
      now,
      now,
    );
  return id;
}

function deliveryRow(id: string) {
  return getDb()
    .prepare(
      `SELECT status, next_attempt_at, claim_token, lease_until, last_error
         FROM deliveries WHERE id = ?`,
    )
    .get(id) as {
    status: string;
    next_attempt_at: string | null;
    claim_token: string | null;
    lease_until: string | null;
    last_error: string | null;
  };
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "PROVIDER_OVERLAY_PATH",
    "REMINDERS_MCP_TOKEN",
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-login-push-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["PROVIDER_OVERLAY_PATH"] = path.join(dir, "providers.json");
  process.env["VAPID_PUBLIC_KEY"] = "test-public-key-r4b19-push";
  process.env["VAPID_PRIVATE_KEY"] = "test-private-key-r4b19-push";
  delete process.env["REMINDERS_MCP_TOKEN"];
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  resetConfigCache();
  resetPushConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await api("POST", "/api/setup", {
    payload: {
      token: SETUP_TOKEN,
      password: OWNER_PASSWORD,
      timezone: "UTC",
    },
  });
  expect(setup.statusCode).toBe(201);
  const ownerCookie = cookieOf(setup);
  const stepUp = await api("POST", "/api/auth/password", {
    cookie: ownerCookie,
    payload: { password: OWNER_PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
  const created = await api("POST", "/api/users", {
    cookie: ownerCookie,
    payload: {
      username: "member",
      password: MEMBER_PASSWORD,
      timezone: "UTC",
    },
  });
  expect(created.statusCode).toBe(201);

  const db = getDb();
  ownerId = (
    db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as {
      id: string;
    }
  ).id;
  memberId = (
    db.prepare("SELECT id FROM users WHERE username = 'member'").get() as {
      id: string;
    }
  ).id;
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  resetPushConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("cross-account login push release", () => {
  it("releases the previous account's matching row and cancels its pending deliveries before issuing the new session", async () => {
    const ownerCookie = await loginOk("owner", OWNER_PASSWORD);
    const endpoint =
      "https://fcm.googleapis.com/fcm/send/r4b19-switch-target";
    const otherEndpoint =
      "https://fcm.googleapis.com/fcm/send/r4b19-switch-other";
    const subscriptionId = await subscribe(ownerCookie, endpoint);
    const otherSubscriptionId = await subscribe(ownerCookie, otherEndpoint);

    const task = await api("POST", "/api/tasks", {
      cookie: ownerCookie,
      payload: { title: "Cross-account push release" },
    });
    expect(task.statusCode).toBe(201);
    const taskId = (task.json() as { id: string }).id;
    const pendingId = insertDelivery(taskId, subscriptionId, "pending");
    const retryId = insertDelivery(taskId, subscriptionId, "retry");
    const sentId = insertDelivery(taskId, subscriptionId, "sent");
    const otherDeliveryId = insertDelivery(
      taskId,
      otherSubscriptionId,
      "pending",
    );

    const switchLogin = await login(
      "member",
      MEMBER_PASSWORD,
      ownerCookie,
      endpoint,
    );
    expect(switchLogin.statusCode).toBe(200);
    const memberCookie = cookieOf(switchLogin);

    const released = pushRow(endpoint);
    expect(released).toMatchObject({
      id: subscriptionId,
      user_id: ownerId,
      enabled: 0,
    });
    expect(released?.deleted_at).toBeTruthy();

    // Other devices of the previous account are untouched.
    expect(pushRow(otherEndpoint)).toMatchObject({
      user_id: ownerId,
      enabled: 1,
      deleted_at: null,
    });

    for (const id of [pendingId, retryId]) {
      expect(deliveryRow(id)).toMatchObject({
        status: "skipped",
        next_attempt_at: null,
        claim_token: null,
        lease_until: null,
        last_error: "subscription removed",
      });
    }
    expect(deliveryRow(sentId).status).toBe("sent");
    expect(deliveryRow(otherDeliveryId).status).toBe("pending");

    const session = await api("GET", "/api/auth/session", {
      cookie: memberCookie,
    });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({
      authenticated: true,
      user: { id: memberId, username: "member" },
    });
  });

  it("does not release on a failed credential attempt", async () => {
    const ownerCookie = await loginOk("owner", OWNER_PASSWORD);
    const endpoint = "https://fcm.googleapis.com/fcm/send/r4b19-failed-login";
    const subscriptionId = await subscribe(ownerCookie, endpoint);
    const task = await api("POST", "/api/tasks", {
      cookie: ownerCookie,
      payload: { title: "Failed login push retention" },
    });
    expect(task.statusCode).toBe(201);
    const deliveryId = insertDelivery(
      taskIdOf(task),
      subscriptionId,
      "pending",
    );

    const failed = await login(
      "member",
      "wrong-password-r4b19",
      ownerCookie,
      endpoint,
    );
    expect(failed.statusCode).toBe(401);
    expect((failed.json() as { code?: string }).code).toBe(
      "invalid_credentials",
    );

    expect(pushRow(endpoint)).toMatchObject({
      id: subscriptionId,
      user_id: ownerId,
      enabled: 1,
      deleted_at: null,
    });
    expect(deliveryRow(deliveryId).status).toBe("pending");
  });

  it("preserves the active binding for a same-account login", async () => {
    const ownerCookie = await loginOk("owner", OWNER_PASSWORD);
    const endpoint = "https://fcm.googleapis.com/fcm/send/r4b19-same-account";
    const subscriptionId = await subscribe(ownerCookie, endpoint);
    const task = await api("POST", "/api/tasks", {
      cookie: ownerCookie,
      payload: { title: "Same account push retention" },
    });
    expect(task.statusCode).toBe(201);
    const deliveryId = insertDelivery(
      taskIdOf(task),
      subscriptionId,
      "pending",
    );

    const same = await login(
      "owner",
      OWNER_PASSWORD,
      ownerCookie,
      endpoint,
    );
    expect(same.statusCode).toBe(200);

    expect(pushRow(endpoint)).toMatchObject({
      id: subscriptionId,
      user_id: ownerId,
      enabled: 1,
      deleted_at: null,
    });
    expect(deliveryRow(deliveryId).status).toBe("pending");
  });

  it("does not let an unauthenticated or new-account caller release another account's row", async () => {
    const ownerCookie = await loginOk("owner", OWNER_PASSWORD);
    const endpoint = "https://fcm.googleapis.com/fcm/send/r4b19-foreign";
    const subscriptionId = await subscribe(ownerCookie, endpoint);
    const task = await api("POST", "/api/tasks", {
      cookie: ownerCookie,
      payload: { title: "Foreign release protection" },
    });
    expect(task.statusCode).toBe(201);
    const deliveryId = insertDelivery(
      taskIdOf(task),
      subscriptionId,
      "pending",
    );

    // No presenting session: valid member credentials plus A's endpoint
    // cannot release A's row.
    const bare = await login("member", MEMBER_PASSWORD, undefined, endpoint);
    expect(bare.statusCode).toBe(200);
    expect(pushRow(endpoint)).toMatchObject({
      id: subscriptionId,
      user_id: ownerId,
      enabled: 1,
      deleted_at: null,
    });
    expect(deliveryRow(deliveryId).status).toBe("pending");

    // DELETE remains scoped to the caller's own account.
    const memberCookie = cookieOf(bare);
    const foreignDelete = await api("DELETE", "/api/push/subscriptions", {
      cookie: memberCookie,
      payload: { endpoint },
    });
    expect(foreignDelete.statusCode).toBe(404);
    expect((foreignDelete.json() as { code?: string }).code).toBe(
      "subscription_not_found",
    );
    expect(pushRow(endpoint)).toMatchObject({
      user_id: ownerId,
      enabled: 1,
      deleted_at: null,
    });
    expect(deliveryRow(deliveryId).status).toBe("pending");
  });
});

function taskIdOf(res: { json: () => unknown }): string {
  return (res.json() as { id: string }).id;
}

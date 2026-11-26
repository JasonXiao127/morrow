/**
 * Inbox invariant (Phase 1A-5).
 *
 * User creation seeds exactly one Inbox; the partial unique index plus
 * ensureInboxList make concurrent bootstrap calls converge instead of racing
 * two active Inbox rows into existence.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { getDb } from "@morrow/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PASSWORD = "inbox-race-password-123";
const SETUP_TOKEN = "inbox-race-setup-token";

let app: FastifyInstance;
let cookie = "";
let dir = "";
let userId = "";

async function activeInboxes(uid: string): Promise<Array<{ id: string }>> {
  return getDb()
    .prepare(
      "SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
    )
    .all(uid) as Array<{ id: string }>;
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-inbox-race-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4601";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["SETUP_MODE"] = "token";
  process.env["MCP_ENABLED"] = "false";
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  const { resetConfigCache } = await import("../src/config.js");
  resetConfigCache();
  const { buildApp } = await import("../src/index.js");
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  const setCookie = setup.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  cookie = String(first).split(";")[0]!;
  userId = (setup.json() as { user: { id: string } }).user.id;
});

afterAll(async () => {
  await app.close();
  const { closeDb } = await import("@morrow/db");
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("inbox invariant", () => {
  it("seeds an Inbox when a member account is created", async () => {
    const { createUser } = await import("../src/auth.js");
    const member = await createUser({
      username: "member-inbox",
      password: "member-password-123",
      timezone: "UTC",
    });
    expect(await activeInboxes(member.id)).toHaveLength(1);
  });

  it("converges concurrent bootstrap calls on one Inbox", async () => {
    getDb().prepare("DELETE FROM lists WHERE user_id = ?").run(userId);
    expect(await activeInboxes(userId)).toHaveLength(0);

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        app.inject({
          method: "GET",
          url: "/api/bootstrap",
          headers: { cookie },
        }),
      ),
    );
    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      const lists = (response.json() as {
        lists: Array<{ is_inbox?: unknown }>;
      }).lists;
      expect(lists.filter((list) => Boolean(list.is_inbox))).toHaveLength(1);
    }
    expect(await activeInboxes(userId)).toHaveLength(1);
  });
});

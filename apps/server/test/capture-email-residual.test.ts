/**
 * Inbound email residual hardening:
 *  - HTML-only bodies decode named/numeric entities before capture parsing.
 *  - htmlToText is linear on repeated unclosed tags / bare `<` (no ReDoS).
 *  - Direct `Message-Id` capitalization participates in provider dedupe.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { htmlToText } from "../src/captureTokens.js";

const PASSWORD = "correct-horse-battery-staple-capture-residual-01";
const SETUP_TOKEN = "test-setup-token-capture-residual-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
let captureToken = "";
const savedEnv: Record<string, string | undefined> = {};

async function postEmail(payload: unknown) {
  return app.inject({
    method: "POST",
    url: "/api/inbound/email",
    headers: { authorization: `Bearer ${captureToken}` },
    payload,
  });
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-email-residual-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = String(setup.headers["set-cookie"]).split(";")[0] as string;
  const token = await app.inject({
    method: "POST",
    url: "/api/capture/tokens",
    headers: { cookie },
    payload: { name: "Email residual" },
  });
  expect(token.statusCode).toBe(201);
  captureToken = (token.json() as { token: string }).token;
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

describe("inbound email HTML entity decoding", () => {
  it("decodes &nbsp; in an HTML-only body so capture parses the date", async () => {
    const res = await postEmail({
      html: "<html><body><p>Dentist&nbsp;tomorrow&nbsp;at&nbsp;9am</p></body></html>",
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as {
      task: { title: string; due_at: string | null };
    };
    expect(body.task.due_at).not.toBeNull();
    expect(body.task.title).toContain("Dentist");
    expect(body.task.title).not.toContain("&nbsp;");
    expect(body.task.title).not.toContain("nbsp");
  });

  it("decodes &amp; without leaving literal entity text in the task title", async () => {
    const res = await postEmail({
      html:
        "<html><body><p>Dentist&nbsp;tomorrow&nbsp;at&nbsp;9am&nbsp;&amp;&nbsp;bring&nbsp;ID</p></body></html>",
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { task: { title: string } };
    expect(body.task.title).toBe("Dentist tomorrow at 9am & bring ID");
    expect(body.task.title).not.toContain("&amp;");
    expect(body.task.title).not.toContain("nbsp");
  });

  it("decodes decimal and hex numeric references", async () => {
    const res = await postEmail({
      html: "<p>Call&#160;mom&#32;tomorrow&#x20;at&#32;9am</p>",
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as {
      task: { title: string; due_at: string | null };
    };
    expect(body.task.due_at).not.toBeNull();
    expect(body.task.title).toContain("Call mom");
    expect(body.task.title).not.toMatch(/&#/);
  });

  it("strips script/style content and tags", async () => {
    const res = await postEmail({
      html:
        "<style>tomorrow at 8am</style><script>tomorrow at 10am</script><p>Buy</p><p>milk</p>",
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as {
      task: { title: string; due_at: string | null };
    };
    expect(body.task.title).toBe("Buy milk");
    expect(body.task.due_at).toBeNull();
  });

  it("decodes entities in the subject as well", async () => {
    const res = await postEmail({
      subject: "Buy milk &amp; eggs tomorrow at 9am",
      html: "<p>Call</p>",
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as {
      task: { title: string; due_at: string | null };
    };
    expect(body.task.due_at).not.toBeNull();
    expect(body.task.title).toContain("Buy milk & eggs");
    expect(body.task.title).not.toContain("&amp;");
  });
});

describe("htmlToText linearity", () => {
  it("handles repeated unclosed tags and bare '<' in linear time", () => {
    const scriptBomb = "<script>".repeat(12_500);
    const styleBomb = "<style>".repeat(12_500);
    const bareLt = "<".repeat(100_000);
    const started = performance.now();
    expect(htmlToText(scriptBomb)).toBe("");
    expect(htmlToText(styleBomb)).toBe("");
    expect(htmlToText(bareLt).length).toBe(bareLt.length);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("rejects an unclosed-script-only email as empty instead of spending quadratic CPU", async () => {
    const res = await postEmail({ html: "<script>".repeat(12_500) });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe("empty_email");
  });
});

describe("provider Message-ID dedupe field spellings", () => {
  it("dedupes every supported direct field, including Message-Id", async () => {
    const fields = [
      "messageId",
      "message_id",
      "message-id",
      "Message-ID",
      "Message-Id",
      "providerMessageId",
    ];
    for (const field of fields) {
      const payload = {
        subject: `Dedupe spelling ${field}`,
        [field]: `<same-${fields.indexOf(field)}@example.test>`,
      };
      const first = await postEmail(payload);
      expect(first.statusCode, field).toBe(201);
      const firstId = (first.json() as { task: { id: string } }).task.id;
      const retry = await postEmail(payload);
      expect(retry.statusCode, field).toBe(200);
      expect(retry.headers["idempotent-replayed"], field).toBe("true");
      expect((retry.json() as { task: { id: string } }).task.id, field).toBe(
        firstId,
      );
      const count = getDb()
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = ?")
        .get(`Dedupe spelling ${field}`) as { n: number };
      expect(count.n, field).toBe(1);
    }
  });
});

/**
 * Static PWA Range/compression contract:
 *  - 206 slices are served identity (never gzip'd while Content-Range
 *    describes the uncompressed representation) and vary on Accept-Encoding;
 *  - unsatisfiable ranges keep `Content-Range: bytes * /<size>` on the 416
 *    problem+json response;
 *  - normal full asset responses still compress.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const ROOT = path.resolve(__dirname, "..", "..", "..");
const SETUP_TOKEN = "test-setup-token-static-range-01";
const PASSWORD = "correct-horse-battery-staple-static-range-01";

let dir = "";
let app: FastifyInstance;
let baseUrl = "";
let originalCwd = "";
let assetName = "";
let assetPath = "";
let assetBytes: Buffer;
const savedEnv: Record<string, string | undefined> = {};

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function request(
  pathname: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${pathname}`, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on("error", reject);
  });
}

beforeAll(async () => {
  originalCwd = process.cwd();
  process.chdir(ROOT);
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "ATTACHMENTS_DIR",
    "NODE_ENV",
    "MCP_ENABLED",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-static-range-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://127.0.0.1:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["ATTACHMENTS_DIR"] = path.join(dir, "attachments");
  process.env["NODE_ENV"] = "development";
  process.env["MCP_ENABLED"] = "false";
  fs.mkdirSync(process.env["SECRETS_DIR"], { recursive: true });
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);

  const assetsDir = path.join(ROOT, "apps", "web", "dist", "assets");
  expect(fs.existsSync(assetsDir), "build the web PWA first").toBe(true);
  const candidate = fs
    .readdirSync(assetsDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => path.join(assetsDir, name))
    .filter((file) => fs.statSync(file).size > 4_096)
    .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
  expect(candidate, "expected a built hashed JS asset").toBeTruthy();
  assetPath = candidate!;
  assetName = path.basename(assetPath);
  assetBytes = fs.readFileSync(assetPath);
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("static asset ranges and compression", () => {
  it("serves a gzip-negotiated Range slice identity with matching Content-Range", async () => {
    const res = await request(`/assets/${assetName}`, {
      range: "bytes=0-9",
      "accept-encoding": "gzip",
    });
    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes 0-9/${assetBytes.length}`);
    expect(String(res.headers["content-encoding"] ?? "")).not.toMatch(
      /gzip|br|deflate|zstd/i,
    );
    expect(String(res.headers["vary"] ?? "").toLowerCase()).toContain(
      "accept-encoding",
    );
    expect(res.body.length).toBe(10);
    expect(res.body.equals(assetBytes.subarray(0, 10))).toBe(true);
  });

  it("still compresses a full asset response", async () => {
    const res = await request(`/assets/${assetName}`, {
      "accept-encoding": "gzip",
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(zlib.gunzipSync(res.body).equals(assetBytes)).toBe(true);
  });

  it("keeps Content-Range on an unsatisfiable 416 response", async () => {
    const res = await request(`/assets/${assetName}`, {
      range: "bytes=99999999-",
    });
    expect(res.status).toBe(416);
    expect(res.headers["content-range"]).toBe(`bytes */${assetBytes.length}`);
    expect(String(res.headers["content-type"] ?? "")).toContain(
      "application/problem+json",
    );
    expect((JSON.parse(res.body.toString("utf8")) as { code?: string }).code).toBe(
      "request_failed",
    );
  });
});

/**
 * Transport-header contract (plan §8 web, §10 deployment).
 *
 * The app CSP and the Caddy edge CSP are two copies of one policy. This file
 * pins both so a change in either place fails here instead of shipping a
 * stricter app or a weaker edge. HSTS is TLS-edge-only in development; the
 * app adds it only when NODE_ENV=production. API/probe responses are never
 * cacheable. COOP is sent on http too, but browsers only enforce it on a
 * potentially trustworthy origin (https, or localhost) — see the note below.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

const PASSWORD = "supersecretpw01";
const SETUP_TOKEN = "headers-test-token";

/**
 * Exact CSP the app must send (§8 web). Directive order is helmet's output
 * order; the Caddyfile uses the same policy with `; ` separators.
 * Deliberately absent: upgrade-insecure-requests (it would rewrite the
 * APP_URL and break plain-http development and LAN setups).
 */
const EXPECTED_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "worker-src 'self'",
].join(";");

let buildApp!: () => Promise<FastifyInstance>;
let apps: FastifyInstance[] = [];
const originalCookieSecure = process.env["COOKIE_SECURE"];

beforeAll(async () => {
  delete process.env["COOKIE_SECURE"];
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4581";
  ({ buildApp } = await import("../src/index.js"));
});

afterAll(async () => {
  for (const app of apps) {
    try {
      await app.close();
    } catch {
      // ignore teardown errors
    }
  }
  apps = [];
  if (originalCookieSecure === undefined) delete process.env["COOKIE_SECURE"];
  else process.env["COOKIE_SECURE"] = originalCookieSecure;
  const { closeDb } = await import("@morrow/db");
  closeDb();
});

/** Fresh app + temp DB. Each app gets its own config cache and SQLite file. */
async function freshApp(
  env: Record<string, string> = {},
): Promise<FastifyInstance> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-headers-"));
  const { closeDb } = await import("@morrow/db");
  closeDb();
  const { resetConfigCache } = await import("../src/config.js");
  resetConfigCache();
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4581";
  if (originalCookieSecure === undefined) delete process.env["COOKIE_SECURE"];
  else process.env["COOKIE_SECURE"] = originalCookieSecure;
  fs.mkdirSync(process.env["SECRETS_DIR"], { recursive: true });
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
  }
  const app = await buildApp();
  apps.push(app);
  return app;
}

function cookieFrom(res: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = res.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  return String(first).split(";")[0]!;
}

async function setup(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(res.statusCode).toBe(201);
  return cookieFrom(res as unknown as { headers: Record<string, unknown> });
}

function cspDirectives(policy: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of policy.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    if (!name) continue;
    out.set(name, values.join(" "));
  }
  return out;
}

describe("CSP", () => {
  it("serves the exact app CSP and never adds upgrade-insecure-requests", async () => {
    const app = await freshApp();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);

    const csp = String(res.headers["content-security-policy"] ?? "");
    expect(csp).toBe(EXPECTED_CSP);
    expect(csp).not.toContain("upgrade-insecure-requests");

    const directives = cspDirectives(csp);
    expect([...directives.keys()]).toEqual([
      "default-src",
      "script-src",
      "style-src",
      "font-src",
      "object-src",
      "base-uri",
      "frame-ancestors",
      "form-action",
      "connect-src",
      "img-src",
      "worker-src",
    ]);
  });

  it("Caddyfile CSP is exactly the app CSP (directive parity)", async () => {
    const app = await freshApp();
    const appCsp = String(
      (await app.inject({ method: "GET", url: "/healthz" })).headers[
        "content-security-policy"
      ] ?? "",
    );

    const caddyfile = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "..", "Caddyfile"),
      "utf8",
    );
    const line = caddyfile
      .split("\n")
      .find((entry) => entry.includes("Content-Security-Policy"));
    expect(line, "Caddyfile must set Content-Security-Policy").toBeDefined();
    const quoted = /"([^"]+)"/.exec(line!);
    expect(quoted, "CSP must be a quoted Caddy header value").not.toBeNull();
    const caddyCsp = quoted![1]!;

    expect(caddyCsp).not.toContain("upgrade-insecure-requests");
    expect(cspDirectives(caddyCsp)).toEqual(cspDirectives(appCsp));
    // Same values, not just the same directive names.
    expect(caddyCsp.replace(/;\s+/g, ";")).toBe(EXPECTED_CSP);
  });
});

describe("HSTS", () => {
  it("is absent from the app on http/development", async () => {
    const app = await freshApp();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.headers["strict-transport-security"]).toBeUndefined();
    // Caddy owns HSTS at the TLS edge (see Caddyfile); the app must not
    // advertise it for a deployment that may not be HTTPS.
  });

  it("is present only when NODE_ENV=production", async () => {
    const app = await freshApp({
      NODE_ENV: "production",
      APP_URL: "https://morrow.example.com",
    });
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["strict-transport-security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );
  });

  it("is absent on a plain-HTTP production deployment and issues a non-Secure cookie", async () => {
    const app = await freshApp({
      NODE_ENV: "production",
      APP_URL: "http://192.168.1.10:3000",
    });
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.headers["strict-transport-security"]).toBeUndefined();

    const setupRes = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
    });
    expect(setupRes.statusCode).toBe(201);
    const setCookie = String(setupRes.headers["set-cookie"]);
    expect(setCookie).toContain("reminders_session=");
    expect(setCookie).not.toContain("Secure");
  });

  it("Caddyfile scopes HSTS to HTTPS requests", () => {
    const caddyfile = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "..", "Caddyfile"),
      "utf8",
    );
    const lines = caddyfile.split("\n");
    const hsts = lines.filter(
      (line) =>
        line.includes("Strict-Transport-Security") &&
        !line.trim().startsWith("#"),
    );
    expect(hsts).toHaveLength(1);
    expect(hsts[0]).toMatch(/header\s+@https\s+Strict-Transport-Security/);
    expect(
      lines.some((line) => /^\s*@https\s+protocol\s+https\s*$/.test(line)),
    ).toBe(true);
  });
});

describe("session cookie origin scheme", () => {
  it("login works on a plain-HTTP LAN IP while APP_URL is the HTTPS Tailscale origin", async () => {
    const app = await freshApp({
      NODE_ENV: "production",
      APP_URL: "https://morrow.example.ts.net:8443",
    });
    const lanHost = "192.168.1.10:3300";
    const setupRes = await app.inject({
      method: "POST",
      url: "/api/setup",
      headers: { host: lanHost },
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
    });
    expect(setupRes.statusCode).toBe(201);
    const rawSetupCookie = setupRes.headers["set-cookie"];
    const setupCookies = Array.isArray(rawSetupCookie)
      ? rawSetupCookie
      : [String(rawSetupCookie)];
    const setupSession = setupCookies.find((value) =>
      value.startsWith("reminders_session="),
    );
    expect(setupSession).toBeTruthy();
    expect(setupSession).not.toContain("Secure");
    expect(
      setupCookies.some((value) =>
        value.startsWith("__Host-reminders_session="),
      ),
    ).toBe(false);

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/login",
      headers: { host: lanHost },
      payload: { username: "owner", password: PASSWORD },
    });
    expect(loginRes.statusCode).toBe(200);
    const rawLoginCookie = loginRes.headers["set-cookie"];
    const loginCookies = Array.isArray(rawLoginCookie)
      ? rawLoginCookie
      : [String(rawLoginCookie)];
    const loginSession = loginCookies.find((value) =>
      value.startsWith("reminders_session="),
    );
    expect(loginSession).toBeTruthy();
    expect(loginSession).not.toContain("Secure");

    const bootstrap = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: {
        host: lanHost,
        cookie: loginSession!.split(";")[0]!,
      },
    });
    expect(bootstrap.statusCode).toBe(200);
    expect(
      (bootstrap.json() as { user?: { username?: string } }).user?.username,
    ).toBe("owner");
  });

  it("keeps the __Host-/Secure cookie on the canonical HTTPS host", async () => {
    const app = await freshApp({
      NODE_ENV: "production",
      APP_URL: "https://morrow.example.com",
      TRUST_PROXY: "127.0.0.1/32",
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/setup",
      headers: {
        host: "morrow.example.com",
        "x-forwarded-proto": "https",
      },
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
    });
    expect(res.statusCode).toBe(201);
    const setCookie = String(res.headers["set-cookie"]);
    expect(setCookie).toContain("__Host-reminders_session=");
    expect(setCookie).toContain("Secure");
  });
});

describe("cache rules", () => {
  it("sets no-store on every /api response, including errors", async () => {
    const app = await freshApp();
    const cookie = await setup(app);

    const bootstrap = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: { cookie },
    });
    expect(bootstrap.statusCode).toBe(200);
    expect(bootstrap.headers["cache-control"]).toBe("no-store");

    const missing = await app.inject({
      method: "GET",
      url: "/api/not-a-route",
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");
  });

  it("sets no-store on an encoded /%61pi response that routes to /api", async () => {
    const app = await freshApp();
    const cookie = await setup(app);

    const encoded = await app.inject({
      method: "GET",
      url: "/%61pi/bootstrap",
      headers: { cookie },
    });
    expect(encoded.statusCode).toBe(200);
    expect(encoded.headers["cache-control"]).toBe("no-store");
  });

  it("sets no-store on /healthz and /readyz", async () => {
    const app = await freshApp();
    for (const url of ["/healthz", "/readyz"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["cache-control"], url).toBe("no-store");
    }
  });

  it("reports the applied schema watermark on /readyz", async () => {
    const app = await freshApp();
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      schema?: {
        applied: number | null;
        bundled: number | null;
        pending: number;
        newer: boolean;
      };
    };
    expect(body.schema).toBeTruthy();
    expect(body.schema?.applied).toBe(body.schema?.bundled);
    expect(body.schema?.pending).toBe(0);
    expect(body.schema?.newer).toBe(false);
  });
});

describe("SPA fallback", () => {
  // The built SPA index/static root are resolved relative to the process
  // cwd (the repo root in production); workspace test runs start in the
  // package dir, so build these apps from the repo root.
  let originalCwd = "";
  beforeEach(() => {
    originalCwd = process.cwd();
    process.chdir(path.resolve(__dirname, "..", "..", ".."));
  });
  afterEach(() => {
    process.chdir(originalCwd);
  });

  it("404s a missing /assets file with an empty body instead of serving index.html", async () => {
    const app = await freshApp();
    const res = await app.inject({
      method: "GET",
      url: "/assets/nope.js",
      headers: { accept: "text/html" },
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"] ?? "").not.toContain("text/html");
    expect(res.payload).toBe("");
  });

  it("still serves the SPA for client routes and keeps /sw.js", async () => {
    const app = await freshApp();
    await setup(app);

    const today = await app.inject({
      method: "GET",
      url: "/today",
      headers: { accept: "text/html" },
    });
    expect(today.statusCode).toBe(200);
    expect(today.headers["content-type"]).toContain("text/html");

    const sw = await app.inject({ method: "GET", url: "/sw.js" });
    expect(sw.statusCode).toBe(200);
    // sw.js/manifest revalidate explicitly; hashed assets keep defaults.
    expect(sw.headers["cache-control"]).toBe(
      "public, max-age=0, must-revalidate",
    );
    const manifest = await app.inject({
      method: "GET",
      url: "/manifest.webmanifest",
    });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["cache-control"]).toBe(
      "public, max-age=0, must-revalidate",
    );
  });

  it("never returns SPA HTML for /api, encoded API/assets paths, CalDAV, or probes", async () => {
    const app = await freshApp();
    await setup(app);

    for (const url of [
      "/api",
      "/api?x=1",
      "/%61pi",
      "/%61pi/nope",
      "/healthz/",
      "/%63aldavz/nope",
    ]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { accept: "text/html" },
      });
      expect(res.statusCode, url).toBe(404);
      expect(String(res.headers["content-type"] ?? ""), url).toContain(
        "application/problem+json",
      );
      expect(res.headers["cache-control"], url).toBe("no-store");
      expect(res.body, url).not.toContain("<!doctype html");
      expect((res.json() as { code?: string }).code, url).toBe("not_found");
    }

    for (const url of ["/assets/nope.js", "/%61ssets/nope.js"]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { accept: "text/html" },
      });
      expect(res.statusCode, url).toBe(404);
      expect(res.payload, url).toBe("");
      expect(String(res.headers["content-type"] ?? ""), url).not.toContain(
        "text/html",
      );
    }
  });
});

describe("COOP", () => {
  it("sends Cross-Origin-Opener-Policy: same-origin on http", async () => {
    const app = await freshApp();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.headers["cross-origin-opener-policy"]).toBe("same-origin");
    // Note: browsers only honour COOP on a potentially trustworthy origin
    // (https, or http://localhost). On a plain-http LAN origin the header is
    // inert; it is not an auth/CSRF control. SameSite=Strict + Origin checks
    // remain the actual browser protections, and TLS (RUNBOOK) is required
    // for service workers/push anyway.
  });

describe("readyz token byte-length safety", () => {
  it("returns 401 instead of 500 for non-ASCII header with equal JS length", async () => {
    const app = await freshApp({ READYZ_TOKEN: "aaaa" });
    try {
      const res = await app.inject({
        method: "GET",
        url: "/readyz",
        headers: { "x-readyz-token": "aaéa" },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      delete process.env["READYZ_TOKEN"];
    }
  });
});
});

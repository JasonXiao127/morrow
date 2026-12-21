/**
 * Session cookie selection (B1).
 *
 * `__Host-` is what stops a sibling subdomain from planting a Domain-scoped
 * cookie. The reader used to fall back to the unprefixed name even in a secure
 * deployment, which gave that protection back. The writer
 * (`sessionCookieName`) and this reader share one predicate, so dropping the
 * fallback cannot lock a deployment out of its own cookie.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyRequest } from "fastify";
import {
  DEV_SESSION_COOKIE,
  SESSION_COOKIE,
  buildSessionCookie,
  readSessionToken,
  sessionCookieSecureForRequest,
} from "../src/auth.js";
import { resetConfigCache } from "../src/config.js";

const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["APP_URL", "NODE_ENV", "SETUP_MODE", "COOKIE_SECURE"] as const;

function setEnv(values: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    saved[key] ??= process.env[key];
  }
  // This suite exercises cookie selection, not first-run; use the explicit
  // LAN opt-in so loadConfig() does not require a setup token.
  process.env["SETUP_MODE"] ??= "open";
  // Default each case to COOKIE_SECURE=auto unless the case asks otherwise.
  delete process.env["COOKIE_SECURE"];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
}

function request(
  cookies: Record<string, string>,
  transport: { protocol?: string; hostname?: string; host?: string } = {},
): FastifyRequest {
  return {
    cookies,
    ...(transport.protocol !== undefined
      ? { protocol: transport.protocol }
      : {}),
    ...(transport.hostname !== undefined
      ? { hostname: transport.hostname }
      : {}),
    ...(transport.host !== undefined
      ? { headers: { host: transport.host } }
      : {}),
  } as unknown as FastifyRequest;
}

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete saved[key];
  }
  resetConfigCache();
});

describe("readSessionToken", () => {
  describe("secure deployment", () => {
    it("rejects the unprefixed dev cookie", () => {
      setEnv({ APP_URL: "https://morrow.example.com", NODE_ENV: "production" });
      expect(
        readSessionToken(request({ [DEV_SESSION_COOKIE]: "planted-token" })),
      ).toBeNull();
    });

    it("accepts the __Host- cookie", () => {
      setEnv({ APP_URL: "https://morrow.example.com", NODE_ENV: "production" });
      expect(
        readSessionToken(request({ [SESSION_COOKIE]: "real-token" })),
      ).toBe("real-token");
    });

    it("prefers __Host- when both are present", () => {
      setEnv({ APP_URL: "https://morrow.example.com", NODE_ENV: "production" });
      expect(
        readSessionToken(
          request({
            [SESSION_COOKIE]: "real-token",
            [DEV_SESSION_COOKIE]: "planted-token",
          }),
        ),
      ).toBe("real-token");
    });

    it("accepts the non-secure cookie in a production build served over plain HTTP under auto", () => {
      // Dockerfile.app sets NODE_ENV=production, but COOKIE_SECURE=auto keys
      // the cookie off APP_URL's scheme so plain-HTTP LAN/subnet deployments
      // issue a cookie browsers will actually store.
      setEnv({ APP_URL: "http://192.168.1.10:3000", NODE_ENV: "production" });
      expect(
        readSessionToken(request({ [DEV_SESSION_COOKIE]: "dev-token" })),
      ).toBe("dev-token");
      const spec = buildSessionCookie("tok", 60);
      expect(spec.name).toBe(DEV_SESSION_COOKIE);
      expect(spec.options.secure).toBe(false);
    });

    it("COOKIE_SECURE=always forces secure cookies on plain HTTP", () => {
      setEnv({
        APP_URL: "http://192.168.1.10:3000",
        NODE_ENV: "production",
        COOKIE_SECURE: "always",
      });
      expect(
        readSessionToken(request({ [DEV_SESSION_COOKIE]: "dev-token" })),
      ).toBeNull();
      expect(
        readSessionToken(request({ [SESSION_COOKIE]: "host-token" })),
      ).toBe("host-token");
      const spec = buildSessionCookie("tok", 60);
      expect(spec.name).toBe(SESSION_COOKIE);
      expect(spec.options.secure).toBe(true);
    });
  });

  it("COOKIE_SECURE=never forces non-secure cookies even on HTTPS", () => {
    setEnv({
      APP_URL: "https://morrow.example.com",
      NODE_ENV: "production",
      COOKIE_SECURE: "never",
    });
    expect(
      readSessionToken(request({ [DEV_SESSION_COOKIE]: "dev-token" })),
    ).toBe("dev-token");
    const spec = buildSessionCookie("tok", 60);
    expect(spec.name).toBe(DEV_SESSION_COOKIE);
    expect(spec.options.secure).toBe(false);
  });

  it("COOKIE_SECURE=never forces non-secure cookies on localhost", () => {
    setEnv({
      APP_URL: "http://localhost:3000",
      NODE_ENV: "production",
      COOKIE_SECURE: "never",
    });
    expect(
      readSessionToken(request({ [DEV_SESSION_COOKIE]: "dev-token" })),
    ).toBe("dev-token");
    const spec = buildSessionCookie("tok", 60);
    expect(spec.name).toBe(DEV_SESSION_COOKIE);
    expect(spec.options.secure).toBe(false);
  });

  describe("insecure development deployment", () => {
    it("accepts the dev cookie", () => {
      setEnv({ APP_URL: "http://localhost:3000", NODE_ENV: "development" });
      expect(
        readSessionToken(request({ [DEV_SESSION_COOKIE]: "dev-token" })),
      ).toBe("dev-token");
    });

    it("still accepts the __Host- cookie", () => {
      setEnv({ APP_URL: "http://localhost:3000", NODE_ENV: "development" });
      expect(
        readSessionToken(request({ [SESSION_COOKIE]: "host-token" })),
      ).toBe("host-token");
    });
  });

  it("returns null when no cookie is present", () => {
    setEnv({ APP_URL: "http://localhost:3000", NODE_ENV: "development" });
    expect(readSessionToken(request({}))).toBeNull();
  });

  describe("auto mode follows the request transport", () => {
    it("uses the plain non-Secure cookie on a plain-HTTP LAN IP while APP_URL is an HTTPS Tailscale origin", () => {
      setEnv({
        APP_URL: "https://morrow.example.ts.net:8443",
        NODE_ENV: "production",
      });
      const req = request(
        { [DEV_SESSION_COOKIE]: "lan-token" },
        { protocol: "http", hostname: "192.168.1.10" },
      );
      expect(sessionCookieSecureForRequest(req)).toBe(false);
      expect(readSessionToken(req)).toBe("lan-token");
      const spec = buildSessionCookie(
        "tok",
        60,
        sessionCookieSecureForRequest(req),
      );
      expect(spec.name).toBe(DEV_SESSION_COOKIE);
      expect(spec.options.secure).toBe(false);
    });

    it("keeps the __Host-/Secure cookie on APP_URL's own hostname even over plain HTTP", () => {
      // Protects the canonical HTTPS origin from a downgrade when proxy
      // headers are missing or an alternate port is hit over HTTP.
      setEnv({
        APP_URL: "https://morrow.example.com",
        NODE_ENV: "production",
      });
      const req = request(
        {
          [SESSION_COOKIE]: "host-token",
          [DEV_SESSION_COOKIE]: "planted-by-subdomain",
        },
        { protocol: "http", hostname: "morrow.example.com" },
      );
      expect(sessionCookieSecureForRequest(req)).toBe(true);
      expect(readSessionToken(req)).toBe("host-token");
      const spec = buildSessionCookie(
        "tok",
        60,
        sessionCookieSecureForRequest(req),
      );
      expect(spec.name).toBe(SESSION_COOKIE);
      expect(spec.options.secure).toBe(true);
    });

    it("keeps Secure on an alternate origin requested over HTTPS", () => {
      setEnv({
        APP_URL: "https://morrow.example.ts.net:8443",
        NODE_ENV: "production",
      });
      const req = request(
        { [SESSION_COOKIE]: "https-token" },
        { protocol: "https", hostname: "192.168.1.10" },
      );
      expect(sessionCookieSecureForRequest(req)).toBe(true);
      expect(readSessionToken(req)).toBe("https-token");
    });

    it("honours explicit COOKIE_SECURE=always and never overrides per request", () => {
      setEnv({
        APP_URL: "https://morrow.example.com",
        NODE_ENV: "production",
        COOKIE_SECURE: "never",
      });
      const httpsReq = request({}, { protocol: "https", hostname: "morrow.example.com" });
      expect(sessionCookieSecureForRequest(httpsReq)).toBe(false);

      setEnv({
        APP_URL: "https://morrow.example.com",
        NODE_ENV: "production",
        COOKIE_SECURE: "always",
      });
      const httpReq = request({}, { protocol: "http", hostname: "192.168.1.10" });
      expect(sessionCookieSecureForRequest(httpReq)).toBe(true);
    });
  });
});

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
  readSessionToken,
} from "../src/auth.js";
import { resetConfigCache } from "../src/config.js";

const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string>): void {
  for (const key of ["APP_URL", "NODE_ENV", "SETUP_MODE"]) {
    saved[key] ??= process.env[key];
  }
  // This suite exercises cookie selection, not first-run; use the explicit
  // LAN opt-in so loadConfig() does not require a setup token.
  process.env["SETUP_MODE"] ??= "open";
  Object.assign(process.env, values);
  resetConfigCache();
}

function request(cookies: Record<string, string>): FastifyRequest {
  return { cookies } as unknown as FastifyRequest;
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

    it("is secure in a production build served over plain HTTP", () => {
      // Dockerfile.app sets NODE_ENV=production; the scheme does not change it.
      setEnv({ APP_URL: "http://192.168.1.10:3000", NODE_ENV: "production" });
      expect(
        readSessionToken(request({ [DEV_SESSION_COOKIE]: "dev-token" })),
      ).toBeNull();
    });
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
});

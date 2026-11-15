/**
 * Deployment URL validation: APP_URL must describe the same origin as the
 * Caddy `SITE_ADDRESS`. A mismatch is not fatal (same-origin requests still
 * work) but boots with a warning instead of failing later as a "wrong
 * password" or "wrong setup token".
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deploymentUrlWarnings,
  isPublicOrigin,
  readSecret,
  sessionCookieWarnings,
} from "../src/config.js";

describe("deploymentUrlWarnings", () => {
  it("accepts a coherent plain-HTTP pair", () => {
    expect(deploymentUrlWarnings(":80", "http://localhost")).toEqual([]);
    expect(
      deploymentUrlWarnings(":80", "http://192.168.1.10:3100"),
    ).toEqual([]);
  });

  it("accepts a coherent HTTPS hostname pair", () => {
    expect(deploymentUrlWarnings("morrow.example.com", "https://morrow.example.com")).toEqual(
      [],
    );
    expect(deploymentUrlWarnings("localhost", "https://localhost")).toEqual([]);
    expect(deploymentUrlWarnings(":443", "https://localhost")).toEqual([]);
  });

  it("flags the scaffold's known scheme mismatch", () => {
    const warnings = deploymentUrlWarnings("localhost", "http://localhost");
    expect(warnings.join(" ")).toContain("serves https");
  });

  it("flags a host mismatch", () => {
    const warnings = deploymentUrlWarnings(
      "morrow.example.com",
      "https://other.example.com",
    );
    expect(warnings.join(" ")).toContain("does not match SITE_ADDRESS");
  });

  it("flags an APP_URL that is not a bare origin", () => {
    const warnings = deploymentUrlWarnings(undefined, "http://localhost/app");
    expect(warnings.join(" ")).toContain("bare origin");
    expect(deploymentUrlWarnings(undefined, "not a url").join(" ")).toContain(
      "not a valid absolute URL",
    );
  });

  it("does not guess when SITE_ADDRESS is unset", () => {
    expect(deploymentUrlWarnings(undefined, "http://localhost:3100")).toEqual(
      [],
    );
  });

  it("accepts a Tailscale or external-proxy deployment with no Caddy site", () => {
    expect(
      deploymentUrlWarnings(
        undefined,
        "https://morrow.example.ts.net:8443",
      ),
    ).toEqual([]);
    // The compose overlays pass SITE_ADDRESS="" to the app.
    expect(
      deploymentUrlWarnings("", "https://morrow.example.ts.net:8443"),
    ).toEqual([]);
  });
});

describe("isPublicOrigin", () => {
  it("treats loopback, LAN, and VPN ranges as private", () => {
    for (const url of [
      "http://localhost:3100",
      "http://app.localhost",
      "http://127.0.0.1:3000",
      "http://192.168.1.10:3100",
      "http://10.0.0.5",
      "http://172.16.4.2",
      "http://172.31.255.1",
      "http://169.254.10.1",
      "http://100.64.0.1",
      "http://morrow.local",
      "http://morrow.home.arpa",
      "http://[::1]:3000",
      "http://[fd7a:115c:a1e0::1]:3000",
    ]) {
      expect(isPublicOrigin(url), url).toBe(false);
    }
  });

  it("treats public hosts and domains as public", () => {
    for (const url of [
      "https://morrow.example.com",
      "http://8.8.8.8",
      "http://172.32.0.1",
      "http://100.128.0.1",
      "http://morrow.ts.net",
    ]) {
      expect(isPublicOrigin(url), url).toBe(true);
    }
  });
});

describe("sessionCookieWarnings", () => {
  it("says nothing when secure cookies are off", () => {
    expect(sessionCookieWarnings("http://192.168.1.10:3000", false)).toEqual([]);
  });

  it("says nothing for an https origin", () => {
    expect(
      sessionCookieWarnings("https://morrow.example.com", true),
    ).toEqual([]);
  });

  it("says nothing for localhost, which browsers treat as secure", () => {
    expect(sessionCookieWarnings("http://localhost:3000", true)).toEqual([]);
    expect(sessionCookieWarnings("http://127.0.0.1:3000", true)).toEqual([]);
  });

  it("flags a plain-HTTP LAN origin with secure cookies on", () => {
    const warnings = sessionCookieWarnings("http://192.168.1.10:3000", true);
    expect(warnings).toHaveLength(1);
    expect(warnings.join(" ")).toContain("__Host-");
  });
});


describe("readSecret precedence", () => {
  const dirs: string[] = [];
  const saved: Record<string, string | undefined> = {};

  function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-secret-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
      delete saved[key];
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers a 0600 file over the env for generic secrets", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "test_secret"), "file-value\n", {
      mode: 0o600,
    });
    process.env["MORROW_TEST_SECRET"] = "env-value";
    expect(
      readSecret("MORROW_TEST_SECRET", "test_secret", { secretsDir: dir }),
    ).toBe("file-value");
  });

  it("prefers env for OpenCode, with MORROW before the legacy name", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "opencode_password"), "file-value\n", {
      mode: 0o600,
    });
    process.env["OPENCODE_PASSWORD"] = "legacy-value";
    process.env["MORROW_OPENCODE_PASSWORD"] = "canonical-value";
    expect(
      readSecret("MORROW_OPENCODE_PASSWORD", "opencode_password", {
        secretsDir: dir,
        extraEnvKeys: ["OPENCODE_PASSWORD"],
        preferEnv: true,
      }),
    ).toBe("canonical-value");
    delete process.env["MORROW_OPENCODE_PASSWORD"];
    expect(
      readSecret("MORROW_OPENCODE_PASSWORD", "opencode_password", {
        secretsDir: dir,
        extraEnvKeys: ["OPENCODE_PASSWORD"],
        preferEnv: true,
      }),
    ).toBe("legacy-value");
  });

  it("refuses a secret file inside the backup directory", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "backup_hmac_key"), "secret", {
      mode: 0o600,
    });
    expect(() =>
      readSecret("BACKUP_HMAC_KEY", "backup_hmac_key", {
        secretsDir: dir,
        disallowInsideDir: dir,
      }),
    ).toThrow(/inside/);
  });
});

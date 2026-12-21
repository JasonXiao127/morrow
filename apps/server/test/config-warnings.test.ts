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
  canonicalizePathForComparison,
  deploymentUrlWarnings,
  isPublicOrigin,
  legacyDataPathConflict,
  legacySecretsDirConflict,
  loadConfig,
  readSecret,
  resetConfigCache,
  sessionCookieWarnings,
  trimmedPathValue,
} from "../src/config.js";
import { resolveDatabasePath } from "@morrow/db";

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

  it("accepts a mapped non-default host port while SITE_ADDRESS names the host", () => {
    expect(
      deploymentUrlWarnings(
        "morrow.example.com",
        "https://morrow.example.com:8443",
      ),
    ).toEqual([]);
    expect(
      deploymentUrlWarnings(
        "localhost",
        "https://localhost:8443",
      ),
    ).toEqual([]);
    expect(
      deploymentUrlWarnings(
        "morrow.example.com:8443",
        "https://morrow.example.com:8443",
      ),
    ).toEqual([]);
  });

  it("flags an explicit SITE_ADDRESS port that disagrees with APP_URL", () => {
    const warnings = deploymentUrlWarnings(
      "morrow.example.com:8443",
      "https://morrow.example.com:9443",
    );
    expect(warnings.join(" ")).toContain("does not match SITE_ADDRESS");
    expect(
      deploymentUrlWarnings(
        "morrow.example.com:8443",
        "https://morrow.example.com",
      ).join(" "),
    ).toContain("does not match SITE_ADDRESS");
  });

  it("still flags a hostname mismatch on non-default ports", () => {
    expect(
      deploymentUrlWarnings(
        "morrow.example.com",
        "https://other.example.com:8443",
      ).join(" "),
    ).toContain("does not match SITE_ADDRESS");
    expect(
      deploymentUrlWarnings(
        "morrow.example.com:8443",
        "https://other.example.com:8443",
      ).join(" "),
    ).toContain("does not match SITE_ADDRESS");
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
    // Informational only: https with no SITE_ADDRESS still boots, but warns
    // that TLS must terminate in front of the app.
    const undefinedSite = deploymentUrlWarnings(
      undefined,
      "https://morrow.example.ts.net:8443",
    );
    expect(undefinedSite.join(" ")).toContain("TLS must terminate in front");
    expect(undefinedSite.join(" ")).toContain("cookies/CSRF");
    // The compose overlays pass SITE_ADDRESS="" to the app.
    expect(
      deploymentUrlWarnings("", "https://morrow.example.ts.net:8443").join(" "),
    ).toContain("TLS must terminate in front");
  });

  it("warns on https APP_URL only when SITE_ADDRESS is unset", () => {
    expect(
      deploymentUrlWarnings(undefined, "https://morrow.example.com").join(" "),
    ).toContain("TLS must terminate in front");
    expect(deploymentUrlWarnings(undefined, "http://localhost:3100")).toEqual(
      [],
    );
    expect(
      deploymentUrlWarnings(
        "morrow.example.com",
        "https://morrow.example.com",
      ),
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
  it("emits a cleartext notice when secure cookies are off on a non-localhost HTTP origin", () => {
    const warnings = sessionCookieWarnings("http://192.168.1.10:3000", false);
    expect(warnings).toHaveLength(1);
    const text = warnings.join(" ");
    expect(text).toContain("cleartext");
    expect(text).toContain("session cookies");
    expect(text).toContain("LAN");
    expect(text).toContain("VPN");
    expect(text).toContain("Tailscale");
  });

  it("says nothing for an https origin with secure cookies on", () => {
    expect(
      sessionCookieWarnings("https://morrow.example.com", true),
    ).toEqual([]);
    expect(
      sessionCookieWarnings("https://morrow.example.com", true, "auto"),
    ).toEqual([]);
  });

  it("warns when COOKIE_SECURE=never disables secure cookies on an https origin", () => {
    const warnings = sessionCookieWarnings(
      "https://morrow.example.com",
      false,
      "never",
    );
    expect(warnings).toHaveLength(1);
    const text = warnings.join(" ");
    expect(text).toContain("COOKIE_SECURE=never");
    expect(text).toContain("https://morrow.example.com");
    expect(text).toContain("Secure");
  });

  it("says nothing for localhost, which browsers treat as secure", () => {
    expect(sessionCookieWarnings("http://localhost:3000", true)).toEqual([]);
    expect(sessionCookieWarnings("http://localhost:3000", false)).toEqual([]);
    expect(sessionCookieWarnings("http://127.0.0.1:3000", true)).toEqual([]);
    expect(sessionCookieWarnings("http://127.0.0.1:3000", false)).toEqual([]);
    expect(sessionCookieWarnings("http://[::1]:3000", false)).toEqual([]);
  });

  it("flags a plain-HTTP LAN origin with secure cookies on", () => {
    const warnings = sessionCookieWarnings("http://192.168.1.10:3000", true);
    expect(warnings).toHaveLength(1);
    expect(warnings.join(" ")).toContain("__Host-");
  });
});

describe("COOKIE_SECURE mode", () => {
  const keys = [
    "COOKIE_SECURE",
    "APP_URL",
    "NODE_ENV",
    "SETUP_MODE",
    "SETUP_TOKEN",
  ] as const;

  function withEnv(
    values: Record<string, string | undefined>,
    fn: () => void,
  ): void {
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      // This suite exercises cookie selection, not first-run; use the explicit
      // LAN opt-in so loadConfig() does not require a setup token.
      process.env["SETUP_MODE"] = "open";
      delete process.env["SETUP_TOKEN"];
      for (const [k, v] of Object.entries(values)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetConfigCache();
      fn();
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetConfigCache();
    }
  }

  it("auto (default) keys secure cookies off the APP_URL scheme, not NODE_ENV", () => {
    const cases: Array<{
      cookieSecure: string | undefined;
      appUrl: string;
      nodeEnv: string;
      expected: boolean;
    }> = [
      {
        cookieSecure: undefined,
        appUrl: "https://morrow.example.com",
        nodeEnv: "development",
        expected: true,
      },
      {
        cookieSecure: "",
        appUrl: "http://192.168.1.10:3000",
        nodeEnv: "production",
        expected: false,
      },
      {
        cookieSecure: " AUTO ",
        appUrl: "http://192.168.1.10:3000",
        nodeEnv: "production",
        expected: false,
      },
      {
        cookieSecure: "auto",
        appUrl: "https://morrow.example.com",
        nodeEnv: "production",
        expected: true,
      },
    ];
    for (const c of cases) {
      withEnv(
        {
          COOKIE_SECURE: c.cookieSecure,
          APP_URL: c.appUrl,
          NODE_ENV: c.nodeEnv,
        },
        () => {
          const cfg = loadConfig();
          expect(cfg.cookieSecureMode).toBe("auto");
          expect(
            cfg.isSecureCookies,
            `COOKIE_SECURE=${String(c.cookieSecure)} APP_URL=${c.appUrl} NODE_ENV=${c.nodeEnv}`,
          ).toBe(c.expected);
        },
      );
    }
  });

  it("always forces secure cookies on plain HTTP", () => {
    for (const nodeEnv of ["production", "development"]) {
      withEnv(
        {
          COOKIE_SECURE: "Always",
          APP_URL: "http://192.168.1.10:3000",
          NODE_ENV: nodeEnv,
        },
        () => {
          const cfg = loadConfig();
          expect(cfg.cookieSecureMode).toBe("always");
          expect(cfg.isSecureCookies).toBe(true);
        },
      );
    }
  });

  it("never forces non-secure cookies even on HTTPS", () => {
    for (const nodeEnv of ["production", "development"]) {
      withEnv(
        {
          COOKIE_SECURE: " NEVER ",
          APP_URL: "https://morrow.example.com",
          NODE_ENV: nodeEnv,
        },
        () => {
          const cfg = loadConfig();
          expect(cfg.cookieSecureMode).toBe("never");
          expect(cfg.isSecureCookies).toBe(false);
        },
      );
    }
  });

  it("rejects an invalid COOKIE_SECURE value at boot", () => {
    for (const bad of ["yes", "true", "auto2", "strict"]) {
      withEnv(
        {
          COOKIE_SECURE: bad,
          APP_URL: "https://morrow.example.com",
          NODE_ENV: "production",
        },
        () => {
          expect(() => loadConfig()).toThrow(/COOKIE_SECURE/);
          expect(() => loadConfig()).toThrow(/auto, always, or never/);
        },
      );
      resetConfigCache();
    }
  });

  it("wires loadConfig results into the expected boot warnings", () => {
    withEnv(
      {
        COOKIE_SECURE: "auto",
        APP_URL: "http://192.168.1.10:3000",
        NODE_ENV: "production",
      },
      () => {
        const cfg = loadConfig();
        expect(cfg.isSecureCookies).toBe(false);
        const warnings = sessionCookieWarnings(
          cfg.appUrl,
          cfg.isSecureCookies,
          cfg.cookieSecureMode,
        );
        expect(warnings).toHaveLength(1);
        expect(warnings.join(" ")).toContain("cleartext");
      },
    );

    withEnv(
      {
        COOKIE_SECURE: "never",
        APP_URL: "https://morrow.example.com",
        NODE_ENV: "production",
      },
      () => {
        const cfg = loadConfig();
        expect(cfg.isSecureCookies).toBe(false);
        const warnings = sessionCookieWarnings(
          cfg.appUrl,
          cfg.isSecureCookies,
          cfg.cookieSecureMode,
        );
        expect(warnings).toHaveLength(1);
        expect(warnings.join(" ")).toContain("COOKIE_SECURE=never");
      },
    );

    withEnv(
      {
        COOKIE_SECURE: "auto",
        APP_URL: "http://localhost:3000",
        NODE_ENV: "production",
      },
      () => {
        const cfg = loadConfig();
        expect(cfg.isSecureCookies).toBe(false);
        expect(
          sessionCookieWarnings(
            cfg.appUrl,
            cfg.isSecureCookies,
            cfg.cookieSecureMode,
          ),
        ).toEqual([]);
      },
    );
  });
});


describe("loadConfig /data defaults", () => {
  it("defaults DATABASE_PATH and SECRETS_DIR to the /data volume paths", () => {
    const keys = ["DATABASE_PATH", "SECRETS_DIR", "SETUP_MODE", "SETUP_TOKEN"] as const;
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      delete process.env["DATABASE_PATH"];
      delete process.env["SECRETS_DIR"];
      process.env["SETUP_MODE"] = "open";
      delete process.env["SETUP_TOKEN"];
      resetConfigCache();
      const cfg = loadConfig();
      expect(cfg.databasePath).toBe("/data/morrow.db");
      expect(cfg.secretsDir).toBe("/data/secrets");
      expect(cfg.databasePath.startsWith("/data/")).toBe(true);
      expect(cfg.secretsDir.startsWith("/data/")).toBe(true);
      expect(cfg.setupTokenFile).toBe("/data/secrets/setup_token");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetConfigCache();
    }
  });

  it("agrees with @morrow/db resolveDatabasePath() (no split-brain)", () => {
    const keys = ["DATABASE_PATH", "SECRETS_DIR", "SETUP_MODE", "SETUP_TOKEN"] as const;
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      delete process.env["DATABASE_PATH"];
      delete process.env["SECRETS_DIR"];
      process.env["SETUP_MODE"] = "open";
      delete process.env["SETUP_TOKEN"];
      resetConfigCache();
      const cfg = loadConfig();
      expect(cfg.databasePath).toBe("/data/morrow.db");
      // Resolver string only: never opens /data/morrow.db from a test.
      expect(resolveDatabasePath()).toBe(cfg.databasePath);

      process.env["DATABASE_PATH"] = "/tmp/morrow-explicit/morrow.db";
      resetConfigCache();
      expect(loadConfig().databasePath).toBe("/tmp/morrow-explicit/morrow.db");
      expect(resolveDatabasePath()).toBe("/tmp/morrow-explicit/morrow.db");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetConfigCache();
    }
  });
});

describe("legacyDataPathConflict (D1 predicate matrix)", () => {
  const CWD = "/work";
  const LEGACY = "/work/data/morrow.db";

  it("fires when DATABASE_PATH is unset/blank, resolved differs, legacy exists", () => {
    expect(
      legacyDataPathConflict({}, "/data/morrow.db", CWD, true),
    ).toBe(true);
    expect(
      legacyDataPathConflict({ DATABASE_PATH: "" }, "/data/morrow.db", CWD, true),
    ).toBe(true);
    expect(
      legacyDataPathConflict(
        { DATABASE_PATH: "   " },
        "/data/morrow.db",
        CWD,
        true,
      ),
    ).toBe(true);
    expect(
      legacyDataPathConflict(undefined, "/data/morrow.db", CWD, true),
    ).toBe(true);
    // Raw-string env form.
    expect(legacyDataPathConflict("", "/data/morrow.db", CWD, true)).toBe(true);
  });

  it("stays quiet when DATABASE_PATH is explicitly set (even padded)", () => {
    expect(
      legacyDataPathConflict(
        { DATABASE_PATH: "/data/morrow.db" },
        "/data/morrow.db",
        CWD,
        true,
      ),
    ).toBe(false);
    expect(
      legacyDataPathConflict("  /x/morrow.db ", "/data/morrow.db", CWD, true),
    ).toBe(false);
  });

  it("stays quiet when the resolved path IS the legacy path", () => {
    expect(legacyDataPathConflict({}, LEGACY, CWD, true)).toBe(false);
    // Relative spelling of the same file resolves against the given cwd.
    expect(
      legacyDataPathConflict({}, "data/morrow.db", CWD, true),
    ).toBe(false);
  });

  it("stays quiet when the legacy file does not exist", () => {
    expect(
      legacyDataPathConflict({}, "/data/morrow.db", CWD, false),
    ).toBe(false);
  });

  it("supports the 3-arg boolean form (env, resolved, legacyExists)", () => {
    expect(legacyDataPathConflict(undefined, "/data/morrow.db", true)).toBe(
      true,
    );
    expect(legacyDataPathConflict(undefined, "/data/morrow.db", false)).toBe(
      false,
    );
    expect(
      legacyDataPathConflict({ DATABASE_PATH: "/x.db" }, "/x.db", true),
    ).toBe(false);
  });
});

describe("legacySecretsDirConflict (HM1-3 predicate matrix)", () => {
  const CWD = "/work";

  it("fires when SECRETS_DIR is unset/blank, resolved differs, legacy exists", () => {
    expect(
      legacySecretsDirConflict({}, "/data/secrets", CWD, true),
    ).toBe(true);
    expect(
      legacySecretsDirConflict({ SECRETS_DIR: "" }, "/data/secrets", CWD, true),
    ).toBe(true);
    expect(
      legacySecretsDirConflict(
        { SECRETS_DIR: "   " },
        "/data/secrets",
        CWD,
        true,
      ),
    ).toBe(true);
    expect(
      legacySecretsDirConflict(undefined, "/data/secrets", CWD, true),
    ).toBe(true);
    // Raw-string env form.
    expect(legacySecretsDirConflict("", "/data/secrets", CWD, true)).toBe(true);
  });

  it("stays quiet when SECRETS_DIR is explicitly pinned (even padded)", () => {
    expect(
      legacySecretsDirConflict(
        { SECRETS_DIR: "/data/secrets" },
        "/data/secrets",
        CWD,
        true,
      ),
    ).toBe(false);
    expect(
      legacySecretsDirConflict("  /x/secrets ", "/data/secrets", CWD, true),
    ).toBe(false);
  });

  it("stays quiet when the legacy secrets directory does not exist", () => {
    expect(
      legacySecretsDirConflict({}, "/data/secrets", CWD, false),
    ).toBe(false);
    expect(legacySecretsDirConflict(undefined, "/data/secrets", false)).toBe(
      false,
    );
  });

  it("stays quiet when the resolved dir IS the legacy dir (spelling variants)", () => {
    for (const resolved of [
      "/work/data/secrets",
      "data/secrets",
      "./data/secrets",
      "/work/data/secrets/",
      "/work//data//secrets",
      "data/../data/secrets",
    ]) {
      expect(
        legacySecretsDirConflict({}, resolved, CWD, true),
        `resolved=${resolved}`,
      ).toBe(false);
    }
  });

  it("supports the 3-arg boolean form (env, resolved, legacyExists)", () => {
    expect(legacySecretsDirConflict(undefined, "/data/secrets", true)).toBe(
      true,
    );
    expect(
      legacySecretsDirConflict({ SECRETS_DIR: "/x" }, "/x", true),
    ).toBe(false);
  });
});

describe("blank-as-unset path trimming (D7)", () => {
  it("trimmedPathValue trims ends only and empties to undefined", () => {
    expect(trimmedPathValue(undefined)).toBeUndefined();
    expect(trimmedPathValue("")).toBeUndefined();
    expect(trimmedPathValue("   ")).toBeUndefined();
    expect(trimmedPathValue("  /tmp/a b/x.db  ")).toBe("/tmp/a b/x.db");
    expect(trimmedPathValue("  :memory: ")).toBe(":memory:");
  });

  it("loadConfig treats blank DATABASE_PATH/SECRETS_DIR as unset, padded explicit wins", () => {
    const keys = [
      "DATABASE_PATH",
      "SECRETS_DIR",
      "SETUP_MODE",
      "SETUP_TOKEN",
    ] as const;
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      process.env["SETUP_MODE"] = "open";
      delete process.env["SETUP_TOKEN"];
      process.env["DATABASE_PATH"] = "   ";
      process.env["SECRETS_DIR"] = "";
      resetConfigCache();
      let cfg = loadConfig();
      expect(cfg.databasePath).toBe("/data/morrow.db");
      expect(cfg.secretsDir).toBe("/data/secrets");

      process.env["DATABASE_PATH"] = "  /tmp/padded dir/morrow.db ";
      process.env["SECRETS_DIR"] = "  /tmp/padded secrets ";
      resetConfigCache();
      cfg = loadConfig();
      expect(cfg.databasePath).toBe("/tmp/padded dir/morrow.db");
      expect(cfg.secretsDir).toBe("/tmp/padded secrets");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetConfigCache();
    }
  });
});

describe("canonicalizePathForComparison (S2)", () => {
  it("resolves symlinked ancestors and appends non-existent remainder", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-canon-"));
    try {
      const real = path.join(dir, "real");
      fs.mkdirSync(real);
      const link = path.join(dir, "link");
      fs.symlinkSync(real, link, "dir");
      expect(canonicalizePathForComparison(path.join(link, "nested", "x"))).toBe(
        path.join(fs.realpathSync(real), "nested", "x"),
      );
      expect(canonicalizePathForComparison(real)).toBe(fs.realpathSync(real));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

  it("prefers env when requested, with the canonical name before the legacy name", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "test_env_secret"), "file-value\n", {
      mode: 0o600,
    });
    process.env["TEST_LEGACY_SECRET"] = "legacy-value";
    process.env["TEST_CANONICAL_SECRET"] = "canonical-value";
    expect(
      readSecret("TEST_CANONICAL_SECRET", "test_env_secret", {
        secretsDir: dir,
        extraEnvKeys: ["TEST_LEGACY_SECRET"],
        preferEnv: true,
      }),
    ).toBe("canonical-value");
    delete process.env["TEST_CANONICAL_SECRET"];
    expect(
      readSecret("TEST_CANONICAL_SECRET", "test_env_secret", {
        secretsDir: dir,
        extraEnvKeys: ["TEST_LEGACY_SECRET"],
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

  it("treats a blank secretsDir option as unset and falls back to SECRETS_DIR (D7)", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "blank_secret"), "from-env-dir\n", {
      mode: 0o600,
    });
    saved["SECRETS_DIR"] = process.env["SECRETS_DIR"];
    process.env["SECRETS_DIR"] = dir;
    expect(
      readSecret("MORROW_BLANK_SECRET", "blank_secret", {
        secretsDir: "   ",
      }),
    ).toBe("from-env-dir");
  });

  it("refuses a secret reached through a symlinked backup dir (S2)", () => {
    const secrets = tempDir();
    fs.writeFileSync(path.join(secrets, "linked_secret"), "secret", {
      mode: 0o600,
    });
    const link = path.join(tempDir(), "backup-link");
    fs.symlinkSync(secrets, link, "dir");
    expect(() =>
      readSecret("LINKED_SECRET", "linked_secret", {
        secretsDir: secrets,
        disallowInsideDir: link,
      }),
    ).toThrow(/inside/);
  });

  it("allows a secret outside a legit sibling backup dir (S2)", () => {
    const base = tempDir();
    const secrets = path.join(base, "secrets");
    const backups = path.join(base, "backups");
    fs.mkdirSync(secrets);
    fs.mkdirSync(backups);
    fs.writeFileSync(path.join(secrets, "sibling_secret"), "ok\n", {
      mode: 0o600,
    });
    expect(
      readSecret("SIBLING_SECRET", "sibling_secret", {
        secretsDir: secrets,
        disallowInsideDir: backups,
      }),
    ).toBe("ok");
  });
});

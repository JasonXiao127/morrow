/**
 * Default-path parity: with DATABASE_PATH unset, the @morrow/db resolver
 * must agree with apps/server/src/config.ts loadConfig().databasePath
 * (/data/morrow.db), not fall back to a cwd-relative ./data/morrow.db.
 * Only the resolver string is exercised here — never openDatabase()/getDb()
 * with the env unset, which would try to create /data/morrow.db.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDatabasePath } from "../src/index.js";

const KEY = "DATABASE_PATH";

describe("resolveDatabasePath", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[KEY];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  });

  it("defaults to /data/morrow.db when DATABASE_PATH is unset", () => {
    delete process.env[KEY];
    expect(resolveDatabasePath()).toBe("/data/morrow.db");
  });

  it("explicit DATABASE_PATH always wins", () => {
    process.env[KEY] = "/tmp/morrow-explicit/morrow.db";
    expect(resolveDatabasePath()).toBe("/tmp/morrow-explicit/morrow.db");
    process.env[KEY] = ":memory:";
    expect(resolveDatabasePath()).toBe(":memory:");
  });

  it("treats blank/whitespace DATABASE_PATH as unset (D7)", () => {
    for (const raw of ["", "   ", "\t\n "]) {
      process.env[KEY] = raw;
      expect(resolveDatabasePath(), JSON.stringify(raw)).toBe(
        "/data/morrow.db",
      );
    }
  });

  it("trims ends only: padded explicit wins, :memory: and internal spaces preserved (D7)", () => {
    process.env[KEY] = "  /tmp/morrow-explicit/morrow.db  ";
    expect(resolveDatabasePath()).toBe("/tmp/morrow-explicit/morrow.db");
    process.env[KEY] = "  :memory:  ";
    expect(resolveDatabasePath()).toBe(":memory:");
    process.env[KEY] = "  /tmp/a b/morrow.db ";
    expect(resolveDatabasePath()).toBe("/tmp/a b/morrow.db");
  });

  it("reads the env on every call (no caching, no leakage between values)", () => {
    delete process.env[KEY];
    expect(resolveDatabasePath()).toBe("/data/morrow.db");
    process.env[KEY] = "/tmp/morrow-explicit/morrow.db";
    expect(resolveDatabasePath()).toBe("/tmp/morrow-explicit/morrow.db");
    delete process.env[KEY];
    expect(resolveDatabasePath()).toBe("/data/morrow.db");
  });
});

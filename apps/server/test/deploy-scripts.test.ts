/**
 * deploy/backup-cron.sh sandbox coverage.
 *
 * Runs the real script via `bash` against throwaway dirs under os.tmpdir():
 *  - BACKUP_DIR unset derives next to DATABASE_PATH (like upgrade.sh), not a
 *    fixed /data/backups;
 *  - a missing DB exits 1 and writes nothing;
 *  - KEEP_DAILY=0/abc exits non-zero before any prune can delete snapshots;
 *  - an explicit BACKUP_DIR wins over the derived path.
 *
 * The script needs a WAL-safe backend: sqlite3 CLI >= 3.42, else the
 * better-sqlite3 node fallback. Positive-backup cases skip only when
 * neither is available; the failure cases exit before the backup step and
 * always run. Local hosts without the CLI still exercise the node path;
 * ubuntu-latest CI has sqlite3.
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const SCRIPT = path.join(REPO_ROOT, "deploy", "backup-cron.sh");
const INIT_ENV_SCRIPT = path.join(REPO_ROOT, "deploy", "init-env.sh");
const HEALTHCHECK_SCRIPT = path.join(REPO_ROOT, "deploy", "healthcheck.sh");

type BetterSqlite3Ctor = new (
  filename: string,
  options?: { readonly?: boolean },
) => {
  close: () => void;
  pragma: (source: string) => unknown;
  exec: (sql: string) => unknown;
  prepare: (sql: string) => { all: (...args: unknown[]) => unknown[]; run: (...args: unknown[]) => unknown };
};

let cachedCtor: BetterSqlite3Ctor | null | undefined;

function loadBetterSqlite3(): BetterSqlite3Ctor | null {
  if (cachedCtor !== undefined) return cachedCtor;
  try {
    // Resolve the way the script's node fallback does (packages/db is a
    // candidate cwd), not via @morrow/server's own (absent) dependency.
    const req = createRequire(path.join(REPO_ROOT, "packages/db/package.json"));
    cachedCtor = req("better-sqlite3") as BetterSqlite3Ctor;
  } catch {
    cachedCtor = null;
  }
  return cachedCtor;
}

function hasSqliteCli(): boolean {
  const probe = spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
  return probe.status === 0;
}

/** True when the script can make a WAL-safe backup on this host. */
const HAS_BACKUP_BACKEND = hasSqliteCli() || loadBetterSqlite3() !== null;

const sandboxes: string[] = [];

function sandbox(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "morrow-cron-test-"));
  sandboxes.push(dir);
  return dir;
}

function seedDb(dbPath: string): void {
  const Database = loadBetterSqlite3();
  if (!Database) throw new Error("better-sqlite3 unavailable for seeding");
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, v TEXT NOT NULL)");
    db.prepare("INSERT INTO probe (v) VALUES (?)").run("cron-probe");
  } finally {
    db.close();
  }
}

function readProbe(dbPath: string): unknown {
  const Database = loadBetterSqlite3();
  if (!Database) throw new Error("better-sqlite3 unavailable for reading");
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT v FROM probe ORDER BY id").all() as Array<{
      v: unknown;
    }>;
    return rows.map((row) => row.v);
  } finally {
    db.close();
  }
}

function backupFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith("morrow-") && name.endsWith(".db"))
    .sort();
}

function runCron(env: Record<string, string | undefined>) {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) clean[key] = value;
  }
  // The script reads only its environment (it never sources .env); start
  // from a scrubbed copy so the host's own values cannot leak in.
  delete clean["BACKUP_DIR"];
  delete clean["DATABASE_PATH"];
  delete clean["KEEP_DAILY"];
  delete clean["MORROW_SERVER_DIR"];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete clean[key];
    else clean[key] = value;
  }
  return spawnSync("bash", [SCRIPT], {
    cwd: REPO_ROOT,
    env: clean,
    encoding: "utf8",
  });
}

afterEach(() => {
  for (const dir of sandboxes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("deploy/backup-cron.sh", () => {
  it.skipIf(!HAS_BACKUP_BACKEND)(
    "derives BACKUP_DIR next to DATABASE_PATH when BACKUP_DIR is unset",
    () => {
      const root = sandbox();
      const dbPath = path.join(root, "real", "custom.db");
      seedDb(dbPath);
      const derivedDir = path.join(root, "real", "backups");

      const result = runCron({ DATABASE_PATH: dbPath, BACKUP_DIR: undefined });

      expect(result.status, result.stderr).toBe(0);
      const files = backupFiles(derivedDir);
      expect(files).toHaveLength(1);
      const dest = path.join(derivedDir, files[0]!);
      expect(readFileSync(`${dest}.sha256`, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
      expect(readProbe(dest)).toEqual(["cron-probe"]);
      expect(statSync(derivedDir).mode & 0o777).toBe(0o700);
      expect(statSync(dest).mode & 0o777).toBe(0o600);
      expect(statSync(`${dest}.sha256`).mode & 0o777).toBe(0o600);
    },
  );

  it("missing database exits 1 and writes no backup files", () => {
    const root = sandbox();
    const dbPath = path.join(root, "real", "missing.db");
    const derivedDir = path.join(root, "real", "backups");

    const result = runCron({ DATABASE_PATH: dbPath, BACKUP_DIR: undefined });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`no database at ${dbPath}`);
    expect(result.stdout).not.toContain("backup-cron: wrote");
    expect(backupFiles(derivedDir)).toEqual([]);
  });

  it.each(["0", "abc", "18446744073709551615"])(
    "KEEP_DAILY=%s exits non-zero and prunes nothing",
    (keepDaily) => {
      const root = sandbox();
      const dbPath = path.join(root, "db", "custom.db");
      seedDb(dbPath);
      const backupDir = path.join(root, "keep-backups");
      mkdirSync(backupDir, { recursive: true });
      const sentinel = path.join(backupDir, "morrow-20000101T000000Z.db");
      writeFileSync(sentinel, "keep-me\n");
      writeFileSync(`${sentinel}.sha256`, "keep-me-sha\n");
      const before = readdirSync(backupDir).sort();

      const result = runCron({
        DATABASE_PATH: dbPath,
        BACKUP_DIR: backupDir,
        KEEP_DAILY: keepDaily,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("KEEP_DAILY must be a positive integer");
      expect(readFileSync(sentinel, "utf8")).toBe("keep-me\n");
      expect(readFileSync(`${sentinel}.sha256`, "utf8")).toBe("keep-me-sha\n");
      expect(readdirSync(backupDir).sort()).toEqual(before);
    },
  );

  it.skipIf(!HAS_BACKUP_BACKEND)(
    "explicit BACKUP_DIR wins over the derived path",
    () => {
      const root = sandbox();
      const dbPath = path.join(root, "real", "custom.db");
      seedDb(dbPath);
      const explicitDir = path.join(root, "explicit-backups");
      const derivedDir = path.join(root, "real", "backups");

      const result = runCron({
        DATABASE_PATH: dbPath,
        BACKUP_DIR: explicitDir,
      });

      expect(result.status, result.stderr).toBe(0);
      const files = backupFiles(explicitDir);
      expect(files).toHaveLength(1);
      expect(readProbe(path.join(explicitDir, files[0]!))).toEqual([
        "cron-probe",
      ]);
      expect(backupFiles(derivedDir)).toEqual([]);
      expect(existsSync(derivedDir)).toBe(false);
    },
  );
});

/*
 * deploy/init-env.sh coverage.
 *
 * Runs the real script against throwaway ENV_FILE and MORROW_DATA_DIR
 * paths: quoted empty secrets and /data paths are normalized, generated
 * VAPID keys stay valid, and incomplete-pair or Node-less bootstrap fails
 * non-zero instead of leaving push half-configured.
 */
describe("deploy/init-env.sh", () => {
  function runInitEnv(env: Record<string, string | undefined>) {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) clean[key] = value;
    }
    delete clean["ENV_FILE"];
    delete clean["MORROW_DATA_DIR"];
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete clean[key];
      else clean[key] = value;
    }
    return spawnSync("/bin/bash", [INIT_ENV_SCRIPT], {
      cwd: REPO_ROOT,
      env: clean,
      encoding: "utf8",
    });
  }

  function commandOnlyPath(commands: string[]): string {
    const binDir = sandbox();
    for (const command of commands) {
      const found = spawnSync(
        "/bin/sh",
        ["-c", 'command -v "$1"', "sh", command],
        { encoding: "utf8" },
      );
      if (found.status !== 0) continue;
      const target = found.stdout.trim();
      if (!target) continue;
      symlinkSync(target, path.join(binDir, command));
    }
    return binDir;
  }

  it("treats quoted empty secrets as unset and maps quoted /data paths", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    const dataRoot = path.join(root, "data");
    writeFileSync(
      envPath,
      [
        'SESSION_SECRET=""',
        "SETUP_TOKEN=''",
        'REMINDERS_MCP_TOKEN=""',
        'READYZ_TOKEN="  "',
        'VAPID_PUBLIC_KEY=""',
        "VAPID_PRIVATE_KEY=''",
        'VAPID_SUBJECT=""',
        'BACKUP_DIR="/data/backups"',
        'SECRETS_DIR="/data/secrets"',
        'DATABASE_PATH="/data/morrow.db"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const result = runInitEnv({ ENV_FILE: envPath, MORROW_DATA_DIR: dataRoot });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);

    const envText = readFileSync(envPath, "utf8");
    for (const key of [
      "SESSION_SECRET",
      "SETUP_TOKEN",
      "REMINDERS_MCP_TOKEN",
      "READYZ_TOKEN",
    ]) {
      expect(envText).toMatch(
        new RegExp(`^${key}=[0-9a-f]{64}$`, "m"),
      );
    }
    expect(envText).toMatch(/^VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{80,}$/m);
    expect(envText).toMatch(/^VAPID_PRIVATE_KEY=[A-Za-z0-9_-]{40,}$/m);
    expect(envText).toMatch(/^VAPID_SUBJECT=mailto:admin@example\.com$/m);
    expect(envText).not.toContain('=""');
    expect(envText).not.toContain("=''");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    const backups = path.join(dataRoot, "backups");
    const secrets = path.join(dataRoot, "secrets");
    expect(existsSync(backups)).toBe(true);
    expect(existsSync(secrets)).toBe(true);
    expect(statSync(backups).mode & 0o777).toBe(0o700);
    expect(statSync(secrets).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(dataRoot)) {
      expect(name).not.toContain('"');
      expect(name).not.toContain("'");
    }
  });

  it("ignores Compose inline comments on quoted/empty values and paths", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    const dataRoot = path.join(root, "data");
    writeFileSync(
      envPath,
      [
        'SESSION_SECRET="" # generated by init-env',
        "SETUP_TOKEN='' # generated by init-env",
        'REMINDERS_MCP_TOKEN="" # generated by init-env',
        "READYZ_TOKEN='  ' # whitespace",
        'VAPID_PUBLIC_KEY="" # generated by init-env',
        "VAPID_PRIVATE_KEY='' # generated by init-env",
        'VAPID_SUBJECT="" # contact',
        'BACKUP_DIR="/data/backups" # app-data volume',
        "SECRETS_DIR=/data/secrets # app-data volume",
        'DATABASE_PATH="/data/morrow.db" # sqlite file',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const result = runInitEnv({ ENV_FILE: envPath, MORROW_DATA_DIR: dataRoot });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Generated SETUP_TOKEN");
    expect(result.stdout).toContain("Generated VAPID_PUBLIC_KEY");
    expect(result.stdout).toContain("Generated VAPID_PRIVATE_KEY");

    const envText = readFileSync(envPath, "utf8");
    for (const key of [
      "SESSION_SECRET",
      "SETUP_TOKEN",
      "REMINDERS_MCP_TOKEN",
      "READYZ_TOKEN",
    ]) {
      expect(envText).toMatch(
        new RegExp(`^${key}=[0-9a-f]{64}$`, "m"),
      );
    }
    expect(envText).toMatch(/^VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{80,}$/m);
    expect(envText).toMatch(/^VAPID_PRIVATE_KEY=[A-Za-z0-9_-]{40,}$/m);
    expect(envText).toMatch(/^VAPID_SUBJECT=mailto:admin@example\.com$/m);
    expect(envText).not.toContain('=""');
    expect(envText).not.toContain("=''");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    const backups = path.join(dataRoot, "backups");
    const secrets = path.join(dataRoot, "secrets");
    expect(existsSync(backups)).toBe(true);
    expect(existsSync(secrets)).toBe(true);
    expect(readdirSync(dataRoot).sort()).toEqual(["backups", "secrets"]);
  });

  it("treats leading-space inline comments as empty secrets and paths", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    const dataRoot = path.join(root, "data");
    writeFileSync(
      envPath,
      [
        "SESSION_SECRET= # set by ops",
        "SETUP_TOKEN=\t# generated later",
        "REMINDERS_MCP_TOKEN= # generated later",
        "READYZ_TOKEN= # generated later",
        'VAPID_PUBLIC_KEY=""',
        "VAPID_PRIVATE_KEY=''",
        "VAPID_SUBJECT= # contact",
        "BACKUP_DIR= # host mirror",
        "SECRETS_DIR= # host mirror",
        "DATABASE_PATH= # sqlite file",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const result = runInitEnv({ ENV_FILE: envPath, MORROW_DATA_DIR: dataRoot });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Generated SETUP_TOKEN");
    expect(result.stdout).toContain("Generated VAPID_PUBLIC_KEY");

    const envText = readFileSync(envPath, "utf8");
    for (const key of [
      "SESSION_SECRET",
      "SETUP_TOKEN",
      "REMINDERS_MCP_TOKEN",
      "READYZ_TOKEN",
    ]) {
      expect(envText).toMatch(new RegExp(`^${key}=[0-9a-f]{64}$`, "m"));
    }
    expect(envText).toMatch(/^VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{80,}$/m);
    expect(envText).toMatch(/^VAPID_PRIVATE_KEY=[A-Za-z0-9_-]{40,}$/m);
    expect(envText).toMatch(/^VAPID_SUBJECT=mailto:admin@example\.com$/m);

    const backups = path.join(dataRoot, "backups");
    const secrets = path.join(dataRoot, "secrets");
    expect(existsSync(backups)).toBe(true);
    expect(existsSync(secrets)).toBe(true);
    expect(readdirSync(dataRoot).sort()).toEqual(["backups", "secrets"]);
    expect(readdirSync(root).some((name) => name.includes("#"))).toBe(false);
  });

  it("keeps single-quoted values literal without backslash unescaping", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    const dataRoot = path.join(root, "data");
    const literalSecretDir = `${root}/sec\\slash`;
    const literalBackupDir = `${root}/back\\`;
    writeFileSync(
      envPath,
      [
        'SESSION_SECRET=""',
        'SETUP_TOKEN=""',
        'REMINDERS_MCP_TOKEN=""',
        'READYZ_TOKEN=""',
        'VAPID_PUBLIC_KEY=""',
        "VAPID_PRIVATE_KEY=''",
        `SECRETS_DIR='${literalSecretDir}'`,
        `BACKUP_DIR='${literalBackupDir}'`,
        'DATABASE_PATH="/data/morrow.db"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const result = runInitEnv({ ENV_FILE: envPath, MORROW_DATA_DIR: dataRoot });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(literalSecretDir)).toBe(true);
    expect(existsSync(literalBackupDir)).toBe(true);
    expect(statSync(literalSecretDir).mode & 0o777).toBe(0o700);
    expect(statSync(literalBackupDir).mode & 0o777).toBe(0o700);
    expect(existsSync(`${root}/secslash`)).toBe(false);
    expect(existsSync(`${root}/back`)).toBe(false);
  });

  it("fails non-zero on a partial VAPID key pair without overwriting it", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    writeFileSync(
      envPath,
      'VAPID_PUBLIC_KEY="keep-me"\nVAPID_PRIVATE_KEY=""\n',
      { mode: 0o600 },
    );

    const result = runInitEnv({
      ENV_FILE: envPath,
      MORROW_DATA_DIR: path.join(root, "data"),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("VAPID key pair is incomplete");
    const envText = readFileSync(envPath, "utf8");
    expect(envText).toContain('VAPID_PUBLIC_KEY="keep-me"');
    expect(envText).toContain('VAPID_PRIVATE_KEY=""');
  });

  it("fails non-zero when VAPID keys are empty and node is unavailable", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    const dataRoot = path.join(root, "data");
    writeFileSync(
      envPath,
      [
        'SESSION_SECRET=""',
        'VAPID_PUBLIC_KEY=""',
        'VAPID_PRIVATE_KEY=""',
        'BACKUP_DIR="/data/backups"',
        'SECRETS_DIR="/data/secrets"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const pathWithoutNode = commandOnlyPath([
      "grep",
      "tail",
      "sed",
      "chmod",
      "cp",
      "install",
      "dirname",
      "openssl",
      "head",
      "od",
      "tr",
    ]);

    const result = runInitEnv({
      ENV_FILE: envPath,
      MORROW_DATA_DIR: dataRoot,
      PATH: pathWithoutNode,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("node is not installed");
    expect(result.stdout).not.toContain("Prepared host data dirs");
    expect(existsSync(path.join(dataRoot, "backups"))).toBe(true);
    expect(existsSync(path.join(dataRoot, "secrets"))).toBe(true);
    for (const name of readdirSync(dataRoot)) {
      expect(name).not.toContain('"');
    }
  });

  it("fails non-zero when node cannot generate VAPID keys", () => {
    const root = sandbox();
    const envPath = path.join(root, ".env");
    writeFileSync(
      envPath,
      'VAPID_PUBLIC_KEY=""\nVAPID_PRIVATE_KEY=""\n',
      { mode: 0o600 },
    );
    const binDir = commandOnlyPath([
      "grep",
      "tail",
      "sed",
      "chmod",
      "cp",
      "install",
      "dirname",
      "openssl",
      "head",
      "od",
      "tr",
    ]);
    writeFileSync(
      path.join(binDir, "node"),
      "#!/bin/sh\nexit 1\n",
      { mode: 0o755 },
    );

    const result = runInitEnv({
      ENV_FILE: envPath,
      MORROW_DATA_DIR: path.join(root, "data"),
      PATH: binDir,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not generate VAPID keys");
    const envText = readFileSync(envPath, "utf8");
    expect(envText).toContain('VAPID_PUBLIC_KEY=""');
    expect(envText).toContain('VAPID_PRIVATE_KEY=""');
  });
});

/*
 * deploy/healthcheck.sh coverage.
 *
 * The endpoint is pinned to /healthz on purpose: /healthz is a liveness
 * probe with no auth and no DB, while /readyz reports DB/schema/scheduler
 * readiness and is token-gated when READYZ_TOKEN is set. A healthcheck
 * that moved to /readyz would need that token and would fail liveness
 * checks for readiness reasons, so these tests assert /healthz exactly.
 *
 * Stub cases put a recording curl (or wget) first on PATH and check argv,
 * base-URL precedence, trailing-slash handling, and exit-code passthrough.
 * The wget cases use a PATH limited to the stub dir so no real curl is
 * visible and the script's wget fallback branch runs. The real-HTTP case
 * uses the host PATH unchanged, so the script picks its preferred tool
 * (curl when present, else wget, else the node fallback) against a local
 * ephemeral-port server.
 */
describe("deploy/healthcheck.sh", () => {
  function makeStub(binDir: string, name: "curl" | "wget"): string {
    const argvFile = path.join(binDir, `${name}.argv`);
    const stubPath = path.join(binDir, name);
    writeFileSync(
      stubPath,
      '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$STUB_ARGV_FILE"\nexit "${STUB_EXIT:-0}"\n',
    );
    chmodSync(stubPath, 0o755);
    return argvFile;
  }

  function runHealthcheck(options: {
    args?: string[];
    env?: Record<string, string | undefined>;
    pathValue: string;
    argvFile?: string;
    stubExit?: string;
  }) {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) clean[key] = value;
    }
    delete clean["APP_URL"];
    delete clean["STUB_ARGV_FILE"];
    delete clean["STUB_EXIT"];
    clean["PATH"] = options.pathValue;
    if (options.argvFile !== undefined) clean["STUB_ARGV_FILE"] = options.argvFile;
    if (options.stubExit !== undefined) clean["STUB_EXIT"] = options.stubExit;
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete clean[key];
      else clean[key] = value;
    }
    return spawnSync("/bin/sh", [HEALTHCHECK_SCRIPT, ...(options.args ?? [])], {
      cwd: REPO_ROOT,
      env: clean,
      encoding: "utf8",
    });
  }

  // Async variant for the real-HTTP case: spawnSync would block this
  // process's event loop, so the in-process test server could never reply.
  function runHealthcheckAsync(options: {
    args?: string[];
    env?: Record<string, string | undefined>;
    pathValue: string;
  }): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) clean[key] = value;
    }
    delete clean["APP_URL"];
    clean["PATH"] = options.pathValue;
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete clean[key];
      else clean[key] = value;
    }
    return new Promise((resolve, reject) => {
      const child = spawn(
        "/bin/sh",
        [HEALTHCHECK_SCRIPT, ...(options.args ?? [])],
        { cwd: REPO_ROOT, env: clean },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
  }

  function readArgv(argvFile: string): string[] {
    return readFileSync(argvFile, "utf8").split("\n").filter(Boolean);
  }

  function curlStubPath(): { binDir: string; argvFile: string; pathValue: string } {
    const binDir = sandbox();
    const argvFile = makeStub(binDir, "curl");
    const basePath = process.env["PATH"] ?? "/usr/bin:/bin";
    return { binDir, argvFile, pathValue: `${binDir}:${basePath}` };
  }

  it("curl branch: argv is exactly -fsS --max-time 5 <base>/healthz", () => {
    const { argvFile, pathValue } = curlStubPath();

    const result = runHealthcheck({
      args: ["http://example.test:3000"],
      pathValue,
      argvFile,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readArgv(argvFile)).toEqual([
      "-fsS",
      "--max-time",
      "5",
      "http://example.test:3000/healthz",
    ]);
  });

  it("curl branch: a trailing slash on the base is normalized", () => {
    const { argvFile, pathValue } = curlStubPath();

    const result = runHealthcheck({
      args: ["http://example.test:3000/"],
      pathValue,
      argvFile,
    });

    expect(result.status, result.stderr).toBe(0);
    const argv = readArgv(argvFile);
    expect(argv).toEqual([
      "-fsS",
      "--max-time",
      "5",
      "http://example.test:3000/healthz",
    ]);
    expect(argv[argv.length - 1]).not.toContain("//healthz");
  });

  it("curl branch: exit code passes through", () => {
    const { argvFile, pathValue } = curlStubPath();

    const result = runHealthcheck({
      args: ["http://example.test:3000"],
      pathValue,
      argvFile,
      stubExit: "7",
    });

    expect(result.status).toBe(7);
    expect(readArgv(argvFile)[readArgv(argvFile).length - 1]).toBe(
      "http://example.test:3000/healthz",
    );
  });

  it("precedence: argument beats APP_URL", () => {
    const { argvFile, pathValue } = curlStubPath();

    const result = runHealthcheck({
      args: ["http://arg.example"],
      env: { APP_URL: "http://env.example" },
      pathValue,
      argvFile,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readArgv(argvFile)).toContain("http://arg.example/healthz");
    expect(readArgv(argvFile)).not.toContain("http://env.example/healthz");
  });

  it("precedence: APP_URL beats the default base", () => {
    const { argvFile, pathValue } = curlStubPath();

    const result = runHealthcheck({
      env: { APP_URL: "http://env.example:9000" },
      pathValue,
      argvFile,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readArgv(argvFile)).toContain("http://env.example:9000/healthz");
  });

  it("precedence: default base is http://127.0.0.1:3000", () => {
    const { argvFile, pathValue } = curlStubPath();

    const result = runHealthcheck({ pathValue, argvFile });

    expect(result.status, result.stderr).toBe(0);
    expect(readArgv(argvFile)).toEqual([
      "-fsS",
      "--max-time",
      "5",
      "http://127.0.0.1:3000/healthz",
    ]);
  });

  it("wget fallback branch: argv is exactly -qO- --timeout=5 <base>/healthz", () => {
    const binDir = sandbox();
    const argvFile = makeStub(binDir, "wget");

    const result = runHealthcheck({
      args: ["http://example.test:3000/"],
      pathValue: binDir,
      argvFile,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readArgv(argvFile)).toEqual([
      "-qO-",
      "--timeout=5",
      "http://example.test:3000/healthz",
    ]);
  });

  it("wget fallback branch: exit code passes through", () => {
    const binDir = sandbox();
    const argvFile = makeStub(binDir, "wget");

    const result = runHealthcheck({
      args: ["http://example.test:3000"],
      pathValue: binDir,
      argvFile,
      stubExit: "3",
    });

    expect(result.status).toBe(3);
  });

  it("real local HTTP: 200 exits 0, 500 and a closed port exit non-zero", async () => {
    let statusCode = 200;
    const server = createServer((_req, res) => {
      res.writeHead(statusCode, { "content-type": "text/plain" });
      res.end(statusCode === 200 ? "ok\n" : "error\n");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    expect(address).not.toBeNull();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    expect(port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${port}`;

    try {
      const ok = await runHealthcheckAsync({
        args: [base],
        pathValue: process.env["PATH"] ?? "/usr/bin:/bin",
      });
      expect(ok.status, ok.stderr).toBe(0);

      statusCode = 500;
      const serverError = await runHealthcheckAsync({
        args: [base],
        pathValue: process.env["PATH"] ?? "/usr/bin:/bin",
      });
      expect(serverError.status).not.toBe(0);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    const closed = await runHealthcheckAsync({
      args: [base],
      pathValue: process.env["PATH"] ?? "/usr/bin:/bin",
    });
    expect(closed.status).not.toBe(0);
  });

  it("node fallback branch: node-only PATH exits 0 on 200 and non-zero on 500", async () => {
    // PATH holds ONLY a node symlink (no curl, no wget), matching the
    // stub-dir pattern above: healthcheck.sh needs no external coreutils
    // on this branch (command -v is a shell builtin and the fetch is
    // inline node), and it is spawned via an absolute /bin/sh.
    const binDir = sandbox();
    symlinkSync(process.execPath, path.join(binDir, "node"));

    let statusCode = 200;
    const server = createServer((_req, res) => {
      res.writeHead(statusCode, { "content-type": "text/plain" });
      res.end(statusCode === 200 ? "ok\n" : "error\n");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    expect(address).not.toBeNull();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    expect(port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${port}`;

    try {
      const ok = await runHealthcheckAsync({
        args: [base],
        pathValue: binDir,
      });
      expect(ok.status, ok.stderr).toBe(0);

      statusCode = 500;
      const serverError = await runHealthcheckAsync({
        args: [base],
        pathValue: binDir,
      });
      expect(serverError.status).not.toBe(0);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("compose.yaml healthcheck pins http://127.0.0.1:3000/healthz", () => {
    // Static pin alongside the /healthz script tests above: the compose
    // healthcheck must probe the same liveness endpoint on the app port.
    const compose = readFileSync(path.join(REPO_ROOT, "compose.yaml"), "utf8");
    expect(compose).toContain("127.0.0.1:3000/healthz");
  });
});

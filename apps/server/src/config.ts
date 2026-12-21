/**
 * Server runtime config (env-driven, §8 + §10).
 *
 * Secrets are read from files under SECRETS_DIR (0600) when present,
 * falling back to env vars for local dev. Never log resolved secrets.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export interface ReadSecretOptions {
  secretsDir?: string;
  /** Refuse a file inside this directory (e.g. BACKUP_DIR). */
  disallowInsideDir?: string;
  /** Additional env names, tried after `envKey` (or before it with preferEnv). */
  extraEnvKeys?: string[];
  /**
   * Some callers need the opposite precedence from the file-first default
   * (env wins over the 0600 file) so a rotating deployment cannot serve two
   * different values to the app and a peer process. Prefer the file unless the
   * caller has a concrete rotation reason.
   */
  preferEnv?: boolean;
}

/**
 * Trim the ends of a path-shaped env/option value; blank (or whitespace-only)
 * counts as unset. Internal spaces are preserved, so `" :memory: "` and
 * `"/tmp/a b/morrow.db"` survive (ends only).
 */
export function trimmedPathValue(
  value: string | undefined | null,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Canonical form for directory-overlap comparisons: resolve the nearest
 * existing ancestor with `realpathSync` (so symlinks in existing components
 * are followed), then append the not-yet-existing remainder lexically.
 * Falls back to `path.resolve` when no ancestor exists.
 */
export function canonicalizePathForComparison(input: string): string {
  const resolved = path.resolve(input);
  let current = resolved;
  const remainder: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      if (remainder.length === 0) return real;
      remainder.reverse();
      return path.join(real, ...remainder);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      remainder.push(path.basename(current));
      current = parent;
    }
  }
}

function secretDir(options: ReadSecretOptions = {}): string {
  // Production image contract: /data (Dockerfile.app ENV is the single
  // source; this fallback matches compose.yaml even if ENV is stripped).
  // Bare-metal dev/tests set SECRETS_DIR explicitly (.env.example, e2e, tests).
  // Blank/whitespace-only values count as unset at every level.
  return (
    trimmedPathValue(options.secretsDir) ??
    trimmedPathValue(process.env["SECRETS_DIR"]) ??
    "/data/secrets"
  );
}

function readFileSecret(dir: string, name: string): string | null {
  try {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (!st.isFile()) return null;
    // Warn (not fail) when permissions are wider than 0600.
    // init-env.sh creates 0600 files; operators should preserve that.
    // eslint-disable-next-line no-bitwise
    if ((st.mode & 0o177) !== 0) {
      process.stderr.write(
        `[config] warning: secret file ${p} has mode ${(
          st.mode & 0o777
        ).toString(8)}; expected 0600\n`,
      );
    }
    return fs.readFileSync(p, "utf8").trim() || null;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

function envSecret(keys: string[]): string | null {
  for (const key of keys) {
    const value = process.env[key];
    if (value && value.trim() !== "") return value.trim();
  }
  return null;
}

/**
 * Single secret reader for every module. File-first is the documented default
 * (`SECRETS_DIR/<name>` with a 0600 warning, then env); a caller that sets
 * `preferEnv` deliberately inverts that for rotation-sensitive deployments.
 */
export function readSecret(
  envKey: string,
  fileName: string,
  options: ReadSecretOptions = {},
): string | null {
  const dir = secretDir(options);
  const envKeys = [envKey, ...(options.extraEnvKeys ?? [])];
  const file = path.join(dir, fileName);
  if (options.disallowInsideDir) {
    // Canonicalize both sides (nearest-existing-ancestor realpath) so a
    // symlinked secrets or backup directory cannot slip past the check.
    const resolvedFile = canonicalizePathForComparison(file);
    const resolvedDir = canonicalizePathForComparison(
      options.disallowInsideDir,
    );
    if (
      resolvedFile === resolvedDir ||
      resolvedFile.startsWith(`${resolvedDir}${path.sep}`)
    ) {
      throw new Error(
        `refusing to load ${fileName} from inside ${options.disallowInsideDir} (keep secrets outside that directory)`,
      );
    }
  }
  if (options.preferEnv) {
    const fromEnv = envSecret(envKeys);
    if (fromEnv) return fromEnv;
    return readFileSecret(dir, fileName);
  }
  const fromFile = readFileSecret(dir, fileName);
  if (fromFile) return fromFile;
  return envSecret(envKeys);
}

function parsePort(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 65535) {
    throw new Error(`invalid PORT: ${v}`);
  }
  return n;
}

export type CookieSecureMode = "auto" | "always" | "never";

export interface ServerConfig {
  host: string;
  port: number;
  databasePath: string;
  secretsDir: string;
  /** Exact Caddy CIDR(s), e.g. "10.89.0.0/24" or "10.89.0.2/32,10.89.0.3/32". Never true/*. */
  trustProxy: string | string[] | undefined;
  appUrl: string;
  /** Resolved COOKIE_SECURE mode (auto/always/never). */
  cookieSecureMode: CookieSecureMode;
  /**
   * APP_URL-scheme default (and `always`/`never` override) used for startup
   * diagnostics and request context without transport fields. Actual
   * per-request cookie selection is `sessionCookieSecureForRequest` in
   * auth.ts, which in `auto` also accepts plain-HTTP LAN/subnet requests
   * while APP_URL is an HTTPS origin.
   */
  isSecureCookies: boolean;
  /**
   * token: setup requires SETUP_TOKEN (fail-closed default; the shipped
   * `.env.example` and `deploy/init-env.sh` already work this way).
   * open: explicit trusted-LAN/VPN opt-in; the first visitor claims the owner
   * account. Never selected implicitly.
   */
  setupMode: "open" | "token";
  setupToken: string | null;
  setupTokenFile: string;
  vapidPublicKey: string | null;
  readyzToken: string | null;
  sessionIdleSeconds: number;
  sessionAbsoluteSeconds: number;
  stepUpSeconds: number;
  nodeEnv: string;
}

let cached: ServerConfig | null = null;

/** Load + validate config. Throws on invalid TRUST_PROXY / PORT. */
export function loadConfig(): ServerConfig {
  if (cached) return cached;
  const secretsDir =
    trimmedPathValue(process.env["SECRETS_DIR"]) ?? "/data/secrets";
  const host = process.env["HOST"] ?? "0.0.0.0";
  const port = parsePort(process.env["PORT"], 3000);
  const nodeEnv = process.env["NODE_ENV"] ?? "development";
  const appUrl = process.env["APP_URL"] ?? `http://localhost:${port}`;

  // trustProxy: exact CIDR/IP only. Comma-separated list allowed.
  // Empty = do not trust any proxy (direct LAN/dev).
  const rawProxy = (process.env["TRUST_PROXY"] ?? "").trim();
  let trustProxy: string | string[] | undefined;
  if (rawProxy !== "") {
    if (rawProxy === "true" || rawProxy === "*") {
      throw new Error(
        "refusing to start: TRUST_PROXY must be exact Caddy CIDR(s), never true/*",
      );
    }
    const parts = rawProxy
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      throw new Error("refusing to start: TRUST_PROXY has no entries");
    }
    for (const p of parts) {
      const [address, prefixRaw] = p.split("/");
      const family = net.isIP(address ?? "");
      if (family === 0) {
        throw new Error(`invalid TRUST_PROXY entry: ${p}`);
      }
      const max = family === 4 ? 32 : 128;
      const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
        throw new Error(`invalid TRUST_PROXY prefix: ${p}`);
      }
      if (prefix === 0) {
        throw new Error(
          "refusing to start: TRUST_PROXY must not trust every address (/0)",
        );
      }
    }
    trustProxy = parts.length === 1 ? parts[0] : parts;
  }

  // Fail closed: a missing SETUP_MODE is token mode, never an implicit open
  // first-run claim. Deployments that want LAN first-run must say so.
  const rawSetupMode = (process.env["SETUP_MODE"] ?? "token")
    .trim()
    .toLowerCase();
  if (rawSetupMode !== "open" && rawSetupMode !== "token") {
    throw new Error(`invalid SETUP_MODE: ${rawSetupMode} (use open or token)`);
  }
  const setupMode: "open" | "token" = rawSetupMode;

  const setupToken =
    readSecret("SETUP_TOKEN", "setup_token", { secretsDir }) ?? null;
  if (setupMode === "token" && !setupToken) {
    throw new Error(
      "SETUP_MODE=token requires SETUP_TOKEN in .env or SECRETS_DIR/setup_token",
    );
  }
  const vapidPublicKey =
    readSecret("VAPID_PUBLIC_KEY", "vapid_public_key", { secretsDir }) ?? null;
  const readyzToken =
    readSecret("READYZ_TOKEN", "readyz_token", { secretsDir }) ?? null;
  // Cookie hardening is explicit and decoupled from NODE_ENV: Docker images
  // run NODE_ENV=production, but a plain-HTTP LAN/subnet deployment needs a
  // non-Secure, unprefixed cookie or browsers silently drop it. `auto` uses
  // the request transport at runtime (canonical https APP_URL host / HTTPS
  // requests stay Secure, plain-HTTP LAN/subnet IPs get the plain cookie);
  // this APP_URL-scheme value is the default/diagnostic baseline and
  // `always`/`never` override it.
  const rawCookieSecure = (process.env["COOKIE_SECURE"] ?? "")
    .trim()
    .toLowerCase();
  let cookieSecureMode: CookieSecureMode;
  if (rawCookieSecure === "" || rawCookieSecure === "auto") {
    cookieSecureMode = "auto";
  } else if (rawCookieSecure === "always") {
    cookieSecureMode = "always";
  } else if (rawCookieSecure === "never") {
    cookieSecureMode = "never";
  } else {
    throw new Error(
      `invalid COOKIE_SECURE: ${rawCookieSecure} (use auto, always, or never)`,
    );
  }
  const isSecureCookies =
    cookieSecureMode === "always"
      ? true
      : cookieSecureMode === "never"
        ? false
        : appUrl.startsWith("https://");

  cached = {
    host,
    port,
    // Matches Dockerfile.app ENV + compose.yaml (/data volume). Bare-metal
    // dev/tests override DATABASE_PATH explicitly; see .env.example/e2e.sh.
    databasePath:
      trimmedPathValue(process.env["DATABASE_PATH"]) ?? "/data/morrow.db",
    secretsDir,
    trustProxy,
    appUrl,
    cookieSecureMode,
    isSecureCookies,
    setupMode,
    setupToken,
    setupTokenFile: path.join(secretsDir, "setup_token"),
    vapidPublicKey,
    readyzToken,
    sessionIdleSeconds: 7 * 24 * 3600,
    sessionAbsoluteSeconds: 30 * 24 * 3600,
    stepUpSeconds: 10 * 60,
    nodeEnv,
  };
  return cached;
}

/**
 * D1 boot-warning predicate: `DATABASE_PATH` is unset-or-blank, the resolved
 * database path is not the legacy `<cwd>/data/morrow.db`, and that legacy
 * file exists (non-empty, as judged by the caller). Pure and unit-testable;
 * argument shapes: `(env, resolved, cwd, legacyExists)` is the full form,
 * `(env, resolved, legacyExists)` uses `process.cwd()` for the legacy path.
 * `env` may be a process-env-like record or the raw `DATABASE_PATH` string.
 */
export function legacyDataPathConflict(
  env: NodeJS.ProcessEnv | string | undefined,
  resolvedDatabasePath: string,
  cwdOrLegacyExists?: string | boolean,
  legacyExistsFlag?: boolean,
): boolean {
  const raw =
    typeof env === "string" ? env : env?.["DATABASE_PATH"];
  if (raw !== undefined && raw.trim() !== "") return false;
  const cwd =
    typeof cwdOrLegacyExists === "string"
      ? cwdOrLegacyExists
      : process.cwd();
  const legacyExists =
    typeof cwdOrLegacyExists === "boolean"
      ? cwdOrLegacyExists
      : (legacyExistsFlag ?? false);
  if (!legacyExists) return false;
  const legacyPath = path.resolve(cwd, "data", "morrow.db");
  const resolved =
    resolvedDatabasePath === ":memory:"
      ? resolvedDatabasePath
      : path.resolve(cwd, resolvedDatabasePath);
  return resolved !== legacyPath;
}

/**
 * Secrets twin of `legacyDataPathConflict`: `SECRETS_DIR` is unset-or-blank,
 * the resolved secrets directory is not the legacy `<cwd>/data/secrets`, and
 * that legacy directory exists (non-empty, as judged by the caller). Pure and
 * unit-testable; same argument shapes as the database predicate - `(env,
 * resolved, cwd, legacyExists)` is the full form, `(env, resolved,
 * legacyExists)` uses `process.cwd()` for the legacy path. `env` may be a
 * process-env-like record or the raw `SECRETS_DIR` string.
 */
export function legacySecretsDirConflict(
  env: NodeJS.ProcessEnv | string | undefined,
  resolvedSecretsDir: string,
  cwdOrLegacyExists?: string | boolean,
  legacyExistsFlag?: boolean,
): boolean {
  const raw =
    typeof env === "string" ? env : env?.["SECRETS_DIR"];
  if (raw !== undefined && raw.trim() !== "") return false;
  const cwd =
    typeof cwdOrLegacyExists === "string"
      ? cwdOrLegacyExists
      : process.cwd();
  const legacyExists =
    typeof cwdOrLegacyExists === "boolean"
      ? cwdOrLegacyExists
      : (legacyExistsFlag ?? false);
  if (!legacyExists) return false;
  const legacyPath = path.resolve(cwd, "data", "secrets");
  const resolved = path.resolve(cwd, resolvedSecretsDir);
  return resolved !== legacyPath;
}

/**
 * Warnings for a SITE_ADDRESS / APP_URL pair that cannot be the same origin.
 * Missets are not fatal (same-origin requests still work, and the manifest,
 * CalDAV hrefs, and Web Push click URLs are relative) but absolute links and
 * the default VAPID subject would point at the wrong URL.
 */
export function deploymentUrlWarnings(
  siteAddress: string | undefined,
  appUrl: string,
): string[] {
  const warnings: string[] = [];
  let app: URL;
  try {
    app = new URL(appUrl);
  } catch {
    return [`APP_URL is not a valid absolute URL: ${appUrl}`];
  }
  if (app.protocol !== "http:" && app.protocol !== "https:") {
    warnings.push(`APP_URL must use http:// or https:// (got ${appUrl}).`);
  }
  if (app.pathname !== "/" || app.search !== "" || app.hash !== "") {
    warnings.push(
      `APP_URL must be a bare origin without a path, query, or fragment (got ${appUrl}).`,
    );
  }
  if (appUrl.endsWith("/")) {
    warnings.push(`APP_URL should not end with a slash (got ${appUrl}).`);
  }

  const site = siteAddress?.trim();
  if (!site) {
    // Informational only: an https APP_URL with no bundled-Caddy site can be
    // correct (Tailscale Serve / external proxy), but TLS must terminate in
    // front of this process or browsers will fail on secure cookies/CSRF.
    if (app.protocol === "https:") {
      warnings.push(
        `APP_URL is https (${app.origin}) but SITE_ADDRESS is not set: TLS must terminate in front of the app (proxy) or browsers will fail (cookies/CSRF). Boot proceeds; verify a front proxy terminates TLS in front of this process.`,
      );
    }
    return warnings;
  }
  if (site.startsWith("/")) {
    warnings.push(
      `SITE_ADDRESS must be ":<port>", "http(s)://…", or a hostname (got ${site}).`,
    );
    return warnings;
  }

  // A bare :port is plain HTTP (except Caddy's TLS port); a hostname makes
  // Caddy use automatic HTTPS.
  let expectedScheme: "http:" | "https:" = site.startsWith(":")
    ? site === ":443"
      ? "https:"
      : "http:"
    : "https:";
  let siteHost: string | null = null;
  let siteHostname: string | null = null;
  let siteHasExplicitPort = false;
  if (!site.startsWith(":")) {
    try {
      const parsed = new URL(
        site.startsWith("http://") || site.startsWith("https://")
          ? site
          : `https://${site}`,
      );
      expectedScheme = parsed.protocol === "http:" ? "http:" : "https:";
      siteHost = parsed.host;
      siteHostname = parsed.hostname;
      siteHasExplicitPort = parsed.port !== "";
    } catch {
      warnings.push(`SITE_ADDRESS is not a valid host or URL: ${site}.`);
      return warnings;
    }
  }

  if (app.protocol !== expectedScheme) {
    warnings.push(
      `APP_URL uses ${app.protocol.slice(0, -1)} but SITE_ADDRESS=${site} serves ${expectedScheme.slice(0, -1)}. Set APP_URL to the exact browser origin.`,
    );
  }
  if (siteHost && siteHostname) {
    // A hostname SITE_ADDRESS (no explicit port) can be published on a
    // non-default host port by Compose port mapping; APP_URL names that
    // browser-visible port. Only warn on a real host mismatch, or when
    // SITE_ADDRESS itself pins a port and APP_URL disagrees.
    const hostMismatch = app.hostname !== siteHostname;
    const portMismatch = siteHasExplicitPort && app.host !== siteHost;
    if (hostMismatch || portMismatch) {
      warnings.push(
        `APP_URL host (${app.host}) does not match SITE_ADDRESS (${siteHost}). Absolute links and the default VAPID subject will point at the wrong host.`,
      );
    }
  }
  return warnings;
}

/**
 * Cookie-mode boot diagnostics. With `COOKIE_SECURE=auto` the APP_URL scheme
 * sets the default and per-request selection (auth.ts) keeps HTTPS requests
 * and the canonical HTTPS host on `__Host-`/Secure while allowing plain-HTTP
 * LAN/subnet IP requests to receive the non-Secure cookie; NODE_ENV is not
 * consulted. A `Secure` cookie is stored on an https origin and on `localhost`
 * (browsers treat it as a secure context), but not on a plain-HTTP LAN
 * address: emitting a `__Host-`/Secure cookie there makes sign-in silently
 * fail. Conversely, turning secure cookies off on an HTTPS origin weakens
 * session hardening, and running plain HTTP on a non-localhost origin exposes
 * credentials in cleartext (supported only for trusted LAN / VPN / Tailscale
 * subnet routes).
 */
export function sessionCookieWarnings(
  appUrl: string,
  isSecureCookies: boolean,
  cookieSecureMode?: CookieSecureMode,
): string[] {
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return [];
  }
  if (url.protocol === "https:") {
    if (cookieSecureMode === "never" || !isSecureCookies) {
      return [
        `COOKIE_SECURE=never disables Secure cookies on the HTTPS origin ${url.origin}. Session cookies will be sent without the Secure attribute (and the __Host- prefix), weakening HTTPS hardening. Use COOKIE_SECURE=auto or always for HTTPS origins.`,
      ];
    }
    return [];
  }
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
    return [];
  }
  if (isSecureCookies) {
    return [
      `APP_URL is ${url.origin} over plain HTTP while secure cookies are on. Browsers refuse to store the __Host- session cookie on a non-localhost origin, so sign-in will silently fail. Use an https origin or terminate TLS in front of the app.`,
    ];
  }
  return [
    `APP_URL is ${url.origin} over plain HTTP with secure cookies off: session cookies and credentials traverse the network in cleartext. This is intended only for a trusted LAN, VPN, or Tailscale subnet-routed deployment where TLS is not available; do not expose it to an untrusted network.`,
  ];
}

/**
 * True when APP_URL names an address that is not obviously local/private.
 * Used only to warn about an open first-run claim on a public address; it is
 * not an access control (a DNS name can resolve anywhere).
 */
export function isPublicOrigin(appUrl: string): boolean {
  let host: string;
  try {
    host = new URL(appUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return false;
  }
  if (/^127\./.test(host)) return false;
  if (/^10\./.test(host)) return false;
  if (/^192\.168\./.test(host)) return false;
  const rfc1918 = /^172\.(\d{1,3})\./.exec(host);
  if (rfc1918) {
    const second = Number(rfc1918[1]);
    if (second >= 16 && second <= 31) return false;
  }
  if (/^169\.254\./.test(host)) return false;
  const cgnat = /^100\.(\d{1,3})\./.exec(host);
  if (cgnat) {
    const second = Number(cgnat[1]);
    if (second >= 64 && second <= 127) return false;
  }
  if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return false; // IPv6 ULA
  if (/^fe80:/.test(host)) return false; // IPv6 link-local
  return true;
}

/** Test hook: reset memoized config (e.g. after changing env in tests). */
export function resetConfigCache(): void {
  cached = null;
}

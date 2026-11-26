/**
 * ntfy delivery (v0.2): a second notification channel for self-hosters who
 * prefer an HTTP pub/sub service over Web Push.
 *
 * Settings shape (`settings.ntfy`):
 *   { enabled: true, url: "https://ntfy.sh", topic: "morrow-…", priority: 4 }
 *
 * The optional bearer token is read from SECRETS_DIR/ntfy_token (0600) or
 * NTFY_TOKEN and is never stored in SQLite, settings responses, or backups.
 * HTTPS is required unless NTFY_ALLOW_HTTP=1 (for a trusted LAN instance).
 */
import http from "node:http";
import https from "node:https";
import { UrlGuardError, guardUrl, pinnedLookupFor, resolveGuardedUrl } from "./urlGuard.js";
import { readSecret } from "./config.js";
import type { BetterDb } from "@morrow/db";

export interface NtfyConfig {
  enabled: boolean;
  url: string;
  topic: string;
  priority: number;
}

export interface NtfyMessage {
  title: string;
  body: string;
  /** ntfy tag names, e.g. ["bell"]. */
  tags?: string[];
  priority?: number;
  url?: string;
}

export function readNtfyToken(): string | null {
  return readSecret("NTFY_TOKEN", "ntfy_token");
}

function parseSetting(value: string): unknown {
  try {
    const once: unknown = JSON.parse(value);
    return typeof once === "string" ? JSON.parse(once) : once;
  } catch {
    return value;
  }
}

export function readNtfyConfig(
  db: BetterDb,
  _userId?: string,
): NtfyConfig | null {
  let row: { value: string } | undefined;
  try {
    row = db
      .prepare(
        "SELECT value FROM settings WHERE key = 'ntfy' AND deleted_at IS NULL",
      )
      .get() as { value: string } | undefined;
  } catch {
    return null;
  }
  if (!row) return null;
  const parsed = parseSetting(row.value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value["enabled"] === false) return null;
  const url = typeof value["url"] === "string" ? value["url"].trim() : "";
  const topic = typeof value["topic"] === "string" ? value["topic"].trim() : "";
  if (!url || !topic) return null;
  const priorityRaw = Number(value["priority"] ?? 3);
  const priority =
    Number.isSafeInteger(priorityRaw) && priorityRaw >= 1 && priorityRaw <= 5
      ? priorityRaw
      : 3;
  return { enabled: true, url, topic, priority };
}

/**
 * ntfy is owner-configured and authenticated with `NTFY_TOKEN`, so the URL must
 * pass the same SSRF guard as provider base URLs: literal hosts are checked on
 * every read, and DNS is rechecked immediately before the request.
 */
function ntfyPolicy(): { allowHttp: boolean; allowPrivate: boolean } {
  return {
    allowHttp: process.env["NTFY_ALLOW_HTTP"] === "1",
    allowPrivate: process.env["NTFY_ALLOW_PRIVATE"] === "1",
  };
}

function ntfyUrl(config: NtfyConfig): URL {
  let base: URL;
  try {
    base = new URL(config.url);
  } catch {
    throw new Error("ntfy URL is invalid");
  }
  const { allowHttp, allowPrivate } = ntfyPolicy();
  try {
    guardUrl(base, { allowHttp, allowPrivate });
  } catch (err) {
    if (err instanceof UrlGuardError && err.code === "invalid_protocol") {
      throw new Error(
        "ntfy URL must be HTTPS (or set NTFY_ALLOW_HTTP=1)",
      );
    }
    if (err instanceof UrlGuardError && err.code === "private_address") {
      throw new Error(
        "ntfy URL points at a private host; set NTFY_ALLOW_PRIVATE=1 for a trusted LAN instance",
      );
    }
    throw err;
  }
  return new URL(
    `${base.origin}${base.pathname.replace(/\/$/, "")}/${encodeURIComponent(config.topic)}`,
  );
}

export async function sendNtfy(
  config: NtfyConfig,
  message: NtfyMessage,
  options: {
    timeoutMs?: number;
    /** Injected for the DNS-rebinding test. */
    resolveHost?: (host: string) => Promise<string[]>;
  } = {},
): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  let url: URL;
  let address: string;
  try {
    url = ntfyUrl(config);
    // Resolve and validate exactly once, then pin the socket lookup to that
    // answer. A rebinding DNS server cannot move the connection afterwards.
    const { allowPrivate } = ntfyPolicy();
    const target = await resolveGuardedUrl(url, {
      allowHttp: true,
      allowPrivate,
      ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
    });
    address = target.address;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "invalid ntfy URL" };
  }
  const headers: Record<string, string> = {
    Title: message.title.slice(0, 200),
    Priority: String(message.priority ?? config.priority),
    "Content-Type": "text/plain; charset=utf-8",
  };
  if (message.tags?.length) headers["Tags"] = message.tags.join(",");
  if (message.url) headers["Click"] = message.url;
  const token = readNtfyToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const body = message.body.slice(0, 4000);
  try {
    const statusCode = await postPinned(
      url,
      address,
      headers,
      body,
      timeoutMs,
    );
    if (statusCode < 200 || statusCode >= 300) {
      return {
        ok: false,
        statusCode,
        error: `ntfy responded ${statusCode}`,
      };
    }
    return { ok: true, statusCode };
  } catch (err) {
    const messageText =
      err instanceof Error && err.name === "AbortError"
        ? "ntfy request timed out"
        : err instanceof Error
          ? err.message
          : "ntfy request failed";
    return { ok: false, error: messageText };
  }
}

/** POST to the validated URL while the socket connects to the pinned IP. */
function postPinned(
  url: URL,
  address: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const secure = url.protocol === "https:";
    const transport = secure ? https : http;
    const request = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": String(Buffer.byteLength(body)),
        },
        lookup: pinnedLookupFor(address),
        ...(secure ? { servername: url.hostname } : {}),
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.setTimeout(timeoutMs, () => {
      const timeout = new Error("ntfy request timed out");
      timeout.name = "AbortError";
      request.destroy(timeout);
    });
    request.on("error", reject);
    request.end(body);
  });
}

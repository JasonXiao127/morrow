#!/usr/bin/env node
/**
 * Repeatable real-server CalDAV VTODO interoperability check:
 * Morrow <-> Radicale.
 *
 * Starts a throwaway, digest-pinned Radicale container on a random loopback
 * port with temp config/storage, plus (unless reused) a fresh isolated Morrow
 * server with a temp DB/secrets dir. It then exercises both CalDAV surfaces:
 *
 *   - discovery PROPFIND on Morrow and Radicale;
 *   - create an all-day VTODO (reminder, categories, priority) in Morrow,
 *     GET its ICS, PUT that exact representation into Radicale and verify
 *     Radicale preserves the fields;
 *   - create a timed TZID VTIMEZONE VTODO in Morrow, round-trip it through
 *     Radicale and verify TZID/VTIMEZONE/fields survive;
 *   - create a VTODO in Radicale, PUT its representation into Morrow and
 *     verify Morrow parses and reports it (including calendar-query);
 *   - ETag conditional updates (stale If-Match -> 412, current -> 2xx, no
 *     mutation on stale) on both servers;
 *   - calendar-query REPORT on both servers;
 *   - DELETE with If-Match and subsequent GET 404.
 *
 * This is repeatable protocol coverage, not a physical-client replacement.
 * Keep the manual Thunderbird / DAVx5 + Tasks.org checks in
 * docs/CALDAV-INTEROP.md for the release gate.
 *
 * Usage:
 *   pnpm build
 *   node scripts/caldav-radicale-interop.mjs
 *
 * Reuse a running disposable test instance instead of spawning Morrow:
 *   MORROW_URL=http://127.0.0.1:4591 \
 *   MORROW_CALDAV_TOKEN=<kind=caldav token> \
 *   node scripts/caldav-radicale-interop.mjs
 *
 * MORROW_URL must be an http(s) origin only: no path, query string, fragment,
 * or embedded credentials (a trailing slash is normalized away).
 *
 * The isolated Morrow child process receives an explicit minimal allowlisted
 * environment (no inherited VAPID/HERMES/PUSH/EMAIL/OPENAI/ACTIVITY/backup or
 * other live secrets/config); see buildIsolatedServerEnv.
 *
 * Prerequisites: Node 22+, Docker with a running daemon, and `pnpm build`
 * when starting the isolated Morrow server (apps/server/dist/index.js).
 * The script never uses docker compose, never reads .env, never touches
 * ./data, and removes its throwaway container, process, and temp dirs in a
 * finally hook. The token is sent only in a Basic authorization header and
 * is never printed.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_ENTRY = path.join(ROOT, "apps", "server", "dist", "index.js");

// Official Radicale image (Kozea publishes it as kozea/radicale; there is no
// radicale/radicale Docker Hub repository). Tag kept for readability, digest
// pinned so CI always resolves the same multi-arch index.
const RADICALE_IMAGE =
  "kozea/radicale:3.9.3@sha256:93f3677e53cab716562b33fa377457ffc994f684ef7df3764ec391bc51b42797";

const RADICALE_USER = "morrow";
const RADICALE_PASSWORD = "interop-secret"; // auth type=none accepts any credentials
const RADICALE_HOME = "/morrow/";
const RADICALE_COLLECTION = `${RADICALE_HOME}caldav-interop/`;
const MORROW_COLLECTION = "/caldav/calendars/inbox/";

const MORROW_PASSWORD = "morrow-caldav-interop-password-123";
const MORROW_TIMEZONE = "UTC";
const REQUEST_TIMEOUT_MS = 15_000;

const USAGE = `Morrow <-> Radicale CalDAV VTODO interoperability check

Usage:
  node scripts/caldav-radicale-interop.mjs
  node scripts/caldav-radicale-interop.mjs --help

Environment:
  MORROW_URL            Reuse a running disposable Morrow instance (must be
  MORROW_CALDAV_TOKEN   paired with a kind=caldav token). If neither is set,
                        a fresh isolated Morrow server is spawned on a random
                        loopback port with temp DB/secrets dirs.
                        MORROW_URL must be an http(s) origin only (no path,
                        query, or fragment); a trailing slash is normalized.

What it does:
  - Pulls/uses the digest-pinned official Radicale image:
      ${RADICALE_IMAGE}
  - Starts Radicale in a uniquely named throwaway container bound to a random
    127.0.0.1 port with temporary config/storage, then waits for readiness.
  - Without MORROW_URL/MORROW_CALDAV_TOKEN: checks apps/server/dist/index.js
    exists, starts a fresh isolated Morrow server (MCP_ENABLED=false, loopback
    port, temp dirs, minimal allowlisted child env), sets up the owner via
    HTTP, and mints a CalDAV token.
  - Exercises discovery PROPFIND, all-day and timed VTODO PUT/GET across both
    servers, Radicale-origin VTODO -> Morrow parsing/reporting, ETag
    conditional updates (stale 412 + no mutation), calendar-query REPORT, and
    DELETE/404 cleanup on both servers.
  - Prints PASS/FAIL per named check and exits non-zero on any failure. Cleans
    up the container, spawned server, and temp dirs in a finally hook, with
    retries/warnings and signal-safe re-entrancy guards.

Prerequisites:
  - Docker CLI with a running daemon (used only for the Radicale container).
  - Node 22+
  - For the isolated Morrow server: run "pnpm build" first so
    apps/server/dist/index.js exists.
  - Reusing MORROW_URL writes and deletes uniquely named tasks in its Inbox;
    use only a disposable/test instance.

This proves repeatable real-CalDAV-server interoperability. Physical-client
checks (Thunderbird, DAVx5 + Tasks.org) remain manual in docs/CALDAV-INTEROP.md.
`;

let pass = 0;
let fail = 0;

function check(name, condition, detail = "") {
  if (condition) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function info(message) {
  console.log(`INFO ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeResult(result) {
  const text = `${result.stderr ?? ""}\n${result.stdout ?? ""}\n${result.error?.message ?? ""}`.trim();
  return text.slice(0, 1200) || `exit ${result.status}`;
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    timeout: options.timeoutMs ?? 30_000,
  });
  return {
    status: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function docker(args, options = {}) {
  return runCommand("docker", args, options);
}

async function getFreePort(avoid = new Set()) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });
    if (Number.isInteger(port) && port > 0 && !avoid.has(port)) {
      avoid.add(port);
      return port;
    }
  }
  throw new Error("could not allocate a fresh loopback port");
}

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

/**
 * Reuse URL must be a bare http(s) origin: a path would be silently joined
 * with CalDAV paths (or point at a reverse-proxy prefix), and query/fragment
 * or userinfo are never expected. A single trailing slash is normalized away.
 */
function validateMorrowUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("URL is malformed");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("URL must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URL must not contain embedded credentials");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error("URL must not include a path; pass the origin only");
  }
  if (parsed.search) {
    throw new Error("URL must not include a query string");
  }
  if (parsed.hash) {
    throw new Error("URL must not include a fragment");
  }
  return parsed.origin;
}

/**
 * Match `<propName><href>...</href></propName>` with optional XML prefixes and
 * either exact expected href or any non-empty href when expectedHref is null.
 */
function xmlPropHasHref(body, propName, expectedHref = null) {
  const escaped = propName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${escaped}\\b[^>]*>\\s*<(?:[A-Za-z0-9_-]+:)?href\\b[^>]*>([^<]*)</(?:[A-Za-z0-9_-]+:)?href>\\s*</(?:[A-Za-z0-9_-]+:)?${escaped}>`,
    "i",
  );
  const match = pattern.exec(body);
  if (!match) return false;
  const href = (match[1] ?? "").trim();
  if (!href) return false;
  return expectedHref === null ? true : href === expectedHref;
}

/**
 * Require the href-bearing property and an HTTP 200 propstat in the same
 * `<propstat>` block (not merely somewhere else in the multistatus body).
 */
function propstatHasHrefProp(body, propName, expectedHref = null) {
  const propstatPattern =
    /<(?:[A-Za-z0-9_-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?propstat>/gi;
  for (const match of body.matchAll(propstatPattern)) {
    const block = match[1] ?? "";
    if (
      xmlPropHasHref(block, propName, expectedHref) &&
      /HTTP\/1\.1\s+200\s+OK/i.test(block)
    ) {
      return true;
    }
  }
  return false;
}

async function httpRequest(
  baseUrl,
  method,
  requestPath,
  { auth, body, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
  const requestHeaders = { ...headers };
  if (auth) requestHeaders.authorization = auth;
  if (
    body !== undefined &&
    !Object.keys(requestHeaders).some((key) => key.toLowerCase() === "content-type")
  ) {
    requestHeaders["content-type"] = "text/calendar; charset=utf-8";
  }
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : body,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text,
    etag: response.headers.get("etag") ?? "",
    location: response.headers.get("location") ?? "",
  };
}

// ---------------------------------------------------------------------------
// ICS helpers (small, dependency-free; enough for assertions on VTODO fields)
// ---------------------------------------------------------------------------

function escapeIcsText(value) {
  return String(value)
    .replaceAll("\\", "\\\\")
    .replaceAll("\r\n", "\n")
    .replaceAll("\n", "\\n")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,");
}

function unescapeIcsText(value) {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = value[i + 1];
    if (next === undefined) {
      out += "\\";
      continue;
    }
    i += 1;
    if (next === "n" || next === "N") out += "\n";
    else if (next === ",") out += ",";
    else if (next === ";") out += ";";
    else if (next === "\\") out += "\\";
    else out += `\\${next}`;
  }
  return out;
}

function splitEscaped(value, separator) {
  const out = [];
  let current = "";
  let escaped = false;
  for (const char of value) {
    if (escaped) {
      current += `\\${char}`;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === separator) {
      out.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (escaped) current += "\\";
  out.push(current);
  return out;
}

function unfoldIcs(text) {
  const raw = String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const lines = [];
  for (const line of raw) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (lines.length > 0 && lines[lines.length - 1] !== "") {
        lines[lines.length - 1] += line.slice(1);
      } else {
        lines.push(line.slice(1));
      }
    } else {
      lines.push(line);
    }
  }
  return lines;
}

function parseParams(raw) {
  const params = {};
  for (const part of raw.split(";")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    params[part.slice(0, eq).trim().toUpperCase()] = value;
  }
  return params;
}

function parseDueValue(params, value) {
  const raw = value.trim();
  if ((params.VALUE ?? "").toUpperCase() === "DATE" || /^\d{8}$/.test(raw)) {
    return { kind: "date", value: raw };
  }
  if (params.TZID) return { kind: "tzid", tzid: params.TZID, value: raw };
  if (/Z$/i.test(raw)) return { kind: "utc", value: raw.toUpperCase() };
  return { kind: "floating", value: raw };
}

function parseIcsVtodo(text) {
  const lines = unfoldIcs(text);
  const stack = [];
  const result = {
    hasVtimezone: false,
    timezones: [],
    uid: null,
    summary: null,
    description: null,
    due: null,
    status: null,
    priority: null,
    sequence: null,
    categories: [],
    alarms: [],
  };
  let inVtodo = false;
  let inAlarm = false;
  let inVtimezone = false;
  let currentTimezone = null;
  let currentObservance = null;

  for (const line of lines) {
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const [nameRaw, ...paramParts] = head.split(";");
    const name = (nameRaw ?? "").toUpperCase();
    const params = parseParams(paramParts.join(";"));

    if (name === "BEGIN") {
      const component = value.trim().toUpperCase();
      stack.push(component);
      if (component === "VTIMEZONE") {
        inVtimezone = true;
        currentTimezone = { tzid: null, observances: [] };
        result.timezones.push(currentTimezone);
      } else if (
        inVtimezone &&
        (component === "STANDARD" || component === "DAYLIGHT")
      ) {
        currentObservance = {
          type: component,
          dtstart: null,
          tzoffsetfrom: null,
          tzoffsetto: null,
        };
        currentTimezone?.observances.push(currentObservance);
      } else if (component === "VTODO") {
        inVtodo = true;
      } else if (component === "VALARM" && inVtodo) {
        inAlarm = true;
      }
      continue;
    }
    if (name === "END") {
      const component = value.trim().toUpperCase();
      if (component === "VTIMEZONE") {
        inVtimezone = false;
        currentTimezone = null;
        currentObservance = null;
      } else if (
        inVtimezone &&
        (component === "STANDARD" || component === "DAYLIGHT")
      ) {
        currentObservance = null;
      } else if (component === "VALARM" && inAlarm) inAlarm = false;
      else if (component === "VTODO") inVtodo = false;
      const index = stack.lastIndexOf(component);
      if (index >= 0) stack.length = index;
      continue;
    }
    if (inVtimezone) {
      if (currentObservance) {
        if (name === "DTSTART") {
          currentObservance.dtstart = value.trim().toUpperCase();
        } else if (name === "TZOFFSETFROM") {
          currentObservance.tzoffsetfrom = value.trim().toUpperCase();
        } else if (name === "TZOFFSETTO") {
          currentObservance.tzoffsetto = value.trim().toUpperCase();
        }
      } else if (currentTimezone && name === "TZID") {
        currentTimezone.tzid = value.trim();
      }
      continue;
    }
    if (!inVtodo) continue;
    if (inAlarm) {
      if (name === "TRIGGER") result.alarms.push(value.trim());
      continue;
    }
    if (name === "UID") result.uid = unescapeIcsText(value).trim();
    else if (name === "SUMMARY") result.summary = unescapeIcsText(value).trim();
    else if (name === "DESCRIPTION") {
      result.description = unescapeIcsText(value).trim();
    } else if (name === "DUE") {
      result.due = parseDueValue(params, value);
    } else if (name === "STATUS") {
      result.status = value.trim().toUpperCase();
    } else if (name === "PRIORITY") {
      result.priority = value.trim();
    } else if (name === "SEQUENCE") {
      result.sequence = value.trim();
    } else if (name === "CATEGORIES") {
      for (const entry of splitEscaped(value, ",")) {
        const category = unescapeIcsText(entry).trim();
        if (category !== "") result.categories.push(category);
      }
    }
  }
  result.hasVtimezone = result.timezones.length > 0;
  result.categories.sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" }),
  );
  return result;
}

function validUtcOffset(offset) {
  const match = /^([+-])(\d{2})(\d{2})$/.exec(String(offset ?? "").trim());
  if (!match) return false;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (minutes > 59) return false;
  return hours <= 23;
}

function parseZoneDateTime(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/i.exec(
    String(value ?? "").trim(),
  );
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const hour = Number.parseInt(match[4], 10);
  const minute = Number.parseInt(match[5], 10);
  const second = Number.parseInt(match[6], 10);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: date.getUTCDay(),
    ms: date.getTime(),
  };
}

function zoneIsValid(zone) {
  if (!zone || typeof zone.tzid !== "string" || zone.tzid.trim() === "") {
    return false;
  }
  if (!Array.isArray(zone.observances) || zone.observances.length === 0) {
    return false;
  }
  return zone.observances.every(
    (observance) =>
      (observance.type === "STANDARD" || observance.type === "DAYLIGHT") &&
      parseZoneDateTime(observance.dtstart) !== null &&
      validUtcOffset(observance.tzoffsetfrom) &&
      validUtcOffset(observance.tzoffsetto),
  );
}

/**
 * Europe/Berlin semantics: standard offset +0100, summer daylight +0200.
 * Transitions start last Sunday in March at 02:00 local standard and end
 * last Sunday in October at 03:00 local daylight, alternating in order.
 */
function europeBerlinZoneIsValid(zone) {
  if (!zone || zone.tzid !== "Europe/Berlin" || !zoneIsValid(zone)) {
    return false;
  }
  const entries = [];
  for (const observance of zone.observances) {
    const dt = parseZoneDateTime(observance.dtstart);
    if (!dt) return false;
    entries.push({ observance, dt });
  }
  // Radicale may reorder STANDARD/DAYLIGHT components when storing, so
  // evaluate transitions in chronological order rather than file order.
  entries.sort((a, b) => a.dt.ms - b.dt.ms);
  let previousMs = -Infinity;
  let sawStandard = false;
  let sawDaylight = false;
  let sawAnchor = false;
  let sawDueYear = false;
  let inDaylight = false;
  for (const { observance, dt } of entries) {
    if (dt.ms <= previousMs) return false;
    previousMs = dt.ms;
    if (dt.year === 2031) sawDueYear = true;

    if (observance.type === "STANDARD") {
      sawStandard = true;
      if (observance.tzoffsetto !== "+0100") return false;
      if (observance.tzoffsetfrom === "+0200") {
        if (
          dt.month !== 10 ||
          dt.day < 25 ||
          dt.weekday !== 0 ||
          dt.hour !== 3 ||
          dt.minute !== 0 ||
          dt.second !== 0
        ) {
          return false;
        }
        if (!inDaylight) return false;
        inDaylight = false;
      } else if (observance.tzoffsetfrom === "+0100") {
        // Initial winter anchor before any transition.
        if (
          dt.month !== 1 ||
          dt.day !== 1 ||
          dt.hour !== 0 ||
          dt.minute !== 0 ||
          dt.second !== 0 ||
          inDaylight ||
          sawAnchor ||
          entries[0]?.dt.ms !== dt.ms
        ) {
          return false;
        }
        sawAnchor = true;
      } else {
        return false;
      }
    } else if (observance.type === "DAYLIGHT") {
      sawDaylight = true;
      if (
        observance.tzoffsetfrom !== "+0100" ||
        observance.tzoffsetto !== "+0200"
      ) {
        return false;
      }
      if (
        dt.month !== 3 ||
        dt.day < 25 ||
        dt.weekday !== 0 ||
        dt.hour !== 2 ||
        dt.minute !== 0 ||
        dt.second !== 0 ||
        inDaylight
      ) {
        return false;
      }
      inDaylight = true;
    } else {
      return false;
    }
  }
  return sawStandard && sawDaylight && sawAnchor && sawDueYear && !inDaylight;
}

function compactUtcToMs(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(
    value.trim(),
  );
  if (!match) return Number.NaN;
  const [, y, mo, d, h, mi, s] = match;
  return Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  );
}

function zonedWallToMs(tzid, wall) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/i.exec(
    wall.trim(),
  );
  if (!match) return Number.NaN;
  const [, y, mo, d, h, mi, s] = match;
  const target = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  );
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const wallAt = (instantMs) => {
      const parts = Object.fromEntries(
        formatter
          .formatToParts(new Date(instantMs))
          .map((part) => [part.type, part.value]),
      );
      return Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour),
        Number(parts.minute),
        Number(parts.second),
      );
    };
    let candidate = target;
    for (let i = 0; i < 2; i += 1) {
      const offset = wallAt(candidate) - candidate;
      candidate = target - offset;
    }
    return candidate;
  } catch {
    return Number.NaN;
  }
}

function dueMatches(actual, expected) {
  if (!actual) return false;
  if (expected.kind === "instant") {
    const target = compactUtcToMs(expected.value);
    if (actual.kind === "utc") return compactUtcToMs(actual.value) === target;
    if (actual.kind === "tzid") {
      return zonedWallToMs(actual.tzid, actual.value) === target;
    }
    if (actual.kind === "floating") {
      return compactUtcToMs(`${actual.value}Z`) === target;
    }
    return false;
  }
  if (actual.kind !== expected.kind) return false;
  if (actual.value !== expected.value) return false;
  if (expected.kind === "tzid" && actual.tzid !== expected.tzid) return false;
  return true;
}

function describeDue(expected) {
  if (expected.kind === "date") return `DATE ${expected.value}`;
  if (expected.kind === "tzid") {
    return `TZID=${expected.tzid}:${expected.value}`;
  }
  if (expected.kind === "instant") return `instant ${expected.value}`;
  return `${expected.kind} ${expected.value}`;
}

function sortedCategories(categories) {
  return [...categories].sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" }),
  );
}

function sameStringArray(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Radicale may normalize equivalent ISO-8601 durations (for example
 * TRIGGER:-PT60M becomes TRIGGER:-PT1H). Compare relative alarms by their
 * signed duration so semantic preservation is asserted rather than spelling.
 */
function normalizeAlarmTrigger(trigger) {
  const raw = trigger.trim();
  const match =
    /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
      raw,
    );
  if (!match) return raw;
  const [, sign, weeks, days, hours, minutes, seconds] = match;
  if (!weeks && !days && !hours && !minutes && !seconds) return raw;
  const totalSeconds =
    (Number(weeks ?? 0) * 7 * 86_400) +
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return `duration:${sign === "-" ? -totalSeconds : totalSeconds}`;
}

function normalizedAlarmList(alarms) {
  return alarms.map(normalizeAlarmTrigger).sort();
}

function checkVtodo(prefix, ics, expected) {
  const parsed = parseIcsVtodo(ics);
  check(
    `${prefix}: UID/SUMMARY/DESCRIPTION preserved`,
    parsed.uid === expected.uid &&
      parsed.summary === expected.summary &&
      (expected.description === undefined ||
        parsed.description === expected.description),
    `uid=${JSON.stringify(parsed.uid)} summary=${JSON.stringify(parsed.summary)} description=${JSON.stringify(parsed.description)}`,
  );
  check(
    `${prefix}: DUE preserved (${describeDue(expected.due)})`,
    dueMatches(parsed.due, expected.due),
    `got ${JSON.stringify(parsed.due)}`,
  );
  const metaOk =
    (expected.status === undefined || parsed.status === expected.status) &&
    (expected.priority === undefined || parsed.priority === expected.priority) &&
    (expected.sequence === undefined || parsed.sequence === expected.sequence);
  check(
    `${prefix}: STATUS/PRIORITY/SEQUENCE preserved`,
    metaOk,
    `status=${JSON.stringify(parsed.status)} priority=${JSON.stringify(parsed.priority)} sequence=${JSON.stringify(parsed.sequence)}`,
  );
  if (expected.categories) {
    check(
      `${prefix}: CATEGORIES preserved`,
      sameStringArray(parsed.categories, sortedCategories(expected.categories)),
      `got ${JSON.stringify(parsed.categories)}`,
    );
  }
  if (expected.alarms) {
    check(
      `${prefix}: VALARM triggers preserved`,
      sameStringArray(
        normalizedAlarmList(parsed.alarms),
        normalizedAlarmList(expected.alarms),
      ),
      `got ${JSON.stringify(parsed.alarms)}`,
    );
  }
  if (expected.vtimezone !== undefined) {
    if (expected.vtimezone === false) {
      check(
        `${prefix}: VTIMEZONE absent`,
        parsed.timezones.length === 0 && !parsed.hasVtimezone,
        `got ${parsed.timezones.length} block(s)`,
      );
    } else {
      const expectedTzid =
        typeof expected.vtimezone === "object" &&
        expected.vtimezone !== null &&
        typeof expected.vtimezone.tzid === "string"
          ? expected.vtimezone.tzid
          : expected.due?.kind === "tzid"
            ? expected.due.tzid
            : parsed.due?.kind === "tzid"
              ? parsed.due.tzid
              : null;
      const matchingZone = expectedTzid
        ? parsed.timezones.find((zone) => zone.tzid === expectedTzid)
        : parsed.timezones[0];
      const dueTzidMatches =
        parsed.due?.kind === "tzid"
          ? matchingZone?.tzid === parsed.due.tzid
          : true;
      const semanticsOk =
        !matchingZone || !zoneIsValid(matchingZone)
          ? false
          : expectedTzid === "Europe/Berlin"
            ? europeBerlinZoneIsValid(matchingZone)
            : true;
      check(
        `${prefix}: VTIMEZONE matches ${expectedTzid ?? "TZID"} with valid observances/offsets`,
        Boolean(matchingZone) &&
          semanticsOk &&
          (!expectedTzid || matchingZone?.tzid === expectedTzid) &&
          dueTzidMatches,
        `got ${JSON.stringify(parsed.timezones)}`,
      );
    }
  }
  return parsed;
}

function buildVtodo({
  uid,
  summary,
  description = null,
  dueLine,
  status = "NEEDS-ACTION",
  priority = "0",
  categories = null,
  sequence = 0,
  alarm = null,
  prodid = "-//Morrow CalDAV Radicale interop//EN",
}) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${prodid}`,
    "CALSCALE:GREGORIAN",
    "BEGIN:VTODO",
    `UID:${uid}`,
    "DTSTAMP:20310101T000000Z",
    "CREATED:20310101T000000Z",
    "LAST-MODIFIED:20310101T000000Z",
    `SEQUENCE:${sequence}`,
    `SUMMARY:${escapeIcsText(summary)}`,
  ];
  if (description !== null && description !== undefined) {
    lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
  }
  lines.push(dueLine);
  lines.push(`STATUS:${status}`, `PRIORITY:${priority}`);
  if (categories && categories.length > 0) {
    lines.push(`CATEGORIES:${categories.map(escapeIcsText).join(",")}`);
  }
  if (alarm) {
    lines.push(
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText(summary)}`,
      `TRIGGER:${alarm}`,
      "END:VALARM",
    );
  }
  lines.push("END:VTODO", "END:VCALENDAR");
  return `${lines.join("\r\n")}\r\n`;
}

// ---------------------------------------------------------------------------
// Process / container lifecycle
// ---------------------------------------------------------------------------

const state = {
  radicaleContainerName: null,
  radicaleTempDir: null,
  morrowChild: null,
  morrowTempDir: null,
  morrowBaseUrl: null,
  morrowAuth: null,
  createdMorrowPaths: new Set(),
};

let cleanupInFlight = null;
let reuseMorrowSettings = null;
let signalCleanupPromise = null;

function stopMorrowProcess(child) {
  return new Promise((resolve) => {
    if (
      !child ||
      !child.pid ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      resolve(true);
      return;
    }
    let settled = false;
    let termTimer = null;
    let killTimer = null;
    const hasExited = () =>
      child.exitCode !== null || child.signalCode !== null;
    const finish = (stopped) => {
      if (settled) return;
      settled = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(stopped);
    };
    child.once("exit", () => finish(true));
    child.once("error", () => finish(hasExited() || !child.pid));
    termTimer = setTimeout(() => {
      termTimer = null;
      try {
        child.kill("SIGKILL");
      } catch {
        if (hasExited()) finish(true);
      }
      killTimer = setTimeout(() => finish(hasExited()), 3000);
      killTimer.unref?.();
    }, 10_000);
    termTimer.unref?.();
    try {
      child.kill("SIGTERM");
    } catch {
      if (hasExited() || !child.pid) finish(true);
    }
  });
}

function containerLogsTail(name) {
  if (!name) return "";
  const logs = docker(["logs", "--tail", "20", name], { timeoutMs: 5000 });
  const text = `${logs.stdout}${logs.stderr}`.trim();
  return text ? `\nRadicale logs:\n${text.slice(-2000)}` : "";
}

async function removeRadicaleContainer() {
  const name = state.radicaleContainerName;
  if (!name) return { removed: true, detail: "" };
  let detail = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const removed = docker(["rm", "-f", name], { timeoutMs: 30_000 });
    if (removed.status === 0) {
      state.radicaleContainerName = null;
      return { removed: true, detail: "" };
    }
    detail = summarizeResult(removed);
    // `--rm` may have already removed a crashed container; that is success.
    if (/no such container|no such object|not found/i.test(detail)) {
      state.radicaleContainerName = null;
      return { removed: true, detail: "" };
    }
    if (attempt < 3) await sleep(200 * attempt);
  }
  return { removed: false, detail };
}

async function cleanupOnce() {
  const errors = [];
  const warnings = [];
  if (
    state.morrowBaseUrl &&
    state.morrowAuth &&
    state.createdMorrowPaths.size > 0
  ) {
    const cleanupAttempts = 3;
    for (const requestPath of [...state.createdMorrowPaths]) {
      let deleted = false;
      let lastDetail = "";
      for (let attempt = 1; attempt <= cleanupAttempts; attempt += 1) {
        try {
          const response = await httpRequest(
            state.morrowBaseUrl,
            "DELETE",
            requestPath,
            { auth: state.morrowAuth, timeoutMs: 2000 },
          );
          if (
            response.status === 200 ||
            response.status === 204 ||
            response.status === 404
          ) {
            deleted = true;
            break;
          }
          lastDetail = `status ${response.status}`;
        } catch (error) {
          lastDetail = error instanceof Error ? error.message : String(error);
        }
        if (attempt < cleanupAttempts) await sleep(150 * attempt);
      }
      if (deleted) {
        state.createdMorrowPaths.delete(requestPath);
      } else {
        warnings.push(
          `Morrow cleanup DELETE ${requestPath} failed after ${cleanupAttempts} attempts: ${lastDetail}`,
        );
        errors.push(
          `Morrow cleanup left resource ${requestPath} after ${cleanupAttempts} attempts: ${lastDetail}`,
        );
      }
    }
  }
  if (state.morrowChild) {
    const stopped = await stopMorrowProcess(state.morrowChild);
    if (stopped) state.morrowChild = null;
    else errors.push("Morrow server process did not exit after SIGTERM/SIGKILL");
  }
  if (state.radicaleContainerName) {
    const removal = await removeRadicaleContainer();
    if (!removal.removed) {
      errors.push(
        `failed to remove Radicale container ${state.radicaleContainerName}: ${removal.detail}`,
      );
    }
  }
  const removeTempDir = (key, label) => {
    const dir = state[key];
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      state[key] = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`failed to remove ${label} temp dir ${dir}: ${message}`);
    }
  };
  if (state.morrowTempDir) {
    if (state.morrowChild) {
      errors.push("keeping Morrow temp dir because the process is still running");
    } else {
      removeTempDir("morrowTempDir", "Morrow");
    }
  }
  if (state.radicaleTempDir) {
    if (state.radicaleContainerName) {
      errors.push(
        "keeping Radicale temp dir because the container was not removed",
      );
    } else {
      removeTempDir("radicaleTempDir", "Radicale");
    }
  }
  return { errors, warnings };
}

async function cleanup() {
  if (cleanupInFlight) return cleanupInFlight;
  const attempt = (async () => {
    let errors = [];
    let warnings = [];
    try {
      const outcome = await cleanupOnce();
      errors = outcome.errors;
      warnings = outcome.warnings;
    } catch (error) {
      errors = [
        `cleanup threw: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
    for (const warning of warnings) {
      console.error(`WARN cleanup: ${warning}`);
    }
    for (const error of errors) {
      console.error(`WARN cleanup: ${error}`);
    }
    return { ok: errors.length === 0, errors, warnings };
  })();
  cleanupInFlight = attempt;
  try {
    return await attempt;
  } finally {
    if (cleanupInFlight === attempt) cleanupInFlight = null;
  }
}

function handleShutdownSignal(signal, code) {
  if (signalCleanupPromise) {
    console.error(
      `WARN received ${signal} while cleanup is already running; ignoring duplicate signal`,
    );
    return;
  }
  signalCleanupPromise = cleanup().finally(() => process.exit(code));
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => handleShutdownSignal(signal, code));
}

function requireDocker() {
  const version = docker(["version", "--format", "{{.Server.Version}}"], {
    timeoutMs: 15_000,
  });
  if (version.status !== 0) {
    throw new Error(
      `Docker with a running daemon is required for the Radicale container (${summarizeResult(version)}).`,
    );
  }
  return version.stdout.trim();
}

function ensureRadicaleImage() {
  const inspect = docker(["image", "inspect", RADICALE_IMAGE], {
    timeoutMs: 30_000,
  });
  if (inspect.status === 0) return;
  info(`pulling pinned Radicale image ${RADICALE_IMAGE}`);
  const pull = docker(["pull", RADICALE_IMAGE], { timeoutMs: 180_000 });
  if (pull.status !== 0) {
    throw new Error(
      `failed to pull pinned Radicale image ${RADICALE_IMAGE}: ${summarizeResult(pull)}`,
    );
  }
}

async function startRadicale() {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "morrow-caldav-radicale-"),
  );
  state.radicaleTempDir = tempDir;
  const configDir = path.join(tempDir, "config");
  const storageDir = path.join(tempDir, "storage");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  const config = [
    "[server]",
    "hosts = 0.0.0.0:5232",
    "",
    "[auth]",
    "type = none",
    "",
    "[storage]",
    "filesystem_folder = /var/lib/radicale/collections",
    "",
    "[logging]",
    "level = warning",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(configDir, "config"), config, { mode: 0o600 });

  const name = `morrow-caldav-interop-radicale-${process.pid}-${crypto
    .randomBytes(4)
    .toString("hex")}`;
  state.radicaleContainerName = name;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const gid = typeof process.getgid === "function" ? process.getgid() : 0;
  const run = docker(
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--user",
      `${uid}:${gid}`,
      "-p",
      "127.0.0.1::5232",
      "-v",
      `${configDir}:/etc/radicale:ro`,
      "-v",
      `${storageDir}:/var/lib/radicale:rw`,
      RADICALE_IMAGE,
    ],
    { timeoutMs: 120_000 },
  );
  if (run.status !== 0) {
    throw new Error(
      `failed to start Radicale container (${summarizeResult(run)}).`,
    );
  }
  info(`Radicale container: ${name} (${RADICALE_IMAGE})`);

  let port = null;
  let portFailure = "timed out waiting for a published loopback port";
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const running = docker(
      ["inspect", "--format", "{{.State.Running}}", name],
      { timeoutMs: 10_000 },
    );
    if (running.status !== 0) {
      portFailure = `container inspect failed (${summarizeResult(running)})`;
      break;
    }
    if (running.stdout.trim() !== "true") {
      portFailure = "container exited before publishing a port";
      break;
    }
    const published = docker(["port", name, "5232/tcp"], {
      timeoutMs: 10_000,
    });
    if (published.status === 0) {
      const line = published.stdout
        .trim()
        .split(/\r?\n/)
        .find(Boolean);
      const match = line ? /:(\d+)\s*$/.exec(line.trim()) : null;
      if (match) {
        const candidate = Number.parseInt(match[1], 10);
        if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) {
          port = candidate;
          break;
        }
      }
    }
    await sleep(100);
  }
  if (!port) {
    throw new Error(
      `Radicale container did not publish a loopback port (${portFailure}).${containerLogsTail(name)}`,
    );
  }
  const baseUrl = `http://127.0.0.1:${port}`;
  const auth = basicAuth(RADICALE_USER, RADICALE_PASSWORD);
  const deadline = Date.now() + 20_000;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await httpRequest(baseUrl, "PROPFIND", "/", {
        auth,
        headers: { depth: "0", "content-type": "application/xml" },
        body: PROPFIND_PRINCIPAL_BODY,
        timeoutMs: 1000,
      });
      if (response.status === 207) {
        info(`Radicale ready at ${baseUrl}`);
        return { name, baseUrl, auth };
      }
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(200);
  }
  throw new Error(
    `Radicale did not become ready at ${baseUrl} (${lastError}).${containerLogsTail(name)}`,
  );
}

/**
 * Explicit minimal allowlist for the isolated Morrow server child process.
 *
 * Never spread process.env or rely on a blacklist: a developer/CI shell may
 * carry VAPID_* keys, HERMES_* / provider config, PUSH_* / email allowlists,
 * OPENAI_API_KEY, ACTIVITY_RETENTION_DAYS, backup keys, or live MORROW_* /
 * CALDAV tokens that must not leak into or alter this throwaway instance.
 * Only the keys below are passed:
 *   - PATH (runtime lookup), HOME/TMPDIR (pointed inside the temp dir)
 *   - NODE_ENV, HOST, PORT, APP_URL, TZ, LOG_LEVEL
 *   - DATABASE_PATH, SECRETS_DIR, BACKUP_DIR, ATTACHMENTS_DIR
 *   - SETUP_MODE, SETUP_TOKEN, MCP_ENABLED=false
 */
function buildIsolatedServerEnv({
  port,
  baseUrl,
  databasePath,
  secretsDir,
  backupsDir,
  attachmentsDir,
  setupToken,
  homeDir,
  tmpDir,
}) {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: homeDir,
    TMPDIR: tmpDir,
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: String(port),
    APP_URL: baseUrl,
    TZ: "UTC",
    LOG_LEVEL: "error",
    DATABASE_PATH: databasePath,
    SECRETS_DIR: secretsDir,
    BACKUP_DIR: backupsDir,
    ATTACHMENTS_DIR: attachmentsDir,
    SETUP_MODE: "token",
    SETUP_TOKEN: setupToken,
    MCP_ENABLED: "false",
  };
}

async function provisionMorrow(baseUrl, setupToken) {
  const jar = new Map();
  const absorb = (response) => {
    const rawCookies =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie")].filter(Boolean);
    for (const raw of rawCookies) {
      if (!raw) continue;
      const [pair, ...attributes] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((attr) =>
        /^max-age=0$/i.test(attr.trim()),
      );
      if (expired || value === "") jar.delete(name);
      else jar.set(name, value);
    }
  };
  const api = async (method, requestPath, json) => {
    const headers = { accept: "application/json" };
    if (jar.size > 0) {
      headers.cookie = [...jar.entries()]
        .map(([key, value]) => `${key}=${value}`)
        .join("; ");
    }
    if (json !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${requestPath}`, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    absorb(response);
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: response.status, body: text, json: parsed };
  };

  const setup = await api("POST", "/api/setup", {
    token: setupToken,
    password: MORROW_PASSWORD,
    timezone: MORROW_TIMEZONE,
  });
  if (setup.status !== 201) {
    throw new Error(
      `Morrow setup failed (status ${setup.status}): ${setup.body.slice(0, 300)}`,
    );
  }
  const stepUp = await api("POST", "/api/auth/password", {
    password: MORROW_PASSWORD,
  });
  if (stepUp.status !== 200) {
    throw new Error(
      `Morrow step-up failed (status ${stepUp.status}): ${stepUp.body.slice(0, 300)}`,
    );
  }
  const tokenResponse = await api("POST", "/api/capture/tokens", {
    name: "caldav-radicale-interop",
    kind: "caldav",
  });
  if (
    tokenResponse.status !== 201 ||
    typeof tokenResponse.json?.token !== "string"
  ) {
    throw new Error(
      `Morrow CalDAV token creation failed (status ${tokenResponse.status}): ${tokenResponse.body.slice(0, 300)}`,
    );
  }
  return basicAuth("owner", tokenResponse.json.token);
}

const MORROW_START_ATTEMPTS = 4;

async function startIsolatedMorrow() {
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(
      'missing apps/server/dist/index.js; run "pnpm build" first (or set MORROW_URL and MORROW_CALDAV_TOKEN to reuse a running test instance).',
    );
  }
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "morrow-caldav-server-"),
  );
  state.morrowTempDir = tempDir;
  const triedPorts = new Set();
  let lastFailure = "";

  for (let attempt = 1; attempt <= MORROW_START_ATTEMPTS; attempt += 1) {
    const attemptDir = path.join(tempDir, `attempt-${attempt}`);
    const secretsDir = path.join(attemptDir, "secrets");
    const backupsDir = path.join(attemptDir, "backups");
    const dataDir = path.join(attemptDir, "data");
    const attachmentsDir = path.join(dataDir, "attachments");
    const homeDir = path.join(attemptDir, "home");
    const tmpDir = path.join(attemptDir, "tmp");
    for (const dir of [
      secretsDir,
      backupsDir,
      dataDir,
      attachmentsDir,
      homeDir,
      tmpDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const port = await getFreePort(triedPorts);
    const baseUrl = `http://127.0.0.1:${port}`;
    const setupToken = `interop-setup-${crypto.randomBytes(12).toString("hex")}`;
    const env = buildIsolatedServerEnv({
      port,
      baseUrl,
      databasePath: path.join(dataDir, "morrow.db"),
      secretsDir,
      backupsDir,
      attachmentsDir,
      setupToken,
      homeDir,
      tmpDir,
    });
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    state.morrowChild = child;
    let spawnError = null;
    child.once("error", (error) => {
      spawnError = error;
    });
    let log = "";
    const append = (chunk) => {
      log = (log + chunk.toString()).slice(-8000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const deadline = Date.now() + 30_000;
    let healthy = false;
    let failureDetail = "";
    while (Date.now() < deadline) {
      if (spawnError) {
        failureDetail = `spawn failed: ${spawnError.message}`;
        break;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        failureDetail = `exited during startup (code ${child.exitCode ?? child.signalCode}): ${log.slice(-2000)}`;
        break;
      }
      try {
        const response = await fetch(`${baseUrl}/healthz`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {
        // Not listening yet.
      }
      await sleep(100);
    }
    // Guard against a race where another listener answered /healthz right
    // as our child exited on EADDRINUSE.
    if (
      healthy &&
      (spawnError || child.exitCode !== null || child.signalCode !== null)
    ) {
      healthy = false;
      failureDetail = spawnError
        ? `spawn failed: ${spawnError.message}`
        : `exited during startup (code ${child.exitCode ?? child.signalCode}): ${log.slice(-2000)}`;
    }
    if (!healthy && !failureDetail) {
      failureDetail = `did not become healthy: ${log.slice(-2000)}`;
    }

    if (healthy) {
      const auth = await provisionMorrow(baseUrl, setupToken);
      info(`isolated Morrow server ready at ${baseUrl} (MCP_ENABLED=false)`);
      return { baseUrl, auth };
    }

    const portInUse = /EADDRINUSE|address already in use/i.test(
      `${failureDetail}\n${log}`,
    );
    if (state.morrowChild) {
      const stopped = await stopMorrowProcess(state.morrowChild);
      if (stopped) state.morrowChild = null;
      else {
        throw new Error(
          `Morrow startup failed on attempt ${attempt}/${MORROW_START_ATTEMPTS} (${failureDetail}) and the process could not be stopped`,
        );
      }
    }
    lastFailure = `attempt ${attempt}/${MORROW_START_ATTEMPTS} on port ${port}: ${failureDetail}`;
    if (portInUse && attempt < MORROW_START_ATTEMPTS) {
      info(
        `Morrow port ${port} was already in use; retrying startup on a fresh loopback port`,
      );
      continue;
    }
    break;
  }

  throw new Error(
    `Morrow server failed to start after port retries (${lastFailure || "unknown failure"})`,
  );
}

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

const PROPFIND_PRINCIPAL_BODY =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:prop><d:current-user-principal/><cal:calendar-home-set/><d:resourcetype/><d:displayname/></d:prop></d:propfind>';

function calendarQueryBody({ timeRange = null } = {}) {
  const range = timeRange
    ? `<cal:time-range start="${timeRange.start}" end="${timeRange.end}"/>`
    : "";
  const filter = `<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO">${range}</cal:comp-filter></cal:comp-filter></cal:filter>`;
  return `<?xml version="1.0"?><d:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><cal:calendar-data/></d:prop>${filter}</d:calendar-query>`;
}

// ---------------------------------------------------------------------------
// Main interoperability run
// ---------------------------------------------------------------------------

async function run() {
  const nonce = crypto.randomBytes(6).toString("hex");
  const allDayUid = `morrow-interop-allday-${nonce}@example.test`;
  const allDaySummary = `Morrow interop all-day ${nonce}`;
  const allDayDescription = "All-day note, with comma\nsecond line";
  const allDayDueLine = "DUE;VALUE=DATE:20301231";
  const allDayCategories = ["Work", "Interop"];
  const allDayHref = `interop-allday-${nonce}.ics`;
  const allDayPath = `${MORROW_COLLECTION}${allDayHref}`;

  const timedUid = `morrow-interop-timed-${nonce}@example.test`;
  const timedSummary = `Morrow interop timed ${nonce}`;
  const timedDescription = "Timed note with TZID and VTIMEZONE";
  const timedDueLine = "DUE;TZID=Europe/Berlin:20310215T093000";
  const timedCategories = ["Tz", "Interop"];
  const timedHref = `interop-timed-${nonce}.ics`;
  const timedPath = `${MORROW_COLLECTION}${timedHref}`;

  const radicaleUid = `radicale-origin-${nonce}@example.test`;
  const radicaleSummary = `Radicale origin task ${nonce}`;
  const radicaleDescription = "Created in Radicale, parsed by Morrow";
  const radicaleDueLine = "DUE:20310315T143000Z";
  const radicaleCategories = ["Radicale", "Interop"];
  const radicaleHref = `radicale-origin-${nonce}.ics`;
  const radicalePath = `${RADICALE_COLLECTION}${radicaleHref}`;
  const radicaleInMorrowHref = `from-radicale-${nonce}.ics`;
  const radicaleInMorrowPath = `${MORROW_COLLECTION}${radicaleInMorrowHref}`;

  const morrowAllDayInRadicaleHref = `from-morrow-allday-${nonce}.ics`;
  const morrowAllDayInRadicalePath = `${RADICALE_COLLECTION}${morrowAllDayInRadicaleHref}`;
  const morrowTimedInRadicaleHref = `from-morrow-timed-${nonce}.ics`;
  const morrowTimedInRadicalePath = `${RADICALE_COLLECTION}${morrowTimedInRadicaleHref}`;

  info(`run nonce: ${nonce}`);

  const reuseMorrow = Boolean(reuseMorrowSettings);
  if (!reuseMorrow && !fs.existsSync(SERVER_ENTRY)) {
    throw new Error(
      'missing apps/server/dist/index.js; run "pnpm build" first (or set MORROW_URL and MORROW_CALDAV_TOKEN to reuse a running test instance).',
    );
  }

  const dockerVersion = requireDocker();
  info(`Docker ${dockerVersion}`);
  ensureRadicaleImage();

  // Start Radicale, then Morrow (fresh isolated by default; reuse via env).
  const radicale = await startRadicale();
  let morrow;
  if (reuseMorrow) {
    morrow = {
      baseUrl: reuseMorrowSettings.baseUrl,
      auth: basicAuth("owner", reuseMorrowSettings.token),
    };
    info(`reusing Morrow at ${morrow.baseUrl}`);
  } else {
    morrow = await startIsolatedMorrow();
  }
  state.morrowBaseUrl = morrow.baseUrl;
  state.morrowAuth = morrow.auth;
  state.createdMorrowPaths.add(allDayPath);
  state.createdMorrowPaths.add(timedPath);
  state.createdMorrowPaths.add(radicaleInMorrowPath);

  // ---- Morrow discovery ----------------------------------------------------
  const wellKnown = await httpRequest(
    morrow.baseUrl,
    "PROPFIND",
    "/.well-known/caldav",
    {
      auth: morrow.auth,
      headers: { depth: "0" },
    },
  );
  check(
    "morrow discovery: well-known PROPFIND redirects to /caldav/",
    wellKnown.status === 301 && wellKnown.location.endsWith("/caldav/"),
    `status ${wellKnown.status} location=${JSON.stringify(wellKnown.location)}`,
  );
  const morrowRoot = await httpRequest(morrow.baseUrl, "PROPFIND", "/caldav/", {
    auth: morrow.auth,
    headers: { depth: "0", "content-type": "application/xml" },
    body: PROPFIND_PRINCIPAL_BODY,
  });
  const morrowPrincipalOk = propstatHasHrefProp(
    morrowRoot.body,
    "current-user-principal",
    "/caldav/principal/",
  );
  const morrowCalendarHomeOk = propstatHasHrefProp(
    morrowRoot.body,
    "calendar-home-set",
    "/caldav/calendars/",
  );
  check(
    "morrow discovery: /caldav/ PROPFIND returns principal and calendar home",
    morrowRoot.status === 207 &&
      morrowPrincipalOk &&
      morrowCalendarHomeOk,
    `status ${morrowRoot.status} principal=${morrowPrincipalOk} calendarHome=${morrowCalendarHomeOk}`,
  );
  const morrowHome = await httpRequest(
    morrow.baseUrl,
    "PROPFIND",
    "/caldav/calendars/",
    {
      auth: morrow.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: PROPFIND_PRINCIPAL_BODY,
    },
  );
  check(
    "morrow discovery: calendar home lists the Inbox collection",
    morrowHome.status === 207 &&
      morrowHome.body.includes("/caldav/calendars/inbox/") &&
      /HTTP\/1\.1\s+200\s+OK/i.test(morrowHome.body),
    `status ${morrowHome.status}`,
  );

  // ---- Morrow all-day VTODO create + GET ----------------------------------
  const allDayBody = buildVtodo({
    uid: allDayUid,
    summary: allDaySummary,
    description: allDayDescription,
    dueLine: allDayDueLine,
    priority: "5",
    categories: allDayCategories,
    sequence: 0,
    alarm: "-PT30M",
  });
  const allDayCreate = await httpRequest(
    morrow.baseUrl,
    "PUT",
    allDayPath,
    {
      auth: morrow.auth,
      headers: { "if-none-match": "*" },
      body: allDayBody,
    },
  );
  check(
    "morrow all-day VTODO PUT creates resource (201)",
    allDayCreate.status === 201 && Boolean(allDayCreate.etag),
    `status ${allDayCreate.status} etag=${Boolean(allDayCreate.etag)}`,
  );
  const allDayGet = await httpRequest(morrow.baseUrl, "GET", allDayPath, {
    auth: morrow.auth,
  });
  check(
    "morrow all-day VTODO GET returns representation + ETag",
    allDayGet.status === 200 && Boolean(allDayGet.etag),
    `status ${allDayGet.status} etag=${Boolean(allDayGet.etag)}`,
  );
  checkVtodo("morrow all-day GET", allDayGet.body, {
    uid: allDayUid,
    summary: allDaySummary,
    description: allDayDescription,
    due: { kind: "date", value: "20301231" },
    status: "NEEDS-ACTION",
    priority: "5",
    sequence: "0",
    categories: allDayCategories,
    alarms: ["-PT30M"],
    vtimezone: false,
  });
  const allDayEtag = allDayGet.etag;

  // ---- Radicale discovery + collection ------------------------------------
  const radicaleRoot = await httpRequest(
    radicale.baseUrl,
    "PROPFIND",
    "/",
    {
      auth: radicale.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: PROPFIND_PRINCIPAL_BODY,
    },
  );
  const radicalePrincipalOk = propstatHasHrefProp(
    radicaleRoot.body,
    "current-user-principal",
    RADICALE_HOME,
  );
  const radicaleCalendarHomeOk = propstatHasHrefProp(
    radicaleRoot.body,
    "calendar-home-set",
    RADICALE_HOME,
  );
  check(
    "radicale discovery: PROPFIND returns current-user-principal",
    radicaleRoot.status === 207 && radicalePrincipalOk,
    `status ${radicaleRoot.status} principal=${radicalePrincipalOk}`,
  );
  check(
    "radicale discovery: calendar-home-set resolves to the user home",
    radicaleRoot.status === 207 && radicaleCalendarHomeOk,
    `status ${radicaleRoot.status} calendarHome=${radicaleCalendarHomeOk}`,
  );
  const mkCalendar = await httpRequest(
    radicale.baseUrl,
    "MKCALENDAR",
    RADICALE_COLLECTION,
    {
      auth: radicale.auth,
      headers: { "content-type": "application/xml" },
    },
  );
  check(
    "radicale MKCALENDAR creates a dedicated test collection",
    mkCalendar.status === 201,
    `status ${mkCalendar.status}`,
  );
  const radicaleHome = await httpRequest(
    radicale.baseUrl,
    "PROPFIND",
    RADICALE_HOME,
    {
      auth: radicale.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: PROPFIND_PRINCIPAL_BODY,
    },
  );
  check(
    "radicale discovery: calendar home lists the created collection",
    radicaleHome.status === 207 &&
      radicaleHome.body.includes(RADICALE_COLLECTION) &&
      /HTTP\/1\.1\s+200\s+OK/i.test(radicaleHome.body),
    `status ${radicaleHome.status}`,
  );

  // ---- Morrow all-day VTODO exact PUT into Radicale ------------------------
  const allDayToRadicale = await httpRequest(
    radicale.baseUrl,
    "PUT",
    morrowAllDayInRadicalePath,
    {
      auth: radicale.auth,
      body: allDayGet.body,
      headers: { "content-type": "text/calendar; charset=utf-8" },
    },
  );
  check(
    "radicale accepts exact Morrow all-day VTODO PUT (201)",
    allDayToRadicale.status === 201 && Boolean(allDayToRadicale.etag),
    `status ${allDayToRadicale.status} etag=${Boolean(allDayToRadicale.etag)}`,
  );
  const allDayRadicaleGet = await httpRequest(
    radicale.baseUrl,
    "GET",
    morrowAllDayInRadicalePath,
    { auth: radicale.auth },
  );
  check(
    "radicale GET of Morrow all-day VTODO returns status 200 + ETag",
    allDayRadicaleGet.status === 200 && Boolean(allDayRadicaleGet.etag),
    `status ${allDayRadicaleGet.status} etag=${Boolean(allDayRadicaleGet.etag)}`,
  );
  checkVtodo("radicale GET of Morrow all-day VTODO", allDayRadicaleGet.body, {
    uid: allDayUid,
    summary: allDaySummary,
    description: allDayDescription,
    due: { kind: "date", value: "20301231" },
    status: "NEEDS-ACTION",
    priority: "5",
    sequence: "0",
    categories: allDayCategories,
    alarms: ["-PT30M"],
    vtimezone: false,
  });

  // ---- Morrow timed TZID/VTIMEZONE VTODO create + GET ---------------------
  const timedBody = buildVtodo({
    uid: timedUid,
    summary: timedSummary,
    description: timedDescription,
    dueLine: timedDueLine,
    priority: "3",
    categories: timedCategories,
    sequence: 0,
    alarm: "-PT60M",
  });
  const timedCreate = await httpRequest(morrow.baseUrl, "PUT", timedPath, {
    auth: morrow.auth,
    headers: { "if-none-match": "*" },
    body: timedBody,
  });
  check(
    "morrow timed TZID VTODO PUT creates resource (201)",
    timedCreate.status === 201 && Boolean(timedCreate.etag),
    `status ${timedCreate.status} etag=${Boolean(timedCreate.etag)}`,
  );
  const timedGet = await httpRequest(morrow.baseUrl, "GET", timedPath, {
    auth: morrow.auth,
  });
  check(
    "morrow timed TZID VTODO GET returns representation + ETag",
    timedGet.status === 200 && Boolean(timedGet.etag),
    `status ${timedGet.status} etag=${Boolean(timedGet.etag)}`,
  );
  const timedExpected = {
    uid: timedUid,
    summary: timedSummary,
    description: timedDescription,
    due: { kind: "tzid", tzid: "Europe/Berlin", value: "20310215T093000" },
    status: "NEEDS-ACTION",
    priority: "3",
    sequence: "0",
    categories: timedCategories,
    alarms: ["-PT60M"],
    vtimezone: { tzid: "Europe/Berlin" },
  };
  checkVtodo("morrow timed TZID GET", timedGet.body, timedExpected);
  const timedToRadicale = await httpRequest(
    radicale.baseUrl,
    "PUT",
    morrowTimedInRadicalePath,
    {
      auth: radicale.auth,
      body: timedGet.body,
      headers: { "content-type": "text/calendar; charset=utf-8" },
    },
  );
  check(
    "radicale accepts exact Morrow timed TZID VTODO PUT (201)",
    timedToRadicale.status === 201 && Boolean(timedToRadicale.etag),
    `status ${timedToRadicale.status} etag=${Boolean(timedToRadicale.etag)}`,
  );
  const timedRadicaleGet = await httpRequest(
    radicale.baseUrl,
    "GET",
    morrowTimedInRadicalePath,
    { auth: radicale.auth },
  );
  check(
    "radicale GET of Morrow timed TZID VTODO returns status 200 + ETag",
    timedRadicaleGet.status === 200 && Boolean(timedRadicaleGet.etag),
    `status ${timedRadicaleGet.status} etag=${Boolean(timedRadicaleGet.etag)}`,
  );
  checkVtodo(
    "radicale GET of Morrow timed TZID VTODO",
    timedRadicaleGet.body,
    timedExpected,
  );

  // ---- Morrow ETag conditional update ------------------------------------
  const staleMorrowBody = buildVtodo({
    uid: allDayUid,
    summary: `${allDaySummary} stale should not apply`,
    description: allDayDescription,
    dueLine: allDayDueLine,
    priority: "5",
    categories: allDayCategories,
    sequence: 1,
    alarm: "-PT30M",
  });
  const morrowStalePut = await httpRequest(
    morrow.baseUrl,
    "PUT",
    allDayPath,
    {
      auth: morrow.auth,
      headers: { "if-match": '"stale-interop-etag"' },
      body: staleMorrowBody,
    },
  );
  check(
    "morrow stale If-Match PUT is rejected 412",
    morrowStalePut.status === 412,
    `status ${morrowStalePut.status}`,
  );
  const morrowAfterStale = await httpRequest(
    morrow.baseUrl,
    "GET",
    allDayPath,
    { auth: morrow.auth },
  );
  check(
    "morrow stale write did not mutate the resource",
    morrowAfterStale.status === 200 &&
      morrowAfterStale.etag === allDayEtag &&
      parseIcsVtodo(morrowAfterStale.body).summary === allDaySummary,
    `status ${morrowAfterStale.status} etagChanged=${morrowAfterStale.etag !== allDayEtag}`,
  );
  const updatedAllDaySummary = `${allDaySummary} updated`;
  const updatedAllDayDescription = "Updated all-day note";
  const updatedAllDayBody = buildVtodo({
    uid: allDayUid,
    summary: updatedAllDaySummary,
    description: updatedAllDayDescription,
    dueLine: allDayDueLine,
    priority: "5",
    categories: allDayCategories,
    sequence: 1,
    alarm: "-PT30M",
  });
  const morrowIfMatchPut = await httpRequest(
    morrow.baseUrl,
    "PUT",
    allDayPath,
    {
      auth: morrow.auth,
      headers: { "if-match": allDayEtag },
      body: updatedAllDayBody,
    },
  );
  check(
    "morrow current If-Match PUT returns 204",
    morrowIfMatchPut.status === 204,
    `status ${morrowIfMatchPut.status}`,
  );
  const updatedAllDayGet = await httpRequest(
    morrow.baseUrl,
    "GET",
    allDayPath,
    { auth: morrow.auth },
  );
  check(
    "morrow updated resource has a fresh ETag and applied fields",
    updatedAllDayGet.status === 200 &&
      Boolean(updatedAllDayGet.etag) &&
      updatedAllDayGet.etag !== allDayEtag &&
      parseIcsVtodo(updatedAllDayGet.body).summary === updatedAllDaySummary &&
      parseIcsVtodo(updatedAllDayGet.body).description ===
        updatedAllDayDescription,
    `status ${updatedAllDayGet.status} etagChanged=${updatedAllDayGet.etag !== allDayEtag}`,
  );
  checkVtodo("morrow updated all-day GET", updatedAllDayGet.body, {
    uid: allDayUid,
    summary: updatedAllDaySummary,
    description: updatedAllDayDescription,
    due: { kind: "date", value: "20301231" },
    status: "NEEDS-ACTION",
    priority: "5",
    sequence: "1",
    categories: allDayCategories,
    alarms: ["-PT30M"],
    vtimezone: false,
  });
  const updatedAllDayEtag = updatedAllDayGet.etag;

  // ---- Morrow calendar-query REPORT ---------------------------------------
  const morrowQuery = await httpRequest(
    morrow.baseUrl,
    "REPORT",
    MORROW_COLLECTION,
    {
      auth: morrow.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: calendarQueryBody(),
    },
  );
  check(
    "morrow calendar-query REPORT returns the updated VTODO",
    morrowQuery.status === 207 &&
      morrowQuery.body.includes(allDayHref) &&
      morrowQuery.body.includes(allDayUid) &&
      morrowQuery.body.includes(updatedAllDaySummary) &&
      morrowQuery.body.includes("calendar-data"),
    `status ${morrowQuery.status}`,
  );

  // ---- Radicale-origin VTODO create + GET ---------------------------------
  const radicaleOriginBody = buildVtodo({
    uid: radicaleUid,
    summary: radicaleSummary,
    description: radicaleDescription,
    dueLine: radicaleDueLine,
    priority: "3",
    categories: radicaleCategories,
    sequence: 0,
    alarm: "-PT45M",
    prodid: "-//Morrow CalDAV Radicale interop (Radicale origin)//EN",
  });
  const radicaleCreate = await httpRequest(
    radicale.baseUrl,
    "PUT",
    radicalePath,
    {
      auth: radicale.auth,
      body: radicaleOriginBody,
      headers: { "content-type": "text/calendar; charset=utf-8" },
    },
  );
  check(
    "radicale PUT of Radicale-origin VTODO creates resource (201)",
    radicaleCreate.status === 201 && Boolean(radicaleCreate.etag),
    `status ${radicaleCreate.status} etag=${Boolean(radicaleCreate.etag)}`,
  );
  const radicaleOriginGet = await httpRequest(
    radicale.baseUrl,
    "GET",
    radicalePath,
    { auth: radicale.auth },
  );
  check(
    "radicale GET of Radicale-origin VTODO returns 200 + ETag",
    radicaleOriginGet.status === 200 && Boolean(radicaleOriginGet.etag),
    `status ${radicaleOriginGet.status} etag=${Boolean(radicaleOriginGet.etag)}`,
  );
  const radicaleOriginExpected = {
    uid: radicaleUid,
    summary: radicaleSummary,
    description: radicaleDescription,
    due: { kind: "utc", value: "20310315T143000Z" },
    status: "NEEDS-ACTION",
    priority: "3",
    sequence: "0",
    categories: radicaleCategories,
    alarms: ["-PT45M"],
    vtimezone: false,
  };
  checkVtodo(
    "radicale GET of Radicale-origin VTODO",
    radicaleOriginGet.body,
    radicaleOriginExpected,
  );
  const radicaleOriginEtag = radicaleOriginGet.etag;

  // ---- Radicale-origin VTODO exact upload into Morrow ----------------------
  const radicaleIntoMorrow = await httpRequest(
    morrow.baseUrl,
    "PUT",
    radicaleInMorrowPath,
    {
      auth: morrow.auth,
      headers: { "if-none-match": "*" },
      body: radicaleOriginGet.body,
    },
  );
  check(
    "morrow accepts exact Radicale-origin VTODO PUT (201)",
    radicaleIntoMorrow.status === 201 && Boolean(radicaleIntoMorrow.etag),
    `status ${radicaleIntoMorrow.status} etag=${Boolean(radicaleIntoMorrow.etag)}`,
  );
  const radicaleInMorrowGet = await httpRequest(
    morrow.baseUrl,
    "GET",
    radicaleInMorrowPath,
    { auth: morrow.auth },
  );
  check(
    "morrow GET of Radicale-origin VTODO returns representation + ETag",
    radicaleInMorrowGet.status === 200 && Boolean(radicaleInMorrowGet.etag),
    `status ${radicaleInMorrowGet.status} etag=${Boolean(radicaleInMorrowGet.etag)}`,
  );
  // A reused Morrow instance may have a non-UTC account timezone, in which
  // case the serializer expresses the same instant with a TZID + VTIMEZONE.
  checkVtodo("morrow GET of Radicale-origin VTODO", radicaleInMorrowGet.body, {
    uid: radicaleUid,
    summary: radicaleSummary,
    description: radicaleDescription,
    due: { kind: "instant", value: "20310315T143000Z" },
    status: "NEEDS-ACTION",
    priority: "3",
    sequence: "0",
    categories: radicaleCategories,
    alarms: ["-PT45M"],
  });
  const morrowTimeRangeQuery = await httpRequest(
    morrow.baseUrl,
    "REPORT",
    MORROW_COLLECTION,
    {
      auth: morrow.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: calendarQueryBody({
        timeRange: { start: "20310315T000000Z", end: "20310316T000000Z" },
      }),
    },
  );
  check(
    "morrow calendar-query time-range REPORT returns Radicale-origin VTODO",
    morrowTimeRangeQuery.status === 207 &&
      morrowTimeRangeQuery.body.includes(radicaleInMorrowHref) &&
      morrowTimeRangeQuery.body.includes(radicaleUid),
    `status ${morrowTimeRangeQuery.status}`,
  );
  const morrowOutsideRangeQuery = await httpRequest(
    morrow.baseUrl,
    "REPORT",
    MORROW_COLLECTION,
    {
      auth: morrow.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: calendarQueryBody({
        timeRange: { start: "20400101T000000Z", end: "20400102T000000Z" },
      }),
    },
  );
  check(
    "morrow calendar-query time-range excludes an out-of-range VTODO",
    morrowOutsideRangeQuery.status === 207 &&
      !morrowOutsideRangeQuery.body.includes(radicaleUid),
    `status ${morrowOutsideRangeQuery.status}`,
  );

  // ---- Radicale calendar-query REPORT -------------------------------------
  const radicaleQuery = await httpRequest(
    radicale.baseUrl,
    "REPORT",
    RADICALE_COLLECTION,
    {
      auth: radicale.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: calendarQueryBody(),
    },
  );
  check(
    "radicale calendar-query REPORT returns stored VTODOs",
    radicaleQuery.status === 207 &&
      radicaleQuery.body.includes(radicaleHref) &&
      radicaleQuery.body.includes(radicaleUid) &&
      radicaleQuery.body.includes(morrowAllDayInRadicaleHref) &&
      radicaleQuery.body.includes(allDayUid),
    `status ${radicaleQuery.status}`,
  );
  const radicaleTimeRangeQuery = await httpRequest(
    radicale.baseUrl,
    "REPORT",
    RADICALE_COLLECTION,
    {
      auth: radicale.auth,
      headers: { depth: "1", "content-type": "application/xml" },
      body: calendarQueryBody({
        timeRange: { start: "20310215T000000Z", end: "20310216T000000Z" },
      }),
    },
  );
  check(
    "radicale calendar-query time-range REPORT returns the timed VTODO",
    radicaleTimeRangeQuery.status === 207 &&
      radicaleTimeRangeQuery.body.includes(morrowTimedInRadicaleHref) &&
      radicaleTimeRangeQuery.body.includes(timedUid) &&
      radicaleTimeRangeQuery.body.includes("calendar-data"),
    `status ${radicaleTimeRangeQuery.status}`,
  );

  // ---- Radicale ETag conditional update -----------------------------------
  const staleRadicaleBody = buildVtodo({
    uid: radicaleUid,
    summary: `${radicaleSummary} stale should not apply`,
    description: radicaleDescription,
    dueLine: radicaleDueLine,
    priority: "3",
    categories: radicaleCategories,
    sequence: 1,
    alarm: "-PT45M",
  });
  const radicaleStalePut = await httpRequest(
    radicale.baseUrl,
    "PUT",
    radicalePath,
    {
      auth: radicale.auth,
      headers: { "if-match": '"stale-interop-etag"' },
      body: staleRadicaleBody,
    },
  );
  check(
    "radicale stale If-Match PUT is rejected 412",
    radicaleStalePut.status === 412,
    `status ${radicaleStalePut.status}`,
  );
  const radicaleAfterStale = await httpRequest(
    radicale.baseUrl,
    "GET",
    radicalePath,
    { auth: radicale.auth },
  );
  check(
    "radicale stale write did not mutate the resource",
    radicaleAfterStale.status === 200 &&
      radicaleAfterStale.etag === radicaleOriginEtag &&
      parseIcsVtodo(radicaleAfterStale.body).summary === radicaleSummary,
    `status ${radicaleAfterStale.status} etagChanged=${radicaleAfterStale.etag !== radicaleOriginEtag}`,
  );

  const updatedRadicaleSummary = `${radicaleSummary} updated`;
  const updatedRadicaleDescription = "Updated in Radicale";
  const updatedRadicaleBody = buildVtodo({
    uid: radicaleUid,
    summary: updatedRadicaleSummary,
    description: updatedRadicaleDescription,
    dueLine: radicaleDueLine,
    priority: "5",
    categories: ["Interop", "Updated"],
    sequence: 1,
    alarm: "-PT15M",
  });
  const radicaleIfMatchPut = await httpRequest(
    radicale.baseUrl,
    "PUT",
    radicalePath,
    {
      auth: radicale.auth,
      headers: { "if-match": radicaleOriginEtag },
      body: updatedRadicaleBody,
    },
  );
  check(
    "radicale current If-Match PUT returns 204",
    radicaleIfMatchPut.status === 204,
    `status ${radicaleIfMatchPut.status}`,
  );
  const updatedRadicaleGet = await httpRequest(
    radicale.baseUrl,
    "GET",
    radicalePath,
    { auth: radicale.auth },
  );
  check(
    "radicale updated resource has a fresh ETag and applied fields",
    updatedRadicaleGet.status === 200 &&
      Boolean(updatedRadicaleGet.etag) &&
      updatedRadicaleGet.etag !== radicaleOriginEtag &&
      parseIcsVtodo(updatedRadicaleGet.body).summary ===
        updatedRadicaleSummary &&
      parseIcsVtodo(updatedRadicaleGet.body).description ===
        updatedRadicaleDescription,
    `status ${updatedRadicaleGet.status} etagChanged=${updatedRadicaleGet.etag !== radicaleOriginEtag}`,
  );
  checkVtodo("radicale updated VTODO GET", updatedRadicaleGet.body, {
    uid: radicaleUid,
    summary: updatedRadicaleSummary,
    description: updatedRadicaleDescription,
    due: { kind: "utc", value: "20310315T143000Z" },
    status: "NEEDS-ACTION",
    priority: "5",
    sequence: "1",
    categories: ["Updated", "Interop"],
    alarms: ["-PT15M"],
    vtimezone: false,
  });
  const updatedRadicaleEtag = updatedRadicaleGet.etag;

  // ---- Delete + 404 on both servers ---------------------------------------
  const morrowDelete = await httpRequest(morrow.baseUrl, "DELETE", allDayPath, {
    auth: morrow.auth,
    headers: { "if-match": updatedAllDayEtag },
  });
  check(
    "morrow DELETE with If-Match returns 204",
    morrowDelete.status === 204,
    `status ${morrowDelete.status}`,
  );
  const morrowDeletedGet = await httpRequest(morrow.baseUrl, "GET", allDayPath, {
    auth: morrow.auth,
  });
  check(
    "morrow deleted resource GET returns 404",
    morrowDeletedGet.status === 404,
    `status ${morrowDeletedGet.status}`,
  );

  const radicaleDelete = await httpRequest(
    radicale.baseUrl,
    "DELETE",
    radicalePath,
    {
      auth: radicale.auth,
      headers: { "if-match": updatedRadicaleEtag },
    },
  );
  check(
    "radicale DELETE with If-Match returns 200/204",
    radicaleDelete.status === 200 || radicaleDelete.status === 204,
    `status ${radicaleDelete.status}`,
  );
  const radicaleDeletedGet = await httpRequest(
    radicale.baseUrl,
    "GET",
    radicalePath,
    { auth: radicale.auth },
  );
  check(
    "radicale deleted resource GET returns 404",
    radicaleDeletedGet.status === 404,
    `status ${radicaleDeletedGet.status}`,
  );
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
for (const arg of args) {
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
  console.error(`Unknown argument: ${arg}`);
  console.error(USAGE);
  process.exit(2);
}

const envUrl = process.env.MORROW_URL?.trim();
const envToken = process.env.MORROW_CALDAV_TOKEN?.trim();
if ((envUrl && !envToken) || (!envUrl && envToken)) {
  console.error(
    "FAIL environment: set both MORROW_URL and MORROW_CALDAV_TOKEN to reuse a running Morrow server, or neither to start an isolated one.",
  );
  process.exit(2);
}
if (envUrl && envToken) {
  try {
    reuseMorrowSettings = {
      baseUrl: validateMorrowUrl(envUrl),
      token: envToken,
    };
  } catch (error) {
    console.error(
      `FAIL environment: MORROW_URL must be a safe http(s) origin (no path, query, fragment, or credentials): ${error instanceof Error ? error.message : String(error)}.`,
    );
    process.exit(2);
  }
}

try {
  await run();
} catch (error) {
  if (!signalCleanupPromise) {
    fail += 1;
    let message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.cause instanceof Error) {
      message += ` (${error.cause.message})`;
    }
    console.log(`FAIL interop run aborted — ${message}`);
  }
} finally {
  let cleanupResult = await cleanup();
  if (!signalCleanupPromise && !cleanupResult.ok) {
    // State for failed removals is retained; give transient Docker/FS errors
    // one fresh attempt before reporting failure.
    console.error("WARN cleanup: retrying cleanup once after partial failure");
    await sleep(300);
    cleanupResult = await cleanup();
  }
  if (!signalCleanupPromise && !cleanupResult.ok) {
    fail += 1;
    console.log(
      "FAIL cleanup: throwaway resources were not fully removed (see WARN cleanup lines above)",
    );
  }
}

if (signalCleanupPromise) {
  // Signal handler owns the exit code (130/143/129) once cleanup finishes.
  await signalCleanupPromise;
}

if (fail > 0) {
  console.error(
    `CalDAV Radicale interop: ${fail} failure(s), ${pass} passed.`,
  );
  process.exit(1);
}
console.log(`CalDAV Radicale interop: all ${pass} checks passed.`);

/**
 * Capture tokens + quick capture (v0.2).
 *
 * Personal tokens let Shortcuts, Siri, a voice shortcut, or a browser
 * bookmark create a reminder without a session cookie. The token is shown
 * once, stored only as SHA-256, and can be revoked from Settings. This is a
 * deliberately narrow write surface: it can create one parsed task and
 * nothing else.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "@morrow/db";
import {
  deriveReminder,
  initialSortKey,
  isValidTimeZone,
  newId,
  nowIso,
  taskTitleSchema,
  uuidSchema,
} from "@morrow/shared";
import { authenticateRequest, isStepUpFresh, sha256Hex } from "./auth.js";
import { checkIdempotencyKey, publishAfterCommit, writeActivityTx } from "./httpSupport.js";
import { taskMutationService } from "./taskWrites.js";
import {
  INVALID_CAPTURE_TEXT_CODE,
  invalidCaptureTextDetail,
  parseCapture,
} from "./captureParse.js";
import { badRequest, forbidden, notFound, sendProblem, unauthorized } from "./errors.js";
import { defaultRemindTimeSetting } from "./tasks.js";

const MAX_TOKENS = 20;
/** New credentials are bounded; legacy rows stay NULL until rotated. */
const TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export type CaptureTokenKind = "capture" | "caldav";

const createSchema = z.object({
  id: uuidSchema.optional(),
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["capture", "caldav"]).optional(),
});

const quickSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  timezone: z.string().trim().max(64).optional(),
});

const emailSchema = z.object({
  subject: z.string().max(500).optional(),
  text: z.string().max(20_000).optional(),
  html: z.string().max(100_000).optional(),
  from: z.string().max(500).optional(),
  messageId: z.string().max(1000).optional(),
  message_id: z.string().max(1000).optional(),
  "message-id": z.string().max(1000).optional(),
  "Message-ID": z.string().max(1000).optional(),
  "Message-Id": z.string().max(1000).optional(),
  providerMessageId: z.string().max(1000).optional(),
  headers: z
    .union([z.string().max(100_000), z.record(z.string(), z.unknown())])
    .optional(),
});

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  hellip: "\u2026",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bull: "\u2022",
  middot: "\u00b7",
  times: "\u00d7",
  divide: "\u00f7",
  deg: "\u00b0",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
};

/**
 * Decode common named and numeric HTML character references in one linear
 * pass. Unknown or invalid references stay literal; decoding is not
 * recursive (`&amp;lt;` -> `&lt;`).
 */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]{1,31});/g,
    (match, entity: string) => {
      if (entity.startsWith("#")) {
        const hex = entity[1] === "x" || entity[1] === "X";
        const codePoint = Number.parseInt(
          entity.slice(hex ? 2 : 1),
          hex ? 16 : 10,
        );
        if (
          !Number.isFinite(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return match;
        }
        // Invisible no-break space acts as a normal word separator in mail
        // bodies and subjects; whitespace normalization collapses it either
        // way, and converting here keeps subject text tidy too.
        return String.fromCodePoint(codePoint === 0xa0 ? 0x20 : codePoint);
      }
      return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

/** ASCII-only lowercase that preserves string length/index alignment. */
function asciiLower(input: string): string {
  return input.replace(/[A-Z]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 32),
  );
}

/** Find the closing `>` of a tag while respecting quoted attribute values. */
function findHtmlTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return index;
    }
  }
  return -1;
}

/**
 * Linear HTML-to-text conversion for inbound mail bodies. A single forward
 * scanner removes `<script>`/`<style>` blocks (including unclosed ones), tags
 * and comments, decodes entities, then collapses whitespace. Unlike the old
 * lazy-regex pass, repeated unclosed tags or `<` characters cannot cause
 * quadratic backtracking on the 100k-character `html` field.
 */
export function htmlToText(html: string): string {
  if (html === "") return "";
  const lower = asciiLower(html);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < html.length) {
    const lt = html.indexOf("<", cursor);
    if (lt === -1) {
      parts.push(html.slice(cursor));
      break;
    }
    if (lt > cursor) parts.push(html.slice(cursor, lt));
    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      cursor = commentEnd === -1 ? html.length : commentEnd + 3;
      parts.push(" ");
      continue;
    }
    const tagEnd = findHtmlTagEnd(html, lt + 1);
    if (tagEnd === -1) {
      // A bare '<' with no closing '>' is text, not a tag.
      parts.push(html.slice(lt));
      break;
    }
    let nameStart = lt + 1;
    let closing = false;
    if (html[nameStart] === "/") {
      closing = true;
      nameStart += 1;
    }
    let nameEnd = nameStart;
    while (nameEnd < html.length) {
      const code = html.charCodeAt(nameEnd);
      const isNameChar =
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 58 ||
        code === 45;
      if (!isNameChar) break;
      nameEnd += 1;
    }
    const tagName = lower.slice(nameStart, nameEnd);
    const selfClosing = html[tagEnd - 1] === "/";
    if (!closing && !selfClosing && (tagName === "script" || tagName === "style")) {
      const closeNeedle = `</${tagName}`;
      let closeStart = lower.indexOf(closeNeedle, tagEnd + 1);
      while (closeStart !== -1) {
        const after = lower[closeStart + closeNeedle.length];
        if (
          after === undefined ||
          after === ">" ||
          after === "/" ||
          /\s/.test(after)
        ) {
          break;
        }
        closeStart = lower.indexOf(closeNeedle, closeStart + 1);
      }
      if (closeStart === -1) {
        // Unclosed raw-text element: its content is not visible mail text.
        cursor = html.length;
        parts.push(" ");
        break;
      }
      const closeEnd = findHtmlTagEnd(
        html,
        closeStart + closeNeedle.length,
      );
      cursor = closeEnd === -1 ? html.length : closeEnd + 1;
      parts.push(" ");
      continue;
    }
    cursor = tagEnd + 1;
    parts.push(" ");
  }
  return decodeHtmlEntities(parts.join(""))
    .replace(/\s+/g, " ")
    .trim();
}

interface CaptureTokenRow {
  id: string;
  user_id: string;
  name: string;
  kind: CaptureTokenKind;
  token_hash: string;
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

function tokenFromRequest(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header === "string" && /^Bearer\s+/i.test(header)) {
    return header.replace(/^Bearer\s+/i, "").trim();
  }
  const custom = req.headers["x-morrow-token"];
  return typeof custom === "string" && custom.trim() ? custom.trim() : null;
}

/** Scope tokens by purpose: capture/email never accepts a CalDAV credential. */
function tokenOwner(
  raw: string,
  kind: CaptureTokenKind = "capture",
): CaptureTokenRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM capture_tokens
        WHERE token_hash = ? AND kind = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(sha256Hex(raw), kind, nowIso()) as CaptureTokenRow | undefined;
  return row ?? null;
}

function authed(req: FastifyRequest, reply: FastifyReply) {
  const auth = authenticateRequest(req);
  if (!auth) {
    unauthorized(req, reply);
    return null;
  }
  return auth;
}

function publicToken(row: CaptureTokenRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  };
}

/** Mailgun/SendGrid/Cloudflare style `Message-ID` extraction. */
export function providerMessageId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const directKeys = [
    "messageId",
    "message_id",
    "message-id",
    "Message-ID",
    "Message-Id",
    "providerMessageId",
  ];
  for (const key of directKeys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const headers = record["headers"];
  if (typeof headers === "string") {
    for (const line of headers.split(/\r?\n/)) {
      const match = /^message-id\s*:\s*(.+)$/i.exec(line.trim());
      if (match?.[1]?.trim()) return match[1].trim();
    }
  } else if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(
      headers as Record<string, unknown>,
    )) {
      if (key.toLowerCase() === "message-id") {
        if (typeof value === "string" && value.trim()) return value.trim();
        if (Array.isArray(value) && typeof value[0] === "string") {
          return value[0].trim();
        }
      }
    }
  }
  return null;
}

export class CaptureConflictError extends Error {
  readonly code = "idempotency_conflict";
  constructor() {
    super("That idempotency key was already used with a different payload.");
    this.name = "CaptureConflictError";
  }
}

export class CaptureInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CaptureInputError";
    this.code = code;
  }
}

interface CaptureDedupe {
  scope: "quick" | "email";
  /** Stable provider message id or caller Idempotency-Key. */
  key: string;
  /** Hash of the parsed payload so key reuse with new text fails closed. */
  payloadHash: string;
}

interface CaptureOutcome {
  task: Record<string, unknown>;
  parsed: ReturnType<typeof parseCapture>;
  replayed: boolean;
}

function captureOperationId(
  tokenId: string,
  scope: "quick" | "email",
  key: string,
): string {
  return `capture:${scope}:${tokenId}:${sha256Hex(key)}`;
}

/** The shared parser's all-day reminder default (packages/shared/src/capture.ts). */
const PARSER_DEFAULT_ALL_DAY_REMINDER_TIME = "09:00:00";

/**
 * Effective `reminder_time_local` for a captured task.
 *
 * Creation-time `defaultRemindTime` parity with direct POST /api/tasks: the
 * parser's all-day "09:00:00" is always its default (an explicit
 * reminder-at-time phrase on an all-day task parses as a timed task instead),
 * so a valid setting replaces exactly that value before derivation and
 * persistence. Anything else is returned untouched: a non-default
 * `reminderTimeLocal`, any timed parse, and any parse carrying an explicit
 * `remindAt`. Exported for unit coverage of the preservation cases the
 * parser itself cannot produce.
 */
export function effectiveCaptureReminderTimeLocal(
  parsed: {
    allDay: boolean;
    remindAt: string | null;
    reminderTimeLocal: string | null;
  },
  defaultRemindTime: string | null,
): string | null {
  if (
    parsed.allDay &&
    parsed.remindAt === null &&
    parsed.reminderTimeLocal === PARSER_DEFAULT_ALL_DAY_REMINDER_TIME &&
    defaultRemindTime !== null
  ) {
    return defaultRemindTime;
  }
  return parsed.reminderTimeLocal;
}

function createCapturedTask(
  token: CaptureTokenRow,
  text: string,
  timezone: string | undefined,
  dedupe: CaptureDedupe | null,
): CaptureOutcome | null {
  const user = getDb()
    .prepare("SELECT * FROM users WHERE id = ? AND deleted_at IS NULL")
    .get(token.user_id) as
    | { id: string; timezone: string }
    | undefined;
  if (!user) return null;
  if (timezone && !isValidTimeZone(timezone)) {
    throw new CaptureInputError(
      "unknown_timezone",
      "That timezone is not a recognized IANA timezone.",
    );
  }
  const explicitTimezone =
    typeof timezone === "string" && timezone.trim() !== ""
      ? timezone
      : undefined;
  const tz = explicitTimezone || user.timezone || "UTC";
  // Only an explicitly supplied capture timezone pins the task. Without one,
  // the resolved account zone is used for parsing/derivation but the stored
  // task inherits future account timezone changes (timezone = NULL).
  const storedTimezone = explicitTimezone ?? null;
  let capture: ReturnType<typeof parseCapture>;
  try {
    capture = parseCapture(text, tz);
  } catch (err) {
    // Narrow mapping (same as /api/capture/parse): the parser's RangeErrors
    // on user text are input errors — become the typed CaptureInputError
    // the handlers map to 400. Other errors propagate as programming faults.
    if (err instanceof RangeError) {
      throw new CaptureInputError(
        INVALID_CAPTURE_TEXT_CODE,
        invalidCaptureTextDetail(err),
      );
    }
    throw err;
  }
  const validatedTitle = taskTitleSchema.safeParse(capture.title);
  if (!validatedTitle.success) {
    throw new CaptureInputError(
      "invalid_title",
      validatedTitle.error.issues[0]?.message ?? "Invalid task title.",
    );
  }
  let listId: string | null = null;
  if (capture.listName) {
    const list = getDb()
      .prepare(
        `SELECT l.id, l.is_inbox FROM lists l
          WHERE l.deleted_at IS NULL
            AND lower(l.name) = lower(?)
            AND (
              l.user_id = ?
              OR EXISTS (
                SELECT 1 FROM list_members lm
                 WHERE lm.list_id = l.id AND lm.user_id = ?
              )
            )
          ORDER BY (l.user_id = ?) DESC, l.created_at ASC
          LIMIT 1`,
      )
      .get(capture.listName, user.id, user.id, user.id) as
      | { id: string; is_inbox: number | boolean }
      | undefined;
    // The inbox is virtual: store `list_id = NULL` for it (D1).
    const inbox = list?.is_inbox === 1 || list?.is_inbox === true;
    listId = list && !inbox ? list.id : null;
  }
  // Same creation-time default as POST /api/tasks (see tasks.ts): swap the
  // parser's all-day default for the `defaultRemindTime` setting when one is
  // stored, feeding both derivation (a parsed offset still applies on top,
  // and an explicit `remindAt` still wins there) and the persisted
  // `reminder_time_local`, so later re-arms keep the creation-time value.
  // `defaultRemindTimeSetting()` reads the single workspace-global settings
  // row — there is no per-user settings table — which is the same source
  // direct creation uses for the task owner. The parser output returned to
  // callers (`parsed`) is left as-is.
  const effectiveReminderTimeLocal = effectiveCaptureReminderTimeLocal(
    capture,
    defaultRemindTimeSetting(user.id),
  );
  const derived = deriveReminder({
    dueAt: capture.dueAt,
    dueDate: capture.dueDate,
    allDay: capture.allDay,
    timezone: storedTimezone,
    fallbackTimezone: tz,
    reminderTimeLocal: effectiveReminderTimeLocal,
    // A parsed `remind me 15m before` offset (-15) must survive into
    // derivation/re-arming. No double-shift: when the parser already
    // shifted its absolute `remindAt`, `deriveReminder` treats that
    // explicit instant as winning and does not apply the offset again
    // (same precedence as tasks.ts create); the offset is only applied
    // here when there is no explicit remindAt (e.g. all-day tasks).
    remindOffsetMinutes: capture.remindOffsetMinutes ?? 0,
    explicitRemindAt: capture.remindAt ?? undefined,
    rrule: capture.rrule,
    dtstartLocal: capture.dtstartLocal,
  });
  const id = newId();
  const now = nowIso();
  const row = {
    id,
    user_id: user.id,
    list_id: listId,
    title: validatedTitle.data,
    notes: null,
    ical_uid: `${id}@morrow`,
    caldav_href: `${id}.ics`,
    status: "open",
    priority: capture.priority,
    due_at: capture.dueAt,
    due_date: capture.dueDate,
    all_day: capture.allDay ? 1 : 0,
    timezone: storedTimezone,
    remind_at: capture.remindAt ?? derived.remindAt,
    reminder_time_local: effectiveReminderTimeLocal,
    remind_offset_minutes:
      capture.remindOffsetMinutes ??
      (capture.dueAt != null || capture.dueDate != null ? 0 : null),
    snoozed_until: null,
    dtstart_local: capture.dtstartLocal,
    next_occurrence_at: derived.nextOccurrenceAt,
    next_occurrence_local: derived.nextOccurrenceLocal,
    occurrence_seq: derived.occurrenceSeq,
    rrule: capture.rrule,
    recurrence_until_utc: null,
    recurrence_until_date: null,
    recurrence_count: null,
    wkst: null,
    recurrence_mode: "schedule",
    clamp_policy: "skip",
    series_ended_at: null,
    missed_count: 0,
    completed_at: null,
    sort_key: initialSortKey(),
    created_by: "capture-token",
    updated_by: "capture-token",
    rev: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const opId = dedupe
    ? captureOperationId(token.id, dedupe.scope, dedupe.key)
    : null;
  const db = getDb();
  const tx = db.transaction((): CaptureOutcome => {
    if (opId && dedupe) {
      const prior = db
        .prepare(
          "SELECT result_json, payload_hash FROM operations WHERE op_id = ?",
        )
        .get(opId) as
        | { result_json: string; payload_hash: string | null }
        | undefined;
      if (prior) {
        if (prior.payload_hash && prior.payload_hash !== dedupe.payloadHash) {
          throw new CaptureConflictError();
        }
        const parsed = JSON.parse(prior.result_json) as {
          task?: Record<string, unknown>;
          parsed?: ReturnType<typeof parseCapture>;
        };
        if (parsed.task && parsed.parsed) {
          return { task: parsed.task, parsed: parsed.parsed, replayed: true };
        }
      }
    }
    taskMutationService.insertRow(row);
    db.prepare("UPDATE capture_tokens SET last_used_at = ? WHERE id = ?").run(
      now,
      token.id,
    );
    if (opId && dedupe) {
      db.prepare(
        `INSERT OR IGNORE INTO operations
           (op_id, kind, entity_id, base_rev, payload_hash, result_json, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        opId,
        "capture",
        id,
        dedupe.payloadHash,
        JSON.stringify({ task: row, parsed: capture }),
        now,
      );
    }
    writeActivityTx({
      batchId: newId(),
      opId,
      actorId: user.id,
      actor: "capture-token",
      action: "task.create",
      entityType: "task",
      entityId: id,
      before: null,
      after: row,
      summary: `created task "${row.title}" via quick capture`,
    });
    return { task: row, parsed: capture, replayed: false };
  });
  const outcome = tx();
  if (!outcome.replayed) {
    publishAfterCommit({
      type: "task.create",
      entityKind: "task",
      entityId: id,
      rev: 1,
    });
  }
  return outcome;
}

/**
 * Pull the addr-spec out of a From header. A payload may send
 * `Name <user@domain>`; comparing the raw header against the allowlist would
 * reject a legitimate sender.
 */
export function extractAddrSpec(from: string): string {
  const trimmed = from.trim();
  // Fail closed: exactly one bare address, or one display-name + one address.
  // An unanchored match accepted "<allowed@…>, <attacker@…>" by returning the
  // first address, letting a multi-address header pass the allowlist.
  const angled =
    /^(?:[^<>,]*<\s*([^<>\s@]+@[^<>\s@]+)\s*>\s*|([^<>\s@]+@[^<>\s@]+))$/.exec(
      trimmed,
    );
  return angled?.[1] ?? angled?.[2] ?? "";
}

export async function registerCaptureTokenRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get("/api/capture/tokens", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const rows = getDb()
      .prepare(
        `SELECT * FROM capture_tokens
          WHERE user_id = ? AND revoked_at IS NULL
          ORDER BY created_at DESC`,
      )
      .all(auth.user.id) as CaptureTokenRow[];
    return reply.send({ tokens: rows.map(publicToken) });
  });

  app.post(
    "/api/capture/tokens",
    { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      const auth = authed(req, reply);
      if (!auth) return reply;
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return badRequest(req, reply, "Invalid capture token.", "invalid_token");
      }
      const kind = parsed.data.kind ?? "capture";
      // A CalDAV token is a read/write credential for the whole task database.
      // Minting one from a session alone would let a stolen cookie outlive its
      // own expiry, so the password must be re-proven first.
      if (kind === "caldav" && !isStepUpFresh(auth.session)) {
        return forbidden(
          req,
          reply,
          "step_up_required",
          "Confirm your password before creating a CalDAV token.",
        );
      }
      const count = getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM capture_tokens
            WHERE user_id = ? AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(auth.user.id, nowIso()) as { n: number };
      if (count.n >= MAX_TOKENS) {
        return badRequest(
          req,
          reply,
          `At most ${MAX_TOKENS} capture tokens can be active.`,
          "too_many_tokens",
        );
      }
      const raw = `morrow_${crypto.randomBytes(24).toString("base64url")}`;
      const id = parsed.data.id ?? newId();
      const now = nowIso();
      // Bounded for new credentials; NULL legacy rows keep working until the
      // operator rotates them.
      const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
      try {
        getDb()
          .prepare(
            `INSERT INTO capture_tokens
               (id, user_id, name, kind, token_hash, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            auth.user.id,
            parsed.data.name,
            kind,
            sha256Hex(raw),
            expiresAt,
            now,
          );
      } catch (err) {
        if (
          err instanceof Error &&
          /UNIQUE constraint failed/.test(err.message)
        ) {
          return sendProblem(req, reply, 409, "Conflict", {
            detail: "A token with that id already exists.",
            code: "token_exists",
          });
        }
        throw err;
      }
      const row = getDb()
        .prepare("SELECT * FROM capture_tokens WHERE id = ?")
        .get(id) as CaptureTokenRow;
      return reply.code(201).send({
        ...publicToken(row),
        token: raw,
        note:
          kind === "caldav"
            ? "Copy this CalDAV password now. It cannot create capture/email tasks."
            : "Copy this capture token now. It cannot be used for CalDAV.",
      });
    },
  );

  app.delete("/api/capture/tokens/:id", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const row = getDb()
      .prepare(
        "SELECT * FROM capture_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      )
      .get(id, auth.user.id) as CaptureTokenRow | undefined;
    if (!row) return notFound(req, reply);
    getDb()
      .prepare("UPDATE capture_tokens SET revoked_at = ? WHERE id = ?")
      .run(nowIso(), id);
    return reply.send({ ok: true, id });
  });

  /**
   * Token-authenticated quick capture. Intended for Shortcuts / a voice
   * shortcut: POST { "text": "call Sam tomorrow at 9 #p2 @Work" }.
   */
  app.post(
    "/api/capture/quick",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const raw = tokenFromRequest(req);
      if (!raw) {
        return unauthorized(
          req,
          reply,
          "missing_token",
          "Send Authorization: Bearer <capture token>.",
        );
      }
      const token = tokenOwner(raw, "capture");
      if (!token) {
        return unauthorized(req, reply, "invalid_token", "Invalid capture token.");
      }
      const parsed = quickSchema.safeParse(req.body);
      if (!parsed.success) {
        return badRequest(req, reply, "Invalid quick capture.", "invalid_capture");
      }
      const checkedKey = checkIdempotencyKey(req, reply);
      if (!checkedKey.ok) return reply;
      const key = checkedKey.key;
      const dedupe = key
        ? {
            scope: "quick" as const,
            key,
            payloadHash: sha256Hex(
              JSON.stringify({
                text: parsed.data.text,
                timezone: parsed.data.timezone ?? null,
              }),
            ),
          }
        : null;
      let result: CaptureOutcome | null;
      try {
        result = createCapturedTask(
          token,
          parsed.data.text,
          parsed.data.timezone,
          dedupe,
        );
      } catch (error) {
        if (error instanceof CaptureConflictError) {
          return sendProblem(req, reply, 409, "Conflict", {
            detail: error.message,
            code: error.code,
          });
        }
        if (error instanceof CaptureInputError) {
          return badRequest(req, reply, error.message, error.code);
        }
        throw error;
      }
      if (!result) return unauthorized(req, reply);
      const response = reply.code(result.replayed ? 200 : 201);
      if (result.replayed) response.header("idempotent-replayed", "true");
      return response.send({ task: result.task, parsed: result.parsed });
    },
  );

  /**
   * Inbound email webhook (Mailgun/SendGrid/Cloudflare Email Workers or any
   * service that can POST JSON). The subject becomes the reminder title and
   * the body is parsed for dates/lists/priority, so "Dentist tomorrow 9am"
   * in a subject works without a separate UI.
   */
  app.post(
    "/api/inbound/email",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const query = req.query as { token?: unknown } | undefined;
      // A repeated `token` parses to an array and would crash `.trim()`.
      // Reject it like other scalar dup params (400 problem+json) instead
      // of falling back to the header token.
      if (query?.token !== undefined && typeof query.token !== "string") {
        return badRequest(
          req,
          reply,
          "token must appear at most once.",
          "invalid_request",
        );
      }
      const raw = query?.token?.trim() || tokenFromRequest(req);
      if (!raw) {
        return unauthorized(
          req,
          reply,
          "missing_token",
          "Send ?token=<capture token> or Authorization: Bearer <token>.",
        );
      }
      const token = tokenOwner(raw, "capture");
      if (!token) return unauthorized(req, reply, "invalid_token", "Invalid capture token.");
      const parsed = emailSchema.safeParse(req.body);
      if (!parsed.success) {
        return badRequest(req, reply, "Invalid email payload.", "invalid_email");
      }
      const allowed = (process.env["EMAIL_ALLOWED_FROM"] ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
      if (allowed.length > 0) {
        const from = extractAddrSpec(parsed.data.from ?? "").toLowerCase();
        // Fail closed: when the allowlist is configured, a payload without a
        // sender does not get a pass.
        if (!from || !allowed.includes(from)) {
          return forbidden(
            req,
            reply,
            "email_sender_not_allowed",
            "That sender is not in EMAIL_ALLOWED_FROM.",
          );
        }
      }
      const subject = parsed.data.subject
        ? decodeHtmlEntities(parsed.data.subject)
        : undefined;
      const plain = parsed.data.text?.trim() ?? "";
      const htmlText = parsed.data.html ? htmlToText(parsed.data.html) : "";
      const body = [subject, plain || htmlText]
        .filter((value) => value && value.trim() !== "")
        .join("\n")
        .slice(0, 2000);
      if (!body) {
        return badRequest(req, reply, "Email had no subject or body.", "empty_email");
      }
      // Provider retries reuse Message-ID (Mailgun/SendGrid) or, for generic
      // senders, the caller can send Idempotency-Key. A missing id has no safe
      // dedupe key: two genuinely identical emails may be intentional.
      let dedupeKey = providerMessageId(parsed.data);
      if (!dedupeKey) {
        const checkedKey = checkIdempotencyKey(req, reply);
        if (!checkedKey.ok) return reply;
        dedupeKey = checkedKey.key;
      }
      const dedupe = dedupeKey
        ? {
            scope: "email" as const,
            key: dedupeKey,
            payloadHash: sha256Hex(
              JSON.stringify({
                subject: parsed.data.subject ?? null,
                body,
                from: parsed.data.from ?? null,
              }),
            ),
          }
        : null;
      let result: CaptureOutcome | null;
      try {
        result = createCapturedTask(token, body, undefined, dedupe);
      } catch (error) {
        // Same typed-input mapping as quick capture: parser input errors
        // (e.g. NUL in subject/body) are 400s, not 500s.
        if (error instanceof CaptureInputError) {
          return badRequest(req, reply, error.message, error.code);
        }
        if (error instanceof CaptureConflictError) {
          return sendProblem(req, reply, 409, "Conflict", {
            detail: error.message,
            code: error.code,
          });
        }
        throw error;
      }
      if (!result) return unauthorized(req, reply);
      const response = reply.code(result.replayed ? 200 : 201);
      if (result.replayed) response.header("idempotent-replayed", "true");
      return response.send({ task: result.task, parsed: result.parsed });
    },
  );
}

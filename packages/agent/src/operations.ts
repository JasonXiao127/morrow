/**
 * MCP/Hermes operation normalization (v1.1).
 *
 * Models speak in user-facing operations (`create_item`, `listName`,
 * `dueDate` + `remindTime`, `repeat`). The proposal engine speaks in the
 * existing domain operations and UTC instants. This module is the single
 * translation layer for both `morrow_propose_changes` and the in-app Hermes
 * pocket, so a malformed model call fails with the same typed errors.
 */
import {
  assertValidRecurrence,
  newId,
  resolveWallTime,
  wallDateInZone,
  wallTimeInZone,
} from "@morrow/shared";
import {
  AgentError,
  type ProposalOperation,
  type TaskUpdateInput,
  type TaskView,
} from "./types.js";
import type { TaskStore } from "./store.js";
import { joinNotes, MAX_NOTE_CHARS } from "./util.js";

export const ITEM_OPERATION_KINDS = [
  "create_item",
  "update_item",
  "complete_item",
  "delete_item",
  "create_list",
  "update_task_note",
  "uncomplete_task",
  "update_daily_note",
  "update_list_note",
] as const;

export type ItemOperationKind = (typeof ITEM_OPERATION_KINDS)[number];

export interface NormalizeOptions {
  timezone?: string;
  /** Local date used when only a remindTime is supplied. */
  localDate?: string;
  /** Reject operations above the per-proposal ceiling. */
  maxOperations?: number;
}

function asRecord(value: unknown, index: number): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentError(
      "invalid_arguments",
      `Operation ${index + 1} must be an object.`,
      400,
    );
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  return value.trim() === "" ? null : value.trim();
}

function isWallDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function normalizeTime(value: string): string {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) {
    throw new AgentError("invalid_time", "remindTime must be HH:mm.", 400);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) {
    throw new AgentError("invalid_time", "remindTime must be a valid HH:mm.", 400);
  }
  return `${match[1]}:${match[2]}:${String(seconds).padStart(2, "0")}`;
}

export function repeatToRrule(repeat: unknown): string | null {
  if (repeat === undefined || repeat === null) return null;
  if (typeof repeat !== "string") {
    throw new AgentError(
      "invalid_repeat",
      "repeat must be none|daily|weekly|monthly or an RRULE.",
      400,
    );
  }
  const value = repeat.trim().toLowerCase();
  if (!value || value === "none" || value === "off" || value === "never") {
    return null;
  }
  if (value === "daily") return "FREQ=DAILY";
  if (value === "weekdays") return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
  if (value === "weekly") return "FREQ=WEEKLY";
  if (value === "monthly") return "FREQ=MONTHLY";
  if (value === "yearly") return "FREQ=YEARLY";
  // An explicit RRULE is passed through; the store validates it.
  if (value.includes("freq=")) return repeat.trim().toUpperCase();
  throw new AgentError(
    "invalid_repeat",
    "repeat must be none|daily|weekly|monthly or an RRULE.",
    400,
  );
}

function localDateTimeFor(
  dueDate: string,
  remindTime: string | null | undefined,
  timezone: string,
): string {
  const wall = `${dueDate}T${normalizeTime(remindTime ?? "09:00")}`;
  return resolveWallTime(wall, timezone).wall.slice(0, 19);
}

interface ScheduleBits {
  dueAt?: string | null;
  dueDate?: string | null;
  allDay?: boolean;
  timezone?: string;
  remindAt?: string | null;
  reminderTimeLocal?: string | null;
  remindOffsetMinutes?: number | null;
  rrule?: string | null;
  dtstartLocal?: string | null;
}

/**
 * Convert user-facing scheduling fields into stored task columns.
 *
 * - date only -> all-day date task
 * - date + time -> timed task anchored to the local wall clock
 * - time only -> today (or the supplied fallback local date)
 */
export function scheduleFields(
  input: {
    dueDate?: string | null;
    remindTime?: string | null;
    repeat?: string | null;
  },
  timezone: string,
  fallbackDate: string,
  options: { fallbackTime?: string } = {},
): ScheduleBits {
  const bits: ScheduleBits = {};
  const rawDate = input.dueDate;
  if (rawDate !== undefined && rawDate !== null && typeof rawDate !== "string") {
    throw new AgentError("invalid_date", "dueDate must be YYYY-MM-DD.", 400);
  }
  if (
    input.remindTime !== undefined &&
    input.remindTime !== null &&
    typeof input.remindTime !== "string"
  ) {
    throw new AgentError("invalid_time", "remindTime must be HH:mm.", 400);
  }
  const remindCleared = input.remindTime === null;
  const remindTime =
    typeof input.remindTime === "string" ? input.remindTime.trim() : null;
  if (remindCleared) {
    // Explicit null means "no reminder", not "leave the old clock in place".
    bits.reminderTimeLocal = null;
    bits.remindAt = null;
  } else if (remindTime !== null) {
    bits.reminderTimeLocal = normalizeTime(remindTime);
  }

  let effectiveDate: string | null | undefined =
    rawDate === undefined ? undefined : rawDate;
  if (effectiveDate === null) {
    bits.dueDate = null;
    bits.dueAt = null;
    bits.allDay = false;
  } else if (typeof effectiveDate === "string") {
    if (!isWallDate(effectiveDate)) {
      throw new AgentError("invalid_date", "dueDate must be YYYY-MM-DD.", 400);
    }
    if (remindTime) {
      const instant = resolveWallTime(
        `${effectiveDate}T${normalizeTime(remindTime)}`,
        timezone,
      );
      bits.dueAt = instant.instantIso;
      bits.dueDate = null;
      bits.allDay = false;
      bits.remindAt = instant.instantIso;
      bits.timezone = timezone;
    } else {
      bits.dueDate = effectiveDate;
      bits.dueAt = null;
      bits.allDay = true;
      // An all-day date inherits the account timezone: leave the task-level
      // timezone unset so future account-timezone changes rebase its reminder.
    }
  } else if (remindTime) {
    effectiveDate = fallbackDate;
    const instant = resolveWallTime(
      `${effectiveDate}T${normalizeTime(remindTime)}`,
      timezone,
    );
    bits.dueAt = instant.instantIso;
    bits.dueDate = null;
    bits.allDay = false;
    bits.remindAt = instant.instantIso;
    bits.timezone = timezone;
  }

  if (input.repeat !== undefined) {
    const rrule = repeatToRrule(input.repeat);
    bits.rrule = rrule;
    if (rrule) {
      const startDate =
        typeof effectiveDate === "string"
          ? effectiveDate
          : bits.dueAt
            ? wallDateInZone(bits.dueAt, timezone)
            : fallbackDate;
      const startTime =
        remindTime ??
        (bits.dueAt
          ? wallTimeInZone(bits.dueAt, timezone)
          : (options.fallbackTime ?? "09:00"));
      bits.dtstartLocal = localDateTimeFor(startDate, startTime, timezone);
    } else {
      bits.dtstartLocal = null;
    }
  }
  // An explicit RRULE supplied via `repeat` is parsed by the shared
  // validator here, at normalize time, so an invalid rule (e.g.
  // FREQ=BANANA) fails proposal creation instead of sitting pending.
  if (bits.rrule && bits.dtstartLocal) {
    try {
      assertValidRecurrence({
        rrule: bits.rrule as never,
        dtstartLocal: bits.dtstartLocal as never,
        timezone,
        allDay: bits.allDay === true,
        reminderTimeLocal: bits.reminderTimeLocal ?? null,
      });
    } catch (error) {
      throw new AgentError(
        "invalid_recurrence",
        `Invalid recurrence rule: ${
          error instanceof Error ? error.message : "could not be parsed"
        }`,
        400,
      );
    }
  }
  return bits;
}

function safeNormalizedTime(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return normalizeTime(value.slice(0, 8));
  } catch {
    return null;
  }
}

/**
 * The wall date/time of a task's current/live occurrence. Used when a
 * repeat-only update changes just the RRULE: the series must stay anchored to
 * the task's existing wall clock (and current occurrence) instead of
 * silently resetting to 09:00 or rewinding to the original DTSTART.
 */
function existingWallStart(
  existing: TaskView,
  timezone: string,
): { date: string; time: string } {
  const tz = existing.timezone ?? timezone;
  const parseLocal = (
    value: string | null | undefined,
  ): { date: string; time: string } | null => {
    if (!value) return null;
    const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::(\d{2}))?)?/.exec(
      value,
    );
    if (!match || !isWallDate(match[1]!)) return null;
    return {
      date: match[1]!,
      time: match[2]
        ? `${match[2]}:${match[3] ?? "00"}`
        : "",
    };
  };
  const fromInstant = (
    instant: string | null,
  ): { date: string; time: string } | null => {
    if (!instant) return null;
    try {
      return {
        date: wallDateInZone(instant, tz),
        time: wallTimeInZone(instant, tz).slice(0, 8),
      };
    } catch {
      return null;
    }
  };
  const withFallbackTime = (
    date: string,
    time: string,
  ): { date: string; time: string } => {
    if (time) return { date, time: safeNormalizedTime(time) ?? "09:00:00" };
    const hint =
      safeNormalizedTime(existing.reminderTimeLocal) ??
      (existing.dtstartLocal?.includes("T")
        ? safeNormalizedTime(existing.dtstartLocal.slice(11, 19))
        : null);
    return { date, time: hint ?? "09:00:00" };
  };
  if (existing.allDay) {
    const date =
      existing.nextOccurrenceLocal?.slice(0, 10) ??
      existing.dueDate?.slice(0, 10) ??
      existing.dtstartLocal?.slice(0, 10) ??
      null;
    if (date && isWallDate(date)) {
      const time = existing.dtstartLocal?.includes("T")
        ? safeNormalizedTime(existing.dtstartLocal.slice(11, 19))
        : null;
      return { date, time: time ?? "09:00:00" };
    }
  }
  const fromLocal = parseLocal(existing.nextOccurrenceLocal);
  if (fromLocal) return withFallbackTime(fromLocal.date, fromLocal.time);
  const fromNextInstant = fromInstant(existing.nextOccurrenceAt);
  if (fromNextInstant) return fromNextInstant;
  const fromDueAt = fromInstant(existing.dueAt);
  if (fromDueAt) return fromDueAt;
  const fromDtstart = parseLocal(existing.dtstartLocal);
  if (fromDtstart) return withFallbackTime(fromDtstart.date, fromDtstart.time);
  if (existing.dueDate && isWallDate(existing.dueDate.slice(0, 10))) {
    return withFallbackTime(existing.dueDate.slice(0, 10), "");
  }
  const now = new Date();
  try {
    return {
      date: wallDateInZone(now, timezone),
      time: wallTimeInZone(now, timezone).slice(0, 8),
    };
  } catch {
    const iso = now.toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 19) };
  }
}

function resolveListId(
  op: Record<string, unknown>,
  store: TaskStore,
  pendingLists: Map<string, string>,
): string | null | undefined {
  const listId = op["listId"];
  if (listId !== undefined) {
    if (listId !== null && typeof listId !== "string") {
      throw new AgentError("invalid_list", "listId must be a string or null.", 400);
    }
    if (listId === null) return null;
    // An explicit id gets the same existence check the listName path (and
    // update_list_note) already perform. Without it a bogus id was accepted
    // into a pending proposal and only failed at apply time with
    // `unknown_list`, leaving the proposal stuck. A list created earlier in
    // this same batch is not in the store yet, so mirror the listName path's
    // pendingLists allowance for ids minted by a preceding create_list op.
    const candidate = listId.trim();
    const pendingIds = new Set(pendingLists.values());
    if (!pendingIds.has(candidate) && !pendingIds.has(listId)) {
      const list = store.getList(candidate);
      if (!list) {
        throw new AgentError(
          "invalid_list_name",
          `No list with id “${candidate}”. Create it with create_list first, or use listName.`,
          400,
        );
      }
    }
    return candidate;
  }
  const listName = text(op["listName"]);
  if (!listName) return undefined;
  const pending = pendingLists.get(listName.toLocaleLowerCase());
  if (pending) return pending;
  const list = store.findListByName(listName);
  if (!list) {
    throw new AgentError(
      "invalid_list_name",
      `No list named “${listName}”. Create it with create_list first, or use listId.`,
      400,
    );
  }
  return list.isInbox ? null : list.id;
}


const NOTE_MAX_CHARS = MAX_NOTE_CHARS;

function noteMode(
  op: Record<string, unknown>,
  operationId: string,
): "append" | "replace" {
  const mode = op["mode"];
  if (mode === undefined) return "replace";
  if (mode === "append" || mode === "replace") return mode;
  throw new AgentError(
    "invalid_proposal",
    `Operation ${operationId} mode must be append|replace.`,
    400,
  );
}

/** Note/content must be a real string; replace may be empty, append may not. */
function noteContent(
  op: Record<string, unknown>,
  operationId: string,
  keys: readonly string[],
): string {
  let value: unknown;
  for (const key of keys) {
    if (op[key] !== undefined) {
      value = op[key];
      break;
    }
  }
  if (typeof value !== "string" || value.length > NOTE_MAX_CHARS) {
    throw new AgentError(
      "invalid_note",
      `Operation ${operationId} needs a note string of at most ${NOTE_MAX_CHARS} characters.`,
      400,
    );
  }
  return value;
}

function assertAppendContent(
  content: string,
  operationId: string,
): void {
  if (!content.trim()) {
    throw new AgentError(
      "invalid_note",
      `Operation ${operationId} cannot append an empty note.`,
      400,
    );
  }
}

function assertAppendFits(
  existing: string | null | undefined,
  content: string,
  operationId: string,
): void {
  if (joinNotes(existing, content).length > NOTE_MAX_CHARS) {
    throw new AgentError(
      "invalid_note",
      `Operation ${operationId} note would exceed ${NOTE_MAX_CHARS} characters after append.`,
      400,
    );
  }
}

/**
 * Normalize a model/LLM operation list into domain proposal operations.
 *
 * The accepted input kinds are exactly the modern item-operation allowlist
 * (`ITEM_OPERATION_KINDS`, the same set the strict MCP schema enforces).
 * Legacy passthrough kinds (`create_task` with arbitrary input,
 * `update_task` with an arbitrary patch, `snooze_task`, `skip_task`, and
 * the `complete_task`/`delete_task` aliases) are rejected: they let a
 * model choose task ids, RRULEs, internal bookkeeping columns, or its own
 * `baseRev`. Internal stored-proposal kinds remain valid downstream
 * (`validateOperations`/`applyProposal`) for proposals already persisted
 * and for deterministic internal producers such as plan-my-day; they are
 * simply no longer an LLM-facing input surface. The only production
 * callers of this function are the MCP tool and the Hermes pocket
 * adoption path, and both are instructed to emit modern kinds.
 */
export function normalizeItemOperations(
  store: TaskStore,
  rawOperations: unknown[],
  options: NormalizeOptions = {},
): ProposalOperation[] {
  if (!Array.isArray(rawOperations) || rawOperations.length === 0) {
    throw new AgentError("invalid_proposal", "A proposal needs at least one operation.", 400);
  }
  const max = options.maxOperations ?? 20;
  if (rawOperations.length > max) {
    throw new AgentError(
      "invalid_proposal",
      `A proposal may contain at most ${max} operations.`,
      400,
    );
  }
  const timezone = options.timezone ?? store.timezone();
  const fallbackDate =
    options.localDate ?? wallDateInZone(new Date(), timezone);
  const pendingLists = new Map<string, string>();
  const pendingListIds = new Set<string>();
  const pendingListNames = new Map<string, string>();
  const usedIds = new Set<string>();
  const normalized: ProposalOperation[] = [];

  for (const [index, raw] of rawOperations.entries()) {
    const op = asRecord(raw, index);
    const kind = text(op["kind"]);
    if (!kind) {
      throw new AgentError(
        "invalid_proposal",
        `Operation ${index + 1} has no kind.`,
        400,
      );
    }
    const operationId =
      text(op["operationId"]) ?? `op-${index + 1}`;
    if (!(ITEM_OPERATION_KINDS as readonly string[]).includes(kind)) {
      throw new AgentError(
        "invalid_proposal",
        `Operation ${operationId} has an unsupported kind.`,
        400,
      );
    }
    if (usedIds.has(operationId)) {
      throw new AgentError(
        "invalid_proposal",
        `Duplicate operation id ${operationId}.`,
        400,
      );
    }
    usedIds.add(operationId);

    if (kind === "create_list") {
      const name = text(op["name"]);
      if (!name) {
        throw new AgentError(
          "invalid_proposal",
          `Operation ${operationId} needs a list name.`,
          400,
        );
      }
      if (name.length > 200) {
        throw new AgentError("invalid_proposal", "List name is too long.", 400);
      }
      const mode = op["mode"] === "checklist" ? "checklist" : "tasks";
      const color =
        typeof op["color"] === "string" && op["color"].trim()
          ? op["color"].trim().slice(0, 32)
          : null;
      const rawListId = op["listId"];
      let listId: string;
      if (rawListId !== undefined && rawListId !== null) {
        if (typeof rawListId !== "string" || !rawListId.trim()) {
          throw new AgentError(
            "invalid_list",
            "listId must be a non-empty string.",
            400,
          );
        }
        const candidate = rawListId.trim();
        const existing = store.db
          .prepare("SELECT 1 AS ok FROM lists WHERE id = ? LIMIT 1")
          .get(candidate) as { ok: number } | undefined;
        if (existing) {
          throw new AgentError(
            "list_exists",
            "A list with that id already exists.",
            409,
          );
        }
        if (pendingListIds.has(candidate)) {
          throw new AgentError(
            "invalid_proposal",
            `Duplicate list id ${candidate}.`,
            400,
          );
        }
        listId = candidate;
      } else {
        listId = newId();
        while (
          pendingListIds.has(listId) ||
          store.db
            .prepare("SELECT 1 AS ok FROM lists WHERE id = ? LIMIT 1")
            .get(listId)
        ) {
          listId = newId();
        }
      }
      pendingListIds.add(listId);
      pendingLists.set(name.toLocaleLowerCase(), listId);
      pendingListNames.set(listId, name);
      normalized.push({
        kind: "create_list",
        operationId,
        name,
        mode,
        color,
        listId,
        title: name,
      });
      continue;
    }

    if (kind === "create_item") {
      const title = text(op["title"]);
      if (!title) {
        throw new AgentError(
          "invalid_proposal",
          `Operation ${operationId} needs a title.`,
          400,
        );
      }
      const listId = resolveListId(op, store, pendingLists);
      const schedule = scheduleFields(
        {
          dueDate: op["dueDate"] as string | null | undefined,
          remindTime: op["remindTime"] as string | null | undefined,
          repeat: op["repeat"] as string | null | undefined,
        },
        timezone,
        fallbackDate,
      );
      const notes = optionalText(op["notes"]);
      const input: Record<string, unknown> = {
        title: title.slice(0, 1000),
        ...schedule,
      };
      if (listId !== undefined) input["listId"] = listId;
      if (notes !== undefined) input["notes"] = notes?.slice(0, 100_000) ?? null;
      if (op["completed"] === true) {
        input["status"] = "done";
        input["completedAt"] = new Date().toISOString();
      }
      normalized.push({
        kind: "create_task",
        operationId,
        input: input as never,
        title: title.slice(0, 1000),
      });
      continue;
    }

    if (kind === "update_daily_note") {
      const date = text(op["date"]);
      if (!date || !isWallDate(date)) {
        throw new AgentError(
          "invalid_date",
          `Operation ${operationId} needs a valid date (YYYY-MM-DD).`,
          400,
        );
      }
      const content = noteContent(op, operationId, ["content", "note"]);
      const mode = noteMode(op, operationId);
      if (mode === "append") {
        assertAppendContent(content, operationId);
        const existingRow = store.getDailyNoteRow(date);
        const existing =
          typeof existingRow?.["content"] === "string"
            ? String(existingRow["content"])
            : "";
        assertAppendFits(existing, content, operationId);
      }
      // No expectedRev here: it is server-stamped in createProposal, and any
      // client/LLM-supplied value in `op` is dropped by this allowlist shape.
      normalized.push({
        kind: "update_daily_note",
        operationId,
        date,
        content,
        mode,
      });
      continue;
    }

    if (kind === "update_list_note") {
      const content = noteContent(op, operationId, ["content", "note"]);
      const mode = noteMode(op, operationId);
      if (mode === "append") assertAppendContent(content, operationId);
      let listId: string;
      let listTitle: string;
      let existingHeaderNote: string | null | undefined;
      const rawListId = op["listId"];
      if (rawListId !== undefined && rawListId !== null) {
        if (typeof rawListId !== "string" || !rawListId.trim()) {
          throw new AgentError(
            "invalid_list",
            "listId must be a non-empty string.",
            400,
          );
        }
        const candidate = rawListId.trim();
        if (pendingListIds.has(candidate)) {
          // A list created earlier in this same batch is not in the store yet;
          // resolve it to the pending id/name so update_list_note works.
          listId = candidate;
          listTitle = pendingListNames.get(candidate) ?? candidate;
          existingHeaderNote = null;
        } else {
          const list = store.getList(candidate);
          if (!list) {
            throw new AgentError(
              "not_found",
              `List ${candidate} was not found.`,
              404,
            );
          }
          if (list["is_inbox"] === 1 || list["is_inbox"] === true) {
            throw new AgentError(
              "protected_list",
              "The Inbox is virtual and has no list note.",
              409,
            );
          }
          listId = String(list["id"]);
          listTitle = String(list["name"]);
          existingHeaderNote =
            typeof list["header_note"] === "string"
              ? String(list["header_note"])
              : null;
        }
      } else {
        const listName = text(op["listName"]);
        if (!listName) {
          throw new AgentError(
            "invalid_list_name",
            `Operation ${operationId} needs a listId or listName.`,
            400,
          );
        }
        const pending = pendingLists.get(listName.toLocaleLowerCase());
        if (pending) {
          listId = pending;
          listTitle = pendingListNames.get(pending) ?? listName;
          existingHeaderNote = null;
        } else {
          const list = store.findListByName(listName);
          if (!list) {
            throw new AgentError(
              "invalid_list_name",
              `No list named “${listName}”. Use listId or create the list first.`,
              400,
            );
          }
          if (list.isInbox) {
            throw new AgentError(
              "protected_list",
              "The Inbox is virtual and has no list note.",
              409,
            );
          }
          listId = list.id;
          listTitle = list.name;
          const rawList = store.getList(list.id);
          existingHeaderNote =
            typeof rawList?.["header_note"] === "string"
              ? String(rawList["header_note"])
              : null;
        }
      }
      if (mode === "append") {
        assertAppendFits(existingHeaderNote, content, operationId);
      }
      // expectedRev is server-stamped in createProposal (see daily note).
      normalized.push({
        kind: "update_list_note",
        operationId,
        listId,
        content,
        mode,
        title: listTitle,
      });
      continue;
    }

    const itemId = text(op["itemId"]) ?? text(op["taskId"]);
    if (!itemId) {
      throw new AgentError(
        "invalid_proposal",
        `Operation ${operationId} needs an itemId.`,
        400,
      );
    }
    // Referential integrity at proposal time: an unknown id should be a clear
    // validation error, not a 404 discovered halfway through apply.
    const existing = store.getTask(itemId);
    if (!existing) {
      throw new AgentError(
        "not_found",
        `Item ${itemId} was not found.`,
        404,
      );
    }
    // Titles shown in previews/activity are server-resolved from the stored
    // task, never a model-supplied display label that could disguise an edit
    // to a different item.
    const title = existing.title;

    if (kind === "update_item") {
      const patch: Record<string, unknown> = {};
      const nextTitle = optionalText(op["title"]);
      if (nextTitle !== undefined) {
        if (nextTitle === null) {
          throw new AgentError("invalid_proposal", "A title cannot be empty.", 400);
        }
        patch["title"] = nextTitle.slice(0, 1000);
      }
      const notes = optionalText(op["notes"]);
      if (notes !== undefined) {
        if (notes !== null && notes.length > NOTE_MAX_CHARS) {
          throw new AgentError(
            "invalid_note",
            `Operation ${operationId} notes must be at most ${NOTE_MAX_CHARS} characters.`,
            400,
          );
        }
        patch["notes"] = notes;
      }
      const listId = resolveListId(op, store, pendingLists);
      if (listId !== undefined) patch["listId"] = listId;
      // A reminder-only update keeps the item's existing local date. Using
      // "today" here would silently reschedule a task the user only wanted to
      // nudge.
      const updateFallback = existing.dueDate
        ? existing.dueDate.slice(0, 10)
        : existing.dueAt
          ? wallDateInZone(existing.dueAt, timezone)
          : fallbackDate;
      const hasDueDate = op["dueDate"] !== undefined;
      const hasRemindTime = op["remindTime"] !== undefined;
      const hasRepeat = op["repeat"] !== undefined;
      let schedule: ScheduleBits;
      if (hasRemindTime && !hasDueDate && !hasRepeat && existing.rrule) {
        // Reminder-only edit on a recurring task must not silently rewrite
        // its schedule fields (which used to re-anchor/rewind the series).
        if (op["remindTime"] === null) {
          schedule = { reminderTimeLocal: null, remindAt: null };
        } else {
          if (typeof op["remindTime"] !== "string") {
            throw new AgentError("invalid_time", "remindTime must be HH:mm.", 400);
          }
          const normalized = normalizeTime(op["remindTime"].trim());
          schedule = { reminderTimeLocal: normalized };
          if (!existing.allDay && existing.nextOccurrenceAt) {
            const tz = existing.timezone ?? timezone;
            let date = existing.nextOccurrenceLocal?.slice(0, 10) ?? "";
            if (!date) {
              try {
                date = wallDateInZone(existing.nextOccurrenceAt, tz);
              } catch {
                date = updateFallback;
              }
            }
            try {
              const desired = resolveWallTime(`${date}T${normalized}`, tz).instantIso;
              const diffMinutes = Math.round(
                (Date.parse(desired) - Date.parse(existing.nextOccurrenceAt)) / 60000,
              );
              schedule.remindOffsetMinutes = Math.max(-43200, Math.min(43200, diffMinutes));
            } catch {
              // Keep the local clock; the store will re-resolve what it can.
            }
          }
        }
      } else {
        const repeatOnly = hasRepeat && !hasDueDate && !hasRemindTime;
        const existingStart = repeatOnly
          ? existingWallStart(existing, timezone)
          : null;
        schedule = scheduleFields(
          {
            dueDate: op["dueDate"] as string | null | undefined,
            remindTime: op["remindTime"] as string | null | undefined,
            repeat: op["repeat"] as string | null | undefined,
          },
          repeatOnly ? (existing.timezone ?? timezone) : timezone,
          existingStart ? existingStart.date : updateFallback,
          existingStart ? { fallbackTime: existingStart.time } : undefined,
        );
        if (
          existing.rrule &&
          !schedule.dtstartLocal &&
          schedule.allDay === true &&
          typeof schedule.dueDate === "string"
        ) {
          patch["dtstartLocal"] = schedule.dueDate;
        } else if (
          existing.rrule &&
          !schedule.dtstartLocal &&
          schedule.allDay === false &&
          typeof schedule.dueAt === "string"
        ) {
          const tz = schedule.timezone ?? existing.timezone ?? timezone;
          patch["dtstartLocal"] = `${wallDateInZone(schedule.dueAt, tz)}T${wallTimeInZone(schedule.dueAt, tz)}`;
        }
      }
      Object.assign(patch, schedule);
      if (Object.keys(patch).length === 0) {
        throw new AgentError(
          "invalid_proposal",
          `Operation ${operationId} changes nothing.`,
          400,
        );
      }
      normalized.push({
        kind: "update_task",
        operationId,
        taskId: itemId,
        baseRev: existing.rev,
        patch: patch as TaskUpdateInput,
        title,
      });
      continue;
    }

    if (kind === "complete_item") {
      const completed = op["completed"] !== false;
      if (completed) {
        normalized.push({
          kind: "complete_task",
          operationId,
          taskId: itemId,
          baseRev: existing.rev,
          title,
        });
      } else {
        normalized.push({
          kind: "update_task",
          operationId,
          taskId: itemId,
          baseRev: existing.rev,
          patch: { status: "open", completedAt: null },
          title,
        });
      }
      continue;
    }

    if (kind === "update_task_note") {
      const note = noteContent(op, operationId, ["note", "content"]);
      const mode = noteMode(op, operationId);
      if (mode === "append") {
        assertAppendContent(note, operationId);
        assertAppendFits(existing.notes, note, operationId);
      }
      normalized.push({
        kind: "update_task_note",
        operationId,
        taskId: itemId,
        baseRev: existing.rev,
        note,
        mode,
        title,
      });
      continue;
    }

    if (kind === "uncomplete_task") {
      normalized.push({
        kind: "uncomplete_task",
        operationId,
        taskId: itemId,
        baseRev: existing.rev,
        title,
      });
      continue;
    }

    if (kind === "delete_item") {
      normalized.push({
        kind: "delete_task",
        operationId,
        taskId: itemId,
        baseRev: existing.rev,
        title,
      });
      continue;
    }

    // Unreachable for allowed kinds (every ITEM_OPERATION_KINDS member is
    // handled above); kept as the fail-closed default. Note that every
    // branch stamps `baseRev: existing.rev` from the store — an
    // LLM-supplied numeric baseRev is never honored on this path.
    throw new AgentError(
      "invalid_proposal",
      `Operation ${operationId} has an unsupported kind.`,
      400,
    );
  }

  return normalized;
}

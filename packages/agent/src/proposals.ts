/**
 * Proposal lifecycle: create -> apply selected (atomic) -> undo all.
 *
 * Applying is one SQLite immediate transaction. Any stale per-task revision,
 * expired proposal, bad payload hash, or invalid operation rolls the whole
 * batch back. The applied batch ID is derived from the first activity row so
 * undo can replay the before/after snapshots in reverse. Expiry is the one
 * deliberate exception to rollback-only failure: after the apply transaction
 * rolls back, `applyProposal` settles the row to `expired` in its own guarded
 * update so the status does not stay `pending` forever.
 */
import {
  applyReminderOffset,
  newId,
  nowIso,
  resolveWallTime,
  wallDateInZone,
  wallTimeInZone,
} from "@morrow/shared";
import {
  AgentError,
  type ProposalOperation,
  type ProposalPreview,
  type ProposalRecord,
  type TaskUpdateInput,
  type TaskView,
} from "./types.js";
import {
  INTERNAL_PATCH_FIELDS,
  assertValidRecurrenceFields,
  previewOperations,
  validateOperations,
} from "./policy.js";
import { parseOperations, TaskStore } from "./store.js";
import {
  activitySnapshot,
  hashPayload,
  joinNotes,
  MAX_NOTE_CHARS,
} from "./util.js";

interface ActivityEnvelope {
  task: Record<string, unknown> | null;
  completion: Record<string, unknown> | null;
  completions: Array<Record<string, unknown>>;
  dailyNote: Record<string, unknown> | null;
  list: Record<string, unknown> | null;
}

const TASK_TARGET_KINDS = new Set([
  "update_task",
  "complete_task",
  "snooze_task",
  "skip_task",
  "delete_task",
  "delete_item",
  "update_task_note",
  "uncomplete_task",
]);

type TaskTargetOperation = Extract<
  ProposalOperation,
  {
    kind:
      | "update_task"
      | "complete_task"
      | "snooze_task"
      | "skip_task"
      | "delete_task"
      | "delete_item"
      | "update_task_note"
      | "uncomplete_task";
  }
>;

/**
 * The task id an operation targets, or null for list/note-only operations.
 * `delete_item` is a legacy alias whose id lives under `itemId`.
 */
function taskTargetId(operation: ProposalOperation): string | null {
  if (!hasTaskTarget(operation)) return null;
  return operation.kind === "delete_item"
    ? operation.itemId
    : operation.taskId;
}

function hasTaskTarget(
  operation: ProposalOperation,
): operation is TaskTargetOperation {
  return TASK_TARGET_KINDS.has(operation.kind);
}

/**
 * Strip internal bookkeeping fields from a stored proposal patch before
 * apply. Creation-time validation already rejects these; this covers
 * legacy rows persisted before that check existed, so apply can never
 * write them through the store patch path.
 */
function patchWithoutInternalFields(
  patch: TaskUpdateInput,
): TaskUpdateInput {
  const out: Record<string, unknown> = { ...(patch as Record<string, unknown>) };
  for (const field of INTERNAL_PATCH_FIELDS) {
    delete out[field];
  }
  return out as TaskUpdateInput;
}

function assertNoteWithinCap(value: string, label: string): void {
  if (value.length > MAX_NOTE_CHARS) {
    throw new AgentError(
      "invalid_note",
      `${label} must be at most ${MAX_NOTE_CHARS} characters.`,
      400,
    );
  }
}

/**
 * Reject append proposals whose joined note would already exceed the cap
 * against current storage (including earlier note writes in the same batch),
 * so an over-cap append fails proposal creation instead of being persisted as
 * a permanently unapplicable pending proposal. Apply re-checks against live
 * content because another writer may grow the note after creation.
 */
function validateAppendNoteCaps(
  store: TaskStore,
  operations: ProposalOperation[],
): void {
  const taskNotes = new Map<string, string | null>();
  const dailyNotes = new Map<string, string>();
  const listNotes = new Map<string, string | null>();
  for (const operation of operations) {
    if (operation.kind === "create_task") {
      if (operation.input.id) {
        taskNotes.set(operation.input.id, operation.input.notes ?? null);
      }
      continue;
    }
    if (operation.kind === "create_list") {
      if (operation.listId) listNotes.set(operation.listId, null);
      continue;
    }
    if (operation.kind === "update_task") {
      if (operation.patch.notes !== undefined) {
        taskNotes.set(operation.taskId, operation.patch.notes ?? null);
      }
      continue;
    }
    if (operation.kind === "update_task_note") {
      const current = taskNotes.has(operation.taskId)
        ? (taskNotes.get(operation.taskId) ?? null)
        : (store.getTask(operation.taskId)?.notes ?? null);
      if (operation.mode === "append") {
        const joined = joinNotes(current, operation.note);
        if (joined.length > MAX_NOTE_CHARS) {
          throw new AgentError(
            "invalid_note",
            `Operation ${operation.operationId} note would exceed ${MAX_NOTE_CHARS} characters after append.`,
            400,
          );
        }
        taskNotes.set(operation.taskId, joined);
      } else {
        taskNotes.set(operation.taskId, operation.note);
      }
      continue;
    }
    if (operation.kind === "update_daily_note") {
      let current: string;
      if (dailyNotes.has(operation.date)) {
        current = dailyNotes.get(operation.date) ?? "";
      } else {
        const row = store.getDailyNoteRow(operation.date);
        current = typeof row?.["content"] === "string" ? String(row["content"]) : "";
      }
      if (operation.mode === "append") {
        const joined = joinNotes(current, operation.content);
        if (joined.length > MAX_NOTE_CHARS) {
          throw new AgentError(
            "invalid_note",
            `Operation ${operation.operationId} note would exceed ${MAX_NOTE_CHARS} characters after append.`,
            400,
          );
        }
        dailyNotes.set(operation.date, joined);
      } else {
        dailyNotes.set(operation.date, operation.content);
      }
      continue;
    }
    if (operation.kind === "update_list_note") {
      let current: string | null;
      if (listNotes.has(operation.listId)) {
        current = listNotes.get(operation.listId) ?? null;
      } else {
        const list = store.getList(operation.listId);
        current =
          typeof list?.["header_note"] === "string"
            ? String(list["header_note"])
            : null;
      }
      if (operation.mode === "append") {
        const joined = joinNotes(current, operation.content);
        if (joined.length > MAX_NOTE_CHARS) {
          throw new AgentError(
            "invalid_note",
            `Operation ${operation.operationId} note would exceed ${MAX_NOTE_CHARS} characters after append.`,
            400,
          );
        }
        listNotes.set(operation.listId, joined);
      } else {
        listNotes.set(operation.listId, operation.content);
      }
    }
  }
}

export interface ProposalOverride {
  listId?: string | null;
  dueDate?: string | null;
  remindTime?: string | null;
}

export interface ApplyProposalOptions {
  selectedIndexes?: number[];
  selectedOperationIds?: string[];
  payloadHash?: string;
  baseRev?: number;
  /** Per-operation reviewer edits, keyed by the original operation index. */
  overrides?: Record<number, ProposalOverride>;
  actorId: string;
}

export interface ApplyProposalResult {
  proposal: ProposalRecord;
  applied: number;
  batchId: string;
  activityIds: number[];
  appliedRev: number;
}

function proposalExpiry(): string {
  return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Current note text a pending operation would replace/extend, captured at
 * review time (not proposal time) so the approver sees exactly what apply
 * would overwrite. Daily/list note ops carry no baseRev, so this diff
 * before-state is the safeguard against a blind replace; task note updates
 * (including generic `update_item` notes via `update_task`) get the same
 * treatment even though they also snapshot a baseRev. Returns null when the
 * operation carries no note or its target can no longer be read — preview
 * generation must never fail because an old pending target vanished.
 */
function noteBeforeForOperation(
  store: TaskStore,
  operation: ProposalOperation,
): Record<string, unknown> | null {
  try {
    if (operation.kind === "update_task_note") {
      const task = store.getTask(operation.taskId);
      // Mirror the `after: { note }` preview shape for this operation kind.
      return task ? { note: task.notes } : null;
    }
    if (operation.kind === "update_task") {
      if (operation.patch.notes === undefined) return null;
      const task = store.getTask(operation.taskId);
      return task ? { notes: task.notes } : null;
    }
    if (operation.kind === "update_daily_note") {
      const row = store.getDailyNoteRow(operation.date);
      const content = row?.["content"];
      return { content: typeof content === "string" ? content : null };
    }
    if (operation.kind === "update_list_note") {
      const list = store.getList(operation.listId);
      if (!list) return null;
      const headerNote = list["header_note"];
      return { content: typeof headerNote === "string" ? headerNote : null };
    }
    return null;
  } catch {
    return null;
  }
}

/** Display-only clip for `detail`; the structured `before` keeps full text. */
function clipNoteForDetail(value: string): string {
  const flat = value.trim().replace(/\s+/g, " ");
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

function enrichNotePreview(
  store: TaskStore,
  operation: ProposalOperation,
  preview: ProposalPreview,
): ProposalPreview {
  const before = noteBeforeForOperation(store, operation);
  if (!before) return preview;
  const rawCurrent = before["notes"] ?? before["content"] ?? before["note"];
  const current = typeof rawCurrent === "string" ? rawCurrent : null;
  const noun =
    operation.kind === "update_daily_note"
      ? "scratchpad"
      : operation.kind === "update_list_note"
        ? "list note"
        : "note";
  const mode =
    operation.kind === "update_task_note" ||
    operation.kind === "update_daily_note" ||
    operation.kind === "update_list_note"
      ? operation.mode
      : "replace";
  const isReplace = mode === "replace";
  const label = isReplace ? `Replaces ${noun}` : `Current ${noun}`;
  const shown = current?.trim() ? clipNoteForDetail(current) : "(empty)";
  return {
    ...preview,
    detail: `${preview.detail} · ${label}: ${shown}`,
    before,
  };
}

/**
 * Attach previews, enriching pending note proposals with the current
 * before-note text. Enrichment lives here rather than in the pure
 * `previewOperations` (policy.ts) because only the store can read live note
 * state; `previewOperations` stays stateless and cycle-free. Applied /
 * dismissed / expired proposals keep their original preview shape.
 */
function attachPreview(
  store: TaskStore,
  proposal: ProposalRecord,
): ProposalRecord {
  const previews = previewOperations(proposal.operations, store.timezone());
  if (proposal.status !== "pending") {
    return { ...proposal, preview: previews };
  }
  return {
    ...proposal,
    preview: previews.map((preview, index) => {
      const operation = proposal.operations[index];
      return operation ? enrichNotePreview(store, operation, preview) : preview;
    }),
  };
}

export function createProposal(
  store: TaskStore,
  input: {
    conversationId: string | null;
    summary: string;
    operations: ProposalOperation[];
  },
): ProposalRecord {
  validateOperations(input.operations);
  validateAppendNoteCaps(store, input.operations);
  // Snapshot each existing task's revision at proposal time. Without this a
  // later edit is silently overwritten because store methods skip the
  // optimistic check when baseRev is absent.
  const createdIds = new Set(
    input.operations.flatMap((operation) =>
      operation.kind === "create_task" && operation.input.id
        ? [operation.input.id]
        : [],
    ),
  );
  const operations = input.operations.map((operation) => {
    if (
      operation.kind === "update_daily_note" ||
      operation.kind === "update_list_note"
    ) {
      // Server-stamped optimistic concurrency for replace ops: record the
      // target row's current rev so an intervening edit (after the reviewer
      // saw the preview) fails apply instead of being silently overwritten.
      // Any client/LLM-supplied expectedRev is stripped here — this is the
      // single creation path every proposal flows through. Append ops join
      // live content at apply time, so they carry no stamp.
      const { expectedRev: _clientExpectedRev, ...rest } = operation;
      void _clientExpectedRev;
      if (operation.mode !== "replace") return rest;
      if (operation.kind === "update_daily_note") {
        const row = store.getDailyNoteRow(operation.date);
        const rawRev = row ? Number(row["rev"]) : 0;
        return { ...rest, expectedRev: Number.isFinite(rawRev) ? rawRev : 0 };
      }
      const list = store.getList(operation.listId);
      if (!list) {
        // Created later in this same proposal (or already gone): no rev to
        // stamp. Apply re-checks existence, matching pre-fix behavior.
        return rest;
      }
      const rawRev = Number(list["rev"]);
      return Number.isFinite(rawRev) ? { ...rest, expectedRev: rawRev } : rest;
    }
    if (!hasTaskTarget(operation)) return operation;
    // A rule-only update_task patch carries no dtstartLocal of its own:
    // validate the rule against the target's merged schedule now, so an
    // invalid RRULE fails creation instead of sitting pending. Tasks
    // created earlier in this same proposal merge against that create.
    if (
      operation.kind === "update_task" &&
      operation.patch.rrule != null
    ) {
      const targetId = taskTargetId(operation);
      const existingTask = targetId ? store.getTask(targetId) : null;
      if (existingTask) {
        assertValidRecurrenceFields(
          operation.operationId,
          {
            ...(existingTask as unknown as Record<string, unknown>),
            ...(operation.patch as Record<string, unknown>),
          },
          {
            requireDtstart: true,
            timezone: store.timezone(),
          },
        );
      } else if (targetId && createdIds.has(targetId)) {
        const created = input.operations.find(
          (candidate) =>
            candidate.kind === "create_task" &&
            candidate.input.id === targetId,
        );
        if (created && created.kind === "create_task") {
          assertValidRecurrenceFields(
            operation.operationId,
            {
              ...(created.input as unknown as Record<string, unknown>),
              ...(operation.patch as Record<string, unknown>),
            },
            { requireDtstart: true, timezone: store.timezone() },
          );
        }
      }
      if (
        !existingTask &&
        !(targetId && createdIds.has(targetId))
      ) {
        // No merged target to validate against (missing task, or a target
        // only reachable via the supplied baseRev below): validate the
        // patch alone so a rule-only or malformed-dtstart patch still
        // fails creation instead of sitting pending.
        assertValidRecurrenceFields(
          operation.operationId,
          operation.patch as Record<string, unknown>,
          { requireDtstart: true, timezone: store.timezone() },
        );
      }
    }
    if (operation.baseRev !== undefined) return operation;
    const targetId = taskTargetId(operation);
    if (targetId === null) return operation;
    const task = store.getTask(targetId);
    if (!task) {
      // A later operation may target an explicit id created earlier in this
      // same proposal. There is no revision to snapshot; apply-time ordering
      // supplies the revision produced by the create.
      if (createdIds.has(targetId)) return operation;
      throw new AgentError(
        "not_found",
        `Task ${targetId} was not found.`,
        404,
      );
    }
    return { ...operation, baseRev: task.rev };
  });
  const summary = input.summary.trim().slice(0, 500) || "Suggested changes";
  const proposal = store.createProposal({
    conversationId: input.conversationId,
    summary,
    operations,
    baseRev: store.currentMaxRev(),
    expiresAt: proposalExpiry(),
  });
  return attachPreview(store, proposal);
}

export function getProposalWithPreview(
  store: TaskStore,
  id: string,
): ProposalRecord | null {
  const proposal = store.getProposal(id);
  return proposal ? attachPreview(store, proposal) : null;
}

export function listProposalsWithPreview(
  store: TaskStore,
  opts: { status?: string; conversationId?: string; limit?: number } = {},
): ProposalRecord[] {
  return store
    .listProposals(opts)
    .map((proposal) => attachPreview(store, proposal));
}

function selectOperations(
  operations: ProposalOperation[],
  options: ApplyProposalOptions,
): Array<{ operation: ProposalOperation; index: number }> {
  // An explicitly empty selection is not "apply everything": the caller asked
  // for nothing. `applyProposal` rejects it with invalid_proposal below.
  if (options.selectedOperationIds !== undefined) {
    const wanted = new Set(options.selectedOperationIds);
    return operations
      .map((operation, index) => ({ operation, index }))
      .filter(({ operation }) => wanted.has(operation.operationId));
  }
  if (options.selectedIndexes !== undefined) {
    const wanted = new Set(options.selectedIndexes);
    return operations
      .map((operation, index) => ({ operation, index }))
      .filter(({ index }) => wanted.has(index));
  }
  return operations.map((operation, index) => ({ operation, index }));
}

function currentLocalDateFor(
  store: TaskStore,
  taskId: string | null,
  timezone: string,
): string {
  if (taskId) {
    const task = store.getTask(taskId);
    if (task?.nextOccurrenceLocal && /^\d{4}-\d{2}-\d{2}/.test(task.nextOccurrenceLocal)) {
      return task.nextOccurrenceLocal.slice(0, 10);
    }
    if (task?.nextOccurrenceAt) {
      try {
        return wallDateInZone(task.nextOccurrenceAt, timezone);
      } catch {
        // fall through to the other stored due fields
      }
    }
    if (task?.dueDate) return task.dueDate.slice(0, 10);
    if (task?.dueAt) return wallDateInZone(task.dueAt, timezone);
  }
  return wallDateInZone(new Date(), timezone);
}

function overrideWallTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return `${match[1]}:${match[2]}:${String(seconds).padStart(2, "0")}`;
}

function recordHasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function recordHasNewReminderIntent(
  record: Record<string, unknown> | null,
): boolean {
  if (!record) return false;
  if (recordHasOwn(record, "remindAt")) {
    return typeof record["remindAt"] === "string" && record["remindAt"].length > 0;
  }
  if (recordHasOwn(record, "reminderTimeLocal")) {
    return (
      typeof record["reminderTimeLocal"] === "string" &&
      overrideWallTime(record["reminderTimeLocal"]) !== null
    );
  }
  return false;
}

function recordClearsReminder(
  record: Record<string, unknown> | null,
): boolean {
  if (!record) return false;
  return (
    (recordHasOwn(record, "remindAt") && record["remindAt"] === null) ||
    (recordHasOwn(record, "reminderTimeLocal") &&
      record["reminderTimeLocal"] === null)
  );
}

/**
 * Apply a reviewer's inline override to one operation. Overrides never change
 * the base payload hash: they are an explicit, per-apply correction.
 */
function withOverride(
  store: TaskStore,
  operation: ProposalOperation,
  index: number,
  overrides: Record<number, ProposalOverride> | undefined,
  timezone: string,
): ProposalOperation {
  const override = overrides?.[index];
  if (!override) return operation;
  const hasList = Object.prototype.hasOwnProperty.call(override, "listId");
  const hasDate = Object.prototype.hasOwnProperty.call(override, "dueDate");
  const hasTime = Object.prototype.hasOwnProperty.call(override, "remindTime");
  if (!hasList && !hasDate && !hasTime) return operation;
  if (operation.kind !== "create_task" && operation.kind !== "update_task") {
    return operation;
  }

  const inputRecord =
    operation.kind === "create_task"
      ? (operation.input as unknown as Record<string, unknown>)
      : null;
  const patchRecord =
    operation.kind === "update_task"
      ? (operation.patch as unknown as Record<string, unknown>)
      : null;
  const taskId = operation.kind === "update_task" ? operation.taskId : null;
  const existing = taskId ? store.getTask(taskId) : null;
  const existingRaw = taskId ? store.getTaskRow(taskId) : null;
  const existingReminderDisabled = existingRaw
    ? Number(existingRaw["reminder_disabled"] ?? 0) === 1
    : false;
  const readSource = (key: string, fallback: unknown): unknown => {
    if (inputRecord) return inputRecord[key];
    if (
      patchRecord &&
      Object.prototype.hasOwnProperty.call(patchRecord, key)
    ) {
      return patchRecord[key];
    }
    return fallback;
  };

  let schedule: Record<string, unknown> = {};
  if (hasTime && !hasDate && override.remindTime === null) {
    // Clearing only the reminder must not clear the item's date.
    schedule = { remindAt: null, reminderTimeLocal: null };
  } else if (hasDate || hasTime) {
    const sourceAllDay =
      readSource("allDay", existing ? existing.allDay : false) === true;
    const sourceDueDateRaw = readSource(
      "dueDate",
      existing ? existing.dueDate : null,
    );
    const sourceDueDate =
      typeof sourceDueDateRaw === "string" && sourceDueDateRaw
        ? sourceDueDateRaw.slice(0, 10)
        : null;
    const sourceDueAtRaw = readSource(
      "dueAt",
      existing ? existing.dueAt : null,
    );
    const sourceDueAt =
      typeof sourceDueAtRaw === "string" && sourceDueAtRaw
        ? sourceDueAtRaw
        : null;
    const sourceTimezoneRaw = readSource(
      "timezone",
      existing ? existing.timezone : null,
    );
    const sourceTz =
      typeof sourceTimezoneRaw === "string" && sourceTimezoneRaw
        ? sourceTimezoneRaw
        : timezone;
    const sourceNextOccurrenceAt = existing?.nextOccurrenceAt ?? null;
    const sourceNextOccurrenceLocal = existing?.nextOccurrenceLocal ?? null;

    const rawReminderTimeLocal = readSource(
      "reminderTimeLocal",
      existing ? existing.reminderTimeLocal : undefined,
    );
    let reminderTime = overrideWallTime(rawReminderTimeLocal);
    const rawRemindAt = readSource(
      "remindAt",
      existing ? existing.remindAt : undefined,
    );
    const sourceRemindAt =
      typeof rawRemindAt === "string" && rawRemindAt ? rawRemindAt : null;
    const rawOffset = readSource(
      "remindOffsetMinutes",
      existing ? existing.remindOffsetMinutes : null,
    );
    const sourceOffset =
      typeof rawOffset === "number" && Number.isFinite(rawOffset)
        ? rawOffset
        : null;
    const newReminderIntent =
      recordHasNewReminderIntent(patchRecord) ||
      recordHasNewReminderIntent(inputRecord);
    const clearsReminder =
      recordClearsReminder(patchRecord) || recordClearsReminder(inputRecord);
    // A reminder that is disabled on the stored row or explicitly cleared by
    // this operation must stay off; a date-only override must not synthesize
    // a new remindAt from leftover time/offset configuration columns.
    const sourceReminderDisabled =
      !newReminderIntent && (existingReminderDisabled || clearsReminder);
    const preserveDisabledReminderConfig =
      sourceReminderDisabled && !clearsReminder;
    if (clearsReminder) reminderTime = null;
    const sourceHadReminder = Boolean(
      !sourceReminderDisabled &&
        (reminderTime || sourceRemindAt || sourceOffset !== null),
    );
    const hasExplicitReminderField = Boolean(
      (inputRecord || patchRecord) &&
        (Object.prototype.hasOwnProperty.call(
          inputRecord ?? patchRecord!,
          "remindAt",
        ) ||
          Object.prototype.hasOwnProperty.call(
            inputRecord ?? patchRecord!,
            "reminderTimeLocal",
          )),
    );

    const sourceRruleRaw = readSource(
      "rrule",
      existing ? existing.rrule : null,
    );
    const sourceRrule =
      typeof sourceRruleRaw === "string" && sourceRruleRaw
        ? sourceRruleRaw
        : null;
    const sourceDtstartRaw = readSource(
      "dtstartLocal",
      existing ? existing.dtstartLocal : null,
    );
    const sourceDtstart =
      typeof sourceDtstartRaw === "string" && sourceDtstartRaw
        ? sourceDtstartRaw
        : null;

    const timeFromInstant = (instant: string | null): string | null => {
      if (!instant) return null;
      try {
        return overrideWallTime(wallTimeInZone(instant, sourceTz));
      } catch {
        return null;
      }
    };
    let sourceTime = reminderTime;
    if (!sourceTime && typeof sourceNextOccurrenceLocal === "string") {
      const match = /T(\d{2}:\d{2}(?::\d{2})?)/.exec(
        sourceNextOccurrenceLocal,
      );
      if (match) sourceTime = overrideWallTime(match[1]);
    }
    if (!sourceTime) sourceTime = timeFromInstant(sourceNextOccurrenceAt);
    if (!sourceTime) sourceTime = timeFromInstant(sourceDueAt);
    if (!sourceTime) sourceTime = timeFromInstant(sourceRemindAt);
    if (!sourceTime && sourceDtstart?.includes("T")) {
      sourceTime = overrideWallTime(sourceDtstart.slice(11, 19));
    }

    let fallbackDate = currentLocalDateFor(store, taskId, timezone);
    const operationDate = (() => {
      const dueDateRaw = readSource("dueDate", undefined);
      if (typeof dueDateRaw === "string" && dueDateRaw) {
        return dueDateRaw.slice(0, 10);
      }
      const dueAtRaw = readSource("dueAt", undefined);
      if (typeof dueAtRaw === "string" && dueAtRaw) {
        try {
          return wallDateInZone(dueAtRaw, timezone);
        } catch {
          return null;
        }
      }
      return null;
    })();
    if (operationDate) fallbackDate = operationDate;

    const sourceTimed =
      !sourceAllDay &&
      Boolean(sourceDueAt || sourceNextOccurrenceAt || sourceRemindAt);

    const date = hasDate
      ? (override.dueDate ?? null)
      : taskId || override.remindTime || operation.kind === "create_task"
        ? fallbackDate
        : null;

    if (date === null) {
      schedule = {
        dueDate: null,
        dueAt: null,
        allDay: false,
        remindAt: null,
        reminderTimeLocal: null,
      };
    } else if (hasTime && override.remindTime === null) {
      schedule = {
        dueDate: date,
        dueAt: null,
        allDay: true,
        timezone,
        remindAt: null,
        reminderTimeLocal: null,
      };
    } else if (typeof override.remindTime === "string") {
      const explicitTime = overrideWallTime(override.remindTime);
      if (!explicitTime) {
        throw new AgentError(
          "invalid_date",
          "The override date or time is not valid.",
          400,
        );
      }
      let instant: ReturnType<typeof resolveWallTime>;
      try {
        instant = resolveWallTime(`${date}T${explicitTime}`, timezone);
      } catch {
        throw new AgentError(
          "invalid_date",
          "The override date or time is not valid.",
          400,
        );
      }
      schedule = {
        dueAt: instant.instantIso,
        dueDate: null,
        allDay: false,
        timezone,
        remindAt: instant.instantIso,
        reminderTimeLocal: explicitTime,
      };
    } else if (sourceTimed && sourceTime) {
      let instant: ReturnType<typeof resolveWallTime>;
      try {
        instant = resolveWallTime(`${date}T${sourceTime}`, timezone);
      } catch {
        throw new AgentError(
          "invalid_date",
          "The override date or time is not valid.",
          400,
        );
      }
      schedule = {
        dueAt: instant.instantIso,
        dueDate: null,
        allDay: false,
        timezone,
      };
      if (sourceHadReminder) {
        let remindAt: string = instant.instantIso;
        if (sourceOffset !== null) {
          remindAt =
            applyReminderOffset(instant.instantIso, sourceOffset) ??
            instant.instantIso;
        } else if (!reminderTime && sourceDueAt && sourceRemindAt) {
          // Preserve an explicit reminder instant that was offset from the
          // due instant even when no remindOffsetMinutes column was stored.
          const delta =
            Date.parse(sourceRemindAt) - Date.parse(sourceDueAt);
          if (Number.isFinite(delta)) {
            remindAt = new Date(
              Date.parse(instant.instantIso) + delta,
            ).toISOString();
          }
        }
        schedule.remindAt = remindAt;
        if (reminderTime) schedule.reminderTimeLocal = reminderTime;
      } else if (operation.kind === "create_task") {
        if (inputRecord && Object.prototype.hasOwnProperty.call(inputRecord, "remindAt")) {
          schedule.remindAt = null;
        }
        if (
          inputRecord &&
          Object.prototype.hasOwnProperty.call(inputRecord, "reminderTimeLocal")
        ) {
          schedule.reminderTimeLocal =
            typeof inputRecord["reminderTimeLocal"] === "string"
              ? inputRecord["reminderTimeLocal"]
              : null;
        }
      } else {
        schedule.remindAt = null;
        if (!preserveDisabledReminderConfig) {
          schedule.reminderTimeLocal = null;
        }
      }
    } else {
      schedule = {
        dueDate: date,
        dueAt: null,
        allDay: true,
        timezone,
      };
      if (sourceHadReminder) {
        const boundaryTime = reminderTime ?? sourceTime ?? "09:00:00";
        let boundary: string;
        try {
          boundary = resolveWallTime(`${date}T${boundaryTime}`, timezone)
            .instantIso;
        } catch {
          throw new AgentError(
            "invalid_date",
            "The override date or time is not valid.",
            400,
          );
        }
        schedule.remindAt =
          sourceOffset !== null
            ? applyReminderOffset(boundary, sourceOffset)
            : boundary;
        if (reminderTime) schedule.reminderTimeLocal = reminderTime;
        else if (typeof rawReminderTimeLocal === "string") {
          schedule.reminderTimeLocal = rawReminderTimeLocal;
        }
      } else if (operation.kind === "create_task" && !hasExplicitReminderField) {
        // Leave reminder keys untouched/absent so a fresh create derives the
        // same default reminder it would without an override.
      } else {
        schedule.remindAt = null;
        if (!preserveDisabledReminderConfig) {
          schedule.reminderTimeLocal = null;
        }
      }
    }

    if (sourceRrule && typeof date === "string") {
      let dtstartLocal: string;
      if (typeof schedule.dueAt === "string") {
        let timePart = "09:00:00";
        try {
          timePart =
            overrideWallTime(wallTimeInZone(schedule.dueAt, timezone)) ??
            "09:00:00";
        } catch {
          // keep the default wall clock
        }
        dtstartLocal = `${date}T${timePart}`;
      } else if (sourceDtstart?.includes("T")) {
        const existingTime =
          overrideWallTime(sourceDtstart.slice(11, 19)) ?? "09:00:00";
        dtstartLocal = `${date}T${existingTime}`;
      } else if (sourceDtstart && !sourceDtstart.includes("T")) {
        dtstartLocal = date;
      } else {
        dtstartLocal = `${date}T09:00:00`;
      }
      schedule.dtstartLocal = dtstartLocal;
    }
  }

  if (operation.kind === "create_task") {
    const input = { ...operation.input, ...schedule };
    if (hasList) input.listId = override.listId ?? null;
    return { ...operation, input };
  }
  const patch = { ...operation.patch, ...schedule };
  if (hasList) patch.listId = override.listId ?? null;
  return { ...operation, patch };
}

function applyProposalOnce(
  store: TaskStore,
  proposalId: string,
  options: ApplyProposalOptions,
): ApplyProposalResult {
  return store.transaction(() => {
    const existing = store.getProposal(proposalId);
    if (!existing) {
      throw new AgentError("not_found", "Proposal was not found.", 404);
    }
    if (existing.status !== "pending") {
      throw new AgentError(
        "proposal_not_pending",
        `Proposal is ${existing.status}; it cannot be applied.`,
        409,
      );
    }
    if (existing.expiresAt && Date.parse(existing.expiresAt) <= Date.now()) {
      // Do NOT mark expired here: this throw rolls the apply transaction
      // back, which would undo the mark and leave the row `pending` forever.
      // The catch in `applyProposal` persists the transition outside the
      // rolled-back transaction, then rethrows this same error.
      throw new AgentError("proposal_expired", "Proposal expired. Ask again for a fresh one.", 409);
    }
    if (existing.baseRev !== null && options.baseRev === undefined) {
      throw new AgentError(
        "proposal_conflict",
        "This proposal needs its base revision. Refresh and review it again.",
        412,
      );
    }
    if (options.baseRev !== undefined && existing.baseRev !== options.baseRev) {
      throw new AgentError(
        "proposal_conflict",
        `Proposal base rev ${existing.baseRev ?? "none"} does not match ${options.baseRev}.`,
        412,
      );
    }
    const operations = parseOperations(
      String(store.getProposalRow(proposalId)?.["operations_json"] ?? "[]"),
    );
    const selected = selectOperations(operations, options);
    if (selected.length === 0) {
      throw new AgentError("invalid_proposal", "Select at least one operation.", 400);
    }
    const selectedHash = hashPayload(
      selected.map(({ operation }) => operation),
    );
    const allSelected = selected.length === operations.length;
    if (allSelected && selectedHash !== existing.payloadHash) {
      throw new AgentError(
        "proposal_conflict",
        "The proposal payload changed since it was previewed. Refresh and review it again.",
        412,
      );
    }
    if (options.payloadHash && selectedHash !== options.payloadHash) {
      throw new AgentError(
        "proposal_conflict",
        "The proposal payload changed since it was previewed. Refresh and review it again.",
        412,
      );
    }

    const batchId = newId();
    const activityIds: number[] = [];
    let applied = 0;
    // A proposal may touch the same task twice (or create then update an
    // explicit id). The first operation owns the snapshot revision; later
    // operations in the same proposal must use the revision produced by the
    // earlier one, otherwise the batch races itself with a false 412.
    const touchedTargets = new Set<string>();
    // Daily/list note targets already written by this batch: a second replace
    // on the same target in one proposal must not race the first op's rev bump.
    const touchedNoteTargets = new Set<string>();
    const revisionFor = (taskId: string, baseRev?: number): number | undefined => {
      if (!touchedTargets.has(taskId)) return baseRev;
      return store.getTaskRow(taskId)?.rev;
    };

    for (const { operation: rawOperation, index } of selected) {
      const overridden = withOverride(
        store,
        rawOperation,
        index,
        options.overrides,
        store.timezone(),
      );
      const operation: ProposalOperation =
        overridden.kind === "delete_item"
          ? {
              kind: "delete_task",
              operationId: overridden.operationId,
              taskId: overridden.itemId,
              baseRev: overridden.baseRev,
              title: overridden.title,
            }
          : overridden;
      const opId = operation.operationId;

      if (operation.kind === "create_list") {
        const name = operation.name.trim().slice(0, 200);
        if (!name) {
          throw new AgentError("invalid_proposal", "A list name is required.", 400);
        }
        const list = store.createList({
          id: operation.listId,
          name,
          mode: operation.mode,
          color: operation.color ?? null,
        });
        touchedTargets.add(`list:${list.id}`);
        const row = store.getList(list.id);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "list.create",
          entityType: "list",
          entityId: list.id,
          before: null,
          after: row ? { list: row } : null,
          summary: `Created list “${list.name}” via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "create_task") {
        const before = null;
        const created = store.createTask({
          ...operation.input,
          id: operation.input.id ?? newId(),
        });
        touchedTargets.add(created.id);
        const wantsCompleted =
          (operation.input as unknown as Record<string, unknown>)["status"] === "done" ||
          Boolean((operation.input as unknown as Record<string, unknown>)["completedAt"]);
        let completion: Record<string, unknown> | null = null;
        if (wantsCompleted) {
          const completed = store.completeTask(created.id);
          completion = completed.completion as unknown as Record<string, unknown>;
        }
        const row = store.getTaskRow(created.id);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.create",
          entityType: "task",
          entityId: created.id,
          before,
          after: activitySnapshot(row, completion),
          summary: `Created “${created.title}” via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "update_daily_note") {
        const beforeNote = store.getDailyNoteRow(operation.date);
        // Optimistic check for replace ops (mirrors the task-note
        // `stale_revision`/412 shape). Legacy proposals created before the
        // server-stamped expectedRev existed carry no recorded rev and
        // proceed as before. Append joins live content below. Throwing here
        // aborts the transaction, leaving content untouched and the proposal
        // pending for re-review.
        if (
          operation.mode === "replace" &&
          typeof operation.expectedRev === "number" &&
          Number.isFinite(operation.expectedRev) &&
          !touchedNoteTargets.has(`daily:${operation.date}`)
        ) {
          const rawRev = beforeNote ? Number(beforeNote["rev"]) : 0;
          const currentRev = Number.isFinite(rawRev) ? rawRev : 0;
          if (currentRev !== operation.expectedRev) {
            throw new AgentError(
              "stale_revision",
              `Daily note ${operation.date} changed (rev ${currentRev}, expected ${operation.expectedRev}). Re-read it and try again.`,
              412,
            );
          }
        }
        const current =
          typeof beforeNote?.["content"] === "string"
            ? String(beforeNote["content"])
            : "";
        const next =
          operation.mode === "append"
            ? joinNotes(current, operation.content)
            : operation.content;
        assertNoteWithinCap(next, `Daily note ${operation.date}`);
        touchedNoteTargets.add(`daily:${operation.date}`);
        const written = store.writeDailyNote(operation.date, next);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "daily_note.update",
          entityType: "daily_note",
          entityId: operation.date,
          before: { dailyNote: written.before },
          after: { dailyNote: written.after },
          summary: `Updated the scratchpad for ${operation.date} via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "update_list_note") {
        const beforeList = store.getList(operation.listId);
        if (!beforeList) {
          throw new AgentError(
            "not_found",
            `List ${operation.listId} was not found.`,
            404,
          );
        }
        // Same replace-only optimistic check as update_daily_note above,
        // mirrored against the list row rev (legacy proposals without a
        // recorded expectedRev proceed as before; append is unaffected).
        if (
          operation.mode === "replace" &&
          typeof operation.expectedRev === "number" &&
          Number.isFinite(operation.expectedRev) &&
          !touchedNoteTargets.has(`list:${operation.listId}`)
        ) {
          const rawRev = Number(beforeList["rev"]);
          const currentRev = Number.isFinite(rawRev) ? rawRev : 0;
          if (currentRev !== operation.expectedRev) {
            throw new AgentError(
              "stale_revision",
              `List ${operation.listId} changed (rev ${currentRev}, expected ${operation.expectedRev}). Re-read it and try again.`,
              412,
            );
          }
        }
        touchedNoteTargets.add(`list:${operation.listId}`);
        const current =
          typeof beforeList["header_note"] === "string"
            ? String(beforeList["header_note"])
            : null;
        const joined =
          operation.mode === "append"
            ? joinNotes(current, operation.content)
            : operation.content;
        assertNoteWithinCap(joined, `List ${operation.listId} note`);
        const written = store.writeListHeaderNote(
          operation.listId,
          joined.trim() ? joined : null,
        );
        const listName = String(written.after["name"] ?? "list");
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "list.note",
          entityType: "list",
          entityId: operation.listId,
          before: { list: written.before },
          after: { list: written.after },
          summary: `Updated note on “${listName}” via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      const taskId = operation.taskId;
      if (operation.kind === "update_task") {
        const patch = patchWithoutInternalFields(operation.patch);
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        // Legacy proposals may still carry `update_task` + `status: "done"`.
        // A raw status write bypasses task_completions, recurrence advance,
        // and delivery cancellation, so normalize it to the real completion
        // path at apply time. Keep `cancelled` as the existing delete-like
        // status proposal.
        if (patch.status === "done") {
          const { status: _status, ...rest } = patch;
          void _status;
          const result = store.completeTask(taskId, undefined, expectedRev);
          if (Object.keys(rest).length > 0) {
            store.updateTask(taskId, rest, store.getTaskRow(taskId)?.rev);
          }
          const afterRow = store.getTaskRow(taskId);
          const seq = store.insertActivity({
            actor: "user",
            actorId: options.actorId,
            batchId,
            opId,
            action: "task.complete",
            entityType: "task",
            entityId: taskId,
            before: activitySnapshot(beforeRow, null),
            after: activitySnapshot(afterRow, result.completion),
            summary: `Completed ${beforeRow ? `“${String(beforeRow["title"])}”` : "task"} via approved proposal`,
          });
          activityIds.push(seq);
          applied += 1;
          continue;
        }
        let restoredCompletions: Array<Record<string, unknown>> = [];
        if (patch.status === "open" && patch.completedAt === null) {
          const reopened = store.reopenTask(taskId, expectedRev);
          restoredCompletions = reopened.completions;
          const { status: _status, completedAt: _completedAt, ...rest } = patch;
          void _status;
          void _completedAt;
          if (Object.keys(rest).length > 0) {
            store.updateTask(taskId, rest, store.getTaskRow(taskId)?.rev);
          }
        } else {
          store.updateTask(taskId, patch, expectedRev);
        }
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.update",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null, restoredCompletions),
          after: activitySnapshot(afterRow, null),
          summary: `Updated ${beforeRow ? `“${String(beforeRow["title"])}”` : "task"} via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "delete_task") {
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        const result = store.softDeleteTask(taskId, expectedRev);
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.delete",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null),
          after: activitySnapshot(afterRow, null),
          summary: `Deleted ${beforeRow ? `“${String(beforeRow["title"])}”` : "task"} via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        void result;
        continue;
      }

      if (operation.kind === "complete_task") {
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        const result = store.completeTask(
          taskId,
          operation.occurrenceKey,
          expectedRev,
        );
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.complete",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null),
          after: activitySnapshot(afterRow, result.completion),
          summary: `Completed ${beforeRow ? `“${String(beforeRow["title"])}”` : "task"} via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "update_task_note") {
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        const existingTask = store.getTask(taskId);
        if (!existingTask) {
          throw new AgentError(
            "not_found",
            `Task ${taskId} was not found.`,
            404,
          );
        }
        const nextNotes =
          operation.mode === "append"
            ? joinNotes(existingTask.notes, operation.note)
            : operation.note;
        assertNoteWithinCap(nextNotes, `Task ${taskId} note`);
        store.updateTask(
          taskId,
          { notes: nextNotes || null },
          expectedRev,
        );
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.note",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null),
          after: activitySnapshot(afterRow, null),
          summary: `Updated note on “${existingTask.title}” via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "uncomplete_task") {
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        const reopened = store.reopenTask(taskId, expectedRev);
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.reopen",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null, reopened.completions),
          after: activitySnapshot(afterRow, null),
          summary: `Reopened “${beforeRow ? String(beforeRow["title"]) : "task"}” via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "snooze_task") {
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        store.snoozeTask(taskId, operation.until, expectedRev);
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.snooze",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null),
          after: activitySnapshot(afterRow, null),
          summary: `Snoozed ${beforeRow ? `“${String(beforeRow["title"])}”` : "task"} via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }

      if (operation.kind === "skip_task") {
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        const result = store.skipTask(
          taskId,
          operation.occurrenceKey,
          expectedRev,
        );
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.skip",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null),
          after: activitySnapshot(afterRow, result.completion),
          summary: `Skipped ${beforeRow ? `“${String(beforeRow["title"])}”` : "task"} via approved proposal`,
        });
        activityIds.push(seq);
        applied += 1;
        continue;
      }
    }

    const appliedRev = store.currentMaxRev();
    const lastActivity = activityIds[activityIds.length - 1] ?? null;
    store.markProposal(proposalId, "applied", appliedRev, lastActivity);
    const updated = store.getProposal(proposalId);
    if (!updated) {
      throw new AgentError("write_failed", "Proposal disappeared after apply.", 500);
    }
    return {
      proposal: attachPreview(store, updated),
      applied,
      batchId,
      activityIds,
      appliedRev,
    };
  });
}

export function applyProposal(
  store: TaskStore,
  proposalId: string,
  options: ApplyProposalOptions,
): ApplyProposalResult {
  try {
    return applyProposalOnce(store, proposalId, options);
  } catch (error) {
    if (error instanceof AgentError && error.code === "proposal_expired") {
      // The apply transaction has rolled back, so no task mutation survives.
      // Settle the row durably in its own small transaction, OUTSIDE that
      // rolled-back transaction. The `status = 'pending'` guard makes the
      // transition exactly-once: a concurrent winner (applied / dismissed /
      // already expired) changes zero rows here, and its `rev` bump is never
      // repeated. The original 409 `proposal_expired` is then rethrown
      // unchanged, so this attempt's error contract is preserved; a later
      // attempt instead hits the pre-expiry `status !== 'pending'` check in
      // `applyProposalOnce` and returns 409 `proposal_not_pending`.
      store.transaction(() => {
        store.db
          .prepare(
            `UPDATE proposals
             SET status = 'expired', rev = rev + 1, updated_at = ?
             WHERE id = ? AND user_id = ? AND status = 'pending'
               AND deleted_at IS NULL`,
          )
          .run(nowIso(), proposalId, store.getUser().id);
      });
    }
    throw error;
  }
}

export function dismissProposal(
  store: TaskStore,
  proposalId: string,
  actorId: string,
): ProposalRecord {
  // Settle expired pending rows first (same as GET /api/proposals): an
  // expired proposal is no longer pending and must reject dismissal instead
  // of being marked dismissed.
  store.expireProposals();
  try {
    return store.transaction(() => {
      const proposal = store.getProposal(proposalId);
      if (!proposal) throw new AgentError("not_found", "Proposal was not found.", 404);
      if (proposal.status !== "pending") {
        throw new AgentError(
          "proposal_not_pending",
          `Proposal is ${proposal.status}; it cannot be dismissed.`,
          409,
        );
      }
      if (proposal.expiresAt && Date.parse(proposal.expiresAt) <= Date.now()) {
        // Rare race after expireProposals(); settle durably outside the
        // rolled-back transaction in the catch below.
        throw new AgentError(
          "proposal_expired",
          "Proposal expired. Ask again for a fresh one.",
          409,
        );
      }
      const batchId = newId();
      store.insertActivity({
        actor: "user",
        actorId,
        batchId,
        action: "proposal.dismiss",
        entityType: "proposal",
        entityId: proposalId,
        before: { status: proposal.status },
        after: { status: "dismissed" },
        summary: `Dismissed proposal “${proposal.summary}”`,
      });
      store.markProposal(proposalId, "dismissed");
      const updated = store.getProposal(proposalId);
      if (!updated) throw new AgentError("write_failed", "Proposal was not persisted.", 500);
      return attachPreview(store, updated);
    });
  } catch (error) {
    if (error instanceof AgentError && error.code === "proposal_expired") {
      store.transaction(() => {
        store.db
          .prepare(
            `UPDATE proposals
             SET status = 'expired', rev = rev + 1, updated_at = ?
             WHERE id = ? AND user_id = ? AND status = 'pending'
               AND deleted_at IS NULL`,
          )
          .run(nowIso(), proposalId, store.getUser().id);
      });
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ENVELOPE_KEYS = new Set([
  "task",
  "completion",
  "completions",
  "dailyNote",
  "list",
]);

function envelopeRow(
  value: unknown,
  key: string,
): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new AgentError(
      "invalid_snapshot",
      `Activity snapshot ${key} must be an object or null.`,
      400,
    );
  }
  return value;
}

function envelopeRows(
  value: unknown,
  key: string,
): Array<Record<string, unknown>> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new AgentError(
      "invalid_snapshot",
      `Activity snapshot ${key} must be a bounded array.`,
      400,
    );
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const entry of value) {
    if (entry === null || entry === undefined) continue;
    if (!isRecord(entry)) {
      throw new AgentError(
        "invalid_snapshot",
        `Activity snapshot ${key} entries must be objects.`,
        400,
      );
    }
    rows.push(entry);
  }
  return rows;
}

function envelopeCompletions(
  envelope: ActivityEnvelope,
): Array<Record<string, unknown>> {
  const rows = [...envelope.completions];
  if (envelope.completion) {
    const singleId = envelope.completion["id"];
    if (!rows.some((row) => row["id"] === singleId)) {
      rows.unshift(envelope.completion);
    }
  }
  return rows;
}

/**
 * Activity snapshots are untrusted input (they can arrive through sync or a
 * restored backup). Only documented envelope keys are accepted, and each must
 * be an object or null; anything else fails closed with a typed error instead
 * of being replayed as a partial row.
 */
function parseEnvelope(json: unknown): ActivityEnvelope {
  const empty: ActivityEnvelope = {
    task: null,
    completion: null,
    completions: [],
    dailyNote: null,
    list: null,
  };
  if (json === null || json === undefined || json === "") {
    return empty;
  }
  if (typeof json !== "string") {
    throw new AgentError(
      "invalid_snapshot",
      "Activity snapshot is not stored as JSON text.",
      400,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new AgentError(
      "invalid_snapshot",
      "Activity snapshot is not valid JSON.",
      400,
    );
  }
  if (parsed === null) return empty;
  if (!isRecord(parsed)) {
    throw new AgentError(
      "invalid_snapshot",
      "Activity snapshot must be an object envelope.",
      400,
    );
  }
  // Legacy/current wrappers carry one or more named rows: { task, completion },
  // { dailyNote }, or { list }. Current task writers also store the flat row,
  // matching the REST path, with `completion` beside it. Both forms are
  // accepted so rows written before the change stay undoable.
  if (
    Object.prototype.hasOwnProperty.call(parsed, "task") ||
    Object.prototype.hasOwnProperty.call(parsed, "dailyNote") ||
    Object.prototype.hasOwnProperty.call(parsed, "list")
  ) {
    for (const key of Object.keys(parsed)) {
      if (!ENVELOPE_KEYS.has(key)) {
        throw new AgentError(
          "invalid_snapshot",
          `Activity snapshot contains an unexpected key: ${key.slice(0, 64)}.`,
          400,
        );
      }
    }
    return {
      task: envelopeRow(parsed["task"], "task"),
      completion: envelopeRow(parsed["completion"], "completion"),
      completions: envelopeRows(parsed["completions"], "completions"),
      dailyNote: envelopeRow(parsed["dailyNote"], "dailyNote"),
      list: envelopeRow(parsed["list"], "list"),
    };
  }

  const { completion, completions, ...row } = parsed;
  return {
    task: row as Record<string, unknown>,
    completion: envelopeRow(completion, "completion"),
    completions: envelopeRows(completions, "completions"),
    dailyNote: null,
    list: null,
  };
}

/**
 * Classify one activity row as a delete undo. Both undo entry points share
 * the generic task-restore path, so the allowance to write into a trashed
 * row must be decided per row: only a row whose own write trashed the task
 * (`task.delete`, or a live before snapshot with a trashed after snapshot)
 * may resurrect it. Every other action (update/complete/snooze/…) keeps the
 * store's default `already_deleted` guard. The rev guard is the
 * assertAfterRevision equivalent from the domain undo delete path, taken
 * from the activity's after snapshot; a forced proposal undo skips it, the
 * same way force skips the modified-since-apply pre-scan.
 */
function deleteUndoRestoreOptions(
  action: string,
  before: ActivityEnvelope,
  after: ActivityEnvelope,
  force = false,
): { allowDeleted: true; expectedAfterRev?: number } | undefined {
  const trashedByThisRow =
    before.task != null &&
    before.task["deleted_at"] == null &&
    after.task != null &&
    after.task["deleted_at"] != null;
  if (action !== "task.delete" && !trashedByThisRow) return undefined;
  const expectedAfterRev = Number(after.task?.["rev"]);
  return {
    allowDeleted: true,
    ...(!force && Number.isFinite(expectedAfterRev)
      ? { expectedAfterRev }
      : {}),
  };
}

export function undoProposal(
  store: TaskStore,
  proposalId: string,
  actorId: string,
  options: { force?: boolean } = {},
): { proposal: ProposalRecord; undone: number; batchId: string } {
  return store.transaction(() => {
    const proposal = store.getProposal(proposalId);
    if (!proposal) throw new AgentError("not_found", "Proposal was not found.", 404);
    if (proposal.status !== "applied") {
      throw new AgentError(
        "proposal_not_applied",
        `Proposal is ${proposal.status}; there is nothing to undo.`,
        409,
      );
    }
    const anchor =
      proposal.appliedActivityId != null
        ? store.activitySeq(proposal.appliedActivityId)
        : null;
    const originalBatchId = anchor ? String(anchor["batch_id"] ?? "") : "";
    if (!originalBatchId) {
      throw new AgentError(
        "undo_unavailable",
        "The applied batch is no longer in the activity log.",
        409,
      );
    }
    const rows = store
      .activityForBatch(originalBatchId)
      .filter((row) => {
        const action = String(row["action"] ?? "");
        return !action.startsWith("undo.") && !action.endsWith(".undo");
      })
      .reverse();
    if (rows.length === 0) {
      throw new AgentError("undo_unavailable", "No applied activity was found.", 409);
    }

    // Refuse to overwrite work that landed after the proposal was applied.
    // A proposal may update the same entity more than once, so compare the
    // live revision against that entity's LAST activity row, not every row.
    // Collect every changed title first so the reviewer sees the full set.
    if (!options.force) {
      const modified: Array<{ id: string; title: string }> = [];
      const markModified = (id: string, title: string): void => {
        const existing = modified.find((entry) => entry.id === id);
        if (existing) {
          existing.title = title;
          return;
        }
        modified.push({ id, title });
      };
      const createdTaskIds = new Set<string>();
      for (const row of rows) {
        if (String(row["action"] ?? "") !== "task.create") continue;
        const after = parseEnvelope(row["after_json"]);
        if (after.task?.["id"]) {
          createdTaskIds.add(String(after.task["id"]));
        }
      }
      // A list created by a proposal may also have its header note updated
      // later in the same batch: the live revision must match the last list
      // activity row, not the create snapshot alone.
      const latestListAfter = new Map<string, Record<string, unknown>>();
      for (const row of rows) {
        if (String(row["entity_type"] ?? "") !== "list") continue;
        const entityId = String(row["entity_id"] ?? "");
        if (!entityId || latestListAfter.has(entityId)) continue;
        const after = parseEnvelope(row["after_json"]);
        if (after.list) latestListAfter.set(entityId, after.list);
      }
      const seen = new Set<string>();
      for (const row of rows) {
        const action = String(row["action"] ?? "");
        const entityId = String(row["entity_id"] ?? "");
        const entityType = String(row["entity_type"] ?? "");
        if (!entityId || entityType === "proposal") continue;
        // list.create has its own extra-task conflict check; a later
        // list.note row for the same list must not mark it as already seen.
        const seenKey =
          action === "list.create"
            ? `list.create:${entityId}`
            : `${entityType}:${entityId}`;
        if (seen.has(seenKey)) continue;
        seen.add(seenKey);

        if (action === "list.create") {
          const live = store.getList(entityId);
          if (!live) continue;
          const parsed = JSON.parse(String(row["after_json"] ?? "null")) as
            | { list?: Record<string, unknown> }
            | null;
          const afterList = latestListAfter.get(entityId) ?? parsed?.list ?? null;
          const expectedRev = Number(afterList?.["rev"]);
          const extraTasks = (
            store.db
              .prepare(
                "SELECT id FROM tasks WHERE list_id = ? AND deleted_at IS NULL",
              )
              .all(entityId) as Array<{ id: string }>
          ).filter((task) => !createdTaskIds.has(task.id));
          if (
            extraTasks.length > 0 ||
            (Number.isFinite(expectedRev) &&
              Number(live["rev"]) !== expectedRev)
          ) {
            markModified(
              entityId,
              String(afterList?.["name"] ?? live["name"] ?? "list"),
            );
          }
          continue;
        }

        if (entityType === "daily_note") {
          const live = store.getDailyNoteRow(entityId);
          const after = parseEnvelope(row["after_json"]);
          const expectedRev = after.dailyNote
            ? Number(after.dailyNote["rev"])
            : 0;
          const liveRev = live ? Number(live["rev"]) : 0;
          if (Number.isFinite(expectedRev) && liveRev !== expectedRev) {
            modified.push({ id: entityId, title: entityId });
          }
          continue;
        }

        if (action === "list.note") {
          const live = store.getList(entityId);
          if (!live) continue;
          const after = parseEnvelope(row["after_json"]);
          const expectedRev = Number(after.list?.["rev"]);
          if (
            Number.isFinite(expectedRev) &&
            Number(live["rev"]) !== expectedRev
          ) {
            markModified(
              entityId,
              String(live["name"] ?? after.list?.["name"] ?? "list"),
            );
          }
          continue;
        }

        const current = store.getTaskRow(entityId);
        if (!current || current["deleted_at"] != null) continue;
        const after = parseEnvelope(row["after_json"]);
        const expectedRev = Number(after.task?.["rev"]);
        if (
          Number.isFinite(expectedRev) &&
          Number(current["rev"]) !== expectedRev
        ) {
          modified.push({
            id: entityId,
            title: String(current["title"] ?? after.task?.["title"] ?? "item"),
          });
        }
      }
      if (modified.length > 0) {
        throw new AgentError(
          "undo_conflict",
          "Some items changed after the proposal was applied. Review them, or undo with force.",
          409,
          {
            modifiedTitles: modified.map((entry) => entry.title),
            modifiedItems: modified,
          },
        );
      }
    }

    const undoBatchId = newId();
    let undone = 0;
    for (const row of rows) {
      const before = parseEnvelope(row["before_json"]);
      const after = parseEnvelope(row["after_json"]);
      const action = String(row["action"] ?? "");
      const entityId = String(row["entity_id"] ?? "");
      if (action === "list.create") {
        // List activity stores `{ list: row }`; the list is created by this
        // proposal, so undo soft-deletes it after its items are removed.
        let listRow: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(String(row["after_json"] ?? "null")) as
            | { list?: Record<string, unknown> }
            | null;
          listRow = parsed?.list ?? null;
        } catch {
          listRow = null;
        }
        const live = store.getList(entityId);
        if (live) {
          // Force-undoing a list that gained tasks after apply must not hide
          // them: move the later additions back to the inbox first.
          const remaining = store.db
            .prepare(
              "SELECT id FROM tasks WHERE list_id = ? AND deleted_at IS NULL",
            )
            .all(entityId) as Array<{ id: string }>;
          for (const task of remaining) {
            store.updateTask(task.id, { listId: null });
          }
          store.softDeleteList(entityId);
          store.insertActivity({
            actor: "user",
            actorId,
            batchId: undoBatchId,
            action: "list.create.undo",
            entityType: "list",
            entityId,
            before: listRow,
            after: null,
            summary: "Undid an approved list creation",
          });
          undone += 1;
        }
        continue;
      }
      if (action === "task.create") {
        if (after.task && after.task["id"]) {
          const createdId = String(after.task["id"]);
          const live = store.getTaskRow(createdId);
          if (live && live["deleted_at"] == null) {
            store.softDeleteTask(createdId);
            for (const completion of envelopeCompletions(after)) {
              if (completion["id"]) {
                store.softDeleteCompletion(
                  String(completion["id"]),
                  createdId,
                );
              }
            }
            store.insertActivity({
              actor: "user",
              actorId,
              batchId: undoBatchId,
              action: "task.create.undo",
              entityType: "task",
              entityId: createdId,
              before: activitySnapshot(live, null),
              after: activitySnapshot(store.getTaskRow(createdId), null),
              summary: "Undid an approved creation",
            });
            undone += 1;
          }
        }
        continue;
      }
      const entityType = String(row["entity_type"] ?? "");
      if (entityType === "daily_note") {
        store.restoreDailyNote(before.dailyNote, entityId);
        store.insertActivity({
          actor: "user",
          actorId,
          batchId: undoBatchId,
          action: "daily_note.update.undo",
          entityType: "daily_note",
          entityId,
          before: { dailyNote: after.dailyNote },
          after: { dailyNote: before.dailyNote },
          summary: "Undid a scratchpad update from approved proposal",
        });
        undone += 1;
        continue;
      }
      if (action === "list.note") {
        const headerNote = before.list?.["header_note"];
        store.restoreListHeaderNote(
          entityId,
          headerNote === undefined ? null : (headerNote as string | null),
        );
        store.insertActivity({
          actor: "user",
          actorId,
          batchId: undoBatchId,
          action: "list.note.undo",
          entityType: "list",
          entityId,
          before: { list: after.list },
          after: { list: before.list },
          summary: "Undid a list note update from approved proposal",
        });
        undone += 1;
        continue;
      }
      const currentRow = store.getTaskRow(entityId);
      if (before.task) {
        store.restoreTaskRow(
          before.task,
          entityId,
          deleteUndoRestoreOptions(action, before, after, options.force),
        );
      }
      for (const completion of envelopeCompletions(after)) {
        if (completion["id"]) {
          store.softDeleteCompletion(String(completion["id"]), entityId);
        }
      }
      for (const completion of envelopeCompletions(before)) {
        if (completion["id"]) {
          store.restoreCompletion(completion, entityId);
        }
      }
      store.insertActivity({
        actor: "user",
        actorId,
        batchId: undoBatchId,
        action: `${action || "task.update"}.undo`,
        entityType: "task",
        entityId,
        before: activitySnapshot(currentRow, null),
        after: activitySnapshot(before.task, null),
        summary: `Undid ${action.replace("task.", "")} from approved proposal`,
      });
      undone += 1;
    }
    store.markProposal(proposalId, "dismissed");
    const updated = store.getProposal(proposalId);
    if (!updated) throw new AgentError("write_failed", "Proposal was not persisted.", 500);
    return {
      proposal: attachPreview(store, updated),
      undone,
      batchId: undoBatchId,
    };
  });
}

/**
 * Undo one immediate write batch produced by an MCP tool. Proposal apply uses
 * the proposal-specific wrapper above; both end up replaying the same activity
 * snapshots.
 */
export function undoActivityBatch(
  store: TaskStore,
  batchId: string,
  actorId: string,
): { undone: number; batchId: string } {
  return store.transaction(() => {
    const user = store.getUser();
    if (actorId !== user.id) {
      // The store is authoritative; a mismatched caller is treated like a
      // foreign batch so the API never attributes an undo to another account.
      throw new AgentError("undo_unavailable", "Nothing to undo for this batch.", 404);
    }
    const rows = store
      .activityForBatch(batchId, user.id)
      .filter((row) => {
        const action = String(row["action"] ?? "");
        return !action.startsWith("undo.") && !action.endsWith(".undo");
      })
      .reverse();
    if (rows.length === 0) {
      throw new AgentError("undo_unavailable", "Nothing to undo for this batch.", 404);
    }
    // An applied proposal's batch must go through undoProposal: that path
    // enforces per-entity conflict checks and transitions the proposal out of
    // `applied`. Letting the generic endpoint replay its activity rows
    // bypassed both (and could be repeated).
    const proposalOwner = store.db
      .prepare(
        `SELECT id FROM proposals
          WHERE user_id = ? AND deleted_at IS NULL
            AND applied_activity_id IN (
              SELECT seq FROM activity WHERE batch_id = ? AND user_id = ?
            )
          LIMIT 1`,
      )
      .get(user.id, batchId, user.id) as { id: string } | undefined;
    if (proposalOwner) {
      const delegated = undoProposal(store, proposalOwner.id, actorId);
      return { undone: delegated.undone, batchId: delegated.batchId };
    }
    const undoBatchId = newId();
    let undone = 0;
    for (const row of rows) {
      const before = parseEnvelope(row["before_json"]);
      const after = parseEnvelope(row["after_json"]);
      const action = String(row["action"] ?? "");
      const entityId = String(row["entity_id"] ?? "");
      if (action === "task.create") {
        if (after.task && after.task["id"]) {
          const createdId = String(after.task["id"]);
          const live = store.getTaskRow(createdId);
          if (live && live["deleted_at"] == null) {
            store.softDeleteTask(createdId);
            store.insertActivity({
              actor: "user",
              actorId,
              batchId: undoBatchId,
              action: "task.create.undo",
              entityType: "task",
              entityId: createdId,
              before: activitySnapshot(live, null),
              after: activitySnapshot(store.getTaskRow(createdId), null),
              summary: "Undid an agent creation",
            });
            undone += 1;
          }
        }
        continue;
      }
      const entityType = String(row["entity_type"] ?? "");
      if (entityType === "daily_note") {
        const live = store.getDailyNoteRow(entityId);
        const expectedRev = after.dailyNote
          ? Number(after.dailyNote["rev"])
          : 0;
        const liveRev = live ? Number(live["rev"]) : 0;
        if (Number.isFinite(expectedRev) && liveRev !== expectedRev) {
          throw new AgentError(
            "undo_conflict",
            "That note changed after the agent write; nothing was undone.",
            409,
          );
        }
        store.restoreDailyNote(before.dailyNote, entityId);
        store.insertActivity({
          actor: "user",
          actorId,
          batchId: undoBatchId,
          action: "daily_note.update.undo",
          entityType: "daily_note",
          entityId,
          before: { dailyNote: after.dailyNote },
          after: { dailyNote: before.dailyNote },
          summary: "Undid a scratchpad update from an agent change",
        });
        undone += 1;
        continue;
      }
      if (action === "list.note") {
        const live = store.getList(entityId);
        if (live) {
          const expectedRev = Number(after.list?.["rev"]);
          if (
            Number.isFinite(expectedRev) &&
            Number(live["rev"]) !== expectedRev
          ) {
            throw new AgentError(
              "undo_conflict",
              "That list note changed after the agent write; nothing was undone.",
              409,
            );
          }
        }
        const headerNote = before.list?.["header_note"];
        store.restoreListHeaderNote(
          entityId,
          headerNote === undefined ? null : (headerNote as string | null),
        );
        store.insertActivity({
          actor: "user",
          actorId,
          batchId: undoBatchId,
          action: "list.note.undo",
          entityType: "list",
          entityId,
          before: { list: after.list },
          after: { list: before.list },
          summary: "Undid a list note update from an agent change",
        });
        undone += 1;
        continue;
      }
      if (before.task) {
        const current = store.getTaskRow(entityId);
        if (current && after.task) {
          const expectedRev = Number(after.task["rev"]);
          if (
            Number.isFinite(expectedRev) &&
            Number(current["rev"]) !== expectedRev
          ) {
            throw new AgentError(
              "undo_conflict",
              "That item changed after the agent write; nothing was undone.",
              409,
            );
          }
        }
        store.restoreTaskRow(
          before.task,
          entityId,
          deleteUndoRestoreOptions(action, before, after),
        );
        for (const completion of envelopeCompletions(after)) {
          if (completion["id"]) {
            store.softDeleteCompletion(String(completion["id"]), entityId);
          }
        }
        for (const completion of envelopeCompletions(before)) {
          if (completion["id"]) {
            store.restoreCompletion(completion, entityId);
          }
        }
        store.insertActivity({
          actor: "user",
          actorId,
          batchId: undoBatchId,
          action: `${action || "task.update"}.undo`,
          entityType: "task",
          entityId,
          before: activitySnapshot(current, null),
          after: activitySnapshot(before.task, null),
          summary: `Undid ${action.replace("task.", "")} from an agent change`,
        });
        undone += 1;
      }
    }
    return { undone, batchId: undoBatchId };
  });
}

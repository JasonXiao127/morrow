/**
 * Proposal lifecycle: create -> apply selected (atomic) -> undo all.
 *
 * Applying is one SQLite immediate transaction. Any stale per-task revision,
 * expired proposal, bad payload hash, or invalid operation rolls the whole
 * batch back. The applied batch ID is derived from the first activity row so
 * undo can replay the before/after snapshots in reverse.
 */
import {
  newId,
  nowIso,
  resolveWallTime,
  wallDateInZone,
} from "@morrow/shared";
import {
  AgentError,
  type ProposalOperation,
  type ProposalRecord,
  type TaskView,
} from "./types.js";
import {
  previewOperations,
  validateOperations,
} from "./policy.js";
import { parseOperations, TaskStore } from "./store.js";
import { activitySnapshot, hashPayload } from "./util.js";

interface ActivityEnvelope {
  task: Record<string, unknown> | null;
  completion: Record<string, unknown> | null;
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

/** Append with a single newline; blank existing notes are treated as empty. */
function joinNotes(
  existing: string | null | undefined,
  addition: string,
): string {
  if (!existing || !existing.trim()) return addition;
  return `${existing}\n${addition}`;
}

function attachPreview(
  proposal: ProposalRecord,
  timezone: string,
): ProposalRecord {
  return {
    ...proposal,
    preview: previewOperations(proposal.operations, timezone),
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
    if (!hasTaskTarget(operation)) return operation;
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
  return attachPreview(proposal, store.timezone());
}

export function getProposalWithPreview(
  store: TaskStore,
  id: string,
): ProposalRecord | null {
  const proposal = store.getProposal(id);
  return proposal ? attachPreview(proposal, store.timezone()) : null;
}

export function listProposalsWithPreview(
  store: TaskStore,
  opts: { status?: string; conversationId?: string; limit?: number } = {},
): ProposalRecord[] {
  return store
    .listProposals(opts)
    .map((proposal) => attachPreview(proposal, store.timezone()));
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
    if (task?.dueDate) return task.dueDate.slice(0, 10);
    if (task?.dueAt) return wallDateInZone(task.dueAt, timezone);
  }
  return wallDateInZone(new Date(), timezone);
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

  let schedule: Record<string, unknown> = {};
  if (hasTime && !hasDate && override.remindTime === null) {
    // Clearing only the reminder must not clear the item's date.
    schedule = { remindAt: null, reminderTimeLocal: null };
  } else if (hasDate || hasTime) {
    const taskId =
      operation.kind === "update_task" ||
      operation.kind === "complete_task" ||
      operation.kind === "snooze_task" ||
      operation.kind === "skip_task" ||
      operation.kind === "delete_task" ||
      operation.kind === "update_task_note" ||
      operation.kind === "uncomplete_task"
        ? operation.taskId
        : null;
    const fallbackDate = currentLocalDateFor(store, taskId, timezone);
    const remindTime =
      override.remindTime === undefined
        ? null
        : override.remindTime;
    const date =
      override.dueDate === undefined
        ? taskId || remindTime
          ? fallbackDate
          : null
        : override.dueDate;
    schedule = { timezone };
    if (date === null) {
      schedule = {
        dueDate: null,
        dueAt: null,
        allDay: false,
        remindAt: null,
        reminderTimeLocal: null,
      };
    } else if (remindTime) {
      let instant: ReturnType<typeof resolveWallTime>;
      try {
        instant = resolveWallTime(
          `${date}T${remindTime.length === 5 ? `${remindTime}:00` : remindTime.slice(0, 8)}`,
          timezone,
        );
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
        reminderTimeLocal:
          remindTime.length === 5 ? `${remindTime}:00` : remindTime.slice(0, 8),
      };
    } else {
      schedule = {
        dueDate: date,
        dueAt: null,
        allDay: true,
        timezone,
        remindAt: null,
        reminderTimeLocal: null,
      };
    }
  }

  if (operation.kind === "create_task") {
    const input = { ...operation.input, ...schedule };
    if (hasList) input.listId = override.listId ?? null;
    return { ...operation, input };
  }
  if (operation.kind === "update_task") {
    const patch = { ...operation.patch, ...schedule };
    if (hasList) patch.listId = override.listId ?? null;
    return { ...operation, patch };
  }
  return operation;
}

export function applyProposal(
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
      store.markProposal(existing.id, "expired");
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
      const title = "title" in operation ? operation.title : undefined;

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
        const current =
          typeof beforeNote?.["content"] === "string"
            ? String(beforeNote["content"])
            : "";
        const next =
          operation.mode === "append"
            ? joinNotes(current, operation.content)
            : operation.content;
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
        const current =
          typeof beforeList["header_note"] === "string"
            ? String(beforeList["header_note"])
            : null;
        const joined =
          operation.mode === "append"
            ? joinNotes(current, operation.content)
            : operation.content;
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
        const beforeRow = store.getTaskRow(taskId);
        const expectedRev = revisionFor(taskId, operation.baseRev);
        touchedTargets.add(taskId);
        // Legacy proposals may still carry `update_task` + `status: "done"`.
        // A raw status write bypasses task_completions, recurrence advance,
        // and delivery cancellation, so normalize it to the real completion
        // path at apply time. Keep `cancelled` as the existing delete-like
        // status proposal.
        if (operation.patch.status === "done") {
          const { status: _status, ...rest } = operation.patch;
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
            summary: `Completed ${title ? `“${title}”` : "task"} via approved proposal`,
          });
          activityIds.push(seq);
          applied += 1;
          continue;
        }
        let restoredCompletion: Record<string, unknown> | null = null;
        if (
          operation.patch.status === "open" &&
          operation.patch.completedAt === null
        ) {
          const reopened = store.reopenTask(taskId, expectedRev);
          restoredCompletion = reopened.completions[0] ?? null;
          const { status: _status, completedAt: _completedAt, ...rest } =
            operation.patch;
          void _status;
          void _completedAt;
          if (Object.keys(rest).length > 0) {
            store.updateTask(taskId, rest, store.getTaskRow(taskId)?.rev);
          }
        } else {
          store.updateTask(taskId, operation.patch, expectedRev);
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
          before: activitySnapshot(beforeRow, restoredCompletion),
          after: activitySnapshot(afterRow, null),
          summary: `Updated ${title ? `“${title}”` : "task"} via approved proposal`,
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
          summary: `Deleted ${title ? `“${title}”` : "task"} via approved proposal`,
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
          summary: `Completed ${title ? `“${title}”` : "task"} via approved proposal`,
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
          summary: `Updated note on “${title ?? existingTask.title}” via approved proposal`,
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
          before: activitySnapshot(beforeRow, reopened.completions[0] ?? null),
          after: activitySnapshot(afterRow, null),
          summary: `Reopened “${title ?? String(afterRow?.["title"] ?? "task")}” via approved proposal`,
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
          summary: `Snoozed ${title ? `“${title}”` : "task"} via approved proposal`,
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
          summary: `Skipped ${title ? `“${title}”` : "task"} via approved proposal`,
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
      proposal: attachPreview(updated, store.timezone()),
      applied,
      batchId,
      activityIds,
      appliedRev,
    };
  });
}

export function dismissProposal(
  store: TaskStore,
  proposalId: string,
  actorId: string,
): ProposalRecord {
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
    return attachPreview(updated, store.timezone());
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ENVELOPE_KEYS = new Set([
  "task",
  "completion",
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
      dailyNote: envelopeRow(parsed["dailyNote"], "dailyNote"),
      list: envelopeRow(parsed["list"], "list"),
    };
  }

  const { completion, ...row } = parsed;
  return {
    task: row as Record<string, unknown>,
    completion: envelopeRow(completion, "completion"),
    dailyNote: null,
    list: null,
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
      const createdTaskIds = new Set<string>();
      for (const row of rows) {
        if (String(row["action"] ?? "") !== "task.create") continue;
        const after = parseEnvelope(row["after_json"]);
        if (after.task?.["id"]) {
          createdTaskIds.add(String(after.task["id"]));
        }
      }
      const seen = new Set<string>();
      for (const row of rows) {
        const action = String(row["action"] ?? "");
        const entityId = String(row["entity_id"] ?? "");
        const entityType = String(row["entity_type"] ?? "");
        if (!entityId || entityType === "proposal") continue;
        const seenKey = `${entityType}:${entityId}`;
        if (seen.has(seenKey)) continue;
        seen.add(seenKey);

        if (action === "list.create") {
          const live = store.getList(entityId);
          if (!live) continue;
          const parsed = JSON.parse(String(row["after_json"] ?? "null")) as
            | { list?: Record<string, unknown> }
            | null;
          const afterList = parsed?.list ?? null;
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
            modified.push({
              id: entityId,
              title: String(afterList?.["name"] ?? live["name"] ?? "list"),
            });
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
            modified.push({
              id: entityId,
              title: String(live["name"] ?? after.list?.["name"] ?? "list"),
            });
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
            if (after.completion && after.completion["id"]) {
              store.softDeleteCompletion(
                String(after.completion["id"]),
                createdId,
              );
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
        store.restoreTaskRow(before.task, entityId);
      }
      if (after.completion && after.completion["id"]) {
        store.softDeleteCompletion(
          String(after.completion["id"]),
          entityId,
        );
      }
      if (before.completion && before.completion["id"]) {
        store.restoreCompletion(before.completion, entityId);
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
      proposal: attachPreview(updated, store.timezone()),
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
        store.restoreTaskRow(before.task, entityId);
        if (after.completion && after.completion["id"]) {
          store.softDeleteCompletion(
            String(after.completion["id"]),
            entityId,
          );
        }
        if (before.completion && before.completion["id"]) {
          store.restoreCompletion(before.completion, entityId);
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

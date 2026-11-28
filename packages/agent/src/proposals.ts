/**
 * Proposal lifecycle: create -> apply selected (atomic) -> undo all.
 *
 * Applying is one SQLite immediate transaction. Any stale per-task revision,
 * expired proposal, bad payload hash, or invalid operation rolls the whole
 * batch back. The applied batch ID is derived from the first activity row so
 * undo can replay the before/after snapshots in reverse.
 */
import { newId, nowIso } from "@morrow/shared";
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
}

export interface ApplyProposalOptions {
  selectedIndexes?: number[];
  selectedOperationIds?: string[];
  payloadHash?: string;
  baseRev?: number;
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

function attachPreview(proposal: ProposalRecord): ProposalRecord {
  return { ...proposal, preview: previewOperations(proposal.operations) };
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
    if (operation.kind === "create_task") return operation;
    if (operation.baseRev !== undefined) return operation;
    const task = store.getTask(operation.taskId);
    if (!task) {
      // A later operation may target an explicit id created earlier in this
      // same proposal. There is no revision to snapshot; apply-time ordering
      // supplies the revision produced by the create.
      if (createdIds.has(operation.taskId)) return operation;
      throw new AgentError(
        "not_found",
        `Task ${operation.taskId} was not found.`,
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
  return attachPreview(proposal);
}

export function getProposalWithPreview(
  store: TaskStore,
  id: string,
): ProposalRecord | null {
  const proposal = store.getProposal(id);
  return proposal ? attachPreview(proposal) : null;
}

export function listProposalsWithPreview(
  store: TaskStore,
  opts: { status?: string; conversationId?: string; limit?: number } = {},
): ProposalRecord[] {
  return store
    .listProposals(opts)
    .map((proposal) => attachPreview(proposal));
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

    for (const { operation } of selected) {
      const opId = operation.operationId;
      const title = "title" in operation ? operation.title : undefined;
      if (operation.kind === "create_task") {
        const before = null;
        const created = store.createTask({
          ...operation.input,
          id: operation.input.id ?? newId(),
        });
        touchedTargets.add(created.id);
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
          after: activitySnapshot(row, null),
          summary: `Created “${created.title}” via approved proposal`,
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
        store.updateTask(taskId, operation.patch, expectedRev);
        const afterRow = store.getTaskRow(taskId);
        const seq = store.insertActivity({
          actor: "user",
          actorId: options.actorId,
          batchId,
          opId,
          action: "task.update",
          entityType: "task",
          entityId: taskId,
          before: activitySnapshot(beforeRow, null),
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
      proposal: attachPreview(updated),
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
    return attachPreview(updated);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ENVELOPE_KEYS = new Set(["task", "completion"]);

/**
 * Activity snapshots are untrusted input (they can arrive through sync or a
 * restored backup). Only the two documented envelope keys are accepted, and
 * each must be an object or null; anything else fails closed with a typed
 * error instead of being replayed as a partial row.
 */
function parseEnvelope(json: unknown): ActivityEnvelope {
  if (json === null || json === undefined || json === "") {
    return { task: null, completion: null };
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
  if (parsed === null) return { task: null, completion: null };
  if (!isRecord(parsed)) {
    throw new AgentError(
      "invalid_snapshot",
      "Activity snapshot must be an object envelope.",
      400,
    );
  }
  // Legacy envelopes wrapped the row: { task, completion }. Current writers
  // store the flat task row, matching the REST path, with `completion` beside
  // it. Both are accepted so rows written before the change stay undoable.
  if (Object.prototype.hasOwnProperty.call(parsed, "task")) {
    for (const key of Object.keys(parsed)) {
      if (!ENVELOPE_KEYS.has(key)) {
        throw new AgentError(
          "invalid_snapshot",
          `Activity snapshot contains an unexpected key: ${key.slice(0, 64)}.`,
          400,
        );
      }
    }
    const task = parsed["task"];
    const completion = parsed["completion"];
    if (task !== undefined && task !== null && !isRecord(task)) {
      throw new AgentError(
        "invalid_snapshot",
        "Activity snapshot task must be an object or null.",
        400,
      );
    }
    if (
      completion !== undefined &&
      completion !== null &&
      !isRecord(completion)
    ) {
      throw new AgentError(
        "invalid_snapshot",
        "Activity snapshot completion must be an object or null.",
        400,
      );
    }
    return {
      task: (task as Record<string, unknown> | null | undefined) ?? null,
      completion:
        (completion as Record<string, unknown> | null | undefined) ?? null,
    };
  }

  const { completion, ...row } = parsed;
  if (completion !== undefined && completion !== null && !isRecord(completion)) {
    throw new AgentError(
      "invalid_snapshot",
      "Activity snapshot completion must be an object or null.",
      400,
    );
  }
  return {
    task: row as Record<string, unknown>,
    completion: isRecord(completion) ? completion : null,
  };
}

export function undoProposal(
  store: TaskStore,
  proposalId: string,
  actorId: string,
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
              summary: "Undid an approved creation",
            });
            undone += 1;
          }
        }
        continue;
      }
      const currentRow = store.getTaskRow(entityId);
      if (before.task) {
        if (after.task && currentRow) {
          const expectedRev = Number(after.task["rev"]);
          if (
            Number.isFinite(expectedRev) &&
            Number(currentRow["rev"]) !== expectedRev
          ) {
            throw new AgentError(
              "undo_conflict",
              "That item changed after the proposal was applied; nothing was undone.",
              409,
            );
          }
        }
        store.restoreTaskRow(before.task, entityId);
      }
      if (after.completion && after.completion["id"]) {
        store.softDeleteCompletion(
          String(after.completion["id"]),
          entityId,
        );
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
    return { proposal: attachPreview(updated), undone, batchId: undoBatchId };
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

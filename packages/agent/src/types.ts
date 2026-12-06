/**
 * Shared types for the Morrow agent shim.
 *
 * The shim is transport-agnostic: the MCP server and proposal routes share the
 * policy, quota, store, and proposal code.
 */

export interface TaskView {
  id: string;
  title: string;
  notes: string | null;
  status: string;
  priority: number;
  listId: string | null;
  dueAt: string | null;
  dueDate: string | null;
  allDay: boolean;
  timezone: string | null;
  remindAt: string | null;
  reminderTimeLocal: string | null;
  remindOffsetMinutes: number | null;
  snoozedUntil: string | null;
  rrule: string | null;
  nextOccurrenceAt: string | null;
  nextOccurrenceLocal: string | null;
  recurrenceCount: number | null;
  recurrenceUntilDate: string | null;
  recurrenceUntilUtc: string | null;
  recurrenceMode: string | null;
  clampPolicy: string | null;
  dtstartLocal: string | null;
  seriesEndedAt: string | null;
  createdBy: string | null;
  completedAt: string | null;
  rev: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface TaskListRecord {
  id: string;
  name: string;
  color: string | null;
  isInbox: boolean;
  mode: "tasks" | "checklist";
  pinned: boolean;
  /** Open tasks in this list, computed for the workspace snapshot. */
  openCount: number;
  rev: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskCreateInput {
  id?: string;
  title: string;
  notes?: string | null;
  listId?: string | null;
  priority?: number;
  dueAt?: string | null;
  dueDate?: string | null;
  allDay?: boolean;
  timezone?: string | null;
  remindAt?: string | null;
  reminderTimeLocal?: string | null;
  remindOffsetMinutes?: number | null;
  rrule?: string | null;
  dtstartLocal?: string | null;
  recurrenceUntilUtc?: string | null;
  recurrenceUntilDate?: string | null;
  recurrenceCount?: number | null;
  wkst?: string | null;
  recurrenceMode?: "schedule" | "completion";
  clampPolicy?: "skip" | "last-day";
}

export interface TaskUpdateInput {
  title?: string;
  notes?: string | null;
  listId?: string | null;
  priority?: number;
  status?: "open" | "done" | "cancelled";
  dueAt?: string | null;
  dueDate?: string | null;
  allDay?: boolean;
  timezone?: string | null;
  remindAt?: string | null;
  reminderTimeLocal?: string | null;
  remindOffsetMinutes?: number | null;
  snoozedUntil?: string | null;
  rrule?: string | null;
  dtstartLocal?: string | null;
  nextOccurrenceAt?: string | null;
  nextOccurrenceLocal?: string | null;
  occurrenceSeq?: number;
  recurrenceUntilUtc?: string | null;
  recurrenceUntilDate?: string | null;
  recurrenceCount?: number | null;
  wkst?: string | null;
  recurrenceMode?: "schedule" | "completion";
  clampPolicy?: "skip" | "last-day";
  seriesEndedAt?: string | null;
  missedCount?: number;
  completedAt?: string | null;
  sortKey?: string;
}

export type ProposalOperation =
  | {
      kind: "create_task";
      operationId: string;
      input: TaskCreateInput;
      title?: string;
    }
  | {
      kind: "update_task";
      operationId: string;
      taskId: string;
      baseRev?: number;
      patch: TaskUpdateInput;
      title?: string;
    }
  | {
      kind: "complete_task";
      operationId: string;
      taskId: string;
      baseRev?: number;
      occurrenceKey?: string;
      title?: string;
    }
  | {
      kind: "snooze_task";
      operationId: string;
      taskId: string;
      baseRev?: number;
      until: string;
      title?: string;
    }
  | {
      kind: "skip_task";
      operationId: string;
      taskId: string;
      baseRev?: number;
      occurrenceKey?: string;
      title?: string;
    }
  | {
      kind: "delete_task";
      operationId: string;
      taskId: string;
      baseRev?: number;
      title?: string;
    }
  | {
      /** Append to or replace a task's free-form note. */
      kind: "update_task_note";
      operationId: string;
      taskId: string;
      baseRev?: number;
      note: string;
      mode: "append" | "replace";
      title?: string;
    }
  | {
      /** Reopen a completed task; the live completion row is part of undo. */
      kind: "uncomplete_task";
      operationId: string;
      taskId: string;
      baseRev?: number;
      title?: string;
    }
  | {
      /** Append to or replace the scratchpad for one wall date. */
      kind: "update_daily_note";
      operationId: string;
      date: string;
      content: string;
      mode: "append" | "replace";
      title?: string;
    }
  | {
      /** Append to or replace a list header note. */
      kind: "update_list_note";
      operationId: string;
      listId: string;
      content: string;
      mode: "append" | "replace";
      title?: string;
    }
  | {
      /** v1.1 alias emitted by models; normalized to delete_task on apply. */
      kind: "delete_item";
      operationId: string;
      itemId: string;
      baseRev?: number;
      title?: string;
    }
  | {
      kind: "create_list";
      operationId: string;
      name: string;
      mode?: "tasks" | "checklist";
      color?: string | null;
      /** Generated at proposal time so later create_item ops can reference it. */
      listId?: string;
      title?: string;
    };

export type ProposalOperationKind = ProposalOperation["kind"];

export interface ProposalPreview {
  operationId: string;
  kind: ProposalOperationKind;
  taskId: string | null;
  title: string | null;
  detail: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface ProposalRecord {
  id: string;
  /** Proposing user; null only for pre-0024 rows that had no owner to inherit. */
  userId: string | null;
  conversationId: string | null;
  summary: string;
  operations: ProposalOperation[];
  baseRev: number | null;
  payloadHash: string;
  expiresAt: string;
  status: "pending" | "applied" | "dismissed" | "expired";
  appliedRev: number | null;
  appliedActivityId: number | null;
  createdAt: string;
  updatedAt: string;
  rev: number;
  preview: ProposalPreview[];
}

export interface WriteResult<T> {
  value: T;
  before: unknown;
  after: unknown;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
}

export interface McpAuthContext {
  tokenId: string;
  /** The user this bearer acts as. Never inferred from role at call time. */
  userId: string;
  scopes: string[];
}

export interface McpToolContext {
  store: import("./store.js").TaskStore;
  quotas: import("./quotas.js").QuotaTracker;
  auth: McpAuthContext;
  sessionId: string | null;
  actorId: string;
  /**
   * Canonical public origin. `morrow_propose_changes` returns an absolute
   * review link built from it; the model-facing text carries the link.
   */
  appUrl?: string;
  emit?: (event: {
    type: string;
    conversationId: string | null;
    data: Record<string, unknown>;
  }) => void;
  now?: Date;
}

export class AgentError extends Error {
  readonly code: string;
  readonly status: number;
  /** Structured problem fields merged into the RFC 9457 response. */
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    status = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

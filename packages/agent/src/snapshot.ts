/**
 * Compact, model-friendly workspace snapshot (v1.1).
 *
 * The four MCP tools are coarse on purpose: one snapshot replaces a dozen
 * list/day/get calls. Projections use the account's IANA timezone and wall
 * dates, never raw UTC timestamps, so a model reasons in the same terms the
 * user sees.
 */
import {
  addWallDays,
  startOfWallDate,
  wallDateInZone,
  wallTimeInZone,
} from "@morrow/shared";
import { TaskStore } from "./store.js";
import type { TaskListRecord, TaskView } from "./types.js";

export interface WorkspaceListProjection {
  id: string;
  name: string;
  mode: "tasks" | "checklist";
  pinned: boolean;
  openCount: number;
}

export interface WorkspaceItemProjection {
  id: string;
  title: string;
  notes: string | null;
  listId: string | null;
  listName: string | null;
  dueDate: string | null;
  remindTime: string | null;
  repeat: string;
  completed: boolean;
  rev: number;
  priority: number;
  completedAt: string | null;
}

export interface WorkspaceSnapshot {
  localDate: string;
  dayOfWeek: string;
  timezone: string;
  lists: WorkspaceListProjection[];
  counts: {
    overdue: number;
    today: number;
    upcoming: number;
    inbox: number;
  };
  items: WorkspaceItemProjection[];
}

export interface WorkspaceOptions {
  /** Days of completed history to include (default 2, clamped 0..14). */
  includeCompletedDays?: number;
  /** Maximum items (default 150, max 300). */
  limit?: number;
  now?: Date;
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

function repeatSummary(task: TaskView): string {
  const rrule = task.rrule?.trim();
  if (!rrule) return "none";
  const freq = /(?:^|;)FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(?:;|$)/i.exec(rrule)?.[1];
  const interval = /(?:^|;)INTERVAL=(\d+)(?:;|$)/i.exec(rrule)?.[1];
  const count = /(?:^|;)COUNT=(\d+)(?:;|$)/i.exec(rrule)?.[1];
  const base =
    freq?.toUpperCase() === "DAILY"
      ? "daily"
      : freq?.toUpperCase() === "WEEKLY"
        ? "weekly"
        : freq?.toUpperCase() === "MONTHLY"
          ? "monthly"
          : freq?.toUpperCase() === "YEARLY"
            ? "yearly"
            : "custom";
  const bits = [base];
  if (interval && interval !== "1") bits.push(`every ${interval}`);
  if (count) bits.push(`${count} times`);
  if (task.recurrenceUntilDate) bits.push(`until ${task.recurrenceUntilDate}`);
  return bits.join(" ");
}

function dueDateFor(task: TaskView, timezone: string): string | null {
  // An advancing all-day series carries its next wall date separately from
  // the original DTSTART.
  if (task.allDay && task.nextOccurrenceLocal) {
    return task.nextOccurrenceLocal.slice(0, 10);
  }
  if (task.allDay && task.dueDate) return task.dueDate.slice(0, 10);
  if (task.nextOccurrenceAt) {
    return wallDateInZone(task.nextOccurrenceAt, timezone);
  }
  if (task.dueAt) return wallDateInZone(task.dueAt, timezone);
  if (task.dueDate) return task.dueDate.slice(0, 10);
  return null;
}

function remindTimeFor(task: TaskView, timezone: string): string | null {
  const local = task.reminderTimeLocal;
  if (local && /^\d{2}:\d{2}/.test(local)) return local.slice(0, 5);
  if (task.remindAt) {
    try {
      return wallTimeInZone(task.remindAt, timezone).slice(0, 5);
    } catch {
      return null;
    }
  }
  return null;
}

export function projectWorkspaceItem(
  task: TaskView,
  timezone: string,
  listName: string | null,
): WorkspaceItemProjection {
  return {
    id: task.id,
    title: task.title,
    notes: task.notes ? task.notes.slice(0, 2_000) : null,
    listId: task.listId,
    listName,
    dueDate: dueDateFor(task, timezone),
    remindTime: remindTimeFor(task, timezone),
    repeat: repeatSummary(task),
    // A recurring series stays status=open after each completed occurrence
    // and carries the last completed_at timestamp; only status=done is a
    // completed item. Treating completed_at as truth misclassified live
    // recurring work as done in snapshots, search, and the Hermes prompt.
    completed: task.status === "done",
    rev: task.rev,
    priority: task.priority,
    completedAt: task.completedAt,
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : fallback;
  return Math.max(min, Math.min(max, parsed));
}

export class SnapshotService {
  constructor(private readonly store: TaskStore) {}

  getWorkspace(options: WorkspaceOptions = {}): WorkspaceSnapshot {
    const now = options.now ?? new Date();
    const timezone = this.store.timezone();
    const localDate = wallDateInZone(now, timezone);
    const completedDays = clampInt(options.includeCompletedDays, 2, 0, 14);
    const limit = clampInt(options.limit, 150, 1, 300);

    const lists: TaskListRecord[] = this.store.listLists();
    const listById = new Map(lists.map((list) => [list.id, list]));
    // Fetch open work separately from completed context. A single "all" page
    // can be exhausted by completed rows and silently hide open items.
    const tasks = this.store.listTasks({
      status: "open",
      view: "all",
      limit: 300,
    });
    const completedCutoff =
      completedDays === 0
        ? null
        : addWallDays(localDate, -completedDays);
    let completedCutoffInstant: string | null = null;
    if (completedCutoff) {
      try {
        completedCutoffInstant = startOfWallDate(
          completedCutoff,
          timezone,
        ).instantIso;
      } catch {
        completedCutoffInstant = `${completedCutoff}T00:00:00.000Z`;
      }
    }
    // Apply the completed-days cutoff and newest-first ordering in SQL before
    // the 300-row page cap; otherwise a long history of old done rows fills
    // the page and hides recent completions.
    const completedTasks =
      completedDays === 0
        ? []
        : this.store.listTasks({
            status: "done",
            view: "all",
            limit: 300,
            ...(completedCutoffInstant
              ? { completedAfter: completedCutoffInstant }
              : {}),
          });

    // Counts are workspace-wide, not limited to the projection page.
    const counts = this.store.workspaceCounts(localDate, timezone);
    const items: WorkspaceItemProjection[] = [];
    for (const task of [...tasks, ...completedTasks]) {
      if (task.status === "cancelled") continue;
      const completed = task.status === "done";
      if (
        completed &&
        (completedCutoff === null ||
          !task.completedAt ||
          wallDateInZone(task.completedAt, timezone) < completedCutoff)
      ) {
        // Completed tasks are optional context; skip outside the window.
        continue;
      }
      items.push(
        projectWorkspaceItem(
          task,
          timezone,
          task.listId ? (listById.get(task.listId)?.name ?? null) : null,
        ),
      );
    }

    // Open work first, then the nearest dates; completed context trails.
    items.sort((left, right) => {
      if (left.completed !== right.completed) return left.completed ? 1 : -1;
      const leftDue = left.dueDate ?? "9999-99-99";
      const rightDue = right.dueDate ?? "9999-99-99";
      if (leftDue !== rightDue) return leftDue < rightDue ? -1 : 1;
      return left.title.localeCompare(right.title);
    });

    const dayOfWeek =
      WEEKDAYS[new Date(`${localDate}T12:00:00Z`).getUTCDay()] ?? "Unknown";

    return {
      localDate,
      dayOfWeek,
      timezone,
      lists: lists.map((list) => ({
        id: list.id,
        name: list.name,
        mode: list.mode,
        pinned: list.pinned,
        openCount: list.openCount,
      })),
      counts,
      items: items.slice(0, limit),
    };
  }
}

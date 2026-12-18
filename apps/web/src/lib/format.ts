import type { Task, TaskList, User } from "@/api";

export { greetingFor, plural } from "./utils";

/**
 * Formatting and task grouping helpers.
 *
 * Display formatters use the browser locale. Day/time helpers accept the
 * account timezone and fall back to the browser zone when none is supplied.
 */

const longDateFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  day: "numeric",
  month: "long",
});

const shortDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

const weekdayFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
});

const weekdayDateFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  day: "numeric",
  month: "long",
});

const monthDayFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "long",
});

const wallDateFormatter = new Intl.DateTimeFormat(undefined, {
  timeZone: "UTC",
  day: "numeric",
  month: "long",
});

const monthYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
});

const fullTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function listDisplayName(list: TaskList | null | undefined): string {
  if (!list) return "List";
  return list.name || list.title || "Untitled list";
}

const colorAliases: Record<string, string> = {
  "#b3401a": "persimmon",
  "#e07a4e": "persimmon",
  persimmon: "persimmon",
  orange: "persimmon",
  "#5e6b4a": "moss",
  "#9aac7c": "moss",
  moss: "moss",
  green: "moss",
  "#9a6b1f": "ochre",
  "#d3a463": "ochre",
  ochre: "ochre",
  yellow: "ochre",
  amber: "ochre",
  "#4f6473": "slate",
  "#91aebd": "slate",
  slate: "slate",
  blue: "slate",
  "#6e4a5a": "plum",
  "#c197ad": "plum",
  plum: "plum",
  purple: "plum",
  "#9a4f58": "rose",
  "#d3969d": "rose",
  rose: "rose",
  red: "rose",
  pink: "rose",
  // v1.1 palette names map onto the same six accessible list colours.
  terra: "persimmon",
  clay: "persimmon",
  coral: "rose",
  blush: "rose",
  wine: "plum",
  fig: "plum",
  sage: "moss",
  olive: "moss",
  fern: "moss",
  sand: "ochre",
  honey: "ochre",
  apricot: "ochre",
  denim: "slate",
  sky: "slate",
  teal: "slate",
  ink: "slate",
};

export function listColorSlug(color: string | null | undefined): string {
  if (!color) return "persimmon";
  return colorAliases[color.toLowerCase()] ?? "persimmon";
}

export function userDisplayName(user: User | null | undefined): string {
  const raw =
    user?.displayName ||
    user?.name ||
    user?.username ||
    user?.email?.split("@")[0] ||
    "You";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function isOpenTask(task: Task): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

export function isDoneTask(task: Task): boolean {
  return task.status === "done";
}

export function isCancelledTask(task: Task): boolean {
  return task.status === "cancelled";
}

/**
 * True when the task's latest completion happened on the account-local day.
 * One-off done tasks and recurring routines both use `completed_at`.
 */
export function isTaskCompletedToday(
  task: Task,
  timeZone?: string,
  now = new Date(),
): boolean {
  if (!task.completedAt) return false;
  const completed = new Date(task.completedAt);
  if (Number.isNaN(completed.getTime())) return false;
  return (
    dateKeyInZone(completed, timeZone) === todayKeyInZone(timeZone, now)
  );
}

/**
 * A recurring task keeps `status: "open"` after an occurrence is completed;
 * `completed_at` marks the occurrence the user finished. Treat that occurrence
 * as completed for the rest of the account-local day so Today can show it in
 * the Completed group and offer a clean reopen.
 */
export function isCompletedOccurrenceToday(
  task: Task,
  timeZone?: string,
  now = new Date(),
): boolean {
  return Boolean(task.rrule) && isTaskCompletedToday(task, timeZone, now);
}

/**
 * A recurring task whose current occurrence boundary is already covered by
 * `completedAt` (for example an offline optimistic completion that has not
 * replayed/advanced the series yet). Open views hide it so the same task is
 * not rendered as both open and completed.
 */
export function isCompletedRecurringOccurrence(
  task: Task,
  timeZone?: string,
): boolean {
  if (!task.rrule || !task.completedAt) return false;
  const completed = new Date(task.completedAt);
  if (Number.isNaN(completed.getTime())) return false;
  // A local optimistic completion records the exact occurrence it covered;
  // this hides future-scheduled occurrences too, before the outbox replays
  // and the server advances nextOccurrenceAt/nextOccurrenceLocal.
  if (
    typeof task.completedOccurrenceKey === "string" &&
    task.completedOccurrenceKey !== ""
  ) {
    const currentKey = taskOccurrenceKey(task);
    if (currentKey === task.completedOccurrenceKey) return true;
    if (currentKey !== undefined) return false;
  }
  if (isDateOnlyTask(task)) {
    const day = taskDayKey(task, timeZone);
    return Boolean(day && day <= dateKeyInZone(completed, timeZone));
  }
  const occurrence = taskInstant(task);
  return Boolean(occurrence && completed.getTime() >= occurrence.getTime());
}

/**
 * Open tasks as shown in open views and counts: status-open tasks minus a
 * recurring task whose current occurrence was already completed locally
 * (offline pending advance / optimistic completion). Use this (with the
 * account timezone) everywhere a view or badge counts/renders "open" work.
 */
export function isOpenTaskForDisplay(task: Task, timeZone?: string): boolean {
  return isOpenTask(task) && !isCompletedRecurringOccurrence(task, timeZone);
}

/**
 * Tasks that belong in Today's Completed group: one-off done tasks and
 * recurring routines whose latest occurrence was completed today in the
 * account timezone. Newest completion first.
 */
export function completedTodayTasks(
  tasks: Task[],
  timeZone?: string,
  now = new Date(),
): Task[] {
  return tasks
    .filter(
      (task) =>
        (isDoneTask(task) || Boolean(task.rrule)) &&
        isTaskCompletedToday(task, timeZone, now),
    )
    .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""));
}

/** A queued offline create that has not reached the server yet. */
export function isPendingSyncTask(task: Task): boolean {
  return task.pendingSync === true;
}

export function isTaskSnoozed(task: Task, now = Date.now()): boolean {
  if (!task.snoozedUntil) return false;
  const until = new Date(task.snoozedUntil).getTime();
  return Number.isFinite(until) && until > now;
}

export function snoozeUntilLabel(task: Task, timeZone?: string): string | null {
  if (!task.snoozedUntil) return null;
  const until = new Date(task.snoozedUntil);
  if (Number.isNaN(until.getTime())) return null;
  return formatShortDateTime(until, timeZone);
}

/**
 * The next delivery shown in the ledger. An active snooze supersedes the
 * original reminder time; advertising the suppressed reminder would tell the
 * user to expect an alert that will not arrive then.
 */
export function deliveryNextLabel(
  task: Task,
  timeZone?: string,
  fallbackNextLocal?: string | null,
  now = Date.now(),
): string | null {
  if (isTaskSnoozed(task, now)) {
    const snoozed = snoozeUntilLabel(task, timeZone);
    if (snoozed) return `Snoozed until ${snoozed}`;
  }
  if (task.remindAt) return formatTimestamp(task.remindAt, timeZone);
  if (task.nextOccurrenceAt) {
    return formatTimestamp(task.nextOccurrenceAt, timeZone);
  }
  const nextLocal =
    task.nextOccurrenceLocal ?? fallbackNextLocal ?? null;
  return nextLocal ? `Next ${nextLocal}` : null;
}


/**
 * True for tasks presented as all-day: the explicit `allDay` flag, plus
 * date-only rows created with only a `dueDate` (`{ dueDate }`, no timed
 * instant). The server keys those by wall date regardless of the flag
 * (the `sort_day_key` date-only branch in `packages/db/src/schema.ts`),
 * the agent's plan-my-day recounts them the same way
 * (`packages/agent/src/plan.ts`), and the capture/quick-add paths already
 * treat `dueDate && !dueAt` as all-day. Without this, such a row fell
 * through to the timed path: `taskInstant` fabricated a browser-local
 * midnight from `dueDate`, rendering a fake clock time (12:00 AM when
 * browser and account zones match) and flipping to Overdue as soon as
 * that browser-zone midnight passed, instead of at the end of the
 * account-zone due date.
 */
export function isDateOnlyTask(task: Task): boolean {
  if (task.allDay) return true;
  if (!task.dueDate || !/^\d{4}-\d{2}-\d{2}/.test(task.dueDate)) return false;
  if (task.nextOccurrenceAt || task.dueAt) {
    // A timed instant normally means a timed task. The one exception is a
    // recurring all-day series whose flag was never set: its next local
    // occurrence is a plain wall date (timed series carry a wall
    // datetime) and its instant is only the resolved reminder boundary.
    const local = task.nextOccurrenceLocal;
    return Boolean(local && !local.includes("T"));
  }
  return true;
}

export function taskDayKey(task: Task, timeZone?: string): string | null {
  // All-day recurrence advances `nextOccurrenceLocal` as a wall date. Prefer
  // it over the original DTSTART so the task moves to its next date.
  if (isDateOnlyTask(task) && task.nextOccurrenceLocal) {
    return task.nextOccurrenceLocal.slice(0, 10);
  }
  if (isDateOnlyTask(task) && task.dueDate) {
    return task.dueDate.slice(0, 10);
  }
  const iso = task.nextOccurrenceAt || task.dueAt;
  if (iso) {
    const date = new Date(iso);
    if (!Number.isNaN(date.getTime())) return dateKeyInZone(date, timeZone);
  }
  if (task.nextOccurrenceLocal) return task.nextOccurrenceLocal.slice(0, 10);
  if (task.dueDate) return task.dueDate.slice(0, 10);
  return null;
}

export function taskInstant(task: Task): Date | null {
  if (isDateOnlyTask(task) && task.nextOccurrenceLocal) {
    const parsed = parseDateKey(task.nextOccurrenceLocal.slice(0, 10));
    if (parsed) return parsed;
  }
  const iso = task.nextOccurrenceAt || task.dueAt;
  if (iso) {
    const date = new Date(iso);
    if (!Number.isNaN(date.getTime())) return date;
  }
  if (task.nextOccurrenceLocal) {
    const parsed = parseDateKey(task.nextOccurrenceLocal.slice(0, 10));
    if (parsed) return parsed;
  }
  if (task.dueDate) {
    const parsed = parseDateKey(task.dueDate.slice(0, 10));
    if (parsed) return parsed;
  }
  return null;
}

export function taskHasTime(task: Task): boolean {
  return Boolean(
    !isDateOnlyTask(task) && (task.nextOccurrenceAt || task.dueAt),
  );
}

export function taskTimeLabel(task: Task, timeZone?: string): string | null {
  if (isDateOnlyTask(task)) return "All day";
  const instant = taskInstant(task);
  return instant ? formatTime(instant, timeZone) : null;
}

export function dateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Calendar day in the account timezone. A browser in another zone (travel,
 * headless QA, a server-side browser) must not disagree with the server's
 * `view=today`, which already resolves days in the account timezone.
 */
export function dateKeyInZone(date: Date, timeZone?: string): string {
  if (!timeZone) return dateKey(date);
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const get = (type: string): string =>
      parts.find((part) => part.type === type)?.value ?? "";
    const year = get("year");
    const month = get("month");
    const day = get("day");
    return year && month && day ? `${year}-${month}-${day}` : dateKey(date);
  } catch {
    return dateKey(date);
  }
}

export function parseDateKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function todayKey(now = new Date()): string {
  return dateKey(now);
}

export function todayKeyInZone(timeZone?: string, now = new Date()): string {
  return dateKeyInZone(now, timeZone);
}

export function addDays(date: Date, days: number): Date {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

export function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function isHighPriority(priority: Task["priority"]): boolean {
  return (
    priority === "high" ||
    (typeof priority === "number" && priority >= 3)
  );
}

export function isTaskOverdue(
  task: Task,
  now = new Date(),
  timeZone?: string,
): boolean {
  if (!isOpenTask(task)) return false;
  if (isTaskSnoozed(task)) return false;
  const key = taskDayKey(task, timeZone);
  const today = todayKeyInZone(timeZone, now);
  if (key && key < today) return true;
  if (key === today && !isDateOnlyTask(task)) {
    const instant = taskInstant(task);
    return Boolean(instant && instant.getTime() < now.getTime());
  }
  return false;
}

export function isTaskDueToday(
  task: Task,
  now = new Date(),
  timeZone?: string,
): boolean {
  return taskDayKey(task, timeZone) === todayKeyInZone(timeZone, now);
}

export function isTaskBeforeToday(
  task: Task,
  now = new Date(),
  timeZone?: string,
): boolean {
  const key = taskDayKey(task, timeZone);
  return Boolean(key && key < todayKeyInZone(timeZone, now));
}

export function isTaskAfterToday(
  task: Task,
  now = new Date(),
  timeZone?: string,
): boolean {
  const key = taskDayKey(task, timeZone);
  return Boolean(key && key > todayKeyInZone(timeZone, now));
}

/**
 * Sort instant matching the server's generated `sort_ts`: all-day /
 * date-only tasks order by UTC midnight of their wall date
 * (`Date.parse(dueDate + "T00:00:00Z")`, or of the next all-day
 * occurrence date when one is present), timed tasks by their instant.
 * Using `taskInstant` here would substitute browser-local midnight for
 * date-only tasks, flipping timed-vs-all-day order with the browser
 * zone. Display derivations (`taskInstant`, labels) are untouched.
 */
function taskSortTime(task: Task): number | null {
  if (isDateOnlyTask(task)) {
    const date = (task.nextOccurrenceLocal ?? task.dueDate)?.slice(0, 10);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const time = Date.parse(`${date}T00:00:00Z`);
      if (!Number.isNaN(time)) return time;
    }
  }
  const instant = taskInstant(task);
  return instant ? instant.getTime() : null;
}

export function sortTasks(a: Task, b: Task): number {
  const aTime = taskSortTime(a);
  const bTime = taskSortTime(b);
  if (aTime != null && bTime != null) {
    const diff = aTime - bTime;
    if (diff !== 0) return diff;
  } else if (aTime != null) {
    return -1;
  } else if (bTime != null) {
    return 1;
  }
  const aDone = isDoneTask(a) ? 1 : 0;
  const bDone = isDoneTask(b) ? 1 : 0;
  if (aDone !== bDone) return aDone - bDone;
  return a.title.localeCompare(b.title);
}

export interface TaskDayGroup {
  key: string;
  date: Date;
  tasks: Task[];
}

export function groupTasksByDay(
  tasks: Task[],
  timeZone?: string,
): TaskDayGroup[] {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const key = taskDayKey(task, timeZone);
    if (!key) continue;
    const bucket = groups.get(key);
    if (bucket) bucket.push(task);
    else groups.set(key, [task]);
  }
  return Array.from(groups.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, group]) => ({
      key,
      date: parseDateKey(key) ?? new Date(),
      tasks: group.sort(sortTasks),
    }));
}

export function formatLongDate(date: Date, timeZone?: string): string {
  if (!timeZone) return longDateFormatter.format(date);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
    }).format(date);
  } catch {
    return longDateFormatter.format(date);
  }
}

export function formatShortDate(date: Date, timeZone?: string): string {
  if (!timeZone) return monthDayFormatter.format(date);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return monthDayFormatter.format(date);
  }
}

export function formatMonthYear(date: Date, timeZone?: string): string {
  if (!timeZone) return monthYearFormatter.format(date);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "long",
      year: "numeric",
    }).format(date);
  } catch {
    return monthYearFormatter.format(date);
  }
}

export function formatTime(date: Date, timeZone?: string): string {
  if (!timeZone) return timeFormatter.format(date);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return timeFormatter.format(date);
  }
}

export function formatShortDateTime(
  date: Date,
  timeZone?: string,
): string {
  if (!timeZone) return shortDateTimeFormatter.format(date);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return shortDateTimeFormatter.format(date);
  }
}

export function formatGroupDate(
  key: string,
  now = new Date(),
  timeZone?: string,
): string {
  const today = todayKeyInZone(timeZone, now);
  if (key === today) return "Today";
  const todayDate = parseDateKey(today);
  if (todayDate && key === dateKey(addDays(todayDate, 1))) return "Tomorrow";
  const date = parseDateKey(key);
  if (!date) return key;
  const diffDays = Math.round(
    (startOfDay(date).getTime() - startOfDay(todayDate ?? now).getTime()) /
      86_400_000,
  );
  if (diffDays > 1 && diffDays < 7) return weekdayFormatter.format(date);
  return weekdayDateFormatter.format(date);
}

export function formatTaskDate(task: Task, timeZone?: string): string {
  if (isDateOnlyTask(task)) {
    // An all-day task carries a wall date, not an instant. Formatting a
    // browser-local midnight in the account zone shifts it a day for any
    // browser east of that zone (and the reverse west of it). Render the
    // wall date directly instead.
    const key = taskDayKey(task, timeZone);
    const label = key ? formatDateKey(key) : null;
    return label ? `All day · ${label}` : "All day";
  }
  const instant = taskInstant(task);
  if (!instant) return "No date";
  const date = formatShortDate(instant, timeZone);
  return `${date} · ${formatTime(instant, timeZone)}`;
}

/**
 * Format a `YYYY-MM-DD` wall date without consulting the browser or account
 * timezone. Used for all-day tasks, whose date must never shift.
 */
export function formatDateKey(key: string): string {
  const parsed = parseDateKey(key);
  if (!parsed) return key;
  const noonUtc = new Date(
    Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 12),
  );
  return wallDateFormatter.format(noonUtc);
}

export function formatTimestamp(
  iso: string | null | undefined,
  timeZone?: string,
): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  if (!timeZone) return fullTimestampFormatter.format(date);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return fullTimestampFormatter.format(date);
  }
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < 15_000) return "just now";
  if (diff < 60_000) return `${Math.floor(diff / 1_000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function recurrenceLabel(rrule: string | null | undefined): string | null {
  if (!rrule) return null;
  const intervalMatch = /INTERVAL=(\d+)/i.exec(rrule);
  const interval = intervalMatch ? Number(intervalMatch[1]) : 1;
  const every = interval > 1 ? `Every ${interval} ` : "Every ";
  if (/FREQ=DAILY/i.test(rrule)) return `${every}${interval > 1 ? "days" : "day"}`;
  if (
    /FREQ=WEEKLY/i.test(rrule) &&
    /BYDAY=MO,TU,WE,TH,FR/i.test(rrule)
  ) {
    return "Every weekday";
  }
  if (/FREQ=WEEKLY/i.test(rrule)) return `${every}${interval > 1 ? "weeks" : "week"}`;
  if (/FREQ=MONTHLY/i.test(rrule)) return `${every}${interval > 1 ? "months" : "month"}`;
  if (/FREQ=YEARLY/i.test(rrule)) return `${every}${interval > 1 ? "years" : "year"}`;
  return "Repeats";
}

export function taskList(task: Task, lists: TaskList[]): TaskList | null {
  if (!task.listId) return null;
  return lists.find((list) => list.id === task.listId) ?? null;
}

export function taskOccurrenceKey(task: Task): string | undefined {
  // All-day occurrence keys are walls dates, never UTC instants (plan §3).
  if (task.allDay) {
    if (task.nextOccurrenceLocal) return task.nextOccurrenceLocal.slice(0, 10);
    if (task.dueDate) return task.dueDate.slice(0, 10);
    return undefined;
  }
  return (
    task.nextOccurrenceAt ||
    task.dueAt ||
    task.dueDate ||
    undefined
  );
}

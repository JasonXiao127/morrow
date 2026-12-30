import type { RefObject } from "react";
import {
  Bell,
  CalendarClock,
  Check,
  Flag,
  List as ListIcon,
  Pencil,
  Repeat2,
} from "lucide-react";
import type { Task, TaskList } from "@/api";
import {
  formatTaskDate,
  formatTimestamp,
  isTaskSnoozed,
  listDisplayName,
  recurrenceLabel,
  snoozeUntilLabel,
} from "@/lib/format";
import { scheduleForTask } from "@/lib/schedule";
import type { TaskEditField } from "./TaskDetailEditForm";

const editButtonClass =
  "btn btn-ghost ml-auto min-h-11 shrink-0 gap-1 px-2 text-12 text-faint hover:text-ink";

export function TaskDetailSummary({
  task,
  accountTimezone,
  list,
  updateTaskPending,
  beginEdit,
  clearSnooze,
  dateEditButtonRef,
  repeatEditButtonRef,
  listEditButtonRef,
  priorityEditButtonRef,
  reminderEditButtonRef,
}: {
  task: Task;
  accountTimezone: string;
  list: TaskList | null;
  updateTaskPending: boolean;
  beginEdit: (field?: TaskEditField) => void;
  clearSnooze: () => void;
  dateEditButtonRef: RefObject<HTMLButtonElement | null>;
  repeatEditButtonRef: RefObject<HTMLButtonElement | null>;
  listEditButtonRef: RefObject<HTMLButtonElement | null>;
  priorityEditButtonRef: RefObject<HTMLButtonElement | null>;
  reminderEditButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  const snoozed = isTaskSnoozed(task);
  const recurrence = recurrenceLabel(task.rrule);
  // Current-value labels shared by the summary rows and their explicit
  // edit-button names ("Edit list, currently Home" and so on).
  const listLabel = list ? listDisplayName(list) : "Inbox";
  const whenLabel = formatTaskDate(task, accountTimezone);
  const schedule = scheduleForTask(task, accountTimezone);
  const repeatSummary = `${recurrence ?? "Doesn’t repeat"}${
    schedule.recurrence !== "none" && schedule.repeatEndMode === "count"
      ? ` · ${schedule.repeatCount ?? "10"} times`
      : schedule.recurrence !== "none" &&
          schedule.repeatEndMode === "date" &&
          schedule.repeatUntilDate
        ? ` · until ${schedule.repeatUntilDate}`
        : ""
  }`;
  const priorityLabel =
    ["None", "Low", "Medium", "High", "Urgent"][
      Number(task.priority ?? 0)
    ] ?? "None";
  const reminderLabel = snoozed
    ? `Snoozed until ${snoozeUntilLabel(task, accountTimezone)}`
    : task.remindAt
      ? formatTimestamp(task.remindAt, accountTimezone)
      : task.nextOccurrenceAt
        ? `Next ${formatTimestamp(task.nextOccurrenceAt, accountTimezone)}`
        : "No reminder set";
  const reminderEditButton = (
    <button
      type="button"
      ref={reminderEditButtonRef}
      className={editButtonClass}
      aria-label={`Edit reminder, currently ${reminderLabel}`}
      onClick={() => beginEdit("reminder")}
    >
      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
      Edit
    </button>
  );

  return (
    <dl className="mt-7 divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-canvas text-13">
      <div className="flex items-center justify-between gap-3 px-3 py-3">
        <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
          <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
          When
        </dt>
        <dd className="flex min-w-0 flex-1 items-center gap-2 text-ink-soft">
          <span className="min-w-0 flex-1">{whenLabel}</span>
          <button
            type="button"
            ref={dateEditButtonRef}
            className={editButtonClass}
            aria-label={`Edit when, currently ${whenLabel}`}
            onClick={() => beginEdit("date")}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            Edit
          </button>
        </dd>
      </div>
      <div className="flex items-center justify-between gap-3 px-3 py-3">
        <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
          <ListIcon className="h-3.5 w-3.5" aria-hidden="true" />
          List
        </dt>
        <dd className="flex min-w-0 flex-1 items-center gap-2 text-ink-soft">
          <span className="min-w-0 flex-1 truncate">{listLabel}</span>
          <button
            type="button"
            ref={listEditButtonRef}
            className={editButtonClass}
            aria-label={`Edit list, currently ${listLabel}`}
            onClick={() => beginEdit("list")}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            Edit
          </button>
        </dd>
      </div>
      <div className="flex items-center justify-between gap-3 px-3 py-3">
        <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
          <Repeat2 className="h-3.5 w-3.5" aria-hidden="true" />
          Repeat
        </dt>
        <dd className="flex min-w-0 flex-1 items-center gap-2 text-ink-soft">
          <span className="min-w-0 flex-1">{repeatSummary}</span>
          <button
            type="button"
            ref={repeatEditButtonRef}
            className={editButtonClass}
            aria-label={`Edit repeat, currently ${repeatSummary}`}
            onClick={() => beginEdit("repeat")}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            Edit
          </button>
        </dd>
      </div>
      <div className="flex items-center justify-between gap-3 px-3 py-3">
        <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
          <Flag className="h-3.5 w-3.5" aria-hidden="true" />
          Priority
        </dt>
        <dd className="flex min-w-0 flex-1 items-center gap-2 text-ink-soft">
          <span className="min-w-0 flex-1">{priorityLabel}</span>
          <button
            type="button"
            ref={priorityEditButtonRef}
            className={editButtonClass}
            aria-label={`Edit priority, currently ${priorityLabel}`}
            onClick={() => beginEdit("priority")}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            Edit
          </button>
        </dd>
      </div>
      <div className="flex items-center justify-between gap-3 px-3 py-3">
        <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
          Reminder
        </dt>
        <dd className="flex min-w-0 flex-1 items-center gap-2 text-ink-soft">
          {snoozed ? (
            <>
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span className="tabular">
                  Snoozed until {snoozeUntilLabel(task, accountTimezone)}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost min-h-11 px-2 text-12"
                  onClick={clearSnooze}
                  disabled={updateTaskPending}
                >
                  Clear snooze
                </button>
              </span>
              {reminderEditButton}
            </>
          ) : (
            <>
              <span className="min-w-0 flex-1 tabular">
                {task.remindAt ? (
                  formatTimestamp(task.remindAt, accountTimezone)
                ) : task.nextOccurrenceAt ? (
                  `Next ${formatTimestamp(task.nextOccurrenceAt, accountTimezone)}`
                ) : (
                  <span className="text-muted">No reminder set</span>
                )}
              </span>
              {reminderEditButton}
            </>
          )}
        </dd>
      </div>
      {task.completedAt ? (
        <div className="flex items-center justify-between gap-3 px-3 py-3">
          <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            Completed
          </dt>
          <dd className="min-w-0 flex-1 text-ink-soft tabular">
            {formatTimestamp(task.completedAt, accountTimezone)}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

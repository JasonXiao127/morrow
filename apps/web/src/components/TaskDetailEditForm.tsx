import type { Dispatch, RefObject, SetStateAction } from "react";
import { CalendarDays, Clock } from "lucide-react";
import type { Task, TaskList } from "@/api";
import { listDisplayName, todayKeyInZone } from "@/lib/format";
import { RECURRENCE_OPTIONS } from "@/lib/schedule";

/**
 * Fields `beginEdit` can enter the full edit form focused on. The
 * title/date/repeat subset also arrives via the D/R/title keyboard
 * shortcut event (`TaskFocusField` in lib/shortcuts); when, repeat, list,
 * priority, and reminder are entered from their summary-row edit buttons
 * in the read view. The recorded field drives focus restoration when
 * Escape cancels the edit form (see the form `onKeyDown` handler).
 */
export type TaskEditField =
  | "title"
  | "date"
  | "repeat"
  | "list"
  | "priority"
  | "reminder";

export function TaskDetailEditForm({
  task,
  lists,
  editingTask,
  accountTimezone,
  updateTaskPending,
  title,
  setTitle,
  notes,
  setNotes,
  listId,
  setListId,
  allDay,
  setAllDay,
  dateValue,
  setDateValue,
  recurrenceValueState,
  setRecurrenceValueState,
  customRrule,
  setCustomRrule,
  priority,
  setPriority,
  repeatEndMode,
  setRepeatEndMode,
  repeatUntilDate,
  setRepeatUntilDate,
  repeatCount,
  setRepeatCount,
  remindOffset,
  setRemindOffset,
  customOffset,
  setCustomOffset,
  reminderTime,
  setReminderTime,
  formError,
  titleRef,
  dateRef,
  repeatRef,
  listRef,
  priorityRef,
  reminderRef,
  dateEditButtonRef,
  repeatEditButtonRef,
  listEditButtonRef,
  priorityEditButtonRef,
  reminderEditButtonRef,
  editTaskButtonRef,
  editFieldRef,
  save,
  cancelEdit,
}: {
  task: Task;
  lists: TaskList[];
  editingTask: Task | null;
  accountTimezone: string;
  updateTaskPending: boolean;
  title: string;
  setTitle: Dispatch<SetStateAction<string>>;
  notes: string;
  setNotes: Dispatch<SetStateAction<string>>;
  listId: string;
  setListId: Dispatch<SetStateAction<string>>;
  allDay: boolean;
  setAllDay: Dispatch<SetStateAction<boolean>>;
  dateValue: string;
  setDateValue: Dispatch<SetStateAction<string>>;
  recurrenceValueState: string;
  setRecurrenceValueState: Dispatch<SetStateAction<string>>;
  customRrule: string;
  setCustomRrule: Dispatch<SetStateAction<string>>;
  priority: string;
  setPriority: Dispatch<SetStateAction<string>>;
  repeatEndMode: "none" | "date" | "count";
  setRepeatEndMode: Dispatch<SetStateAction<"none" | "date" | "count">>;
  repeatUntilDate: string;
  setRepeatUntilDate: Dispatch<SetStateAction<string>>;
  repeatCount: string;
  setRepeatCount: Dispatch<SetStateAction<string>>;
  remindOffset: string;
  setRemindOffset: Dispatch<SetStateAction<string>>;
  customOffset: string;
  setCustomOffset: Dispatch<SetStateAction<string>>;
  reminderTime: string;
  setReminderTime: Dispatch<SetStateAction<string>>;
  formError: string | null;
  titleRef: RefObject<HTMLInputElement | null>;
  dateRef: RefObject<HTMLInputElement | null>;
  repeatRef: RefObject<HTMLSelectElement | null>;
  listRef: RefObject<HTMLSelectElement | null>;
  priorityRef: RefObject<HTMLSelectElement | null>;
  reminderRef: RefObject<HTMLSelectElement | null>;
  dateEditButtonRef: RefObject<HTMLButtonElement | null>;
  repeatEditButtonRef: RefObject<HTMLButtonElement | null>;
  listEditButtonRef: RefObject<HTMLButtonElement | null>;
  priorityEditButtonRef: RefObject<HTMLButtonElement | null>;
  reminderEditButtonRef: RefObject<HTMLButtonElement | null>;
  editTaskButtonRef: RefObject<HTMLButtonElement | null>;
  editFieldRef: RefObject<TaskEditField>;
  save: () => Promise<void>;
  cancelEdit: () => void;
}) {
  return (
    <form
      className="mt-6 space-y-4 rounded-md border border-hairline bg-canvas p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Escape inside the edit form cancels the edit here first
        // and must not also reach the shell-level Escape handler
        // (which closes the panel and restores the opener). While
        // not editing this form is unmounted, so Escape elsewhere
        // in the panel bubbles to that handler untouched.
        event.preventDefault();
        event.stopPropagation();
        const activeId =
          document.activeElement instanceof HTMLElement
            ? document.activeElement.id
            : "";
        const restoreField: TaskEditField =
          activeId === "task-date"
            ? "date"
            : activeId === "task-repeat" ||
                activeId === "task-repeat-end"
              ? "repeat"
              : activeId === "task-list"
                ? "list"
                : activeId === "task-priority"
                  ? "priority"
                  : activeId === "task-reminder" ||
                      activeId === "task-reminder-time"
                    ? "reminder"
                    : editFieldRef.current;
        cancelEdit();
        // Focus in a microtask, after this keydown's discrete-event
        // flush has committed the read view: back to the
        // summary-row button of the field being edited, else the
        // "Edit task" button.
        queueMicrotask(() => {
          if (restoreField === "date") {
            dateEditButtonRef.current?.focus({
              preventScroll: true,
            });
          } else if (restoreField === "repeat") {
            repeatEditButtonRef.current?.focus({
              preventScroll: true,
            });
          } else if (restoreField === "list") {
            listEditButtonRef.current?.focus({
              preventScroll: true,
            });
          } else if (restoreField === "priority") {
            priorityEditButtonRef.current?.focus({
              preventScroll: true,
            });
          } else if (restoreField === "reminder") {
            reminderEditButtonRef.current?.focus({
              preventScroll: true,
            });
          } else {
            editTaskButtonRef.current?.focus({
              preventScroll: true,
            });
          }
        });
      }}
      aria-label="Edit task"
      data-escape-handled="true"
    >
      {editingTask && task.rev !== editingTask.rev ? (
        <p className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-12 leading-relaxed text-warning">
          This task changed elsewhere while you were editing. Saving will
          ask you to reload or overwrite; nothing is applied silently.
        </p>
      ) : null}
      <div>
        <label htmlFor="task-title" className="field-label">
          Title
        </label>
        <input
          id="task-title"
          ref={titleRef}
          className="input"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={1000}
          autoComplete="off"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor="task-date" className="field-label">
            When
          </label>
          <div className="relative">
            <CalendarDays
              className="pointer-events-none absolute top-1/2 left-3 z-[1] h-4 w-4 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="task-date"
              ref={dateRef}
              type={allDay ? "date" : "datetime-local"}
              className="input date-input date-input-icon"
              value={dateValue}
              onChange={(event) => setDateValue(event.target.value)}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-12 text-muted">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--accent)]"
                checked={allDay}
                onChange={(event) => {
                  const next = event.target.checked;
                  setAllDay(next);
                  if (!dateValue) return;
                  if (next) setDateValue(dateValue.slice(0, 10));
                  else if (!dateValue.includes("T")) {
                    setDateValue(`${dateValue.slice(0, 10)}T09:00`);
                  }
                }}
              />
              All day
            </label>
            <button
              type="button"
              className="btn btn-ghost min-h-11 px-2 text-12"
              onClick={() => {
                setDateValue(todayKeyInZone(accountTimezone));
                setAllDay(true);
              }}
            >
              Today (no time)
            </button>
            {dateValue ? (
              <button
                type="button"
                className="btn btn-ghost min-h-11 px-2 text-12"
                onClick={() => {
                  setDateValue("");
                  setAllDay(false);
                }}
              >
                Clear date
              </button>
            ) : null}
          </div>
        </div>

        <div className="min-w-0">
          <label htmlFor="task-repeat" className="field-label">
            Repeat
          </label>
          <select
            id="task-repeat"
            ref={repeatRef}
            className="select"
            value={recurrenceValueState}
            onChange={(event) => {
              const next = event.target.value;
              setRecurrenceValueState(next);
              if (next !== "none" && !dateValue) {
                setDateValue(todayKeyInZone(accountTimezone));
                setAllDay(true);
              }
            }}
          >
            {RECURRENCE_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
            <option value="custom">Custom RRULE…</option>
          </select>
          {recurrenceValueState === "custom" ? (
            <input
              className="input mono mt-2 text-12"
              value={customRrule}
              onChange={(event) => setCustomRrule(event.target.value)}
              placeholder="RRULE:FREQ=WEEKLY;INTERVAL=2"
              aria-label="Custom recurrence rule"
            />
          ) : null}
          {recurrenceValueState !== "none" && !dateValue ? (
            <p className="field-help">
              Starts today (no specific time).
            </p>
          ) : null}
          {recurrenceValueState !== "none" ? (
            <div className="mt-3">
              <label htmlFor="task-repeat-end" className="field-label">
                Ends
              </label>
              <select
                id="task-repeat-end"
                className="select"
                value={repeatEndMode}
                onChange={(event) =>
                  setRepeatEndMode(
                    event.target.value as "none" | "date" | "count",
                  )
                }
              >
                <option value="none">Never</option>
                <option value="date">On a date</option>
                <option value="count">After a number of times</option>
              </select>
              {repeatEndMode === "date" ? (
                <div className="relative mt-2">
                  <CalendarDays
                    className="pointer-events-none absolute top-1/2 left-3 z-[1] h-4 w-4 -translate-y-1/2 text-muted"
                    aria-hidden="true"
                  />
                  <input
                    type="date"
                    className="input date-input date-input-icon"
                    value={repeatUntilDate}
                    min={dateValue.slice(0, 10)}
                    onChange={(event) => setRepeatUntilDate(event.target.value)}
                    aria-label="Repeat end date"
                  />
                </div>
              ) : null}
              {repeatEndMode === "count" ? (
                <input
                  type="number"
                  min={1}
                  max={100000}
                  className="input mt-2"
                  value={repeatCount}
                  onChange={(event) => setRepeatCount(event.target.value)}
                  aria-label="Repeat count"
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor="task-list" className="field-label">
            List
          </label>
          <select
            id="task-list"
            ref={listRef}
            className="select"
            value={listId}
            onChange={(event) => setListId(event.target.value)}
          >
            <option value="">Inbox</option>
            {lists.map((option) => (
              <option key={option.id} value={option.id}>
                {listDisplayName(option)}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor="task-priority" className="field-label">
            Priority
          </label>
          <select
            id="task-priority"
            ref={priorityRef}
            className="select"
            value={priority}
            onChange={(event) => setPriority(event.target.value)}
          >
            <option value="0">None</option>
            <option value="1">Low</option>
            <option value="2">Medium</option>
            <option value="3">High</option>
            <option value="4">Urgent</option>
          </select>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor="task-reminder" className="field-label">
            Reminder
          </label>
          <select
            id="task-reminder"
            ref={reminderRef}
            className="select"
            value={remindOffset}
            onChange={(event) => setRemindOffset(event.target.value)}
          >
            <option value="none">No reminder</option>
            <option value="0">At due time</option>
            <option value="-10">10 min before</option>
            <option value="-60">1 hour before</option>
            <option value="-1440">1 day before</option>
            <option value="custom">Custom…</option>
          </select>
          {remindOffset === "custom" ? (
            <input
              className="input mono mt-2 text-12"
              value={customOffset}
              onChange={(event) => setCustomOffset(event.target.value)}
              placeholder="-30 (minutes, negative = before)"
              aria-label="Custom reminder offset in minutes"
              inputMode="numeric"
            />
          ) : null}
          <p className="field-help">
            Applies to the due time; editing the date re-arms it.
          </p>
        </div>
        {allDay ? (
          <div className="min-w-0">
            <label htmlFor="task-reminder-time" className="field-label">
              Reminder time
            </label>
            <div className="relative">
              <Clock
                className="pointer-events-none absolute top-1/2 left-3 z-[1] h-4 w-4 -translate-y-1/2 text-muted"
                aria-hidden="true"
              />
              <input
                id="task-reminder-time"
                type="time"
                className="input date-input date-input-icon"
                value={reminderTime}
                onChange={(event) => setReminderTime(event.target.value)}
              />
            </div>
            <p className="field-help">Local time on the due date.</p>
          </div>
        ) : null}
      </div>

      <div>
        <label htmlFor="task-notes" className="field-label">
          Notes
        </label>
        <textarea
          id="task-notes"
          className="textarea min-h-24"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          maxLength={100_000}
        />
      </div>

      {formError ? (
        <p role="alert" className="text-13 text-danger">
          {formError}
        </p>
      ) : null}

      {/* Visually hidden submit button: the visible Cancel/Save
          actions live in the panel footer below (outside this
          form). Enter in a single-line field implicitly submits
          through the form's default button, so this keeps
          Enter-to-save working in browsers and jsdom without a
          second accessible Save control. It is aria-hidden and
          removes itself from tab order; the footer Save button
          (same label) is the one keyboard/AT users operate. */}
      <button
        type="submit"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        disabled={updateTaskPending}
      >
        Save changes
      </button>
    </form>
  );
}

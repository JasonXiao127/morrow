import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { QueryClientContext } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Cloud,
  ExternalLink,
  Paperclip,
  Pencil,
  SkipForward,
  Undo2,
  X,
} from "lucide-react";
import type { Task, TaskList, UpdateTaskInput } from "@/api";
import {
  formatTaskDate,
  isCompletedOccurrenceToday,
  isDoneTask,
  isPendingSyncTask,
  isTaskOverdue,
  listColorSlug,
  listDisplayName,
  taskList,
  todayKeyInZone,
} from "@/lib/format";
import { useOnline } from "@/lib/hooks";
import {
  useAppData,
  useDeleteTask,
  useTaskActions,
  useUpdateTask,
} from "@/lib/queries";
import {
  customReminderOffset,
  extractRruleBounds,
  recurrenceValue,
  reminderFormChanged,
  reminderSelectValue,
  rruleEndFields,
  rruleForValue,
  rruleUntilUtc,
  savedEndFields,
  scheduleFields,
  scheduleForTask,
  stripRruleBounds,
  toDateTimeLocalInZone,
  wallDateTimeInZoneToIso,
} from "@/lib/schedule";
import { useUndoState } from "@/lib/undo";
import {
  TASK_FIELD_EVENT,
  type TaskFieldFocusDetail,
} from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { DeliveryLedger } from "./DeliveryLedger";
import { DialogFrame } from "./DialogFrame";
import { useShell } from "./shell-context";
import {
  AttachmentSection,
  SubtaskSection,
  TaskTagsSection,
} from "./TaskExtras";
import { TaskEditDraftContext } from "./TaskDetailDraft";
import type { TaskEditDraft } from "./TaskDetailDraft";
import {
  TaskDetailEditForm,
  type TaskEditField,
} from "./TaskDetailEditForm";
import { TaskDetailFooter } from "./TaskDetailFooter";
import {
  TaskDetailNotesSection,
  useTaskNoteEditor,
} from "./TaskDetailNotes";
import { TaskDetailSummary } from "./TaskDetailSummary";
export { TaskEditDraftProvider } from "./TaskDetailDraft";
export type { TaskEditDraft };

/**
 * A live section query (attachments / delivery ledger) failed with no data
 * to show while offline (or with a network-shaped error). Those sections are
 * not persisted, so distinguishing this from a genuine empty result matters:
 * offline must render an explicit unavailable state, never "no files" /
 * "no reminder" as if the server had said so.
 */
function isUnavailableOfflineQuery(
  state:
    | { status: string; data: unknown; error: unknown }
    | undefined,
  online: boolean,
): boolean {
  if (!state || state.status !== "error" || state.data !== undefined) {
    return false;
  }
  if (!online) return true;
  const error = state.error;
  if (error instanceof TypeError) return true;
  if (
    error !== null &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number" &&
    ((error as { status: number }).status >= 500)
  ) {
    return true;
  }
  return false;
}

export function TaskDetail({
  task,
  lists,
  onClose,
  variant = "inspector",
  draft: draftProp,
  onDraftChange: onDraftChangeProp,
}: {
  task: Task;
  lists: TaskList[];
  onClose?: () => void;
  variant?: "inspector" | "page";
  /** Draft for this task to restore on mount; overrides the App store. */
  draft?: TaskEditDraft | null;
  /** Reports every draft change (`null` clears) to the owner of `draft`. */
  onDraftChange?: (taskId: string, draft: TaskEditDraft | null) => void;
}) {
  const navigate = useNavigate();
  const {
    complete,
    reopen,
    snooze,
    skip,
    completing,
    snoozing,
    skipping,
    reopening,
  } = useTaskActions();
  const updateTask = useUpdateTask();
  const deleteTask = useDeleteTask();
  const undo = useUndoState();
  const { user, settings } = useAppData();
  const shell = useShell();
  const online = useOnline();
  // Read (do not re-fetch) the attachments/ledger query states owned by
  // TaskExtras/DeliveryLedger so TaskDetail can swap in an explicit
  // unavailable-offline state on error instead of their empty fallbacks.
  // The optional context keeps provider-less renders (legacy tests) working.
  const extrasQueryClient = useContext(QueryClientContext);
  const [, setExtrasCacheTick] = useState(0);
  useEffect(() => {
    if (!extrasQueryClient) return;
    return extrasQueryClient.getQueryCache().subscribe((event) => {
      if (
        event.type !== "added" &&
        event.type !== "updated" &&
        event.type !== "removed"
      ) {
        return;
      }
      if (!("query" in event)) return;
      const key = event.query.queryKey;
      const relevant =
        (key[0] === "attachments" && key[1] === task.id) ||
        (key[0] === "tasks" && key[1] === "ledger" && key[2] === task.id);
      if (relevant) setExtrasCacheTick((tick) => tick + 1);
    });
  }, [extrasQueryClient, task.id]);
  const attachmentsQueryState = extrasQueryClient
    ?.getQueryCache()
    .find({ queryKey: ["attachments", task.id], exact: true })?.state;
  const ledgerQueryState = extrasQueryClient
    ?.getQueryCache()
    .find({ queryKey: ["tasks", "ledger", task.id], exact: true })?.state;
  const attachmentsUnavailableOffline = isUnavailableOfflineQuery(
    attachmentsQueryState,
    online,
  );
  const ledgerUnavailableOffline = isUnavailableOfflineQuery(
    ledgerQueryState,
    online,
  );
  const accountTimezone =
    user?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Default all-day reminder wall time (HH:mm) for tasks with no stored
  // `reminderTimeLocal`. Mirrors InlineQuickAdd's read of the
  // `defaultRemindTime` setting; a stored value always wins (including a
  // stored 09:00), and "09:00" remains only as the unset-setting fallback.
  const defaultRemindTime =
    typeof settings?.["defaultRemindTime"] === "string" &&
    /^\d{2}:\d{2}/.test(settings["defaultRemindTime"])
      ? (settings["defaultRemindTime"] as string).slice(0, 5)
      : "09:00";
  const done =
    isDoneTask(task) ||
    isCompletedOccurrenceToday(task, accountTimezone);
  const overdue = isTaskOverdue(task, new Date(), accountTimezone);
  const pendingSync = isPendingSyncTask(task);
  const list = taskList(task, lists);
  const Heading = variant === "page" ? "h1" : "h2";

  // Draft resolution: an explicit prop wins, then the App-held store
  // (inspector only — the standalone page keeps its current behaviour).
  // Only the mount-time value seeds the form state below; later prop/store
  // updates flow back in through the sync effect, never the reverse, so a
  // parent echoing the draft back cannot clobber in-progress typing. The
  // task-switch effect below additionally restores a stored draft when the
  // selected task changes without a remount.
  const draftStore = useContext(TaskEditDraftContext);
  const draftForTask =
    draftProp !== undefined
      ? draftProp
      : variant === "page"
        ? null
        : (draftStore?.getDraft(task.id) ?? null);
  const restoredDraft =
    draftForTask?.editing &&
    (!draftForTask.editingTask || draftForTask.editingTask.id === task.id)
      ? draftForTask
      : null;
  const effectiveOnDraftChange =
    onDraftChangeProp ??
    (variant === "page" ? undefined : draftStore?.setDraft);
  const onDraftChangeRef = useRef(effectiveOnDraftChange);
  useEffect(() => {
    onDraftChangeRef.current = effectiveOnDraftChange;
  }, [effectiveOnDraftChange]);
  // Set by the task-switch restore so the sync effect does not transiently
  // clear the incoming task's stored draft on the switch commit itself.
  const suppressNextNullDraftForRef = useRef<string | null>(null);
  const lastTaskIdRef = useRef(task.id);

  const initialSchedule = scheduleForTask(task, accountTimezone);
  const [editing, setEditing] = useState(Boolean(restoredDraft));
  // Snapshot the revision at edit start. If SSE/another tab changes the task
  // while this form is open, saving must 412 and show the resolver instead of
  // silently applying to the newest revision.
  const [editingTask, setEditingTask] = useState<Task | null>(
    restoredDraft?.editingTask ?? null,
  );
  const [title, setTitle] = useState(restoredDraft?.title ?? task.title);
  const [notes, setNotes] = useState(restoredDraft?.notes ?? (task.notes ?? ""));
  const [listId, setListId] = useState(
    restoredDraft?.listId ?? (task.listId ?? ""),
  );
  const [allDay, setAllDay] = useState(
    restoredDraft?.allDay ?? Boolean(task.allDay),
  );
  const [dateValue, setDateValue] = useState(
    restoredDraft?.dateValue ??
      (task.allDay
        ? (task.dueDate ?? "").slice(0, 10)
        : toDateTimeLocalInZone(task.dueAt, accountTimezone)),
  );
  const [recurrenceValueState, setRecurrenceValueState] = useState(
    restoredDraft?.recurrenceValue ?? initialSchedule.recurrence,
  );
  const [customRrule, setCustomRrule] = useState(
    restoredDraft?.customRrule ?? initialSchedule.customRrule,
  );
  const [priority, setPriority] = useState(
    restoredDraft?.priority ?? String(task.priority ?? 0),
  );
  const [repeatEndMode, setRepeatEndMode] = useState<"none" | "date" | "count">(
    restoredDraft?.repeatEndMode ?? initialSchedule.repeatEndMode ?? "none",
  );
  const [repeatUntilDate, setRepeatUntilDate] = useState(
    restoredDraft?.repeatUntilDate ?? initialSchedule.repeatUntilDate ?? "",
  );
  const [repeatCount, setRepeatCount] = useState(
    restoredDraft?.repeatCount ?? initialSchedule.repeatCount ?? "10",
  );
  const [remindOffset, setRemindOffset] = useState<string>(
    () => restoredDraft?.remindOffset ?? reminderSelectValue(task),
  );
  const [customOffset, setCustomOffset] = useState<string>(
    () => restoredDraft?.customOffset ?? customReminderOffset(task),
  );
  const [reminderTime, setReminderTime] = useState<string>(
    restoredDraft?.reminderTime ??
      (task.reminderTimeLocal ?? defaultRemindTime).slice(0, 5),
  );
  const [formError, setFormError] = useState<string | null>(
    restoredDraft?.formError ?? null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const noteEditor = useTaskNoteEditor({ task, updateTask, shell });
  const taskRef = useRef(task);
  taskRef.current = task;

  const titleRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLSelectElement>(null);
  const listRef = useRef<HTMLSelectElement>(null);
  const priorityRef = useRef<HTMLSelectElement>(null);
  const reminderRef = useRef<HTMLSelectElement>(null);
  // Summary-row edit buttons (read view) and the "Edit task" fallback
  // target: Escape-cancelled edits restore focus to whichever of these
  // matches the field that was being edited.
  const dateEditButtonRef = useRef<HTMLButtonElement>(null);
  const repeatEditButtonRef = useRef<HTMLButtonElement>(null);
  const listEditButtonRef = useRef<HTMLButtonElement>(null);
  const priorityEditButtonRef = useRef<HTMLButtonElement>(null);
  const reminderEditButtonRef = useRef<HTMLButtonElement>(null);
  const editTaskButtonRef = useRef<HTMLButtonElement>(null);
  const editFieldRef = useRef<TaskEditField>("title");

  // Reset the editor when the selected task identity or revision changes and
  // we are not mid-edit.
  useEffect(() => {
    if (editing) return;
    const schedule = scheduleForTask(task, accountTimezone);
    setTitle(task.title);
    setNotes(task.notes ?? "");
    setListId(task.listId ?? "");
    setAllDay(schedule.allDay);
    setDateValue(schedule.allDay ? schedule.dateLocal : schedule.dateTimeLocal);
    setRecurrenceValueState(schedule.recurrence);
    setCustomRrule(schedule.customRrule);
    setPriority(String(task.priority ?? 0));
    setRepeatEndMode(schedule.repeatEndMode ?? "none");
    setRepeatUntilDate(schedule.repeatUntilDate ?? "");
    setRepeatCount(schedule.repeatCount ?? "10");
    setRemindOffset(reminderSelectValue(task));
    setCustomOffset(customReminderOffset(task));
    setReminderTime((task.reminderTimeLocal ?? defaultRemindTime).slice(0, 5));
  }, [accountTimezone, defaultRemindTime, editing, task]);

  const lastTimezoneRef = useRef(accountTimezone);
  useEffect(() => {
    const previous = lastTimezoneRef.current;
    lastTimezoneRef.current = accountTimezone;
    if (previous === accountTimezone || !editing) return;
    // All-day tasks keep their wall date. A timed value is rebased through its
    // instant so an in-progress edit is not overwritten by a stale task field.
    if (task.allDay || !dateValue) return;
    const iso = wallDateTimeInZoneToIso(dateValue, previous);
    if (iso) setDateValue(toDateTimeLocalInZone(iso, accountTimezone));
  }, [accountTimezone, dateValue, editing, task.allDay]);

  const applyDraft = useCallback((draft: TaskEditDraft) => {
    setEditing(true);
    setEditingTask(draft.editingTask);
    setTitle(draft.title);
    setNotes(draft.notes);
    setListId(draft.listId);
    setAllDay(draft.allDay);
    setDateValue(draft.dateValue);
    setRecurrenceValueState(draft.recurrenceValue);
    setCustomRrule(draft.customRrule);
    setPriority(draft.priority);
    setRepeatEndMode(draft.repeatEndMode);
    setRepeatUntilDate(draft.repeatUntilDate);
    setRepeatCount(draft.repeatCount);
    setRemindOffset(draft.remindOffset);
    setCustomOffset(draft.customOffset);
    setReminderTime(draft.reminderTime);
    setFormError(draft.formError ?? null);
    setConfirmDelete(false);
  }, []);

  // Selecting another task while this editor is open must close the editor,
  // not leave a form bound to the previous task's id — unless the incoming
  // task has its own stored draft, which is restored instead of leaking the
  // previous task's fields across. This also covers switching back to a task
  // whose draft was retained earlier in the session, where the component
  // instance is reused without remounting.
  useEffect(() => {
    if (lastTaskIdRef.current === task.id) return;
    lastTaskIdRef.current = task.id;
    if (
      draftForTask?.editing &&
      draftForTask.editingTask?.id === task.id
    ) {
      suppressNextNullDraftForRef.current = task.id;
      applyDraft(draftForTask);
      return;
    }
    if (editing && editingTask && editingTask.id !== task.id) {
      setEditing(false);
      setEditingTask(null);
      setFormError(null);
      setConfirmDelete(false);
    }
  }, [applyDraft, draftForTask, editing, editingTask, task.id]);

  // Report the live edit draft upwards on every form change so a breakpoint
  // remount (or panel close/reopen) can restore it. Keyed by the editing
  // snapshot's task id — on a task-switch commit the fields still belong to
  // the previous task, so they are re-reported under that id, never the new
  // task's. When not editing (Save/Cancel/never entered), the draft is
  // cleared. Deliberately no unmount cleanup: unmounting is exactly the
  // resize case the draft must survive.
  useEffect(() => {
    const report = onDraftChangeRef.current;
    if (!report) return;
    if (!editing) {
      if (suppressNextNullDraftForRef.current === task.id) {
        suppressNextNullDraftForRef.current = null;
        return;
      }
      report(task.id, null);
      return;
    }
    report(editingTask?.id ?? task.id, {
      editing: true,
      editingTask,
      title,
      notes,
      listId,
      allDay,
      dateValue,
      recurrenceValue: recurrenceValueState,
      customRrule,
      priority,
      repeatEndMode,
      repeatUntilDate,
      repeatCount,
      remindOffset,
      customOffset,
      reminderTime,
      formError,
    });
  }, [
    allDay,
    customOffset,
    customRrule,
    dateValue,
    editing,
    editingTask,
    formError,
    listId,
    notes,
    priority,
    recurrenceValueState,
    reminderTime,
    remindOffset,
    repeatCount,
    repeatEndMode,
    repeatUntilDate,
    task.id,
    title,
  ]);

  // D / R keyboard shortcuts focus the matching field and enter edit mode.
  useEffect(() => {
    const onFocusField = (event: Event) => {
      const detail = (event as CustomEvent<TaskFieldFocusDetail>).detail;
      if (!detail || detail.taskId !== task.id) return;
      editFieldRef.current = detail.field;
      const focus = () => {
        window.requestAnimationFrame(() => {
          if (detail.field === "repeat") repeatRef.current?.focus();
          else if (detail.field === "date") dateRef.current?.focus();
          else titleRef.current?.focus();
        });
      };
      const flushing = noteEditor.leaveNoteForFullEdit();
      if (!flushing) {
        if (!editing) {
          setEditingTask(taskRef.current);
          setEditing(true);
        }
        focus();
        return;
      }
      const taskId = taskRef.current.id;
      void flushing.then((result) => {
        if (taskRef.current.id !== taskId) return;
        setNotes(result.notes);
        setEditingTask(result.task);
        setEditing(true);
        focus();
      });
    };
    window.addEventListener(TASK_FIELD_EVENT, onFocusField);
    return () => window.removeEventListener(TASK_FIELD_EVENT, onFocusField);
  }, [editing, task]);

  const focusEditField = (field: TaskEditField) => {
    if (field === "list" || field === "priority" || field === "reminder") {
      // Summary-row entry points: focus the select in a microtask, which
      // runs after this click's discrete-event flush has committed the
      // edit form, and never scroll the panel for a tap on a row that is
      // already on screen.
      queueMicrotask(() => {
        if (field === "list") {
          listRef.current?.focus({ preventScroll: true });
        } else if (field === "priority") {
          priorityRef.current?.focus({ preventScroll: true });
        } else {
          reminderRef.current?.focus({ preventScroll: true });
        }
      });
      return;
    }
    window.requestAnimationFrame(() => {
      if (field === "repeat") repeatRef.current?.focus();
      else if (field === "date") dateRef.current?.focus();
      else titleRef.current?.focus();
    });
  };

  const enterEdit = (
    field: TaskEditField,
    fresh?: { task: Task; notes: string },
  ) => {
    if (fresh) {
      setNotes(fresh.notes);
      setEditingTask(fresh.task);
    } else if (!editing) {
      setEditingTask(taskRef.current);
    }
    setEditing(true);
    setFormError(null);
    editFieldRef.current = field;
    focusEditField(field);
  };

  const beginEdit = (field: TaskEditField = "title") => {
    // Leaving the inline note for the full form must not drop a pending
    // debounced note save — and the form must not open with the pre-save
    // notes/revision while that save settles. Wait for the flush, then seed
    // the form from the freshly acknowledged task so a later title-only save
    // cannot write the old notes back or 412 on a stale rev.
    const flushing = noteEditor.leaveNoteForFullEdit();
    if (!flushing) {
      enterEdit(field);
      return;
    }
    const taskId = taskRef.current.id;
    void flushing.then((result) => {
      if (taskRef.current.id !== taskId) return;
      enterEdit(field, { task: result.task, notes: result.notes });
    });
  };

  const cancelEdit = () => {
    onDraftChangeRef.current?.(task.id, null);
    setEditing(false);
    setEditingTask(null);
    setFormError(null);
  };

  const save = async () => {
    const trimmed = title.trim();
    if (!trimmed) {
      setFormError("A task needs a title.");
      titleRef.current?.focus();
      return;
    }
    const nextCustomRrule = stripRruleBounds(customRrule);
    if (
      recurrenceValueState === "custom" &&
      nextCustomRrule.trim() === ""
    ) {
      setFormError("Enter a custom RRULE, or choose a repeat preset.");
      return;
    }
    // A repeat needs a DTSTART. If the user cleared the date after choosing a
    // rule, keep the rule and anchor it to today instead of saving it without
    // a start (which the old path silently dropped).
    const fallbackStart =
      recurrenceValueState !== "none" && !dateValue
        ? todayKeyInZone(accountTimezone)
        : null;
    const effectiveDateValue = fallbackStart ?? dateValue;
    const effectiveAllDay = fallbackStart ? true : allDay;
    const schedule = scheduleFields({
      dateTimeLocal: effectiveAllDay ? "" : effectiveDateValue,
      dateLocal: effectiveAllDay ? effectiveDateValue.slice(0, 10) : "",
      allDay: effectiveAllDay,
      rrule: recurrenceValueState,
      customRrule: nextCustomRrule,
      timezone: accountTimezone,
    });
    const rebuiltRrule = rruleForValue(
      recurrenceValueState,
      nextCustomRrule,
    );
    // Reminder offset: preset values or a custom minute count (negative =
    // before due, 0 = at due time). Custom input is validated as an integer
    // in the allowed range.
    let nextOffset: number | null = null;
    if (remindOffset === "none") {
      nextOffset = null;
    } else if (remindOffset === "custom") {
      const parsed = Number.parseInt(customOffset, 10);
      if (!Number.isSafeInteger(parsed) || parsed < -43_200 || parsed > 43_200) {
        setFormError("Custom reminder offset must be -43200…43200 minutes.");
        return;
      }
      nextOffset = parsed;
    } else {
      const parsed = Number.parseInt(remindOffset, 10);
      nextOffset = Number.isSafeInteger(parsed) ? parsed : 0;
    }
    // All-day reminder time (HH:mm); stored as HH:mm:00.
    let nextReminderTime: string | null = null;
    if (effectiveAllDay) {
      const m = /^(\d{2}):(\d{2})$/.exec(reminderTime.trim());
      if (!m) {
        setFormError("Reminder time must be HH:mm.");
        return;
      }
      const hh = Number(m[1]);
      const mm = Number(m[2]);
      if (hh > 23 || mm > 59) {
        setFormError("Reminder time must be HH:mm.");
        return;
      }
      nextReminderTime = `${m[1]}:${m[2]}:00`;
    }
    // Only send scheduling fields when the user actually changed them. A
    // title-only edit must not reset a recurring series' DTSTART to its next
    // occurrence (or clear an advanced next occurrence).
    const base = scheduleForTask(editingTask ?? task, accountTimezone);
    const baseTask = editingTask ?? task;
    const baseReminderValue = reminderSelectValue(baseTask);
    // Baseline mirrors the field initializer above (stored value, else the
    // defaultRemindTime setting) so an untouched reminder-time field is not
    // reported as changed — and therefore not written back — on save. A
    // timed->all-day switch still reads as changed (base allDay is false),
    // and then sends the setting-derived initial value explicitly.
    const baseReminderTime = (
      baseTask.reminderTimeLocal ??
      defaultRemindTime
    ).slice(0, 5);
    const basePriority = baseTask.priority ?? 0;
    const baseRepeatEnd = base.repeatEndMode ?? "none";
    const baseInlineUntil = extractRruleBounds(baseTask.rrule).until;
    const baseUntilUtc =
      baseTask.recurrenceUntilUtc ??
      (!base.allDay ? rruleUntilUtc(baseInlineUntil, accountTimezone) : null);
    // Inline COUNT/UNTIL typed into a custom RRULE are authoritative. Move
    // them into the Ends columns before saving; otherwise stripRruleBounds()
    // discards them and a bounded series silently becomes unbounded.
    const endFields = savedEndFields(recurrenceValueState, customRrule, {
      mode: repeatEndMode,
      untilDate: repeatUntilDate,
      count: repeatCount,
    });
    const effectiveEndMode = endFields.mode;
    const effectiveUntilDate = endFields.untilDate;
    const effectiveRepeatCount = endFields.count;
    // A custom RRULE may carry an exact inline UTC/zoned UNTIL. Preserve the
    // resolved instant (not just its calendar date) when the user types or
    // edits it, so non-UTC accounts keep the requested end time and same-date
    // time edits are not ignored.
    const inlineEndFields =
      recurrenceValueState === "custom" && customRrule.trim()
        ? rruleEndFields(customRrule)
        : { mode: "none" as const, untilDate: "", count: "10" };
    const editedInlineUntil =
      inlineEndFields.mode === "date" ? customRrule : null;
    const effectiveUntilUtc = editedInlineUntil
      ? rruleUntilUtc(
          extractRruleBounds(editedInlineUntil).until,
          accountTimezone,
        )
      : null;
    const repeatEndChanged =
      effectiveEndMode !== baseRepeatEnd ||
      (effectiveEndMode === "date" &&
        (effectiveUntilDate !== (base.repeatUntilDate ?? "") ||
          (inlineEndFields.mode === "date" &&
            (effectiveUntilUtc ?? null) !== (baseUntilUtc ?? null)))) ||
      (effectiveEndMode === "count" &&
        effectiveRepeatCount !== (base.repeatCount ?? "10"));
    if (effectiveEndMode === "date" && !effectiveUntilDate) {
      setFormError("Pick an end date, or choose “Never”.");
      return;
    }
    if (
      effectiveEndMode === "count" &&
      (!Number.isSafeInteger(Number.parseInt(effectiveRepeatCount, 10)) ||
        Number.parseInt(effectiveRepeatCount, 10) < 1)
    ) {
      setFormError("Repeat count must be a whole number of at least 1.");
      return;
    }
    const scheduleChanged =
      effectiveAllDay !== base.allDay ||
      effectiveDateValue !==
        (base.allDay ? base.dateLocal : base.dateTimeLocal) ||
      recurrenceValueState !== base.recurrence ||
      nextCustomRrule !== base.customRrule;
    const reminderChanged = reminderFormChanged(
      {
        selection: remindOffset,
        customOffset,
        allDay: effectiveAllDay,
        reminderTime,
      },
      {
        selection: baseReminderValue,
        customOffset: customReminderOffset(baseTask),
        allDay: base.allDay,
        reminderTime: baseReminderTime,
      },
    );
    const patch: UpdateTaskInput = {
      title: trimmed,
      notes: notes.trim() ? notes : null,
      listId: listId || null,
    };
    if (Number.parseInt(priority, 10) !== basePriority) {
      patch.priority = Number.parseInt(priority, 10);
    }
    if (scheduleChanged) {
      Object.assign(patch, schedule);
      if (schedule.rrule) {
        // Let the server derive nextOccurrenceAt/nextOccurrenceLocal from
        // dueAt/dueDate/rrule/dtstartLocal. Sending explicit values (especially
        // `null` for an all-day series) sets hasExplicitNext and bypasses
        // deriveReminder, leaving the series without a resolved boundary.
      } else {
        patch.nextOccurrenceAt = null;
        patch.nextOccurrenceLocal = null;
      }
    }
    if (scheduleChanged || repeatEndChanged) {
      // An Ends change alone still has to rewrite the rule when the stored
      // rule carries inline COUNT/UNTIL; otherwise the old bound stays in the
      // string and the new column value conflicts with it. Sending the live
      // occurrence explicitly keeps the rewrite from re-anchoring the series.
      if (!scheduleChanged) {
        patch.rrule = rebuiltRrule;
        if (rebuiltRrule) {
          patch.nextOccurrenceAt = baseTask.nextOccurrenceAt ?? null;
          patch.nextOccurrenceLocal = baseTask.nextOccurrenceLocal ?? null;
          patch.occurrenceSeq = baseTask.occurrenceSeq ?? 0;
          patch.remindAt = baseTask.remindAt ?? null;
        }
      }
      if (!schedule.rrule) {
        patch.recurrenceUntilDate = null;
        patch.recurrenceUntilUtc = null;
        patch.recurrenceCount = null;
      } else if (effectiveEndMode === "date") {
        if (inlineEndFields.mode === "date" && effectiveUntilUtc) {
          // The inline UNTIL carries an exact time: persist the resolved UTC
          // instant rather than truncating it to a local end-of-day date.
          patch.recurrenceUntilDate = null;
          patch.recurrenceUntilUtc = effectiveUntilUtc;
        } else if (
          !repeatEndChanged &&
          baseUntilUtc &&
          effectiveUntilDate === (base.repeatUntilDate ?? "")
        ) {
          // Ends were untouched: keep an exact UTC UNTIL (stored column or
          // inline token) instead of truncating it to a local date when a
          // schedule/rule edit rewrites the row.
          patch.recurrenceUntilDate = null;
          patch.recurrenceUntilUtc = baseUntilUtc;
        } else {
          patch.recurrenceUntilDate = effectiveUntilDate;
          patch.recurrenceUntilUtc = null;
        }
        patch.recurrenceCount = null;
      } else if (effectiveEndMode === "count") {
        patch.recurrenceUntilDate = null;
        patch.recurrenceUntilUtc = null;
        patch.recurrenceCount = Number.parseInt(effectiveRepeatCount, 10);
      } else {
        patch.recurrenceUntilDate = null;
        patch.recurrenceUntilUtc = null;
        patch.recurrenceCount = null;
      }
    }
    if (reminderChanged) {
      if (remindOffset === "none") {
        patch.remindAt = null;
        patch.remindOffsetMinutes = null;
        patch.reminderTimeLocal = null;
      } else {
        patch.remindOffsetMinutes = nextOffset;
        patch.reminderTimeLocal = effectiveAllDay ? nextReminderTime : null;
      }
    }
    setFormError(null);
    try {
      await updateTask.mutateAsync({
        task: editingTask ?? task,
        patch,
        label: "Saved.",
        onResolved: () => {
          setEditing(false);
          setEditingTask(null);
        },
      });
      // Clear the lifted draft explicitly as well as via the sync effect
      // (editing flipping false), in case the panel unmounts on save.
      onDraftChangeRef.current?.(editingTask?.id ?? task.id, null);
      setEditing(false);
      setEditingTask(null);
    } catch {
      // The mutation surfaces a toast or the conflict resolver. The draft
      // stays put so the user can retry or cancel.
    }
  };

  const openFullPage = () => {
    void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
  };

  const clearSnooze = () => {
    void updateTask.mutateAsync({
      task,
      patch: { snoozedUntil: null },
      label: "Snooze cleared.",
    });
  };

  const closeAfterDelete = () => {
    setConfirmDelete(false);
    if (onClose) onClose();
    else void navigate({ to: "/today" });
  };


  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col bg-surface",
        // Mobile sheet only (inspector below md renders inside
        // BottomSheet): the sheet wraps this panel in its own scroller
        // whose height is content-based (max-h capped, indefinite), so
        // h-full resolves to full content height, the inner scroll
        // region never actually scrolls, and the footer would sit at
        // the end of a ~2000px sheet scroll instead of pinned under
        // the form. Cap the panel to the sheet content box (the
        // sheet's 88dvh cap minus its handle/header chrome and the
        // rail tab bar, with margin to spare) so the inner region
        // scrolls and the footer stays visible. The desktop rail and
        // tablet SlideOver have definite-height ancestors and the
        // page variant scrolls with <main>, so they keep plain h-full.
        variant === "inspector" && "max-md:max-h-[calc(88dvh-140px)]",
      )}
    >
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-hairline px-4">
        {variant === "page" ? (
          <Link to="/today" className="btn btn-ghost -ml-2 min-h-11 px-2 text-13">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Today
          </Link>
        ) : (
          <span className="label-caps">Task</span>
        )}
        <span className="ml-auto mono text-12 text-faint">
          {task.id.slice(0, 8)}
        </span>
        {variant === "inspector" ? (
          <Link
            to="/tasks/$taskId"
            params={{ taskId: task.id }}
            className="icon-btn"
            aria-label="Open full task page"
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
          </Link>
        ) : null}
        {onClose ? (
          <button
            type="button"
            className="icon-btn -mr-2"
            onClick={onClose}
            aria-label="Close task details"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-24 pt-6">
        {pendingSync ? (
          <div className="mb-4 flex items-center gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-12 text-warning">
            <Cloud className="h-4 w-4 shrink-0" aria-hidden="true" />
            Saved on this device. It will sync when Morrow reconnects.
          </div>
        ) : null}

        <div className="flex items-start gap-1">
          <button
            type="button"
            className="task-check -ml-2 mt-0.5"
            aria-label={
              done
                ? `Mark incomplete: ${task.title}`
                : `Complete: ${task.title}`
            }
            aria-pressed={done}
            disabled={completing || (done && reopening)}
            aria-busy={done ? reopening : completing}
            onClick={() => (done ? reopen(task) : complete(task))}
          >
            <span
              className={cn(
                "h-5 w-5",
                done && "border-accent bg-accent text-accent-ink",
              )}
            >
              {done ? (
                <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
              ) : null}
            </span>
          </button>
          <div className="min-w-0 flex-1">
            <Heading
              // The desktop inspector (rail variant at >=1100px) takes
              // focus on open so keyboard users land in the panel —
              // `App` focuses this heading via the data attribute.
              // The mobile sheet variant is a Radix dialog that owns
              // its own focus, so it stays unfocusable there.
              tabIndex={variant === "inspector" ? -1 : undefined}
              data-inspector-heading={
                variant === "inspector" || undefined
              }
              className={cn(
                "break-words",
                variant === "page"
                  ? "serif text-28 md:text-[2rem] md:leading-[2.25rem]"
                  : "serif text-22 leading-tight",
                done && "text-faint line-through",
              )}
            >
              {task.title}
            </Heading>
            <p className="mt-1.5 text-13 text-muted">
              {list ? (
                <span
                  className="inline-flex items-center gap-1.5"
                  data-list-color={listColorSlug(list.color)}
                >
                  <span className="list-dot" aria-hidden="true" />
                  {listDisplayName(list)}
                </span>
              ) : (
                "Inbox"
              )}
              <span aria-hidden="true"> · </span>
              <span className={overdue && !done ? "text-danger" : undefined}>
                {overdue && !done ? "Overdue · " : ""}
                {formatTaskDate(task, accountTimezone)}
              </span>
            </p>
          </div>
        </div>

        {editing ? (
          <TaskDetailEditForm
            task={task}
            lists={lists}
            editingTask={editingTask}
            accountTimezone={accountTimezone}
            updateTaskPending={updateTask.isPending}
            title={title}
            setTitle={setTitle}
            notes={notes}
            setNotes={setNotes}
            listId={listId}
            setListId={setListId}
            allDay={allDay}
            setAllDay={setAllDay}
            dateValue={dateValue}
            setDateValue={setDateValue}
            recurrenceValueState={recurrenceValueState}
            setRecurrenceValueState={setRecurrenceValueState}
            customRrule={customRrule}
            setCustomRrule={setCustomRrule}
            priority={priority}
            setPriority={setPriority}
            repeatEndMode={repeatEndMode}
            setRepeatEndMode={setRepeatEndMode}
            repeatUntilDate={repeatUntilDate}
            setRepeatUntilDate={setRepeatUntilDate}
            repeatCount={repeatCount}
            setRepeatCount={setRepeatCount}
            remindOffset={remindOffset}
            setRemindOffset={setRemindOffset}
            customOffset={customOffset}
            setCustomOffset={setCustomOffset}
            reminderTime={reminderTime}
            setReminderTime={setReminderTime}
            formError={formError}
            titleRef={titleRef}
            dateRef={dateRef}
            repeatRef={repeatRef}
            listRef={listRef}
            priorityRef={priorityRef}
            reminderRef={reminderRef}
            dateEditButtonRef={dateEditButtonRef}
            repeatEditButtonRef={repeatEditButtonRef}
            listEditButtonRef={listEditButtonRef}
            priorityEditButtonRef={priorityEditButtonRef}
            reminderEditButtonRef={reminderEditButtonRef}
            editTaskButtonRef={editTaskButtonRef}
            editFieldRef={editFieldRef}
            save={save}
            cancelEdit={cancelEdit}
          />
        ) : (
          <TaskDetailSummary
            task={task}
            accountTimezone={accountTimezone}
            list={list}
            updateTaskPending={updateTask.isPending}
            beginEdit={beginEdit}
            clearSnooze={clearSnooze}
            dateEditButtonRef={dateEditButtonRef}
            repeatEditButtonRef={repeatEditButtonRef}
            listEditButtonRef={listEditButtonRef}
            priorityEditButtonRef={priorityEditButtonRef}
            reminderEditButtonRef={reminderEditButtonRef}
          />
        )}

        <TaskTagsSection task={task} />

        <SubtaskSection task={task} />

        {attachmentsUnavailableOffline ? (
          <section className="mt-7" aria-labelledby="task-attachments-heading">
            <h3
              id="task-attachments-heading"
              className="label-caps flex items-center gap-1.5"
            >
              <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
              Attachments
            </h3>
            <p className="mt-2 text-13 text-muted" role="status">
              Unavailable offline — attachments cannot load until you
              reconnect. This does not mean there are none.
            </p>
          </section>
        ) : (
          <AttachmentSection task={task} />
        )}

        <TaskDetailNotesSection
          task={task}
          variant={variant}
          editing={editing}
          updateTaskPending={updateTask.isPending}
          onClose={onClose}
          notes={noteEditor}
        />

        <details className="group mt-7 rounded-md border border-hairline bg-canvas" open>
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-3 text-13 text-ink-soft [&::-webkit-details-marker]:hidden">
            <span className="flex-1">Reminders &amp; delivery</span>
            <ChevronRight
              className="h-4 w-4 text-faint transition-transform group-open:rotate-90"
              aria-hidden="true"
            />
          </summary>
          <div className="border-t border-hairline">
            {ledgerUnavailableOffline ? (
              <p className="px-3 py-3 text-13 text-muted" role="status">
                Unavailable offline — delivery status cannot load until you
                reconnect.
              </p>
            ) : (
              <DeliveryLedger task={task} />
            )}
          </div>
        </details>

        <div className="mt-5 flex flex-wrap gap-2">
          <button
            type="button"
            ref={editTaskButtonRef}
            className="btn btn-ghost"
            onClick={() => beginEdit("title")}
          >
            <Pencil className="h-4 w-4" aria-hidden="true" />
            Edit task
          </button>
          {task.rrule ? (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => skip(task)}
              disabled={skipping}
              aria-busy={skipping}
            >
              <SkipForward className="h-4 w-4" aria-hidden="true" />
              Skip occurrence
            </button>
          ) : null}
          {undo.canUndo ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void undo.undo()}
            >
              <Undo2 className="h-4 w-4" aria-hidden="true" />
              Undo last change
            </button>
          ) : null}
        </div>
      </div>

      <TaskDetailFooter
        task={task}
        variant={variant}
        done={done}
        editing={editing}
        updateTaskPending={updateTask.isPending}
        completing={completing}
        reopening={reopening}
        snoozing={snoozing}
        accountTimezone={accountTimezone}
        cancelEdit={cancelEdit}
        save={save}
        complete={complete}
        reopen={reopen}
        snooze={snooze}
        openFullPage={openFullPage}
        beginEdit={beginEdit}
        setConfirmDelete={setConfirmDelete}
      />

      <DialogFrame
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${task.title}`}
        description="Soft-delete this task on the server."
      >
        <div className="p-5 md:p-6">
          <div className="flex items-start justify-between gap-3">
            <h2 className="serif text-22">Delete this task?</h2>
            <button
              type="button"
              className="icon-btn -mr-2 -mt-2 shrink-0"
              aria-label="Close"
              onClick={() => setConfirmDelete(false)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-2 text-13 leading-relaxed text-muted">
            “{task.title}” will leave every view. It is soft-deleted on the
            server; restore it from Recently deleted within 30 days.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConfirmDelete(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleteTask.isPending}
              aria-busy={deleteTask.isPending}
              onClick={() => {
                deleteTask.mutate(task, { onSuccess: closeAfterDelete });
              }}
            >
              {deleteTask.isPending ? "Deleting…" : "Delete task"}
            </button>
          </div>
        </div>
      </DialogFrame>
    </div>
  );
}

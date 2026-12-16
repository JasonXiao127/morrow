import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { QueryClientContext } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowLeft,
  Bell,
  CalendarClock,
  Check,
  ChevronRight,
  Clock3,
  Cloud,
  FileText,
  Flag,
  List as ListIcon,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Repeat2,
  SkipForward,
  Sparkles,
  Trash2,
  Undo2,
  Wand2,
  X,
} from "lucide-react";
import type { Task, TaskList, UpdateTaskInput } from "@/api";
import {
  formatTaskDate,
  formatTimestamp,
  isCompletedOccurrenceToday,
  isDoneTask,
  isPendingSyncTask,
  isTaskOverdue,
  isTaskSnoozed,
  listColorSlug,
  listDisplayName,
  recurrenceLabel,
  snoozeUntilLabel,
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
  inMinutes,
  RECURRENCE_OPTIONS,
  recurrenceValue,
  reminderFormChanged,
  reminderSelectValue,
  rruleForValue,
  savedEndFields,
  scheduleFields,
  scheduleForTask,
  snoozeLabel,
  stripRruleBounds,
  toDateTimeLocalInZone,
  tomorrowAtNine,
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
import { Markdown } from "./Markdown";
import { useShell } from "./shell-context";
import {
  AttachmentSection,
  SubtaskSection,
  TaskTagsSection,
} from "./TaskExtras";

/**
 * In-session edit draft for one task, lifted by `App` so it survives the
 * inspector panel remounting when the viewport crosses the 1100px breakpoint
 * (mobile BottomSheet <-> desktop inline rail are different React trees, so
 * `TaskDetail` unmounts/remounts there and its local form state would
 * otherwise be lost). Keyed by task id in `App`; in-memory only — never
 * persisted, so a fresh page load never resurrects a stale draft.
 *
 * Semantics: a draft is reported on every edit-form change while editing and
 * cleared (`null`) on Save success or Cancel. Closing the panel with an
 * unsaved draft deliberately retains it for the rest of the SPA session
 * (reopening the same task restores it); only Save/Cancel clear it.
 * `editingTask` is the revision snapshot taken at edit start, so a restored
 * draft still surfaces the "changed elsewhere" warning on save.
 */
export interface TaskEditDraft {
  editing: boolean;
  editingTask: Task | null;
  title: string;
  notes: string;
  listId: string;
  allDay: boolean;
  dateValue: string;
  recurrenceValue: string;
  customRrule: string;
  priority: string;
  repeatEndMode: "none" | "date" | "count";
  repeatUntilDate: string;
  repeatCount: string;
  remindOffset: string;
  customOffset: string;
  reminderTime: string;
  formError: string | null;
}

type TaskEditDraftStore = {
  getDraft: (taskId: string) => TaskEditDraft | null;
  setDraft: (taskId: string, draft: TaskEditDraft | null) => void;
};

/**
 * Fields `beginEdit` can enter the full edit form focused on. The
 * title/date/repeat subset also arrives via the D/R/title keyboard
 * shortcut event (`TaskFocusField` in lib/shortcuts); when, repeat, list,
 * priority, and reminder are entered from their summary-row edit buttons
 * in the read view. The recorded field drives focus restoration when
 * Escape cancels the edit form (see the form `onKeyDown` handler).
 */
type TaskEditField =
  | "title"
  | "date"
  | "repeat"
  | "list"
  | "priority"
  | "reminder";

/**
 * Per-task inline-note save state. Autosaves are serialized through
 * `pumping`: while one PATCH is in flight, further typing only updates
 * `draft`, and the pump loop re-reads it after the in-flight PATCH settles —
 * so saves coalesce to the latest text with the rev returned by the
 * previous success instead of firing concurrent PATCHes with a stale rev
 * (self-inflicted 412s, first-completion status overwriting "Saving…").
 * `seq` is monotonic per state; a response only applies to `saved` when it
 * is still the latest issued. The state object outlives a task switch
 * (the switch effect detaches and flushes it), so pending text always
 * lands on the task it was typed for while its callbacks can no longer
 * touch the new task's editor.
 */
interface NoteSaveState {
  id: string;
  draft: string;
  saved: string;
  rev: number;
  task: Task;
  seq: number;
  pumping: Promise<boolean> | null;
  detached: boolean;
}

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

const TaskEditDraftContext = createContext<TaskEditDraftStore | null>(null);

/**
 * Provides the App-held draft map to inspector `TaskDetail`s without
 * prop-drilling through `ContextualPanelHost` (which remounts across
 * breakpoints). Explicit `draft`/`onDraftChange` props on `TaskDetail` take
 * precedence over this store; the standalone page variant ignores the store
 * and keeps its current behaviour unless a caller passes those props.
 */
export function TaskEditDraftProvider({
  drafts,
  onDraftChange,
  children,
}: {
  drafts: Record<string, TaskEditDraft>;
  onDraftChange: (taskId: string, draft: TaskEditDraft | null) => void;
  children: ReactNode;
}) {
  const store = useMemo<TaskEditDraftStore>(
    () => ({
      getDraft: (taskId) => drafts[taskId] ?? null,
      setDraft: (taskId, draft) => onDraftChange(taskId, draft),
    }),
    [drafts, onDraftChange],
  );
  return (
    <TaskEditDraftContext.Provider value={store}>
      {children}
    </TaskEditDraftContext.Provider>
  );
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
  const snoozed = isTaskSnoozed(task);
  const pendingSync = isPendingSyncTask(task);
  const list = taskList(task, lists);
  const recurrence = recurrenceLabel(task.rrule);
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
    restoredDraft?.recurrenceValue ?? recurrenceValue(task.rrule),
  );
  const [customRrule, setCustomRrule] = useState(
    restoredDraft?.customRrule ??
      (recurrenceValue(task.rrule) === "custom" ? task.rrule ?? "" : ""),
  );
  const [priority, setPriority] = useState(
    restoredDraft?.priority ?? String(task.priority ?? 0),
  );
  const [repeatEndMode, setRepeatEndMode] = useState<"none" | "date" | "count">(
    restoredDraft?.repeatEndMode ??
      (task.recurrenceCount != null
        ? "count"
        : task.recurrenceUntilDate
          ? "date"
          : "none"),
  );
  const [repeatUntilDate, setRepeatUntilDate] = useState(
    restoredDraft?.repeatUntilDate ??
      (task.recurrenceUntilDate ?? "").slice(0, 10),
  );
  const [repeatCount, setRepeatCount] = useState(
    restoredDraft?.repeatCount ??
      (task.recurrenceCount != null ? String(task.recurrenceCount) : "10"),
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
  const [noteEditing, setNoteEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState(task.notes ?? "");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteStatus, setNoteStatus] = useState<"idle" | "saving" | "saved">(
    "idle",
  );
  const [noteFocused, setNoteFocused] = useState(false);
  const noteTimer = useRef<number | null>(null);
  const noteSavedRef = useRef(task.notes ?? "");
  const noteStateRef = useRef<NoteSaveState>({
    id: task.id,
    draft: task.notes ?? "",
    saved: task.notes ?? "",
    rev: typeof task.rev === "number" ? task.rev : 0,
    task,
    seq: 0,
    pumping: null,
    detached: false,
  });
  const updateTaskRef = useRef(updateTask);
  updateTaskRef.current = updateTask;
  // Latest same-task prop snapshot for the save pump; a different task's
  // prop never overwrites the outgoing state (switch effect owns handoff).
  if (noteStateRef.current.id === task.id) {
    noteStateRef.current.task = task;
  }

  const titleRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLSelectElement>(null);
  const listRef = useRef<HTMLSelectElement>(null);
  const priorityRef = useRef<HTMLSelectElement>(null);
  const reminderRef = useRef<HTMLSelectElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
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

  const clearNoteTimer = () => {
    if (noteTimer.current !== null) {
      window.clearTimeout(noteTimer.current);
      noteTimer.current = null;
    }
  };

  const isCurrentNoteState = (state: NoteSaveState) =>
    noteStateRef.current === state && !state.detached;

  // Base task for a note PATCH: when the latest prop's notes still match
  // what the server last acknowledged for us, its rev is fresh and safe to
  // use — except the prop can be the mutation's optimistic echo (new
  // notes, pre-save rev) rendered before the first PATCH settled, so the
  // tracked rev from our last success always wins when it is newer. When
  // the notes have diverged (a genuine external edit, or a prop that has
  // not caught up with our own save yet), fall back to the tracked rev —
  // still our base rev, so a real conflict 412s and surfaces as an error
  // instead of being silently overwritten.
  const resolveNoteBaseTask = (state: NoteSaveState): Task => {
    const latest = state.task;
    if ((latest.notes ?? "") === state.saved) {
      if (typeof latest.rev === "number") {
        state.rev = Math.max(state.rev, latest.rev);
      }
      return state.rev === latest.rev
        ? latest
        : { ...latest, rev: state.rev };
    }
    return { ...latest, rev: state.rev };
  };

  // Serialized, coalescing save loop for one task's note state. Returns the
  // in-flight promise when a save is already running: that loop re-reads
  // the state's latest draft after each PATCH settles. Resolves `false`
  // (with the error already surfaced, draft intact) when a PATCH fails.
  const pumpNoteState = (state: NoteSaveState): Promise<boolean> => {
    if (state.pumping) return state.pumping;
    const run = async (): Promise<boolean> => {
      let ok = true;
      for (;;) {
        const content = state.draft;
        const trimmed = content.trim() ? content : null;
        if (trimmed === (state.saved || null)) break;
        const seq = ++state.seq;
        if (isCurrentNoteState(state)) {
          setNoteError(null);
          setNoteStatus("saving");
        }
        try {
          const result = await updateTaskRef.current.mutateAsync({
            task: resolveNoteBaseTask(state),
            patch: { notes: trimmed },
            silent: true,
          });
          if (seq === state.seq) {
            state.saved = trimmed ?? "";
            const rev = (result as { rev?: unknown } | undefined)?.rev;
            if (typeof rev === "number") state.rev = rev;
            if (noteStateRef.current === state) {
              noteSavedRef.current = state.saved;
            }
          }
        } catch (err) {
          ok = false;
          if (isCurrentNoteState(state)) {
            setNoteStatus("idle");
            setNoteError(
              err instanceof Error ? err.message : "Could not save the note.",
            );
          }
          break;
        }
      }
      if (
        ok &&
        isCurrentNoteState(state) &&
        (state.draft.trim() ? state.draft : null) === (state.saved || null)
      ) {
        setNoteStatus("saved");
      }
      return ok;
    };
    state.pumping = run().finally(() => {
      state.pumping = null;
    });
    return state.pumping;
  };

  // Flush without forcing a status write when there is nothing to save.
  // An in-flight pump is joined (it re-reads the latest draft), never
  // duplicated.
  const flushNoteState = (state: NoteSaveState): Promise<boolean> => {
    if (state.pumping) return state.pumping;
    const trimmed = state.draft.trim() ? state.draft : null;
    if (trimmed === (state.saved || null)) return Promise.resolve(true);
    return pumpNoteState(state);
  };

  // Keep the inline note draft in sync with the task prop (SSE, undo, and the
  // full edit form all update the same cached task). Skipped while a save
  // is in flight: the pump owns `saved`/draft until it settles, at which
  // point the prop either matches what was saved or a later prop change
  // re-syncs here. This also keeps a failed save's error visible — the
  // editor stays open on failure, so this effect does not run — instead of
  // the close-then-reset path silently discarding the draft.
  useEffect(() => {
    if (noteEditing) return;
    const state = noteStateRef.current;
    if (state.id !== task.id) return;
    if (state.pumping) return;
    state.draft = task.notes ?? "";
    state.saved = task.notes ?? "";
    if (typeof task.rev === "number") state.rev = task.rev;
    noteSavedRef.current = state.saved;
    setNoteDraft(state.draft);
    setNoteError(null);
  }, [noteEditing, task.id, task.notes, task.rev]);

  useEffect(() => {
    if (!noteEditing) return;
    const input = noteRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [noteEditing]);

  // Unmount (panel close, breakpoint remount aside, navigation) must not
  // silently drop a still-debounced draft: flush it now, detached so no
  // setState lands after unmount.
  useEffect(
    () => () => {
      clearNoteTimer();
      const state = noteStateRef.current;
      state.detached = true;
      void flushNoteState(state);
    },
    // Refs are the live source; the first render's helper reads them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const prev = noteStateRef.current;
    if (prev.id !== task.id) {
      // Flush the outgoing task's pending note to that task first.
      clearNoteTimer();
      prev.detached = true;
      void flushNoteState(prev);
      noteStateRef.current = {
        id: task.id,
        draft: task.notes ?? "",
        saved: task.notes ?? "",
        rev: typeof task.rev === "number" ? task.rev : 0,
        task,
        seq: 0,
        pumping: null,
        detached: false,
      };
      noteSavedRef.current = task.notes ?? "";
      setNoteDraft(task.notes ?? "");
    }
    setNoteEditing(false);
    setNoteError(null);
    setNoteStatus("idle");
  }, [task.id]);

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
      if (!editing) {
        setEditingTask(task);
        setEditing(true);
      }
      window.requestAnimationFrame(() => {
        if (detail.field === "repeat") repeatRef.current?.focus();
        else if (detail.field === "date") dateRef.current?.focus();
        else titleRef.current?.focus();
      });
    };
    window.addEventListener(TASK_FIELD_EVENT, onFocusField);
    return () => window.removeEventListener(TASK_FIELD_EVENT, onFocusField);
  }, [editing, task]);

  const beginEdit = (field: TaskEditField = "title") => {
    // Leaving the inline note for the full form must not drop a pending
    // debounced note save; fire it now (serialized with any in-flight save).
    clearNoteTimer();
    void flushNoteState(noteStateRef.current);
    setNoteEditing(false);
    if (!editing) setEditingTask(task);
    setEditing(true);
    setFormError(null);
    editFieldRef.current = field;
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

  const cancelEdit = () => {
    onDraftChangeRef.current?.(task.id, null);
    setEditing(false);
    setEditingTask(null);
    setFormError(null);
  };

  const beginNoteEdit = () => {
    const state = noteStateRef.current;
    state.task = task;
    state.draft = task.notes ?? "";
    state.saved = task.notes ?? "";
    if (typeof task.rev === "number") state.rev = task.rev;
    noteSavedRef.current = state.saved;
    setNoteDraft(state.draft);
    setNoteError(null);
    setNoteStatus("idle");
    setNoteEditing(true);
  };

  const cancelNoteEdit = () => {
    clearNoteTimer();
    const state = noteStateRef.current;
    // An in-flight pump owns the draft until it settles; resetting it here
    // would make the pump's next iteration save the pre-edit text back.
    if (!state.pumping) {
      state.draft = task.notes ?? "";
      setNoteDraft(task.notes ?? "");
    }
    setNoteEditing(false);
    setNoteError(null);
    setNoteStatus("idle");
  };

  // Immediate (non-debounced) persist through the serialized pump. Resolves
  // `false` when the PATCH failed; the error is already in `noteError` and
  // the draft is untouched, so callers can keep the editor open.
  const persistNote = async (next?: string): Promise<boolean> => {
    const state = noteStateRef.current;
    if (typeof next === "string") state.draft = next;
    clearNoteTimer();
    return pumpNoteState(state);
  };

  const saveNote = async () => {
    const ok = await persistNote(noteStateRef.current.draft);
    // Only close on success. On failure the editor stays open with the
    // error visible and the draft intact for retry/cancel.
    if (ok) setNoteEditing(false);
  };

  const openHermesForNote = async (prompt: string) => {
    clearNoteTimer();
    await flushNoteState(noteStateRef.current);
    shell.openHermesWithPrompt(prompt);
  };

  const scheduleNoteSave = (next: string) => {
    const state = noteStateRef.current;
    state.draft = next;
    setNoteDraft(next);
    clearNoteTimer();
    setNoteStatus("saving");
    noteTimer.current = window.setTimeout(() => {
      noteTimer.current = null;
      void pumpNoteState(state);
    }, 500);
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
    const repeatEndChanged =
      effectiveEndMode !== baseRepeatEnd ||
      (effectiveEndMode === "date" &&
        effectiveUntilDate !== (base.repeatUntilDate ?? "")) ||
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
        patch.recurrenceUntilDate = effectiveUntilDate;
        patch.recurrenceUntilUtc = null;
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

  // Current-value labels shared by the summary rows and their explicit
  // edit-button names ("Edit list, currently Home" and so on).
  const listLabel = list ? listDisplayName(list) : "Inbox";
  const whenLabel = formatTaskDate(task, accountTimezone);
  const repeatSummary = `${recurrence ?? "Doesn’t repeat"}${
    task.recurrenceCount
      ? ` · ${task.recurrenceCount} times`
      : task.recurrenceUntilDate
        ? ` · until ${task.recurrenceUntilDate.slice(0, 10)}`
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
      className="btn btn-ghost min-h-11 px-2 text-12"
      aria-label={`Edit reminder, currently ${reminderLabel}`}
      onClick={() => beginEdit("reminder")}
    >
      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
      Edit
    </button>
  );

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
                <input
                  id="task-date"
                  ref={dateRef}
                  type={allDay ? "date" : "datetime-local"}
                  className="input"
                  value={dateValue}
                  onChange={(event) => setDateValue(event.target.value)}
                />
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
                      <input
                        type="date"
                        className="input mt-2"
                        value={repeatUntilDate}
                        min={dateValue.slice(0, 10)}
                        onChange={(event) => setRepeatUntilDate(event.target.value)}
                        aria-label="Repeat end date"
                      />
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
                  <input
                    id="task-reminder-time"
                    type="time"
                    className="input"
                    value={reminderTime}
                    onChange={(event) => setReminderTime(event.target.value)}
                  />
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
              disabled={updateTask.isPending}
            >
              Save changes
            </button>
          </form>
        ) : (
          <dl className="mt-7 divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-canvas text-13">
            <div className="flex gap-3 px-3 py-3">
              <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
                <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                When
              </dt>
              <dd className="min-w-0 text-ink-soft">
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>{whenLabel}</span>
                  <button
                    type="button"
                    ref={dateEditButtonRef}
                    className="btn btn-ghost min-h-11 px-2 text-12"
                    aria-label={`Edit when, currently ${whenLabel}`}
                    onClick={() => beginEdit("date")}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    Edit
                  </button>
                </span>
              </dd>
            </div>
            <div className="flex gap-3 px-3 py-3">
              <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
                <ListIcon className="h-3.5 w-3.5" aria-hidden="true" />
                List
              </dt>
              <dd className="min-w-0 text-ink-soft">
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span className="truncate">{listLabel}</span>
                  <button
                    type="button"
                    ref={listEditButtonRef}
                    className="btn btn-ghost min-h-11 px-2 text-12"
                    aria-label={`Edit list, currently ${listLabel}`}
                    onClick={() => beginEdit("list")}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    Edit
                  </button>
                </span>
              </dd>
            </div>
            <div className="flex gap-3 px-3 py-3">
              <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
                <Repeat2 className="h-3.5 w-3.5" aria-hidden="true" />
                Repeat
              </dt>
              <dd className="min-w-0 text-ink-soft">
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>{repeatSummary}</span>
                  <button
                    type="button"
                    ref={repeatEditButtonRef}
                    className="btn btn-ghost min-h-11 px-2 text-12"
                    aria-label={`Edit repeat, currently ${repeatSummary}`}
                    onClick={() => beginEdit("repeat")}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    Edit
                  </button>
                </span>
              </dd>
            </div>
            <div className="flex gap-3 px-3 py-3">
              <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
                <Flag className="h-3.5 w-3.5" aria-hidden="true" />
                Priority
              </dt>
              <dd className="min-w-0 text-ink-soft">
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>{priorityLabel}</span>
                  <button
                    type="button"
                    ref={priorityEditButtonRef}
                    className="btn btn-ghost min-h-11 px-2 text-12"
                    aria-label={`Edit priority, currently ${priorityLabel}`}
                    onClick={() => beginEdit("priority")}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    Edit
                  </button>
                </span>
              </dd>
            </div>
            <div className="flex gap-3 px-3 py-3">
              <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
                <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                Reminder
              </dt>
              <dd className="min-w-0 text-ink-soft">
                {snoozed ? (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>
                      Snoozed until {snoozeUntilLabel(task, accountTimezone)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost min-h-11 px-2 text-12"
                      onClick={clearSnooze}
                      disabled={updateTask.isPending}
                    >
                      Clear snooze
                    </button>
                    {reminderEditButton}
                  </span>
                ) : (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>
                      {task.remindAt ? (
                        formatTimestamp(task.remindAt, accountTimezone)
                      ) : task.nextOccurrenceAt ? (
                        `Next ${formatTimestamp(task.nextOccurrenceAt, accountTimezone)}`
                      ) : (
                        <span className="text-muted">No reminder set</span>
                      )}
                    </span>
                    {reminderEditButton}
                  </span>
                )}
              </dd>
            </div>
            {task.completedAt ? (
              <div className="flex gap-3 px-3 py-3">
                <dt className="flex w-24 shrink-0 items-center gap-2 text-muted">
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  Completed
                </dt>
                <dd className="min-w-0 text-ink-soft">
                  {formatTimestamp(task.completedAt, accountTimezone)}
                </dd>
              </div>
            ) : null}
          </dl>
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

        <section className="mt-7" aria-labelledby="task-notes-heading">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h3 id="task-notes-heading" className="label-caps shrink-0">
              Notes
            </h3>
            <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              {noteStatus !== "idle" ? (
                <span
                  className="text-11 text-faint"
                  role="status"
                  aria-live="polite"
                >
                  {noteStatus === "saving" ? "Saving…" : "Saved"}
                </span>
              ) : null}
              {noteDraft.trim() ? (
                <>
                  <button
                    type="button"
                    className="notes-action-btn btn btn-ghost min-h-9 px-2 text-12"
                    onClick={() =>
                      void openHermesForNote(
                        `Extract tasks from the note on “${task.title}”. Preserve the note text exactly; propose create_item operations only.`,
                      )
                    }
                    title="Ask Hermes to propose reminders from this note"
                  >
                    <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Extract tasks
                  </button>
                  <button
                    type="button"
                    className="notes-action-btn btn btn-ghost min-h-9 px-2 text-12"
                    onClick={() =>
                      void openHermesForNote(
                        `Summarize the note on “${task.title}” and what it means for today.`,
                      )
                    }
                    title="Ask Hermes about this note"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    Ask Hermes
                  </button>
                </>
              ) : null}
              {!noteEditing && !editing && variant === "page" ? (
                <button
                  type="button"
                  className="notes-action-btn btn btn-ghost min-h-9 px-2 text-12"
                  onClick={beginNoteEdit}
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  {task.notes ? "Edit note" : "Add note"}
                </button>
              ) : null}
            </span>
          </div>
          {variant === "inspector" && !noteFocused && noteDraft.trim() ? (
            <div
              className="cursor-text rounded-md border border-transparent bg-canvas/60 p-3 transition-colors hover:border-hairline"
              onClick={(event) => {
                if ((event.target as HTMLElement).closest("a")) return;
                setNoteFocused(true);
                window.requestAnimationFrame(() => noteRef.current?.focus());
              }}
            >
              <Markdown>{noteDraft}</Markdown>
              <p className="mt-2 text-11 text-faint">
                Click to edit · links open normally
              </p>
            </div>
          ) : noteEditing || variant === "inspector" ? (
            <div
              className="rounded-md border border-hairline bg-canvas p-3"
              onClick={(event) => event.stopPropagation()}
            >
              <textarea
                ref={noteRef}
                className={cn(
                  "w-full resize-y border-0 bg-transparent text-13 leading-relaxed outline-none placeholder:text-faint",
                  variant === "inspector" ? "min-h-40" : "min-h-24",
                )}
                aria-label={`Note for ${task.title}`}
                value={noteDraft}
                maxLength={100_000}
                autoFocus={noteEditing}
                placeholder="A thought, place, or detail…"
                onFocus={() => setNoteFocused(true)}
                onBlur={() => setNoteFocused(false)}
                onChange={(event) => scheduleNoteSave(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    if (noteTimer.current !== null) {
                      window.clearTimeout(noteTimer.current);
                      noteTimer.current = null;
                    }
                    if (variant === "inspector" && onClose) {
                      // Close only once the note actually persisted; on
                      // failure the panel (and draft) stay put.
                      void persistNote(noteDraft).then((ok) => {
                        if (ok) onClose();
                      });
                    } else if (noteEditing) {
                      cancelNoteEdit();
                    } else {
                      noteRef.current?.blur();
                    }
                  } else if (
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey)
                  ) {
                    event.preventDefault();
                    if (noteTimer.current !== null) {
                      window.clearTimeout(noteTimer.current);
                      noteTimer.current = null;
                    }
                    void persistNote(noteDraft);
                  }
                }}
              />
              {noteError ? (
                <p role="alert" className="mt-2 text-13 text-danger">
                  {noteError}
                </p>
              ) : null}
              {noteEditing && variant === "page" ? (
                <div className="mt-2 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    className="btn btn-ghost min-h-9 px-2 text-12"
                    onClick={cancelNoteEdit}
                    disabled={updateTask.isPending}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary min-h-9 px-3 text-12"
                    onClick={() => void saveNote()}
                    disabled={updateTask.isPending}
                    aria-busy={updateTask.isPending}
                  >
                    {updateTask.isPending ? "Saving…" : "Save note"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : task.notes ? (
            <div
              className="cursor-text rounded-md border border-transparent bg-canvas/60 p-3 transition-colors hover:border-hairline"
              onClick={(event) => {
                if (editing) return;
                if ((event.target as HTMLElement).closest("a")) return;
                beginNoteEdit();
              }}
            >
              <Markdown>{task.notes}</Markdown>
            </div>
          ) : (
            <button
              type="button"
              className="flex min-h-16 w-full items-center gap-2 rounded-md border border-dashed border-hairline px-3 text-left text-13 text-muted transition-colors hover:border-hairline-strong hover:text-ink-soft"
              onClick={beginNoteEdit}
              disabled={editing}
            >
              <FileText className="h-4 w-4" aria-hidden="true" />
              Add a note…
            </button>
          )}
        </section>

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
            className="btn btn-secondary"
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

      <div className="safe-bottom flex shrink-0 flex-nowrap items-center gap-2 overflow-x-auto border-t border-hairline bg-surface px-4 py-3">
        {editing ? (
          <>
            <button
              type="button"
              className="btn btn-secondary min-w-max flex-1 whitespace-nowrap"
              onClick={cancelEdit}
              disabled={updateTask.isPending}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary min-w-max flex-1 whitespace-nowrap"
              onClick={() => void save()}
              disabled={updateTask.isPending}
              aria-busy={updateTask.isPending}
            >
              {updateTask.isPending ? "Saving…" : "Save changes"}
            </button>
          </>
        ) : (
          <>
        <button
          type="button"
          className="btn btn-primary min-w-max flex-1 whitespace-nowrap"
          onClick={() => (done ? reopen(task) : complete(task))}
          disabled={completing || (done && reopening)}
          aria-busy={done ? reopening : completing}
        >
          {done ? (
            <Undo2 className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Check className="h-4 w-4" aria-hidden="true" />
          )}
          {done
            ? reopening
              ? "Reopening…"
              : "Mark incomplete"
            : completing
              ? "Completing…"
              : "Mark done"}
        </button>

        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              className="btn btn-secondary shrink-0 whitespace-nowrap"
              disabled={done || snoozing}
              aria-label="Snooze task"
              aria-busy={snoozing}
            >
              <Clock3 className="h-4 w-4" aria-hidden="true" />
              Snooze
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="end"
              className="z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto min-w-52 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
            >
              {[
                { label: "10 minutes", until: inMinutes(10) },
                { label: "1 hour", until: inMinutes(60) },
                { label: "Tomorrow, 9:00", until: tomorrowAtNine(new Date(), accountTimezone) },
              ].map((option) => (
                <DropdownMenu.Item
                  key={option.label}
                  className="min-h-11 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                  onSelect={() => snooze(task, option.until)}
                >
                  <span>{option.label}</span>
                  <span className="mono ml-3 text-12 text-faint">
                    {snoozeLabel(option.until, accountTimezone)}
                  </span>
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              className="icon-btn border border-hairline-strong"
              aria-label="More task actions"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="end"
              className="z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto min-w-52 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
            >
              {variant === "inspector" ? (
                <DropdownMenu.Item
                  onSelect={openFullPage}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                >
                  <ArrowLeft
                    className="h-4 w-4 rotate-180 text-muted"
                    aria-hidden="true"
                  />
                  Open full page
                </DropdownMenu.Item>
              ) : null}
              <DropdownMenu.Item
                onSelect={() => beginEdit("title")}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
              >
                <Pencil className="h-4 w-4 text-muted" aria-hidden="true" />
                Edit
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => beginEdit("date")}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
              >
                <CalendarClock className="h-4 w-4 text-muted" aria-hidden="true" />
                Change date
                <kbd className="kbd ml-auto">D</kbd>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => beginEdit("repeat")}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
              >
                <Repeat2 className="h-4 w-4 text-muted" aria-hidden="true" />
                Change repeat
                <kbd className="kbd ml-auto">R</kbd>
              </DropdownMenu.Item>
              {done ? (
                <DropdownMenu.Item
                  onSelect={() => reopen(task)}
                  disabled={reopening}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                >
                  <Undo2 className="h-4 w-4 text-muted" aria-hidden="true" />
                  Mark incomplete
                </DropdownMenu.Item>
              ) : null}
              <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
              <DropdownMenu.Item
                onSelect={() => setConfirmDelete(true)}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-danger outline-none data-[highlighted]:bg-danger-soft"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                Delete
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
          </>
        )}
      </div>

      <DialogFrame
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${task.title}`}
        description="Soft-delete this task on the server."
      >
        <div className="p-5 md:p-6">
          <h2 className="serif text-22">Delete this task?</h2>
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

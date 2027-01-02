import {
  useEffect,
  useRef,
  useState,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import { Check, Clock3, Cloud, FileText, Flag, X } from "lucide-react";
import type { Task, TaskList } from "@/api";
import {
  isCompletedOccurrenceToday,
  isDoneTask,
  isHighPriority,
  isPendingSyncTask,
  isTaskOverdue,
  isTaskSnoozed,
  listColorSlug,
  listDisplayName,
  parseDateKey,
  recurrenceLabel,
  snoozeUntilLabel,
  taskList,
  taskTimeLabel,
  todayKeyInZone,
} from "@/lib/format";
import {
  useDeleteTask,
  useSendTaskToScratchpad,
  useTaskActions,
  useUpdateTask,
  useAppData,
} from "@/lib/queries";
import {
  inMinutes,
  recurrenceBoundsPatch,
  scheduleFields,
  scheduleForTask,
} from "@/lib/schedule";
import { cn } from "@/lib/utils";
import { DialogFrame } from "./DialogFrame";
import { useShell } from "./shell-context";
import {
  deferCompleteToggleFocus,
  deferOneFrame,
  deferPickCommitFocus,
} from "./taskRowFocus";
import { ActionsMenu, TriageToolbar } from "./taskRowMenus";
import {
  isPointInRect,
  pickCommitFromPending,
  type PickDateDismissalSource,
} from "./taskRowPickDate";

export {
  COMPLETE_TOGGLE_FOCUS_RETRY_DELAYS_MS,
  PICK_COMMIT_FOCUS_RETRY_DELAYS_MS,
  cancelPendingCompleteToggleFocus,
  cancelPendingPickCommitFocus,
  deferCompleteToggleFocus,
  deferPickCommitFocus,
  focusCompleteToggleFallback,
  focusPickCommitFallback,
} from "./taskRowFocus";
export {
  MenuPickDateInput,
  handlePickDateCloseAutoFocus,
  isPointInRect,
  pickCommitFromPending,
  shouldPreventRadixCloseAutoFocus,
  type MenuPickDateCommitSource,
  type PickDateDismissalSource,
} from "./taskRowPickDate";

const SWIPE_THRESHOLD = 64;

/**
 * A complete-checkbox click within this window after a title press on the
 * same row is treated as the second half of an intended double-click: the
 * first click selects the row and the inspector/rail opening shifts the
 * layout, so the second press at the same coordinates can land on the
 * checkbox instead of the title and would complete the task. The guard
 * swallows that one stray activation; the title's own dblclick handler
 * still owns rename.
 */
const TITLE_PRESS_COMPLETE_GUARD_MS = 400;

export function TaskRow({
  task,
  lists,
  showList = false,
  completedOccurrence = false,
  triage = false,
}: {
  task: Task;
  lists: TaskList[];
  showList?: boolean;
  /** Show a recurring task's completed-today occurrence as checked. */
  completedOccurrence?: boolean;
  /** Inbox quick actions: schedule, move to list, send to scratchpad. */
  triage?: boolean;
}) {
  const navigate = useNavigate();
  const {
    complete,
    reopen,
    snooze,
    skip,
    completing,
    snoozing,
    reopening,
  } = useTaskActions();
  const deleteTask = useDeleteTask();
  const updateTask = useUpdateTask();
  const sendToScratchpad = useSendTaskToScratchpad();
  const { user, dailyNotes } = useAppData();
  const { selectedTaskId, selectTask } = useShell();
  const timezone =
    user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = todayKeyInZone(timezone);
  const todayNote = dailyNotes.find((note) => note.date === today);
  const baseDate = parseDateKey(today) ?? new Date();
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const done =
    isDoneTask(task) ||
    (completedOccurrence &&
      isCompletedOccurrenceToday(task, user?.timezone ?? undefined));
  const overdue = isTaskOverdue(task, new Date(), user?.timezone ?? undefined);
  const snoozed = isTaskSnoozed(task);
  const list = taskList(task, lists);
  const selected = selectedTaskId === task.id;
  const time = taskTimeLabel(task, user?.timezone ?? undefined);
  const recurrence = recurrenceLabel(task.rrule);
  const highPriority = isHighPriority(task.priority);
  const numericPriority =
    typeof task.priority === "number"
      ? task.priority
      : typeof task.priority === "string" && task.priority.trim() !== ""
        ? Number(task.priority)
        : 0;
  const checkPriority = highPriority
    ? numericPriority >= 4
      ? "urgent"
      : "high"
    : undefined;
  const pendingSync = isPendingSyncTask(task);
  const notePreview = task.notes?.trim() ? task.notes.trim() : null;
  const noteTooltip = notePreview ? notePreview.slice(0, 120) : null;
  const timeBadge = time && time !== "All day" ? time : null;
  const [swipeX, setSwipeX] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [noteEditing, setNoteEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState(task.notes ?? "");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [titleError, setTitleError] = useState<string | null>(null);
  // Track the newest task revision this row has seen/won, independent of a
  // parent re-render that may still echo the pre-save (optimistic) copy. Two
  // quick inline edits otherwise reuse the previous rev and 412 themselves.
  const latestTaskRef = useRef<Task>(task);
  const knownRevRef = useRef<number | null>(
    typeof task.rev === "number" ? task.rev : null,
  );
  if (latestTaskRef.current.id !== task.id) {
    latestTaskRef.current = task;
    knownRevRef.current = typeof task.rev === "number" ? task.rev : null;
  } else {
    const propRev = typeof task.rev === "number" ? task.rev : null;
    if (
      (propRev === null && knownRevRef.current === null) ||
      (propRev !== null &&
        (knownRevRef.current === null || propRev >= knownRevRef.current))
    ) {
      latestTaskRef.current = { ...latestTaskRef.current, ...task };
      if (propRev !== null) knownRevRef.current = propRev;
    }
  }
  const recordTaskUpdate = (base: Task, result: unknown): Task => {
    const candidate =
      result && typeof result === "object" ? (result as Partial<Task>) : null;
    if (candidate && candidate.id === base.id) {
      const merged = { ...base, ...candidate } as Task;
      latestTaskRef.current = merged;
      if (typeof merged.rev === "number") {
        knownRevRef.current = Math.max(knownRevRef.current ?? 0, merged.rev);
      }
      return merged;
    }
    return base;
  };
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const touch = useRef<{ x: number; y: number; active: boolean } | null>(null);
  const suppressClick = useRef(false);
  // Timestamp of the latest title press on THIS row (mousedown/click);
  // see TITLE_PRESS_COMPLETE_GUARD_MS. Null once a stray complete click
  // has consumed the guard, so the next deliberate click completes.
  const lastTitlePressAt = useRef<number | null>(null);
  // Raw pick-date values reported by each menu's `MenuPickDateInput`,
  // kept separately per menu so an outside-dismiss flush can commit a
  // complete typed date that Radix would otherwise unmount before blur.
  const triagePickPendingRef = useRef<string | null>(null);
  const actionsPickPendingRef = useRef<string | null>(null);
  // Each menu's own trigger button, for the trigger-rect cancel in
  // `flushPendingPick` (a real toggle-click lands on the page behind
  // the pointer-events:none trigger, at trigger coordinates).
  const scheduleTriggerRef = useRef<HTMLButtonElement>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  // Each menu's pick-date input, so its "Pick a date…" item can move
  // keyboard focus into the input (Radix traps Tab/arrows among menu
  // items only; the input itself is not a menu item and is otherwise
  // unreachable by keyboard).
  const triagePickInputRef = useRef<HTMLInputElement>(null);
  const actionsPickInputRef = useRef<HTMLInputElement>(null);
  // Why each pick-date menu last closed (see PickDateDismissalSource),
  // consumed by that menu's onCloseAutoFocus. Reset on open and on
  // consumption so cycles cannot leak sources into each other.
  const scheduleDismissSourceRef =
    useRef<PickDateDismissalSource | null>(null);
  const actionsDismissSourceRef =
    useRef<PickDateDismissalSource | null>(null);

  useEffect(() => {
    if (noteEditing) return;
    setNoteDraft(task.notes ?? "");
  }, [noteEditing, task.notes]);

  useEffect(() => {
    if (titleEditing) return;
    setTitleDraft(task.title);
  }, [task.title, titleEditing]);

  useEffect(() => {
    if (!noteEditing) return;
    const input = noteInputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [noteEditing]);

  useEffect(() => {
    if (!titleEditing) return;
    const input = titleInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [titleEditing]);

  // Escape-cancel of either inline editor (title input or note
  // textarea) returns focus to the row title button instead of dropping
  // it to <body> when the editor unmounts. Guarded: only refocus when
  // focus is still on <body> or on the editor being cancelled - if the
  // user tabbed or clicked away intentionally, leave focus where it is.
  // Deferred one frame so the title editor unmounts and the title
  // button remounts before `.focus()` runs; the note editor's title
  // button is already mounted, so the same defer is harmless there.
  const restoreTitleFocusAfterEscape = (
    editor: HTMLElement | null | undefined,
  ) => {
    const activeAtEscape = document.activeElement;
    if (activeAtEscape !== document.body && activeAtEscape !== editor) {
      return;
    }
    deferOneFrame(() => {
      const activeNow = document.activeElement;
      if (activeNow !== document.body && activeNow !== editor) return;
      titleButtonRef.current?.focus();
    });
  };

  const beginTitleEdit = () => {
    setTitleDraft(task.title);
    setTitleError(null);
    setTitleEditing(true);
  };

  const cancelTitleEdit = () => {
    setTitleEditing(false);
    setTitleDraft(task.title);
    setTitleError(null);
  };

  const saveTitle = async () => {
    const baseTask = latestTaskRef.current;
    const next = titleDraft.trim();
    if (!next) {
      setTitleError("A reminder needs a title.");
      return;
    }
    if (next === baseTask.title) {
      setTitleEditing(false);
      return;
    }
    setTitleError(null);
    try {
      const result = await updateTask.mutateAsync({
        task: baseTask,
        patch: { title: next },
        label: "Renamed.",
      });
      latestTaskRef.current = {
        ...recordTaskUpdate(baseTask, result),
        title: next,
      };
      setTitleEditing(false);
    } catch (err) {
      setTitleError(err instanceof Error ? err.message : "Could not rename it.");
    }
  };

  // `E` opens the same quick rename on the selected row. Typing inside an
  // editor or another field must never be swallowed.
  useEffect(() => {
    if (!selected || titleEditing || noteEditing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.key.toLowerCase() !== "e"
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.(
          "input, textarea, select, [contenteditable='true']",
        )
      ) {
        return;
      }
      event.preventDefault();
      beginTitleEdit();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selected, titleEditing, noteEditing, task.title]);

  const beginNoteEdit = () => {
    setNoteDraft(task.notes ?? "");
    setNoteError(null);
    setNoteEditing(true);
  };

  const cancelNoteEdit = () => {
    setNoteEditing(false);
    setNoteDraft(task.notes ?? "");
    setNoteError(null);
  };

  const saveNote = async () => {
    const baseTask = latestTaskRef.current;
    const next = noteDraft.trim() ? noteDraft : null;
    if (next === (baseTask.notes ?? null)) {
      setNoteEditing(false);
      return;
    }
    setNoteError(null);
    try {
      const result = await updateTask.mutateAsync({
        task: baseTask,
        patch: { notes: next },
        label: next ? "Note saved." : "Note cleared.",
      });
      latestTaskRef.current = {
        ...recordTaskUpdate(baseTask, result),
        notes: next,
      };
      setNoteEditing(false);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : "Could not save the note.");
    }
  };

  const openDetails = () => {
    void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (done) return;
    const point = event.touches[0];
    if (!point) return;
    if (point.clientX < 24 || point.clientX > window.innerWidth - 24) return;
    touch.current = { x: point.clientX, y: point.clientY, active: true };
  };

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const start = touch.current;
    const point = event.touches[0];
    if (!start?.active || !point) return;
    const dx = point.clientX - start.x;
    const dy = point.clientY - start.y;
    if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 12) {
      touch.current = null;
      setSwipeX(0);
      return;
    }
    if (Math.abs(dx) > 8) {
      setSwipeX(Math.max(-140, Math.min(140, dx)));
    }
  };

  const onTouchEnd = () => {
    const start = touch.current;
    touch.current = null;
    if (!start?.active) return;
    const dx = swipeX;
    setSwipeX(0);
    if (Math.abs(dx) >= SWIPE_THRESHOLD) {
      // A completed swipe must not also count as a tap/selection.
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 400);
      if (dx > 0) complete(task);
      else snooze(task, inMinutes(60));
    }
  };

  const toggleDone = (button?: HTMLElement | null) => {
    // Capture the focus repair targets BEFORE mutating: completing can
    // unmount this row (optimistic removal), dropping keyboard focus
    // to <main>/<body>. The module-level monitor (see
    // `deferCompleteToggleFocus`) refocuses the next row's toggle once
    // the captured button detaches — but only while focus actually
    // fell to <body>/<main>; a button that stays mounted (reopen
    // flips its label) is left alone.
    if (button) {
      const scopeEl =
        button.closest<HTMLElement>("section, ul, main") ?? null;
      const toggles = scopeEl
        ? [...scopeEl.querySelectorAll<HTMLElement>(".task-check")]
        : [];
      const nextToggle = toggles[toggles.indexOf(button) + 1] ?? null;
      deferCompleteToggleFocus({
        button,
        nextToggle,
        nextRow: nextToggle?.closest<HTMLElement>("[data-task-id]") ?? null,
        scope: scopeEl,
      });
    }
    if (done) reopen(task);
    else complete(task);
  };

  /**
   * Focus for a keyboard pick commit/cancel: captures the trigger
   * element and its list region NOW, while both are mounted, then
   * hands them to the module-level bounded monitor
   * (`deferPickCommitFocus`), which refocuses the trigger while it
   * survives and runs `focusPickCommitFallback` the moment it
   * detaches (next triage row's trigger / an actions trigger / the
   * page heading) — or aborts if the user moved focus themselves.
   * Module-level on purpose: on triage this very row unmounts when
   * the optimistic removal lands, and the monitor must outlive it.
   */
  const deferFocusToTrigger = (triggerEl: HTMLElement | null) => {
    const scopeEl =
      triggerEl?.closest<HTMLElement>("section, ul, main") ?? null;
    deferPickCommitFocus({ trigger: triggerEl, scope: scopeEl });
  };

  const scheduleOn = (
    date: string,
    options?: {
      /**
       * Return focus (bounded retry monitor, with fallback) to the
       * scheduling menu's trigger after closing. Only keyboard
       * commits (Enter/Tab from `MenuPickDateInput`, see
       * `MenuPickDateCommitSource`) pass this: their programmatic
       * `setOpen(false)` close bypasses Radix's own focus return and
       * would otherwise leave focus on `<body>` — and on triage rows
       * the optimistic schedule unmounts the trigger tens of ms
       * later, collapsing even an immediate focus to `<body>`, hence
       * the monitor (see `deferPickCommitFocus`). Menu-item clicks
       * leave it unset (Radix
       * returns focus itself on item select), and blur/outside paths
       * pass `false` explicitly — the user clicked elsewhere, so
       * focus must not be stolen back (their dismissal source also
       * makes `onCloseAutoFocus` preventDefaults Radix's return).
       */
      returnFocus?: boolean;
      /** Trigger of the menu that was open; defaults by open state. */
      triggerRef?: { current: HTMLElement | null };
    },
  ) => {
    const trigger =
      options?.triggerRef?.current ??
      (scheduleOpen
        ? scheduleTriggerRef.current
        : actionsTriggerRef.current);
    // Record this close's source for onCloseAutoFocus. Pick commits
    // and the outside flush preset their menu's ref before calling;
    // anything else reaching here is a plain menu-item select.
    const sourceRef =
      options?.triggerRef === scheduleTriggerRef
        ? scheduleDismissSourceRef
        : options?.triggerRef === actionsTriggerRef
          ? actionsDismissSourceRef
          : scheduleOpen
            ? scheduleDismissSourceRef
            : actionsDismissSourceRef;
    if (sourceRef.current === null) sourceRef.current = "item";
    setScheduleOpen(false);
    setActionsOpen(false);
    if (options?.returnFocus) deferFocusToTrigger(trigger);
    // Carry the existing recurrence through the all-day conversion, or
    // rescheduling a recurring reminder here would silently turn it into a
    // one-off. `scheduleForTask` (as in TaskDetail) derives the preset/custom
    // recurrence; `scheduleFields` then re-anchors DTSTART to the chosen date
    // while clearing the timed fields.
    const baseTask = latestTaskRef.current;
    const existing = scheduleForTask(baseTask, timezone);
    const patch = scheduleFields({
      dateLocal: date,
      allDay: true,
      timezone,
      rrule: existing.recurrence,
      customRrule: existing.customRrule,
    });
    // Rescheduling re-anchors DTSTART; carry stored/inline COUNT/UNTIL bounds
    // into the dedicated columns too instead of silently unbounded-ing a
    // bounded series.
    Object.assign(patch, recurrenceBoundsPatch(existing));
    updateTask.mutate({
      task: baseTask,
      patch,
      label: "Scheduled.",
    });
  };

  /**
   * Outside-dismiss flush for a pick-date input: Radix dismisses and
   * unmounts the menu content on outside pointerdown before the input's
   * blur can fire, so a complete typed date is committed here instead.
   * The pending ref is cleared first (a repeat pointer/focus-outside
   * notification then finds nothing and cannot double-schedule); a
   * partial or invalid pending value commits nothing and the dismiss
   * proceeds normally. Escape never triggers this handler (the input
   * already cleared pending), and inside-menu item clicks are not
   * outside interactions, so neither path flushes.
   *
   * One exception: an interaction whose original target is this menu's
   * OWN trigger (identified by the trigger's stable
   * `data-…-trigger={task.id}` attribute, matched by value so another
   * row's trigger still counts as outside) is a toggle-click to close,
   * which reads as cancel intent — pending is cleared without
   * committing and Radix toggles the menu closed normally. In a real
   * browser the trigger sits under the modal layer with
   * `pointer-events: none`, so a toggle-click actually targets the
   * page behind it and the attribute check never matches; the same
   * cancel therefore also fires when the interaction coordinates land
   * inside this menu's own trigger rect (`triggerRef`). The attribute
   * check stays first as the fallback for synthetic/unit events whose
   * target really is the trigger. A zero-area rect (jsdom, or a hidden
   * trigger) cannot be a real click target and is skipped, leaving
   * the attribute check in charge there.
   *
   * Also records the dismissal source for `onCloseAutoFocus`:
   * `trigger` for an own-trigger toggle-click (Radix keeps its
   * default return to that same trigger), `outside` for a genuine
   * outside interaction (Radix's return is prevented, committed or
   * not, so the click target keeps its natural focus).
   */
  const flushPendingPick = (
    pendingRef: { current: string | null },
    event?: {
      detail?: {
        originalEvent?: {
          target?: EventTarget | null;
          clientX?: unknown;
          clientY?: unknown;
        };
      };
    },
    triggerAttribute?: string,
    triggerRef?: { current: HTMLElement | null },
    dismissSourceRef?: { current: PickDateDismissalSource | null },
  ) => {
    const originalEvent = event?.detail?.originalEvent;
    const target = originalEvent?.target;
    if (
      triggerAttribute &&
      target instanceof Element &&
      target.closest(`[${triggerAttribute}]`)?.getAttribute(triggerAttribute) ===
        task.id
    ) {
      pendingRef.current = null;
      if (dismissSourceRef) dismissSourceRef.current = "trigger";
      return;
    }
    const trigger = triggerRef?.current;
    const clientX = originalEvent?.clientX;
    const clientY = originalEvent?.clientY;
    if (
      trigger &&
      typeof clientX === "number" &&
      typeof clientY === "number"
    ) {
      const rect = trigger.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        isPointInRect(clientX, clientY, rect)
      ) {
        pendingRef.current = null;
        if (dismissSourceRef) dismissSourceRef.current = "trigger";
        return;
      }
    }
    if (dismissSourceRef) dismissSourceRef.current = "outside";
    const pending = pendingRef.current;
    pendingRef.current = null;
    const commit = pickCommitFromPending(pending);
    // Explicitly no focus return: an outside dismiss means the user
    // clicked elsewhere, so the flush must not steal focus back to
    // the trigger.
    if (commit !== null) scheduleOn(commit, { returnFocus: false });
  };

  const moveToList = (listId: string | null) => {
    updateTask.mutate({
      task: latestTaskRef.current,
      patch: { listId },
      label: "Moved.",
    });
  };

  const sendToToday = () => {
    sendToScratchpad.mutate({
      task: latestTaskRef.current,
      date: today,
      existing: todayNote?.content ?? "",
    });
  };

  const titleControl = titleEditing ? (
    <input
      ref={titleInputRef}
      className="input h-8 min-w-0 flex-1 text-15"
      aria-label={`Rename ${task.title}`}
      value={titleDraft}
      maxLength={500}
      onChange={(event) => setTitleDraft(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          restoreTitleFocusAfterEscape(titleInputRef.current);
          cancelTitleEdit();
        } else if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          void saveTitle();
        }
      }}
    />
  ) : (
    <button
      type="button"
      ref={titleButtonRef}
      className="task-title-btn min-w-0 flex-1 text-left"
      onMouseDown={() => {
        lastTitlePressAt.current = Date.now();
      }}
      onClick={() => {
        lastTitlePressAt.current = Date.now();
        selectTask(task.id);
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        beginTitleEdit();
      }}
      aria-current={selected ? "true" : undefined}
      title="Double-click to rename"
    >
      {/* No bare `block` here: `.block` sorts after `.line-clamp-2` in
          the built CSS and would override line-clamp's `display:-webkit-box`,
          disabling the 2-line clamp below md. `md:block` (in the md media
          query, later in the sheet) restores block display for the
          single-line truncate at md+. */}
      <span
        className={cn(
          "text-15 line-clamp-2 break-words md:block md:truncate",
          done ? "text-faint line-through" : "text-ink",
        )}
      >
        {task.title}
      </span>
    </button>
  );

  return (
    <>
      <div className="relative overflow-hidden border-b border-hairline last:border-b-0">
        <div
          className="pointer-events-none absolute inset-0 flex items-center justify-between px-4 text-12 font-medium"
          aria-hidden="true"
        >
          <span
            className={cn(
              "flex items-center gap-1.5 text-success transition-opacity",
              swipeX > 12 ? "opacity-100" : "opacity-0",
            )}
          >
            <Check className="h-4 w-4" /> Done
          </span>
          <span
            className={cn(
              "flex items-center gap-1.5 text-warning transition-opacity",
              swipeX < -12 ? "opacity-100" : "opacity-0",
            )}
          >
            <Clock3 className="h-4 w-4" /> Snooze 1h
          </span>
        </div>
        <div
          data-task-id={task.id}
          data-list-color={listColorSlug(list?.color)}
          data-selected={selected || undefined}
          className={cn(
            "task-row group flex min-h-12 touch-pan-y items-center gap-0.5 px-1 transition-colors",
            selected
              ? "bg-accent-soft/50"
              : "bg-canvas hover:bg-selection/60",
            // Triage rows demote their action cluster to a second line
            // below 480px (same pattern as the title/meta demotion
            // below): at 320px the checkbox + title + 3 triage buttons
            // + actions button otherwise squeeze the title to 1-2 words
            // on one line. At 480px and up the cluster fits on the title
            // line, so the row stays single-line (as it already did at
            // md and up).
            triage && !done && "flex-wrap min-[480px]:flex-nowrap",
          )}
          style={
            swipeX !== 0
              ? {
                  transform: `translateX(${swipeX}px)`,
                  transition: "none",
                }
              : { transform: "translateX(0)", transition: "transform 160ms ease" }
          }
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={() => {
            touch.current = null;
            setSwipeX(0);
          }}
          onClickCapture={(event) => {
            if (!suppressClick.current) return;
            event.preventDefault();
            event.stopPropagation();
            suppressClick.current = false;
          }}
          onClick={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest("button, a, input, textarea, [role='menu']")) {
              return;
            }
            selectTask(task.id);
          }}
        >
          <button
            type="button"
            className="task-check"
            data-priority={checkPriority}
            data-checked={done || undefined}
            aria-label={
              done
                ? `Mark incomplete: ${task.title}`
                : `Complete: ${task.title}`
            }
            aria-pressed={done}
            disabled={completing || (done && reopening)}
            aria-busy={done ? reopening : completing}
            onClick={(event) => {
              event.stopPropagation();
              if (
                lastTitlePressAt.current !== null &&
                Date.now() - lastTitlePressAt.current <=
                  TITLE_PRESS_COMPLETE_GUARD_MS
              ) {
                // Stray second half of a double-click on the title:
                // swallow it (without mutating) and consume the guard.
                lastTitlePressAt.current = null;
                return;
              }
              toggleDone(event.currentTarget);
            }}
          >
            <span>
              {done ? (
                <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
              ) : null}
            </span>
          </button>

          <div
            className={cn(
              "min-w-0 flex-1 py-1.5 pr-1",
              // Below 480px on triage rows the title block claims the
              // rest of the first line after the 44px checkbox, so the
              // triage cluster (and actions button) wrap to the line
              // below instead of competing with the title. At 480px and
              // up the basis override drops away and flex-1 lets the
              // title share the line with the triage cluster; md+ was
              // already single-line and is unchanged.
              triage && !done && "max-[479px]:basis-[calc(100%-2.875rem)]",
            )}
          >
            {/* Below md, title and metadata stack so the title gets the
                full row width and metadata wraps onto its own line; md+
                returns to a single line with a vertically aligned
                trailing ledger slot. */}
            <div className="flex min-w-0 flex-col flex-wrap gap-1 md:flex-row md:flex-nowrap md:items-center md:justify-between md:gap-4">
              {highPriority ? (
                <div className="flex min-w-0 flex-1 items-start gap-1.5 md:items-center">
                  <Flag
                    className="mt-1 h-3 w-3 shrink-0 fill-accent text-accent md:mt-0"
                    aria-label="High priority"
                  />
                  {titleControl}
                </div>
              ) : (
                titleControl
              )}

              <div className="flex max-w-full shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 overflow-hidden text-12 text-muted md:ml-auto md:flex-nowrap md:justify-end">
                {notePreview ? (
                  <button
                    type="button"
                    className="icon-btn h-8 w-8 shrink-0 text-muted hover:text-ink-soft focus-visible:opacity-100"
                    aria-label={`Edit note: ${task.title}`}
                    title={noteTooltip ?? undefined}
                    onClick={(event) => {
                      event.stopPropagation();
                      beginNoteEdit();
                    }}
                  >
                    <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}

                {timeBadge || recurrence ? (
                  <span
                    className={cn(
                      "tabular whitespace-nowrap",
                      overdue && !done ? "text-danger" : "text-faint",
                    )}
                  >
                    {timeBadge ? (
                      <span className="mono">{timeBadge}</span>
                    ) : null}
                    {timeBadge && recurrence ? <span> · </span> : null}
                    {recurrence ? <span>↻ {recurrence}</span> : null}
                  </span>
                ) : null}

                {snoozed ? (
                  <span
                    className="inline-flex items-center gap-1 whitespace-nowrap text-warning"
                    title={`Snoozed until ${snoozeUntilLabel(
                      task,
                      user?.timezone ?? undefined,
                    )}`}
                  >
                    <Clock3 className="h-3 w-3" aria-hidden="true" />
                    <span>Snoozed</span>
                  </span>
                ) : null}

                {overdue && !done ? (
                  <span className="meta-pill meta-pill-accent font-medium">
                    Overdue
                  </span>
                ) : null}

                {pendingSync ? (
                  <Cloud
                    className="h-3.5 w-3.5 shrink-0 text-warning"
                    aria-label="Saved on this device, not synced yet"
                  />
                ) : null}

                {showList ? (
                  list ? (
                    <span className="md:flex md:w-28 md:shrink-0 md:justify-end">
                      <span
                        className="meta-pill meta-pill-list min-w-0 w-fit max-w-full gap-1 max-md:border-0 max-md:bg-transparent max-md:p-0"
                        data-list-color={listColorSlug(list.color)}
                      >
                        <span className="list-dot" aria-hidden="true" />
                        <span className="hidden max-w-full truncate md:inline">
                          {listDisplayName(list)}
                        </span>
                      </span>
                    </span>
                  ) : (
                    <span
                      className="hidden md:inline-block md:w-28 md:shrink-0"
                      aria-hidden="true"
                    />
                  )
                ) : null}
              </div>
            </div>

            {titleError ? (
              <p role="alert" className="mt-1 text-12 text-danger">
                {titleError}
              </p>
            ) : null}

            {noteEditing ? (
              <div
                className="mt-2 rounded-md border border-hairline bg-canvas p-2"
                data-note-editor
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
                onTouchStart={(event) => event.stopPropagation()}
                onTouchMove={(event) => event.stopPropagation()}
                onTouchEnd={(event) => event.stopPropagation()}
              >
                <textarea
                  ref={noteInputRef}
                  className="textarea min-h-16 w-full resize-y text-13"
                  aria-label={`Note for ${task.title}`}
                  value={noteDraft}
                  maxLength={100_000}
                  autoFocus
                  placeholder="A thought, place, or detail…"
                  onChange={(event) => setNoteDraft(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Escape") {
                      event.preventDefault();
                      restoreTitleFocusAfterEscape(noteInputRef.current);
                      cancelNoteEdit();
                    } else if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void saveNote();
                    }
                  }}
                />
                {noteError ? (
                  <p role="alert" className="mt-1 text-12 text-danger">
                    {noteError}
                  </p>
                ) : null}
                <div className="mt-1.5 flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    className="btn btn-ghost min-h-8 px-2 text-12"
                    onClick={cancelNoteEdit}
                    disabled={updateTask.isPending}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary min-h-8 px-2.5 text-12"
                    onClick={() => void saveNote()}
                    disabled={updateTask.isPending}
                    aria-busy={updateTask.isPending}
                  >
                    {updateTask.isPending ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {triage && !done ? (
            <TriageToolbar
              task={task}
              lists={lists}
              scheduleOpen={scheduleOpen}
              setScheduleOpen={setScheduleOpen}
              scheduleDismissSourceRef={scheduleDismissSourceRef}
              scheduleTriggerRef={scheduleTriggerRef}
              triagePickPendingRef={triagePickPendingRef}
              triagePickInputRef={triagePickInputRef}
              today={today}
              baseDate={baseDate}
              scheduleOn={scheduleOn}
              deferFocusToTrigger={deferFocusToTrigger}
              flushPendingPick={flushPendingPick}
              moveToList={moveToList}
              sendToToday={sendToToday}
              sendToScratchpadPending={sendToScratchpad.isPending}
            />
          ) : null}

          <ActionsMenu
            task={task}
            triage={triage}
            done={done}
            actionsOpen={actionsOpen}
            setActionsOpen={setActionsOpen}
            actionsDismissSourceRef={actionsDismissSourceRef}
            actionsTriggerRef={actionsTriggerRef}
            actionsPickPendingRef={actionsPickPendingRef}
            actionsPickInputRef={actionsPickInputRef}
            today={today}
            baseDate={baseDate}
            timezone={timezone}
            completing={completing}
            reopening={reopening}
            snoozing={snoozing}
            scheduleOn={scheduleOn}
            deferFocusToTrigger={deferFocusToTrigger}
            flushPendingPick={flushPendingPick}
            openDetails={openDetails}
            beginNoteEdit={beginNoteEdit}
            complete={complete}
            reopen={reopen}
            snooze={snooze}
            skip={skip}
            setConfirmDelete={setConfirmDelete}
          />
        </div>
      </div>

      <DialogFrame
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${task.title}`}
        description="The task is soft-deleted on the server."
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
            “{task.title}” will be removed from every view. It is soft-deleted,
            but restore it from Recently deleted within 30 days.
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
                deleteTask.mutate(task, {
                  onSuccess: () => setConfirmDelete(false),
                });
              }}
            >
              {deleteTask.isPending ? "Deleting…" : "Delete task"}
            </button>
          </div>
        </div>
      </DialogFrame>
    </>
  );
}

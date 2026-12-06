import { useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  Cloud,
  FileText,
  Flag,
  ListPlus,
  MoreHorizontal,
  SkipForward,
  Trash2,
  Undo2,
} from "lucide-react";
import type { Task, TaskList } from "@/api";
import {
  addDays,
  dateKey,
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
  scheduleFields,
  snoozeLabel,
  tomorrowAtNine,
} from "@/lib/schedule";
import { cn } from "@/lib/utils";
import { DialogFrame } from "./DialogFrame";
import { useShell } from "./shell-context";

const SWIPE_THRESHOLD = 64;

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
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const touch = useRef<{ x: number; y: number; active: boolean } | null>(null);
  const suppressClick = useRef(false);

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
    const next = titleDraft.trim();
    if (!next) {
      setTitleError("A reminder needs a title.");
      return;
    }
    if (next === task.title) {
      setTitleEditing(false);
      return;
    }
    setTitleError(null);
    try {
      await updateTask.mutateAsync({
        task,
        patch: { title: next },
        label: "Renamed.",
      });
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
    const next = noteDraft.trim() ? noteDraft : null;
    if (next === (task.notes ?? null)) {
      setNoteEditing(false);
      return;
    }
    setNoteError(null);
    try {
      await updateTask.mutateAsync({
        task,
        patch: { notes: next },
        label: next ? "Note saved." : "Note cleared.",
      });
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

  const toggleDone = () => {
    if (done) reopen(task);
    else complete(task);
  };

  const scheduleOn = (date: string) => {
    setScheduleOpen(false);
    updateTask.mutate({
      task,
      patch: scheduleFields({ dateLocal: date, allDay: true, timezone }),
      label: "Scheduled.",
    });
  };

  const moveToList = (listId: string | null) => {
    updateTask.mutate({
      task,
      patch: { listId },
      label: "Moved.",
    });
  };

  const sendToToday = () => {
    sendToScratchpad.mutate({
      task,
      date: today,
      existing: todayNote?.content ?? "",
    });
  };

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
          data-selected={selected || undefined}
          className={cn(
            "task-row group flex min-h-12 touch-pan-y items-center gap-0.5 bg-canvas px-1 transition-colors",
            selected ? "bg-accent-soft/50" : "hover:bg-selection/60",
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
              toggleDone();
            }}
          >
            <span
              className={
                done ? "border-accent bg-accent text-accent-ink" : undefined
              }
            >
              {done ? (
                <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
              ) : null}
            </span>
          </button>

          <div className="min-w-0 flex-1 py-1.5 pr-1">
            <div className="flex min-w-0 items-center gap-2">
              {highPriority ? (
                <Flag
                  className="h-3 w-3 shrink-0 fill-accent text-accent"
                  aria-label="High priority"
                />
              ) : null}

              {titleEditing ? (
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
                  className="min-w-0 flex-1 truncate text-left"
                  onClick={() => selectTask(task.id)}
                  onDoubleClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    beginTitleEdit();
                  }}
                  aria-current={selected ? "true" : undefined}
                  title="Double-click to rename"
                >
                  <span
                    className={cn(
                      "block truncate text-15",
                      done ? "text-faint line-through" : "text-ink",
                    )}
                  >
                    {task.title}
                  </span>
                </button>
              )}

              <div className="ml-auto flex shrink-0 items-center gap-2 overflow-hidden text-12 text-muted">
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
                      "whitespace-nowrap",
                      overdue && !done && "text-danger",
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
                  <span className="whitespace-nowrap font-medium text-danger">
                    Overdue
                  </span>
                ) : null}

                {pendingSync ? (
                  <Cloud
                    className="h-3.5 w-3.5 shrink-0 text-warning"
                    aria-label="Saved on this device, not synced yet"
                  />
                ) : null}

                {showList && list ? (
                  <span
                    className="inline-flex min-w-0 items-center gap-1"
                    data-list-color={listColorSlug(list.color)}
                  >
                    <span className="list-dot" aria-hidden="true" />
                    <span className="hidden max-w-24 truncate md:inline">
                      {listDisplayName(list)}
                    </span>
                  </span>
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
            <div className="flex shrink-0 items-center opacity-100 transition-opacity focus-within:opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
              <DropdownMenu.Root
                open={scheduleOpen}
                onOpenChange={setScheduleOpen}
              >
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="icon-btn h-10 w-10"
                    aria-label={`Schedule ${task.title}`}
                    title="Schedule"
                  >
                    <CalendarDays className="h-4 w-4" aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    sideOffset={4}
                    className="z-[60] min-w-44 rounded-md border border-hairline bg-canvas p-1 text-13 text-ink shadow-lg"
                  >
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(today)}
                    >
                      Today
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(dateKey(addDays(baseDate, 1)))}
                    >
                      Tomorrow
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(dateKey(addDays(baseDate, 7)))}
                    >
                      Next Week
                    </DropdownMenu.Item>
                    <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                    <div className="px-2.5 py-1.5">
                      <label className="field-label" htmlFor={`pick-${task.id}`}>
                        Pick date
                      </label>
                      <input
                        id={`pick-${task.id}`}
                        type="date"
                        className="input mt-1 min-h-9 text-12"
                        onChange={(event) => {
                          if (event.target.value) scheduleOn(event.target.value);
                        }}
                      />
                    </div>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="icon-btn h-10 w-10"
                    aria-label={`Move ${task.title} to a list`}
                    title="Move to list"
                  >
                    <ListPlus className="h-4 w-4" aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    sideOffset={4}
                    className="z-[60] min-w-48 rounded-md border border-hairline bg-canvas p-1 text-13 text-ink shadow-lg"
                  >
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => moveToList(null)}
                    >
                      Inbox (no list)
                    </DropdownMenu.Item>
                    {lists
                      .filter((candidate) => !candidate.isInbox)
                      .map((candidate) => (
                        <DropdownMenu.Item
                          key={candidate.id}
                          className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                          onSelect={() => moveToList(candidate.id)}
                        >
                          {listDisplayName(candidate)}
                        </DropdownMenu.Item>
                      ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              <button
                type="button"
                className="icon-btn h-10 w-10"
                aria-label={`Send ${task.title} to today’s scratchpad`}
                title="Send to today’s scratchpad"
                disabled={sendToScratchpad.isPending}
                aria-busy={sendToScratchpad.isPending}
                onClick={(event) => {
                  event.stopPropagation();
                  sendToToday();
                }}
              >
                <FileText className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                className="icon-btn h-11 w-11 shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100"
                aria-label={`Actions for ${task.title}`}
              >
                <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                className="z-[60] min-w-52 rounded-md border border-hairline bg-canvas p-1 text-13 text-ink shadow-lg"
              >
                <DropdownMenu.Item
                  onSelect={openDetails}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                >
                  <ChevronRight className="h-4 w-4 text-muted" aria-hidden="true" />
                  Open details
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={beginNoteEdit}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                >
                  <FileText className="h-4 w-4 text-muted" aria-hidden="true" />
                  {task.notes ? "Edit note" : "Add note"}
                </DropdownMenu.Item>
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection data-[state=open]:bg-selection">
                    <Clock3 className="h-4 w-4 text-muted" aria-hidden="true" />
                    Snooze
                    <ChevronRight className="ml-auto h-4 w-4 text-faint" aria-hidden="true" />
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent
                      sideOffset={4}
                      className="z-[60] min-w-48 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
                    >
                      {[
                        { label: "10 minutes", until: inMinutes(10) },
                        { label: "1 hour", until: inMinutes(60) },
                        { label: "Tomorrow, 9:00", until: tomorrowAtNine(new Date(), user?.timezone ?? undefined) },
                      ].map((option) => (
                        <DropdownMenu.Item
                          key={option.label}
                          className="min-h-11 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                          onSelect={() => snooze(task, option.until)}
                          disabled={snoozing}
                        >
                          <span>{option.label}</span>
                          <span className="mono ml-3 text-12 text-faint">
                            {snoozeLabel(option.until, user?.timezone ?? undefined)}
                          </span>
                        </DropdownMenu.Item>
                      ))}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
                {task.rrule ? (
                  <DropdownMenu.Item
                    onSelect={() => skip(task)}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                  >
                    <SkipForward className="h-4 w-4 text-muted" aria-hidden="true" />
                    Skip this occurrence
                  </DropdownMenu.Item>
                ) : null}
                {done ? (
                  <DropdownMenu.Item
                    onSelect={() => reopen(task)}
                    disabled={reopening}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    <Undo2 className="h-4 w-4 text-muted" aria-hidden="true" />
                    Mark incomplete
                  </DropdownMenu.Item>
                ) : (
                  <DropdownMenu.Item
                    onSelect={() => complete(task)}
                    disabled={completing}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    <Check className="h-4 w-4 text-muted" aria-hidden="true" />
                    Mark done
                  </DropdownMenu.Item>
                )}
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
        </div>
      </div>

      <DialogFrame
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${task.title}`}
        description="The task is soft-deleted on the server."
      >
        <div className="p-5 md:p-6">
          <h2 className="serif text-22">Delete this task?</h2>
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

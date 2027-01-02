import type { RefObject } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  FileText,
  ListPlus,
  MoreHorizontal,
  SkipForward,
  Trash2,
  Undo2,
} from "lucide-react";
import type { Task, TaskList } from "@/api";
import { addDays, dateKey, listDisplayName } from "@/lib/format";
import { inMinutes, snoozeLabel, tomorrowAtNine } from "@/lib/schedule";
import {
  useMenuCollisionPadding,
  useMenuSheetOpenGuard,
} from "@/lib/useMobileViewport";
import {
  MenuPickDateInput,
  handlePickDateCloseAutoFocus,
  type PickDateDismissalSource,
} from "./taskRowPickDate";

export type ScheduleOn = (
  date: string,
  options?: {
    returnFocus?: boolean;
    triggerRef?: { current: HTMLElement | null };
  },
) => void;

export type FlushPendingPick = (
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
) => void;

export function TriageToolbar({
  task,
  lists,
  scheduleOpen,
  setScheduleOpen,
  scheduleDismissSourceRef,
  scheduleTriggerRef,
  triagePickPendingRef,
  triagePickInputRef,
  today,
  baseDate,
  scheduleOn,
  deferFocusToTrigger,
  flushPendingPick,
  moveToList,
  sendToToday,
  sendToScratchpadPending,
}: {
  task: Task;
  lists: TaskList[];
  scheduleOpen: boolean;
  setScheduleOpen: (open: boolean) => void;
  scheduleDismissSourceRef: RefObject<PickDateDismissalSource | null>;
  scheduleTriggerRef: RefObject<HTMLButtonElement | null>;
  triagePickPendingRef: RefObject<string | null>;
  triagePickInputRef: RefObject<HTMLInputElement | null>;
  today: string;
  baseDate: Date;
  scheduleOn: ScheduleOn;
  deferFocusToTrigger: (triggerEl: HTMLElement | null) => void;
  flushPendingPick: FlushPendingPick;
  moveToList: (listId: string | null) => void;
  sendToToday: () => void;
  sendToScratchpadPending: boolean;
}) {
  const collisionPadding = useMenuCollisionPadding();
  const scheduleSheet = useMenuSheetOpenGuard();
  const moveSheet = useMenuSheetOpenGuard();
  return (
    <div className="touch-reveal-visible flex shrink-0 items-center opacity-100 transition-opacity focus-within:opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100 max-md:ml-auto">
      <DropdownMenu.Root
        open={scheduleOpen}
        onOpenChange={(open) => {
          if (open) scheduleDismissSourceRef.current = null;
          scheduleSheet.onOpenChange(open, setScheduleOpen);
        }}
      >
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            ref={scheduleTriggerRef}
            className="icon-btn h-10 w-10 max-md:h-11 max-md:w-11"
            data-schedule-trigger={task.id}
            aria-label={`Schedule ${task.title}`}
            title="Schedule"
            onPointerDown={scheduleSheet.onTriggerPointerDown}
          >
            <CalendarDays className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={4}
            collisionPadding={collisionPadding}
            {...scheduleSheet.openingProps}
            onEscapeKeyDown={() => {
              scheduleDismissSourceRef.current = "escape";
            }}
            onCloseAutoFocus={(event) =>
              handlePickDateCloseAutoFocus(
                scheduleDismissSourceRef,
                event,
              )
            }
            onInteractOutside={(event) =>
              flushPendingPick(
                triagePickPendingRef,
                event,
                "data-schedule-trigger",
                scheduleTriggerRef,
                scheduleDismissSourceRef,
              )
            }
            className="task-menu-sheet z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-44 overflow-y-auto rounded-md border border-hairline bg-canvas p-1.5 text-13 text-ink shadow-lg"
          >
            <DropdownMenu.Item
              className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
              onSelect={() => scheduleOn(today)}
            >
              Today
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
              onSelect={() => scheduleOn(dateKey(addDays(baseDate, 1)))}
            >
              Tomorrow
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
              onSelect={() => scheduleOn(dateKey(addDays(baseDate, 7)))}
            >
              Next Week
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
              onSelect={(event) => {
                // Keep the menu open and move keyboard focus
                // into the date input below: Radix traps
                // Tab/arrows among the presets, so without
                // this item the input is keyboard-unreachable.
                event.preventDefault();
                triagePickInputRef.current?.focus();
              }}
            >
              Pick a date…
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
            <div className="px-2.5 py-1.5">
              <label className="field-label" htmlFor={`pick-${task.id}`}>
                Pick date
              </label>
              <MenuPickDateInput
                id={`pick-${task.id}`}
                inputRef={triagePickInputRef}
                onCommit={(date, source) => {
                  scheduleDismissSourceRef.current = source;
                  scheduleOn(date, {
                    returnFocus: source !== "blur",
                    triggerRef: scheduleTriggerRef,
                  });
                }}
                onPendingChange={(value) => {
                  triagePickPendingRef.current = value;
                }}
                onDismiss={() => {
                  scheduleDismissSourceRef.current = "tab";
                  setScheduleOpen(false);
                  deferFocusToTrigger(scheduleTriggerRef.current);
                }}
              />
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>

      <DropdownMenu.Root
        onOpenChange={(open) => moveSheet.onOpenChange(open, () => undefined)}
      >
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="icon-btn h-10 w-10 max-md:h-11 max-md:w-11"
            aria-label={`Move ${task.title} to a list`}
            title="Move to list"
            onPointerDown={moveSheet.onTriggerPointerDown}
          >
            <ListPlus className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={4}
            collisionPadding={collisionPadding}
            {...moveSheet.openingProps}
            className="task-menu-sheet z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-48 overflow-y-auto rounded-md border border-hairline bg-canvas p-1.5 text-13 text-ink shadow-lg"
          >
            <DropdownMenu.Item
              className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
              onSelect={() => moveToList(null)}
            >
              Inbox (no list)
            </DropdownMenu.Item>
            {lists
              .filter((candidate) => !candidate.isInbox)
              .map((candidate) => (
                <DropdownMenu.Item
                  key={candidate.id}
                  className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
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
        className="icon-btn h-10 w-10 max-md:h-11 max-md:w-11"
        aria-label={`Send ${task.title} to today’s scratchpad`}
        title="Send to today’s scratchpad"
        disabled={sendToScratchpadPending}
        aria-busy={sendToScratchpadPending}
        onClick={(event) => {
          event.stopPropagation();
          sendToToday();
        }}
      >
        <FileText className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export function ActionsMenu({
  task,
  triage,
  done,
  actionsOpen,
  setActionsOpen,
  actionsDismissSourceRef,
  actionsTriggerRef,
  actionsPickPendingRef,
  actionsPickInputRef,
  today,
  baseDate,
  timezone,
  completing,
  reopening,
  snoozing,
  scheduleOn,
  deferFocusToTrigger,
  flushPendingPick,
  openDetails,
  beginNoteEdit,
  complete,
  reopen,
  snooze,
  skip,
  setConfirmDelete,
}: {
  task: Task;
  triage: boolean;
  done: boolean;
  actionsOpen: boolean;
  setActionsOpen: (open: boolean) => void;
  actionsDismissSourceRef: RefObject<PickDateDismissalSource | null>;
  actionsTriggerRef: RefObject<HTMLButtonElement | null>;
  actionsPickPendingRef: RefObject<string | null>;
  actionsPickInputRef: RefObject<HTMLInputElement | null>;
  today: string;
  baseDate: Date;
  timezone?: string;
  completing: boolean;
  reopening: boolean;
  snoozing: boolean;
  scheduleOn: ScheduleOn;
  deferFocusToTrigger: (triggerEl: HTMLElement | null) => void;
  flushPendingPick: FlushPendingPick;
  openDetails: () => void;
  beginNoteEdit: () => void;
  complete: (task: Task) => void;
  reopen: (task: Task) => void;
  snooze: (task: Task, until: Date) => void;
  skip: (task: Task) => void;
  setConfirmDelete: (open: boolean) => void;
}) {
  const collisionPadding = useMenuCollisionPadding();
  const actionsSheet = useMenuSheetOpenGuard();
  return (
    <DropdownMenu.Root
      open={actionsOpen}
      onOpenChange={(open) => {
        if (open) actionsDismissSourceRef.current = null;
        actionsSheet.onOpenChange(open, setActionsOpen);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          ref={actionsTriggerRef}
          className="icon-btn touch-reveal-action h-11 w-11 shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100"
          data-actions-trigger={task.id}
          aria-label={`Actions for ${task.title}`}
          onPointerDown={actionsSheet.onTriggerPointerDown}
        >
          <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          collisionPadding={collisionPadding}
          {...actionsSheet.openingProps}
          onEscapeKeyDown={() => {
            actionsDismissSourceRef.current = "escape";
          }}
          onCloseAutoFocus={(event) =>
            handlePickDateCloseAutoFocus(
              actionsDismissSourceRef,
              event,
            )
          }
          onInteractOutside={(event) =>
            flushPendingPick(
              actionsPickPendingRef,
              event,
              "data-actions-trigger",
              actionsTriggerRef,
              actionsDismissSourceRef,
            )
          }
          className="task-menu-sheet z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-52 overflow-y-auto rounded-md border border-hairline bg-canvas p-1.5 text-13 text-ink shadow-lg"
        >
          <DropdownMenu.Item
            onSelect={openDetails}
            className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
          >
            <ChevronRight className="h-4 w-4 text-muted" aria-hidden="true" />
            Open details
          </DropdownMenu.Item>
          <DropdownMenu.Item
            onSelect={beginNoteEdit}
            className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
          >
            <FileText className="h-4 w-4 text-muted" aria-hidden="true" />
            {task.notes ? "Edit note" : "Add note"}
          </DropdownMenu.Item>
          {/* Schedule lives here on non-triage rows (Today/List/
              Calendar) so recurring tasks — which always derive a
              sort day and never reach Inbox triage — can still be
              rescheduled with their RRULE preserved via
              `scheduleOn`. Triage rows already show the standalone
              Schedule dropdown above, so omit it here to avoid a
              duplicate/conflicting menu (`!triage || done` mirrors
              when that toolbar is not rendered).
              Flattened into this root menu (no submenu): a
              DropdownMenu.Sub opened off-screen at phone widths,
              so the Today/Tomorrow/Next Week items and the Pick
              date input are plain root-menu entries here instead,
              after Add/Edit note and before Snooze. `scheduleOn`
              still closes this controlled menu via `actionsOpen`. */}
          {!triage || done ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
              <DropdownMenu.Label className="flex items-center gap-2 px-2.5 pt-1.5 pb-1 text-12 font-medium text-muted">
                <CalendarDays className="h-4 w-4 text-muted" aria-hidden="true" />
                Schedule
              </DropdownMenu.Label>
              <DropdownMenu.Item
                className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
                onSelect={() => scheduleOn(today)}
              >
                Today
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
                onSelect={() => scheduleOn(dateKey(addDays(baseDate, 1)))}
              >
                Tomorrow
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
                onSelect={() => scheduleOn(dateKey(addDays(baseDate, 7)))}
              >
                Next Week
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
                onSelect={(event) => {
                  // Keep the menu open and move keyboard focus
                  // into the date input below (see the triage
                  // Schedule menu for why).
                  event.preventDefault();
                  actionsPickInputRef.current?.focus();
                }}
              >
                Pick a date…
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
              <div className="px-2.5 py-1.5">
                <label
                  className="field-label"
                  htmlFor={`pick-actions-${task.id}`}
                >
                  Pick date
                </label>
                <MenuPickDateInput
                  id={`pick-actions-${task.id}`}
                  inputRef={actionsPickInputRef}
                  onCommit={(date, source) => {
                    actionsDismissSourceRef.current = source;
                    scheduleOn(date, {
                      returnFocus: source !== "blur",
                      triggerRef: actionsTriggerRef,
                    });
                  }}
                  onPendingChange={(value) => {
                    actionsPickPendingRef.current = value;
                  }}
                  onDismiss={() => {
                    actionsDismissSourceRef.current = "tab";
                    setActionsOpen(false);
                    deferFocusToTrigger(actionsTriggerRef.current);
                  }}
                />
              </div>
            </>
          ) : null}
          {/* Snooze flattened into this root menu (no submenu): a
              DropdownMenu.Sub opened off-screen at phone widths,
              so the 10 minutes / 1 hour / Tomorrow 9:00 items are
              plain root-menu entries here instead, after the
              Schedule section (or after Add/Edit note on triage
              rows, which omit that section). `snooze` still closes
              this controlled menu via Radix item select. */}
          <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
          <DropdownMenu.Label className="flex items-center gap-2 px-2.5 pt-1.5 pb-1 text-12 font-medium text-muted">
            <Clock3 className="h-4 w-4 text-muted" aria-hidden="true" />
            Snooze
          </DropdownMenu.Label>
          {[
            { label: "10 minutes", until: inMinutes(10) },
            { label: "1 hour", until: inMinutes(60) },
            { label: "Tomorrow, 9:00", until: tomorrowAtNine(new Date(), timezone) },
          ].map((option) => (
            <DropdownMenu.Item
              key={option.label}
              className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
              onSelect={() => snooze(task, option.until)}
              disabled={snoozing}
            >
              <span>{option.label}</span>
              <span className="mono ml-3 text-12 text-faint">
                {snoozeLabel(option.until, timezone)}
              </span>
            </DropdownMenu.Item>
          ))}
          {task.rrule ? (
            <DropdownMenu.Item
              onSelect={() => skip(task)}
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
            >
              <SkipForward className="h-4 w-4 text-muted" aria-hidden="true" />
              Skip this occurrence
            </DropdownMenu.Item>
          ) : null}
          {done ? (
            <DropdownMenu.Item
              onSelect={() => reopen(task)}
              disabled={reopening}
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
            >
              <Undo2 className="h-4 w-4 text-muted" aria-hidden="true" />
              Mark incomplete
            </DropdownMenu.Item>
          ) : (
            <DropdownMenu.Item
              onSelect={() => complete(task)}
              disabled={completing}
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
            >
              <Check className="h-4 w-4 text-muted" aria-hidden="true" />
              Mark done
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
          <DropdownMenu.Item
            onSelect={() => setConfirmDelete(true)}
            className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 text-danger outline-none data-[highlighted]:bg-danger-soft"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            Delete
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

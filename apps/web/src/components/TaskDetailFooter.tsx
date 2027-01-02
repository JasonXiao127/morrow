import type { Dispatch, SetStateAction } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowLeft,
  CalendarClock,
  Check,
  Clock3,
  MoreHorizontal,
  Pencil,
  Repeat2,
  Trash2,
  Undo2,
} from "lucide-react";
import type { Task } from "@/api";
import { inMinutes, snoozeLabel, tomorrowAtNine } from "@/lib/schedule";
import {
  useMenuCollisionPadding,
  useMenuSheetOpenGuard,
} from "@/lib/useMobileViewport";
import type { TaskEditField } from "./TaskDetailEditForm";

export function TaskDetailFooter({
  task,
  variant,
  done,
  editing,
  updateTaskPending,
  completing,
  reopening,
  snoozing,
  accountTimezone,
  cancelEdit,
  save,
  complete,
  reopen,
  snooze,
  openFullPage,
  beginEdit,
  setConfirmDelete,
}: {
  task: Task;
  variant: "inspector" | "page";
  done: boolean;
  editing: boolean;
  updateTaskPending: boolean;
  completing: boolean;
  reopening: boolean;
  snoozing: boolean;
  accountTimezone: string;
  cancelEdit: () => void;
  save: () => Promise<void>;
  complete: (task: Task) => void;
  reopen: (task: Task) => void;
  snooze: (task: Task, until: Date) => void;
  openFullPage: () => void;
  beginEdit: (field?: TaskEditField) => void;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
}) {
  const collisionPadding = useMenuCollisionPadding();
  const snoozeSheet = useMenuSheetOpenGuard();
  const actionsSheet = useMenuSheetOpenGuard();
  return (
    <div className="safe-bottom flex shrink-0 flex-nowrap items-center gap-2 overflow-x-auto border-t border-hairline bg-canvas/95 px-4 py-3 backdrop-blur-sm md:justify-end">
      {editing ? (
        <>
          <button
            type="button"
            className="btn btn-secondary flex-1 whitespace-nowrap md:min-w-[110px] md:flex-none"
            onClick={cancelEdit}
            disabled={updateTaskPending}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary flex-1 whitespace-nowrap md:min-w-[150px] md:flex-none"
            onClick={() => void save()}
            disabled={updateTaskPending}
            aria-busy={updateTaskPending}
          >
            {updateTaskPending ? "Saving…" : "Save changes"}
          </button>
        </>
      ) : (
        <>
      <button
        type="button"
        className="btn btn-primary flex-1 whitespace-nowrap md:min-w-[160px] md:flex-none"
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

      <DropdownMenu.Root
        onOpenChange={(open) => snoozeSheet.onOpenChange(open, () => undefined)}
      >
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="btn btn-secondary shrink-0 whitespace-nowrap"
            disabled={done || snoozing}
            aria-label="Snooze task"
            aria-busy={snoozing}
            onPointerDown={snoozeSheet.onTriggerPointerDown}
          >
            <Clock3 className="h-4 w-4" aria-hidden="true" />
            Snooze
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            sideOffset={6}
            align="end"
            collisionPadding={collisionPadding}
            {...snoozeSheet.openingProps}
            className="task-menu-sheet z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto min-w-52 rounded-md border border-hairline bg-canvas p-1.5 text-13 shadow-lg"
          >
            {[
              { label: "10 minutes", until: inMinutes(10) },
              { label: "1 hour", until: inMinutes(60) },
              { label: "Tomorrow, 9:00", until: tomorrowAtNine(new Date(), accountTimezone) },
            ].map((option) => (
              <DropdownMenu.Item
                key={option.label}
                className="min-h-10 cursor-pointer rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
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

      <DropdownMenu.Root
        onOpenChange={(open) => actionsSheet.onOpenChange(open, () => undefined)}
      >
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="icon-btn border border-hairline-strong"
            aria-label="More task actions"
            onPointerDown={actionsSheet.onTriggerPointerDown}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            sideOffset={6}
            align="end"
            collisionPadding={collisionPadding}
            {...actionsSheet.openingProps}
            className="task-menu-sheet z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto min-w-52 rounded-md border border-hairline bg-canvas p-1.5 text-13 shadow-lg"
          >
            {variant === "inspector" ? (
              <DropdownMenu.Item
                onSelect={openFullPage}
                className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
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
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
            >
              <Pencil className="h-4 w-4 text-muted" aria-hidden="true" />
              Edit
            </DropdownMenu.Item>
            <DropdownMenu.Item
              onSelect={() => beginEdit("date")}
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
            >
              <CalendarClock className="h-4 w-4 text-muted" aria-hidden="true" />
              Change date
              <kbd className="kbd ml-auto">D</kbd>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              onSelect={() => beginEdit("repeat")}
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection"
            >
              <Repeat2 className="h-4 w-4 text-muted" aria-hidden="true" />
              Change repeat
              <kbd className="kbd ml-auto">R</kbd>
            </DropdownMenu.Item>
            {done ? (
              <DropdownMenu.Item
                onSelect={() => reopen(task)}
                disabled={reopening}
                className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
              >
                <Undo2 className="h-4 w-4 text-muted" aria-hidden="true" />
                Mark incomplete
              </DropdownMenu.Item>
            ) : null}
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
        </>
      )}
    </div>
  );
}

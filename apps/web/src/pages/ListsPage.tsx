import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CheckSquare, List, Pin, Plus, Users } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { NewListDialog } from "@/components/NewListDialog";
import { PageHeader } from "@/components/PageHeader";
import { TaskListSkeleton } from "@/components/TaskListStates";
import { useShell } from "@/components/shell-context";
import type { TaskList } from "@/api";
import {
  isOpenTaskForDisplay,
  listColorSlug,
  listDisplayName,
  plural,
  sortTasks,
} from "@/lib/format";
import { useAppData, useUpdateList } from "@/lib/queries";
import { cn } from "@/lib/utils";

function ListCard({
  list,
  tasks,
  zone,
}: {
  list: TaskList;
  tasks: ReturnType<typeof useAppData>["tasks"];
  zone?: string;
}) {
  const updateList = useUpdateList();
  const open = tasks
    .filter(
      (task) => task.listId === list.id && isOpenTaskForDisplay(task, zone),
    )
    .sort(sortTasks);
  const preview = open.slice(0, 3);
  const checklist = list.mode === "checklist";

  return (
    <div
      data-list-color={listColorSlug(list.color)}
      className="index-card group flex min-h-[164px] flex-col p-3.5"
    >
      <div className="flex items-start gap-2">
        <span className="list-dot mt-2.5" aria-hidden="true" />
        <Link
          to="/lists/$listId"
          params={{ listId: list.id }}
          className="min-w-0 flex-1"
          aria-label={`${listDisplayName(list)}, ${open.length} open ${plural(open.length, "task")}`}
        >
          <h2 className="serif truncate text-22 text-ink">
            {listDisplayName(list)}
          </h2>
          <p className="mt-0.5 text-12 text-muted">
            {open.length} open {plural(open.length, "task")}
          </p>
        </Link>
        <button
          type="button"
          className="icon-btn h-8 w-8 shrink-0"
          aria-label={list.pinned ? `Unpin ${listDisplayName(list)}` : `Pin ${listDisplayName(list)}`}
          title={list.pinned ? "Unpin from rail" : "Pin to rail"}
          onClick={() =>
            updateList.mutate({
              list,
              patch: { pinned: !list.pinned },
            })
          }
        >
          {list.pinned ? (
            <Pin
              className="h-3.5 w-3.5 fill-accent/20 text-accent"
              aria-hidden="true"
            />
          ) : (
            <Pin className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {checklist || list.shared ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {checklist ? (
            <span className="inline-flex w-fit items-center gap-1 rounded-full border border-hairline bg-canvas px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">
              <CheckSquare className="h-3 w-3" aria-hidden="true" />
              checklist
            </span>
          ) : null}
          {list.shared ? (
            <span className="inline-flex w-fit items-center gap-1 rounded-full border border-hairline bg-canvas px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">
              <Users className="h-3 w-3" aria-hidden="true" />
              Shared
            </span>
          ) : null}
        </div>
      ) : null}

      <ul className="mt-2.5 min-h-0 flex-1 space-y-0.5">
        {preview.length === 0 ? (
          <li className="text-[11px] text-faint">Nothing open.</li>
        ) : (
          preview.map((task) => (
            <li key={task.id} className="flex items-center gap-1.5 text-12">
              {checklist ? (
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-[3px] border border-check-border bg-canvas"
                  aria-hidden="true"
                />
              ) : (
                <span className="list-dot" aria-hidden="true" />
              )}
              <span className="truncate text-ink-soft">{task.title}</span>
            </li>
          ))
        )}
      </ul>

      <Link
        to="/lists/$listId"
        params={{ listId: list.id }}
        className="mt-auto inline-flex items-center gap-1 border-t border-hairline/70 pt-3 text-[11px] text-faint transition-colors group-hover:text-accent"
        tabIndex={-1}
        aria-hidden="true"
      >
        Open list
        <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
      </Link>
    </div>
  );
}

export function ListsPage() {
  const { lists, tasks, user, query } = useAppData();
  const { openCapture } = useShell();
  const [newListOpen, setNewListOpen] = useState(false);

  return (
    <div className="mx-auto w-full max-w-[980px] px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        eyebrow={<span className="label-caps">Lists</span>}
        title="Lists"
        description="Group related tasks or keep reusable checklists."
        actions={
          <>
            {lists.length > 0 ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setNewListOpen(true)}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                New list
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              aria-label="Add reminder"
              onClick={() => openCapture()}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add
            </button>
          </>
        }
      />

      {query.isPending ? (
        <TaskListSkeleton rows={4} />
      ) : lists.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            icon={<List className="h-5 w-5" aria-hidden="true" />}
            title="No lists yet."
            description="Lists are optional. Inbox and Today work without them; a list just gives related reminders a name."
            action={
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setNewListOpen(true)}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Make the first list
              </button>
            }
          />
        </div>
      ) : (
        <div
          className={cn(
            "mt-7 grid gap-3 sm:grid-cols-2 min-[1180px]:grid-cols-3",
          )}
        >
          {lists.map((list) => (
            <ListCard
              key={list.id}
              list={list}
              tasks={tasks}
              zone={user?.timezone ?? undefined}
            />
          ))}
        </div>
      )}

      <NewListDialog open={newListOpen} onOpenChange={setNewListOpen} />
    </div>
  );
}

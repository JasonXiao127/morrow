import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Check, Pin, PinOff, Plus } from "lucide-react";
import type { TaskList } from "@/api";
import {
  isOpenTask,
  listColorSlug,
  listDisplayName,
  sortTasks,
} from "@/lib/format";
import {
  useAppData,
  useCreateTask,
  useTaskActions,
  useUpdateList,
} from "@/lib/queries";
import { uuidv7 } from "@/lib/utils";

function PinnedList({
  list,
  onUnpin,
}: {
  list: TaskList;
  onUnpin: () => void;
}) {
  const { tasks } = useAppData();
  const { complete } = useTaskActions();
  const createTask = useCreateTask();
  const [title, setTitle] = useState("");
  const open = tasks
    .filter((task) => task.listId === list.id && isOpenTask(task))
    .sort(sortTasks)
    .slice(0, 3);

  const add = async () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      await createTask.mutateAsync({
        id: uuidv7(),
        title: trimmed,
        listId: list.id,
      });
      setTitle("");
    } catch {
      // useCreateTask already surfaces the toast; keep the draft in place so
      // the user can retry without retyping.
    }
  };

  return (
    <section
      className="rounded-md border border-hairline bg-canvas/70 p-2.5"
      data-list-color={listColorSlug(list.color)}
      aria-label={`Pinned list ${listDisplayName(list)}`}
    >
      <div className="flex items-center gap-2">
        <span className="list-dot h-2.5 w-2.5" aria-hidden="true" />
        <Link
          to="/lists/$listId"
          params={{ listId: list.id }}
          className="min-w-0 flex-1 truncate text-12 font-semibold text-ink-soft hover:text-ink"
        >
          {listDisplayName(list)}
        </Link>
        <button
          type="button"
          className="icon-btn h-8 w-8"
          onClick={onUnpin}
          aria-label={`Unpin ${listDisplayName(list)}`}
          title="Unpin from rail"
        >
          <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {open.length > 0 ? (
        <ul className="mt-1.5 space-y-0.5">
          {open.map((task) => (
            <li key={task.id} className="flex items-center gap-1">
              <button
                type="button"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-selection hover:text-success"
                aria-label={`Complete ${task.title}`}
                onClick={() => complete(task)}
              >
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span className="min-w-0 flex-1 truncate text-12 text-ink-soft">
                {task.title}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-[11px] text-faint">Nothing open.</p>
      )}

      <form
        className="mt-1.5 flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <Plus className="ml-1 h-3.5 w-3.5 text-faint" aria-hidden="true" />
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Quick add…"
          aria-label={`Add to ${listDisplayName(list)}`}
          className="min-h-8 min-w-0 flex-1 bg-transparent text-12 text-ink outline-none placeholder:text-faint"
        />
        {title.trim() ? (
          <button
            type="submit"
            className="btn btn-ghost min-h-8 px-2 text-[11px]"
            disabled={createTask.isPending}
          >
            Add
          </button>
        ) : null}
      </form>
    </section>
  );
}

export function PinnedListWidget() {
  const { lists } = useAppData();
  const updateList = useUpdateList();
  const pinned = lists.filter((list) => list.pinned && !list.isInbox);

  if (pinned.length === 0) {
    return (
      <section className="px-1" aria-label="Pinned lists">
        <div className="flex items-center gap-1.5 px-1">
          <Pin className="h-3.5 w-3.5 text-faint" aria-hidden="true" />
          <span className="label-caps">Pinned lists</span>
        </div>
        <p className="mt-1 px-1 text-[11px] leading-relaxed text-faint">
          Pin a list from its menu to keep it one click away here.
        </p>
      </section>
    );
  }

  return (
    <section className="space-y-1.5 px-1" aria-label="Pinned lists">
      <div className="flex items-center gap-1.5 px-1">
        <Pin className="h-3.5 w-3.5 text-faint" aria-hidden="true" />
        <span className="label-caps">Pinned lists</span>
      </div>
      {pinned.map((list) => (
        <PinnedList
          key={list.id}
          list={list}
          onUnpin={() =>
            updateList.mutate({ list, patch: { pinned: false } })
          }
        />
      ))}
    </section>
  );
}

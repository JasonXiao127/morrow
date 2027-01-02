import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowLeft,
  Check,
  List as ListIcon,
  ListChecks,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Share2,
  Trash2,
  Undo2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { apiErrorMessage, authApi, listApi, type Task } from "@/api";
import { DialogFrame } from "@/components/DialogFrame";
import { EmptyState } from "@/components/EmptyState";
import { InlineQuickAdd } from "@/components/InlineQuickAdd";
import { ListColorPicker } from "@/components/ListColorPicker";
import { ListHeaderNote } from "@/components/ListHeaderNote";
import { PageHeader } from "@/components/PageHeader";
import { CompletedGroup, TaskGroup } from "@/components/TaskGroup";
import { LoadMoreButton, TaskListError, TaskListSkeleton } from "@/components/TaskListStates";
import { useShell } from "@/components/shell-context";
import {
  isCompletedOccurrenceToday,
  isCompletedRecurringOccurrence,
  isDoneTask,
  isOpenTaskForDisplay,
  listColorSlug,
  listDisplayName,
  plural,
  sortTasks,
} from "@/lib/format";
import {
  useAppData,
  useClearCheckedList,
  useDeleteList,
  useTaskActions,
  useTaskListData,
  useUpdateList,
} from "@/lib/queries";

export function ListPage() {
  const { listId } = useParams({ from: "/_app/lists/$listId" });
  const navigate = useNavigate();
  const { lists, tasks: bootstrapTasks, user, query: bootstrapQuery } =
    useAppData();
  const view = useTaskListData({ listId, includeDone: true });
  const { openCapture, selectTask } = useShell();
  const updateList = useUpdateList();
  const deleteList = useDeleteList();
  const clearChecked = useClearCheckedList();
  const { complete, reopen } = useTaskActions();
  const titleRef = useRef<HTMLSpanElement>(null);

  const list = lists.find((candidate) => candidate.id === listId);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [name, setName] = useState("");
  const [color, setColor] = useState("persimmon");
  const [formError, setFormError] = useState<string | null>(null);
  const [members, setMembers] = useState<
    Array<{ id: string; username: string; timezone: string; role: string }>
  >([]);
  const [shareUsername, setShareUsername] = useState("");
  const [sharePassword, setSharePassword] = useState("");
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);

  const resolvedListId = list?.id;
  useEffect(() => {
    if (!renameOpen || !list) return;
    // Reinitialize only when the dialog opens or the route switches lists;
    // a background prop refresh must not wipe the in-progress form.
    setName(listDisplayName(list));
    setColor(listColorSlug(list.color));
    setFormError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameOpen, resolvedListId]);

  useEffect(() => {
    if (!shareOpen || !resolvedListId) return;
    let ignore = false;
    setShareError(null);
    setShareUsername("");
    setSharePassword("");
    void listApi
      .members(resolvedListId)
      .then((rows) => {
        if (!ignore) setMembers(rows);
      })
      .catch((error) => {
        if (!ignore) setShareError(apiErrorMessage(error));
      });
    return () => {
      ignore = true;
    };
  }, [shareOpen, resolvedListId]);

  const addMember = async () => {
    if (!list || !shareUsername.trim()) return;
    setShareError(null);
    setShareBusy(true);
    try {
      if (!sharePassword) {
        setShareError("Confirm your password to share this list.");
        return;
      }
      await authApi.stepUp(sharePassword);
      await listApi.share(list.id, shareUsername.trim().toLowerCase());
      setMembers(await listApi.members(list.id));
      setShareUsername("");
      toast.success("List shared.");
    } catch (error) {
      setShareError(apiErrorMessage(error));
    } finally {
      setShareBusy(false);
    }
  };

  const removeMember = async (userId: string) => {
    if (!list) return;
    setShareError(null);
    setShareBusy(true);
    try {
      if (!sharePassword) {
        setShareError("Confirm your password to change access.");
        return;
      }
      await authApi.stepUp(sharePassword);
      await listApi.unshare(list.id, userId);
      setMembers(await listApi.members(list.id));
      toast.success("Access removed.");
    } catch (error) {
      setShareError(apiErrorMessage(error));
    } finally {
      setShareBusy(false);
    }
  };

  if (!list) {
    if (bootstrapQuery.isPending) {
      return (
        <div className="mx-auto w-full max-w-3xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
          <TaskListSkeleton rows={3} />
        </div>
      );
    }
    return (
      <div className="mx-auto w-full max-w-3xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
        <PageHeader
          eyebrow="List"
          title="List not found"
          description="It may have been deleted on another device."
          actions={
            <Link to="/lists" className="btn btn-secondary">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              All lists
            </Link>
          }
        />
        <div className="mt-8">
          <EmptyState
            icon={<ListIcon className="h-5 w-5" aria-hidden="true" />}
            title="List not found."
            description={
              <>
                Recently deleted keeps a copy for 30 days. Restore it from
                the{" "}
                <Link
                  to="/trash"
                  className="underline underline-offset-2 hover:text-ink"
                >
                  trash
                </Link>
                .
              </>
            }
          />
        </div>
      </div>
    );
  }

  const zone = user?.timezone ?? undefined;
  const open = view.tasks
    .filter((task) => isOpenTaskForDisplay(task, zone))
    .sort(sortTasks);
  const done = new Map<string, (typeof bootstrapTasks)[number]>();
  const isCompletedRoutine = (
    task: (typeof bootstrapTasks)[number],
  ): boolean =>
    Boolean(task.rrule) &&
    (isCompletedOccurrenceToday(task, zone) ||
      isCompletedRecurringOccurrence(task, zone));
  for (const task of view.tasks) {
    if (isDoneTask(task) || isCompletedRoutine(task)) {
      done.set(task.id, task);
    }
  }
  for (const task of bootstrapTasks) {
    if (
      task.listId !== list.id ||
      (!isDoneTask(task) && !isCompletedRoutine(task))
    ) {
      continue;
    }
    done.set(task.id, task);
  }
  const completed = Array.from(done.values()).sort((a, b) =>
    (b.completedAt ?? "").localeCompare(a.completedAt ?? ""),
  );

  const saveName = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError("A list needs a name.");
      return;
    }
    setFormError(null);
    try {
      await updateList.mutateAsync({
        list,
        patch: { name: trimmed, color: color || null },
      });
      setRenameOpen(false);
    } catch (error) {
      setFormError(apiErrorMessage(error));
    }
  };

  return (
    <div
      className="mx-auto w-full max-w-3xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8"
      data-list-color={listColorSlug(list.color)}
    >
      <PageHeader
        eyebrow={
          <Link
            to="/lists"
            className="label-caps inline-flex min-h-11 items-center gap-1.5 hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            All lists
          </Link>
        }
        title={
          <span
            ref={titleRef}
            tabIndex={-1}
            data-list-focus-target
            className="flex flex-wrap items-center gap-2.5"
          >
            <span className="list-dot h-3 w-3" aria-hidden="true" />
            {listDisplayName(list)}
            {list.shared ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-surface px-2 py-0.5 text-12 font-medium text-muted">
                <Users className="h-3 w-3" aria-hidden="true" />
                Shared
              </span>
            ) : null}
          </span>
        }
        description={`${open.length} open ${plural(open.length, "task")}.`}
        actions={
          <>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className="icon-btn border border-hairline-strong"
                  aria-label={`Actions for ${listDisplayName(list)}`}
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  className="z-[60] min-w-52 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
                >
                  {!list.shared ? (
                    <DropdownMenu.Item
                      onSelect={() => setRenameOpen(true)}
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                    >
                      <Pencil className="h-4 w-4 text-muted" aria-hidden="true" />
                      Rename list
                    </DropdownMenu.Item>
                  ) : null}
                  {!list.shared ? (
                    <DropdownMenu.Item
                      onSelect={() =>
                        updateList.mutate({
                          list,
                          patch: {
                            mode:
                              list.mode === "checklist" ? "tasks" : "checklist",
                          },
                        })
                      }
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                    >
                      <ListChecks className="h-4 w-4 text-muted" aria-hidden="true" />
                      {list.mode === "checklist"
                        ? "Switch to task list"
                        : "Switch to checklist"}
                    </DropdownMenu.Item>
                  ) : null}
                  <DropdownMenu.Item
                    onSelect={() =>
                      updateList.mutate({
                        list,
                        patch: { pinned: !list.pinned },
                      })
                    }
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                  >
                    {list.pinned ? (
                      <PinOff className="h-4 w-4 text-muted" aria-hidden="true" />
                    ) : (
                      <Pin className="h-4 w-4 text-muted" aria-hidden="true" />
                    )}
                    {list.pinned ? "Unpin from rail" : "Pin to rail"}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => setShareOpen(true)}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                  >
                    <Share2 className="h-4 w-4 text-muted" aria-hidden="true" />
                    {list.shared ? "Members" : "Share list"}
                  </DropdownMenu.Item>
                  {!list.shared ? (
                    <>
                      <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                      <DropdownMenu.Item
                        onSelect={() => setDeleteOpen(true)}
                        className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-danger outline-none data-[highlighted]:bg-danger-soft"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        Delete list
                      </DropdownMenu.Item>
                    </>
                  ) : null}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </>
        }
      >
        {list.mode === "checklist" && completed.length > 0 ? (
          <div className="mt-2 flex">
            <button
              type="button"
              className="btn btn-ghost min-h-11 px-2 text-12"
              disabled={clearChecked.isPending}
              aria-busy={clearChecked.isPending}
              onClick={() => {
                // Clearing unmounts this button as soon as the optimistic
                // update lands, which would drop focus to <body>. Move
                // focus to the list title first (tabIndex -1) so keyboard
                // users land somewhere stable.
                titleRef.current?.focus();
                clearChecked.mutate(list);
              }}
            >
              {clearChecked.isPending
                ? "Clearing…"
                : `Clear checked (${completed.length})`}
            </button>
          </div>
        ) : null}
      </PageHeader>

      <ListHeaderNote list={list} openCount={open.length} />

      <div className="mt-4">
        <InlineQuickAdd
          listId={list.id}
          defaultDate={null}
          showListChip={false}
          autoFocusKey
          placeholder={
            list.mode === "checklist"
              ? "Add an item — press Enter for the next…"
              : "Add to this list…"
          }
        />
      </div>

      {view.isPending ? (
        <div className="mt-5">
          <TaskListSkeleton rows={4} />
        </div>
      ) : view.isError && view.tasks.length === 0 ? (
        <div className="mt-5">
          <TaskListError
            error={view.error}
            onRetry={view.refetch}
            isRetrying={view.isFetching}
          />
        </div>
      ) : list.mode === "checklist" ? (
        <div className="mt-5">
          {open.length === 0 && completed.length === 0 ? (
            <p className="rounded-md border border-dashed border-hairline-strong px-3 py-6 text-center text-12 text-muted">
              Nothing here yet. Type above and press Enter; the input stays
              ready for the next item.
            </p>
          ) : null}
          <ul className="divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-surface/60">
            {open.map((task: Task) => (
              <li
                key={task.id}
                className="checklist-row flex min-h-11 items-center gap-2 px-2"
              >
                <button
                  type="button"
                  className="task-check touch-icon-44 shrink-0"
                  data-mode="checklist"
                  aria-label={`Check ${task.title}`}
                  onClick={() => complete(task)}
                >
                  <span className="text-transparent transition-colors hover:text-accent">
                    <Check className="h-4 w-4" aria-hidden="true" />
                  </span>
                </button>
                <button
                  type="button"
                  className="touch-min-44 min-w-0 flex-1 truncate py-2 text-left text-13 text-ink-soft hover:text-ink"
                  onClick={() => selectTask(task.id)}
                >
                  {task.title}
                </button>
              </li>
            ))}
          </ul>

          {completed.length > 0 ? (
            <details className="mt-3 rounded-md border border-hairline bg-canvas">
              <summary className="touch-min-44 cursor-pointer px-3 py-2.5 text-12 font-semibold text-muted">
                Checked ({completed.length})
              </summary>
              <ul className="divide-y divide-hairline border-t border-hairline">
                {completed.map((task: Task) => (
                  <li key={task.id} className="flex items-center gap-2 px-3 py-2">
                    <button
                      type="button"
                      className="icon-btn h-11 w-11 shrink-0 text-faint hover:text-success"
                      aria-label={`Mark incomplete: ${task.title}`}
                      onClick={() => reopen(task)}
                    >
                      <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <Link
                      to="/tasks/$taskId"
                      params={{ taskId: task.id }}
                      className="min-w-0 flex-1 truncate text-12 text-faint line-through hover:text-ink"
                    >
                      {task.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : open.length === 0 && completed.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            icon={<ListIcon className="h-5 w-5" aria-hidden="true" />}
            title="This list is quiet."
            description="Add the first reminder, or leave it empty until it earns its place."
            action={
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => openCapture(list.id)}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Add to this list
              </button>
            }
          />
        </div>
      ) : (
        <div className="mt-7">
          <TaskGroup title="Open" tasks={open} lists={lists} />
          <CompletedGroup tasks={completed} lists={lists} />
          <LoadMoreButton
            hasNextPage={view.hasNextPage}
            isFetching={view.isFetchingNextPage}
            onClick={view.fetchNextPage}
          />
        </div>
      )}

      <DialogFrame
        open={renameOpen}
        onOpenChange={setRenameOpen}
        title="Rename list"
        description="Give related reminders a clearer name."
      >
        <form
          className="p-5 md:p-6"
          onSubmit={(event) => {
            event.preventDefault();
            void saveName();
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <h2 className="serif text-22">Rename list</h2>
            <button
              type="button"
              className="icon-btn touch-icon-44 -mr-2 -mt-2 shrink-0"
              aria-label="Close"
              onClick={() => setRenameOpen(false)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-1 text-13 text-muted">
            Tasks stay where they are; only the name changes.
          </p>
          <div className="mt-4">
            <label htmlFor="list-rename" className="field-label">
              Name
            </label>
            <input
              id="list-rename"
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
              maxLength={200}
            />
          </div>
          <ListColorPicker value={color} onChange={setColor} className="mt-3" />
          {formError ? (
            <p role="alert" className="mt-3 text-13 text-danger">
              {formError}
            </p>
          ) : null}
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setRenameOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={updateList.isPending}
              aria-busy={updateList.isPending}
            >
              {updateList.isPending ? "Saving…" : "Save name"}
            </button>
          </div>
        </form>
      </DialogFrame>

      <DialogFrame
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete ${listDisplayName(list)}`}
        description="The list is soft-deleted; its tasks stay."
      >
        <div className="p-5 md:p-6">
          <div className="flex items-start justify-between gap-3">
            <h2 className="serif text-22">Delete this list?</h2>
            <button
              type="button"
              className="icon-btn touch-icon-44 -mr-2 -mt-2 shrink-0"
              aria-label="Close"
              onClick={() => setDeleteOpen(false)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-2 text-13 leading-relaxed text-muted">
            The list is removed, but its tasks are kept. Tasks without a list
            still appear in Inbox and Today. Restore the list from Recently
            deleted within 30 days.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setDeleteOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleteList.isPending}
              aria-busy={deleteList.isPending}
              onClick={() => {
                deleteList.mutate(list, {
                  onSuccess: () => {
                    setDeleteOpen(false);
                    void navigate({ to: "/lists" });
                  },
                  onError: (error) => toast.error(apiErrorMessage(error)),
                });
              }}
            >
              {deleteList.isPending ? "Deleting…" : "Delete list"}
            </button>
          </div>
        </div>
      </DialogFrame>

      <DialogFrame
        open={shareOpen}
        onOpenChange={setShareOpen}
        title={`Share ${listDisplayName(list)}`}
        description="People can see and edit tasks in this list. Their own lists stay private."
      >
        <div className="p-5 md:p-6">
          <div className="flex items-start justify-between gap-3">
            <h2 className="serif text-22">List access</h2>
            <button
              type="button"
              className="icon-btn touch-icon-44 -mr-2 -mt-2 shrink-0"
              aria-label="Close"
              onClick={() => setShareOpen(false)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-1 text-13 text-muted">
            {list.shared
              ? "You are a member of this shared list. Only the owner can change access."
              : "Add another account by username. They can edit tasks in this list."}
          </p>

          <ul className="mt-4 divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-canvas">
            {members.map((member) => (
              <li key={member.id} className="flex min-h-11 items-center gap-2 px-3 py-2">
                <span className="flex h-7 w-7 items-center justify-center rounded-full border border-hairline bg-surface text-12 font-semibold text-accent">
                  {member.username.slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-13 text-ink-soft">{member.username}</p>
                  <p className="text-12 text-faint">{member.role}</p>
                </div>
                {!list.shared && member.role !== "owner" ? (
                  <button
                    type="button"
                    className="btn btn-ghost min-h-11 px-2 text-12 text-danger"
                    onClick={() => void removeMember(member.id)}
                    disabled={shareBusy}
                  >
                    Remove
                  </button>
                ) : null}
              </li>
            ))}
          </ul>

          {!list.shared ? (
            <form
              className="mt-4 grid gap-3 sm:grid-cols-2"
              onSubmit={(event) => {
                event.preventDefault();
                void addMember();
              }}
            >
              <label className="grid gap-1.5">
                <span className="field-label">Username</span>
                <input
                  className="input"
                  value={shareUsername}
                  onChange={(event) => setShareUsername(event.target.value)}
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </label>
              <label className="grid gap-1.5">
                <span className="field-label">Your password (step-up)</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={sharePassword}
                  onChange={(event) => setSharePassword(event.target.value)}
                  aria-invalid={shareError ? true : undefined}
                  aria-describedby={shareError ? "list-share-error" : undefined}
                />
              </label>
              <div className="flex justify-end sm:col-span-2">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={shareBusy || !shareUsername.trim() || !sharePassword}
                >
                  <Share2 className="h-4 w-4" aria-hidden="true" />
                  {shareBusy ? "Saving…" : "Share"}
                </button>
              </div>
            </form>
          ) : null}

          {shareError ? (
            <p
              id="list-share-error"
              role="alert"
              className="mt-3 text-13 text-danger"
            >
              {shareError}
            </p>
          ) : null}
        </div>
      </DialogFrame>
    </div>
  );
}

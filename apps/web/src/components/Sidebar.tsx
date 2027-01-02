import { useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  CalendarDays,
  ChevronDown,
  Inbox,
  LogOut,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Smartphone,
  Sun,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { usePushStatus } from "@/lib/push";
import { toast } from "sonner";
import { apiErrorMessage, type TaskList } from "@/api";
import {
  isOpenTaskForDisplay,
  listColorSlug,
  listDisplayName,
  taskDayKey,
  todayKeyInZone,
  userDisplayName,
} from "@/lib/format";
import {
  useAppData,
  useDeleteList,
  useUpdateList,
} from "@/lib/queries";
import { endSession } from "@/lib/session";
import { cn, initials } from "@/lib/utils";
import { DialogFrame } from "./DialogFrame";
import { BrandMark } from "./BrandMark";
import { Hint } from "./Hint";
import { NewListDialog } from "./NewListDialog";

/**
 * Pinned lists live at the top of LISTS, ordered by their manual position
 * (then name). Unpinned lists keep the server's sortKey order.
 */
export function sortSidebarLists(lists: TaskList[]): TaskList[] {
  return [...lists].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    if (left.pinned && right.pinned) {
      const leftOrder = left.pinnedOrder ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = right.pinnedOrder ?? Number.MAX_SAFE_INTEGER;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    }
    const leftKey = String(left.sortKey ?? left.name ?? "");
    const rightKey = String(right.sortKey ?? right.name ?? "");
    return leftKey.localeCompare(rightKey);
  });
}

type NavPath =
  | "/today"
  | "/upcoming"
  | "/inbox"
  | "/lists"
  | "/settings"
  | "/trash";

function SidebarNavItem({
  to,
  label,
  icon,
  count,
  active,
  collapsed,
  indicator = false,
  onActivate,
}: {
  to: NavPath;
  label: string;
  icon: ReactNode;
  count?: number;
  active: boolean;
  collapsed: boolean;
  indicator?: boolean;
  /** Drawer overlay only: close on activation, even for the current route
      (App otherwise closes the drawer only on pathname change). */
  onActivate?: () => void;
}) {
  const link = (
    <Link
      to={to}
      className={cn("nav-item", collapsed && "justify-center px-0")}
      aria-current={active ? "page" : undefined}
      onClick={onActivate}
    >
      <span
        className="relative flex h-5 w-5 shrink-0 items-center justify-center"
        aria-hidden="true"
      >
        {icon}
        {/* Collapsed rail has no trailing slot, so the badge rides the icon.
            Expanded rows show the trailing dot instead — exactly one
            indicator per row in either mode. */}
        {indicator && collapsed ? (
          <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-warning" />
        ) : null}
      </span>
      {collapsed ? (
        <span className="sr-only">
          {label}
          {typeof count === "number" && count > 0 ? `, ${count}` : ""}
          {indicator ? ", Notifications need attention" : ""}
        </span>
      ) : (
        <>
          <span className="truncate">{label}</span>
          {indicator ? (
            <>
              <span
                className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                aria-hidden="true"
              />
              <span className="sr-only">, Notifications need attention</span>
            </>
          ) : null}
          {typeof count === "number" && count > 0 ? (
            <span
              className={cn(
                "ml-auto text-12 tabular-nums",
                active ? "text-muted" : "text-faint",
              )}
            >
              {count}
            </span>
          ) : null}
        </>
      )}
    </Link>
  );

  if (!collapsed) return link;
  return (
    <Hint
      label={`${label}${typeof count === "number" && count > 0 ? ` · ${count}` : ""}${indicator ? " · Notifications need attention" : ""}`}
      side="right"
    >
      {link}
    </Hint>
  );
}

export function Sidebar({
  collapsed,
  onToggle,
  overlay = false,
}: {
  collapsed: boolean;
  onToggle: () => void;
  overlay?: boolean;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const navigate = useNavigate();
  const { tasks, lists, tags, user } = useAppData();
  const updateList = useUpdateList();
  const deleteList = useDeleteList();
  const push = usePushStatus();
  const notificationsNeedAttention =
    !push.loading &&
    push.supported &&
    push.secureContext &&
    !(push.permission === "granted" && push.subscribed);
  const [newListOpen, setNewListOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [renameList, setRenameList] = useState<TaskList | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TaskList | null>(null);

  // Count in the account timezone, matching the server's view=today/upcoming.
  const zone = user?.timezone ?? undefined;
  const openTasks = tasks.filter((task) => isOpenTaskForDisplay(task, zone));
  const today = todayKeyInZone(zone);
  const todayCount = openTasks.filter((task) => {
    const key = taskDayKey(task, zone);
    return Boolean(key && key <= today);
  }).length;
  const upcomingCount = openTasks.filter((task) => {
    const key = taskDayKey(task, zone);
    return Boolean(key && key > today);
  }).length;
  const inboxCount = openTasks.filter(
    (task) => !task.listId && !taskDayKey(task, zone),
  ).length;
  const listCounts = new Map<string, number>();
  for (const task of openTasks) {
    if (task.listId) listCounts.set(task.listId, (listCounts.get(task.listId) ?? 0) + 1);
  }
  const sortedLists = sortSidebarLists(lists);
  const sortedTags = [...tags].sort(
    (left, right) =>
      (right.openCount ?? 0) - (left.openCount ?? 0) ||
      left.name.localeCompare(right.name),
  );

  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await endSession();
      toast.success("Signed out.");
      void navigate({ to: "/login", replace: true });
    } finally {
      setSigningOut(false);
    }
  };

  const saveRename = async () => {
    if (!renameList) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError("A list needs a name.");
      return;
    }
    setRenameError(null);
    try {
      await updateList.mutateAsync({
        list: renameList,
        patch: { name: trimmed },
      });
      setRenameList(null);
    } catch (error) {
      setRenameError(apiErrorMessage(error));
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteList.mutateAsync(deleteTarget);
      if (pathname === `/lists/${deleteTarget.id}`) {
        void navigate({ to: "/today" });
      }
      setDeleteTarget(null);
    } catch {
      // useDeleteList surfaces the failure; keep the dialog open to retry.
    }
  };

  const name = userDisplayName(user);
  // Drawer overlay: any nav activation closes the drawer (onToggle is wired
  // to setSidebarOpen(false) there), including same-route taps that produce
  // no pathname change for App's effect to react to.
  const drawerClose = overlay ? onToggle : undefined;

  return (
    <>
      <aside
        id="primary-sidebar"
        className={cn(
          "shrink-0 flex-col border-r border-hairline bg-surface transition-[width] duration-200",
          // flex-1/min-h-0 (not h-full %) fills the SlideOver wrapper's
          // definite height through the flex chain — no % resolution doubt.
          overlay ? "flex min-h-0 flex-1 w-[236px]" : "hidden md:flex",
          collapsed ? "w-[76px]" : "w-[236px]",
        )}
        aria-label="Primary"
      >
        <div
          className={cn(
            "flex shrink-0 items-center border-b border-hairline",
            // safe-top clears the status bar in standalone PWA (inset is 0 on
            // desktop, so the rail is unchanged there); min-h-14 (not h-14)
            // lets the row grow by the inset instead of squeezing.
            overlay && "safe-top",
            collapsed ? "flex-col gap-1 px-3 py-2" : "min-h-14 gap-2 px-3",
          )}
        >
          <Link
            to="/today"
            className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md"
            aria-label="Morrow — Today"
            onClick={drawerClose}
          >
            <BrandMark />
            {!collapsed ? (
              <span className="serif text-22 leading-none">Morrow</span>
            ) : null}
          </Link>
          <button
            type="button"
            className={cn("icon-btn", !collapsed && "ml-auto")}
            // In the mobile overlay this button closes the drawer (App wires
            // onToggle to setSidebarOpen(false)); the desktop rail keeps its
            // collapse/expand semantics and icons.
            aria-label={
              overlay
                ? "Close navigation"
                : collapsed
                  ? "Expand sidebar"
                  : "Collapse sidebar"
            }
            aria-expanded={overlay ? undefined : !collapsed}
            aria-controls="primary-sidebar"
            onClick={onToggle}
          >
            {overlay ? (
              <X className="h-[18px] w-[18px]" aria-hidden="true" />
            ) : collapsed ? (
              <PanelLeftOpen className="h-[18px] w-[18px]" aria-hidden="true" />
            ) : (
              <PanelLeftClose className="h-[18px] w-[18px]" aria-hidden="true" />
            )}
          </button>
        </div>

        <nav
          className="scroll-fade-y min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-2 py-3"
          aria-label="Main navigation"
        >
          <div className="space-y-0.5">
            <SidebarNavItem
              to="/today"
              label="Today"
              icon={<Sun className="h-[18px] w-[18px]" />}
              count={todayCount}
              active={pathname === "/today"}
              collapsed={collapsed}
              onActivate={drawerClose}
            />
            <SidebarNavItem
              to="/upcoming"
              label="Upcoming"
              icon={<CalendarDays className="h-[18px] w-[18px]" />}
              count={upcomingCount}
              active={pathname === "/upcoming"}
              collapsed={collapsed}
              onActivate={drawerClose}
            />
            <SidebarNavItem
              to="/inbox"
              label="Inbox"
              icon={<Inbox className="h-[18px] w-[18px]" />}
              count={inboxCount}
              active={pathname === "/inbox"}
              collapsed={collapsed}
              onActivate={drawerClose}
            />
          </div>

          <div className="my-3 h-px bg-hairline" />

          {collapsed ? (
            <div className="flex justify-center">
              <Hint label="New list" side="right">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="New list"
                  onClick={() => setNewListOpen(true)}
                >
                  <Plus className="h-[18px] w-[18px]" aria-hidden="true" />
                </button>
              </Hint>
            </div>
          ) : (
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="label-caps">Lists</span>
              <button
                type="button"
                className="icon-btn -mr-2"
                aria-label="New list"
                onClick={() => setNewListOpen(true)}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}

          <div className="space-y-0.5">
            {sortedLists.map((list) => {
              const active = pathname === `/lists/${list.id}`;
              const name = listDisplayName(list);
              if (collapsed) {
                return (
                  <Hint key={list.id} label={name} side="right">
                    <Link
                      to="/lists/$listId"
                      params={{ listId: list.id }}
                      data-list-color={listColorSlug(list.color)}
                      className="nav-item justify-center px-0"
                      aria-current={active ? "page" : undefined}
                      aria-label={name}
                      onClick={drawerClose}
                    >
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                        <span className="list-dot" aria-hidden="true" />
                      </span>
                      {list.shared ? (
                        <Users
                          className="h-3.5 w-3.5 shrink-0 text-faint"
                          aria-label="Shared list"
                        />
                      ) : null}
                      <span className="sr-only">{name}</span>
                    </Link>
                  </Hint>
                );
              }
              return (
                <div
                  key={list.id}
                  className="group/list flex items-center gap-0.5 rounded-md focus-within:bg-selection/40"
                >
                  <Link
                    to="/lists/$listId"
                    params={{ listId: list.id }}
                    data-list-color={listColorSlug(list.color)}
                    className="nav-item min-w-0 flex-1"
                    aria-current={active ? "page" : undefined}
                    onClick={drawerClose}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                      <span className="list-dot" aria-hidden="true" />
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{name}</span>
                      {list.shared ? (
                        <Users
                          className="h-3.5 w-3.5 shrink-0 text-faint"
                          aria-label="Shared list"
                        />
                      ) : null}
                    </span>
                    {list.pinned ? (
                      <Pin
                        className={cn(
                          "ml-auto h-3 w-3 shrink-0",
                          active ? "text-muted" : "text-faint",
                        )}
                        aria-label="Pinned"
                      />
                    ) : null}
                    {listCounts.get(list.id) ? (
                      <span
                        className={cn(
                          "text-12 tabular-nums",
                          active ? "text-muted" : "text-faint",
                          !list.pinned && "ml-auto",
                        )}
                      >
                        {listCounts.get(list.id)}
                      </span>
                    ) : null}
                  </Link>
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        className="icon-btn touch-reveal-action h-11 w-11 shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 md:h-8 md:w-8 md:opacity-0 md:group-focus-within/list:opacity-100 md:group-hover/list:opacity-100 md:data-[state=open]:opacity-100"
                        aria-label={`Sidebar actions for ${name}`}
                      >
                        <MoreHorizontal
                          className="h-4 w-4"
                          aria-hidden="true"
                        />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="start"
                        sideOffset={4}
                        className="z-[60] min-w-48 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
                      >
                        <DropdownMenu.Item
                          className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                          onSelect={() =>
                            updateList.mutate({
                              list,
                              patch: { pinned: !list.pinned },
                            })
                          }
                        >
                          {list.pinned ? (
                            <PinOff
                              className="h-4 w-4 text-muted"
                              aria-hidden="true"
                            />
                          ) : (
                            <Pin
                              className="h-4 w-4 text-muted"
                              aria-hidden="true"
                            />
                          )}
                          {list.pinned ? "Unpin list" : "Pin list"}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                          onSelect={() => {
                            setRenameList(list);
                            setRenameValue(name);
                            setRenameError(null);
                          }}
                        >
                          <Pencil
                            className="h-4 w-4 text-muted"
                            aria-hidden="true"
                          />
                          Rename
                        </DropdownMenu.Item>
                        <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                        <DropdownMenu.Item
                          className="flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-danger outline-none data-[highlighted]:bg-danger-soft"
                          onSelect={() => setDeleteTarget(list)}
                        >
                          <Trash2
                            className="h-4 w-4"
                            aria-hidden="true"
                          />
                          Delete
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
              );
            })}
            {!collapsed && lists.length === 0 ? (
              <p className="px-2 py-2 text-12 leading-relaxed text-faint">
                No lists yet. A list is optional.
              </p>
            ) : null}
          </div>

          {sortedTags.length > 0 ? (
            <>
              {collapsed ? (
                <hr className="mx-3 my-2 border-hairline" />
              ) : (
                <div className="my-3 h-px bg-hairline" />
              )}
              {!collapsed ? (
                <div className="mb-1 px-2">
                  <span className="label-caps">Tags</span>
                </div>
              ) : null}
              <div className="space-y-0.5">
                {sortedTags.map((tag) => {
                  const active = pathname === `/tags/${tag.id}`;
                  const label = (
                    <Link
                      to="/tags/$tagId"
                      params={{ tagId: tag.id }}
                      className={cn("nav-item", collapsed && "justify-center px-0")}
                      aria-current={active ? "page" : undefined}
                      aria-label={collapsed ? tag.name : undefined}
                      onClick={drawerClose}
                    >
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                        <span className="h-2 w-2 rounded-full bg-current opacity-60" aria-hidden="true" />
                      </span>
                      {collapsed ? (
                        <span className="sr-only">{tag.name}</span>
                      ) : (
                        <>
                          <span className="truncate">{tag.name}</span>
                          {tag.openCount ? (
                            <span
                              className={cn(
                                "ml-auto text-12 tabular-nums",
                                active ? "text-muted" : "text-faint",
                              )}
                            >
                              {tag.openCount}
                            </span>
                          ) : null}
                        </>
                      )}
                    </Link>
                  );
                  return collapsed ? (
                    <Hint key={tag.id} label={tag.name} side="right">
                      {label}
                    </Hint>
                  ) : (
                    label
                  );
                })}
              </div>
            </>
          ) : null}
        </nav>

        <div className="shrink-0 border-t border-hairline p-2">
          <SidebarNavItem
            to="/trash"
            label="Recently deleted"
            icon={<Trash2 className="h-[18px] w-[18px]" />}
            active={pathname === "/trash"}
            collapsed={collapsed}
            onActivate={drawerClose}
          />
          <SidebarNavItem
            to="/settings"
            label="Settings"
            icon={<Settings className="h-[18px] w-[18px]" />}
            active={
              pathname.startsWith("/settings") || pathname === "/install"
            }
            collapsed={collapsed}
            indicator={notificationsNeedAttention}
            onActivate={drawerClose}
          />

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                className={cn(
                  "mt-1 flex min-h-11 w-full items-center gap-2 rounded-lg p-1 text-left transition-colors hover:bg-selection",
                  collapsed && "justify-center",
                )}
                aria-label="Account menu"
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-hairline bg-accent-soft text-12 font-semibold text-accent ring-1 ring-inset ring-hairline-strong">
                  {initials(name)}
                </span>
                {!collapsed ? (
                  <>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-13 font-medium text-ink">
                        {name}
                      </span>
                      <span className="block truncate text-12 text-muted">
                        {user?.email || "Local account"}
                      </span>
                    </span>
                    <ChevronDown className="h-4 w-4 shrink-0 text-faint" aria-hidden="true" />
                  </>
                ) : null}
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                side="top"
                align="start"
                sideOffset={6}
                className="z-[60] min-w-52 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
              >
                <div className="px-2.5 py-2">
                  <p className="truncate font-medium text-ink">{name}</p>
                  <p className="truncate text-12 text-muted">
                    {user?.email || "Local account"}
                  </p>
                </div>
                <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                <DropdownMenu.Item
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                  onSelect={() => {
                    void navigate({ to: "/settings" });
                    drawerClose?.();
                  }}
                >
                  <Settings className="h-4 w-4 text-muted" aria-hidden="true" />
                  Settings
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                  onSelect={() => {
                    void navigate({ to: "/install" });
                    drawerClose?.();
                  }}
                >
                  <Smartphone className="h-4 w-4 text-muted" aria-hidden="true" />
                  Install Morrow
                </DropdownMenu.Item>
                <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                <DropdownMenu.Item
                  disabled={signingOut}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-danger outline-none data-[highlighted]:bg-danger-soft"
                  onSelect={() => void signOut()}
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  {signingOut ? "Signing out…" : "Sign out"}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </aside>

      <NewListDialog open={newListOpen} onOpenChange={setNewListOpen} />

      <DialogFrame
        open={renameList !== null}
        onOpenChange={(open) => {
          if (!open) setRenameList(null);
        }}
        title={`Rename ${renameList ? listDisplayName(renameList) : "list"}`}
        description="Only the name changes; tasks stay where they are."
      >
        <form
          className="p-5 md:p-6"
          onSubmit={(event) => {
            event.preventDefault();
            void saveRename();
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <h2 className="serif text-22">Rename list</h2>
            <button
              type="button"
              className="icon-btn -mr-2 -mt-2 shrink-0"
              aria-label="Close"
              onClick={() => setRenameList(null)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <label htmlFor="sidebar-list-rename" className="field-label mt-4 block">
            Name
          </label>
          <input
            id="sidebar-list-rename"
            className="input mt-1.5"
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            maxLength={200}
            autoFocus
          />
          {renameError ? (
            <p role="alert" className="mt-2 text-13 text-danger">
              {renameError}
            </p>
          ) : null}
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setRenameList(null)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={updateList.isPending || !renameValue.trim()}
              aria-busy={updateList.isPending}
            >
              {updateList.isPending ? "Saving…" : "Save name"}
            </button>
          </div>
        </form>
      </DialogFrame>

      <DialogFrame
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={`Delete ${deleteTarget ? listDisplayName(deleteTarget) : "list"}`}
        description="The list is soft-deleted; its tasks stay."
      >
        <div className="p-5 md:p-6">
          <div className="flex items-start justify-between gap-3">
            <h2 className="serif text-22">Delete this list?</h2>
            <button
              type="button"
              className="icon-btn -mr-2 -mt-2 shrink-0"
              aria-label="Close"
              onClick={() => setDeleteTarget(null)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-2 text-13 leading-relaxed text-muted">
            “{deleteTarget ? listDisplayName(deleteTarget) : "This list"}” is
            removed, but its tasks are kept. Restore it from Recently deleted
            within 30 days.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setDeleteTarget(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleteList.isPending}
              aria-busy={deleteList.isPending}
              onClick={() => void confirmDelete()}
            >
              {deleteList.isPending ? "Deleting…" : "Delete list"}
            </button>
          </div>
        </div>
      </DialogFrame>
    </>
  );
}

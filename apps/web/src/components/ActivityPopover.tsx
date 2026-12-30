import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Activity, Clock3 } from "lucide-react";
import { apiFetch } from "@/api";
import { ACTIVITY_EVENT } from "@/lib/events";
import { formatRelativeTime } from "@/lib/format";
import { useNow } from "@/lib/hooks";

interface ActivityRow {
  seq: number;
  action: string;
  summary: string;
  actor?: string;
  createdAt?: string;
  created_at?: string;
}

function humanAction(action: string): string {
  const map: Record<string, string> = {
    "task.create": "Created",
    "task.update": "Updated",
    "task.complete": "Completed",
    "task.delete": "Deleted",
    "task.snooze": "Snoozed",
    "task.skip": "Skipped",
    "list.create": "Created list",
    "list.update": "Updated list",
    "list.delete": "Deleted list",
    "list.clear-checked": "Cleared checked",
    "proposal.create": "Proposed",
    "proposal.dismiss": "Dismissed",
  };
  return map[action] ?? action.replace(/[._]/g, " ");
}

function capitalizeFirst(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Recent workspace activity in the top bar (v1.1 replaces the sticky card). */
export function ActivityPopover() {
  const now = useNow(30_000);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["activity", "popover"],
    queryFn: () =>
      apiFetch<{ activities?: ActivityRow[] }>("/activity?limit=8&order=desc"),
    staleTime: 0,
    refetchInterval: open ? 30_000 : false,
    retry: false,
  });
  // SSE activity events invalidate the cached popover even while it stays
  // mounted in the top bar.
  useEffect(() => {
    const onActivity = (): void => {
      void queryClient.invalidateQueries({ queryKey: ["activity", "popover"] });
    };
    window.addEventListener(ACTIVITY_EVENT, onActivity);
    return () => window.removeEventListener(ACTIVITY_EVENT, onActivity);
  }, [queryClient]);
  const rows = query.data?.activities ?? [];

  return (
    <DropdownMenu.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void query.refetch();
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="icon-btn"
          aria-label="Recent activity"
          title="Recent activity"
        >
          <Activity className="h-[18px] w-[18px]" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          className="z-[60] w-72 rounded-md border border-hairline bg-canvas p-1 text-13 shadow-lg"
        >
          <div className="flex items-center justify-between px-2.5 py-2">
            <span className="label-caps">Recent activity</span>
            <Clock3 className="h-3.5 w-3.5 text-faint" aria-hidden="true" />
          </div>
          <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
          {query.isPending ? (
            <p className="px-2.5 py-3 text-12 text-muted">Loading…</p>
          ) : rows.length === 0 ? (
            <p className="px-2.5 py-3 text-12 text-muted">Nothing yet.</p>
          ) : (
            <ul className="max-h-80 divide-y divide-hairline overflow-y-auto overscroll-contain">
              {rows.map((row) => {
                const at = row.createdAt ?? row.created_at;
                const title = capitalizeFirst(humanAction(row.action));
                const summary = capitalizeFirst(row.summary ?? "");
                const showSummary = summary !== "" && summary !== title;
                return (
                  <li
                    key={row.seq}
                    className="rounded-sm px-2.5 py-2 hover:bg-selection/60"
                  >
                    <p className="text-12 font-medium text-ink-soft">
                      {title}
                    </p>
                    {showSummary ? (
                      <p className="mt-0.5 line-clamp-2 text-12 leading-snug text-muted">
                        {summary}
                      </p>
                    ) : null}
                    {at ? (
                      <p className="mt-0.5 tabular text-[11px] text-faint">
                        {formatRelativeTime(Date.parse(at), now)}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

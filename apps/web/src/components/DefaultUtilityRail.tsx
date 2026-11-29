import type { Task } from "@/api";
import { useAppData } from "@/lib/queries";
import { MiniCalendar } from "./MiniCalendar";
import { PinnedListWidget } from "./PinnedListWidget";

/**
 * Default desktop rail: a calm month overview and the user's pinned lists.
 * Replaced by proposal review, the Hermes pocket, or a task inspector when the
 * shell's right-rail state machine selects those panels.
 */
export function DefaultUtilityRail({ tasks }: { tasks: Task[] }) {
  const { lists } = useAppData();
  const pinned = lists.filter((list) => list.pinned && !list.isInbox);
  return (
    <div className="space-y-5 px-3 py-4">
      <MiniCalendar tasks={tasks} />
      <div className="h-px bg-hairline" />
      <PinnedListWidget />
      {pinned.length === 0 ? null : (
        <p className="px-1 text-[11px] leading-relaxed text-faint">
          Pinned lists are shared with the Lists grid; unpin any time.
        </p>
      )}
    </div>
  );
}

import {
  createContext,
  useMemo,
  type ReactNode,
} from "react";
import type { Task } from "@/api";

/**
 * In-session edit draft for one task, lifted by `App` so it survives the
 * inspector panel remounting when the viewport crosses the 1100px breakpoint
 * (mobile BottomSheet <-> desktop inline rail are different React trees, so
 * `TaskDetail` unmounts/remounts there and its local form state would
 * otherwise be lost). Keyed by task id in `App`; in-memory only — never
 * persisted, so a fresh page load never resurrects a stale draft.
 *
 * Semantics: a draft is reported on every edit-form change while editing and
 * cleared (`null`) on Save success or Cancel. Closing the panel with an
 * unsaved draft deliberately retains it for the rest of the SPA session
 * (reopening the same task restores it); only Save/Cancel clear it.
 * `editingTask` is the revision snapshot taken at edit start, so a restored
 * draft still surfaces the "changed elsewhere" warning on save.
 */
export interface TaskEditDraft {
  editing: boolean;
  editingTask: Task | null;
  title: string;
  notes: string;
  listId: string;
  allDay: boolean;
  dateValue: string;
  recurrenceValue: string;
  customRrule: string;
  priority: string;
  repeatEndMode: "none" | "date" | "count";
  repeatUntilDate: string;
  repeatCount: string;
  remindOffset: string;
  customOffset: string;
  reminderTime: string;
  formError: string | null;
}

type TaskEditDraftStore = {
  getDraft: (taskId: string) => TaskEditDraft | null;
  setDraft: (taskId: string, draft: TaskEditDraft | null) => void;
};

export const TaskEditDraftContext = createContext<TaskEditDraftStore | null>(null);

/**
 * Provides the App-held draft map to inspector `TaskDetail`s without
 * prop-drilling through `ContextualPanelHost` (which remounts across
 * breakpoints). Explicit `draft`/`onDraftChange` props on `TaskDetail` take
 * precedence over this store; the standalone page variant ignores the store
 * and keeps its current behaviour unless a caller passes those props.
 */
export function TaskEditDraftProvider({
  drafts,
  onDraftChange,
  children,
}: {
  drafts: Record<string, TaskEditDraft>;
  onDraftChange: (taskId: string, draft: TaskEditDraft | null) => void;
  children: ReactNode;
}) {
  const store = useMemo<TaskEditDraftStore>(
    () => ({
      getDraft: (taskId) => drafts[taskId] ?? null,
      setDraft: (taskId, draft) => onDraftChange(taskId, draft),
    }),
    [drafts, onDraftChange],
  );
  return (
    <TaskEditDraftContext.Provider value={store}>
      {children}
    </TaskEditDraftContext.Provider>
  );
}

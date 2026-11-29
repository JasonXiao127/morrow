import { createContext, useContext } from "react";

export type PanelKind = "default" | "task" | "proposal" | "hermes";

export interface ShellActions {
  openCapture: (
    listId?: string | null,
    seed?: { date?: string; title?: string },
  ) => void;
  openPalette: () => void;
  selectTask: (taskId: string) => void;
  closeInspector: () => void;
  selectedTaskId: string | null;
  /** v1.1 contextual right-rail / bottom-sheet state. */
  activePanel: PanelKind;
  proposalId: string | null;
  openProposal: (proposalId: string) => void;
  openHermes: () => void;
  /** Tablet-only slide-over for the default rail. */
  openRail: () => void;
  closePanel: () => void;
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  openSidebar: () => void;
}

const ShellContext = createContext<ShellActions | null>(null);

export const ShellActionsProvider = ShellContext.Provider;

export function useShell(): ShellActions {
  const value = useContext(ShellContext);
  if (!value) throw new Error("useShell must be used inside the app shell");
  return value;
}

/** Focus the nearest Inline Quick-Add without prop-drilling through pages. */
export function focusQuickAdd(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("morrow:focus-quick-add"));
}

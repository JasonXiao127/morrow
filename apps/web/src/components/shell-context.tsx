import { createContext, useContext } from "react";

/**
 * The right sidebar is a single full-height panel with three tabs. Proposal
 * review temporarily outranks the active tab; it is not a fourth tab.
 */
export type RailTab = "calendar" | "hermes" | "task";
export type PanelKind = RailTab | "proposal";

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
  railTab: RailTab;
  railVisible: boolean;
  proposalId: string | null;
  openProposal: (proposalId: string) => void;
  openHermes: () => void;
  /** Open Hermes and immediately send a prompt (Extract tasks, etc.). */
  openHermesWithPrompt: (prompt: string) => void;
  openCalendar: () => void;
  openInspector: () => void;
  /** Collapse the right sidebar (desktop) / close the slide-over. */
  closeRail: () => void;
  closePanel: () => void;
  toggleRail: () => void;
  sidebarCollapsed: boolean;
  /** Mobile nav drawer open state (drives the hamburger's aria-expanded). */
  sidebarOpen: boolean;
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

/** Focus the daily scratchpad without prop-drilling through pages. */
export function focusScratchpad(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("morrow:focus-scratchpad"));
}

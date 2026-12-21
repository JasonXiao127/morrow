// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  // Role driving the canUseMcpProposals mock: owner sees the Hermes tab,
  // member (per_user off) does not.
  role: "owner" as "owner" | "member",
  shell: {
    railTab: "calendar" as "calendar" | "hermes" | "task",
    activePanel: "calendar" as "calendar" | "hermes" | "task" | "proposal",
    proposalId: null as string | null,
    selectedTaskId: null as string | null,
    openCalendar: vi.fn(),
    openHermes: vi.fn(),
    openInspector: vi.fn(),
    closeRail: vi.fn(),
    closePanel: vi.fn(),
    closeInspector: vi.fn(),
  },
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => state.shell,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", role: state.role },
    bootstrap: { mcpTenancy: "owner", user: { role: state.role } },
  }),
  useTaskDetail: () => ({ data: undefined }),
}));

vi.mock("@/components/CalendarPanel", () => ({
  CalendarPanel: () => <div>Calendar body</div>,
}));

vi.mock("@/components/HermesPocketBar", () => ({
  HermesPocketBar: () => <div>Hermes body</div>,
}));

vi.mock("@/components/ProposalReviewPanel", () => ({
  ProposalReviewPanel: () => <div>Proposal body</div>,
}));

vi.mock("@/components/TaskDetail", () => ({
  TaskDetail: () => <div>Inspector body</div>,
}));

vi.mock("@/components/TaskListStates", () => ({
  TaskListSkeleton: () => <div>Loading</div>,
}));

import { ContextualPanelHost } from "@/components/ContextualPanelHost";

beforeEach(() => {
  state.role = "owner";
  state.shell.railTab = "calendar";
  state.shell.activePanel = "calendar";
  state.shell.proposalId = null;
  state.shell.selectedTaskId = null;
  for (const fn of [
    state.shell.openCalendar,
    state.shell.openHermes,
    state.shell.openInspector,
    state.shell.closeRail,
    state.shell.closePanel,
    state.shell.closeInspector,
  ]) {
    fn.mockClear();
  }
});

afterEach(() => {
  cleanup();
});

function renderHost(showClose?: boolean) {
  return render(
    <ContextualPanelHost
      tasks={[]}
      lists={[]}
      variant="rail"
      showClose={showClose}
    />,
  );
}

function tab(name: string): HTMLElement {
  return screen.getByRole("tab", { name });
}

describe("ContextualPanelHost APG tabs (manual activation)", () => {
  it("wires ids, aria-controls and the tabpanel, with one tab stop", () => {
    renderHost();
    const calendar = tab("Calendar");
    const hermes = tab("Hermes");
    const inspector = tab("Inspector");
    expect(calendar.id).toBe("rail-tab-calendar");
    // Only the ACTIVE tab (whose panel is mounted) carries aria-controls;
    // inactive tabs omit it rather than pointing at an unmounted panel.
    expect(calendar.getAttribute("aria-controls")).toBe("rail-panel-calendar");
    expect(hermes.getAttribute("aria-controls")).toBeNull();
    expect(inspector.getAttribute("aria-controls")).toBeNull();
    expect(calendar.getAttribute("aria-selected")).toBe("true");
    expect(hermes.getAttribute("aria-selected")).toBe("false");
    // Exactly one tab stop: the selected tab.
    expect(calendar.tabIndex).toBe(0);
    expect(hermes.tabIndex).toBe(-1);
    expect(inspector.tabIndex).toBe(-1);

    const panel = document.getElementById("rail-panel-calendar");
    expect(panel?.getAttribute("role")).toBe("tabpanel");
    expect(panel?.getAttribute("aria-labelledby")).toBe("rail-tab-calendar");
  });

  it("ArrowRight moves focus only - no activation, aria-selected unchanged", () => {
    renderHost();
    const calendar = tab("Calendar");
    const hermes = tab("Hermes");
    calendar.focus();
    fireEvent.keyDown(calendar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(hermes);
    // Roving tabindex followed focus; selection did not.
    expect(hermes.tabIndex).toBe(0);
    expect(calendar.tabIndex).toBe(-1);
    expect(calendar.getAttribute("aria-selected")).toBe("true");
    expect(hermes.getAttribute("aria-selected")).toBe("false");
    expect(state.shell.openHermes).not.toHaveBeenCalled();
  });

  it("ArrowLeft wraps, Home/End jump to the edges, still without activating", () => {
    renderHost();
    const calendar = tab("Calendar");
    const inspector = tab("Inspector");
    calendar.focus();
    fireEvent.keyDown(calendar, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(inspector);
    fireEvent.keyDown(inspector, { key: "Home" });
    expect(document.activeElement).toBe(calendar);
    fireEvent.keyDown(calendar, { key: "End" });
    expect(document.activeElement).toBe(inspector);
    expect(state.shell.openCalendar).not.toHaveBeenCalled();
    expect(state.shell.openHermes).not.toHaveBeenCalled();
    expect(state.shell.openInspector).not.toHaveBeenCalled();
  });

  it("Enter activates the focused tab exactly once", () => {
    renderHost();
    const hermes = tab("Hermes");
    tab("Calendar").focus();
    fireEvent.keyDown(tab("Calendar"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(hermes);
    fireEvent.keyDown(hermes, { key: "Enter" });
    expect(state.shell.openHermes).toHaveBeenCalledTimes(1);
  });

  it("Space activates the focused tab", () => {
    renderHost();
    const inspector = tab("Inspector");
    inspector.focus();
    fireEvent.keyDown(inspector, { key: " " });
    expect(state.shell.openInspector).toHaveBeenCalledTimes(1);
  });

  it("clicking a tab activates it and moves the tab stop", () => {
    renderHost();
    const hermes = tab("Hermes");
    fireEvent.click(hermes);
    expect(state.shell.openHermes).toHaveBeenCalledTimes(1);
    expect(hermes.tabIndex).toBe(0);
    expect(tab("Calendar").tabIndex).toBe(-1);
  });

  it("external activation (railTab change) moves the tab stop to the selected tab", () => {
    const { rerender } = renderHost();
    state.shell.railTab = "task";
    state.shell.activePanel = "task";
    rerender(<ContextualPanelHost tasks={[]} lists={[]} variant="rail" />);
    expect(tab("Inspector").tabIndex).toBe(0);
    expect(tab("Calendar").tabIndex).toBe(-1);
    expect(tab("Inspector").getAttribute("aria-selected")).toBe("true");
    const panel = document.getElementById("rail-panel-task");
    expect(panel?.getAttribute("aria-labelledby")).toBe("rail-tab-task");
    // Now-active Inspector owns aria-controls; Calendar no longer does.
    expect(tab("Inspector").getAttribute("aria-controls")).toBe(
      "rail-panel-task",
    );
    expect(tab("Calendar").getAttribute("aria-controls")).toBeNull();
  });

  it("proposal override: no tab claims selection or controls a panel", () => {
    state.shell.proposalId = "prop-1";
    state.shell.activePanel = "proposal";
    renderHost();
    for (const name of ["Calendar", "Hermes", "Inspector"]) {
      expect(tab(name).getAttribute("aria-selected")).toBe("false");
      expect(tab(name).getAttribute("aria-controls")).toBeNull();
    }
    expect(document.getElementById("rail-panel-proposal")).toBeTruthy();
  });

  it("members get no Hermes tab and no blank Hermes tabpanel", () => {
    state.role = "member";
    // Even a stale hermes selection must not render the empty pocket.
    state.shell.railTab = "hermes";
    state.shell.activePanel = "hermes";
    renderHost();
    expect(screen.queryByRole("tab", { name: "Hermes" })).toBeNull();
    expect(document.getElementById("rail-panel-hermes")).toBeNull();
    expect(screen.queryByText("Hermes body")).toBeNull();
    // Calendar/Inspector remain, with a real tab stop on Calendar.
    expect(tab("Calendar").tabIndex).toBe(0);
    expect(document.getElementById("rail-panel-calendar")).toBeTruthy();
  });

  it("member tab keyboard navigation wraps over the two visible tabs only", () => {
    state.role = "member";
    renderHost();
    const calendar = tab("Calendar");
    const inspector = tab("Inspector");
    calendar.focus();
    fireEvent.keyDown(calendar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(inspector);
    fireEvent.keyDown(inspector, { key: "ArrowRight" });
    expect(document.activeElement).toBe(calendar);
    expect(state.shell.openHermes).not.toHaveBeenCalled();
  });
});

describe("ContextualPanelHost header close control", () => {
  it("shows the collapse button by default and closes the rail", () => {
    renderHost();
    fireEvent.click(
      screen.getByRole("button", { name: "Collapse right sidebar" }),
    );
    expect(state.shell.closeRail).toHaveBeenCalledTimes(1);
  });

  it("keeps the collapse button when showClose is explicitly true", () => {
    renderHost(true);
    expect(
      screen.getByRole("button", { name: "Collapse right sidebar" }),
    ).toBeTruthy();
  });

  it("omits the collapse button when showClose is false (desktop inline rail)", () => {
    renderHost(false);
    expect(
      screen.queryByRole("button", { name: "Collapse right sidebar" }),
    ).toBeNull();
    // The tab strip remains the single panel switcher.
    expect(tab("Calendar")).toBeTruthy();
    expect(tab("Hermes")).toBeTruthy();
    expect(tab("Inspector")).toBeTruthy();
  });
});

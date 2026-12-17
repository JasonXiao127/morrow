// @vitest-environment jsdom
/**
 * Activity popover freshness: opening it refetches the recent activity list,
 * and an SSE activity event invalidates the cached query even while the
 * popover stays mounted in the top bar.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return { ...actual, apiFetch: mocks.apiFetch };
});

vi.mock("@/lib/hooks", () => ({
  useNow: () => Date.parse("2026-12-17T12:00:00.000Z"),
}));

vi.mock("@radix-ui/react-dropdown-menu", async () => {
  const React = await import("react");
  const Ctx = React.createContext<{ open: boolean; toggle: () => void }>({
    open: false,
    toggle: () => undefined,
  });
  const Root = ({
    children,
    open,
    onOpenChange,
  }: {
    children?: ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) => {
    const ctx = {
      open: Boolean(open),
      toggle: () => onOpenChange?.(!open),
    };
    return React.createElement(Ctx.Provider, { value: ctx }, children);
  };
  const Trigger = ({ children }: { children?: ReactNode }) => {
    const ctx = React.useContext(Ctx);
    const child = React.Children.only(children) as React.ReactElement<{
      onClick?: (event: unknown) => void;
    }>;
    return React.cloneElement(child, {
      onClick: (event: unknown) => {
        child.props.onClick?.(event);
        ctx.toggle();
      },
    });
  };
  const Portal = ({ children }: { children?: ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  const Content = ({ children }: { children?: ReactNode }) => {
    const ctx = React.useContext(Ctx);
    return ctx.open
      ? React.createElement("div", { role: "menu" }, children)
      : null;
  };
  const Separator = () => React.createElement("hr");
  return { Root, Trigger, Portal, Content, Separator };
});

import { ActivityPopover } from "@/components/ActivityPopover";

beforeEach(() => {
  mocks.apiFetch.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("ActivityPopover", () => {
  it("refetches on open and refreshes when SSE activity arrives", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mocks.apiFetch
      .mockResolvedValueOnce({
        activities: [{ seq: 1, action: "task.create", summary: "First" }],
      })
      .mockResolvedValueOnce({
        activities: [{ seq: 2, action: "task.update", summary: "Second" }],
      })
      .mockResolvedValue({
        activities: [{ seq: 3, action: "task.complete", summary: "Third" }],
      });

    render(
      <QueryClientProvider client={client}>
        <ActivityPopover />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/activity?limit=8&order=desc",
    );

    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText("Second")).toBeTruthy());

    window.dispatchEvent(new Event("morrow:activity"));
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByText("Third")).toBeTruthy());
  });
});

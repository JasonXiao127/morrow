// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BottomSheet } from "@/components/BottomSheet";
import { DialogFrame } from "@/components/DialogFrame";
import {
  captureDialogOpener,
  focusDialogOpener,
} from "@/components/dialog-focus";

afterEach(() => {
  cleanup();
});

describe("captureDialogOpener", () => {
  it("returns the element focused outside any dialog", () => {
    render(<button type="button">Opener row</button>);
    const opener = screen.getByRole("button", { name: "Opener row" });
    opener.focus();
    expect(captureDialogOpener()).toBe(opener);
  });

  it("never captures <body> (menuitem-unmounted-before-mount case) and uses the last outside focus", () => {
    render(<button type="button">Opener row</button>);
    const opener = screen.getByRole("button", { name: "Opener row" });
    opener.focus();
    opener.blur();
    expect(document.activeElement).toBe(document.body);
    expect(captureDialogOpener()).toBe(opener);
  });

  it("falls back to the last outside focus when focus is already inside a dialog", () => {
    render(
      <>
        <button type="button">Opener row</button>
        <div role="dialog">
          <button type="button">Inside</button>
        </div>
      </>,
    );
    const opener = screen.getByRole("button", { name: "Opener row" });
    opener.focus();
    screen.getByRole("button", { name: "Inside" }).focus();
    expect(captureDialogOpener()).toBe(opener);
  });
});

describe("focusDialogOpener", () => {
  it("focuses the captured opener when it is still in the document", () => {
    render(<button type="button">Row title</button>);
    const opener = screen.getByRole("button", { name: "Row title" });
    expect(focusDialogOpener(opener)).toBe(opener);
    expect(document.activeElement).toBe(opener);
  });

  it("falls back to the overflow trigger under its dynamic pending-count label", () => {
    // The TopBar trigger reads `More actions, N proposals waiting` when
    // proposals are pending — the prefix selector must still find it.
    render(
      <button type="button" aria-label="More actions, 2 proposals waiting">
        ⋯
      </button>,
    );
    const trigger = screen.getByRole("button", {
      name: "More actions, 2 proposals waiting",
    });
    // jsdom reports no layout rects; stub the visibility probe the
    // helper uses to skip `md:hidden` triggers.
    vi.spyOn(trigger, "getClientRects").mockReturnValue({
      length: 1,
      item: () => ({}),
      [Symbol.iterator]: function* () {
        yield {};
      },
    } as unknown as DOMRectList);

    const detached = document.createElement("button");
    expect(focusDialogOpener(detached)).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
  });

  it("falls back past a detached opener to <main>", () => {
    render(
      <>
        <main id="main" tabIndex={-1}>
          content
        </main>
      </>,
    );
    const detached = document.createElement("button");
    const main = document.getElementById("main");
    expect(focusDialogOpener(detached)).toBe(main);
    expect(document.activeElement).toBe(main);
  });
});

describe("BottomSheet close focus return", () => {
  it("returns focus to the opener row when the sheet closes", async () => {
    // The opener lives in its own root so rerendering the sheet does
    // not replace its DOM node (as in the real shell, where the row
    // button persists behind the sheet).
    render(<button type="button">Opener row</button>);
    const opener = screen.getByRole("button", { name: "Opener row" });
    opener.focus();

    const sheet = (open: boolean) => (
      <BottomSheet
        open={open}
        onOpenChange={(next) => {
          if (!next) rerenderSheet(sheet(false));
        }}
        title="Inspector"
      >
        <p>Sheet body</p>
      </BottomSheet>
    );
    const { rerender: rerenderSheet } = render(sheet(false));

    rerenderSheet(sheet(true));
    expect(await screen.findByRole("dialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));

    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

describe("DialogFrame open autofocus", () => {
  it("focuses the first field, not a close button rendered before it", async () => {
    render(
      <DialogFrame open onOpenChange={() => undefined} title="New list">
        <button type="button" aria-label="Close">
          ×
        </button>
        <label htmlFor="df-name">Name</label>
        <input id="df-name" autoFocus />
      </DialogFrame>,
    );
    const input = await screen.findByLabelText("Name");
    await waitFor(() => expect(document.activeElement).toBe(input));
  });
});

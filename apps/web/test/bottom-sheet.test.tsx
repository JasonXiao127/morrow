// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BottomSheet } from "@/components/BottomSheet";

const originalVisualViewport = Object.getOwnPropertyDescriptor(
  window,
  "visualViewport",
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  "innerHeight",
);
const originalMatchMedia = Object.getOwnPropertyDescriptor(
  window,
  "matchMedia",
);

/**
 * Controllable visualViewport fake: BottomSheet only reads
 * height/offsetTop and subscribes to resize/scroll (same stub style as
 * the matchMedia fake in topbar-mobile.test.tsx).
 */
class MockVisualViewport extends EventTarget {
  width = 390;
  height = 844;
  offsetTop = 0;
  offsetLeft = 0;
  pageLeft = 0;
  pageTop = 0;
  scale = 1;

  async resizeTo(height: number, offsetTop = 0) {
    this.height = height;
    this.offsetTop = offsetTop;
    // The hook rAF-throttles viewport events: flush two frames so the
    // scheduled update lands before assertions read the inline styles.
    await act(async () => {
      this.dispatchEvent(new Event("resize"));
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => resolve()),
      );
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => resolve()),
      );
    });
  }
}

function installVisualViewport(viewport: MockVisualViewport) {
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: viewport,
  });
}

function setInnerHeight(value: number) {
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value,
  });
}

function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      media: query,
      matches,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    }),
  });
}

function restoreProperty(
  name: "visualViewport" | "innerHeight" | "matchMedia",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(window, name, descriptor);
  } else {
    delete (window as unknown as Record<string, unknown>)[name];
  }
}

afterEach(() => {
  cleanup();
  restoreProperty("visualViewport", originalVisualViewport);
  restoreProperty("innerHeight", originalInnerHeight);
  restoreProperty("matchMedia", originalMatchMedia);
});

function sheetBody() {
  return (
    <>
      <label htmlFor="sheet-title">Title</label>
      <input id="sheet-title" />
      <button type="button">Save changes</button>
    </>
  );
}

describe("BottomSheet inner editor Escape handling", () => {
  it("keeps the dialog open for editors that handle Escape themselves", async () => {
    const onOpenChange = vi.fn();
    render(
      <BottomSheet open onOpenChange={onOpenChange} title="Details">
        <textarea data-escape-handled="true" aria-label="Inner editor" />
        <button type="button">Plain control</button>
      </BottomSheet>,
    );
    const editor = await screen.findByLabelText("Inner editor");
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("button", { name: "Plain control" }), {
      key: "Escape",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("BottomSheet scroll containment", () => {
  it("marks the inner scroller overscroll-contain (like SlideOver/Sidebar)", async () => {
    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const input = await screen.findByLabelText("Title");
    const scroller = input.parentElement;
    expect(scroller?.className.includes("overflow-y-auto")).toBe(true);
    expect(scroller?.className.includes("overscroll-contain")).toBe(true);
  });
});

describe("BottomSheet visualViewport keyboard handling", () => {
  it("lifts and caps the panel when the visual viewport shrinks (keyboard), restores when it grows back", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog");
    // Full visual viewport: no inline cap/offset, class defaults apply.
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.bottom).toBe("");

    // Keyboard opens: visual height 844 -> 400, page not scrolled.
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("400px");
    expect(panel.style.bottom).toBe("444px");
    expect(panel.style.transition).toBe("none");
    // Geometry: panel bottom sits at the visual viewport's bottom edge
    // and its top stays inside the visible area, so the footer button
    // is reachable above the keyboard.
    const bottomInset = Number.parseFloat(panel.style.bottom);
    const maxHeight = Number.parseFloat(panel.style.maxHeight);
    expect(844 - bottomInset).toBe(400);
    expect(maxHeight).toBeLessThanOrEqual(400);

    // Visual viewport scrolled (focused input scrolled into view):
    // the inset shrinks by offsetTop so the panel hugs the keyboard.
    await viewport.resizeTo(400, 100);
    expect(panel.style.bottom).toBe("344px");
    expect(panel.style.maxHeight).toBe("400px");

    // Keyboard closes: inline overrides clear.
    await viewport.resizeTo(844);
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.bottom).toBe("");
  });

  it("ignores a pinch-zoomed visual viewport (scale !== 1) even when shrunk", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog");

    // Pinch zoom shrinks the visual viewport without any keyboard; the
    // sheet must not lift/cap as if the keyboard were open.
    viewport.scale = 2;
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.bottom).toBe("");

    // Back at scale 1 the same shrink is a keyboard again.
    viewport.scale = 1;
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("400px");
    expect(panel.style.bottom).toBe("444px");
  });

  it("never lets a small inset grow the panel past its 88dvh cap", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog");
    await viewport.resizeTo(800);
    expect(panel.style.maxHeight).toBe(`${844 * 0.88}px`);
    expect(panel.style.bottom).toBe("44px");
  });

  it("removes visualViewport listeners on close and unmount", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);
    const addSpy = vi.spyOn(viewport, "addEventListener");
    const removeSpy = vi.spyOn(viewport, "removeEventListener");

    const { rerender, unmount } = render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    await screen.findByRole("dialog");
    expect(addSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(addSpy).toHaveBeenCalledWith("scroll", expect.any(Function));

    rerender(
      <BottomSheet open={false} onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function));

    // Reopen (fresh subscription), then unmount cleans up too.
    removeSpy.mockClear();
    rerender(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    await screen.findByRole("dialog");
    unmount();
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function));
  });

  it("is a no-op without visualViewport (older browsers / jsdom default)", async () => {
    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog");
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.bottom).toBe("");
  });

  it("disables the transform transition under prefers-reduced-motion", async () => {
    stubMatchMedia(true);
    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog");
    expect(panel.style.transition).toBe("none");
  });
});

describe("BottomSheet header", () => {
  it("shows the visible title row and close button by default", async () => {
    render(
      <BottomSheet open onOpenChange={() => undefined} title="Details">
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog", { name: "Details" });
    expect(panel).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close panel" })).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Details", hidden: true }),
    ).toBeTruthy();
  });

  it("hideHeader omits the visible title/close row but keeps the dialog title", async () => {
    render(
      <BottomSheet
        open
        onOpenChange={() => undefined}
        title="Details"
        hideHeader
      >
        {sheetBody()}
      </BottomSheet>,
    );
    const panel = await screen.findByRole("dialog", { name: "Details" });
    expect(panel).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Close panel" })).toBeNull();
    // Only the visually-hidden dialog title remains; the visible heading
    // (aria-hidden duplicate) is omitted along with the close button.
    expect(
      screen.getAllByRole("heading", { name: "Details", hidden: true }),
    ).toHaveLength(1);
  });
});

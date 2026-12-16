// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useVisualViewportKeyboard,
  visualViewportKeyboardLayout,
} from "@/lib/useVisualViewportKeyboard";

const originalVisualViewport = Object.getOwnPropertyDescriptor(
  window,
  "visualViewport",
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  "innerHeight",
);

// Controllable rAF: callbacks queue until `flushFrames()` runs them, so
// throttle/coalescing behavior is asserted deterministically.
const rafQueue = new Map<number, FrameRequestCallback>();
let nextRafId = 1;

function flushFrames() {
  const callbacks = [...rafQueue.values()];
  rafQueue.clear();
  act(() => {
    for (const callback of callbacks) callback(0);
  });
}

class MockVisualViewport extends EventTarget {
  height = 844;
  offsetTop = 0;
  scale = 1;

  resizeTo(height: number, offsetTop = 0) {
    this.height = height;
    this.offsetTop = offsetTop;
    this.dispatchEvent(new Event("resize"));
  }
}

let viewport: MockVisualViewport;

beforeEach(() => {
  viewport = new MockVisualViewport();
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: viewport,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 844,
  });
  rafQueue.clear();
  nextRafId = 1;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    rafQueue.delete(id);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  rafQueue.clear();
  if (originalVisualViewport) {
    Object.defineProperty(window, "visualViewport", originalVisualViewport);
  } else {
    delete (window as unknown as Record<string, unknown>).visualViewport;
  }
  if (originalInnerHeight) {
    Object.defineProperty(window, "innerHeight", originalInnerHeight);
  }
});

describe("visualViewportKeyboardLayout (pure)", () => {
  it("derives the keyboard inset only for a shrunk scale-1 viewport", () => {
    expect(
      visualViewportKeyboardLayout({ height: 400, offsetTop: 10, scale: 1 }, 844),
    ).toEqual({ height: 400, offsetTop: 10, innerHeight: 844, inset: 434 });
    // Not shrunk: no keyboard layout.
    expect(
      visualViewportKeyboardLayout({ height: 844, offsetTop: 0, scale: 1 }, 844),
    ).toBeNull();
    // Pinch zoom: shrunk but scale !== 1 — not a keyboard.
    expect(
      visualViewportKeyboardLayout({ height: 400, offsetTop: 0, scale: 2 }, 844),
    ).toBeNull();
    // Legacy viewports without `scale` still derive.
    expect(
      visualViewportKeyboardLayout({ height: 400, offsetTop: 0 }, 844),
    ).toEqual({ height: 400, offsetTop: 0, innerHeight: 844, inset: 444 });
  });
});

describe("useVisualViewportKeyboard", () => {
  it("rAF-throttles a burst of events into one update with the latest geometry", () => {
    const { result } = renderHook(() => useVisualViewportKeyboard(true));
    expect(result.current).toBeNull();

    // Three events before the next frame: nothing applies yet, and only
    // one frame is ever scheduled.
    viewport.resizeTo(500);
    viewport.resizeTo(450);
    viewport.resizeTo(400);
    expect(result.current).toBeNull();
    expect(rafQueue.size).toBe(1);

    flushFrames();
    expect(result.current).toEqual({
      height: 400,
      offsetTop: 0,
      innerHeight: 844,
      inset: 444,
    });
  });

  it("dedupes identical layouts (same object identity, no re-render churn)", () => {
    const { result } = renderHook(() => useVisualViewportKeyboard(true));
    viewport.resizeTo(400);
    flushFrames();
    const first = result.current;
    expect(first).not.toBeNull();

    // Same geometry again: the previous layout object is retained.
    viewport.resizeTo(400);
    flushFrames();
    expect(result.current).toBe(first);
  });

  it("cancels a pending frame on deactivate/unmount", () => {
    const { result, unmount } = renderHook(() =>
      useVisualViewportKeyboard(true),
    );
    viewport.resizeTo(400);
    expect(rafQueue.size).toBe(1);
    unmount();
    expect(rafQueue.size).toBe(0);
    flushFrames();
    expect(result.current).toBeNull();
  });

  it("returns null while inactive even if the viewport is shrunk", () => {
    viewport.height = 400;
    const { result } = renderHook(() => useVisualViewportKeyboard(false));
    expect(result.current).toBeNull();
  });
});

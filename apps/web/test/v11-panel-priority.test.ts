import { describe, expect, it } from "vitest";
import { resolvePanelKind } from "@/App";

describe("right sidebar panel resolver", () => {
  it("keeps proposal review above every tab", () => {
    expect(resolvePanelKind("p1", "calendar", null)).toBe("proposal");
    expect(resolvePanelKind("p1", "hermes", "t1")).toBe("proposal");
    expect(resolvePanelKind("p1", "task", "t1")).toBe("proposal");
  });

  it("renders the selected tab instead of stacking panels", () => {
    expect(resolvePanelKind(null, "hermes", "t1")).toBe("hermes");
    expect(resolvePanelKind(null, "task", "t1")).toBe("task");
    expect(resolvePanelKind(null, "calendar", "t1")).toBe("calendar");
  });

  it("keeps the Inspector tab even when no reminder is selected", () => {
    expect(resolvePanelKind(null, "task", null)).toBe("task");
  });
});

import { describe, expect, it } from "vitest";
import { resolvePanelKind } from "@/App";

describe("contextual rail priority", () => {
  it("keeps proposal review above Hermes and the inspector", () => {
    expect(resolvePanelKind("p1", true, "t1")).toBe("proposal");
    expect(resolvePanelKind("p1", false, "t1")).toBe("proposal");
  });

  it("keeps Hermes above the inspector", () => {
    expect(resolvePanelKind(null, true, "t1")).toBe("hermes");
  });

  it("falls back to the inspector, then the default rail", () => {
    expect(resolvePanelKind(null, false, "t1")).toBe("task");
    expect(resolvePanelKind(null, false, null)).toBe("default");
  });
});

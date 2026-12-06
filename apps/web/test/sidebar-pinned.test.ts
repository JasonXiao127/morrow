import { describe, expect, it } from "vitest";
import type { TaskList } from "@/api";
import { sortSidebarLists } from "@/components/Sidebar";

const list = (
  id: string,
  name: string,
  options: Partial<TaskList> = {},
): TaskList => ({ id, name, ...options });

describe("sidebar list ordering", () => {
  it("puts pinned lists first by pinnedOrder, then name", () => {
    const sorted = sortSidebarLists([
      list("a", "Zebra", { sortKey: "A" }),
      list("b", "Work", { pinned: true, pinnedOrder: 2, sortKey: "B" }),
      list("c", "Errands", { pinned: true, pinnedOrder: 1, sortKey: "C" }),
      list("d", "Art", { pinned: true, sortKey: "D" }),
      list("e", "Alpha", { pinned: true, sortKey: "E" }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["c", "b", "d", "e", "a"]);
  });

  it("keeps unpinned lists in sortKey order", () => {
    const sorted = sortSidebarLists([
      list("b", "Beta", { sortKey: "V2" }),
      list("a", "Alpha", { sortKey: "V1" }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["a", "b"]);
  });
});

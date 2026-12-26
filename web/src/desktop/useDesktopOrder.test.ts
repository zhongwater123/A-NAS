import { describe, expect, it } from "vitest";

import { mergeOrder, moveItem, reorderVisible } from "./useDesktopOrder";

describe("desktop icon order", () => {
  it("keeps stored order, drops unknown and duplicate IDs, and appends new apps", () => {
    expect(mergeOrder(["c", "gone", "a", "c"], ["a", "b", "c", "d"])).toEqual(["c", "a", "b", "d"]);
    expect(mergeOrder(undefined, ["a", "b"])).toEqual(["a", "b"]);
  });

  it("reorders only visible slots without losing absent remembered IDs", () => {
    const canonical = ["files", "app:hidden", "trash", "store", "settings"];
    const visible = ["files", "trash", "settings"];
    const next = reorderVisible(canonical, visible, ["settings", "files", "trash"]);
    expect(next).toEqual(["settings", "app:hidden", "files", "store", "trash"]);
    expect(mergeOrder(next, ["files", "trash", "settings", "app:hidden", "new"])).toEqual([
      "settings",
      "app:hidden",
      "files",
      "trash",
      "new",
    ]);
    expect(canonical).toEqual(["files", "app:hidden", "trash", "store", "settings"]);
  });

  it("moves an item and clamps the target index", () => {
    expect(moveItem(["a", "b", "c", "d"], "d", 1)).toEqual(["a", "d", "b", "c"]);
    expect(moveItem(["a", "b", "c"], "a", 99)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], "b", -5)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b"], "missing", 0)).toEqual(["a", "b"]);
  });
});

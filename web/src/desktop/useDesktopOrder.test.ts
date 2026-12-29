import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { desktopOrderStorageKey, mergeOrder, moveItem, useDesktopOrder } from "./useDesktopOrder";

afterEach(() => localStorage.clear());

describe("desktop icon order", () => {
  it("keeps stored order, drops unknown and duplicate IDs, and appends new apps", () => {
    expect(mergeOrder(["c", "gone", "a", "c"], ["a", "b", "c", "d"])).toEqual(["c", "a", "b", "d"]);
    expect(mergeOrder(undefined, ["a", "b"])).toEqual(["a", "b"]);
  });

  it("puts an app that arrives after the page opens where the user left it, also after a reorder without it", () => {
    localStorage.setItem(desktopOrderStorageKey, JSON.stringify(["files", "app:jellyfin", "trash", "settings"]));
    const builtIn = ["files", "trash", "settings"];
    const all = [...builtIn, "app:jellyfin"];
    const { result, rerender } = renderHook((ids: string[]) => useDesktopOrder(ids), { initialProps: builtIn });
    expect(result.current.order).toEqual(builtIn);
    rerender(all);
    expect(result.current.order).toEqual(["files", "app:jellyfin", "trash", "settings"]);

    rerender(builtIn);
    act(() => {
      result.current.setOrder(["settings", "files", "trash"]);
      result.current.save(["settings", "files", "trash"]);
    });
    expect(result.current.order).toEqual(["settings", "files", "trash"]);
    rerender(all);
    expect(result.current.order).toEqual(["settings", "app:jellyfin", "files", "trash"]);
    expect(JSON.parse(localStorage.getItem(desktopOrderStorageKey)!)).toEqual(result.current.order);
  });

  it("moves an item and clamps the target index", () => {
    expect(moveItem(["a", "b", "c", "d"], "d", 1)).toEqual(["a", "d", "b", "c"]);
    expect(moveItem(["a", "b", "c"], "a", 99)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], "b", -5)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b"], "missing", 0)).toEqual(["a", "b"]);
  });
});

import { describe, expect, it, vi } from "vitest";

import { type FileOrder, type OrderableFile, sortFiles } from "./useFileOrder";

const base: FileOrder = { sortBy: "name", direction: "ascending", pinned: new Set<string>([]), manual: [] };
const file = (id: string, name: string, kind: OrderableFile["kind"] = "directory"): OrderableFile => ({
  id,
  name,
  kind,
  modifiedAt: "2026-10-01",
  type: "报告",
  sizeBytes: 1,
});

describe("large folder ordering", () => {
  it("keeps the exact order and object identities with indexed pins across every sort", () => {
    const shared = file("a", "Item 2");
    const power = file("a", "ITEM 2");
    const pinnedFile = file("f", "Item 20", "file");
    const items = [
      shared,
      power,
      pinnedFile,
      ...Array.from({ length: 144 }, (_, i) =>
        file(String(i + 10), ["Item 2", "Item 10", "文件"][i % 3], i % 2 ? "resource" : "directory"),
      ),
      shared,
    ];
    const pins = new Set(["a", "f", "10", "a"]);
    const indexedPins = new Set([...pins, ...Array.from({ length: 32 }, (_, i) => "stale" + i)]);
    const iterate = vi.spyOn(indexedPins, Symbol.iterator);
    const manual = ["10", "f", "a", "stale", "a"];
    for (const sortBy of ["name", "modifiedAt", "type", "sizeBytes", "manual"] as const) {
      for (const direction of ["ascending", "descending"] as const) {
        const expected = sortFiles(items, { sortBy, direction, pinned: pins, manual });
        const actual = sortFiles(items, { sortBy, direction, pinned: indexedPins, manual });
        expect(actual).toHaveLength(expected.length);
        actual.forEach((item, i) => expect(item).toBe(expected[i]));
      }
    }
    expect(iterate).not.toHaveBeenCalled();
    expect(items[0]).toBe(shared);
    expect(items.at(-1)).toBe(shared);
  });

  it("never scans stale pins, regardless of the number of listed directories", () => {
    for (const count of [0, 1, 8, 16, 17, 32, 64, 65]) {
      const items = Array.from({ length: 80 }, (_, i) =>
        file("entry-" + i, "item " + (i + 1), i < count ? "directory" : "file"),
      );
      const pinned = new Set(["entry-0", ...Array.from({ length: 10_000 }, (_, i) => "stale-" + i)]);
      const iterate = vi.spyOn(pinned, Symbol.iterator);
      const expected = sortFiles(items, { ...base, pinned: new Set<string>(["entry-0"]) });
      const actual = sortFiles(items, { ...base, pinned });
      actual.forEach((item, i) => expect(item).toBe(expected[i]));
      expect(iterate).not.toHaveBeenCalled();
    }
  });

  it("looks up only directories even when every folder is pinned", () => {
    const directories = Array.from({ length: 65 }, (_, i) => file("entry-" + i, "item " + (i + 1)));
    const items = [...directories, file("file", "file", "file")];
    const pinned = new Set([...directories.map((item) => item.id), "stale", "file"]);
    const has = vi.spyOn(pinned, "has");
    expect(sortFiles(items, { ...base, pinned })).toEqual(items);
    expect(has).not.toHaveBeenCalledWith("file");
    expect(has).not.toHaveBeenCalledWith("stale");
  });

  it("builds manual ranks only for the manual sort and preserves them across automatic sorts", () => {
    const items = [file("ten", "Item 10"), file("two", "item 2"), file("two2", "ITEM 2")];
    const manual = ["ten", "two2", "two"];
    const map = vi.spyOn(manual, "map");
    const order = { ...base, manual };
    expect(sortFiles(items, order)).toEqual([items[1], items[2], items[0]]);
    expect(map).not.toHaveBeenCalled();
    expect(sortFiles(items, { ...order, sortBy: "manual" })).toEqual([items[0], items[2], items[1]]);
    expect(map).toHaveBeenCalledOnce();
    expect(manual).toEqual(["ten", "two2", "two"]);
  });

  it("returns independent arrays for empty or one-row folders", () => {
    for (const items of [[], [file("a", "a")]]) {
      const pins = new Set(Array.from({ length: 64 }, (_, i) => "pin-" + i));
      const manual = ["a", "missing"];
      const map = vi.spyOn(manual, "map");
      const result = sortFiles(items, { ...base, sortBy: "manual", pinned: pins, manual });
      expect(result).toEqual(items);
      expect(result).not.toBe(items);
      expect(map).not.toHaveBeenCalled();
    }
  });
});

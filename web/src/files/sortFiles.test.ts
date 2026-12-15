import { describe, expect, it } from "vitest";

import { type FileOrder, type OrderableFile, sortFiles } from "./useFileOrder";

const base: FileOrder = { sortBy: "name", direction: "ascending", pinned: new Set<string>(), manual: [] };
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
    const manual = ["10", "f", "a", "stale", "a"];
    for (const sortBy of ["name", "modifiedAt", "type", "sizeBytes", "manual"] as const) {
      for (const direction of ["ascending", "descending"] as const) {
        const expected = sortFiles(items, { sortBy, direction, pinned: pins, manual });
        const actual = sortFiles(items, { sortBy, direction, pinned: indexedPins, manual });
        expect(actual).toHaveLength(expected.length);
        actual.forEach((item, i) => expect(item).toBe(expected[i]));
      }
    }
    expect(items[0]).toBe(shared);
    expect(items.at(-1)).toBe(shared);
  });

  it("applies pins to directories only", () => {
    const ordinary = file("a", "A");
    const pinned = file("b", "B");
    const other = file("c", "C", "file");
    const items = [ordinary, other, pinned];
    expect(sortFiles(items, { ...base, pinned: new Set(["b", "c", "absent"]) })).toEqual([pinned, ordinary, other]);
  });

  it("preserves manual ranks across automatic sorts", () => {
    const items = [file("ten", "Item 10"), file("two", "item 2"), file("two2", "ITEM 2")];
    const manual = ["ten", "two2", "two"];
    const order = { ...base, manual };
    expect(sortFiles(items, order)).toEqual([items[1], items[2], items[0]]);
    expect(sortFiles(items, { ...order, sortBy: "manual" })).toEqual([items[0], items[2], items[1]]);
    expect(manual).toEqual(["ten", "two2", "two"]);
  });

  it("returns independent arrays for empty or one-row folders", () => {
    for (const items of [[], [file("a", "a")]]) {
      const pins = new Set(Array.from({ length: 64 }, (_, i) => "pin-" + i));
      const manual = ["a", "missing"];
      const result = sortFiles(items, { ...base, sortBy: "manual", pinned: pins, manual });
      expect(result).toEqual(items);
      expect(result).not.toBe(items);
    }
  });
});

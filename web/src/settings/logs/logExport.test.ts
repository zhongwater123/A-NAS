import { describe, expect, it, vi } from "vitest";

import type { LogRead } from "./api";
import { collectLogPages } from "./logExport";

const filters = { range: "all" as const };

describe("log export pagination", () => {
  it.each([false, true])("requests only the remaining rows at the limit (more = %s)", async (more) => {
    const list = vi.fn(async (_: typeof filters, { before, limit }: LogRead) => ({
      items: Array<number>(before === undefined ? 101 : limit).fill(1),
      next: limit === 399 ? (more ? "another" : undefined) : String(Number(before ?? 0) + 1),
    }));
    const progress = vi.fn();
    const result = await collectLogPages(list, filters, 500, new AbortController().signal, progress);
    expect(list.mock.calls.at(-1)?.[1].limit).toBe(399);
    expect(result.items).toHaveLength(5000);
    expect(result.truncated).toBe(more);
    expect(progress).toHaveBeenLastCalledWith(5000);
  });

  it("rejects a cursor cycle even when all its scanned pages are empty", async () => {
    const list = vi.fn(async (_: typeof filters, { before }: LogRead) => ({
      items: [],
      next: before === "a" ? "b" : "a",
    }));
    await expect(collectLogPages(list, filters, 500, new AbortController().signal, vi.fn())).rejects.toThrow(
      "分页游标重复",
    );
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("rejects a repeated cursor even on the page reaching the export limit", async () => {
    const list = vi.fn(async (_: typeof filters, { before, limit }: LogRead) => ({
      items: Array<number>(limit).fill(1),
      next: before === "9" ? "9" : String(Number(before ?? 0) + 1),
    }));
    await expect(collectLogPages(list, filters, 500, new AbortController().signal, vi.fn())).rejects.toThrow(
      "分页游标重复",
    );
    expect(list).toHaveBeenCalledTimes(10);
  });
});

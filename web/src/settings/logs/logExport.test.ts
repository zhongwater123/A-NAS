import { describe, expect, it, vi } from "vitest";

import { collectLogPages } from "./logExport";

describe("log export pagination", () => {
  it.each([false, true])("requests only the remaining rows at the limit (more = %s)", async (more) => {
    const read = vi.fn(async (before: string | undefined, limit: number) => ({
      items: Array<number>(before === undefined ? 101 : limit).fill(1),
      next: limit === 399 ? (more ? "another" : undefined) : String(Number(before ?? 0) + 1),
    }));
    const progress = vi.fn();
    const result = await collectLogPages(read, 500, new AbortController().signal, progress);
    expect(read.mock.calls.at(-1)?.[1]).toBe(399);
    expect(result.items).toHaveLength(5000);
    expect(result.truncated).toBe(more);
    expect(progress).toHaveBeenLastCalledWith(5000);
  });

  it("rejects a cursor cycle even when all its scanned pages are empty", async () => {
    const read = vi.fn(async (before?: string) => ({ items: [], next: before === "a" ? "b" : "a" }));
    await expect(collectLogPages(read, 500, new AbortController().signal, vi.fn())).rejects.toThrow("分页游标重复");
    expect(read).toHaveBeenCalledTimes(3);
  });
});

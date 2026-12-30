import { expect, it, vi } from "vitest";

import type { LogRead } from "./api";
import { collectLogPages } from "./logExport";

const filters = { range: "all" as const };

it.each([false, true])("exports the newest 5000 rows and says whether older ones were left out (%s)", async (more) => {
  const list = vi.fn(async (_: typeof filters, { before, limit }: LogRead) => ({
    items: Array<number>(before === undefined ? 101 : limit).fill(1),
    next: limit === 399 ? (more ? "another" : undefined) : String(Number(before ?? 0) + 1),
  }));
  const progress = vi.fn();
  const result = await collectLogPages(list, filters, 500, new AbortController().signal, progress);
  expect(result.items).toHaveLength(5000);
  expect(result.truncated).toBe(more);
  expect(progress).toHaveBeenLastCalledWith(5000);
});

it("stops at a cursor that comes again, which would read forever", async () => {
  const list = async (_: typeof filters, { before }: LogRead) => ({ items: [], next: before === "a" ? "b" : "a" });
  await expect(collectLogPages(list, filters, 500, new AbortController().signal, vi.fn())).rejects.toThrow(
    "日志分页游标重复，请刷新后重试。",
  );
});

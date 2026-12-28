import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { readFileTextPreview } from "./api";
import type { FileBrowserItem } from "./model";
import { useTextPreview } from "./useTextPreview";

vi.mock("./api", () => ({ readFileTextPreview: vi.fn() }));

const readPreview = vi.mocked(readFileTextPreview);

function pendingPreview() {
  let resolve!: (value: { content: string }) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<{ content: string }>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function item(): FileBrowserItem {
  return {
    id: "fixture-entry",
    name: "fixture.txt",
    kind: "file",
    type: "文本",
    detail: "",
    modifiedAt: "2026-01-01T00:00:00Z",
    sizeBytes: 10,
    entry: {
      id: "fixture-entry",
      spaceId: "fixture-space",
      name: "fixture.txt",
      kind: "file",
      modifiedAt: "2026-01-01T00:00:00Z",
      sizeBytes: 10,
    },
  };
}

describe("text preview retry ownership", () => {
  beforeEach(() => {
    readPreview.mockReset();
  });

  it.each([
    [
      "revision",
      (original: FileBrowserItem) => ({
        ...original,
        entry: { ...original.entry!, modifiedAt: "2026-01-02T00:00:00Z" },
      }),
    ],
    ["size", (original: FileBrowserItem) => ({ ...original, sizeBytes: 11 })],
  ] as const)("does not carry retrying state across a changed %s", async (_label, changed) => {
    const oldRetry = pendingPreview();
    const newLoad = pendingPreview();
    const newRetry = pendingPreview();
    readPreview
      .mockRejectedValueOnce(new TypeError("fixture temporarily unavailable"))
      .mockReturnValueOnce(oldRetry.promise)
      .mockReturnValueOnce(newLoad.promise)
      .mockReturnValueOnce(newRetry.promise);

    const original = item();
    const { result, rerender } = renderHook(({ shown }: { shown: FileBrowserItem }) => useTextPreview(shown, 1), {
      initialProps: { shown: original },
    });
    await waitFor(() => expect(result.current?.retry).toBeTypeOf("function"));
    const retry = result.current!.retry!;
    act(() => {
      retry();
      retry();
    });
    await waitFor(() => expect(readPreview).toHaveBeenCalledTimes(2));
    expect(result.current?.retrying).toBe(true);

    const { id, ...entryFields } = original.entry!;
    rerender({ shown: { ...original, entry: { ...entryFields, id } } });
    expect(result.current?.retrying).toBe(true);
    expect(readPreview).toHaveBeenCalledTimes(2);

    rerender({ shown: changed(original) });
    await waitFor(() => expect(readPreview).toHaveBeenCalledTimes(3));
    expect(result.current).toEqual({ id: original.id, content: undefined });

    await act(async () => oldRetry.resolve({ content: "old fixture" }));
    expect(result.current).toEqual({ id: original.id, content: undefined });

    await act(async () => newLoad.reject(new TypeError("fixture temporarily unavailable")));
    await waitFor(() => expect(result.current?.retry).toBeTypeOf("function"));
    act(() => result.current!.retry!());
    await waitFor(() => expect(readPreview).toHaveBeenCalledTimes(4));
    expect(result.current?.retrying).toBe(true);

    await act(async () => newRetry.resolve({ content: "new fixture" }));
    await waitFor(() => expect(result.current).toEqual({ id: original.id, content: "new fixture" }));
    expect(readPreview).toHaveBeenCalledTimes(4);
  });
});

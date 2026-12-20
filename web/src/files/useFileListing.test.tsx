import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileEntry, Volume } from "../api.generated";
import * as settingsApi from "../settings/api";
import * as api from "./api";
import { announceRestored } from "./changes";
import { useFileListing } from "./useFileListing";

const entry = (id: string): FileEntry => ({
  id,
  spaceId: "space:a",
  name: id,
  kind: "file",
  sizeBytes: 1,
  modifiedAt: "2026-10-26T00:00:00Z",
});

function pendingList() {
  let resolve!: (items: FileEntry[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<FileEntry[]>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  vi.mocked(api.listEntries).mockReturnValueOnce(promise);
  return { resolve, reject };
}

beforeEach(() => {
  vi.spyOn(api, "listSpaces").mockResolvedValue([
    { id: "space:a", kind: "shared", name: "A", createdAt: "2026-10-26T00:00:00Z" },
    { id: "space:b", kind: "shared", name: "B", createdAt: "2026-10-26T00:00:00Z" },
  ]);
  vi.spyOn(settingsApi, "listVolumes").mockResolvedValue([]);
  vi.spyOn(api, "listEntries").mockResolvedValue([]);
});

afterEach(() => vi.restoreAllMocks());

describe("file listing request lifetime", () => {
  it.each(["success", "failure"])(
    "lets only the latest capacity read update state after a late %s",
    async (outcome) => {
      let resolve!: (items: Volume[]) => void;
      let reject!: (error: Error) => void;
      const delayed = new Promise<Volume[]>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      const volume: Volume = {
        id: "volume:data",
        diskIds: [],
        layout: "single",
        state: "available",
        capacityBytes: 100,
        availableBytes: 70,
      };
      const read = vi.mocked(settingsApi.listVolumes);
      read
        .mockReturnValueOnce(delayed)
        .mockResolvedValueOnce([volume])
        .mockRejectedValueOnce(new Error("current failure"));
      const { result, unmount } = renderHook(() => useFileListing());
      const initial = read.mock.calls[0][0];
      await act(async () => result.current.refreshVolume());
      expect(initial?.aborted).toBe(true);
      await act(async () => {
        if (outcome === "success") resolve([{ ...volume, availableBytes: 30 }]);
        else reject(new Error("old failure"));
      });
      expect(result.current.volume).toEqual(volume);
      await act(async () => result.current.refreshVolume());
      expect(result.current.volume).toBeUndefined();
      const latest = read.mock.calls[2][0];
      unmount();
      expect(latest?.aborted).toBe(true);
    },
  );

  it("drops the old trail before falling back to another space", async () => {
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(result.current.spaceID).toBe("space:a"));
    act(() => result.current.setTrail([{ id: "only-in-a", name: "A" }]));
    vi.mocked(api.listSpaces).mockResolvedValue([result.current.spaces[1]]);
    vi.mocked(api.listEntries).mockClear();
    await act(async () => {
      await result.current.loadSpaces();
    });
    expect(result.current.trail).toEqual([]);
    expect(vi.mocked(api.listEntries).mock.calls.map(([space, parent]) => [space, parent])).toEqual([["space:b", ""]]);
  });

  it.each(["folder", "space"])("ignores a late success after changing %s", async (destination) => {
    const old = pendingList();
    const current = pendingList();
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    act(() => {
      if (destination === "folder") result.current.setTrail([{ id: "folder:b", name: "B" }]);
      else result.current.setSpaceID("space:b");
    });
    await act(async () => current.resolve([entry("current")]));
    await act(async () => old.resolve([entry("obsolete")]));
    expect(result.current.entries.map((item) => item.id)).toEqual(["current"]);
    expect(result.current.loading).toBe(false);
    expect(result.current.listingError).toBe("");
  });

  it.each(["success", "failure"])("keeps the current request loading when an old %s arrives", async (outcome) => {
    const old = pendingList();
    const current = pendingList();
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    act(() => result.current.setTrail([{ id: "folder:b", name: "B" }]));
    await act(async () => {
      if (outcome === "success") old.resolve([entry("obsolete")]);
      else old.reject(new Error("obsolete failure"));
    });
    expect(result.current.entries).toEqual([]);
    expect(result.current.listingError).toBe("");
    expect(result.current.loading).toBe(true);
    await act(async () => current.reject(new Error("current failure")));
    expect(result.current.listingError).toBe("请求失败，请稍后重试");
    expect(result.current.loading).toBe(false);
  });

  it("clears the previous folder while loading and when no space remains", async () => {
    vi.mocked(api.listEntries).mockResolvedValueOnce([entry("old-folder-file")]);
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(result.current.entries).toHaveLength(1));
    const pending = pendingList();
    act(() => result.current.setTrail([{ id: "folder:b", name: "B" }]));
    expect(result.current.entries).toEqual([]);
    expect(result.current.loading).toBe(true);
    act(() => result.current.setSpaceID(""));
    await act(async () => pending.resolve([entry("obsolete")]));
    expect(result.current.entries).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it("ignores an earlier visit after navigating A to B to A", async () => {
    const firstA = pendingList();
    const b = pendingList();
    const secondA = pendingList();
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    act(() => result.current.setSpaceID("space:b"));
    act(() => result.current.setSpaceID("space:a"));
    await act(async () => secondA.resolve([entry("new-a")]));
    await act(async () => b.reject(new Error("old-b")));
    await act(async () => firstA.resolve([entry("old-a")]));
    expect(result.current.entries.map((item) => item.id)).toEqual(["new-a"]);
    expect(result.current.listingError).toBe("");
  });

  it("refreshes the open folder even through a callback retained by an earlier operation", async () => {
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    const afterOperation = result.current.reload;
    act(() => result.current.setTrail([{ id: "folder:b", name: "B" }]));
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(2));
    act(() => {
      void afterOperation();
    });
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(3));
    expect(api.listEntries).toHaveBeenLastCalledWith("space:a", "folder:b", expect.any(AbortSignal));
  });

  it("reads the open folder once after files are put back into its space", async () => {
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(result.current.listingFresh).toBe(true));
    vi.mocked(api.listEntries).mockResolvedValue([entry("restored")]);
    vi.useFakeTimers();
    try {
      act(() => announceRestored("space:b"));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(api.listEntries).toHaveBeenCalledTimes(1);
      act(() => {
        announceRestored("space:a");
        announceRestored("space:a");
      });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(api.listEntries).toHaveBeenCalledTimes(2);
      expect(result.current.entries.map((item) => item.id)).toEqual(["restored"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the old refresh and keeps the newest result for the same folder", async () => {
    const old = pendingList();
    const current = pendingList();
    const { result } = renderHook(() => useFileListing(), { wrapper: StrictMode });
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    act(() => {
      void result.current.reload();
    });
    const first = vi.mocked(api.listEntries).mock.calls[0][2];
    const latest = vi.mocked(api.listEntries).mock.calls[1][2];
    expect(first?.aborted).toBe(true);
    expect(latest?.aborted).toBe(false);
    await act(async () => current.resolve([entry("refreshed")]));
    await act(async () => old.resolve([entry("obsolete")]));
    expect(result.current.entries.map((item) => item.id)).toEqual(["refreshed"]);
  });
});

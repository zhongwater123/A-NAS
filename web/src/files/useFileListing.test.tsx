import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APIError } from "../api/client";
import type { FileEntry, Volume } from "../api.generated";
import * as settingsApi from "../settings/api";
import { deferred } from "../test/deferred";
import { transferStore } from "../transfers/store";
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
  const { promise: started, resolve: start } = deferred();
  vi.mocked(api.listEntries).mockImplementationOnce(() => {
    start();
    return promise;
  });
  return { resolve, reject, started };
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
    await waitFor(() =>
      expect(api.listEntries).toHaveBeenLastCalledWith("space:a", "only-in-a", expect.any(AbortSignal)),
    );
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
    await b.started;
    act(() => result.current.setSpaceID("space:a"));
    await secondA.started;
    await act(async () => secondA.resolve([entry("new-a")]));
    await waitFor(() => expect(result.current.entries.map(({ id }) => id)).toEqual(["new-a"]));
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

  it.each([
    { name: "missing items", items: undefined },
    { name: "null items", items: null },
    { name: "null item", items: [null] },
  ])("clears unavailable capacity without rejecting for $name", async ({ items }) => {
    const current: Volume = {
      id: "volume:data",
      diskIds: [],
      layout: "single",
      state: "available",
      availableBytes: 10,
    };
    vi.mocked(settingsApi.listVolumes).mockResolvedValueOnce([current]);
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(result.current.volume).toEqual(current));
    vi.mocked(settingsApi.listVolumes).mockResolvedValueOnce(items as unknown as Volume[]);
    await act(async () => {
      await expect(result.current.refreshVolume()).resolves.toBeUndefined();
    });
    expect(result.current.volume).toBeUndefined();
  });

  it("retires a volume read from the first StrictMode effect lifetime", async () => {
    let finish!: (volumes: Volume[]) => void;
    const current: Volume = {
      id: "volume:data",
      diskIds: [],
      layout: "single",
      state: "available",
      availableBytes: 10,
    };
    vi.mocked(settingsApi.listVolumes)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce([current]);
    const { result, unmount } = renderHook(() => useFileListing(), { wrapper: StrictMode });
    await waitFor(() => expect(result.current.volume).toEqual(current));
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
    await act(async () => finish([{ ...current, availableBytes: 0 }]));
    expect(result.current.volume).toEqual(current);
    const refresh = result.current.refreshVolume;
    unmount();
    await refresh();
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
  });

  it("cancels the old refresh and keeps the newest result for the same folder", async () => {
    const old = pendingList();
    const current = pendingList();
    const { result } = renderHook(() => useFileListing(), { wrapper: StrictMode });
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    act(() => {
      void result.current.reload();
    });
    await current.started;
    const first = vi.mocked(api.listEntries).mock.calls[0][2];
    const latest = vi.mocked(api.listEntries).mock.calls[1][2];
    expect(first?.aborted).toBe(true);
    expect(latest?.aborted).toBe(false);
    await act(async () => current.resolve([entry("refreshed")]));
    await act(async () => old.resolve([entry("obsolete")]));
    await waitFor(() => expect(result.current.entries.map((item) => item.id)).toEqual(["refreshed"]));
  });
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function openFolder() {
  vi.mocked(api.listEntries).mockResolvedValueOnce([entry("original")]);
  const view = renderHook(() => useFileListing(), { wrapper: StrictMode });
  await waitFor(() => expect(view.result.current.listingFresh).toBe(true));
  vi.mocked(api.listEntries).mockClear();
  vi.mocked(settingsApi.listVolumes).mockClear();
  vi.useFakeTimers();
  return view;
}

describe("automatic directory refresh", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("bounds the wait during continuous same-space uploads and folds a final burst into one read", async () => {
    const uploads = vi.spyOn(transferStore, "onUploaded");
    const { result } = await openFolder();
    const uploaded = uploads.mock.calls[uploads.mock.calls.length - 1][0];
    const first = pendingList();
    vi.mocked(api.listEntries).mockResolvedValue([entry("latest")]);
    act(() => result.current.setError("operation error"));
    for (let index = 0; index < 20; index++) {
      act(() => uploaded({ spaceId: "space:a", spaceKind: "shared", parentId: "nested", folders: [] }));
      expect(api.listEntries).not.toHaveBeenCalled();
      await advance(100);
    }
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ loading: false, listingFresh: false, entries: [entry("original")] });

    act(() => {
      for (let i = 0; i < 1000; i++) announceRestored("space:a");
    });
    await act(async () => first.resolve([entry("intermediate")]));
    await advance(399);
    expect(result.current).toMatchObject({ listingFresh: false, entries: [entry("intermediate")] });
    await advance(1);
    await advance(2000);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ listingFresh: true, entries: [entry("latest")], error: "operation error" });
  });

  it("shows progress when reads take longer than the interval between restores", async () => {
    const { result } = await openFolder();
    let started = 0;
    let finished = 0;
    vi.mocked(api.listEntries).mockImplementation(() => {
      started++;
      return new Promise((resolve) => setTimeout(() => resolve([entry(String(++finished))]), 800));
    });
    for (let index = 0; index < 30; index++) {
      act(() => announceRestored("space:a"));
      await advance(500);
      expect(started - finished).toBeLessThanOrEqual(1);
    }
    expect(finished).toBeGreaterThan(0);
    expect(result.current).toMatchObject({ loading: false, entries: [entry(String(finished))] });
    await advance(2000);
    expect(vi.mocked(api.listEntries).mock.calls.every(([, , signal]) => !signal?.aborted)).toBe(true);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(started);
    expect(result.current).toMatchObject({ listingFresh: true, entries: [entry(String(started))] });
  });

  it("waits out a slow first read and retries a failed refresh only for a new arrival", async () => {
    const initial = pendingList();
    const refresh = pendingList();
    const { result } = renderHook(() => useFileListing());
    await waitFor(() => expect(api.listEntries).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    act(() => announceRestored("space:a"));
    await advance(2500);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(true);
    await act(async () => initial.resolve([entry("old")]));
    expect(result.current).toMatchObject({ loading: false, listingFresh: false, entries: [entry("old")] });
    await act(async () => refresh.reject(new Error("unavailable")));
    await advance(3000);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
    expect(result.current.listingError).toBeTruthy();
    expect(result.current.listingFresh).toBe(false);
    const retry = pendingList();
    act(() => announceRestored("space:a"));
    await advance(400);
    act(() => announceRestored("space:a"));
    await advance(400);
    expect(api.listEntries).toHaveBeenCalledTimes(3);
    await act(async () => retry.reject(new Error("still unavailable")));
    expect(api.listEntries).toHaveBeenCalledTimes(4);
    expect(result.current).toMatchObject({ listingFresh: true, listingError: "", entries: [] });
  });

  it.each(["space", "folder"])("discards pending timers on %s changes, revisit and unmount", async (kind) => {
    const { result, unmount } = await openFolder();
    const b = pendingList();
    const again = pendingList();
    act(() => announceRestored("space:a"));
    act(() => {
      if (kind === "space") result.current.setSpaceID("space:b");
      else result.current.setTrail([{ id: "b", name: "B" }]);
    });
    await advance(2500);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.listEntries).mock.calls[0][2]?.aborted).toBe(false);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    act(() => announceRestored(result.current.spaceID));
    act(() => {
      if (kind === "space") result.current.setSpaceID("space:a");
      else result.current.setTrail([]);
    });
    await act(async () => again.resolve([entry("revisited")]));
    await act(async () => b.reject(new Error("stale")));
    await advance(2500);
    expect(result.current).toMatchObject({ listingFresh: true, entries: [entry("revisited")] });
    act(() => announceRestored("space:a"));
    // This navigation leaves a deferred volume read behind, which belongs
    // to the hook rather than to the directory we just left.
    const left = pendingList();
    act(() => result.current.setTrail([{ id: "left", name: "Left" }]));
    await left.started;
    const signal = vi.mocked(api.listEntries).mock.lastCall?.[2];
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => left.resolve([entry("obsolete")]));
    act(() => announceRestored("space:a"));
    await advance(2500);
    expect(api.listEntries).toHaveBeenCalledTimes(3);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
  });

  it.each(["deferred", "explicit"])(
    "keeps capacity dirty when a due directory refresh is retired (%s)",
    async (source) => {
      const { result } = await openFolder();
      const slow = pendingList();
      act(() => result.current.reload());
      act(() => announceRestored("space:a"));
      await advance(400);
      expect(api.listEntries).toHaveBeenCalledTimes(1);
      expect(settingsApi.listVolumes).not.toHaveBeenCalled();

      act(() => result.current.setTrail([{ id: "b", name: "B" }]));
      if (source === "explicit") {
        await act(() => result.current.refreshVolume());
        expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
      }
      await advance(2500);
      await act(async () => slow.resolve([entry("obsolete")]));
      expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.listEntries).mock.calls.map(([, parent]) => parent)).toEqual(["", "b"]);
      expect(result.current).toMatchObject({ listingFresh: true, entries: [] });
    },
  );

  it("lets an explicit reload supersede a slow automatic read and its queued follow-up", async () => {
    const { result } = await openFolder();
    const automatic = pendingList();
    const explicit = pendingList();
    act(() => announceRestored("space:a"));
    await advance(400);
    act(() => announceRestored("space:a"));
    await advance(400);
    act(() => result.current.reload());
    expect(vi.mocked(api.listEntries).mock.calls[0][2]?.aborted).toBe(true);
    await act(async () => explicit.resolve([entry("explicit")]));
    await act(async () => automatic.resolve([entry("obsolete")]));
    await advance(3000);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ listingFresh: true, entries: [entry("explicit")] });
  });

  it("does not block directory reads or lose newer capacity to a late volume response", async () => {
    const { result } = await openFolder();
    let fail!: (error: Error) => void;
    vi.mocked(settingsApi.listVolumes)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          fail = reject;
        }),
      )
      .mockResolvedValueOnce([
        { id: "volume:data", diskIds: [], layout: "single", state: "available", availableBytes: 10 },
      ]);
    act(() => announceRestored("space:a"));
    await advance(400);
    expect(result.current.listingFresh).toBe(true);
    act(() => announceRestored("space:a"));
    await advance(400);
    await act(async () => fail(new Error("stale")));
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
    expect(result.current.volume?.availableBytes).toBe(10);
  });
});

describe("listing with a native query", () => {
  afterEach(() => vi.useRealTimers());

  it("reads over the LAN even when reported offline and does not re-read on focus or reconnect", async () => {
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    focusManager.setFocused(false);
    try {
      const first = pendingList();
      const { result, unmount } = renderHook(() => useFileListing());
      await first.started;
      await act(async () => first.reject(new APIError(503, "volume_unavailable")));
      await waitFor(() => expect(result.current.listingError).toContain("数据卷当前不可用"));
      expect(result.current.listingFresh).toBe(false);

      act(() => {
        onlineManager.setOnline(true);
        focusManager.setFocused(true);
      });
      expect(api.listEntries).toHaveBeenCalledTimes(1);
      const manual = pendingList();
      act(() => result.current.reload());
      await manual.started;
      await act(async () => manual.resolve([entry("first confirmed read")]));
      await waitFor(() => expect(result.current.entries).toEqual([entry("first confirmed read")]));
      expect(result.current.listingFresh).toBe(true);
      expect(api.listEntries).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      onlineManager.setOnline(wasOnline);
      focusManager.setFocused(undefined);
    }
  });

  it.each([
    [503, "volume_unavailable", "数据卷当前不可用"],
    [403, "forbidden", "没有权限"],
    [404, "not_found", "已不存在"],
  ] as const)("retains only the current directory's rows after explicit same-scope %s", async (status, code, copy) => {
    const { result } = await openFolder();
    const prior = result.current.entries;
    const failed = pendingList();
    act(() => result.current.reload());
    await failed.started;
    expect(result.current.entries).toBe(prior);
    expect(result.current.loading).toBe(true);
    expect(result.current.listingFresh).toBe(false);
    await act(async () => failed.reject(new APIError(status, code)));
    await advance(1);
    expect(result.current.listingError).toContain(copy);
    expect(result.current.entries).toBe(prior);
    expect(result.current.listingFresh).toBe(false);
    await advance(5000);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    const elsewhere = pendingList();
    act(() => result.current.setTrail([{ id: "other", name: "Same shown name" }]));
    await elsewhere.started;
    expect(result.current.entries).toEqual([]);
    expect(result.current.listingError).toBe("");
    await act(async () => elsewhere.resolve([entry("other-folder")]));
    await advance(1);
    expect(result.current.entries).toEqual([entry("other-folder")]);
    expect(result.current.listingFresh).toBe(true);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
  });
});

describe("minimized automatic refresh", () => {
  afterEach(() => vi.useRealTimers());

  it("lets admitted reads settle without starting the hidden follow-up until shown", async () => {
    const view = renderHook(({ shown }) => useFileListing(false, shown), { initialProps: { shown: true } });
    await waitFor(() => expect(view.result.current.listingFresh).toBe(true));
    vi.mocked(api.listEntries).mockClear();
    vi.mocked(settingsApi.listVolumes).mockClear();
    vi.useFakeTimers();
    const first = pendingList();
    act(() => announceRestored("space:a"));
    await advance(400);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    view.rerender({ shown: false });
    act(() => announceRestored("space:a"));
    expect(view.result.current.listingFresh).toBe(false);
    await act(async () => first.resolve([entry("admitted")]));
    await advance(3000);
    expect(view.result.current.entries).toEqual([entry("admitted")]);
    expect(view.result.current.listingFresh).toBe(false);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    vi.mocked(api.listEntries).mockResolvedValue([entry("latest")]);
    view.rerender({ shown: true });
    await advance(1000);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({ listingFresh: true, entries: [entry("latest")] });
  });

  it("retains shared capacity but discards the old directory duty after explicit hidden navigation", async () => {
    const view = renderHook(({ shown }) => useFileListing(false, shown), { initialProps: { shown: true } });
    await waitFor(() => expect(view.result.current.listingFresh).toBe(true));
    vi.mocked(api.listEntries).mockClear();
    vi.mocked(settingsApi.listVolumes).mockClear();
    vi.useFakeTimers();
    view.rerender({ shown: false });
    act(() => announceRestored("space:a"));
    await advance(1000);
    expect(api.listEntries).not.toHaveBeenCalled();
    expect(settingsApi.listVolumes).not.toHaveBeenCalled();
    act(() => view.result.current.setSpaceID("space:b"));
    await advance(1000);
    expect(vi.mocked(api.listEntries).mock.calls.map(([space]) => space)).toEqual(["space:b"]);
    expect(settingsApi.listVolumes).not.toHaveBeenCalled();
    act(() => announceRestored("space:a"));
    view.rerender({ shown: true });
    await advance(1000);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    expect(view.result.current.listingFresh).toBe(true);
  });

  it("a hidden explicit refresh covers the dirty shared capacity and a close retires the pending directory", async () => {
    const view = renderHook(({ shown }) => useFileListing(false, shown), { initialProps: { shown: true } });
    await waitFor(() => expect(view.result.current.listingFresh).toBe(true));
    vi.mocked(api.listEntries).mockClear();
    vi.mocked(settingsApi.listVolumes).mockClear();
    vi.useFakeTimers();
    view.rerender({ shown: false });
    act(() => announceRestored("space:a"));
    await act(() => view.result.current.refreshVolume());
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    expect(api.listEntries).not.toHaveBeenCalled();
    view.unmount();
    await advance(3000);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    expect(api.listEntries).not.toHaveBeenCalled();
  });
});

it("does not add a refresh on an empty minimize and resumes a pending quiet-period change once", async () => {
  const view = renderHook(({ shown }) => useFileListing(false, shown), { initialProps: { shown: true } });
  await waitFor(() => expect(view.result.current.listingFresh).toBe(true));
  vi.mocked(api.listEntries).mockClear();
  vi.mocked(settingsApi.listVolumes).mockClear();
  vi.useFakeTimers();
  try {
    view.rerender({ shown: false });
    view.rerender({ shown: true });
    await advance(1000);
    expect(api.listEntries).not.toHaveBeenCalled();
    expect(settingsApi.listVolumes).not.toHaveBeenCalled();
    act(() => announceRestored("space:a"));
    await advance(100);
    view.rerender({ shown: false });
    await advance(100);
    view.rerender({ shown: true });
    await advance(1000);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

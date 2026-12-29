import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APIError } from "../api/client";
import type { FileEntry, Volume } from "../api.generated";
import * as settingsApi from "../settings/api";
import { deferred } from "../test/deferred";
import { entry, sharedSpace, space, volume } from "../test/handlers/files";
import { transferStore } from "../transfers/store";
import * as api from "./api";
import { announceRestored } from "./changes";
import { useFileListing } from "./useFileListing";

type Listing = ReturnType<typeof useFileListing>;
const other = space("space:other");
const elsewhere = { id: "folder:other", name: "另一处" };
const [original, latest, obsolete] = ["original", "latest", "obsolete"].map((name) => entry(name));
const free = (availableBytes: number) => [volume({ availableBytes })];

beforeEach(() => {
  vi.spyOn(api, "listSpaces").mockResolvedValue([sharedSpace, other]);
  vi.spyOn(api, "listEntries").mockResolvedValue([original]);
  vi.spyOn(settingsApi, "listVolumes").mockResolvedValue(free(100));
});
afterEach(() => vi.restoreAllMocks());

// pendingList holds the next read of a folder, pendingVolumes the next one of
// the capacity.
function pendingList() {
  const list = deferred<FileEntry[]>();
  vi.mocked(api.listEntries).mockReturnValueOnce(list.promise);
  return list;
}
function pendingVolumes() {
  const volumes = deferred<Volume[]>();
  vi.mocked(settingsApi.listVolumes).mockReturnValueOnce(volumes.promise);
  return volumes;
}
const settle = (change: () => void) => act(async () => change());
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

// open shows the shared space once its files are listed. Timers are fake from then on.
async function open() {
  const uploads = vi.spyOn(transferStore, "onUploaded");
  const view = renderHook(() => useFileListing());
  await waitFor(() => expect(view.result.current.listingFresh).toBe(true));
  vi.mocked(api.listEntries).mockClear();
  vi.mocked(settingsApi.listVolumes).mockClear();
  vi.useFakeTimers();
  // uploaded tells the hook that a file arrived somewhere in the shared space.
  const uploaded = () =>
    act(() =>
      uploads.mock.lastCall![0]({ spaceId: sharedSpace.id, spaceKind: "shared", parentId: "nested", folders: [] }),
    );
  return { ...view, uploaded };
}

describe("reading the open folder", () => {
  it("starts at the root of another space when the open one is gone", async () => {
    const { result } = await open();
    await settle(() => result.current.setTrail([elsewhere]));
    vi.mocked(api.listSpaces).mockResolvedValue([other]);
    vi.mocked(api.listEntries).mockClear();
    await act(() => result.current.loadSpaces());
    expect(result.current.trail).toEqual([]);
    expect(vi.mocked(api.listEntries).mock.calls.map(([id, parent]) => [id, parent])).toEqual([[other.id, ""]]);
  });

  it.each<{ to: string; late: "success" | "failure"; go: (listing: Listing) => void }>([
    { to: "another folder", late: "success", go: (listing) => listing.setTrail([elsewhere]) },
    { to: "another space", late: "failure", go: (listing) => listing.setSpaceID(other.id) },
    { to: "the same folder again", late: "success", go: (listing) => listing.reload() },
  ])("ignores a late $late of the read before going to $to", async ({ late, go }) => {
    const { result } = await open();
    const before = pendingList();
    const current = pendingList();
    await settle(() => result.current.reload());
    await settle(() => go(result.current));
    await settle(() => (late === "success" ? before.resolve([obsolete]) : before.reject(new Error("obsolete"))));
    expect(result.current).toMatchObject({ loading: true, listingError: "" });
    expect(result.current.entries).not.toContain(obsolete);
    await settle(() => current.resolve([latest]));
    expect(result.current).toMatchObject({ loading: false, listingFresh: true, entries: [latest] });
  });

  it("keeps the rows of a failed refresh, but shows none of them in another folder", async () => {
    const { result } = await open();
    vi.mocked(api.listEntries).mockRejectedValueOnce(new APIError(503, "volume_unavailable"));
    await settle(() => result.current.reload());
    expect(result.current).toMatchObject({
      listingError: "数据卷当前不可用，请检查存储状态后重试",
      listingFresh: false,
      entries: [original],
    });
    pendingList();
    await settle(() => result.current.setTrail([elsewhere]));
    expect(result.current).toMatchObject({ loading: true, listingError: "", entries: [] });
  });

  it("reads over the LAN although the browser is offline, and not again on focus or reconnect", async () => {
    onlineManager.setOnline(false);
    focusManager.setFocused(false);
    try {
      const { result } = await open();
      expect(result.current.entries).toEqual([original]);
      await settle(() => {
        onlineManager.setOnline(true);
        focusManager.setFocused(true);
      });
      expect(api.listEntries).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
      focusManager.setFocused(undefined);
    }
  });
});

describe("files that arrive in the open space", () => {
  it("are listed once after restores, and those of another space not at all", async () => {
    const { result } = await open();
    vi.mocked(api.listEntries).mockResolvedValue([latest]);
    act(() => announceRestored(other.id));
    await advance(3000);
    expect(api.listEntries).not.toHaveBeenCalled();
    act(() => announceRestored(sharedSpace.id));
    act(() => announceRestored(sharedSpace.id));
    await advance(3000);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    expect(result.current.entries).toEqual([latest]);
  });

  it("are listed every two seconds while uploads go on, and once more after the last", async () => {
    const { result, uploaded } = await open();
    act(() => result.current.setError("operation error"));
    const first = pendingList();
    vi.mocked(api.listEntries).mockResolvedValue([latest]);
    for (let index = 0; index < 20; index++) {
      expect(api.listEntries).not.toHaveBeenCalled();
      uploaded();
      await advance(100);
    }
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    // The rows stay while they are read again; writes wait for a fresh list.
    expect(result.current).toMatchObject({ loading: false, listingFresh: false, entries: [original] });
    uploaded();
    await settle(() => first.resolve([obsolete]));
    await advance(399);
    expect(result.current).toMatchObject({ listingFresh: false, entries: [obsolete] });
    await advance(3000);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ listingFresh: true, entries: [latest], error: "operation error" });
  });

  it("wait for a slow read to end, and repeat a failed one", async () => {
    const { result, uploaded } = await open();
    const slow = pendingList();
    await settle(() => result.current.reload());
    uploaded();
    await advance(3000);
    expect(api.listEntries).toHaveBeenCalledTimes(1);
    vi.mocked(api.listEntries).mockRejectedValueOnce(new APIError(503, "volume_unavailable"));
    await settle(() => slow.resolve([original]));
    await advance(3000);
    expect(api.listEntries).toHaveBeenCalledTimes(2);
    expect(result.current.listingError).toBe("数据卷当前不可用，请检查存储状态后重试");
    vi.mocked(api.listEntries).mockResolvedValue([latest]);
    uploaded();
    await advance(400);
    expect(result.current).toMatchObject({ listingFresh: true, listingError: "", entries: [latest] });
  });
});

describe("the capacity of the data volume", () => {
  it("is that of the latest read, and unknown when it fails", async () => {
    const { result } = await open();
    const before = pendingVolumes();
    await settle(() => void result.current.refreshVolume());
    vi.mocked(settingsApi.listVolumes).mockResolvedValueOnce(free(70));
    await act(() => result.current.refreshVolume());
    await settle(() => before.resolve(free(30)));
    expect(result.current.volume?.availableBytes).toBe(70);
    vi.mocked(settingsApi.listVolumes).mockRejectedValueOnce(new Error("unavailable"));
    await act(() => result.current.refreshVolume());
    expect(result.current.volume).toBeUndefined();
  });

  it("is read one at a time while files arrive, and once more after the last", async () => {
    const { result, uploaded } = await open();
    const slow = pendingVolumes();
    vi.mocked(settingsApi.listVolumes).mockResolvedValue(free(60));
    for (let index = 0; index < 3; index++) {
      uploaded();
      await advance(400);
    }
    expect(result.current.listingFresh).toBe(true);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(1);
    await settle(() => slow.resolve(free(80)));
    await advance(3000);
    expect(settingsApi.listVolumes).toHaveBeenCalledTimes(2);
    expect(result.current.volume?.availableBytes).toBe(60);
  });

  it.each<{ to: string; go: (listing: Listing) => void }>([
    { to: "folder", go: (listing) => listing.setTrail([elsewhere]) },
    { to: "space", go: (listing) => listing.setSpaceID(other.id) },
  ])("is read after files arrived although another $to was opened since", async ({ go }) => {
    const { result, uploaded } = await open();
    vi.mocked(settingsApi.listVolumes).mockResolvedValue(free(60));
    uploaded();
    await settle(() => go(result.current));
    await advance(3000);
    expect(result.current.volume?.availableBytes).toBe(60);
  });
});

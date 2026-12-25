import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { Volume } from "../api.generated";
import * as settingsAPI from "../settings/api";
import { folder, sharedSpace, space, volume } from "../test/handlers/files";
import { transferStore } from "../transfers/store";
import * as api from "./api";
import { useFileListing } from "./useFileListing";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("probes automatic capacity read concurrency without changing exact-directory invalidation", async () => {
  vi.spyOn(api, "listSpaces").mockResolvedValue([sharedSpace]);
  const listing = vi.spyOn(api, "listEntries").mockResolvedValue([]);
  const capacity = vi.spyOn(settingsAPI, "listVolumes").mockResolvedValue([volume({ availableBytes: 10_000 })]);
  const subscribed = vi.spyOn(transferStore, "onUploaded");
  const opened = folder("测试目录");
  const path = [{ id: opened.id, name: opened.name }];
  const view = renderHook(useFileListing);
  const { result } = view;
  await waitFor(() =>
    expect(result.current.listingFresh && result.current.volume?.availableBytes === 10_000).toBe(true),
  );
  await act(() => result.current.setTrail(path));
  await waitFor(() => expect(result.current.listingFresh && result.current.parentID === opened.id).toBe(true));
  const uploaded = subscribed.mock.lastCall?.[0];
  if (!uploaded) throw new Error("upload hook not subscribed");
  listing.mockClear();
  capacity.mockClear();
  let active = 0;
  let peak = 0;
  let started = 0;
  let settled = 0;
  let freshCapacitySamples = 0;
  let staleDirectorySamples = 0;
  listing.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([]), 800)));
  capacity.mockImplementation(() => {
    const sample = ++started;
    peak = Math.max(peak, ++active);
    return new Promise((resolve) => {
      setTimeout(() => {
        active--;
        settled++;
        resolve([volume({ availableBytes: 10_000 - sample })]);
      }, 1_800);
    });
  });
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 30; i++) {
      act(() => uploaded({ spaceId: sharedSpace.id, spaceKind: sharedSpace.kind, parentId: opened.id, folders: path }));
      await act(() => vi.advanceTimersByTimeAsync(500));
      if (result.current.volume?.availableBytes !== 10_000) freshCapacitySamples++;
      if (!result.current.listingFresh) staleDirectorySamples++;
    }
    const during = result.current.volume?.availableBytes;
    await act(() => vi.advanceTimersByTimeAsync(7000));
    const measured = {
      directoryGETs: listing.mock.calls.length,
      abortedDirectoryGETs: listing.mock.calls.filter(([, , signal]) => signal?.aborted).length,
      volumeGETs: started,
      settled,
      peak,
      freshCapacitySamples,
      staleDirectorySamples,
      during,
      final: result.current.volume?.availableBytes,
    };
    expect(listing.mock.calls.every(([id, folderId]) => id === sharedSpace.id && folderId === opened.id)).toBe(true);
    expect(result.current.listingFresh).toBe(true);
    expect(result.current.volume?.availableBytes).toBe(10_000 - started);
    expect(measured, JSON.stringify(measured)).toMatchObject({
      peak: 1,
      directoryGETs: 19,
      abortedDirectoryGETs: 0,
    });
    expect(freshCapacitySamples, JSON.stringify(measured)).toBeGreaterThan(0);
    expect(started, JSON.stringify(measured)).toBeLessThan(19);
  } finally {
    view.unmount();
  }
});

function pendingCapacity() {
  let resolve!: (volumes: Volume[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Volume[]>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function center() {
  const second = space("space:second");
  vi.spyOn(api, "listSpaces").mockResolvedValue([sharedSpace, second]);
  vi.spyOn(api, "listEntries").mockResolvedValue([]);
  const capacity = vi.spyOn(settingsAPI, "listVolumes").mockResolvedValue([volume({ availableBytes: 10_000 })]);
  const subscribed = vi.spyOn(transferStore, "onUploaded");
  const view = renderHook(useFileListing);
  await waitFor(() =>
    expect(view.result.current.listingFresh && view.result.current.volume?.availableBytes === 10_000).toBe(true),
  );
  const callback = subscribed.mock.lastCall?.[0];
  if (!callback) throw new Error("upload hook not subscribed");
  capacity.mockClear();
  vi.useFakeTimers();
  return {
    ...view,
    capacity,
    second,
    event: () =>
      act(() => callback({ spaceId: sharedSpace.id, spaceKind: sharedSpace.kind, parentId: "", folders: [] })),
  };
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const capacityAt = (availableBytes: number) => [volume({ availableBytes })];

it("preserves manual post-write precedence and sends one trailing read for arrivals after manual start", async () => {
  const first = pendingCapacity();
  const manual = pendingCapacity();
  const { result, capacity, event } = await center();
  capacity
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(manual.promise)
    .mockResolvedValueOnce(capacityAt(7000));

  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(1);
  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(1);
  let manualResult!: Promise<void>;
  act(() => {
    manualResult = result.current.refreshVolume();
  });
  expect(capacity).toHaveBeenCalledTimes(2);
  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(2);
  await act(async () => {
    manual.resolve(capacityAt(8_000));
    await manualResult;
  });
  expect(result.current.volume?.availableBytes).toBe(8_000);
  await act(async () => first.reject(new Error("older failed capacity result")));
  await tick(100);
  expect(capacity).toHaveBeenCalledTimes(3);
  expect(result.current.volume?.availableBytes).toBe(7000);
  await tick(5000);
  expect(capacity).toHaveBeenCalledTimes(3);
});

it.each([1, 2])(
  "retires old capacity replies across space visits and reads owed shared capacity once (%i notices)",
  async (notices) => {
    const first = pendingCapacity();
    const fresh = pendingCapacity();
    const { result, capacity, event, second } = await center();
    capacity.mockReturnValueOnce(first.promise).mockReturnValueOnce(fresh.promise);
    event();
    await tick(400);
    if (notices === 2) {
      event();
      await tick(400);
    }
    expect(capacity).toHaveBeenCalledTimes(1);
    act(() => result.current.setSpaceID(second.id));
    await tick(1);
    act(() => result.current.setSpaceID(sharedSpace.id));
    await tick(1);
    await act(async () => first.resolve(capacityAt(9000)));
    await tick(5000);
    expect(capacity).toHaveBeenCalledTimes(2);
    expect(result.current.volume?.availableBytes).toBe(10_000);
    await act(async () => fresh.resolve(capacityAt(8500)));
    expect(result.current.volume?.availableBytes).toBe(8500);
    await tick(3000);
    expect(capacity).toHaveBeenCalledTimes(2);
    expect(result.current.listingFresh).toBe(true);
  },
);

it("reports the latest automatic read failure without retrying until another notification", async () => {
  const { result, capacity, event } = await center();
  capacity.mockRejectedValueOnce(new Error("capacity unavailable")).mockResolvedValueOnce(capacityAt(9000));
  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(1);
  expect(result.current.volume).toBeUndefined();
  expect(result.current.listingFresh).toBe(true);
  await tick(5000);
  expect(capacity).toHaveBeenCalledTimes(1);
  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(2);
  expect(result.current.volume?.availableBytes).toBe(9000);
});

it("drops pending automatic capacity work when the view is removed", async () => {
  const held = pendingCapacity();
  const { unmount, capacity, event } = await center();
  capacity.mockReturnValueOnce(held.promise);
  event();
  await tick(400);
  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(1);
  unmount();
  await act(async () => held.resolve(capacityAt(9000)));
  await tick(5000);
  expect(capacity).toHaveBeenCalledTimes(1);
});

it("does not re-own an obsolete automatic read covered by a later explicit refresh", async () => {
  const held = pendingCapacity();
  const { result, capacity, event, second } = await center();
  capacity.mockReturnValueOnce(held.promise).mockResolvedValueOnce(capacityAt(8000));
  event();
  await tick(400);
  expect(capacity).toHaveBeenCalledTimes(1);
  await act(() => result.current.refreshVolume());
  expect(result.current.volume?.availableBytes).toBe(8000);
  act(() => result.current.setSpaceID(second.id));
  await tick(400);
  act(() => result.current.setSpaceID(sharedSpace.id));
  await tick(400);
  await act(async () => held.resolve(capacityAt(9000)));
  await tick(5000);
  expect(capacity).toHaveBeenCalledTimes(2);
  expect(result.current.volume?.availableBytes).toBe(8000);
});

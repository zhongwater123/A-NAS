import { act, fireEvent, render, screen } from "@testing-library/react";
import { HttpResponse } from "msw";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { asset, photosHandlers, privateLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { AssetGrid } from "./AssetGrid";
import type { PhotoAsset } from "./api";
import * as photosAPI from "./api";
import type { GridProps } from "./grid";
import styles from "./photos.module.css";
import { Timeline } from "./Timeline";

sizedScrollers({ height: 800, width: 1000 });

afterEach(() => {
  setSession(undefined);
  vi.useRealTimers();
});

function grid(): GridProps {
  const noop = () => undefined;
  return {
    rowHeight: 145,
    topInset: 0,
    selected: new Set(),
    hidden: new Set(),
    refreshKey: 0,
    scroller: { current: null },
    onZoom: noop,
    onOpen: noop,
    onToggle: noop,
    onBeginSwipe: () => noop,
    onMarquee: noop,
    onGestureEnd: noop,
    onBackgroundClick: noop,
    onSelectGroup: noop,
    onAssets: noop,
  };
}

const pending = (id: string) => asset(id, { thumbnail: "pending" });
const noop = () => undefined;
const tick = (ms = 3000) => act(async () => vi.advanceTimersByTimeAsync(ms));
const mounted = (root: HTMLElement) =>
  new Set(Array.from(root.querySelectorAll<HTMLElement>("[data-asset-id]"), (row) => row.dataset.assetId));
const except = (list: string[], keys: Set<string | undefined>) => list.filter((id) => !keys.has(id));
const imageSource = (photo: PhotoAsset) => screen.getByRole("img", { name: photo.name }).getAttribute("src");

function details(answer: (id: string, signal: AbortSignal) => Response | Promise<Response>) {
  const reads: { id: string; signal: AbortSignal }[] = [];
  server.use(
    http.get("/api/v1/photos/assets/{assetId}", async ({ params, request, response }) => {
      reads.push({ id: params.assetId, signal: request.signal });
      return response.untyped(await answer(params.assetId, request.signal));
    }),
  );
  return reads;
}

it("bounds Timeline reads to mounted stills, retires old work, and does not stall after a scroll", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const photos = Array.from({ length: 2000 }, (_, i) => pending("photo:" + i));
  const held = deferred();
  let answer = false;
  server.use(...photosHandlers({ timelines: { [privateLibrary.id]: () => photos } }));
  server.use(
    http.get("/api/v1/photos/libraries/{libraryId}/timeline", ({ query, response }) => {
      const start = Number(query.get("cursor") || 0);
      const end = start + Number(query.get("limit"));
      return response(200).json({
        items: photos.slice(start, end),
        next: end < photos.length ? String(end) : undefined,
      });
    }),
  );
  const reads = details(async (id) => {
    if (!answer) await held.promise;
    return HttpResponse.json(asset(id), { status: 200 });
  });
  const view = render(
    <Timeline
      {...grid()}
      libraryId={privateLibrary.id}
      pending={[]}
      onRetryUpload={noop}
      onReloaded={noop}
      onCount={noop}
      onError={noop}
      empty={null}
    />,
  );
  try {
    await screen.findByRole("img", { name: photos[0].name });
    const first = mounted(view.container);
    expect(first.size).toBeGreaterThan(8);
    expect(first.size).toBeLessThan(100);
    expect(imageSource(photos[0])).toMatch(/\/original$/);
    await tick();
    await vi.waitFor(() => expect(reads).toHaveLength(8));
    expect(
      except(
        reads.map(({ id }) => id),
        first,
      ),
    ).toEqual([]);
    await tick();
    expect(reads).toHaveLength(8);

    const scroll = view.container.querySelector<HTMLElement>("." + styles.phScroll)!;
    scroll.scrollTop = 4000;
    fireEvent.scroll(scroll);
    await vi.waitFor(() => {
      expect(mounted(view.container).has(photos[0].id)).toBe(false);
      expect(reads.every(({ signal }) => signal.aborted)).toBe(true);
    });
    const second = mounted(view.container);
    expect(first.size).toBeGreaterThan(0);
    expect(second.size).toBeGreaterThan(0);
    const before = reads.length;
    answer = true;
    await tick();
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(before));
    const started = reads.slice(before).map(({ id }) => id);
    expect(started.length).toBeLessThanOrEqual(8);
    expect(except(started, second)).toEqual([]);
    const photo = photos.find(({ id }) => id === started[0])!;
    await vi.waitFor(() => expect(imageSource(photo)).toMatch(/\/thumbnail$/));
    view.unmount();
    const stopped = reads.length;
    await tick(12_000);
    expect(reads).toHaveLength(stopped);
  } finally {
    await act(async () => held.resolve());
  }
});

it.each(["album", "search"] as const)(
  "updates only matched thumbnail states in the shared %s grid, keeping listed metadata",
  async (place) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rows = [pending("photo:near"), pending("photo:failed"), pending("photo:wrong"), asset("photo:ready")];
    server.use(
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: rows })),
      http.get("/api/v1/photos/search", ({ response }) =>
        response(200).json({ items: rows, names: 4, texts: 0, closest: 4, semantic: false, people: [] }),
      ),
    );
    let matches = false;
    const reads = details((id) => {
      const known = rows.find((row) => row.id === id)!;
      if (id === rows[1].id) return HttpResponse.json({ ...known, thumbnail: "failed" }, { status: 200 });
      if (id === rows[2].id && !matches)
        return HttpResponse.json({ ...known, libraryId: "library:other", thumbnail: "ready" }, { status: 200 });
      return HttpResponse.json({ ...known, name: "stale-name.jpg", thumbnail: "ready" }, { status: 200 });
    });
    const view = render(
      <AssetGrid
        {...grid()}
        listKey={place}
        load={
          place === "album"
            ? (cursor) => photosAPI.listAlbumPhotos("album:example", cursor)
            : (cursor) => photosAPI.searchPhotos("trees", "", cursor)
        }
        empty={null}
        onError={noop}
      />,
    );
    await screen.findByRole("img", { name: rows[0].name });
    await tick();
    await vi.waitFor(() => expect(imageSource(rows[0])).toMatch(/\/thumbnail$/));
    expect(imageSource(rows[1])).toMatch(/\/original$/);
    expect(imageSource(rows[2])).toMatch(/\/original$/);
    expect(screen.queryByRole("img", { name: "stale-name.jpg" })).toBeNull();
    expect(reads.map(({ id }) => id).sort()).toEqual(
      rows
        .slice(0, 3)
        .map(({ id }) => id)
        .sort(),
    );

    matches = true;
    await tick();
    await vi.waitFor(() => expect(imageSource(rows[2])).toMatch(/\/thumbnail$/));
    expect(reads.slice(3).map(({ id }) => id)).toEqual([rows[2].id]);
    const finished = reads.length;
    await tick(6000);
    expect(reads).toHaveLength(finished);
    view.unmount();
  },
);

it("keeps the next places moving after an occupied check times out and stops abandoned session reads", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const photos = Array.from({ length: 30 }, (_, i) => pending("photo:" + i));
  const held = deferred();
  const nextHeld = deferred();
  let releaseNext = false;
  const reads = details(async (id) => {
    await (releaseNext ? nextHeld.promise : held.promise);
    return HttpResponse.json(asset(id), { status: 200 });
  });
  setSession(session({}, { csrfToken: "first" }));
  const load = async () => ({ items: photos });
  const view = render(<AssetGrid {...grid()} listKey="large" load={load} onError={noop} empty={null} />);
  try {
    await screen.findByRole("img", { name: photos[0].name });
    await tick();
    await vi.waitFor(() => expect(reads).toHaveLength(8));
    await tick(6000);
    expect(reads).toHaveLength(8);
    releaseNext = true;
    const first = new Set(reads.map(({ id }) => id));
    await tick(6000);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(8));
    expect(reads.slice(0, 8).every(({ signal }) => signal.aborted)).toBe(true);
    expect(reads.slice(8).some(({ id }) => !first.has(id))).toBe(true);

    setSession(session({}, { csrfToken: "second" }));
    const before = reads.length;
    await tick(3000);
    expect(reads).toHaveLength(before);
    expect(reads.slice(8).every(({ signal }) => signal.aborted)).toBe(true);
    await act(async () => nextHeld.resolve());
    expect(imageSource(photos[0])).toMatch(/\/original$/);
    view.unmount();
  } finally {
    await act(async () => {
      held.resolve();
      nextHeld.resolve();
    });
  }
});

it("coalesces staggered receipts without waiting for a stalled neighbor", async () => {
  vi.useFakeTimers();
  const photos = Array.from({ length: 2000 }, (_, i) => pending("photo:" + i));
  const reports = vi.fn();
  const releases: Array<() => void> = [];
  const reads = vi.spyOn(photosAPI, "getPhoto").mockImplementation((id) => {
    const answer = deferred<PhotoAsset>();
    releases.push(() => answer.resolve(asset(id)));
    return answer.promise;
  });
  vi.spyOn(photosAPI, "listTimelineMonths").mockResolvedValue([{ month: "2026-05", photos: 2000, videos: 0 }]);
  server.use(
    http.get("/api/v1/photos/libraries/{libraryId}/timeline", ({ response }) => response(200).json({ items: photos })),
  );
  const view = render(
    <Timeline
      {...grid()}
      libraryId={privateLibrary.id}
      pending={[]}
      onRetryUpload={noop}
      onReloaded={noop}
      onCount={noop}
      onError={noop}
      onAssets={reports}
      empty={null}
    />,
  );
  try {
    await vi.waitFor(() => expect(imageSource(photos[0])).toMatch(/\/original$/));
    await tick();
    expect(releases).toHaveLength(8);
    const before = reports.mock.calls.length;

    // Separate turns (React flushes each) inside 7 ms, plus one hung read.
    for (const resolve of releases.slice(0, 7))
      await act(async () => {
        resolve();
        await vi.advanceTimersByTimeAsync(1);
      });
    await tick(17);
    expect(reports.mock.calls.length - before).toBeLessThanOrEqual(2);
    const [first] = reads.mock.calls[0];
    const [waiting] = reads.mock.calls[7];
    expect(imageSource(photos.find(({ id }) => id === first)!)).toMatch(/\/thumbnail$/);
    expect(imageSource(photos.find(({ id }) => id === waiting)!)).toMatch(/\/original$/);
  } finally {
    view.unmount();
    await act(async () => releases.forEach((resolve) => resolve()));
    vi.restoreAllMocks();
  }
});

function heldTransport() {
  const calls: Array<{ id: string; signal: AbortSignal; finish: () => void }> = [];
  const running = new Set<string>();
  let peak = 0;
  let overlapped = false;
  vi.spyOn(photosAPI, "getPhoto").mockImplementation((id, signal) => {
    const response = deferred<PhotoAsset>();
    if (running.has(id)) overlapped = true;
    running.add(id);
    peak = Math.max(peak, running.size);
    calls.push({ id, signal: signal!, finish: () => response.resolve(asset(id)) });
    // Deliberately ignore cancellation. No slot is released by abort alone.
    return response.promise.finally(() => running.delete(id));
  });
  return {
    calls,
    peak: () => peak,
    overlapped: () => overlapped,
    finishAll: () => act(async () => calls.forEach((call) => call.finish())),
  };
}

function gallery(key: string, items: PhotoAsset[]) {
  return <AssetGrid {...grid()} listKey={key} load={async () => ({ items })} onError={noop} empty={null} />;
}

it("does not release actual transport permits or repeat an ID when a new grid mounts after abort", async () => {
  vi.useFakeTimers();
  const rows = Array.from({ length: 30 }, (_, i) => pending("lease:" + i));
  const transport = heldTransport();
  const old = render(gallery("old-view", rows));
  let next: ReturnType<typeof render> | undefined;
  try {
    await vi.waitFor(() => expect(imageSource(rows[0])).toMatch(/\/original$/));
    await tick();
    expect(transport.calls).toHaveLength(8);
    const first = transport.calls[0];
    const photo = rows.find((row) => row.id === first.id)!;
    old.unmount();
    expect(transport.calls.every((call) => call.signal.aborted)).toBe(true);

    next = render(gallery("fresh-view", rows));
    await vi.waitFor(() => expect(imageSource(photo)).toMatch(/\/original$/));
    await tick(12_000);
    expect(transport.calls).toHaveLength(8);

    // Only one old transport truly stops; one fresh read may now start.
    await act(async () => first.finish());
    expect(imageSource(photo)).toMatch(/\/original$/);
    await tick();
    expect(transport.calls).toHaveLength(9);
    const latest = transport.calls[8];
    expect(latest.id).toBe(first.id);
    expect(latest.signal.aborted).toBe(false);
    expect(transport.peak()).toBe(8);
    expect(transport.overlapped()).toBe(false);

    await act(async () => latest.finish());
    await tick(17);
    expect(imageSource(photo)).toMatch(/\/thumbnail$/);
  } finally {
    old.unmount();
    next?.unmount();
    await transport.finishAll();
    vi.restoreAllMocks();
  }
});

it("cancels a hidden tab's requests and ignores a receipt from before showing it again", async () => {
  vi.useFakeTimers();
  const row = pending("photo:visibility");
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const transport = heldTransport();
  const view = render(gallery("visibility", [row]));
  const show = async (hide: boolean) =>
    act(async () => {
      hidden = hide;
      document.dispatchEvent(new Event("visibilitychange"));
    });
  try {
    await act(async () => {});
    await tick();
    expect(transport.calls).toHaveLength(1);
    await show(true);
    expect(transport.calls[0].signal.aborted).toBe(true);
    await tick(6000);
    await show(false);
    await tick();
    expect(transport.calls).toHaveLength(1);

    await act(async () => transport.calls[0].finish());
    await tick(17);
    expect(imageSource(row)).toMatch(/\/original$/);
    await tick();
    expect(transport.calls).toHaveLength(2);
    await act(async () => transport.calls[1].finish());
    await tick(17);
    expect(imageSource(row)).toMatch(/\/thumbnail$/);
    expect(transport.overlapped()).toBe(false);
  } finally {
    view.unmount();
    await transport.finishAll();
    vi.restoreAllMocks();
  }
});

it("gives a second mounted photo grid a turn at the shared physical cap", async () => {
  vi.useFakeTimers();
  const first = Array.from({ length: 30 }, (_, i) => pending("grid:first:" + i));
  const second = Array.from({ length: 30 }, (_, i) => pending("grid:second:" + i));
  const transport = heldTransport();
  const view = render(
    <>
      {gallery("first-grid", first)}
      {gallery("second-grid", second)}
    </>,
  );
  try {
    await act(async () => {});
    await tick();
    expect(transport.calls).toHaveLength(8);
    expect(transport.calls.every((call) => call.id.startsWith("grid:first:"))).toBe(true);
    await transport.finishAll();
    await tick();
    expect(transport.calls).toHaveLength(16);
    expect(transport.calls.slice(8).every((call) => call.id.startsWith("grid:second:"))).toBe(true);
    expect(transport.peak()).toBe(8);
  } finally {
    view.unmount();
    await transport.finishAll();
    vi.restoreAllMocks();
  }
});

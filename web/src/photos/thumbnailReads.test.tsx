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
  vi.spyOn(photosAPI, "listTimelineMonth").mockResolvedValue({ items: photos });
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
    await act(async () => {});
    expect(imageSource(photos[0])).toMatch(/\/original$/);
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

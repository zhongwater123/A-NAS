import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { asset, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import type { PhotoMonth } from "./api";
import { gridInset, scrubberInset } from "./grid";
import { timelineEntries } from "./layout";
import { dayLabel, fullMonthLabel } from "./model";
import styles from "./photos.module.css";
import { Timeline } from "./Timeline";

sizedScrollers({ height: 640, width: 1000 });
beforeEach(() => setSession(session({ id: "user:alice" }, { csrfToken: "timeline-prefix" })));
afterEach(() => setSession());

const year = 2025;
const month = "2025-05";
const latest = new Date(year, 4, 29, 12);
const boundary = new Date(year, 4, 28, 12);
const libraryID = privateLibrary.id;
const noop = () => undefined;
const photo = (n: number) => asset("photo:" + n, { takenAt: (n < 4 ? latest : boundary).toISOString() });
const name = (n: number) => "查看 " + photo(n).name;
const select = (n: number) => "选择 " + photo(n).name;
const pages = Array.from({ length: 2000 }, (_, n) => photo(n));
const options = (): ComponentProps<typeof Timeline> => ({
  libraryId: libraryID,
  rowHeight: 145,
  selected: new Set(),
  hidden: new Set(),
  refreshKey: 0,
  pending: [],
  scroller: { current: null },
  topInset: 32,
  empty: <div>图库没有照片</div>,
  onRetryUpload: noop,
  onReloaded: vi.fn(),
  onCount: vi.fn(),
  onError: vi.fn(),
  onUnavailable: vi.fn(),
  onZoom: noop,
  onOpen: vi.fn(),
  onToggle: vi.fn(),
  onBeginSwipe: () => noop,
  onMarquee: noop,
  onGestureEnd: noop,
  onBackgroundClick: noop,
  onSelectGroup: vi.fn(),
  onAssets: vi.fn(),
});

const serve = (
  totals: (id: string) => PhotoMonth[],
  read: (query: URLSearchParams, libraryId: string, request: Request) => Response | Promise<Response>,
) =>
  server.use(
    http.get("/api/v1/photos/libraries/{libraryId}/timeline/months", ({ params, response }) =>
      response(200).json({ items: totals(params.libraryId) }),
    ),
    http.get("/api/v1/photos/libraries/{libraryId}/timeline", async ({ params, request, response }) =>
      response.untyped(await read(new URL(request.url).searchParams, params.libraryId, request)),
    ),
  );

it("opens the first 500 in a long month, then resumes the failed tail cursor without selecting more photos", async () => {
  const first = deferred();
  const second = deferred();
  const calls: string[] = [];
  serve(
    () => [{ month, photos: 2000, videos: 0 }],
    async (query) => {
      expect(query.get("month")).toBe(month);
      expect(query.get("limit")).toBe("500");
      const cursor = query.get("cursor") ?? "";
      calls.push(cursor);
      if (!cursor) {
        await first.promise;
        return HttpResponse.json({ items: pages.slice(0, 500), next: "second" });
      }
      if (cursor === "second") {
        await second.promise;
        return HttpResponse.json({ items: pages.slice(500, 1000), next: "third" });
      }
      if (cursor === "third" && calls.length === 3)
        return HttpResponse.json(apiError("photos_unavailable"), { status: 503 });
      if (cursor === "third") return HttpResponse.json({ items: pages.slice(1000, 1500), next: "fourth" });
      return HttpResponse.json({ items: pages.slice(1500) });
    },
  );
  const props = options();
  const view = render(<Timeline {...props} />);
  const size = () => view.container.querySelector<HTMLElement>("." + styles.phScrollContent)?.style.height;
  const firstDay = "选择" + dayLabel(latest) + "的 4 张照片";
  const unfinishedDay = "选择" + dayLabel(boundary) + "的 496 张照片";
  try {
    await waitFor(() => expect(calls).toEqual([""]));
    const placeholderHeight = size();
    expect(screen.queryByRole("button", { name: name(0) })).not.toBeInTheDocument();
    first.resolve();
    await userEvent.click(await screen.findByRole("button", { name: name(0) }));
    expect(props.onOpen).toHaveBeenCalledTimes(1);
    expect(size()).toBe(placeholderHeight);
    expect(props.onAssets).toHaveBeenLastCalledWith(pages.slice(0, 500));
    expect(props.onCount).toHaveBeenLastCalledWith(2000, 0);
    expect(screen.getByRole("checkbox", { name: firstDay })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: unfinishedDay })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: select(0) }));
    const selected = new Set([pages[0].id]);
    view.rerender(<Timeline {...props} selected={selected} />);
    expect(screen.getByRole("checkbox", { name: select(0) })).toBeChecked();

    second.resolve();
    const problem = await screen.findByRole("alert");
    expect(problem).toHaveTextContent("剩余照片没能载入");
    const scroller = view.container.querySelector<HTMLElement>("." + styles.phScroll)!;
    expect(scroller.scrollTop).toBe(0);
    expect(scroller.contains(problem)).toBe(false);
    expect(calls).toEqual(["", "second", "third"]);
    expect(props.onAssets).toHaveBeenLastCalledWith(pages.slice(0, 500));
    expect(screen.getByRole("checkbox", { name: select(0) })).toBeChecked();

    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(props.onAssets).toHaveBeenLastCalledWith(pages));
    expect(calls).toEqual(["", "second", "third", "third", "fourth"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: select(0) })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: select(1) })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择" + dayLabel(boundary) + "的 1996 张照片" })).toBeInTheDocument();
    expect(props.onSelectGroup).not.toHaveBeenCalled();
    expect(props.onReloaded).toHaveBeenCalledTimes(1);
  } finally {
    first.resolve();
    second.resolve();
  }
});

it.each([false, true])("never swaps a complete month for a refresh prefix (tail failure %s)", async (fails) => {
  const held = deferred();
  const old = photo(0);
  const replacement = photo(1);
  const requests: string[] = [];
  serve(
    () => [{ month, photos: 2, videos: 0 }],
    async (query) => {
      const cursor = query.get("cursor") ?? "";
      requests.push(cursor);
      if (requests.length === 1) return HttpResponse.json({ items: [old] });
      if (!cursor) return HttpResponse.json({ items: [replacement], next: "tail" });
      await held.promise;
      return fails
        ? HttpResponse.json(apiError("photos_unavailable"), { status: 503 })
        : HttpResponse.json({ items: [photo(2)] });
    },
  );
  const props = options();
  const view = render(<Timeline {...props} />);
  try {
    expect(await screen.findByRole("button", { name: name(0) })).toBeInTheDocument();
    view.rerender(<Timeline {...props} refreshKey={1} />);
    await waitFor(() => expect(requests).toEqual(["", "", "tail"]));
    expect(screen.getByRole("button", { name: name(0) })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: name(1) })).not.toBeInTheDocument();
    expect(props.onAssets).toHaveBeenLastCalledWith([old]);
    expect(props.onReloaded).toHaveBeenCalledTimes(1);
    held.resolve();
    if (fails) {
      await waitFor(() => expect(props.onError).toHaveBeenCalledOnce());
      expect(screen.getByRole("button", { name: name(0) })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: name(1) })).not.toBeInTheDocument();
      expect(props.onReloaded).toHaveBeenCalledTimes(1);
    } else {
      expect(await screen.findByRole("button", { name: name(1) })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: name(0) })).not.toBeInTheDocument();
      expect(props.onReloaded).toHaveBeenCalledTimes(2);
    }
  } finally {
    held.resolve();
  }
});

it.each([401, 403, 404])(
  "discards a preceding prefix after an authoritative %s from the same library",
  async (status) => {
    const denied = deferred();
    serve(
      () => [{ month, photos: 2, videos: 0 }],
      async (query) => {
        if (!query.has("cursor")) return HttpResponse.json({ items: [photo(0)], next: "tail" });
        await denied.promise;
        return HttpResponse.json(apiError(status === 401 ? "authentication_required" : "not_found"), { status });
      },
    );
    const props = options();
    render(<Timeline {...props} />);
    try {
      expect(await screen.findByRole("button", { name: name(0) })).toBeInTheDocument();
      denied.resolve();
      expect(await screen.findByText("没能载入照片")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: name(0) })).not.toBeInTheDocument();
      expect(screen.queryByText("图库没有照片")).not.toBeInTheDocument();
      expect(props.onCount).toHaveBeenLastCalledWith(undefined, undefined);
      expect(props.onUnavailable).toHaveBeenCalledOnce();
      expect(props.onAssets).toHaveBeenLastCalledWith([]);
      if (status === 401) expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
      else expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    } finally {
      denied.resolve();
    }
  },
);

it("stops a cursor cycle, keeps the earlier prefix and restarts from the beginning only on request", async () => {
  const calls: string[] = [];
  serve(
    () => [{ month, photos: 50, videos: 0 }],
    (query) => {
      const cursor = query.get("cursor") ?? "";
      calls.push(cursor);
      if (!cursor)
        return HttpResponse.json(calls.length === 1 ? { items: [photo(0)], next: "t2" } : { items: [photo(3)] });
      if (cursor === "t2") return HttpResponse.json({ items: [photo(1)], next: "t3" });
      return HttpResponse.json({ items: [photo(2)], next: "t2" });
    },
  );
  const props = options();
  render(<Timeline {...props} />);
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(calls).toEqual(["", "t2", "t3"]);
  expect(props.onAssets).toHaveBeenLastCalledWith([photo(0)]);
  expect(props.onCount).toHaveBeenLastCalledWith(50, 0);
  await userEvent.click(screen.getByRole("button", { name: "重新载入本月" }));
  expect(await screen.findByRole("button", { name: name(3) })).toBeInTheDocument();
  expect(calls).toEqual(["", "t2", "t3", ""]);
  expect(props.onCount).toHaveBeenLastCalledWith(1, 0);
});

it("retires a held same-month tail on a library change, without handing its read to the next library", async () => {
  const oldTail = deferred();
  let activeSignal: AbortSignal | undefined;
  const inShared = asset("photo:shared", { libraryId: sharedLibrary.id, takenAt: latest.toISOString() });
  const original = options();
  const calls: string[][] = [];
  serve(
    () => [{ month, photos: 2, videos: 0 }],
    async (query, id, request) => {
      const cursor = query.get("cursor") ?? "";
      calls.push([id, cursor]);
      if (id === sharedLibrary.id) return HttpResponse.json({ items: [inShared] });
      if (!cursor) return HttpResponse.json({ items: [photo(0)], next: "old-tail" });
      activeSignal = request.signal;
      await oldTail.promise;
      return HttpResponse.json({ items: [photo(1)], next: "must-not-start" });
    },
  );
  const view = render(<Timeline {...original} />);
  try {
    expect(await screen.findByRole("button", { name: name(0) })).toBeInTheDocument();
    await waitFor(() => expect(activeSignal).toBeDefined());
    view.rerender(<Timeline {...original} libraryId={sharedLibrary.id} />);
    expect(await screen.findByRole("button", { name: "查看 " + inShared.name })).toBeInTheDocument();
    await act(async () => oldTail.resolve());
    expect(activeSignal?.aborted).toBe(true);
    expect(calls).toEqual([
      [libraryID, ""],
      [libraryID, "old-tail"],
      [sharedLibrary.id, ""],
    ]);
    expect(screen.queryByRole("button", { name: name(1) })).not.toBeInTheDocument();
    expect(original.onAssets).toHaveBeenLastCalledWith([inShared]);
  } finally {
    oldTail.resolve();
  }
});

it("keeps a deep scrub position in the same month when its held remainder shrinks", async () => {
  const first = deferred();
  const tail = deferred();
  const april = "2025-04";
  const list = [
    { month, photos: 2000, videos: 0 },
    { month: april, photos: 1000, videos: 0 },
  ];
  const displayed = pages.slice(0, 516);
  const requests: [string, string][] = [];
  serve(
    () => list,
    async (query) => {
      const requested = query.get("month") ?? "";
      const cursor = query.get("cursor") ?? "";
      requests.push([requested, cursor]);
      if (requested === april)
        return HttpResponse.json({
          items: [asset("photo:april", { takenAt: new Date(year, 3, 19, 12).toISOString() })],
        });
      if (cursor) {
        await tail.promise;
        return HttpResponse.json({ items: displayed.slice(500) });
      }
      await first.promise;
      return HttpResponse.json({ items: displayed.slice(0, 500), next: "last" });
    },
  );
  const props = options();
  const view = render(<Timeline {...props} />);
  const scroller = view.container.querySelector<HTMLElement>("." + styles.phScroll)!;
  const estimate = (from: string, assets?: typeof displayed) => {
    let top = props.topInset;
    const entries = timelineEntries(
      list,
      assets ? new Map([[month, { assets }]]) : new Map(),
      [],
      scroller.clientWidth - gridInset - scrubberInset,
      props.rowHeight,
    );
    for (const entry of entries) {
      if (entry.kind === "month" && entry.month === from) return top;
      top += entry.size;
    }
    throw new Error("missing month");
  };
  const top = () => scroller.scrollTop + props.topInset;
  const loadedInMay = (count: number) =>
    expect(vi.mocked(props.onAssets).mock.lastCall?.[0].filter((item) => item.id !== "photo:april")).toHaveLength(
      count,
    );

  try {
    await screen.findByLabelText("正在载入" + fullMonthLabel(month));
    await waitFor(() => expect(requests).toContainEqual([month, ""]));
    const oldApril = estimate(april);
    scroller.scrollTop = Math.floor(oldApril * 0.92) - props.topInset;
    fireEvent.scroll(scroller);
    const scrub = top();
    expect(scrub).toBeGreaterThan(estimate(april, displayed));
    first.resolve();
    await waitFor(() => loadedInMay(500));
    await waitFor(() => expect(requests).toContainEqual([month, "last"]));
    expect(top()).toBe(scrub);
    tail.resolve();
    await waitFor(() => loadedInMay(516));
    expect(top()).toBeGreaterThan(estimate(month));
    expect(top()).toBeLessThan(estimate(april, displayed));
    expect(requests.filter(([m]) => m === month)).toEqual([
      [month, ""],
      [month, "last"],
    ]);
  } finally {
    first.resolve();
    tail.resolve();
  }
});

it.each([
  ["missing filename", { items: [{ ...photo(1), name: undefined }] }],
  ["invalid thumbnail status", { items: [{ ...photo(1), thumbnail: "working" }] }],
  ["invalid capture date", { items: [{ ...photo(1), takenAt: "2025-02-31T12:00:00Z" }] }],
  ["non-string cursor", { items: [photo(1)], next: 2 }],
  ["wrong library after shape validation", { items: [{ ...photo(1), libraryId: sharedLibrary.id }] }],
] as const)("does not publish a tail with %s and retries only its cursor", async (_, invalid) => {
  const prefix = photo(0);
  const validTail = { ...photo(2), importedAt: "2025-05-28T14:30:00.123456789+08:00" };
  const requests: string[] = [];
  serve(
    () => [{ month, photos: 3, videos: 0 }],
    (query) => {
      const cursor = query.get("cursor") ?? "";
      requests.push(cursor);
      if (!cursor) return HttpResponse.json({ items: [prefix], next: "tail" });
      if (requests.length === 2) return HttpResponse.json({ ...invalid, items: [validTail, ...invalid.items] });
      return HttpResponse.json({ items: [validTail] });
    },
  );
  const props = options();
  render(<Timeline {...props} />);
  expect(await screen.findByRole("button", { name: name(0) })).toBeInTheDocument();
  expect(await screen.findByRole("alert")).toHaveTextContent("服务返回的内容不完整");
  expect(screen.queryByRole("button", { name: name(2) })).not.toBeInTheDocument();
  expect(props.onAssets).toHaveBeenLastCalledWith([prefix]);
  expect(props.onCount).toHaveBeenLastCalledWith(3, 0);
  await userEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("button", { name: name(2) })).toBeInTheDocument();
  expect(requests).toEqual(["", "tail", "tail"]);
  expect(props.onAssets).toHaveBeenLastCalledWith([prefix, validTail]);
  expect(props.onCount).toHaveBeenLastCalledWith(2, 0);
});

it("does not report a malformed first timeline page as a genuine empty month", async () => {
  let reads = 0;
  serve(
    () => [{ month, photos: 1, videos: 0 }],
    (query) => {
      expect(query.has("cursor")).toBe(false);
      return HttpResponse.json(++reads === 1 ? { items: null } : { items: [photo(0)] });
    },
  );
  const props = options();
  render(<Timeline {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("服务返回的内容不完整");
  expect(screen.queryByText("图库没有照片")).not.toBeInTheDocument();
  expect(props.onAssets).toHaveBeenLastCalledWith([]);
  expect(props.onCount).toHaveBeenLastCalledWith(1, 0);
  await userEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("button", { name: name(0) })).toBeInTheDocument();
  expect(reads).toBe(2);
});

it.each([false, true])(
  "loads a month scrolled to during a refresh before the loaded ones are read again (refresh fails %s)",
  async (fails) => {
    const held = deferred();
    // Months between the first and the last keep the last out of reach at the top.
    const between = Array.from({ length: 24 }, (_, n) => `${2024 - Math.floor(n / 12)}-${12 - (n % 12)}`).map((label) =>
      label.replace(/-(\d)$/, "-0$1"),
    );
    const last = "2022-07";
    const inLast = asset("photo:last", { takenAt: new Date(2022, 6, 19, 12).toISOString() });
    const requests: string[] = [];
    const readsOf = (wanted: string) => requests.filter((requested) => requested === wanted).length;
    serve(
      () => [month, ...between, last].map((item) => ({ month: item, photos: 300, videos: 0 })),
      async (query) => {
        const requested = query.get("month") ?? "";
        requests.push(requested);
        if (requested === last) return HttpResponse.json({ items: [inLast] });
        if (requested !== month) return HttpResponse.json({ items: [] });
        if (readsOf(month) === 1) return HttpResponse.json({ items: pages.slice(0, 300) });
        await held.promise;
        return fails
          ? HttpResponse.json(apiError("photos_unavailable"), { status: 503 })
          : HttpResponse.json({ items: pages.slice(1, 300) });
      },
    );
    const props = options();
    const shown = () => vi.mocked(props.onAssets).mock.lastCall?.[0].map((item) => item.id) ?? [];
    const view = render(<Timeline {...props} />);
    try {
      expect(await screen.findByRole("button", { name: name(0) })).toBeInTheDocument();
      view.rerender(<Timeline {...props} refreshKey={1} />);
      await waitFor(() => expect(readsOf(month)).toBe(2));
      expect(readsOf(last)).toBe(0);

      const scroller = view.container.querySelector<HTMLElement>("." + styles.phScroll)!;
      scroller.scrollTop = 1_000_000;
      fireEvent.scroll(scroller);
      await waitFor(() => expect(shown()).toContain(inLast.id));
      expect(shown()).toContain(photo(0).id);
      expect(props.onReloaded).toHaveBeenCalledTimes(1);

      held.resolve();
      if (fails) await waitFor(() => expect(props.onError).toHaveBeenCalledOnce());
      else await waitFor(() => expect(shown()).not.toContain(photo(0).id));
      expect(props.onReloaded).toHaveBeenCalledTimes(fails ? 1 : 2);
      expect(shown()).toEqual(expect.arrayContaining([photo(1).id, inLast.id]));
      expect(readsOf(last)).toBe(1);
    } finally {
      held.resolve();
    }
  },
);

it("starts a month that had failed over as soon as a refresh begins", async () => {
  const held = deferred();
  const march = "2025-03";
  let mayReads = 0;
  let marchReads = 0;
  const inMarch = asset("photo:march", { takenAt: new Date(year, 2, 9, 12).toISOString() });
  serve(
    () => [
      { month, photos: 1, videos: 0 },
      { month: march, photos: 1, videos: 0 },
    ],
    async (query) => {
      if (query.get("month") === march)
        return ++marchReads === 1
          ? HttpResponse.json(apiError("photos_unavailable"), { status: 503 })
          : HttpResponse.json({ items: [inMarch] });
      if (++mayReads > 1) await held.promise;
      return HttpResponse.json({ items: [photo(0)] });
    },
  );
  const props = options();
  const view = render(<Timeline {...props} />);
  try {
    expect(await screen.findByRole("alert")).toHaveTextContent("照片没能载入");
    view.rerender(<Timeline {...props} refreshKey={1} />);
    expect(await screen.findByRole("button", { name: "查看 " + inMarch.name })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(props.onReloaded).toHaveBeenCalledTimes(1);
    held.resolve();
    await waitFor(() => expect(props.onReloaded).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "查看 " + inMarch.name })).toBeInTheDocument();
    expect(marchReads).toBe(2);
  } finally {
    held.resolve();
  }
});

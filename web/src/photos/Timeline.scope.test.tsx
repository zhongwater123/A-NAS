import { act, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { asset, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import * as photosAPI from "./api";
import styles from "./photos.module.css";
import { Timeline } from "./Timeline";
import * as timelineAPI from "./timelineApi";

sizedScrollers();
afterEach(() => vi.restoreAllMocks());

function timelineOptions() {
  const noop = () => {};
  return {
    libraryId: privateLibrary.id,
    rowHeight: 145,
    selected: new Set<string>(),
    hidden: new Set<string>(),
    refreshKey: 0,
    pending: [],
    scroller: { current: null },
    topInset: 0,
    empty: <p>图库没有照片</p>,
    onRetryUpload: noop,
    onReloaded: noop,
    onCount: noop,
    onError: vi.fn(),
    onZoom: noop,
    onOpen: noop,
    onToggle: noop,
    onBeginSwipe: () => noop,
    onMarquee: noop,
    onGestureEnd: noop,
    onBackgroundClick: noop,
    onSelectGroup: noop,
    onAssets: noop,
  } satisfies ComponentProps<typeof Timeline>;
}

it("does not request the next month page after the timeline closes", async () => {
  const held = deferred();
  const details = vi
    .spyOn(timelineAPI, "listTimelineMonth")
    .mockImplementationOnce(async () => {
      await held.promise;
      return { items: [], next: "page2" };
    })
    .mockResolvedValue({ items: [] });
  vi.spyOn(photosAPI, "listTimelineMonths").mockResolvedValue([{ month: "2026-05", photos: 2, videos: 0 }]);
  const view = render(<Timeline {...timelineOptions()} />);
  try {
    await waitFor(() => expect(details).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => held.resolve());
    expect(details).toHaveBeenCalledTimes(1);
  } finally {
    held.resolve();
  }
});

it("does not load details for a superseded library's successful month index", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const options = timelineOptions();
  const months = vi.spyOn(photosAPI, "listTimelineMonths");
  const details = vi.spyOn(timelineAPI, "listTimelineMonth");
  const example = asset("photo:synthetic");
  let background = false;
  server.use(
    http.get("/api/v1/photos/libraries/{libraryId}/timeline/months", async ({ params, response }) => {
      if (params.libraryId === sharedLibrary.id) return response(200).json({ items: [] });
      if (background) await held;
      return response(200).json({ items: [{ month: "2026-05", photos: 1, videos: 0 }] });
    }),
    http.get("/api/v1/photos/libraries/{libraryId}/timeline", ({ response }) =>
      response(200).json({ items: [example] }),
    ),
  );
  const { rerender } = render(<Timeline key={privateLibrary.id} {...options} />);
  try {
    expect(await screen.findByRole("button", { name: `查看 ${example.name}` })).toBeVisible();
    background = true;
    rerender(<Timeline key={privateLibrary.id} {...options} refreshKey={1} />);
    await waitFor(() => expect(months).toHaveBeenCalledTimes(2));

    rerender(<Timeline key={sharedLibrary.id} {...options} libraryId={sharedLibrary.id} refreshKey={1} />);
    expect(await screen.findByText("图库没有照片")).toBeVisible();
    await act(async () => {
      release();
      await months.mock.results[1]?.value;
    });
    expect(screen.getByText("图库没有照片")).toBeVisible();
    expect(screen.queryByRole("button", { name: `查看 ${example.name}` })).toBeNull();
    expect(options.onError).not.toHaveBeenCalled();
    expect(details.mock.calls.filter(([id]) => id === privateLibrary.id)).toHaveLength(1);
  } finally {
    release();
  }
});

it("hides the old Retry while a fresh first read from the same library is already pending", async () => {
  const options = timelineOptions();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  server.use(
    http.get("/api/v1/photos/libraries/{libraryId}/timeline/months", async ({ response }) => {
      if (++reads === 1) return HttpResponse.error();
      await held;
      return response(200).json({ items: [] });
    }),
  );
  const { container, rerender } = render(<Timeline {...options} />);
  const loading = () => container.querySelector(`.${styles.phLoading}`);
  try {
    expect(loading()).toBeVisible();
    expect(await screen.findByRole("button", { name: "重试" })).toBeVisible();
    expect(loading()).toBeNull();
    rerender(<Timeline {...options} refreshKey={1} />);
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(loading()).toBeVisible();
    expect(screen.queryByText("图库没有照片")).toBeNull();
    expect(options.onError).not.toHaveBeenCalled();

    release();
    expect(await screen.findByText("图库没有照片")).toBeVisible();
    expect(loading()).toBeNull();
    expect(reads).toBe(2);
    expect(options.onError).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

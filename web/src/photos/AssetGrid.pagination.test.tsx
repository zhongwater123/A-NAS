import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { APIError, onSessionEnded, setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { album, asset, photosHandlers, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import { AssetGrid } from "./AssetGrid";
import { listAlbumPhotos, type PhotoPage } from "./api";
import type { GridProps } from "./grid";
import { PhotosPanel } from "./PhotosPanel";
import styles from "./photos.module.css";

sizedScrollers({ height: 640, width: 1000 });
beforeEach(() => setSession(session({ id: "user:alice", username: "alice" }, { csrfToken: "pagination" })));
afterEach(() => {
  window.localStorage.clear();
  setSession();
});

const firstPage = Array.from({ length: 200 }, (_, number) => asset("photo:" + number));
const trip = album("album:trip", "旅行", { photos: 257 });
const noop = () => undefined;

const grid = (): GridProps => ({
  rowHeight: 180,
  selected: new Set(),
  hidden: new Set(),
  refreshKey: 0,
  scroller: { current: null },
  topInset: 16,
  onAssets: noop,
  onZoom: noop,
  onOpen: noop,
  onToggle: noop,
  onMarquee: noop,
  onGestureEnd: noop,
  onBeginSwipe: () => noop,
  onBackgroundClick: noop,
  onSelectGroup: noop,
});

const readAlbum = (read: (cursor: string) => Response | Promise<Response>) =>
  server.use(
    http.get("/api/v1/photos/albums/{albumId}/assets", async ({ query, response }) =>
      response.untyped(await read(query.get("cursor") ?? "")),
    ),
  );

async function openAlbum() {
  server.use(...photosHandlers({ albums: { [privateLibrary.id]: () => [trip] } }));
  const mounted = render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />);
  const nav = await screen.findByRole("navigation", { name: "相册导航" });
  await userEvent.click(await within(nav).findByRole("button", { name: /旅行/ }));
  return mounted.container.querySelector<HTMLElement>("." + styles.phScroll)!;
}

function scrollEnd(scroller: HTMLElement) {
  const height = Number.parseFloat(scroller.querySelector<HTMLElement>("." + styles.phScrollContent)!.style.height);
  scroller.scrollTop = Math.max(0, height - scroller.clientHeight);
  fireEvent.scroll(scroller);
  return scroller.scrollTop;
}

const selectFirst = () => screen.findByRole("checkbox", { name: "选择 photo:0.jpg" });

it("keeps scrolled album photos and selection on a tail failure, then retries only that cursor", async () => {
  const calls: string[] = [];
  const reply = deferred<void>();
  readAlbum(async (cursor) => {
    calls.push(cursor);
    if (!cursor) return HttpResponse.json({ items: firstPage, next: "tail" });
    if (calls.length === 2) return HttpResponse.json(apiError("photos_unavailable"), { status: 503 });
    await reply.promise;
    return HttpResponse.json({
      items: [asset("photo:199", { name: "overlap.jpg" }), asset("photo:200")],
    });
  });
  const scroller = await openAlbum();
  await userEvent.click(await selectFirst());
  const tailOffset = scrollEnd(scroller);
  try {
    expect(await screen.findByText(/没能载入更多照片/)).toBeInTheDocument();
    expect(screen.getByText("已选 1 张")).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(tailOffset);
    expect(screen.queryByText(/^200 张 ·/)).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.scroll(scroller);
      fireEvent.scroll(scroller);
    });
    expect(calls).toEqual(["", "tail"]);
    const retry = screen.getByRole("button", { name: "重试" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(calls).toEqual(["", "tail", "tail"]));
    expect(screen.queryByText(/^200 张 ·/)).not.toBeInTheDocument();
  } finally {
    reply.resolve();
  }
  await waitFor(() => expect(screen.queryByText("正在载入更多")).not.toBeInTheDocument());
  expect(scroller.scrollTop).toBe(tailOffset);
  expect(screen.queryByRole("button", { name: "查看 overlap.jpg" })).not.toBeInTheDocument();
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  expect(await selectFirst()).toBeChecked();
  fireEvent.keyDown(scroller, { key: "Escape" });
  expect(await screen.findByText(/^201 张 ·/)).toBeInTheDocument();
  expect(calls).toEqual(["", "tail", "tail"]);
});

it("retires the album selection on 404 and does not resurrect it after a fresh read", async () => {
  const calls: string[] = [];
  readAlbum((cursor) => {
    calls.push(cursor);
    if (cursor) return HttpResponse.json(apiError("not_found"), { status: 404 });
    return HttpResponse.json(calls.length === 1 ? { items: firstPage, next: "tail" } : { items: [firstPage[0]] });
  });
  const scroller = await openAlbum();
  await userEvent.click(await selectFirst());
  expect(screen.getByText("已选 1 张")).toBeInTheDocument();
  scrollEnd(scroller);
  expect(await screen.findByText(/这个列表已不存在，或你已无法查看/)).toBeInTheDocument();
  expect(screen.queryByText("已选 1 张")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "移出相册" })).not.toBeInTheDocument();
  expect(screen.queryByText("相册是空的")).not.toBeInTheDocument();
  expect(scroller.querySelector("[data-asset-id]")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "重新载入" }));
  // jsdom does not clamp scrollTop when the inaccessible list is withdrawn.
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  expect(await selectFirst()).not.toBeChecked();
  expect(calls).toEqual(["", "tail", ""]);
});

it.each([
  [503, "photos_unavailable", /相册暂时不可用/, "重试"],
  [403, "forbidden", /没有权限查看/, "重新载入"],
  [401, "authentication_required", /请重新登录/, undefined],
] as const)("distinguishes first-page %s from a successful empty album", async (status, code, message, retryLabel) => {
  const count = vi.fn();
  const auth = vi.fn();
  const unlisten = onSessionEnded(auth);
  let reads = 0;
  readAlbum(() => (++reads === 1 ? HttpResponse.json(apiError(code), { status }) : HttpResponse.json({ items: [] })));
  render(
    <AssetGrid
      {...grid()}
      listKey={trip.id}
      load={(cursor) => listAlbumPhotos(trip.id, cursor)}
      onCount={count}
      empty={<div>这个相册没有照片</div>}
    />,
  );
  try {
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText("这个相册没有照片")).not.toBeInTheDocument();
    expect(count).toHaveBeenLastCalledWith(undefined);
    expect(auth).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    if (retryLabel) {
      await userEvent.click(screen.getByRole("button", { name: retryLabel }));
      expect(await screen.findByText("这个相册没有照片")).toBeInTheDocument();
      expect(count).toHaveBeenLastCalledWith(0);
      expect(reads).toBe(2);
    } else {
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(reads).toBe(1);
    }
  } finally {
    unlisten();
  }
});

it.each(["echo", "cycle", "invalid"] as const)(
  "advances empty/duplicate pages, but pauses on a(n) %s cursor until a fresh first-page read",
  async (problem) => {
    const a = asset("photo:a");
    const b = asset("photo:b");
    const count = vi.fn();
    const onAssets = vi.fn();
    const load = vi.fn(async (cursor: string): Promise<PhotoPage> => {
      if (!cursor) return load.mock.calls.length === 1 ? { items: [a, a], next: "second" } : { items: [a, b] };
      if (cursor === "second") return { items: [{ ...a, name: "not-a-new-row.jpg" }], next: "third" };
      if (cursor === "third") return { items: [], next: "fourth" };
      if (problem === "invalid") throw new APIError(400, "invalid_cursor");
      return { items: [b], next: problem === "echo" ? "fourth" : "second" };
    });
    render(<AssetGrid {...grid()} listKey="short" load={load} onAssets={onAssets} onCount={count} empty="empty" />);
    expect(await screen.findByText(/分页状态已失效/)).toBeInTheDocument();
    expect(load.mock.calls).toEqual([[""], ["second"], ["third"], ["fourth"]]);
    expect(onAssets).toHaveBeenLastCalledWith([a]);
    expect(count).toHaveBeenLastCalledWith(undefined);
    expect(screen.queryByText("empty")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "重新载入" }));
    expect(await screen.findByRole("button", { name: "查看 photo:b.jpg" })).toBeInTheDocument();
    expect(load.mock.calls).toEqual([[""], ["second"], ["third"], ["fourth"], [""]]);
    expect(onAssets).toHaveBeenLastCalledWith([a, b]);
    expect(count).toHaveBeenLastCalledWith(2);
  },
);

it.each(["changed", "unmounted"] as const)("does not report an old read from a %s scope", async (exit) => {
  const former = deferred<PhotoPage>();
  const formerPage = vi.fn();
  const formerError = vi.fn();
  const newPage = vi.fn();
  const newError = vi.fn();
  const oldLoad = vi.fn(() => former.promise);
  const old = (
    <AssetGrid
      {...grid()}
      listKey="former"
      load={oldLoad}
      onPage={formerPage}
      onError={formerError}
      empty="former empty"
    />
  );
  const mounted = render(old);
  await waitFor(() => expect(oldLoad).toHaveBeenCalledExactlyOnceWith(""));
  if (exit === "unmounted") mounted.unmount();
  else {
    mounted.rerender(
      <AssetGrid
        {...grid()}
        listKey="new"
        load={async () => ({ items: [asset("photo:new")] })}
        onPage={newPage}
        onError={newError}
        empty="new empty"
      />,
    );
    expect(await screen.findByRole("button", { name: "查看 photo:new.jpg" })).toBeInTheDocument();
  }
  await act(async () => {
    if (exit === "unmounted") former.reject(new TypeError("offline"));
    else former.resolve({ items: [asset("photo:former")] });
  });
  expect(screen.queryByRole("button", { name: "查看 photo:former.jpg" })).not.toBeInTheDocument();
  expect(formerPage).not.toHaveBeenCalled();
  expect(formerError).not.toHaveBeenCalled();
  expect(newError).not.toHaveBeenCalled();
  if (exit === "changed") expect(newPage).toHaveBeenCalledTimes(1);
});

it("keeps accepted rows across a failed refresh and ignores a late former tail", async () => {
  const formerTail = deferred<PhotoPage>();
  const a = asset("photo:a");
  const b = asset("photo:b");
  const count = vi.fn();
  const onPage = vi.fn();
  let firstReads = 0;
  const load = vi.fn(async (cursor: string): Promise<PhotoPage> => {
    if (cursor) return formerTail.promise;
    firstReads++;
    if (firstReads === 1) return { items: [a], next: "former-tail" };
    if (firstReads === 2) throw new TypeError("offline");
    return { items: [b] };
  });
  const props = { ...grid(), listKey: "same", load, onCount: count, onPage, empty: "empty" };
  const view = render(<AssetGrid {...props} />);
  expect(await screen.findByRole("button", { name: "查看 photo:a.jpg" })).toBeInTheDocument();
  await waitFor(() => expect(load.mock.calls).toEqual([[""], ["former-tail"]]));
  view.rerender(<AssetGrid {...props} refreshKey={1} />);
  expect(await screen.findByText(/没能刷新照片/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "查看 photo:a.jpg" })).toBeInTheDocument();
  expect(count).toHaveBeenLastCalledWith(undefined);
  await userEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("button", { name: "查看 photo:b.jpg" })).toBeInTheDocument();
  await act(async () => formerTail.resolve({ items: [asset("photo:stale")] }));
  expect(screen.queryByRole("button", { name: "查看 photo:stale.jpg" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "查看 photo:a.jpg" })).not.toBeInTheDocument();
  expect(load.mock.calls).toEqual([[""], ["former-tail"], [""], [""]]);
  expect(count).toHaveBeenLastCalledWith(1);
  expect(onPage.mock.calls).toEqual([
    [{ items: [a], next: "former-tail" }, true],
    [{ items: [b] }, true],
  ]);
});

it("makes a failed first-page refresh reachable without scrolling a long list to its tail", async () => {
  const requests: string[] = [];
  const load = async (cursor: string): Promise<PhotoPage> => {
    requests.push(cursor);
    if (requests.length === 2) throw new TypeError("offline");
    return { items: firstPage };
  };
  const onCount = vi.fn();
  const rest = { ...grid(), listKey: "large", load, onCount, empty: "empty" };
  const view = render(<AssetGrid {...rest} />);
  const scroller = view.container.querySelector<HTMLElement>("." + styles.phScroll)!;
  expect(await selectFirst()).toBeInTheDocument();
  expect(onCount).toHaveBeenLastCalledWith(200);
  view.rerender(<AssetGrid {...rest} refreshKey={1} />);
  const failure = await screen.findByRole("alert");
  expect(failure).toHaveTextContent(/没能刷新照片/);
  expect(scroller.contains(failure)).toBe(false);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("checkbox", { name: "选择 photo:0.jpg" })).toBeInTheDocument();
  expect(onCount).toHaveBeenLastCalledWith(undefined);
  expect(scroller.scrollTop).toBe(0);
  await userEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(onCount).toHaveBeenLastCalledWith(200));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(scroller.scrollTop).toBe(0);
  expect(requests).toEqual(["", "", ""]);
});

it("retires selection and first-page metadata when a text search switches to a scope with the same photo", async () => {
  const shared = asset("photo:shared", { libraryId: sharedLibrary.id });
  const narrowed = deferred<void>();
  server.use(...photosHandlers());
  server.use(
    http.get("/api/v1/photos/search", async ({ query, response }) => {
      const scoped = Boolean(query.get("library"));
      if (scoped) await narrowed.promise;
      return response(200).json({
        items: [shared],
        semantic: true,
        closest: 1,
        names: 0,
        texts: 0,
        people: scoped ? [] : ["旧查询结果人物"],
      });
    }),
  );
  render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />);
  const search = await screen.findByRole("searchbox", { name: "搜索照片" });
  fireEvent.change(search, { target: { value: "海边" } });
  fireEvent.submit(search.closest("form")!);
  const check = { name: "选择 photo:shared.jpg" };
  expect(await screen.findByText(/旧查询结果人物/)).toBeInTheDocument();
  await userEvent.click(await screen.findByRole("checkbox", check));
  expect(screen.getByText("已选 1 张")).toBeInTheDocument();
  const scope = within(screen.getByRole("radiogroup", { name: "搜索范围" }));
  try {
    await userEvent.click(scope.getByRole("radio", { name: "共享" }));
    expect(screen.queryByText("已选 1 张")).not.toBeInTheDocument();
    expect(screen.queryByText(/旧查询结果人物/)).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", check)).not.toBeInTheDocument();
  } finally {
    narrowed.resolve();
  }
  expect(await screen.findByRole("checkbox", check)).not.toBeChecked();
  expect(screen.queryByText(/旧查询结果人物/)).not.toBeInTheDocument();
});

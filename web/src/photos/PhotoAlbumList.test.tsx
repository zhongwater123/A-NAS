import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { album, photosHandlers, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { apiError, http, server } from "../test/server";
import { phoneLayoutQuery } from "../ui/usePhoneLayout";
import { PhotosPanel } from "./PhotosPanel";

const trip = album("album:trip", "旅行");
const shore = { ...trip, name: "海边" };

beforeEach(() => {
  window.localStorage.clear();
  setSession(session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" }));
  server.use(
    ...photosHandlers(),
    http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: [] })),
  );
});
afterEach(() => {
  setSession();
  vi.unstubAllGlobals();
});

function latch() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function panel() {
  render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />);
}

function sidebar() {
  return within(screen.getByRole("navigation", { name: "相册导航" }));
}

function overview() {
  return within(screen.getByRole("main"));
}

const albumOverview = () => sidebar().getByRole("button", { name: /^相册/ });
const albumInSidebar = (name = trip.name) => sidebar().getByRole("button", { name: new RegExp(name) });
const card = (name = trip.name) => overview().queryByRole("button", { name: `打开相册 ${name}` });

async function renameAlbum(user: ReturnType<typeof userEvent.setup>) {
  await user.click(albumInSidebar());
  await user.click(await screen.findByRole("button", { name: "重命名相册" }));
  const input = within(screen.getByRole("dialog")).getByRole("textbox");
  await user.clear(input);
  await user.type(input, `${shore.name}{Enter}`);
  expect(await screen.findByRole("heading", { name: shore.name })).toBeTruthy();
}

describe("PhotosPanel album list recovery", () => {
  it("reads a desktop album list only once even when both surfaces are visible", async () => {
    const reads: string[] = [];
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ params, response }) => {
        reads.push(params.libraryId);
        return response(200).json({ items: [trip] });
      }),
    );
    const user = userEvent.setup();
    panel();
    await waitFor(() => expect(albumInSidebar()).toBeTruthy());
    await user.click(albumOverview());
    expect(await overview().findByRole("button", { name: "打开相册 旅行" })).toBeTruthy();
    expect(albumInSidebar()).toBeTruthy();
    expect(reads).toEqual([privateLibrary.id]);
  });

  it("shares a failed first read and retries only the current library once", async () => {
    const reads: string[] = [];
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ params, response }) => {
        reads.push(params.libraryId);
        return reads.length === 1 ? HttpResponse.error() : response(200).json({ items: [trip] });
      }),
    );
    const user = userEvent.setup();
    panel();
    expect(await screen.findByRole("alert")).toHaveTextContent("相册列表读取失败");
    expect(sidebar().getByRole("button", { name: "重试读取相册" })).toBeTruthy();
    await user.click(albumOverview());
    expect(overview().getByRole("alert")).toHaveTextContent("相册列表读取失败");
    // The card alone is how a library without albums looks.
    expect(overview().queryByRole("button", { name: /^新建相册/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: "重试读取相册" })).toHaveLength(1);
    expect(reads).toEqual([privateLibrary.id]);
    await user.click(overview().getByRole("button", { name: "重试读取相册" }));
    expect(await overview().findByRole("button", { name: "打开相册 旅行" })).toBeTruthy();
    expect(overview().getByRole("button", { name: /^新建相册/ })).toBeTruthy();
    expect(albumInSidebar()).toBeTruthy();
    expect(reads).toEqual([privateLibrary.id, privateLibrary.id]);
  });

  it("rechecks a viewing grant when opening the overview and reports empty only after success", async () => {
    const own = { ...privateLibrary, id: "library:admin", ownerUserId: "user:admin" };
    const viewed = {
      ...privateLibrary,
      ownerName: "合成成员",
      viewing: { grantId: "viewing:fixture", expiresAt: "2099-01-01T00:00:00Z" },
    };
    const original = album("album:viewed", "成员合照", { libraryId: viewed.id });
    let viewedReads = 0;
    server.use(...photosHandlers({ libraries: () => [own, sharedLibrary, viewed] }));
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ params, response }) => {
        if (params.libraryId !== viewed.id) return response(200).json({ items: [] });
        viewedReads += 1;
        if (viewedReads === 2) return HttpResponse.error();
        return response(200).json({ items: viewedReads === 1 ? [original] : [] });
      }),
    );
    const user = userEvent.setup();
    render(<PhotosPanel userId="user:admin" userName="admin" isAdmin />);
    await user.click(await screen.findByRole("tab", { name: "合成成员" }));
    await waitFor(() => expect(albumInSidebar(original.name)).toBeTruthy());
    await user.click(albumOverview());
    expect(await overview().findByRole("alert")).toHaveTextContent("相册列表读取失败");
    expect(screen.queryByText(original.name)).toBeNull();
    expect(screen.queryByText("没有相册")).toBeNull();
    expect(screen.queryByRole("button", { name: "新建相册" })).toBeNull();
    await user.click(overview().getByRole("button", { name: "重试读取相册" }));
    expect(await overview().findByText("这个图库还没有相册。")).toBeTruthy();
    expect(viewedReads).toBe(3);
  });

  it.each([
    ["a lost connection", undefined],
    ["a timed out request", 408],
    ["too many requests", 429],
  ] as const)("keeps old current-library rows marked as such when a mutation refresh meets %s", async (_, status) => {
    let reads = 0;
    const renames: unknown[] = [];
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ response }) => {
        reads += 1;
        if (reads !== 2) return response(200).json({ items: [reads === 1 ? trip : shore] });
        return status ? response.untyped(HttpResponse.json(apiError("busy"), { status })) : HttpResponse.error();
      }),
      http.patch("/api/v1/photos/albums/{albumId}", async ({ request, response }) => {
        renames.push(await request.json());
        return response(200).json(shore);
      }),
    );
    const user = userEvent.setup();
    panel();
    await waitFor(() => expect(albumInSidebar()).toBeTruthy());
    await renameAlbum(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("以下是上次的结果");
    expect(albumInSidebar()).toBeTruthy();
    await user.click(albumOverview());
    expect(card()).toBeTruthy();
    expect(overview().getByRole("alert")).toHaveTextContent("以下是上次的结果");
    await user.click(overview().getByRole("button", { name: "重试读取相册" }));
    expect(await overview().findByRole("button", { name: "打开相册 海边" })).toBeTruthy();
    expect(albumInSidebar(shore.name)).toBeTruthy();
    expect(reads).toBe(3);
    expect(renames).toEqual([{ name: shore.name }]);
  });

  it("never restores old rows after a 404, even if the next retry also fails", async () => {
    let reads = 0;
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ response }) => {
        reads += 1;
        if (reads === 2) return response(404).json(apiError("not_found"));
        if (reads === 3) return HttpResponse.error();
        return response(200).json({ items: [reads === 1 ? trip : shore] });
      }),
      http.patch("/api/v1/photos/albums/{albumId}", ({ response }) => response(200).json(shore)),
    );
    const user = userEvent.setup();
    panel();
    await waitFor(() => expect(albumInSidebar()).toBeTruthy());
    await renameAlbum(user);
    expect(await sidebar().findByRole("alert")).toHaveTextContent("相册列表读取失败");
    expect(sidebar().queryByRole("button", { name: /旅行/ })).toBeNull();
    await user.click(albumOverview());
    expect(card()).toBeNull();
    await user.click(overview().getByRole("button", { name: "重试读取相册" }));
    await waitFor(() => expect(reads).toBe(3));
    await waitFor(() => expect(overview().getByRole("button", { name: "重试读取相册" })).toBeEnabled());
    expect(overview().getByRole("alert")).toHaveTextContent("相册列表读取失败");
    expect(card()).toBeNull();
    expect(sidebar().queryByRole("button", { name: /旅行/ })).toBeNull();
    await user.click(overview().getByRole("button", { name: "重试读取相册" }));
    expect(await overview().findByRole("button", { name: "打开相册 海边" })).toBeTruthy();
    expect(reads).toBe(4);
  });

  it("cancels a delayed old library and does not render it in either surface", async () => {
    const old = latch();
    const release = latch();
    const answered = latch();
    let cancelled: AbortSignal | undefined;
    const reads: string[] = [];
    const shared = album("album:shared", "共享合照", { libraryId: sharedLibrary.id });
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", async ({ params, request, response }) => {
        reads.push(params.libraryId);
        if (params.libraryId === privateLibrary.id) {
          cancelled = request.signal;
          old.resolve();
          await release.promise;
          answered.resolve();
          return response(200).json({ items: [trip] });
        }
        return response(200).json({ items: [shared] });
      }),
    );
    const user = userEvent.setup();
    panel();
    try {
      await old.promise;
      await user.click(albumOverview());
      await user.click(sidebar().getByRole("tab", { name: "共享" }));
      expect(await overview().findByRole("button", { name: "打开相册 共享合照" })).toBeTruthy();
      expect(albumInSidebar(shared.name)).toBeTruthy();
      await waitFor(() => expect(cancelled?.aborted).toBe(true));
      await act(async () => {
        release.resolve();
        await answered.promise;
      });
      expect(card()).toBeNull();
      expect(sidebar().queryByRole("button", { name: /旅行/ })).toBeNull();
      expect(reads).toEqual([privateLibrary.id, sharedLibrary.id]);
    } finally {
      release.resolve();
    }
  });

  it("replaces an in-flight first list after the user creates an album", async () => {
    const initial = latch();
    const release = latch();
    const answered = latch();
    let oldRequest: AbortSignal | undefined;
    let reads = 0;
    const created = album("album:new", "新加坡");
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", async ({ request, response }) => {
        if (++reads === 1) {
          oldRequest = request.signal;
          initial.resolve();
          await release.promise;
          answered.resolve();
          return response(200).json({ items: [trip] });
        }
        return response(200).json({ items: [created, trip] });
      }),
      http.post("/api/v1/photos/libraries/{libraryId}/albums", ({ response }) => response(201).json(created)),
    );
    const user = userEvent.setup();
    panel();
    try {
      await initial.promise;
      await user.click(sidebar().getByRole("button", { name: "新建相册" }));
      await user.type(within(screen.getByRole("dialog")).getByRole("textbox"), `${created.name}{Enter}`);
      expect(await screen.findByRole("heading", { name: created.name })).toBeTruthy();
      await waitFor(() => expect(albumInSidebar(created.name)).toBeTruthy());
      expect(oldRequest?.aborted).toBe(true);
      await act(async () => {
        release.resolve();
        await answered.promise;
      });
      expect(albumInSidebar(created.name)).toBeTruthy();
      expect(reads).toBe(2);
    } finally {
      release.resolve();
    }
  });

  it("does not read albums on a phone until the album overview is opened", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === phoneLayoutQuery }));
    const reads: string[] = [];
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ params, response }) => {
        reads.push(params.libraryId);
        return response(200).json({ items: [trip] });
      }),
    );
    const user = userEvent.setup();
    panel();
    const nav = within(await screen.findByRole("navigation", { name: "相册导航" }));
    expect(nav.getByRole("button", { name: "图库" })).toHaveAttribute("aria-current", "page");
    expect(reads).toEqual([]);
    await user.click(nav.getByRole("button", { name: "相册" }));
    expect(await overview().findByRole("button", { name: "打开相册 旅行" })).toBeTruthy();
    expect(reads).toEqual([privateLibrary.id]);
  });
});

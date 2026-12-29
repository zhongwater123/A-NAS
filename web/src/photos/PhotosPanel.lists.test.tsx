// How the grids of the window read their photos: the timeline a month at a
// time, any other list, of which an album stands here, a page at a time.
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, type JsonBodyType } from "msw";
import { describe, expect, it, vi } from "vitest";

import type { PhotoAsset } from "../api.generated";
import { deferred } from "../test/deferred";
import { asset, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { scrolls } from "../test/layout";
import { http, pathOf } from "../test/server";
import type { PhotoMonth } from "./api";
import {
  choose,
  mine,
  openPhoto,
  openPhotos,
  press,
  reads,
  refuse,
  serve,
  setupPhotosPanel,
  shown,
  sidebar,
  trip,
} from "./testPhotosPanel";

setupPhotosPanel();

const api = "/api/v1/photos";
type Answer = JsonBodyType | Response;
type Read = (cursor: string, month: string) => Answer | Promise<Answer>;
const unavailable = () => refuse(503, "photos_unavailable");
const answer = async (body: Answer | Promise<Answer>) => {
  const answered = await body;
  return answered instanceof Response ? answered : HttpResponse.json(answered);
};

// Photos in the middle of a day, whatever the time zone of the tests.
const photoOf = (id: string, day: string, more: Partial<PhotoAsset> = {}) =>
  asset(`photo:${id}`, { takenAt: `${day}T12:00:00Z`, ...more });
const may = (id: string, more?: Partial<PhotoAsset>) => photoOf(id, "2025-05-20", more);

type List = "timeline" | "album";
// openList opens the timeline of months or the album 旅行, read a page at a time by read.
async function openList(list: List, read: Read, months: PhotoMonth[] = [{ month: "2025-05", photos: 9, videos: 0 }]) {
  serve(
    { albums: { [privateLibrary.id]: () => [trip] } },
    http.get("/api/v1/photos/libraries/{libraryId}/timeline/months", ({ response }) =>
      response(200).json({ items: list === "timeline" ? months : [] }),
    ),
    http.get("/api/v1/photos/libraries/{libraryId}/timeline", async ({ query, response }) =>
      response.untyped(await answer(read(query.get("cursor") ?? "", query.get("month")!))),
    ),
    http.get("/api/v1/photos/albums/{albumId}/assets", async ({ query, response }) =>
      response.untyped(await answer(read(query.get("cursor") ?? "", ""))),
    ),
    // Renaming a photo has the window read its list again.
    http.patch("/api/v1/photos/assets/{assetId}", ({ params, response }) => response(200).json(may(params.assetId))),
    http.get("/api/v1/photos/assets/{assetId}", ({ params, response }) =>
      response(200).json(may(params.assetId.replace("photo:", ""))),
    ),
  );
  const panel = openPhotos();
  if (list === "album") await panel.user.click(await (await sidebar()).findByRole("button", { name: /^旅行/ }));
  const refresh = async (name: string) => {
    await openPhoto(panel.user, name);
    await press(panel.user, "重命名照片");
    await panel.user.keyboard("新名字{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名照片" })).toBeNull());
    await press(panel.user, "关闭查看");
  };
  return { ...panel, refresh };
}
const cursors = () =>
  reads
    .filter((path) => /\/(timeline|assets)\?/.test(path))
    .map((path) => new URL(path, "http://nas").searchParams.get("cursor") ?? "");
// The grid of photos scrolls as a whole; the sidebar beside it does too.
const scroller = () => [...screen.getByRole("main").querySelectorAll<HTMLElement>("div")].find(scrolls)!;
const scrollTo = (top: number) => {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
};

describe("a list of photos", () => {
  it.each<{ list: List; says: string }>([
    { list: "timeline", says: "2025年5月：照片没能载入。相册暂时不可用" },
    { list: "album", says: "没能载入照片相册暂时不可用" },
  ])("($list) says that its first photos could not be read, and reads them on 重试", async ({ list, says }) => {
    let failing = true;
    const { user } = await openList(list, () => (failing ? unavailable() : { items: [may("a")] }));
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    expect(screen.queryByText(/相册是空的|把照片拖到这里/)).toBeNull();
    failing = false;
    await press(user, "重试");
    await waitFor(() => expect(shown()).toEqual(["photo:a.jpg"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each<{ list: List; status: number; says: RegExp; again?: string }>([
    { list: "timeline", status: 401, says: /请重新登录/ },
    { list: "timeline", status: 403, says: /没有权限查看/, again: "重试" },
    { list: "timeline", status: 404, says: /已不存在/, again: "重试" },
    { list: "album", status: 401, says: /请重新登录/ },
    { list: "album", status: 403, says: /没有权限查看/, again: "重新载入" },
    { list: "album", status: 404, says: /已不存在/, again: "重新载入" },
  ])("($list) is taken away, and what was chosen in it, once a read answers $status", async (row) => {
    const denied = deferred();
    let allowed = false;
    const { user } = await openList(row.list, async (cursor) => {
      if (!cursor) return allowed ? { items: [may("a")] } : { items: [may("a")], next: "tail" };
      await denied.promise;
      return refuse(row.status, { 401: "authentication_required", 403: "forbidden", 404: "not_found" }[row.status]!);
    });
    await choose(user, "photo:a.jpg");
    expect(screen.getByText("已选 1 张")).toBeVisible();
    denied.resolve();
    expect(await screen.findByText("没能载入照片")).toBeVisible();
    expect(screen.getByText(row.says)).toBeVisible();
    expect(shown()).toEqual([]);
    expect(screen.queryByText(/^已选|相册是空的|把照片拖到这里/)).toBeNull();
    if (!row.again) {
      expect(screen.queryByRole("button", { name: /^重试$|重新载入/ })).toBeNull();
      return;
    }
    allowed = true;
    await press(user, row.again);
    await waitFor(() => expect(shown()).toEqual(["photo:a.jpg"]));
    expect(screen.queryByText("已选 1 张")).toBeNull();
  });

  const malformed = "服务返回的内容不完整";
  const expired = "分页状态已失效";
  const b = may("b");
  it.each<{ list: List; problem: string; pages: Record<string, () => Answer>; says: string; restarts?: boolean }>([
    { list: "timeline", problem: "503", pages: { tail: unavailable }, says: "相册暂时不可用" },
    {
      list: "timeline",
      problem: "a photo without its name",
      pages: { tail: () => ({ items: [b, { ...b, name: undefined }] }) },
      says: malformed,
    },
    {
      list: "timeline",
      problem: "a photo taken on no day",
      pages: { tail: () => ({ items: [b, may("c", { takenAt: "2025-02-31T12:00:00Z" })] }) },
      says: malformed,
    },
    {
      list: "timeline",
      problem: "a photo of another library",
      pages: { tail: () => ({ items: [b, may("c", { libraryId: sharedLibrary.id })] }) },
      says: malformed,
    },
    {
      list: "timeline",
      problem: "pages that go in a circle",
      pages: { tail: () => ({ items: [b], next: "t2" }), t2: () => ({ items: [], next: "tail" }) },
      says: expired,
      restarts: true,
    },
    {
      list: "timeline",
      problem: "a cursor it does not know",
      pages: { tail: () => refuse(400, "invalid_cursor") },
      says: expired,
      restarts: true,
    },
    { list: "album", problem: "503", pages: { tail: unavailable }, says: "没能载入更多照片。 相册暂时不可用" },
    { list: "album", problem: "no list", pages: { tail: () => ({ items: null }) }, says: malformed },
    { list: "album", problem: "a broken cursor", pages: { tail: () => ({ items: [b], next: 200 }) }, says: malformed },
    {
      list: "album",
      problem: "pages that go in a circle",
      pages: { tail: () => ({ items: [], next: "t2" }), t2: () => ({ items: [b], next: "tail" }) },
      says: expired,
      restarts: true,
    },
    {
      list: "album",
      problem: "a cursor it does not know",
      pages: { tail: () => refuse(400, "invalid_cursor") },
      says: expired,
      restarts: true,
    },
  ])("($list) keeps what it has when its next page is $problem, and goes on when asked", async (row) => {
    let failing = true;
    const { user } = await openList(row.list, (cursor) => {
      if (failing && cursor) return row.pages[cursor]();
      // The photo at the seam comes twice.
      if (cursor) return { items: [may("a"), b] };
      return failing ? { items: [may("a")], next: "tail" } : { items: [may("a"), b] };
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(row.says);
    expect(shown()).toEqual(["photo:a.jpg"]);
    await choose(user, "photo:a.jpg");
    const failed = cursors();
    expect(failed).toEqual(["", ...Object.keys(row.pages)]);
    failing = false;
    await press(user, row.restarts ? /^重新载入/ : "重试");
    await waitFor(() => expect(shown()).toEqual(["photo:a.jpg", "photo:b.jpg"]));
    expect(cursors()).toEqual([...failed, row.restarts ? "" : "tail"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("已选 1 张")).toBeVisible();
    await choose(user, "photo:a.jpg");
    // The photos it has now count, not those the month was said to hold.
    expect(screen.getAllByText(row.list === "album" ? "2 张 · 我的图库" : "2 张照片")[0]).toBeVisible();
  });

  it("(album) keeps its photos when reading them again fails, says so above them and reads them on 重试", async () => {
    let state = "first";
    const { user, refresh } = await openList("album", () => {
      if (state === "failing") return HttpResponse.error();
      return { items: state === "first" ? [may("a"), may("b")] : [may("b")] };
    });
    await screen.findByRole("button", { name: "查看 photo:a.jpg" });
    state = "failing";
    await refresh("photo:b.jpg");
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("没能刷新照片。 网络连接中断，请检查网络后重试");
    // In sight wherever the long list stands.
    expect(scroller().contains(notice)).toBe(false);
    expect(shown()).toHaveLength(2);
    state = "later";
    await press(user, "重试");
    await waitFor(() => expect(shown()).toEqual(["photo:b.jpg"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("(album) loads more only near its end, and selects by a box drawn from its empty space", async () => {
    const photos = Array.from({ length: 240 }, (_, n) => may(String(n)));
    await openList("album", (cursor) =>
      cursor ? { items: photos.slice(200) } : { items: photos.slice(0, 200), next: "tail" },
    );
    await screen.findByRole("button", { name: "查看 photo:0.jpg" });
    expect(reads).toContain(`${api}/albums/album%3Atrip/assets?limit=200`);
    expect(cursors()).toEqual([""]);
    scrollTo(1_000_000);
    await waitFor(() => expect(cursors()).toEqual(["", "tail"]));
    await screen.findByText("240 张 · 我的图库");
    scrollTo(1_000_000);
    await waitFor(() => expect(shown()).toContain("photo:239.jpg"));

    vi.spyOn(scroller(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 800));
    const end = Number.parseFloat(scroller().querySelector<HTMLElement>("div")!.style.height);
    scrollTo(end - 800);
    const drag = (fromY: number, toY: number) => {
      fireEvent.pointerDown(scroller(), { button: 0, clientX: 980, clientY: fromY });
      fireEvent.pointerMove(scroller(), { clientX: 2, clientY: toY });
      fireEvent.pointerUp(scroller());
    };
    drag(790, 690);
    expect(screen.getByText(/^已选 \d 张$/)).toBeVisible();
    // Below the last photo it selects nothing.
    drag(790, 760);
    expect(screen.queryByText(/^已选/)).toBeNull();
  });
});

describe("the timeline", () => {
  it("shows the first photos of a long month at once, and goes on from where a later read failed", async () => {
    const photos = Array.from({ length: 1000 }, (_, n) =>
      n < 4 ? photoOf(String(n), "2025-05-29") : photoOf(String(n), "2025-05-28"),
    );
    const held = deferred();
    let failing = true;
    const { user } = await openList(
      "timeline",
      async (cursor) => {
        if (!cursor) return { items: photos.slice(0, 500), next: "second" };
        await held.promise;
        if (cursor === "second") return { items: photos.slice(500, 750), next: "third" };
        return failing ? unavailable() : { items: photos.slice(750) };
      },
      [{ month: "2025-05", photos: 1000, videos: 0 }],
    );
    await choose(user, "photo:0.jpg");
    expect(screen.getByText("1000 张 · 只显示已载入的部分")).toBeVisible();
    // A day is chosen as a whole only once all of it is there.
    const day = (count: number) => screen.queryByRole("checkbox", { name: new RegExp(`的 ${count} 张照片$`) });
    expect(day(4)).toBeInTheDocument();
    expect(day(496)).toBeNull();
    held.resolve();
    expect(await screen.findByRole("alert")).toHaveTextContent("2025年5月：剩余照片没能载入。相册暂时不可用");
    failing = false;
    await press(user, "重试");
    await waitFor(() => expect(day(996)).toBeInTheDocument());
    expect(screen.queryByText(/只显示已载入的部分/)).toBeNull();
    expect(screen.getByText("已选 1 张")).toBeVisible();
    const path = `${api}/libraries/library%3Amine/timeline?month=2025-05`;
    expect(reads.filter((read) => read.startsWith(path))).toEqual([
      `${path}&limit=500`,
      ...["second", "third", "third"].map((cursor) => `${path}&cursor=${cursor}&limit=500`),
    ]);
  });

  // Months of 300 photos between the first and the last keep the last out of reach.
  const between = ["2024", "2023"].flatMap((year) =>
    Array.from({ length: 12 }, (_, n) => `${year}-${String(12 - n).padStart(2, "0")}`),
  );
  const months = ["2025-05", ...between].map((month) => ({ month, photos: 300, videos: 0 }));

  it("keeps a month as it was until all of it was read again, and loads the one scrolled to meanwhile", async () => {
    const held = deferred();
    let again = false;
    const { refresh } = await openList(
      "timeline",
      async (cursor, month) => {
        if (month === "2023-01") return { items: [photoOf("last", "2023-01-19")] };
        if (month !== "2025-05") return new Promise(() => {});
        if (!again) return { items: [may("a")] };
        if (!cursor) return { items: [may("new")], next: "tail" };
        await held.promise;
        return { items: [may("a")] };
      },
      months,
    );
    await screen.findByRole("button", { name: "查看 photo:a.jpg" });
    again = true;
    await refresh("photo:a.jpg");
    await waitFor(() => expect(cursors()).toContain("tail"));
    expect(shown()).toEqual(["photo:a.jpg"]);
    scrollTo(1_000_000);
    await waitFor(() => expect(shown()).toContain("photo:last.jpg"));
    held.resolve();
    scrollTo(0);
    await waitFor(() => expect(shown().slice(0, 2)).toEqual(["photo:new.jpg", "photo:a.jpg"]));
  });

  it("stays at the month scrubbed to while the one above it turns out longer than it was taken for", async () => {
    const held = deferred();
    await openList(
      "timeline",
      async (_, month) => {
        const ids = Array.from({ length: 300 }, (_, n) => String(n));
        if (month === "2024-12") return { items: ids.map((id) => photoOf(`d${id}`, "2024-12-20")) };
        await held.promise;
        // Panoramas take a row for each two.
        return { items: ids.map((id) => may(id, { width: 12_000, height: 4000 })) };
      },
      months.slice(0, 2),
    );
    const scrubber = await screen.findByRole("scrollbar", { name: "时间轴" });
    expect(scrubber).toHaveAttribute("aria-valuetext", "2025年5月");
    fireEvent.keyDown(scrubber, { key: "End" });
    fireEvent.scroll(scroller());
    await waitFor(() => expect(scrubber).toHaveAttribute("aria-valuetext", "2024年12月"));
    await waitFor(() => expect(shown()).toContain("photo:d299.jpg"));
    const before = shown();
    held.resolve();
    const { scrollTop } = scroller();
    await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(scrollTop + 1000));
    fireEvent.scroll(scroller());
    expect(scrubber).toHaveAttribute("aria-valuetext", "2024年12月");
    expect(shown()).toEqual(before);
  });
});

describe("the thumbnails still being made", () => {
  const image = (name: string) => screen.getByRole("img", { name }).getAttribute("src");
  const tick = (ms = 3000) => act(() => vi.advanceTimersByTimeAsync(ms));

  // openAlbum opens an album of photos; read answers what became of one.
  async function openAlbum(photos: PhotoAsset[], read: (photo: PhotoAsset) => Answer | Promise<Answer>) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const asked: Array<{ name: string; signal: AbortSignal }> = [];
    serve(
      { albums: { [privateLibrary.id]: () => [trip] }, timelines: mine(() => []) },
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: photos })),
      http.get("/api/v1/photos/assets/{assetId}", async ({ request, response }) => {
        const photo = photos.find((item) => pathOf(request).endsWith(encodeURIComponent(item.id)))!;
        asked.push({ name: photo.name, signal: request.signal });
        return response.untyped(await answer(read(photo)));
      }),
    );
    const panel = openPhotos();
    await panel.user.click(await (await sidebar()).findByRole("button", { name: /^旅行/ }));
    await screen.findByRole("img", { name: photos[0].name });
    return { ...panel, asked };
  }

  it("are asked for eight at a time, of the photos in sight only, and no longer than nine seconds each", async () => {
    const photos = Array.from({ length: 300 }, (_, n) => may(String(n), { thumbnail: "pending" }));
    const held = deferred();
    let slow = true;
    const { asked, unmount } = await openAlbum(photos, async (photo) => {
      if (slow) await held.promise;
      return { ...photo, thumbnail: "ready" };
    });
    const inSight = shown();
    expect(image("photo:0.jpg")).toBe(`${api}/assets/photo%3A0/original`);
    await tick();
    await vi.waitFor(() => expect(asked).toHaveLength(8));
    await tick(6000);
    expect(asked).toHaveLength(8);
    slow = false;
    await tick(6000);
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(8));
    expect(asked.slice(0, 8).every(({ signal }) => signal.aborted)).toBe(true);
    for (let round = 0; round < 10; round++) await tick();
    await vi.waitFor(() => expect(inSight.map(image).filter((src) => src!.endsWith("/original"))).toEqual([]));
    expect(asked.filter(({ name }) => !inSight.includes(name))).toEqual([]);

    scrollTo(3000);
    await vi.waitFor(() => expect(shown()).not.toContain("photo:0.jpg"));
    await tick();
    const later = shown();
    await vi.waitFor(() => expect(asked.some(({ name }) => later.includes(name))).toBe(true));
    unmount();
    const { length } = asked;
    await tick(12_000);
    expect(asked).toHaveLength(length);
    held.resolve();
  });

  it("take the place of the originals once the photo asked for has one, a video's too", async () => {
    const pending = { thumbnail: "pending" } as const;
    const video = may("clip", { ...pending, mediaType: "video/mp4", video: { duration: 5 } });
    let matches = false;
    const photos = [may("a", pending), may("failed", pending), may("moved", pending), video];
    const { asked } = await openAlbum(photos, (photo) => {
      if (photo.id === "photo:failed") return { ...photo, thumbnail: "failed" };
      if (photo.id === "photo:moved" && !matches) return { ...photo, libraryId: "library:other", thumbnail: "ready" };
      // Only the thumbnail is taken from the answer.
      return { ...photo, name: photo.video ? photo.name : "stale.jpg", thumbnail: "ready" };
    });
    await tick();
    await vi.waitFor(() => expect(image("photo:a.jpg")).toMatch(/\/thumbnail$/));
    await vi.waitFor(() => expect(image("photo:clip.jpg")).toMatch(/\/thumbnail$/));
    expect(image("photo:failed.jpg")).toMatch(/\/original$/);
    expect(image("photo:moved.jpg")).toMatch(/\/original$/);
    matches = true;
    asked.length = 0;
    await tick();
    await vi.waitFor(() => expect(image("photo:moved.jpg")).toMatch(/\/thumbnail$/));
    await tick(6000);
    // Those that are settled are not asked for again.
    expect(asked.map(({ name }) => name)).toEqual(["photo:moved.jpg"]);
  });

  it("are not asked for while the page is hidden", async () => {
    let hidden = true;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const photo = may("a", { thumbnail: "pending" });
    const { asked } = await openAlbum([photo], () => ({ ...photo, thumbnail: "ready" }));
    await tick(6000);
    expect(asked).toEqual([]);
    hidden = false;
    fireEvent(document, new Event("visibilitychange"));
    await tick();
    await vi.waitFor(() => expect(image("photo:a.jpg")).toMatch(/\/thumbnail$/));
  });
});

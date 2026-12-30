import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import type { PhotoAsset } from "../api.generated";
import { installTouchInput } from "../lib/touch";
import { deferred } from "../test/deferred";
import { familyBaby, familyOverview, familyRecord } from "../test/handlers/family";
import { album, asset, photoDetails, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { http } from "../test/server";
import { phoneLayoutQuery } from "../ui/usePhoneLayout";
import {
  admin,
  adminLibraries,
  choose,
  dialog,
  downloads,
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
  tileOf,
  trip,
  viewed,
  viewer,
  writes,
} from "./testPhotosPanel";

setupPhotosPanel();

const unavailable = "相册暂时不可用：数据卷未就绪，或此设备尚未启用相册";
const api = "/api/v1/photos";
// Three days of photos, newest first, two months.
const photos = () => [
  asset("photo:1", { takenAt: "2026-05-03T08:00:00Z" }),
  asset("photo:2", { takenAt: "2026-05-02T08:00:00Z" }),
  asset("photo:3"),
  asset("photo:4", { takenAt: "2026-04-01T08:00:00Z" }),
];

// trashing keeps the library's photos and moves them to the trash and back,
// but for the one that refuses.
function trashing(items: PhotoAsset[], refuses?: string) {
  const trashed = new Set<string>();
  serve(
    { timelines: mine(() => items.filter((photo) => !trashed.has(photo.id))) },
    http.delete("/api/v1/photos/assets/{assetId}", ({ params, response }) => {
      if (params.assetId === refuses) return response.untyped(refuse(503, "photos_unavailable"));
      trashed.add(params.assetId);
      return response(200).json(asset(params.assetId));
    }),
    http.post("/api/v1/photos/assets/{assetId}/restore", ({ params, response }) => {
      trashed.delete(params.assetId);
      return response(200).json(asset(params.assetId));
    }),
  );
}

describe("the timeline", () => {
  it("shows the member's photos by month and day, by thumbnail or, without one, by the original", async () => {
    const months = deferred();
    serve(
      {
        timelines: mine(() => [
          asset("photo:a"),
          asset("photo:b", { thumbnail: "pending", duplicate: "duplicate" }),
          asset("photo:c", { takenAt: undefined }),
          asset("photo:clip", { mediaType: "video/mp4", video: { duration: 3 } }),
        ]),
      },
      http.get("/api/v1/photos/libraries/{libraryId}/timeline/months", () => months.promise),
    );
    const { user } = openPhotos();
    // Until they are read, the library does not look empty.
    await waitFor(() => expect(reads).toContain(`${api}/libraries/library%3Amine/timeline/months`));
    expect(screen.queryByText("把照片拖到这里")).toBeNull();
    months.resolve();
    expect(await screen.findByRole("heading", { name: "2026年10月" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "2026年5月" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "我的", selected: true })).toBeVisible();
    expect(await screen.findByText("3 张照片 · 1 个视频")).toBeVisible();
    expect(await screen.findByRole("checkbox", { name: /选择.*5月1日.*3 张照片/ })).not.toBeChecked();
    expect(within(tileOf("photo:b.jpg")).getByText("重复")).toBeVisible();
    const picture = (name: string) => screen.getByRole("img", { name });
    expect(picture("photo:a.jpg")).toHaveAttribute("src", `${api}/assets/photo%3Aa/thumbnail`);
    expect(picture("photo:b.jpg")).toHaveAttribute("src", `${api}/assets/photo%3Ab/original`);
    // A ready thumbnail that cannot be fetched falls back to the original.
    fireEvent.error(picture("photo:a.jpg"));
    expect(picture("photo:a.jpg")).toHaveAttribute("src", `${api}/assets/photo%3Aa/original`);

    const height = () => Number.parseFloat(tileOf("photo:c.jpg").style.height);
    const before = height();
    await press(user, "放大照片");
    expect(height()).toBeGreaterThan(before);
    await press(user, "收起侧栏");
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it.each([
    ["the libraries", "/api/v1/photos/libraries"],
    ["the photos", "/api/v1/photos/libraries/{libraryId}/timeline/months"],
  ] as const)("says that it could not read %s, not that there are none, and reads them on 重试", async (_, path) => {
    let failing = true;
    serve(
      { timelines: mine(photos) },
      http.get(path, ({ response }) => (failing ? response.untyped(refuse(503, "photos_unavailable")) : undefined)),
    );
    const { user } = openPhotos();
    expect(await screen.findByText(unavailable, { exact: false })).toBeVisible();
    expect(screen.queryByText("把照片拖到这里")).toBeNull();
    failing = false;
    await press(user, "重试");
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(screen.queryByText(unavailable, { exact: false })).toBeNull();
  });

  it("keeps its photos when reading them again fails, and says so", async () => {
    let failing = false;
    serve(
      { timelines: mine(photos) },
      http.patch("/api/v1/photos/assets/{assetId}", ({ response }) => {
        failing = true;
        return response(200).json(asset("photo:1", { name: "新名字.jpg" }));
      }),
      http.get("/api/v1/photos/libraries/{libraryId}/timeline/months", () =>
        failing ? HttpResponse.error() : undefined,
      ),
    );
    const { user } = openPhotos();
    await openPhoto(user, "photo:1.jpg");
    await press(user, "重命名照片");
    await user.keyboard("新名字{Enter}");
    await viewer("新名字.jpg");
    await press(user, "关闭查看");
    expect(await screen.findByText("网络连接中断，请检查网络后重试")).toBeVisible();
    expect(shown()).toHaveLength(4);
  });
});

describe("the viewer", () => {
  const two = () => [asset("photo:a", { takenAt: "2026-05-02T08:00:00Z" }), asset("photo:b")];

  it("shows a photo with its details, steps with the arrow keys and closes with Escape", async () => {
    const [a, b] = two();
    serve({ timelines: mine(() => [{ ...a, alsoKeptBy: ["bob", "carol"] }, b]) });
    const { user } = openPhotos();
    await openPhoto(user, "photo:a.jpg");
    const view = await viewer("photo:a.jpg");
    expect(await view.findByText("4000 × 3000 · 12.0 MP")).toBeVisible();
    expect(view.getByText("bob、carol 也保存了这张照片。")).toBeVisible();
    await user.keyboard("{ArrowRight}");
    await viewer("photo:b.jpg");
    await user.keyboard("i");
    expect(screen.queryByText("4000 × 3000 · 12.0 MP")).toBeNull();
    await user.keyboard("{ArrowLeft}");
    await viewer("photo:a.jpg");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says when a clear preview fails, offers the original, and tries again on 重试预览", async () => {
    serve({ timelines: mine(() => [asset("photo:a", { name: "合成.heic", mediaType: "image/heic" })]) });
    const { user } = openPhotos();
    await openPhoto(user, "合成.heic");
    const view = await viewer("合成.heic");
    const photo = () => view.getByRole("img", { name: "合成.heic" });
    // The thumbnail stands in for it until it is there.
    const low = () => photo().parentElement!.querySelector(`img[src="${api}/assets/photo%3Aa/thumbnail"]`);
    expect(photo()).toHaveAttribute("src", `${api}/assets/photo%3Aa/preview`);
    fireEvent.error(photo());
    expect(await view.findByText("无法显示清晰预览。")).toBeVisible();
    expect(low()).toBeInTheDocument();
    expect(view.getByRole("button", { name: "下载原图" })).toBeVisible();
    const failed = photo();
    // The space bar presses the button, and the viewer has its keys back.
    view.getByRole("button", { name: "重试预览" }).focus();
    await user.keyboard(" ");
    expect(photo()).not.toBe(failed);
    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(photo()).toHaveAttribute("src", `${api}/assets/photo%3Aa/preview`);
    expect(view.getByText("正在重新加载预览…")).toBeVisible();
    fireEvent.load(photo());
    expect(view.queryByText(/无法显示清晰预览|正在重新加载预览/)).toBeNull();
    expect(low()).toBeNull();
  });

  it("shows a photo another window asks for, or says that it is gone", async () => {
    serve(
      { timelines: mine(two) },
      photoDetails(() => [asset("photo:z")]),
    );
    const handled = vi.fn();
    const { user, unmount } = openPhotos({ intent: { assetId: "photo:z" }, onIntentHandled: handled });
    await viewer("photo:z.jpg");
    expect(handled).toHaveBeenCalledWith({ assetId: "photo:z" });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    unmount();

    openPhotos({ intent: { assetId: "photo:gone" }, onIntentHandled: handled });
    expect(await screen.findByText("照片或相册已不存在")).toBeVisible();
    expect(handled).toHaveBeenLastCalledWith({ assetId: "photo:gone" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(shown()).toHaveLength(2));
  });

  it("moves its photo to the trash, says so over the next one and takes it back on 撤销", async () => {
    trashing(two());
    const { user } = openPhotos();
    await openPhoto(user, "photo:a.jpg");
    await user.keyboard("{Delete}");
    const next = await viewer("photo:b.jpg");
    expect(await next.findByText("已移到回收站：1 张")).toBeVisible();
    expect(next.queryByRole("button", { name: "跳到 photo:a.jpg" })).toBeNull();
    // The space bar presses the button it is on; it starts no slideshow.
    next.getByRole("button", { name: "撤销" }).focus();
    await user.keyboard(" ");
    expect(await next.findByText("已恢复 1 张照片")).toBeVisible();
    expect(next.getByRole("button", { name: "跳到 photo:a.jpg" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "幻灯片" })).toBeNull();
    // The button is gone, and the viewer has its keys back.
    await user.keyboard("{Delete}");
    await viewer("photo:a.jpg");
    await press(user, "移到回收站");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toEqual([
      `DELETE ${api}/assets/photo%3Aa`,
      `POST ${api}/assets/photo%3Aa/restore`,
      `DELETE ${api}/assets/photo%3Ab`,
      `DELETE ${api}/assets/photo%3Aa`,
    ]);
  });

  const all = "{Control>}a{/Control}";
  it.each([
    { title: "重命名照片", old: "IMG_2041.JPG", typed: "洱海日出", name: "洱海日出.JPG" },
    // What follows the dot of a date is no extension, in the new name or the old.
    { title: "重命名照片", old: "photo.jpg", typed: "丽江 10.1", name: "丽江 10.1.jpg" },
    { title: "重命名照片", old: "微信图片 10.1", typed: "洱海", name: "洱海" },
    { title: "重命名照片", old: "photo.jpg", typed: `${all}洱海.png`, name: "洱海.png" },
    { title: "重命名视频", old: "VID_0001.mp4", typed: "洱海骑行", name: "洱海骑行.mp4" },
  ])("renames $old typed over with $typed to $name, there and in a download", async ({ title, old, typed, name }) => {
    const video = old.endsWith(".mp4") ? { duration: 12 } : undefined;
    const photo = asset("photo:a", { name: old, video });
    serve(
      { timelines: mine(() => [photo]) },
      // The list and the answer to a rename leave the tags and albums out.
      photoDetails(() => [{ ...photo, tags: ["云南"], albums: [{ id: trip.id, name: trip.name }] }]),
      http.get("/api/v1/photos/assets/{assetId}/video/playback", ({ response }) =>
        response(200).json({ mode: "direct", duration: 12 }),
      ),
      http.patch("/api/v1/photos/assets/{assetId}", async ({ request, response }) =>
        response(200).json({ ...photo, name: (await request.json()).name! }),
      ),
    );
    const { user } = openPhotos();
    await openPhoto(user, old);
    await screen.findByRole("button", { name: "云南" });
    await press(user, title);
    expect((await dialog(title)).getByRole("textbox", { name: "名称" })).toHaveFocus();
    await user.keyboard(`${typed}{Enter}`);
    const view = await viewer(name);
    expect(writes).toEqual([`PATCH ${api}/assets/photo%3Aa {"name":"${name}"}`]);
    for (const kept of ["云南", "旅行"]) expect(view.getByRole("button", { name: kept })).toBeVisible();
    const links = downloads();
    await press(user, /^下载(原图|视频)$/);
    expect(links).toEqual([[`${api}/assets/photo%3Aa/download`, name]]);
  });

  it("copies a photo to the shared library, says how far it is and goes to the copy on 查看", async () => {
    const copied = deferred();
    const shared: PhotoAsset[] = [];
    serve(
      { timelines: { ...mine(two), [sharedLibrary.id]: () => shared } },
      http.post("/api/v1/photos/assets/{assetId}/copies", async ({ response }) => {
        await copied.promise;
        shared.push(asset("photo:copy", { libraryId: sharedLibrary.id }));
        return response(201).json(shared[0]);
      }),
    );
    const { user } = openPhotos();
    await openPhoto(user, "photo:a.jpg");
    await press(user, "复制到共享图库");
    const view = await viewer("photo:a.jpg");
    expect(await view.findByText("正在复制到共享图库 0/1")).toBeVisible();
    copied.resolve();
    expect(await view.findByText("已复制 1 张到共享图库")).toBeVisible();
    expect(writes).toEqual([`POST ${api}/assets/photo%3Aa/copies {"libraryId":"library:shared"}`]);
    await press(user, "查看");
    await waitFor(() => expect(shown()).toEqual(["photo:copy.jpg"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds a tag to a photo, opens the group of that tag, and takes it off", async () => {
    let details = asset("photo:cat");
    serve(
      { timelines: mine(() => [asset("photo:cat")]) },
      photoDetails(() => [details]),
      http.post("/api/v1/photos/assets/{assetId}/tags", async ({ request, response }) => {
        details = { ...details, tags: [(await request.json()).name] };
        return response(200).json(details);
      }),
      http.delete("/api/v1/photos/assets/{assetId}/tags/{name}", ({ response }) => {
        details = { ...details, tags: [] };
        return response(200).json(details);
      }),
      http.get("/api/v1/photos/tags/{name}/assets", ({ response }) =>
        response(200).json({ items: [asset("photo:cat"), asset("photo:kitten")] }),
      ),
    );
    const { user } = openPhotos();
    await openPhoto(user, "photo:cat.jpg");
    await user.type(await screen.findByRole("textbox", { name: "添加标签" }), "小橘{Enter}");
    await press(user, "小橘");
    expect(await screen.findByText("2 张 · 你的标签")).toBeVisible();
    expect(screen.getByRole("heading", { name: "小橘" })).toBeVisible();
    expect(reads).toContain(`${api}/tags/%E5%B0%8F%E6%A9%98/assets?limit=120`);
    await openPhoto(user, "photo:cat.jpg");
    await press(user, "删除标签 小橘");
    await waitFor(() => expect(screen.queryByRole("button", { name: "删除标签 小橘" })).toBeNull());
    expect(writes).toEqual([
      `POST ${api}/assets/photo%3Acat/tags {"name":"小橘"}`,
      `DELETE ${api}/assets/photo%3Acat/tags/%E5%B0%8F%E6%A9%98`,
    ]);
  });

  it("adds a photo to an album, keeping the keys of the dialog from the photo behind it", async () => {
    const joined: PhotoAsset[] = [];
    serve(
      { timelines: mine(two), albums: { [privateLibrary.id]: () => [trip] } },
      photoDetails(() => [asset("photo:a", joined.length ? { albums: [{ id: trip.id, name: trip.name }] } : {})]),
      http.post("/api/v1/photos/albums/{albumId}/assets", async ({ request, response }) => {
        joined.push(asset((await request.json()).assetId));
        return response(200).json(joined[0]);
      }),
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: joined })),
    );
    const { user } = openPhotos();
    await openPhoto(user, "photo:a.jpg");
    const view = await viewer("photo:a.jpg");
    const albums = within(await view.findByRole("region", { name: "相册" }));
    await user.click(albums.getByRole("button", { name: "加入相册" }));
    const picker = await screen.findByRole("dialog", { name: "加入相册" });
    await waitFor(() => expect(picker).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard("{Delete}{ArrowRight}{Escape}");
    expect(picker).not.toBeInTheDocument();
    // The viewer has its keys back, and stands where it was.
    await viewer("photo:a.jpg");
    await user.keyboard("{ArrowRight}");
    await viewer("photo:b.jpg");
    await user.keyboard("{ArrowLeft}");
    await user.click((await view.findAllByRole("button", { name: "加入相册" }))[0]);
    await user.click(await (await dialog("加入相册")).findByRole("button", { name: /旅行/ }));
    expect(await view.findByText("已加入相册“旅行”")).toBeVisible();
    expect(await screen.findByRole("button", { name: "旅行" })).toBeVisible();
    expect(writes).toEqual([`POST ${api}/albums/album%3Atrip/assets {"assetId":"photo:a"}`]);

    await user.click(view.getByRole("button", { name: "查看" }));
    expect(await screen.findByRole("heading", { name: "旅行" })).toBeVisible();
    await waitFor(() => expect(shown()).toEqual(["photo:a.jpg"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("plays the slideshow from its photo and comes back to the one it ended on", async () => {
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => Promise.resolve() });
    serve({ timelines: mine(two) });
    const { user } = openPhotos();
    await openPhoto(user, "photo:a.jpg");
    await user.keyboard(" ");
    // It covers the whole page, outside the photos window.
    expect((await screen.findByRole("dialog", { name: "幻灯片" })).parentElement).toBe(document.body);
    expect(screen.getByText(/1 \/ 2/)).toBeVisible();
    await press(user, "下一张");
    expect(await screen.findByText(/2 \/ 2/)).toBeVisible();
    await press(user, "退出幻灯片");
    expect(screen.queryByRole("dialog", { name: "幻灯片" })).toBeNull();
    await viewer("photo:b.jpg");
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
  });

  it("loads the video of a motion photo only on request, and drops it when it fails or the photo changes", async () => {
    const live = asset("photo:live", { mediaType: "image/heic", motion: { kind: "live-photo", duration: 2 } });
    serve({ timelines: mine(() => [live, asset("photo:next")]) });
    const { user } = openPhotos();
    await openPhoto(user, live.name);
    const video = () => document.querySelector("video");
    expect(video()).toBeNull();
    await press(user, "播放动态照片");
    expect(video()?.getAttribute("src")).toContain("/motion/play");
    fireEvent.error(video()!);
    expect(video()).toBeNull();
    expect(screen.getByText("动态片段暂时无法播放，仍可查看照片或下载原件。")).toBeVisible();
    await press(user, "播放动态照片");
    expect(video()).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    expect(video()).toBeNull();
  });

  it("plays a video, pauses it with the space bar, and converts it when the browser cannot play it", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("play"));
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("pause"));
    });
    const video = { mediaType: "video/mp4" as const, video: { duration: 83.4 }, width: 1080, height: 1920 };
    serve(
      { timelines: mine(() => [asset("photo:v", { name: "beach.mp4", ...video })]) },
      http.get("/api/v1/photos/assets/{assetId}/video/playback", ({ response }) =>
        response(200).json({ mode: "direct", duration: 83.4 }),
      ),
    );
    const { user } = openPhotos();
    expect(await screen.findByTitle("视频 · 1:23")).toHaveTextContent("1:23");
    await openPhoto(user, "beach.mp4");
    const view = await viewer("beach.mp4");
    const controls = within(await view.findByRole("toolbar", { name: "视频控制" }));
    const media = document.querySelector<HTMLVideoElement>("[role=dialog] video")!;
    await waitFor(() => expect(media).toHaveAttribute("src", `${api}/assets/photo%3Av/video/original`));
    expect(reads.find((path) => path.includes("/video/playback"))).toMatch(
      /^\/api\/v1\/photos\/assets\/photo%3Av\/video\/playback\?caps=/,
    );
    fireEvent(media, new Event("loadedmetadata"));
    expect(await controls.findByRole("button", { name: "暂停" })).toBeVisible();
    await user.keyboard(" ");
    expect(await controls.findByRole("button", { name: "播放" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "幻灯片" })).toBeNull();
    expect(await view.findByText("1 分 23 秒")).toBeVisible();
    expect(view.getByText("1080 × 1920 · 1080p")).toBeVisible();
    // Only photos have likes.
    expect(view.queryByRole("button", { name: "找相似" })).toBeNull();

    fireEvent(media, new Event("error"));
    await waitFor(() =>
      expect(media.getAttribute("src")).toMatch(
        /^\/api\/v1\/photos\/assets\/photo%3Av\/video\/stream\?start=0\.000&caps=.*&transcode=1$/,
      ),
    );
    expect(await view.findByText("转码播放")).toBeVisible();
    fireEvent(media, new Event("error"));
    expect(await view.findByText("视频暂时无法播放")).toBeVisible();
    expect(view.getByRole("button", { name: "下载原件" })).toBeVisible();
  });
});

describe("choosing photos", () => {
  const chosen = (count: number) => expect(screen.getByText(`已选 ${count} 张`)).toBeVisible();
  const nothingChosen = () => expect(screen.queryByRole("toolbar", { name: "所选照片的操作" })).toBeNull();

  it("chooses with the check, ranges with Shift, all with Ctrl+A and none with Escape", async () => {
    serve({ timelines: mine(photos) });
    const { user } = openPhotos();
    await choose(user, "photo:1.jpg");
    chosen(1);
    // While choosing, a click on a photo chooses it instead of opening it.
    await user.keyboard("{Shift>}");
    await openPhoto(user, "photo:3.jpg");
    await user.keyboard("{/Shift}");
    chosen(3);
    await openPhoto(user, "photo:4.jpg");
    chosen(4);
    await openPhoto(user, "photo:4.jpg");
    chosen(3);
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.keyboard("{Escape}");
    nothingChosen();
    await user.keyboard("{Control>}a{/Control}");
    chosen(4);
    await user.keyboard("{Escape}/");
    expect(screen.getByRole("searchbox", { name: "搜索照片" })).toHaveFocus();
  });

  it("chooses with a long press on a phone, then with taps, and leaves the right button to a mouse", async () => {
    const uninstall = installTouchInput();
    try {
      serve({ timelines: mine(photos) });
      const { user } = openPhotos();
      const tile = await screen.findByRole("button", { name: "查看 photo:1.jpg" });
      await user.pointer({ keys: "[MouseRight]", target: tile });
      nothingChosen();
      // A long press arrives as contextmenu, with no click after it.
      fireEvent.pointerDown(tile, { pointerType: "touch" });
      expect(fireEvent.contextMenu(tile)).toBe(false);
      chosen(1);
      await user.pointer({ keys: "[TouchA]", target: screen.getByRole("button", { name: "查看 photo:3.jpg" }) });
      chosen(2);
    } finally {
      uninstall();
    }
  });

  it("moves a whole day and another photo to the trash, and names the one that would not go", async () => {
    trashing(photos(), "photo:2");
    const { user } = openPhotos();
    await user.click(await screen.findByRole("checkbox", { name: /选择5月1日.*的 1 张照片/ }));
    await choose(user, "photo:2.jpg");
    await press(user, "删除");
    expect(await screen.findByText("已移到回收站：1 张；1 张未成功")).toBeVisible();
    await press(user, "原因");
    expect(screen.getByText(`photo:2.jpg：${unavailable}`)).toBeVisible();
    expect(shown()).toEqual(["photo:1.jpg", "photo:2.jpg", "photo:4.jpg"]);
    expect(writes.toSorted()).toEqual([`DELETE ${api}/assets/photo%3A2`, `DELETE ${api}/assets/photo%3A3`]);
  });

  it("adds photos to an album, to one of the shared library as copies, or to a new one", async () => {
    const family = album("album:family", "全家", { libraryId: sharedLibrary.id });
    serve(
      { timelines: mine(photos), albums: { [privateLibrary.id]: () => [trip], [sharedLibrary.id]: () => [family] } },
      http.post("/api/v1/photos/libraries/{libraryId}/albums", async ({ request, response }) =>
        response(201).json({ ...trip, id: "album:new", name: (await request.json()).name }),
      ),
      http.post("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json(asset("photo:1"))),
    );
    const { user } = openPhotos();
    await choose(user, "photo:1.jpg", "photo:2.jpg");
    await press(user, "加入相册");
    expect(await screen.findByText("照片会先复制到共享图库")).toBeVisible();
    await user.click((await dialog("加入相册")).getByRole("button", { name: /旅行/ }));
    expect(await screen.findByText("已加入相册“旅行”")).toBeVisible();
    expect(writes.splice(0).toSorted()).toEqual([
      `POST ${api}/albums/album%3Atrip/assets {"assetId":"photo:1"}`,
      `POST ${api}/albums/album%3Atrip/assets {"assetId":"photo:2"}`,
    ]);

    await choose(user, "photo:3.jpg");
    await press(user, "加入相册");
    await user.click(await (await dialog("加入相册")).findByRole("button", { name: /全家/ }));
    expect(await screen.findByText("已加入相册“全家”，其中 1 张已复制到共享图库")).toBeVisible();

    await choose(user, "photo:4.jpg");
    await press(user, "加入相册");
    await user.click((await dialog("加入相册")).getByRole("button", { name: "新建相册" }));
    const name = screen.getByRole("textbox", { name: "新相册名称" });
    // Escape while pinyin is chosen belongs to the input method.
    fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    await user.type(name, "春天{Enter}");
    expect(await screen.findByText("已加入相册“春天”")).toBeVisible();
    expect(writes).toEqual([
      `POST ${api}/albums/album%3Afamily/assets {"assetId":"photo:3"}`,
      `POST ${api}/libraries/library%3Amine/albums {"name":"春天"}`,
      `POST ${api}/albums/album%3Anew/assets {"assetId":"photo:4"}`,
    ]);
  });

  it("adds chosen photos to the album they are dragged to, and copies one dragged to the other library", async () => {
    serve(
      { timelines: mine(photos), albums: { [privateLibrary.id]: () => [trip] } },
      http.post("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json(asset("photo:1"))),
      http.post("/api/v1/photos/assets/{assetId}/copies", ({ response }) => response(201).json(asset("photo:copy"))),
    );
    const { user } = openPhotos();
    const drag = (name: string, to: HTMLElement) => {
      const data = new Map<string, string>();
      const dataTransfer = {
        setData: (type: string, value: string) => data.set(type, value),
        getData: (type: string) => data.get(type) ?? "",
        get types() {
          return [...data.keys()];
        },
      };
      fireEvent.dragStart(tileOf(name), { dataTransfer });
      fireEvent.dragOver(to, { dataTransfer });
      fireEvent.drop(to, { dataTransfer });
    };
    await choose(user, "photo:1.jpg", "photo:2.jpg");
    const nav = await sidebar();
    drag("photo:1.jpg", await nav.findByRole("button", { name: /旅行/ }));
    expect(await screen.findByText("已加入相册“旅行”")).toBeVisible();
    expect(writes.splice(0).toSorted()).toEqual([
      `POST ${api}/albums/album%3Atrip/assets {"assetId":"photo:1"}`,
      `POST ${api}/albums/album%3Atrip/assets {"assetId":"photo:2"}`,
    ]);
    drag("photo:3.jpg", nav.getByRole("tab", { name: "共享" }));
    expect(await screen.findByText("已复制 1 张到共享图库")).toBeVisible();
    expect(writes).toEqual([`POST ${api}/assets/photo%3A3/copies {"libraryId":"library:shared"}`]);
  });

  it("downloads the originals, a Live Photo with its video as a zip, and asks first when there are many", async () => {
    const live = asset("photo:live", { name: "IMG_1.HEIC", motion: { kind: "live-photo", duration: 2 } });
    const many = Array.from({ length: 11 }, (_, index) => asset(`photo:${index}`, { libraryId: sharedLibrary.id }));
    serve({ timelines: { ...mine(() => [asset("photo:a"), live]), [sharedLibrary.id]: () => many } });
    const links = downloads();
    const { user } = openPhotos();
    await choose(user, "photo:a.jpg", "IMG_1.HEIC");
    await press(user, "下载");
    await waitFor(() =>
      expect(links).toEqual([
        [`${api}/assets/photo%3Aa/download`, "photo:a.jpg"],
        [`${api}/assets/photo%3Alive/download`, "IMG_1.zip"],
      ]),
    );
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("tab", { name: "共享" }));
    await waitFor(() => expect(shown()).toHaveLength(11));
    await user.click(screen.getByRole("checkbox", { name: /选择5月1日/ }));
    await press(user, "下载");
    await user.click((await dialog("下载 11 张原图？")).getByRole("button", { name: "取消" }));
    expect(links).toHaveLength(2);
  });

  it("adds photos to babies' channels, leaving out what a channel has, and copies none twice on another try", async () => {
    let failing = true;
    const opened = vi.fn();
    const records: unknown[] = [];
    serve(
      {
        timelines: mine(() => [
          asset("photo:1", { sharedCopy: "photo:s1" }),
          asset("photo:2"),
          asset("photo:3", { sharedCopy: "photo:s3" }),
        ]),
        family: () =>
          familyOverview({ babies: [familyBaby(), familyBaby({ id: "baby_2", name: "二宝", nickname: "" })] }),
      },
      http.post("/api/v1/family/babies/{babyId}/album/contains", ({ params, response }) =>
        response(200).json({ assetIds: params.babyId === "baby_1" ? ["photo:s3"] : [] }),
      ),
      http.post("/api/v1/photos/assets/{assetId}/copies", ({ response }) =>
        response(201).json(asset("photo:c2", { libraryId: sharedLibrary.id })),
      ),
      http.post("/api/v1/family/babies/{babyId}/records", async ({ params, request, response }) => {
        records.push({ baby: params.babyId, ...(await request.json()) });
        if (failing && params.babyId === "baby_2") return HttpResponse.error();
        return response(201).json(familyRecord({ babyId: params.babyId, kind: "photos" }));
      }),
    );
    const { user } = openPhotos({ onOpenFamily: opened });
    await choose(user, "photo:1.jpg", "photo:2.jpg", "photo:3.jpg");
    await press(user, "加入宝宝频道");
    await dialog("加入宝宝频道");
    // Escape closes the dialog and keeps the photos chosen.
    await user.keyboard("{Escape}");
    await press(user, "加入宝宝频道");
    const channels = await dialog("加入宝宝频道");
    expect(await channels.findByText("1 张已在频道中，会跳过")).toBeVisible();
    expect(channels.getByText(/其中 1 张在我的图库，会先复制到共享图库/)).toBeVisible();
    expect(channels.getByRole("button", { name: "加入" })).toBeDisabled();
    await user.click(channels.getByRole("checkbox", { name: /米米/ }));
    await user.click(channels.getByRole("checkbox", { name: /二宝/ }));
    await user.type(channels.getByRole("textbox", { name: "说明（可选）" }), "公园");
    await press(user, "加入");
    expect(await channels.findByText("网络连接中断，请检查网络后重试")).toBeVisible();
    failing = false;
    await press(user, "加入");

    expect(await screen.findByText("已加入米米、二宝的频道")).toBeVisible();
    expect(writes.filter((write) => write.includes("/copies"))).toEqual([
      `POST ${api}/assets/photo%3A2/copies {"libraryId":"library:shared"}`,
    ]);
    const common = { kind: "photos", text: "公园", requestKey: expect.any(String) };
    const first = { baby: "baby_1", photos: ["photo:s1", "photo:c2"], ...common };
    const second = { baby: "baby_2", photos: ["photo:s1", "photo:c2", "photo:s3"], ...common };
    expect(records).toEqual([first, second, first, second]);
    // The same request keeps its key, by which the family center knows it again.
    const [, lost, , again] = records as Array<{ requestKey: string }>;
    expect(again.requestKey).toBe(lost.requestKey);
    await press(user, "查看");
    expect(opened).toHaveBeenCalledWith("baby_1");
  });
});

describe("albums", () => {
  it("makes an album, adds photos to it, renames it and deletes it", async () => {
    let albums = [trip];
    const inside: PhotoAsset[] = [];
    const spring = album("album:new", "春天", { photos: 0 });
    serve(
      { timelines: mine(photos), albums: { [privateLibrary.id]: () => albums } },
      http.post("/api/v1/photos/libraries/{libraryId}/albums", ({ response }) => {
        albums = [spring, trip];
        return response(201).json(spring);
      }),
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: inside })),
      http.post("/api/v1/photos/albums/{albumId}/assets", async ({ request, response }) => {
        inside.push(asset((await request.json()).assetId));
        return response(200).json(inside[0]);
      }),
      http.patch("/api/v1/photos/albums/{albumId}", ({ response }) => {
        albums = [{ ...spring, name: "夏天" }, trip];
        return response(200).json(albums[0]);
      }),
      http.delete("/api/v1/photos/albums/{albumId}", ({ response }) => {
        albums = [trip];
        return response(204).empty();
      }),
    );
    const { user } = openPhotos();
    const nav = await sidebar();
    await user.click(await nav.findByRole("button", { name: "新建相册" }));
    await dialog("在我的图库新建相册");
    await user.keyboard("春天{Enter}");
    expect(await screen.findByRole("heading", { name: "春天" })).toBeVisible();
    expect(await nav.findByRole("button", { name: /^春天/ })).toBeVisible();

    await user.click((await screen.findAllByRole("button", { name: "添加照片" }))[0]);
    await dialog("添加到“春天”");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    // The button has the focus back.
    await user.keyboard("{Enter}");
    const picker = await dialog("添加到“春天”");
    await user.click(await picker.findByRole("button", { name: "查看 photo:3.jpg" }));
    await user.click(picker.getByRole("button", { name: "添加 1 张" }));
    expect(await screen.findByText("已加入相册“春天”")).toBeVisible();
    await waitFor(() => expect(shown()).toEqual(["photo:3.jpg"]));

    await press(user, "重命名相册");
    await user.clear((await dialog("重命名相册")).getByRole("textbox"));
    await user.keyboard("夏天{Enter}");
    expect(await screen.findByRole("heading", { name: "夏天" })).toBeVisible();
    expect(await nav.findByRole("button", { name: /^夏天/ })).toBeVisible();

    await press(user, "删除相册");
    await user.click((await dialog("删除相册“夏天”？")).getByRole("button", { name: "删除相册" }));
    expect(await screen.findByText("已删除相册“夏天”")).toBeVisible();
    await waitFor(() => expect(nav.queryByRole("button", { name: /^夏天/ })).toBeNull());
    expect(screen.getByRole("button", { name: "打开相册 旅行" })).toBeVisible();
    expect(writes).toEqual([
      `POST ${api}/libraries/library%3Amine/albums {"name":"春天"}`,
      `POST ${api}/albums/album%3Anew/assets {"assetId":"photo:3"}`,
      `PATCH ${api}/albums/album%3Anew {"name":"夏天"}`,
      `DELETE ${api}/albums/album%3Anew`,
    ]);
  });

  // An album of photos 1 to 3 from which photo:3 will not go, and to which
  // the service does not confirm that photo:2 is back. The answers wait for
  // out and back.
  function removing({ out, back }: { out?: Promise<void>; back?: Promise<void> } = {}) {
    const inside = new Set(["photo:1", "photo:2", "photo:3"]);
    serve(
      { timelines: mine(photos), albums: { [privateLibrary.id]: () => [trip] } },
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) =>
        response(200).json({ items: photos().filter((photo) => inside.has(photo.id)) }),
      ),
      http.delete("/api/v1/photos/albums/{albumId}/assets/{assetId}", async ({ params, response }) => {
        await out;
        if (params.assetId === "photo:3") return response.untyped(refuse(503, "photos_unavailable"));
        inside.delete(params.assetId);
        return response(204).empty();
      }),
      http.post("/api/v1/photos/albums/{albumId}/assets", async ({ request, response }) => {
        const { assetId } = await request.json();
        inside.add(assetId);
        await back;
        const albums = assetId === "photo:2" ? [] : [{ id: trip.id, name: trip.name }];
        return response(200).json({ ...photos().find((photo) => photo.id === assetId)!, albums });
      }),
    );
  }

  it("takes photos out of an album, and brings back on 撤销 only what the service confirms", async () => {
    removing();
    const { user } = openPhotos();
    await press(user, /^相册/);
    await press(user, "打开相册 旅行");
    await choose(user, "photo:1.jpg", "photo:2.jpg", "photo:3.jpg");
    await press(user, "移出相册");
    expect(await screen.findByText("已从“旅行”移出 2 张，照片仍在图库中；1 张未成功")).toBeVisible();
    expect(shown()).toEqual(["photo:3.jpg"]);
    await press(user, "撤销");
    const outcome = await screen.findByText("相册“旅行”：已撤销 1 张，1 张未确认撤销。请重新打开相册核对。");
    await user.click(within(outcome.parentElement!).getByRole("button", { name: "原因" }));
    expect(screen.getByText("photo:2.jpg：未收到与这张照片匹配的完整回执")).toBeVisible();
    expect(shown()).toEqual(["photo:1.jpg", "photo:3.jpg"]);
    const path = `${api}/albums/album%3Atrip/assets`;
    expect(writes.toSorted()).toEqual([
      `DELETE ${path}/photo%3A1`,
      `DELETE ${path}/photo%3A2`,
      `DELETE ${path}/photo%3A3`,
      `POST ${path} {"assetId":"photo:1"}`,
      `POST ${path} {"assetId":"photo:2"}`,
    ]);
  });

  it("leaves in 图库 the photos taken out of an album, when the member is there before they are out", async () => {
    const answer = deferred();
    removing({ out: answer.promise });
    const { user } = openPhotos();
    await press(user, /^相册/);
    await press(user, "打开相册 旅行");
    await choose(user, "photo:1.jpg");
    await press(user, "移出相册");
    await press(user, "图库");
    await waitFor(() => expect(shown()).toHaveLength(4));
    answer.resolve();
    expect(await screen.findByText("已从“旅行”移出 1 张，照片仍在图库中")).toBeVisible();
    expect(shown()).toHaveLength(4);
  });

  it("does not bring back a photo taken out again since, when the answer to 撤销 comes late", async () => {
    const answer = deferred();
    removing({ back: answer.promise });
    const { user } = openPhotos();
    const remove = async () => {
      await press(user, "打开相册 旅行");
      await choose(user, "photo:1.jpg");
      await press(user, "移出相册");
      await waitFor(() => expect(shown()).not.toContain("photo:1.jpg"));
    };
    await press(user, /^相册/);
    await remove();
    await press(user, "撤销");
    await press(user, "返回");
    await remove();
    answer.resolve();
    expect(await screen.findByText("相册“旅行”：已撤销 1 张。请重新打开相册核对。")).toBeVisible();
    expect(shown()).toEqual(["photo:2.jpg", "photo:3.jpg"]);
  });

  it("says in the sidebar and on 相册 that the albums could not be read, and reads them on 重试", async () => {
    let failing = true;
    serve(
      { albums: { [privateLibrary.id]: () => [trip] } },
      http.get("/api/v1/photos/libraries/{libraryId}/albums", () => (failing ? HttpResponse.error() : undefined)),
    );
    const { user } = openPhotos();
    const nav = await sidebar();
    expect(await nav.findByRole("alert")).toHaveTextContent("相册列表读取失败");
    await press(user, /^相册/);
    expect(await screen.findByRole("alert")).toHaveTextContent("相册列表读取失败");
    // The card alone is how a library without albums looks.
    expect(screen.queryByText("相册只是分组，照片不会被复制")).toBeNull();
    failing = false;
    await press(user, "重试读取相册");
    expect(await screen.findByRole("button", { name: "打开相册 旅行" })).toBeVisible();
    expect(nav.getByRole("button", { name: /^旅行/ })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { status: 503, says: "相册列表刷新失败，以下是上次的结果", kept: true },
    { status: 429, says: "相册列表刷新失败，以下是上次的结果", kept: true },
    { status: 404, says: "相册列表读取失败", kept: false },
  ])("keeps the albums it knows when reading them again answers $status: $kept", async ({ status, says, kept }) => {
    let failure: (() => Response) | undefined;
    serve(
      { albums: { [privateLibrary.id]: () => [trip] } },
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: [] })),
      http.patch("/api/v1/photos/albums/{albumId}", ({ response }) => {
        failure = () => refuse(status, "busy");
        return response(200).json({ ...trip, name: "海边" });
      }),
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ response }) =>
        failure ? response.untyped(failure()) : undefined,
      ),
    );
    const { user } = openPhotos();
    const nav = await sidebar();
    await user.click(await nav.findByRole("button", { name: /^旅行/ }));
    await press(user, "重命名相册");
    await user.keyboard("{Control>}a{/Control}海边{Enter}");
    expect(await nav.findByRole("alert")).toHaveTextContent(says);
    expect(nav.queryAllByRole("button", { name: /^旅行/ })).toHaveLength(kept ? 1 : 0);
    // A lost connection says nothing new of them: a refused list stays away.
    failure = () => HttpResponse.error();
    await user.click(nav.getByRole("button", { name: "重试读取相册" }));
    await waitFor(() => expect(nav.getByRole("alert")).toHaveTextContent(`${says}。网络连接中断`));
    expect(nav.queryAllByRole("button", { name: /^旅行/ })).toHaveLength(kept ? 1 : 0);
  });
});

describe("the trash", () => {
  const trashed = (id: string, trashedAt: string) =>
    asset(id, {
      trash: { trashedAt, trashedBy: "user:bob", purgeAfter: new Date(Date.now() + 3 * 86_400_000).toISOString() },
    });

  it("restores a photo, and asks in the window before deleting one for good", async () => {
    let items = [trashed("photo:t1", "2026-10-08T09:00:00Z"), trashed("photo:t2", "2026-10-08T09:00:00Z")];
    const gone = (id: string) => {
      items = items.filter((photo) => photo.id !== id);
    };
    serve(
      { trash: { [privateLibrary.id]: () => items } },
      http.post("/api/v1/photos/assets/{assetId}/restore", ({ params, response }) => {
        gone(params.assetId);
        return response(200).json(asset(params.assetId));
      }),
      http.delete("/api/v1/photos/trash/{assetId}", ({ params, response }) => {
        gone(params.assetId);
        return response(204).empty();
      }),
    );
    const { user } = openPhotos();
    await press(user, "回收站");
    expect(await screen.findAllByText("3 天后删除")).toHaveLength(2);
    // In the trash a click chooses.
    await openPhoto(user, "photo:t1.jpg");
    await press(user, "恢复");
    expect(await screen.findByText("已恢复 1 张照片")).toBeVisible();
    expect(shown()).toEqual(["photo:t2.jpg"]);

    await openPhoto(user, "photo:t2.jpg");
    await press(user, "永久删除");
    await user.click((await dialog("永久删除 1 张照片？")).getByRole("button", { name: "取消" }));
    expect(writes).toEqual([`POST ${api}/assets/photo%3At1/restore`]);
    await press(user, "永久删除");
    await user.click((await dialog("永久删除 1 张照片？")).getByRole("button", { name: "永久删除" }));
    expect(await screen.findByText("回收站是空的")).toBeVisible();
    expect(screen.getByText("已永久删除 1 张")).toBeVisible();
    expect(writes.slice(1)).toEqual([`DELETE ${api}/trash/photo%3At2`]);
    expect(screen.getByRole("button", { name: "清空" })).toBeDisabled();
  });

  it("empties the trash of the photos listed, and keeps one that came since", async () => {
    let items = [trashed("photo:t2", "2026-10-08T10:00:00.5Z"), trashed("photo:t1", "2026-10-08T09:00:00Z")];
    serve(
      { trash: { [privateLibrary.id]: () => items } },
      http.delete("/api/v1/photos/libraries/{libraryId}/trash", ({ response }) => {
        items = [items[0]];
        return response(200).json({ purged: 2 });
      }),
    );
    const { user } = openPhotos();
    await press(user, "回收站");
    await screen.findByRole("button", { name: "查看 photo:t1.jpg" });
    items = [trashed("photo:t3", "2026-10-08T11:00:00Z"), ...items];
    await press(user, "清空");
    const ask = await dialog("清空回收站？");
    expect(ask.getByText("回收站中的 2 张照片会被永久删除，无法恢复。")).toBeVisible();
    await user.click(ask.getByRole("button", { name: "清空回收站" }));
    expect(await screen.findByText("已永久删除 2 张照片")).toBeVisible();
    await waitFor(() => expect(shown()).toEqual(["photo:t3.jpg"]));
    expect(writes).toEqual([`DELETE ${api}/libraries/library%3Amine/trash?trashedUntil=2026-10-08T10%3A00%3A00.5Z`]);
  });
});

describe("the libraries of others", () => {
  it.each([
    { who: "another member", props: {}, may: false },
    { who: "their uploader", props: { userId: "user:bob" }, may: true },
    { who: "an administrator", props: { isAdmin: true }, may: true },
  ])("lets $who change bob's photo and album in the shared library: $may", async ({ props, may }) => {
    const shared = { libraryId: sharedLibrary.id };
    serve(
      {
        timelines: { [sharedLibrary.id]: () => [asset("photo:s", { ...shared, uploadedBy: "user:bob" })] },
        albums: { [sharedLibrary.id]: () => [{ ...trip, ...shared, createdBy: "user:bob" }] },
      },
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: [] })),
      http.post("/api/v1/photos/assets/{assetId}/copies", ({ response }) => response(201).json(asset("photo:copy"))),
    );
    const { user } = openPhotos(props);
    const offers = (...names: string[]) =>
      expect(names.map((name) => screen.queryAllByRole("button", { name }).length > 0)).toEqual(names.map(() => may));
    // None of them has a baby in 家庭中心.
    const noChannel = () => expect(screen.queryByRole("button", { name: "加入宝宝频道" })).toBeNull();
    await user.click(await screen.findByRole("tab", { name: "共享" }));
    await choose(user, "photo:s.jpg");
    offers("删除");
    noChannel();
    // What she may not change she may still copy to her own library.
    if (!may) await press(user, "复制到我的图库");
    await user.keyboard("{Escape}");
    await openPhoto(user, "photo:s.jpg");
    await screen.findByRole("region", { name: "标签" });
    offers("移到回收站", "重命名照片", "保存标签");
    noChannel();
    if (!may) {
      await user.keyboard("{Delete}");
      await press(user, "复制到我的图库");
    }
    await user.keyboard("{Escape}");
    await user.click(await (await sidebar()).findByRole("button", { name: /^旅行/ }));
    await screen.findByText("相册是空的");
    offers("重命名相册", "删除相册", "添加照片");
    const copy = `POST ${api}/assets/photo%3As/copies {"libraryId":"library:mine"}`;
    expect(writes).toEqual(may ? [] : [copy, copy]);
  });

  it("shows a member's library under a grant read-only, searches it, and ends the viewing", async () => {
    let ended = false;
    const face = { occurrenceId: "face:1", kind: "face", personId: "person:ming", name: "小明" } as const;
    const photos = () => [asset("photo:w", { people: [face] })];
    serve(
      {
        libraries: () => adminLibraries().filter((library) => !ended || !library.viewing),
        timelines: { [viewed.id]: photos },
      },
      photoDetails(photos),
      http.delete("/api/v1/viewing/{grantId}", ({ response }) => {
        ended = true;
        return response(204).empty();
      }),
      http.get("/api/v1/photos/search", ({ response }) =>
        response(200).json({ items: [], semantic: true, closest: 0, names: 0, texts: 0 }),
      ),
    );
    const { user } = openPhotos(admin);
    expect(await screen.findByText("把照片拖到这里")).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "alice" }));
    expect(await screen.findByText(/只读查看 alice的图库/)).toHaveTextContent("本次访问已写入审计");
    const none = (...names: Array<string | RegExp>) =>
      expect(names.filter((name) => screen.queryByRole("button", { name }))).toEqual([]);
    none(/上传/, "回收站", "新建相册");
    // Files dropped here go nowhere.
    const dataTransfer = { types: ["Files"], files: [new File(["jpeg"], "cat.jpg", { type: "image/jpeg" })] };
    fireEvent.dragEnter(screen.getByRole("main"), { dataTransfer });
    expect(screen.getByText("只读查看时不能添加照片")).toBeVisible();
    fireEvent.drop(screen.getByRole("main"), { dataTransfer });
    await choose(user, "photo:w.jpg");
    none("删除", "加入相册", /复制到/);
    await user.keyboard("{Escape}");
    await openPhoto(user, "photo:w.jpg");
    expect(await screen.findByRole("button", { name: "小明" })).toBeVisible();
    none("移到回收站", "加入相册", "保存标签", /改成别人/, /复制到/);
    expect(screen.getByRole("button", { name: "下载原图" })).toBeVisible();
    await user.keyboard("{Escape}");

    await user.type(screen.getByRole("searchbox", { name: "搜索照片" }), "猫{Enter}");
    expect(await screen.findByText("没有找到相关照片")).toBeVisible();
    expect(reads).toContain(`${api}/search?q=%E7%8C%AB&limit=120&viewing=library%3Amine`);
    await press(user, "AI 聚合");
    await waitFor(() => expect(reads).toContain(`${api}/labels?viewing=library%3Amine`));
    await press(user, "结束查看");
    await waitFor(() => expect(screen.queryByRole("tab", { name: "alice" })).toBeNull());
    expect(await screen.findByText("把照片拖到这里")).toBeVisible();
    expect(writes).toEqual(["DELETE /api/v1/viewing/viewing%3A7"]);
  });

  it("asks again for a viewed library's albums when they are opened, and shows none it may not see", async () => {
    let refused = false;
    serve(
      { libraries: adminLibraries, albums: { [viewed.id]: () => [trip] } },
      http.get("/api/v1/photos/libraries/{libraryId}/albums", ({ response }) =>
        refused ? response.untyped(refuse(403, "forbidden")) : undefined,
      ),
    );
    const { user } = openPhotos(admin);
    await user.click(await screen.findByRole("tab", { name: "alice" }));
    const nav = await sidebar();
    expect(await nav.findByRole("button", { name: /^旅行/ })).toBeVisible();
    refused = true;
    await press(user, /^相册/);
    expect(await screen.findByRole("alert")).toHaveTextContent("相册列表读取失败");
    expect(screen.queryByRole("button", { name: /旅行/ })).toBeNull();
    refused = false;
    await press(user, "重试读取相册");
    expect(await screen.findByRole("button", { name: "打开相册 旅行" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /新建相册/ })).toBeNull();
  });
});

it("puts the sidebar's places in a row under the toolbar on a phone", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === phoneLayoutQuery }));
  serve(
    { timelines: mine(photos), albums: { [privateLibrary.id]: () => [trip] } },
    http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: [] })),
  );
  const { user } = openPhotos();
  const nav = await sidebar();
  expect(screen.queryByRole("button", { name: /侧栏/ })).toBeNull();
  expect(screen.getByRole("button", { name: "上传" })).toBeVisible();
  const at = (name: string) =>
    waitFor(() => expect(nav.getByRole("button", { current: "page" })).toHaveAccessibleName(name));
  await at("图库");
  await user.click(nav.getByRole("button", { name: "相册" }));
  await at("相册");
  await press(user, "打开相册 旅行");
  // An album's own page still counts as 相册, with a way back.
  await press(user, "返回");
  await at("相册");
  // The other library opens at the same place.
  await user.click(nav.getByRole("tab", { name: "共享" }));
  expect(await nav.findByRole("tab", { name: "共享", selected: true })).toBeVisible();
  await at("相册");
  for (const name of ["AI 聚合", "回收站"]) {
    await user.click(nav.getByRole("button", { name }));
    await at(name);
  }
  await user.click(nav.getByRole("tab", { name: "我的" }));
  expect(await nav.findByRole("tab", { name: "我的", selected: true })).toBeVisible();
  await at("回收站");
});

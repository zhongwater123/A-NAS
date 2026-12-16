import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { PhotoAsset } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { familyBaby, familyOverview } from "../test/handlers/family";
import { album, asset, photosHandlers, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { PhotosPanel } from "./PhotosPanel";

const alice = session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" });
// The photo scroller lays out only with some size.
sizedScrollers();

beforeEach(() => {
  setSession(alice);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  setSession();
});

const panel = () => render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />);
const openPhoto = async (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(await screen.findByRole("button", { name: `查看 ${name}` }));
const viewerOf = (name: string) => screen.findByRole("dialog", { name: `查看 ${name}` });

// Two photos of alice's library, newest first: photo:a, photo:b.
const photos = () => [asset("photo:a", { takenAt: "2026-05-02T08:00:00Z" }), asset("photo:b")];

describe("what an action in the viewer says", () => {
  it("shows in the viewer that a photo went to the trash, and undoes it there with the keys still at work", async () => {
    const trashed = new Set<string>();
    server.use(
      ...photosHandlers({
        timelines: { [privateLibrary.id]: () => photos().filter((photo) => !trashed.has(photo.id)) },
      }),
      http.delete("/api/v1/photos/assets/{assetId}", ({ params, response }) => {
        trashed.add(params.assetId);
        return response(200).json(asset(params.assetId));
      }),
      http.post("/api/v1/photos/assets/{assetId}/restore", ({ params, response }) => {
        trashed.delete(params.assetId);
        return response(200).json(asset(params.assetId));
      }),
    );
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "photo:a.jpg");
    await user.keyboard("{Delete}");

    // The next photo shows, and what happened to the last one over it.
    const viewer = await viewerOf("photo:b.jpg");
    expect(await within(viewer).findByText("已移到回收站：1 张")).toBeVisible();
    expect(within(viewer).queryByRole("button", { name: "跳到 photo:a.jpg" })).toBeNull();

    // The space bar presses the button it is on; it starts no slideshow.
    within(viewer).getByRole("button", { name: "撤销" }).focus();
    await user.keyboard(" ");
    expect(await within(viewer).findByRole("button", { name: "跳到 photo:a.jpg" })).toBeVisible();
    expect(await within(viewer).findByText("已恢复 1 张照片")).toBeVisible();
    expect(trashed.size).toBe(0);
    expect(screen.queryByRole("dialog", { name: "幻灯片" })).toBeNull();

    await user.keyboard("{ArrowLeft}");
    expect(await viewerOf("photo:a.jpg")).toBeVisible();
  });

  it("shows in the viewer how far a copy is, and leaves the viewer for the copy on 查看", async () => {
    const copied = deferred();
    const shared: PhotoAsset[] = [];
    server.use(
      ...photosHandlers({ timelines: { [privateLibrary.id]: photos, [sharedLibrary.id]: () => shared } }),
      http.post("/api/v1/photos/assets/{assetId}/copies", async ({ response }) => {
        await copied.promise;
        shared.push(asset("photo:copy", { libraryId: sharedLibrary.id }));
        return response(201).json(shared[0]);
      }),
    );
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "photo:a.jpg");
    const viewer = await viewerOf("photo:a.jpg");
    await user.click(await within(viewer).findByRole("button", { name: "复制到共享图库" }));
    expect(await within(viewer).findByText("正在复制到共享图库 0/1")).toBeVisible();
    copied.resolve();

    expect(await within(viewer).findByText("已复制 1 张到共享图库")).toBeVisible();
    await user.click(within(viewer).getByRole("button", { name: "查看" }));
    expect(await screen.findByRole("button", { name: "查看 photo:copy.jpg" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the album a photo joined without the photo over it", async () => {
    const trip = album("album:trip", "旅行");
    const joined: PhotoAsset[] = [];
    server.use(
      ...photosHandlers({
        timelines: { [privateLibrary.id]: photos },
        albums: { [privateLibrary.id]: () => [trip] },
      }),
      http.post("/api/v1/photos/albums/{albumId}/assets", async ({ request, response }) => {
        const { assetId } = await request.json();
        joined.push(asset(assetId));
        return response(200).json(joined[0]);
      }),
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: joined })),
    );
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "photo:a.jpg");
    const viewer = await viewerOf("photo:a.jpg");
    await user.click(within(viewer).getAllByRole("button", { name: "加入相册" })[0]);
    await user.click(
      await within(await screen.findByRole("dialog", { name: "加入相册" })).findByRole("button", { name: /旅行/ }),
    );
    expect(await within(viewer).findByText("已加入相册“旅行”")).toBeVisible();
    await user.click(within(viewer).getByRole("button", { name: "查看" }));
    expect(await screen.findByRole("heading", { name: "旅行" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "查看 photo:a.jpg" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("a dialog over the viewer", () => {
  // Every photo asked to be moved to the trash.
  const deleted: string[] = [];
  beforeEach(() => {
    deleted.length = 0;
    server.use(
      ...photosHandlers({
        timelines: { [privateLibrary.id]: photos },
        albums: { [privateLibrary.id]: () => [album("album:trip", "旅行")] },
        family: () => familyOverview({ babies: [familyBaby()] }),
      }),
      http.post("/api/v1/family/babies/{babyId}/album/contains", ({ response }) =>
        response(200).json({ assetIds: [] }),
      ),
      http.delete("/api/v1/photos/assets/{assetId}", ({ params, response }) => {
        deleted.push(params.assetId);
        return response(200).json(asset(params.assetId));
      }),
    );
  });

  it.each(["加入相册", "加入宝宝频道"])("keeps the keys pressed in %s from the photo behind it", async (title) => {
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "photo:a.jpg");
    const viewer = await viewerOf("photo:a.jpg");
    await user.click((await within(viewer).findAllByRole("button", { name: title }))[0]);
    const dialog = await screen.findByRole("dialog", { name: title });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard("{Delete}{ArrowRight}");
    expect(await viewerOf("photo:a.jpg")).toBe(viewer);

    // Escape closes the dialog alone, and the viewer has its keys back.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: title })).toBeNull();
    expect(screen.getByRole("dialog", { name: "查看 photo:a.jpg" })).toBe(viewer);
    await waitFor(() => expect(viewer).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard("{ArrowRight}");
    expect(await viewerOf("photo:b.jpg")).toBeVisible();
    expect(deleted).toEqual([]);
  });

  it("leaves the album's name to the input method while pinyin is chosen", async () => {
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "photo:a.jpg");
    const viewer = await viewerOf("photo:a.jpg");
    await user.click(within(viewer).getAllByRole("button", { name: "加入相册" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "加入相册" });
    await user.click(within(dialog).getByRole("button", { name: "新建相册" }));
    fireEvent.keyDown(within(dialog).getByRole("textbox", { name: "新相册名称" }), {
      key: "Escape",
      isComposing: true,
    });
    expect(screen.getByRole("dialog", { name: "加入相册" })).toBe(dialog);
  });
});

describe("添加照片 to an album", () => {
  it("takes the focus, closes with Escape and gives the focus back", async () => {
    server.use(
      ...photosHandlers({
        timelines: { [privateLibrary.id]: photos },
        albums: { [privateLibrary.id]: () => [album("album:trip", "旅行")] },
      }),
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: [] })),
    );
    const user = userEvent.setup();
    panel();
    await user.click(await screen.findByRole("button", { name: /^旅行/ }));
    const open = (await screen.findAllByRole("button", { name: "添加照片" }))[0];
    await user.click(open);
    const dialog = await screen.findByRole("dialog", { name: "添加到“旅行”" });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    // A photo chosen in it stays chosen: Ctrl+A and Escape are the dialog's.
    await user.click(await within(dialog).findByRole("button", { name: "查看 photo:a.jpg" }));
    expect(within(dialog).getByRole("button", { name: "添加 1 张" })).toBeEnabled();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(open).toHaveFocus());
  });
});

describe("renaming in the viewer", () => {
  // The names asked for, in order; the list keeps the old name, as it does
  // until the viewer closes.
  const asked: string[] = [];
  const renaming = (photo: PhotoAsset) => {
    let name = photo.name;
    asked.length = 0;
    server.use(
      http.get("/api/v1/photos/assets/{assetId}", ({ response }) =>
        response(200).json({ ...photo, name, tags: ["旅行"], albums: [{ id: "album:trip", name: "云南" }] }),
      ),
      http.patch("/api/v1/photos/assets/{assetId}", async ({ request, response }) => {
        name = (await request.json()).name ?? name;
        asked.push(name);
        return response(200).json({ ...photo, name });
      }),
      ...photosHandlers({ timelines: { [privateLibrary.id]: () => [photo] } }),
    );
  };
  // rename types over what the dialog selects, as a member does.
  const rename = async (user: ReturnType<typeof userEvent.setup>, title: string, typed: string) => {
    await user.click(await screen.findByRole("button", { name: title }));
    const dialog = await screen.findByRole("dialog", { name: title });
    expect(within(dialog).getByRole("textbox", { name: "名称" })).toHaveFocus();
    await user.keyboard(`${typed}{Enter}`);
  };

  it("keeps the extension of a name typed over, and shows the new name on the viewer at once", async () => {
    renaming(asset("photo:a", { name: "IMG_2041.JPG" }));
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "IMG_2041.JPG");
    await rename(user, "重命名照片", "洱海日出");

    const viewer = await viewerOf("洱海日出.JPG");
    expect(asked).toEqual(["洱海日出.JPG"]);
    expect(within(viewer).getByText(/· 洱海日出\.JPG$/)).toBeVisible();
    expect(within(viewer).getByRole("button", { name: "跳到 洱海日出.JPG" })).toBeVisible();
    expect(within(viewer).queryByText(/IMG_2041/)).toBeNull();
    // Its tags and albums stay: the answer to a rename leaves them out.
    expect(within(viewer).getByRole("button", { name: "旅行" })).toBeVisible();
    expect(within(viewer).getByRole("button", { name: "云南" })).toBeVisible();

    // A download right after it has the new name too.
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    await user.click(within(viewer).getByRole("button", { name: "下载原图" }));
    expect(downloads).toEqual(["洱海日出.JPG"]);
  });

  it.each([
    ["adds the extension to a name whose dot is in a date", "photo.jpg", "丽江 10.1", "丽江 10.1.jpg"],
    ["keeps the extension typed instead", "photo.jpg", "洱海.png", "洱海.png"],
    ["adds none to a name without one", "微信图片 10.1", "洱海", "洱海"],
  ])("%s", async (_, old, typed, name) => {
    renaming(asset("photo:a", { name: old }));
    const user = userEvent.setup();
    panel();
    await openPhoto(user, old);
    await user.click(await screen.findByRole("button", { name: "重命名照片" }));
    const field = within(await screen.findByRole("dialog", { name: "重命名照片" })).getByRole("textbox");
    await user.clear(field);
    await user.type(field, `${typed}{Enter}`);
    expect(await viewerOf(name)).toBeVisible();
    expect(asked).toEqual([name]);
  });

  it("calls a video a video", async () => {
    renaming(asset("photo:v", { name: "VID_0001.mp4", mediaType: "video/mp4", video: { duration: 12 } }));
    server.use(
      http.get("/api/v1/photos/assets/{assetId}/video/playback", ({ response }) =>
        response(200).json({ mode: "direct", duration: 12 }),
      ),
    );
    const user = userEvent.setup();
    panel();
    await openPhoto(user, "VID_0001.mp4");
    await rename(user, "重命名视频", "洱海骑行");
    expect(await viewerOf("洱海骑行.mp4")).toBeVisible();
    expect(asked).toEqual(["洱海骑行.mp4"]);
  });
});

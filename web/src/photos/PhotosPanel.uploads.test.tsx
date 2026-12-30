import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tus-js-client resolves to its Node build here (test/forms.ts); FakeTus
// stands in for it. It sends each file whole at once, or once the test says so.
const { FakeTus } = vi.hoisted(() => {
  class FakeTus {
    static sent: FakeTus[] = [];
    static held = false;
    url: string | null = null;
    constructor(
      readonly file: File,
      readonly options: Record<string, any>,
    ) {}
    start() {
      FakeTus.sent.push(this);
      if (!FakeTus.held) queueMicrotask(() => this.finish());
    }
    finish() {
      this.url = `${this.options.endpoint}/up-${FakeTus.sent.indexOf(this)}`;
      this.options.onUploadUrlAvailable?.();
      this.options.onProgress?.(this.file.size, this.file.size);
      this.options.onSuccess?.();
    }
    abort() {
      return Promise.resolve();
    }
  }
  return { FakeTus };
});
vi.mock("tus-js-client", () => ({ Upload: FakeTus }));

import type { PhotoAsset, PhotoUploadStatus } from "../api.generated";
import { deferred } from "../test/deferred";
import { album, asset, type PhotosOptions, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { transfersHandlers } from "../test/handlers/transfers";
import { http, server } from "../test/server";
import { claimOf } from "../transfers/announcedElsewhere";
import { transferStore } from "../transfers/store";
import { waitForPhotoUpload } from "./api";
import { PhotosPanel } from "./PhotosPanel";
import { previewOf } from "./previews";
import {
  openPhoto,
  openPhotos,
  pickFiles,
  press,
  refuse,
  serve,
  setupPhotosPanel,
  shown,
  sidebar,
  tileOf,
  trip,
  writes,
} from "./testPhotosPanel";
import { type UploadItem, type UploadRun, UploadTray, useUploads } from "./uploads";

// Requests with progress go through XMLHttpRequest, whose form and answer
// FakeUpload keeps: a Live Photo pair, and the missing video of a photo.
class FakeUpload {
  static sent: Array<{ request: string; files: Record<string, string> }> = [];
  static answer: () => { status: number; body: unknown };
  upload = {};
  status = 0;
  responseText = "";
  onload?: () => void;
  private request = "";
  open(method: string, url: string) {
    this.request = `${method} ${url}`;
  }
  setRequestHeader() {}
  send(body: FormData) {
    const files = Object.fromEntries([...body].map(([name, file]) => [name, (file as File).name]));
    FakeUpload.sent.push({ request: this.request, files });
    const { status, body: answer } = FakeUpload.answer();
    Object.assign(this, { status, responseText: JSON.stringify(answer) });
    queueMicrotask(() => this.onload?.());
  }
}

setupPhotosPanel();
const drawn: string[] = [];
beforeEach(() => {
  vi.stubGlobal("XMLHttpRequest", FakeUpload);
  vi.spyOn(URL, "createObjectURL").mockImplementation((file) => {
    drawn.push((file as File).name);
    return "blob:preview";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  drawn.length = 0;
  FakeTus.sent = [];
  FakeTus.held = false;
  FakeUpload.sent = [];
  transferStore.reset();
  document.documentElement.removeAttribute("data-touch");
});

const api = "/api/v1/photos";
const jpeg = (name: string) => new File(["jpeg"], name, { type: "image/jpeg" });
const mp4 = (name: string) => new File(["mp4"], name, { type: "video/mp4" });
const sized = (file: File, size: number) => Object.defineProperty(file, "size", { value: size });
const failed = (code: string): Partial<PhotoUploadStatus> => ({ state: "failed", error: { code, message: code } });
// photoOf is what the library makes of a file by default.
const photoOf = (file: File, more: Partial<PhotoAsset> = {}) =>
  asset(`photo:${file.name}`, {
    name: file.name,
    ...(file.type.startsWith("video") && { mediaType: "video/mp4", video: { duration: 83.4 } }),
    ...more,
  });

// serveUploads attaches the transfer center's queue, as the desktop does, and
// says what the library made of each file sent through it, by the file and its
// place among the files sent. What it took is in alice's library.
function serveUploads(
  became: (file: File, nth: number) => Partial<PhotoUploadStatus> | void | Promise<void> = () => undefined,
  options: PhotosOptions = {},
) {
  const stored: PhotoAsset[] = [];
  const inAlbum: PhotoAsset[] = [];
  const store = (photo: PhotoAsset) => {
    if (!stored.some((item) => item.id === photo.id)) stored.push(photo);
    return photo;
  };
  serve(
    {
      timelines: { [privateLibrary.id]: () => stored },
      albums: { [privateLibrary.id]: () => [trip] },
      ...options,
    },
    ...transfersHandlers().handlers,
    http.get("/api/v1/photos/uploads/{uploadId}", async ({ params, response }) => {
      const nth = Number(params.uploadId.replace("up-", ""));
      const { file } = FakeTus.sent[nth];
      const status = (await became(file, nth)) ?? {};
      const kept = status.state || status.completed ? undefined : store(status.asset ?? photoOf(file));
      return response(200).json({
        id: params.uploadId,
        state: "done",
        offset: file.size,
        size: file.size,
        reused: false,
        ...(kept && { assetId: kept.id, asset: kept }),
        ...status,
      });
    }),
    http.get("/api/v1/photos/albums/{albumId}/assets", ({ response }) => response(200).json({ items: inAlbum })),
    http.post("/api/v1/photos/albums/{albumId}/assets", async ({ request, response }) => {
      const { assetId } = await request.json();
      inAlbum.push(stored.find((photo) => photo.id === assetId) ?? asset(assetId));
      return response(200).json(inAlbum.at(-1)!);
    }),
  );
  transferStore.attach("user:alice");
  return stored;
}

// Files are dropped on the window's main area, from where the drop reaches the window.
const drop = (...files: File[]) =>
  fireEvent.drop(screen.getByRole("main"), { dataTransfer: { types: ["Files"], files } });
const emptyLibrary = () => screen.findByText("把照片拖到这里");
const openAlbum = async ({ user }: ReturnType<typeof openPhotos>, name = "旅行") => {
  await user.click(await (await sidebar()).findByRole("button", { name: new RegExp(`^${name}`) }));
  await screen.findByRole("heading", { name });
};
const tray = () => within(screen.getByRole("region", { name: "上传队列" }));
const queued = () => transferStore.getSnapshot().uploads;
const inTrip = (name: string) => `POST ${api}/albums/album%3Atrip/assets {"assetId":"photo:${name}"}`;

describe("uploads", () => {
  it("sends the files dropped to the library shown, says which it will not take and where the rest went", async () => {
    serveUploads();
    const { user, unmount } = openPhotos();
    await emptyLibrary();
    const files = [
      jpeg("cat.jpg"),
      mp4("clip.mp4"),
      new File(["text"], "notes.txt", { type: "text/plain" }),
      sized(jpeg("panorama.jpg"), 257 * 1024 ** 2),
      sized(mp4("film.mp4"), 5 * 1024 ** 3),
    ];
    fireEvent.dragEnter(screen.getByRole("main"), { dataTransfer: { types: ["Files"], files } });
    expect(screen.getByText("照片和视频会保存到我的图库")).toBeVisible();
    drop(...files);

    expect(await screen.findByText("照片和视频已保存到我的图库")).toBeVisible();
    await waitFor(() => expect(shown().toSorted()).toEqual(["cat.jpg", "clip.mp4"]));
    expect(within(tileOf("clip.mp4")).getByText("1:23")).toBeVisible();
    // They went through the transfer center's queue to the library's tus endpoint.
    expect(
      FakeTus.sent.map(({ options: { endpoint, metadata } }) => {
        const { filename, libraryId, directoryId, reuse } = metadata;
        return { endpoint, filename, libraryId, directoryId, reuse };
      }),
    ).toEqual(
      ["cat.jpg", "clip.mp4"].map((filename) => ({
        endpoint: `${api}/uploads`,
        filename,
        libraryId: "library:mine",
        directoryId: "",
        reuse: "false",
      })),
    );
    expect(queued().map((upload) => upload.target.label)).toEqual(["相册 · 我的图库", "相册 · 我的图库"]);
    // The others never left the browser; the queue says why.
    expect(tray().getByText("3 项未能上传")).toBeVisible();
    await press(user, "展开上传队列");
    const refused = tray()
      .getAllByRole("listitem")
      .slice(0, 3)
      .map((item) => item.textContent);
    expect(refused.toSorted()).toEqual([
      "film.mp4视频不能超过 4 GiB",
      "notes.txt支持 JPEG、PNG、HEIC 照片与 MP4、MOV 等常见视频",
      "panorama.jpg每张照片不能超过 256 MiB",
    ]);
    expect(tray().queryByRole("button", { name: /^重试上传/ })).toBeNull();
    // A photo too big to send is too big to draw on a phone.
    expect(drawn).toEqual(expect.arrayContaining(["cat.jpg", "clip.mp4", "notes.txt"]));
    expect(drawn).not.toContain("panorama.jpg");
    // The window told of them, so the desktop's transfer toast leaves them out,
    // also once the window is closed.
    const [batch] = transferStore.getSnapshot().batches;
    expect(claimOf(batch.id)).toBe("told");
    unmount();
    expect(claimOf(batch.id)).toBe("told");
  });

  const bobs = album("album:party", "聚会", { libraryId: sharedLibrary.id, createdBy: "user:bob" });
  it.each([
    { place: "the shared library", libraryId: "library:shared", label: "共享图库", added: [] },
    { place: "an album", name: "旅行", libraryId: "library:mine", label: "相册“旅行”", added: [inTrip("a.jpg")] },
    // bob's album takes photos of bob and of administrators only.
    { place: "someone else's album", name: "聚会", libraryId: "library:shared", label: "共享图库", added: [] },
  ])("go to $place when it is shown", async ({ name, libraryId, label, added }) => {
    serveUploads(undefined, {
      albums: { [privateLibrary.id]: () => [trip], [sharedLibrary.id]: () => [bobs] },
    });
    const panel = openPhotos();
    if (libraryId === sharedLibrary.id)
      await panel.user.click(await (await sidebar()).findByRole("tab", { name: "共享" }));
    if (name) await openAlbum(panel, name);
    else await emptyLibrary();
    drop(jpeg("a.jpg"));
    expect(await screen.findByText(`照片已保存到${label}`)).toBeVisible();
    expect(FakeTus.sent.map((upload) => upload.options.metadata.libraryId)).toEqual([libraryId]);
    expect(queued()[0].target.label).toBe(`相册 · ${label}`);
    expect(writes).toEqual(added);
  });

  it.each(["closed", "minimized"])(
    "still go into their album when the window is %s meanwhile, and the desktop tells of them",
    async (how) => {
      const answer = deferred();
      serveUploads(() => answer.promise);
      const frame = (hidden: boolean) => (
        <div data-window-id="photos" hidden={hidden}>
          <PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />
        </div>
      );
      const panel = openPhotos();
      panel.rerender(frame(false));
      await openAlbum(panel);
      drop(jpeg("a.jpg"));
      await waitFor(() => expect(queued()[0]?.phase).toBe("completed"));
      const [batch] = transferStore.getSnapshot().batches;
      expect(claimOf(batch.id)).toBe("waiting");
      // Closing the page before the library answers would lose the follow-up.
      expect(transferStore.unfinished()).toBe(1);
      if (how === "closed") panel.unmount();
      else panel.rerender(frame(true));
      answer.resolve();
      await waitFor(() => expect(writes).toEqual([inTrip("a.jpg")]));
      await waitFor(() => expect(claimOf(batch.id)).toBeUndefined());
      await waitFor(() => expect(transferStore.unfinished()).toBe(0));
    },
  );

  it("say why the library did not take a file, and send one again where that may help", async () => {
    serveUploads((file, nth) => {
      if (file.name === "clip.mp4") return failed("unreadable_media");
      return nth < 2 ? failed("internal_error") : undefined;
    });
    pickFiles(() => [mp4("clip.mp4"), jpeg("cat.jpg")]);
    const { user } = openPhotos();
    await emptyLibrary();
    await user.click(screen.getAllByRole("button", { name: /^上传/ })[0]);
    await press(user, "展开上传队列");
    expect(await tray().findByText("2 项未能上传")).toBeVisible();
    expect(tray().getByText("视频无法读取，请选择未修改的原件")).toBeVisible();
    expect(tray().getByText("相册没能导入这个文件")).toBeVisible();
    expect(tray().queryByRole("button", { name: "重试上传 clip.mp4" })).toBeNull();
    // The transfer center says the same of them.
    expect(queued().map(({ phase, refused }) => ({ phase, refused }))).toEqual([
      { phase: "failed", refused: { text: "相册没能导入这个文件", lasting: false } },
      { phase: "failed", refused: { text: "视频无法读取，请选择未修改的原件", lasting: true } },
    ]);
    await user.click(tray().getByRole("button", { name: "重试上传 cat.jpg" }));
    expect(await screen.findByText("照片已保存到我的图库")).toBeVisible();
    await waitFor(() => expect(shown()).toEqual(["cat.jpg"]));
    expect(FakeTus.sent.map((upload) => upload.file.name)).toEqual(["cat.jpg", "clip.mp4", "cat.jpg"]);
    expect(queued().map(({ phase, refused }) => [phase, Boolean(refused)])).toEqual([
      ["completed", false],
      ["failed", true],
    ]);
    await press(user, "关闭上传队列");
    expect(screen.queryByRole("region", { name: "上传队列" })).toBeNull();
  });

  const pair = [new File(["mov"], "live.MOV"), new File(["heic"], "live.heic")];
  it.each([
    { what: "a photo, retried in the window", files: [jpeg("a.jpg")], id: "a.jpg" },
    { what: "a photo, retried in the transfer center", files: [jpeg("a.jpg")], id: "a.jpg", elsewhere: true },
    { what: "a Live Photo, retried in the window", files: pair, id: "live" },
  ])("do not send $what, again when only adding it to its album failed", async ({ files, id, elsewhere }) => {
    serveUploads();
    FakeUpload.answer = () => ({ status: 201, body: asset("photo:live") });
    server.use(
      http.post(
        "/api/v1/photos/albums/{albumId}/assets",
        ({ request, response }) => {
          writes.push(`refused ${request.method}`);
          return response.untyped(refuse(503, "photos_unavailable"));
        },
        { once: true },
      ),
    );
    const panel = openPhotos();
    await openAlbum(panel);
    drop(...files);
    await press(panel.user, "展开上传队列");
    expect(await tray().findByText(/^相册暂时不可用/)).toBeVisible();
    if (elsewhere) act(() => transferStore.retry(queued()[0].key));
    else await panel.user.click(tray().getByRole("button", { name: /^重试上传/ }));
    expect(await screen.findByText("照片已保存到相册“旅行”")).toBeVisible();
    expect(writes).toEqual(["refused POST", inTrip(id)]);
    expect(FakeTus.sent.length + FakeUpload.sent.length).toBe(1);
    const { external } = transferStore.getSnapshot();
    expect([...queued(), ...external].map((upload) => upload.phase)).toEqual(["completed"]);
  });

  // hold keeps files under way until send lets the first one of a name through.
  const hold = () => {
    FakeTus.held = true;
    const done = new Set<unknown>();
    return async (name: string) => {
      const next = () => FakeTus.sent.find((upload) => upload.file.name === name && !done.has(upload));
      await waitFor(() => expect(next()).toBeDefined());
      const upload = next()!;
      done.add(upload);
      act(() => upload.finish());
    };
  };

  it("are counted from when the queue was last idle, each once, and told of batch by batch", async () => {
    const failing = new Set(["b.jpg", "e.jpg", "f.jpg"]);
    serveUploads((file) => {
      // Each of these goes in the second time.
      if (failing.delete(file.name)) return failed("internal_error");
      // The notice counts a.jpg, whose preview is gone by then, for this.
      return file.name === "a.jpg" ? { asset: photoOf(file, { locationRemoved: true }) } : undefined;
    });
    const send = hold();
    const panel = openPhotos();
    await openAlbum(panel);
    const says = (title: string) => waitFor(() => expect(tray().getByText(title)).toBeVisible());
    const retry = (name: string) => panel.user.click(tray().getByRole("button", { name: `重试上传 ${name}` }));
    drop(jpeg("a.jpg"), jpeg("b.jpg"), jpeg("c.jpg"));
    await says("正在上传 0/3 张");
    await press(panel.user, "展开上传队列");
    await send("a.jpg");
    await says("正在上传 1/3 张");
    drop(mp4("d.mp4"));
    await says("正在上传 1/4 项");
    await send("b.jpg");
    await tray().findByText("相册没能导入这个文件");
    await retry("b.jpg");
    await says("正在上传 1/4 项");
    await send("c.jpg");
    await says("正在上传 2/4 项");
    // Two of the first three are in, but the batch is not.
    expect(screen.queryByText(/已保存到/)).toBeNull();
    await send("b.jpg");
    await says("正在上传 3/4 项");
    expect(await screen.findByText("照片已保存到相册“旅行”；其中 1 张照片的拍摄位置可能已在上传前移除")).toBeVisible();
    await waitFor(() => expect(shown()).toEqual(["a.jpg", "c.jpg", "b.jpg"]));
    await send("d.mp4");
    expect(await screen.findByText("视频已保存到相册“旅行”")).toBeVisible();

    drop(jpeg("e.jpg"), jpeg("f.jpg"));
    await says("正在上传 0/2 张");
    await send("e.jpg");
    await send("f.jpg");
    await says("2 张未能上传");
    await retry("e.jpg");
    await says("正在上传 0/1 张");
    await retry("f.jpg");
    await says("正在上传 0/2 张");
    await send("e.jpg");
    await says("正在上传 1/2 张");
  });

  it("are told of when the last one under way is canceled", async () => {
    serveUploads();
    const send = hold();
    openPhotos();
    await emptyLibrary();
    drop(jpeg("a.jpg"), jpeg("b.jpg"));
    await send("a.jpg");
    await screen.findByText("正在上传 1/2 张");
    expect(screen.queryByText("照片已保存到我的图库")).toBeNull();
    act(() => transferStore.cancel(queued()[1].key));
    expect(await screen.findByText("照片已保存到我的图库")).toBeVisible();
    expect(claimOf(transferStore.getSnapshot().batches[0].id)).toBe("told");
  });

  it("are left to the desktop to tell of by a window that shows no notice, as 剪辑中心", async () => {
    serveUploads();
    const settled = vi.fn();
    const { result } = renderHook(() => useUploads(settled));
    act(() => result.current.add([jpeg("a.jpg")], { libraryId: "library:mine", label: "我的图库" }));
    const [batch] = transferStore.getSnapshot().batches;
    expect(claimOf(batch.id)).toBeUndefined();
    await waitFor(() => expect(settled).toHaveBeenCalled());
    expect(result.current.items[0]).toMatchObject({ state: "done", assetId: "photo:a.jpg" });
    expect(claimOf(batch.id)).toBeUndefined();
  });

  it("are not asked about any more once the member signs out", async () => {
    let asked = 0;
    serveUploads(() => {
      asked += 1;
      return { state: "importing" };
    });
    openPhotos();
    await emptyLibrary();
    vi.useFakeTimers();
    drop(jpeg("a.jpg"));
    // Asked every second until then.
    await act(() => vi.waitFor(() => expect(asked).toBe(1)));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await act(() => vi.waitFor(() => expect(asked).toBe(2)));
    act(() => transferStore.reset());
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(asked).toBe(2);
  });

  it("are asked about again once a page hidden meanwhile shows", async () => {
    vi.useFakeTimers();
    let asked = 0;
    server.use(
      http.get("/api/v1/photos/uploads/{uploadId}", ({ params, response }) => {
        asked += 1;
        if (asked === 1) return HttpResponse.error();
        const sent = { id: params.uploadId, offset: 3, size: 3, reused: false };
        return response(200).json({ ...sent, state: "done", assetId: "photo:a" });
      }),
    );
    // The page is hidden while the first answer fails.
    focusManager.setFocused(false);
    const done = waitForPhotoUpload("up-1");
    await vi.waitFor(() => expect(asked).toBe(1));
    await vi.advanceTimersByTimeAsync(1500);
    expect(asked).toBe(1);
    focusManager.setFocused(true);
    expect(await done).toMatchObject({ state: "done", assetId: "photo:a" });
    focusManager.setFocused(undefined);
  });
});

describe("a photo that came without", () => {
  it.each([
    {
      lack: "its video",
      photo: { liveVideoMissing: true },
      says: "照片已保存到我的图库；其中 1 张实况照片只收到了静态画面",
      more: "怎么补上",
      how: /导出未修改的原件/,
      details: "实况照片只上传了静态画面",
    },
    {
      lack: "its location",
      photo: { locationRemoved: true },
      says: "照片已保存到我的图库；其中 1 张照片的拍摄位置可能已在上传前移除",
      more: "如何保留位置",
      how: /复制到电脑后上传/,
      details: /这份文件没有可用的拍摄坐标/,
    },
  ])("$lack is told of with what to do, then and in its details", async ({ photo, says, more, how, details }) => {
    serveUploads((file) => ({ asset: photoOf(file, photo) }));
    const { user } = openPhotos();
    await emptyLibrary();
    drop(new File(["heic"], "IMG_1.HEIC", { type: "image/heic" }));
    const toast = (await screen.findByText(says)).parentElement!.parentElement!;
    await user.click(within(toast).getByRole("button", { name: more }));
    expect(within(toast).getByText(how)).toBeVisible();
    await openPhoto(user, "IMG_1.HEIC");
    const aside = within(await screen.findByRole("complementary", { name: "照片信息" }));
    expect(await aside.findByText(details)).toBeVisible();
  });

  const live = { motion: { kind: "live-photo", duration: 2 } } as const;
  it("its video is completed by the MOV, dropped later or chosen in its details", async () => {
    const stored = serveUploads(() => {
      stored[0] = asset("photo:1", live);
      return { completed: [stored[0]] };
    });
    stored.push(asset("photo:1", { liveVideoMissing: true }), asset("photo:2", { liveVideoMissing: true }));
    FakeUpload.answer = () => {
      stored[1] = asset("photo:2", live);
      return { status: 200, body: { items: [stored[1]] } };
    };
    const { user } = openPhotos();
    await waitFor(() => expect(shown()).toHaveLength(2));
    drop(new File(["mov"], "IMG_1.MOV", { type: "video/quicktime" }));
    expect(await screen.findByText("已为 1 张照片补上实况视频")).toBeVisible();
    expect(FakeTus.sent[0].options.metadata.filename).toBe("IMG_1.MOV");
    expect(await within(tileOf("photo:1.jpg")).findByText("动态照片")).toBeVisible();

    pickFiles(() => [new File(["mov"], "IMG_2.MOV", { type: "video/quicktime" })]);
    await openPhoto(user, "photo:2.jpg");
    await press(user, "上传视频");
    expect(await screen.findByText("已补上实况视频")).toBeVisible();
    expect(FakeUpload.sent).toEqual([
      { request: `POST ${api}/libraries/library%3Amine/live-videos`, files: { file: "IMG_2.MOV" } },
    ]);
    expect(await screen.findByRole("button", { name: "播放动态照片" })).toBeVisible();
    await waitFor(() => expect(screen.queryByText("实况照片只上传了静态画面")).toBeNull());
  });

  it("nothing goes as one Live Photo, its two files together", async () => {
    const stored = serveUploads();
    FakeUpload.answer = () => {
      stored.push(asset("photo:live", { name: "live.heic", ...live }));
      return { status: 201, body: stored[0] };
    };
    openPhotos();
    await emptyLibrary();
    drop(new File(["mov"], "live.MOV"), new File(["heic"], "live.heic"));
    expect(await screen.findByText("照片已保存到我的图库")).toBeVisible();
    await waitFor(() => expect(shown()).toEqual(["live.heic"]));
    expect(FakeUpload.sent).toEqual([
      { request: `POST ${api}/libraries/library%3Amine/live-photos`, files: { file: "live.heic", motion: "live.MOV" } },
    ]);
    expect(FakeTus.sent).toEqual([]);
  });
});

describe("the upload tray", () => {
  const item = (key: string, change: Partial<UploadItem> = {}): UploadItem => ({
    key,
    batch: "batch",
    name: key,
    file: jpeg(key),
    target: { libraryId: "library:mine", label: "我的图库" },
    url: "",
    aspect: 4 / 3,
    progress: 0,
    state: "waiting",
    ...change,
  });
  const half = item("a", { state: "uploading", progress: 0.5 });
  const leftover = { video: true, state: "failed" } as const;
  const stay = "上传时请停留在这个页面，不要锁屏";
  const iCloud = "iCloud 里的照片要先下载到手机，照片多时要等一会儿";

  it.each<{ when: string; items: UploadItem[]; run: UploadRun; reading?: boolean; on?: string; says: string[] }>([
    {
      when: "while an iPhone still hands the files over",
      items: [],
      run: { total: 0, done: 0 },
      reading: true,
      on: "iPhone",
      says: ["正在读取所选的照片和视频…", iCloud],
    },
    {
      when: "while more are chosen on another phone",
      items: [half, item("b")],
      run: { total: 2, done: 0 },
      reading: true,
      on: "Android",
      says: ["正在上传 0/2 张", "25%", "正在读取新选的照片和视频…", "照片和视频多时要等一会儿"],
    },
    {
      when: "on a phone, which has to stay on the page",
      // The video failed before; the count is of the photos sent since.
      items: [half, item("b", { state: "done", progress: 1 }), item("c"), item("d"), item("v", leftover)],
      run: { total: 4, done: 1 },
      on: "Android",
      says: ["正在上传 1/4 张", "38%", stay],
    },
    {
      when: "on a computer, with a video done and gone from the list",
      items: [half],
      run: { total: 2, done: 1, video: true },
      says: ["正在上传 1/2 项", "75%"],
    },
  ])("says how far the files are $when", ({ items, run, reading, on, says }) => {
    if (on) {
      document.documentElement.setAttribute("data-touch", "");
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(`Mozilla/5.0 (${on}) AppleWebKit/605.1.15`);
    }
    render(<UploadTray items={items} run={run} reading={reading} onRetry={() => {}} onClear={() => {}} />);
    const texts = screen.getByRole("region", { name: "上传队列" }).querySelectorAll("strong, span, p");
    expect([...texts].map((element) => element.textContent).filter(Boolean)).toEqual(says);
    // It can be put away only while nothing is being sent.
    expect(Boolean(screen.queryByRole("button", { name: "关闭上传队列" }))).toBe(items.length === 0);
  });

  it.each([
    { touch: true, until: "the files come", event: "change" },
    { touch: true, until: "the pick is cancelled", event: "cancel" },
    { touch: true, until: "ten seconds passed, in a browser that says neither", event: undefined },
    { touch: false, until: "never on a computer, which hands them over at once", event: undefined },
  ])("says that it reads the files chosen, back from the picker, until $until", async ({ touch, event }) => {
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    if (touch) document.documentElement.setAttribute("data-touch", "");
    serveUploads();
    openPhotos();
    await emptyLibrary();
    vi.useFakeTimers();
    fireEvent.click(screen.getAllByRole("button", { name: /^上传/ })[0]);
    const reading = () => screen.queryByText("正在读取所选的照片和视频…");
    // An iPad's picker is a popover: the tray must not say it reads behind it.
    expect(reading()).toBeNull();
    fireEvent.focus(window);
    if (!touch) {
      expect(reading()).toBeNull();
      return;
    }
    expect(reading()).toBeVisible();
    const input = document.querySelector<HTMLInputElement>("input[type=file]")!;
    if (event) fireEvent(input, new Event(event));
    else act(() => vi.advanceTimersByTime(10_000));
    expect(reading()).toBeNull();
  });
});

describe("the previews of photos being sent", () => {
  // jsdom decodes and draws nothing: a 640×480 picture stands in for each.
  const image = HTMLImageElement.prototype;
  const stand = { decode: vi.fn(() => Promise.resolve()), naturalWidth: 640, naturalHeight: 480 };
  beforeEach(() => {
    for (const [name, value] of Object.entries(stand))
      Object.defineProperty(image, name, { configurable: true, value });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => {},
    } as unknown as CanvasRenderingContext2D);
  });
  afterEach(() => {
    for (const name of Object.keys(stand)) Reflect.deleteProperty(image, name);
  });

  it("are drawn one at a time, a PNG as a PNG, and not for a photo no longer listed", async () => {
    const types: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done, type) => {
      types.push(type!);
      done(new Blob(["x"], { type }));
    });
    const first = deferred();
    stand.decode.mockReturnValueOnce(first.promise);
    const previews = [
      previewOf(new File(["x"], "sketch.png", { type: "image/png" })),
      previewOf(jpeg("gone.jpg"), () => false),
      previewOf(jpeg("photo.jpg")),
    ];
    await vi.waitFor(() => expect(stand.decode).toHaveBeenCalled());
    await Promise.resolve();
    expect(stand.decode).toHaveBeenCalledOnce();
    first.resolve();
    const drawnAs = { url: "blob:preview", aspect: 4 / 3 };
    expect(await Promise.all(previews)).toEqual([drawnAs, {}, drawnAs]);
    expect(types).toEqual(["image/png", "image/jpeg"]);
    expect(drawn).not.toContain("gone.jpg");
  });
});

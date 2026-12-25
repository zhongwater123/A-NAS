import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { previewOf } from "./previews";
import { type UploadItem, UploadTray } from "./uploads";

const target = { libraryId: "library:mine", label: "我的图库" };
const item = (key: string, change: Partial<UploadItem> = {}): UploadItem => ({
  key,
  batch: "batch",
  name: `${key}.jpg`,
  file: new File(["x"], `${key}.jpg`, { type: "image/jpeg" }),
  target,
  url: "",
  aspect: 4 / 3,
  progress: 0,
  state: "waiting",
  ...change,
});

const iPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";

afterEach(() => {
  document.documentElement.removeAttribute("data-touch");
  vi.restoreAllMocks();
});

describe("the upload tray", () => {
  it("shows that chosen files are still on their way from the phone", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(iPhone);
    render(<UploadTray items={[]} run={{ total: 0, done: 0 }} reading onRetry={() => {}} onClear={() => {}} />);
    expect(screen.getByText("正在读取所选的照片和视频…")).toBeTruthy();
    expect(screen.getByText("iCloud 里的照片要先下载到手机，照片多时要等一会儿")).toBeTruthy();
    // Nothing to list yet, but it can be put away.
    expect(screen.queryByRole("button", { name: "展开上传队列" })).toBeNull();
    expect(screen.getByRole("button", { name: "关闭上传队列" })).toBeTruthy();
  });

  it("counts what is sent so far, with how far along, and asks a phone to stay", () => {
    document.documentElement.setAttribute("data-touch", "");
    const items = [
      item("a", { state: "uploading", progress: 0.5 }),
      item("b", { state: "done", progress: 1 }),
      item("c"),
      item("d"),
    ];
    render(<UploadTray items={items} run={{ total: 4, done: 1 }} onRetry={() => {}} onClear={() => {}} />);
    expect(screen.getByText("正在上传 1/4 张")).toBeTruthy();
    expect(screen.getByText("38%")).toBeTruthy();
    expect(screen.getByText("上传时请停留在这个页面，不要锁屏")).toBeTruthy();
  });

  it("counts by the run, which remembers finished files a view dropped", () => {
    // Album views drop finished previews: one of three is done and gone.
    const items = [item("b", { state: "uploading", progress: 0.5 }), item("c")];
    render(<UploadTray items={items} run={{ total: 3, done: 1 }} onRetry={() => {}} onClear={() => {}} />);
    expect(screen.getByText("正在上传 1/3 张")).toBeTruthy();
    expect(screen.getByText("50%")).toBeTruthy();
  });

  it("counts in 项 while the run holds a video, even once the video is done and dropped", () => {
    const items = [item("b", { state: "uploading", progress: 0.5 })];
    render(<UploadTray items={items} run={{ total: 2, done: 1, video: true }} onRetry={() => {}} onClear={() => {}} />);
    expect(screen.getByText("正在上传 1/2 项")).toBeTruthy();
  });

  it("counts photos in 张 under way though a video from before is still listed", () => {
    // A video failed earlier and was not retried; three photos follow.
    const video = new File(["x"], "v.mov", { type: "video/quicktime" });
    const items = [
      item("v", { name: "v.mov", file: video, video: true, state: "failed", error: "网络中断" }),
      item("a", { state: "uploading", progress: 0 }),
      item("b"),
      item("c"),
    ];
    render(<UploadTray items={items} run={{ total: 3, done: 0 }} onRetry={() => {}} onClear={() => {}} />);
    expect(screen.getByText("正在上传 0/3 张")).toBeTruthy();
  });

  it("shows files still on their way from the phone beside an upload under way", () => {
    document.documentElement.setAttribute("data-touch", "");
    const items = [item("a", { state: "uploading", progress: 0.5 }), item("b")];
    render(<UploadTray items={items} run={{ total: 2, done: 0 }} reading onRetry={() => {}} onClear={() => {}} />);
    expect(screen.getByText("正在上传 0/2 张")).toBeTruthy();
    expect(screen.getByText("正在读取新选的照片和视频…")).toBeTruthy();
    // iCloud is only an iPhone's and an iPad's.
    expect(screen.getByText("照片和视频多时要等一会儿")).toBeTruthy();
    expect(screen.queryByText("iCloud 里的照片要先下载到手机，照片多时要等一会儿")).toBeNull();
  });

  it("does not ask a computer to stay on the page", () => {
    render(
      <UploadTray
        items={[item("a", { state: "uploading" })]}
        run={{ total: 1, done: 0 }}
        onRetry={() => {}}
        onClear={() => {}}
      />,
    );
    expect(screen.queryByText("上传时请停留在这个页面，不要锁屏")).toBeNull();
  });
});

describe("photo previews", () => {
  it("draws one photo at a time and skips photos no longer wanted", async () => {
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:source");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let release = () => {};
    // jsdom draws no images.
    const decode = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockRejectedValue(new Error("not drawn"));
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode });
    const file = (name: string) => new File(["x"], name, { type: "image/jpeg" });
    const first = previewOf(file("a.jpg"));
    const skipped = previewOf(file("b.jpg"), () => false);
    const third = previewOf(file("c.jpg"));
    await Promise.resolve();
    // The second and third wait for the first.
    expect(decode).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(await skipped).toEqual({});
    expect(await third).toEqual({});
    // The skipped photo was never opened.
    expect(decode).toHaveBeenCalledTimes(2);
    expect(created).toHaveBeenCalledTimes(2);
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    vi.restoreAllMocks();
  });

  it("keeps a PNG a PNG, which may be transparent, and makes photos JPEG", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:small");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    // jsdom decodes and draws nothing: stand in for a 640×480 picture.
    const image = HTMLImageElement.prototype;
    Object.defineProperty(image, "decode", { configurable: true, value: () => Promise.resolve() });
    Object.defineProperty(image, "naturalWidth", { configurable: true, get: () => 640 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, get: () => 480 });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => {},
    } as unknown as CanvasRenderingContext2D);
    const types: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done, type) => {
      types.push(type ?? "");
      done(new Blob(["x"], { type }));
    });
    expect(await previewOf(new File(["x"], "sketch.png", { type: "image/png" }))).toEqual({
      url: "blob:small",
      aspect: 4 / 3,
    });
    await previewOf(new File(["x"], "photo.jpg", { type: "image/jpeg" }));
    expect(types).toEqual(["image/png", "image/jpeg"]);
    for (const name of ["decode", "naturalWidth", "naturalHeight"]) Reflect.deleteProperty(image, name);
  });
});

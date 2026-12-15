import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { type PersonalizationOptions, personalizationHandlers } from "../test/handlers/settings";
import { holdImageDecodes } from "../test/heldImageDecodes";
import { server } from "../test/server";
import { PersonalizationSection } from "./PersonalizationSection";

const signedIn = session();

// serve answers 个性化 and returns what the page sent.
function serve(options: PersonalizationOptions = {}) {
  const personalization = personalizationHandlers(options);
  server.use(...personalization.handlers);
  return personalization.sent;
}

// jsdom neither decodes images nor draws on a canvas.
function stubPictures() {
  class DecodedImage {
    naturalWidth = 5000;
    naturalHeight = 2500;
    decoding = "";
    onload?: () => void;
    onerror?: () => void;
    private source = "";
    get src() {
      return this.source;
    }
    set src(value: string) {
      this.source = value;
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("Image", DecodedImage);
  vi.stubGlobal(
    "URL",
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:wallpaper-source"), revokeObjectURL: vi.fn() }),
  );
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillRect: vi.fn(), drawImage } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
    callback(new Blob(["jpeg"], { type: "image/jpeg" })),
  );
  return drawImage;
}

describe("Settings → 个性化", () => {
  beforeEach(() => setSession(signedIn));
  afterEach(() => {
    setSession();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("chooses when the local screen goes black", async () => {
    const sent = serve();
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    const choices = screen.getByRole("radiogroup", { name: "息屏时间" });
    expect(await within(choices).findByRole("radio", { name: "30 分钟", checked: true })).toBeTruthy();
    expect(screen.getByRole("figure", { name: "3 分钟后播放屏保，33 分钟后黑屏" })).toBeTruthy();

    await user.click(within(choices).getByRole("radio", { name: "10 分钟" }));
    expect(await within(choices).findByRole("radio", { name: "10 分钟", checked: true })).toBeTruthy();
    expect(screen.getByText("13 分钟")).toBeTruthy();
    expect(sent.displays[0]).toEqual({ body: { sleepAfterMinutes: 10 }, csrf: signedIn.csrfToken });

    await user.click(within(choices).getByRole("radio", { name: "从不" }));
    expect(await screen.findByRole("figure", { name: "3 分钟后播放屏保，不黑屏" })).toBeTruthy();
    expect(screen.queryByText("黑屏")).toBeNull();
  });

  it("puts the previous choices back when saving fails", async () => {
    serve({ refuse: true });
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    const sleep = screen.getByRole("radiogroup", { name: "息屏时间" });
    await within(sleep).findByRole("radio", { name: "30 分钟", checked: true });
    await user.click(within(sleep).getByRole("radio", { name: "1 小时" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(within(sleep).getByRole("radio", { name: "30 分钟", checked: true })).toBeTruthy();

    const styles = screen.getByRole("radiogroup", { name: "壁纸样式" });
    await user.click(await within(styles).findByRole("radio", { name: "平铺" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(within(styles).getByRole("radio", { name: "填充", checked: true })).toBeTruthy();
  });

  it("draws the wallpaper in the chosen style for everyone", async () => {
    const sent = serve();
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    expect(await screen.findByText("默认壁纸")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "恢复默认" })).toBeNull();
    const styles = screen.getByRole("radiogroup", { name: "壁纸样式" });
    expect(
      within(styles)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["填充", "适应", "拉伸", "居中", "平铺"]);

    await user.click(within(styles).getByRole("radio", { name: "平铺" }));
    expect(await within(styles).findByRole("radio", { name: "平铺", checked: true })).toBeTruthy();
    expect(screen.getByRole("img", { name: "当前桌面壁纸的预览" }).style.backgroundRepeat).toBe("repeat");
    expect(sent.styles).toEqual([{ style: "tile" }]);
  });

  it("sets a picture from this computer as the wallpaper after showing it on the desktop", async () => {
    const drawImage = stubPictures();
    const sent = serve();
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    await user.click(await screen.findByRole("button", { name: "更换图片…" }));
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(
      within(dialog).getByLabelText("从本机选择图片"),
      new File(["png"], "beach.png", { type: "image/png" }),
    );

    expect(await within(dialog).findByRole("img", { name: "新壁纸在桌面上的预览" })).toBeTruthy();
    expect(within(dialog).getByText(/5000 × 2500 像素，保存时缩小到 3840 × 1920/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "设为壁纸" }));

    expect(await screen.findByText("自定义图片")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "更换壁纸" })).toBeNull();
    expect(screen.getByText("800 × 600 像素")).toBeTruthy();
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 3840, 1920);
    expect(sent.images).toEqual([{ type: "image/jpeg", csrf: signedIn.csrfToken, bytes: "jpeg" }]);
    expect(screen.getByRole("img", { name: "当前桌面壁纸的预览" }).style.backgroundImage).toContain(
      "/api/v1/wallpaper/image?v=0123456789abcdef",
    );
  });

  it("keeps the newest pasted wallpaper preview and saves only that image", async () => {
    const pictures = holdImageDecodes();
    const sent = serve();
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    await user.click(await screen.findByRole("button", { name: "更换图片…" }));
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("older.png"));
    pictures.paste("newer.png");

    await pictures.complete("newer.png");
    const preview = within(dialog).getByRole("img", { name: "新壁纸在桌面上的预览" });
    expect(preview.style.backgroundImage).toContain("blob:newer.png");
    await pictures.complete("older.png");
    expect(preview.style.backgroundImage).toContain("blob:newer.png");
    expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"]]);
    expect(sent.images).toHaveLength(0);

    await user.click(within(dialog).getByRole("button", { name: "设为壁纸" }));
    await screen.findByText("自定义图片");
    expect(pictures.draw).toHaveBeenCalledWith(expect.objectContaining({ src: "blob:newer.png" }), 0, 0, 500, 400);
    expect(sent.images).toEqual([{ type: "image/jpeg", csrf: signedIn.csrfToken, bytes: "jpeg" }]);
    expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"], ["blob:newer.png"]]);
  });

  it("keeps the latest wallpaper opening until it settles even when an older picture opens first", async () => {
    const pictures = holdImageDecodes();
    const sent = serve();
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    await user.click(await screen.findByRole("button", { name: "更换图片…" }));
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("older.png"));
    pictures.paste("newer.png");

    await pictures.complete("older.png");
    expect(within(dialog).getByRole("status").textContent).toContain("正在打开图片");
    expect(within(dialog).queryByRole("button", { name: "设为壁纸" })).toBeNull();
    await pictures.complete("newer.png", false);
    expect(within(dialog).queryByRole("status")).toBeNull();
    expect(within(dialog).getByRole("alert").textContent).toContain("浏览器打不开这张图片");
    expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"], ["blob:newer.png"]]);
    expect(sent.images).toHaveLength(0);
  });

  it.each([
    ["paste", true],
    ["paste", false],
    ["chooser", true],
    ["drop", true],
  ] as const)(
    "keeps a rejected wallpaper selection after the older decode (%s, decoded=%s)",
    async (method, decoded) => {
      const pictures = holdImageDecodes();
      const sent = serve();
      const user = userEvent.setup();
      render(<PersonalizationSection />);
      await user.click(await screen.findByRole("button", { name: "更换图片…" }));
      const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
      await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("older.png"));

      const oversized = pictures.file("oversized.png");
      Object.defineProperty(oversized, "size", { value: 64 * 1024 * 1024 + 1 });
      if (method === "paste") pictures.paste(oversized);
      if (method === "chooser") await user.upload(within(dialog).getByLabelText("从本机选择图片"), oversized);
      if (method === "drop") {
        fireEvent.drop(within(dialog).getByText("把照片拖到这里"), {
          dataTransfer: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] },
        });
      }
      const error = method === "drop" ? "请选择图片文件" : "64 MB 以内";
      expect(within(dialog).getByRole("alert").textContent).toContain(error);
      const openingAfterRejection = within(dialog).queryByRole("status");
      const releasedOnRejection = pictures.revoke.mock.calls.length;
      await pictures.complete("older.png", decoded);
      expect(within(dialog).getByRole("alert").textContent).toContain(error);
      expect(within(dialog).queryByRole("status")).toBeNull();
      expect(within(dialog).queryByRole("img", { name: "新壁纸在桌面上的预览" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "设为壁纸" })).toBeNull();
      expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"]]);
      expect(openingAfterRejection).toBeNull();
      expect(releasedOnRejection).toBe(1);
      expect(sent.images).toHaveLength(0);

      pictures.paste("valid.png");
      await pictures.complete("valid.png");
      expect(within(dialog).queryByRole("alert")).toBeNull();
      await user.click(within(dialog).getByRole("button", { name: "设为壁纸" }));
      await screen.findByText("自定义图片");
      expect(pictures.draw).toHaveBeenCalledWith(expect.objectContaining({ src: "blob:valid.png" }), 0, 0, 500, 400);
      expect(sent.images).toEqual([{ type: "image/jpeg", csrf: signedIn.csrfToken, bytes: "jpeg" }]);
      expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"], ["blob:valid.png"]]);
    },
  );

  it("releases an unopened wallpaper draft on close without touching the next picker", async () => {
    const pictures = holdImageDecodes();
    const sent = serve();
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    const choose = await screen.findByRole("button", { name: "更换图片…" });
    await user.click(choose);
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("closed.png"));

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "更换壁纸" })).toBeNull();
    expect(pictures.revoke.mock.calls).toEqual([["blob:closed.png"]]);
    await user.click(choose);
    const reopened = screen.getByRole("dialog", { name: "更换壁纸" });
    await pictures.complete("closed.png");
    expect(within(reopened).queryByRole("img", { name: "新壁纸在桌面上的预览" })).toBeNull();
    expect(within(reopened).queryByRole("alert")).toBeNull();
    expect(pictures.revoke.mock.calls).toEqual([["blob:closed.png"]]);
    expect(sent.images).toHaveLength(0);
  });

  it("asks before going back to the default wallpaper", async () => {
    const sent = serve({
      wallpaper: { style: "center", image: { version: "0123456789abcdef", width: 800, height: 600 } },
    });
    const user = userEvent.setup();
    render(<PersonalizationSection />);
    await user.click(await screen.findByRole("button", { name: "恢复默认" }));
    const confirm = screen.getByRole("group", { name: "确认恢复默认壁纸" });
    expect(sent.resets).toBe(0);
    await user.click(within(confirm).getByRole("button", { name: "恢复默认" }));
    expect(await screen.findByText("默认壁纸")).toBeTruthy();
    expect(sent.resets).toBe(1);
    expect(
      within(screen.getByRole("radiogroup", { name: "壁纸样式" })).getByRole("radio", { name: "填充", checked: true }),
    ).toBeTruthy();
  });
});

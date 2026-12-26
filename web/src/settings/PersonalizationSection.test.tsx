import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { Session } from "../api.generated";
import { useWallpaperOwner, WallpaperContext, wallpaperBackground } from "../desktop/wallpaper";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { type PersonalizationOptions, personalizationHandlers } from "../test/handlers/settings";
import { stubPictures } from "../test/pictures";
import { apiError, http, server } from "../test/server";
import { PersonalizationSection } from "./PersonalizationSection";

const signedIn = session();
function Panel({ settings = true, auth = signedIn }: { settings?: boolean; auth?: Session }) {
  const owner = useWallpaperOwner(auth.user.id, auth.csrfToken);
  return (
    <WallpaperContext value={owner}>
      <div role="img" aria-label="模拟桌面" style={wallpaperBackground(owner.wallpaper)} />
      {settings && <PersonalizationSection />}
    </WallpaperContext>
  );
}

const desktop = () => screen.getByRole("img", { name: "模拟桌面" });
const stylesGroup = () => within(screen.getByRole("radiogroup", { name: "壁纸样式" }));

// serve answers 个性化 and returns what the page sent.
function serve(options: PersonalizationOptions = {}) {
  const personalization = personalizationHandlers(options);
  server.use(...personalization.handlers);
  return personalization.sent;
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
    render(<Panel />);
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
    render(<Panel />);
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
    render(<Panel />);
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

  it("uses one owner for overlapping reads, then keeps the chosen preview ahead of a held older read", async () => {
    serve();
    const initial = deferred();
    const obsolete = deferred();
    const saving = deferred();
    const external = deferred();
    let reads = 0;
    let writes = 0;
    let previousRead: AbortSignal | undefined;
    server.use(
      http.get("/api/v1/wallpaper", async ({ request, response }) => {
        switch (++reads) {
          case 1:
            await initial.promise;
            return response(200).json({ style: "fill" });
          case 2:
            previousRead = request.signal;
            await obsolete.promise;
            return response(200).json({ style: "center" });
          default:
            await external.promise;
            return response(200).json({ style: "fit" });
        }
      }),
      http.patch("/api/v1/wallpaper", async ({ request, response }) => {
        writes++;
        expect(await request.json()).toEqual({ style: "tile" });
        await saving.promise;
        return response(200).json({ style: "tile" });
      }),
    );
    const panel = render(<Panel settings={false} />);
    try {
      await waitFor(() => expect(reads).toBe(1));
      panel.rerender(<Panel />);
      expect(stylesGroup().getByRole("radio", { name: "填充" })).toBeDisabled();
      initial.resolve();
      await stylesGroup().findByRole("radio", { name: "填充", checked: true });
      expect(reads).toBe(1);

      panel.rerender(<Panel settings={false} />);
      panel.rerender(<Panel />);
      await waitFor(() => expect(previousRead).toBeDefined());
      expect(reads).toBe(2);
      fireEvent.click(stylesGroup().getByRole("radio", { name: "平铺" }));
      await waitFor(() => expect(writes).toBe(1));
      expect(previousRead?.aborted).toBe(true);
      expect(desktop().style.backgroundRepeat).toBe("repeat");
      expect(stylesGroup().getByRole("radio", { name: "平铺", checked: true })).toBeDisabled();

      fireEvent(document, new Event("visibilitychange"));
      fireEvent(document, new Event("visibilitychange"));
      await act(async () => obsolete.resolve());
      expect(reads).toBe(2);
      expect(desktop().style.backgroundRepeat).toBe("repeat");
      saving.resolve();
      await waitFor(() => expect(reads).toBe(3));
      expect(stylesGroup().getByRole("radio", { name: "平铺", checked: true })).toBeEnabled();
      expect(desktop().style.backgroundRepeat).toBe("repeat");
      external.resolve();
      await stylesGroup().findByRole("radio", { name: "适应", checked: true });
      expect(desktop().style.backgroundSize).toBe("contain");
      expect(writes).toBe(1);
    } finally {
      initial.resolve();
      obsolete.resolve();
      saving.resolve();
      external.resolve();
    }
  });

  it("rolls a failed save back to the last accepted wallpaper, not a pre-save read", async () => {
    serve();
    const obsolete = deferred();
    const failing = deferred();
    let reads = 0;
    let writes = 0;
    let previousRead: AbortSignal | undefined;
    server.use(
      http.get("/api/v1/wallpaper", async ({ request, response }) => {
        if (++reads === 1) return response(200).json({ style: "fill" });
        if (reads === 2) {
          previousRead = request.signal;
          await obsolete.promise;
          return response(200).json({ style: "center" });
        }
        return response(200).json({ style: "stretch" });
      }),
      http.patch("/api/v1/wallpaper", async ({ response }) => {
        writes++;
        await failing.promise;
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }),
    );
    render(<Panel />);
    try {
      await stylesGroup().findByRole("radio", { name: "填充", checked: true });
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(previousRead).toBeDefined());
      fireEvent.click(stylesGroup().getByRole("radio", { name: "平铺" }));
      await waitFor(() => expect(writes).toBe(1));
      expect(stylesGroup().getByRole("radio", { name: "平铺", checked: true })).toBeDisabled();
      failing.resolve();
      await screen.findByRole("alert");
      expect(previousRead?.aborted).toBe(true);
      expect(stylesGroup().getByRole("radio", { name: "填充", checked: true })).toBeEnabled();
      await act(async () => obsolete.resolve());
      expect(desktop().style.backgroundSize).toBe("cover");
      expect(reads).toBe(2);
      fireEvent(document, new Event("visibilitychange"));
      await stylesGroup().findByRole("radio", { name: "拉伸", checked: true });
      expect(desktop().style.backgroundSize).toBe("100% 100%");
      expect(writes).toBe(1);
    } finally {
      obsolete.resolve();
      failing.resolve();
    }
  });

  it("a newer visible read owns the desktop even when the older hidden read later returns", async () => {
    serve();
    const obsolete = deferred();
    let reads = 0;
    let oldSignal: AbortSignal | undefined;
    let hidden = true;
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, "hidden")!;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    server.use(
      http.get("/api/v1/wallpaper", async ({ request, response }) => {
        if (++reads === 1) {
          oldSignal = request.signal;
          await obsolete.promise;
          return response(200).json({ style: "fill" });
        }
        return response(200).json({ style: "fit" });
      }),
    );
    render(<Panel />);
    try {
      expect(reads).toBe(0);
      expect(desktop().style.backgroundImage).toBe("none");
      hidden = false;
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(oldSignal).toBeDefined());
      hidden = true;
      fireEvent(document, new Event("visibilitychange"));
      expect(oldSignal?.aborted).toBe(true);
      expect(reads).toBe(1);
      hidden = false;
      fireEvent(document, new Event("visibilitychange"));
      await stylesGroup().findByRole("radio", { name: "适应", checked: true });
      await act(async () => obsolete.resolve());
      expect(desktop().style.backgroundSize).toBe("contain");
      expect(reads).toBe(2);
    } finally {
      obsolete.resolve();
      Object.defineProperty(document, "hidden", hiddenDescriptor);
    }
  });

  it("keeps the default wallpaper while a failed first read is tried again, offline too", async () => {
    serve();
    const second = deferred();
    let reads = 0;
    server.use(
      http.get("/api/v1/wallpaper", async ({ response }) => {
        if (++reads === 1) return HttpResponse.error();
        await second.promise;
        return response(200).json({ style: "fit" });
      }),
    );
    onlineManager.setOnline(false);
    try {
      render(<Panel settings={false} />);
      await waitFor(() => expect(desktop().style.backgroundImage).toMatch(/a-nas-wallpaper/));
      expect(reads).toBe(1);
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(reads).toBe(2));
      // The query tells React of the new read on a timer.
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(desktop().style.backgroundImage).toMatch(/a-nas-wallpaper/);
      await act(async () => second.resolve());
      await waitFor(() => expect(desktop().style.backgroundSize).toBe("contain"));
    } finally {
      second.resolve();
      onlineManager.setOnline(true);
    }
  });

  it("does not submit a prepared wallpaper from the previous session", async () => {
    stubPictures();
    let encoded: BlobCallback | undefined;
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      encoded = callback;
    });
    const sent = serve();
    const user = userEvent.setup();
    const panel = render(<Panel />);
    await user.click(await screen.findByRole("button", { name: "更换图片…" }));
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(
      within(dialog).getByLabelText("从本机选择图片"),
      new File(["fixture"], "synthetic.png", { type: "image/png" }),
    );
    await user.click(await within(dialog).findByRole("button", { name: "设为壁纸" }));
    expect(encoded).toBeDefined();

    const nextSession = session(signedIn.user, { csrfToken: "fixture-second-session" });
    setSession(nextSession);
    // Authentication changes before the new Desktop prop/lease has committed.
    await act(async () => encoded?.(new Blob(["synthetic"], { type: "image/jpeg" })));
    panel.rerender(<Panel auth={nextSession} />);
    await stylesGroup().findByRole("radio", { name: "填充", checked: true });
    expect(sent.images).toHaveLength(0);
    expect(desktop().style.backgroundImage).not.toContain("/api/v1/wallpaper/image");
  });

  it("sets a picture from this computer as the wallpaper after showing it on the desktop", async () => {
    const pictures = stubPictures({ width: 5000, height: 2500 });
    const sent = serve();
    const user = userEvent.setup();
    render(<Panel />);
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
    expect(pictures.draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 3840, 1920);
    expect(sent.images).toEqual([{ type: "image/jpeg", csrf: signedIn.csrfToken, bytes: "jpeg" }]);
    expect(screen.getByRole("img", { name: "当前桌面壁纸的预览" }).style.backgroundImage).toContain(
      "/api/v1/wallpaper/image?v=0123456789abcdef",
    );
  });

  it("keeps the newest pasted wallpaper preview and saves only that image", async () => {
    const pictures = stubPictures({ hold: true });
    const sent = serve();
    const user = userEvent.setup();
    render(<Panel />);
    await user.click(await screen.findByRole("button", { name: "更换图片…" }));
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("older.png"));
    pictures.paste(dialog, "newer.png");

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
    const pictures = stubPictures({ hold: true });
    const sent = serve();
    const user = userEvent.setup();
    render(<Panel />);
    await user.click(await screen.findByRole("button", { name: "更换图片…" }));
    const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
    await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("older.png"));
    pictures.paste(dialog, "newer.png");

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
      const pictures = stubPictures({ hold: true });
      const sent = serve();
      const user = userEvent.setup();
      render(<Panel />);
      await user.click(await screen.findByRole("button", { name: "更换图片…" }));
      const dialog = screen.getByRole("dialog", { name: "更换壁纸" });
      await user.upload(within(dialog).getByLabelText("从本机选择图片"), pictures.file("older.png"));

      const oversized = pictures.file("oversized.png");
      Object.defineProperty(oversized, "size", { value: 64 * 1024 * 1024 + 1 });
      if (method === "paste") pictures.paste(dialog, oversized);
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

      pictures.paste(dialog, "valid.png");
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
    const pictures = stubPictures({ hold: true });
    const sent = serve();
    const user = userEvent.setup();
    render(<Panel />);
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
    render(<Panel />);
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

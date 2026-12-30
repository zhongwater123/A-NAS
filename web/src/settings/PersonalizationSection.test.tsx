import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { useWallpaperOwner, WallpaperContext, wallpaperBackground } from "../desktop/wallpaper";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { type PersonalizationOptions, personalizationHandlers } from "../test/handlers/settings";
import { stubPictures } from "../test/pictures";
import { http, server } from "../test/server";
import { PersonalizationSection } from "./PersonalizationSection";

const signedIn = session();
beforeEach(() => setSession(signedIn));
afterEach(() => {
  setSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Panel() {
  const owner = useWallpaperOwner(signedIn.user.id, signedIn.csrfToken);
  return (
    <WallpaperContext value={owner}>
      <div role="img" aria-label="模拟桌面" style={wallpaperBackground(owner.wallpaper)} />
      <PersonalizationSection />
    </WallpaperContext>
  );
}

// open answers 个性化, shows it and returns what the page sent.
function open(options: PersonalizationOptions = {}) {
  const personalization = personalizationHandlers(options);
  server.use(...personalization.handlers);
  render(<Panel />);
  return personalization.sent;
}

const picture = (name: string) => screen.getByRole("img", { name });
const choices = (name: string) => within(screen.getByRole("radiogroup", { name }));
const chosen = (group: string, name: string) => choices(group).findByRole("radio", { name, checked: true });
// choose picks another choice of a group that has read which one holds now.
async function choose(group: string, name: string) {
  const radio = choices(group).getByRole("radio", { name });
  await waitFor(() => expect(radio).toBeEnabled());
  await userEvent.click(radio);
}

async function openWallpaperDialog() {
  const button = await screen.findByRole("button", { name: "更换图片…" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  return within(screen.getByRole("dialog", { name: "更换壁纸" }));
}

it("chooses when the local screen goes black", async () => {
  const sent = open();
  await chosen("息屏时间", "30 分钟");
  expect(screen.getByRole("figure", { name: "3 分钟后播放屏保，33 分钟后黑屏" })).toBeVisible();
  await choose("息屏时间", "10 分钟");
  await chosen("息屏时间", "10 分钟");
  expect(await screen.findByRole("figure", { name: "3 分钟后播放屏保，13 分钟后黑屏" })).toBeVisible();
  await choose("息屏时间", "从不");
  expect(await screen.findByRole("figure", { name: "3 分钟后播放屏保，不黑屏" })).toBeVisible();
  await waitFor(() =>
    expect(sent.displays).toEqual([
      { body: { sleepAfterMinutes: 10 }, csrf: signedIn.csrfToken },
      { body: { sleepAfterMinutes: 0 }, csrf: signedIn.csrfToken },
    ]),
  );
});

it("draws the wallpaper in the chosen style for everyone", async () => {
  const sent = open();
  // Nothing can be chosen before the style that holds now is known, nor while one is saved.
  const centered = () => choices("壁纸样式").getByRole("radio", { name: "居中" });
  expect(centered()).toBeDisabled();
  await chosen("壁纸样式", "填充");
  expect(screen.getByText("默认壁纸")).toBeVisible();
  const saving = deferred();
  server.use(http.untyped.patch("/api/v1/wallpaper", () => saving.promise));
  await choose("壁纸样式", "平铺");
  expect(centered()).toBeDisabled();
  saving.resolve();
  await chosen("壁纸样式", "平铺");
  await waitFor(() => expect(centered()).toBeEnabled());
  expect(picture("当前桌面壁纸的预览")).toHaveStyle({ backgroundRepeat: "repeat" });
  expect(picture("模拟桌面")).toHaveStyle({ backgroundRepeat: "repeat" });
  expect(sent.styles).toEqual([{ style: "tile" }]);
});

it.each([
  { group: "息屏时间", from: "30 分钟", to: "1 小时" },
  { group: "壁纸样式", from: "填充", to: "平铺" },
])("puts the previous choice of $group back when saving fails", async ({ group, from, to }) => {
  open({ refuse: true });
  await chosen(group, from);
  await choose(group, to);
  expect(await screen.findByRole("alert")).toBeVisible();
  await chosen(group, from);
});

it("says that a read failed, shows the default wallpaper and reads again when the page returns", async () => {
  server.use(
    http.get("/api/v1/wallpaper", () => HttpResponse.error(), { once: true }),
    http.get("/api/v1/local-display", () => HttpResponse.error()),
  );
  render(<Panel />);
  expect(await screen.findByText("网络连接中断，请检查网络后重试")).toBeVisible();
  await waitFor(() => expect(picture("模拟桌面").style.backgroundImage).toMatch(/a-nas-wallpaper/));
  server.use(http.get("/api/v1/wallpaper", ({ response }) => response(200).json({ style: "fit" })));
  fireEvent(document, new Event("visibilitychange"));
  await chosen("壁纸样式", "适应");
  expect(picture("模拟桌面")).toHaveStyle({ backgroundSize: "contain" });
});

it("sets the picture chosen last as the wallpaper, scaled down, after showing it on the desktop", async () => {
  const pictures = stubPictures({ width: 5000, height: 2500, hold: true });
  const sent = open();
  const dialog = await openWallpaperDialog();
  await userEvent.upload(dialog.getByLabelText("从本机选择图片"), pictures.file("older.png"));
  pictures.paste("beach.png");
  await pictures.complete("beach.png");
  await pictures.complete("older.png");
  expect(dialog.getByRole("img", { name: "新壁纸在桌面上的预览" }).style.backgroundImage).toContain("blob:beach.png");
  expect(dialog.getByText(/5000 × 2500 像素，保存时缩小到 3840 × 1920/)).toBeVisible();

  await userEvent.click(dialog.getByRole("button", { name: "设为壁纸" }));
  expect(await screen.findByText("自定义图片")).toBeVisible();
  expect(screen.getByText("800 × 600 像素")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "更换壁纸" })).toBeNull();
  expect(pictures.draw).toHaveBeenCalledWith(expect.objectContaining({ src: "blob:beach.png" }), 0, 0, 3840, 1920);
  expect(sent.images).toEqual([{ type: "image/jpeg", csrf: signedIn.csrfToken, bytes: "jpeg" }]);
  expect(picture("当前桌面壁纸的预览").style.backgroundImage).toContain("/api/v1/wallpaper/image?v=0123456789abcdef");
});

it.each([
  { what: "too large", name: "huge.png", type: "image/png", size: 64 * 1024 * 1024 + 1, says: "64 MB 以内" },
  { what: "not a picture", name: "notes.txt", type: "text/plain", says: "请选择图片文件" },
  { what: "one the browser cannot open", name: "photo.heic", type: "image/heic", says: "浏览器打不开这张图片" },
])("refuses a file that is $what", async ({ name, type, size, says }) => {
  const pictures = stubPictures({ hold: true });
  open();
  const dialog = await openWallpaperDialog();
  const file = new File(["file"], name, { type });
  if (size) Object.defineProperty(file, "size", { value: size });
  fireEvent.drop(dialog.getByText("把照片拖到这里"), { dataTransfer: { files: [file] } });
  if (type === "image/heic") await pictures.complete(name, false);
  expect(await dialog.findByRole("alert")).toHaveTextContent(says);
  expect(dialog.queryByRole("button", { name: "设为壁纸" })).toBeNull();
  pictures.paste("beach.png");
  await pictures.complete("beach.png");
  expect(dialog.queryByRole("alert")).toBeNull();
  expect(dialog.getByRole("button", { name: "设为壁纸" })).toBeEnabled();
});

it("asks before going back to the default wallpaper", async () => {
  const sent = open({
    wallpaper: { style: "center", image: { version: "0123456789abcdef", width: 800, height: 600 } },
  });
  await userEvent.click(await screen.findByRole("button", { name: "恢复默认" }));
  const confirm = within(screen.getByRole("group", { name: "确认恢复默认壁纸" }));
  expect(sent.resets).toBe(0);
  await userEvent.click(confirm.getByRole("button", { name: "恢复默认" }));
  expect(await screen.findByText("默认壁纸")).toBeVisible();
  await chosen("壁纸样式", "填充");
  expect(sent.resets).toBe(1);
});

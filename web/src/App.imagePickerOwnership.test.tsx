import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import App from "./App";
import { track } from "./music/testTracks";
import { entry, filesHandlers, ownSpace } from "./test/handlers/files";
import { musicHandlers } from "./test/handlers/music";
import { personalizationHandlers, settingsHandlers } from "./test/handlers/settings";
import { serveDesktop, session } from "./test/handlers/shell";
import { accountHandlers } from "./test/handlers/users";
import { sizedScrollers } from "./test/layout";
import { stubPictures } from "./test/pictures";
import { server } from "./test/server";

vi.mock("react-easy-crop", () => ({
  default: ({ image }: { image: string }) => <div data-testid="cropper" data-image={image} />,
}));

sizedScrollers();

type Kind = "avatar" | "wallpaper";
const title = (kind: Kind) => (kind === "avatar" ? "更换头像" : "更换壁纸");
const draft = (kind: Kind, picker: HTMLElement) =>
  kind === "avatar"
    ? within(picker).queryByTestId("cropper")?.getAttribute("data-image")
    : within(picker).queryByRole("img", { name: "新壁纸在桌面上的预览" })?.style.backgroundImage;

async function setup(kind: Kind, hold = true) {
  localStorage.clear();
  const pictures = stubPictures({ hold });
  const account = accountHandlers(session.user);
  const wallpaper = personalizationHandlers();
  serveDesktop();
  server.use(
    ...settingsHandlers().handlers,
    ...account.handlers,
    ...wallpaper.handlers,
    ...filesHandlers({ spaces: [ownSpace], entries: [entry("sample.jpg", { spaceId: ownSpace.id })] }),
    ...musicHandlers({ tracks: [track("file:song", { title: "合成音乐" })] }),
  );
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const user = userEvent.setup();
  const mounted = render(<App />);
  const desktop = await screen.findByRole("region", { name: "桌面应用" });
  await user.click(within(desktop).getByRole("button", { name: "打开音乐" }));
  const music = await screen.findByRole("dialog", { name: "音乐" });
  await within(music).findByText("合成音乐");
  await user.click(within(desktop).getByRole("button", { name: "打开设置" }));
  const settings = await screen.findByRole("dialog", { name: "设置" });
  const sections = await within(settings).findByRole("navigation", { name: "设置分区" });
  await user.click(within(sections).getByRole("button", { name: kind === "avatar" ? "我的账号" : "个性化" }));
  const opener = await within(settings).findByRole("button", { name: kind === "avatar" ? "更换头像" : "更换图片…" });
  await user.click(opener);
  const picker = within(settings).getByRole("dialog", { name: title(kind) });
  const shelf = () => within(screen.getByRole("navigation", { name: "已打开窗口" }));
  const sibling = async (hidden = false) => {
    if (hidden) await user.click(within(settings).getByRole("button", { name: "最小化设置" }));
    else await user.click(shelf().getByRole("button", { name: "切换到音乐" }));
    const side = within(music).getByRole("navigation", { name: "音乐导航" });
    const field = within(side).getByRole("searchbox");
    await user.click(field);
    expect(field).toHaveFocus();
    return field;
  };
  const restore = async (hidden = false) => {
    await user.click(shelf().getByRole("button", { name: hidden ? "恢复设置" : "切换到设置" }));
    expect(settings.hidden).toBe(false);
  };
  const noWrites = () => {
    expect(account.sent.avatars).toHaveLength(0);
    expect(wallpaper.sent.images).toHaveLength(0);
    expect(wallpaper.sent.styles).toHaveLength(0);
  };
  const cleanup = () => {
    mounted.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  };
  return { pictures, user, settings, picker, opener, sibling, restore, noWrites, cleanup };
}

it.each(["avatar", "wallpaper"] as const)("sibling Escape does not discard the open %s draft", async (kind) => {
  const fx = await setup(kind);
  try {
    await fx.user.upload(within(fx.picker).getByLabelText("从本机选择图片"), fx.pictures.file("original.png"));
    await fx.pictures.complete("original.png");
    expect(draft(kind, fx.picker)).toContain("blob:original.png");
    const target = await fx.sibling();
    fireEvent.keyDown(target, { key: "Escape" });
    expect(fx.picker.isConnected).toBe(true);
    expect(fx.pictures.revoke).not.toHaveBeenCalled();
    fx.noWrites();
    if (!fx.picker.isConnected) return;
    await fx.restore();
    expect(draft(kind, fx.picker)).toContain("blob:original.png");
    const close = within(fx.picker).getByRole("button", { name: "关闭" });
    close.focus();
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    expect(fx.picker.isConnected).toBe(true);
    if (!fx.picker.isConnected) return;
    fireEvent.keyDown(close, { key: "Escape" });
    expect(fx.picker.isConnected).toBe(false);
    await waitFor(() => expect(fx.opener).toHaveFocus());
    expect(fx.pictures.revoke.mock.calls).toEqual([["blob:original.png"]]);
    fx.noWrites();
  } finally {
    fx.cleanup();
  }
});

it.each([
  ["avatar", false],
  ["avatar", true],
  ["wallpaper", false],
  ["wallpaper", true],
] as const)("sibling paste does not replace an opening %s draft (minimized=%s)", async (kind, hidden) => {
  const fx = await setup(kind);
  try {
    await fx.user.upload(within(fx.picker).getByLabelText("从本机选择图片"), fx.pictures.file("older.png"));
    expect(within(fx.picker).getByText("正在打开图片…")).toBeTruthy();
    const target = await fx.sibling(hidden);
    const accepted = fireEvent.paste(target, { clipboardData: { files: [fx.pictures.file("sibling.png")] } });
    expect(accepted).toBe(true);
    expect(fx.pictures.revoke).not.toHaveBeenCalled();
    // Completing the originally selected decode must still own the draft.
    await fx.pictures.complete("older.png");
    expect(target).toHaveFocus();
    await fx.restore(hidden);
    expect(draft(kind, fx.picker)).toContain("blob:older.png");
    if (!accepted) {
      await fx.pictures.complete("sibling.png");
      expect(draft(kind, fx.picker)).toContain("blob:older.png");
    }
    fx.noWrites();
    if (!fx.picker.isConnected) return;
    await fx.user.click(within(fx.picker).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(fx.opener).toHaveFocus());
  } finally {
    fx.cleanup();
  }
});

it.each(["avatar", "wallpaper"] as const)(
  "owned %s clipboard paste and direct drop still select ordinary pictures",
  async (kind) => {
    const fx = await setup(kind);
    try {
      const choose = within(fx.picker).getByRole("button", { name: "选择图片…" });
      choose.focus();
      expect(choose).toHaveFocus();
      const accepted = fireEvent.paste(choose, { clipboardData: { files: [fx.pictures.file("local.png")] } });
      expect(accepted).toBe(false);
      await fx.pictures.complete("local.png");
      expect(draft(kind, fx.picker)).toContain("blob:local.png");
      await fx.user.click(within(fx.picker).getByRole("button", { name: "重新选择图片" }));
      fireEvent.drop(within(fx.picker).getByText("把照片拖到这里"), {
        dataTransfer: { files: [fx.pictures.file("dropped.png")] },
      });
      await fx.pictures.complete("dropped.png");
      expect(draft(kind, fx.picker)).toContain("blob:dropped.png");
      fx.noWrites();
    } finally {
      fx.cleanup();
    }
  },
);

it.each(["avatar", "wallpaper"] as const)(
  "an IME Escape stays inside an active %s picker; ordinary Escape closes",
  async (kind) => {
    const fx = await setup(kind);
    try {
      const tab = within(fx.picker).getByRole("tab", { name: "本机图片" });
      tab.focus();
      expect(tab).toHaveFocus();
      fireEvent.keyDown(tab, { key: "Escape", isComposing: true });
      expect(fx.picker.isConnected).toBe(true);
      if (!fx.picker.isConnected) return;
      fireEvent.keyDown(tab, { key: "Escape", keyCode: 229 });
      expect(fx.picker.isConnected).toBe(true);
      if (!fx.picker.isConnected) return;
      fireEvent.keyDown(tab, { key: "Escape" });
      expect(fx.picker.isConnected).toBe(false);
      await waitFor(() => expect(fx.opener).toHaveFocus());
      fx.noWrites();
    } finally {
      fx.cleanup();
    }
  },
);

it.each([
  ["avatar", false],
  ["wallpaper", false],
  ["avatar", true],
  ["wallpaper", true],
] as const)("owned %s keyboard Escape works after selection stage change (reselect=%s)", async (kind, reselect) => {
  const fx = await setup(kind);
  try {
    const choose = within(fx.picker).getByRole("button", { name: "选择图片…" });
    choose.focus();
    expect(choose).toHaveFocus();
    fireEvent.paste(choose, { clipboardData: { files: [fx.pictures.file("stage.png")] } });
    // The user may move focus within the same source while decoding. The
    // accepted result replaces that control as well as the original picker.
    const tab = within(fx.picker).getByRole("tab", { name: "本机图片" });
    await fx.user.click(tab);
    expect(tab).toHaveFocus();
    await fx.pictures.complete("stage.png");
    expect(draft(kind, fx.picker)).toContain("blob:stage.png");
    if (reselect) {
      await fx.user.click(within(fx.picker).getByRole("button", { name: "重新选择图片" }));
      expect(within(fx.picker).getByRole("tab", { name: "本机图片" })).toBeVisible();
    }
    expect(fx.picker.contains(document.activeElement)).toBe(true);
    await fx.user.keyboard("{Escape}");
    expect(fx.picker.isConnected).toBe(false);
    await waitFor(() => expect(fx.opener).toHaveFocus());
    fx.noWrites();
  } finally {
    fx.cleanup();
  }
});

it.each(["avatar", "wallpaper"] as const)(
  "owned %s NAS preview and reselect keep ordinary keyboard Escape",
  async (kind) => {
    const fx = await setup(kind, false);
    try {
      const chooseNAS = async (picker: HTMLElement) => {
        await fx.user.click(within(picker).getByRole("tab", { name: "NAS 文件" }));
        await fx.user.click(await within(picker).findByRole("button", { name: "选择 sample.jpg" }));
        return within(picker).findByRole("button", { name: "重新选择图片" });
      };
      await chooseNAS(fx.picker);
      expect(fx.picker.contains(document.activeElement)).toBe(true);
      await fx.user.keyboard("{Escape}");
      expect(fx.picker).not.toBeInTheDocument();
      await waitFor(() => expect(fx.opener).toHaveFocus());

      await fx.user.click(fx.opener);
      const second = within(fx.settings).getByRole("dialog", { name: title(kind) });
      await fx.user.click(await chooseNAS(second));
      expect(within(second).getByRole("tab", { name: "NAS 文件" })).toBeVisible();
      expect(second.contains(document.activeElement)).toBe(true);
      await fx.user.keyboard("{Escape}");
      expect(second).not.toBeInTheDocument();
      await waitFor(() => expect(fx.opener).toHaveFocus());
      fx.noWrites();
    } finally {
      fx.cleanup();
    }
  },
);

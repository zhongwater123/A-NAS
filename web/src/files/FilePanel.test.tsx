import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { coarsePointer, installTouchInput } from "../lib/touch";
import { deferred } from "../test/deferred";
import { entry, folder, ownSpace, sharedSpace, space, volume } from "../test/handlers/files";
import { http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { othersSpace } from "./model";
import {
  acceptWrites,
  button,
  details,
  inside,
  list,
  lost,
  names,
  openFiles,
  row,
  search,
  selected,
  setupFilePanel,
  spaceInTree,
  unavailable,
  unavailableText,
} from "./testFilePanel";

// Browsing, selecting and arranging. Previews, writes and pasting have files of their own.

// Uploads go through tus-js-client; the test answers its requests itself.
const tus = vi.hoisted(() => {
  class FakeUpload {
    url = null;
    constructor(
      readonly file: File,
      readonly options: Record<string, any>,
    ) {
      uploads.push(this);
    }
    start() {}
    abort() {
      return Promise.resolve();
    }
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

setupFilePanel();

const [a, b, c, d] = ["A.txt", "B.txt", "C.txt", "D.txt"].map((name) => entry(name));
const child = folder("子目录");
const shared = { spaceId: sharedSpace.id, spaceKind: sharedSpace.kind };
const path = () => within(screen.getByRole("navigation", { name: "当前路径" }));
const tree = () => within(screen.getByRole("complementary", { name: "目录树" }));
const menu = () => within(screen.getByRole("menu", { name: "文件操作" }));
const noMenu = () => waitFor(() => expect(screen.queryByRole("menu", { name: "文件操作" })).toBeNull());
const viewer = () => screen.queryByRole("dialog", { name: /^预览/ });
const isOff = (item: HTMLElement) => item.getAttribute("aria-disabled") === "true";
// jsdom has no layout; at gives an element a place.
const at = (element: HTMLElement, y: number, height: number) => {
  element.getBoundingClientRect = () => new DOMRect(0, y, 500, height);
};

describe("reading", () => {
  it.each([
    { spaces: [sharedSpace], shown: a.name },
    { spaces: [], shown: "还没有可用空间" },
  ])("tells spaces that are being read, or could not be, from what there is: $shown", async ({ spaces, shown }) => {
    const first = deferred<Response>();
    let answer: Promise<Response> | undefined = first.promise;
    const { user } = openFiles([a], { spaces, onSpaces: () => answer });
    expect(screen.getByText("正在读取空间…")).toBeVisible();
    first.resolve(lost());
    expect(await screen.findByText("网络连接中断，请检查网络后重试")).toBeVisible();
    expect(screen.queryByText("还没有可用空间")).toBeNull();
    answer = undefined;
    await user.click(button("重试读取空间"));
    expect(await screen.findByText(shown)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why a folder could not be read, not that it is empty, and reads it again", async () => {
    const { user, nas } = openFiles([child, inside(child, a.name)]);
    await row(child.name);
    nas.answer = unavailable;
    await user.dblClick(await row(child.name));
    expect(await screen.findByText(unavailableText)).toBeVisible();
    expect(names()).toEqual([]);
    expect(screen.queryByText("这个文件夹是空的")).toBeNull();
    nas.answer = undefined;
    await user.click(button("重试读取目录"));
    await row(a.name);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("moving around", () => {
  it("goes into folders and back by the list, the path, the tree and the list of spaces", async () => {
    const trip = folder("旅行", { parentId: child.id });
    const { user } = openFiles([child, trip, inside(trip, a.name), entry("我的.txt", { spaceId: ownSpace.id })]);
    const shows = (...shown: string[]) => waitFor(() => expect(names()).toEqual(shown));
    await user.dblClick(await row(child.name));
    await shows(trip.name);
    await user.dblClick(await row(trip.name));
    await shows(a.name);
    await user.click(await row(a.name));
    expect(details().getByText(trip.name)).toBeVisible();
    await user.click(path().getByRole("button", { name: child.name }));
    await shows(trip.name);
    await user.click(await row(trip.name));
    await user.keyboard("{Enter}");
    await shows(a.name);
    await user.click(tree().getByRole("button", { name: child.name }));
    await shows(trip.name);
    await user.click(button("向上一级"));
    await shows(child.name);
    await user.dblClick(await row(child.name));
    await shows(trip.name);
    await user.click(tree().getByRole("button", { name: "根目录" }));
    await shows(child.name);
    expect(button("向上一级")).toBeDisabled();
    await user.selectOptions(screen.getByLabelText("空间"), ownSpace.id);
    await shows("图库", "音乐", "影视", "我的.txt");
    await user.click(spaceInTree("共享空间 共享"));
    await shows(child.name);
    await user.click(path().getByRole("button", { name: "共享空间" }));
    await user.click(spaceInTree("共享空间 共享"));
    expect(tree().queryByRole("button", { name: "根目录" })).toBeNull();
    await user.click(spaceInTree("共享空间 共享"));
    expect(tree().getByRole("button", { name: "根目录" })).toBeVisible();
  });

  it.each([
    { name: "图库", opens: "onOpenPhotos" },
    { name: "音乐", opens: "onOpenMusic" },
    { name: "影视", opens: "onOpenMedia" },
  ] as const)("opens the window of $name from the personal space and from the tree", async ({ name, opens }) => {
    const { user, windows } = openFiles([], { spaces: [ownSpace] });
    await user.dblClick(await row(name));
    expect(windows[opens]).toHaveBeenCalledTimes(1);
    await user.click(tree().getByRole("button", { name: new RegExp(name) }));
    expect(windows[opens]).toHaveBeenCalledTimes(2);
  });

  it("finds by name or type in the open folder, and leaves what it hides out of every command", async () => {
    const { user } = openFiles([a, b, child, inside(child, "里面.txt")]);
    await user.click(await row(a.name));
    await user.type(search(), "b.T");
    expect(names()).toEqual([b.name]);
    expect(screen.getByText("已筛选 1/3 项")).toBeVisible();
    for (const name of ["删除", "重命名", "下载", "复制"]) expect(button(name)).toBeDisabled();
    expect(details().getByText("选择一个项目")).toBeVisible();

    await user.type(search(), "没有");
    expect(screen.getByText("没有匹配的项目")).toBeVisible();
    await user.click(button("清除搜索"));
    expect(names()).toEqual([child.name, a.name, b.name]);
    expect(selected()).toEqual([a.name]);
    expect(button("删除")).toBeEnabled();

    await user.type(search(), "文件夹");
    expect(names()).toEqual([child.name]);
    await user.dblClick(await row(child.name));
    await row("里面.txt");
    expect(search()).toHaveValue("");
  });

  it("keeps the keys in the list when a refresh or an opened folder takes the row in focus away", async () => {
    const { user } = openFiles([child, inside(child, a.name)]);
    const first = await row(child.name);
    await user.click(first);
    expect(first).toHaveFocus();
    fireEvent.click(button("刷新文件列表"));
    await waitFor(() => expect(first).not.toBeInTheDocument());
    expect(list()).toHaveFocus();
    await user.dblClick(await row(child.name));
    await row(a.name);
    expect(list()).toHaveFocus();
    await user.keyboard("{Control>}a{/Control}");
    expect(selected()).toEqual([a.name]);
  });
});

describe("a place another window asks for", () => {
  const target = { ...shared, folders: [{ id: child.id, name: child.name }] };

  it.each([
    { over: "a removal that is not confirmed", keys: "{Delete}" },
    { over: "a preview", keys: "{Enter}" },
  ])("opens once, over $over", async ({ keys }) => {
    const { user, windows, show } = openFiles([a, child, inside(child, b.name)]);
    const open = () => screen.queryByRole("alertdialog") ?? viewer();
    await user.click(await row(a.name));
    await user.keyboard(keys);
    expect(open()).toBeVisible();
    show(target);
    await row(b.name);
    expect(open()).toBeNull();
    expect(names()).toEqual([b.name]);
    expect(path().getByRole("button", { name: child.name })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(list()).toHaveFocus());
    expect(windows.onIntentHandled).toHaveBeenCalledExactlyOnceWith(target);
    await user.click(button("向上一级"));
    await row(a.name);
    expect(open()).toBeNull();
  });

  it("is read again when it is open already, and keeps a preview while its file is there", async () => {
    const { user, nas, show } = openFiles([a, b]);
    render(<button type="button">传输中心</button>);
    await user.dblClick(await row(a.name));
    await user.click(button("传输中心"));
    nas.entries.push(c);
    show({ ...shared, folders: [] });
    await row(c.name);
    expect(viewer()).toHaveAccessibleName("预览 A.txt");
    nas.entries.shift();
    show({ ...shared, folders: [] });
    await waitFor(() => expect(names()).toEqual([b.name, c.name]));
    expect(viewer()).toBeNull();
    // The list takes the keys back only when no other window has them.
    expect(button("传输中心")).toHaveFocus();
  });

  it("waits for a space that is not known yet, without showing another in its place", async () => {
    const spaces = [sharedSpace];
    const receipt = space("space:receipt");
    const { user, nas } = openFiles([a, entry("核对.txt", { spaceId: receipt.id })], {
      spaces,
      intent: { ...shared, spaceId: receipt.id, folders: [], receiptTarget: true },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法核对目标空间。");
    expect(nas.reads).toEqual([]);
    spaces.push(receipt);
    await user.click(button("重试读取空间"));
    await row("核对.txt");
    expect(names()).toEqual(["核对.txt"]);
  });

  it("can be left for a space there is when its own is gone", async () => {
    const { user } = openFiles([a], {
      intent: { ...target, spaceId: "space:gone", receiptTarget: true },
    });
    await screen.findByRole("alert");
    await user.click(button("核对目标空间"));
    await row(a.name);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes nothing new until its folder was read", async () => {
    const files = openFiles([child, inside(child, a.name)], { intent: { ...target, receiptTarget: true } });
    const { user, nas } = files;
    nas.answer = unavailable;
    expect(await screen.findByRole("alert")).toHaveTextContent(`暂时无法核对目标文件夹：${unavailableText}`);
    for (const name of ["新建", "新建文件夹", "上传到当前目录"]) expect(button(name)).toBeDisabled();
    fireEvent.contextMenu(list());
    expect(isOff(menu().getByRole("menuitem", { name: "新建文件夹" }))).toBe(true);
    await user.keyboard("{Escape}");
    nas.answer = undefined;
    await user.click(button("重试读取目录"));
    await row(a.name);
    for (const name of ["新建", "新建文件夹", "上传到当前目录"]) expect(button(name)).toBeEnabled();
  });
});

describe("what is shown", () => {
  it("names each item's type, date and size, and counts the folder and the data volume", async () => {
    const own = { spaceId: ownSpace.id, modifiedAt: "2025-03-04T05:06:00Z" };
    const volumes = [volume({ capacityBytes: 480 * 1024 ** 3, availableBytes: 278 * 1024 ** 3 })];
    const { user } = openFiles([folder("家庭", own), entry("报告.docx", { ...own, sizeBytes: 2048 })], {
      spaces: [ownSpace],
      volumes,
    });
    const cells = async (name: string) =>
      within(await row(name))
        .getAllByRole("cell")
        .map((cell) => cell.textContent);
    const date = expect.stringMatching(/^2025\/03\/04 \d\d:06$/);
    expect(await cells("家庭")).toEqual(["家庭文件夹", date, "文件夹", "—"]);
    expect(await cells("报告.docx")).toEqual(["报告.docx双击下载", date, "文档", "2.0 KiB"]);
    expect(await cells("图库")).toEqual(["图库快捷方式在相册中打开", "—", "快捷方式", "—"]);
    expect(screen.getByText("3 个快捷方式，1 个文件夹，1 个文件")).toBeVisible();
    expect(screen.getByText("文件共 2.0 KiB")).toBeVisible();
    const volumeValues = () =>
      Array.from(screen.getByText("已用空间").parentElement!.querySelectorAll("strong"), (value) => value.textContent);
    expect(await screen.findByRole("progressbar", { name: "数据卷已使用 42%" })).toBeVisible();
    expect(volumeValues()).toEqual(["202 GiB", "480 GiB"]);

    const terms = () =>
      details()
        .getAllByRole("term")
        .map((term) => `${term.textContent}：${term.nextSibling?.textContent}`);
    const modified = expect.stringMatching(/^修改时间：2025\/03\/04 /);
    await user.click(await row("家庭"));
    expect(terms()).toEqual(["所在位置：个人空间", modified]);
    await user.click(await row("报告.docx"));
    expect(terms()).toEqual(["大小：2.0 KiB", "所在位置：个人空间", modified]);
    expect(details().getByText("需要文档转换服务")).toBeVisible();
    await user.click(await row("图库"));
    expect(terms()).toEqual(["打开方式：在相册中打开", "所在位置：个人空间"]);

    // A refresh reads the volume too, whose usage may be unknown.
    volumes[0] = volume({ capacityBytes: 500_107_862_016 });
    await user.click(button("刷新文件列表"));
    expect(await screen.findByRole("progressbar", { name: "数据卷使用情况暂不可用" })).toBeVisible();
    expect(volumeValues()).toEqual(["—", "466 GiB"]);
  });

  it("has thumbnails of pictures and videos, a new one for each version, and the icon where one fails", async () => {
    const { nas } = openFiles([entry("a.jpg"), entry("b.HEIC"), entry("c.mp4"), entry("d.bin")]);
    const picture = async (name: string) => (await row(name)).querySelector("img");
    const version = encodeURIComponent("2026-10-08T10:00:00Z:12");
    expect(await picture("a.jpg")).toHaveAttribute("src", "/api/v1/files/file%3Aa.jpg/content?disposition=inline");
    const thumbnail = (name: string) => `/api/v1/files/file%3A${name}/preview?size=thumbnail&v=`;
    expect(await picture("b.HEIC")).toHaveAttribute("src", thumbnail("b.HEIC") + version);
    expect(await picture("c.mp4")).toHaveAttribute("src", thumbnail("c.mp4") + version);
    expect(await picture("d.bin")).toBeNull();
    fireEvent.error((await picture("c.mp4"))!);
    expect(await picture("c.mp4")).not.toBeVisible();
    nas.entries[2] = entry("c.mp4", { sizeBytes: 13 });
    fireEvent.click(button("刷新文件列表"));
    const next = thumbnail("c.mp4") + encodeURIComponent("2026-10-08T10:00:00Z:13");
    await waitFor(async () => expect(await picture("c.mp4")).toHaveAttribute("src", next));
    expect(await picture("c.mp4")).toBeVisible();
  });

  it("opens, selects and takes the keys in the icon view too", async () => {
    const { user } = openFiles([a, b, child, inside(child, c.name)]);
    await row(a.name);
    await user.click(button("查看"));
    await user.click(screen.getByRole("menuitem", { name: "图标视图" }));
    const card = (name: RegExp) => screen.findByRole("option", { name });
    await user.click(await card(/^A/));
    await user.keyboard("{F2}");
    expect(screen.getByRole("form", { name: "重命名 A.txt" })).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(await card(/^子目录/));
    await user.keyboard("{Control>}");
    await user.click(await card(/^A/));
    expect(selected()).toEqual([child.name, a.name]);
    await user.click(await card(/^A/));
    // Enter opens what is selected, not the card in focus.
    await user.keyboard("{/Control}{Enter}");
    await user.dblClick(await card(/^C/));
    expect(viewer()).toHaveAccessibleName("预览 C.txt");
  });
});

describe("the selection", () => {
  it("grows and shrinks with Ctrl and Shift, from the item clicked last", async () => {
    const { user } = openFiles([a, b, c, d]);
    await user.click(await row(a.name));
    await user.keyboard("{Meta>}");
    await user.click(await row(b.name));
    expect(selected()).toEqual([a.name, b.name]);
    await user.click(await row(b.name));
    await user.keyboard("{/Meta}");
    expect(selected()).toEqual([a.name]);
    expect(details().getByRole("heading", { name: a.name })).toBeVisible();
    await user.keyboard("{Shift>}");
    await user.click(await row(d.name));
    await user.keyboard("{/Shift}");
    expect(selected()).toEqual([b.name, c.name, d.name]);
    expect(details().getByText("已选择 3 个项目")).toBeVisible();
    await user.click(await row(c.name));
    expect(selected()).toEqual([c.name]);
  });

  it("takes what the box touches", async () => {
    openFiles([a, b, c]);
    await row(c.name);
    at(list(), 0, 500);
    for (const [index, { name }] of [a, b, c].entries()) at(await row(name), 40 + index * 50, 48);
    fireEvent.pointerDown(list(), { button: 0, clientX: 480, clientY: 25 });
    fireEvent.pointerMove(window, { clientX: 10, clientY: 120 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 120 });
    expect(selected()).toEqual([a.name, b.name]);
  });

  it("follows the keys, which act on it as the toolbar does", async () => {
    const own = [a, b, c].map((file) => ({ ...file, spaceId: ownSpace.id }));
    const files = openFiles(own, { spaces: [ownSpace] });
    const sent = acceptWrites(files);
    const { user } = files;
    await user.click(await row(a.name));
    // The focus moves on without the selection, and Enter opens what has it.
    await user.keyboard("{ArrowDown}{Enter}");
    expect(viewer()).toHaveAccessibleName("预览 B.txt");
    await user.keyboard("{Escape}");
    expect(await row(b.name)).toHaveFocus();
    expect(selected()).toEqual([a.name]);
    await user.keyboard("{End}");
    expect(await row(c.name)).toHaveFocus();
    await user.keyboard("{ArrowUp}{Home}");
    // Tab leaves the list and comes back to the row it left.
    await user.tab({ shift: true });
    await user.tab();
    expect(await row("图库")).toHaveFocus();

    // The shortcuts are not files, so they do not stand in the way of a command on all of them.
    await user.keyboard("{Control>}a{/Control}");
    expect(selected()).toEqual([a.name, b.name, c.name]);
    await user.keyboard("{Meta>}{Backspace}{/Meta}");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("选中的 3 个项目将移到回收站，可在 30 天内恢复。");
    await user.click(button("取消"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.keyboard("{Escape}");
    expect(selected()).toEqual([]);

    await user.click(await row(c.name));
    await user.keyboard("{Control>}x{/Control}");
    expect(screen.getByText("已剪切“C.txt”")).toBeVisible();
    await user.keyboard("{Control>}c{/Control}");
    expect(screen.getByText("已复制“C.txt”")).toBeVisible();
    await user.keyboard("{Escape}{Control>}v{/Control}");
    await row("C - 副本.txt");
    expect(sent).toHaveLength(1);
  });

  it("shows the history of the file it is asked for", async () => {
    const asked: string[] = [];
    const { user } = openFiles([a, b]);
    server.use(
      http.get("/api/v1/files/{fileId}/versions", ({ params: { fileId }, response }) => {
        asked.push(fileId);
        return response(200).json({ path: "", name: fileId, kind: "file", inSpace: true, versions: [] });
      }),
    );
    await user.click(await row(a.name));
    await user.click(details().getByRole("button", { name: "历史版本" }));
    await screen.findByRole("dialog", { name: "历史版本" });
    await waitFor(() => expect(asked).toEqual([a.id]));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.contextMenu(await row(b.name));
    await user.click(menu().getByRole("menuitem", { name: "历史版本" }));
    await waitFor(() => expect(asked).toEqual([a.id, b.id]));
  });
});

describe("the menu", () => {
  const writes = ["分享给成员", "剪切Ctrl+X", "复制Ctrl+C", "重命名"];
  it.each<{ of: string; select: string[]; on?: string; items: string[]; off?: string[] }>([
    { of: "a text file", select: [], on: a.name, items: ["预览", "下载", ...writes, "历史版本", "移到回收站"] },
    { of: "another file", select: [], on: "Z.zip", items: ["下载", ...writes, "历史版本", "移到回收站"] },
    {
      of: "a folder",
      select: [a.name],
      on: child.name,
      items: ["打开", "打包下载ZIP", ...writes, "置顶文件夹", "移到回收站"],
    },
    {
      of: "one of two selected files",
      select: [a.name, "Z.zip"],
      on: a.name,
      items: ["预览", "打包下载 2 项ZIP", ...writes, "移到回收站"],
      off: ["重命名"],
    },
    { of: "the space around them", select: [a.name], items: ["新建文件夹", "粘贴Ctrl+V", "刷新"], off: ["粘贴Ctrl+V"] },
  ])("offers what can be done with $of", async ({ select, on, items, off = [] }) => {
    const { user } = openFiles([a, b, child, entry("Z.zip")]);
    await row(a.name);
    await user.keyboard("{Control>}");
    for (const name of select) await user.click(await row(name));
    await user.keyboard("{/Control}");
    fireEvent.contextMenu(on ? await row(on) : list());
    const shown = menu().getAllByRole("menuitem");
    expect(shown.map((item) => item.textContent)).toEqual(items);
    expect(shown.filter(isOff).map((item) => item.textContent)).toEqual(off);
    expect(selected()).toEqual(on && !select.includes(on) ? [on] : select);
  });

  it("does what the toolbar does", async () => {
    server.use(http.get("/api/v1/shares/members", ({ response }) => response(200).json({ items: [] })));
    const files = openFiles([a, child]);
    acceptWrites(files);
    const { user, nas } = files;
    const choose = async (name: RegExp, on?: string) => {
      fireEvent.contextMenu(on ? await row(on) : list());
      await user.click(menu().getByRole("menuitem", { name }));
      await noMenu();
    };
    await choose(/剪切/, a.name);
    expect(screen.getByText("已剪切“A.txt”")).toBeVisible();
    await choose(/复制/, a.name);
    await choose(/粘贴/);
    await row("A - 副本.txt");
    nas.entries.push(b);
    await choose(/刷新/);
    await row(b.name);
    await choose(/置顶文件夹/, child.name);
    expect(screen.getByLabelText("已置顶")).toBeVisible();
    await choose(/重命名/, a.name);
    expect(screen.getByRole("form", { name: "重命名 A.txt" })).toBeVisible();
    await user.keyboard("{Escape}");
    await choose(/移到回收站/, a.name);
    expect(screen.getByRole("alertdialog")).toHaveTextContent("“A.txt”将移到回收站");
    await user.keyboard("{Escape}");
    await choose(/新建文件夹/);
    expect(screen.getByRole("form", { name: "新建文件夹" })).toBeVisible();
    await choose(/分享给成员/, a.name);
    expect(await screen.findByRole("dialog", { name: "分享给成员" })).toBeVisible();
  });

  it("opens on the row in focus with the keyboard and gives the focus back, as Tab does", async () => {
    const { user } = openFiles([a, b]);
    await user.click(await row(a.name));
    for (const [open, leave] of [
      ["{Shift>}{F10}{/Shift}", "{Escape}"],
      ["{ContextMenu}", "{Tab}"],
    ]) {
      await user.keyboard(`{ArrowDown}${open}`);
      expect(menu().getByRole("menuitem", { name: "预览" })).toHaveFocus();
      expect(selected()).toEqual([b.name]);
      if (leave === "{Tab}") fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      else await user.keyboard(leave);
      await noMenu();
      expect(await row(b.name)).toHaveFocus();
    }
  });

  it("opens at the pointer, and goes with its window when that is minimized", async () => {
    openFiles([a]);
    const target = await row(a.name);
    fireEvent.contextMenu(target, { clientX: 120, clientY: 160 });
    // The menu is placed against an empty element at that point.
    const point = document.querySelector('span[aria-hidden="true"][data-state="open"]');
    expect(point).toHaveStyle({ left: "120px", top: "160px" });
    await act(async () => {
      target.closest<HTMLElement>("[data-window-id]")!.hidden = true;
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});

it("names every command where a narrow window hides its text, and offers those that can work", async () => {
  const { user } = openFiles([child, inside(child, a.name)]);
  await user.dblClick(await row(child.name));
  await user.click(await row(a.name));
  await user.click(button("复制"));
  // One file selected, one copied, inside a folder: nothing is left to wait for.
  const bars = [button("刷新文件列表").parentElement!, screen.getByLabelText("文件命令")];
  const buttons = bars.flatMap((bar) => within(bar).getAllByRole("button"));
  expect(buttons.filter((item) => item.hasAttribute("disabled"))).toEqual([]);
  expect(buttons.map((item) => item.getAttribute("aria-label")).join(" ")).toBe(
    "向上一级 刷新文件列表 新建 分享 剪切 复制 粘贴 下载 重命名 删除 切换排序方向 查看",
  );
  expect(buttons.filter((item) => !item.title)).toEqual([]);
});

describe("the order", () => {
  it("is chosen by column, direction or hand, with pinned folders first, and is there the next time", async () => {
    const [first, second, last] = [folder("甲"), folder("乙"), entry("C.bin", { sizeBytes: 99 })];
    const { user, unmount } = openFiles([first, second, last, d]);
    const sortBy = () => screen.getByRole("combobox", { name: "排序方式" });
    await user.click(await row("乙"));
    await user.click(button("置顶文件夹"));
    expect(names()).toEqual(["乙", "甲", "C.bin", "D.txt"]);
    expect(within(await row("乙")).getByLabelText("已置顶")).toBeVisible();
    await user.click(button("切换排序方向"));
    expect(names()).toEqual(["乙", "甲", "D.txt", "C.bin"]);
    await user.click(button("切换排序方向"));
    expect(names()).toEqual(["乙", "甲", "C.bin", "D.txt"]);
    await user.click(screen.getByRole("columnheader", { name: "大小" }).querySelector("button")!);
    expect(names()).toEqual(["乙", "甲", "C.bin", "D.txt"]);
    expect(screen.getByRole("columnheader", { name: "大小" })).toHaveAttribute("aria-sort", "descending");

    await user.selectOptions(sortBy(), "manual");
    expect(button("切换排序方向")).toBeDisabled();
    await user.click(await row("C.bin"));
    await user.click(button("上移所选项目"));
    expect(names()).toEqual(["乙", "C.bin", "甲", "D.txt"]);
    expect(button("上移所选项目")).toBeDisabled();
    await user.click(button("下移所选项目"));
    expect(names()).toEqual(["乙", "甲", "C.bin", "D.txt"]);
    const dataTransfer = { types: ["text/plain"], setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    expect(await row("D.txt")).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(await row("D.txt"), { dataTransfer });
    fireEvent.dragOver(await row("甲"), { dataTransfer });
    fireEvent.drop(await row("甲"), { dataTransfer });
    expect(names()).toEqual(["乙", "D.txt", "甲", "C.bin"]);
    // Among the few a search leaves, a place in the folder cannot be chosen.
    await user.type(search(), "C.bin");
    expect(await row("C.bin")).toHaveAttribute("draggable", "false");
    expect(button("上移所选项目")).toBeDisabled();

    unmount();
    openFiles([first, second, last, d]);
    await row("乙");
    expect(names()).toEqual(["乙", "D.txt", "甲", "C.bin"]);
    expect(sortBy()).toHaveValue("manual");
    await user.click(await row("乙"));
    await user.click(button("取消置顶"));
    expect(screen.queryByLabelText("已置顶")).toBeNull();
  });
});

describe("spaces that are not one's own to change", () => {
  it("shows another member's personal space only to read, hides it from VNAS, and ends the visit", async () => {
    const theirs = space("space:alice", {
      kind: "private",
      name: "alice",
      ownerUserId: "user:alice",
      viewing: { grantId: "viewing:1", expiresAt: "2026-10-08T10:00:00Z" },
    });
    const spaces = [theirs, ownSpace];
    const album = folder("相册", { spaceId: theirs.id });
    const picture = entry("photo.jpg", { spaceId: theirs.id, parentId: album.id });
    const { user } = openFiles([album, picture, entry("我的.txt", { spaceId: ownSpace.id })], { spaces });
    server.use(
      http.delete("/api/v1/viewing/{grantId}", ({ params, response }) => {
        expect(params.grantId).toBe("viewing:1");
        spaces.shift();
        return response(204).empty();
      }),
    );
    await row(album.name);
    expect(names()).toEqual([album.name]);
    expect(tree().queryByRole("button", { name: /图库/ })).toBeNull();
    await user.dblClick(await row(album.name));
    await user.click(await row(picture.name));
    expect(screen.getByText(/^正在只读查看他人个人空间；访问已审计，将于 .+ 自动结束。$/)).toBeVisible();
    for (const name of ["新建", "分享", "剪切", "复制", "重命名", "删除"]) expect(button(name)).toBeDisabled();
    expect(button("下载")).toBeEnabled();
    expect(screen.queryByRole("button", { name: "上传到当前目录" })).toBeNull();
    expect(details().queryByRole("button", { name: "历史版本" })).toBeNull();
    const enqueue = vi.spyOn(transferStore, "enqueue");
    const dataTransfer = { types: ["Files"], files: [new File(["dropped"], "a.bin")], dropEffect: "" };
    const browser = screen.getByRole("region", { name: "文件浏览器" });
    fireEvent.dragEnter(browser, { dataTransfer });
    expect(screen.getByText("只读查看时不能上传")).toBeVisible();
    fireEvent.drop(browser, { dataTransfer });

    fireEvent.contextMenu(await row(picture.name));
    const off = menu().getAllByRole("menuitem").filter(isOff);
    expect(off.map((item) => item.textContent)).toEqual([
      "分享给成员",
      "剪切Ctrl+X",
      "复制Ctrl+C",
      "重命名",
      "移到回收站",
    ]);
    const hidden = (element: HTMLElement) => expect(element).toHaveAttribute("data-vnas-private", othersSpace);
    hidden(screen.getByRole("menu", { name: "文件操作" }));
    await user.click(menu().getByRole("menuitem", { name: "预览" }));
    hidden(viewer()!);
    await user.keyboard("{Escape}");
    hidden(browser);
    hidden(screen.getByRole("complementary", { name: "详细信息" }));
    hidden(tree().getByRole("button", { name: "根目录" }).parentElement!);

    expect(enqueue).not.toHaveBeenCalled();
    const refused = http.delete("/api/v1/viewing/{grantId}", ({ response }) => response.untyped(unavailable()), {
      once: true,
    });
    server.use(refused);
    await user.click(button("结束查看"));
    expect(await screen.findByText(unavailableText)).toBeVisible();
    await user.click(button("结束查看"));
    await row("我的.txt");
    expect(screen.queryByText(/正在只读查看/)).toBeNull();
    expect(document.querySelector("[data-vnas-private]")).toBeNull();
  });

  it("shares a file of a space the member can only read", async () => {
    server.use(http.get("/api/v1/shares/members", ({ response }) => response(200).json({ items: [] })));
    const { user } = openFiles([a], { spaces: [{ ...sharedSpace, writable: false }] });
    await user.click(await row(a.name));
    await user.click(button("分享"));
    expect(await screen.findByRole("dialog", { name: "分享给成员" })).toHaveTextContent(a.name);
  });
});

it("opens on a tap on a touch screen, and chooses several after a long press", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === coarsePointer }));
  const uninstall = installTouchInput();
  try {
    const { user } = openFiles([a, b, c, d]);
    expect(await row(a.name)).toHaveTextContent("点按预览");
    expect(await row(a.name)).toHaveAttribute("draggable", "false");
    const tap = async (name: string) => user.pointer({ keys: "[TouchA]", target: await row(name) });
    // A long press arrives as contextmenu, and no click follows it.
    const press = async (name: string) => {
      fireEvent.pointerDown(await row(name), { pointerType: "touch" });
      fireEvent.contextMenu(await row(name));
      expect(menu().getByRole("menuitem", { name: "预览" })).toBeVisible();
      await user.keyboard("{Escape}");
      await noMenu();
    };
    const opened = async (name: string) => {
      await waitFor(() => expect(viewer()).toHaveAccessibleName(`预览 ${name}`));
      await user.keyboard("{Escape}");
      await waitFor(() => expect(viewer()).toBeNull());
    };
    // What was viewed stays selected, and the next tap still opens.
    for (const { name } of [a, b]) {
      await tap(name);
      await opened(name);
    }

    await press(c.name);
    await tap(d.name);
    await waitFor(() => expect(selected()).toEqual([c.name, d.name]));
    expect(viewer()).toBeNull();
    await tap(c.name);
    // A second tap on one row this soon would be one double tap (ui/rowGestures.ts).
    await new Promise((resolve) => setTimeout(resolve, 550));
    await tap(d.name);
    await waitFor(() => expect(selected()).toEqual([]));
    await tap(a.name);
    await opened(a.name);

    // Nothing the list shows is chosen any more, so a tap opens again.
    await press(c.name);
    await user.type(search(), b.name);
    await tap(b.name);
    await opened(b.name);
  } finally {
    uninstall();
    vi.unstubAllGlobals();
  }
});

it("uploads what is picked or dropped into the open folder, which stays in use, and shows how far it is", async () => {
  tus.uploads.length = 0;
  // The desktop attaches the store to the member; uploads start only then.
  server.use(http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })));
  transferStore.attach("user:owner");
  const { user, windows } = openFiles([child, inside(child, a.name)]);
  await user.dblClick(await row(child.name));
  await row(a.name);
  await user.click(button("上传到当前目录"));
  const input = screen.getByLabelText<HTMLInputElement>("选择要上传的文件");
  const picked = vi.spyOn(input, "click").mockImplementation(() => {});
  await user.click(screen.getByRole("menuitem", { name: /上传文件(?!夹)/ }));
  expect(picked).toHaveBeenCalledOnce();
  expect(screen.queryByRole("menuitem")).toBeNull();
  await user.upload(input, [new File(["hello"], "a.bin"), new File(["world!"], "b.bin")]);
  await waitFor(() => expect(tus.uploads).toHaveLength(2));
  // Emptied, or the browser would not tell of the same files picked again.
  expect(input.files).toHaveLength(0);
  expect(tus.uploads.map(({ options }) => options.metadata)).toMatchObject(
    ["a.bin", "b.bin"].map((filename) => ({
      filename,
      spaceId: sharedSpace.id,
      parentId: child.id,
      conflict: "ask",
    })),
  );
  // The transfer center names and opens the folder by its trail.
  const trail = [{ id: child.id, name: child.name }];
  const { target } = transferStore.getSnapshot().uploads[0];
  expect(target).toEqual({ ...shared, parentId: child.id, folders: trail });
  expect(button("新建")).toBeEnabled();
  act(() => tus.uploads[0].options.onProgress(5, 5));
  expect(await screen.findByText("上传 2 · 45%")).toBeVisible();
  // A name that is taken asks about the one file, not the whole batch.
  const originalResponse = {
    getStatus: () => 409,
    getBody: () => JSON.stringify({ error: { code: "name_conflict", message: "name_conflict" } }),
  };
  const failure = { originalRequest: { getMethod: () => "POST" }, originalResponse };
  act(() => tus.uploads[1].options.onError(Object.assign(new Error("name_conflict"), failure)));
  expect(await screen.findByText("1 个需处理")).toBeVisible();
  await user.click(button("1 个上传需要处理，在传输中心查看"));
  expect(windows.onOpenTransfers).toHaveBeenCalledOnce();

  const browser = screen.getByRole("region", { name: "文件浏览器" });
  const dataTransfer = { types: ["Files"], files: [new File(["dropped"], "c.bin")], dropEffect: "" };
  fireEvent.dragEnter(browser, { dataTransfer });
  expect(screen.getByText("松开即可上传")).toBeVisible();
  fireEvent.dragLeave(browser, { dataTransfer });
  expect(screen.queryByText("松开即可上传")).toBeNull();
  fireEvent.dragEnter(browser, { dataTransfer });
  // Not prevented, the browser would open the file in place of the desktop.
  expect(fireEvent.dragOver(browser, { dataTransfer })).toBe(false);
  expect(fireEvent.drop(browser, { dataTransfer })).toBe(false);
  expect(screen.queryByText("松开即可上传")).toBeNull();
  await waitFor(() => expect(tus.uploads).toHaveLength(3));
  await user.click(spaceInTree("个人空间 owner"));
  await row("图库");
  expect(screen.queryByRole("button", { name: /在传输中心查看/ })).toBeNull();
});

describe("the panes beside the list", () => {
  async function panes() {
    openFiles([]);
    const left = await screen.findByRole("separator", { name: "调整目录栏宽度" });
    const right = screen.getByRole("separator", { name: "调整详细信息栏宽度" });
    const manager = left.parentElement!;
    Object.defineProperty(manager, "clientWidth", { value: 900 });
    const widths = () => ["left", "right"].map((side) => manager.style.getPropertyValue(`--file-${side}-pane`));
    return { left, right, widths };
  }
  const point = (target: Element | Window, type: string, pointerId: number, clientX: number) =>
    fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX }), { pointerId }));

  it("follow the arrow keys, keep a width of their own and leave the list its room", async () => {
    const { left, right, widths } = await panes();
    fireEvent.keyDown(left, { key: "ArrowRight" });
    fireEvent.keyDown(right, { key: "ArrowRight" });
    expect(widths()).toEqual(["217px", "226px"]);
    fireEvent.keyDown(left, { key: "ArrowLeft" });
    expect(widths()).toEqual(["205px", "226px"]);
    for (let presses = 0; presses < 30; presses++) fireEvent.keyDown(left, { key: "ArrowRight" });
    expect(widths()).toEqual(["379px", "226px"]);
    for (let presses = 0; presses < 30; presses++) fireEvent.keyDown(left, { key: "ArrowLeft" });
    expect(widths()).toEqual(["145px", "226px"]);
  });

  it.each(["pointerup", "pointercancel", "blur"])("follow the pointer that drags them until its %s", async (end) => {
    const { left, right, widths } = await panes();
    const capture = vi.spyOn(left, "setPointerCapture");
    point(left, "pointerdown", 1, 100);
    // Without it a PDF in the details pane would take the moves and the release.
    expect(capture).toHaveBeenCalledWith(1);
    point(window, "pointermove", 2, 140);
    point(window, "pointerup", 2, 140);
    expect(widths()).toEqual(["205px", "238px"]);
    point(window, "pointermove", 1, 120);
    expect(widths()).toEqual(["225px", "238px"]);
    if (end === "blur") fireEvent(window, new Event("blur"));
    else point(window, end, 1, 120);
    point(window, "pointermove", 1, 150);
    expect(widths()).toEqual(["225px", "238px"]);
    point(right, "pointerdown", 1, 500);
    point(window, "pointermove", 1, 480);
    expect(widths()).toEqual(["225px", "258px"]);
  });
});

import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { coarsePointer, installTouchInput } from "../lib/touch";
import { SharesProvider } from "../shares/SharesProvider";
import { finishExitAnimation } from "../test/animation";
import { deferred } from "../test/deferred";
import {
  downloads,
  entry,
  type FilesOptions,
  filesHandlers,
  fileWrites,
  folder,
  ownSpace,
  sharedSpace,
  space,
  volume,
} from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";
import { fileOrderKey } from "./useFileOrder";

// Uploads go through tus-js-client; tests answer its requests themselves.
const tus = vi.hoisted(() => {
  class FakeUpload {
    url: string | null;
    constructor(
      readonly file: File,
      readonly options: Record<string, any>,
    ) {
      this.url = options.uploadUrl ?? null;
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

const { nameComparisons } = vi.hoisted(() => ({ nameComparisons: { count: 0 } }));
vi.mock("../lib/fileNames", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/fileNames")>();
  return {
    ...actual,
    compareNames: (left: string, right: string) => {
      nameComparisons.count++;
      return actual.compareNames(left, right);
    },
  };
});

// serve answers the file manager's reads, and the share provider's, which
// polls for notices and counts unread shares around every window: nothing is
// shared here.
function serve(options: FilesOptions) {
  server.use(...filesHandlers(options), ...sharesHandlers());
}

// renderFiles renders the file manager as the desktop does, inside the share
// provider; the windows it opens are callbacks the test sees.
function renderFiles(userID = "user:owner", inWindow = false) {
  const props = {
    userID,
    onIntentHandled: vi.fn(),
    onOpenTransfers: vi.fn(),
    onOpenPhotos: vi.fn(),
    onOpenMedia: vi.fn(),
    onOpenMusic: vi.fn(),
  };
  const panel = (
    <SharesProvider userId={props.userID} active={false} onOpen={() => undefined}>
      <FilePanel {...props} />
    </SharesProvider>
  );
  return { ...props, ...render(inWindow ? <div data-window-id="files-test">{panel}</div> : panel) };
}

// The file manager's body, which holds its panes and places its menus.
const manager = () => screen.getByRole("region", { name: "文件浏览器" }).parentElement!;
// jsdom has no layout; rect is the box a test gives an element.
const rect = (left: number, top: number, width: number, height: number): DOMRect => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
  x: left,
  y: top,
  toJSON: () => ({}),
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  transferStore.reset();
  tus.uploads.length = 0;
  vi.restoreAllMocks();
});

describe("member sharing in the file manager", () => {
  it("shares read-only files", async () => {
    serve({
      spaces: [space("shared", { writable: false })],
      entries: [
        entry("分享计划.txt", {
          id: "shared-file",
          spaceId: "shared",
          sizeBytes: 4,
          modifiedAt: "2026-10-07T10:00:00Z",
        }),
      ],
    });
    // The composer lists the members to share with.
    server.use(http.get("/api/v1/shares/members", ({ response }) => response(200).json({ items: [] })));
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /分享计划.txt/ }));
    expect(screen.getByRole("button", { name: "分享" }).hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("button", { name: "分享" }));
    expect(await screen.findByRole("dialog", { name: "分享给成员" })).toBeTruthy();
  });

  it("does not share administrative viewing files", async () => {
    serve({
      spaces: [
        space("viewed", {
          kind: "private",
          name: "Alice",
          ownerUserId: "alice",
          viewing: { grantId: "grant", expiresAt: "2099-01-01T00:00:00Z" },
        }),
      ],
      entries: [
        entry("查看计划.txt", {
          id: "viewed-file",
          spaceId: "viewed",
          sizeBytes: 4,
          modifiedAt: "2026-10-07T10:00:00Z",
        }),
      ],
    });
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /查看计划.txt/ }));
    expect(screen.getByRole("button", { name: "分享" }).hasAttribute("disabled")).toBe(true);
  });
});

describe("file manager", () => {
  it.each(["clip.mp4", "photo.HEIC", "photo.heif"])("shows a thumbnail for %s in file management", async (name) => {
    serve({
      spaces: [sharedSpace],
      entries: [entry(name, { id: "file:preview", sizeBytes: 1024, modifiedAt: "2026-10-14T00:00:00Z" })],
    });
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: new RegExp(name) });
    expect(row.querySelector("img")?.getAttribute("src")).toContain(
      "/api/v1/files/file%3Apreview/preview?size=thumbnail",
    );
    fireEvent.error(row.querySelector("img")!);
    expect(row.querySelector("img")?.hidden).toBe(true);
    await user.click(row);
    const inspector = screen.getByRole("complementary", { name: "详细信息" });
    expect(
      within(inspector)
        .getByRole("img", { name: name + " 的预览" })
        .getAttribute("src"),
    ).toContain("/preview?size=preview");
    if (name !== "clip.mp4") {
      await user.dblClick(row);
      const viewer = await screen.findByRole("dialog", { name: "预览 " + name });
      expect(within(viewer).getByRole("img", { name }).getAttribute("src")).toContain("/preview?size=preview");
      fireEvent.error(within(viewer).getByRole("img", { name }));
      expect(within(viewer).getByRole("alert").textContent).toContain("无法预览这张图片");
      expect(within(viewer).getAllByRole("button", { name: "下载" }).length).toBeGreaterThan(0);
    }
  });

  it("cancels the inline folder form with Escape and returns focus to the file list", async () => {
    serve({ spaces: [sharedSpace] });
    const writes = fileWrites();
    server.use(...writes.handlers);
    renderFiles();
    const user = userEvent.setup();
    const list = await screen.findByRole("table", { name: "文件列表" });
    await user.click(screen.getByRole("button", { name: "新建" }));
    const input = screen.getByRole("textbox", { name: "新文件夹名称" });
    expect(input).toHaveFocus();
    await user.type(input, "旅行");
    expect(fireEvent.keyDown(input, { key: "Escape", isComposing: true })).toBe(true);
    expect(input).toHaveValue("旅行");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "新文件夹名称" })).toBeNull();
    expect(writes.directories).toHaveLength(0);
    expect(list.parentElement).toHaveFocus();
    for (const name of ["创建", "取消"]) {
      await user.click(screen.getByRole("button", { name: "新建" }));
      const control = screen.getByRole("button", { name });
      control.focus();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("textbox", { name: "新文件夹名称" })).toBeNull();
      expect(writes.directories).toHaveLength(0);
      expect(list.parentElement).toHaveFocus();
    }
  });

  it.each([false, true])("restores list focus after folder creation when appropriate (%s)", async (outside) => {
    serve({ spaces: [sharedSpace] });
    let writes = 0;
    const { promise: held, resolve: release } = deferred();
    server.use(
      http.post("/api/v1/spaces/{spaceId}/directories", async ({ request, response }) => {
        const { name } = await request.json();
        writes++;
        await held;
        return response(201).json(folder(name, { spaceId: sharedSpace.id }));
      }),
    );
    renderFiles();
    render(<button type="button">另一个窗口</button>);
    const user = userEvent.setup();
    const list = await screen.findByRole("table", { name: "文件列表" });
    await user.click(screen.getByRole("button", { name: "新建" }));
    const input = screen.getByRole("textbox", { name: "新文件夹名称" });
    const other = screen.getByRole("button", { name: "另一个窗口" });
    try {
      await user.type(input, "旅行{Enter}");
      await waitFor(() => expect(writes).toBe(1));
      expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
      expect(input).toBeInTheDocument();
      expect(writes).toBe(1);
      if (outside) await user.click(other);
    } finally {
      release();
    }

    await waitFor(() => expect(screen.queryByRole("textbox", { name: "新文件夹名称" })).toBeNull());
    // The list takes the focus back in an effect after the form has gone.
    await waitFor(() => expect(outside ? other : list.parentElement).toHaveFocus());
    expect(writes).toBe(1);
  });

  it("keeps the folder name and input focus when creation fails", async () => {
    serve({ spaces: [sharedSpace] });
    let writes = 0;
    server.use(
      http.post("/api/v1/spaces/{spaceId}/directories", ({ response }) => {
        writes++;
        return response.untyped(HttpResponse.json({ code: "request_failed" }, { status: 503 }));
      }),
    );
    renderFiles();
    const user = userEvent.setup();
    await screen.findByRole("table", { name: "文件列表" });
    await user.click(screen.getByRole("button", { name: "新建" }));
    const input = screen.getByRole("textbox", { name: "新文件夹名称" });
    await user.type(input, "旅行{Enter}");
    await waitFor(() => expect(writes).toBe(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "创建" })).toBeEnabled());
    expect(input).toHaveValue("旅行");
    expect(input).toHaveFocus();
    expect(writes).toBe(1);
  });

  it("pins folders and preserves manual ordering across views and reopening without moving files", async () => {
    // The order is kept in this browser: no write is served, so one would
    // fail the test.
    serve({
      spaces: [sharedSpace],
      entries: [
        folder("A", { id: "a", modifiedAt: "2026-10-01" }),
        folder("B", { id: "b", modifiedAt: "2026-10-02" }),
        entry("C.bin", { id: "c", modifiedAt: "2026-10-03" }),
      ],
    });
    const user = userEvent.setup();
    const mounted = renderFiles();
    const item = (id: string) => document.querySelector<HTMLElement>(`[data-file-item="${id}"]`)!;
    const order = () =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-file-item]")).map((row) => row.dataset.fileItem);
    await waitFor(() => expect(order()).toEqual(["a", "b", "c"]));
    fireEvent.contextMenu(item("b"));
    await user.click(screen.getByRole("menuitem", { name: "置顶文件夹" }));
    expect(order()).toEqual(["b", "a", "c"]);
    expect(item("b").querySelector('[aria-label="已置顶"]')).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "切换排序方向" }));
    expect(order()[0]).toBe("b");
    await user.selectOptions(screen.getByLabelText("排序方式"), "manual");
    await user.click(item("c"));
    await user.click(screen.getByRole("button", { name: "上移所选项目" }));
    expect(order()).toEqual(["b", "c", "a"]);
    expect(screen.getByRole("button", { name: "上移所选项目" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "查看" }));
    await user.click(screen.getByRole("button", { name: "图标视图" }));
    expect(order()).toEqual(["b", "c", "a"]);
    const dataTransfer = { types: ["text/plain"], setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(item("a"), { dataTransfer });
    fireEvent.dragOver(item("c"), { dataTransfer });
    fireEvent.drop(item("c"), { dataTransfer });
    expect(order()).toEqual(["b", "a", "c"]);
    expect(transferStore.getSnapshot().uploads).toHaveLength(0);
    await user.type(screen.getByLabelText("搜索当前目录"), "A");
    expect(item("a").draggable).toBe(false);
    expect(screen.getByRole("button", { name: "下移所选项目" }).hasAttribute("disabled")).toBe(true);
    await user.clear(screen.getByLabelText("搜索当前目录"));
    await user.selectOptions(screen.getByLabelText("排序方式"), "name");
    await user.selectOptions(screen.getByLabelText("排序方式"), "manual");
    expect(order()).toEqual(["b", "a", "c"]);
    mounted.unmount();
    renderFiles();
    await waitFor(() => expect(order()).toEqual(["b", "a", "c"]));
    expect((screen.getByLabelText("排序方式") as HTMLSelectElement).value).toBe("manual");
    await user.click(item("b"));
    await user.click(screen.getByRole("button", { name: "取消置顶" }));
    expect(item("b").querySelector('[aria-label="已置顶"]')).toBeNull();
  });

  it("offers only commands that can work, each named where its text is hidden", async () => {
    serve({
      spaces: [ownSpace],
      entries: [
        folder("家庭", { id: "file:1", spaceId: ownSpace.id }),
        entry("A.txt", { id: "file:2", spaceId: ownSpace.id, parentId: "file:1" }),
      ],
    });
    const user = userEvent.setup();
    renderFiles();
    await user.dblClick(await screen.findByText("家庭"));
    await user.click(await screen.findByText("A.txt"));
    await user.click(screen.getByRole("button", { name: "复制" }));
    // One file selected, one copied, inside a folder: nothing is left to wait for.
    const buttons = [
      screen.getByRole("button", { name: "刷新文件列表" }).parentElement!,
      screen.getByLabelText("文件命令"),
    ].flatMap((bar) => within(bar).getAllByRole("button"));
    expect(buttons.filter((button) => button.hasAttribute("disabled"))).toEqual([]);
    expect(buttons.map((button) => button.getAttribute("aria-label")).join(" ")).toBe(
      "向上一级 刷新文件列表 新建 分享 剪切 复制 粘贴 下载 重命名 删除 切换排序方向 查看",
    );
    expect(buttons.filter((button) => !button.title)).toEqual([]);
  });

  it("enables file management and lists only the signed-in user's spaces", async () => {
    const writes = fileWrites();
    serve({
      spaces: [ownSpace, sharedSpace],
      entries: [
        folder("家庭", { id: "file:1", spaceId: ownSpace.id, modifiedAt: "2026-10-07T10:00:00Z" }),
        entry("A.txt", { id: "file:2", spaceId: ownSpace.id }),
      ],
      volumes: [volume({ capacityBytes: 480 * 1024 ** 3, availableBytes: 278 * 1024 ** 3 })],
    });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    const { onOpenPhotos } = renderFiles();
    expect(await screen.findByText("家庭")).toBeTruthy();
    const managerStyle = getComputedStyle(manager());
    const commandStyle = getComputedStyle(screen.getByRole("button", { name: "新建" }));
    expect(getComputedStyle(screen.getByLabelText("文件命令")).overflowX).not.toBe("visible");
    const commandFontSize = managerStyle.getPropertyValue("--file-font-command").trim();
    expect(commandFontSize).toBe("12px");
    expect(commandStyle.fontSize).toBe(commandFontSize);
    expect(commandStyle.lineHeight).toBe("16px");
    const commandIcon = screen.getByRole("button", { name: "新建" }).querySelector("svg")!;
    const commandLabel = screen.getByRole("button", { name: "新建" }).querySelector("span")!;
    expect(getComputedStyle(commandIcon).display).toBe("block");
    expect(getComputedStyle(commandLabel).alignItems).toBe("center");
    expect(getComputedStyle(commandLabel).height).toBe("16px");
    expect(screen.getByRole("button", { name: "个人空间 owner" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "共享空间 共享" })).toBeTruthy();
    expect(screen.getAllByRole("separator")).toHaveLength(2);
    expect(screen.getByText("202 GiB")).toBeTruthy();
    const rows = screen.getAllByRole("row");
    expect(rows[1].textContent).toContain("家庭");
    // The type column marks a folder apart from a file.
    const type = (row: HTMLElement) => within(row).getAllByRole("cell")[2];
    const fileRow = rows.find((row) => row.textContent?.includes("A.txt"))!;
    expect(type(rows[1]).textContent).toBe("文件夹");
    expect(getComputedStyle(type(rows[1]).firstElementChild!).backgroundColor).not.toBe(
      getComputedStyle(type(fileRow).firstElementChild!).backgroundColor,
    );
    await user.click(fileRow);
    await user.click(screen.getByRole("button", { name: "复制" }));
    await user.click(screen.getByRole("button", { name: "粘贴" }));
    await waitFor(() =>
      expect(writes.copies).toEqual([{ fileId: "file:2", spaceId: "space:owner", parentId: "", name: "A - 副本.txt" }]),
    );
    const inspector = screen.getByRole("complementary", { name: "详细信息" });
    expect(within(inspector).queryByRole("button")).toBeNull();
    // Pasting refreshes asynchronously; do not click a row that the loading
    // state is about to remove from the document.
    await waitFor(() => {
      expect(screen.queryByText("正在复制 1 个项目…")).toBeNull();
      expect(screen.getByRole("table", { name: "文件列表" }).getAttribute("aria-busy")).toBe("false");
    });
    await user.dblClick(await screen.findByRole("row", { name: /图库/ }));
    expect(onOpenPhotos).toHaveBeenCalledOnce();
  });

  it("moves a cut file into the space it is pasted in", async () => {
    const film = entry("Heat (1995).mp4", { id: "file:film", spaceId: ownSpace.id });
    const writes = fileWrites([film]);
    serve({ spaces: [ownSpace, sharedSpace], entries: [film] });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /Heat \(1995\)\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "剪切" }));
    // Pasting where the file already is would do nothing.
    expect(screen.getByRole("button", { name: "粘贴" }).hasAttribute("disabled")).toBe(true);

    await user.click(screen.getByRole("button", { name: "共享空间 共享" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "粘贴" }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "粘贴" }));
    await waitFor(() =>
      expect(writes.moves).toEqual([
        { fileId: "file:film", spaceId: "space:shared", parentId: "", name: "Heat (1995).mp4" },
      ]),
    );
    await waitFor(() => expect(screen.queryByText(/已剪切/)).toBeNull());
  });

  it("reads a text file on double click, downloads it through the transfer center and exposes the file edit context menu", async () => {
    const notes = entry("notes.txt", { id: "file:note", spaceId: ownSpace.id });
    const asked = downloads([notes]);
    serve({ spaces: [ownSpace], entries: [notes], text: "hello" });
    server.use(asked.handler);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: /notes\.txt/ });
    expect(row.textContent).toContain("双击预览");

    await user.click(row);
    expect(click).not.toHaveBeenCalled();
    expect(await screen.findByText("hello")).toBeTruthy();
    await user.dblClick(row);
    const viewer = await screen.findByRole("dialog", { name: "预览 notes.txt" });
    expect((await within(viewer).findByRole("region", { name: "notes.txt 的内容" })).textContent).toBe("hello");
    // The server sends text only as a download, so no new tab is offered.
    expect(within(viewer).queryByRole("link", { name: "在新标签页打开" })).toBeNull();
    expect(click).not.toHaveBeenCalled();
    await user.click(within(viewer).getByRole("button", { name: "下载" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    expect(asked.sent).toEqual([["file:note"]]);
    expect(click.mock.contexts[0]).toHaveProperty(
      "href",
      expect.stringContaining("/api/v1/transfers/download-1/content"),
    );
    manager().getBoundingClientRect = () => rect(50, 70, 900, 620);
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
    const menu = await screen.findByRole("menu", { name: "文件操作" });
    const anchor = document.body.querySelector<HTMLElement>('span[aria-hidden="true"][data-state="open"]');
    expect(anchor).toHaveStyle({ position: "fixed", left: "120px", top: "160px" });
    expect(within(menu).getByRole("menuitem", { name: "下载" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /重命名/ })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /移到回收站/ })).toBeTruthy();
  });

  it("says why a text file too large to read in place is not shown, and offers the download", async () => {
    const log = entry("server.log", { id: "file:log", spaceId: ownSpace.id, sizeBytes: 3 * 1024 ** 2 });
    serve({ spaces: [ownSpace], entries: [log], text: "never read" });
    const user = userEvent.setup();
    renderFiles();
    await user.dblClick(await screen.findByRole("row", { name: /server\.log/ }));
    const viewer = await screen.findByRole("dialog", { name: "预览 server.log" });
    expect(within(viewer).getByRole("alert").textContent).toContain("文本超过 1 MiB，请下载后查看完整内容。");
    expect(within(viewer).getAllByRole("button", { name: "下载" })).toHaveLength(2);
    expect(within(viewer).queryByText("never read")).toBeNull();
  });

  describe("reading text files one after another", () => {
    it("shares one read per file between the viewer and the details pane", async () => {
      const entries = ["a.txt", "b.txt"].map((name) => entry(name, { id: "file:" + name, spaceId: ownSpace.id }));
      serve({ spaces: [ownSpace], entries });
      const reads: string[] = [];
      server.use(
        http.get("/api/v1/files/{fileId}/content", ({ params, response }) => {
          reads.push(params.fileId);
          return response.untyped(HttpResponse.text(params.fileId));
        }),
      );
      const user = userEvent.setup();
      renderFiles();
      await user.dblClick(await screen.findByRole("row", { name: /a\.txt/ }));
      expect(await screen.findByRole("region", { name: "a.txt 的内容" })).toHaveTextContent("file:a.txt");
      await user.keyboard("{ArrowRight}");
      expect(await screen.findByRole("region", { name: "b.txt 的内容" })).toHaveTextContent("file:b.txt");
      await user.keyboard("{Escape}");
      expect(await screen.findByText("file:b.txt")).toBeVisible();
      expect(reads).toEqual(["file:a.txt", "file:b.txt"]);
    });

    const openNotes = async () => {
      const names = ["a.txt", "b.txt", "c.txt"];
      const entries = names.map((name) => entry(name, { id: `file:${name}`, spaceId: ownSpace.id }));
      serve({ spaces: [ownSpace], entries, text: "one line of text" });
      const user = userEvent.setup();
      renderFiles();
      await user.dblClick(await screen.findByRole("row", { name: /a\.txt/ }));
      return { user, text: (name: string) => screen.findByRole("region", { name: `${name} 的内容` }) };
    };

    it("keeps the keys working after stepping on from a text that had the focus", async () => {
      const { user, text } = await openNotes();
      act(() => screen.getByRole("dialog", { name: "预览 a.txt" }).focus());
      (await text("a.txt")).focus();
      await user.keyboard("{ArrowRight}");
      await text("b.txt");
      expect(screen.getByRole("dialog", { name: "预览 b.txt" })).toHaveFocus();
      await user.keyboard("{ArrowRight}");
      await text("c.txt");
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    });

    it("leaves arrows with a modifier to the text's selection and the browser", async () => {
      const { text } = await openNotes();
      const shown = await text("a.txt");
      for (const held of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }])
        for (const key of ["ArrowLeft", "ArrowRight"]) {
          // Not prevented, the key does what the browser does with it.
          expect(fireEvent.keyDown(shown, { key, ...held })).toBe(true);
          expect(screen.getByRole("dialog", { name: "预览 a.txt" })).toBeTruthy();
        }
    });

    it("closes on a click beside the text, not when a selection ends or begins there", async () => {
      const { text } = await openNotes();
      const shown = await text("a.txt");
      const stage = shown.parentElement!;
      const press = (from: Element, start: number, to: Element, end: number) => {
        fireEvent.mouseDown(from, { clientX: start });
        fireEvent.mouseUp(to, { clientX: end });
        // The browser sends the click to what both ends have in common.
        fireEvent.click(from === to ? from : stage, { clientX: end });
      };
      press(shown, 400, stage, 780);
      press(stage, 20, shown, 400);
      press(stage, 20, stage, 780);
      press(shown, 400, shown, 400);
      expect(screen.getByRole("dialog", { name: "预览 a.txt" })).toBeTruthy();
      press(stage, 20, stage, 21);
      expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    });
  });

  it("reads a text file saved as GBK, and says so when it cannot tell the encoding", async () => {
    const list = entry("名单.csv", { id: "file:list", spaceId: ownSpace.id });
    const odd = entry("odd.txt", { id: "file:odd", spaceId: ownSpace.id });
    serve({ spaces: [ownSpace], entries: [list, odd] });
    // “需求” as Excel in Chinese Windows writes it, and bytes that are no text.
    const bytes: Record<string, number[]> = { "file:list": [0xd0, 0xe8, 0xc7, 0xf3], "file:odd": [0x61, 0xff, 0xff] };
    server.use(
      http.get("/api/v1/files/{fileId}/content", ({ params, response }) =>
        response.untyped(HttpResponse.arrayBuffer(new Uint8Array(bytes[params.fileId]).buffer)),
      ),
    );
    const user = userEvent.setup();
    renderFiles();
    await user.dblClick(await screen.findByRole("row", { name: /名单\.csv/ }));
    expect((await screen.findByRole("region", { name: "名单.csv 的内容" })).textContent).toBe("需求");
    await user.keyboard("{ArrowRight}");
    const viewer = await screen.findByRole("dialog", { name: "预览 odd.txt" });
    expect((await within(viewer).findByRole("alert")).textContent).toContain("无法识别文本的编码，请下载后打开。");
    expect(within(viewer).getAllByRole("button", { name: "下载" })).toHaveLength(2);
  });

  it("acts only on the selected items the search leaves in the list", async () => {
    serve({
      spaces: [ownSpace],
      entries: [
        entry("笔记.txt", { id: "file:notes", spaceId: ownSpace.id }),
        entry("购物清单.md", { id: "file:list", spaceId: ownSpace.id }),
      ],
      text: "第一行",
    });
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /笔记\.txt/ }));
    expect(screen.getByRole("button", { name: "删除" }).hasAttribute("disabled")).toBe(false);

    // The search hides 笔记.txt: nothing it hides is deleted, renamed or downloaded.
    await user.type(screen.getByLabelText("搜索当前目录"), "清单");
    expect(screen.queryByRole("row", { name: /笔记\.txt/ })).toBeNull();
    for (const name of ["删除", "重命名", "下载", "复制"])
      expect(screen.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("选择一个项目")).toBeTruthy();

    // Clearing the search brings the selection back.
    await user.clear(screen.getByLabelText("搜索当前目录"));
    expect(screen.getByRole("button", { name: "删除" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("heading", { name: "笔记.txt" })).toBeTruthy();
  });

  it("retries only the selected text preview on explicit request", async () => {
    const file = entry("A.txt", { spaceId: ownSpace.id });
    let reads = 0;
    const { promise: heldRetry, resolve: finishRetry } = deferred();
    serve({ spaces: [ownSpace], entries: [file] });
    server.use(
      http.get("/api/v1/files/{fileId}/content", async ({ response }) => {
        reads++;
        if (reads === 1) return response.untyped(new HttpResponse(null, { status: 503 }));
        if (reads === 2) {
          await heldRetry;
          return response.untyped(new HttpResponse(null, { status: 503 }));
        }
        return response.untyped(HttpResponse.text("恢复后的文本"));
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    const a = await screen.findByRole("row", { name: /A\.txt/ });
    await user.click(a);
    const inspector = within(screen.getByRole("complementary", { name: "详细信息" }));
    const retry = await inspector.findByRole("button", { name: "重试文本预览" });
    expect(reads).toBe(1);
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"));
    expect(document.activeElement).toBe(retry);
    finishRetry();
    await waitFor(() => expect(retry).not.toHaveAttribute("aria-disabled", "true"));
    expect(document.activeElement).toBe(retry);
    await user.keyboard("{Enter}");
    expect(a).toHaveAttribute("aria-selected", "true");
    expect(await inspector.findByText("恢复后的文本")).toBeVisible();
    expect(inspector.getByText("恢复后的文本").closest("aside")).toContainElement(
      document.activeElement as HTMLElement,
    );
    expect(reads).toBe(3);
  });

  it("uses the remaining selected file for preview, history and the rename dialog", async () => {
    const first = entry("A.txt", { spaceId: ownSpace.id });
    const anchor = entry("B.txt", { spaceId: ownSpace.id });
    const writes = fileWrites();
    const previews: string[] = [];
    const histories: string[] = [];
    serve({ spaces: [ownSpace], entries: [first, anchor] });
    server.use(
      ...writes.handlers,
      http.get("/api/v1/files/{fileId}/content", ({ params, response }) => {
        previews.push(params.fileId);
        return response.untyped(HttpResponse.text(`合成预览：${params.fileId}`));
      }),
      http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
        histories.push(params.fileId);
        const file = params.fileId === first.id ? first : anchor;
        return response(200).json({ path: file.name, name: file.name, kind: "file", inSpace: true, versions: [] });
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    const a = await screen.findByRole("row", { name: /A\.txt/ });
    const b = screen.getByRole("row", { name: /B\.txt/ });
    const inspector = within(screen.getByRole("complementary", { name: "详细信息" }));
    await user.click(a);
    expect(await inspector.findByText("合成预览：file:A.txt")).toBeVisible();
    await user.keyboard("{Control>}");
    await user.click(b);
    await user.click(b);
    await user.keyboard("{/Control}");
    expect(a).toHaveAttribute("aria-selected", "true");
    expect(b).toHaveAttribute("aria-selected", "false");
    expect(inspector.getByRole("heading", { name: "A.txt" })).toBeVisible();
    expect(await inspector.findByText("合成预览：file:A.txt")).toBeVisible();
    expect(previews.every((id) => id === first.id)).toBe(true);

    await user.keyboard("{F2}");
    const rename = screen.getByRole("form", { name: "重命名 A.txt" });
    await user.click(within(rename).getByRole("button", { name: "取消" }));
    expect(writes.moves).toEqual([]);

    await user.click(inspector.getByRole("button", { name: "历史版本" }));
    await screen.findByRole("dialog", { name: "历史版本" });
    await waitFor(() => expect(histories).toEqual([first.id]));
  });

  it("keeps the deselected range anchor without showing it as the selected item", async () => {
    serve({
      spaces: [ownSpace],
      entries: ["A.txt", "B.txt", "C.txt"].map((name) => entry(name, { spaceId: ownSpace.id })),
    });
    const user = userEvent.setup();
    renderFiles();
    const row = (name: string) => screen.getByRole("row", { name: new RegExp(name) });
    const inspector = within(screen.getByRole("complementary", { name: "详细信息" }));
    await user.click(await screen.findByRole("row", { name: /A\.txt/ }));
    await user.keyboard("{Meta>}");
    await user.click(row("B.txt"));
    await user.click(row("B.txt"));
    await user.keyboard("{/Meta}");

    const query = screen.getByLabelText("搜索当前目录");
    await user.type(query, "B.txt");
    expect(row("B.txt")).toHaveAttribute("aria-selected", "false");
    expect(inspector.getByText("选择一个项目")).toBeVisible();
    await user.clear(query);
    expect(row("A.txt")).toHaveAttribute("aria-selected", "true");
    expect(row("B.txt")).toHaveAttribute("aria-selected", "false");
    expect(inspector.getByRole("heading", { name: "A.txt" })).toBeVisible();

    await user.keyboard("{Shift>}");
    await user.click(row("C.txt"));
    await user.keyboard("{/Shift}");
    expect(row("A.txt")).toHaveAttribute("aria-selected", "false");
    expect(row("B.txt")).toHaveAttribute("aria-selected", "true");
    expect(row("C.txt")).toHaveAttribute("aria-selected", "true");
    expect(inspector.getByText("已选择 2 个项目")).toBeVisible();
  });

  it("manually moves the remaining selected item, not the deselected anchor", async () => {
    serve({
      spaces: [sharedSpace],
      entries: ["A.txt", "B.txt", "C.txt"].map((name) => entry(name, { spaceId: sharedSpace.id })),
    });
    const user = userEvent.setup();
    renderFiles();
    const a = await screen.findByRole("row", { name: /A\.txt/ });
    const c = screen.getByRole("row", { name: /C\.txt/ });
    await user.selectOptions(screen.getByLabelText("排序方式"), "manual");
    await user.click(a);
    await user.keyboard("{Control>}");
    await user.click(c);
    await user.click(c);
    await user.keyboard("{/Control}");
    expect(a).toHaveAttribute("aria-selected", "true");
    expect(c).toHaveAttribute("aria-selected", "false");
    const down = screen.getByRole("button", { name: "下移所选项目" });
    expect(down).toBeEnabled();
    await user.click(down);
    expect(screen.getAllByRole("row").flatMap((row) => row.dataset.fileItem ?? [])).toEqual([
      "file:B.txt",
      "file:A.txt",
      "file:C.txt",
    ]);
  });

  it("previews images and PDFs in place on double click and keeps download a separate action", async () => {
    const entries = [
      entry("beach.jpg", { id: "file:beach", spaceId: ownSpace.id, sizeBytes: 20 * 1024 ** 2 }),
      entry("cat.png", { id: "file:cat", spaceId: ownSpace.id, sizeBytes: 300 * 1024 }),
      entry("manual.pdf", { id: "file:manual", spaceId: ownSpace.id, sizeBytes: 90 * 1024 }),
      entry("photos.zip", { id: "file:archive", spaceId: ownSpace.id, sizeBytes: 5 }),
    ];
    const asked = downloads(entries);
    serve({ spaces: [ownSpace], entries });
    server.use(asked.handler);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /photos\.zip/ });
    const row = (name: string) => screen.getAllByRole("row").find((item) => item.textContent?.includes(name))!;
    expect(row("beach.jpg").textContent).toContain("双击预览");
    expect(row("manual.pdf").textContent).toContain("双击预览");
    expect(row("photos.zip").textContent).toContain("双击下载");

    await user.dblClick(row("beach.jpg"));
    const viewer = await screen.findByRole("dialog", { name: "预览 beach.jpg" });
    expect(within(viewer).getByText("20.0 MiB · 1 / 3")).toBeTruthy();
    expect(within(viewer).getByRole("img", { name: "beach.jpg" }).getAttribute("src")).toContain(
      "/api/v1/files/file%3Abeach/content?disposition=inline",
    );
    expect(click).not.toHaveBeenCalled();
    await user.keyboard("{ArrowRight}");
    const cat = await screen.findByRole("dialog", { name: "预览 cat.png" });
    await user.click(within(cat).getByRole("button", { name: "下载" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(asked.sent).toEqual([["file:cat"]]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    // The last file viewed stays selected.
    expect(row("cat.png").getAttribute("aria-selected")).toBe("true");

    manager().getBoundingClientRect = () => rect(50, 70, 900, 620);
    fireEvent.contextMenu(row("beach.jpg"), { clientX: 120, clientY: 160 });
    const menu = await screen.findByRole("menu", { name: "文件操作" });
    await user.click(within(menu).getByRole("menuitem", { name: "预览" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "预览 beach.jpg" })).getByRole("button", {
        name: "关闭预览",
      }),
    );
    fireEvent.contextMenu(row("beach.jpg"), { clientX: 120, clientY: 160 });
    await user.click(
      within(await screen.findByRole("menu", { name: "文件操作" })).getByRole("menuitem", { name: "下载" }),
    );
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));

    await user.dblClick(row("photos.zip"));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    expect(asked.sent).toEqual([["file:cat"], ["file:beach"], ["file:archive"]]);
  });

  it("opens a file on a tap on a touch screen, and a long press selects it for more", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === coarsePointer }));
    const uninstall = installTouchInput();
    try {
      const entries = [
        entry("beach.jpg", { id: "file:beach", spaceId: ownSpace.id }),
        entry("cat.png", { id: "file:cat", spaceId: ownSpace.id }),
        entry("notes.txt", { id: "file:notes", spaceId: ownSpace.id }),
        entry("plan.txt", { id: "file:plan", spaceId: ownSpace.id }),
      ];
      serve({ spaces: [ownSpace], entries });
      const user = userEvent.setup();
      renderFiles();
      await screen.findByRole("row", { name: /plan\.txt/ });
      const row = (name: string) => screen.getAllByRole("row").find((item) => item.textContent?.includes(name))!;
      expect(row("beach.jpg").textContent).toContain("点按预览");
      expect(row("beach.jpg").getAttribute("draggable")).toBe("false");

      await user.pointer({ keys: "[TouchA]", target: row("beach.jpg") });
      expect(await screen.findByRole("dialog", { name: "预览 beach.jpg" })).toBeTruthy();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull());
      // The file viewed stays selected, and the next tap still opens.
      await user.pointer({ keys: "[TouchA]", target: row("cat.png") });
      expect(await screen.findByRole("dialog", { name: "预览 cat.png" })).toBeTruthy();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull());

      // A long press arrives as contextmenu: it selects the file and shows its
      // menu; taps then add to the selection instead of opening.
      // No click follows it, as on a phone.
      fireEvent.pointerDown(row("notes.txt"), { pointerType: "touch" });
      fireEvent.contextMenu(row("notes.txt"));
      expect(await screen.findByRole("menu", { name: "文件操作" })).toBeTruthy();
      await user.keyboard("{Escape}");
      await user.pointer({ keys: "[TouchA]", target: row("plan.txt") });
      await waitFor(() =>
        expect(
          screen
            .getAllByRole("row")
            .filter((item) => item.getAttribute("aria-selected") === "true")
            .map((item) => item.textContent?.match(/\w+\.txt/)?.[0]),
        ).toEqual(["notes.txt", "plan.txt"]),
      );
      expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
      // Taking both out ends the choosing: a tap opens again. plan.txt was
      // tapped a moment ago, and a second tap on it this soon would be one
      // double tap (ui/rowGestures.ts), so it waits that out.
      await user.pointer({ keys: "[TouchA]", target: row("notes.txt") });
      await new Promise((resolve) => setTimeout(resolve, 550));
      await user.pointer({ keys: "[TouchA]", target: row("plan.txt") });
      await waitFor(() =>
        expect(screen.getAllByRole("row").filter((item) => item.getAttribute("aria-selected") === "true")).toHaveLength(
          0,
        ),
      );
      expect(within(screen.getByRole("complementary", { name: "详细信息" })).getByText("选择一个项目")).toBeVisible();
      await user.pointer({ keys: "[TouchA]", target: row("beach.jpg") });
      expect(await screen.findByRole("dialog", { name: "预览 beach.jpg" })).toBeTruthy();
    } finally {
      uninstall();
      vi.unstubAllGlobals();
    }
  });

  it("opens on a tap again once the search hides every item a long press chose", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === coarsePointer }));
    const uninstall = installTouchInput();
    try {
      serve({
        spaces: [ownSpace],
        entries: [
          entry("beach.jpg", { id: "file:beach", spaceId: ownSpace.id }),
          entry("notes.txt", { id: "file:notes", spaceId: ownSpace.id }),
        ],
      });
      const user = userEvent.setup();
      renderFiles();
      const notes = await screen.findByRole("row", { name: /notes\.txt/ });
      fireEvent.pointerDown(notes, { pointerType: "touch" });
      fireEvent.contextMenu(notes);
      expect(await screen.findByRole("menu", { name: "文件操作" })).toBeTruthy();
      await user.keyboard("{Escape}");

      // Nothing the list shows is chosen any more, so a tap opens, as it
      // would with nothing chosen at all.
      await user.type(screen.getByLabelText("搜索当前目录"), "beach");
      await user.pointer({ keys: "[TouchA]", target: screen.getByRole("row", { name: /beach\.jpg/ }) });
      expect(await screen.findByRole("dialog", { name: "预览 beach.jpg" })).toBeTruthy();
    } finally {
      uninstall();
      vi.unstubAllGlobals();
    }
  });

  it("closes the upload menu before the open view menu on Escape", async () => {
    serve({ spaces: [sharedSpace], entries: [entry("old.txt", { id: "file:old" })] });
    const user = userEvent.setup();
    renderFiles();
    await screen.findByText("old.txt");

    const view = screen.getByRole("button", { name: "查看" });
    const upload = screen.getByRole("button", { name: "上传到当前目录" });
    await user.click(view);
    expect(view).toHaveAttribute("aria-expanded", "true");
    upload.focus();
    await user.keyboard("{Enter}");
    const item = await screen.findByRole("menuitem", { name: /^上传文件(?!夹)/ });
    await waitFor(() => expect(item).toHaveFocus());

    const uploadMenu = screen.getByRole("menu", { name: "上传" });
    await user.keyboard("{Escape}");
    finishExitAnimation(uploadMenu);
    await waitFor(() => expect(upload).toHaveFocus());
    expect(item).not.toBeInTheDocument();
    expect(view).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");
    expect(view).toHaveAttribute("aria-expanded", "false");
  });

  it("accepts an external file dropped on the upload menu scrim in the current folder", async () => {
    const child = folder("Destination B", { id: "folder:b", spaceId: sharedSpace.id });
    serve({
      spaces: [sharedSpace],
      entries: [child, entry("Inside B.txt", { id: "file:inside", spaceId: sharedSpace.id, parentId: child.id })],
    });
    server.use(http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })));
    transferStore.attach("user:owner");
    const user = userEvent.setup();
    renderFiles();
    await user.dblClick(await screen.findByRole("row", { name: /Destination B/ }));
    await screen.findByText("Inside B.txt");
    const fileInput = screen.getByLabelText<HTMLInputElement>("选择要上传的文件");
    const folderInput = screen.getByLabelText<HTMLInputElement>("选择要上传的文件夹");
    const openFile = vi.spyOn(fileInput, "click").mockImplementation(() => undefined);
    const openFolder = vi.spyOn(folderInput, "click").mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "上传到当前目录" }));
    const scrim = screen.getByRole("button", { name: "关闭上传菜单" });
    expect(screen.getByRole("menuitem", { name: /上传文件夹/ })).toBeInTheDocument();

    // Dispatch to the real scrim in the tree; JSDOM does not do hit testing.
    const dataTransfer = { types: ["Files"], items: [], files: [new File(["dropped"], "c.txt")], dropEffect: "none" };
    fireEvent.dragEnter(scrim, { dataTransfer });
    expect(screen.getByText("松开即可上传")).toBeInTheDocument();
    fireEvent.dragOver(scrim, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe("copy");
    fireEvent.drop(scrim, { dataTransfer });

    await waitFor(() => expect(tus.uploads).toHaveLength(1));
    expect(tus.uploads[0].options.metadata).toMatchObject({
      filename: "c.txt",
      spaceId: sharedSpace.id,
      parentId: child.id,
      conflict: "ask",
    });
    expect(screen.queryByText("松开即可上传")).not.toBeInTheDocument();
    expect(openFile).not.toHaveBeenCalled();
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("uploads picked and dropped files through the transfer center without blocking the folder", async () => {
    const listed = vi.fn();
    serve({ spaces: [sharedSpace], entries: [entry("old.txt", { id: "file:old", sizeBytes: 3 })], onList: listed });
    // The desktop attaches the transfer store to the signed-in account, which
    // reads the account's transfers; uploads start only then.
    server.use(http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })));
    transferStore.attach("user:owner");
    const user = userEvent.setup();
    const { onOpenTransfers } = renderFiles();
    await screen.findByText("old.txt");
    await user.click(screen.getByRole("button", { name: "上传到当前目录" }));
    expect(screen.getByRole("menuitem", { name: /上传文件夹/ })).toBeTruthy();
    const chooser = screen.getByLabelText<HTMLInputElement>("选择要上传的文件");
    const openPicker = vi.spyOn(chooser, "click").mockImplementation(() => undefined);
    const uploadMenu = screen.getByRole("menu", { name: "上传" });
    await user.click(screen.getByRole("menuitem", { name: /^上传文件(?!夹)/ }));
    expect(openPicker).toHaveBeenCalledTimes(1);
    finishExitAnimation(uploadMenu);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(tus.uploads).toHaveLength(0);
    fireEvent.change(chooser, {
      target: { files: [new File(["hello"], "a.txt"), new File(["world!"], "b.txt")] },
    });
    expect(tus.uploads).toHaveLength(2);
    expect(tus.uploads[0].options.metadata).toMatchObject({
      filename: "a.txt",
      spaceId: "space:shared",
      parentId: "",
      conflict: "ask",
    });
    // Other commands stay available while files upload.
    expect(screen.getByRole("button", { name: "新建" }).hasAttribute("disabled")).toBe(false);
    tus.uploads[0].options.onProgress(5, 5);
    expect(await screen.findByRole("button", { name: /正在上传 2 个文件/ })).toBeTruthy();

    const browser = screen.getByRole("region", { name: "文件浏览器" });
    const dataTransfer = { types: ["Files"], items: [], files: [new File(["dropped"], "c.txt")], dropEffect: "none" };
    fireEvent.dragEnter(browser, { dataTransfer });
    expect(screen.getByText("松开即可上传")).toBeTruthy();
    fireEvent.drop(browser, { dataTransfer });
    await waitFor(() => expect(tus.uploads).toHaveLength(3));
    expect(screen.queryByText("松开即可上传")).toBeNull();

    // A finished upload lists the folder again.
    const before = listed.mock.calls.length;
    tus.uploads[0].options.onSuccess();
    await waitFor(() => expect(listed.mock.calls.length).toBeGreaterThan(before));
    expect(listed).toHaveBeenLastCalledWith("space:shared", "");
    await user.click(screen.getByRole("button", { name: /在传输中心查看/ }));
    expect(onOpenTransfers).toHaveBeenCalledOnce();
  });

  it("downloads a folder as one archive from the context menu", async () => {
    const album = folder("相册", { id: "file:album", spaceId: ownSpace.id });
    const asked = downloads([album]);
    serve({ spaces: [ownSpace], entries: [album] });
    server.use(asked.handler);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: /相册.*文件夹/ });
    manager().getBoundingClientRect = () => rect(50, 70, 900, 620);
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
    await user.click(
      within(await screen.findByRole("menu", { name: "文件操作" })).getByRole("menuitem", { name: /打包下载/ }),
    );
    await waitFor(() => expect(asked.sent).toEqual([["file:album"]]));
  });

  it("selects multiple files with a pointer selection box", async () => {
    serve({
      spaces: [sharedSpace],
      entries: [entry("A.txt", { id: "file:a" }), entry("B.txt", { id: "file:b", sizeBytes: 18 })],
    });
    renderFiles();
    await screen.findByRole("row", { name: /B\.txt/ });
    // The list's scrolling area, where a press on empty space starts the box.
    const shell = screen.getByRole("table", { name: "文件列表" }).parentElement!;
    shell.getBoundingClientRect = () => rect(0, 0, 500, 500);
    Array.from(shell.querySelectorAll<HTMLElement>("[data-file-item]")).forEach((row, index) => {
      row.getBoundingClientRect = () => rect(0, 40 + index * 50, 500, 48);
    });

    fireEvent.pointerDown(shell, { button: 0, clientX: 480, clientY: 25 });
    fireEvent.pointerMove(window, { clientX: 10, clientY: 150 });
    expect(await screen.findByText("已选择 2 个项目")).toBeTruthy();
    fireEvent.pointerUp(window, { clientX: 10, clientY: 150 });
  });

  it("keeps a new folder's problem with its form, gone once the form closes", async () => {
    serve({ spaces: [ownSpace], entries: [folder("家庭", { spaceId: ownSpace.id })] });
    server.use(
      http.post("/api/v1/spaces/{spaceId}/directories", ({ response }) =>
        response(409).json(apiError("conflict", "an entry with that name already exists")),
      ),
    );
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /家庭/ });
    await user.click(screen.getByRole("button", { name: "新建" }));
    const name = screen.getByRole("textbox", { name: "新文件夹名称" });
    await user.type(name, "a/b{Enter}");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(name).toHaveAttribute("aria-invalid", "true");
    // Typing again clears it; the server's refusal shows the same way.
    await user.clear(name);
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(name, "家庭{Enter}");
    expect(await screen.findByRole("alert")).toBeTruthy();

    await user.click(within(screen.getByRole("form", { name: "新建文件夹" })).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "新建" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("counts what the folder shows and details only what the type line leaves out", async () => {
    serve({ spaces: [ownSpace], entries: [] });
    const { unmount } = renderFiles();
    expect(await screen.findByText("3 个快捷方式")).toBeTruthy();
    unmount();

    serve({
      spaces: [ownSpace],
      entries: [folder("家庭", { spaceId: ownSpace.id }), entry("A.txt", { spaceId: ownSpace.id, sizeBytes: 2048 })],
    });
    const user = userEvent.setup();
    renderFiles();
    expect(await screen.findByText("3 个快捷方式，1 个文件夹，1 个文件")).toBeTruthy();
    const details = () => within(screen.getByRole("complementary", { name: "详细信息" }));
    const terms = () =>
      details()
        .queryAllByRole("term")
        .map((term) => term.textContent);

    await user.click(screen.getByRole("row", { name: /家庭/ }));
    expect(terms()).toEqual(["所在位置", "修改时间"]);
    expect(details().getAllByText("文件夹")).toHaveLength(1);

    await user.click(screen.getByRole("row", { name: /A\.txt/ }));
    expect(terms()).toEqual(["大小", "所在位置", "修改时间"]);
    expect(details().getByText("2.0 KiB")).toBeTruthy();

    await user.click(screen.getByRole("row", { name: /图库/ }));
    expect(terms()).toEqual(["打开方式", "所在位置"]);
    expect(details().getByText("在相册中打开")).toBeTruthy();
  });

  it("previews an image file in the details pane", async () => {
    serve({
      spaces: [ownSpace],
      entries: [entry("family-photo.jpg", { id: "file:photo", spaceId: ownSpace.id, sizeBytes: 2048 })],
    });
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: /family-photo\.jpg/ });
    const thumbnail = row.querySelector("img");
    expect(thumbnail?.getAttribute("src")).toBe("/api/v1/files/file%3Aphoto/content?disposition=inline");
    await user.click(row);

    const inspector = screen.getByRole("complementary", { name: "详细信息" });
    const preview = within(inspector).getByRole("img", { name: "family-photo.jpg 的预览" });
    expect(preview.getAttribute("src")).toBe("/api/v1/files/file%3Aphoto/content?disposition=inline");
  });

  it("does not report the whole data volume as used when usage is unavailable", async () => {
    serve({ spaces: [ownSpace], volumes: [volume({ capacityBytes: 500_107_862_016 })] });
    renderFiles();
    // The used space, then the total, under their labels.
    const values = () =>
      Array.from(screen.getByText("已用空间").parentElement!.querySelectorAll("strong"), (value) => value.textContent);

    await waitFor(() => expect(values()).toEqual(["—", "466 GiB"]));
    expect(screen.getByRole("progressbar", { name: "数据卷使用情况暂不可用" })).toBeTruthy();
  });
});

describe("ADR 0008 viewing in the file manager", () => {
  it("shows a viewed private space read-only and can end the viewing", async () => {
    const ended = vi.fn();
    serve({
      spaces: [
        space("space:alice", {
          kind: "private",
          name: "alice",
          ownerUserId: "user:alice",
          viewing: { grantId: "viewing:1", expiresAt: "2026-10-08T10:00:00Z" },
        }),
      ],
      entries: [
        entry("photo.jpg", {
          id: "file:1",
          spaceId: "space:alice",
          sizeBytes: 10,
          modifiedAt: "2026-10-07T10:00:00Z",
        }),
      ],
    });
    server.use(
      http.delete("/api/v1/viewing/{grantId}", ({ params, response }) => {
        ended(params.grantId);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    expect(await screen.findByText("photo.jpg")).toBeTruthy();
    expect(screen.getByText(/正在只读查看他人个人空间/).closest('[role="status"]')).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新建" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "删除" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "结束查看" }));
    await waitFor(() => expect(ended).toHaveBeenCalledWith("viewing:1"));
  });
});

function searchFixture(count: number) {
  const prefixes = ["旅行", "资料", "收据", "课堂", "Recipe", "Work", "清单", "维修"];
  return Array.from({ length: count }, (_, i) => {
    const name = `${prefixes[i % prefixes.length]}${i + 1}_资料${i % 25}`;
    const modifiedAt = new Date(Date.UTC(2026, 0, 1) + ((i * 40717) % count) * 86512000).toISOString();
    const id = `search:${i}`;
    return i % 9 === 0
      ? folder(name, { id, modifiedAt })
      : entry(`${name}.bin`, { id, modifiedAt, sizeBytes: 100000 + i * 13 });
  }).sort((a, b) => {
    // Like the service listing, return folders ahead of files, then NOCASE names.
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
  });
}

const fileRows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>("[data-file-item]")];
const fileIDs = (container: HTMLElement) => fileRows(container).map((row) => row.dataset.fileItem);

describe("searching the current folder", () => {
  it.each([false, true])("filters without sorting unchanged entries (persisted descending: %s)", async (persisted) => {
    if (persisted) {
      localStorage.setItem(
        fileOrderKey("user:owner", sharedSpace.id, ""),
        JSON.stringify({ sortBy: "name", direction: "descending", pinned: [], manual: [] }),
      );
    }
    serve({ spaces: [sharedSpace], entries: searchFixture(1200) });
    const { container } = renderFiles();
    await waitFor(() => expect(fileIDs(container)).toHaveLength(1200));
    const initial = fileIDs(container);
    const firstBeforeSecond = (ids: ReturnType<typeof fileIDs>) => ids.indexOf("search:7") < ids.indexOf("search:15");
    expect(firstBeforeSecond(initial)).toBe(!persisted);
    const matches = fileRows(container)
      .filter((row) => row.textContent?.includes("维修"))
      .map((row) => row.dataset.fileItem);
    const search = screen.getByRole("searchbox", { name: "搜索当前目录" });

    nameComparisons.count = 0;
    fireEvent.change(search, { target: { value: "维修" } });
    expect(fileIDs(container)).toEqual(matches);
    expect(nameComparisons.count).toBe(0);
    fireEvent.change(search, { target: { value: "维修8_" } });
    expect(fileIDs(container)).toEqual(["search:7"]);
    expect(nameComparisons.count).toBe(0);
    fireEvent.change(search, { target: { value: "" } });
    expect(fileIDs(container)).toEqual(initial);
    expect(nameComparisons.count).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "切换排序方向" }));
    expect(firstBeforeSecond(fileIDs(container))).toBe(persisted);
    expect(nameComparisons.count).toBeGreaterThan(0);
  });

  it("rebuilds the listing for refreshed entries, another folder, and another signed-in user", async () => {
    const entries = [
      folder("次目录", { id: "child" }),
      entry("A.txt", { id: "root-a" }),
      entry("Z.txt", { id: "root-z" }),
      entry("A内.txt", { id: "child-a", parentId: "child" }),
      entry("Z内.txt", { id: "child-z", parentId: "child" }),
    ];
    serve({ spaces: [sharedSpace], entries });
    const rootKey = fileOrderKey("user:owner", sharedSpace.id, "");
    localStorage.setItem(rootKey, JSON.stringify({ sortBy: "name", direction: "descending", pinned: [], manual: [] }));
    const owner = renderFiles();
    const user = userEvent.setup();
    await waitFor(() => expect(fileIDs(owner.container)).toEqual(["child", "root-z", "root-a"]));

    await user.dblClick(screen.getByRole("row", { name: /次目录/ }));
    await waitFor(() => expect(fileIDs(owner.container)).toEqual(["child-a", "child-z"]));
    entries.push(entry("M内.txt", { id: "child-m", parentId: "child" }));
    await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
    await waitFor(() => expect(fileIDs(owner.container)).toEqual(["child-a", "child-m", "child-z"]));

    await user.click(screen.getByRole("button", { name: "向上一级" }));
    await waitFor(() => expect(fileIDs(owner.container)).toEqual(["child", "root-z", "root-a"]));
    owner.unmount();
    const another = renderFiles("user:other");
    await waitFor(() => expect(fileIDs(another.container)).toEqual(["child", "root-a", "root-z"]));
    expect(localStorage.getItem(fileOrderKey("user:other", sharedSpace.id, ""))).toBeNull();
  });
});

describe("file context menu keyboard", () => {
  it.each(["list", "grid"] as const)(
    "opens from the actual keyboard-focused %s item and returns there",
    async (mode) => {
      const first = entry("Alpha.png", { spaceId: sharedSpace.id });
      const second = entry("Beta.png", { spaceId: sharedSpace.id });
      serve({ spaces: [sharedSpace], entries: [first, second] });
      const user = userEvent.setup();
      renderFiles();
      await screen.findByRole("row", { name: /Alpha\.png/ });
      if (mode === "grid") {
        await user.click(screen.getByRole("button", { name: "查看" }));
        await user.click(screen.getByRole("button", { name: "图标视图" }));
      }
      const role = mode === "grid" ? "option" : "row";
      const a = screen.getByRole(role, { name: /Alpha\.png/ });
      const b = screen.getByRole(role, { name: /Beta\.png/ });
      await user.click(a);
      if (mode === "list") {
        expect(a).toHaveAttribute("tabindex", "0");
        expect(b).toHaveAttribute("tabindex", "-1");
        const headers = screen.getAllByRole("columnheader");
        const buttons = headers.flatMap((header) => within(header).queryAllByRole("button"));
        buttons.at(-1)?.focus();
        await user.tab();
        expect(a).toHaveFocus();
        await user.keyboard("{ArrowDown}");
        expect(b).toHaveAttribute("tabindex", "0");
        expect(a).toHaveAttribute("tabindex", "-1");
      } else {
        expect(a).toHaveFocus();
        await user.tab();
      }
      expect(b).toHaveFocus();
      await user.keyboard(mode === "grid" ? "{ContextMenu}" : "{Shift>}{F10}{/Shift}");
      const menu = await screen.findByRole("menu", { name: "文件操作" });
      expect(b).toHaveAttribute("aria-selected", "true");
      expect(a).toHaveAttribute("aria-selected", "false");
      expect(within(menu).getByRole("menuitem", { name: "预览" })).toHaveFocus();
      await user.keyboard("{ArrowDown}");
      expect(within(menu).getByRole("menuitem", { name: "下载" })).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu", { name: "文件操作" })).not.toBeInTheDocument());
      expect(b).toHaveFocus();
    },
  );

  it("keeps keyboard multi-selection and lets mouse targets and the blank menu retain their meaning", async () => {
    const first = entry("Alpha.txt", { spaceId: sharedSpace.id });
    const second = entry("Beta.txt", { spaceId: sharedSpace.id });
    const third = entry("Delta.txt", { spaceId: sharedSpace.id });
    const writes = fileWrites();
    serve({ spaces: [sharedSpace], entries: [first, second, third] });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    renderFiles();
    const a = await screen.findByRole("row", { name: /Alpha\.txt/ });
    const b = screen.getByRole("row", { name: /Beta\.txt/ });
    const d = screen.getByRole("row", { name: /Delta\.txt/ });
    await user.click(a);
    await user.keyboard("{Control>}");
    await user.click(b);
    await user.keyboard("{/Control}{Shift>}{F10}{/Shift}");
    const menu = await screen.findByRole("menu", { name: "文件操作" });
    expect(within(menu).getByRole("menuitem", { name: /打包下载 2 项/ })).toBeInTheDocument();
    expect(a).toHaveAttribute("aria-selected", "true");
    expect(b).toHaveAttribute("aria-selected", "true");
    const copy = within(menu).getByRole("menuitem", { name: /^复制/ });
    for (let cursor = 0; cursor < 8 && document.activeElement !== copy; cursor++) {
      await user.keyboard("{ArrowDown}");
    }
    expect(copy).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu", { name: "文件操作" })).not.toBeInTheDocument());
    expect(b).toHaveFocus();
    expect(a).toHaveAttribute("aria-selected", "true");
    expect(b).toHaveAttribute("aria-selected", "true");

    fireEvent.contextMenu(d);
    expect(await screen.findByRole("menu", { name: "文件操作" })).toBeInTheDocument();
    expect(a).toHaveAttribute("aria-selected", "false");
    expect(b).toHaveAttribute("aria-selected", "false");
    expect(d).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");

    const list = screen.getByRole("table", { name: "文件列表" });
    fireEvent.contextMenu(list);
    const blank = await screen.findByRole("menu", { name: "文件操作" });
    expect(within(blank).getByRole("menuitem", { name: /^粘贴/ })).not.toHaveAttribute("aria-disabled", "true");
    expect(within(blank).queryByRole("menuitem", { name: /^复制/ })).not.toBeInTheDocument();
    expect(d).toHaveAttribute("aria-selected", "true");
    const outside = screen.getByRole("button", { name: "查看" });
    await user.click(outside);
    await waitFor(() => expect(screen.queryByRole("menu", { name: "文件操作" })).not.toBeInTheDocument());
    expect(outside).toHaveFocus();
    expect(writes.trashed).toEqual([]);
    expect(writes.moves).toEqual([]);
  });

  it("opens history only for the focused file, without requesting a write", async () => {
    const first = entry("Alpha.txt", { spaceId: sharedSpace.id });
    const second = entry("Beta.txt", { spaceId: sharedSpace.id });
    const writes = fileWrites();
    const histories: string[] = [];
    serve({ spaces: [sharedSpace], entries: [first, second] });
    server.use(
      ...writes.handlers,
      http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
        histories.push(params.fileId);
        return response(200).json({ path: second.name, name: second.name, kind: "file", inSpace: true, versions: [] });
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /Alpha\.txt/ }));
    await user.keyboard("{ArrowDown}{Shift>}{F10}{/Shift}");
    const menu = await screen.findByRole("menu", { name: "文件操作" });
    await user.keyboard("{End}{ArrowUp}");
    expect(within(menu).getByRole("menuitem", { name: "历史版本" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "历史版本" })).toBeInTheDocument();
    expect(histories).toEqual([second.id]);
    expect(writes.trashed).toEqual([]);
    expect(writes.moves).toEqual([]);
  });

  it("keeps the portal private and disables mutations in an administrative viewing fixture", async () => {
    serve({
      spaces: [
        space("viewed", {
          kind: "private",
          ownerUserId: "user:fixture",
          viewing: { grantId: "mock-view", expiresAt: "2099-01-01T00:00:00Z" },
        }),
      ],
      entries: [entry("Synthetic.png", { spaceId: "viewed" })],
    });
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: /Synthetic\.png/ });
    await user.click(row);
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const menu = await screen.findByRole("menu", { name: "文件操作" });
    expect(menu).toHaveAttribute("data-vnas-private");
    expect(within(menu).getByRole("menuitem", { name: /^复制/ })).toHaveAttribute("aria-disabled", "true");
    expect(within(menu).getByRole("menuitem", { name: "移到回收站" })).toHaveAttribute("aria-disabled", "true");
    expect(within(menu).getByRole("menuitem", { name: "预览" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(row).toHaveFocus();
  });

  it("clears the portaled menu when its own window is minimized, without borrowing focus", async () => {
    serve({ spaces: [sharedSpace], entries: [entry("Alpha.txt", { spaceId: sharedSpace.id })] });
    const user = userEvent.setup();
    renderFiles("user:owner", true);
    const row = await screen.findByRole("row", { name: /Alpha\.txt/ });
    await user.click(row);
    await user.keyboard("{Shift>}{F10}{/Shift}");
    await screen.findByRole("menu", { name: "文件操作" });
    const frame = row.closest<HTMLElement>("[data-window-id]")!;
    await act(async () => {
      frame.hidden = true;
    });
    await waitFor(() => expect(screen.queryByRole("menu", { name: "文件操作" })).not.toBeInTheDocument());
    expect(row).not.toHaveFocus();
    await act(async () => {
      frame.hidden = false;
    });
    expect(screen.queryByRole("menu", { name: "文件操作" })).not.toBeInTheDocument();
  });

  it.each([false, true])("closes on Tab without canceling native traversal (Shift=%s)", async (shiftKey) => {
    const writes = fileWrites();
    serve({ spaces: [sharedSpace], entries: [entry("Alpha.txt", { spaceId: sharedSpace.id })] });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: /Alpha\.txt/ });
    await user.click(row);
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const menu = await screen.findByRole("menu", { name: "文件操作" });
    const focused = within(menu).getByRole("menuitem", { name: "预览" });
    expect(focused).toHaveFocus();
    // Fire one cancelable key event without simulating the browser's native
    // focus order. The menu must return to its opener and leave Tab uncanceled.
    const tab = createEvent.keyDown(focused, { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    fireEvent(focused, tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(row).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("menu", { name: "文件操作" })).not.toBeInTheDocument());
    expect(row).toHaveAttribute("aria-selected", "true");
    expect(writes.trashed).toEqual([]);
    expect(writes.moves).toEqual([]);
  });
});

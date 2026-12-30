import { act, fireEvent, type RenderResult, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { setSession } from "../api/client";
import type { FileEntry, TrashItem } from "../api.generated";
import { announceTrashed, onRestored } from "../files/changes";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { type Restore, restoredAs, trashHandlers, trashItem } from "../test/handlers/trash";
import {
  other,
  reader,
  version,
  type WorkspaceStore,
  workspaceHandlers,
  workspacePage,
  workspaceStore,
} from "../test/handlers/workspace";
import { apiError, http, server } from "../test/server";
import { fixToday } from "../test/today";
import { expiryOf, purgeSchedule, restoredName, splitName } from "./model";
import { TrashPanel } from "./TrashPanel";

fixToday();
afterEach(() => setSession());

// Radix places its menus by watching their size, which jsdom cannot.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const day = 86_400_000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

const plan = trashItem("计划.docx", {
  spaceId: ownSpace.id,
  sizeBytes: Math.round(2.3 * 1024 ** 2),
  originalPath: "文档/项目",
});
const photos = trashItem("旅行照片", {
  kind: "directory",
  sizeBytes: 3 * 1024 ** 3,
  deletedAt: at(-27 * day),
  purgeAt: at(3 * day),
});
const notes = trashItem("笔记.txt", {
  spaceId: ownSpace.id,
  sizeBytes: 900,
  originalPath: "旧项目",
  originalGone: true,
  deletedAt: at(-29 * day),
  purgeAt: at(day / 4),
});
const all = [plan, photos, notes];
const docs = folder("文档", { spaceId: ownSpace.id });
const project = folder("项目", { spaceId: ownSpace.id, parentId: docs.id });
// A page of bob's that alice deleted, as an administrator does.
const oldPage = {
  page: workspacePage("page_old", "旧方案", [version(1, { savedBy: other })]),
  deletedBy: reader,
  deletedAt: at(-3 * day),
};

// serve answers the recycle bin with items, or with what items returns at each
// read; the two spaces and what entries puts in them; and restores through
// restore. It returns the restores and the items deleted for good.
function serve(items: TrashItem[] | (() => TrashItem[]), restore?: Restore, entries: FileEntry[] = []) {
  const trash = trashHandlers(typeof items === "function" ? items : () => items, restore);
  server.use(...filesHandlers({ spaces: [ownSpace, sharedSpace], entries }), ...trash.handlers);
  return trash;
}

function servePages(...trash: WorkspaceStore["trash"]) {
  const store = workspaceStore();
  store.admin = true;
  store.trash = trash;
  server.use(...workspaceHandlers(store));
  return store;
}

// unanswered is what is said of a write without an answer.
const unanswered = "没有收到 NAS 的答复，请核对列表";

// failing answers a request with an error.
const failing = (status: number, code: string) => () => HttpResponse.json(apiError(code), { status });

// Bin is the recycle bin of alice, who does not use 共享工作区 unless a test
// says so.
function Bin(props: Partial<ComponentProps<typeof TrashPanel>>) {
  return (
    <TrashPanel
      workspace={false}
      userId={reader.id}
      onShowInFiles={() => undefined}
      onOpenWorkspace={() => undefined}
      {...props}
    />
  );
}

// WindowedBin is the bin in its desktop window, which is hidden while minimized.
function WindowedBin({ minimized = false }) {
  return (
    <div data-window-id="trash" hidden={minimized}>
      <Bin />
    </div>
  );
}

const rows = () => screen.queryAllByRole("listitem").filter((element) => element.dataset.item);
const nameOf = (element: HTMLElement) => element.querySelector("strong")?.textContent;
const names = () => rows().map(nameOf);
const row = (name: string) => rows().find((element) => nameOf(element) === name)!;
const headings = () => screen.queryAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);

// press clicks the button of that name as soon as it can be used.
async function press(name: string | RegExp, inside = document.body) {
  const button = await within(inside).findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}

// answer presses a button of the open dialog.
const answer = async (name: string | RegExp) => press(name, await screen.findByRole("dialog"));

describe("the list", () => {
  it("says where each item came from, what it holds, when it was deleted and when it goes", async () => {
    serve(all);
    render(<Bin />);
    await screen.findByText("个人空间 / 文档 / 项目");
    const totals = screen.getByLabelText("回收站概况");
    expect(totals).toHaveTextContent("3.0 GiB");
    expect(totals).toHaveTextContent("3 项");

    // Grouped by the day they were deleted, newest first.
    expect(headings()).toEqual(["今天1 项", "9月15日 周二1 项", "9月13日 周日1 项"]);
    expect(rows().map((element) => element.textContent)).toEqual([
      "计划.docx个人空间 / 文档 / 项目2.3 MiB删除于 11:59剩余 30 天恢复",
      "旅行照片共享空间3.0 GiB删除于 12:00剩余 3 天恢复",
      "笔记.txt个人空间 / 旧项目已不在900 B删除于 12:00剩余 1 天内恢复",
    ]);
    expect(within(row("笔记.txt")).getByTitle("原文件夹已不在，恢复后放在个人空间")).toBeVisible();

    // Sorting by expiry puts what goes first on top.
    await press("2 项将在 7 天内清理");
    expect(names()).toEqual(["笔记.txt", "旅行照片", "计划.docx"]);
    expect(headings()).toEqual(["7 天内清理2 项", "更晚清理1 项"]);

    // By size, the largest first, in one group.
    await press("排序");
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "占用空间" }));
    expect(names()).toEqual(["旅行照片", "计划.docx", "笔记.txt"]);
    expect(headings()).toEqual([]);
  });

  it("is empty until another window deletes something, then lists it", async () => {
    let listed: TrashItem[] = [];
    serve(() => listed);
    render(<Bin />);
    expect(await screen.findByText("回收站是空的")).toBeVisible();
    expect(screen.getByText("删除的文件和文件夹会先放在这里，到期前可以恢复。")).toBeVisible();
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
    listed = [plan];
    act(announceTrashed);
    await waitFor(() => expect(names()).toEqual(["计划.docx"]));
  });

  it("lists what was deleted elsewhere while the window was minimized", async () => {
    let listed = [plan];
    serve(() => listed);
    const { rerender } = render(<WindowedBin />);
    await waitFor(() => expect(names()).toEqual(["计划.docx"]));
    rerender(<WindowedBin minimized />);
    listed = [plan, photos];
    await act(async () => {}); // The panel hears of the change in a microtask.
    rerender(<WindowedBin />);
    await waitFor(() => expect(names()).toEqual(["计划.docx", "旅行照片"]));
  });

  it("shows what each coming day deletes, and lists the items of a day", async () => {
    serve(all);
    render(<Bin />);
    const days = within(await screen.findByRole("group", { name: "清理日程" })).getAllByRole("button");
    expect(days.map((element) => element.getAttribute("aria-label"))).toEqual([
      "今天清理 1 项，共 900 B",
      "10月15日清理 1 项，共 3.0 GiB",
      "11月11日清理 1 项，共 2.3 MiB",
    ]);
    await userEvent.click(days[2]);
    expect(names()).toEqual(["计划.docx"]);
    expect(days[2]).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByTitle("取消筛选"));
    expect(names()).toHaveLength(3);
  });

  it("finds items by name and by space", async () => {
    serve(all);
    render(<Bin />);
    await userEvent.click(await screen.findByRole("radio", { name: "共享空间" }));
    expect(names()).toEqual(["旅行照片"]);
    await userEvent.click(screen.getByRole("radio", { name: "全部" }));
    const search = screen.getByRole("searchbox", { name: "搜索回收站" });
    await userEvent.type(search, "笔记");
    expect(names()).toEqual(["笔记.txt"]);
    await userEvent.type(search, "不存在");
    expect(screen.getByText("没有匹配的项目")).toBeVisible();
    await press("清除筛选");
    expect(names()).toHaveLength(3);
  });

  it("selects by a click on the row, a range with Shift and everything with Ctrl+A", async () => {
    serve(all);
    const user = userEvent.setup();
    render(<Bin />);
    await screen.findByRole("checkbox", { name: "全选" });
    const checked = () =>
      screen
        .queryAllByRole("checkbox", { name: /^选择 /, checked: true })
        .map((element) => element.getAttribute("aria-label"));
    await user.click(row("计划.docx"));
    expect(checked()).toEqual(["选择 计划.docx"]);
    await user.keyboard("{Shift>}");
    await user.click(row("笔记.txt"));
    await user.keyboard("{/Shift}");
    expect(checked()).toEqual(["选择 计划.docx", "选择 旅行照片", "选择 笔记.txt"]);
    await user.click(row("旅行照片"));
    expect(checked()).toEqual(["选择 计划.docx", "选择 笔记.txt"]);
    await user.keyboard("{Control>}a{/Control}");
    expect(checked()).toHaveLength(3);
    expect(screen.getByRole("toolbar", { name: "所选项目的操作" })).toHaveTextContent("已选 3 项");

    // Delete asks before deleting the selection for good.
    await user.keyboard("{Delete}");
    expect(await screen.findByRole("dialog", { name: "永久删除 3 项？" })).toBeVisible();
  });

  it("opens an item's original folder, or the nearest one that is left, in the file manager", async () => {
    const shown = vi.fn();
    serve([{ ...plan, originalPath: "文档/项目/草稿" }, notes], undefined, [docs, project]);
    render(<Bin onShowInFiles={shown} />);
    await press("在文件管理中打开 个人空间 / 文档 / 项目 / 草稿");
    await waitFor(() =>
      expect(shown).toHaveBeenCalledExactlyOnceWith({
        spaceId: ownSpace.id,
        spaceKind: "private",
        folders: [
          { id: docs.id, name: "文档" },
          { id: project.id, name: "项目" },
        ],
      }),
    );
    // A folder that is gone cannot be opened.
    expect(within(row("笔记.txt")).queryByRole("button", { name: /在文件管理中打开/ })).toBeNull();
  });
});

describe("shared workspace pages", () => {
  it("lists those alice uploaded or deleted, and restores or deletes them", async () => {
    serve([plan]);
    const mine = workspacePage("page_mine", "需求文档", [version(1), version(2, { size: 3000 })]);
    const theirs = workspacePage("page_theirs", "别人的页面", [version(1, { savedBy: other })]);
    const store = servePages(
      { page: theirs, deletedBy: other, deletedAt: at(-day) },
      { page: mine, deletedBy: other, deletedAt: at(-2 * day) },
      oldPage,
    );
    const opened = vi.fn();
    render(<Bin workspace onOpenWorkspace={opened} />);

    // bob's page, which bob deleted, is in the workspace's own trash only.
    await waitFor(() => expect(names()).toEqual(["计划.docx", "需求文档", "旧方案"]));
    expect(row("需求文档")).toHaveTextContent("共享工作区 · 2 个版本4.1 KiB删除于 12:00剩余 28 天");
    await userEvent.click(screen.getByRole("radio", { name: "共享工作区" }));
    expect(names()).toEqual(["需求文档", "旧方案"]);

    // Restoring puts the page back in the workspace with its versions.
    await press("恢复 需求文档");
    expect(await screen.findByText("已恢复“需求文档”到 共享工作区")).toBeVisible();
    expect(store.pages.map((page) => page.id)).toEqual(["page_mine"]);
    await press("打开共享工作区");
    expect(opened).toHaveBeenCalledOnce();
    await waitFor(() => expect(names()).toEqual(["旧方案"]));

    // Deleting it for good says the versions go with it.
    await press("永久删除 旧方案");
    expect(await screen.findByRole("dialog", { name: "永久删除？" })).toHaveTextContent(
      "这个共享页面及其全部 1 个版本将被立即删除，无法再恢复。",
    );
    await answer("永久删除");
    expect(await screen.findByText("已永久删除“旧方案”")).toBeVisible();
    expect(store.trash.map((item) => item.page.id)).toEqual(["page_theirs"]);
  });

  it("hides them, and a question about one, once the account may no longer use the workspace", async () => {
    serve([plan]);
    servePages(oldPage);
    const { rerender } = render(<Bin workspace />);
    await press("永久删除 旧方案");
    await screen.findByRole("dialog");
    rerender(<Bin />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(names()).toEqual(["计划.docx"]));
  });
});

describe("reads that fail", () => {
  it.each([
    {
      what: "the files",
      path: "/api/v1/trash",
      code: "volume_unavailable",
      said: "无法读取回收站文件：数据卷当前不可用，请检查存储状态后重试",
      retry: "重试文件",
      listed: ["旧方案"],
      count: "已读取 1 项",
    },
    {
      what: "the shared pages",
      path: "/api/v1/workspace/trash",
      code: "workspace_unavailable",
      said: "无法读取共享工作区的页面：共享工作区暂时不可用（数据盘未就绪），请稍后再试",
      retry: "重试共享工作区",
      listed: ["计划.docx"],
      count: "已读取 1 项",
    },
    {
      what: "the spaces",
      path: "/api/v1/spaces",
      code: "volume_unavailable",
      said: "无法读取空间标签：数据卷当前不可用，请检查存储状态后重试",
      retry: "重试空间标签",
      listed: ["计划.docx", "旧方案"],
      count: "2 项",
    },
  ])("offers what it could read without $what, and reads those again", async (failed) => {
    serve([plan]);
    servePages(oldPage);
    server.use(http.untyped.get(failed.path, failing(503, failed.code), { once: true }));
    render(<Bin workspace />);
    expect(await screen.findByText(failed.said)).toBeVisible();
    await waitFor(() => expect(names()).toEqual(failed.listed));
    expect(screen.getByLabelText("回收站概况")).toHaveTextContent(failed.count);
    for (const name of failed.listed) expect(screen.getByRole("button", { name: `恢复 ${name}` })).toBeEnabled();
    // Only a bin known in full can be emptied.
    const clear = screen.getByRole("button", { name: "清空回收站" });
    expect(clear).toBeDisabled();

    await press(failed.retry);
    await waitFor(() => expect(names()).toEqual(["计划.docx", "旧方案"]));
    await waitFor(() => expect(clear).toBeEnabled());
    expect(screen.getByRole("button", { name: "在文件管理中打开 个人空间 / 文档 / 项目" })).toBeEnabled();
  });

  it("restores a file while the shared pages cannot be read", async () => {
    serve([plan]);
    server.use(http.untyped.get("/api/v1/workspace/trash", failing(503, "workspace_unavailable")));
    render(<Bin workspace />);
    await screen.findByText(/^无法读取共享工作区的页面/);
    await press("恢复 计划.docx");
    expect(await screen.findByText("已恢复“计划.docx”到 个人空间根目录")).toBeVisible();
  });

  it.each(["/api/v1/trash", "/api/v1/workspace/trash"])("does not call the bin empty without %s", async (path) => {
    serve([]);
    servePages();
    server.use(http.untyped.get(path, failing(503, "unavailable")));
    render(<Bin workspace />);
    expect(await screen.findByText(/^无法读取/)).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    expect(screen.queryByText("回收站是空的")).toBeNull();
  });

  it("keeps the list when a refresh fails, but changes nothing until it has been read again", async () => {
    serve([plan]);
    render(<Bin />);
    const restore = await screen.findByRole("button", { name: "恢复 计划.docx" });
    server.use(http.untyped.get("/api/v1/trash", failing(503, "volume_unavailable"), { once: true }));
    await press("刷新");
    await screen.findByRole("alert");
    expect(names()).toEqual(["计划.docx"]);
    expect(restore).toBeDisabled();
    expect(screen.getByRole("button", { name: "永久删除 计划.docx" })).toBeDisabled();
    await press("重试文件");
    await waitFor(() => expect(restore).toBeEnabled());
  });

  it("hides the files, and a question about one, once they are refused, also when a later read fails", async () => {
    serve([plan, photos]);
    render(<Bin />);
    await press("永久删除 计划.docx");
    await screen.findByRole("dialog");
    server.use(http.untyped.get("/api/v1/trash", failing(403, "forbidden")));
    act(announceTrashed);
    await waitFor(() => expect(names()).toEqual([]));
    expect(screen.queryByRole("dialog")).toBeNull();
    server.use(http.untyped.get("/api/v1/trash", failing(503, "volume_unavailable")));
    await press("重试文件");
    expect(await screen.findByText(/数据卷当前不可用/)).toBeVisible();
    expect(names()).toEqual([]);
  });
});

describe("restoring", () => {
  it("puts an item back at once and takes it off the list", async () => {
    const { restores } = serve([plan, photos]);
    render(<Bin />);
    await press("恢复 计划.docx");
    expect(await screen.findByText("已恢复“计划.docx”到 个人空间根目录")).toBeVisible();
    expect(restores).toEqual([{ trashId: plan.id, parentId: "", name: "计划.docx", conflict: "ask" }]);
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
  });

  const damaged = (changed: object, status = 200) =>
    HttpResponse.json({ ...restoredAs(plan, plan.name), ...changed }, { status });
  it.each([
    ["is refused", failing(423, "volume_unavailable"), "数据卷当前不可用，请检查存储状态后重试"],
    ["finds the item gone", failing(404, "not_found"), "这个项目已不在回收站，请刷新后重试"],
    ["is lost", () => HttpResponse.error(), unanswered],
    ["gets another status", () => damaged({}, 202), unanswered],
    ["gets a reply about another item", () => damaged({ id: "file:other" }), unanswered],
    ["gets a reply from another space", () => damaged({ spaceId: sharedSpace.id }), unanswered],
    ["gets a damaged reply", () => damaged({ modifiedAt: "not a date" }), unanswered],
  ])("claims nothing when a restore %s, and reads the bin again", async (_how, reply, said) => {
    let listed = [plan];
    serve(() => listed);
    const sent = vi.fn(() => {
      listed = [photos];
      return reply();
    });
    server.use(http.untyped.post("/api/v1/trash/:trashId/restore", sent));
    const announced = vi.fn();
    onTestFinished(onRestored(announced));
    render(<Bin />);
    await press("恢复 计划.docx");
    expect(await screen.findByText(`恢复“计划.docx”：${said}`)).toBeVisible();
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
    expect(sent).toHaveBeenCalledOnce();
    expect(announced).not.toHaveBeenCalled();
  });

  it("tells the file manager about a restore that ends after the window closed", async () => {
    serve([plan]);
    const sent = deferred();
    const receipt = deferred();
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ response }) => {
        sent.resolve();
        await receipt.promise;
        return response(200).json(restoredAs(plan, plan.name));
      }),
    );
    const announced = vi.fn();
    onTestFinished(onRestored(announced));
    const { unmount } = render(<Bin />);
    await press("恢复 计划.docx");
    await sent.promise;
    unmount();
    receipt.resolve();
    await waitFor(() => expect(announced).toHaveBeenCalledExactlyOnceWith(ownSpace.id));
  });

  it("restores the rest of a selection after the window closed", async () => {
    const { restores } = serve(all);
    const closed = deferred();
    // serve answers each restore, once the window has closed.
    server.use(http.untyped.post("/api/v1/trash/:trashId/restore", () => closed.promise));
    const { unmount } = render(<Bin />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "全选" }));
    await press("恢复");
    await screen.findByText(/^正在恢复/);
    unmount();
    closed.resolve();
    await waitFor(() => expect(restores.map(({ trashId }) => trashId)).toEqual(all.map(({ id }) => id)));
  });

  const restored = restoredAs(plan, plan.name, { parentId: project.id });
  const replacement = { ...project, id: "folder:replacement" };
  const namesakeIn = ({ id: parentId }: FileEntry) =>
    entry(plan.name, { id: "file:other", spaceId: ownSpace.id, parentId });
  it.each([
    { opens: "the root", space: sharedSpace, place: "共享空间根目录", entries: [docs, project], folders: [] },
    {
      opens: "the folder it came from",
      parentId: project.id,
      entries: [docs, project, restored],
      folders: [docs, project],
    },
    {
      opens: "nothing while a folder cannot be read, then that folder on another try",
      parentId: project.id,
      entries: [docs, project, restored],
      interrupted: true,
      folders: [docs, project],
    },
    {
      opens: "that folder under its new name, not one that took the old name",
      parentId: project.id,
      entries: [docs, replacement, { ...project, name: "新项目" }, restored],
      path: "文档/新项目/计划.docx",
      folders: [docs, { ...project, name: "新项目" }],
    },
    {
      opens: "nothing when another folder is in its place",
      parentId: project.id,
      entries: [docs, replacement, namesakeIn(replacement)],
      path: "文档/项目/计划.docx",
    },
    {
      opens: "nothing when the item has left the folder since",
      parentId: project.id,
      entries: [docs, project, namesakeIn(project)],
    },
  ])("opens where the item went: $opens", async (went) => {
    const { space = ownSpace, place = "个人空间", parentId, path, interrupted, folders } = went;
    const shown = vi.fn();
    const item = { ...plan, spaceId: space.id };
    const { restores } = serve(
      [item],
      () => restoredAs(item, item.name, { parentId }),
      went.entries.map((listed) => ({ ...listed, spaceId: space.id })),
    );
    if (path)
      server.use(
        http.get("/api/v1/files/{fileId}/versions", ({ response }) =>
          response(200).json({ path, name: item.name, kind: "file", inSpace: true, versions: [] }),
        ),
      );
    if (interrupted)
      server.use(http.untyped.get("/api/v1/spaces/:spaceId/entries", failing(503, "unavailable"), { once: true }));
    render(<Bin onShowInFiles={shown} />);
    await press("恢复 计划.docx");
    expect(await screen.findByText(`已恢复“计划.docx”到 ${place}`)).toBeVisible();
    await press("打开恢复目录");
    if (interrupted || !folders) {
      expect(await screen.findByText("无法确认恢复位置，未打开文件管理")).toBeVisible();
      expect(shown).not.toHaveBeenCalled();
    }
    if (interrupted) await press("重新查找位置");
    if (folders)
      await waitFor(() =>
        expect(shown).toHaveBeenCalledExactlyOnceWith({
          spaceId: space.id,
          spaceKind: space.kind,
          folders: folders.map(({ id, name }) => ({ id, name })),
        }),
      );
    expect(restores).toHaveLength(1);
  });
});

describe("restoring to a name that is taken", () => {
  const asked = { trashId: plan.id, parentId: "", name: "计划.docx", conflict: "ask" };

  it("keeps both", async () => {
    const { restores } = serve([plan], (_id, body) =>
      body.conflict === "ask" ? "name_conflict" : restoredAs(plan, "计划 (恢复).docx", { parentId: project.id }),
    );
    render(<Bin />);
    await press("恢复 计划.docx");
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("原位置已有同名文件")).toBeVisible();
    expect(within(dialog).getByText("个人空间 / 文档 / 项目")).toBeVisible();
    const keep = within(dialog).getByRole("button", { name: /保留两者/ });
    expect(keep).toHaveTextContent("“计划 (恢复).docx”");
    expect(keep).toHaveFocus();
    await userEvent.click(keep);

    expect(await screen.findByText("已恢复“计划 (恢复).docx”到 个人空间")).toBeVisible();
    expect(restores).toEqual([asked, { ...asked, conflict: "rename" }]);
  });

  it("takes a name of the user's own, or replaces the file, which goes to the recycle bin", async () => {
    let listed = [plan];
    const { restores } = serve(
      () => listed,
      (_id, body) => {
        if (body.conflict === "ask") return "name_conflict";
        listed = [trashItem("计划.docx", { id: "trash:displaced", entryId: "file:displaced", sizeBytes: 700 })];
        return restoredAs(plan, "计划.docx", { replaced: true });
      },
    );
    render(<Bin />);
    await press("恢复 计划.docx");
    const rename = async (suggested: string, name: string) => {
      await answer(/改用其他名称/);
      const field = screen.getByRole("textbox", { name: "恢复后的名称" });
      expect(field).toHaveValue(suggested);
      await userEvent.clear(field);
      await userEvent.type(field, name);
      await answer("恢复");
    };
    await rename("计划 (恢复).docx", "计划 2.docx");
    expect(await screen.findByText("“计划 2.docx”也已存在")).toBeVisible();
    await rename("计划 2 (恢复).docx", "计划.docx");
    await answer(/替换/);

    expect(await screen.findByText("已恢复“计划.docx”到 个人空间根目录，原来的同名文件已移到回收站")).toBeVisible();
    expect(restores).toEqual([asked, { ...asked, name: "计划 2.docx" }, asked, { ...asked, conflict: "replace" }]);
    // The replaced file is listed in the recycle bin.
    await waitFor(() => expect(row("计划.docx")).toHaveTextContent("700 B"));
  });

  it.each([
    { how: "is refused", reply: failing(423, "volume_unavailable"), left: [plan], said: /^数据卷当前不可用/ },
    { how: "is lost", reply: () => HttpResponse.error(), left: [plan], said: unanswered },
    {
      how: "is lost after it took effect",
      reply: () => HttpResponse.error(),
      left: [photos],
      said: `恢复“计划.docx”：${unanswered}`,
    },
  ])("stays open while the item is in the bin when the answer to it $how", async ({ reply, left, said }) => {
    let listed = [plan];
    serve(
      () => listed,
      () => "name_conflict",
    );
    render(<Bin />);
    await press("恢复 计划.docx");
    await screen.findByRole("dialog", { name: "同名项目" });
    server.use(
      http.untyped.post("/api/v1/trash/:trashId/restore", () => {
        listed = left;
        return reply();
      }),
    );
    await answer(/保留两者/);
    expect(await screen.findByText(said)).toBeVisible();
    expect(screen.queryAllByRole("dialog")).toHaveLength(left.includes(plan) ? 1 : 0);
    if (left.includes(plan)) expect(screen.getByRole("button", { name: /保留两者/ })).toBeEnabled();
  });

  it("never offers to replace a folder", async () => {
    serve([photos], () => "name_conflict");
    render(<Bin />);
    await press("恢复 旅行照片");
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("原位置已有同名文件夹")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: /保留两者/ })).toHaveTextContent("“旅行照片 (恢复)”");
    expect(within(dialog).queryByRole("button", { name: /替换/ })).toBeNull();
    expect(within(dialog).getByText("文件夹不会被替换或合并。")).toBeVisible();
  });

  it("asks once for a selection, and keeps a folder beside the other when files are replaced", async () => {
    const { restores } = serve(all, (id, body) => {
      if (id !== notes.id && body.conflict === "ask") return "name_conflict";
      if (id === plan.id) return restoredAs(plan, "计划.docx", { replaced: true });
      if (id === photos.id) return restoredAs(photos, "旅行照片 (恢复)");
      return restoredAs(notes, "笔记.txt");
    });
    render(<Bin />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "全选" }));
    await press("恢复");

    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("2 个项目的原位置已有同名项目")).toBeVisible();
    expect(within(dialog).getAllByRole("listitem").map(nameOf)).toEqual(["计划.docx", "旅行照片"]);
    expect(dialog).toHaveTextContent("文件夹不会被替换，仍然保留两者");
    await answer("替换");

    expect(
      await screen.findByText("已恢复 3 项，其中 1 项改用了新名称、1 项替换了同名文件，原来的文件已移到回收站"),
    ).toBeVisible();
    expect(restores.map(({ trashId, conflict }) => [trashId, conflict])).toEqual([
      [plan.id, "ask"],
      [photos.id, "ask"],
      [notes.id, "ask"],
      [plan.id, "replace"],
      [photos.id, "rename"],
    ]);
  });

  it("leaves the skipped items of a selection in the bin, still selected, and says what failed", async () => {
    let listed = all;
    serve(
      () => listed,
      (id, { name }) => {
        if (id === photos.id) return "name_conflict";
        listed = [photos, notes];
        return restoredAs(plan, name);
      },
    );
    server.use(
      http.untyped.post("/api/v1/trash/:trashId/restore", ({ params }) =>
        params.trashId === notes.id ? failing(423, "volume_unavailable")() : undefined,
      ),
    );
    render(<Bin />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "全选" }));
    await press("恢复");
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("“旅行照片”的原位置已有同名项目")).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "替换" })).toBeNull();
    await answer("跳过");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "已恢复 1 项；跳过 1 项，仍在回收站中；1 项失败：数据卷当前不可用，请检查存储状态后重试",
    );
    await waitFor(() => expect(names()).toEqual(["旅行照片", "笔记.txt"]));
    expect(screen.getByRole("checkbox", { name: "选择 旅行照片" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 笔记.txt" })).not.toBeChecked();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "所选项目的操作" })).toBeNull());
  });
});

describe("deleting for good", () => {
  const emptyBin = async () => {
    await press("清空回收站");
    await answer("清空回收站");
  };

  it("asks first, for one item and for everything", async () => {
    const { purged } = serve(all);
    render(<Bin />);
    await press("永久删除 计划.docx");
    expect(await screen.findByRole("dialog", { name: "永久删除？" })).toHaveTextContent(
      "这个文件将被立即删除，无法再恢复。",
    );
    expect(purged).toEqual([]);
    await answer("永久删除");
    expect(await screen.findByText("已永久删除“计划.docx”")).toBeVisible();
    expect(purged).toEqual([plan.id]);

    await press("清空回收站");
    expect(await screen.findByRole("dialog", { name: "清空回收站？" })).toHaveTextContent(
      "全部 2 个项目（共 3.0 GiB）将被立即删除，无法再恢复。",
    );
    await answer("清空回收站");
    expect(await screen.findByText("回收站是空的")).toBeVisible();
    expect(purged).toEqual([plan.id, photos.id, notes.id]);
  });

  it("acts from a right-click on the item alone, or on the selection it is part of", async () => {
    const { restores, purged } = serve(all);
    render(<Bin />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "选择 计划.docx" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "选择 旅行照片" }));
    fireEvent.contextMenu(row("笔记.txt"));
    expect(await screen.findByRole("menuitem", { name: "打开原位置" })).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(screen.getByRole("menuitem", { name: "恢复" }));
    expect(await screen.findByText("已恢复“笔记.txt”到 个人空间根目录")).toBeVisible();
    expect(restores.map(({ trashId }) => trashId)).toEqual([notes.id]);

    fireEvent.contextMenu(row("计划.docx"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "永久删除 2 项" }));
    await screen.findByRole("dialog", { name: "永久删除 2 项？" });
    await answer("永久删除");
    expect(await screen.findByText("已永久删除 2 项")).toBeVisible();
    expect(purged).toEqual([plan.id, photos.id]);
  });

  it.each([
    ["永久删除 计划.docx", 403, "forbidden", "永久删除“计划.docx”：只有删除它的人可以恢复或永久删除"],
    [
      "清空回收站",
      423,
      "volume_unavailable",
      "永久删除“计划.docx”：数据卷当前不可用，请检查存储状态后重试；另有 1 项未尝试",
    ],
    ["永久删除 计划.docx", 500, "internal_error", `永久删除“计划.docx”：${unanswered}`],
    ["永久删除 计划.docx", 202, "accepted", `永久删除“计划.docx”：${unanswered}`],
    ["永久删除 旧方案", 202, "accepted", `永久删除“旧方案”：${unanswered}`],
  ])("claims nothing and sends nothing more when %s gets %s %s", async (button, status, code, said) => {
    serve([plan]);
    servePages(oldPage);
    const reply = vi.fn(failing(status, code));
    server.use(
      http.untyped.delete("/api/v1/trash/:trashId", reply),
      http.untyped.delete("/api/v1/workspace/trash/:pageId", reply),
    );
    render(<Bin workspace />);
    await press(button);
    await answer(/^(永久删除|清空回收站)$/);
    expect(await screen.findByText(said)).toBeVisible();
    expect(reply).toHaveBeenCalledOnce();
  });

  it("keeps a page that was restored and deleted again since, and lists its new deletion", async () => {
    serve([]);
    const store = servePages(oldPage);
    render(<Bin workspace />);
    await press("永久删除 旧方案");
    store.trash = [{ ...oldPage, deletedAt: at(-1 * day) }];
    await answer("永久删除");
    expect(await screen.findByText("永久删除“旧方案”：页面恢复后又被删除过，请核对回收站")).toBeVisible();
    await waitFor(() => expect(row("旧方案")).toHaveTextContent("剩余 29 天"));
    expect(store.trash).toHaveLength(1);
  });

  it("counts what was gone already as deleted, and stops at a deletion without an answer", async () => {
    const last = trashItem("留存.txt", { deletedAt: at(-29.5 * day) });
    let listed = [...all, last];
    serve(() => listed);
    const sent: string[] = [];
    const reread = deferred();
    server.use(
      http.untyped.get("/api/v1/trash", () => (sent.length ? reread.promise : undefined)),
      http.delete("/api/v1/trash/{trashId}", ({ params, response }) => {
        sent.push(params.trashId);
        if (params.trashId === plan.id) return response(204).empty();
        if (params.trashId === photos.id) return response(404).json(apiError("not_found"));
        listed = [last]; // The deletion took effect; its reply is lost.
        return response.untyped(HttpResponse.error());
      }),
    );
    render(<Bin />);
    await emptyBin();
    // Only what is known to be gone leaves the list before it is read again.
    await waitFor(() => expect(names()).toEqual(["笔记.txt", "留存.txt"]));
    reread.resolve();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `已永久删除 2 项；永久删除“笔记.txt”：${unanswered}；另有 1 项未尝试`,
    );
    await waitFor(() => expect(names()).toEqual(["留存.txt"]));
    expect(sent).toEqual([plan.id, photos.id, notes.id]);
  });

  it.each([
    {
      what: "goes on when the window is minimized and shown again",
      meanwhile: async ({ rerender }: RenderResult) => {
        rerender(<WindowedBin minimized />);
        await act(async () => {}); // The panel hears of the change in a microtask.
        rerender(<WindowedBin />);
        await act(async () => {});
      },
      deleted: 3,
      said: "已永久删除 3 项",
    },
    { what: "goes on when the window closes", meanwhile: ({ unmount }: RenderResult) => unmount(), deleted: 3 },
    {
      what: "stops when another deletion changes the list",
      meanwhile: () => act(announceTrashed),
      deleted: 1,
      said: "已永久删除 1 项；无法核对剩余项目；另有 2 项未尝试",
    },
    {
      what: "stops, claiming nothing, when the session ends",
      meanwhile: () => setSession(session({}, { csrfToken: "csrf-next" })),
      deleted: 1,
    },
  ])("$what while the bin is being emptied", async ({ meanwhile, deleted, said }) => {
    serve(all);
    const sent = deferred();
    const receipt = deferred();
    const purged: string[] = [];
    let reads = 0;
    server.use(
      http.get("/api/v1/trash", async ({ response }) => {
        if (++reads > 1) await delay("infinite");
        return response(200).json({ items: all });
      }),
      http.delete("/api/v1/trash/{trashId}", async ({ params, response }) => {
        purged.push(params.trashId);
        sent.resolve();
        await receipt.promise;
        await delay(20); // Long enough for a closed window to have dropped its lists.
        return response(204).empty();
      }),
    );
    const view = render(<WindowedBin />);
    await emptyBin();
    await sent.promise;
    await meanwhile(view);
    receipt.resolve();
    await waitFor(() => expect(screen.queryByText(/^正在永久删除/)).toBeNull());
    await waitFor(() => expect(purged).toEqual(all.slice(0, deleted).map(({ id }) => id)));
    expect(screen.queryByText(/^已永久删除/)?.textContent).toBe(said);
  });

  it("forgets a question and a selection whose item was restored and deleted again", async () => {
    let listed = [plan];
    const { purged } = serve(() => listed);
    render(<Bin />);
    const choose = await screen.findByRole("checkbox", { name: "选择 计划.docx" });
    await userEvent.click(choose);
    await press("永久删除 计划.docx");
    await screen.findByRole("dialog");
    listed = [{ ...plan, deletedAt: at(-500) }];
    act(announceTrashed);
    // The panel has heard of the change and not read the list yet.
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "永久删除" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(choose).not.toBeChecked();
    expect(purged).toEqual([]);
  });

  it("takes back the question about emptying the bin once something else is deleted", async () => {
    const { purged } = serve([plan]);
    render(<Bin />);
    await press("清空回收站");
    expect(await screen.findByRole("dialog", { name: "清空回收站？" })).toHaveTextContent("全部 1 个项目");
    act(announceTrashed);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(purged).toEqual([]);
  });
});

describe("a write without an answer when the bin cannot be read either", () => {
  const nothing = "没有收到 NAS 的答复，列表也没有更新";
  it.each([
    { act: "恢复 计划.docx", said: `恢复“计划.docx”：${nothing}`, writes: 1 },
    { act: "恢复", everything: true, said: `2 项${nothing}`, writes: 2 },
    {
      act: "永久删除",
      everything: true,
      confirm: true,
      said: `永久删除“计划.docx”：${nothing}；另有 1 项未尝试`,
      writes: 1,
    },
  ])("offers to read it again after $act: $said", async ({ act, everything, confirm, said, writes }) => {
    let listed = [plan, photos];
    let unreadable = false;
    serve(() => listed);
    const lost = vi.fn(() => {
      unreadable = true;
      return HttpResponse.error();
    });
    server.use(
      http.untyped.get("/api/v1/trash", () => (unreadable ? failing(503, "unavailable")() : undefined)),
      http.untyped.post("/api/v1/trash/:trashId/restore", lost),
      http.untyped.delete("/api/v1/trash/:trashId", lost),
    );
    render(<Bin />);
    const all = await screen.findByRole("checkbox", { name: "全选" });
    if (everything) await userEvent.click(all);
    await press(act);
    if (confirm) await answer(act);
    expect(await screen.findByText(said)).toBeVisible();
    unreadable = false;
    listed = [photos];
    await press("重新读取");
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
    expect(lost).toHaveBeenCalledTimes(writes);
  });
});

describe("trash model", () => {
  it.each([
    [30 * day, { short: "30 天", tone: "calm", left: 1 }],
    [7 * day + 1, { short: "8 天", tone: "calm" }],
    [7 * day, { short: "7 天", tone: "soon" }],
    [day, { short: "1 天内", tone: "urgent" }],
    [0, { short: "即将清理", tone: "urgent", left: 0 }],
  ])("words the time left and how urgent it is: %s ms", (left, expected) => {
    const now = Date.now();
    expect(expiryOf({ deletedAt: at(left - 30 * day), purgeAt: at(left) }, now)).toMatchObject(expected);
  });

  it("plans the coming days, to the last day anything is due", () => {
    const now = new Date();
    const due = (days: number, sizeBytes: number) => trashItem("a", { sizeBytes, purgeAt: at(days * day - 60_000) });
    const days = purgeSchedule([due(0, 10), due(3, 30), due(3, 20), due(40, 5)], now);
    expect(days).toHaveLength(41);
    expect(days.filter(({ count }) => count).map((due) => [due.offset, due.count, due.bytes, due.tone])).toEqual([
      [0, 1, 10, "urgent"],
      [3, 2, 50, "soon"],
      [40, 1, 5, "calm"],
    ]);
    expect(purgeSchedule([], now)).toHaveLength(31);
  });

  it.each([
    ["计划.docx", "file", "计划", ".docx", "计划 (恢复).docx"],
    ["v1.2 资料", "directory", "v1.2 资料", "", "v1.2 资料 (恢复)"],
    [".bashrc", "file", ".bashrc", "", ".bashrc (恢复)"],
  ] as const)("keeps the extension of %s apart, also in the name beside it", (name, kind, stem, extension, beside) => {
    expect(splitName(name, kind)).toEqual({ stem, extension });
    expect(restoredName(name, kind)).toBe(beside);
  });
});

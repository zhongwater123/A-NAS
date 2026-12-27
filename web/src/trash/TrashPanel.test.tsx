import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import * as productClient from "../api/client";
import type { Space, TrashItem } from "../api.generated";
import { announceTrashed, onRestored } from "../files/changes";
import { deleteFile } from "../files/mutationReceipts";
import { deferred } from "../test/deferred";
import { entry, filesHandlers, folder } from "../test/handlers/files";
import { type Restore, restoredAs, trashHandlers, trashItem } from "../test/handlers/trash";
import { other, reader, version, workspaceHandlers, workspacePage, workspaceStore } from "../test/handlers/workspace";
import { apiError, http, server } from "../test/server";
import { fixToday } from "../test/today";
import { expiryOf, groupItems, purgeSchedule, restoredName, sortItems, splitName } from "./model";
import { TrashPanel } from "./TrashPanel";

fixToday();

// Radix places its menus by watching their size, which jsdom cannot.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function trashInFiles(result: TrashItem) {
  server.use(http.delete("/api/v1/files/{fileId}", ({ response }) => response(200).json(result), { once: true }));
  return deleteFile(entry(result.name, { id: result.entryId, spaceId: result.spaceId, kind: result.kind }));
}

const personal: Space = {
  id: "space:personal",
  kind: "private",
  name: "owner",
  ownerUserId: "user:owner",
  createdAt: "2026-10-01T00:00:00Z",
};
const shared: Space = { id: "space:shared", kind: "shared", name: "Shared", createdAt: "2026-10-01T00:00:00Z" };
const day = 86_400_000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

function item(overrides: Partial<TrashItem>): TrashItem {
  return trashItem("计划.docx", {
    id: "trash:plan",
    entryId: "file:plan",
    spaceId: personal.id,
    sizeBytes: Math.round(2.3 * 1024 ** 2),
    originalPath: "文档/项目",
    deletedAt: at(-60_000),
    purgeAt: at(30 * day - 60_000),
    ...overrides,
  });
}

const plan = item({});
const photos = item({
  id: "trash:photos",
  entryId: "dir:photos",
  spaceId: shared.id,
  name: "旅行照片",
  kind: "directory",
  sizeBytes: 3 * 1024 ** 3,
  originalPath: "",
  deletedAt: at(-27 * day),
  purgeAt: at(3 * day),
});
const orphan = item({
  id: "trash:notes",
  entryId: "file:notes",
  name: "笔记.txt",
  sizeBytes: 900,
  originalPath: "旧项目",
  originalGone: true,
  deletedAt: at(-29.5 * day),
  purgeAt: at(0.5 * day),
});

// serve answers the recycle bin with items, or with what items returns at each
// read; the two spaces, the personal one holding 文档 but no 文档/项目; and
// restores through restore. It returns the restores and the items deleted
// for good.
function serve(items: TrashItem[] | (() => TrashItem[]), restore?: Restore) {
  const trash = trashHandlers(typeof items === "function" ? items : () => items, restore);
  server.use(
    ...filesHandlers({
      spaces: [personal, shared],
      entries: [folder("文档", { id: "dir:docs", spaceId: personal.id, modifiedAt: at(0) })],
    }),
    ...trash.handlers,
  );
  return trash;
}

function serveProject(restored: ReturnType<typeof restoredAs>) {
  server.use(
    ...filesHandlers({
      spaces: [personal, shared],
      entries: [
        folder("文档", { id: "dir:docs", spaceId: personal.id }),
        folder("项目", { id: "dir:project", parentId: "dir:docs", spaceId: personal.id }),
        restored,
      ],
    }),
  );
}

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

const rows = () => screen.getAllByRole("listitem");
const row = (name: string) => rows().find((element) => element.querySelector("strong")?.textContent === name)!;
const names = () => rows().map((element) => element.querySelector("strong")?.textContent);

// serveReads counts the reads of the files in the bin and answers them with
// what items says when each is asked for; the second waits for release.
function serveReads(items: () => TrashItem[]) {
  const asked = deferred();
  const released = deferred();
  const reads = { count: 0, second: asked.promise, release: released.resolve };
  server.use(
    http.get("/api/v1/trash", async ({ response }) => {
      const answer = response(200).json({ items: items() });
      if (++reads.count === 2) {
        asked.resolve();
        await released.promise;
      }
      return answer;
    }),
  );
  return reads;
}

describe("TrashPanel", () => {
  it("says where each item came from, what it holds, when it was deleted and when it goes", async () => {
    serve([plan, photos, orphan]);
    render(<Bin onShowInFiles={() => undefined} />);
    const card = await screen.findByRole("region", { name: "回收站项目" });
    const totals = screen.getByLabelText("回收站概况");
    expect(totals.textContent).toContain("3.0 GiB");
    expect(totals.textContent).toContain("3 项");
    expect(totals.textContent).toContain("2 项将在 7 天内清理");

    // Grouped by the day they were deleted, newest first.
    expect(
      within(card)
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual([
      expect.stringMatching(/^(今天|昨天)1 项$/),
      expect.stringMatching(/^\d+月\d+日.*1 项$/),
      expect.stringMatching(/^\d+月\d+日.*1 项$/),
    ]);
    expect(row("计划.docx").textContent).toContain("个人空间 / 文档 / 项目");
    expect(row("计划.docx").textContent).toContain("文档");
    expect(row("计划.docx").textContent).toContain("2.3 MiB");
    expect(row("计划.docx").textContent).toMatch(/删除于 \d\d:\d\d/);
    expect(row("计划.docx").textContent).toContain("剩余 30 天");
    expect(row("旅行照片").textContent).toContain("共享空间");
    expect(row("旅行照片").textContent).toContain("3.0 GiB");
    expect(row("旅行照片").textContent).toContain("剩余 3 天");
    expect(row("笔记.txt").textContent).toContain("个人空间 / 旧项目已不在");
    expect(row("笔记.txt").textContent).toContain("剩余 1 天内");

    // Sorting by expiry puts what goes first on top.
    const user = userEvent.setup();
    await user.click(within(totals).getByRole("button", { name: "2 项将在 7 天内清理" }));
    expect(names()).toEqual(["笔记.txt", "旅行照片", "计划.docx"]);
    expect(
      within(card)
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(["7 天内清理2 项", "更晚清理1 项"]);

    // By size, the largest first, in one group.
    await user.click(within(card).getByRole("button", { name: "排序" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "占用空间" }));
    expect(names()).toEqual(["旅行照片", "计划.docx", "笔记.txt"]);
    expect(within(card).queryAllByRole("heading", { level: 3 })).toEqual([]);
  });

  it("lists what 文件管理 deletes while the window is open, reading once for a batch", async () => {
    const items: TrashItem[] = [];
    const read = vi.fn(() => [...items]);
    serve(read);
    render(<Bin />);
    await screen.findByText("回收站是空的");
    items.push(plan);
    await trashInFiles(plan);
    items.push(photos);
    await trashInFiles(photos);
    await waitFor(() => expect(names()).toEqual(["计划.docx", "旅行照片"]));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads nothing while minimized and once when shown again", async () => {
    const items = [plan];
    const read = vi.fn(() => [...items]);
    serve(read);
    const frame = (hidden: boolean) => (
      <div data-window-id="trash" hidden={hidden}>
        <Bin />
      </div>
    );
    const { rerender } = render(frame(false));
    await waitFor(() => expect(names()).toEqual(["计划.docx"]));
    rerender(frame(true));
    items.push(photos);
    await trashInFiles(photos);
    await new Promise((resolve) => setTimeout(resolve, 600)); // Longer than the panel waits for a batch to end.
    expect(read).toHaveBeenCalledTimes(1);
    items.push(orphan); // Deleted over SMB, which no window hears.
    rerender(frame(false));
    await waitFor(() => expect(names()).toEqual(["计划.docx", "旅行照片", "笔记.txt"]));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows what each coming day deletes, and lists the items of a day", async () => {
    serve([plan, photos, orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    const days = within(await screen.findByRole("group", { name: "清理日程" })).getAllByRole("button");
    expect(days).toHaveLength(3);
    const last = days.at(-1)!;
    expect(last.getAttribute("aria-label")).toMatch(/清理 1 项，共 2\.3 MiB$/);
    await user.click(last);
    expect(names()).toEqual(["计划.docx"]);
    expect(last.getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByTitle("取消筛选"));
    expect(names()).toHaveLength(3);
  });

  it("finds items by name and by space", async () => {
    serve([plan, photos, orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await screen.findByRole("region", { name: "回收站项目" });
    await user.click(within(screen.getByRole("radiogroup", { name: "位置" })).getByRole("radio", { name: "共享空间" }));
    expect(names()).toEqual(["旅行照片"]);
    await user.click(within(screen.getByRole("radiogroup", { name: "位置" })).getByRole("radio", { name: "全部" }));
    await user.type(screen.getByRole("searchbox", { name: "搜索回收站" }), "笔记");
    expect(names()).toEqual(["笔记.txt"]);
    await user.type(screen.getByRole("searchbox", { name: "搜索回收站" }), "不存在");
    expect(screen.getByText("没有匹配的项目")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(names()).toHaveLength(3);
  });

  it("lists the shared pages alice uploaded or deleted, and restores or deletes them", async () => {
    serve([plan]);
    const store = workspaceStore();
    const mine = workspacePage("page_1", "需求文档", [version(1), version(2, { size: 3000 })]);
    const theirs = workspacePage("page_2", "别人的页面", [version(1, { savedBy: other })]);
    const old = workspacePage("page_3", "旧方案", [version(1)]);
    store.trash = [
      { page: theirs, deletedBy: other, deletedAt: at(-day) },
      { page: mine, deletedBy: reader, deletedAt: at(-2 * day) },
      { page: old, deletedBy: reader, deletedAt: at(-3 * day) },
    ];
    server.use(...workspaceHandlers(store));
    const opened = vi.fn();
    const user = userEvent.setup();
    render(<Bin workspace onOpenWorkspace={opened} />);
    await screen.findByRole("region", { name: "回收站项目" });

    // bob's page, which bob deleted, is in the workspace's own trash only.
    expect(names()).toEqual(["计划.docx", "需求文档", "旧方案"]);
    expect(row("需求文档").textContent).toContain("共享工作区 · 2 个版本");
    expect(row("需求文档").textContent).toContain("4.1 KiB");
    expect(row("需求文档").textContent).toContain("剩余 28 天");
    await user.click(
      within(screen.getByRole("radiogroup", { name: "位置" })).getByRole("radio", { name: "共享工作区" }),
    );
    expect(names()).toEqual(["需求文档", "旧方案"]);

    // Restoring puts the page back in the workspace with its versions.
    await user.click(screen.getByRole("button", { name: "恢复 需求文档" }));
    expect(await screen.findByText("已恢复“需求文档”到 共享工作区")).toBeTruthy();
    expect(store.pages.map((page) => page.id)).toEqual(["page_1"]);
    await user.click(screen.getByRole("button", { name: "打开共享工作区" }));
    expect(opened).toHaveBeenCalledOnce();
    await waitFor(() => expect(names()).toEqual(["旧方案"]));

    // Deleting it for good says the versions go with it.
    await user.click(screen.getByRole("button", { name: "永久删除 旧方案" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    expect(dialog.textContent).toContain("这个共享页面及其全部 1 个版本将被立即删除，无法再恢复。");
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    await waitFor(() => expect(store.trash.map((item) => item.page.id)).toEqual(["page_2"]));
    expect(await screen.findByText("已永久删除“旧方案”")).toBeTruthy();
  });

  it.each([
    ["drops a shared page deleted again before it was restored", false],
    ["keeps a shared page deleted again after it was restored", true],
    ["keeps an observed newer deletion if the confirmation read fails", true, true],
  ])(
    "reads the list again when it shows another deletion than the one undone: %s",
    async (_case, deletedAgain, failedRead = false) => {
      serve([plan]);
      const fileReads = serveReads(() => [plan]);
      fileReads.release();
      let pageReads = 0;
      const store = workspaceStore();
      const page = workspacePage("page_1", "需求文档", [version(1)]);
      store.trash = [{ page, deletedBy: reader, deletedAt: at(-day) }];
      server.use(...workspaceHandlers(store));
      // The restore answers late: the page was restored and deleted again
      // meanwhile, before or after the NAS carried this restore out.
      const posted = deferred();
      const receipt = deferred();
      const again = [{ page, deletedBy: other, deletedAt: at(-60_000) }];
      server.use(
        http.get("/api/v1/workspace/trash", ({ response }) => {
          pageReads++;
          if (failedRead && pageReads === 3) return response(503).json(apiError("workspace_unavailable"));
          return response(200).json({
            items: store.trash.map(({ deletedAt, deletedBy }) => ({
              id: page.id,
              title: page.title,
              createdBy: page.createdBy,
              deletedAt,
              deletedBy,
              purgeAt: at(29 * day),
              versions: 1,
              sizeBytes: 200,
            })),
          });
        }),
        http.post("/api/v1/workspace/trash/{pageId}/restore", async ({ response }) => {
          posted.resolve();
          await receipt.promise;
          store.trash = deletedAgain ? again : [];
          const { id, title, createdBy, createdAt, latest, presence } = page;
          return response(200).json({ id, title, createdBy, createdAt, latest, presence });
        }),
      );
      const user = userEvent.setup();
      render(<Bin workspace />);
      await user.click(await screen.findByRole("button", { name: "恢复 需求文档" }));
      await posted.promise;
      store.trash = again;
      const refresh = screen.getByRole("button", { name: "刷新" });
      await user.click(refresh);
      await waitFor(() => expect(pageReads).toBe(2));
      await waitFor(() => expect(refresh).toBeEnabled());

      receipt.resolve();
      expect(await screen.findByText("已恢复“需求文档”到 共享工作区")).toBeTruthy();
      if (failedRead) await screen.findByRole("alert");
      else await waitFor(() => expect(pageReads).toBe(3));
      expect(fileReads.count).toBe(2);
      await waitFor(() => expect(refresh).toBeEnabled());
      // The count, since a row that left the list fades out of it.
      expect(screen.getByLabelText("回收站概况").textContent).toContain(deletedAgain ? "2 项" : "1 项");
    },
  );

  it("reads nothing more once the recycle bin closes", async () => {
    serve([plan]);
    const reads = serveReads(() => [plan]);
    const posted = deferred();
    const receipt = deferred();
    const answered = deferred();
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ response }) => {
        posted.resolve();
        await receipt.promise;
        answered.resolve();
        return response(200).json(restoredAs(plan, plan.name));
      }),
    );
    const user = userEvent.setup();
    const { unmount } = render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    await posted.promise;
    await user.click(screen.getByRole("button", { name: "刷新" }));
    await reads.second;
    unmount();
    receipt.resolve();
    reads.release();
    await answered.promise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads.count).toBe(2);
  });

  it("lists the files when the shared pages cannot be read", async () => {
    serve([plan]);
    server.use(
      http.get("/api/v1/workspace/trash", ({ response }) => response(503).json(apiError("workspace_unavailable"))),
    );
    render(<Bin workspace />);
    expect(
      await screen.findByText("无法读取共享工作区的页面：共享工作区暂时不可用（数据盘未就绪），请稍后再试"),
    ).toBeTruthy();
    expect(names()).toEqual(["计划.docx"]);
  });

  it("does not call the bin empty when the shared pages could not be read", async () => {
    serve([]);
    server.use(
      http.get("/api/v1/workspace/trash", ({ response }) => response(503).json(apiError("workspace_unavailable"))),
    );
    render(<Bin workspace />);
    expect(await screen.findByText(/^无法读取共享工作区的页面：/)).toBeTruthy();
    expect(screen.queryByText("回收站是空的")).toBeNull();
  });

  it("keeps the shared pages when a read started before them answers last", async () => {
    // The window opens before the desktop knows that alice uses 共享工作区:
    // the original file read should not be restarted or get to replace the pages.
    serve([plan]);
    const asked = deferred();
    const held = deferred();
    let reads = 0;
    let firstAnswered = false;
    server.use(
      http.get("/api/v1/trash", async ({ response }) => {
        reads += 1;
        if (reads === 1) {
          asked.resolve();
          await held.promise;
          firstAnswered = true;
        }
        return response(200).json({ items: [plan] });
      }),
    );
    const store = workspaceStore();
    store.trash = [{ page: workspacePage("page_1", "需求文档", [version(1)]), deletedBy: reader, deletedAt: at(-day) }];
    server.use(...workspaceHandlers(store));
    const { rerender } = render(<Bin />);
    await asked.promise;
    rerender(<Bin workspace />);
    expect(await screen.findByText("需求文档")).toBeVisible();
    expect(names()).toEqual(["需求文档"]);
    held.resolve();
    await waitFor(() => expect(firstAnswered).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(names()).toEqual(["计划.docx", "需求文档"]);
    expect(reads).toBe(1);
  });

  it("drops shared pages and their confirmation on access loss even if the file refresh fails", async () => {
    serve([plan]);
    const store = workspaceStore();
    store.trash = [{ page: workspacePage("page_1", "需求文档", [version(1)]), deletedBy: reader, deletedAt: at(-day) }];
    server.use(...workspaceHandlers(store));
    const user = userEvent.setup();
    const { rerender } = render(<Bin workspace />);
    await user.click(await screen.findByRole("button", { name: "永久删除 需求文档" }));
    await screen.findByRole("dialog");
    server.use(http.untyped.get("/api/v1/trash", () => HttpResponse.error()));
    rerender(<Bin />);
    expect(screen.queryByRole("dialog")).toBeNull();
    announceTrashed();
    await screen.findByRole("alert");
    expect(names()).toEqual(["计划.docx"]);
    expect(screen.queryByText("需求文档")).toBeNull();
  });

  it("keeps the files and what is picked when the first read with the shared pages fails", async () => {
    serve([plan, photos]);
    const { rerender } = render(<Bin />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("checkbox", { name: "选择 旅行照片" }));
    server.use(
      http.get("/api/v1/workspace/trash", ({ response }) => response(503).json(apiError("workspace_unavailable"))),
    );
    rerender(<Bin workspace />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(names()).toEqual(["计划.docx", "旅行照片"]);
    expect(screen.getByRole("checkbox", { name: "选择 旅行照片" })).toBeChecked();
  });

  it("restores to the original folder at once and shows where it went", async () => {
    const shown = vi.fn();
    const receipt = restoredAs(plan, plan.name, { parentId: "dir:project" });
    const { restores } = serve([plan, photos], () => receipt);
    serveProject(receipt);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={shown} />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    expect(await screen.findByText("已恢复“计划.docx”到 个人空间")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(restores).toEqual([{ trashId: plan.id, parentId: "", name: "计划.docx", conflict: "ask" }]);
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
    await user.click(screen.getByRole("button", { name: "打开恢复目录" }));
    await waitFor(() =>
      expect(shown).toHaveBeenCalledWith({
        spaceId: personal.id,
        spaceKind: "private",
        folders: [
          { id: "dir:docs", name: "文档" },
          { id: "dir:project", name: "项目" },
        ],
      }),
    );
  });

  it("keeps both when the name is taken where the item goes back", async () => {
    const shown = vi.fn();
    const receipt = restoredAs(plan, "计划 (恢复).docx", { parentId: "dir:project", modifiedAt: at(0) });
    const { restores } = serve([plan], (_id, body) => (body.conflict === "ask" ? "name_conflict" : receipt));
    serveProject(receipt);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={shown} />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));

    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("原位置已有同名文件")).toBeTruthy();
    expect(within(dialog).getByText("个人空间 / 文档 / 项目")).toBeTruthy();
    const choices = within(dialog).getByRole("group", { name: "同名项目" });
    const keep = within(choices).getByRole("button", { name: /保留两者/ });
    expect(keep.textContent).toContain("“计划 (恢复).docx”");
    expect(document.activeElement).toBe(keep);
    await user.click(keep);

    expect(await screen.findByText("已恢复“计划 (恢复).docx”到 个人空间")).toBeTruthy();
    expect(restores).toEqual([
      { trashId: plan.id, parentId: "", name: "计划.docx", conflict: "ask" },
      { trashId: plan.id, parentId: "", name: "计划.docx", conflict: "rename" },
    ]);
    expect(screen.getByText("回收站是空的")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "打开恢复目录" }));
    await waitFor(() =>
      expect(shown).toHaveBeenCalledWith({
        spaceId: personal.id,
        spaceKind: "private",
        folders: [
          { id: "dir:docs", name: "文档" },
          { id: "dir:project", name: "项目" },
        ],
      }),
    );
  });

  it("replaces the file of that name, which goes to the recycle bin, or takes a name of the user's own", async () => {
    let listed = [plan];
    const { restores } = serve(
      () => listed,
      (_id, body) => {
        if (body.conflict === "ask") return "name_conflict";
        listed = [
          item({
            id: "trash:displaced",
            entryId: "file:displaced",
            name: "计划.docx",
            deletedAt: at(0),
            purgeAt: at(30 * day),
          }),
        ];
        return restoredAs(plan, "计划.docx", { modifiedAt: at(0), replaced: true });
      },
    );
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    const choices = within(dialog).getByRole("group", { name: "同名项目" });

    // Another name of one's own goes back through the name field.
    await user.click(within(choices).getByRole("button", { name: /改用其他名称/ }));
    expect((within(dialog).getByRole("textbox", { name: "恢复后的名称" }) as HTMLInputElement).value).toBe(
      "计划 (恢复).docx",
    );
    await user.clear(within(dialog).getByRole("textbox", { name: "恢复后的名称" }));
    await user.type(within(dialog).getByRole("textbox", { name: "恢复后的名称" }), "计划 2.docx");
    await user.click(within(dialog).getByRole("button", { name: "恢复" }));
    expect(await within(dialog).findByText("“计划 2.docx”也已存在")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: /改用其他名称/ }));
    await user.clear(within(dialog).getByRole("textbox", { name: "恢复后的名称" }));
    await user.type(within(dialog).getByRole("textbox", { name: "恢复后的名称" }), "计划.docx");
    await user.click(within(dialog).getByRole("button", { name: "恢复" }));
    await user.click(
      within(await within(dialog).findByRole("group", { name: "同名项目" })).getByRole("button", { name: /替换/ }),
    );

    expect(await screen.findByText("已恢复“计划.docx”到 个人空间根目录，原来的同名文件已移到回收站")).toBeTruthy();
    expect(restores).toEqual([
      { trashId: plan.id, parentId: "", name: "计划.docx", conflict: "ask" },
      { trashId: plan.id, parentId: "", name: "计划 2.docx", conflict: "ask" },
      { trashId: plan.id, parentId: "", name: "计划.docx", conflict: "ask" },
      { trashId: plan.id, parentId: "", name: "计划.docx", conflict: "replace" },
    ]);
    // The replaced file is listed in the recycle bin.
    await waitFor(() => expect(names()).toEqual(["计划.docx"]));
    expect(within(row("计划.docx")).getByRole("button", { name: "恢复 计划.docx" })).toBeTruthy();
  });

  it("never offers to replace with a folder", async () => {
    serve([photos], () => "name_conflict");
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "恢复 旅行照片" }));
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("原位置已有同名文件夹")).toBeTruthy();
    const choices = within(dialog).getByRole("group", { name: "同名项目" });
    expect(within(choices).getByRole("button", { name: /保留两者/ }).textContent).toContain("“旅行照片 (恢复)”");
    expect(within(choices).queryByRole("button", { name: /替换/ })).toBeNull();
    expect(choices.textContent).toContain("文件夹不会被替换或合并。");
  });

  it("opens an item's original folder in the file manager", async () => {
    const shown = vi.fn();
    serve([plan, orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={shown} />);
    await user.click(await screen.findByRole("button", { name: "在文件管理中打开 个人空间 / 文档 / 项目" }));
    await waitFor(() =>
      expect(shown).toHaveBeenCalledWith({
        spaceId: personal.id,
        spaceKind: "private",
        folders: [{ id: "dir:docs", name: "文档" }],
      }),
    );
    // A folder that is gone cannot be opened.
    expect(within(row("笔记.txt")).queryByRole("button", { name: /在文件管理中打开/ })).toBeNull();
  });

  it("takes a restored item off the list without reading the list again", async () => {
    serve([plan, photos]);
    const reads = serveReads(() => [plan, photos]);
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads.count).toBe(1);
  });

  it("does not put an already-admitted restored item back when an earlier refresh arrives late", async () => {
    let current = [plan, photos];
    serve(() => current);
    const held = deferred();
    const release = deferred();
    const aborted = deferred();
    const staleReturned = deferred<TrashItem[]>();
    let reads = 0;
    server.use(
      http.get("/api/v1/trash", async ({ request, response }) => {
        const listed = [...current];
        if (++reads === 2) {
          request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
          held.resolve();
          await release.promise;
          staleReturned.resolve(listed);
        }
        return response(200).json({ items: listed });
      }),
    );
    const posted = deferred();
    const receipt = deferred();
    let writes = 0;
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ response }) => {
        writes++;
        posted.resolve();
        await receipt.promise;
        current = current.filter((item) => item.id !== plan.id);
        return response(200).json(restoredAs(plan, plan.name));
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    await posted.promise;
    current = [...current, orphan];
    await user.click(screen.getByRole("button", { name: "刷新" }));
    await held.promise;
    receipt.resolve();
    const confirmation = "已恢复“计划.docx”到 个人空间根目录";
    try {
      await screen.findByText(confirmation);
      await waitFor(() => expect(names()).toEqual(["旅行照片", "笔记.txt"]));
      await aborted.promise;
      await act(async () => {
        release.resolve();
        expect((await staleReturned.promise).map(({ id }) => id)).toContain(plan.id);
      });
      expect(names()).toEqual(["旅行照片", "笔记.txt"]);
      expect(screen.queryByRole("button", { name: "恢复 计划.docx" })).not.toBeInTheDocument();
      expect(screen.getAllByText(confirmation)).toHaveLength(1);
      expect(writes).toBe(1);
      expect(reads).toBe(3);
    } finally {
      release.resolve();
    }
  });

  it("keeps an old list visible on 503 but requires a fresh read and another restore gesture", async () => {
    const { restores } = serve([plan, photos]);
    const user = userEvent.setup();
    render(<Bin />);
    const restore = await screen.findByRole("button", { name: "恢复 计划.docx" });
    server.use(
      http.get(
        "/api/v1/trash",
        ({ response }) => response.untyped(HttpResponse.json(apiError("volume_unavailable"), { status: 503 })),
        { once: true },
      ),
    );
    await user.click(screen.getByRole("button", { name: "刷新" }));
    const failed = "无法读取回收站文件：数据卷当前不可用，请检查存储状态后重试";
    expect(await screen.findByText(failed)).toBeTruthy();
    expect(names()).toEqual(["计划.docx", "旅行照片"]);
    await user.click(restore);
    expect(restores).toEqual([]);
    await user.click(screen.getByRole("button", { name: "重试文件" }));
    await waitFor(() => expect(restore).toBeEnabled());
    expect(restores).toEqual([]);
    await user.click(restore);
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
    expect(restores).toHaveLength(1);
  });

  it("says beforehand that an item whose folder is gone goes to the space root", async () => {
    serve([orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await screen.findByRole("region", { name: "回收站项目" });
    expect(within(row("笔记.txt")).getByTitle("原文件夹已不在，恢复后放在个人空间")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "恢复 笔记.txt" }));
    expect(await screen.findByText("已恢复“笔记.txt”到 个人空间根目录")).toBeTruthy();
  });

  it("keeps only the selected items that still exist after refresh", async () => {
    let items = [plan, photos];
    serve(() => items);
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    items = [orphan, photos];
    await user.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByTitle(orphan.name);
    expect(screen.getByRole("toolbar", { name: "所选项目的操作" }).textContent).toContain("已选 1 项");
    expect(within(row(photos.name)).getByRole("checkbox")).toBeChecked();
    expect(within(row(orphan.name)).getByRole("checkbox")).not.toBeChecked();
  });

  it("restores a selection and asks once what to do with the items whose name is taken", async () => {
    const { restores } = serve([plan, photos, orphan], (id, body) => {
      if (id !== orphan.id && body.conflict === "ask") return "name_conflict";
      if (id === plan.id) return restoredAs(plan, "计划.docx", { replaced: true });
      if (id === photos.id) return restoredAs(photos, "旅行照片 (恢复)");
      return restoredAs(orphan, "笔记.txt");
    });
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await screen.findByRole("region", { name: "回收站项目" });
    await user.click(screen.getByRole("checkbox", { name: "全选" }));
    const toolbar = screen.getByRole("toolbar", { name: "所选项目的操作" });
    expect(toolbar.textContent).toContain("已选 3 项");
    await user.click(within(toolbar).getByRole("button", { name: "恢复" }));

    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("2 个项目的原位置已有同名项目")).toBeTruthy();
    expect(
      within(dialog)
        .getAllByRole("listitem")
        .map((element) => element.querySelector("strong")?.textContent),
    ).toEqual(["计划.docx", "旅行照片"]);
    expect(dialog.textContent).toContain("文件夹不会被替换，仍然保留两者");
    await user.click(within(dialog).getByRole("button", { name: "替换" }));

    expect(
      await screen.findByText("已恢复 3 项，其中 1 项改用了新名称、1 项替换了同名文件，原来的文件已移到回收站"),
    ).toBeTruthy();
    expect(restores.map(({ trashId, conflict }) => [trashId, conflict])).toEqual([
      ["trash:plan", "ask"],
      ["trash:photos", "ask"],
      ["trash:notes", "ask"],
      ["trash:plan", "replace"],
      ["trash:photos", "rename"],
    ]);
  });

  it("leaves the skipped items in the recycle bin, still selected", async () => {
    serve([plan, photos, orphan], (id, body) =>
      id === photos.id && body.conflict === "ask"
        ? "name_conflict"
        : restoredAs(id === plan.id ? plan : orphan, body.name, { modifiedAt: at(0) }),
    );
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await screen.findByRole("region", { name: "回收站项目" });
    await user.click(screen.getByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );

    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(within(dialog).getByText("“旅行照片”的原位置已有同名项目")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "替换" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "跳过" }));

    expect(await screen.findByText("已恢复 2 项；跳过 1 项，仍在回收站中")).toBeTruthy();
    await waitFor(() => expect(names()).toEqual(["旅行照片"]));
    expect(screen.getByRole("checkbox", { name: "选择 旅行照片" }).getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "所选项目的操作" })).toBeNull());
  });

  it("selects by a click on the row, a range with Shift and everything with Ctrl+A", async () => {
    serve([plan, photos, orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await screen.findByRole("region", { name: "回收站项目" });
    const checked = () =>
      screen
        .getAllByRole("checkbox", { name: /^选择 / })
        .filter((box) => box.getAttribute("aria-checked") === "true")
        .map((box) => box.getAttribute("aria-label"));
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
    expect(screen.getByRole("toolbar", { name: "所选项目的操作" }).textContent).toContain("已选 3 项");

    // Delete asks before deleting the selection for good.
    await user.keyboard("{Delete}");
    expect(await screen.findByRole("dialog", { name: "永久删除 3 项？" })).toBeTruthy();
  });

  it("offers the same from a right-click, for the item or the selection it is part of", async () => {
    const { restores } = serve([plan, photos, orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await screen.findByRole("region", { name: "回收站项目" });
    fireEvent.contextMenu(row("笔记.txt"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "打开原位置" }).getAttribute("aria-disabled")).toBe("true");
    await user.click(within(menu).getByRole("menuitem", { name: "恢复" }));
    expect(await screen.findByText("已恢复“笔记.txt”到 个人空间根目录")).toBeTruthy();
    expect(restores.map((restore) => restore.trashId)).toEqual([orphan.id]);

    await user.click(screen.getByRole("checkbox", { name: "全选" }));
    fireEvent.contextMenu(row("计划.docx"));
    await user.click(await screen.findByRole("menuitem", { name: "永久删除 2 项" }));
    expect(await screen.findByRole("dialog", { name: "永久删除 2 项？" })).toBeTruthy();
  });

  it("asks before deleting for good, one item, a selection or everything", async () => {
    const { purged } = serve([plan, photos, orphan]);
    const user = userEvent.setup();
    render(<Bin onShowInFiles={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
    let dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    expect(within(dialog).getByText("这个文件将被立即删除，无法再恢复。")).toBeTruthy();
    expect(purged).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    expect(await screen.findByText("已永久删除“计划.docx”")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "清空回收站" }));
    dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
    expect(within(dialog).getByText(/全部 2 个项目（共 3.0 GiB）将被立即删除/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "清空回收站" }));
    expect(await screen.findByText("回收站是空的")).toBeTruthy();
    expect(purged).toEqual([plan, photos, orphan].map((entry) => entry.id));
  });

  it.each([
    ["a lost response leaves the item in the bin", () => HttpResponse.error(), true],
    [
      "a server error can leave the item absent",
      () => HttpResponse.json(apiError("internal_error"), { status: 500 }),
      false,
    ],
    ["another 2xx does not confirm deletion", () => HttpResponse.json({}, { status: 202 }), true],
  ] as const)("reports each part of a stopped purge: %s", async (_case, failure, remains) => {
    const final = item({ id: "trash:keep", entryId: "file:keep", name: "留存.txt", deletedAt: at(-29.8 * day) });
    let listed = [plan, photos, orphan, final];
    const deletes: string[] = [];
    serve(() => listed);
    const reads = serveReads(() => listed);
    server.use(
      http.delete("/api/v1/trash/{trashId}", ({ params, response }) => {
        deletes.push(params.trashId);
        if (params.trashId === plan.id || params.trashId === photos.id || (params.trashId === orphan.id && !remains)) {
          listed = listed.filter((entry) => entry.id !== params.trashId);
        }
        if (params.trashId === plan.id) return response(204).empty();
        if (params.trashId === photos.id) return response(404).json(apiError("not_found"));
        return response.untyped(failure());
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "清空回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
    await user.click(within(dialog).getByRole("button", { name: "清空回收站" }));
    const summary = "已永久删除 1 项；1 项已不在回收站；“笔记.txt”的永久删除结果未确认，请核对回收站；另有 1 项未尝试";
    try {
      expect(await screen.findByText(summary)).toBeTruthy();
      await reads.second;
      await waitFor(() => expect(names()).toEqual(["笔记.txt", "留存.txt"]));
    } finally {
      reads.release();
    }
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    expect(names()).toEqual(remains ? ["笔记.txt", "留存.txt"] : ["留存.txt"]);
    expect(screen.getByText(summary)).toBeTruthy();
    expect(deletes).toEqual([plan.id, photos.id, orphan.id]);
    expect(reads.count).toBe(2);
  });

  it.each([
    [404, "“旧方案”已不在回收站", 1],
    [202, "“旧方案”的永久删除结果未确认，请核对回收站", 2],
  ] as const)("does not claim a shared page was purged on %s", async (status, summary, count) => {
    serve([]);
    const page = {
      id: "page_3",
      title: "旧方案",
      createdBy: reader,
      deletedBy: reader,
      deletedAt: at(-day),
      purgeAt: at(29 * day),
      versions: 1,
      sizeBytes: 100,
    };
    let listed = [page];
    const deletes: string[] = [];
    let reads = 0;
    server.use(
      http.get("/api/v1/workspace/trash", ({ response }) => {
        reads++;
        return response(200).json({ items: listed });
      }),
      http.delete("/api/v1/workspace/trash/{pageId}", ({ params, response }) => {
        deletes.push(params.pageId);
        listed = [];
        return status === 404
          ? response(404).json(apiError("not_found"))
          : response.untyped(HttpResponse.json({}, { status }));
      }),
    );
    const user = userEvent.setup();
    render(<Bin workspace />);
    await user.click(await screen.findByRole("button", { name: "永久删除 旧方案" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    expect(await screen.findByText(summary)).toBeTruthy();
    expect(await screen.findByText("回收站是空的")).toBeTruthy();
    expect(screen.queryByText("已永久删除“旧方案”")).toBeNull();
    expect(deletes).toEqual([page.id]);
    expect(reads).toBe(count);
  });

  it("purges only the page deletion and version count the member confirmed, then rereads on conflict", async () => {
    serve([]);
    const page = {
      id: "page_3",
      title: "旧方案",
      createdBy: reader,
      deletedBy: reader,
      deletedAt: "2026-12-24T15:00:00.123456789Z",
      purgeAt: at(29 * day),
      versions: 3,
      sizeBytes: 100,
    };
    let listed = page;
    const requests: string[][] = [];
    server.use(
      http.get("/api/v1/workspace/trash", ({ response }) => response(200).json({ items: [listed] })),
      http.delete("/api/v1/workspace/trash/{pageId}", ({ params, query, response }) => {
        requests.push([params.pageId, query.get("deletedAt") ?? "", query.get("versions") ?? ""]);
        listed = { ...page, versions: 4, deletedAt: at(-day), title: "新版方案" };
        return response(409).json(apiError("trash_changed"));
      }),
    );
    const user = userEvent.setup();
    render(<Bin workspace />);
    await user.click(await screen.findByRole("button", { name: "永久删除 旧方案" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    expect(await screen.findByText(/无法永久删除“旧方案”：回收站内容已变更/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "永久删除 新版方案" })).toBeTruthy();
    expect(requests).toEqual([[page.id, page.deletedAt, "3"]]);
  });

  it.each([
    [403, "forbidden", "只有删除它的人可以恢复或永久删除"],
    [423, "volume_unavailable", "数据卷当前不可用，请检查存储状态后重试"],
  ] as const)("reports a received %s as a refusal and leaves later items alone", async (status, code, reason) => {
    serve([plan, photos]);
    const reads = serveReads(() => [plan, photos]);
    reads.release();
    const deletes: string[] = [];
    server.use(
      http.delete("/api/v1/trash/{trashId}", ({ params, response }) => {
        deletes.push(params.trashId);
        return response(status).json(apiError(code));
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "清空回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
    await user.click(within(dialog).getByRole("button", { name: "清空回收站" }));
    expect(await screen.findByText(`无法永久删除“计划.docx”：${reason}；另有 1 项未尝试`)).toBeTruthy();
    expect(names()).toEqual(["计划.docx", "旅行照片"]);
    expect(deletes).toEqual([plan.id]);
    expect(reads.count).toBe(1);
  });

  it("keeps an unconfirmed purge unconfirmed after the list fails and later reads empty", async () => {
    serve([plan]);
    const deletes: string[] = [];
    let reads = 0;
    server.use(
      http.get("/api/v1/trash", ({ response }) => {
        reads++;
        if (reads === 2) return response.untyped(HttpResponse.error());
        return response(200).json({ items: reads === 1 ? [plan] : [] });
      }),
      http.delete("/api/v1/trash/{trashId}", ({ params, response }) => {
        deletes.push(params.trashId);
        return response.untyped(HttpResponse.error());
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    const summary = "“计划.docx”的永久删除结果未确认，请核对回收站";
    expect(await screen.findByText(summary)).toBeTruthy();
    expect(await screen.findByText("无法读取回收站文件：网络连接中断，请检查网络后重试")).toBeTruthy();
    expect(names()).toEqual(["计划.docx"]);
    expect(screen.queryByText("回收站是空的")).toBeNull();
    await user.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("回收站是空的")).toBeTruthy();
    expect(screen.getByText(summary)).toBeTruthy();
    expect(screen.queryByText("已永久删除“计划.docx”")).toBeNull();
    expect(reads).toBe(3);
    expect(deletes).toEqual([plan.id]);
  });

  it("does not call the cached list empty when a read fails after removing its last confirmed item", async () => {
    serve([plan]);
    const deletes: string[] = [];
    const receipt = deferred();
    let reads = 0;
    server.use(
      http.get("/api/v1/trash", ({ response }) => {
        if (++reads > 1) return response.untyped(HttpResponse.error());
        return response(200).json({ items: [plan] });
      }),
      http.delete("/api/v1/trash/{trashId}", async ({ params, response }) => {
        deletes.push(params.trashId);
        await receipt.promise;
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    // The list fails to refresh while the deletion is still on its way.
    announceTrashed();
    const failure = "无法读取回收站文件：网络连接中断，请检查网络后重试";
    expect(await screen.findByText(failure)).toBeTruthy();
    receipt.resolve();
    expect(await screen.findByText("已永久删除“计划.docx”")).toBeTruthy();
    await waitFor(() => expect(reads).toBe(3));
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    expect(screen.getByText(failure)).toBeTruthy();
    expect(screen.queryByText("回收站是空的")).toBeNull();
    expect(deletes).toEqual([plan.id]);
  });

  it("stops the remaining purge when its session guard is retired", async () => {
    let active = true;
    const watch = vi.spyOn(productClient, "watchSession").mockReturnValue(() => active);
    const sent = deferred();
    const receipt = deferred();
    const deletes: string[] = [];
    serve([plan, photos]);
    const reads = serveReads(() => [plan, photos]);
    reads.release();
    server.use(
      http.delete("/api/v1/trash/{trashId}", async ({ params, response }) => {
        deletes.push(params.trashId);
        sent.resolve();
        await receipt.promise;
        return response(204).empty();
      }),
    );
    try {
      const user = userEvent.setup();
      render(<Bin />);
      await user.click(await screen.findByRole("button", { name: "清空回收站" }));
      const dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
      await user.click(within(dialog).getByRole("button", { name: "清空回收站" }));
      await sent.promise;
      expect(deletes).toEqual([plan.id]);

      active = false;
      receipt.resolve();
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
      expect(deletes).toEqual([plan.id]);
      expect(reads.count).toBe(1);
      expect(screen.queryByText(/已永久删除/)).toBeNull();
    } finally {
      receipt.resolve();
      watch.mockRestore();
    }
  });

  it("is empty with a word on how long items stay", async () => {
    serve([]);
    render(<Bin onShowInFiles={() => undefined} />);
    expect(await screen.findByText("回收站是空的")).toBeTruthy();
    expect(screen.queryByText(/保留 30 天/)).toBeNull();
    expect(screen.getByText(/到期前可以恢复/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /清空回收站/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("trash model", () => {
  it("words the time left and how urgent it is", () => {
    const now = Date.parse("2026-10-13T10:00:00Z");
    expect(expiryOf({ deletedAt: "2026-10-13T10:00:00Z", purgeAt: "2026-11-12T10:00:00Z" }, now)).toMatchObject({
      label: "30 天后清理",
      short: "30 天",
      tone: "calm",
      left: 1,
    });
    expect(expiryOf({ deletedAt: "2026-09-18T10:00:00Z", purgeAt: "2026-10-18T10:00:00Z" }, now)).toMatchObject({
      short: "5 天",
      tone: "soon",
    });
    expect(expiryOf({ deletedAt: "2026-09-13T20:00:00Z", purgeAt: "2026-10-13T20:00:00Z" }, now)).toMatchObject({
      short: "1 天内",
      tone: "urgent",
    });
    expect(expiryOf({ deletedAt: "2026-09-13T09:00:00Z", purgeAt: "2026-10-13T09:00:00Z" }, now)).toMatchObject({
      short: "即将清理",
      tone: "urgent",
      left: 0,
    });
  });

  it("groups by the day of deletion", () => {
    const now = new Date(2026, 9, 13, 18, 0);
    const groups = groupItems(
      [
        item({ id: "a", deletedAt: new Date(2026, 9, 13, 9).toISOString() }),
        item({ id: "b", deletedAt: new Date(2026, 9, 13, 8).toISOString() }),
        item({ id: "c", deletedAt: new Date(2026, 9, 12, 23).toISOString() }),
        item({ id: "d", deletedAt: new Date(2026, 9, 2, 10).toISOString() }),
      ],
      "deleted",
      now,
    );
    expect(groups.map((group) => [group.label, group.items.map((entry) => entry.id)])).toEqual([
      ["今天", ["a", "b"]],
      ["昨天", ["c"]],
      ["10月2日 周五", ["d"]],
    ]);
  });

  it("sorts by size, plans the coming days and keeps the extension of a name apart", () => {
    const now = new Date(2026, 9, 13, 18, 0);
    const due = (days: number) => new Date(2026, 9, 13 + days, 9).toISOString();
    const list = [
      item({ id: "a", sizeBytes: 10, purgeAt: due(0) }),
      item({ id: "b", sizeBytes: 30, purgeAt: due(3) }),
      item({ id: "c", sizeBytes: 20, purgeAt: due(3) }),
      item({ id: "d", sizeBytes: 5, purgeAt: due(40) }),
    ];
    expect(sortItems(list, "size").map((entry) => entry.id)).toEqual(["b", "c", "a", "d"]);
    const days = purgeSchedule(list, now);
    // To the last day anything is due; the item already due counts as due today.
    expect(days).toHaveLength(41);
    expect(days.filter((day) => day.count).map((day) => [day.offset, day.count, day.bytes, day.tone])).toEqual([
      [0, 1, 10, "urgent"],
      [3, 2, 50, "soon"],
      [40, 1, 5, "calm"],
    ]);
    expect(purgeSchedule([], now)).toHaveLength(31);
    expect(splitName("计划.docx", "file")).toEqual({ stem: "计划", extension: ".docx" });
    expect(splitName("v1.2 资料", "directory")).toEqual({ stem: "v1.2 资料", extension: "" });
    expect(splitName(".bashrc", "file")).toEqual({ stem: ".bashrc", extension: "" });
  });

  it("suggests names beside a taken one", () => {
    expect(restoredName("计划.docx", "file")).toBe("计划 (恢复).docx");
    expect(restoredName("计划.docx", "file", 2)).toBe("计划 (恢复 2).docx");
    expect(restoredName("v1.2 资料", "directory")).toBe("v1.2 资料 (恢复)");
    expect(restoredName(".bashrc", "file")).toBe(".bashrc (恢复)");
  });
});

describe("independent recycle bin reads", () => {
  const pageName = "合成共享页面";
  function setup(broken: "spaces" | "workspace" | "files", gated = false) {
    const fileBin = serve([plan]);
    const store = workspaceStore();
    store.trash = [
      { page: workspacePage("page_fixture", pageName, [version(1)]), deletedBy: reader, deletedAt: at(-day) },
    ];
    server.use(...workspaceHandlers(store));
    const slow = deferred();
    const calls = { spaces: 0, workspace: 0, files: 0 };
    const result = async (which: keyof typeof calls) => {
      calls[which]++;
      if (broken === which && calls[which] === 1) {
        if (gated) await slow.promise;
        return HttpResponse.json(apiError("fixture_unavailable"), { status: 503 });
      }
    };
    server.use(
      http.get("/api/v1/trash", async ({ response }) =>
        response.untyped((await result("files")) ?? HttpResponse.json({ items: [plan] })),
      ),
      http.get("/api/v1/spaces", async ({ response }) =>
        response.untyped((await result("spaces")) ?? HttpResponse.json({ items: [personal] })),
      ),
      http.get("/api/v1/workspace/trash", async ({ response }) =>
        response.untyped(
          (await result("workspace")) ??
            HttpResponse.json({
              items: store.trash.map(({ page, deletedBy, deletedAt }) => ({
                id: page.id,
                title: page.title,
                createdBy: page.createdBy,
                deletedBy,
                deletedAt,
                purgeAt: at(29 * day),
                versions: 1,
                sizeBytes: 200,
              })),
            }),
        ),
      ),
    );
    render(<Bin workspace />);
    return { calls, slow, fileBin };
  }

  it("shows both verified lists despite labels being unavailable", async () => {
    const user = userEvent.setup();
    const { calls } = setup("spaces");
    expect(await screen.findByRole("checkbox", { name: `选择 ${plan.name}` })).toBeInTheDocument();
    expect(await screen.findByText(pageName)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /在文件管理中打开 空间未确认/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /在共享工作区中打开/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "重试空间标签" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /在文件管理中打开 个人空间/ })).toBeEnabled());
    expect(calls).toEqual({ spaces: 2, workspace: 1, files: 1 });
  });

  it("shows files without waiting for workspace and retries only workspace", async () => {
    const user = userEvent.setup();
    const { calls, slow } = setup("workspace", true);
    try {
      expect(await screen.findByRole("checkbox", { name: `选择 ${plan.name}` })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
    } finally {
      slow.resolve();
    }
    expect(await screen.findByRole("alert")).toHaveTextContent("共享工作区");
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "重试共享工作区" }));
    expect(await screen.findByText(pageName)).toBeInTheDocument();
    expect(calls).toEqual({ spaces: 1, workspace: 2, files: 1 });
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeEnabled();
  });

  it("shows verified workspace pages when files fail, without claiming completeness", async () => {
    setup("files");
    expect(await screen.findByText(pageName)).toBeInTheDocument();
    expect(screen.queryByText("回收站是空的")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
    expect(screen.getByLabelText("回收站概况")).toHaveTextContent("已读取");
  });

  it("revokes an open clear-all confirmation when the file list is invalidated, without submitting", async () => {
    const user = userEvent.setup();
    const { calls, fileBin } = setup("files");
    await user.click(await screen.findByRole("button", { name: "重试文件" }));
    const clear = screen.getByRole("button", { name: "清空回收站" });
    await waitFor(() => expect(clear).toBeEnabled());
    await user.click(clear);
    const dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
    expect(within(dialog).getByText(/全部 2 个项目/)).toBeVisible();
    server.use(
      http.get("/api/v1/trash", ({ response }) => {
        calls.files++;
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }),
    );
    announceTrashed();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "重试文件" })).toBeVisible();
    expect(clear).toBeDisabled();
    expect(calls).toEqual({ spaces: 1, workspace: 1, files: 3 });
    expect(fileBin.purged).toEqual([]);
    expect(fileBin.restores).toEqual([]);
  });
});

describe("trash write target freshness", () => {
  it("does not permanently delete from a confirmation while its own list is refreshing", async () => {
    const { purged } = serve([plan]);
    const reads = serveReads(() => [plan]);
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    announceTrashed();
    await reads.second;
    try {
      await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "永久删除" })).toBeDisabled());
      expect(purged).toEqual([]);
    } finally {
      reads.release();
    }
  });

  it("retires a confirmation when the refreshed list refuses access", async () => {
    const { purged } = serve([plan]);
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
    await screen.findByRole("dialog");
    server.use(http.untyped.get("/api/v1/trash", () => HttpResponse.json(apiError("forbidden"), { status: 403 })));
    announceTrashed();
    await screen.findByRole("alert");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(purged).toEqual([]);
  });

  it("does not split a selected mixed restore while the file list is held", async () => {
    const { restores } = serve([plan]);
    const store = workspaceStore();
    const page = workspacePage("mixed_page", "混合页面", [version(1)]);
    store.trash = [{ page, deletedBy: reader, deletedAt: at(-day) }];
    server.use(...workspaceHandlers(store));
    const reads = serveReads(() => [plan]);
    const user = userEvent.setup();
    render(<Bin workspace />);
    await screen.findByRole("checkbox", { name: "选择 混合页面" });
    await user.click(screen.getByRole("checkbox", { name: "全选" }));
    const actions = screen.getByRole("toolbar", { name: "所选项目的操作" });
    announceTrashed();
    await reads.second;
    try {
      const restore = within(actions).getByRole("button", { name: "恢复" });
      await user.click(restore);
      expect(restore).toBeDisabled();
      expect(restores).toEqual([]);
      expect(store.pages).toEqual([]);
    } finally {
      reads.release();
    }
  });

  it("cannot restore from a file context menu opened before its list invalidates", async () => {
    const { restores } = serve([plan]);
    const reads = serveReads(() => [plan]);
    const user = userEvent.setup();
    render(<Bin />);
    await screen.findByRole("checkbox", { name: "选择 计划.docx" });
    fireEvent.contextMenu(row("计划.docx"));
    const menu = await screen.findByRole("menu");
    announceTrashed();
    await reads.second;
    try {
      const action = within(menu).getByRole("menuitem", { name: "恢复" });
      await user.click(action);
      expect(action).toHaveAttribute("aria-disabled", "true");
      expect(restores).toEqual([]);
    } finally {
      reads.release();
    }
  });

  it("retires the old confirmation and selection when an ID is listed with a new deletion time", async () => {
    let files = [plan];
    const { purged } = serve(() => files);
    const reads = serveReads(() => files);
    const user = userEvent.setup();
    render(<Bin />);
    const choose = await screen.findByRole("checkbox", { name: "选择 计划.docx" });
    await user.click(choose);
    await user.click(screen.getByRole("button", { name: "永久删除 计划.docx" }));
    const dialog = await screen.findByRole("dialog");
    files = [{ ...plan, deletedAt: at(-500) }];
    announceTrashed();
    await reads.second;
    try {
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "永久删除" })).toBeDisabled());
      expect(purged).toEqual([]);
    } finally {
      reads.release();
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(choose).not.toBeChecked();
    expect(purged).toEqual([]);
    expect(screen.getByRole("button", { name: "永久删除 计划.docx" })).toBeEnabled();
  });

  it("does not block a verified file restore on an unrelated failed workspace read", async () => {
    const { restores } = serve([plan]);
    server.use(
      http.get("/api/v1/workspace/trash", ({ response }) => response(503).json(apiError("workspace_unavailable"))),
    );
    const user = userEvent.setup();
    render(<Bin workspace />);
    await screen.findByRole("alert");
    const restore = await screen.findByRole("button", { name: "恢复 计划.docx" });
    expect(restore).toBeEnabled();
    await user.click(restore);
    expect(await screen.findByText("已恢复“计划.docx”到 个人空间根目录")).toBeInTheDocument();
    expect(restores.map(({ trashId }) => trashId)).toEqual([plan.id]);
  });

  it("keeps a name-conflict choice while its list refreshes but does not replay it", async () => {
    const { restores } = serve([plan], (_id, body) =>
      body.conflict === "ask" ? "name_conflict" : restoredAs(plan, "计划 (恢复).docx"),
    );
    const reads = serveReads(() => [plan]);
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    const keep = within(dialog).getByRole("button", { name: /保留两者/ });
    announceTrashed();
    await reads.second;
    try {
      await waitFor(() => expect(keep).toBeDisabled());
      await user.click(keep);
      expect(restores.map(({ conflict }) => conflict)).toEqual(["ask"]);
    } finally {
      reads.release();
    }
    await waitFor(() => expect(keep).toBeEnabled());
    expect(restores.map(({ conflict }) => conflict)).toEqual(["ask"]);
    await user.click(keep);
    expect(await screen.findByText(/已恢复“计划 \(恢复\).docx”/)).toBeInTheDocument();
    expect(restores.map(({ conflict }) => conflict)).toEqual(["ask", "rename"]);
  });

  it("reports an admitted purge separately and never sends the remaining write after invalidation", async () => {
    serve([plan, photos]);
    const reads = serveReads(() => [plan, photos]);
    const started = deferred();
    const release = deferred();
    const writes: string[] = [];
    server.use(
      http.delete("/api/v1/trash/{trashId}", async ({ params, response }) => {
        writes.push(params.trashId);
        started.resolve();
        await release.promise;
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "清空回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
    await user.click(within(dialog).getByRole("button", { name: "清空回收站" }));
    await started.promise;
    announceTrashed();
    await reads.second;
    release.resolve();
    try {
      expect(await screen.findByText("已永久删除 1 项；无法核对剩余项目；另有 1 项未尝试")).toBeInTheDocument();
      expect(writes).toHaveLength(1);
    } finally {
      reads.release();
    }
  });
});

describe("recycle bin window lifetime", () => {
  it("no longer approves a confirmation opened before its captured session retired", async () => {
    const { purged } = serve([plan]);
    let active = true;
    const watch = vi.spyOn(productClient, "watchSession").mockReturnValue(() => active);
    const user = userEvent.setup();
    const panel = render(<Bin />);
    try {
      await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
      const dialog = await screen.findByRole("dialog");
      active = false;
      await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
      expect(purged).toEqual([]);
    } finally {
      panel.unmount();
      watch.mockRestore();
    }
  });

  it.each([
    ["direct", false, true],
    ["after name conflict", true, true],
    ["after session retirement", false, false],
  ] as const)(
    "settles a closed window’s admitted restore (%s) only for its active session",
    async (_case, conflict, remainsActive) => {
      serve([plan]);
      const reads = serveReads(() => [plan]);
      const announced = vi.fn();
      const stop = onRestored(announced);
      const sent = deferred();
      const receipt = deferred();
      const returned = deferred();
      let active = true;
      const watch = vi.spyOn(productClient, "watchSession").mockReturnValue(() => active);
      const observed = ({ request, response }: { request: Request; response: Response }) => {
        if (request.method === "POST" && response.status === 200) returned.resolve();
      };
      server.events.on("response:mocked", observed);
      const writes: string[] = [];
      server.use(
        http.post("/api/v1/trash/{trashId}/restore", async ({ request, response }) => {
          const { conflict: choice } = await request.json();
          writes.push(choice);
          if (conflict && choice === "ask") {
            return response(409).json(apiError("name_conflict"));
          }
          sent.resolve();
          await receipt.promise;
          return response(200).json(restoredAs(plan, plan.name));
        }),
      );
      const user = userEvent.setup();
      const panel = render(<Bin />);
      try {
        await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
        if (conflict) {
          expect(await screen.findByRole("dialog", { name: "同名项目" })).toBeInTheDocument();
          expect(announced).not.toHaveBeenCalled();
          await user.click(screen.getByRole("button", { name: /保留两者/ }));
        }
        await sent.promise;
        panel.unmount();
        active = remainsActive;
        await act(async () => {
          receipt.resolve();
          await returned.promise;
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        if (remainsActive) {
          await waitFor(() => expect(announced).toHaveBeenCalledExactlyOnceWith(plan.spaceId));
        } else {
          expect(announced).not.toHaveBeenCalled();
        }
        expect(screen.queryByText(/^已恢复/)).not.toBeInTheDocument();
        expect(writes).toEqual(conflict ? ["ask", "rename"] : ["ask"]);
        expect(reads.count).toBe(1);
      } finally {
        panel.unmount();
        receipt.resolve();
        reads.release();
        watch.mockRestore();
        stop();
        server.events.removeListener("response:mocked", observed);
      }
    },
  );
});

describe("recycle bin results while other reads run", () => {
  const all = [plan, photos, orphan];
  const frame = (hidden = false) => (
    <div data-window-id="trash" hidden={hidden}>
      <Bin />
    </div>
  );

  // holdPurge answers deletions, the first only once released.
  function holdPurge() {
    const sent = deferred();
    const receipt = deferred();
    const purged: string[] = [];
    server.use(
      http.delete("/api/v1/trash/{trashId}", async ({ params, response }) => {
        purged.push(params.trashId);
        sent.resolve();
        await receipt.promise;
        return response(204).empty();
      }),
    );
    return { sent: sent.promise, release: receipt.resolve, purged };
  }

  async function emptyBin(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: "清空回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "清空回收站？" });
    await user.click(within(dialog).getByRole("button", { name: "清空回收站" }));
  }

  it("finishes a batch when the window is minimized and shown again meanwhile", async () => {
    serve(all);
    const reads = serveReads(() => all);
    const purge = holdPurge();
    const { rerender } = render(frame());
    await emptyBin(userEvent.setup());
    await purge.sent;
    rerender(frame(true));
    await act(async () => {}); // The panel hears of the change in a microtask.
    rerender(frame());
    await reads.second;
    purge.release();
    try {
      expect(await screen.findByText("已永久删除 3 项")).toBeInTheDocument();
      expect(purge.purged).toEqual(all.map(({ id }) => id));
    } finally {
      reads.release();
    }
  });

  it("finishes a confirmed deletion after the window closes", async () => {
    serve(all);
    const purge = holdPurge();
    const panel = render(<Bin />);
    await emptyBin(userEvent.setup());
    await purge.sent;
    panel.unmount();
    purge.release();
    await waitFor(() => expect(purge.purged).toEqual(all.map(({ id }) => id)));
  });

  it("finishes a batch restore after the window closes", async () => {
    serve(all);
    const sent = deferred();
    const receipt = deferred();
    const restored: string[] = [];
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ params, response }) => {
        restored.push(params.trashId);
        sent.resolve();
        await receipt.promise;
        const back = all.find(({ id }) => id === params.trashId)!;
        return response(200).json(restoredAs(back, back.name));
      }),
    );
    const user = userEvent.setup();
    const panel = render(<Bin />);
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(await screen.findByRole("button", { name: "恢复" }));
    await sent.promise;
    panel.unmount();
    receipt.resolve();
    await waitFor(() => expect(restored).toEqual(all.map(({ id }) => id)));
  });

  it("goes on with a batch when another item's restore receipt is damaged", async () => {
    serve(all);
    const reads = serveReads(() => all);
    const purge = holdPurge();
    const receipt = deferred();
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ response }) => {
        await receipt.promise;
        return response.untyped(HttpResponse.json({}, { status: 202 }));
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 旅行照片" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 笔记.txt" }));
    await user.click(screen.getByRole("button", { name: "永久删除" }));
    const dialog = await screen.findByRole("dialog", { name: /永久删除/ });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    await purge.sent;
    receipt.resolve();
    expect(await screen.findByText("恢复结果未确认，请核对回收站")).toBeInTheDocument();
    await reads.second;
    purge.release();
    try {
      expect(await screen.findByText("已永久删除 2 项")).toBeInTheDocument();
      expect(purge.purged).toEqual([photos.id, orphan.id]);
    } finally {
      reads.release();
    }
  });

  it("keeps the spaces already read when a refresh of them fails", async () => {
    serve(all);
    const user = userEvent.setup();
    render(<Bin />);
    const origin = "在文件管理中打开 个人空间 / 文档 / 项目";
    expect(await screen.findByRole("button", { name: origin })).toBeEnabled();
    server.use(http.get("/api/v1/spaces", ({ response }) => response.untyped(HttpResponse.error())));
    await user.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText(/^无法读取空间标签/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: origin })).toBeEnabled();
    expect(screen.queryByText(/空间未确认/)).not.toBeInTheDocument();
  });

  it("says what a batch restore did when a refresh closes its question", async () => {
    let listed = all;
    serve(
      () => listed,
      (id) => (id === plan.id ? restoredAs(plan, plan.name) : "name_conflict"),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(await screen.findByRole("button", { name: "恢复" }));
    await screen.findByRole("dialog");
    listed = [orphan];
    announceTrashed();
    expect(await screen.findByText("已恢复 1 项；跳过 1 项，仍在回收站中；1 项已不在回收站")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "选择 笔记.txt" })).toBeChecked();
  });

  it("says that a restore failed after a refresh closed its dialog", async () => {
    let listed = [plan, photos];
    serve(
      () => listed,
      () => "name_conflict",
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    const dialog = await screen.findByRole("dialog");
    const sent = deferred();
    const receipt = deferred();
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ response }) => {
        sent.resolve();
        await receipt.promise;
        return response.untyped(HttpResponse.error());
      }),
    );
    await user.click(within(dialog).getByRole("button", { name: /保留两者/ }));
    await sent.promise;
    listed = [photos];
    announceTrashed();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    receipt.resolve();
    expect(await screen.findByText("网络连接中断，请检查网络后重试")).toBeInTheDocument();
  });

  it("keeps refused rows hidden while it reads the list again after a lost receipt", async () => {
    serve(all);
    const again = deferred();
    const held = deferred();
    let reads = 0;
    server.use(
      http.get("/api/v1/trash", async ({ response }) => {
        if (++reads === 1) return response(200).json({ items: all });
        if (reads === 3) {
          again.resolve();
          await held.promise;
        }
        return response.untyped(HttpResponse.json(apiError("forbidden"), { status: 403 }));
      }),
    );
    const sent = deferred();
    const receipt = deferred();
    server.use(
      http.delete("/api/v1/trash/{trashId}", async ({ response }) => {
        sent.resolve();
        await receipt.promise;
        return response.untyped(HttpResponse.error());
      }),
    );
    const user = userEvent.setup();
    render(<Bin />);
    await user.click(await screen.findByRole("button", { name: "永久删除 计划.docx" }));
    const dialog = await screen.findByRole("dialog", { name: "永久删除？" });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    await sent.promise;
    announceTrashed();
    await waitFor(() => expect(screen.queryByText("旅行照片")).not.toBeInTheDocument());
    receipt.resolve();
    await again.promise;
    try {
      expect(await screen.findByText("“计划.docx”的永久删除结果未确认，请核对回收站")).toBeInTheDocument();
      expect(screen.queryByText("旅行照片")).not.toBeInTheDocument();
    } finally {
      held.resolve();
    }
  });

  it("keeps refused rows hidden when a later read fails for another reason", async () => {
    serve(all);
    let status = 200;
    server.use(
      http.get("/api/v1/trash", ({ response }) =>
        status === 200
          ? response(200).json({ items: all })
          : response.untyped(HttpResponse.json(apiError(status === 403 ? "forbidden" : "unavailable"), { status })),
      ),
    );
    render(<Bin />);
    await screen.findByText("旅行照片");
    status = 403;
    announceTrashed();
    await waitFor(() => expect(screen.queryByText("旅行照片")).not.toBeInTheDocument());
    const refused = screen.getByRole("alert").textContent;
    status = 503;
    announceTrashed();
    await waitFor(() => expect(screen.getByRole("alert").textContent).not.toBe(refused));
    expect(screen.queryByText("旅行照片")).not.toBeInTheDocument();
  });

  it("offers the restored location before the spaces have been read", async () => {
    serve([plan]);
    serveProject(restoredAs(plan, plan.name));
    const spaces = deferred();
    server.use(
      http.get("/api/v1/spaces", async ({ response }) => {
        await spaces.promise;
        return response(200).json({ items: [personal, shared] });
      }),
    );
    const onShowInFiles = vi.fn();
    const user = userEvent.setup();
    render(<Bin onShowInFiles={onShowInFiles} />);
    await user.click(await screen.findByRole("button", { name: "恢复 计划.docx" }));
    const open = await screen.findByRole("button", { name: "打开恢复目录" });
    expect(screen.getByText("已恢复“计划.docx”")).toBeInTheDocument();
    await act(async () => spaces.resolve());
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    await user.click(open);
    await waitFor(() =>
      expect(onShowInFiles).toHaveBeenCalledWith({ spaceId: personal.id, spaceKind: personal.kind, folders: [] }),
    );
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APIError } from "../api/client";
import { SharesProvider } from "../shares/SharesProvider";
import { download, entry, filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

const items = ["A.bin", "B.bin", "C.bin"].map((name) => entry(name));
const [a, b, c] = items;
const browser = () => screen.getByRole("region", { name: "文件浏览器" });
const row = (item: typeof a) => within(browser()).findByRole("row", { name: new RegExp(item.name) });
const button = (name: string) => within(browser()).getByRole("button", { name });
const deleteDialog = () => screen.queryByRole("alertdialog", { name: "移到回收站？" });

function setup(failure: "rejected" | "lost" | "first" | "none", failRefresh = false, extra: typeof items = []) {
  const user = userEvent.setup();
  const entries = [...items, ...extra];
  const sent: string[] = [];
  const saved: string[] = [];
  let reads = 0;
  let failed = false;
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, response }) => {
      if (params.spaceId !== sharedSpace.id) return;
      if (++reads > 1 && failRefresh)
        return response.untyped(HttpResponse.json(apiError("volume_unavailable"), { status: 423 }));
    }),
    http.delete("/api/v1/files/{fileId}", ({ params, response }) => {
      const id = params.fileId;
      sent.push(id);
      const index = entries.findIndex((item) => item.id === id);
      if (index < 0) return response(404).json(apiError("not_found"));
      if (!failed && (failure === "first" ? id === a.id : failure !== "none" && id === b.id)) {
        failed = true;
        if (failure !== "lost") return response.untyped(HttpResponse.json(apiError("request_failed"), { status: 503 }));
        entries.splice(index, 1);
        saved.push(id);
        return response.untyped(HttpResponse.error());
      }
      const [removed] = entries.splice(index, 1);
      saved.push(id);
      return response(200).json(trashItem(removed.name, { entryId: id, spaceId: removed.spaceId, kind: removed.kind }));
    }),
  );
  const noop = () => undefined;
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={noop}>
      <FilePanel
        userID="user:owner"
        onIntentHandled={noop}
        onOpenTransfers={noop}
        onOpenPhotos={noop}
        onOpenMedia={noop}
        onOpenMusic={noop}
      />
    </SharesProvider>,
  );
  async function submit() {
    const dialog = screen.getByRole("alertdialog", { name: "移到回收站？" });
    await user.click(within(dialog).getByRole("button", { name: "移到回收站" }));
    await waitFor(() => expect(deleteDialog()).toBeNull());
  }
  async function start() {
    await user.click(await row(a));
    await user.keyboard("{Control>}a{/Control}");
    await user.click(button("删除"));
    await submit();
  }
  return { user, start, submit, sent, saved, reads: () => reads, allowRefresh: () => (failRefresh = false) };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  transferStore.reset();
});

describe("moving a batch to the recycle bin", () => {
  it("closes a stale second confirmation when a background refresh fails", async () => {
    const { user, start, sent } = setup("rejected");
    await start();
    await within(browser()).findByText(/请核对当前列表/);
    await user.click(await row(c));
    await user.click(button("删除"));
    expect(deleteDialog()).toBeInTheDocument();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) =>
        response.untyped(HttpResponse.json(apiError("volume_unavailable"), { status: 423 })),
      ),
    );
    fireEvent.click(button("刷新文件列表"));
    await within(browser()).findByText(/数据卷.*不可用/);
    expect(deleteDialog()).toBeNull();
    expect(sent).toEqual([a.id, b.id]);
  });

  it.each(["rejected", "lost"] as const)(
    "%s receipt: refreshes the folder, reports the stop and never replays the old selection",
    async (failure) => {
      const { user, start, submit, sent, saved, reads } = setup(failure);
      await start();
      expect(sent).toEqual([a.id, b.id]);
      expect(saved).toEqual(failure === "lost" ? [a.id, b.id] : [a.id]);

      // On the old build this really retries the identical stale selection
      // and stops again at A's 404.
      await user.keyboard("{Delete}");
      if (!deleteDialog() && !button("删除").hasAttribute("disabled")) await user.click(button("删除"));
      if (deleteDialog()) await submit();
      expect(sent).toEqual([a.id, b.id]);
      await waitFor(() => expect(reads()).toBe(2));

      const stop = await within(browser()).findByRole("alert", { name: "移到回收站结果" });
      expect(stop).toHaveTextContent("已确认移到回收站 1 项");
      expect(stop).toHaveTextContent("“B.bin”的结果未确认");
      expect(stop).toHaveTextContent("另有 1 项尚未发送");
      expect(stop).toHaveTextContent(failure === "lost" ? "网络连接中断" : "请求失败");
      await row(c);
      expect(within(browser()).queryByRole("row", { name: /A\.bin/ })).toBeNull();
      if (failure === "lost") expect(within(browser()).queryByRole("row", { name: /B\.bin/ })).toBeNull();
      else expect(await row(b)).toHaveAttribute("aria-selected", "false");
      expect(button("删除")).toBeDisabled();

      await user.click(await row(failure === "lost" ? c : b));
      if (failure === "rejected") await user.keyboard("{Control>}a{/Control}");
      await user.click(button("删除"));
      await submit();
      expect(sent).toEqual(failure === "lost" ? [a.id, b.id, c.id] : [a.id, b.id, b.id, c.id]);
      expect(within(browser()).queryByRole("alert", { name: "移到回收站结果" })).toBeNull();
    },
  );

  it("keeps the stop and blocks stale choices after a failed read, even if a download clears the generic error", async () => {
    const { user, start, submit, sent, reads, allowRefresh } = setup("rejected", true);
    const downloadFile = vi
      .spyOn(transferStore, "download")
      .mockRejectedValueOnce(new APIError(409, "name_conflict", "synthetic download error"))
      .mockResolvedValue(download(c.name));
    await start();
    await waitFor(() => expect(reads()).toBe(2));
    const stop = await within(browser()).findByRole("alert", { name: "移到回收站结果" });
    expect(stop).toHaveTextContent("“B.bin”的结果未确认");
    await within(browser()).findByText(/数据卷.*不可用/);
    expect(stop).toHaveTextContent("请先刷新文件列表");

    await user.click(await row(c));
    expect(button("删除")).toBeDisabled();
    expect(button("复制")).toBeEnabled();
    fireEvent.contextMenu(await row(c), { clientX: 120, clientY: 160 });
    const menu = screen.getByRole("menu", { name: "文件操作" });
    const staleDelete = within(menu).getByRole("menuitem", { name: "移到回收站" });
    expect(staleDelete).toHaveAttribute("aria-disabled", "true");
    expect(staleDelete).toHaveAttribute("tabindex", "-1");
    await user.click(staleDelete);
    expect(deleteDialog()).toBeNull();
    expect(sent).toEqual([a.id, b.id]);
    await user.keyboard("{Escape}");
    await user.click(button("下载"));
    await within(browser()).findByText(/同名项目/);
    await user.click(button("下载"));
    await waitFor(() => expect(within(browser()).queryByText(/同名项目/)).toBeNull());
    expect(downloadFile.mock.calls).toEqual([[[c.id]], [[c.id]]]);
    await user.click(await row(c));
    await user.keyboard("{Delete}");
    expect(deleteDialog()).toBeNull();
    expect(sent).toEqual([a.id, b.id]);
    expect(stop).toHaveTextContent("已确认移到回收站 1 项");

    allowRefresh();
    await user.click(button("刷新文件列表"));
    await waitFor(() => expect(reads()).toBe(3));
    await waitFor(() => expect(stop).toHaveTextContent("请核对当前列表"));
    expect(button("删除")).toBeDisabled();
    expect(stop).toHaveTextContent("“B.bin”的结果未确认");
    await user.keyboard("{Delete}");
    expect(deleteDialog()).toBeNull();
    await user.click(await row(c));
    await user.click(button("删除"));
    await submit();
    expect(sent).toEqual([a.id, b.id, c.id]);
  });

  it("does not reuse a successful listing when the same directory fails on return", async () => {
    const child = folder("下一层");
    const { user, submit, sent, reads } = setup("rejected", false, [child]);
    await user.click(await row(a));
    await user.keyboard("{Control>}");
    await user.click(await row(b));
    await user.click(await row(c));
    await user.keyboard("{/Control}");
    await user.click(button("删除"));
    await submit();

    const stop = () => within(browser()).findByRole("alert", { name: "移到回收站结果" });
    await waitFor(async () => expect(await stop()).toHaveTextContent("请核对当前列表"));
    expect(reads()).toBe(2);
    expect(sent).toEqual([a.id, b.id]);

    let releaseChild!: () => void;
    const childPending = new Promise<void>((resolve) => (releaseChild = resolve));
    let finishedChild!: () => void;
    const childAnswered = new Promise<void>((resolve) => (finishedChild = resolve));
    const childReads = vi.fn();
    const rootReads = vi.fn();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
        if (query.get("parentId") === child.id) {
          childReads();
          await childPending;
          finishedChild();
          return response(200).json({ items: [entry("仅子目录.bin", { parentId: child.id })] });
        }
        rootReads();
        if (rootReads.mock.calls.length === 1)
          return response.untyped(HttpResponse.json(apiError("volume_unavailable"), { status: 423 }));
      }),
    );

    try {
      await user.dblClick(await row(child));
      await waitFor(() => expect(childReads).toHaveBeenCalledOnce());
      expect(within(browser()).queryByRole("alert", { name: "移到回收站结果" })).toBeNull();
      const breadcrumb = within(browser()).getByRole("navigation", { name: "当前路径" });
      await user.click(within(breadcrumb).getByRole("button", { name: "共享空间" }));
      await within(browser()).findByText(/数据卷.*不可用/);
      const failedReturn = await stop();
      expect(failedReturn).toHaveTextContent("请先刷新文件列表");
      expect(failedReturn).toHaveTextContent("“B.bin”的结果未确认");

      await act(async () => {
        releaseChild();
        await childAnswered;
      });
      expect(failedReturn).toHaveTextContent("请先刷新文件列表");
      expect(within(browser()).queryByRole("row", { name: /仅子目录/ })).toBeNull();
      expect(button("删除")).toBeDisabled();
      expect(sent).toEqual([a.id, b.id]);

      await user.click(button("刷新文件列表"));
      await row(c);
      expect(rootReads).toHaveBeenCalledTimes(2);
      expect(button("删除")).toBeDisabled();
      await user.click(await row(c));
      await user.click(button("删除"));
      await submit();
      expect(sent).toEqual([a.id, b.id, c.id]);
    } finally {
      releaseChild();
    }
  });

  it("does not claim progress if the very first receipt is not confirmed", async () => {
    const { start, sent, saved, reads } = setup("first");
    await start();
    await waitFor(() => expect(reads()).toBe(2));
    const stop = await within(browser()).findByRole("alert", { name: "移到回收站结果" });
    expect(stop).toHaveTextContent("尚未确认任何项目移到回收站");
    expect(stop).toHaveTextContent("“A.bin”的结果未确认");
    expect(stop).toHaveTextContent("另有 2 项尚未发送");
    expect(sent).toEqual([a.id]);
    expect(saved).toEqual([]);
    await row(a);
    await row(b);
    await row(c);
  });

  it("refreshes normally after all items succeed", async () => {
    const { start, sent, saved, reads } = setup("none");
    await start();
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(within(browser()).queryByRole("row", { name: /[ABC]\.bin/ })).toBeNull());
    expect(sent).toEqual(items.map((item) => item.id));
    expect(saved).toEqual(sent);
    expect(within(browser()).queryByRole("alert", { name: "移到回收站结果" })).toBeNull();
  });
});

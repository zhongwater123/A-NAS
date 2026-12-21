import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    created(id: string) {
      this.url = `http://nas/api/v1/uploads/${id}`;
      this.options.onUploadUrlAvailable();
    }
    fail(method: string, status: number, code: string) {
      this.options.onError(
        Object.assign(new Error(code), {
          originalRequest: { getMethod: () => method },
          originalResponse: {
            getStatus: () => status,
            getBody: () => JSON.stringify({ error: { code, message: code } }),
          },
        }),
      );
    }
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

import { deferred } from "../test/deferred";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import type { Transfer } from "./api";
import { transferStore, type UploadTarget } from "./store";
import { TransferCenter } from "./TransferCenter";

fixToday();

const target: UploadTarget = {
  spaceId: "space:shared",
  spaceKind: "shared",
  parentId: "file:photos",
  folders: [{ id: "file:photos", name: "照片" }],
};
// listed is what the NAS lists for the account.
let listed: Transfer[];

beforeEach(() => {
  tus.uploads.length = 0;
  listed = [];
  server.use(...transfersHandlers(() => listed).handlers);
});

afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

const open = () => {
  const onOpenLocation = vi.fn();
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={onOpenLocation} />);
  return onOpenLocation;
};

describe("传输中心", () => {
  it("releases fast polling while minimized and resumes when restored", async () => {
    const stop = vi.fn();
    const watch = vi.spyOn(transferStore, "watch").mockReturnValue(stop);
    const window = (hidden: boolean) => (
      <div data-window-id="transfers" hidden={hidden}>
        <TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />
      </div>
    );
    const panel = render(window(false));
    expect(watch).toHaveBeenCalledOnce();
    panel.rerender(window(true));
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());
    panel.rerender(window(false));
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    panel.unmount();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("keeps an unchanged history quiet across polls and still displays a changed record", async () => {
    listed = Array.from({ length: 80 }, (_, index) => transfer({ id: `download-${index}`, name: `片段-${index}.mp4` }));
    transferStore.attach("user:alice");
    const onRender = vi.fn();
    const { unmount } = render(
      <Profiler id="transfer-center" onRender={onRender}>
        <TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />
      </Profiler>,
    );
    try {
      await userEvent.setup().click(await screen.findByRole("button", { name: /传输记录/ }));
      await screen.findByText("片段-0.mp4");
      expect(screen.getByText("片段-79.mp4")).toBeTruthy();
      onRender.mockClear();
      // Separate updates: React must not hide five unnecessary renders by batching them.
      for (let poll = 0; poll < 5; poll++) await act(() => transferStore.refresh());
      expect(onRender).not.toHaveBeenCalled();

      listed = [{ ...listed[0], name: "更正后的片段.mp4" }, ...listed.slice(1)];
      await act(() => transferStore.refresh());
      expect(screen.getByText("更正后的片段.mp4")).toBeTruthy();
      expect(screen.queryByText("片段-0.mp4")).toBeNull();
      expect(screen.getByText("片段-79.mp4")).toBeTruthy();

      expect(screen.getByRole("region", { name: "今天" })).toBeTruthy();
      vi.setSystemTime(new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + 1));
      await act(() => transferStore.refresh());
      expect(screen.getByRole("region", { name: "昨天" })).toBeTruthy();
      expect(screen.queryByRole("region", { name: "今天" })).toBeNull();
    } finally {
      unmount();
    }
  });

  it("does not show an empty list until the first NAS read succeeds", async () => {
    const transfers = transfersHandlers();
    const recovery = deferred();
    let reads = 0;
    server.use(
      http.get("/api/v1/transfers", async ({ response }) => {
        reads++;
        if (reads === 1) return response(503).json(apiError("unavailable"));
        await recovery.promise;
        return response(200).json({ items: [] });
      }),
      ...transfers.handlers,
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    try {
      expect(await screen.findByText("无法读取 NAS 传输列表")).toBeVisible();
      expect(screen.queryByText("没有进行中的任务")).not.toBeInTheDocument();
      expect(screen.queryByText("没有正在进行的传输")).not.toBeInTheDocument();
      expect(screen.queryByText("全部完成")).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "传输记录" }));
      expect(screen.queryByText("还没有传输记录")).not.toBeInTheDocument();
      const retry = screen.getByRole("button", { name: "重试读取" });
      await user.dblClick(retry);
      await waitFor(() => expect(reads).toBe(2));
      expect(retry).toBeDisabled();
      expect(screen.getByText("无法读取 NAS 传输列表")).toBeVisible();
      expect(screen.queryByText("还没有传输记录")).not.toBeInTheDocument();

      recovery.resolve();
      expect(await screen.findByText("还没有传输记录")).toBeVisible();
      expect(screen.queryByText("无法读取 NAS 传输列表")).not.toBeInTheDocument();
      expect(screen.getByText("全部完成")).toBeVisible();
      expect(transfers.sent).toEqual([]);
      expect(tus.uploads).toEqual([]);
    } finally {
      recovery.resolve();
    }
  });

  it("keeps NAS records and local tasks during a failed list refresh", async () => {
    listed = [transfer({ name: "NAS 已完成.txt" })];
    let unavailable = false;
    const transfers = transfersHandlers(() => listed);
    server.use(
      http.get("/api/v1/transfers", ({ response }) =>
        unavailable ? response(503).json(apiError("unavailable")) : response(200).json({ items: listed }),
      ),
      ...transfers.handlers,
    );
    transferStore.attach("user:alice");
    transferStore.trackExternal(
      { key: "local-list-refresh", app: "photos", name: "本机排队.txt", size: 42, label: "相册" },
      { queued: true },
    );
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /传输记录/ }));
    expect(await screen.findByText("NAS 已完成.txt")).toBeVisible();
    const lastList = transferStore.getSnapshot().server;

    unavailable = true;
    await act(() => transferStore.refresh());
    expect(await screen.findByText("无法刷新 NAS 传输列表")).toBeVisible();
    expect(screen.getByText("NAS 已完成.txt")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /正在传输/ }));
    expect(screen.getByText("本机排队.txt")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "下载" }));
    expect(screen.queryByText("没有进行中的下载")).not.toBeInTheDocument();
    expect(screen.queryByText("没有正在进行的下载")).not.toBeInTheDocument();

    unavailable = false;
    await user.click(screen.getByRole("button", { name: "重试读取" }));
    expect(await screen.findByText("没有正在进行的下载")).toBeVisible();
    expect(screen.queryByText("无法刷新 NAS 传输列表")).not.toBeInTheDocument();
    expect(transferStore.getSnapshot().server).toBe(lastList);
    expect(transfers.sent).toEqual([]);
    expect(tus.uploads).toEqual([]);
  });

  it("keeps bulk history clear locked until a failed list refresh has recovered", async () => {
    const old = transfer({ name: "已知记录.txt" });
    const newer = transfer({ id: "download-new", name: "新记录.txt" });
    const recovery = deferred();
    let unavailable = false;
    let recovered = false;
    let reads = 0;
    const transfers = transfersHandlers();
    server.use(
      http.get("/api/v1/transfers", async ({ response }) => {
        reads++;
        if (unavailable) return response(503).json(apiError("unavailable"));
        if (recovered) await recovery.promise;
        return response(200).json({ items: recovered ? [newer, old] : [old] });
      }),
      ...transfers.handlers,
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    try {
      await user.click(screen.getByRole("button", { name: /传输记录/ }));
      await screen.findByText("已知记录.txt");
      const clear = screen.getByRole("button", { name: "清除记录" });
      expect(clear).toBeEnabled();

      unavailable = true;
      await act(() => transferStore.refresh());
      expect(await screen.findByText("无法刷新 NAS 传输列表")).toBeVisible();
      expect(screen.getByText("已知记录.txt")).toBeVisible();
      await user.click(clear);
      expect(transfers.sent).toEqual([]);
      expect(clear).toBeDisabled();
      expect(clear).toHaveAccessibleDescription("传输列表未更新。读取成功后可以清除记录。");
      await act(() => transferStore.clearFinished());
      expect(transfers.sent).toEqual([]);

      unavailable = false;
      recovered = true;
      const beforeRetry = reads;
      await user.click(screen.getByRole("button", { name: "重试读取" }));
      await waitFor(() => expect(reads).toBe(beforeRetry + 1));
      expect(clear).toBeDisabled();
      expect(transfers.sent).toEqual([]);

      recovery.resolve();
      expect(await screen.findByText("新记录.txt")).toBeVisible();
      expect(clear).toBeEnabled();
      expect(transfers.sent).toEqual([]);
      await user.click(clear);
      await waitFor(() => expect(transfers.sent).toEqual([{ method: "DELETE", path: "/api/v1/transfers" }]));
    } finally {
      recovery.resolve();
    }
  });

  it("shows an upload batch with its progress and answers name conflicts from the card", async () => {
    transferStore.attach("user:alice");
    transferStore.enqueue([{ file: new File(["12345678"], "a.jpg") }, { file: new File(["1234"], "b.jpg") }], target);
    tus.uploads[0].created("upload-a");
    tus.uploads[0].options.onProgress(4, 8);
    tus.uploads[1].fail("POST", 409, "name_conflict");
    const onOpenLocation = open();
    const user = userEvent.setup();

    const batch = await screen.findByRole("region", { name: "上传 2 个文件" });
    expect(within(batch).getByText("1 个文件与目标位置的文件同名")).toBeTruthy();
    expect(screen.getByRole("navigation").textContent).toContain("上传2");
    await user.click(within(batch).getByRole("button", { name: /保留两者/ }));
    expect(tus.uploads[2].options.metadata.conflict).toBe("rename");
    expect(within(batch).queryByText("1 个文件与目标位置的文件同名")).toBeNull();

    await user.click(within(batch).getByRole("button", { name: /到 共享空间 › 照片/ }));
    expect(onOpenLocation).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space:shared" }));
    await user.click(within(batch).getByRole("button", { name: "展开文件" }));
    expect(within(batch).getByRole("article", { name: "上传 a.jpg" })).toBeTruthy();
  });

  it("explains a full volume and continues when asked", async () => {
    transferStore.attach("user:alice");
    transferStore.enqueue([{ file: new File(["1234"], "big.iso") }], target);
    tus.uploads[0].fail("PATCH", 507, "insufficient_storage");
    open();
    const user = userEvent.setup();
    // The banner explains the hold; the upload's own row names it too.
    expect(within(await screen.findByRole("status")).getByText("数据卷空间不足")).toBeTruthy();
    expect(screen.getByRole("article", { name: "上传 big.iso" }).textContent).toContain("等待恢复");
    await user.click(screen.getByRole("button", { name: /继续上传/ }));
    expect(tus.uploads).toHaveLength(2);
    expect(screen.queryByText("数据卷空间不足")).toBeNull();
  });

  it("lists finished transfers by day and fetches a download again", async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    listed = [
      transfer(),
      transfer({
        id: "upload-1",
        direction: "upload",
        name: "报告.pdf",
        state: "failed",
        error: { code: "service_restarted", message: "" },
        contentUrl: undefined,
        createdAt: yesterday,
        finishedAt: yesterday,
      }),
    ];
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    const today = await screen.findByRole("region", { name: "今天" });
    expect(screen.getByRole("region", { name: "昨天" }).textContent).toContain("NAS 服务重启，上传需要重新开始");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await user.click(within(today).getByRole("button", { name: "重新下载" }));
    expect(click.mock.contexts[0]).toHaveProperty(
      "href",
      expect.stringContaining("/api/v1/transfers/download-1/content"),
    );
    await user.click(screen.getByRole("radio", { name: "失败与取消" }));
    expect(screen.queryByRole("region", { name: "今天" })).toBeNull();
  });

  it("continues uploads a closed page left behind once the same files are picked", async () => {
    listed = [
      transfer({
        id: "upload-x",
        direction: "upload",
        name: "x.mov",
        totalBytes: 4,
        transferredBytes: 2,
        state: "interrupted",
        lastModified: 7,
        contentUrl: undefined,
        finishedAt: undefined,
      }),
    ];
    transferStore.attach("user:alice");
    render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
    const user = userEvent.setup();
    expect(await screen.findByText("1 个上传在上次中断")).toBeTruthy();
    const input = screen.getByRole("status").querySelector<HTMLInputElement>("input[type=file]")!;
    await user.upload(input, new File(["abcd"], "x.mov", { lastModified: 7 }));
    await waitFor(() => expect(tus.uploads).toHaveLength(1));
    expect(tus.uploads[0].options.uploadUrl).toBe("/api/v1/uploads/upload-x");
    expect(screen.getByText(/已继续 1 个上传/)).toBeTruthy();
  });

  it("shows where to start when nothing moves", async () => {
    transferStore.attach("user:alice");
    open();
    expect(await screen.findByText("没有正在进行的传输")).toBeTruthy();
    expect(screen.getByRole("button", { name: /打开文件管理/ })).toBeTruthy();
  });
});

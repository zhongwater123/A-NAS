import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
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
    fail(method: string, status: number, code: string, receipt?: string) {
      this.options.onError(
        Object.assign(new Error(code), {
          originalRequest: { getMethod: () => method },
          originalResponse: {
            getStatus: () => status,
            getBody: () => JSON.stringify({ error: { code, message: code } }),
            getHeader: (name: string) => (name === "Upload-Receipt-State" ? receipt : undefined),
          },
        }),
      );
    }
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

import * as fileTypes from "../lib/fileTypes";
import { deferred } from "../test/deferred";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import type { Transfer } from "./api";
import { clearFinished } from "./records";
import { transferStore, type UploadTarget } from "./store";
import { TransferCenter } from "./TransferCenter";
import styles from "./transfers.module.css";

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
  it("can check an omitted row without accepting an older LIST reply or sending another LIST", async () => {
    const row = transfer({ id: "dismissed-download", name: "待核对.txt" });
    listed = [row];
    let holdList = false;
    let listReads = 0;
    const { promise: stale, resolve: release } = deferred();
    let reads = 0;
    let deletes = 0;
    server.use(
      http.get("/api/v1/transfers", async ({ response }) => {
        listReads++;
        if (holdList) {
          await stale;
          return response(200).json({ items: [row] });
        }
        return response(200).json({ items: listed });
      }),
      http.delete("/api/v1/transfers/{transferId}", ({ response }) => {
        deletes++;
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }),
      http.get("/api/v1/transfers/{transferId}", ({ response }) => {
        reads++;
        return response.untyped(HttpResponse.json(apiError("not_found"), { status: 404 }));
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: /传输记录/ }));
      const title = await screen.findByText(row.name);
      const original = title.closest<HTMLElement>(`.${styles.tcHistoryRow}`)!;
      await user.click(within(original).getByRole("button", { name: "从列表移除" }));
      const check = await screen.findByRole("button", { name: /核对单条清除结果/ });
      listed = [];
      await act(() => transferStore.refresh());
      expect(screen.queryByText(row.name)).not.toBeInTheDocument();
      expect(check).toBeVisible();
      holdList = true;
      const before = listReads;
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = transferStore.refresh();
      });
      await waitFor(() => expect(listReads).toBe(before + 1));
      await user.click(check);
      await waitFor(() => expect(check).not.toBeInTheDocument());
      await act(async () => {
        release();
        await refreshing;
      });
      expect(screen.queryByText(row.name)).not.toBeInTheDocument();
      expect(reads).toBe(1);
      expect(deletes).toBe(1);
      expect(listReads).toBe(before + 1);
    } finally {
      release();
    }
  });

  it("offers a record again when the check finds it still there", async () => {
    const row = transfer({ id: "kept", name: "仍在.txt" });
    listed = [row];
    let deletes = 0;
    server.use(
      http.delete("/api/v1/transfers/{transferId}", ({ response }) => {
        if (++deletes === 1) return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
        listed = [];
        return response(204).empty();
      }),
      http.get("/api/v1/transfers/{transferId}", ({ response }) => response(200).json(row)),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    await screen.findByText(row.name);
    await user.click(screen.getByRole("button", { name: "从列表移除" }));
    expect(screen.getByRole("button", { name: "清除记录" })).toBeDisabled();
    await user.click(await screen.findByRole("button", { name: /核对单条清除结果/ }));
    expect(await screen.findByText("“仍在.txt”的记录仍在，可以再次移除。")).toBeVisible();
    expect(screen.getByRole("button", { name: "清除记录" })).toBeEnabled();
    expect(deletes).toBe(1);
    await user.click(screen.getByRole("button", { name: "从列表移除" }));
    await waitFor(() => expect(screen.queryByText(row.name, { exact: true })).not.toBeInTheDocument());
    expect(deletes).toBe(2);
  });

  it("offers the check beside a failed upload whose removal is uncertain", async () => {
    server.use(
      http.delete("/api/v1/transfers/{transferId}", ({ response }) =>
        response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 })),
      ),
      http.get("/api/v1/transfers/{transferId}", ({ response }) =>
        response.untyped(HttpResponse.json(apiError("not_found"), { status: 404 })),
      ),
    );
    transferStore.attach("user:alice");
    transferStore.enqueue([{ file: new File(["x"], "失败.txt") }], target);
    await waitFor(() => expect(tus.uploads).toHaveLength(1));
    act(() => {
      tus.uploads[0].created("failed-upload");
      tus.uploads[0].fail("PATCH", 423, "upload_failed", "failed");
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "从列表移除" }));
    const check = await screen.findByRole("button", { name: "核对单条清除结果：失败.txt" });
    expect(screen.queryByRole("button", { name: "从列表移除" })).toBeNull();
    await user.click(check);
    await waitFor(() => expect(screen.queryByText("失败.txt")).not.toBeInTheDocument());
    expect(check).not.toBeInTheDocument();
  });

  it("says that the NAS is saving a file it has in full", async () => {
    listed = [
      transfer({
        id: "elsewhere",
        name: "别处.mov",
        direction: "upload",
        state: "running",
        transferredBytes: 9,
        totalBytes: 9,
      }),
    ];
    transferStore.attach("user:alice");
    transferStore.enqueue([{ file: new File(["xx"], "这里.mov") }], target);
    open();
    const row = (name: string) => screen.getByText(name).closest("article")!;
    await screen.findByText("别处.mov");
    expect(row("别处.mov")).toHaveTextContent("正在保存…");
    expect(row("这里.mov")).toHaveTextContent("正在连接…");
    act(() => {
      tus.uploads[0].created("here");
      tus.uploads[0].options.onProgress(2);
    });
    await waitFor(() => expect(row("这里.mov")).toHaveTextContent("正在保存…"));
    // The NAS ended the request before the file was saved: the row stays as
    // it is while the queue asks again.
    act(() => void tus.uploads[0].fail("PATCH", 423, "upload_receipt_pending"));
    expect(transferStore.getSnapshot().uploads[0].phase).toBe("queued");
    expect(row("这里.mov")).toHaveTextContent("正在保存…");
    expect(row("这里.mov")).not.toHaveTextContent("等待中");
    // What keeps the NAS from saving it stands beside that.
    listed = [
      transfer({
        id: "here",
        name: "这里.mov",
        direction: "upload",
        state: "running",
        transferredBytes: 2,
        totalBytes: 2,
        error: { code: "insufficient_storage", message: "" },
      }),
    ];
    await waitFor(() => expect(row("这里.mov")).toHaveTextContent("正在保存…数据卷剩余空间不足"), { timeout: 5000 });
  });

  it("says where the original is when the upload replacing it was given up", async () => {
    const ended = { direction: "upload" as const, replaced: true };
    listed = [
      transfer({
        ...ended,
        id: "failed-here",
        name: "报告.docx",
        state: "failed",
        error: { code: "forbidden", message: "" },
      }),
      transfer({ ...ended, id: "canceled", name: "清单.xlsx", state: "canceled" }),
    ];
    transferStore.attach("user:alice");
    transferStore.enqueue([{ file: new File(["x"], "报告.docx") }], target);
    await waitFor(() => expect(tus.uploads).toHaveLength(1));
    act(() => {
      tus.uploads[0].created("failed-here");
      tus.uploads[0].fail("PATCH", 403, "forbidden");
    });
    open();
    const row = () => screen.getByText("报告.docx").closest("article")!;
    await waitFor(() => expect(row()).toHaveTextContent("原文件已移到回收站"));
    await userEvent.setup().click(await screen.findByRole("button", { name: /传输记录/ }));
    expect((await screen.findByText("清单.xlsx")).closest("div")!.parentElement).toHaveTextContent(
      "原文件已移到回收站",
    );
  });

  it("takes a record the NAS no longer has as removed", async () => {
    const row = transfer({ id: "gone", name: "已不在.txt" });
    listed = [row];
    server.use(
      http.delete("/api/v1/transfers/{transferId}", ({ response }) => {
        listed = [];
        return response.untyped(HttpResponse.json(apiError("not_found"), { status: 404 }));
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    await screen.findByText(row.name);
    await user.click(screen.getByRole("button", { name: "从列表移除" }));
    await waitFor(() => expect(screen.queryByText(row.name)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /核对单条清除结果/ })).toBeNull();
  });

  it("allows a second completed row to be cleared while the first reply is pending", async () => {
    const first = transfer({ id: "download-first", name: "第一条.txt" });
    const second = transfer({ id: "download-second", name: "第二条.txt" });
    listed = [first, second];
    const { promise: pending, resolve: release } = deferred();
    const deletes: string[] = [];
    server.use(
      http.delete("/api/v1/transfers/{transferId}", async ({ params, response }) => {
        const id = String(params.transferId);
        deletes.push(id);
        if (id === first.id) {
          await pending;
          return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
        }
        listed = [first];
        return response.untyped(new HttpResponse(null, { status: 204 }));
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: /传输记录/ }));
      const remove = async (name: string) => {
        const title = await screen.findByText(name);
        const row = title.closest<HTMLElement>(`.${styles.tcHistoryRow}`)!;
        await user.click(within(row).getByRole("button", { name: "从列表移除" }));
      };
      await remove(first.name);
      await waitFor(() => expect(deletes).toEqual([first.id]));
      expect(screen.getByText(first.name)).toBeVisible();
      await remove(second.name);
      await waitFor(() => expect(deletes).toEqual([first.id, second.id]));
      await waitFor(() => expect(screen.queryByText(second.name)).not.toBeInTheDocument());
      expect(screen.getByText(first.name)).toBeVisible();
    } finally {
      release();
    }
  });

  it("keeps one dismissed row until the DELETE reply and checks ambiguity without replay", async () => {
    const row = transfer({ name: "待核对的传输.txt" });
    listed = [row];
    const { promise: reply, resolve: release } = deferred();
    let deletes = 0;
    let checks = 0;
    server.use(
      http.delete("/api/v1/transfers/{transferId}", async ({ response }) => {
        deletes += 1;
        await reply;
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }),
      http.get("/api/v1/transfers/{transferId}", ({ response }) => {
        checks += 1;
        return response.untyped(HttpResponse.json(apiError("not_found"), { status: 404 }));
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: /传输记录/ }));
      await screen.findByText(row.name);
      await user.click(screen.getByRole("button", { name: "从列表移除" }));
      await waitFor(() => expect(deletes).toBe(1));
      expect(screen.getByText(row.name, { exact: true })).toBeVisible();
      expect(checks).toBe(0);
      listed = [];
      release();
      await user.click(await screen.findByRole("button", { name: /核对单条清除结果/ }));
      await waitFor(() => expect(screen.queryByText(row.name)).not.toBeInTheDocument());
      expect(checks).toBe(1);
      expect(deletes).toBe(1);
    } finally {
      release();
    }
  });

  it.each([
    { status: 204, committed: true },
    { status: 503, committed: true },
    { status: 503, committed: false },
    { status: 202, committed: false },
  ])(
    "keeps transfer records until the clear response is known ($status, committed=$committed)",
    async ({ status, committed }) => {
      listed = [transfer({ name: "NAS 已完成.txt" })];
      const { promise: delayed, resolve: release } = deferred();
      let deletes = 0;
      let reads = 0;
      server.use(
        http.get("/api/v1/transfers", ({ response }) => {
          reads++;
          return response(200).json({ items: listed });
        }),
        http.delete("/api/v1/transfers", async ({ response }) => {
          deletes++;
          await delayed;
          if (committed) listed = [];
          if (status === 204) return response(204).empty();
          if (status === 202) return response.untyped(new HttpResponse(null, { status }));
          return response.untyped(HttpResponse.json(apiError("unavailable"), { status }));
        }),
      );
      transferStore.attach("user:alice");
      transferStore
        .trackExternal({
          key: "local-clear-history",
          app: "photos",
          name: "本地已完成.txt",
          size: 42,
          label: "相册",
        })
        .done();
      const queued = transferStore.trackExternal(
        { key: "local-active-history", app: "photos", name: "排队中的.txt", size: 42, label: "相册" },
        { queued: true },
      );
      open();
      const user = userEvent.setup();
      try {
        await user.click(await screen.findByRole("button", { name: /传输记录/ }));
        await screen.findByText("NAS 已完成.txt");
        const clear = screen.getByRole("button", { name: "清除记录" });
        await user.click(clear);
        await waitFor(() => expect(deletes).toBe(1));
        expect(clear).toBeDisabled();
        expect(screen.getByText("NAS 已完成.txt")).toBeVisible();
        expect(screen.getByText("本地已完成.txt")).toBeVisible();
        await user.click(clear);
        const before = reads;
        release();
        await waitFor(() => expect(reads).toBeGreaterThan(before));
        if (status === 204) {
          await waitFor(() => expect(screen.queryByText("NAS 已完成.txt")).not.toBeInTheDocument());
          expect(screen.queryByText("本地已完成.txt")).not.toBeInTheDocument();
        } else {
          expect(await screen.findByText(/无法确认清除记录的结果/)).toBeVisible();
          if (committed) expect(screen.queryByText("NAS 已完成.txt")).not.toBeInTheDocument();
          else expect(screen.getByText("NAS 已完成.txt")).toBeVisible();
          expect(screen.getByText("本地已完成.txt")).toBeVisible();
          await user.click(screen.getByRole("button", { name: "关闭提示" }));
          expect(screen.queryByText(/无法确认清除记录的结果/)).toBeNull();
        }
        expect(deletes).toBe(1);
        await user.click(screen.getByRole("button", { name: /正在传输/ }));
        expect(screen.getByText("排队中的.txt")).toBeVisible();
        act(() => {
          queued.start();
          queued.progress(0.5);
        });
        expect(transferStore.getSnapshot().external).toContainEqual(
          expect.objectContaining({ key: "local-active-history", phase: "running", progress: 0.5 }),
        );
        act(() => queued.done());
        await user.click(screen.getByRole("button", { name: /传输记录/ }));
        expect(screen.getByText("排队中的.txt")).toBeVisible();
      } finally {
        release();
      }
    },
  );

  it("clears a completed upload enriched during confirmation without consuming a reactivated upload", async () => {
    let releaseReceipt!: () => void;
    let releaseClear!: () => void;
    const receipt = new Promise<void>((resolve) => {
      releaseReceipt = resolve;
    });
    const clearReply = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    let receiptReads = 0;
    let deletes = 0;
    server.use(
      http.get("/api/v1/transfers/{transferId}", async ({ response }) => {
        receiptReads++;
        await receipt;
        return response(200).json(
          transfer({ id: "finished-old", direction: "upload", name: "已完成.txt", savedName: "改名后.txt" }),
        );
      }),
      http.delete("/api/v1/transfers", async ({ response }) => {
        deletes++;
        await clearReply;
        return response(204).empty();
      }),
    );
    transferStore.attach("user:alice");
    transferStore.enqueue([{ file: new File(["x"], "已完成.txt") }], target);
    transferStore.enqueue([{ file: new File(["y"], "重新上传.txt") }], target);
    await waitFor(() => expect(tus.uploads).toHaveLength(2));
    const retry = transferStore.getSnapshot().uploads.find((upload) => upload.name === "重新上传.txt")!;
    transferStore.cancel(retry.key);
    tus.uploads[0].created("finished-old");
    tus.uploads[0].options.onSuccess();
    open();
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: /传输记录/ }));
      const clear = screen.getByRole("button", { name: "清除记录" });
      expect(screen.getByText("已完成.txt")).toBeVisible();
      await user.click(clear);
      await waitFor(() => expect(deletes).toBe(1));
      expect(clear).toBeDisabled();
      act(() => transferStore.retry(retry.key));
      expect(transferStore.getSnapshot().uploads.find((upload) => upload.key === retry.key)?.phase).toBe("queued");
      releaseReceipt();
      await screen.findByText("已保存为“改名后.txt”");
      releaseClear();
      await waitFor(() => expect(transferStore.getSnapshot().historyClear).toBeUndefined());
      expect(screen.queryByText("已完成.txt")).not.toBeInTheDocument();
      expect(screen.queryByText("已保存为“改名后.txt”")).not.toBeInTheDocument();
      expect(receiptReads).toBe(1);
      expect(deletes).toBe(1);
      await user.click(screen.getByRole("button", { name: /正在传输/ }));
      expect(screen.getByText("重新上传.txt")).toBeVisible();
      expect(transferStore.getSnapshot().uploads.find((upload) => upload.key === retry.key)?.phase).toBe("running");
    } finally {
      releaseReceipt();
      releaseClear();
    }
  });

  it("retains the last NAS list after a confirmed clear until a fresh read succeeds", async () => {
    listed = [transfer({ name: "旧记录.txt" })];
    let unavailable = false;
    let deletes = 0;
    server.use(
      http.get("/api/v1/transfers", ({ response }) =>
        unavailable
          ? response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }))
          : response(200).json({ items: listed }),
      ),
      http.delete("/api/v1/transfers", ({ response }) => {
        deletes++;
        listed = [];
        unavailable = true;
        return response(204).empty();
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    await screen.findByText("旧记录.txt");
    await user.click(screen.getByRole("button", { name: "清除记录" }));
    const notice = await screen.findByText(/清除已确认，暂时无法刷新/);
    expect(screen.getByText("旧记录.txt")).toBeVisible();
    unavailable = false;
    await act(() => transferStore.refresh());
    expect(notice).not.toBeInTheDocument();
    expect(screen.queryByText("旧记录.txt")).not.toBeInTheDocument();
    expect(deletes).toBe(1);
  });

  it("does not apply a pending clear to the next signed-in account", async () => {
    listed = [transfer({ name: "旧账号记录.txt" })];
    const { promise: delayed, resolve: release } = deferred();
    let oldSignal: AbortSignal | undefined;
    server.use(
      http.delete("/api/v1/transfers", async ({ request, response }) => {
        oldSignal = request.signal;
        await delayed;
        return response(204).empty();
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: /传输记录/ }));
      await screen.findByText("旧账号记录.txt");
      await user.click(screen.getByRole("button", { name: "清除记录" }));
      await waitFor(() => expect(oldSignal).toBeDefined());
      listed = [transfer({ id: "download-other", name: "新账号记录.txt" })];
      act(() => transferStore.attach("user:bob"));
      await waitFor(() => expect(oldSignal?.aborted).toBe(true));
      expect(await screen.findByText("新账号记录.txt")).toBeVisible();
      await act(async () => {
        release();
        await delayed;
      });
      expect(screen.getByText("新账号记录.txt")).toBeVisible();
      expect(screen.queryByText(/无法确认清除记录的结果/)).not.toBeInTheDocument();
    } finally {
      release();
    }
  });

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
      await act(() => clearFinished(transferStore));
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
    await waitFor(() => expect(tus.uploads).toHaveLength(2));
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
    await waitFor(() => expect(tus.uploads).toHaveLength(1));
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

  it("counts a partially finished upload batch only once it moves into history", async () => {
    const done = transfer({
      id: "done",
      direction: "upload",
      batch: "batch-docs",
      name: "完成.txt",
      contentUrl: undefined,
    });
    const waiting = transfer({
      id: "waiting",
      direction: "upload",
      batch: "batch-docs",
      name: "进行.txt",
      state: "running",
      transferredBytes: 512,
      finishedAt: undefined,
      contentUrl: undefined,
    });
    const unrelated = transfer({ id: "unrelated", name: "独立.txt" });
    listed = [done, waiting, unrelated];
    const observed = transfersHandlers(() => listed);
    server.use(...observed.handlers);
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "上传 2 个文件" });
    const history = screen.getByRole("button", { name: /传输记录/ });
    await user.click(history);
    await screen.findByText("独立.txt");
    expect(screen.getByText("最近 1 条，保留 30 天")).toBeVisible();
    expect(history).toHaveTextContent("1");
    expect(screen.queryByText("完成.txt")).toBeNull();
    await user.click(screen.getByRole("radio", { name: "上传" }));
    expect(screen.queryByText("独立.txt")).toBeNull();
    listed = [done, { ...waiting, state: "completed", transferredBytes: 1024, finishedAt: done.finishedAt }, unrelated];
    await act(() => transferStore.refresh());
    await screen.findByText("最近 3 条，保留 30 天");
    await screen.findByText("上传 2 个文件");
    await user.click(screen.getByRole("button", { name: "展开文件" }));
    expect(screen.getByText("完成.txt")).toBeVisible();
    expect(screen.getByText("进行.txt")).toBeVisible();
    expect(history).toHaveTextContent("3");
    expect(observed.sent).toEqual([]);
    expect(tus.uploads).toHaveLength(0);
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

describe("download ticket reuse", () => {
  const item = (state: Transfer["state"], extra: Partial<Transfer> = {}) =>
    transfer({
      id: state,
      name: `${state} 文档.txt`,
      state,
      contentUrl: `/api/v1/transfers/${state}/content`,
      ...extra,
    });
  const historyRow = (name: string) => screen.getByText(name).closest<HTMLElement>(`.${styles.tcHistoryRow}`)!;

  it("keeps canceled download history available for removal without offering its retired ticket", async () => {
    const canceled = item("canceled");
    listed = [canceled];
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    await screen.findByText(canceled.name);
    const row = within(historyRow(canceled.name));
    expect(row.getByRole("button", { name: "从列表移除" })).toBeEnabled();
    expect(row.queryByRole("button", { name: "重新下载" })).toBeNull();
  });

  it("does not use a stale or canceled ticket passed to the action", async () => {
    const canceled = item("canceled");
    listed = [canceled];
    transferStore.attach("user:alice");
    open();
    await waitFor(() => expect(transferStore.getSnapshot().server).toEqual([canceled]));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    act(() => transferStore.retryDownload(canceled));
    expect(click).not.toHaveBeenCalled();
    expect(transferStore.getSnapshot().server).toEqual([canceled]);
    act(() => transferStore.retryDownload({ ...canceled, state: "failed" }));
    expect(click).not.toHaveBeenCalled();
    expect(transferStore.getSnapshot().server).toEqual([canceled]);
  });

  it.each(["failed", "completed"] as const)("moves a %s ticket to a fresh current attempt", async (state) => {
    const prior = item(state, {
      kind: "archive",
      skipped: 3,
      error: state === "failed" ? { code: "interrupted", message: "" } : undefined,
    });
    listed = [prior];
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    await screen.findByText(prior.name);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await user.click(within(historyRow(prior.name)).getByRole("button", { name: "重新下载" }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.contexts[0]).toHaveProperty("href", expect.stringContaining(prior.contentUrl!));
    expect(transferStore.getSnapshot().server[0]).toMatchObject({ state: "pending", id: prior.id });
    await user.click(screen.getByRole("button", { name: /正在传输/ }));
    const active = await screen.findByRole("article", { name: `下载 ${prior.name}` });
    expect(within(active).getByRole("button", { name: "取消" })).toBeEnabled();
    expect(within(active).queryByRole("button", { name: "从列表移除" })).toBeNull();
    expect(transferStore.getSnapshot().server[0].finishedAt).toBeUndefined();
    expect(transferStore.getSnapshot().server[0].skipped).toBeUndefined();
    expect(transferStore.getSnapshot().server[0].error).toBeUndefined();
  });

  it("keeps a partial download current and retryable without marking it failed", async () => {
    const partial = item("interrupted", { finishedAt: undefined, transferredBytes: 512 });
    listed = [partial];
    transferStore.attach("user:alice");
    open();
    const active = await screen.findByRole("article", { name: `下载 ${partial.name}` });
    expect(within(active).getByText("连接中断，浏览器可继续下载")).toBeVisible();
    expect(within(active).queryByRole("button", { name: "从列表移除" })).toBeNull();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fireEvent.click(within(active).getByRole("button", { name: "重新下载" }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.contexts[0]).toHaveProperty("href", expect.stringContaining(partial.contentUrl!));
    expect(transferStore.getSnapshot().server[0]).toMatchObject({ state: "pending", transferredBytes: 512 });
    expect(transferStore.getSnapshot().server[0].finishedAt).toBeUndefined();
  });
});

it.each(["failed", "completed", "interrupted"] as const)(
  "does not reopen a %s download action from a list admitted before retry",
  async (state) => {
    const old = transfer({
      id: "held-download",
      name: "旧文档.txt",
      contentUrl: "/api/v1/transfers/held-download/content",
      state,
      error: state === "failed" ? { code: "interrupted", message: "" } : undefined,
      finishedAt: state === "interrupted" ? undefined : new Date().toISOString(),
      transferredBytes: state === "completed" ? 1024 : 256,
    });
    listed = [old];
    const { promise: held, resolve: release } = deferred();
    const received = deferred();
    let holdNext = false;
    let staleSignal: AbortSignal | undefined;
    let reads = 0;
    server.use(
      http.get("/api/v1/transfers", async ({ request, response }) => {
        reads++;
        const captured = listed;
        if (holdNext) {
          holdNext = false;
          staleSignal = request.signal;
          received.resolve();
          await held;
        }
        return response(200).json({ items: captured });
      }),
    );
    transferStore.attach("user:alice");
    open();
    const user = userEvent.setup();
    if (state !== "interrupted") await user.click(await screen.findByRole("button", { name: /传输记录/ }));
    await screen.findByRole("button", { name: "重新下载" });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      holdNext = true;
      let staleRead: Promise<void> | undefined;
      act(() => {
        staleRead = transferStore.retryList();
      });
      await received.promise;
      const oldReads = reads;
      await user.click(screen.getByRole("button", { name: "重新下载" }));
      expect(click).toHaveBeenCalledTimes(1);
      expect(click.mock.contexts[0]).toHaveProperty("href", expect.stringContaining(old.contentUrl!));
      expect(transferStore.getSnapshot().server[0]).toMatchObject({ id: old.id, state: "pending" });
      listed = [
        {
          ...old,
          state: "running",
          finishedAt: undefined,
          error: undefined,
          skipped: undefined,
          transferredBytes: 384,
        },
      ];
      await act(async () => {
        release();
        await staleRead;
      });
      const resurrected = screen.queryByRole("button", { name: "重新下载" });
      if (resurrected) await user.click(resurrected);
      expect(click).toHaveBeenCalledTimes(1);
      expect(staleSignal?.aborted).toBe(true);
      expect(transferStore.getSnapshot().server[0]).toMatchObject({ id: old.id, state: "pending" });
      expect(screen.queryByRole("button", { name: "从列表移除" })).toBeNull();
      await act(async () => {
        await transferStore.refresh();
      });
      expect(reads).toBeGreaterThan(oldReads);
      await user.click(screen.getByRole("button", { name: /正在传输/ }));
      const active = await screen.findByRole("article", { name: `下载 ${old.name}` });
      expect(within(active).getByRole("button", { name: "取消" })).toBeEnabled();
      expect(within(active).queryByRole("button", { name: "重新下载" })).toBeNull();
      expect(transferStore.getSnapshot().server[0]).toMatchObject({
        id: old.id,
        state: "running",
        transferredBytes: 384,
      });
      expect(click).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  },
);

it("keeps all expanded history rows quiet on unrelated progress while updating changed rows, actions and destination callbacks", async () => {
  const first = transfer({
    id: "history-first",
    name: "完成甲.txt",
    direction: "upload",
    batch: "history-batch",
    contentUrl: undefined,
  });
  const second = transfer({
    id: "history-second",
    name: "完成乙.txt",
    direction: "upload",
    batch: "history-batch",
    contentUrl: undefined,
  });
  const direct = transfer({ id: "history-direct", name: "独立下载.txt" });
  listed = [first, second, direct];
  const checks = vi.spyOn(fileTypes, "isPreviewableImage");
  const openA = vi.fn();
  const openB = vi.fn();
  transferStore.attach("user:alice");
  const panel = render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={openA} />);
  await userEvent.setup().click(await screen.findByRole("button", { name: /传输记录/ }));
  await screen.findByText(direct.name);
  fireEvent.click(screen.getByRole("button", { name: "展开文件" }));
  const row = (name: string) => screen.getByText(name).closest<HTMLElement>(`.${styles.tcHistoryRow}`)!;
  expect(row(first.name)).toBeVisible();
  expect(row(second.name)).toBeVisible();
  expect(row(direct.name)).toBeVisible();
  const active = {
    key: "unrelated",
    app: "photos" as const,
    label: "其他上传",
    name: "正在上传.txt",
    size: 1000,
    phase: "running" as const,
    progress: 0,
    createdAt: Date.now(),
  };
  checks.mockClear();
  for (let progress = 1; progress <= 3; progress++) {
    act(() => transferStore.set({ external: [{ ...active, progress: progress / 10 }] }));
  }
  expect(checks).not.toHaveBeenCalled();
  expect(row(first.name)).toBeVisible();
  expect(row(second.name)).toBeVisible();
  expect(row(direct.name)).toBeVisible();

  const changed = {
    ...second,
    name: "失败乙.txt",
    state: "failed" as const,
    error: { code: "interrupted", message: "" },
    savedName: "另存乙.txt",
  };
  listed = [first, changed, direct];
  checks.mockClear();
  await act(() => transferStore.refresh());
  const updated = row(changed.name);
  expect(updated).toHaveTextContent("失败");
  expect(updated).toHaveTextContent("连接中断");
  expect(updated).toHaveTextContent("已保存为“另存乙.txt”");
  expect(checks.mock.calls.map(([name]) => name)).toEqual([changed.name]);
  expect(screen.queryByText(second.name)).toBeNull();

  // A dismissal is store state outside the row's props; RowActions still
  // follows its existing independent subscription even when the row is quiet.
  checks.mockClear();
  act(() =>
    transferStore.set({
      dismissals: new Map([[first.id, { id: first.id, name: first.name, server: first, state: "pending" }]]),
    }),
  );
  expect(within(row(first.name)).queryByRole("button", { name: "从列表移除" })).toBeNull();
  expect(within(updated).getByRole("button", { name: "从列表移除" })).toBeEnabled();
  expect(checks).not.toHaveBeenCalled();
  act(() => transferStore.set({ dismissals: undefined }));
  expect(within(row(first.name)).getByRole("button", { name: "从列表移除" })).toBeEnabled();

  panel.rerender(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={openB} />);
  fireEvent.click(within(row(first.name)).getByRole("button", { name: /上传到/ }));
  expect(openA).not.toHaveBeenCalled();
  expect(openB).toHaveBeenCalledExactlyOnceWith(first.location);
});

it("updates a memoized history row's clock on the next render when the host time zone changes", async () => {
  const finishedAt = "2026-10-12T08:34:00Z";
  listed = [transfer({ id: "zoned-history", name: "时区记录.txt", finishedAt })];
  let zone = "UTC";
  const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolvedOptions.call(this), timeZone: zone };
  });
  transferStore.attach("user:alice");
  open();
  await userEvent.setup().click(await screen.findByRole("button", { name: /传输记录/ }));
  const row = (await screen.findByText("时区记录.txt")).closest<HTMLElement>(`.${styles.tcHistoryRow}`)!;
  expect(row.querySelector("time")).toHaveTextContent("08:34");
  const terminal = transferStore.getSnapshot().server;
  zone = "Asia/Shanghai";
  act(() => transferStore.set({ rates: { ...transferStore.getSnapshot().rates, upload: 1 } }));
  expect(transferStore.getSnapshot().server).toBe(terminal);
  expect(row.querySelector("time")).toHaveTextContent("16:34");
});

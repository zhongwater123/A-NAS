import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tus = vi.hoisted(() => {
  class FakeUpload {
    url: string | null = null;
    constructor(
      readonly file: File,
      readonly options: {
        onUploadUrlAvailable: () => void;
        onProgress: (sent: number, total: number) => void;
        onSuccess: () => void;
        onError: (error: Error) => void;
        onShouldRetry: (error: Error) => boolean;
      },
    ) {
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
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

import type { FileEntry } from "../api.generated";
import { FilePanel } from "../files/FilePanel";
import { SharesProvider } from "../shares/SharesProvider";
import { deferred } from "../test/deferred";
import { entry, filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import type { Transfer, TransferLocation } from "./api";
import { transferItems } from "./model";
import { clearFinished, dismiss } from "./records";
import { transferStore } from "./store";
import { TransferCenter } from "./TransferCenter";
import { TransferToasts } from "./TransferNotices";

fixToday();

const folderEntry = folder("资料");
const originalName = "计划.bin";
const savedName = "计划 (1).bin";
const uploadID = "upload:report";
const target: TransferLocation = {
  spaceId: sharedSpace.id,
  spaceKind: "shared",
  folders: [{ id: folderEntry.id, name: folderEntry.name }],
};
const saved = entry(savedName, { id: "file:written", parentId: folderEntry.id, sizeBytes: 8 });
const interrupted = () =>
  transfer({
    id: uploadID,
    direction: "upload",
    name: originalName,
    location: target,
    totalBytes: 8,
    transferredBytes: 4,
    state: "interrupted",
    contentUrl: undefined,
    finishedAt: undefined,
  });
const completed = () =>
  transfer({
    ...interrupted(),
    state: "completed",
    transferredBytes: 8,
    savedName,
    entryId: saved.id,
    finishedAt: new Date().toISOString(),
  });

function gate() {
  const { promise: wait, resolve: open } = deferred();
  return { wait, open };
}

function setup(first: Transfer | null = interrupted()) {
  const entries: FileEntry[] = [folderEntry];
  let listed = first;
  const reads: string[] = [];
  const reports = vi.fn();
  const unsubscribe = transferStore.onUploaded(reports);
  const transfers = transfersHandlers(() => (listed ? [listed] : []));
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries, onList: (_, parentId) => reads.push(parentId) }),
    ...transfers.handlers,
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
  return {
    onList: (result: Transfer) => (listed = result),
    storeFile: () => entries.push(saved),
    targetReads: () => reads.filter((parentId) => parentId === folderEntry.id).length,
    reports,
    unsubscribe,
    sent: transfers.sent,
  };
}

async function openAndUpload(acknowledged = true) {
  // Attach only one signed-in account; no real files or external network.
  transferStore.attach("user:alice");
  const noop = () => undefined;
  render(
    <SharesProvider userId="user:alice" active={false} onOpen={noop}>
      <FilePanel
        userID="user:alice"
        intent={target}
        onIntentHandled={noop}
        onOpenTransfers={noop}
        onOpenPhotos={noop}
        onOpenMedia={noop}
        onOpenMusic={noop}
      />
      <TransferCenter onOpenFiles={noop} onOpenLocation={noop} />
    </SharesProvider>,
  );
  const user = userEvent.setup();
  const files = await screen.findByRole("region", { name: "文件浏览器" });
  const input = files.querySelector<HTMLInputElement>('input[type="file"]');
  expect(input).toBeTruthy();
  await user.upload(input!, new File(acknowledged ? ["12345678"] : [], originalName));
  expect(tus.uploads).toHaveLength(1);
  if (acknowledged) {
    act(() => {
      tus.uploads[0].created(uploadID);
      tus.uploads[0].options.onProgress(4, 8);
    });
  }
  const row = () => screen.getByRole("article", { name: `上传 ${originalName}` });
  return {
    files,
    row,
    user,
    cancel: () => user.click(within(row()).getByRole("button", { name: "取消" })),
    openHistory: () => user.click(screen.getByRole("button", { name: /传输记录/ })),
  };
}

beforeEach(() => {
  tus.uploads.length = 0;
  localStorage.clear();
});
afterEach(() => transferStore.reset());

it("shows an unconfirmed zero-byte creation and only offers to remove its local row", async () => {
  const fixture = setup(null);
  try {
    const ui = await openAndUpload(false);
    const error = Object.assign(new Error("creation receipt unavailable"), {
      originalRequest: { getMethod: () => "POST" },
      originalResponse: {
        getStatus: () => 423,
        getBody: () => JSON.stringify({ error: { code: "upload_receipt_pending" } }),
      },
    });
    const { options } = tus.uploads[0];
    expect(options.onShouldRetry(error)).toBe(false);
    act(() => options.onError(error));
    const row = within(ui.row());
    expect(row.getByText("创建结果未确认")).toBeInTheDocument();
    expect(row.getByText(/文件可能已经保存，请检查目标文件夹/)).toBeInTheDocument();
    expect(row.queryByRole("button", { name: /取消|^重试$/ })).toBeNull();
    await ui.user.click(row.getByRole("button", { name: "从列表移除" }));
    expect(screen.queryByRole("article", { name: `上传 ${originalName}` })).toBeNull();
    expect(fixture.sent).toEqual([]);
    expect(fixture.reports).not.toHaveBeenCalled();
  } finally {
    fixture.unsubscribe();
  }
});

describe("canceling a file manager upload", () => {
  it("allows a failed receipt to be removed without canceling a terminal upload again", async () => {
    const fixture = setup();
    const failed: Transfer = {
      ...interrupted(),
      state: "failed",
      error: { code: "file_too_large", message: "failed" },
      finishedAt: new Date().toISOString(),
    };
    server.use(http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) => response(200).json(failed)));
    try {
      const ui = await openAndUpload();
      await ui.cancel();
      const row = within(ui.row());
      expect(await row.findByText(/文件大于数据卷可用空间/)).toBeInTheDocument();
      expect(row.queryByRole("button", { name: "取消" })).toBeNull();
      await ui.user.click(row.getByRole("button", { name: "从列表移除" }));
      expect(transferStore.getSnapshot().uploads).toHaveLength(0);
      expect(tus.uploads).toHaveLength(1);
    } finally {
      fixture.unsubscribe();
    }
  });

  it("waits to announce the batch until a late saved file is confirmed", async () => {
    const fixture = setup();
    const reply = gate();
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", async ({ response }) => {
        await reply.wait;
        return response(200).json(completed());
      }),
    );
    try {
      const ui = await openAndUpload();
      render(<TransferToasts hidden={false} onOpen={() => undefined} />);
      await ui.cancel();
      expect(screen.queryByText("已上传 1 个文件")).toBeNull();
      reply.open();
      expect(await screen.findByText("已上传 1 个文件")).toBeInTheDocument();
    } finally {
      reply.open();
      fixture.unsubscribe();
    }
  });

  it("never sends a bulk history delete that could overtake an active upload's cancel", async () => {
    const fixture = setup();
    const clear = vi.fn();
    server.use(
      http.delete("/api/v1/transfers", ({ response }) => {
        clear();
        return response(204).empty();
      }),
    );
    try {
      await openAndUpload();
      await act(() => clearFinished(transferStore));
      expect(clear).not.toHaveBeenCalled();
    } finally {
      fixture.unsubscribe();
    }
  });

  it("only repeats a lost cancellation on request after checking the upload is still active", async () => {
    const fixture = setup();
    const asked = vi.fn();
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) => {
        asked();
        return asked.mock.calls.length === 1
          ? response.untyped(HttpResponse.error())
          : response(200).json({ ...interrupted(), state: "canceled", finishedAt: new Date().toISOString() });
      }),
      http.get("/api/v1/transfers/{transferId}", ({ response }) => response(200).json(interrupted())),
    );
    try {
      const ui = await openAndUpload();
      await ui.cancel();
      expect(screen.queryByRole("button", { name: "再次请求取消" })).toBeNull();
      await ui.user.click(await screen.findByRole("button", { name: "查询取消结果" }));
      const again = await screen.findByRole("button", { name: "再次请求取消" });
      expect(asked).toHaveBeenCalledTimes(1);
      await ui.user.click(again);
      await waitFor(() => expect(transferStore.getSnapshot().uploads[0].phase).toBe("canceled"));
      expect(asked).toHaveBeenCalledTimes(2);
      expect(tus.uploads).toHaveLength(1);
    } finally {
      fixture.unsubscribe();
    }
  });

  it("lets the user leave a missing cancellation receipt without retrying or deleting on the NAS", async () => {
    const fixture = setup();
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) => response.untyped(HttpResponse.error())),
      http.get("/api/v1/transfers/{transferId}", ({ response }) =>
        response.untyped(HttpResponse.json({ error: { code: "not_found", message: "gone" } }, { status: 404 })),
      ),
    );
    try {
      const ui = await openAndUpload();
      await ui.cancel();
      render(<TransferToasts hidden={false} onOpen={() => undefined} />);
      await ui.user.click(await screen.findByRole("button", { name: "查询取消结果" }));
      const row = within(ui.row());
      expect(await row.findByText(/找不到取消记录/)).toBeInTheDocument();
      expect(screen.getByText("1 个文件的上传结果未确认")).toBeInTheDocument();
      expect(row.queryByRole("button", { name: "重试" })).toBeNull();
      await ui.user.click(row.getByRole("button", { name: "从列表移除" }));
      expect(fixture.sent).toEqual([]);
      expect(tus.uploads).toHaveLength(1);
    } finally {
      fixture.unsubscribe();
    }
  });
  it("keeps a completed NAS receipt, actual name and exactly one target refresh even after an older poll arrives", async () => {
    const fixture = setup();
    const requested: string[] = [];
    const latePoll = gate();
    const gotPoll = gate();
    try {
      server.use(
        http.post("/api/v1/transfers/{transferId}/cancel", ({ params, response }) => {
          requested.push(params.transferId);
          fixture.onList(completed());
          return response(200).json(completed());
        }),
      );
      const ui = await openAndUpload();
      await waitFor(() => expect(fixture.targetReads()).toBe(1));
      // The last part has committed, but the browser never received onSuccess.
      fixture.storeFile();
      server.use(
        http.get("/api/v1/transfers", async ({ response }) => {
          gotPoll.open();
          await latePoll.wait;
          return response(200).json({ items: [interrupted()] });
        }),
      );
      const older = transferStore.refresh();
      await gotPoll.wait;
      await ui.cancel();
      await waitFor(() => expect(requested).toEqual([uploadID]));
      await ui.openHistory();
      const history = await screen.findByRole("region", { name: "今天" });
      expect(await within(history).findByText(`已保存为“${savedName}”`)).toBeInTheDocument();
      expect(within(history).queryByText("已取消")).toBeNull();
      await within(ui.files).findByRole("row", { name: /计划 \(1\)\.bin/ });
      expect(transferItems(transferStore.getSnapshot())[0]).toMatchObject({
        status: "completed",
        total: 8,
        transferred: 8,
        savedName,
      });

      await act(async () => {
        latePoll.open();
        await older;
        tus.uploads[0].options.onSuccess(); // A stopped tus callback must not publish arrival twice.
      });
      expect(transferItems(transferStore.getSnapshot())[0]).toMatchObject({
        status: "completed",
        transferred: 8,
        savedName,
      });
      expect(fixture.targetReads()).toBe(2);
      expect(fixture.reports).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...target, parentId: folderEntry.id }),
      );
      expect(tus.uploads).toHaveLength(1);
      expect(fixture.sent).toEqual([]);
    } finally {
      latePoll.open();
      fixture.unsubscribe();
    }
  });

  it("attributes a canceled receipt to the NAS and honors a later completed receipt", async () => {
    const fixture = setup();
    const waitReply = gate();
    try {
      const asked = vi.fn();
      server.use(
        http.post("/api/v1/transfers/{transferId}/cancel", async ({ params, response }) => {
          asked(params.transferId);
          await waitReply.wait;
          const canceled: Transfer = { ...interrupted(), state: "canceled", finishedAt: new Date().toISOString() };
          fixture.onList(canceled);
          return response(200).json(canceled);
        }),
      );
      const ui = await openAndUpload();
      await waitFor(() => expect(fixture.targetReads()).toBe(1));
      await ui.cancel();
      await waitFor(() => expect(asked).toHaveBeenCalledExactlyOnceWith(uploadID));
      expect(within(ui.row()).getByText("正在确认取消")).toBeInTheDocument();
      expect(screen.queryByText("已取消")).toBeNull();

      await act(async () => waitReply.open());
      await ui.openHistory();
      expect(await screen.findByText("NAS 报告取消")).toBeInTheDocument();
      expect(screen.getByText("文件可能已保存，请检查目标文件夹")).toBeInTheDocument();
      act(() => tus.uploads[0].options.onSuccess());
      expect(screen.getByText("NAS 报告取消")).toBeInTheDocument();
      expect(fixture.reports).not.toHaveBeenCalled();
      expect(fixture.targetReads()).toBe(1);
      expect(tus.uploads).toHaveLength(1);

      fixture.storeFile();
      fixture.onList(completed());
      await act(() => transferStore.refresh());
      expect(await screen.findByText(`已保存为“${savedName}”`)).toBeInTheDocument();
      await within(ui.files).findByRole("row", { name: /计划 \(1\)\.bin/ });
      expect(screen.queryByText("NAS 报告取消")).toBeNull();
      expect(fixture.reports).toHaveBeenCalledTimes(1);
      expect(fixture.targetReads()).toBe(2);
      expect(asked).toHaveBeenCalledExactlyOnceWith(uploadID);
    } finally {
      waitReply.open();
      fixture.unsubscribe();
    }
  });

  it("preserves the only NAS completion receipt until it is confirmed, then lets history be cleared", async () => {
    const fixture = setup();
    const older = transfer({ id: "old-download", name: "更早完成的下载.mp4" });
    const canList = gate();
    const cleared = vi.fn();
    let stored = [interrupted(), older];
    let holdPolls = false;
    server.use(
      http.get("/api/v1/transfers", async ({ response }) => {
        if (holdPolls) await canList.wait;
        return response(200).json({ items: stored });
      }),
      http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) => response.untyped(HttpResponse.error())),
      http.delete("/api/v1/transfers", ({ response }) => {
        cleared();
        stored = stored.filter((item) => !item.finishedAt);
        return response(204).empty();
      }),
    );
    try {
      const ui = await openAndUpload();
      await waitFor(() => expect(transferStore.getSnapshot().server).toContainEqual(older));
      fixture.storeFile();
      holdPolls = true;
      stored = [completed(), older];
      await ui.cancel();
      expect(await screen.findByText("取消结果未确认")).toBeInTheDocument();
      await ui.openHistory();
      expect(await screen.findByText(older.name)).toBeInTheDocument();
      const clear = screen.getByRole("button", { name: "清除记录" });
      const disabledWhilePending = clear.hasAttribute("disabled");
      const hint = screen.queryByText(/还有上传的取消结果未确认/);
      await ui.user.click(clear);
      // On the buggy build wait until the real DELETE has removed the receipt.
      if (!disabledWhilePending) await waitFor(() => expect(cleared).toHaveBeenCalledTimes(1));

      await act(async () => {
        holdPolls = false;
        canList.open();
        await transferStore.refresh();
      });
      expect(stored.some((item) => item.id === uploadID)).toBe(true);
      expect(disabledWhilePending).toBe(true);
      expect(hint).not.toBeNull();
      expect(cleared).not.toHaveBeenCalled();
      expect(await screen.findByText(`已保存为“${savedName}”`)).toBeInTheDocument();
      await within(ui.files).findByRole("row", { name: /计划 \(1\)\.bin/ });
      expect(fixture.reports).toHaveBeenCalledTimes(1);

      expect(clear).toBeEnabled();
      expect(screen.queryByText(/还有上传的取消结果未确认/)).toBeNull();
      await ui.user.click(clear);
      await waitFor(() => expect(cleared).toHaveBeenCalledTimes(1));
      expect(stored).toEqual([]);
    } finally {
      canList.open();
      fixture.unsubscribe();
    }
  });

  it("guards direct history deletion calls, not the deletion of another transfer", async () => {
    const fixture = setup();
    const older = transfer({ id: "other-download" });
    const history = transfersHandlers(() => [interrupted(), older]);
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) => response.untyped(HttpResponse.error())),
      ...history.handlers,
    );
    try {
      const ui = await openAndUpload();
      await waitFor(() => expect(transferStore.getSnapshot().server).toContainEqual(older));
      await ui.cancel();
      expect(await screen.findByText("取消结果未确认")).toBeInTheDocument();
      const key = transferStore.getSnapshot().uploads[0].key;
      await act(async () => {
        await clearFinished(transferStore);
        dismiss(transferStore, key);
        dismiss(transferStore, uploadID);
      });
      expect(transferStore.getSnapshot().uploads[0]).toMatchObject({ key, transferId: uploadID, phase: "canceling" });
      expect(history.sent).toEqual([]);

      await act(async () => {
        await dismiss(transferStore, older.id);
      });
      await waitFor(() => expect(history.sent).toEqual([{ method: "DELETE", path: `/api/v1/transfers/${older.id}` }]));
    } finally {
      fixture.unsubscribe();
    }
  });

  it("does not call an interrupted upload canceled when cancel loses its reply; a read-only check resolves it", async () => {
    const fixture = setup();
    try {
      const asked = vi.fn();
      server.use(
        http.post("/api/v1/transfers/{transferId}/cancel", ({ params, response }) => {
          asked(params.transferId);
          return response.untyped(HttpResponse.error());
        }),
      );
      const ui = await openAndUpload();
      await waitFor(() => expect(fixture.targetReads()).toBe(1));
      await ui.cancel();
      expect(await screen.findByText(/取消结果未确认/)).toBeInTheDocument();
      await act(() => transferStore.refresh());
      expect(within(ui.row()).getByText(/取消结果未确认/)).toBeInTheDocument();
      expect(screen.queryByText("已取消")).toBeNull();
      expect(within(ui.row()).queryByRole("button", { name: /继续|^重试$|从列表移除/ })).toBeNull();
      const query = () => within(ui.row()).getByRole("button", { name: "查询取消结果" });
      const lookedUp = vi.fn();
      let receipt = interrupted();
      server.use(
        http.get("/api/v1/transfers/{transferId}", ({ params, response }) => {
          lookedUp(params.transferId);
          return response(200).json(receipt);
        }),
      );
      await ui.user.click(query());
      expect(await screen.findByText("取消结果未确认")).toBeInTheDocument();
      expect(lookedUp).toHaveBeenCalledExactlyOnceWith(uploadID);
      expect(asked).toHaveBeenCalledExactlyOnceWith(uploadID);

      fixture.storeFile();
      receipt = completed();
      await ui.user.click(query());
      await ui.openHistory();
      expect(await screen.findByText(`已保存为“${savedName}”`)).toBeInTheDocument();
      await within(ui.files).findByRole("row", { name: /计划 \(1\)\.bin/ });
      expect(fixture.reports).toHaveBeenCalledTimes(1);
      expect(fixture.targetReads()).toBe(2);
      expect(asked).toHaveBeenCalledExactlyOnceWith(uploadID);
      expect(lookedUp.mock.calls).toEqual([[uploadID], [uploadID]]);
      expect(tus.uploads).toHaveLength(1);
      expect(fixture.sent).toEqual([]);
    } finally {
      fixture.unsubscribe();
    }
  });
});
it("issues one cancellation while a server-only download receipt is pending", async () => {
  const active = transfer({ id: "download-server-only", name: "资料.zip", state: "running", finishedAt: undefined });
  let listed = active;
  const canceled = transfer({ ...active, state: "canceled", finishedAt: new Date().toISOString() });
  const held = gate();
  let requests = 0;
  server.use(...transfersHandlers(() => [listed]).handlers);
  server.use(
    http.post("/api/v1/transfers/{transferId}/cancel", async ({ params, response }) => {
      expect(params.transferId).toBe(active.id);
      requests++;
      await held.wait;
      listed = canceled;
      return response(200).json(canceled);
    }),
  );
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
  const user = userEvent.setup();
  const row = await screen.findByRole("article", { name: "下载 资料.zip" });
  const button = within(row).getByRole("button", { name: "取消" });
  try {
    await user.click(button);
    await waitFor(() => expect(requests).toBe(1));
    await user.click(button);
    held.open();
    await waitFor(() => expect(screen.queryByRole("article", { name: "下载 资料.zip" })).not.toBeInTheDocument());
    expect(requests).toBe(1);
  } finally {
    held.open();
  }
});

it.each([true, false])("keeps an ambiguous download cancellation read-only (applied: %s)", async (applied) => {
  const active = transfer({ id: "download-unconfirmed", name: "备份.zip", state: "running", finishedAt: undefined });
  const canceled = transfer({ ...active, state: "canceled", finishedAt: new Date().toISOString() });
  let posts = 0;
  let detailReads = 0;
  let listed = active;
  server.use(...transfersHandlers(() => [listed]).handlers);
  server.use(
    http.post("/api/v1/transfers/{transferId}/cancel", () => {
      posts++;
      return HttpResponse.json({ error: { code: "unknown", message: "无法确认" } }, { status: 503 });
    }),
    http.get("/api/v1/transfers/{transferId}", ({ params, response }) => {
      expect(params.transferId).toBe(active.id);
      detailReads++;
      if (detailReads === 1)
        return HttpResponse.json({ error: { code: "unknown", message: "查询失败" } }, { status: 503 });
      if (applied) listed = canceled;
      return response(200).json(listed);
    }),
  );
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
  const user = userEvent.setup();
  const row = await screen.findByRole("article", { name: "下载 备份.zip" });
  await user.click(within(row).getByRole("button", { name: "取消" }));
  const check = () => within(row).findByRole("button", { name: "查询取消结果" });
  expect(await check()).toBeInTheDocument();
  expect(within(row).queryByRole("button", { name: "取消" })).toBeNull();
  expect(detailReads).toBe(0);
  await user.click(await check());
  expect(await check()).toBeInTheDocument();
  await user.click(await check());
  await waitFor(() => expect(detailReads).toBe(2));
  if (applied) {
    await waitFor(() => expect(screen.queryByRole("article", { name: "下载 备份.zip" })).not.toBeInTheDocument());
  } else {
    expect(await check()).toBeInTheDocument();
  }
  expect(posts).toBe(1);
});

it.each([false, true])(
  "uses actual completed receipt only for its original account (switch: %s)",
  async (switchAccount) => {
    const first = transfer({ id: "download-completed", name: "文档.zip", state: "running", finishedAt: undefined });
    const later = transfer({ ...first, name: "另一个文档.zip", state: "running", finishedAt: undefined });
    const completed = transfer({ ...first, state: "completed", finishedAt: new Date().toISOString() });
    let listed = first;
    let posts = 0;
    const held = gate();
    server.use(...transfersHandlers(() => [listed]).handlers);
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", async ({ response }) => {
        posts++;
        await held.wait;
        if (!switchAccount) listed = completed;
        return response(200).json(completed);
      }),
    );
    transferStore.attach("user:alice");
    render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
    const user = userEvent.setup();
    const row = await screen.findByRole("article", { name: "下载 文档.zip" });
    try {
      await user.click(within(row).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(posts).toBe(1));
      if (switchAccount) {
        listed = later;
        act(() => transferStore.attach("user:bob"));
        expect(await screen.findByRole("article", { name: "下载 另一个文档.zip" })).toBeInTheDocument();
        await act(async () => held.open());
        expect(transferStore.getSnapshot().server).toEqual([later]);
      } else {
        await act(async () => held.open());
        await waitFor(() => expect(transferStore.getSnapshot().server).toEqual([completed]));
      }
      expect(posts).toBe(1);
    } finally {
      held.open();
    }
  },
);

it.each([false, true])(
  "rejects malformed or mismatched cancellation receipts (wrong ID first: %s)",
  async (wrongIdFirst) => {
    const active = transfer({ id: "download-exact", name: "档案.zip", state: "running", finishedAt: undefined });
    const canceled = transfer({ ...active, state: "canceled", finishedAt: new Date().toISOString() });
    const wrongId = { ...canceled, id: "download-other" };
    const malformed = { ...canceled, finishedAt: true, location: undefined };
    let listed = active;
    let posts = 0;
    let reads = 0;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    server.use(...transfersHandlers(() => [listed]).handlers);
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", () => {
        posts++;
        return HttpResponse.json((wrongIdFirst ? wrongId : malformed) as unknown as Transfer);
      }),
      http.get("/api/v1/transfers/{transferId}", () => {
        reads++;
        if (reads === 1) return HttpResponse.json((wrongIdFirst ? malformed : wrongId) as unknown as Transfer);
        if (reads === 2) return HttpResponse.json({ ...canceled, finishedAt: "not-a-date" });
        listed = canceled;
        return HttpResponse.json(canceled);
      }),
    );
    try {
      transferStore.attach("user:alice");
      render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
      const user = userEvent.setup();
      const row = await screen.findByRole("article", { name: "下载 档案.zip" });
      await user.click(within(row).getByRole("button", { name: "取消" }));
      const check = () => within(row).findByRole("button", { name: "查询取消结果" });
      await user.click(await check());
      expect(await check()).toBeInTheDocument();
      expect(transferStore.getSnapshot().server).toEqual([active]);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("the response breaks the contract"),
        expect.anything(),
      );
      await user.click(await check());
      expect(await check()).toBeInTheDocument();
      expect(transferStore.getSnapshot().server).toEqual([active]);
      await user.click(await check());
      await waitFor(() => expect(transferStore.getSnapshot().server).toEqual([canceled]));
      expect([posts, reads]).toEqual([1, 3]);
    } finally {
      warning.mockRestore();
    }
  },
);

it("keeps a terminal transfer observed while an older cancellation reply is pending", async () => {
  const active = transfer({ id: "download-stale", name: "记录.zip", state: "running", finishedAt: undefined });
  const observed = transfer({ ...active, state: "completed", finishedAt: new Date().toISOString() });
  const older = transfer({ ...active, state: "canceled", finishedAt: new Date().toISOString() });
  const held = gate();
  let listed = active;
  let posts = 0;
  server.use(...transfersHandlers(() => [listed]).handlers);
  server.use(
    http.post("/api/v1/transfers/{transferId}/cancel", async ({ response }) => {
      posts++;
      await held.wait;
      return response(200).json(older);
    }),
  );
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
  const user = userEvent.setup();
  const row = await screen.findByRole("article", { name: "下载 记录.zip" });
  try {
    await user.click(within(row).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(posts).toBe(1));
    listed = observed;
    await act(async () => transferStore.refresh());
    expect(transferStore.getSnapshot().server).toEqual([observed]);
    await act(async () => held.open());
    await waitFor(() => expect(transferStore.getSnapshot().serverCancels?.size).toBe(0));
    expect(transferStore.getSnapshot().server).toEqual([observed]);
    expect(posts).toBe(1);
  } finally {
    held.open();
  }
});

it("releases only the unavailable server-cancel record after exact detail not_found", async () => {
  const original = transfer({
    id: "download-removed-elsewhere",
    name: "目标.zip",
    state: "running",
    finishedAt: undefined,
  });
  const other = transfer({ id: "download-existing-history", name: "另一条.zip" });
  let items = [original, other];
  let posts = 0;
  let detailReads = 0;
  let clearWrites = 0;
  const stale = gate();
  let holdList = false;
  let heldLists = 0;
  let listAborted = false;
  server.use(...transfersHandlers(() => items).handlers);
  server.use(
    http.get("/api/v1/transfers", async ({ request, response }) => {
      if (!holdList) return response(200).json({ items });
      heldLists++;
      request.signal.addEventListener("abort", () => (listAborted = true), { once: true });
      await stale.wait;
      return response(200).json({ items: [original, other] });
    }),
    http.post("/api/v1/transfers/{transferId}/cancel", () => {
      posts++;
      return HttpResponse.json({ error: { code: "temporary", message: "响应不可用" } }, { status: 503 });
    }),
    http.get("/api/v1/transfers/{transferId}", ({ params, response }) => {
      expect(params.transferId).toBe(original.id);
      detailReads++;
      if (detailReads === 2)
        return HttpResponse.json({ error: { code: "forbidden", message: "不可读" } }, { status: 403 });
      if (detailReads === 3)
        return HttpResponse.json({ error: { code: "unavailable", message: "不可读" } }, { status: 503 });
      if (detailReads === 4) return response(200).json(original);
      return response(404).json({
        error: {
          code: detailReads === 1 ? "not_the_transfer_contract" : "not_found",
          message: "the file or folder was not found",
        },
      });
    }),
    http.delete("/api/v1/transfers", ({ response }) => {
      clearWrites++;
      return response(204).empty();
    }),
  );
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
  const user = userEvent.setup();
  const row = await screen.findByRole("article", { name: "下载 目标.zip" });
  await user.click(within(row).getByRole("button", { name: "取消" }));
  const check = () => within(row).findByRole("button", { name: "查询取消结果" });
  expect(await check()).toBeInTheDocument();
  items = [other];
  await act(async () => transferStore.refresh());
  expect(await check()).toBeInTheDocument(); // LIST omission alone proves nothing.
  await user.click(await check());
  expect(await check()).toBeInTheDocument(); // Generic 404 does not release.
  for (const count of [2, 3, 4]) {
    await user.click(await check());
    expect(await check()).toBeInTheDocument();
    expect(detailReads).toBe(count);
  }
  holdList = true;
  let staleList!: ReturnType<typeof transferStore.refresh>;
  act(() => {
    staleList = transferStore.refresh();
  });
  try {
    await waitFor(() => expect(heldLists).toBe(1));
    await user.click(await check());
    await waitFor(() => expect(detailReads).toBe(5));
    expect(await screen.findByText("当前查不到这条记录，无法确认是否取消")).toBeInTheDocument();
    expect(listAborted).toBe(true);
    holdList = false;
    await act(async () => {
      stale.open();
      await staleList;
    });
    expect(screen.queryByRole("article", { name: "下载 目标.zip" })).not.toBeInTheDocument();
  } finally {
    stale.open();
  }
  await user.click(screen.getByRole("button", { name: /传输记录/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "清除记录" })).toBeEnabled(), { timeout: 1000 });
  expect(transferStore.getSnapshot().server.map((item) => item.id)).toEqual([other.id]);
  expect([posts, clearWrites]).toEqual([1, 0]);
});

it("does not retire another account's row when an older detail check returns not_found", async () => {
  const old = transfer({ id: "shared-fixture-id", name: "旧会话.zip", state: "running", finishedAt: undefined });
  const next = transfer({ ...old, name: "新会话.zip" });
  let listed = old;
  let checks = 0;
  const held = gate();
  server.use(...transfersHandlers(() => [listed]).handlers);
  server.use(
    http.post("/api/v1/transfers/{transferId}/cancel", () =>
      HttpResponse.json({ error: { code: "unavailable", message: "响应不可用" } }, { status: 503 }),
    ),
    http.get("/api/v1/transfers/{transferId}", async ({ response }) => {
      checks++;
      await held.wait;
      return response(404).json({ error: { code: "not_found", message: "the file or folder was not found" } });
    }),
  );
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
  const user = userEvent.setup();
  try {
    const row = await screen.findByRole("article", { name: "下载 旧会话.zip" });
    await user.click(within(row).getByRole("button", { name: "取消" }));
    await user.click(await within(row).findByRole("button", { name: "查询取消结果" }));
    await waitFor(() => expect(checks).toBe(1));
    listed = next;
    act(() => transferStore.attach("user:bob"));
    const newRow = await screen.findByRole("article", { name: "下载 新会话.zip" });
    await act(async () => held.open());
    expect(within(newRow).getByRole("button", { name: "取消" })).toBeEnabled();
    expect(screen.queryByText("当前查不到这条记录，无法确认是否取消")).not.toBeInTheDocument();
    expect(transferStore.getSnapshot().server).toEqual([next]);
  } finally {
    held.open();
  }
});

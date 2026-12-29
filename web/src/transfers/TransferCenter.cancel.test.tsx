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
import { apiError, http, server } from "../test/server";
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

function setup(first: Transfer | null = interrupted(), others: Transfer[] = []) {
  const entries: FileEntry[] = [folderEntry];
  let listed = first;
  const reads: string[] = [];
  const reports = vi.fn();
  const unsubscribe = transferStore.onUploaded(reports);
  const transfers = transfersHandlers(() => (listed ? [listed, ...others] : others));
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

  it.each([
    {
      end: "canceled",
      reply: () => HttpResponse.json({ ...interrupted(), state: "canceled" }),
      shows: "NAS 报告取消",
    },
    {
      end: "completed",
      reply: () => HttpResponse.json(completed()),
      shows: `已保存为“${savedName}”`,
      toast: "已上传 1 个文件",
    },
    {
      end: "without a record",
      reply: () => HttpResponse.json(apiError("not_found"), { status: 404 }),
      shows: /找不到取消记录，文件可能已保存/,
      toast: "1 个文件的上传结果未确认",
      current: true,
    },
  ])(
    "stays canceling after a lost reply, keeps its receipt, and asks again only when told to ($end)",
    async ({ reply, shows, toast, current }) => {
      const older = transfer({ id: "old-download", name: "更早完成的下载.mp4" });
      const fixture = setup(interrupted(), [older]);
      const asked = vi.fn();
      server.use(
        http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) => {
          asked();
          return response.untyped(asked.mock.calls.length === 1 ? HttpResponse.error() : reply());
        }),
      );
      try {
        const ui = await openAndUpload();
        render(<TransferToasts hidden={false} onOpen={() => undefined} />);
        await ui.cancel();
        expect(await screen.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
        const row = within(ui.row());
        expect(row.getByText("正在取消")).toBeVisible();
        expect(row.queryByRole("button", { name: /继续|重试|从列表移除/ })).toBeNull();
        expect(await row.findByRole("button", { name: "再次取消" })).toBeEnabled();
        expect(screen.queryByText(/已上传|上传结果未确认/)).toBeNull();

        // Clearing the history could erase the only record of how it ended.
        await ui.openHistory();
        await screen.findByText(older.name);
        const clear = screen.getByRole("button", { name: "清除记录" });
        expect(clear).toBeDisabled();
        expect(clear).toHaveAccessibleDescription("还有上传正在取消。结束后可以清除记录。");
        await act(() => clearFinished(transferStore));
        await act(() => dismiss(transferStore, uploadID));
        expect(fixture.sent).toEqual([]);
        expect(asked).toHaveBeenCalledOnce();

        await ui.user.click(screen.getByRole("button", { name: /正在传输/ }));
        await ui.user.click(within(ui.row()).getByRole("button", { name: "再次取消" }));
        await waitFor(() => expect(transferStore.getSnapshot().uploads[0].phase).not.toBe("canceling"));
        if (toast) expect(await screen.findByText(toast)).toBeVisible();
        if (!current) await ui.openHistory();
        else expect(within(ui.row()).queryByRole("button", { name: "重试" })).toBeNull();
        expect(await screen.findByText(shows)).toBeVisible();
        expect(screen.queryByText(/没有收到 NAS 的答复/)).toBeNull();
        expect(asked).toHaveBeenCalledTimes(2);
        expect(tus.uploads).toHaveLength(1);
      } finally {
        fixture.unsubscribe();
      }
    },
  );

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
      expect(within(ui.row()).getByText("正在取消")).toBeInTheDocument();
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
});

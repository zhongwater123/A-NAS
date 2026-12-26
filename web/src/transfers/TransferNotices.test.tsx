import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tus = vi.hoisted(() => {
  class FakeUpload {
    url: string | null = null;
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
    fail(status: number, code: string) {
      this.options.onError(
        Object.assign(new Error(code), {
          originalRequest: { getMethod: () => "POST" },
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

import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { claimBatch } from "./announcedElsewhere";
import { transferStore, type UploadTarget } from "./store";
import { TransferIndicator, TransferToasts } from "./TransferNotices";

const target: UploadTarget = { spaceId: "space:shared", spaceKind: "shared", parentId: "", folders: [] };

beforeEach(() => {
  tus.uploads.length = 0;
  server.use(...transfersHandlers().handlers);
  transferStore.attach("user:alice");
});

afterEach(() => {
  transferStore.reset();
});

describe("transfer notices on the desktop", () => {
  it("asks about taken names once for the batch and says when the batch finished", async () => {
    const onOpen = vi.fn();
    render(
      <>
        <TransferIndicator onOpen={onOpen} />
        <TransferToasts hidden={false} onOpen={onOpen} />
      </>,
    );
    const user = userEvent.setup();
    act(() => {
      transferStore.enqueue([{ file: new File(["a"], "a.jpg") }, { file: new File(["b"], "b.jpg") }], target);
    });
    expect(screen.getByRole("button", { name: "传输中心：上传 a.jpg（等待中） 等 2 个任务，已完成 0%" })).toBeTruthy();
    await waitFor(() => expect(tus.uploads).toHaveLength(2));
    act(() => {
      tus.uploads[0].fail(409, "name_conflict");
    });
    expect(screen.getByRole("alertdialog", { name: "同名文件" }).textContent).toContain("共享空间 中已有 a.jpg");
    expect(screen.getByRole("button", { name: /1 个需处理，总进度 0%/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /跳过/ }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    act(() => {
      tus.uploads[1].options.onSuccess();
    });
    expect(screen.getByText("已上传 1 个文件")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /传输中心/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "查看传输" }));
    expect(onOpen).toHaveBeenCalled();
  });

  it("leaves out a batch the window that sent it tells of, unless a file failed or that window closed first", async () => {
    render(<TransferToasts hidden={false} onOpen={() => undefined} />);
    const send = (name: string) => {
      let batch = "";
      act(() => {
        batch = transferStore.enqueue([{ file: new File(["a"], name) }], target);
      });
      return { batch, upload: tus.uploads.at(-1)! };
    };

    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    // 相册 is open: the bytes are in, and it says where the photo went once
    // the library took it.
    const told = send("a.jpg");
    const first = claimBatch(told.batch);
    act(() => told.upload.options.onSuccess());
    await settle();
    expect(screen.queryByText(/已上传/)).toBeNull();
    act(() => first.told());
    // Closing 相册 afterwards hands back nothing.
    act(() => first.release());
    await settle();
    expect(screen.queryByText(/已上传/)).toBeNull();

    // A failure is told here all the same.
    const broken = send("b.jpg");
    claimBatch(broken.batch);
    act(() => broken.upload.fail(400, "validation_failed"));
    expect(await screen.findByText("1 个文件未能上传")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "关闭提示" }));

    // 相册 closed before it could tell of a batch: the desktop does.
    const left = send("c.jpg");
    const second = claimBatch(left.batch);
    act(() => left.upload.options.onSuccess());
    await settle();
    expect(screen.queryByText(/已上传/)).toBeNull();
    act(() => second.release());
    expect(await screen.findByText("已上传 1 个文件")).toBeTruthy();
  });

  it("names the file being sent, how many are left, and lists the queue on hover", async () => {
    render(<TransferIndicator onOpen={() => undefined} />);
    act(() => {
      transferStore.enqueue(
        ["第 1 集.mkv", "第 2 集.mkv", "第 3 集.mkv", "第 4 集.mkv", "第 5 集.mkv"].map((name) => ({
          file: new File(["12345678"], name),
        })),
        target,
      );
    });
    await waitFor(() => expect(tus.uploads).toHaveLength(3));
    act(() => {
      tus.uploads[0].options.onProgress(4, 8);
    });
    const pill = screen.getByRole("button", { name: /^传输中心：正在上传 第 1 集\.mkv 等 5 个任务/ });
    expect(pill.textContent).toContain("第 1 集.mkv");
    expect(pill.textContent).toContain("还剩 5 个");
    // The hover list repeats what the pill says, so it is hidden from
    // assistive technology.
    const queue = () => within(screen.getByRole("list", { hidden: true })).getAllByRole("listitem", { hidden: true });
    expect(queue().map((item) => within(item).getByText(/\.mkv$/).textContent)).toEqual([
      "第 1 集.mkv",
      "第 2 集.mkv",
      "第 3 集.mkv",
      "第 4 集.mkv",
      "第 5 集.mkv",
    ]);
    // Progress repaints a moment later, not on every byte.
    await waitFor(() => expect(within(queue()[0]).getByText(/%$/).textContent).toBe("50%"));
  });

  it("lists every file another app queued, not only the one it sends", () => {
    render(<TransferIndicator onOpen={() => undefined} />);
    let handles: Array<ReturnType<typeof transferStore.trackExternal>> = [];
    act(() => {
      handles = ["a.jpg", "b.jpg", "c.jpg"].map((name) =>
        transferStore.trackExternal(
          { key: name, app: "photos", name, size: 4, label: "相册 · 图库", batch: "photos-1" },
          { queued: true },
        ),
      );
    });
    act(() => {
      handles[0].start();
      handles[0].progress(0.5);
    });
    expect(screen.getByRole("button", { name: /正在上传 a\.jpg 等 3 个任务/ })).toBeTruthy();
    act(() => {
      handles[0].done();
      handles[1].start();
    });
    expect(screen.getByRole("button", { name: /正在上传 b\.jpg 等 2 个任务/ })).toBeTruthy();
  });

  it("raises a held queue and stays quiet while the transfer center is in front", async () => {
    const { rerender } = render(<TransferToasts hidden={false} onOpen={() => undefined} />);
    act(() => {
      transferStore.enqueue([{ file: new File(["a"], "a.jpg") }], target);
    });
    await waitFor(() => expect(tus.uploads).toHaveLength(1));
    act(() => {
      tus.uploads[0].fail(423, "volume_unavailable");
    });
    expect(screen.getByText("数据卷离线或只读")).toBeTruthy();
    rerender(<TransferToasts hidden onOpen={() => undefined} />);
    expect(screen.queryByText("数据卷离线或只读")).toBeNull();
  });
});

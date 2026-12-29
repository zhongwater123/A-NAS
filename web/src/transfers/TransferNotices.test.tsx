import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { claimBatch } from "./announcedElsewhere";
import { transferStore } from "./store";
import { TransferIndicator, TransferToasts } from "./TransferNotices";
import { type FakeUpload, location, send, uploads } from "./testUploads";

vi.mock("tus-js-client", async () => ({ Upload: (await import("./testUploads")).FakeUpload }));

beforeEach(() => {
  uploads.length = 0;
  server.use(...transfersHandlers(() => [transfer({ id: "b", direction: "upload", location })]).handlers);
  transferStore.attach("user:alice");
});
afterEach(() => transferStore.reset());

const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const phases = () => transferStore.getSnapshot().uploads.map((upload) => upload.phase);

describe("the indicator in the status bar", () => {
  const pill = () => screen.getByRole("button", { name: /^传输中心：/ });

  it("names the file being sent, how many are left and what comes next, and opens the transfer center", async () => {
    const onOpen = vi.fn();
    render(<TransferIndicator onOpen={onOpen} />);
    const [first, second] = await send([1, 2, 3, 4, 5, 6, 7, 8].map((episode) => `第 ${episode} 集.mkv`));
    act(() => first.options.onProgress(5));
    // Progress repaints a moment later, not on every byte.
    await waitFor(() => expect(pill()).toHaveTextContent("第 1 集.mkv还剩 8 个 · 6%"));
    expect(pill()).toHaveAccessibleName("传输中心：正在上传 第 1 集.mkv 等 8 个任务，已完成 6%");
    // The list on hover repeats what the pill says, so it is hidden from
    // assistive technology.
    const list = () => screen.getByRole("list", { hidden: true });
    const next = () =>
      within(list())
        .getAllByRole("listitem", { hidden: true })
        .map((item) => item.textContent);
    const queued = ["第 5 集.mkv等待中", "第 6 集.mkv等待中"];
    expect(next()).toEqual(["第 1 集.mkv50%", "第 2 集.mkv0%", "第 3 集.mkv0%", "第 4 集.mkv等待中", ...queued]);
    expect(list().nextSibling).toHaveTextContent("还有 2 个，点击打开传输中心");

    act(() => second.fail("POST", 409, "name_conflict"));
    expect(pill()).toHaveAccessibleName("传输中心：正在上传 第 1 集.mkv 等 8 个任务，有任务需要处理");
    expect(pill()).toHaveTextContent("1 个需处理");
    expect(next()).toEqual(["第 1 集.mkv50%", "第 3 集.mkv0%", "第 4 集.mkv0%", "第 2 集.mkv同名冲突", ...queued]);
    await userEvent.click(pill());
    expect(onOpen).toHaveBeenCalledOnce();

    act(() => transferStore.resolveConflicts(transferStore.getSnapshot().batches[0].id, "skip", true));
    expect(pill()).toHaveAccessibleName("传输中心：正在上传 第 1 集.mkv 等 7 个任务，已完成 7%");
  });

  it("lists every file another app queued, not only the one it sends, until the last one ended", () => {
    const [a, b, c] = ["a.jpg", "b.jpg", "c.jpg"].map((name) =>
      transferStore.trackExternal(
        { key: name, app: "photos", name, size: 4, label: "相册 · 图库", batch: "photos-1" },
        { queued: true },
      ),
    );
    render(<TransferIndicator onOpen={() => undefined} />);
    act(() => {
      a.done();
      b.start();
      b.progress(0.5);
      c.progress(0);
    });
    expect(pill()).toHaveAccessibleName("传输中心：正在上传 b.jpg 等 2 个任务，已完成 25%");
    act(() => {
      b.done();
      c.done();
    });
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("the toasts of the desktop", () => {
  const toast = () => screen.queryByRole("status");
  const open = (hidden = false) => {
    const onOpen = vi.fn();
    const { rerender } = render(<TransferToasts hidden={hidden} onOpen={onOpen} />);
    return { onOpen, hide: () => rerender(<TransferToasts hidden onOpen={onOpen} />) };
  };

  it.each([
    { button: "跳过", resent: [], ends: ["skipped", "skipped"] },
    { button: "保留两者", resent: ["rename", "rename"], ends: ["running", "running"] },
    { button: "替换", resent: ["replace", "replace"], ends: ["running", "running"] },
  ])("asks about taken names once for the batch: $button", async ({ button, resent, ends }) => {
    open();
    const [first, second] = await send(["a.jpg", "b.jpg"]);
    act(() => first.fail("POST", 409, "name_conflict"));
    expect(screen.getByRole("alertdialog", { name: "同名文件" })).toHaveTextContent(
      "1 个文件已存在共享空间 › 照片 中已有 a.jpg。这一批的同名文件都按你的选择处理。",
    );
    await press(button);
    act(() => second.fail("POST", 409, "name_conflict"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(uploads.slice(2).map(({ options }) => options.metadata.conflict)).toEqual(resent);
    expect(phases()).toEqual(ends);
    // A skipped file was not uploaded.
    expect(toast()).toBeNull();
  });

  const saved = "保存在 共享空间 › 照片。";
  it.each<[last: string, says: string, happens: (upload: FakeUpload) => void, waits?: boolean]>([
    ["sent too", `已上传 2 个文件${saved}`, (upload) => upload.options.onSuccess()],
    [
      "refused",
      "1 个文件未能上传另有 1 个已上传到 共享空间 › 照片。",
      (upload) => upload.fail("POST", 400, "validation_failed"),
    ],
    [
      "saved or not, the NAS cannot say",
      "1 个文件的上传结果未确认已上传 1 个，失败 0 个。请核对目标文件夹。",
      (upload) => upload.fail("HEAD", 423, "", "unknown"),
    ],
    [
      "canceled, which the NAS confirms",
      `已上传 1 个文件${saved}`,
      (upload) => {
        upload.created("b");
        transferStore.cancel(transferStore.getSnapshot().uploads[1].key);
      },
      true,
    ],
  ])("tells of a batch once its last file ended: %s", async (_, says, happens, waits) => {
    const { onOpen } = open();
    const [first, second] = await send(["a.jpg", "b.jpg"]);
    act(() => first.options.onSuccess());
    expect(toast()).toBeNull();
    act(() => happens(second));
    if (waits) expect(toast()).toBeNull();
    await waitFor(() => expect(toast()).toHaveTextContent(says));
    await press("查看传输");
    expect(onOpen).toHaveBeenCalledOnce();
    await press("关闭提示");
    expect(toast()).toBeNull();
  });

  it("leaves a batch to the window that claimed it, unless a file failed or that window closed first", async () => {
    open();
    const claimed = async () => {
      const [upload] = await send(["a.jpg"]);
      return { upload, claim: claimBatch(transferStore.getSnapshot().batches.at(-1)!.id) };
    };
    // 相册 is open: the bytes are in, and it says where the photo went once
    // the library took it. Closing it afterwards hands back nothing.
    const told = await claimed();
    act(() => told.upload.options.onSuccess());
    expect(toast()).toBeNull();
    act(() => told.claim.told());
    act(() => told.claim.release());
    expect(toast()).toBeNull();

    const failed = await claimed();
    act(() => failed.upload.fail("POST", 400, "validation_failed"));
    expect(toast()).toHaveTextContent("1 个文件未能上传");
    await press("关闭提示");

    // 相册 closed before it could tell of a batch: the desktop does.
    const left = await claimed();
    act(() => left.upload.options.onSuccess());
    expect(toast()).toBeNull();
    act(() => left.claim.release());
    expect(toast()).toHaveTextContent("已上传 1 个文件");
  });

  it("says each time why the queue waits, and stays quiet while the transfer center is in front", async () => {
    const { hide } = open();
    await send(["a.jpg"]);
    const offline = () => act(() => uploads.at(-1)!.fail("PATCH", 423, "volume_unavailable"));
    offline();
    expect(toast()).toHaveTextContent("数据卷离线或只读");
    await press("立即重试");
    expect(uploads).toHaveLength(2);
    expect(toast()).toBeNull();
    offline();
    await press("关闭提示");
    expect(toast()).toBeNull();
    act(() => transferStore.release("volume"));
    offline();
    expect(toast()).toHaveTextContent("数据卷离线或只读");
    hide();
    expect(toast()).toBeNull();
  });
});

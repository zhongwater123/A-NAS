import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { deferred } from "../test/deferred";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import type { Transfer } from "./api";
import { clearFinished, reattach } from "./records";
import { TransferStore, transferStore } from "./store";
import { TransferCenter } from "./TransferCenter";
import { type FakeUpload, location, send, target, uploads } from "./testUploads";
import styles from "./transfers.module.css";

vi.mock("tus-js-client", async () => ({ Upload: (await import("./testUploads")).FakeUpload }));

fixToday();

// What the NAS lists for the account, whether that can be read, and the
// changes asked of it.
let listed: Transfer[];
let readable: boolean;
let sent: Array<{ method: string; path: string }>;

beforeEach(() => {
  uploads.length = 0;
  listed = [];
  readable = true;
  const transfers = transfersHandlers(() => listed);
  sent = transfers.sent;
  server.use(
    http.untyped.get("/api/v1/transfers", () => (readable ? undefined : failure(503, "unavailable"))),
    ...transfers.handlers,
  );
  // Only the reads a test asks for: no quick poll in between.
  vi.spyOn(transferStore, "watch").mockReturnValue(() => undefined);
});

afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

const failure = (status: number, code: string) => HttpResponse.json(apiError(code), { status });

// press clicks the button of that name as soon as it can be used.
async function press(name: string | RegExp, inside = document.body) {
  const button = await within(inside).findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}

// open signs alice in and shows her transfer center, on one of its views.
async function open(view?: RegExp) {
  const opened = { files: vi.fn(), location: vi.fn() };
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={opened.files} onOpenLocation={opened.location} />);
  if (view) await press(view);
  return opened;
}
const current = /^正在传输/;
const records = /^传输记录/;

const rows = () => [...document.querySelectorAll<HTMLElement>(`article, .${styles.tcHistoryRow}`)];
const nameOf = (element: HTMLElement) => element.querySelector("strong")!.textContent;
const names = () => rows().map(nameOf);
const row = (name: string) => rows().find((element) => nameOf(element) === name)!;
// The names of a row's icon buttons.
const offers = (element: HTMLElement) =>
  within(element)
    .getAllByRole("button")
    .flatMap((button) => button.getAttribute("aria-label") ?? []);
const overview = () => screen.getByRole("region", { name: "传输概况" });
const phases = () => transferStore.getSnapshot().uploads.map((upload) => upload.phase);

const elsewhere = { direction: "upload", location, transferredBytes: 512, finishedAt: undefined } as const;

describe("the lists", () => {
  it("says how far each transfer of another browser is and what can be done about it", async () => {
    const unsaved = { code: "insufficient_storage", message: "" };
    const earlier = { createdAt: new Date(TODAY.getTime() - 60_000).toISOString(), finishedAt: undefined };
    listed = [
      transfer({ ...earlier, id: "5", name: "断开.mp4", state: "interrupted", transferredBytes: 256 }),
      transfer({ ...elsewhere, id: "1", name: "上传中.mov", state: "running", bytesPerSecond: 128 }),
      transfer({ ...elsewhere, id: "2", name: "已收到.mov", state: "running", transferredBytes: 1024, error: unsaved }),
      transfer({ ...elsewhere, id: "3", name: "中断.mov", state: "interrupted" }),
      transfer({ id: "4", name: "未开始.zip", state: "pending", transferredBytes: 0, finishedAt: undefined }),
    ];
    await open();
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(rows().map((element) => [element.textContent, ...offers(element)])).toEqual([
      ["上传中.mov到 共享空间 › 照片512 B / 1.0 KiB128 B/s · 不到 1 分钟", "取消"],
      ["已收到.mov到 共享空间 › 照片1.0 KiB / 1.0 KiB正在保存…数据卷剩余空间不足", "取消"],
      ["中断.mov已中断到 共享空间 › 照片512 B / 1.0 KiB在其他页面中断，可选择文件继续", "取消"],
      ["未开始.zip等待浏览器来自 共享空间0 B / 1.0 KiB等待浏览器开始下载", "取消"],
      ["断开.mp4已中断来自 共享空间256 B / 1.0 KiB连接中断，浏览器可继续下载", "重新下载", "取消"],
    ]);
    expect(screen.getByText("1 个上传在上次中断")).toBeVisible();
    expect(overview()).toHaveTextContent("45%5 个任务0 B/s0 B/s剩余 2.8 KiB");
    expect(screen.getByRole("navigation")).toHaveTextContent("正在传输5上传3下载2记录传输记录");
    await press(/^上传/);
    expect(names()).toEqual(["上传中.mov", "已收到.mov", "中断.mov"]);
    await press(/^下载/);
    expect(names()).toEqual(["未开始.zip", "断开.mp4"]);
  });

  it("lists what ended by day with what became of it, and fetches a download again", async () => {
    const on = (...date: [number, number, number]) => {
      const time = new Date(...date, 9).toISOString();
      return { createdAt: time, finishedAt: time };
    };
    const yesterday = on(2026, 9, 11);
    const overnight = { ...yesterday, finishedAt: new Date(TODAY.getTime() + 1000).toISOString() };
    const upload = { direction: "upload", location } as const;
    const failed = (code: string) => ({ state: "failed", error: { code, message: "" } }) as const;
    listed = [
      transfer({ name: "旅行.zip", skipped: 2, ...overnight }),
      transfer({ id: "2", name: "停下.zip", state: "canceled" }),
      transfer({ ...upload, id: "3", name: "计划.docx", savedName: "计划 (1).docx" }),
      transfer({ ...upload, id: "4", name: "a.jpg", batch: "b-1", createdAt: yesterday.createdAt }),
      transfer({ ...upload, id: "5", name: "b.jpg", batch: "b-1", state: "canceled" }),
      transfer({ ...upload, id: "8", name: "c.jpg", batch: "b-1", ...failed("interrupted") }),
      transfer({ ...upload, ...yesterday, ...failed("service_restarted"), id: "6", name: "报告.docx", replaced: true }),
      transfer({ ...on(2025, 11, 31), ...failed("archive_changed"), id: "7", name: "日志.zip" }),
    ];
    await open(records);
    await screen.findByText("旅行.zip");
    const history = () =>
      [...document.querySelectorAll(`h3, .${styles.tcHistoryRow}`)].map((element) => element.textContent);
    const older = [
      "报告.docx失败上传到 共享空间 › 照片原文件已移到回收站 · NAS 服务重启，上传需要重新开始1.0 KiB09:00",
      "2025年12月31日周三",
      "日志.zip失败下载自 共享空间打包时文件发生变化，请等写入结束后重新下载1.0 KiB09:00",
    ];
    expect(history()).toEqual([
      "今天",
      "旅行.zip下载自 共享空间2 项无法读取，未打包1.0 KiB12:00",
      "停下.zip已取消下载自 共享空间1.0 KiB12:00",
      "计划.docx上传到 共享空间 › 照片已保存为“计划 (1).docx”1.0 KiB12:00",
      "上传 3 个文件2 个未完成上传到 共享空间 › 照片3.0 KiB12:00",
      "昨天",
      ...older,
    ]);
    expect(screen.getByText("最近 8 条，保留 30 天")).toBeVisible();
    // The NAS refuses to start a canceled download again.
    expect(offers(row("停下.zip"))).toEqual(["从列表移除"]);
    expect(offers(row("报告.docx"))).toEqual(["从列表移除"]);
    expect(offers(row("日志.zip"))).toEqual(["重新下载", "从列表移除"]);

    const filter = (name: string) => userEvent.click(screen.getByRole("radio", { name }));
    await filter("失败与取消");
    expect(names()).toEqual(["停下.zip", "上传 2 个文件", "报告.docx", "日志.zip"]);
    await filter("上传");
    expect(names()).toEqual(["计划.docx", "上传 3 个文件", "报告.docx"]);
    await filter("下载");
    expect(names()).toEqual(["旅行.zip", "停下.zip", "日志.zip"]);

    // At midnight the same records belong to the day before.
    vi.setSystemTime(TODAY.getTime() + 86_400_000);
    await act(() => transferStore.refresh());
    expect(history()[0]).toBe("昨天");

    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await press("重新下载", row("旅行.zip"));
    expect(click.mock.contexts[0]).toMatchObject({
      href: `${window.location.origin}/api/v1/transfers/download-1/content`,
      download: "旅行.zip",
    });
    expect(names()).toEqual(["停下.zip", "日志.zip"]);
  });

  it("calls nothing empty until the list has been read, then says where to start", async () => {
    readable = false;
    const { files } = await open();
    expect(await screen.findByText("无法读取 NAS 传输列表")).toBeVisible();
    expect(overview()).toHaveTextContent("状态待确认");
    const views = [
      ["上传", "没有正在进行的上传"],
      ["下载", "没有正在进行的下载"],
      ["传输记录", "还没有传输记录"],
      ["正在传输", "没有正在进行的传输"],
    ];
    for (const [view] of views) {
      await press(view);
      expect(screen.queryByText(/^(还)?没有/)).toBeNull();
    }
    readable = true;
    await press("重试读取");
    await waitFor(() => expect(screen.queryByText("无法读取 NAS 传输列表")).toBeNull());
    for (const [view, empty] of views) {
      await press(view);
      expect(screen.getByText(empty)).toBeVisible();
    }
    expect(overview()).toHaveTextContent("全部完成");
    await press("打开文件管理");
    expect(files).toHaveBeenCalledOnce();
  });

  it("keeps the records of a list it cannot read again, and clears none until it can", async () => {
    listed = [transfer({ name: "已知.txt" })];
    await open(records);
    await screen.findByText("已知.txt");
    readable = false;
    await act(() => transferStore.refresh());
    expect(screen.getByText("无法刷新 NAS 传输列表")).toBeVisible();
    expect(names()).toEqual(["已知.txt"]);
    const clear = screen.getByRole("button", { name: "清除记录" });
    expect(clear).toBeDisabled();
    expect(clear).toHaveAccessibleDescription("传输列表未更新。读取成功后可以清除记录。");
    await clearFinished(transferStore);
    await press("下载");
    expect(screen.queryByText(/^没有/)).toBeNull();

    readable = true;
    await press("重试读取");
    expect(await screen.findByText("没有正在进行的下载")).toBeVisible();
    expect(sent).toEqual([]);
    await press(records);
    await press("清除记录");
    await waitFor(() => expect(sent).toEqual([{ method: "DELETE", path: "/api/v1/transfers" }]));
  });

  it("polls quickly only while the window is shown", async () => {
    const stop = vi.fn();
    const watch = vi.mocked(transferStore.watch).mockReturnValue(stop);
    const frame = (minimized: boolean) => (
      <div data-window-id="transfers" hidden={minimized}>
        <TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />
      </div>
    );
    const { rerender } = render(frame(false));
    rerender(frame(true));
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(watch).toHaveBeenCalledOnce();
    rerender(frame(false));
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
  });
});

describe("uploads of this window", () => {
  // The NAS lists each of them too, in the folder it made for it. Why it has not
  // saved it is of interest only once it has all of it.
  const theirs = transfer({
    ...elsewhere,
    id: "a",
    name: "a.mov",
    location: { ...location, folders: [...location.folders, { id: "file:trip", name: "旅行" }] },
    state: "running",
    totalBytes: 10,
    replaced: true,
    error: { code: "insufficient_storage", message: "" },
  });
  const keyOf = (index: number) => transferStore.getSnapshot().uploads[index].key;
  const fails =
    (...answer: Parameters<FakeUpload["fail"]>) =>
    (upload: FakeUpload) =>
      upload.fail(...answer);
  const sends = (upload: FakeUpload) => upload.options.onProgress(10);
  const saving = "10 B / 10 B正在保存…数据卷剩余空间不足";

  it.each<[chip: string, says: string, offered: string, happens: (upload: FakeUpload) => void]>([
    ["", "0 B / 10 B正在连接…", "暂停 取消", () => {}],
    ["", saving, "暂停 取消", sends],
    ["已暂停", "0 B / 10 B", "继续 取消", () => transferStore.pause(keyOf(0))],
    ["等待恢复", "0 B / 10 B数据卷空间不足", "暂停 取消", fails("PATCH", 507, "insufficient_storage")],
    ["失败", "0 B / 10 B没有写入这个位置的权限 · 原文件已移到回收站", "重试 取消", fails("PATCH", 403, "forbidden")],
    [
      "同名冲突",
      "0 B / 10 B目标位置已有同名文件" +
        "目标位置已有同名文件选择如何处理这个文件；替换时原文件会移到回收站。跳过保留两者替换",
      "取消",
      fails("POST", 409, "name_conflict"),
    ],
    ["", "0 B / 10 B正在连接…NAS 丢失了进度，已从头重新上传", "暂停 取消", fails("PATCH", 404, "", "lost")],
    [
      "失败",
      "0 B / 10 BNAS 报告上传失败，重试前请检查目标文件夹 · 原文件已移到回收站",
      "重试 从列表移除",
      fails("HEAD", 423, "", "failed"),
    ],
    [
      "上传结果未确认",
      "0 B / 10 BNAS 没有确认保存结果，重试前请检查目标文件夹 · 原文件已移到回收站",
      "从列表移除",
      fails("HEAD", 423, "", "unknown"),
    ],
  ])("says what one is doing and offers what helps: %s %s", async (chip, says, offered, happens) => {
    listed = [theirs];
    await open();
    const [upload] = await send(["a.mov"]);
    act(() => {
      upload.created("a");
      happens(upload);
    });
    // Sent from the start again, it is new to the NAS.
    const folder = uploads.length > 1 ? "照片" : "照片 › 旅行";
    const text = `a.mov${chip}到 共享空间 › ${folder}${says}`;
    await waitFor(() => expect(rows().map((element) => element.textContent)).toEqual([text]));
    expect(offers(row("a.mov"))).toEqual(offered.split(" "));
    if (says !== saving) return;
    // The NAS ends the request before it saved the file, and is asked again.
    act(() => upload.fail("PATCH", 423, "upload_receipt_pending"));
    expect(phases()).toEqual(["queued"]);
    expect(row("a.mov").textContent).toBe(text);
  });

  it("does not pause or repeat an empty file, which its creation may have saved", async () => {
    await open();
    const [upload] = await send([new File([], "空.txt")]);
    expect(offers(row("空.txt"))).toEqual(["取消"]);
    act(() => upload.fail("POST", 423, "upload_receipt_pending"));
    expect(row("空.txt")).toHaveTextContent(
      "空.txt创建结果未确认到 共享空间 › 照片0 B / 0 B文件可能已经保存，请检查目标文件夹；确认没有文件后再手动上传",
    );
    expect(offers(row("空.txt"))).toEqual(["从列表移除"]);
    await press("从列表移除");
    expect(names()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    { card: "上传 a.mov", files: ["a.mov"], these: "" },
    { card: "上传 2 个文件", files: ["a.mov", "b.mov"], these: "这一批" },
  ])("pauses, continues and cancels $card, or everything", async ({ card, files, these }) => {
    await open();
    await send(files);
    await send(["另一个.mov"]);
    const here = () => screen.getByLabelText(card);
    const both = (phase: string, other: string) => expect(phases()).toEqual([...files.map(() => phase), other]);
    await press(`暂停${these}`, here());
    both("paused", "running");
    await press("全部暂停");
    both("paused", "paused");
    await press(`继续${these}`, here());
    both("running", "paused");
    await press("全部继续");
    both("running", "running");
    await press(`取消${these}`, here());
    both("canceled", "running");
  });

  it.each([
    { button: "跳过", remember: true, resent: [], ends: ["skipped", "skipped"] },
    { button: "保留两者", remember: true, resent: ["rename", "rename"], ends: ["running", "running"] },
    { button: "替换", remember: true, resent: ["replace", "replace"], ends: ["running", "running"] },
    { button: "替换", remember: false, resent: ["replace"], ends: ["running", "conflict"] },
  ])("answers taken names with $button, for the whole batch: $remember", async ({ button, remember, resent, ends }) => {
    await open();
    const [first, second] = await send(["a.jpg", "b.jpg"]);
    const taken = (upload: FakeUpload) => act(() => upload.fail("POST", 409, "name_conflict"));
    taken(first);
    const batch = screen.getByRole("region", { name: "上传 2 个文件" });
    expect(batch).toHaveTextContent("1 个文件与目标位置的文件同名a.jpg");
    if (!remember)
      await userEvent.click(within(batch).getByRole("checkbox", { name: "这一批之后的同名文件也这样处理" }));
    await press(button, batch);
    taken(second);
    expect(uploads.slice(2).map(({ options }) => options.metadata.conflict)).toEqual(resent);
    expect(phases()).toEqual(ends);
  });

  it.each([
    { button: "重试", fail: fails("PATCH", 403, "forbidden"), uploadUrl: "/api/v1/uploads/a", conflict: "ask" },
    { button: "保留两者", fail: fails("POST", 409, "name_conflict"), uploadUrl: null, conflict: "rename" },
  ])("sends a single file again as its row is told: $button", async ({ button, fail, uploadUrl, conflict }) => {
    await open();
    const [upload] = await send(["a.mov"]);
    act(() => {
      upload.created("a");
      fail(upload);
    });
    await press(button, row("a.mov"));
    // Without an endpoint tus-js-client cannot start a second copy.
    const endpoint = uploadUrl ? null : "/api/v1/uploads";
    expect(uploads[1].options).toMatchObject({ uploadUrl, endpoint, metadata: { conflict } });
  });

  it("shows a batch as one card until its last file ended, then as one record", async () => {
    const { location: shown } = await open();
    const [first, second] = await send(["a.jpg", "b.jpg"]);
    const card = screen.getByRole("region", { name: "上传 2 个文件" });
    vi.setSystemTime(TODAY.getTime() + 1000);
    act(() => first.options.onProgress(5));
    await waitFor(() =>
      expect(card.textContent).toBe(
        "上传 2 个文件传输中到 共享空间 › 照片5 B / 20 B已完成 0 · 剩余 25 B/s · 不到 1 分钟",
      ),
    );
    expect(overview()).toHaveTextContent("25%2 个任务5 B/s0 B/s剩余 15 B · 不到 1 分钟");
    await press("到 共享空间 › 照片", card);
    expect(shown).toHaveBeenCalledExactlyOnceWith(target);
    await press("展开文件", card);
    expect(names()).toEqual(["a.jpg", "b.jpg"]);

    act(() => first.options.onSuccess());
    expect(card).toHaveTextContent("10 B / 20 B已完成 1 · 剩余 1");
    await press("传输记录");
    expect(screen.getByText("还没有传输记录")).toBeVisible();
    act(() => second.options.onSuccess());
    expect(names()).toEqual(["上传 2 个文件"]);
    expect(screen.getByRole("navigation")).toHaveTextContent("正在传输上传下载记录传输记录2");
    await press("展开文件");
    expect(names()).toEqual(["上传 2 个文件", "a.jpg", "b.jpg"]);
  });

  it("lists the files of a large batch a hundred at a time", async () => {
    await open();
    await send(Array.from({ length: 101 }, (_, index) => `${index}.jpg`));
    await press("展开文件");
    expect(rows()).toHaveLength(100);
    await press("再显示 1 个（共 101 个）");
    expect(rows()).toHaveLength(101);
  });

  it.each<{ why: string; fail: Parameters<FakeUpload["fail"]>; button?: string }>([
    { why: "与 NAS 的连接中断", fail: ["PATCH", 0, ""], button: "立即重试" },
    { why: "登录已过期", fail: ["PATCH", 401, "authentication_required"] },
    { why: "数据卷离线或只读", fail: ["PATCH", 423, "volume_unavailable"], button: "立即重试" },
    { why: "数据卷空间不足", fail: ["PATCH", 507, "insufficient_storage"], button: "继续上传" },
  ])("says why the queue waits, and goes on when asked: $why", async ({ why, fail, button }) => {
    await open();
    const [upload] = await send(["a.iso"]);
    act(() => upload.fail(...fail));
    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent(why);
    expect(within(banner).queryAllByRole("button")).toHaveLength(button ? 1 : 0);
    if (!button) return;
    await press(button);
    expect(uploads).toHaveLength(2);
    expect(banner).not.toBeInTheDocument();
  });

  it("shows the uploads of another app under its label, and drops ended ones from the list", async () => {
    await open();
    const add = (key: string) =>
      transferStore.trackExternal({ key, app: "photos", name: `${key}.jpg`, size: 10, label: "相册 · 图库" });
    act(() => {
      add("a").progress(0.5);
      add("b").fail("相册服务暂时不可用");
    });
    expect(rows().map((element) => element.textContent)).toEqual([
      "a.jpg相册 · 图库5 B / 10 B正在连接…",
      "b.jpg失败相册 · 图库0 B / 10 B相册服务暂时不可用",
    ]);
    // Nothing more is sent of a failed one.
    expect(overview()).toHaveTextContent("50%2 个任务0 B/s0 B/s剩余 5 B");
    await press("从列表移除");
    expect(names()).toEqual(["a.jpg"]);
    expect(sent).toEqual([]);
  });
});

describe("continuing uploads that a closed page left behind", () => {
  const left = (id: string, name = "a.mov", lastModified: number | undefined = 7) =>
    transfer({ ...elsewhere, id, name, state: "interrupted", totalBytes: 10, transferredBytes: 4, lastModified });
  const legacy = (id: string) => ({ ...left(id), lastModified: undefined });
  const picked = (name = "a.mov", bytes = "0123456789") => new File([bytes], name, { lastModified: 7 });

  it("sends the rest of the files picked again, and gives up the others when asked", async () => {
    listed = [left("x", "x.mov"), left("y", "y.mov")];
    await open();
    expect(await screen.findByText("2 个上传在上次中断")).toBeVisible();
    await press("选择文件继续");
    // While the picker is open, another upload takes the place of y.
    listed = [left("x", "x.mov"), left("z", "y.mov")];
    await act(() => transferStore.refresh());
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [picked("x.mov"), picked("y.mov"), picked("x.mov", "another size")] },
    });
    expect(
      await screen.findByText(
        "已继续 1 个上传。1 个文件无法与中断的上传一一对应，未继续，已有进度仍保留。1 个文件与中断的上传不匹配，请检查名称、大小和修改时间。",
      ),
    ).toBeVisible();
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(uploads[0].options).toMatchObject({ uploadUrl: "/api/v1/uploads/x", endpoint: null });
    expect(row("x.mov")).toHaveTextContent("4 B / 10 B");

    expect(screen.getByText("1 个上传在上次中断")).toBeVisible();
    await press("全部放弃");
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/v1/transfers/z/cancel" }]));
  });

  // offered were listed when the picker opened, now is the list since then.
  it.each<{ what: string; offered: Transfer[]; now?: Transfer[]; files?: File[]; into?: string }>([
    { what: "a file of an older record without a time", offered: [legacy("a")], into: "a" },
    { what: "no file that fits two uploads", offered: [left("a"), left("b")] },
    { what: "no file that also fits a record without a time", offered: [left("a"), legacy("b")] },
    { what: "none of two files that fit one upload", offered: [left("a")], files: [picked(), picked()] },
    { what: "no file that fits another upload too by now", offered: [left("a")], now: [left("a"), left("b")] },
    { what: "nothing into the one that is left of two", offered: [left("a"), left("b")], now: [left("b")] },
    { what: "nothing into an upload it did not offer", offered: [left("x", "x.mov")], now: [left("a")] },
  ])("continues $what", ({ offered, now = offered, files = [picked()], into }) => {
    const store = new TransferStore();
    store.set({ server: now });
    const { ambiguous } = reattach(store, files, offered);
    expect(store.getSnapshot().uploads.map((upload) => upload.transferId)).toEqual(into ? [into] : []);
    expect(ambiguous).toBe(into ? 0 : files.length);
  });
});

describe("clearing the history", () => {
  it("drops the finished records once the NAS confirms, and nothing that has not finished", async () => {
    listed = [transfer({ name: "NAS 已完成.txt" })];
    const confirmed = deferred();
    server.use(
      http.delete("/api/v1/transfers", async ({ response }) => {
        await confirmed.promise;
        listed = [];
        return response(204).empty();
      }),
    );
    await open();
    const [again, failed] = await send(["重新上传.txt", "失败.txt"]);
    const { key } = transferStore.getSnapshot().uploads[0];
    const track = (name: string) =>
      transferStore.trackExternal({ key: name, app: "photos", name, size: 42, label: "相册" }, { queued: true });
    act(() => {
      transferStore.cancel(key);
      failed.fail("POST", 400, "validation_failed");
      track("已完成.jpg").done();
      track("排队中.jpg");
    });
    const [single] = await send(["单独.txt"]);
    act(() => single.options.onSuccess());
    await press(records);
    const finished = ["单独.txt", "NAS 已完成.txt", "已完成.jpg"];
    await waitFor(() => expect(names()).toEqual(finished));
    await press("清除记录");
    expect(screen.getByRole("button", { name: "清除记录" })).toBeDisabled();
    expect(names()).toEqual(finished);
    // An upload waits meanwhile: the NAS might clear it too.
    act(() => transferStore.retry(key));
    expect(uploads).toHaveLength(3);

    confirmed.resolve();
    expect(await screen.findByText("还没有传输记录")).toBeVisible();
    await waitFor(() => expect(uploads).toHaveLength(4));
    expect(uploads[3].file).toBe(again.file);
    expect(transferStore.getSnapshot().uploads.map(({ name }) => name)).toEqual(["重新上传.txt", "失败.txt"]);
    await press(current);
    expect(screen.getByText("排队中.jpg")).toBeVisible();
  });

  const unfinished = "文件上传尚未结束。可单条移除记录，上传结束后再清除全部。";
  const library = { ...target, destination: { endpoint: "/api/v1/photos/uploads", metadata: {} } };
  it.each<{ what: string; happens?: (upload: FakeUpload, key: string) => void; to?: typeof target; why?: string }>([
    { what: "a file is being created", why: unfinished },
    { what: "a file is paused", happens: (_, key) => transferStore.pause(key), why: unfinished },
    { what: "a file stopped midway", happens: (upload) => upload.fail("PATCH", 403, "forbidden"), why: unfinished },
    {
      what: "a cancel has no answer",
      happens: (_, key) => transferStore.cancel(key),
      why: "还有上传正在取消。结束后可以清除记录。",
    },
    { what: "photos are sent, which it does not list", to: library },
  ])("keeps the record an upload still needs while $what", async ({ happens, to, why }) => {
    listed = [transfer()];
    server.use(http.untyped.post("/api/v1/transfers/a/cancel", () => HttpResponse.error()));
    await open(records);
    const [upload] = await send(["a.mov"], to);
    act(() => {
      if (happens) upload.created("a");
      happens?.(upload, transferStore.getSnapshot().uploads[0].key);
    });
    const clear = await screen.findByRole("button", { name: "清除记录" });
    if (!why) return expect(clear).toBeEnabled();
    expect(clear).toBeDisabled();
    expect(clear).toHaveAccessibleDescription(why);
    await clearFinished(transferStore);
    expect(sent.filter(({ method }) => method === "DELETE")).toEqual([]);
  });
});

describe("canceling an upload of this window", () => {
  const receipt = (overrides: Partial<Transfer>) =>
    transfer({ id: "a", name: "a.mov", direction: "upload", location, totalBytes: 10, ...overrides });
  const moved = { ...location, folders: [{ id: "file:moved", name: "新照片" }] };
  const saved = receipt({ location: moved, savedName: "a (1).mov" });

  // cancelUpload cancels an upload of which the NAS has four bytes, and
  // returns where files are said to have arrived.
  async function cancelUpload() {
    const arrived: unknown[] = [];
    onTestFinished(transferStore.onUploaded((place) => arrived.push(place)));
    listed = [receipt({ state: "running", finishedAt: undefined })];
    await open();
    const [upload] = await send(["a.mov"]);
    act(() => {
      upload.created("a");
      upload.options.onProgress(4);
    });
    await press("取消", row("a.mov"));
    return arrived;
  }

  it.each<{ end: string; answer?: Transfer; view: RegExp; says: string; offered: string[]; arrives?: boolean }>([
    {
      end: "canceled",
      answer: receipt({ state: "canceled" }),
      view: records,
      says: "a.movNAS 报告取消上传到 共享空间 › 照片文件可能已保存，请检查目标文件夹10 B12:00",
      offered: ["从列表移除"],
    },
    {
      end: "saved before",
      answer: saved,
      view: records,
      says: "a.mov上传到 共享空间 › 新照片已保存为“a (1).mov”10 B12:00",
      offered: ["从列表移除"],
      arrives: true,
    },
    {
      end: "failed before",
      answer: receipt({ state: "failed", error: { code: "file_too_large", message: "" } }),
      view: current,
      says: "a.mov失败到 共享空间 › 照片4 B / 10 B文件大于数据卷可用空间",
      offered: ["重试", "从列表移除"],
    },
    {
      end: "without a record",
      view: current,
      says: "a.mov上传结果未确认到 共享空间 › 照片4 B / 10 B找不到取消记录，文件可能已保存，请检查目标文件夹",
      offered: ["从列表移除"],
    },
  ])("waits for the NAS to say how it ended: $end", async ({ answer, view, says, offered, arrives }) => {
    // The first answer is lost.
    let asked = 0;
    server.use(
      http.untyped.post("/api/v1/transfers/a/cancel", () => {
        asked++;
        if (asked === 1) return HttpResponse.error();
        listed = answer ? [answer] : [];
        return answer ? HttpResponse.json(answer) : failure(404, "not_found");
      }),
    );
    const arrived = await cancelUpload();
    expect(await screen.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    await waitFor(() => expect(offers(row("a.mov"))).toEqual(["再次取消"]));
    expect(row("a.mov")).toHaveTextContent("a.mov正在取消");

    await press("再次取消");
    await press(view);
    await waitFor(() => expect(row("a.mov")?.textContent).toBe(says));
    await waitFor(() => expect(offers(row("a.mov"))).toEqual(offered));
    expect(screen.queryByText(/没有收到 NAS 的答复/)).toBeNull();
    expect(arrived).toEqual(arrives ? [{ ...moved, parentId: "file:moved" }] : []);
    expect(asked).toBe(2);
    expect(uploads).toHaveLength(1);
  });

  it("believes the list when it says later that a canceled file was saved", async () => {
    const arrived = await cancelUpload();
    await press(records);
    await waitFor(() => expect(row("a.mov")).toHaveTextContent("NAS 报告取消"));
    listed = [saved];
    await act(() => transferStore.refresh());
    // What the stopped upload still says does not count again.
    act(() => uploads[0].options.onSuccess());
    expect(row("a.mov")).toHaveTextContent("已保存为“a (1).mov”");
    expect(arrived).toHaveLength(1);
  });
});

const live = transfer({ id: "live", name: "资料.zip", state: "interrupted", finishedAt: undefined });
const record = transfer({ id: "old", name: "旧记录.txt" });
const canceled: Transfer = { ...live, state: "canceled", finishedAt: live.createdAt };
const cancel = {
  label: "取消",
  route: ["post", "/api/v1/transfers/live/cancel"],
  view: current,
  name: live.name,
  meanwhile: "资料.zip正在取消",
  left: [canceled, record],
  done: () => HttpResponse.json(canceled),
} as const;
const remove = {
  label: "从列表移除",
  route: ["delete", "/api/v1/transfers/old"],
  view: records,
  name: record.name,
  meanwhile: "旧记录.txt下载自",
  left: [live],
  done: () => new HttpResponse(null, { status: 204 }),
} as const;
const clear = { ...remove, label: "清除记录", route: ["delete", "/api/v1/transfers"] } as const;

type Write = typeof cancel | typeof remove | typeof clear;

// answerWith opens the view of a write to what the NAS lists, and answers it.
async function answerWith({ route, view, name }: Write, answer: () => Response | Promise<Response>) {
  const [method, path] = route;
  listed = [live, record];
  server.use(http.untyped[method](path, answer));
  await open(view);
  await screen.findByText(name);
}

describe.each([cancel, remove, clear])("$label, on what the NAS lists", (write) => {
  const { label, name, meanwhile, left, done } = write;

  it.each([
    { answer: "a refusal", reply: () => failure(409, "transfer_state"), says: "传输状态已变化" },
    { answer: "a lost reply", reply: () => HttpResponse.error(), says: "没有收到 NAS 的答复，请核对列表" },
    {
      answer: "a reply about something else",
      reply: () => HttpResponse.json({ ...canceled, id: "other" }),
      says: "没有收到 NAS 的答复，请核对列表",
    },
  ])("keeps the row after $answer, and can be done again", async ({ reply, says }) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const held = deferred();
    let asked = 0;
    await answerWith(write, async () => {
      asked++;
      await held.promise;
      if (asked === 1) return reply();
      listed = [...left];
      return done();
    });
    await press(label);
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
    expect(row(name)).toHaveTextContent(meanwhile);
    held.resolve();
    expect(await screen.findByText(says)).toBeVisible();
    expect(screen.getByText(name)).toBeVisible();

    await press(label);
    await waitFor(() => expect(screen.queryByText(name)).toBeNull());
    expect(screen.queryByText(says)).toBeNull();
    expect(asked).toBe(2);
  });

  it("offers to read the list when that failed too", async () => {
    // It took effect; only its reply is lost.
    await answerWith(write, () => {
      listed = [...left];
      readable = false;
      return HttpResponse.error();
    });
    await press(label);
    expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    expect(screen.getByText(name)).toBeVisible();
    readable = true;
    await press("重新读取");
    await waitFor(() => expect(screen.queryByText(name)).toBeNull());
    expect(screen.getByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    await press("关闭提示");
    expect(screen.queryByText(/没有收到 NAS 的答复/)).toBeNull();
  });

  it("tells nothing to the account that signs in before the answer", async () => {
    const held = deferred();
    await answerWith(write, async () => {
      await held.promise;
      return HttpResponse.error();
    });
    await press(label);
    act(() => transferStore.attach("user:bob"));
    held.resolve();
    await act(() => transferStore.refresh());
    expect(screen.getByRole("button", { name: label })).toBeEnabled();
    expect(screen.queryByText(/没有收到 NAS 的答复/)).toBeNull();
  });
});

it.each([cancel, remove])("takes a transfer the NAS no longer has off the list: $label", async (write) => {
  await answerWith(write, () => {
    listed = listed.filter(({ name }) => name !== write.name);
    return failure(404, "not_found");
  });
  await press(write.label);
  await waitFor(() => expect(screen.queryByText(write.name)).toBeNull());
  expect(screen.queryByRole("status")).toBeNull();
});

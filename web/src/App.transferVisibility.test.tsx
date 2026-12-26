import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => ({ commits: vi.fn(), groups: vi.fn() }));
vi.mock("./transfers/TransferCenter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transfers/TransferCenter")>();
  const { Profiler } = await import("react");
  return {
    ...actual,
    TransferCenter(props: ComponentProps<typeof actual.TransferCenter>) {
      return (
        <Profiler id="transfer-center" onRender={observed.commits}>
          <actual.TransferCenter {...props} />
        </Profiler>
      );
    },
  };
});
vi.mock("./transfers/model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transfers/model")>();
  return {
    ...actual,
    groupItems(...args: Parameters<typeof actual.groupItems>) {
      observed.groups();
      return actual.groupItems(...args);
    },
  };
});

import App from "./App";
import type { Transfer } from "./api.generated";
import { filesHandlers, sharedSpace } from "./test/handlers/files";
import { serveDesktop } from "./test/handlers/shell";
import { transfer, transfersHandlers } from "./test/handlers/transfers";
import { trashHandlers } from "./test/handlers/trash";
import { server } from "./test/server";
import { type LocalUpload, transferStore, type UploadTarget } from "./transfers/store";

afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

it("actual Dock minimizes only the transfer window computation; global progress, view/expansion and background tasks remain current", async () => {
  const createdAt = new Date().toISOString();
  let listed: Transfer[] = Array.from({ length: 200 }, (_, i) =>
    transfer({
      id: `ordinary-${i}`,
      name: `document-${String(i).padStart(3, "0")}.txt`,
      direction: "upload",
      batch: "ordinary-batch",
      state: i === 0 ? "paused" : i === 1 ? "failed" : i === 198 ? "paused" : i === 199 ? "completed" : "running",
      totalBytes: 1000,
      transferredBytes: i === 199 ? 1000 : 0,
      bytesPerSecond: 0,
      contentUrl: undefined,
      finishedAt: i === 199 || i === 1 ? createdAt : undefined,
      createdAt,
      updatedAt: createdAt,
    }),
  );
  const transferred = transfersHandlers(() => listed);
  serveDesktop();
  server.use(...transferred.handlers, ...trashHandlers(() => []).handlers, ...filesHandlers({ spaces: [sharedSpace] }));
  const bound = transferStore.watch.bind(transferStore);
  const release = vi.fn();
  const watch = vi.spyOn(transferStore, "watch").mockImplementation(() => {
    const stop = bound();
    return () => {
      release();
      stop();
    };
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开传输中心" }));
  const window = await screen.findByRole("dialog", { name: "传输中心" });
  let batch = within(await within(window).findByRole("region", { name: "上传 200 个文件" }));
  await waitFor(() => expect(transferStore.getSnapshot().server).toHaveLength(200));
  const progress = (value: number) => {
    listed = listed.map((row) => (row.state === "running" ? { ...row, transferredBytes: value } : row));
    act(() => transferStore.set({ server: listed }));
  };
  const sorted = vi.fn();
  const original = Array.prototype.sort;
  const spy = vi.spyOn(Array.prototype, "sort").mockImplementation(function (
    this: unknown[],
    ...args: Parameters<typeof original>
  ) {
    if (
      this.length === 200 &&
      this[0] &&
      typeof this[0] === "object" &&
      "status" in this[0] &&
      new Error().stack?.includes("BatchCard")
    )
      sorted();
    return original.apply(this, args);
  });
  // Folded card should not sort the invisible children (Indicator sorting separate).
  progress(50);
  const foldedSorts = sorted.mock.calls.length;
  const nav = within(window);
  await user.click(nav.getByRole("button", { name: /^上传/ }));
  batch = within(await nav.findByRole("region", { name: "上传 200 个文件" }));
  await user.click(batch.getByRole("button", { name: "展开文件" }));
  const first = batch.getAllByRole("article");
  expect(first).toHaveLength(100);
  expect(first.slice(0, 4).map((row) => row.getAttribute("aria-label"))).toEqual([
    "上传 document-001.txt",
    "上传 document-002.txt",
    "上传 document-003.txt",
    "上传 document-004.txt",
  ]);
  expect(batch.getByRole("button", { name: "再显示 100 个（共 200 个）" })).toBeVisible();
  expect(sorted.mock.calls.length).toBeGreaterThan(foldedSorts);
  await user.click(batch.getByRole("button", { name: "再显示 100 个（共 200 个）" }));
  expect(batch.getAllByRole("article")).toHaveLength(200);
  expect(batch.getAllByRole("article").at(-1)).toHaveAccessibleName("上传 document-199.txt");
  spy.mockRestore();
  // Inactive but visible should remain live.
  await user.click(screen.getByRole("button", { name: "打开回收站" }));
  await screen.findByRole("dialog", { name: "回收站" });
  observed.commits.mockClear();
  observed.groups.mockClear();
  progress(200);
  expect(observed.commits.mock.calls.length).toBeGreaterThan(0);
  expect(observed.groups).toHaveBeenCalled();
  const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
  await user.click(dock.getByRole("button", { name: "切换到传输中心" }));
  await user.click(dock.getByRole("button", { name: "最小化传输中心" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "传输中心" })).toBeNull());
  await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  observed.commits.mockClear();
  observed.groups.mockClear();
  for (const value of [300, 400, 500, 600, 700, 800]) progress(value);
  const hiddenCommits = observed.commits.mock.calls.length,
    hiddenGroups = observed.groups.mock.calls.length;

  expect(transferStore.getSnapshot().server.find((row) => row.id === "ordinary-2")?.transferredBytes).toBe(800);
  expect(screen.getByRole("button", { name: /传输中心：正在上传 .*已完成 79%/ })).toBeVisible();
  await user.click(dock.getByRole("button", { name: "恢复传输中心" }));
  const restored = within(await screen.findByRole("dialog", { name: "传输中心" }));
  expect(restored.getByRole("heading", { name: "上传" })).toBeVisible();
  batch = within(restored.getByRole("region", { name: "上传 200 个文件" }));
  expect(batch.getByRole("button", { name: "收起文件" })).toBeVisible();
  expect(batch.getAllByRole("article")).toHaveLength(200);
  expect(
    within(batch.getByRole("article", { name: "上传 document-002.txt" })).getByRole("progressbar"),
  ).toHaveAttribute("aria-valuenow", "80");
  expect(watch).toHaveBeenCalledTimes(2);
  await user.click(restored.getByRole("button", { name: "关闭传输中心" }));
  await waitFor(() => expect(release).toHaveBeenCalledTimes(2));
  progress(900);
  expect(transferStore.getSnapshot().server.find((row) => row.id === "ordinary-2")?.transferredBytes).toBe(900);
  expect(screen.getByRole("button", { name: /传输中心：正在上传 .*已完成 89%/ })).toBeVisible();
  expect(transferred.sent).toEqual([]);
  expect(foldedSorts).toBe(0);
  expect(hiddenCommits).toBe(0);
  expect(hiddenGroups).toBe(0);
});

it("minimize preserves history filter and restores newly finished ordinary record without replay", async () => {
  let listed = [
    transfer({ id: "finished-a", name: "finished-a.txt", direction: "upload" }),
    transfer({ id: "finished-b", name: "finished-b.txt", direction: "download" }),
    transfer({
      id: "live",
      name: "live.txt",
      direction: "upload",
      state: "running",
      totalBytes: 10,
      transferredBytes: 2,
      finishedAt: undefined,
    }),
  ];
  const backend = transfersHandlers(() => listed);
  serveDesktop();
  server.use(...backend.handlers);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开传输中心" }));
  let frame = within(await screen.findByRole("dialog", { name: "传输中心" }));
  await user.click(frame.getByRole("button", { name: /^传输记录/ }));
  await frame.findByText("finished-a.txt");
  await user.click(frame.getByRole("radio", { name: "上传" }));
  expect(frame.queryByText("finished-b.txt")).toBeNull();
  const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
  await user.click(dock.getByRole("button", { name: "最小化传输中心" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "传输中心" })).toBeNull());
  listed = listed.map((row) =>
    row.id === "live"
      ? { ...row, state: "completed", transferredBytes: 10, finishedAt: new Date().toISOString() }
      : row,
  );
  act(() => transferStore.set({ server: listed }));
  expect(transferStore.getSnapshot().server.find((row) => row.id === "live")?.state).toBe("completed");
  await user.click(dock.getByRole("button", { name: "恢复传输中心" }));
  frame = within(await screen.findByRole("dialog", { name: "传输中心" }));
  expect(frame.getByRole("heading", { name: "传输记录" })).toBeVisible();
  expect(frame.getByRole("radio", { name: "上传" })).toBeChecked();
  expect(await frame.findByText("live.txt")).toBeVisible();
  expect(frame.getByText("finished-a.txt")).toBeVisible();
  expect(frame.queryByText("finished-b.txt")).toBeNull();
  expect(backend.sent).toEqual([]);
});

it("a minimized transfer window does not hide the ordinary background completion notice", async () => {
  serveDesktop();
  const backend = transfersHandlers();
  server.use(...backend.handlers);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开传输中心" }));
  const frame = await screen.findByRole("dialog", { name: "传输中心" });
  await within(frame).findByRole("heading", { name: "正在传输" });
  const target: UploadTarget = { spaceId: "space:shared", spaceKind: "shared", parentId: "", folders: [] };
  const createdAt = Date.now();
  const uploads: LocalUpload[] = Array.from({ length: 2 }, (_, i) => ({
    key: "notice-" + i,
    batch: "notice",
    file: new File(["doc"], `notice-${i}.txt`),
    name: `notice-${i}.txt`,
    directories: [],
    size: 3,
    target,
    conflict: "ask",
    phase: "running",
    transferred: 0,
    speed: 0,
    createdAt,
  }));
  act(() => transferStore.set({ uploads, batches: [{ id: "notice", target, createdAt }], loaded: true }));
  await within(frame).findByRole("region", { name: "上传 2 个文件" });
  const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
  await user.click(dock.getByRole("button", { name: "最小化传输中心" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "传输中心" })).toBeNull());
  act(() =>
    transferStore.set({
      uploads: uploads.map((row) => ({ ...row, phase: "completed", transferred: row.size, finishedAt: Date.now() })),
    }),
  );
  const notice = await screen.findByText("已上传 2 个文件");
  expect(notice).toBeVisible();
  expect(backend.sent).toEqual([]);
  expect(transferStore.getSnapshot().uploads.every((row) => row.phase === "completed")).toBe(true);
});

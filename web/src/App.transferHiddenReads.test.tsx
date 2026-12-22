import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, Profiler } from "react";
import { afterEach, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => ({ commits: 0, duration: 0, groups: 0 }));
vi.mock("./transfers/TransferCenter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transfers/TransferCenter")>();
  return {
    ...actual,
    TransferCenter(props: ComponentProps<typeof actual.TransferCenter>) {
      return (
        <Profiler
          id="actual-transfer-center"
          onRender={(_id, _phase, duration) => {
            observed.commits++;
            observed.duration += duration;
          }}
        >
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
      observed.groups++;
      return actual.groupItems(...args);
    },
  };
});

import App from "./App";
import { serveDesktop } from "./test/handlers/shell";
import { transfersHandlers } from "./test/handlers/transfers";
import { server } from "./test/server";
import { type LocalUpload, transferStore, type UploadTarget } from "./transfers/store";

const target: UploadTarget = { spaceId: "space:shared", spaceKind: "shared", parentId: "", folders: [] };
const batch = "documents:batch";
function documents(count: number): LocalUpload[] {
  return Array.from({ length: count }, (_, i) => {
    const size = i < 3 ? 100_000 : 1_000;
    const name = `文档-${i}.txt`;
    return {
      key: `document:${i}`,
      batch,
      file: new File([new Uint8Array(size)], name),
      name,
      directories: [],
      size,
      target,
      conflict: "ask",
      phase: i < 3 ? "running" : "queued",
      transferred: 0,
      speed: 0,
      createdAt: 1000 + i,
    };
  });
}

const clear = () => Object.assign(observed, { commits: 0, duration: 0, groups: 0 });

afterEach(() => {
  vi.useRealTimers();
  transferStore.reset();
});

it("keeps actual desktop progress live while the minimized transfer center does no list work", async () => {
  serveDesktop();
  const api = transfersHandlers();
  server.use(...api.handlers);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开传输中心" }));
  const frame = await screen.findByRole("dialog", { name: "传输中心" });
  const view = within(frame);
  await view.findByRole("heading", { name: "正在传输" });
  let uploads = documents(200);
  await act(() => transferStore.set({ uploads, batches: [{ id: batch, target, createdAt: 1_000 }], loaded: true }));
  const card = await view.findByRole("region", { name: "上传 200 个文件" });
  expect(within(card).getByText("已完成 0 · 剩余 200")).toBeVisible();
  expect(within(card).queryByRole("article")).toBeNull();
  const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
  await user.click(dock.getByRole("button", { name: "最小化传输中心" }));
  expect(frame).not.toBeVisible();
  clear();
  vi.useFakeTimers();
  try {
    for (let i = 1; i <= 120; i++) {
      uploads = uploads.map((item, j) => (j < 3 ? { ...item, transferred: i * 500 } : item));
      act(() => transferStore.set({ uploads }, false));
      await act(() => vi.advanceTimersByTimeAsync(160));
    }
    const hidden = { ...observed };
    const latest = Math.round((180_000 / 497_000) * 100);
    expect(screen.getByRole("button", { name: new RegExp(`传输中心：正在上传 .+已完成 ${latest}%`) })).toBeVisible();
    expect(transferStore.getSnapshot().uploads[0].transferred).toBe(60_000);
    expect(api.sent).toEqual([]);
    // Use both independent render and group-invocation counts.
    expect(hidden, JSON.stringify(hidden)).toMatchObject({ commits: 0, groups: 0 });
    fireEvent.click(dock.getByRole("button", { name: "恢复传输中心" }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(frame).toBeVisible();
    expect(within(card).getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(latest));
    expect(within(card).getByRole("button", { name: "展开文件" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

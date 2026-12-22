import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import App from "./App";
import * as filesAPI from "./files/api";
import { announceRestored } from "./files/changes";
import * as settingsAPI from "./settings/api";
import { entry, filesHandlers, sharedSpace, volume } from "./test/handlers/files";
import { serveDesktop } from "./test/handlers/shell";
import { server } from "./test/server";
import { transferStore } from "./transfers/store";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("coalesces thirty completed changes while the actual Files window is minimized", async () => {
  serveDesktop();
  server.use(...filesHandlers({ spaces: [sharedSpace] }));
  let latest = 0;
  const directory = vi.spyOn(filesAPI, "listEntries").mockImplementation(async () => [entry(`文件 ${latest}`)]);
  const capacity = vi
    .spyOn(settingsAPI, "listVolumes")
    .mockImplementation(async () => [volume({ capacityBytes: 1000, availableBytes: 900 - latest * 10 })]);
  const subscribed = vi.spyOn(transferStore, "onUploaded");
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
  const frame = await screen.findByRole("dialog", { name: "文件管理" });
  const files = within(frame);
  await files.findByRole("row", { name: /文件 0/ });
  await files.findByText("100 B");
  const uploaded = subscribed.mock.lastCall?.[0];
  if (!uploaded) throw new Error("File listing did not subscribe to upload completion");
  const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
  await user.click(dock.getByRole("button", { name: "最小化文件管理" }));
  expect(frame).not.toBeVisible();
  directory.mockClear();
  capacity.mockClear();
  vi.useFakeTimers();
  try {
    for (let i = 1; i <= 30; i++) {
      latest = i;
      act(() => {
        if (i % 2) announceRestored(sharedSpace.id);
        else uploaded({ spaceId: sharedSpace.id, spaceKind: sharedSpace.kind, parentId: "", folders: [] });
      });
      await act(() => vi.advanceTimersByTimeAsync(700));
    }
    const hidden = { directory: directory.mock.calls.length, capacity: capacity.mock.calls.length };
    expect(hidden).toEqual({ directory: 0, capacity: 0 });
    fireEvent.click(dock.getByRole("button", { name: "恢复文件管理" }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(frame).toBeVisible();
    expect(files.getByRole("row", { name: /文件 30/ })).toBeVisible();
    expect(files.getByText("400 B")).toBeVisible();
    expect(directory.mock.calls.length).toBe(1);
    expect(capacity.mock.calls.length).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

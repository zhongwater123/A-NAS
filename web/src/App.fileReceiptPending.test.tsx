import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

const gate = vi.hoisted(() => {
  let release!: () => void;
  const ready = new Promise<void>((done) => {
    release = done;
  });
  return { ready, release };
});
vi.mock("./files/FilePanel", async (importOriginal) => {
  await gate.ready;
  return await importOriginal();
});

import App from "./App";
import { serveFileReceiptNavigation, submitFileRestore } from "./test/fileReceiptNavigation";

it("retires an unconsumed receipt target on Dock preview close while Files code is still loading", async () => {
  const fixture = serveFileReceiptNavigation();
  const { live, reads, sent } = fixture;
  const user = userEvent.setup();
  render(<App />);
  try {
    await submitFileRestore(user, fixture);
    const receipt = within(await screen.findByRole("dialog", { name: "恢复结果未确认" }));
    fixture.beginHandoff();
    await user.click(receipt.getByRole("button", { name: "核对目标文件夹" }));
    const files = within(await screen.findByRole("dialog", { name: "文件管理" }));
    expect(reads).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(files.getByRole("button", { name: "关闭文件管理" })).toBeVisible();
    const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
    await user.hover(dock.getByRole("button", { name: "最小化文件管理" }));
    const preview = within(await screen.findByRole("group", { name: "文件管理窗口预览" }));
    await user.click(preview.getByRole("button", { name: "关闭文件管理" }));
    gate.release();
    await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
    const reopened = within(await screen.findByRole("dialog", { name: "文件管理" }));
    await waitFor(() => expect(reads).toHaveLength(1));
    expect(reads).toEqual([""]);
    await reopened.findByRole("row", { name: /原始子目录/ });

    // A fresh, explicit verification still reaches the original target.
    await user.click(dock.getByRole("button", { name: "切换到备份中心" }));
    await user.click(receipt.getByRole("button", { name: "核对目标文件夹" }));
    expect(await reopened.findByRole("alert")).toHaveTextContent("暂时无法核对目标文件夹");
    expect(reads).toEqual(["", live.id]);
    expect(sent).toHaveLength(1);
  } finally {
    gate.release();
  }
});

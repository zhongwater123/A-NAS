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

it("retires an ordinary unconsumed restore location on title bar close while Files code is still loading", async () => {
  const fixture = serveFileReceiptNavigation(true);
  const { reads, sent } = fixture;
  const user = userEvent.setup();
  render(<App />);
  try {
    await submitFileRestore(user, fixture);
    const show = await screen.findByRole("button", { name: "在文件管理中显示" });
    fixture.beginHandoff();
    await user.click(show);
    const files = within(await screen.findByRole("dialog", { name: "文件管理" }));
    expect(reads).toEqual([]);
    expect(sent).toHaveLength(1);
    await user.click(files.getByRole("button", { name: "关闭文件管理" }));
    gate.release();
    await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
    const reopened = within(await screen.findByRole("dialog", { name: "文件管理" }));
    await waitFor(() => expect(reads).toHaveLength(1));
    expect(reads).toEqual([""]);
    expect(await reopened.findByRole("row", { name: /原始子目录/ })).toBeVisible();
    expect(sent).toHaveLength(1);
  } finally {
    gate.release();
  }
});

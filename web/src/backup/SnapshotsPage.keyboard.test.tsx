import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers, ownSpace } from "../test/handlers/files";
import { server } from "../test/server";
import type { Snapshot, SnapshotEntry } from "./api";
import { BackupCenter } from "./BackupCenter";

const snapshot: Snapshot = {
  id: "snapshot:fixture",
  spaceId: ownSpace.id,
  name: "示例快照",
  origin: "manual",
  createdBy: "user:owner",
  createdAt: "2026-10-08T10:00:00Z",
  fileCount: 1,
  sizeBytes: 12,
};
const folder: SnapshotEntry = {
  id: "entry:folder",
  snapshotId: snapshot.id,
  name: "文档",
  kind: "directory",
  sizeBytes: 0,
  modifiedAt: snapshot.createdAt,
};
const child: SnapshotEntry = {
  id: "entry:child",
  snapshotId: snapshot.id,
  parentId: folder.id,
  name: "notes.txt",
  kind: "file",
  sizeBytes: 12,
  modifiedAt: snapshot.createdAt,
};
function renderBrowser() {
  server.use(
    ...filesHandlers({ spaces: [ownSpace] }),
    ...backupHandlers({ snapshots: [snapshot], schedules: [schedule(ownSpace)], snapshotEntries: [folder, child] }),
  );
  class Observer {
    constructor(readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const width = target.querySelector("h2")?.textContent === "快照" ? 650 : 1000;
      this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", Observer);
  render(<BackupCenter userId="user:owner" isAdmin />);
}
afterEach(() => vi.unstubAllGlobals());

async function selectSnapshot() {
  const user = userEvent.setup();
  const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
  await user.click(nav.getByRole("button", { name: "快照" }));
  const option = await screen.findByRole("option", { name: /示例快照/ });
  option.focus();
  await user.keyboard("{Enter}");
  return user;
}

it("moves focus into a narrow snapshot detail, and back to its selected timeline option", async () => {
  renderBrowser();
  const user = await selectSnapshot();
  const browser = within(await screen.findByRole("region", { name: "快照 示例快照" }));
  expect(screen.queryByRole("listbox", { name: "快照列表" })).toBeNull();
  expect(browser.getByRole("heading", { name: "示例快照" })).toHaveFocus();
  const back = browser.getByRole("button", { name: "返回快照列表" });
  back.focus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("region", { name: "快照 示例快照" })).toBeNull();
  expect(screen.getByRole("option", { name: /示例快照/ })).toHaveFocus();
});

it("keeps folder and breadcrumb navigation focused on the persistent snapshot grid", async () => {
  renderBrowser();
  const user = await selectSnapshot();
  const browser = within(await screen.findByRole("region", { name: "快照 示例快照" }));
  const grid = browser.getByRole("grid", { name: "快照中的文件" });
  const row = await browser.findByRole("row", { name: /文档/ });
  row.focus();
  await user.keyboard("{Enter}");
  expect(await browser.findByText("notes.txt")).toBeVisible();
  expect(grid).toHaveFocus();
  const crumbs = within(browser.getByRole("navigation", { name: "快照中的位置" }));
  const parent = crumbs.getByRole("button", { name: "个人空间" });
  parent.focus();
  await user.keyboard("{Enter}");
  expect(await browser.findByRole("row", { name: /文档/ })).toBeVisible();
  expect(grid).toHaveFocus();
});

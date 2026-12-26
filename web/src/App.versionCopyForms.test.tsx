import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import App from "./App";
import { backupHandlers, schedule } from "./test/handlers/backup";
import { entry, filesHandlers, folder, sharedSpace } from "./test/handlers/files";
import { serveDesktop } from "./test/handlers/shell";
import { http, server } from "./test/server";

it.each(["backup-first", "history-first"] as const)(
  "actual sibling RestoreDialogs submit only clicked form owner (%s)",
  async (order) => {
    const docs = folder("文档", { id: "folder:docs" });
    const file = entry("试验计划.txt", { id: "file:plan", parentId: docs.id });
    const entries = [docs, file];
    const now = new Date().toISOString();
    const snapshot = {
      id: "snapshot:backup",
      spaceId: sharedSpace.id,
      name: "普通归档",
      origin: "manual" as const,
      createdBy: "user:owner",
      createdAt: now,
      fileCount: 1,
      sizeBytes: 12,
    };
    const source = {
      id: "entry:backup",
      snapshotId: snapshot.id,
      name: "待恢复根目录.txt",
      kind: "file" as const,
      sizeBytes: 12,
    };
    const versions = [
      {
        snapshotId: "snapshot:history",
        snapshotName: "另一版本",
        origin: "manual" as const,
        createdAt: now,
        entryId: "entry:history",
        sizeBytes: 12,
        snapshots: 1,
        oldestAt: now,
        current: true,
      },
    ];
    const writes: Array<{ snapshot: string; entry: string; name: string; parent?: string }> = [];
    serveDesktop();
    server.use(
      ...filesHandlers({ spaces: [sharedSpace], entries }),
      ...backupHandlers({
        snapshots: [snapshot],
        schedules: [schedule(sharedSpace)],
        snapshotEntries: [source],
        versions: () => ({ path: `文档/${file.name}`, name: file.name, kind: "file", inSpace: true, versions }),
      }),
    );
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ params, request, response }) => {
        const data = await request.json();
        writes.push({ snapshot: params.snapshotId, entry: params.entryId, name: data.name, parent: data.parentId });
        const restored = entry(data.name, {
          id: `file:restored-${writes.length}`,
          parentId: data.parentId || undefined,
        });
        entries.push(restored);
        return response(201).json(restored);
      }),
    );
    const user = userEvent.setup();
    render(<App />);
    const openBackup = async () => {
      await user.click(await screen.findByRole("button", { name: "打开备份中心" }));
      const backup = within(await screen.findByRole("dialog", { name: "备份中心" }));
      await user.click(
        within(await backup.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
      );
      const browser = within(await backup.findByRole("region", { name: "快照 " + snapshot.name }));
      await user.click(await browser.findByRole("button", { name: "恢复 " + source.name }));
      const dialog = await backup.findByRole("dialog", { name: "恢复文件" });
      const name = within(dialog).getByRole("textbox", { name: "恢复后的名称" });
      await user.clear(name);
      await user.type(name, "备份窗口根目录副本.txt");
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "恢复" })).toBeEnabled());
      return dialog;
    };
    const openHistory = async () => {
      await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
      const files = within(await screen.findByRole("dialog", { name: "文件管理" }));
      await user.dblClick(await files.findByRole("row", { name: /文档.*文件夹/ }));
      await user.click(await files.findByRole("row", { name: /试验计划\.txt/ }));
      await user.click(files.getByRole("button", { name: "历史版本" }));
      const history = await files.findByRole("dialog", { name: "历史版本" });
      await user.click(await within(history).findByRole("button", { name: /另存一份$/ }));
      const dialog = await files.findByRole("dialog", { name: "恢复文件" });
      const name = within(dialog).getByRole("textbox", { name: "恢复后的名称" });
      await user.clear(name);
      await user.type(name, "历史窗口文档副本.txt");
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "恢复" })).toBeEnabled());
      return dialog;
    };
    const first = order === "backup-first" ? await openBackup() : await openHistory();
    const second = order === "backup-first" ? await openHistory() : await openBackup();
    const wantedHistory = {
      snapshot: "snapshot:history",
      entry: "entry:history",
      name: "历史窗口文档副本.txt",
      parent: docs.id,
    };
    const wantedBackup = {
      snapshot: "snapshot:backup",
      entry: "entry:backup",
      name: "备份窗口根目录副本.txt",
      parent: "",
    };
    const button = within(second).getByRole("button", { name: "恢复" }) as HTMLButtonElement;
    expect(within(first).getByRole("button", { name: "恢复" })).toBeEnabled();
    const clickedOwner = button.form === second.querySelector("form");
    await user.click(button);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual(order === "backup-first" ? wantedHistory : wantedBackup);
    expect(clickedOwner).toBe(true);
    await waitFor(() => expect(second).not.toBeInTheDocument());
    expect(first).toBeInTheDocument();
    expect(within(first).getByRole("button", { name: "恢复" })).toBeEnabled();
    // Explicitly return to original sibling and submit only its own draft.
    const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
    await user.click(
      dock.getByRole("button", { name: order === "backup-first" ? "切换到备份中心" : "切换到文件管理" }),
    );
    await user.click(within(first).getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toEqual(order === "backup-first" ? wantedBackup : wantedHistory);
  },
);

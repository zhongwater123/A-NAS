import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import App from "./App";
import type { RemovedEntry, SnapshotEntry } from "./backup/api";
import { familyShot, nightly, personal, shared } from "./test/backupCenter";
import { backupHandlers, schedule } from "./test/handlers/backup";
import { filesHandlers } from "./test/handlers/files";
import { serveDesktop } from "./test/handlers/shell";
import { restoredAs, trashHandlers, trashItem } from "./test/handlers/trash";
import { http, server } from "./test/server";

it.each(["find", "find-both", "find-minimized", "snapshot", "snapshot-minimized"] as const)(
  "refreshes the mounted %s comparison when Trash restores the original file to its own space",
  async (page) => {
    const find = page.startsWith("find");
    const minimized = page.endsWith("minimized");
    const multiple = page === "find" || page === "find-both";
    const name = "历史计划.txt";
    const secondName = "另一个历史计划.txt";
    const other = "家庭旧文档.txt";
    const lost: RemovedEntry = {
      path: name,
      name,
      kind: "file",
      sizeBytes: 12,
      fileCount: 1,
      snapshotId: nightly.id,
      snapshotName: nightly.name,
      origin: nightly.origin,
      entryId: "entry:lost",
      lastSeenAt: nightly.createdAt,
      inTrash: true,
    };
    const lostEntry: SnapshotEntry = {
      id: lost.entryId,
      snapshotId: nightly.id,
      name,
      kind: "file",
      sizeBytes: 12,
      change: "removed",
    };
    const otherLost: RemovedEntry = {
      ...lost,
      path: other,
      name: other,
      snapshotId: familyShot.id,
      snapshotName: familyShot.name,
      origin: familyShot.origin,
      entryId: "entry:other",
    };
    const secondLost = { ...lost, path: secondName, name: secondName, entryId: "entry:second" };
    const item = trashItem(name, { spaceId: personal.id });
    const secondItem = trashItem(secondName, { spaceId: personal.id });
    const sharedItem = trashItem(other, { spaceId: shared.id });
    const items = [...(multiple ? [item, secondItem] : [item]), ...(page === "find-both" ? [sharedItem] : [])];
    const restored = new Set<string>();
    const removedReads: string[] = [];
    const entryReads: string[] = [];
    const trash = trashHandlers(
      () => items.filter((item) => !restored.has(item.name)),
      (id) => {
        const target = items.find((item) => item.id === id)!;
        restored.add(target.name);
        return restoredAs(target, target.name);
      },
    );
    serveDesktop();
    server.use(
      ...filesHandlers({ spaces: [personal, shared] }),
      ...backupHandlers({ snapshots: [nightly, familyShot], schedules: [schedule(personal), schedule(shared)] }),
      ...trash.handlers,
    );
    server.use(
      http.get("/api/v1/spaces/{spaceId}/removed-entries", ({ params, response }) => {
        removedReads.push(params.spaceId);
        return response(200).json({
          items:
            params.spaceId === personal.id
              ? [lost, ...(multiple ? [secondLost] : [])].filter((entry) => !restored.has(entry.name))
              : restored.has(other)
                ? []
                : [otherLost],
          truncated: false,
        });
      }),
      http.get("/api/v1/snapshots/{snapshotId}/entries", ({ params, response }) => {
        entryReads.push(params.snapshotId);
        return response(200).json({ items: [{ ...lostEntry, change: restored.has(name) ? undefined : "removed" }] });
      }),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "打开备份中心" }));
    const backup = within(await screen.findByRole("dialog", { name: "备份中心" }));
    await user.click(
      within(await backup.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", {
        name: find ? "找回文件" : "快照",
      }),
    );
    if (find) {
      const results = within(await backup.findByRole("region", { name: "最近删除或移走" }));
      expect(await results.findByText(name)).toBeVisible();
      expect(await results.findByText(other)).toBeVisible();
      if (multiple) expect(await results.findByText(secondName)).toBeVisible();
      expect(removedReads.sort()).toEqual([personal.id, shared.id].sort());
    } else {
      const browser = within(await backup.findByRole("region", { name: `快照 ${nightly.name}` }));
      expect(await browser.findByText("已不在空间中")).toBeVisible();
      await user.click(browser.getByRole("radio", { name: /与现在不同/ }));
      expect(browser.getByText(name)).toBeVisible();
      expect(entryReads).toEqual([nightly.id]);
    }

    if (minimized) await user.click(backup.getByRole("button", { name: "最小化备份中心" }));
    await user.click(await screen.findByRole("button", { name: "打开回收站" }));
    const bin = within(await screen.findByRole("dialog", { name: "回收站" }));
    for (const target of items) {
      await user.click(await bin.findByRole("button", { name: `恢复 ${target.name}` }));
      expect(await bin.findByText(new RegExp(`已恢复“${target.name}”`))).toBeVisible();
    }
    expect(trash.restores).toHaveLength(items.length);
    // Coalesce all same-space restores while Backup is not the active app.
    expect(removedReads.filter((id) => id === personal.id)).toHaveLength(find ? 1 : 0);
    expect(entryReads).toHaveLength(find ? 0 : 1);
    const dock = within(screen.getByRole("navigation", { name: "已打开窗口" }));
    await user.click(dock.getByRole("button", { name: minimized ? "恢复备份中心" : "切换到备份中心" }));
    // No reopening the window or switching the comparison page/scope.
    expect(dock.getByRole("button", { name: "最小化备份中心" })).toBeVisible();
    await act(async () => Promise.resolve());
    if (find) {
      await waitFor(() => expect(removedReads.filter((id) => id === personal.id)).toHaveLength(2));
      await waitFor(() =>
        expect(removedReads.filter((id) => id === shared.id)).toHaveLength(minimized || page === "find-both" ? 2 : 1),
      );
      if (page === "find-both") {
        expect(await backup.findByText("快照里的文件都还在")).toBeVisible();
      } else {
        const results = within(await backup.findByRole("region", { name: "最近删除或移走" }));
        await waitFor(() => expect(results.queryByText(name)).toBeNull());
        expect(results.queryByText(secondName)).toBeNull();
        expect(results.getByText(other)).toBeVisible();
      }
    } else {
      const browser = within(await backup.findByRole("region", { name: `快照 ${nightly.name}` }));
      await waitFor(() => expect(entryReads).toEqual([nightly.id, nightly.id]));
      expect(await browser.findByText("这一层与现在的空间相同")).toBeVisible();
      expect(browser.queryByText(name)).toBeNull();
    }
    expect(trash.restores).toHaveLength(items.length);
  },
);

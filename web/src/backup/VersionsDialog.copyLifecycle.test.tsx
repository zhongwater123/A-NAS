import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { useState } from "react";
import { expect, it } from "vitest";

import type { FileEntry } from "../api.generated";
import { onRestored } from "../files/changes";
import { deferred } from "../test/deferred";
import { backupHandlers } from "../test/handlers/backup";
import { entry, filesHandlers, folder, ownSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import type { SnapshotMatch } from "./api";
import { VersionsDialog } from "./VersionsDialog";

const file = entry("计划.docx", { id: "file:original", spaceId: ownSpace.id, parentId: "file:docs" });
const now = new Date().toISOString();
const match: SnapshotMatch = {
  path: "文档/计划.docx",
  name: file.name,
  kind: "file",
  inSpace: true,
  versions: [
    {
      snapshotId: "snapshot:one",
      snapshotName: "当前",
      origin: "manual",
      createdAt: now,
      oldestAt: now,
      entryId: "entry:one",
      sizeBytes: 12,
      modifiedAt: now,
      snapshots: 1,
      current: true,
    },
    {
      snapshotId: "snapshot:two",
      snapshotName: "旧版本",
      origin: "manual",
      createdAt: now,
      oldestAt: now,
      entryId: "entry:two",
      sizeBytes: 8,
      modifiedAt: now,
      snapshots: 1,
      current: false,
    },
  ],
};

function setup(mode: "confirmed" | "unknown") {
  const sent = deferred();
  const release = deferred();
  const requests: string[] = [];
  const events: string[] = [];
  let unknownReturned = false;
  const stop = onRestored((space) => events.push(space));
  server.use(
    ...filesHandlers({
      spaces: [ownSpace],
      entries: [folder("文档", { id: "file:docs", spaceId: ownSpace.id }), file],
    }),
    ...backupHandlers({ versions: () => match }),
  );
  server.use(
    http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ params, request, response }) => {
      requests.push(params.entryId);
      const body = await request.json();
      if (params.entryId === "entry:one") {
        sent.resolve();
        await release.promise;
        if (mode === "unknown") {
          const failedReceipt = HttpResponse.error();
          unknownReturned = failedReceipt.type === "error";
          return response.untyped(failedReceipt);
        }
      }
      const restored: FileEntry = {
        ...file,
        id: "file:copy-" + params.entryId,
        name: body.name,
        parentId: body.parentId,
      };
      return response(201).json(restored);
    }),
  );
  const Shell = () => {
    const [history, setHistory] = useState(true);
    return history ? (
      <VersionsDialog file={file} space={ownSpace} folders={["文档"]} onClose={() => setHistory(false)} />
    ) : (
      <p>已关闭历史版本</p>
    );
  };
  return { sent, release, requests, events, stop, Shell, unknownReturned: () => unknownReturned };
}

async function startFirstCopy(user: ReturnType<typeof userEvent.setup>) {
  const list = await screen.findByRole("list", { name: "版本" });
  await user.click(within(within(list).getAllByRole("listitem")[0]).getByRole("button", { name: /另存一份$/ }));
  const restore = await screen.findByRole("dialog", { name: "恢复文件" });
  await waitFor(() => expect(within(restore).getByRole("button", { name: "恢复" })).toBeEnabled());
  await user.click(within(restore).getByRole("button", { name: "恢复" }));
}

it.each(["confirmed", "unknown"] as const)(
  "keeps the historical copy owner through a slow %s receipt",
  async (mode) => {
    const f = setup(mode);
    const user = userEvent.setup();
    render(<f.Shell />);
    try {
      await startFirstCopy(user);
      await f.sent.promise;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1300));
      });
      const history = within(screen.getByRole("dialog", { name: "历史版本" }));
      const restore = within(screen.getByRole("dialog", { name: "恢复文件" }));
      const [first, second] = within(history.getByRole("list", { name: "版本" })).getAllByRole("listitem");
      expect(restore.queryByRole("button", { name: "在后台继续" })).toBeNull();
      expect(restore.getByRole("button", { name: "取消" })).toBeDisabled();
      expect(within(first).getByRole("button", { name: /另存一份$/ })).toBeDisabled();
      expect(within(second).getByRole("button", { name: /另存一份$/ })).toBeDisabled();
      expect(within(second).getByRole("button", { name: /^还原到/ })).toBeDisabled();
      expect(history.getByRole("button", { name: "完成" })).toBeDisabled();
      expect(history.getByRole("button", { name: "关闭" })).toBeDisabled();
      expect(f.requests).toEqual(["entry:one"]);
      await act(async () => f.release.resolve());
      if (mode === "unknown") {
        const review = within(await screen.findByRole("dialog", { name: "恢复结果未确认" }));
        expect(f.unknownReturned()).toBe(true);
        expect(review.getByRole("alert")).toHaveTextContent(/计划.*恢复/);
        expect(history.getByRole("button", { name: "完成" })).toBeDisabled();
        expect(within(second).getByRole("button", { name: /另存一份$/ })).toBeDisabled();
        expect(f.events).toEqual([]);
        await user.click(review.getByRole("button", { name: "完成" }));
      } else {
        expect(await history.findByText(/已另存为/)).toBeVisible();
        expect(f.events).toEqual([ownSpace.id]);
      }
      expect(within(second).getByRole("button", { name: /另存一份$/ })).toBeEnabled();
      expect(f.requests).toEqual(["entry:one"]);
      // A normal cancel must also release ownership and allow a new explicit request.
      await user.click(within(second).getByRole("button", { name: /另存一份$/ }));
      const cancel = within(await screen.findByRole("dialog", { name: "恢复文件" }));
      await user.click(cancel.getByRole("button", { name: "取消" }));
      expect(within(second).getByRole("button", { name: /另存一份$/ })).toBeEnabled();
      await user.click(within(second).getByRole("button", { name: /另存一份$/ }));
      const next = within(await screen.findByRole("dialog", { name: "恢复文件" }));
      const name = next.getByRole("textbox", { name: "恢复后的名称" });
      await user.clear(name);
      await user.type(name, "第二份.docx");
      await waitFor(() => expect(next.getByRole("button", { name: "恢复" })).toBeEnabled());
      await user.click(next.getByRole("button", { name: "恢复" }));
      expect(await history.findByText("已另存为“第二份.docx”。")).toBeVisible();
      expect(f.requests).toEqual(["entry:one", "entry:two"]);
      expect(f.events).toEqual(mode === "unknown" ? [ownSpace.id] : [ownSpace.id, ownSpace.id]);
    } finally {
      f.release.resolve();
      f.stop();
    }
  },
);

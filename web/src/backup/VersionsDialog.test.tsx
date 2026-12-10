import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { FileEntry, Space, TransferLocation } from "../api.generated";
import { FilePanel } from "../files/FilePanel";
import { SharesProvider } from "../shares/SharesProvider";
import { backupHandlers, restores } from "../test/handlers/backup";
import { filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import type { SnapshotMatch } from "./api";
import { VersionsDialog } from "./VersionsDialog";

fixToday();

const personal: Space = {
  id: "space:personal",
  kind: "private",
  name: "owner",
  ownerUserId: "user:owner",
  createdAt: "2026-10-01T00:00:00Z",
};
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const plan: FileEntry = {
  id: "file:plan",
  spaceId: personal.id,
  parentId: "file:docs",
  name: "计划.docx",
  kind: "file",
  sizeBytes: 2048,
  modifiedAt: hoursAgo(2),
};
const versions = (fileId: string): SnapshotMatch => ({
  path: "文档/计划.docx",
  name: "计划.docx",
  kind: "file",
  inSpace: true,
  versions: [
    {
      snapshotId: "snapshot:nightly",
      snapshotName: "定时快照 2026-10-14 03:00",
      origin: "scheduled",
      createdAt: hoursAgo(1),
      entryId: "entry:now",
      sizeBytes: 2048,
      modifiedAt: plan.modifiedAt,
      snapshots: 1,
      oldestAt: hoursAgo(1),
      current: fileId === plan.id,
    },
    {
      snapshotId: "snapshot:manual",
      snapshotName: "交付前",
      origin: "manual",
      createdAt: hoursAgo(30),
      entryId: "entry:before",
      sizeBytes: 1024,
      modifiedAt: hoursAgo(40),
      snapshots: 3,
      oldestAt: hoursAgo(90),
      current: fileId !== plan.id,
    },
  ],
});

describe("VersionsDialog", () => {
  it.each([
    ["an existing file is replaced", true],
    ["the original path is already empty", false],
  ] as const)("reports the original path when %s without guessing about the trash", async (_, stillPresent) => {
    const asked: string[] = [];
    let atTarget: FileEntry | undefined = plan;
    const trashed: string[] = [];
    const restored = restores(() => {
      if (atTarget) trashed.push(atTarget.id);
      atTarget = { ...plan, id: "file:plan-restored", sizeBytes: 1024, modifiedAt: hoursAgo(40) };
      // The same receipt is returned whether or not there was a file to replace.
      return atTarget;
    });
    server.use(
      ...backupHandlers({
        versions: (fileId) => {
          asked.push(fileId);
          return versions(fileId);
        },
      }),
      ...restored.handlers,
    );
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <VersionsDialog
        file={plan}
        space={personal}
        folders={["文档"]}
        onClose={() => undefined}
        onChanged={onChanged}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "历史版本" });
    expect(within(dialog).getByText("个人空间 / 文档 · 现在 2.0 KiB，修改于", { exact: false })).toBeTruthy();
    const list = await within(dialog).findByRole("list", { name: "版本" });
    const [now, before] = within(list).getAllByRole("listitem");
    expect(within(now).getByText("当前版本")).toBeTruthy();
    expect(within(now).queryByRole("button", { name: /^还原到/ })).toBeNull();
    expect(within(before).getByText(/保存在 3 份快照中/)).toBeTruthy();

    await user.click(within(before).getByRole("button", { name: /^还原到/ }));
    const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });
    expect(within(confirm).getByText(/现在的文件会移到回收站/)).toBeTruthy();
    if (!stillPresent) atTarget = undefined; // Removed elsewhere after opening history.
    await user.click(within(confirm).getByRole("button", { name: "还原" }));

    const notice = await within(dialog).findByRole("status");
    expect(notice).not.toHaveTextContent("回收站");
    expect(notice).toHaveTextContent("已还原到");
    expect(notice).toHaveTextContent("个人空间 / 文档 / 计划.docx");
    expect(trashed).toEqual(stillPresent ? [plan.id] : []);
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(restored.sent).toEqual([
      {
        snapshotId: "snapshot:manual",
        entryId: "entry:before",
        body: { parentId: "file:docs", name: "计划.docx", replace: true },
      },
    ]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The list now follows the restored file, which holds the older version.
    await waitFor(() => expect(asked).toEqual([plan.id, "file:plan-restored"]));
    expect(await within(before).findByText("当前版本")).toBeTruthy();
  });

  it.each([
    {
      scenario: "a numbered copy in the original folder",
      copyName: "计划 (1).docx",
      parentId: plan.parentId,
      prefix: "个人空间 / 文档 / ",
    },
    { scenario: "the same name in an unverified folder", copyName: plan.name, parentId: "file:unknown", prefix: "" },
  ])("reports $scenario and keeps the original file's history", async ({ copyName, parentId, prefix }) => {
    const asked: string[] = [];
    const restored = restores(() => ({
      ...plan,
      id: "file:plan-copy",
      name: copyName,
      parentId,
      sizeBytes: 1024,
      modifiedAt: hoursAgo(40),
    }));
    server.use(
      ...backupHandlers({
        versions: (fileId) => {
          asked.push(fileId);
          return versions(fileId);
        },
      }),
      ...restored.handlers,
    );
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <VersionsDialog
        file={plan}
        space={personal}
        folders={["文档"]}
        onClose={() => undefined}
        onChanged={onChanged}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "历史版本" });
    const list = await within(dialog).findByRole("list", { name: "版本" });
    const [now, before] = within(list).getAllByRole("listitem");
    await user.click(within(before).getByRole("button", { name: /^还原到/ }));
    const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });
    await user.click(within(confirm).getByRole("button", { name: "还原" }));

    const notice = await within(dialog).findByRole("status");
    expect(notice).toHaveTextContent("未在原位置还原");
    expect(notice).toHaveTextContent(`已另存为“${prefix}${copyName}”`);
    expect(notice).not.toHaveTextContent("回收站");
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(within(dialog).getByText(plan.name, { exact: true })).toBeInTheDocument();
    expect(within(now).getByText("当前版本")).toBeTruthy();
    expect(within(before).getByRole("link", { name: /下载/ })).toHaveAttribute("download", plan.name);
    expect(asked).toEqual([plan.id]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(restored.sent).toEqual([
      {
        snapshotId: "snapshot:manual",
        entryId: "entry:before",
        body: { parentId: plan.parentId, name: plan.name, replace: true },
      },
    ]);
  });

  it("keeps the history destination when another window opens a different folder in FilePanel", async () => {
    const docs = folder("文档", { id: plan.parentId, spaceId: personal.id });
    const outside = folder("共享归档");
    const requested: string[][] = [];
    const copied = { ...plan, id: "file:plan-copy", name: "计划 (1).docx" };
    const restored = restores(() => copied);
    server.use(
      ...filesHandlers({
        spaces: [personal, sharedSpace],
        entries: [docs, plan, outside],
        onList: (spaceId, parentId) => requested.push([spaceId, parentId]),
      }),
      ...backupHandlers({ versions }),
      ...restored.handlers,
      http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
      http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    );
    const onIntentHandled = vi.fn();
    const noop = () => undefined;
    const panel = (intent?: TransferLocation) => (
      <SharesProvider userId="user:owner" active={false} onOpen={noop}>
        <FilePanel
          userID="user:owner"
          intent={intent}
          onIntentHandled={onIntentHandled}
          onOpenTransfers={noop}
          onOpenPhotos={noop}
          onOpenMedia={noop}
          onOpenMusic={noop}
        />
      </SharesProvider>
    );
    const user = userEvent.setup();
    const { rerender } = render(panel());
    await user.dblClick(await screen.findByRole("row", { name: /文档.*文件夹/ }));
    await user.click(await screen.findByRole("row", { name: /计划\.docx/ }));
    await user.click(screen.getByRole("button", { name: "历史版本" }));
    const history = await screen.findByRole("dialog", { name: "历史版本" });
    await user.click(await within(history).findByRole("button", { name: /^还原到/ }));
    const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });

    const intent: TransferLocation = {
      spaceId: sharedSpace.id,
      spaceKind: "shared",
      folders: [{ id: outside.id, name: outside.name }],
    };
    rerender(panel(intent));
    await waitFor(() => expect(requested).toContainEqual([sharedSpace.id, outside.id]));
    expect(onIntentHandled).toHaveBeenCalledWith(intent);
    await user.click(within(confirm).getByRole("button", { name: "还原" }));

    const notice = await within(history).findByRole("status");
    expect(restored.sent).toEqual([
      {
        snapshotId: "snapshot:manual",
        entryId: "entry:before",
        body: { parentId: docs.id, name: plan.name, replace: true },
      },
    ]);
    expect(notice).toHaveTextContent("已另存为“个人空间 / 文档 / 计划 (1).docx”");
    expect(notice).not.toHaveTextContent(outside.name);
  });

  it("copies a version beside the file under a new name", async () => {
    const restored = restores(({ body }) => ({ ...plan, id: "file:copy", name: body.name }));
    server.use(
      ...backupHandlers({ versions: () => versions(plan.id) }),
      // The copy goes beside the file, into 文档.
      ...filesHandlers({
        entries: [
          {
            id: "file:docs",
            spaceId: personal.id,
            name: "文档",
            kind: "directory",
            sizeBytes: 0,
            modifiedAt: hoursAgo(1),
          },
        ],
      }),
      ...restored.handlers,
    );
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <VersionsDialog
        file={plan}
        space={personal}
        folders={["文档"]}
        onClose={() => undefined}
        onChanged={onChanged}
      />,
    );

    const list = await screen.findByRole("list", { name: "版本" });
    await user.click(within(within(list).getAllByRole("listitem")[1]).getByRole("button", { name: /另存一份$/ }));
    const restore = await screen.findByRole("dialog", { name: "恢复文件" });
    const name = within(restore).getByRole("textbox", { name: "恢复后的名称" }) as HTMLInputElement;
    expect(name.value).toMatch(/^计划 \(恢复 \d\d-\d\d \d\d\.\d\d\)\.docx$/);
    await waitFor(() => expect(within(restore).getByText("个人空间 / 文档")).toBeTruthy());
    await user.click(within(restore).getByRole("button", { name: "恢复" }));

    expect(await screen.findByText(`已另存为“${name.value}”。`)).toBeTruthy();
    expect(restored.sent).toEqual([
      { snapshotId: "snapshot:manual", entryId: "entry:before", body: { parentId: "file:docs", name: name.value } },
    ]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});

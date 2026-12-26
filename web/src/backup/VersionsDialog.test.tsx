import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { FileEntry, Space, TransferLocation } from "../api.generated";
import { onRestored, onTrashed } from "../files/changes";
import { FilePanel } from "../files/FilePanel";
import { SharesProvider } from "../shares/SharesProvider";
import { deferred } from "../test/deferred";
import { backupHandlers, restores } from "../test/handlers/backup";
import { filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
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

// hearRestores hears the spaces files were put back into, as 文件管理 does to
// refresh the folder behind the dialog.
function hearRestores() {
  const heard = vi.fn();
  onTestFinished(onRestored(heard));
  return heard;
}

describe("VersionsDialog", () => {
  it("post-write history does not relabel a committed restore using unrelated history", async () => {
    const saved = { ...plan, id: "file:restored", sizeBytes: 1024 };
    const restore = restores(() => saved);
    const gets: string[] = [];
    server.use(
      ...restore.handlers,
      http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
        gets.push(params.fileId);
        if (params.fileId === plan.id) return response(200).json(versions(plan.id));
        return response(200).json({ ...versions(saved.id), path: "文档/其他.docx", name: "其他.docx" });
      }),
    );
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
    const dialog = await screen.findByRole("dialog", { name: "历史版本" });
    await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
    const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });
    await user.click(within(confirm).getByRole("button", { name: "还原" }));
    await waitFor(() => expect(gets).toEqual([plan.id, saved.id]));
    await within(dialog).findByText("暂时无法读取已还原文件的位置和历史版本。");
    expect(within(dialog).getByRole("status")).toHaveTextContent("计划.docx");
    expect(within(dialog).getByRole("status")).not.toHaveTextContent("其他.docx");
    expect(within(dialog).queryByRole("list", { name: "版本" })).toBeNull();
    expect(within(dialog).queryByRole("link", { name: /下载/ })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /还原到|另存一份/ })).toBeNull();
    expect(restore.sent).toHaveLength(1);
  });

  it.each(["partial", "wrong name", "wrong kind", "outside space", "malformed version"] as const)(
    "requires a complete history receipt for the opened file (%s)",
    async (kind) => {
      const reads: string[] = [];
      const sent = vi.fn();
      server.use(
        http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
          reads.push(params.fileId);
          const match = versions(plan.id);
          if (reads.length > 1) return response(200).json({ ...match, path: `归档/${plan.name}` });
          if (kind === "partial") return response.untyped(Response.json(match, { status: 206 }));
          if (kind === "malformed version") return response.untyped(Response.json({ ...match, versions: [null] }));
          return response(200).json({
            ...match,
            ...(kind === "wrong name" ? { name: "其他.docx", path: "文档/其他.docx" } : {}),
            ...(kind === "wrong kind" ? { kind: "directory" as const } : {}),
            ...(kind === "outside space" ? { inSpace: false } : {}),
          });
        }),
        http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", ({ response }) => {
          sent();
          return response.untyped(HttpResponse.error());
        }),
      );
      const user = userEvent.setup();
      render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
      const dialog = await screen.findByRole("dialog", { name: "历史版本" });
      await within(dialog).findByRole("alert");
      expect(within(dialog).queryByRole("list", { name: "版本" })).toBeNull();
      expect(within(dialog).queryByRole("link", { name: /下载/ })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: /还原到|另存一份/ })).toBeNull();
      expect(reads).toEqual([plan.id]);
      expect(sent).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "重试" }));
      expect(await within(dialog).findByRole("list", { name: "版本" })).toBeVisible();
      expect(within(dialog).getByText(/个人空间 \/ 归档/)).toBeVisible();
      expect(reads).toEqual([plan.id, plan.id]);
      expect(sent).not.toHaveBeenCalled();
    },
  );

  it.each(["unavailable", "network", "forbidden", "missing"] as const)(
    "offers a retry for temporary history failures only (%s)",
    async (kind) => {
      const reads: string[] = [];
      server.use(
        http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
          reads.push(params.fileId);
          if (reads.length > 1) return response(200).json(versions(plan.id));
          if (kind === "network") return response.untyped(Response.error());
          if (kind === "forbidden") return response(403).json(apiError("forbidden"));
          if (kind === "missing") return response(404).json(apiError("not_found"));
          return response.untyped(Response.json(apiError("volume_unavailable"), { status: 503 }));
        }),
      );
      const user = userEvent.setup();
      render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
      const dialog = await screen.findByRole("dialog", { name: "历史版本" });
      await within(dialog).findByRole("alert");
      expect(reads).toEqual([plan.id]);
      if (kind === "forbidden" || kind === "missing") {
        expect(within(dialog).queryByRole("button", { name: "重试" })).toBeNull();
        return;
      }
      await user.click(within(dialog).getByRole("button", { name: "重试" }));
      expect(await within(dialog).findByRole("list", { name: "版本" })).toBeInTheDocument();
      expect(reads).toEqual([plan.id, plan.id]);
    },
  );
  it.each(["renamed-folder", "edited-original", "replaced-original"] as const)(
    "reports the committed location and the live original after %s",
    async (change) => {
      const inPlace = change === "renamed-folder";
      const original = {
        ...plan,
        id: change === "replaced-original" ? "file:new-owner-of-name" : plan.id,
        sizeBytes: 3072,
        modifiedAt: hoursAgo(0),
      };
      const saved = {
        ...plan,
        id: "file:restored",
        name: inPlace ? plan.name : "计划 (1).docx",
        sizeBytes: 1024,
        modifiedAt: hoursAgo(40),
      };
      let committed = false;
      const restore = restores(() => {
        committed = true;
        return saved;
      });
      server.use(
        ...filesHandlers({ entries: inPlace ? [saved] : [original, saved] }),
        ...backupHandlers({
          versions: (id) => {
            if (!committed) return versions(plan.id);
            if (id === saved.id) {
              // There are no snapshots under a newly renamed path or the numbered copy's name.
              return {
                path: `${inPlace ? "归档" : "文档"}/${saved.name}`,
                name: saved.name,
                kind: "file",
                inSpace: true,
                versions: [],
              };
            }
            if (id !== original.id) throw new Error("history requested for the replaced entry");
            const match = versions(id);
            return { ...match, versions: match.versions.map((version) => ({ ...version, current: false })) };
          },
        }),
        ...restore.handlers,
      );
      const user = userEvent.setup();
      render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
      const dialog = await screen.findByRole("dialog", { name: "历史版本" });
      await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
      const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });
      await user.click(within(confirm).getByRole("button", { name: "还原" }));
      const receipt = await within(dialog).findByRole("status");
      if (inPlace) {
        await waitFor(() => expect(receipt).toHaveTextContent("个人空间 / 归档 / 计划.docx"));
      } else {
        await waitFor(() => expect(within(dialog).queryByText("当前版本")).toBeNull());
        expect(await within(dialog).findByText(/现在 3.0 KiB/)).toBeVisible();
        expect(receipt).toHaveTextContent("未在原位置还原");
        expect(receipt).toHaveTextContent("计划 (1).docx");
      }
    },
  );

  it("confirms a numbered copy while its location is loading and drops unverified file details", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const copied = { ...plan, id: "file:copy", name: "计划 (1).docx" };
    const restore = restores(() => copied);
    server.use(
      ...restore.handlers,
      ...filesHandlers({ entries: [] }),
      http.get("/api/v1/files/{fileId}/versions", async ({ params, response }) => {
        if (params.fileId === plan.id) return response(200).json(versions(plan.id));
        await pending;
        return response(404).json(apiError("not_found", "no such file"));
      }),
    );
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
    const dialog = await screen.findByRole("dialog", { name: "历史版本" });
    await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
    const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });
    await user.click(within(confirm).getByRole("button", { name: "还原" }));
    try {
      const receipt = await within(dialog).findByRole("status");
      expect(receipt).toHaveTextContent("已另存为“计划 (1).docx”");
      expect(within(dialog).queryByText("当前版本")).toBeNull();
      expect(within(dialog).queryByText(/现在 2.0 KiB/)).toBeNull();
    } finally {
      release();
    }
    expect(await within(dialog).findByText(/原位置已没有这个文件/)).toBeVisible();
    expect(within(dialog).getByRole("status")).toHaveTextContent("已另存为“计划 (1).docx”");
  });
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
    const heard = hearRestores();
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);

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
    await waitFor(() => expect(notice).toHaveTextContent("个人空间 / 文档 / 计划.docx"));
    expect(trashed).toEqual(stillPresent ? [plan.id] : []);
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(restored.sent).toEqual([
      {
        snapshotId: "snapshot:manual",
        entryId: "entry:before",
        body: { parentId: "file:docs", name: "计划.docx", replace: true },
      },
    ]);
    expect(heard.mock.calls).toEqual([[personal.id]]);
    // The list now follows the restored file, which holds the older version.
    await waitFor(() => expect(asked).toEqual([plan.id, "file:plan-restored"]));
    const refreshed = await within(dialog).findByRole("list", { name: "版本" });
    expect(within(within(refreshed).getAllByRole("listitem")[1]).getByText("当前版本")).toBeTruthy();
  });

  it("reports a numbered copy in the original folder and keeps the original file's history", async () => {
    const copyName = "计划 (1).docx";
    const parentId = plan.parentId;
    const prefix = "个人空间 / 文档 / ";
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
      ...filesHandlers({ entries: [plan] }),
      ...backupHandlers({
        versions: (fileId) => {
          asked.push(fileId);
          if (fileId === "file:plan-copy")
            return {
              path: `文档/${copyName}`,
              name: copyName,
              kind: "file",
              inSpace: true,
              versions: [],
            };
          return versions(fileId);
        },
      }),
      ...restored.handlers,
    );
    const heard = hearRestores();
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);

    const dialog = await screen.findByRole("dialog", { name: "历史版本" });
    const list = await within(dialog).findByRole("list", { name: "版本" });
    const [, before] = within(list).getAllByRole("listitem");
    await user.click(within(before).getByRole("button", { name: /^还原到/ }));
    const confirm = await screen.findByRole("dialog", { name: "还原到这个版本？" });
    await user.click(within(confirm).getByRole("button", { name: "还原" }));

    const notice = await within(dialog).findByRole("status");
    expect(notice).toHaveTextContent("未在原位置还原");
    await waitFor(() => expect(notice).toHaveTextContent(`已另存为“${prefix}${copyName}”`));
    expect(notice).not.toHaveTextContent("回收站");
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(within(dialog).getByText(plan.name, { exact: true })).toBeInTheDocument();
    const refreshed = await within(dialog).findByRole("list", { name: "版本" });
    const [currentRow, previousRow] = within(refreshed).getAllByRole("listitem");
    expect(within(currentRow).getByText("当前版本")).toBeTruthy();
    expect(within(previousRow).getByRole("link", { name: /下载/ })).toHaveAttribute("download", plan.name);
    expect(asked).toEqual([plan.id, "file:plan-copy", plan.id]);
    expect(heard.mock.calls).toEqual([[personal.id]]);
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
      ...backupHandlers({
        versions: (id) =>
          id === copied.id
            ? { path: `文档/${copied.name}`, name: copied.name, kind: "file", inSpace: true, versions: [] }
            : versions(id),
      }),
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
    await waitFor(() => expect(notice).toHaveTextContent("已另存为“个人空间 / 文档 / 计划 (1).docx”"));
    expect(notice).not.toHaveTextContent(outside.name);
  });

  it.each([
    ["a lost connection", () => HttpResponse.error(), ""],
    ["a server error", () => HttpResponse.json(apiError("internal_error"), { status: 500 }), ""],
    ["a name conflict", () => HttpResponse.json(apiError("name_conflict"), { status: 409 }), "目标位置已有同名项目"],
    ["a full disk", () => HttpResponse.json(apiError("insufficient_storage"), { status: 507 }), "数据卷剩余空间不足"],
    ["an incomplete receipt", () => HttpResponse.json({ id: "file:saved" }, { status: 201 }), ""],
    [
      "an invalid receipt timestamp",
      () => HttpResponse.json({ ...plan, id: "file:saved", modifiedAt: "2026-02-30T12:00:00Z" }, { status: 201 }),
      "",
    ],
    [
      "a receipt from a different folder",
      () => HttpResponse.json({ ...plan, id: "file:saved", parentId: "file:archive" }, { status: 201 }),
      "",
    ],
    [
      "a receipt from a different space",
      () => HttpResponse.json({ ...plan, id: "file:saved", spaceId: sharedSpace.id }, { status: 201 }),
      "",
    ],
    ["a complete receipt that names the old file", () => HttpResponse.json(plan, { status: 201 }), ""],
    ["a different 2xx", () => HttpResponse.json({ ...plan, id: "file:queued" }, { status: 202 }), ""],
  ] as const)(
    "keeps the restore unconfirmed after %s even when the same file is read again",
    async (_, answer, hint) => {
      const reads: string[][] = [];
      const writes: unknown[] = [];
      const lookup = deferred();
      const history = deferred();
      const heard = hearRestores();
      const trashed = vi.fn();
      onTestFinished(onTrashed(trashed));
      server.use(
        http.get("/api/v1/files/{fileId}/versions", async ({ params, response }) => {
          const id = params.fileId;
          reads.push(["versions", id]);
          const found = versions(id);
          if (reads.length === 1) return response(200).json(found);
          await history.promise;
          return response(200).json({
            ...found,
            versions: found.versions.map((version) => ({ ...version, current: false })),
          });
        }),
        http.get("/api/v1/spaces/{spaceId}/entries", async ({ params, query, response }) => {
          reads.push(["folder", params.spaceId, query.get("parentId") ?? ""]);
          await lookup.promise;
          return response(200).json({ items: [{ ...plan, sizeBytes: 3072 }] });
        }),
        http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ request, response }) => {
          writes.push(await request.json());
          return response.untyped(answer());
        }),
      );
      const user = userEvent.setup();
      render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
      const dialog = screen.getByRole("dialog", { name: "历史版本" });
      await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
      const oldConfirm = screen.getByRole("dialog", { name: "还原到这个版本？" });
      await user.click(within(oldConfirm).getByRole("button", { name: "还原" }));
      try {
        const result = await within(dialog).findByText(/还原结果未确认/);
        if (hint) expect(result).toHaveTextContent(hint);
        expect(oldConfirm).not.toBeInTheDocument();
        expect(within(dialog).queryByText(/现在 2.0 KiB/)).toBeNull();
        expect(within(dialog).queryByText("当前版本")).toBeNull();
        expect(within(dialog).queryByRole("button", { name: /^还原到/ })).toBeNull();
        expect(reads).toEqual([["versions", plan.id]]);
        await user.click(within(dialog).getByRole("button", { name: "刷新原位置" }));
        expect(within(dialog).getByRole("button", { name: "刷新原位置" })).toBeDisabled();
        expect(within(dialog).queryByRole("button", { name: /^还原到/ })).toBeNull();
        lookup.resolve();
        await waitFor(() => expect(reads).toHaveLength(3));
        expect(within(dialog).getByRole("button", { name: "刷新原位置" })).toBeDisabled();
        expect(within(dialog).queryByRole("button", { name: /^还原到/ })).toBeNull();
        expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
        expect(writes).toHaveLength(1);
      } finally {
        lookup.resolve();
        history.resolve();
      }

      expect(await within(dialog).findByText(/现在 3.0 KiB/)).toBeVisible();
      expect(within(dialog).getByText(/还原结果未确认/)).toBeVisible();
      expect(within(dialog).queryByText(/已还原到/)).toBeNull();
      expect(reads).toEqual([
        ["versions", plan.id],
        ["folder", plan.spaceId, plan.parentId ?? ""],
        ["versions", plan.id],
      ]);
      // The next confirmation requires a new choice from the fresh history.
      const [, prior] = within(dialog).getAllByRole("button", { name: /^还原到/ });
      await user.click(prior);
      const freshConfirm = screen.getByRole("dialog", { name: "还原到这个版本？" });
      expect(freshConfirm).not.toBe(oldConfirm);
      const refresh = within(dialog).getByRole("button", { name: "刷新原位置" });
      expect(refresh).toBeDisabled();
      expect(within(freshConfirm).getByRole("button", { name: "还原" })).toBeEnabled();
      await user.click(within(freshConfirm).getByRole("button", { name: "取消" }));
      expect(refresh).toBeEnabled();
      expect(writes).toEqual([{ parentId: plan.parentId, name: plan.name, replace: true }]);
      expect(heard).not.toHaveBeenCalled();
      expect(trashed).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["no file", [], undefined],
    ["a different file of the same name", [{ ...plan, id: "file:another-plan" }], undefined],
    ["a renamed folder in the history read", [plan], "归档/计划.docx"],
    ["a failed list read", undefined, undefined],
  ] as const)("does not reuse confirmation when a read finds %s", async (_, entries, changedPath) => {
    const asked: string[] = [];
    const sent = vi.fn();
    server.use(
      http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
        asked.push(params.fileId);
        return response(200).json({
          ...versions(params.fileId),
          ...(asked.length > 1 && changedPath ? { path: changedPath } : {}),
        });
      }),
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) =>
        entries ? response(200).json({ items: [...entries] }) : response.untyped(HttpResponse.error()),
      ),
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", ({ response }) => {
        sent();
        return response.untyped(HttpResponse.error());
      }),
    );
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
    const dialog = screen.getByRole("dialog", { name: "历史版本" });
    await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
    await user.click(
      within(screen.getByRole("dialog", { name: "还原到这个版本？" })).getByRole("button", { name: "还原" }),
    );
    expect(await within(dialog).findByText(/还原结果未确认/)).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "刷新原位置" }));
    await within(dialog).findByText(entries ? /请关闭后从文件管理重新打开历史版本/ : /无法刷新原文件的历史版本/);
    expect(within(dialog).getByText(/还原结果未确认/)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "刷新原位置" })).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: /^还原到/ })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(asked).toEqual(changedPath ? [plan.id, plan.id] : [plan.id]);
    expect(sent).toHaveBeenCalledOnce();
  });

  it("keeps the normal inline error for a refusal before restoring", async () => {
    const read = vi.fn();
    const sent = vi.fn();
    server.use(
      ...backupHandlers({
        versions: (id) => {
          read(id);
          return versions(id);
        },
      }),
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", ({ response }) => {
        sent();
        return response.untyped(HttpResponse.json(apiError("csrf_failed"), { status: 403 }));
      }),
    );
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
    const dialog = screen.getByRole("dialog", { name: "历史版本" });
    await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
    const confirm = screen.getByRole("dialog", { name: "还原到这个版本？" });
    await user.click(within(confirm).getByRole("button", { name: "还原" }));
    expect(await within(confirm).findByRole("alert")).toHaveTextContent("登录状态已变化");
    expect(within(confirm).getByRole("button", { name: "还原" })).toBeEnabled();
    expect(within(dialog).queryByText(/还原结果未确认/)).toBeNull();
    expect(read).toHaveBeenCalledExactlyOnceWith(plan.id);
    expect(sent).toHaveBeenCalledOnce();
  });

  it.each([
    ["a different file in another space", { ...plan, id: "file:later-plan", name: "后续计划.docx" }, sharedSpace],
    ["the same file in a different folder", plan, personal],
  ] as const)("retires the confirmation when opening %s", async (_, file, nextSpace) => {
    const nextFile = { ...file, parentId: "file:archive", spaceId: nextSpace.id };
    const reopened = deferred();
    const asked: string[] = [];
    const sent = vi.fn();
    server.use(
      http.get("/api/v1/files/{fileId}/versions", async ({ params, response }) => {
        asked.push(params.fileId);
        if (asked.length === 1) return response(200).json(versions(plan.id));
        await reopened.promise;
        return response(200).json({
          ...versions(nextFile.id),
          name: nextFile.name,
          path: `归档/${nextFile.name}`,
        });
      }),
      ...restores((request) => {
        sent(request);
        return { ...nextFile, id: "file:restored-later" };
      }).handlers,
    );
    const user = userEvent.setup();
    const noop = () => undefined;
    const { rerender } = render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={noop} />);
    const dialog = screen.getByRole("dialog", { name: "历史版本" });
    await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
    const confirmation = screen.getByRole("dialog", { name: "还原到这个版本？" });
    expect(within(confirmation).getByRole("button", { name: "还原" })).toBeEnabled();
    try {
      rerender(<VersionsDialog file={nextFile} space={nextSpace} folders={["归档"]} onClose={noop} />);
      expect(confirmation).not.toBeInTheDocument();
      const reopenedDialog = screen.getByRole("dialog", { name: "历史版本" });
      expect(within(reopenedDialog).getByText(nextFile.name)).toBeVisible();
      expect(within(reopenedDialog).queryByRole("button", { name: /^还原到/ })).toBeNull();
      expect(sent).not.toHaveBeenCalled();
    } finally {
      reopened.resolve();
    }
    const fresh = screen.getByRole("dialog", { name: "历史版本" });
    expect(await within(fresh).findByRole("button", { name: /^还原到/ })).toBeEnabled();
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(asked).toEqual([plan.id, nextFile.id]);
    expect(sent).not.toHaveBeenCalled();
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
    const heard = hearRestores();
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);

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
    expect(heard.mock.calls).toEqual([[personal.id]]);
  });
});

it("retries only the history of a confirmed in-place restore after a temporary read failure", async () => {
  const saved = { ...plan, id: "file:restored", sizeBytes: 1024 };
  const restore = restores(() => saved);
  const gets: string[] = [];
  server.use(
    ...restore.handlers,
    http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
      gets.push(params.fileId);
      if (params.fileId === plan.id) return response(200).json(versions(plan.id));
      if (gets.length <= 3) return response.untyped(Response.json(apiError("volume_unavailable"), { status: 503 }));
      return response(200).json(versions(saved.id));
    }),
  );
  const user = userEvent.setup();
  render(<VersionsDialog file={plan} space={personal} folders={["文档"]} onClose={() => undefined} />);
  const dialog = await screen.findByRole("dialog", { name: "历史版本" });
  await user.click(await within(dialog).findByRole("button", { name: /^还原到/ }));
  await user.click(
    within(await screen.findByRole("dialog", { name: "还原到这个版本？" })).getByRole("button", { name: "还原" }),
  );
  await within(dialog).findByText("暂时无法读取已还原文件的位置和历史版本。");
  expect(within(dialog).getByRole("status")).toHaveTextContent("已还原到");
  expect(within(dialog).queryByRole("list", { name: "版本" })).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "重试" }));
  await within(dialog).findByText("暂时无法读取已还原文件的位置和历史版本。");
  expect(within(dialog).getByRole("status")).toHaveTextContent("已还原到");
  expect(within(dialog).queryByRole("list", { name: "版本" })).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "重试" }));
  expect(await within(dialog).findByRole("list", { name: "版本" })).toBeVisible();
  expect(within(dialog).getByRole("status")).toHaveTextContent("已还原到");
  expect(gets).toEqual([plan.id, saved.id, saved.id, saved.id]);
  expect(restore.sent).toHaveLength(1);
});

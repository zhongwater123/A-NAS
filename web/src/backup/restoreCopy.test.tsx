import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { FileEntry, Snapshot, SnapshotEntry, SnapshotMatch } from "../api.generated";
import { onRestored } from "../files/changes";
import { nameProblem } from "../lib/fileNames";
import { backupHandlers, type Restore, schedule } from "../test/handlers/backup";
import { entry, filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { BackupCenter } from "./BackupCenter";
import { defaultSnapshotName } from "./format";
import { RestoreDialog } from "./RestoreDialog";
import { RestoreUnconfirmed, restoreCopy } from "./restoreCopy";
import { VersionsDialog } from "./VersionsDialog";

const instant = "2026-10-15T08:00:00Z";
const snapshot: Snapshot = {
  id: "snapshot:1",
  spaceId: sharedSpace.id,
  name: defaultSnapshotName(new Date(instant)),
  origin: "manual",
  createdBy: "user:owner",
  createdAt: instant,
  fileCount: 1,
  sizeBytes: 12,
};
const liveFolder = folder("文档");
const sourceFolder: SnapshotEntry = {
  id: "entry:folder",
  snapshotId: snapshot.id,
  name: liveFolder.name,
  kind: "directory",
  sizeBytes: 0,
};
const file: SnapshotEntry = {
  id: "entry:plan",
  snapshotId: snapshot.id,
  parentId: sourceFolder.id,
  name: "清单.bin",
  kind: "file",
  sizeBytes: 12,
};

function setup(
  answer: (restore: Restore) => Response | Promise<Response>,
  versions?: (fileId: string) => SnapshotMatch,
) {
  const sent: Restore[] = [];
  const entries: FileEntry[] = [liveFolder];
  const reads = vi.fn();
  const heard = vi.fn();
  onTestFinished(onRestored(heard));
  const record = (restore: Restore) => {
    sent.push(restore);
    return answer(restore);
  };
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries, onList: reads }),
    ...backupHandlers({
      snapshots: [snapshot],
      schedules: [schedule(sharedSpace)],
      snapshotEntries: [sourceFolder, file],
      versions,
    }),
    http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ params, request, response }) =>
      response.untyped(
        await record({ snapshotId: params.snapshotId, entryId: params.entryId, body: await request.json() }),
      ),
    ),
    http.post("/api/v1/snapshots/{snapshotId}/restore", async ({ params, request, response }) =>
      response.untyped(await record({ snapshotId: params.snapshotId, body: await request.json() })),
    ),
  );
  return { sent, entries, reads, heard };
}

const nav = () => within(screen.getByRole("navigation", { name: "备份中心导航" }));

async function start(kind: "file" | "folder" | "whole") {
  const showInFiles = vi.fn();
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin onShowInFiles={showInFiles} />);
  await user.click(nav().getByRole("button", { name: "快照" }));
  const browser = within(await screen.findByRole("region", { name: "快照 " + snapshot.name }));
  if (kind === "file") await user.click(await browser.findByRole("button", { name: liveFolder.name }));
  const open = async () =>
    user.click(
      await browser.findByRole("button", {
        name: kind === "whole" ? "全部恢复" : "恢复 " + (kind === "file" ? file.name : sourceFolder.name),
      }),
    );
  await open();
  const dialog = within(await screen.findByRole("dialog", { name: /^恢复(文件|整份)/ }));
  const submit = dialog.getByRole("button", { name: /^恢复$/ });
  await waitFor(() => expect(submit).toBeEnabled());
  const targetName = dialog.getByRole<HTMLInputElement>("textbox", { name: "恢复后的名称" }).value;
  const folders = kind === "file" ? [{ id: liveFolder.id, name: liveFolder.name }] : [];
  return { user, dialog, submit, open, showInFiles, targetName, folders };
}

describe("ordinary snapshot restore receipts", () => {
  it.each(["file", "folder", "whole"] as const)(
    "retires the submitted %s after a lost reply without confirming or retrying",
    async (kind) => {
      const { sent, entries, reads, heard } = setup(() => HttpResponse.error());
      const { user, dialog, submit, open, showInFiles, targetName, folders } = await start(kind);
      const form = dialog.getByRole("textbox").closest("form")!;
      act(() => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });
      expect(submit).toBeDisabled();
      const result = within(await screen.findByRole("dialog", { name: "恢复结果未确认" }));
      expect(result.getByRole("alert")).toHaveTextContent(targetName);
      expect(result.getByRole("alert")).toHaveTextContent(["共享空间", ...folders.map(({ name }) => name)].join(" / "));
      expect(result.queryByRole("button", { name: /^恢复$/ })).toBeNull();
      await user.click(result.getByRole("button", { name: "核对目标文件夹" }));
      expect(showInFiles).toHaveBeenCalledExactlyOnceWith({
        spaceId: sharedSpace.id,
        spaceKind: "shared",
        folders,
        receiptTarget: true,
      });
      await user.click(result.getByRole("button", { name: "完成" }));
      const parentId = folders.at(-1)?.id ?? "";
      const previousReads = reads.mock.calls.length;
      expect(sent).toEqual([
        {
          snapshotId: snapshot.id,
          ...(kind === "whole" ? {} : { entryId: kind === "file" ? file.id : sourceFolder.id }),
          body: { parentId, name: targetName },
        },
      ]);
      expect(heard).not.toHaveBeenCalled();
      expect(screen.queryByText(/已恢复“/)).toBeNull();

      // Opening anew reads live names before offering another restore. A
      // name listed here might be someone else's or only a partial folder.
      entries.push((kind === "file" ? entry : folder)(targetName, { parentId }));
      await open();
      await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(previousReads));
      expect(heard).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);
    },
  );

  it("offers a folder name the server accepts for a whole snapshot", async () => {
    setup(() => HttpResponse.error());
    const { targetName } = await start("whole");
    expect(targetName).toMatch(/^手动快照 2026-10-15 /);
    expect(nameProblem(targetName)).toBeUndefined();
  });

  it("keeps a background result and its destination after changing pages", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sent, heard } = setup(async () => {
      await held;
      return HttpResponse.error();
    });
    const { user, dialog, submit, showInFiles, targetName, folders } = await start("file");
    try {
      await user.click(submit);
      await user.click(await dialog.findByRole("button", { name: "在后台继续" }));
      expect(nav().getByText("正在恢复 1 项")).toBeInTheDocument();
      await user.click(nav().getByRole("button", { name: "概览" }));
    } finally {
      await act(async () => release());
    }
    const warning = await screen.findByText(/未收到有效回执/);
    expect(warning).toHaveTextContent(targetName);
    expect(warning).toHaveTextContent("共享空间 / 文档");
    expect(nav().queryByText("正在恢复 1 项")).toBeNull();
    expect(screen.queryByText(/已恢复“|恢复“.*失败/)).toBeNull();
    await user.click(nav().getByRole("button", { name: "快照" }));
    expect(warning).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "核对目标文件夹" }));
    expect(showInFiles).toHaveBeenCalledExactlyOnceWith({
      spaceId: sharedSpace.id,
      spaceKind: "shared",
      folders,
      receiptTarget: true,
    });
    expect(warning).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭这条提醒" }));
    expect(warning).not.toBeInTheDocument();
    expect(sent).toHaveLength(1);
    expect(heard).not.toHaveBeenCalled();
  });

  it.each(["folder", "whole"] as const)("does not call a recursive %s conflict a refusal of its root", async (kind) => {
    const { sent, heard } = setup(() => HttpResponse.json(apiError("name_conflict"), { status: 409 }));
    const { user, submit, targetName } = await start(kind);
    await user.click(submit);
    const result = within(await screen.findByRole("dialog", { name: "恢复未完成" }));
    expect(result.getByRole("alert")).toHaveTextContent(targetName);
    expect(result.getByRole("alert")).toHaveTextContent("已恢复的部分保留在目标位置");
    expect(result.queryByRole("button", { name: /改用|^恢复$/ })).toBeNull();
    expect(sent).toHaveLength(1);
    expect(heard).not.toHaveBeenCalled();
  });

  it("history copy follows the same guard without offering replacement", async () => {
    const plan = entry(file.name, { parentId: liveFolder.id });
    const { entries, sent, heard } = setup(
      () => HttpResponse.json({}, { status: 201 }),
      () => ({
        path: liveFolder.name + "/" + plan.name,
        name: plan.name,
        kind: plan.kind,
        inSpace: true,
        versions: [
          {
            snapshotId: snapshot.id,
            entryId: file.id,
            snapshotName: snapshot.name,
            createdAt: instant,
            oldestAt: instant,
            origin: snapshot.origin,
            sizeBytes: 8,
            snapshots: 1,
            current: false,
          },
        ],
      }),
    );
    entries.push(plan);
    const user = userEvent.setup();
    render(<VersionsDialog file={plan} space={sharedSpace} folders={[liveFolder.name]} onClose={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /另存一份$/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
    const submit = dialog.getByRole("button", { name: /^恢复$/ });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    const result = within(await screen.findByRole("dialog", { name: "恢复结果未确认" }));
    expect(result.getByRole("alert")).toHaveTextContent("共享空间 / 文档");
    expect(result.queryByRole("button", { name: /^恢复$|^还原$/ })).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).not.toHaveProperty("replace");
  });

  it("restores what its own dialog shows while another window has one open", async () => {
    const { sent } = setup(() => HttpResponse.error());
    const user = userEvent.setup();
    render(
      [sourceFolder, file].map((source) => (
        <RestoreDialog
          key={source.id}
          request={{ space: sharedSpace, snapshot, entry: source, folders: [] }}
          onClose={vi.fn()}
          onRestored={vi.fn()}
        />
      )),
    );
    const submit = within(screen.getByRole("dialog", { name: "恢复文件" })).getByRole("button", { name: /^恢复$/ });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(sent.map(({ entryId }) => entryId)).toEqual([file.id]));
  });

  it("cannot leave a pending request through the recycle-bin shortcut", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sent, heard } = setup(async () => {
      await held;
      return HttpResponse.error();
    });
    const openTrash = vi.fn();
    const close = vi.fn();
    const user = userEvent.setup();
    render(
      <RestoreDialog
        request={{ space: sharedSpace, snapshot, entry: file, folders: [liveFolder.name], inTrash: true }}
        onClose={close}
        onBackground={vi.fn()}
        onRestored={vi.fn()}
        onFailed={vi.fn()}
        onOpenTrash={openTrash}
      />,
    );
    try {
      const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
      const submit = dialog.getByRole("button", { name: /^恢复$/ });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      const trash = dialog.getByRole("button", { name: "去回收站还原" });
      expect(trash).toBeDisabled();
      await user.click(trash);
      expect(openTrash).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      await act(async () => release());
    }
    expect(await screen.findByRole("dialog", { name: "恢复结果未确认" })).toBeInTheDocument();
    expect(sent).toHaveLength(1);
    expect(heard).not.toHaveBeenCalled();
  });

  const ordinary = { snapshotId: snapshot.id, entryId: file.id };
  const target = { spaceId: sharedSpace.id, parentId: liveFolder.id, name: "save.bin", kind: "file" as const };
  const valid = entry(target.name, { ...target, modifiedAt: "2026-10-15T08:00:00.123456789+08:00" });

  it.each([
    ["unexpected status", () => HttpResponse.json(valid, { status: 200 })],
    ["empty body", () => new HttpResponse(null, { status: 201 })],
    ["truncated body", () => HttpResponse.text('{"id":', { status: 201 })],
    ["wrong folder", () => HttpResponse.json({ ...valid, parentId: "folder:other" }, { status: 201 })],
    ["wrong space", () => HttpResponse.json({ ...valid, spaceId: "space:other" }, { status: 201 })],
    ["wrong name", () => HttpResponse.json({ ...valid, name: "other.bin" }, { status: 201 })],
    ["wrong kind", () => HttpResponse.json({ ...valid, kind: "directory" }, { status: 201 })],
    ["empty identity", () => HttpResponse.json({ ...valid, id: "  " }, { status: 201 })],
    ["invalid size", () => HttpResponse.json({ ...valid, sizeBytes: -1 }, { status: 201 })],
    ["invalid time", () => HttpResponse.json({ ...valid, modifiedAt: "2026" }, { status: 201 })],
    ["proxy error", () => HttpResponse.text("unavailable", { status: 503 })],
    ["server internal error", () => HttpResponse.json(apiError("internal_error"), { status: 500 })],
  ] as const)("does not announce a restore with %s", async (_, answer) => {
    const { sent, heard } = setup(answer);
    await expect(restoreCopy(ordinary, target)).rejects.toBeInstanceOf(RestoreUnconfirmed);
    expect(sent).toHaveLength(1);
    expect(heard).not.toHaveBeenCalled();
  });

  it("announces a valid file and whole snapshot with an omitted root parent", async () => {
    const root = { ...target, parentId: "", name: "Saved", kind: "directory" as const };
    const saved = folder(root.name, { modifiedAt: instant });
    const { sent, heard } = setup((request) => HttpResponse.json(request.entryId ? valid : saved, { status: 201 }));
    await expect(restoreCopy(ordinary, target)).resolves.toEqual(valid);
    await expect(restoreCopy({ snapshotId: snapshot.id }, root)).resolves.toEqual(saved);
    expect(heard.mock.calls).toEqual([[sharedSpace.id], [sharedSpace.id]]);
    expect(sent.map(({ body }) => body)).toEqual([
      { parentId: target.parentId, name: target.name },
      { parentId: "", name: root.name },
    ]);
  });
});

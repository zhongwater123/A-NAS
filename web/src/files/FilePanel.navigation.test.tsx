import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APIError } from "../api/client";
import { SharesProvider } from "../shares/SharesProvider";
import { deferred } from "../test/deferred";
import {
  entry,
  type FilesOptions,
  type FileWrite,
  filesHandlers,
  fileWrites,
  folder,
  ownSpace,
} from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { restoredAs, trashHandlers, trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import type { TransferLocation } from "../transfers/api";
import { transferStore } from "../transfers/store";
import { TrashPanel } from "../trash/TrashPanel";
import { announceRestored } from "./changes";
import { FilePanel } from "./FilePanel";
import * as fileAPI from "./mutationReceipts";

const space = { id: "space:shared", kind: "shared" as const, name: "Shared", createdAt: "2026-10-26T00:00:00Z" };
const file = entry("A.bin", { id: "file:a", spaceId: space.id, sizeBytes: 1, modifiedAt: "2026-10-26T00:00:00Z" });
const directory = folder("B", { id: "folder:b", spaceId: space.id, modifiedAt: "2026-10-26T00:00:00Z" });

// serve answers the file manager's reads, and the share provider's, which
// polls around every window: nothing is shared here.
function serve(options: FilesOptions) {
  server.use(...filesHandlers(options), ...sharesHandlers());
}

// fileWindow renders the file manager as the desktop does, inside the share provider.
function fileWindow(intent?: TransferLocation, onIntentHandled: (location: TransferLocation) => void = vi.fn()) {
  return (
    <SharesProvider userId="user:owner" active={false} onOpen={() => undefined}>
      <FilePanel
        userID="user:owner"
        intent={intent}
        onIntentHandled={onIntentHandled}
        onOpenTransfers={vi.fn()}
        onOpenPhotos={vi.fn()}
        onOpenMedia={vi.fn()}
        onOpenMusic={vi.fn()}
      />
    </SharesProvider>
  );
}

function renderFiles() {
  return render(fileWindow());
}

beforeEach(() => localStorage.clear());
afterEach(() => transferStore.reset());

it("uses the original folder after a delayed directory drop and never queues partial files", async () => {
  const next = folder("下一层", { id: "folder:next", spaceId: space.id, parentId: directory.id });
  const marker = entry("下一层的文件.txt", { spaceId: space.id, parentId: next.id });
  serve({ spaces: [space], entries: [directory, next, marker] });
  const queued = vi.spyOn(transferStore, "enqueue").mockReturnValue("drop-batch");
  const first = new File(["first"], "第一份.txt");
  const last = new File(["last"], "第二份.txt");
  let finish: (() => void) | undefined;
  const dropped = {
    isDirectory: true,
    name: "拖入的文件夹",
    createReader: () => {
      const pages = [
        [
          {
            isFile: true,
            name: first.name,
            file: (done: (file: File) => void) => done(first),
          },
          {
            isFile: true,
            name: last.name,
            file: (done: (file: File) => void) => {
              finish = () => done(last);
            },
          },
        ],
        [],
      ];
      return { readEntries: (done: (entries: unknown[]) => void) => done(pages.shift() ?? []) };
    },
  };
  const dataTransfer = {
    types: ["Files"],
    items: [{ kind: "file", webkitGetAsEntry: () => dropped }],
    files: [],
  };
  try {
    const user = userEvent.setup();
    renderFiles();
    await user.dblClick(await screen.findByRole("row", { name: /B.*文件夹/ }));
    const nextFolder = await screen.findByRole("row", { name: /下一层.*文件夹/ });
    fireEvent.drop(screen.getByRole("region", { name: "文件浏览器" }), { dataTransfer });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(queued).not.toHaveBeenCalled();

    await user.dblClick(nextFolder);
    await screen.findByRole("row", { name: /下一层的文件.txt/ });
    expect(queued).not.toHaveBeenCalled();
    await act(async () => finish?.());
    expect(queued).toHaveBeenCalledExactlyOnceWith(
      [
        { file: first, directories: ["拖入的文件夹"] },
        { file: last, directories: ["拖入的文件夹"] },
      ],
      expect.objectContaining({ spaceId: space.id, parentId: directory.id }),
    );
  } finally {
    finish?.();
    queued.mockRestore();
  }
});

describe("file listing recovery", () => {
  it("does not mistake a failed space read for no spaces and can retry in place", async () => {
    let available = false;
    let requests = 0;
    serve({ spaces: [space], entries: [file] });
    server.use(
      http.get("/api/v1/spaces", ({ response }) => {
        requests++;
        return available ? response(200).json({ items: [space] }) : HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    await screen.findByText("网络连接中断，请检查网络后重试");
    expect(screen.queryByText("还没有可用空间")).toBeNull();

    available = true;
    await user.click(screen.getByRole("button", { name: "重试读取空间" }));
    await screen.findByRole("row", { name: /A.bin/ });
    expect(requests).toBe(2);
    expect(screen.queryByRole("button", { name: "重试读取空间" })).toBeNull();
  });

  it("shows empty spaces only after the space read succeeds", async () => {
    const { promise: pending, resolve: finish } = deferred();
    serve({ spaces: [] });
    server.use(
      http.get("/api/v1/spaces", async ({ response }) => {
        await pending;
        return response(200).json({ items: [] });
      }),
    );
    renderFiles();
    try {
      expect(screen.queryByText("还没有可用空间")).toBeNull();
      expect(screen.getByText("正在读取空间…")).toBeTruthy();
    } finally {
      await act(async () => finish());
    }
    await screen.findByText("还没有可用空间");
  });

  it("retains the last successful listing when refreshing the same folder fails", async () => {
    let unavailable = false;
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) =>
        unavailable
          ? response(423).json(apiError("volume_unavailable", "data volume is offline"))
          : response(200).json({ items: [file] }),
      ),
    );
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /A.bin/ });
    unavailable = true;
    await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("row", { name: /A.bin/ })).toBeTruthy();

    unavailable = false;
    await user.click(screen.getByRole("button", { name: "重试读取目录" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await screen.findByRole("row", { name: /A.bin/ })).toBeTruthy();
  });

  it("retries the current folder without claiming it is empty or rediscovering spaces", async () => {
    const child = entry("B.bin", { ...file, id: "file:b", parentId: directory.id, name: "B.bin" });
    let available = false;
    let spaceReads = 0;
    const paths: string[] = [];
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces", ({ response }) => {
        spaceReads++;
        return response(200).json({ items: [space] });
      }),
      http.get("/api/v1/spaces/{spaceId}/entries", ({ request, response }) => {
        const parent = new URL(request.url).searchParams.get("parentId") ?? "";
        paths.push(parent);
        if (!parent) return response(200).json({ items: [directory] });
        return available
          ? response(200).json({ items: [child] })
          : response(423).json(apiError("volume_unavailable", "data volume is offline"));
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    await user.dblClick(await screen.findByRole("row", { name: /B.*文件夹/ }));
    await screen.findByText("数据卷当前不可用，请检查存储状态后重试");
    expect(screen.queryByText("这个文件夹是空的")).toBeNull();

    available = true;
    await user.click(screen.getByRole("button", { name: "重试读取目录" }));
    await screen.findByRole("row", { name: /B.bin/ });
    expect(paths).toEqual(["", directory.id, directory.id]);
    expect(spaceReads).toBe(1);
    expect(screen.queryByRole("button", { name: "重试读取目录" })).toBeNull();
  });
});

// The two windows stay mounted. As on the desktop, a launch has its own
// object identity and the acknowledgement only clears that same request.
function RestoreWindows({ onHandled }: { onHandled: (location: TransferLocation) => void }) {
  const [intent, setIntent] = useState<TransferLocation>();
  return (
    <>
      {fileWindow(intent, (handled) => {
        onHandled(handled);
        setIntent((current) => (current === handled ? undefined : current));
      })}
      <TrashPanel
        workspace={false}
        userId="user:owner"
        onShowInFiles={(location) => setIntent({ ...location })}
        onOpenWorkspace={vi.fn()}
      />
    </>
  );
}

describe("explicit file locations", () => {
  it("dismisses a pending deletion on a new location request", async () => {
    serve({ spaces: [space], entries: [file, directory] });
    const user = userEvent.setup();
    const view = renderFiles();
    await user.click(await screen.findByRole("row", { name: /A.bin/ }));
    await user.keyboard("{Delete}");
    await screen.findByRole("alertdialog", { name: "移到回收站？" });
    view.rerender(
      fileWindow({ spaceId: space.id, spaceKind: space.kind, folders: [{ id: directory.id, name: directory.name }] }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it.each(["directory", "space"] as const)(
    "dismisses an old preview on a location request to a different %s",
    async (kind) => {
      const archive = { ...space, id: "space:archive", name: "Archive" };
      const targetSpace = kind === "space" ? archive : space;
      const parentId = kind === "directory" ? directory.id : "";
      const target: TransferLocation = {
        spaceId: targetSpace.id,
        spaceKind: targetSpace.kind,
        folders: parentId ? [{ id: directory.id, name: directory.name }] : [],
      };
      const origin: TransferLocation = { spaceId: space.id, spaceKind: space.kind, folders: [] };
      const image = entry("before.jpg", { id: "file:image", spaceId: space.id });
      const pdf = entry("target.pdf", { id: "file:pdf", spaceId: targetSpace.id, parentId });
      const reads: [string, string][] = [];
      const handled = vi.fn();
      serve({
        spaces: [space, archive],
        entries: [image, directory, pdf],
        onList: (id, parent) => reads.push([id, parent]),
      });
      const user = userEvent.setup();
      const view = render(fileWindow(undefined, handled), { reactStrictMode: true });

      await user.dblClick(await screen.findByRole("row", { name: /before\.jpg/ }));
      expect(await screen.findByRole("dialog", { name: "预览 before.jpg" })).toHaveFocus();
      view.rerender(fileWindow(target, handled));
      await screen.findByRole("row", { name: /target\.pdf/ });
      expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
      expect(screen.getByRole("table", { name: "文件列表" }).parentElement).toHaveFocus();
      view.rerender(fileWindow(undefined, handled));

      if (kind === "directory") {
        // Return without opening anything at the destination: opening a new
        // preview would overwrite its old ID and hide a resurrection.
        view.rerender(fileWindow(origin, handled));
        await screen.findByRole("row", { name: /before\.jpg/ });
        expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
        expect(handled.mock.calls).toEqual([[target], [origin]]);
        expect(reads).toEqual([
          [space.id, ""],
          [space.id, parentId],
          [space.id, ""],
        ]);
      } else {
        const targetRow = screen.getByRole("row", { name: /target\.pdf/ });
        await user.click(targetRow);
        await user.keyboard("{Enter}");
        const viewer = await screen.findByRole("dialog", { name: "预览 target.pdf" });
        expect(viewer).toHaveFocus();
        await user.keyboard("{Escape}");
        expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
        // Within this folder the row that opened the viewer is still a valid focus target.
        expect(targetRow).toHaveFocus();
        expect(handled.mock.calls).toEqual([[target]]);
        expect(reads).toEqual([
          [space.id, ""],
          [targetSpace.id, parentId],
        ]);
      }
    },
  );

  it("does not take focus already moved to the window requesting a different location", async () => {
    const image = entry("before.jpg", { id: "file:image", spaceId: space.id });
    const target: TransferLocation = {
      spaceId: space.id,
      spaceKind: space.kind,
      folders: [{ id: directory.id, name: directory.name }],
    };
    const handled = vi.fn();
    function TransferWindows() {
      const [intent, setIntent] = useState<TransferLocation>();
      return (
        <>
          {fileWindow(intent, (taken) => {
            handled(taken);
            setIntent((current) => (current === taken ? undefined : current));
          })}
          <button type="button" onClick={() => setIntent({ ...target })}>
            下载自 B
          </button>
        </>
      );
    }
    serve({ spaces: [space], entries: [image, directory] });
    const user = userEvent.setup();
    render(<TransferWindows />, { reactStrictMode: true });

    await user.dblClick(await screen.findByRole("row", { name: /before\.jpg/ }));
    expect(await screen.findByRole("dialog", { name: "预览 before.jpg" })).toHaveFocus();
    const request = screen.getByRole("button", { name: "下载自 B" });
    await user.click(request);
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(target));
    expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    expect(request).toHaveFocus();
  });

  it.each([true, false])("keeps the preview selection on a same-folder refresh (offline: %s)", async (offline) => {
    const image = entry("before.jpg", { id: "file:image", spaceId: space.id });
    const target: TransferLocation = { spaceId: space.id, spaceKind: space.kind, folders: [] };
    const handled = vi.fn();
    const reads: string[] = [];
    let fail = false;
    const { promise: blocked, resolve: release } = deferred();
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
        reads.push(query.get("parentId") ?? "");
        if (!fail) return response(200).json({ items: [image] });
        await blocked;
        if (!offline) return response(200).json({ items: [image] });
        return response(423).json(apiError("volume_unavailable", "data volume is offline"));
      }),
    );
    const user = userEvent.setup();
    const view = render(fileWindow(undefined, handled), { reactStrictMode: true });
    try {
      await user.dblClick(await screen.findByRole("row", { name: /before\.jpg/ }));
      const preview = await screen.findByRole("dialog", { name: "预览 before.jpg" });
      fail = true;
      view.rerender(fileWindow(target, handled));
      await waitFor(() => expect(reads).toEqual(["", ""]));
      expect(screen.getByRole("dialog", { name: "预览 before.jpg" })).toBe(preview);
      view.rerender(fileWindow(undefined, handled));
      await act(async () => release());
      if (offline) await screen.findByText("数据卷当前不可用，请检查存储状态后重试");
      expect(screen.getByRole("dialog", { name: "预览 before.jpg" })).toBe(preview);
      expect(handled).toHaveBeenCalledExactlyOnceWith(target);
      expect(reads).toEqual(["", ""]);

      await user.keyboard("{Escape}");
      expect(screen.getByRole("row", { name: /before.jpg/ })).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
      expect(screen.getByRole("table", { name: "文件列表" }).parentElement).toHaveFocus();
    } finally {
      release();
    }
  });

  it.each(["missing", "renamed", "focus elsewhere"] as const)(
    "retires a preview after a successful same-folder read when it is %s",
    async (change) => {
      const image = entry("before.jpg", { id: "file:image", spaceId: space.id });
      const target: TransferLocation = { spaceId: space.id, spaceKind: space.kind, folders: [] };
      const handled = vi.fn();
      let listed = [file, image];
      serve({ spaces: [space] });
      server.use(http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) => response(200).json({ items: listed })));
      const windows = (intent?: TransferLocation) => (
        <>
          {fileWindow(intent, handled)}
          <button type="button">另一个窗口</button>
        </>
      );
      const user = userEvent.setup();
      const view = render(windows(), { reactStrictMode: true });
      await user.dblClick(await screen.findByRole("row", { name: /before\.jpg/ }));
      expect(await screen.findByRole("dialog", { name: "预览 before.jpg" })).toHaveFocus();
      const other = screen.getByRole("button", { name: "另一个窗口" });
      const list = screen.getByRole("table", { name: "文件列表" }).parentElement!;
      const elsewhere = change === "focus elsewhere";
      if (elsewhere) await user.click(other);

      listed = change === "renamed" ? [file, { ...image, name: "renamed.bin" }] : [file];
      view.rerender(windows(target));
      await waitFor(() => {
        expect(screen.queryByRole("row", { name: /before\.jpg/ })).toBeNull();
        expect(screen.getByRole("table", { name: "文件列表" }).getAttribute("aria-busy")).toBe("false");
        expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
        expect(elsewhere ? other : list).toHaveFocus();
      });
      expect(handled).toHaveBeenCalledExactlyOnceWith(target);
      if (!elsewhere) {
        await user.keyboard("{Control>}a{/Control}");
        expect(screen.getByRole("row", { name: /A\.bin/ }).getAttribute("aria-selected")).toBe("true");
      }

      // A later listing can contain the same ID again without reopening it.
      view.rerender(windows());
      listed = [file, image];
      view.rerender(windows({ ...target }));
      await screen.findByRole("row", { name: /before\.jpg/ });
      expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
    },
  );

  it.each(["root", "child"] as const)("refreshes the already open %s after each restore is shown", async (target) => {
    const inFolder = target === "child";
    const parentId = inFolder ? directory.id : "";
    const child = entry("B.bin", { id: "file:b", parentId });
    const entries = [file, directory, ...(inFolder ? [child] : [])];
    let discarded = ["恢复甲.bin", "恢复乙.bin"].map((name) =>
      trashItem(name, { originalPath: inFolder ? directory.name : "" }),
    );
    const paths: string[] = [];
    const handled: TransferLocation[] = [];
    serve({ spaces: [space], entries, onList: (_, parent) => paths.push(parent) });
    const trash = trashHandlers(
      () => discarded,
      (id, { name }) => {
        const item = discarded.find((candidate) => candidate.id === id)!;
        discarded = discarded.filter((candidate) => candidate.id !== id);
        const restored = restoredAs(item, name, { parentId: parentId || undefined });
        entries.push(restored);
        return restored;
      },
    );
    server.use(...trash.handlers);
    const user = userEvent.setup();
    render(<RestoreWindows onHandled={(location) => handled.push(location)} />, { reactStrictMode: true });
    await screen.findByRole("row", { name: /A.bin/ });
    if (inFolder) {
      await user.dblClick(screen.getByRole("row", { name: /B.*文件夹/ }));
      await screen.findByRole("row", { name: /B.bin/ });
    }
    const normalReads = inFolder ? ["", parentId] : [""];
    expect(paths).toEqual(normalReads);
    const search = screen.getByLabelText("搜索当前目录");
    await user.type(search, "not-a-file");
    await user.clear(search);
    expect(paths).toEqual(normalReads);

    for (const [index, name] of ["恢复甲.bin", "恢复乙.bin"].entries()) {
      await user.click(await screen.findByRole("button", { name: "恢复 " + name }));
      const notice = await screen.findByText((text) => text.startsWith(`已恢复“${name}”到`));
      // The open folder reads itself again soon after a restore. Let that be
      // over, so that the reads below are only those of 打开恢复目录.
      expect(await screen.findByRole("row", { name: new RegExp(name) })).toBeTruthy();
      const before = paths.length;
      await user.click(
        within(notice.closest<HTMLElement>("[role=status]")!).getByRole("button", { name: "打开恢复目录" }),
      );
      // A non-root Show verifies the directory ID and then the restored
      // entry there; only the last read is the FilePanel listing.
      const expected = inFolder ? ["", parentId, parentId] : [parentId];
      await waitFor(() => expect(paths.slice(before)).toEqual(expected));
      expect(await screen.findByRole("row", { name: new RegExp(name) })).toBeTruthy();
      expect(handled).toHaveLength(index + 1);
      expect(paths.slice(before)).toEqual(expected);
    }
    expect(trash.restores).toHaveLength(2);
    expect(handled[0]).toEqual(handled[1]);
    expect(handled[0]).not.toBe(handled[1]);
  });

  it("reads only the new destination, and cancels an older read when it is shown again", async () => {
    const archive = { ...space, id: "space:archive", name: "Archive" };
    const target: TransferLocation = {
      spaceId: archive.id,
      spaceKind: archive.kind,
      folders: [{ id: directory.id, name: directory.name }],
    };
    const reads: [string, string][] = [];
    const handled = vi.fn();
    const listed = (name: string) => entry(name, { spaceId: archive.id, parentId: directory.id });
    let responseName = "原目录.bin";
    let pauseOldRead = false;
    let oldSignal: AbortSignal | undefined;
    const { promise: blocked, resolve: releaseOld } = deferred();
    serve({ spaces: [space, archive] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ params, query, request, response }) => {
        reads.push([params.spaceId, query.get("parentId") ?? ""]);
        if (params.spaceId === space.id) return response(200).json({ items: [file] });
        if (pauseOldRead) {
          pauseOldRead = false;
          oldSignal = request.signal;
          await blocked;
          return response(200).json({ items: [listed("迟到的旧结果.bin")] });
        }
        return response(200).json({ items: [listed(responseName)] });
      }),
    );
    const user = userEvent.setup();
    const view = render(fileWindow(undefined, handled), { reactStrictMode: true });
    try {
      await screen.findByRole("row", { name: /A.bin/ });
      view.rerender(fileWindow(target, handled));
      await screen.findByRole("row", { name: /原目录.bin/ });
      await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(target));
      const destination = [archive.id, directory.id];
      expect(reads).toEqual([[space.id, ""], destination]);
      view.rerender(fileWindow(undefined, handled));
      expect(reads).toEqual([[space.id, ""], destination]);

      pauseOldRead = true;
      await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
      await waitFor(() => expect(oldSignal?.aborted).toBe(false));
      responseName = "新的目录内容.bin";
      const reopened = { ...target };
      view.rerender(fileWindow(reopened, handled));
      await waitFor(() => expect(reads).toEqual([[space.id, ""], destination, destination, destination]));
      expect(await screen.findByRole("row", { name: /新的目录内容.bin/ })).toBeTruthy();
      expect(handled.mock.calls).toEqual([[target], [reopened]]);
      expect(oldSignal?.aborted).toBe(true);
      view.rerender(fileWindow(undefined, handled));
      await act(async () => releaseOld());
      expect(screen.queryByRole("row", { name: /迟到的旧结果.bin/ })).toBeNull();
      expect(screen.getByRole("row", { name: /新的目录内容.bin/ })).toBeTruthy();
      expect(reads).toEqual([[space.id, ""], destination, destination, destination]);
    } finally {
      releaseOld();
    }
  });
});

describe("file confirmations across a directory refresh", () => {
  const peer = entry("B.bin");
  const extra = entry("C.bin");
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: "刷新文件列表" }));

  async function open(action: "rename" | "trash") {
    // Receipts must match their sources since #1261.
    const writes = fileWrites([file, peer, extra]);
    const reads = vi.fn();
    const entries = [file, peer];
    serve({ spaces: [space], entries, onList: reads });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    const view = renderFiles();
    await user.click(await screen.findByRole("row", { name: /A\.bin/ }));
    if (action === "rename") {
      await user.keyboard("{F2}draft");
      expect(screen.getByLabelText("新名称")).toHaveValue("draft.bin");
    } else {
      await user.keyboard("{Control>}a{/Control}{Delete}");
      expect(screen.getByRole("alertdialog")).toHaveTextContent("2 个项目");
    }
    return { user, view, entries, writes, reads };
  }

  it.each([
    { action: "rename", change: "missing", replacement: [] },
    { action: "rename", change: "renamed", replacement: [{ ...file, name: "new.bin" }] },
    { action: "rename", change: "replaced", replacement: [entry(file.name)] },
    { action: "trash", change: "missing", replacement: [] },
    { action: "trash", change: "renamed", replacement: [{ ...file, name: "new.bin" }] },
    { action: "trash", change: "changed kind", replacement: [folder(file.name, { id: file.id })] },
  ] as const)("retires the full $action selection after one target is $change", async ({ action, replacement }) => {
    const { user, entries, writes, reads } = await open(action);
    entries.splice(0, 1, ...replacement, extra);
    refresh();
    await screen.findByRole("row", { name: /C\.bin/ });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByLabelText("新名称")).toBeNull();
    expect(screen.getByRole("row", { name: /B\.bin/ })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("alert")).toHaveTextContent("请核对列表后重新选择");
    await waitFor(() => expect(screen.getByRole("table", { name: "文件列表" }).parentElement).toHaveFocus());
    await user.keyboard("{Enter}{Delete}");

    // Even a later read of exactly the original rows cannot reopen the dialog.
    entries.splice(0, entries.length, file, peer);
    refresh();
    expect(await screen.findByRole("row", { name: /A\.bin/ })).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByRole("row", { name: /C\.bin/ })).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByLabelText("新名称")).toBeNull();
    expect(reads).toHaveBeenCalledTimes(3);
    expect(writes.moves).toEqual([]);
    expect(writes.trashed).toEqual([]);
    await user.click(screen.getByRole("row", { name: /B\.bin/ }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["rename", "trash"] as const)(
    "retains %s through a delayed failure and unrelated refresh",
    async (action) => {
      const { user, entries, writes, reads } = await open(action);
      const pending = action === "rename" ? screen.getByLabelText("新名称") : screen.getByRole("alertdialog");
      const { promise: held, resolve: release } = deferred();
      const called = vi.fn();
      server.use(
        http.get("/api/v1/spaces/{spaceId}/entries", async ({ response }) => {
          if (called.mock.calls.length) return;
          called();
          await held;
          return response(423).json(apiError("volume_unavailable"));
        }),
      );
      try {
        // The file manager refreshes behind an open dialog after a restore.
        act(() => announceRestored(space.id));
        await waitFor(() => expect(called).toHaveBeenCalledOnce());
        expect(pending).toBeInTheDocument();
      } finally {
        await act(async () => release());
      }
      await screen.findByText(/数据卷当前不可用/);
      expect(pending).toBeInTheDocument();

      entries.splice(0, 1, { ...file, parentId: "", sizeBytes: 4 }, extra);
      fireEvent.click(screen.getByRole("button", { name: "重试读取目录" }));
      await screen.findByRole("row", { name: /C\.bin/ });
      expect(pending).toBeInTheDocument();
      expect(reads).toHaveBeenCalledTimes(2);
      if (action === "rename") {
        expect(pending).toHaveValue("draft.bin");
        await user.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() => expect(writes.moves).toEqual([{ fileId: file.id, parentId: "", name: "draft.bin" }]));
      } else {
        await user.click(within(pending).getByRole("button", { name: "移到回收站" }));
        await waitFor(() => expect(writes.trashed).toEqual([file.id, peer.id]));
      }
    },
  );

  const denialNotice = "目录读取成功前，不能重命名或移到回收站。";

  it.each([
    ["rename", 403, "forbidden"],
    ["rename", 404, "not_found"],
    ["trash", 403, "forbidden"],
    ["trash", 404, "not_found"],
  ] as const)("disarms an open %s on a directory %s until a successful read", async (action, status, code) => {
    const reads = vi.fn();
    let next: "ok" | "denied" | "temporary" | "retry" = "ok";
    const { promise: held, resolve: release } = deferred();
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ response }) => {
        reads(next);
        if (next === "denied") return response(status).json(apiError(code));
        if (next === "retry") await held;
        if (next !== "ok") return HttpResponse.json(apiError("request_failed"), { status: 503 });
        return response(200).json({ items: [file, peer] });
      }),
    );
    const user = userEvent.setup();
    renderFiles();

    const row = () => screen.getByRole("row", { name: /A\.bin/ });
    const rename = () => screen.getByRole("button", { name: "重命名" });
    const trash = () => screen.getByRole("button", { name: "删除" });
    const absent = () => {
      expect(screen.queryByLabelText("新名称")).not.toBeInTheDocument();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    };
    const expectPending = () => {
      if (action === "rename") expect(screen.getByLabelText("新名称")).toBeInTheDocument();
      else expect(screen.getByRole("alertdialog", { name: "移到回收站？" })).toBeInTheDocument();
    };
    const open = async () => {
      await user.click(row());
      await user.click(action === "rename" ? rename() : trash());
      expectPending();
    };
    try {
      await screen.findByRole("row", { name: /A\.bin/ });
      await open();
      next = "temporary";
      act(() => announceRestored(space.id));
      await screen.findByText("请求失败，请稍后重试");
      expectPending();
      expect(screen.queryByText(denialNotice)).not.toBeInTheDocument();

      next = "denied";
      act(() => announceRestored(space.id));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(denialNotice));
      absent();
      expect(row()).toHaveAttribute("aria-selected", "false");
      expect(reads.mock.calls.flat()).toEqual(["ok", "temporary", "denied"]);

      // Selecting the retained row, right-clicking it, or using normal
      // opening shortcuts cannot bring back either confirmation.
      await user.click(row());
      expect(rename()).toBeDisabled();
      expect(trash()).toBeDisabled();
      await user.keyboard("{F2}{Delete}");
      absent();
      fireEvent.contextMenu(row());
      const menu = within(screen.getByRole("menu", { name: "文件操作" }));
      // #1284's Radix menu marks unavailable items with aria-disabled.
      expect(menu.getByRole("menuitem", { name: "重命名" })).toHaveAttribute("aria-disabled", "true");
      expect(menu.getByRole("menuitem", { name: "移到回收站" })).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Escape}");

      next = "retry";
      await user.click(screen.getByRole("button", { name: "重试读取目录" }));
      await waitFor(() => expect(reads.mock.calls.flat()).toEqual(["ok", "temporary", "denied", "retry"]));
      expect(screen.getByRole("alert")).toHaveTextContent(denialNotice);
      expect(rename()).toBeDisabled();
      expect(trash()).toBeDisabled();
      await act(async () => release());
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/请求失败/));
      expect(screen.getByRole("alert")).toHaveTextContent(denialNotice);
      expect(row()).toBeInTheDocument();
      expect(rename()).toBeDisabled();
      expect(trash()).toBeDisabled();

      next = "ok";
      await user.click(screen.getByRole("button", { name: "重试读取目录" }));
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      absent();
      await open();
      expect(reads.mock.calls.flat()).toEqual(["ok", "temporary", "denied", "retry", "ok"]);
    } finally {
      release();
    }
  });

  it("retires a denied folder visit without carrying a late rejection upon return", async () => {
    const child = entry("Child.bin", { parentId: directory.id });
    const reads: string[] = [];
    let childReads = 0;
    let original: AbortSignal | undefined;
    const { promise: held, resolve: release } = deferred();
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response, request }) => {
        const parent = query.get("parentId") ?? "";
        reads.push(parent);
        if (!parent) return response(200).json({ items: [file, directory] });
        childReads++;
        if (childReads === 2) return response(403).json(apiError("forbidden"));
        if (childReads === 3) {
          original = request.signal;
          await held;
          return response(404).json(apiError("not_found"));
        }
        return response(200).json({ items: [child] });
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    const enter = async () => {
      await user.dblClick(await screen.findByRole("row", { name: /B.*文件夹/ }));
      return screen.findByRole("row", { name: /Child\.bin/ });
    };
    try {
      await enter();
      await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(denialNotice);
      await user.click(screen.getByRole("button", { name: "重试读取目录" }));
      await waitFor(() => expect(original?.aborted).toBe(false));

      await user.click(within(screen.getByRole("navigation", { name: "当前路径" })).getAllByRole("button")[0]);
      await user.click(await screen.findByRole("row", { name: /A\.bin/ }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "重命名" })).toBeEnabled();
      expect(original?.aborted).toBe(true);
      await user.click(await enter());
      await user.keyboard("{F2}");
      expect(screen.getByLabelText("新名称")).toHaveValue(child.name);

      await act(async () => release());
      expect(screen.getByLabelText("新名称")).toHaveValue(child.name);
      expect(screen.queryByText(denialNotice)).not.toBeInTheDocument();
      expect(reads).toEqual(["", directory.id, directory.id, directory.id, "", directory.id]);
    } finally {
      release();
    }
  });

  it("keeps the receipt explanation when a submitted rename settles after a denied read", async () => {
    let denied = false;
    let rejectRename!: (error: unknown) => void;
    const pending = new Promise<never>((_, reject) => (rejectRename = reject));
    // This promise replaces the entire write before transport, so only the
    // normal directory reads reach the typed client in this test.
    const rename = vi.spyOn(fileAPI, "moveFile").mockReturnValue(pending);
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) =>
        denied ? response(403).json(apiError("forbidden")) : response(200).json({ items: [file] }),
      ),
    );
    const user = userEvent.setup();
    try {
      renderFiles();
      await user.click(await screen.findByRole("row", { name: /A\.bin/ }));
      await user.keyboard("{F2}draft");
      const draft = screen.getByLabelText("新名称");
      await user.click(screen.getByRole("button", { name: "保存" }));
      expect(rename).toHaveBeenCalledOnce();

      denied = true;
      act(() => announceRestored(space.id));
      await screen.findByText(/目录读取成功前/);
      expect(draft).toBeInTheDocument();
      expect(draft).toHaveAttribute("readonly");
      await act(async () => rejectRename(new APIError(409, "name_conflict")));
      const explanation = await screen.findByText(/“A\.bin”的重命名未确认/);
      expect(explanation).toHaveTextContent(/同名|已存在/);
      expect(draft).not.toBeInTheDocument();
      expect(rename).toHaveBeenCalledExactlyOnceWith(file, "", "draft.bin");
    } finally {
      rename.mockRestore();
    }
  });

  async function filterSelection() {
    const entries = [file, peer, extra];
    const writes = fileWrites();
    serve({ spaces: [space], entries });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /A\.bin/ }));
    await user.keyboard("{Control>}a{/Control}");
    await user.type(screen.getByRole("searchbox"), "A.bin");
    return { user, entries, writes };
  }

  it.each(["重命名", "删除"])("does not hand the %s shortcut to a newly visible row", async (name) => {
    const { user, entries, writes } = await filterSelection();
    await user.click(screen.getByRole("button", { name }));
    if (name === "重命名") expect(screen.getByLabelText("新名称")).toHaveValue(file.name);
    else expect(screen.getByRole("alertdialog")).toHaveTextContent(file.name);

    // A is gone; B now matches the search. C remains hidden throughout.
    entries.splice(0, 2, { ...peer, name: "A.bin (2)" });
    refresh();
    expect(await screen.findByRole("row", { name: /A\.bin \(2\)/ })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("alert")).toHaveTextContent("请核对列表后重新选择");
    await waitFor(() => expect(screen.getByRole("table", { name: "文件列表" }).parentElement).toHaveFocus());
    await user.keyboard("{Enter}{Delete}");
    expect(screen.queryByLabelText("新名称")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.clear(screen.getByRole("searchbox"));
    expect(screen.getByRole("row", { name: /C\.bin/ })).toHaveAttribute("aria-selected", "true");
    expect(writes.moves).toEqual([]);
    expect(writes.trashed).toEqual([]);
  });

  it("checks only the targets of the filtered confirmation, not the hidden selection", async () => {
    const { user, entries, writes } = await filterSelection();
    await user.click(screen.getByRole("button", { name: "删除" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("A.bin");
    entries.splice(1, 1);
    refresh();
    await screen.findByText("已筛选 1/2 项");
    await user.click(within(dialog).getByRole("button", { name: "移到回收站" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes.trashed).toEqual([file.id]);
  });

  it("does not restore a pending rename when returning to its folder", async () => {
    const { entries, view, writes } = await open("rename");
    entries.push(directory, entry("inside.bin", { parentId: directory.id }));
    view.rerender(fileWindow({ spaceId: space.id, spaceKind: space.kind, folders: [directory] }));
    await screen.findByRole("row", { name: /inside\.bin/ });
    expect(screen.queryByLabelText("新名称")).toBeNull();
    view.rerender(fileWindow({ spaceId: space.id, spaceKind: space.kind, folders: [] }));
    await screen.findByRole("row", { name: /A\.bin/ });
    expect(screen.queryByLabelText("新名称")).toBeNull();
    expect(writes.moves).toEqual([]);
  });
});

describe("file operations across navigation", () => {
  it("cancels folder reads when leaving a folder or closing the window", async () => {
    const { promise: pending, resolve: release } = deferred();
    const reads: AbortSignal[] = [];
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, request, response }) => {
        if (query.get("parentId") !== directory.id) return response(200).json({ items: [directory] });
        reads.push(request.signal);
        await pending;
        return response(200).json({ items: [file] });
      }),
    );
    const user = userEvent.setup();
    const view = renderFiles();
    try {
      await user.dblClick(await screen.findByRole("row", { name: /B.*文件夹/ }));
      await waitFor(() => expect(reads).toHaveLength(1));
      expect(reads[0].aborted).toBe(false);
      const path = screen.getByRole("navigation", { name: "当前路径" });
      await user.click(within(path).getAllByRole("button")[0]);
      expect(reads[0].aborted).toBe(true);
      await user.dblClick(await screen.findByRole("row", { name: /B.*文件夹/ }));
      await waitFor(() => expect(reads).toHaveLength(2));
      expect(reads[1].aborted).toBe(false);
      view.unmount();
      expect(reads[1].aborted).toBe(true);
    } finally {
      release();
    }
  });

  function delayedPaste(mode: "copy" | "move", lostReply = false) {
    const keep = entry("Keep.bin", { ...file, id: "file:keep", name: "Keep.bin" });
    const nested = entry("B.bin", { id: "file:b", parentId: directory.id });
    const personal = entry("Personal.bin", { id: "file:personal", spaceId: ownSpace.id });
    const entries = [file, directory, keep, nested, personal];
    const listed: [string, string][] = [];
    const writes: FileWrite[] = [];
    const { promise: responsePending, resolve: release } = deferred();
    serve({ spaces: [space, ownSpace], entries, onList: (spaceID, parentID) => listed.push([spaceID, parentID]) });
    const place = async (write: FileWrite) => {
      writes.push(write);
      await responsePending;
      if (mode === "move")
        entries.splice(
          entries.findIndex((item) => item.id === write.fileId),
          1,
        );
      const placed = entry(write.name, {
        ...file,
        id: mode === "copy" ? "copy:a" : file.id,
        name: write.name,
        spaceId: write.spaceId || space.id,
        parentId: write.parentId || undefined,
      });
      entries.push(placed);
      return placed;
    };
    if (mode === "copy") {
      server.use(
        http.post("/api/v1/files/{fileId}/copies", async ({ params, request, response }) => {
          const placed = await place({ fileId: params.fileId, ...(await request.json()) });
          return lostReply ? response.untyped(HttpResponse.error()) : response(201).json(placed);
        }),
      );
    } else {
      server.use(
        http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) =>
          response(200).json(await place({ fileId: params.fileId, ...(await request.json()) })),
        ),
      );
    }
    const user = userEvent.setup();
    const row = (name: RegExp) => screen.findByRole("row", { name });
    const button = (name: string) => screen.getByRole("button", { name });
    const openFolder = async () => {
      await user.dblClick(await row(/B.*文件夹/));
      await row(/B\.bin/);
    };
    async function start(inFolder: boolean) {
      await user.click(await row(/A\.bin/));
      await user.click(button(mode === "move" ? "剪切" : "复制"));
      if (inFolder) await openFolder();
      await user.click(button("粘贴"));
      await waitFor(() => expect(writes).toHaveLength(1));
    }
    async function finish() {
      await act(async () => release());
      await waitFor(() => expect(screen.queryByText(/正在(复制|移动)/)).toBeNull());
    }
    renderFiles();
    return { user, row, button, listed, writes, openFolder, start, finish, release };
  }

  it.each([false, true])(
    "keeps a newer selection without rereading an unrelated folder (other space: %s)",
    async (otherSpace) => {
      const { user, row, listed, writes, openFolder, start, finish, release } = delayedPaste("copy");
      try {
        await start(false);
        const target = otherSpace ? /Personal\.bin/ : /B\.bin/;
        if (otherSpace) {
          await user.click(
            within(screen.getByRole("complementary", { name: "目录树" })).getByRole("button", { name: /个人空间/ }),
          );
        } else await openFolder();
        await user.click(await row(target));
        await finish();
        const current = otherSpace ? [ownSpace.id, ""] : [space.id, directory.id];
        expect(listed).toEqual([[space.id, ""], current]);
        expect(await row(target)).toHaveAttribute("aria-selected", "true");
        expect(screen.queryByRole("row", { name: /A - 副本\.bin/ })).toBeNull();
        expect(writes).toEqual([{ fileId: file.id, spaceId: space.id, parentId: "", name: "A - 副本.bin" }]);
      } finally {
        release();
      }
    },
  );

  it("shows a confirmed copy while staying in its destination", async () => {
    const { row, listed, writes, start, finish, release } = delayedPaste("copy");
    try {
      await start(false);
      await finish();
      await row(/A - 副本\.bin/);
      expect(listed).toEqual([
        [space.id, ""],
        [space.id, ""],
      ]);
      expect(writes).toHaveLength(1);
    } finally {
      release();
    }
  });

  it("refreshes a returned copy destination without clearing the new selection", async () => {
    const { user, row, button, listed, writes, openFolder, start, finish, release } = delayedPaste("copy");
    try {
      await start(false);
      await openFolder();
      await user.click(button("向上一级"));
      await user.click(await row(/Keep\.bin/));
      await finish();
      await row(/A - 副本\.bin/);
      expect(await row(/Keep\.bin/)).toHaveAttribute("aria-selected", "true");
      expect(listed).toEqual([
        [space.id, ""],
        [space.id, directory.id],
        [space.id, ""],
        [space.id, ""],
      ]);
      expect(writes).toHaveLength(1);
    } finally {
      release();
    }
  });

  it.each(["copy", "move"] as const)(
    "refreshes the visible parent or move source without clearing its selection (%s)",
    async (mode) => {
      const { user, row, button, listed, writes, start, finish, release } = delayedPaste(mode);
      try {
        await start(true);
        await user.click(button("向上一级"));
        await user.click(await row(/Keep\.bin/));
        await finish();
        await waitFor(() =>
          expect(listed).toEqual([
            [space.id, ""],
            [space.id, directory.id],
            [space.id, ""],
            [space.id, ""],
          ]),
        );
        expect(await row(/Keep\.bin/)).toHaveAttribute("aria-selected", "true");
        if (mode === "move") {
          await waitFor(() => expect(screen.queryByRole("row", { name: /A\.bin/ })).toBeNull());
        }
        expect(writes).toEqual([{ fileId: file.id, spaceId: space.id, parentId: directory.id, name: file.name }]);
      } finally {
        release();
      }
    },
  );

  it("leaves an uncertain copy in the original destination without rereading or automatically replaying it", async () => {
    const { user, row, button, listed, writes, openFolder, start, finish, release } = delayedPaste("copy", true);
    try {
      await start(false);
      await openFolder();
      await user.click(await row(/B\.bin/));
      await finish();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await row(/B\.bin/)).toHaveAttribute("aria-selected", "true");
      expect(listed).toEqual([
        [space.id, ""],
        [space.id, directory.id],
      ]);
      await user.click(button("向上一级"));
      await row(/A - 副本\.bin/);
      expect(screen.getByRole("alert")).toHaveTextContent("网络连接中断");
      expect(button("粘贴")).toBeDisabled();
      expect(writes).toHaveLength(1);
    } finally {
      release();
    }
  });

  function delayedDirectory(lostReply = false) {
    const nested = entry("inside.txt", { id: "file:inside", spaceId: space.id, parentId: directory.id });
    const entries = [file, directory, nested];
    const listed: [string, string][] = [];
    const writes: Array<{ spaceId: string; parentId?: string; name: string }> = [];
    const newName = "新建的目录";
    const { promise: responsePending, resolve: release } = deferred();
    serve({ spaces: [space], entries, onList: (spaceID, parentID) => listed.push([spaceID, parentID]) });
    server.use(
      http.post("/api/v1/spaces/{spaceId}/directories", async ({ params, request, response }) => {
        const body = await request.json();
        writes.push({ spaceId: params.spaceId, ...body });
        await responsePending;
        const created = folder(body.name, {
          id: "folder:created",
          spaceId: params.spaceId,
          parentId: body.parentId || undefined,
        });
        entries.push(created);
        if (body.parentId === directory.id) {
          entries[1] = { ...directory, modifiedAt: "2026-11-13T00:00:00Z" };
        }
        return lostReply ? response.untyped(HttpResponse.error()) : response(201).json(created);
      }),
    );
    const user = userEvent.setup();
    const button = (name: string) => screen.getByRole("button", { name });
    const row = (name: RegExp) => screen.findByRole("row", { name });
    const openFolder = async () => {
      await user.dblClick(await row(/B.*文件夹/));
      await row(/inside\.txt/);
    };
    async function start() {
      await user.click(button("新建"));
      await user.type(screen.getByRole("textbox", { name: "新文件夹名称" }), newName);
      await user.click(button("创建"));
      await waitFor(() => expect(writes).toHaveLength(1));
    }
    async function finish() {
      await act(async () => release());
      await waitFor(() => expect(screen.queryByText(/正在创建/)).toBeNull());
    }
    renderFiles();
    return { user, button, row, openFolder, start, finish, release, listed, writes, newName };
  }

  it.each([false, true])(
    "does not reread an unrelated folder after creating a directory (lost reply: %s)",
    async (lostReply) => {
      const { user, button, row, openFolder, start, finish, release, listed, writes, newName } =
        delayedDirectory(lostReply);
      try {
        await row(/A\.bin/);
        await start();
        await openFolder();
        await user.click(await row(/inside\.txt/));
        await finish();
        expect(listed).toEqual([
          [space.id, ""],
          [space.id, directory.id],
        ]);
        expect(await row(/inside\.txt/)).toHaveAttribute("aria-selected", "true");
        expect(screen.queryByRole("row", { name: /新建的目录/ })).toBeNull();
        expect(screen.queryByRole("textbox", { name: "新文件夹名称" })).toBeNull();
        if (lostReply) {
          expect(await screen.findByText(/新建的目录”的创建结果未确认.*网络连接中断/)).toBeInTheDocument();
        }
        await user.click(button("向上一级"));
        await row(/新建的目录/);
        expect(writes).toEqual([{ spaceId: space.id, parentId: "", name: newName }]);
      } finally {
        release();
      }
    },
  );

  it("refreshes the containing folder's row after a nested create without clearing the newer selection", async () => {
    const { user, button, row, openFolder, start, finish, release, listed, writes, newName } = delayedDirectory();
    const folderDate = async () => within(await row(/B.*文件夹/)).getAllByRole("cell")[1].textContent;
    try {
      const oldDate = await folderDate();
      await openFolder();
      await start();
      await user.click(button("向上一级"));
      await user.click(await row(/A\.bin/));
      expect(await folderDate()).toBe(oldDate);
      await finish();
      await waitFor(async () => expect(await folderDate()).not.toBe(oldDate));
      expect(await row(/A\.bin/)).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByRole("row", { name: /新建的目录/ })).toBeNull();
      expect(listed).toEqual([
        [space.id, ""],
        [space.id, directory.id],
        [space.id, ""],
        [space.id, ""],
      ]);
      expect(writes).toEqual([{ spaceId: space.id, parentId: directory.id, name: newName }]);
    } finally {
      release();
    }
  });

  it.each([false, true])("refreshes the create destination in place or after a return (return: %s)", async (back) => {
    const { user, button, row, openFolder, start, finish, release, listed, writes, newName } = delayedDirectory();
    try {
      await row(/A\.bin/);
      await start();
      if (back) {
        await openFolder();
        await user.click(button("向上一级"));
        await user.click(await row(/A\.bin/));
      }
      await finish();
      await row(/新建的目录/);
      expect(screen.queryByRole("textbox", { name: "新文件夹名称" })).toBeNull();
      if (back) expect(await row(/A\.bin/)).toHaveAttribute("aria-selected", "true");
      expect(listed).toEqual(
        back
          ? [
              [space.id, ""],
              [space.id, directory.id],
              [space.id, ""],
              [space.id, ""],
            ]
          : [
              [space.id, ""],
              [space.id, ""],
            ],
      );
      expect(writes).toEqual([{ spaceId: space.id, parentId: "", name: newName }]);
    } finally {
      release();
    }
  });

  it.each(["none", "single", "multiple"] as const)(
    "opens the focused row on Enter without changing selection (%s)",
    async (state) => {
      const alpha = entry("Alpha.jpg", { id: "file:alpha", spaceId: space.id });
      const beta = entry("Beta.jpg", { id: "file:beta", spaceId: space.id });
      const gamma = entry("Gamma.jpg", { id: "file:gamma", spaceId: space.id });
      serve({ spaces: [space], entries: [alpha, beta, gamma] });
      const user = userEvent.setup();
      renderFiles();
      const a = await screen.findByRole("row", { name: /Alpha\.jpg/ });
      const b = screen.getByRole("row", { name: /Beta\.jpg/ });
      const c = screen.getByRole("row", { name: /Gamma\.jpg/ });
      if (state !== "none") await user.click(a);
      if (state === "multiple") {
        await user.keyboard("{Control>}");
        await user.click(c);
        await user.keyboard("{/Control}");
      }
      a.focus();
      await user.keyboard("{ArrowDown}");
      expect(b).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("dialog", { name: "预览 Beta.jpg" })).toHaveFocus();
      expect(a).toHaveAttribute("aria-selected", String(state !== "none"));
      expect(b).toHaveAttribute("aria-selected", "false");
      expect(c).toHaveAttribute("aria-selected", String(state === "multiple"));
      await user.keyboard("{Escape}");
      expect(b).toHaveFocus();
      expect(a).toHaveAttribute("aria-selected", String(state !== "none"));
      expect(b).toHaveAttribute("aria-selected", "false");
      expect(c).toHaveAttribute("aria-selected", String(state === "multiple"));
    },
  );

  it("acts on the selection with the keyboard once a row is pressed", async () => {
    const other = entry("C.bin", { id: "file:c", spaceId: space.id, sizeBytes: 1, modifiedAt: "2026-10-26T00:00:00Z" });
    const writes = fileWrites([file, other, directory]);
    serve({ spaces: [space], entries: [file, other, directory] });
    server.use(...writes.handlers);
    const user = userEvent.setup();
    renderFiles();
    const pressed = await screen.findByRole("row", { name: /A.bin/ });
    await user.click(pressed);
    const list = screen.getByRole("table", { name: "文件列表" }).parentElement!;
    expect(pressed).toHaveFocus();

    // F2 renames, as the toolbar's 重命名 does; the closing dialog gives the list the keys back.
    await user.keyboard("{F2}");
    const form = screen.getByRole("form", { name: "重命名 A.bin" });
    await user.click(within(form).getByRole("button", { name: "取消" }));
    expect(document.activeElement).toBe(list);

    // Ctrl+A selects every row; Esc lets go of them.
    await user.keyboard("{Control>}a{/Control}");
    for (const name of [/A.bin/, /C.bin/, /B.*文件夹/])
      expect(screen.getByRole("row", { name }).getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("row", { name: /A.bin/ }).getAttribute("aria-selected")).toBe("false");

    // Ctrl+C then Ctrl+V copies here, keeping both.
    await user.click(screen.getByRole("row", { name: /C.bin/ }));
    await user.keyboard("{Control>}c{/Control}{Control>}v{/Control}");
    await waitFor(() =>
      expect(writes.copies).toEqual([{ fileId: "file:c", spaceId: space.id, parentId: "", name: "C - 副本.bin" }]),
    );

    // Delete asks before moving to the trash; Enter answers, and the list has the keys again.
    await user.click(await screen.findByRole("row", { name: /C.bin/ }));
    await user.keyboard("{Delete}");
    const confirm = screen.getByRole("alertdialog", { name: "移到回收站？" });
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "移到回收站" }));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(writes.trashed).toEqual(["file:c"]));
    await waitFor(() => expect(document.activeElement).toBe(list));

    // Enter opens a folder, as a double click does.
    await user.click(await screen.findByRole("row", { name: /B.*文件夹/ }));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("row", { name: /A.bin/ })).toBeNull());
  });

  it("selects the files and folders with Ctrl+A in the personal space, not 图库, 音乐 and 影视", async () => {
    const own = { ...space, id: "space:own", kind: "private" as const, name: "Owner", ownerUserId: "user:owner" };
    const mine = entry("D.bin", { id: "file:d", spaceId: own.id, sizeBytes: 1, modifiedAt: "2026-10-26T00:00:00Z" });
    serve({ spaces: [own], entries: [mine] });
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /D.bin/ }));
    await user.keyboard("{Control>}a{/Control}");
    expect(screen.getByRole("row", { name: /D.bin/ }).getAttribute("aria-selected")).toBe("true");
    for (const name of [/图库/, /音乐/, /影视/])
      expect(screen.getByRole("row", { name }).getAttribute("aria-selected")).toBe("false");
    // So what is selected can still be deleted.
    await user.keyboard("{Delete}");
    expect(screen.getByRole("alertdialog", { name: "移到回收站？" }).textContent).toContain("D.bin");
  });

  it.each([undefined, "folder:original"])("renames in the entry's own parent (%s)", async (parentId) => {
    // A stale entry may differ from the breadcrumb: rename must never turn
    // that mismatch into a move, even independently of the listing guard.
    const original = { ...file, parentId };
    const writes = fileWrites([original]);
    serve({ spaces: [space] });
    server.use(
      // The root lists the entry whatever parent it names.
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) => response(200).json({ items: [original] })),
      ...writes.handlers,
    );
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /A.bin/ }));
    await user.click(screen.getByRole("button", { name: "重命名" }));
    const form = screen.getByRole("form", { name: "重命名 A.bin" });
    await user.clear(within(form).getByLabelText("新名称"));
    await user.type(within(form).getByLabelText("新名称"), "renamed.bin");
    await user.click(within(form).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(writes.moves).toEqual([{ fileId: "file:a", parentId: parentId ?? "", name: "renamed.bin" }]),
    );
  });

  it("selects the name before its extension and keeps a refused name's error in the dialog", async () => {
    const writes = fileWrites();
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) => response(200).json({ items: [file] })),
      ...writes.handlers,
    );
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /A.bin/ }));
    await user.click(screen.getByRole("button", { name: "重命名" }));
    const form = screen.getByRole("form", { name: "重命名 A.bin" });
    const input = within(form).getByLabelText<HTMLInputElement>("新名称");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 1]);

    // Typing replaces the selection and keeps the extension.
    await user.keyboard("a/b");
    expect(input.value).toBe("a/b.bin");
    await user.click(within(form).getByRole("button", { name: "保存" }));
    // The panel's banner lies behind the dialog's backdrop: the dialog says it.
    expect(within(form).getByRole("alert").textContent).toMatch(/名称不能包含/);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(writes.moves).toEqual([]);

    await user.keyboard("{Backspace}");
    expect(within(form).queryByRole("alert")).toBeNull();
  });

  it("closes the delete dialog when the trash refuses, so its reason shows", async () => {
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) => response(200).json({ items: [file] })),
      http.delete("/api/v1/files/{fileId}", ({ response }) =>
        response(423).json(apiError("volume_unavailable", "data volume is offline")),
      ),
    );
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /A.bin/ }));
    await user.click(screen.getByRole("button", { name: "删除" }));
    const confirm = screen.getByRole("alertdialog", { name: "移到回收站？" });
    await user.click(within(confirm).getByRole("button", { name: "移到回收站" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(await screen.findByText("数据卷当前不可用，请检查存储状态后重试")).toBeTruthy();
    expect(screen.getByRole("alert", { name: "移到回收站结果" })).toHaveTextContent("的请求被拒绝");
    expect(screen.getByRole("alert", { name: "移到回收站结果" })).not.toHaveTextContent("结果未确认");
  });

  it("refocuses the name after every refused save, and marks it invalid only for name errors", async () => {
    let answer: "forbidden" | "pending" = "forbidden";
    serve({ spaces: [space] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) => response(200).json({ items: [file] })),
      http.patch("/api/v1/files/{fileId}", ({ response }) =>
        answer === "pending"
          ? new Promise<never>(() => undefined)
          : response(403).json(apiError("forbidden", "file space access is forbidden")),
      ),
    );
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /A.bin/ }));
    await user.click(screen.getByRole("button", { name: "重命名" }));
    const form = screen.getByRole("form", { name: "重命名 A.bin" });
    const input = within(form).getByLabelText<HTMLInputElement>("新名称");
    const save = within(form).getByRole("button", { name: "保存" });

    // The same refused name twice: the focus comes back both times.
    await user.keyboard("a/b");
    for (let attempt = 0; attempt < 2; attempt++) {
      await user.click(save);
      expect(within(form).getByRole("alert").textContent).toMatch(/名称不能包含/);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(input);
    }

    // A refusal that is not about the name says why without marking the name.
    await user.clear(input);
    await user.type(input, "B.bin");
    await user.click(save);
    expect(await within(form).findByRole("alert")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBeNull();

    // While the save is on its way the name cannot change under it.
    answer = "pending";
    await user.click(save);
    await waitFor(() => expect(input.readOnly).toBe(true));
  });

  it("takes shortcuts from icon cards, opens the item still selected, and leaves them while the menu is open", async () => {
    serve({ spaces: [space], entries: [file, directory] });
    const user = userEvent.setup();
    renderFiles();
    await user.click(await screen.findByRole("row", { name: /B.*文件夹/ }));

    // The context menu takes the keys while it is open.
    fireEvent.contextMenu(screen.getByRole("row", { name: /A.bin/ }));
    expect(await screen.findByRole("menu")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("table", { name: "文件列表" }).parentElement!, { key: "Delete" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.keyboard("{Escape}");

    // In the icon view the card itself holds the focus.
    await user.click(screen.getByRole("button", { name: /查看/ }));
    await user.click(screen.getByRole("button", { name: "图标视图" }));
    await user.click(await screen.findByRole("option", { name: /A.bin/ }));
    await user.keyboard("{F2}");
    await user.click(within(screen.getByRole("form", { name: "重命名 A.bin" })).getByRole("button", { name: "取消" }));

    // B stays selected after A is Ctrl-clicked in and out again: Enter opens B, not A.
    await user.click(screen.getByRole("option", { name: /B/ }));
    await user.keyboard("{Control>}");
    await user.click(screen.getByRole("option", { name: /A.bin/ }));
    await user.click(screen.getByRole("option", { name: /A.bin/ }));
    await user.keyboard("{/Control}{Enter}");
    await waitFor(() => expect(screen.queryByRole("option", { name: /A.bin/ })).toBeNull());
  });
});

it("wraps image preview Tab locally and leaves an explicitly focused sibling alone", async () => {
  const image = entry("before.jpg", { id: "file:image", spaceId: space.id });
  serve({ spaces: [space], entries: [image] });
  const user = userEvent.setup();
  render(
    <>
      {fileWindow(undefined, vi.fn())}
      <button type="button">另一个应用</button>
    </>,
  );
  const row = await screen.findByRole("row", { name: /before\.jpg/ });
  await user.click(row);
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "预览 before.jpg" });
  expect(dialog).toHaveFocus();
  const first = within(dialog).getByRole("link", { name: "在新标签页打开" });
  const download = within(dialog).getByRole("button", { name: "下载" });
  const close = within(dialog).getByRole("button", { name: "关闭预览" });
  await user.tab();
  expect(first).toHaveFocus();
  await user.tab();
  expect(download).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab();
  expect(first).toHaveFocus();
  await user.tab({ shift: true });
  expect(close).toHaveFocus();

  const sibling = screen.getByRole("button", { name: "另一个应用" });
  sibling.focus();
  await user.keyboard("{Escape}");
  expect(sibling).toHaveFocus();
  expect(dialog).toBeInTheDocument();

  close.focus();
  await user.keyboard("{Escape}");
  expect(dialog).not.toBeInTheDocument();
  // #1284: the row that opened the preview takes the focus back.
  expect(row).toHaveFocus();
});

it.each(["", "folder:receipt"])("keeps an undiscovered cold receipt target: %s", async (parentId) => {
  const destination = { ...space, id: "space:receipt", name: "核对空间" };
  const exact = {
    spaceId: destination.id,
    spaceKind: "shared" as const,
    receiptTarget: true as const,
    folders: parentId ? [{ id: parentId, name: "归档" }] : [],
  };
  const reads: string[][] = [];
  let discovered = 0;
  serve({ spaces: [space], entries: [file] });
  server.use(
    http.get("/api/v1/spaces", ({ response }) => {
      discovered++;
      return response(200).json({ items: discovered === 1 ? [space] : [space, destination] });
    }),
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, query, response }) => {
      reads.push([params.spaceId, query.get("parentId") ?? ""]);
      return response(200).json({
        items:
          params.spaceId === destination.id
            ? [
                {
                  ...file,
                  name: "核对文件.txt",
                  spaceId: destination.id,
                  parentId,
                },
              ]
            : [file],
      });
    }),
  );
  const user = userEvent.setup();
  render(fileWindow(exact));
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法核对目标空间");
  expect(reads).toEqual([]);
  expect(screen.queryByRole("row", { name: /A.bin/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "重试读取空间" }));
  await screen.findByRole("row", { name: /核对文件.txt/ });
  expect(discovered).toBe(2);
  expect(reads).toEqual([[destination.id, parentId]]);
});

it("retains a warm receipt folder during a missing and transient response", async () => {
  const exact = {
    spaceId: space.id,
    spaceKind: "shared" as const,
    receiptTarget: true as const,
    folders: [{ id: "folder:receipt", name: "归档" }],
  };
  const reads: string[] = [];
  let attempt = 0;
  serve({ spaces: [space], entries: [file] });
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ query, response }) => {
      const parentId = query.get("parentId") ?? "";
      reads.push(parentId);
      if (!parentId) return response(200).json({ items: [file] });
      attempt++;
      if (attempt === 1) return response(404).json(apiError("not_found"));
      if (attempt === 2) return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
      return response(200).json({ items: [{ ...file, name: "核对文件.txt", parentId }] });
    }),
  );
  const user = userEvent.setup();
  const mounted = render(fileWindow());
  await screen.findByRole("row", { name: /A.bin/ });
  mounted.rerender(fileWindow(exact));
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法核对目标文件夹");
  expect(screen.queryByRole("row", { name: /A.bin/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "重试读取目录" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法核对目标文件夹");
  await user.click(screen.getByRole("button", { name: "重试读取目录" }));
  await screen.findByRole("row", { name: /核对文件.txt/ });
  expect(reads).toEqual(["", "folder:receipt", "folder:receipt", "folder:receipt"]);
});

it("uses one new-folder policy before and after a receipt target listing is confirmed", async () => {
  const parentId = "folder:receipt";
  const intent = {
    spaceId: space.id,
    spaceKind: "shared" as const,
    receiptTarget: true as const,
    folders: [{ id: parentId, name: "归档" }],
  };
  let available = false;
  const requests: { parentId?: string; name: string }[] = [];
  serve({ spaces: [space], entries: [file] });
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ query, response }) =>
      query.get("parentId") === parentId && !available
        ? response.untyped(Response.json(apiError("request_failed"), { status: 503 }))
        : response(200).json({ items: [] }),
    ),
    http.post("/api/v1/spaces/{spaceId}/directories", async ({ request, response }) => {
      const body = await request.json();
      requests.push(body);
      return response(201).json(folder(body.name, { spaceId: space.id, parentId }));
    }),
  );
  const user = userEvent.setup();
  render(fileWindow(intent));
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: /^新建$/ })).toBeDisabled();
  const list = screen.getByRole("table", { name: "文件列表" });
  fireEvent.contextMenu(list);
  expect(screen.getByRole("menuitem", { name: "新建文件夹" })).toHaveAttribute("aria-disabled", "true");
  await user.keyboard("{Escape}");

  available = true;
  await user.click(screen.getByRole("button", { name: "重试读取目录" }));
  await waitFor(() => expect(screen.getByRole("button", { name: /^新建$/ })).toBeEnabled());
  fireEvent.contextMenu(list);
  await user.click(screen.getByRole("menuitem", { name: "新建文件夹" }));
  const form = screen.getByRole("form", { name: "新建文件夹" });
  await user.type(within(form).getByRole("textbox"), "已核对");
  available = false;
  await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
  await screen.findByRole("alert");
  expect(within(form).getByRole("button", { name: "创建" })).toBeDisabled();
  fireEvent.submit(form);
  expect(requests).toEqual([]);

  available = true;
  await user.click(screen.getByRole("button", { name: "重试读取目录" }));
  await waitFor(() => expect(within(form).getByRole("button", { name: "创建" })).toBeEnabled());
  await user.click(within(form).getByRole("button", { name: "创建" }));
  await waitFor(() => expect(requests).toEqual([{ parentId, name: "已核对" }]));
  await waitFor(() => expect(form).not.toBeInTheDocument());
});

it("returns to an existing space when the person leaves a receipt target whose space is gone", async () => {
  const gone = {
    spaceId: "space:gone",
    spaceKind: "shared" as const,
    receiptTarget: true as const,
    folders: [{ id: "folder:receipt", name: "归档" }],
  };
  const reads: string[] = [];
  serve({ spaces: [space], entries: [file] });
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, response }) => {
      reads.push(params.spaceId);
      return response(200).json({ items: [file] });
    }),
  );
  const user = userEvent.setup();
  render(fileWindow(gone));
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: "核对目标空间" }));
  expect(await screen.findByRole("row", { name: /A.bin/ })).toBeVisible();
  expect(reads).toEqual([space.id]);
  expect(screen.queryByRole("alert")).toBeNull();
});

describe("the focus of the list", () => {
  it("stays in the list when a reload or an opened folder removes the focused row", async () => {
    serve({ spaces: [space], entries: [directory, { ...file, parentId: directory.id }] });
    const user = userEvent.setup();
    renderFiles();
    const row = await screen.findByRole("row", { name: /^B/ });
    const list = row.parentElement!.parentElement!;
    await user.click(row);
    expect(row).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "刷新文件列表" }));
    await waitFor(() => expect(row).not.toBeInTheDocument());
    expect(list).toHaveFocus();
    await user.dblClick(await screen.findByRole("row", { name: /^B/ }));
    const inside = await screen.findByRole("row", { name: /A\.bin/ });
    expect(list).toHaveFocus();
    await user.keyboard("{Control>}a{/Control}");
    expect(inside).toHaveAttribute("aria-selected", "true");
  });

  it("returns to the list when the window closes the menu by itself", async () => {
    serve({ spaces: [space], entries: [file] });
    renderFiles();
    const row = await screen.findByRole("row", { name: /A\.bin/ });
    fireEvent.contextMenu(row);
    (await screen.findByRole("menu")).focus();
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(row.parentElement!.parentElement!).toHaveFocus());
  });
});

it("says a refused folder was not created after leaving its place", async () => {
  serve({ spaces: [space], entries: [directory] });
  const { promise: held, resolve: answer } = deferred();
  server.use(
    http.post("/api/v1/spaces/{spaceId}/directories", async ({ response }) => {
      await held;
      return response(409).json(apiError("name_conflict"));
    }),
  );
  const user = userEvent.setup();
  renderFiles();
  await screen.findByRole("row", { name: /^B/ });
  await user.click(screen.getByRole("button", { name: /^新建$/ }));
  await user.type(screen.getByRole("textbox", { name: "新文件夹名称" }), "归档{Enter}");
  await user.dblClick(screen.getByRole("row", { name: /^B/ }));
  await waitFor(() => expect(screen.queryByRole("row", { name: /^B/ })).toBeNull());
  answer();
  expect(await screen.findByText(/归档”未创建：/)).toBeVisible();
  expect(screen.queryByText(/创建结果未确认/)).toBeNull();
});

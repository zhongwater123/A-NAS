import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useReducer } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { AppWindow } from "../desktop/AppWindow";
import { apps } from "../desktop/apps";
import { closedWindow, windowReducer } from "../desktop/windows";
import { SharesProvider } from "../shares/SharesProvider";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { entry, filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { server } from "../test/server";
import type { TransferLocation } from "../transfers/api";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

const noop = () => undefined;
const account = (csrfToken: string) => session({ id: "user:owner" }, { csrfToken });
beforeEach(() => setSession(account("folder-drop")));
afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  setSession();
});

async function openFiles(wrap: (panel: ReactNode) => ReactNode = (panel) => panel) {
  const onList = vi.fn();
  const enqueue = vi.spyOn(transferStore, "enqueue").mockReturnValue("test-upload");
  server.use(
    ...filesHandlers({
      spaces: [sharedSpace, ownSpace],
      entries: [entry("ready.txt", { spaceId: sharedSpace.id })],
      onList,
    }),
    ...sharesHandlers(),
  );
  const tree = (intent?: TransferLocation) => (
    <SharesProvider active={false} userId="user:owner" onOpen={noop}>
      {wrap(
        <FilePanel
          userID="user:owner"
          intent={intent}
          onIntentHandled={noop}
          onOpenTransfers={noop}
          onOpenPhotos={noop}
          onOpenMedia={noop}
          onOpenMusic={noop}
        />,
      )}
    </SharesProvider>
  );
  const view = render(tree());
  await screen.findByRole("row", { name: /ready\.txt/ });
  return { enqueue, onList, go: (intent: TransferLocation) => view.rerender(tree(intent)), view };
}

const destination = (space = sharedSpace): TransferLocation => ({
  spaceId: space.id,
  spaceKind: space.kind,
  folders: [],
});

const txt = (name: string, data = name) => new File([data], name, { type: "text/plain" });
type FileRead = (done: (file: File) => void, fail: () => void) => void;
const leaf = (file: File, read?: FileRead) =>
  ({
    name: file.name,
    isFile: true,
    isDirectory: false,
    file: read ?? ((done: (file: File) => void) => done(file)),
  }) as unknown as FileSystemEntry;

function folder(name: string, pieces: (FileSystemEntry[] | "failure")[]) {
  const calls = { opened: 0, reads: 0, active: 0, peak: 0 };
  const root = {
    name,
    isDirectory: true,
    isFile: false,
    createReader() {
      calls.opened++;
      const remaining = [...pieces];
      return {
        readEntries(value: (entries: FileSystemEntry[]) => void, fail: (cause: DOMException) => void) {
          calls.reads++;
          calls.peak = Math.max(calls.peak, ++calls.active);
          queueMicrotask(() => {
            calls.active--;
            const piece = remaining.shift();
            if (piece === "failure") fail(new DOMException("cannot list", "NotReadableError"));
            else value(piece ?? []);
          });
        },
      };
    },
  } as unknown as FileSystemEntry;
  return { root, calls };
}

function dropEntries(entries: (FileSystemEntry | null)[]) {
  const browser = screen.getByRole("region", { name: "文件浏览器" });
  let snapshot = false;
  const captured = vi.fn();
  const dataTransfer = {
    types: ["Files"],
    items: entries.map((entry) => ({
      kind: "file",
      webkitGetAsEntry() {
        expect(snapshot).toBe(false);
        captured();
        return entry;
      },
      getAsFile: () => null,
    })),
    files: [],
  };
  fireEvent.drop(browser, { dataTransfer });
  snapshot = true;
  expect(captured).toHaveBeenCalledTimes(entries.length);
}

const failFile = (_done: (file: File) => void, fail: () => void) => fail();
const review = () => screen.findByRole("alertdialog", { name: "部分拖入项目未能读取" });
const confirm = () => screen.getByRole("button", { name: "仅上传已读出的文件" });
const partial = () => folder("本地目录", [[leaf(txt("ok.txt")), leaf(txt("lost.txt"), failFile)]]).root;

it("bounds hundreds of file callbacks, retains exact order and paths, then queues a partial drop only once", async () => {
  const { enqueue } = await openFiles();
  const release = deferred();
  const metrics = { started: 0, pending: 0, peak: 0 };
  const left = Array.from({ length: 251 }, (_, i) => txt(i ? "left-" + i + ".txt" : "same.txt", "left:" + i));
  const right = Array.from({ length: 252 }, (_, i) =>
    txt(i === 251 ? "未读.txt" : i ? "right-" + i + ".txt" : "same.txt", "right:" + i),
  );
  const reads = (file: File) =>
    leaf(file, (done, fail) => {
      metrics.started++;
      metrics.peak = Math.max(metrics.peak, ++metrics.pending);
      void release.promise.then(() => {
        metrics.pending--;
        if (file === right.at(-1)) fail();
        else done(file);
      });
    });
  const blocks = (files: File[]) =>
    [files.slice(0, 100), files.slice(100, 200), files.slice(200)].map((piece) => piece.map(reads));
  const a = folder("甲", blocks(left));
  const bChild = folder("子目录", blocks(right));
  const b = folder("乙", [[bChild.root]]);
  dropEntries([a.root, b.root]);
  try {
    expect(screen.getByText("正在读取拖入的文件…")).toHaveAttribute("role", "status");
    await waitFor(() => expect(metrics.started).toBe(8));
    expect(metrics.peak).toBe(8);
    expect(enqueue).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    release.resolve();

    const dialog = await review();
    expect(within(dialog).getByText(/已读出 502 个文件/)).toBeInTheDocument();
    expect(within(dialog).getByText("文件：乙/子目录/未读.txt")).toBeInTheDocument();
    expect(metrics.started).toBe(503);
    expect(metrics.peak).toBe(8);
    expect(a.calls).toMatchObject({ opened: 1, reads: 4, peak: 1 });
    expect(b.calls).toMatchObject({ opened: 1, reads: 2, peak: 1 });
    expect(bChild.calls).toMatchObject({ opened: 1, reads: 4, peak: 1 });
    expect(enqueue).not.toHaveBeenCalled();

    const ask = confirm();
    await act(async () => {
      fireEvent.click(ask);
      fireEvent.click(ask);
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [picked, target] = enqueue.mock.calls[0];
    expect(target).toEqual({ ...destination(), parentId: "" });
    const expected = [...left, ...right.slice(0, -1)];
    expect(picked).toHaveLength(expected.length);
    picked.forEach((item, index) => {
      expect(item.file).toBe(expected[index]);
      expect(item.directories).toEqual(index < left.length ? ["甲"] : ["乙", "子目录"]);
    });
  } finally {
    release.resolve();
  }
});

it("continues after a late directory error without inventing the number of unlisted files", async () => {
  const { enqueue } = await openFiles();
  const prefix = Array.from({ length: 100 }, (_, n) => txt("found-" + n + ".txt"));
  const after = txt("after.txt");
  const half = folder("只列出一部分", [prefix.map((file) => leaf(file)), "failure"]);
  dropEntries([half.root, leaf(after)]);
  const dialog = await review();
  expect(within(dialog).getByText(/已读出 101 个文件/)).toBeInTheDocument();
  expect(within(dialog).getByText(/数量未知/)).toBeInTheDocument();
  expect(within(dialog).getByText("未能完整读取的文件夹：只列出一部分")).toBeInTheDocument();
  expect(enqueue).not.toHaveBeenCalled();
  await userEvent.click(confirm());
  expect(enqueue.mock.calls[0][0].map((item) => item.file)).toEqual([...prefix, after]);
  expect(half.calls).toMatchObject({ opened: 1, reads: 2, peak: 1 });
});

it("queues a healthy drop once, including a nested healthy sibling, without a review", async () => {
  const { enqueue } = await openFiles();
  const a = txt("a.txt");
  const b = txt("b.txt");
  const c = txt("c.txt");
  dropEntries([folder("父", [[leaf(a), folder("子", [[leaf(b)]]).root], [leaf(c)]]).root]);
  await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  expect(enqueue).toHaveBeenCalledWith(
    [
      { file: a, directories: ["父"] },
      { file: b, directories: ["父", "子"] },
      { file: c, directories: ["父"] },
    ],
    { ...destination(), parentId: "" },
  );
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
});

it("shows file and unrecognised dropped item failures but never queues an unreadable selection", async () => {
  const { enqueue } = await openFiles();
  dropEntries([leaf(txt("打不开.txt"), failFile), null]);
  const dialog = await screen.findByRole("alertdialog", { name: "未能读取拖入的文件" });
  expect(within(dialog).getByText("文件：打不开.txt")).toBeInTheDocument();
  expect(within(dialog).getByText(/第 2 个拖入项目/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "仅上传已读出的文件" })).not.toBeInTheDocument();
  const cancel = within(dialog).getByRole("button", { name: "取消" });
  await waitFor(() => expect(cancel).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(enqueue).not.toHaveBeenCalled();
});

it.each(["cancel", "location", "session", "superseded"] as const)(
  "never queues a held old callback after scan retirement by %s",
  async (reason) => {
    const { enqueue, go, onList } = await openFiles();
    const release = deferred();
    const called = vi.fn();
    const mustNotStart = vi.fn();
    const held = leaf(txt("old.txt"), (done) => {
      called();
      void release.promise.then(() => done(txt("old.txt")));
    });
    const subtree = folder("later", [[leaf(txt("unexpected.txt"), mustNotStart)]]).root;
    // Eight unresolved leaves fill the bounded callbacks, so there must be
    // no reads from the next sibling once the owning scan has retired.
    dropEntries([folder("original", [Array.from({ length: 8 }, () => held), [subtree]]).root]);
    try {
      await waitFor(() => expect(called).toHaveBeenCalledTimes(8));
      expect(enqueue).not.toHaveBeenCalled();
      if (reason === "cancel") {
        await userEvent.click(screen.getByRole("button", { name: "取消读取" }));
      } else if (reason === "location") {
        go(destination(ownSpace));
        await waitFor(() => expect(onList).toHaveBeenLastCalledWith(ownSpace.id, ""));
        go(destination());
        await waitFor(() => expect(onList).toHaveBeenLastCalledWith(sharedSpace.id, ""));
      } else if (reason === "session") {
        setSession(account("new-session"));
      } else {
        dropEntries([leaf(txt("fresh.txt"))]);
        await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      }
      await act(async () => release.resolve());
      expect(mustNotStart).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(enqueue).toHaveBeenCalledTimes(reason === "superseded" ? 1 : 0);
      if (reason === "superseded") expect(enqueue.mock.calls[0][0][0].file.name).toBe("fresh.txt");
    } finally {
      release.resolve();
    }
  },
);

it.each(["same", "changed"] as const)(
  "hands only the newly chosen folder to the original visit (%s)",
  async (scope) => {
    const { enqueue, go, onList } = await openFiles();
    const native = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    dropEntries([partial()]);
    const dialog = await review();
    const picker = screen.getByLabelText("选择要上传的文件夹") as HTMLInputElement;
    await userEvent.click(within(dialog).getByRole("button", { name: "改用文件夹选择器" }));
    expect(native.mock.contexts).toEqual([picker]);
    expect(picker.hasAttribute("webkitdirectory")).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    if (scope === "changed") {
      go(destination(ownSpace));
      await waitFor(() => expect(onList).toHaveBeenLastCalledWith(ownSpace.id, ""));
      expect(picker.isConnected).toBe(false);
    }
    const replacement = txt("new.txt");
    Object.defineProperty(replacement, "webkitRelativePath", { value: "替代/子文件夹/new.txt" });
    fireEvent.change(picker, { target: { files: [replacement] } });
    if (scope === "changed") expect(enqueue).not.toHaveBeenCalled();
    else
      expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ file: replacement, directories: ["替代", "子文件夹"] }], {
        ...destination(),
        parentId: "",
      });
  },
);

// The results hide the upload button, but what is dropped still goes into the
// open folder, and a drop that could not be read falls back to the picker.
it("reviews a drop made while File Search's results are shown", async () => {
  const { enqueue } = await openFiles();
  const native = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
  await userEvent.click(screen.getByRole("button", { name: "所有空间" }));
  await userEvent.type(screen.getByLabelText("搜索所有空间"), "没有");
  await screen.findByText("没有找到“没有”");
  expect(screen.queryByRole("button", { name: "上传到当前目录" })).not.toBeInTheDocument();
  dropEntries([partial()]);
  const picker = screen.getByLabelText("选择要上传的文件") as HTMLInputElement;
  await userEvent.click(within(await review()).getByRole("button", { name: "改用文件选择器" }));
  expect(native.mock.contexts).toEqual([picker]);
  const replacement = txt("new.txt");
  fireEvent.change(picker, { target: { files: [replacement] } });
  expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ file: replacement, directories: [] }], {
    ...destination(),
    parentId: "",
  });
});

it("does not intercept a foreground sibling's Escape and retains its own review until explicit action", async () => {
  const siblingEscape = vi.fn();
  function DesktopProbe({ panel }: { panel: ReactNode }) {
    const [windows, dispatch] = useReducer(windowReducer, [
      { ...closedWindow("files", apps.files.bounds), open: true, z: 2 },
      { ...closedWindow("trash", apps.trash.bounds), open: true, z: 1 },
    ]);
    const shown = windows.filter((window) => window.open && !window.minimized);
    const front = shown.reduce<(typeof shown)[number] | undefined>(
      (top, window) => (!top || window.z > top.z ? window : top),
      undefined,
    );
    return (
      <>
        {windows.map((model) => {
          const activation = { active: model.id === front?.id };
          return (
            <AppWindow key={model.id} model={model} dispatch={dispatch} {...activation}>
              {model.id === "files" ? (
                panel
              ) : (
                <button
                  type="button"
                  onKeyDown={(event) => {
                    if (event.key === "Escape") siblingEscape(event.defaultPrevented);
                  }}
                >
                  同层窗口操作
                </button>
              )}
            </AppWindow>
          );
        })}
        <button type="button" onClick={() => dispatch({ type: "open", id: "files" })}>
          返回文件管理
        </button>
      </>
    );
  }

  const { enqueue } = await openFiles((panel) => <DesktopProbe panel={panel} />);
  const user = userEvent.setup();
  const sibling = screen.getByRole("button", { name: "同层窗口操作" });
  const restore = screen.getByRole("button", { name: "返回文件管理" });
  dropEntries([partial()]);
  expect(await review()).toHaveTextContent("本地目录/lost.txt");

  await user.click(sibling);
  expect(sibling).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(siblingEscape).toHaveBeenCalledExactlyOnceWith(false);
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(sibling).toHaveFocus();
  expect(enqueue).not.toHaveBeenCalled();

  await user.click(restore);
  expect(await review()).toHaveTextContent("本地目录/lost.txt");
  expect(enqueue).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "最小化文件管理" }));
  expect(screen.queryByRole("alertdialog", { hidden: true })).not.toBeInTheDocument();
  await user.click(sibling);
  await user.keyboard("{Escape}");
  expect(siblingEscape.mock.calls).toEqual([[false], [false]]);

  await user.click(restore);
  expect(await review()).toHaveTextContent("上传目标：共享空间");
  expect(enqueue).not.toHaveBeenCalled();
  await user.click(confirm());
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(
    [{ file: expect.objectContaining({ name: "ok.txt" }), directories: ["本地目录"] }],
    { ...destination(), parentId: "" },
  );

  dropEntries([partial()]);
  const cancel = within(await review()).getByRole("button", { name: "取消" });
  await waitFor(() => expect(cancel).toHaveFocus());
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(enqueue).toHaveBeenCalledOnce();
});

it("keeps an unexpected native throw distinct from a known unreadable entry", async () => {
  const { enqueue } = await openFiles();
  const bad = leaf(txt("bad.txt"), () => {
    throw new TypeError("test-only unexpected error");
  });
  dropEntries([leaf(txt("first.txt")), bad]);
  expect(await screen.findByText("无法读取拖入的文件，请改用上传按钮选择")).toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(screen.queryByText("test-only unexpected error")).not.toBeInTheDocument();
  expect(enqueue).not.toHaveBeenCalled();
});

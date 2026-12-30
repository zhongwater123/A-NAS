import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { FileEntry } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { download, entry, folder, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { announceRestored } from "./changes";
import {
  acceptWrites,
  button,
  type Files,
  inside,
  list,
  lost,
  names,
  openFiles,
  refusal,
  row,
  search,
  selected,
  setupFilePanel,
  spaceInTree,
  unavailable,
  unavailableText,
} from "./testFilePanel";

// A new folder, a rename, the recycle bin and downloads. Pasting has its own file.

setupFilePanel();
afterEach(() => {
  setSession();
  onlineManager.setOnline(true);
});

const [a, b, c] = ["A.bin", "B.bin", "C.bin"].map((name) => entry(name));
const child = folder("子目录");
const changed = "所选项目已变化，请核对列表后重新选择。";
const outcomes = [
  { how: "refused", reply: unavailable, unreadable: false },
  { how: "unanswered", reply: lost, unreadable: false },
  { how: "unanswered while the folder cannot be read either", reply: lost, unreadable: true },
];

async function create({ user }: Files, name: string) {
  await waitFor(() => expect(button("新建")).toBeEnabled());
  await user.click(button("新建"));
  await user.type(screen.getByLabelText("新文件夹名称"), `${name}{Enter}`);
}

async function rename({ user }: Files, from: string, to: string) {
  await user.click(await row(from));
  await user.click(button("重命名"));
  await user.keyboard(`{Control>}a{/Control}${to}{Enter}`);
}

async function removeAll({ user }: Files) {
  await user.click(await row(a.name));
  await user.keyboard("{Control>}a{/Control}{Delete}");
  await user.click(button("移到回收站"));
}

const noDialog = () => {
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByLabelText("新名称")).toBeNull();
};

describe.each([
  { what: "a new folder", start: (files: Files) => create(files, "新名字"), field: "新文件夹名称", submit: "创建" },
  { what: "a rename", start: (files: Files) => rename(files, a.name, "新名字"), field: "新名称", submit: "保存" },
])("$what", ({ start, field, submit }) => {
  it.each(outcomes)("keeps its form, says why and reads the folder again when $how", async ({ reply, unreadable }) => {
    const files = openFiles([a]);
    const { user, nas } = files;
    const sent = acceptWrites(files, {
      before: () => {
        if (unreadable) nas.answer = lost;
        nas.entries.push(b);
        return reply();
      },
    });
    await start(files);
    const unanswered = unreadable ? "没有收到 NAS 的答复，列表也没有更新" : "没有收到 NAS 的答复，请核对列表";
    const said = reply === unavailable ? unavailableText : unanswered;
    expect(await screen.findByText(said)).toBeVisible();
    expect(screen.getByLabelText(field)).toHaveValue("新名字");
    await waitFor(() => expect(button(submit)).toBeEnabled());
    if (unreadable) {
      expect(names()).toEqual([a.name]);
      nas.answer = undefined;
      await user.click(button("重新读取"));
      await waitFor(() => expect(screen.queryByText(said)).toBeNull());
    } else expect(screen.queryByRole("button", { name: "重新读取" })).toBeNull();
    await row(b.name);
    expect(sent).toHaveLength(1);
  });
});

// The list may show something else by the time the NAS answers.
it.each([
  { what: "a new folder", start: (files: Files) => create(files, "归档"), shown: "归档" },
  { what: "a rename", start: (files: Files) => rename(files, a.name, "改名.bin"), shown: "改名.bin" },
])("$what that ends after its folder was left leaves alone what was selected since", async ({ start, shown }) => {
  const answers = [deferred(), deferred()];
  const files = openFiles([a, b, child, inside(child, "里面.bin")]);
  const sent = acceptWrites(files, { before: () => answers[sent.length - 1].promise });
  const { user } = files;
  const done = async () => {
    await act(async () => answers[sent.length - 1].resolve());
    await waitFor(() => expect(screen.queryByText(/^正在(创建|重命名)/)).toBeNull());
  };
  await start(files);
  await user.dblClick(await row(child.name));
  await row("里面.bin");
  await user.click(button("向上一级"));
  await user.click(await row(b.name));
  await done();
  await row(shown);
  expect(selected()).toEqual([b.name]);

  if (shown === "归档") await create(files, "再来");
  else await rename(files, shown, "再改.bin");
  await user.dblClick(await row(child.name));
  await user.click(await row("里面.bin"));
  await done();
  expect(names()).toEqual(["里面.bin"]);
  expect(selected()).toEqual(["里面.bin"]);
  expect(screen.queryByRole("textbox", { name: /^新/ })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

describe("a new folder", () => {
  it("is made once in the folder that is open, and the list has the keys again", async () => {
    const answer = deferred();
    const files = openFiles([child, inside(child, a.name)]);
    const sent = acceptWrites(files, { before: () => answer.promise });
    await files.user.dblClick(await row(child.name));
    await row(a.name);
    await create(files, "旅行");
    await waitFor(() => expect(sent).toHaveLength(1));
    const form = screen.getByRole("form", { name: "新建文件夹" });
    fireEvent.submit(form);
    await files.user.type(screen.getByLabelText("新文件夹名称"), "{Escape}");
    expect(form).toBeInTheDocument();
    answer.resolve();
    await row("旅行");
    expect(sent).toEqual([{ write: "create", spaceId: sharedSpace.id, parentId: child.id, name: "旅行" }]);
    expect(screen.queryByLabelText("新文件夹名称")).toBeNull();
    await waitFor(() => expect(list()).toHaveFocus());
  });

  it("keeps a problem with the name in its form until the name changes or the form closes", async () => {
    const files = openFiles([child]);
    const sent = acceptWrites(files);
    const { user } = files;
    await create(files, "a/b");
    const name = screen.getByLabelText("新文件夹名称");
    expect(await screen.findByRole("alert")).toHaveTextContent("名称不能包含");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(sent).toEqual([]);
    await user.clear(name);
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(name, `${child.name}{Enter}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("这里已有同名项目（不区分大小写）");

    // Esc dismisses the candidates of an input method before it closes the form.
    fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    expect(name).toBeInTheDocument();
    await waitFor(() => expect(button("创建")).toBeEnabled());
    // From the field, 创建 and 取消.
    for (const tabs of ["", "{Tab}", "{Tab}{Tab}"]) {
      await user.keyboard(`${tabs}{Escape}`);
      expect(screen.queryByLabelText("新文件夹名称")).toBeNull();
      expect(list()).toHaveFocus();
      await user.click(button("新建文件夹"));
      expect(screen.queryByRole("alert")).toBeNull();
    }
    await user.click(button("取消"));
    expect(screen.queryByLabelText("新文件夹名称")).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("tells of a refusal although its place was left", async () => {
    const answer = deferred();
    const files = openFiles([child, folder("归档")]);
    acceptWrites(files, { before: () => answer.promise });
    await create(files, "归档");
    await files.user.dblClick(await row(child.name));
    await screen.findByText("这个文件夹是空的");
    answer.resolve();
    expect(await screen.findByText(/归档”：这里已有同名项目（不区分大小写）$/)).toBeVisible();
  });
});

describe("a rename", () => {
  it("offers the name before the extension and never moves the file, whatever folder the list names", async () => {
    // A stale entry may name another folder than the one that is open.
    const stray = { ...a, parentId: "folder:original" };
    const files = openFiles([stray]);
    files.nas.answer = () => Response.json({ items: files.nas.entries });
    const sent = acceptWrites(files);
    const { user } = files;
    await user.click(await row(a.name));
    await user.click(button("重命名"));
    await user.keyboard("假期{Enter}");
    await row("假期.bin");
    expect(sent).toEqual([{ write: "move", id: a.id, parentId: "folder:original", name: "假期.bin" }]);
    noDialog();
    expect(selected()).toEqual([]);
    await waitFor(() => expect(list()).toHaveFocus());
  });

  it("marks a name that cannot be used, not a refusal for another reason, and returns to the field", async () => {
    const answer = deferred();
    const files = openFiles([a, b]);
    const sent = acceptWrites(files, {
      before: () => (sent.length === 1 ? undefined : sent.length === 2 ? refusal(403, "forbidden") : answer.promise),
    });
    const { user } = files;
    await rename(files, a.name, "a/b");
    const name = screen.getByLabelText("新名称");
    expect(screen.getByRole("alert")).toHaveTextContent("名称不能包含");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(sent).toEqual([]);
    await user.keyboard("{Backspace}");
    expect(screen.queryByRole("alert")).toBeNull();

    const saveAs = async (value: string) => {
      await waitFor(() => expect(button("保存")).toBeEnabled());
      await user.clear(name);
      await user.type(name, value);
      await user.click(button("保存"));
    };
    await saveAs("b.BIN");
    expect(await screen.findByRole("alert")).toHaveTextContent("这里已有同名项目（不区分大小写）");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveFocus();
    await saveAs("新.bin");
    expect(await screen.findByRole("alert")).toHaveTextContent("没有权限执行这项操作");
    expect(name).not.toHaveAttribute("aria-invalid");
    expect(name).toHaveFocus();

    // Esc dismisses the candidates of an input method before it closes the dialog.
    fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    expect(name).toBeInTheDocument();
    // While it is being saved the name stays as it was sent and the dialog open.
    await saveAs("新.bin");
    await waitFor(() => expect(name).toHaveAttribute("readonly"));
    await user.keyboard("{Escape}");
    expect(name).toBeInTheDocument();
    answer.resolve();
    await row("新.bin");
    noDialog();
  });

  it("closes the dialog when the name arrived without an answer", async () => {
    const files = openFiles([a]);
    acceptWrites(files, { after: lost });
    await rename(files, a.name, "新名字.bin");
    expect(await screen.findByText(changed)).toBeVisible();
    noDialog();
    await row("新名字.bin");
    expect(selected()).toEqual([]);
  });
});

describe("moving to the recycle bin", () => {
  it.each(outcomes)("stops, says what became of the batch and selects nothing when $how", async (outcome) => {
    const files = openFiles([a, b, c]);
    const { user, nas } = files;
    const sent = acceptWrites(files, {
      before: () => {
        if (sent.length !== 2) return;
        if (outcome.unreadable) nas.answer = lost;
        return outcome.reply();
      },
    });
    await removeAll(files);
    const said =
      outcome.reply === unavailable
        ? `未移到回收站：${unavailableText}`
        : "移到回收站时没有收到 NAS 的答复，请核对列表";
    const report = `已完成 1 项。“B.bin”${said}。另有 1 项没有处理。`;
    await screen.findByText(report);
    if (outcome.unreadable) {
      const retry = await screen.findByRole("button", { name: "重试读取目录" });
      nas.answer = undefined;
      await user.click(retry);
    }
    await waitFor(() => expect(names()).toEqual([b.name, c.name]));
    expect(selected()).toEqual([]);
    await user.click(spaceInTree("个人空间 owner"));
    await row("图库");
    expect(screen.queryByText(report)).toBeNull();
    await user.click(spaceInTree("共享空间 共享"));
    await row(c.name);
    expect(screen.getByText(report)).toBeVisible();

    await user.click(await row(c.name));
    await user.keyboard("{Delete}{Enter}");
    await waitFor(() => expect(names()).toEqual([b.name]));
    expect(sent).toEqual([a, b, c].map(({ id }) => ({ write: "trash", id })));
    expect(screen.queryByText(report)).toBeNull();
  });

  it("cannot be asked for twice, and goes on with a confirmed batch although the window was closed", async () => {
    const answer = deferred();
    const files = openFiles([a, b, c]);
    const sent = acceptWrites(files, { before: () => answer.promise });
    await removeAll(files);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(button("正在移动…")).toBeDisabled();
    files.unmount();
    answer.resolve();
    await waitFor(() => expect(files.nas.entries).toEqual([]));
  });
});

describe("a dialog over a folder that is read again", () => {
  const actions = [
    { action: "rename", keys: "{F2}草稿", confirm: "保存", sent: [{ write: "move", id: a.id, name: "草稿.bin" }] },
    {
      action: "removal",
      keys: "{Control>}a{/Control}{Delete}",
      confirm: "移到回收站",
      sent: [a, b].map(({ id }) => ({ write: "trash", id })),
    },
  ] as const;
  type Action = (typeof actions)[number];
  const dialog = () => screen.queryByRole("alertdialog") ?? screen.queryByLabelText("新名称");

  async function ask({ keys }: Action, entries = [a, b]) {
    const files = openFiles(entries);
    const sent = acceptWrites(files);
    await files.user.click(await row(a.name));
    await files.user.keyboard(keys);
    expect(dialog()).toBeVisible();
    // The folder is read behind the dialog when something is restored into it.
    const reread = () => act(() => announceRestored(sharedSpace.id));
    return { ...files, sent, reread };
  }

  it.each([
    { change: "gone", of: actions[1], replacement: [] },
    { change: "renamed", of: actions[0], replacement: [{ ...a, name: "别名.bin" }] },
    { change: "another kind", of: actions[1], replacement: [folder(a.name, { id: a.id })] },
  ])("gives up a $of.action once an item is $change, and nothing is left to act on", async ({ of, replacement }) => {
    const { user, nas, sent, reread } = await ask(of);
    nas.entries.splice(0, 1, ...replacement, c);
    reread();
    await row(c.name);
    noDialog();
    expect(screen.getByRole("alert")).toHaveTextContent(changed);
    expect(selected()).toEqual([]);
    await waitFor(() => expect(list()).toHaveFocus());
    await user.keyboard("{Enter}{Delete}{F2}");
    noDialog();
    expect(sent).toEqual([]);
    await user.click(await row(b.name));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(actions)("keeps a $action through a failed read and changes that do not concern it", async (of) => {
    const { user, nas, sent, reread } = await ask(of);
    const open = dialog();
    nas.answer = unavailable;
    reread();
    expect(await screen.findByText(new RegExp(unavailableText))).toBeVisible();
    expect(dialog()).toBe(open);
    nas.answer = undefined;
    nas.entries.splice(0, 1, { ...a, parentId: "", sizeBytes: 4 }, c);
    fireEvent.click(button("重试读取目录"));
    await row(c.name);
    expect(dialog()).toBe(open);
    await user.click(button(of.confirm));
    await waitFor(() => expect(sent).toHaveLength(of.sent.length));
    expect(sent).toMatchObject(of.sent);
  });

  it.each([
    { of: actions[0], refused: () => refusal(403, "forbidden") },
    { of: actions[1], refused: () => refusal(404, "not_found") },
  ])("allows no $of.action from the moment the folder is refused until it was read", async ({ of, refused }) => {
    const denied = "目录读取成功前，不能重命名或移到回收站。";
    const { user, nas, reread } = await ask(of);
    nas.answer = refused;
    reread();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(denied));
    noDialog();
    expect(selected()).toEqual([]);

    const off = async () => {
      expect(screen.getByRole("alert")).toHaveTextContent(denied);
      await user.click(await row(a.name));
      for (const name of ["重命名", "删除"]) expect(button(name)).toBeDisabled();
      await user.keyboard("{F2}{Delete}");
      noDialog();
    };
    await off();
    fireEvent.contextMenu(await row(a.name));
    for (const name of ["重命名", "移到回收站"])
      expect(screen.getByRole("menuitem", { name })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    // Another failure says nothing about the permission.
    nas.answer = () => refusal(503, "request_failed");
    await user.click(button("重试读取目录"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("请求失败，请稍后重试"));
    await off();
    nas.answer = undefined;
    await user.click(button("重试读取目录"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await user.click(await row(a.name));
    await user.keyboard(of.keys);
    expect(dialog()).toBeVisible();
  });

  it("removes only what the search showed, and nothing that takes its place", async () => {
    const files = openFiles([a, b, c]);
    const sent = acceptWrites(files);
    const { user, nas } = files;
    await user.click(await row(a.name));
    await user.keyboard("{Control>}a{/Control}");
    await user.type(search(), a.name);
    await user.click(button("删除"));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("“A.bin”将移到回收站，可在 30 天内恢复。");
    // A is gone, and B now matches the search.
    nas.entries.splice(0, 2, { ...b, name: "A.bin (2)" });
    fireEvent.click(button("刷新文件列表"));
    await row("A.bin (2)");
    noDialog();
    expect(selected()).toEqual([]);
    await waitFor(() => expect(list()).toHaveFocus());
    await user.keyboard("{Delete}");
    noDialog();
    await user.clear(search());
    expect(selected()).toEqual([c.name]);

    await user.type(search(), c.name);
    await user.click(button("删除"));
    await user.click(button("移到回收站"));
    await waitFor(() => expect(sent).toEqual([{ write: "trash", id: c.id }]));
  });
});

describe("a download", () => {
  const album = folder("相册");
  const unknown = "无法确认下载是否已准备好。请先在传输中心查看，再决定是否重试。";

  // open answers each preparation with the next of replies, or with a download.
  function open(entries: FileEntry[], ...replies: (Response | Promise<unknown>)[]) {
    const handedOver = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const files = openFiles(entries);
    const sent: string[][] = [];
    server.use(
      http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
      http.post("/api/v1/transfers/downloads", async ({ request, response }) => {
        const { entryIds } = await request.json();
        const count = sent.push(entryIds);
        const reply = await replies[count - 1];
        if (reply instanceof Response) return response.untyped(reply as never);
        const contentUrl = `/api/v1/transfers/download-${count}/content`;
        return response(201).json(download(`${count}.zip`, { id: `download-${count}`, contentUrl }));
      }),
    );
    const received = () =>
      handedOver.mock.contexts.map((link) => new URL((link as HTMLAnchorElement).href).pathname.split("/")[4]);
    const press = async (name: string, label: string) => {
      await files.user.click(await row(name));
      await files.user.click(button(label));
    };
    return { ...files, sent, received, press };
  }

  it("is prepared once while the NAS is at it, and other files can be downloaded meanwhile", async () => {
    const first = deferred();
    const { user, sent, received, press } = open([album, a], first.promise);
    const both = async () => {
      await user.keyboard("{Control>}a{/Control}");
      await user.click(button("打包下载"));
    };
    await press(album.name, "打包下载");
    fireEvent.contextMenu(await row(album.name));
    await user.click(screen.getByRole("menuitem", { name: /打包下载/ }));
    await both();
    await waitFor(() => expect(received()).toEqual(["download-2"]));
    expect(screen.getByText(/正在准备 1 项下载…/)).toBeVisible();
    await press(album.name, "打包下载");
    first.resolve();
    await waitFor(() => expect(received()).toEqual(["download-2", "download-1"]));
    await waitFor(() => expect(screen.queryByText(/正在准备/)).toBeNull());
    expect(sent).toEqual([[album.id], [album.id, a.id]]);
    await press(album.name, "打包下载");
    await waitFor(() => expect(received()).toHaveLength(3));
  });

  it("takes several items as one archive, in the order of the list, although the browser is offline", async () => {
    // It may say so while the NAS is still reachable over the LAN, whose files are listed too.
    onlineManager.setOnline(false);
    const { user, sent, received } = open([a, b, album]);
    await user.click(await row(b.name));
    await user.keyboard("{Control>}a{/Control}");
    fireEvent.contextMenu(await row(b.name));
    await user.click(screen.getByRole("menuitem", { name: /打包下载 3 项/ }));
    await waitFor(() => expect(received()).toEqual(["download-1"]));
    expect(sent).toEqual([[album.id, a.id, b.id]]);
  });

  it.each([
    { how: "refused", reply: unavailable, said: unavailableText, stays: false },
    { how: "unanswered", reply: lost, said: unknown, stays: true },
    { how: "failing", reply: () => refusal(503, "unavailable"), said: unknown, stays: true },
    { how: "given up", reply: () => refusal(408, "unavailable"), said: unknown, stays: true },
    { how: "not understood", reply: () => Response.json({ items: 1 }, { status: 201 }), said: unknown, stays: true },
  ])("says why it was $how, and is prepared again only when asked", async ({ reply, said, stays }) => {
    const { user, sent, received, press } = open([album], reply());
    await press(album.name, "打包下载");
    expect(await screen.findByText(said)).toBeVisible();
    await waitFor(() => expect(screen.queryByText(/正在准备/)).toBeNull());
    expect(sent).toHaveLength(1);
    expect(received()).toEqual([]);
    await press(album.name, "打包下载");
    await waitFor(() => expect(received()).toEqual(["download-2"]));
    // One that may still be waiting in the transfer center is not settled by the next.
    if (stays) {
      expect(screen.getByText(said)).toBeVisible();
      await user.click(spaceInTree("个人空间 owner"));
    }
    await waitFor(() => expect(screen.queryByText(said)).toBeNull());
  });

  it("is not handed to the browser of the next member", async () => {
    setSession(session({}, { csrfToken: "old-session" }));
    const answer = deferred();
    const prepare = vi.spyOn(transferStore, "download");
    const { sent, received, press } = open([album], answer.promise);
    await press(album.name, "打包下载");
    await waitFor(() => expect(sent).toHaveLength(1));
    setSession(session({}, { csrfToken: "new-session" }));
    answer.resolve();
    await prepare.mock.results[0].value;
    expect(received()).toEqual([]);
    expect(transferStore.getSnapshot().server).toEqual([]);
  });
});

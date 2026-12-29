import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { onRestored } from "../files/changes";
import {
  answerRestores,
  folder,
  liveDocs,
  nightly,
  openCenter,
  personal,
  plan,
  restored,
  serve,
  shared,
} from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { entry, folder as liveFolder } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { RestoreDialog, type RestoreRequest } from "./RestoreDialog";
import { RestoreUnconfirmed, restoreCopy } from "./restoreCopy";

const refuse = (status: number, code: string) => HttpResponse.json(apiError(code), { status });
const renamed = "计划 (恢复 10-12 12.00).docx";
const archive: FileEntry = { ...liveDocs, id: "file:archive", parentId: liveDocs.id, name: "归档" };

// openRestore asks the window's snapshot page, for the space named, to restore
// the file, its folder or everything.
async function openRestore(
  source: "file" | "folder" | "whole",
  props?: Parameters<typeof openCenter>[1],
  space = "个人空间",
) {
  const center = await openCenter("快照", props);
  await center.user.click(await screen.findByRole("radio", { name: space }));
  const browser = within(await screen.findByRole("region", { name: /^快照 / }));
  if (source === "file") await center.user.click(await browser.findByRole("button", { name: folder.name }));
  const names = { file: "恢复 计划.docx", folder: "恢复 文档", whole: "全部恢复" };
  await center.user.click(await browser.findByRole("button", { name: names[source] }));
  return { ...center, ...parts() };
}

// show opens the dialog by itself, for the file as it was in folders.
function show(request: Partial<RestoreRequest> = {}) {
  const heard = { onClose: vi.fn(), onRestored: vi.fn(), onOpenTrash: vi.fn() };
  const asked = { space: personal, snapshot: nightly, entry: plan, folders: [], ...request };
  render(<RestoreDialog request={asked} {...heard} />);
  return { user: userEvent.setup(), ...heard, ...parts() };
}

function parts() {
  const dialog = within(screen.getByRole("dialog", { name: /^恢复/ }));
  const submit = dialog.getByRole("button", { name: "恢复" });
  const press = async (user: ReturnType<typeof userEvent.setup>) => {
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
  };
  return { dialog, submit, press, name: dialog.getByRole("textbox", { name: "恢复后的名称" }) };
}

describe("restoring a copy", () => {
  it("puts a file back in its original folder and shows it in the file manager", async () => {
    serve();
    const sent = answerRestores(restored);
    const onShowInFiles = vi.fn();
    const { user, dialog, press } = await openRestore("file", { onShowInFiles });
    expect(await dialog.findByText("原位置")).toBeVisible();
    expect(dialog.getByText("个人空间 / 文档")).toBeVisible();
    expect(dialog.getByText("来自快照“定时快照” · 今天 09:00")).toBeVisible();
    await press(user);
    expect(await screen.findByText("已恢复“计划.docx”到 个人空间 / 文档")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toEqual([
      { snapshotId: nightly.id, entryId: plan.id, body: { parentId: liveDocs.id, name: "计划.docx" } },
    ]);
    await user.click(screen.getByRole("button", { name: "在文件管理中显示" }));
    const folders = [{ id: liveDocs.id, name: "文档" }];
    expect(onShowInFiles).toHaveBeenCalledExactlyOnceWith({ spaceId: personal.id, spaceKind: "private", folders });
  });

  it("offers another name where the name is taken, whatever its letter case", async () => {
    serve({ entries: [liveDocs, entry("计划.DOCX", { spaceId: personal.id, parentId: liveDocs.id })] });
    const sent = answerRestores(restored);
    const { user, dialog, submit, press, name, onRestored: done } = show({ folders: ["文档"] });
    await waitFor(() => expect(name).toHaveValue(renamed));
    expect(dialog.getByText(/^原位置已有“计划.docx”，所以换了个名字另存一份，不会覆盖它。/)).toBeVisible();
    await user.clear(name);
    await user.type(name, "计划.docx");
    expect(dialog.getByRole("alert")).toHaveTextContent("“个人空间 / 文档”中已有名为“计划.docx”的项目。");
    expect(submit).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: `改用“${renamed}”` }));
    await press(user);
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(sent.map(({ body }) => body)).toEqual([{ parentId: liveDocs.id, name: renamed }]);
  });

  it.each([
    [409, "name_conflict", "“个人空间”中已有名为“计划.docx”的项目。", `改用“${renamed}”`],
    [507, "insufficient_storage", "数据卷剩余空间不足", undefined],
  ])("says why the NAS refused with %i %s and restores when asked again", async (status, code, reason, instead) => {
    serve();
    const sent = answerRestores((restore) => (sent.length === 1 ? refuse(status, code) : restored(restore)));
    const { user, dialog, press, onRestored: done } = show();
    await press(user);
    expect(await dialog.findByText(reason)).toBeVisible();
    if (instead) {
      await user.click(dialog.getByRole("button", { name: instead }));
      expect(dialog.queryByRole("alert")).toBeNull();
    } else expect(dialog.queryByRole("button", { name: /^改用/ })).toBeNull();
    await press(user);
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(sent.map(({ body }) => body.name)).toEqual(["计划.docx", instead ? renamed : "计划.docx"]);
  });

  it("restores what its own dialog shows while another window has one open", async () => {
    serve();
    const sent = answerRestores(restored);
    const { user, submit } = show();
    const request = { space: personal, snapshot: nightly, entry: folder, folders: [] };
    render(<RestoreDialog request={request} onClose={vi.fn()} onRestored={vi.fn()} />);
    const other = within(screen.getByRole("dialog", { name: "恢复文件夹" })).getByRole("button", { name: "恢复" });
    await waitFor(() => expect(other).toBeEnabled());
    await user.click(other);
    await waitFor(() => expect(sent.map(({ entryId }) => entryId)).toEqual([folder.id]));
    expect(submit).toBeEnabled();
  });

  it("leaves for the recycle bin that still has the file, unless a restore is under way", async () => {
    serve();
    const held = deferred();
    answerRestores(() => held.promise.then(() => refuse(507, "insufficient_storage")));
    const { user, dialog, press, onOpenTrash, onClose } = show({ inTrash: true });
    expect(dialog.getByText("回收站里还有它，那里是删除前最后的样子；快照里的是 今天 09:00 的样子。")).toBeVisible();
    const leave = dialog.getByRole("button", { name: "去回收站还原" });
    await press(user);
    expect(leave).toBeDisabled();
    held.resolve();
    await dialog.findByRole("alert");
    await user.click(leave);
    expect(onOpenTrash).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("where a restore goes", () => {
  // failOnce lets the next listing of a folder fail.
  function failOnce(parentId: string, first: () => Response | Promise<Response>) {
    let reads = 0;
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
        if (query.get("parentId") === parentId && ++reads === 1) return response.untyped(await first());
      }),
    );
  }

  it.each([
    ["found by a retry", ["重试查找"], "个人空间 / 文档 / 归档", archive.id],
    ["replaced by a choice", ["选择位置", "恢复到这里"], "个人空间 / 文档", liveDocs.id],
  ])("does not take an original folder it cannot read for a missing one: %s", async (_, buttons, place, parentId) => {
    serve({ entries: [liveDocs, archive] });
    failOnce(liveDocs.id, () => refuse(423, "volume_unavailable"));
    const sent = answerRestores(restored);
    const { user, dialog, submit, press, name: field } = show({ folders: ["文档", "归档"] });
    expect(await dialog.findByText("无法查找原位置：数据卷当前不可用，请检查存储状态后重试")).toBeVisible();
    expect(submit).toBeDisabled();
    // A name typed before the folder is known stays.
    fireEvent.change(field, { target: { value: "新计划.docx" } });
    for (const name of buttons) {
      await waitFor(() => expect(dialog.getByRole("button", { name })).toBeEnabled());
      await user.click(dialog.getByRole("button", { name }));
    }
    expect(await dialog.findByText(place)).toBeVisible();
    expect(dialog.queryByRole("alert")).toBeNull();
    await press(user);
    await waitFor(() => expect(sent.map(({ body }) => body)).toEqual([{ parentId, name: "新计划.docx" }]));
  });

  it("restores to the folder above an original folder that is gone, and says so", async () => {
    serve();
    const sent = answerRestores(restored);
    const { user, dialog, press } = show({ folders: ["文档", "归档"] });
    expect(await dialog.findByText("原文件夹“归档”已不在空间中，将恢复到它还在的上一级。")).toBeVisible();
    expect(dialog.queryByText("原位置")).toBeNull();
    await press(user);
    await waitFor(() => expect(sent.map(({ body }) => body.parentId)).toEqual([liveDocs.id]));
  });

  it("sends nothing until it knows the names in the folder", async () => {
    serve({ entries: [entry("计划.docx", { spaceId: personal.id })] });
    const held = deferred();
    failOnce("", () => held.promise.then(() => refuse(423, "volume_unavailable")));
    const sent = answerRestores(restored);
    const { user, dialog, submit, name } = show();
    expect(await dialog.findByText("个人空间")).toBeVisible();
    expect(submit).toBeDisabled();
    held.resolve();
    expect(await dialog.findByRole("alert")).toHaveTextContent("无法读取恢复位置。数据卷当前不可用");
    expect(submit).toBeDisabled();
    await user.type(name, "{Enter}");
    expect(sent).toEqual([]);
    await user.click(dialog.getByRole("button", { name: "重试读取" }));
    await waitFor(() => expect(name).toHaveValue(renamed));
    expect(submit).toBeEnabled();
  });

  it("restores to a folder chosen in the dialog, never to the earlier one while choosing", async () => {
    const inSpace = { spaceId: personal.id };
    const [denied, chosen] = [liveFolder("他人", inSpace), liveFolder("验收", inSpace)];
    serve({ entries: [denied, chosen, entry("计划.docx", inSpace)] });
    failOnce(denied.id, () => refuse(403, "forbidden"));
    const sent = answerRestores(restored);
    const { user, dialog, submit, name } = show();
    await waitFor(() => expect(name).toHaveValue(renamed));
    await user.click(dialog.getByRole("button", { name: "更改" }));
    expect(submit).toBeDisabled();
    await user.type(name, "{Enter}");
    expect(sent).toEqual([]);

    const picker = within(dialog.getByRole("group", { name: "选择恢复位置" }));
    const choose = picker.getByRole("button", { name: "恢复到这里" });
    await user.click(await picker.findByRole("button", { name: "他人" }));
    expect(await picker.findByRole("alert")).toHaveTextContent("无法读取文件夹。没有权限执行这项操作");
    expect(choose).toBeDisabled();
    expect(picker.queryByRole("button", { name: "重试读取此文件夹" })).toBeNull();
    await user.click(picker.getByRole("button", { name: "上一级" }));

    failOnce(chosen.id, () => refuse(503, "request_failed"));
    await user.click(await picker.findByRole("button", { name: "验收" }));
    await user.click(await picker.findByRole("button", { name: "重试读取此文件夹" }));
    expect(await picker.findByText("这里没有子文件夹")).toBeVisible();
    await user.click(choose);
    expect(dialog.getByText("个人空间 / 验收")).toBeVisible();
    expect(dialog.queryByText("原位置")).toBeNull();
    // The name is free there, so the file keeps its own.
    await waitFor(() => expect(name).toHaveValue("计划.docx"));
    await user.click(submit);
    await waitFor(() => expect(sent.map(({ body }) => body)).toEqual([{ parentId: chosen.id, name: "计划.docx" }]));
  });
});

describe("a restore whose result is not known", () => {
  const unknown = (target: string) =>
    `未收到有效回执，无法确认${target}是否已完整恢复。请先在文件管理中核对目标文件夹，再决定是否重新发起恢复。`;
  const docs = [{ id: liveDocs.id, name: "文档" }];
  const inDocs = { spaceId: personal.id, spaceKind: "private", folders: docs, receiptTarget: true };

  it.each([
    { source: "file" as const, entryId: plan.id, name: "计划.docx", folders: docs },
    { source: "folder" as const, entryId: folder.id, name: "文档 (恢复 10-12 12.00)", folders: [] },
    // A folder's name cannot hold the ":" of the snapshot's.
    { source: "whole" as const, name: "手动快照 2026-10-12 09.00 10-12 09.00", folders: [] },
  ])("sends the $source once and offers to check the folder, not to send it again", async (asked) => {
    const { source, name, folders, ...ids } = asked;
    serve({
      entries: [{ ...liveDocs, spaceId: shared.id }],
      snapshots: [{ ...nightly, spaceId: shared.id, origin: "manual", name: "手动快照 2026-10-12 09:00" }],
    });
    const sent = answerRestores(() => HttpResponse.error());
    const onShowInFiles = vi.fn();
    const { user, submit, name: field } = await openRestore(source, { onShowInFiles }, "共享空间");
    await waitFor(() => expect(submit).toBeEnabled());
    act(() => {
      fireEvent.submit(field.closest("form")!);
      fireEvent.submit(field.closest("form")!);
    });
    const result = within(await screen.findByRole("dialog", { name: "恢复结果未确认" }));
    const place = ["共享空间", ...folders.map((item) => item.name)].join(" / ");
    expect(result.getByRole("alert")).toHaveTextContent(unknown(`“${name}”到 ${place}`));
    expect(result.queryByRole("button", { name: "恢复" })).toBeNull();
    await user.click(result.getByRole("button", { name: "核对目标文件夹" }));
    expect(onShowInFiles).toHaveBeenCalledExactlyOnceWith({
      spaceId: shared.id,
      spaceKind: "shared",
      folders,
      receiptTarget: true,
    });
    await user.click(result.getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toEqual([{ snapshotId: nightly.id, ...ids, body: { parentId: folders[0]?.id ?? "", name } }]);
  });

  it.each([
    [409, "name_conflict", "遇到同名项目"],
    [507, "insufficient_storage", "数据卷剩余空间不足"],
  ])("says that a folder stopped by %i %s is partly restored", async (status, code, reason) => {
    serve();
    answerRestores(() => refuse(status, code));
    const { user, press } = await openRestore("folder");
    await press(user);
    const result = within(await screen.findByRole("dialog", { name: "恢复未完成" }));
    expect(result.getByRole("alert")).toHaveTextContent(
      `恢复“文档 (恢复 10-12 12.00)”到 个人空间未完成：${reason}。已恢复的部分保留在目标位置，请先核对目标文件夹。`,
    );
    expect(result.queryByRole("button", { name: "恢复" })).toBeNull();
  });

  // inBackground leaves the file's restore in the background and then lets the NAS answer.
  async function inBackground(answer: () => Response) {
    serve();
    const held = deferred();
    answerRestores(() => held.promise.then(answer));
    const onShowInFiles = vi.fn();
    const center = await openRestore("file", { onShowInFiles });
    await center.press(center.user);
    await center.user.click(await center.dialog.findByRole("button", { name: "在后台继续" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(center.nav.getByText("正在恢复 1 项")).toBeVisible();
    await center.go("概览");
    held.resolve();
    return { ...center, onShowInFiles };
  }

  it("keeps the notice of a restore left in the background until it is dismissed", async () => {
    const { user, nav, onShowInFiles } = await inBackground(() => HttpResponse.error());
    const notice = await screen.findByText(unknown("“计划.docx”到 个人空间 / 文档"));
    expect(nav.queryByText("正在恢复 1 项")).toBeNull();
    await user.click(screen.getByRole("button", { name: "核对目标文件夹" }));
    expect(onShowInFiles).toHaveBeenCalledExactlyOnceWith(inDocs);
    expect(notice).toBeVisible();
    await user.click(screen.getByRole("button", { name: "关闭这条提醒" }));
    expect(notice).not.toBeInTheDocument();
  });

  it("says when a restore left in the background was refused", async () => {
    const { nav } = await inBackground(() => refuse(507, "insufficient_storage"));
    expect(await screen.findByText("恢复“计划.docx”失败：数据卷剩余空间不足")).toBeVisible();
    expect(nav.queryByText("正在恢复 1 项")).toBeNull();
  });
});

describe("the receipt of a restore", () => {
  const source = { snapshotId: nightly.id, entryId: plan.id };
  const target = { spaceId: personal.id, parentId: liveDocs.id, name: "计划.docx", kind: "file" as const };
  const valid = entry(target.name, target);
  const reply = (change: object, status = 201) => HttpResponse.json({ ...valid, ...change }, { status });
  const listen = () => {
    const heard = vi.fn();
    onTestFinished(onRestored(heard));
    return heard;
  };

  it.each([
    ["another status", () => reply({}, 200)],
    ["no body", () => new HttpResponse(null, { status: 201 })],
    ["another folder", () => reply({ parentId: "folder:other" })],
    ["another space", () => reply({ spaceId: "space:other" })],
    ["another name", () => reply({ name: "other.docx" })],
    ["another kind", () => reply({ kind: "directory" })],
    ["no id", () => reply({ id: " " })],
    ["the snapshot's own id", () => reply({ id: plan.id })],
    ["an invalid time", () => reply({ modifiedAt: "2026" })],
    ["a proxy's error", () => HttpResponse.text("unavailable", { status: 503 })],
    ["an error the file service does not report", () => refuse(500, "internal_error")],
  ])("is not a success with %s", async (_, answer) => {
    answerRestores(answer);
    const heard = listen();
    await expect(restoreCopy(source, target)).rejects.toBeInstanceOf(RestoreUnconfirmed);
    expect(heard).not.toHaveBeenCalled();
  });

  it("tells the other windows which space changed", async () => {
    const root = { ...target, parentId: "", name: "定时快照", kind: "directory" as const };
    answerRestores(restored);
    const heard = listen();
    await expect(restoreCopy(source, target)).resolves.toMatchObject({ name: target.name, parentId: liveDocs.id });
    await expect(restoreCopy({ snapshotId: nightly.id }, root)).resolves.toMatchObject({ name: root.name });
    expect(heard.mock.calls).toEqual([[personal.id], [personal.id]]);
  });
});
